import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NAME_MAX = 128;
// Darwin sockaddr_un.sun_path is 104 bytes including NUL; Linux UNIX_PATH_MAX is 108.
export const UNIX_SOCKET_PATH_MAX = process.platform === 'darwin' ? 103 : 107;
// First idle-close after listen must outlast startNamedSession's default wait, so a
// waiter can attach even when the parent's event loop is delayed. After the first
// client disconnects, idleCheckMs applies as before.
export const NAMED_SESSION_STARTUP_GRACE_MS = 10_000;
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const hash = (s) => createHash('sha256').update(s).digest('hex');
function socketDirFor(dirName) {
  const underTmpdir = join(tmpdir(), dirName);
  if (process.platform === 'win32' || Buffer.byteLength(join(underTmpdir, 's')) <= UNIX_SOCKET_PATH_MAX) return underTmpdir;
  // dirName is always `cc-<8 hex>-<28 hex>` (40 bytes). `/tmp/<40>/s` is 47 bytes,
  // under Darwin's 103 and Linux's 107, so a hashed `/tmp/cc-<16>` name is unused.
  return join('/tmp', dirName);
}

function socketDirUnusable(dir, why) {
  return new Error(`Named session socket directory ${dir} ${why}; the session cannot start.`);
}

function privateDirCheck(dir, st) {
  if (st.isSymbolicLink()) throw socketDirUnusable(dir, 'is a symlink');
  if (!st.isDirectory()) throw socketDirUnusable(dir, 'is not a directory');
  if (process.getuid && st.uid !== process.getuid()) {
    throw socketDirUnusable(dir, `is owned by another user (uid ${st.uid})`);
  }
}

function chmodOwnedDirectory(dir, expected) {
  const noFollow = constants.O_NOFOLLOW;
  if (noFollow) {
    let fd;
    try {
      fd = openSync(dir, (constants.O_RDONLY ?? 0) | (constants.O_DIRECTORY ?? 0) | noFollow | (constants.O_CLOEXEC ?? 0));
    } catch (e) {
      let st;
      try { st = lstatSync(dir); } catch { throw e; }
      privateDirCheck(dir, st);
      throw e;
    }
    try {
      const st = fstatSync(fd);
      if (st.dev !== expected.dev || st.ino !== expected.ino) throw socketDirUnusable(dir, 'changed during setup');
      if (process.getuid && st.uid !== process.getuid()) throw socketDirUnusable(dir, `is owned by another user (uid ${st.uid})`);
      fchmodSync(fd, 0o700);
      const after = fstatSync(fd);
      if ((after.mode & 0o077) || after.uid !== st.uid || after.dev !== st.dev || after.ino !== st.ino) {
        throw socketDirUnusable(dir, 'is not private to this user');
      }
    } finally {
      closeSync(fd);
    }
    return;
  }
  chmodSync(dir, 0o700);
  const after = lstatSync(dir);
  if (after.dev !== expected.dev || after.ino !== expected.ino || after.isSymbolicLink() || !after.isDirectory()) {
    throw socketDirUnusable(dir, 'changed during setup');
  }
  privateDirCheck(dir, after);
  if (after.mode & 0o077) throw socketDirUnusable(dir, 'is not private to this user');
}

function ensurePrivateSocketDir(paths) {
  const dir = paths.socketDir;
  let st;
  try {
    st = lstatSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!st) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      try { privateDirCheck(dir, lstatSync(dir)); } catch (checkErr) {
        if (checkErr.message?.startsWith('Named session socket directory')) throw checkErr;
      }
      throw e;
    }
    st = lstatSync(dir);
  }
  privateDirCheck(dir, st);
  chmodOwnedDirectory(dir, st);
}

function validateName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > NAME_MAX || /[\/\\\0-\x1f\x7f]/.test(name)) {
    throw new Error(`Invalid session name; use 1-${NAME_MAX} printable characters without slashes.`);
  }
  return name;
}

