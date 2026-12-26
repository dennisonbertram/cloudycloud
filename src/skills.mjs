// Installs the bundled skills (skills/) where each coding agent looks for them, and keeps those copies current.
// Claude Code reads ~/.claude/skills. Codex, opencode, pi and OMP all read ~/.agents/skills.
// Only a copy that is exactly what some version shipped is ever replaced or removed: an edited one belongs to the user.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNewer } from './update-check.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SKILLS = ['cloud-dev', 'cloud-fleet', 'cloudy-cloud-setup'];
const home = (env) => env.HOME || homedir();
export const skillDir = (agent, env) => (agent === 'claude' ? join(env.CLAUDE_CONFIG_DIR || join(home(env), '.claude'), 'skills') : join(home(env), '.agents/skills'));
const allDirs = (env) => [skillDir('claude', env), skillDir('codex', env)];

// Every copy shipped up to 0.10.1, which kept no record of what it installed. Later versions are in the record file, so this list never grows.
const SHIPPED = new Set(`
36ecca1496dcda50 e79b4c959fe19f6a 5082271d8cc517e4 c7e5f2b833a85ec7 f75622b246e79a47 a5d699778ef50c50 25425b1ae615c19c
251c961d1aabf0bc cfb69fb48559bf84 e6d62b7434ea3c23 b3f2f5b672b9ce77 d24019c4b3cc5039 6361252807835f13 6b42aab21044ad7c
37ed1d985d26abfe 5ca41cdb5c9aecd8 7c19a064451ed8b0 e6c1b3cb11d72951 8d62a9cfa356619c ea829f09428aa394 34ecc3bc1cc81d0f
bd64dfbe50a0d1c9 406bbffcb5637775 e3e818cf7a1e4a59 d6da2fb934cb6cbe 7df4e3f8c289d90b 3b137244b4d09ba6 2f0201b2a36cea03
e393b1108221d804 be53136131163be2 0d45c5f7e774666b 58e381956b1274a7 d2105c9ef79680f6 66c9824aa7dfd793 559f33109ef8ee0e
9670ae1932396d74 7c25d11db2633b1d 81376b42cee9b0d8 45ee87d75a7ac398 262ab0f2169903c0 e36c7ff948ff4d7d 0086d686e1ad1775
5651ca5b7b67784f dbd3327aa70a0651 1d5890efba6f52bc af0be2a1596fe631 56427fc1c24c6fe0 c8ec608c81652d8a 546425f5f59adfe9
a57de6e8a8ee8564 c87b1b050c8faf6b 7cc86acaba469538 ca3b18c35ae110dc 9ff05836e34dc76a 1bbbfdc000e20697 ab6bb26bd0bd9625
c947e8fb3aaff93f de098fcf24dac547 7ac2c0b9200608ce f532b3654bf4cd36 efbe896aa2025017 d2627726967086c2 7c48c1deeb0a903c
5cf466a65aa74088 169286d82bbabdae a31f52606544ff3c 9c49b54008308101
`.trim().split(/\s+/));

