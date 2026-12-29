// Files that travel beside the repo: `run --files-in DIR` and `--files-out DIR` (`cloudycloud run` only).
// The command passes the folders in the request's _meta, because cloud_agent may only touch the repo it is bound to.
// They move in parts of PART bytes, so nothing large is held in memory.
// What comes from the machine is untrusted: only plain files are made, in a new folder, under paths checked here.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const FILES_META = 'cloudycloud/files';
export const FILES_MAX = 500 * 2 ** 20, FILES_COUNT = 2000, PART = 4 * 2 ** 20; // Blaxel and Boat take at most 5 MB a file
const MOVE_MS = 10 * 60_000, SKIPS = 100;
export const filesIn = (home) => `${home}/files-in`;
export const filesOut = (home) => `${home}/files-out`;

// Why a relative path is not copied, or ''. Self-contained: the machine runs the same function.
export function badPath(p) {
  if (typeof p !== 'string' || !p || p.length > 1000) return 'its path is too long';
  if (/[\0-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufffd\\]/.test(p)) return 'its name has characters that are not safe to copy';
  const parts = p.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) return 'its path leaves the folder';
  if (parts.some((s) => /^(\.git|git~\d+)[ .]*$/i.test(s))) return 'it is in a .git folder';
  return '';
}

// Lists `root` and, with `dest`, writes the bytes of its files there as part files 0, 1, 2 ... Self-contained, like badPath.
export function pack({ fs, path, createHash }, badPath, root, dest, { max, count, part, skips }) {
  const files = [], skipped = [];
  let bytes = 0, more = 0;
  const shown = (p) => p.replace(/[^\x20-\x7e\u00a1-\u1fff\u3000-\ud7ff\uf900-\ufdff]/g, '?').slice(0, 200);
  const skip = (p, reason) => { if (skipped.length < skips) skipped.push({ path: shown(p), reason }); else more++; };
  const top = fs.lstatSync(root, { throwIfNoEntry: false });
  if (top && !top.isDirectory()) throw new Error('it is not a folder');
  const walk = (rel) => {
    let names;
    try { names = fs.readdirSync(path.join(root, rel)).sort(); } catch { throw new Error(`its folder ${shown(rel) || '.'} could not be read`); } // never a skip: that would lose files silently
    for (const name of names) {
      const p = rel ? `${rel}/${name}` : name, bad = badPath(p);
      const st = fs.lstatSync(path.join(root, p), { throwIfNoEntry: false });
      if (bad) { skip(p, bad); continue; }
      if (!st) throw new Error(`${shown(p)} changed while it was copied`);
      if (st.isDirectory()) { walk(p); continue; }
      if (!st.isFile()) { skip(p, st.isSymbolicLink() ? 'it is a link' : 'it is not a plain file'); continue; }
      bytes += st.size;
      files.push({ path: p, size: st.size });
      if (files.length > count) throw new Error(`it has more than ${count} files`);
      if (bytes > max) throw new Error(`it is larger than ${max / 2 ** 20} MB`);
    }
  };
  if (top) walk('');
  if (more) skipped.push({ path: '...', reason: `${more} more were skipped` });
  if (!dest) return { files, skipped, bytes };
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(2 ** 20);
  let parts = 0, out, left = 0;
  try { for (const f of files) {
    const fd = fs.openSync(path.join(root, f.path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`${shown(f.path)} changed while it was copied`);
      for (let todo = f.size; todo;) {
        if (!left) { if (out !== undefined) fs.closeSync(out); out = fs.openSync(path.join(dest, String(parts++)), 'w', 0o600); left = part; }
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, todo, left), null);
        if (!n) throw new Error(`${shown(f.path)} changed while it was copied`);
        fs.writeFileSync(out, buf.subarray(0, n));
        hash.update(buf.subarray(0, n));
        todo -= n; left -= n;
      }
    } finally { fs.closeSync(fd); }
  } } finally { if (out !== undefined) fs.closeSync(out); }
  return { files, skipped, bytes, parts, sha256: hash.digest('hex') };
}