export function sessionPaths({ name, repo, home = homedir(), uid = process.getuid?.() ?? userInfo().username }) {
  validateName(name);
  if (typeof repo !== 'string' || !repo.trim()) throw new Error('A repo path is required for a named session.');
  const root = canonicalRepoPath(repo);
  const userHome = resolve(home);
  const key = hash(`${uid}\0${userHome}\0${name}\0${root}`);
  const state = join(userHome, '.config', 'cloudy-cloud', 'sessions');
  // Keep the Unix socket under sockaddr_un's path cap. macOS tmpdir() is often already
  // ~50–70 bytes (/var/folders/…/T, or /private/var/… after realpath); a nested TMPDIR
  // (tests, IDEs) overflows 104 bytes. Fall back to /tmp, same as the SSH control socket.
  const socketDir = socketDirFor(`cc-${hash(String(uid)).slice(0, 8)}-${key.slice(0, 28)}`);
  const socket = join(socketDir, 's');
  return { name, repo: root, key, socketDir, socket, metadata: join(state, `${key}.json`), lock: join(state, `${key}.lock`) };
}

export function canonicalRepoPath(repo) {
  try {
    const root = realpathSync(repo);
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
    return root;
  } catch {
    throw new Error('The named session repo path must exist and be a directory.');
  }
}

const tryConnect = (socketPath) => new Promise((resolve) => {
  const socket = createConnection(socketPath);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});

function safeUnlink(paths, file) {
  if (file !== paths.socket && file !== paths.metadata && file !== paths.lock) return;
  try { rmSync(file); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
    throw e;
  }
}

