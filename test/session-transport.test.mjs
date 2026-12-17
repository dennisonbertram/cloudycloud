import './tmp-cleanup.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalRepoPath, createNamedSessionTransport, sessionPaths, startNamedSession, serveNamedSession, UNIX_SOCKET_PATH_MAX } from '../src/session-transport.mjs';
import { parseServerArgs } from '../src/session-args.mjs';

const home = '/tmp/cloudy-cloud-home';
const openSockets = new Set();
const ownerPids = new Set();
after(() => {
  for (const socket of openSockets) socket.destroy();
  for (const pid of ownerPids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already closed */ } }
});

async function withTmpdir(path, fn) {
  const previous = process.env.TMPDIR;
  try { process.env.TMPDIR = path; return await fn(); }
  finally { process.env.TMPDIR = previous; }
}

test('named sessions use a private, collision-resistant owner path scoped to the repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-paths-'));
  const alpha = join(root, 'alpha'), beta = join(root, 'beta'), alias = join(root, 'alpha-link');
  mkdirSync(alpha); mkdirSync(beta); symlinkSync(alpha, alias);
  try {
    const a = sessionPaths({ name: 'work session', repo: alpha, home });
    const same = sessionPaths({ name: 'work session', repo: alpha, home });
    const symlink = sessionPaths({ name: 'work session', repo: alias, home });
    const otherRepo = sessionPaths({ name: 'work session', repo: beta, home });
    const otherName = sessionPaths({ name: 'other', repo: alpha, home });
    const otherHome = sessionPaths({ name: 'work session', repo: alpha, home: '/tmp/isolated-home' });
    assert.deepEqual(a, same);
    assert.deepEqual(a, symlink);
    assert.equal(canonicalRepoPath(alias), canonicalRepoPath(alpha));
    assert.notEqual(a.socket, otherRepo.socket);
    assert.notEqual(a.socket, otherName.socket);
    assert.notEqual(a.socket, otherHome.socket);
    assert.match(a.socket, /\/cc-[a-f0-9]{8}-[a-f0-9]{28}\/s$/);
    assert.match(a.metadata, /^\/tmp\/cloudy-cloud-home\/\.config\/cloudy-cloud\/sessions\/[a-f0-9]{64}\.json$/);
    assert.throws(() => canonicalRepoPath(join(root, 'missing')), /must exist and be a directory/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('named session names reject blank, path-like, and control-character input', () => {
  for (const name of ['', '../escape', 'a/b', 'bad\nname']) {
    assert.throws(() => sessionPaths({ name, repo: '/work/alpha', home }), /session name/i);
  }
});

test('named session sockets fall back to /tmp when TMPDIR would exceed the Unix path limit', async () => {
  const longTmp = mkdtempSync(join('/tmp', `${'n'.repeat(70)}-`));
  const repo = join(longTmp, 'repo');
  mkdirSync(repo);
  const previous = process.env.TMPDIR;
  let owner;
  try {
    process.env.TMPDIR = longTmp;
    const overflow = join(longTmp, 'cc-xxxxxxxx-xxxxxxxxxxxxxxxxxxxxxxxxxxxx', 's');
    assert.ok(Buffer.byteLength(overflow) > UNIX_SOCKET_PATH_MAX, `fixture TMPDIR is not long enough: ${Buffer.byteLength(overflow)} bytes`);
    const paths = sessionPaths({ name: 'work', repo, home: join(longTmp, 'home') });
    assert.match(paths.socket, /^\/tmp\/cc-[a-f0-9]{8}-[a-f0-9]{28}\/s$/);
    assert.ok(Buffer.byteLength(paths.socket) <= UNIX_SOCKET_PATH_MAX, `socket path is ${Buffer.byteLength(paths.socket)} bytes: ${paths.socket}`);
    owner = await serveNamedSession({ name: 'work', repo, home: join(longTmp, 'home'), deps: { open: new Set() }, idleCheckMs: 60_000 });
    assert.equal(owner.paths.socket, paths.socket);
    await new Promise((resolve, reject) => {
      const socket = createConnection(owner.paths.socket);
      socket.once('connect', () => { socket.end(); resolve(); });
      socket.once('error', reject);
    });
  } finally {
    process.env.TMPDIR = previous;
    await owner?.close();
    rmSync(longTmp, { recursive: true, force: true });
  }
});

test('named session refuses a planted symlink and does not chmod the target', async () => {
  const longTmp = mkdtempSync(join('/tmp', `${'n'.repeat(70)}-`));
  const repo = join(longTmp, 'repo'), userHome = join(longTmp, 'home'), victim = mkdtempSync('/tmp/cc-symlink-victim-');
  mkdirSync(repo);
  chmodSync(victim, 0o755);
  const before = lstatSync(victim).mode;
  const originalTmp = process.env.TMPDIR;
  let planted;
  try {
    process.env.TMPDIR = longTmp;
    const paths = sessionPaths({ name: 'sym', repo, home: userHome });
    planted = paths.socketDir;
    assert.match(planted, /^\/tmp\/cc-[a-f0-9]{8}-[a-f0-9]{28}$/);
    symlinkSync(victim, planted);
    await assert.rejects(
      serveNamedSession({ name: 'sym', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 60_000 }),
      /is a symlink.*cannot start/,
    );
    await assert.rejects(
      startNamedSession({ name: 'sym', repo, home: userHome, timeoutMs: 100 }),
      /is a symlink.*cannot start/,
    );
    assert.equal(lstatSync(victim).mode, before);
    assert.equal(lstatSync(victim).mode & 0o777, 0o755);
    assert.ok(lstatSync(planted).isSymbolicLink());
  } finally {
    process.env.TMPDIR = originalTmp;
    if (planted) try { rmSync(planted); } catch { /* leftover squat link */ }
    rmSync(victim, { recursive: true, force: true });
    rmSync(longTmp, { recursive: true, force: true });
  }
});

test('named session says the /tmp dir is owned by someone else instead of throwing EPERM', async () => {
  const longTmp = mkdtempSync(join('/tmp', `${'n'.repeat(70)}-`));
  const repo = join(longTmp, 'repo'), userHome = join(longTmp, 'home');
  mkdirSync(repo);
  const originalTmp = process.env.TMPDIR;
  const origGetuid = process.getuid;
  const realUid = origGetuid();
  const fakeUid = realUid + 1;
  let planted;
  try {
    process.env.TMPDIR = longTmp;
    process.getuid = () => fakeUid;
    planted = sessionPaths({ name: 'taken', repo, home: userHome }).socketDir;
    process.getuid = origGetuid;
    mkdirSync(planted, { recursive: true, mode: 0o755 });
    chmodSync(planted, 0o755);
    writeFileSync(join(planted, 'keep'), 'x');
    const before = lstatSync(planted).mode;
    process.getuid = () => fakeUid;
    await assert.rejects(
      serveNamedSession({ name: 'taken', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 60_000 }),
      new RegExp(`owned by another user \\(uid ${realUid}\\).*cannot start`),
    );
    process.getuid = origGetuid;
    assert.equal(lstatSync(planted).mode, before);
    assert.equal(lstatSync(planted).mode & 0o777, 0o755);
  } finally {
    process.env.TMPDIR = originalTmp;
    process.getuid = origGetuid;
    if (planted) rmSync(planted, { recursive: true, force: true });
    rmSync(longTmp, { recursive: true, force: true });
  }
});

test('named session starts when a leftover file sits in its own socket dir', async () => {
  const longTmp = mkdtempSync(join('/tmp', `${'n'.repeat(70)}-`));
  const repo = join(longTmp, 'repo'), userHome = join(longTmp, 'home');
  mkdirSync(repo);
  const originalTmp = process.env.TMPDIR;
  let owner, socketDir;
  try {
    process.env.TMPDIR = longTmp;
    const paths = sessionPaths({ name: 'leftover', repo, home: userHome });
    socketDir = paths.socketDir;
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(socketDir, '.DS_Store'), 'x');
    writeFileSync(paths.socket, 'stale socket');
    owner = await serveNamedSession({ name: 'leftover', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 60_000 });
    assert.equal(lstatSync(join(socketDir, '.DS_Store')).isFile(), true);
    assert.equal(lstatSync(paths.socket).isSocket(), true);
    await new Promise((resolve, reject) => {
      const socket = createConnection(owner.paths.socket);
      socket.once('connect', () => { socket.end(); resolve(); });
      socket.once('error', reject);
    });
  } finally {
    process.env.TMPDIR = originalTmp;
    await owner?.close();
    if (socketDir) rmSync(socketDir, { recursive: true, force: true });
    rmSync(longTmp, { recursive: true, force: true });
  }
});

test('named session refuses a regular file at the socket dir instead of ENOTDIR', async () => {
  const longTmp = mkdtempSync(join('/tmp', `${'n'.repeat(70)}-`));
  const repo = join(longTmp, 'repo'), userHome = join(longTmp, 'home');
  mkdirSync(repo);
  const originalTmp = process.env.TMPDIR;
  let planted;
  try {
    process.env.TMPDIR = longTmp;
    planted = sessionPaths({ name: 'file-squat', repo, home: userHome }).socketDir;
    writeFileSync(planted, 'not a directory');
    await assert.rejects(
      serveNamedSession({ name: 'file-squat', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 60_000 }),
      /is not a directory.*cannot start/,
    );
    await assert.rejects(
      startNamedSession({ name: 'file-squat', repo, home: userHome, timeoutMs: 100 }),
      /is not a directory.*cannot start/,
    );
    assert.equal(lstatSync(planted).isFile(), true);
  } finally {
    process.env.TMPDIR = originalTmp;
    if (planted) try { rmSync(planted); } catch { /* leftover squat file */ }
    rmSync(longTmp, { recursive: true, force: true });
  }
});

test('named clients reconnect through the live owner socket when TMPDIR differs', async () => {
  const dir = mkdtempSync('/tmp/cc-cross-tmp-');
  const repo = join(dir, 'repo'), userHome = join(dir, 'home'), ownerTmp = join(dir, 'owner-tmp'), clientTmp = join(dir, 'client-tmp');
  mkdirSync(repo); mkdirSync(ownerTmp); mkdirSync(clientTmp);
  const originalTmp = process.env.TMPDIR;
  let owner;
  try {
    process.env.TMPDIR = ownerTmp;
    owner = await serveNamedSession({ name: 'shared', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 60_000 });
    process.env.TMPDIR = clientTmp;
    const client = await createNamedSessionTransport({ name: 'shared', repo, home: userHome, timeoutMs: 100 });
    await client.start();
    assert.equal(client.paths.socket, owner.paths.socket);
    await client.close();
    chmodSync(owner.paths.socketDir, 0o755);
    await assert.rejects(startNamedSession({ name: 'shared', repo, home: userHome, timeoutMs: 100 }), /not private to this user/);
    chmodSync(owner.paths.socketDir, 0o700);
  } finally {
    process.env.TMPDIR = originalTmp;
    await owner?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy named session metadata still reconnects through the local socket path', async () => {
  const dir = mkdtempSync('/tmp/cc-legacy-session-');
  const repo = join(dir, 'repo'), userHome = join(dir, 'home');
  const originalTmp = process.env.TMPDIR;
  mkdirSync(repo);
  let owner;
  try {
    process.env.TMPDIR = '/tmp';
    owner = await serveNamedSession({ name: 'legacy', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 60_000 });
    const record = JSON.parse(readFileSync(owner.paths.metadata, 'utf8'));
    delete record.socket;
    writeFileSync(owner.paths.metadata, JSON.stringify(record));
    const connected = await startNamedSession({ name: 'legacy', repo, home: userHome, timeoutMs: 100 });
    assert.equal(connected.socket, owner.paths.socket);
  } finally {
    process.env.TMPDIR = originalTmp;
    await owner?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('named session owner does not idle-exit before the first client attaches', async () => {
  const dir = mkdtempSync('/tmp/cc-startup-idle-');
  const repo = join(dir, 'repo'), userHome = join(dir, 'home');
  mkdirSync(repo);
  const originalTmp = process.env.TMPDIR;
  let owner;
  try {
    process.env.TMPDIR = '/tmp';
    owner = await serveNamedSession({ name: 'grace', repo, home: userHome, deps: { open: new Set() }, idleCheckMs: 50 });
    // Longer than idleCheckMs, shorter than NAMED_SESSION_STARTUP_GRACE_MS.
    await new Promise((r) => setTimeout(r, 200));
    await new Promise((resolve, reject) => {
      const socket = createConnection(owner.paths.socket);
      socket.once('connect', () => { socket.end(); resolve(); });
      socket.once('error', reject);
    });
  } finally {
    process.env.TMPDIR = originalTmp;
    await owner?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('named session start fails promptly if the owner process exits before it listens', async () => {
  const dir = mkdtempSync('/tmp/cc-crash-owner-');
  const repo = join(dir, 'repo'), userHome = join(dir, 'home');
  mkdirSync(repo);
  const crashing = join(dir, 'crash-owner.mjs');
  writeFileSync(crashing, 'process.exit(1);\n');
  const originalTmp = process.env.TMPDIR;
  try {
    process.env.TMPDIR = '/tmp';
    const started = Date.now();
    await assert.rejects(
      startNamedSession({ name: 'crash', repo, home: userHome, ownerEntry: crashing, timeoutMs: 8000 }),
      /did not open its private socket|Could not start named session owner/,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `owner crash should fail promptly, took ${elapsed}ms`);
  } finally {
    process.env.TMPDIR = originalTmp;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-server accepts workspace binding and named owner mode without changing default stdio options', () => {
  assert.deepEqual(parseServerArgs([]), { session: undefined, repo: undefined, owner: false });
  assert.deepEqual(parseServerArgs(['--repo', '/work/project']), { session: undefined, repo: '/work/project', owner: false });
  assert.deepEqual(parseServerArgs(['--session', 'shared', '--repo', '/work/project']), { session: 'shared', repo: '/work/project', owner: false });
  assert.deepEqual(parseServerArgs(['--session-owner', '--session', 'shared', '--repo', '/work/project']), { session: 'shared', repo: '/work/project', owner: true });
  assert.throws(() => parseServerArgs(['--session']), /requires a value/);
  assert.throws(() => parseServerArgs(['--unknown']), /Unknown mcp-server option/);
  assert.throws(() => parseServerArgs(['--session-owner', '--session', 'shared']), /requires --session and --repo/);
});

function connect(paths) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(paths.socket);
    openSockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '', id = 0;
    const pending = new Map();
    const client = {
      socket,
      request(method, params = {}) {
        const requestId = ++id;
        return new Promise((done, fail) => {
          const timer = setTimeout(() => { pending.delete(requestId); fail(new Error(`timed out: ${method}`)); }, 5000);
          pending.set(requestId, (message) => { clearTimeout(timer); done(message); });
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
        });
      },
      notify(method, params = {}) { socket.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); },
      async close() { openSockets.delete(socket); socket.end(); await new Promise((r) => socket.once('close', r)); },
    };
    socket.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line);
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    });
    socket.once('connect', async () => {
      try {
        const init = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'session-regression', version: '1' } });
        assert.equal(init.result.protocolVersion, '2025-11-25');
        client.notify('notifications/initialized');
        resolve(client);
      } catch (e) { socket.destroy(); reject(e); }
    });
    socket.once('error', reject);
  });
}

