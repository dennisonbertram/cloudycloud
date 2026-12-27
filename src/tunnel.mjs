// SSH to a rented server. Each server has its own directory with a key pair and a known_hosts file, and your own SSH settings are
// not used. The host service is reached through one SSH connection for each program, forwarded to a private socket.
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PORT } from './hosts.mjs';

const OPEN_MS = 30_000;
const fail = (code, message) => Object.assign(new Error(message), { code });
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
const size = (f) => { try { return statSync(f).size; } catch { return 0; } };

export async function makeKey(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!size(join(dir, 'id.pub'))) await promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'cloudycloud', '-f', join(dir, 'id')]);
  return readFileSync(join(dir, 'id.pub'), 'utf8').trim();
}

// Once the server's identity is saved, a different one is refused: the address may belong to another customer now.
export const knows = (dir) => size(join(dir, 'known_hosts')) > 0;
const options = ({ dir, port = 22, knownHosts = 'known_hosts' }) => ['-F', '/dev/null', '-T', '-i', join(dir, 'id'), '-p', String(port),
  '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
  '-o', `UserKnownHostsFile="${join(dir, knownHosts)}"`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no',
  '-o', `StrictHostKeyChecking=${size(join(dir, knownHosts)) > 0 ? 'yes' : 'accept-new'}`];

const why = (name, stderr) => (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(stderr)
  ? fail('host_changed', `The computer at the address of ${name} is not the server that Cloudy Cloud set up. Nothing was sent to it.\nNext step: cloudycloud servers release ${name}`)
  : fail('transient', `${name} cannot be reached over SSH: ${stderr.trim().split('\n').pop()?.slice(-200) || 'no answer'}.`));

// Runs one command with `input` on its standard input. onLine gets each line of output as it arrives.
export function sshRun(target, command, { name = target.address, input = '', onLine, timeoutMs, signal, spawn = nodeSpawn } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const child = spawn('ssh', [...options(target), `${target.user}@${target.address}`, command], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', rest = '', ended;
    const end = (e) => { ended ??= e; child.kill(); };
    const timer = timeoutMs && setTimeout(() => end(fail('timeout', `${name} did not finish in ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    const stop = () => end(aborted());
    const clear = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; const lines = (rest + s).split('\n'); rest = lines.pop(); for (const l of lines) onLine?.(l); });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-8000); });
    child.stdin.on('error', () => {}); // the command may end before it has read everything
    child.on('error', (e) => { clear(); reject(fail('no_ssh', `The ssh program could not be started: ${e.message}.`)); });
    child.on('close', (code) => {
      clear();
      if (rest) onLine?.(rest);
      if (ended) reject(ended); else if (code === 255 || code === null) reject(why(name, stderr)); else resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

const tunnels = new Map(); // server directory -> Promise<socket path>
const closers = new Set();
export const closeTunnels = () => { for (const close of [...closers]) close(); };
process.on('exit', closeTunnels);

// Resolves the socket that leads to the host service. The remote `cat` ends when this program ends, however it ends, and the
// connection with it.
export function openTunnel({ ssh, name }, { spawn = nodeSpawn } = {}) {
  const has = tunnels.get(ssh.dir);
  if (has) return has;
  const made = new Promise((resolve, reject) => {
    // Without a saved identity nothing proves whose computer this is, and requests carry keys.
    if (!knows(ssh.dir)) return reject(fail('transient', `The setup of ${name} did not finish.\nNext step: cloudycloud servers resume ${name}`));
    const dir = mkdtempSync('/tmp/cc-tunnel-'), socket = join(dir, 's'); // a socket path may have only about 100 characters
    const child = spawn('ssh', [...options(ssh), '-o', 'ExitOnForwardFailure=yes', '-L', `${socket}:127.0.0.1:${PORT}`, `${ssh.user}@${ssh.address}`, 'echo ready; exec cat'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    const close = () => { closers.delete(close); if (tunnels.get(ssh.dir) === made) tunnels.delete(ssh.dir); child.kill(); rmSync(dir, { recursive: true, force: true }); };
    closers.add(close);
    const timer = setTimeout(() => { reject(fail('transient', `${name} did not answer over SSH.`)); close(); }, OPEN_MS);
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-8000); });
    child.stdin.on('error', () => {});
    child.stdout.once('data', () => { clearTimeout(timer); child.unref(); for (const s of child.stdio) s.unref?.(); resolve(socket); });
    child.on('error', (e) => { clearTimeout(timer); close(); reject(fail('no_ssh', `The ssh program could not be started: ${e.message}.`)); });
    child.on('close', () => { clearTimeout(timer); close(); reject(why(name, stderr)); });
  });
  tunnels.set(ssh.dir, made);
  made.catch(() => { if (tunnels.get(ssh.dir) === made) tunnels.delete(ssh.dir); });
  return made;
}
