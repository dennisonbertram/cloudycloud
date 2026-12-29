import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { badPath, fetchFiles, filesArg, filesText, pack, sendFiles, unpack } from '../src/files.mjs';
import { fakeSandbox } from './fake-provider.mjs';

const deps = { fs, path, createHash };
const limits = { max: 100, count: 5, part: 7, skips: 2 };
const dir = () => fs.mkdtempSync(path.join(tmpdir(), 'cc-files-'));
const put = (root, files) => { for (const [p, d] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), d); } };
const ctx = { scrub: (s) => s };
async function agent(files) {
  const sandbox = await fakeSandbox();
  return { a: { id: 'abcd1234', home: '/home/user', sandbox, files }, box: path.join(sandbox.dir, 'home') };
}
// Makes the machine answer the list request with `list`, as a hostile machine can.
const lie = (a, list) => { const run = a.sandbox.commands.run; a.sandbox.commands.run = async (cmd, o) => (cmd.startsWith('node ') ? { stdout: JSON.stringify({ skipped: [], sha256: '0'.repeat(64), ...list }) } : run(cmd, o)); };

test('unsafe paths are named with a reason', () => {
  for (const p of ['', '/etc/x', '../x', 'a/../x', 'a//b', './a', 'a\\b', 'a\nb', '.git/config', 'a/.GIT/hooks/x', '.git./x', '.g\u200cit/config', 'GIT~1/config', 'x\u202egpj.exe', 5, undefined]) assert.ok(badPath(p), String(p));
  for (const p of ['a', 'a b/c.txt', '.gitignore', 'x.git/y', 'été/图.png', '..a']) assert.equal(badPath(p), '', p);
});

test('files survive the split into parts, also empty ones and ones that end on a part', () => {
  const from = dir(), work = dir(), to = path.join(dir(), 'out');
  put(from, { a: '1234567', 'b/c': 'x'.repeat(30), 'b/empty': '', z: 'end' });
  const list = pack(deps, badPath, from, path.join(work, 'parts'), limits);
  assert.equal(list.parts, 6);
  fs.mkdirSync(to);
  unpack(deps, badPath, path.join(work, 'parts'), to, list);
  for (const f of list.files) assert.equal(fs.readFileSync(path.join(to, f.path), 'utf8'), fs.readFileSync(path.join(from, f.path), 'utf8'));
  pack(deps, badPath, from, path.join(work, 'again'), limits);
  assert.throws(() => unpack(deps, badPath, path.join(work, 'again'), dir(), { ...list, sha256: 'x' }), /does not match/);
});

test('links are skipped by path and reason, and the limits refuse the folder', () => {
  const from = dir();
  put(from, { a: '1' });
  for (const n of ['l1', 'l2', 'l3']) fs.symlinkSync('/etc/passwd', path.join(from, n));
  const list = pack(deps, badPath, from, undefined, limits);
  assert.deepEqual(list.files, [{ path: 'a', size: 1 }]);
  assert.deepEqual(list.skipped, [{ path: 'l1', reason: 'it is a link' }, { path: 'l2', reason: 'it is a link' }, { path: '...', reason: '1 more were skipped' }]);
  put(from, { big: 'x'.repeat(100) });
  assert.throws(() => pack(deps, badPath, from, undefined, limits), /larger than/);
  assert.throws(() => pack(deps, badPath, from, undefined, { ...limits, max: 1e6, count: 1 }), /more than 1 files/);
  const link = path.join(dir(), 'x');
  fs.symlinkSync(from, link);
  assert.throws(() => pack(deps, badPath, link, undefined, limits), /not a folder/);
});

test('the arguments are refused before anything starts', () => {
  const full = dir();
  put(full, { a: '1' });
  assert.deepEqual(filesArg({}), {});
  assert.match(filesArg({ files_in: 'rel' }).error, /absolute path/);
  assert.match(filesArg({ files_in: path.join(full, 'none') }).error, /does not exist[^]*Next step:/);
  assert.match(filesArg({ files_out: full }).error, /not empty[^]*Next step:/);
  assert.match(filesArg({ files_out: path.join(full, 'a') }).error, /not a folder/);
  assert.equal(filesArg({ files_in: full, files_out: path.join(full, 'new') }).files.out.status, 'pending');
});