const recordFile = (env) => join(home(env), '.config/cloudy-cloud/skills.json');
function readRecord(env) {
  try { const r = JSON.parse(readFileSync(recordFile(env), 'utf8')); return { versions: { ...r.versions }, copies: { ...r.copies } }; } catch { return { versions: {}, copies: {} }; }
}
function writeRecord(env, record) {
  const file = recordFile(env), temp = `${file}.${process.pid}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temp, file);
}

// Same content, same hash: file names and bytes, not times or modes.
export function hashDir(dir) {
  const h = createHash('sha256');
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => !f.isDirectory()).map((f) => join(f.parentPath ?? f.path, f.name).slice(dir.length + 1)).sort();
  for (const f of files) h.update(`${f}\0`).update(readFileSync(join(dir, f))).update('\0');
  return h.digest('hex').slice(0, 16);
}

const versionOf = (root) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const fromNpm = (root) => root.split('/').includes('node_modules');

// A cloudycloud folder of any version, by the launcher that stands next to its skills folder.
const isOurRoot = (dir) => existsSync(join(dir, 'bin/cloudy-cloud'));

// What stands at dest: 'missing', 'link' (ours, into a cloudycloud folder), 'copy' (as shipped), or 'yours'.
function stateOf(dest, name, record, ours) {
  const st = lstatSync(dest, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (st.isSymbolicLink()) {
    const target = resolve(dirname(dest), readlinkSync(dest));
    // A link that leads nowhere is ours only when we recorded making it: a disk of the user's may just be unplugged.
    return record.copies[dest] === `link:${target}` || (target.endsWith(`/skills/${name}`) && isOurRoot(join(target, '../..')) && unedited(target, record, ours)) ? 'link' : 'yours';
  }
  // The skills folder can itself be a link into a cloudycloud checkout: those are the originals.
  if (!st.isDirectory() || isOurRoot(dirname(realpathSync(dirname(dest))))) return 'yours';
  return unedited(dest, record, ours) ? 'copy' : 'yours';
}
function unedited(dir, record, ours) {
  const hash = hashDir(dir);
  return SHIPPED.has(hash) || Object.values(record.copies).includes(hash) || hash === ours;
}

// Moves dest away, checks it once more, and only then deletes it, so an edit saved meanwhile is put back. Returns false for that.
function takeOut(dest, record, ours) {
  if (lstatSync(dest).isSymbolicLink()) { unlinkSync(dest); return true; }
  const aside = join(dirname(dest), `.${basename(dest)}.${process.pid}.old`);
  renameSync(dest, aside);
  if (!unedited(aside, record, ours)) { renameSync(aside, dest); return false; }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

// A git clone is linked, so git pull updates the skill. An npm package is copied, because its folder can go away.
function place(source, dest, link, record, ours) {
  const temp = join(dirname(dest), `.${basename(dest)}.${process.pid}.tmp`);
  mkdirSync(dirname(dest), { recursive: true });
  try {
    if (link) symlinkSync(source, temp); else cpSync(source, temp, { recursive: true });
    if (lstatSync(dest, { throwIfNoEntry: false }) && !takeOut(dest, record, ours)) return false;
    renameSync(temp, dest);
    return true;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

// One process at a time. Returns undefined when another one holds the lock; a lock older than a minute was left by a crash.
function locked(env, work) {
  const lock = `${recordFile(env)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const age = Date.now() - (lstatSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  if (age > 60_000) rmSync(lock, { force: true });
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') return undefined; throw e; }
  try { return work(); } finally { rmSync(lock, { force: true }); }
}
const busy = () => { throw new Error('another Cloudy Cloud process is changing the skills right now'); };

// Installs the skills in dirs, and updates the copies that are already in the other folder, so one version covers all.
// Returns { changed: [dest], kept: [dest] }; kept are the user's own or edited ones in dirs.
export function installSkills(dirs, env, { root = ROOT } = {}) {
  return locked(env, () => install(dirs, [...dirs, ...allDirs(env)], env, resolve(root))) ?? busy();
}
// dirs get every skill; the rest of `all` only has its copies updated.
function install(dirs, all, env, root) {
  const record = readRecord(env), link = !fromNpm(root), changed = [], kept = [];
  for (const dir of new Set(all)) for (const name of SKILLS) {
    const source = join(root, 'skills', name), dest = join(dir, name), hash = hashDir(source), state = stateOf(dest, name, record, hash);
    if (state === 'yours') { if (dirs.includes(dir)) kept.push(dest); continue; }
    if (!dirs.includes(dir) && state !== 'copy') continue; // removed by the user, or a link that updates itself
    const current = link ? state === 'link' && resolve(dir, readlinkSync(dest)) === source : state === 'copy' && hashDir(dest) === hash;
    if (!current && !place(source, dest, link, record, hash)) { kept.push(dest); continue; }
    if (!current) changed.push(dest);
    record.copies[dest] = link ? `link:${source}` : hash;
  }
  for (const dir of all) if (existsSync(dir)) record.versions[realpathSync(dir)] = versionOf(root); // per folder: each Claude Code profile has its own
  writeRecord(env, record);
  // A link of the user's to a folder that is current by now (npx skills add makes those) is no other version.
  return { changed, kept: kept.filter((d) => { try { return hashDir(realpathSync(d)) !== hashDir(join(root, 'skills', basename(d))); } catch { return true; } }) };
}

// Runs when a session's server starts. The first start of a newer version updates the installed copies; every other start
// reads one small file. An older version that still runs somewhere never puts old skills back. Never fails a session.
export function refreshSkills(env = process.env, root = ROOT) {
  try {
    root = resolve(root);
    const due = () => { const { versions } = readRecord(env); return allDirs(env).filter((d) => existsSync(d) && (!versions[realpathSync(d)] || isNewer(versionOf(root), versions[realpathSync(d)]))); };
    if (!fromNpm(root) || !due().length) return [];
    return locked(env, () => install([], due(), env, root).changed) ?? []; // checked again under the lock
  } catch { return []; }
}

// Takes out our own unedited skills from dirs. Returns the removed ones.
export function removeSkills(dirs, env, { root = ROOT } = {}) {
  return locked(env, () => {
    const record = readRecord(env), removed = [];
    for (const dir of new Set(dirs)) for (const name of SKILLS) {
      const dest = join(dir, name), ours = hashDir(join(root, 'skills', name));
      if (['copy', 'link'].includes(stateOf(dest, name, record, ours)) && takeOut(dest, record, ours)) removed.push(dest);
    }
    for (const dest of removed) delete record.copies[dest];
    if (existsSync(recordFile(env))) writeRecord(env, record);
    return removed;
  }) ?? busy();
}

export const short = (path, env) => (path.startsWith(`${home(env)}/`) ? `~${path.slice(home(env).length)}` : path);

// For install.sh: node src/skills.mjs AGENT... installs for those agents and prints one line per folder.
export function main(agents, { env = process.env, root = ROOT, out = console.log } = {}) {
  const dirs = [...new Set(agents.map((a) => skillDir(a, env)))], { changed, kept } = installSkills(dirs, env, { root });
  for (const d of dirs) out(`${changed.some((c) => dirname(c) === d) ? 'Skills installed in' : 'Skills are up to date in'} ${short(d, env)}`);
  for (const k of kept) out(`Kept your own version of ${short(k, env)}. To get ours, move that folder away and run: cloudycloud on`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