const call = async (client, name, args = {}, id = undefined) => {
  const response = await client.request('tools/call', { name, arguments: args }, id);
  assert.ok(response.result, JSON.stringify(response));
  return response.result.content?.[0]?.text ?? '';
};

test('a subprocess named owner preserves workers across disconnects and concurrent client request ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-session-'));
  const repo = join(dir, 'repo');
  const userHome = join(dir, 'home');
  const ownerEntry = fileURLToPath(new URL('../support/session-owner-entry.mjs', import.meta.url));
  const env = { ...process.env, TMPDIR: '/tmp', HOME: userHome, CLOUDY_CLOUD_CONFIG: join(userHome, '.config/cloudy-cloud/env'), NODE_ENV: 'test', CC_TEST_IDLE_MS: '100' };
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: repo, env });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, env });
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, env });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: repo, env });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/test/session-fixture.git'], { cwd: repo, env });

  const [paths, sameOwner] = await withTmpdir('/tmp', async () => {
    const stale = sessionPaths({ name: 'shared', repo, home: userHome });
    mkdirSync(stale.socketDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(stale.metadata), { recursive: true, mode: 0o700 });
    writeFileSync(join(stale.socketDir, '.DS_Store'), 'x');
    writeFileSync(stale.socket, 'stale socket');
    writeFileSync(stale.metadata, JSON.stringify({ pid: 2_147_483_647 }));
    return Promise.all([
      startNamedSession({ name: 'shared', repo, home: userHome, env, ownerEntry }),
      startNamedSession({ name: 'shared', repo, home: userHome, env, ownerEntry }),
    ]);
  });
  assert.equal(sameOwner.socket, paths.socket);
  const metadata = JSON.parse(readFileSync(paths.metadata, 'utf8'));
  ownerPids.add(metadata.pid);
  const first = await connect(paths);
  const started = await call(first, 'cloud_agent', { prompt: 'SLOW shared', description: 'shared session' });
  const id = /agent_id: ([0-9a-f]{8})/.exec(started)?.[1];
  assert.ok(id, started);
  await first.close();

  const second = await connect(paths);
  const [list, concurrentList] = await Promise.all([
    second.request('tools/list'),
    (async () => {
      const third = await connect(paths);
      try { return await third.request('tools/list'); } finally { await third.close(); }
    })(),
  ]);
  assert.ok(list.result.tools.some((tool) => tool.name === 'cloud_agent_result'));
  assert.ok(concurrentList.result.tools.some((tool) => tool.name === 'cloud_agent_result'));
  const waited = await call(second, 'cloud_agent_wait', { agent_ids: [id], timeout_seconds: 5 });
  assert.match(waited, /done SLOW/);
  await second.close();

  const reconnected = await connect(paths);
  const result = await call(reconnected, 'cloud_agent_result', { agent_id: id });
  assert.match(result, /done SLOW/);
  const stopped = await call(reconnected, 'cloud_agent_stop', { agent_ids: [id] });
  assert.match(stopped, /stopped|deleted|not open/i);
  await reconnected.close();

  const until = Date.now() + 4000;
  while (Date.now() < until) {
    try { readFileSync(paths.metadata); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.throws(() => readFileSync(paths.metadata), { code: 'ENOENT' });
  const ownerExitDeadline = Date.now() + 2000;
  let ownerAlive = true;
  while (ownerAlive && Date.now() < ownerExitDeadline) {
    try { process.kill(metadata.pid, 0); } catch (e) { if (e.code === 'ESRCH') ownerAlive = false; else throw e; }
    if (ownerAlive) await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(ownerAlive, false, 'named owner should exit after its final worker is stopped');
  ownerPids.delete(metadata.pid);
  rmSync(dir, { recursive: true, force: true });
});
