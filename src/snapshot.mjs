import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// In a shallow clone (git clone --depth 1) the oldest commits name parents this checkout does not have, and a machine
// refuses a bundle with parents missing. These are the commits where the history of `sha` stops; [] in a full clone.
async function shallowCommits(git, root, sha) {
  const file = await readFile(resolve(root, await git(root, 'rev-parse', '--git-path', 'shallow')), 'utf8').catch(() => '');
  if (!file.trim()) return [];
  const cut = new Set(file.split('\n'));
  return (await git(root, 'rev-list', '--max-parents=0', sha)).split('\n').filter((c) => cut.has(c));
}
// Run inside the machine's new repository, before it fetches the bundle.
export const markShallow = (commits) => (commits.length ? ` && printf '%s\\n' ${commits.join(' ')} > .git/shallow` : '');

// Prepared bundles live on disk while their callers wait for a machine. The bytes are
// read only when setup is ready to upload them, and the last caller removes the file.
// `latestOnlyMax`: when the whole history is over the limit, pack only the files of `sha` (one commit, no parents), up to
// this many bytes, instead of leaving out what GitHub has. The machine then needs no access to GitHub.
// A commit of the tracked files with their uncommitted edits, or '' when there are none. The worktree is not touched, but git
// takes index.lock for it, so jobs that start together collide: wait and retry.
export async function stashCreate(git, root) {
  for (let i = 1; ; i++) {
    try { return await git(root, '-c', 'user.name=cloudy-cloud', '-c', 'user.email=cloudy-cloud@localhost', 'stash', 'create'); }
    catch (e) {
      if (i >= 8 || !/index\.lock|could not write index/i.test(`${e?.stderr ?? ''} ${e?.message ?? ''}`)) throw e;
      await new Promise((r) => setTimeout(r, 100 * i));
    }
  }
}

export function createSnapshotManager({ git, remoteRefs, tempDir = tmpdir(), maxEntries = 16, latestOnlyMax }) {
  const entries = new Map();
  let preparations = 0;

  async function prepare(root, sha, maxBytes) {
    const dir = await mkdtemp(join(tempDir, 'cloudy-cloud-snapshot-'));
    const path = join(dir, 'in.bundle');
    const ref = `refs/cc-keep/${randomUUID()}`;
    let prereqs = [];
    let hasBundle = false;
    let latestOnly = false;
    try {
      await git(root, 'update-ref', ref, sha);
      // Read before packing: if the clone is deepened meanwhile, the earlier boundary still fits the bundle.
      let shallow = await shallowCommits(git, root, sha);
      await git(root, 'bundle', 'create', path, ref);
      let size = (await stat(path)).size;
      hasBundle = true;
      if (size > maxBytes && latestOnlyMax) {
        const tip = join(dir, 'tip');
        await git(root, 'init', '-q', '--bare', tip);
        await git(tip, 'fetch', '-q', '--no-tags', '--depth', '1', pathToFileURL(root).href, `${ref}:refs/heads/tip`);
        await git(tip, 'bundle', 'create', path, 'refs/heads/tip');
        await rm(tip, { recursive: true, force: true });
        size = (await stat(path)).size;
        if (size > latestOnlyMax) throw new Error(`The tracked files of this repo are too large to send to a machine (${Math.ceil(size / 2 ** 20)} MB packed, limit ${Math.floor(latestOnlyMax / 2 ** 20)} MB). Nothing was started.\nNext step: use cloud_agent, whose machine gets pushed commits from GitHub, or remove large tracked files.`);
        shallow = [sha];
        latestOnly = true;
      } else if (size > maxBytes) {
        let refs = [];
        try {
          const advertised = await (remoteRefs ? remoteRefs(root) : git(root, 'ls-remote', '--refs', 'origin'));
          const advertisedRefs = new Set(String(advertised).split('\n').map((line) => line.trim().split(/\s+/)[0]).filter((rev) => /^[0-9a-f]{40}$/i.test(rev)));
          // Intersect live advertised tips with local origin tracking refs. This avoids using
          // stale refs and limits thin bundles to history already available in this object store.
          const localRefs = String(await git(root, 'for-each-ref', '--format=%(objectname)', 'refs/remotes/origin')).split('\n').filter(Boolean);
          refs = [...new Set(localRefs.filter((rev) => advertisedRefs.has(rev)))];
        } catch { /* An unreachable or unauthenticated origin cannot justify a thin bundle. */ }
        if (refs.length) {
          const thin = await git(root, 'bundle', 'create', path, ref, '--not', ...refs).then(() => true, (e) => {
            if (/empty bundle/i.test(`${e?.stderr ?? ''} ${e?.message ?? ''}`)) return false;
            throw e;
          });
          if (!thin) {
            hasBundle = false;
            prereqs = [sha];
            size = 0;
          } else {
            size = (await stat(path)).size;
            let header = '';
            const stream = createReadStream(path, { encoding: 'latin1' });
            try {
              for await (const chunk of stream) {
                header += chunk;
                if (header.includes('\n\n')) break;
              }
            } finally { stream.destroy(); }
            prereqs = header.slice(0, header.indexOf('\n\n')).split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1, 41));
          }
        } else {
          hasBundle = true;
        }
        if (size > maxBytes) {
          throw new Error(`The uncommitted/unpushed changes are too large to upload (${size} bytes, limit ${maxBytes}). Push the branch to GitHub first, then start the agent again.`);
        }
      }
      if (shallow.length && prereqs.length) { // what the prereqs reach comes from GitHub with its real parents
        const sent = new Set((await git(root, 'rev-list', sha, '--not', ...prereqs)).split('\n'));
        shallow = shallow.filter((c) => sent.has(c));
      }
      return { dir, path, size, prereqs, shallow, hasBundle, latestOnly, sha, read: () => hasBundle ? readFile(path) : Promise.resolve(undefined) };
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    } finally {
      await git(root, 'update-ref', '-d', ref).catch(() => {});
    }
  }

  async function acquire(root, head, snapshot, maxBytes) {
    const sha = snapshot || head;
    const tree = await git(root, 'rev-parse', `${sha}^{tree}`);
    // The absolute worktree path is part of identity: identical commits in separate worktrees
    // can have different index state, Git config, remotes, and upload limits.
    const key = `${root}\0${head}\0${tree}\0${maxBytes}`;
    let entry = entries.get(key);
    if (!entry) {
      if (entries.size >= maxEntries) throw new Error('Too many repository snapshots are waiting for machines. Try again after some agents finish setup.');
      entry = { users: 0, prepared: undefined };
      entries.set(key, entry);
      preparations++;
      entry.prepared = prepare(root, sha, maxBytes).catch((e) => { entry.error = e; throw e; });
    }
    entry.users++;
    try {
      const prepared = await entry.prepared;
      let released = false;
      return {
        ...prepared,
        release: async () => {
          if (released) return;
          released = true;
          if (--entry.users === 0) {
            entries.delete(key);
            await rm(prepared.dir, { recursive: true, force: true }).catch(() => {});
          }
        },
      };
    } catch (e) {
      if (--entry.users === 0) entries.delete(key);
      throw e;
    }
  }
  return { acquire, get preparations() { return preparations; }, get size() { return entries.size; } };
}