// Writes the files of a list out of the part files in `src` into `root`, a folder that only this call fills. Deletes each part
// once it is used, so the disk never holds everything twice. Self-contained.
export function unpack({ fs, path, createHash }, badPath, src, root, { files, sha256 }) {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(2 ** 20);
  let part = 0, fd;
  try {
    for (const f of files) {
      if (badPath(f.path)) throw new Error('a file has an unsafe path');
      const to = path.join(root, f.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      const out = fs.openSync(to, 'wx', 0o644); // never an existing file, and never executable
      try {
        for (let todo = f.size; todo;) {
          fd ??= fs.openSync(path.join(src, String(part++)), 'r');
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, todo), null);
          if (!n) { fs.closeSync(fd); fd = undefined; fs.unlinkSync(path.join(src, String(part - 1))); continue; }
          fs.writeFileSync(out, buf.subarray(0, n));
          hash.update(buf.subarray(0, n));
          todo -= n;
        }
      } finally { fs.closeSync(out); }
    }
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  if (hash.digest('hex') !== sha256) throw new Error('the copy does not match the original');
}

const deps = { fs, path, createHash };
const limits = { max: FILES_MAX, count: FILES_COUNT, part: PART, skips: SKIPS };
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
// Runs pack or unpack on the machine, with the work folder `dir`. Paths and limits are arguments, the list is a file.
async function remote(a, dir, what, root, data) {
  const script = `const deps = { fs: require('fs'), path: require('path'), createHash: require('crypto').createHash };\n${badPath}\n${pack}\n${unpack}\n` +
    `const [, , what, root, dir] = process.argv, data = JSON.parse(deps.fs.readFileSync(dir + '/data.json', 'utf8'));\n` +
    `console.log(JSON.stringify(what === 'pack' ? pack(deps, badPath, root, dir + '/parts', data) : unpack(deps, badPath, dir + '/parts', root, data)) ?? 'null');\n`;
  await a.sandbox.files.write(`${dir}/move.cjs`, script);
  await a.sandbox.files.write(`${dir}/data.json`, JSON.stringify(data));
  return String((await a.sandbox.commands.run(`node ${[`${dir}/move.cjs`, what, root, dir].map(q).join(' ')}`, { cwd: a.home, timeoutMs: MOVE_MS })).stdout ?? '');
}
// One line that says what went wrong. An error of the script above is on stderr, among the lines of a stack trace.
const whyOf = (e) => (/^\w*Error: ([^\n]+)/m.exec(String(e?.stderr ?? ''))?.[1] ?? String(e?.message ?? 'the machine could not be reached').split('\n')[0]).slice(0, 300);
// A provider call that never answers must not hold the job: it gets 5 minutes, and less when `until` comes first.
const within = async (until, call) => {
  const ms = Math.min(5 * 60_000, until - Date.now());
  if (!(ms > 0)) throw new Error('there was no time left to copy them');
  let timer;
  try { return await Promise.race([call(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('the copy took too long')), ms); })]); }
  finally { clearTimeout(timer); }
};
const temp = (a) => `${a.home}/.cloudy-cloud-files-${randomBytes(4).toString('hex')}`;
const makeDirs = (a, ...dirs) => a.sandbox.commands.run(`mkdir -p ${dirs.map(q).join(' ')}`, { cwd: a.home, timeoutMs: 60_000 });
const clean = (a, dir) => a.sandbox.commands.run(`rm -rf ${q(dir)}`, { cwd: a.home, timeoutMs: 60_000 }).catch(() => {});

// The folder of --files-out must be new or empty, so nothing of the user is ever replaced. Returns its real path.
function emptyFolder(dir) {
  let st;
  try { st = fs.statSync(dir); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    // Missing is fine, if the nearest folder that exists is a folder and not a file.
    let up = path.dirname(path.resolve(dir)), above;
    for (;;) {
      try { above = fs.statSync(up); break; } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
        if (path.dirname(up) === up) break;
        up = path.dirname(up);
      }
    }
    if (above && !above.isDirectory()) throw new Error(`${up} is not a folder`);
    return path.resolve(dir);
  }
  if (!st.isDirectory()) throw new Error('it is not a folder');
  if (fs.readdirSync(dir).length) throw new Error('it is not empty');
  return fs.realpathSync(dir);
}