function ownedSocketDirStat(dir) {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid && st.uid !== process.getuid())) return null;
    return st;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function metadata(paths) {
  try { return JSON.parse(readFileSync(paths.metadata, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`Cannot read named session metadata: ${e.message}`); }
}

function ownerSocketPaths(paths, m) {
  if (!m?.socket) return paths; // Legacy owners use the client's TMPDIR-derived socket location.
  if (typeof m.socket !== 'string' || !m.socket.startsWith('/') || resolve(m.socket) !== m.socket || m.socket.split('/').at(-1) !== 's') {
    throw new Error('Named session metadata contains an invalid owner socket path.');
  }
  const socketDir = dirname(m.socket);
  if (socketDir.split('/').at(-1) !== paths.socketDir.split('/').at(-1)) throw new Error('Named session owner socket does not match this session.');
  let dirStat;
  try { dirStat = lstatSync(socketDir); } catch (e) { if (e.code === 'ENOENT') return { ...paths, socketDir, socket: m.socket }; throw e; }
  if (!dirStat.isDirectory() || (process.getuid && dirStat.uid !== process.getuid()) || (dirStat.mode & 0o077)) {
    throw new Error('Named session owner socket directory is not private to this user.');
  }
  try {
    const socketStat = lstatSync(m.socket);
    if (!socketStat.isSocket() || (process.getuid && socketStat.uid !== process.getuid()) || (socketStat.mode & 0o077)) {
      throw new Error('Named session owner socket is not private to this user.');
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { ...paths, socketDir, socket: m.socket };
}

function clearStale(paths, m = metadata(paths), socketPaths = ownerSocketPaths(paths, m)) {
  if (m && Number.isInteger(m.pid) && isAlive(m.pid)) return false;
  const tryRemoveSocketDir = (dir) => {
    if (!ownedSocketDirStat(dir)) return;
    try { rmdirSync(dir); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTEMPTY') return;
      throw e;
    }
  };
  // Unlink s only when the parent is a real directory we own. Otherwise rmSync
  // follows a planted symlink or ENOTDIR/EACCES on a file at socketDir.
  if (ownedSocketDirStat(socketPaths.socketDir)) safeUnlink(socketPaths, socketPaths.socket);
  safeUnlink(paths, paths.metadata);
  tryRemoveSocketDir(socketPaths.socketDir);
  if (socketPaths.socketDir !== paths.socketDir) tryRemoveSocketDir(paths.socketDir);
  return true;
}

function probeOwnerPaths(paths) {
  const m = metadata(paths);
  if (!m) return paths;
  try { return ownerSocketPaths(paths, m); } catch { return paths; }
}

async function waitForOwner(paths, timeoutMs = 8000, stopWhenOwnerExited = true, childDead = () => false) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (childDead()) return null;
    const probe = probeOwnerPaths(paths);
    if (await tryConnect(probe.socket)) return probe;
    if (probe.socket !== paths.socket && await tryConnect(paths.socket)) return paths;
    const m = metadata(paths);
    if (stopWhenOwnerExited && m && Number.isInteger(m.pid) && !isAlive(m.pid)) return null;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (childDead()) return null;
  const probe = probeOwnerPaths(paths);
  if (await tryConnect(probe.socket)) return probe;
  return (await tryConnect(paths.socket)) ? paths : null;
}

export async function startNamedSession({ name, repo, home = homedir(), env = process.env, ownerEntry = fileURLToPath(new URL('./server.mjs', import.meta.url)), timeoutMs = 8000, requireExisting = false }) {
  const paths = sessionPaths({ name, repo, home });
  if (requireExisting) {
    const current = metadata(paths);
    if (!current) throw new Error(`No live named session owner exists for run session "${name}"; refusing to start a replacement.`);
    const currentPaths = ownerSocketPaths(paths, current);
    if (!Number.isInteger(current.pid) || !isAlive(current.pid) || !(await tryConnect(currentPaths.socket))) {
      throw new Error(`The named session owner for run session "${name}" is stale or unavailable; refusing to start a replacement.`);
    }
    return currentPaths;
  }
  mkdirSync(dirname(paths.metadata), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(paths.metadata), 0o700); } catch { /* best effort on platforms without chmod */ }
  const current = metadata(paths);
  const currentPaths = ownerSocketPaths(paths, current);
  if (currentPaths.socket === paths.socket) ensurePrivateSocketDir(paths);
  if (await tryConnect(currentPaths.socket)) return currentPaths;
  if (current && Number.isInteger(current.pid) && isAlive(current.pid)) {
    const ready = await waitForOwner(currentPaths, timeoutMs);
    if (ready) return ready;
    throw new Error(`Named session "${name}" has a live owner process but its socket is unavailable.`);
  }

  let lockFd;
  try {
    lockFd = openSync(paths.lock, 'wx', 0o600);
    writeFileSync(lockFd, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const ready = await waitForOwner(paths, timeoutMs, false);
    if (ready) return ready;
    let lock;
    for (let i = 0; i < 10 && !lock?.pid; i++) {
      try { lock = JSON.parse(readFileSync(paths.lock, 'utf8')); } catch { lock = null; }
      if (!lock?.pid) await new Promise((r) => setTimeout(r, 50));
    }
    if (!lock?.pid || !isAlive(lock.pid)) {
      safeUnlink(paths, paths.lock);
      return startNamedSession({ name, repo, home, env, ownerEntry, timeoutMs });
    }
    throw new Error(`Timed out waiting for named session "${name}" to start.`);
  }

  try {
    if (await tryConnect(paths.socket)) return paths;
    const existing = metadata(paths);
    const existingPaths = ownerSocketPaths(paths, existing);
    if (existingPaths.socket !== paths.socket && await tryConnect(existingPaths.socket)) return existingPaths;
    if (existing && Number.isInteger(existing.pid) && isAlive(existing.pid)) {
      const ready = await waitForOwner(existingPaths, timeoutMs);
      if (ready) return ready;
      throw new Error(`Named session "${name}" has a live owner process but its socket is unavailable.`);
    }
    clearStale(paths, existing, existingPaths);
    ensurePrivateSocketDir(paths);
    const child = spawn(process.execPath, [ownerEntry, '--session-owner', '--session', name, '--repo', paths.repo], {
      detached: true, stdio: 'ignore', env: { ...env, CLOUDY_CLOUD_SESSION_HOME: home }, cwd: paths.repo,
    });
    let spawnError;
    let childDead = false;
    child.once('error', (e) => { spawnError = e; childDead = true; });
    child.once('exit', () => { childDead = true; });
    child.unref();
    const ready = await waitForOwner(paths, timeoutMs, true, () => childDead);
    if (ready) return ready;
    try { child.kill('SIGTERM'); } catch { /* startup process may already have exited */ }
    const m = metadata(paths);
    throw new Error(m?.error || (spawnError ? `Could not start named session owner: ${spawnError.message}` : `Named session "${name}" owner did not open its private socket.`));
  } finally {
    closeSync(lockFd);
    safeUnlink(paths, paths.lock);
  }
}

export class SocketTransport {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.onmessage = undefined;
    this.onerror = undefined;
    this.onclose = undefined;
    this.started = false;
  }

  async start() {
    if (this.started) return;
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk) => {
      this.buffer += chunk;
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        try { this.onmessage?.(JSON.parse(line)); } catch (e) { this.onerror?.(e); }
      }
    });
    this.socket.on('error', (e) => this.onerror?.(e));
    this.socket.on('close', () => { this.started = false; this.onclose?.(); });
    this.started = true;
  }

  async send(message) {
    if (!this.socket || this.socket.destroyed) throw new Error('Named session transport is not connected.');
    await new Promise((resolve, reject) => this.socket.write(`${JSON.stringify(message)}\n`, (e) => e ? reject(e) : resolve()));
  }

  async close() {
    if (!this.socket) return;
    this.socket.end();
    this.socket = null;
    this.started = false;
  }
}