test('a --files-out path through a file is refused, a path of missing levels is not', () => {
  const root = dir();
  try {
    put(root, { 'file.txt': 'x' });
    for (const sub of ['out', 'a/b']) assert.match(filesArg({ files_out: path.join(root, 'file.txt', sub) }).error, /Files cannot come back[^]*Next step:/, sub);
    assert.equal(filesArg({ files_out: path.join(root, 'x', 'y', 'z') }).files.out.status, 'pending');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('files go to the machine and come back, without links, repos or the executable bit', async () => {
  const from = dir(), to = path.join(dir(), 'new', 'out');
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  put(from, { 'brief.txt': 'read me' });
  const { a, box } = await agent(filesArg({ files_in: from, files_out: to }).files);
  await sendFiles(a);
  assert.equal(fs.readFileSync(path.join(box, 'files-in/brief.txt'), 'utf8'), 'read me');
  put(path.join(box, 'files-out'), { 'site/page.html': 'hi', '.git/config': 'evil', 'big.bin': Buffer.alloc(9_000_000, 200) });
  fs.chmodSync(path.join(box, 'files-out/site/page.html'), 0o755);
  fs.symlinkSync('/etc/passwd', path.join(box, 'files-out/link'));
  await fetchFiles(a, ctx);
  assert.equal(a.files.out.status, 'copied', a.files.out.error);
  assert.equal(a.filesUnsaved, false);
  assert.deepEqual(a.files.out.files.map((f) => f.path), ['big.bin', 'site/page.html']);
  assert.deepEqual(a.files.out.skipped, [{ path: '.git/config', reason: 'it is in a .git folder' }, { path: 'link', reason: 'it is a link' }].map((s) => (s.path === '.git/config' ? { ...s, path: '.git' } : s)));
  assert.ok(fs.readFileSync(path.join(to, 'big.bin')).equals(Buffer.alloc(9_000_000, 200)));
  assert.equal(fs.statSync(path.join(to, 'site/page.html')).mode & 0o111, 0);
  assert.equal(fs.statSync(to).mode & 0o777, 0o700, 'a private folder stays private');
  assert.deepEqual(fs.readdirSync(path.dirname(to)), ['out'], 'no work folder is left');
  assert.deepEqual(fs.readdirSync(box).filter((f) => f.startsWith('.cloudy')), []);
  assert.match(filesText(a), /link \(it is a link\)/);
});

test('an empty folder on the machine is not a failure', async () => {
  const to = path.join(dir(), 'out');
  const { a } = await agent(filesArg({ files_out: to }).files);
  await sendFiles(a);
  await fetchFiles(a, ctx);
  assert.deepEqual([a.files.out.status, a.files.out.files, fs.existsSync(to)], ['copied', [], false]);
});

test('what a hostile or broken machine sends is refused, nothing is written, and a later copy still works', async () => {
  const root = dir(), to = path.join(root, 'out');
  const { a, box } = await agent(filesArg({ files_out: to }).files);
  await sendFiles(a);
  put(path.join(box, 'files-out'), { a: 'ok' });
  const run = a.sandbox.commands.run;
  for (const list of [{ files: [{ path: '../evil', size: 1 }] }, { files: [{ path: 'x', size: -1 }] }, { files: [{ path: 'x', size: 2 ** 40 }] }, { files: 'x' }, { files: [{ path: 'x', size: 1 }] }]) {
    lie(a, list);
    await fetchFiles(a, ctx);
    assert.equal(a.files.out.status, 'failed');
    assert.equal(a.filesUnsaved, true);
    assert.deepEqual(fs.readdirSync(root), []);
    a.sandbox.commands.run = run;
  }
  put(to, { mine: 'keep' }); // the user used the folder meanwhile
  await fetchFiles(a, ctx);
  assert.match(a.files.out.error, /not empty/);
  assert.equal(fs.readFileSync(path.join(to, 'mine'), 'utf8'), 'keep');
  fs.rmSync(to, { recursive: true });
  await fetchFiles(a, ctx);
  assert.equal(a.files.out.status, 'copied');
  assert.equal(fs.readFileSync(path.join(to, 'a'), 'utf8'), 'ok');
});

test('a files-out folder that is a link on the machine is refused with the reason', async () => {
  const { a, box } = await agent(filesArg({ files_out: path.join(dir(), 'out') }).files);
  await sendFiles(a);
  fs.rmdirSync(path.join(box, 'files-out'));
  fs.symlinkSync('/etc', path.join(box, 'files-out'));
  await fetchFiles(a, ctx);
  assert.equal(a.files.out.error, 'it is not a folder');
});

test('a folder that cannot be read fails the copy instead of being skipped', { skip: process.getuid?.() === 0 }, () => {
  const from = dir();
  put(from, { 'closed/report': 'x' });
  fs.chmodSync(path.join(from, 'closed'), 0);
  try { assert.throws(() => pack(deps, badPath, from, undefined, limits), /closed could not be read/); }
  finally { fs.chmodSync(path.join(from, 'closed'), 0o755); }
});

test('a copy with no time left, or a machine that stops answering, fails and keeps the files', async () => {
  const { a } = await agent(filesArg({ files_out: path.join(dir(), 'out') }).files);
  await sendFiles(a);
  await fetchFiles(a, ctx, Date.now() - 1);
  assert.match(a.files.out.error, /no time left/);
  a.sandbox.files.write = () => new Promise(() => {});
  await fetchFiles(a, ctx, Date.now() + 300);
  assert.deepEqual([a.files.out.error, a.filesUnsaved], ['the copy took too long', true]);
});