// Checks the two folders of the command. Returns { files } or { error }.
export function filesArg({ files_in: from, files_out: to } = {}) {
  if (from === undefined && to === undefined) return {};
  for (const [name, dir] of [['--files-in', from], ['--files-out', to]]) {
    if (dir !== undefined && (typeof dir !== 'string' || !path.isAbsolute(dir))) return { error: `invalid ${name}: pass the absolute path of a folder on this computer.` };
  }
  if (from !== undefined) {
    try {
      if (!fs.statSync(from).isDirectory()) throw new Error('it is not a folder');
      pack(deps, badPath, fs.realpathSync(from), undefined, limits);
    } catch (e) { return { error: `The files in ${from} cannot be sent: ${e.code === 'ENOENT' ? 'the folder does not exist' : e.message}. Nothing was started.\nNext step: pass a folder of at most ${FILES_COUNT} files and ${FILES_MAX / 2 ** 20} MB, then start the agent again.` }; }
  }
  if (to !== undefined) {
    try { emptyFolder(to); }
    catch (e) { return { error: `Files cannot come back to ${to}: ${e.message}. Nothing was started.\nNext step: pass a folder that is empty or does not exist yet, then start the agent again.` }; }
  }
  return { files: { ...(from !== undefined && { in: { dir: from, status: 'pending' } }), ...(to !== undefined && { out: { dir: to, status: 'pending' } }) } };
}

// What the agent is told. It goes into a single-quoted shell string, so it has no apostrophe and no user text.
export const filesHint = (a) => [
  a.files?.in && ` Files from the user are in ${filesIn(a.home)}, outside the repo. Read them there.`,
  a.files?.out && a.files.out.status !== 'copied' && ` To give the user a file that does not belong in the repo, put it in ${filesOut(a.home)}. When this turn ends, that folder is copied to the user. Do not commit those files. Links are not copied, and the limit is ${FILES_MAX / 2 ** 20} MB and ${FILES_COUNT} files.`,
].filter(Boolean).join('');

// During setup: makes the two folders and fills files-in. A failure stops the start, because the task needs its files.
export async function sendFiles(a) {
  if (!a.files) return;
  await makeDirs(a, filesIn(a.home), filesOut(a.home));
  if (a.files.in) {
    const local = fs.mkdtempSync(path.join(tmpdir(), 'cloudycloud-files-')), dir = temp(a);
    try {
      const list = pack(deps, badPath, fs.realpathSync(a.files.in.dir), path.join(local, 'parts'), limits);
      await makeDirs(a, `${dir}/parts`);
      for (let n = 0; n < list.parts; n++) await within(Infinity, () => a.sandbox.files.write(`${dir}/parts/${n}`, fs.readFileSync(path.join(local, 'parts', String(n)))));
      await remote(a, dir, 'unpack', filesIn(a.home), { files: list.files, sha256: list.sha256 });
      a.files.in = { dir: a.files.in.dir, status: 'copied', machine_dir: filesIn(a.home), count: list.files.length, skipped: list.skipped };
    } catch (e) {
      a.files.in = { dir: a.files.in.dir, status: 'failed', error: whyOf(e) };
      throw new Error(`The files in ${a.files.in.dir} could not be copied to the machine: ${whyOf(e)}`);
    } finally {
      fs.rmSync(local, { recursive: true, force: true });
      await clean(a, dir);
    }
  }
  a.filesReady = true;
}