export class NamedSessionTransport extends SocketTransport {
  constructor(paths, options) {
    super(null);
    this.paths = paths;
    this.options = options;
  }

  async start() {
    if (this.started) return;
    this.paths = await startNamedSession(this.options);
    await new Promise((resolve, reject) => {
      const socket = createConnection(this.paths.socket);
      this.socket = socket;
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    await super.start();
  }
}

export async function createNamedSessionTransport(options) {
  const paths = sessionPaths(options);
  return new NamedSessionTransport(paths, options);
}

export async function bridgeNamedSessionStdio(options, { input = process.stdin, output = process.stdout, error = process.stderr } = {}) {
  const paths = await startNamedSession(options);
  const socket = createConnection(paths.socket);
  socket.once('error', (e) => { error.write(`cloudy-cloud: named session connection failed: ${e.message}\n`); process.exitCode = 1; });
  socket.once('connect', () => {
    input.pipe(socket);
    socket.pipe(output);
  });
  input.once('end', () => socket.end());
  socket.once('close', () => {
    if (!input.destroyed) { input.unpipe(socket); input.pause(); }
    output.end();
  });
  return socket;
}

function writeMetadata(paths, value) {
  mkdirSync(dirname(paths.metadata), { recursive: true, mode: 0o700 });
  const temp = `${paths.metadata}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, paths.metadata);
}

export async function serveNamedSession({ name, repo, home = process.env.CLOUDY_CLOUD_SESSION_HOME || homedir(), owner, deps, onConnection, onClose, idleCheckMs = 30_000 }) {
  const paths = sessionPaths({ name, repo, home });
  mkdirSync(dirname(paths.metadata), { recursive: true, mode: 0o700 });
  clearStale(paths);
  ensurePrivateSocketDir(paths);
  const clients = new Set();
  let idleTimer;
  let closed = false;
  let ownerMetadata = { name, repo: paths.repo, pid: process.pid, owner, socket: paths.socket, startedAt: Date.now(), placements: [] };
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    for (const socket of clients) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    safeUnlink(paths, paths.socket);
    try { rmdirSync(paths.socketDir); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e; }
    const m = metadata(paths);
    if (m?.pid === process.pid) safeUnlink(paths, paths.metadata);
    await onClose?.();
  };
  const scheduleIdleCheck = (ms = idleCheckMs) => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!clients.size && !deps.open?.size) void close();
      else if (!closed) scheduleIdleCheck();
    }, ms);
    idleTimer.unref?.();
  };
  const server = createServer((socket) => {
    clients.add(socket);
    clearTimeout(idleTimer);
    onConnection?.(socket);
    socket.on('close', () => { clients.delete(socket); scheduleIdleCheck(); });
  });
  // Record the owner before listen so a waiter that connects as soon as the
  // socket exists can already read pid and socket path from metadata.
  writeMetadata(paths, ownerMetadata);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.socket, () => { server.removeListener('error', reject); resolve(); });
    });
    chmodSync(paths.socket, 0o600);
  } catch (e) {
    for (const socket of clients) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    safeUnlink(paths, paths.socket);
    if (metadata(paths)?.pid === process.pid) safeUnlink(paths, paths.metadata);
    try { rmdirSync(paths.socketDir); } catch { /* the next startup checks the owned path */ }
    throw e;
  }
  scheduleIdleCheck(Math.max(idleCheckMs, NAMED_SESSION_STARTUP_GRACE_MS));
  return {
    paths, server, close,
    recordPlacement: ({ provider, machine, id, branch, root }) => {
      if (typeof provider !== 'string' || typeof machine !== 'string' || !provider || !machine) return;
      const placement = { provider, machine, ...(typeof id === 'string' && { id }), ...(typeof branch === 'string' && { branch }), workspace: typeof root === 'string' ? resolve(root) : paths.repo };
      ownerMetadata = { ...ownerMetadata, placements: [...ownerMetadata.placements.filter((p) => p.id !== placement.id && p.machine !== machine), placement] };
      writeMetadata(paths, ownerMetadata);
    },
  };
}