// Checks the list the machine sent. Everything in it is untrusted.
function readList(text) {
  if (text.length > 8 * 2 ** 20) throw new Error('the machine sent a list that is too long');
  let v;
  try { v = JSON.parse(text.trim().split('\n').at(-1)); } catch { throw new Error('the machine sent no list of its files'); }
  if (!Array.isArray(v?.files) || v.files.length > FILES_COUNT || !/^[0-9a-f]{64}$/.test(v.sha256)) throw new Error('the machine sent an invalid list of its files');
  let bytes = 0;
  const files = v.files.map((f) => {
    if (badPath(f?.path) || !Number.isSafeInteger(f.size) || f.size < 0) throw new Error('the machine sent a file with an unsafe path or size');
    bytes += f.size;
    return { path: f.path, size: f.size };
  });
  if (bytes > FILES_MAX) throw new Error(`the files are larger than ${FILES_MAX / 2 ** 20} MB`);
  const word = (s) => String(s ?? '').replace(/[\0-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g, '?').slice(0, 200);
  return { files, bytes, sha256: v.sha256, skipped: (Array.isArray(v.skipped) ? v.skipped : []).slice(0, SKIPS + 1).map((s) => ({ path: word(s?.path), reason: word(s?.reason) })) };
}

// After the turn: copies files-out to the user's folder, all of it or nothing. Never throws. a.filesUnsaved says that the
// machine still holds the only copy, so it must not be deleted. `until` is when the copy has to be over.
export async function fetchFiles(a, ctx, until = Infinity) {
  const to = a.files?.out;
  if (!to || !a.filesReady || !a.sandbox || !['pending', 'failed'].includes(to.status)) return;
  const dir = temp(a);
  let work;
  a.filesUnsaved = true;
  try {
    await within(until, () => makeDirs(a, dir));
    const list = readList(await within(until, () => remote(a, dir, 'pack', filesOut(a.home), limits)));
    if (list.files.length) {
      const target = emptyFolder(to.dir), parent = path.dirname(target);
      fs.mkdirSync(parent, { recursive: true });
      work = fs.mkdtempSync(path.join(parent, '.cloudycloud-files-'));
      fs.mkdirSync(path.join(work, 'parts'));
      fs.mkdirSync(path.join(work, 'out'));
      for (let n = 0, left = list.bytes; left > 0; n++) {
        const data = Buffer.from(await within(until, () => a.sandbox.files.read(`${dir}/parts/${n}`, { format: 'bytes' })));
        if (data.length !== Math.min(PART, left)) throw new Error('a part of the files arrived incomplete');
        fs.writeFileSync(path.join(work, 'parts', String(n)), data);
        left -= data.length;
      }
      unpack(deps, badPath, path.join(work, 'parts'), path.join(work, 'out'), list);
      let mode; // keep who may read an existing folder
      if (fs.existsSync(target)) { mode = fs.statSync(target).mode & 0o777; fs.chmodSync(path.join(work, 'out'), mode | 0o700); fs.rmdirSync(target); } // rmdir refuses a folder that got a file meanwhile
      fs.renameSync(path.join(work, 'out'), target); // Linux does not move a folder that is read-only
      if (mode !== undefined) fs.chmodSync(target, mode);
    }
    a.files.out = { dir: to.dir, status: 'copied', machine_dir: filesOut(a.home), files: list.files, skipped: list.skipped };
    a.filesUnsaved = false;
  } catch (e) {
    a.files.out = { dir: to.dir, status: 'failed', machine_dir: filesOut(a.home), error: ctx.scrub(whyOf(e)), next: filesNext(a) };
  } finally {
    try { if (work) fs.rmSync(work, { recursive: true, force: true }); } catch { /* a leftover folder must not end the turn */ }
    await within(Date.now() + 60_000, () => clean(a, dir)).catch(() => {});
  }
}

// The step that saves files the copy could not bring back.
// The host provider passes the shell's output as text, which would break an archive.
const filesNext = (a) => `Fix the cause (the folder must be empty or new)${a.capAt && Date.now() >= a.workUntil ? `; the copy is tried once more before the machine is deleted at ${new Date(a.capAt).toISOString()}.` : `, then call cloud_agent_message with agent_id ${a.id} and any short message: the copy is tried again when that turn ends.`}${a.provider?.caps?.hasShell && a.provider.name !== 'host' ? `\nOr save the files by hand: cloudycloud shell ${a.id} -- tar -C ${filesOut(a.home)} -cf - . > files-${a.id}.tar` : ''}\nStop the agent only when its files and its other work are safe`;

// What the result text says about the files that came back.
export function filesText(a) {
  const { in: sent, out } = a.files ?? {};
  const skips = (x, what) => (x?.skipped?.length ? `${what}: ${x.skipped.slice(0, 20).map((s) => `${s.path} (${s.reason})`).join(', ')}${x.skipped.length > 20 ? ' and more' : ''}.` : '');
  return [
    skips(sent, 'Not sent to the machine'),
    out?.status === 'copied' && (out.files.length ? `Files copied to ${out.dir}: ${out.files.slice(0, 20).map((f) => f.path).join(', ')}${out.files.length > 20 ? ` and ${out.files.length - 20} more` : ''}.` : 'The agent left no files to copy back.'),
    skips(out, 'Not copied back'),
    out?.status === 'failed' && `The files of the agent could not be copied to ${out.dir}: ${out.error}.`,
    out?.status === 'pending' && 'No files were copied back, because the machine could not be used after the turn.',
  ].filter(Boolean).join('\n');
}
