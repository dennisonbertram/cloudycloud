// Hosts: your own computers that run sandboxes for Cloudy Cloud. What both sides share: the saved list on the computer that
// uses hosts (CLOUDY_CLOUD_HOSTS in the env file), the registration code, and the state file of the host service.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';

export const API = 1; // raise it when a client and a host service of different versions cannot work together
export const PORT = 7717;
export const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const CODE_MINUTES = 10;

// CLOUDY_CLOUD_HOSTS=name|address:port|key[|ssh:user],... The key is a secret: never print an entry. With `ssh`, the host is a
// rented server: its service listens only on the server itself and is reached through SSH, with the files in serversDir()/name.
const ENTRY = /^([a-z0-9-]{1,30})\|((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})\|(cch_[A-Za-z0-9_-]{43})(?:\|ssh:([a-z_][a-z0-9_-]{0,31}))?$/;
export const serversDir = (env = process.env) => join(dirname(env.CLOUDY_CLOUD_CONFIG || join(homedir(), '.config/cloudy-cloud/env')), 'servers');
export function parseHosts(env = process.env) {
  return String(env.CLOUDY_CLOUD_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s, i) => {
    const m = ENTRY.exec(s);
    if (!m) throw new Error(`CLOUDY_CLOUD_HOSTS entry ${i + 1} is not valid.\nNext step: remove that entry from ~/.config/cloudy-cloud/env, then register the host again: cloudycloud host add NAME CODE`);
    return { name: m[1], address: m[2], port: Number(m[3]), key: m[4], ...(m[5] && { ssh: { user: m[5], address: m[2], dir: join(serversDir(env), m[1]) } }) };
  });
}
export const formatHosts = (hosts) => hosts.map((h) => `${h.name}|${h.address}:${h.port}|${h.key}${h.ssh ? `|ssh:${h.ssh.user}` : ''}`).join(',');

// A registration code carries where the host is and a one-time secret: 4 bytes of address, 2 of port, 12 of secret.
export function makeCode(address, port) {
  const secret = randomBytes(12);
  const head = Buffer.from([...address.split('.').map(Number), port >> 8, port & 255]);
  return { code: Buffer.concat([head, secret]).toString('base64url'), secret: secret.toString('base64url') };
}
export function readCode(code) {
  if (!/^[A-Za-z0-9_-]{24}$/.test(String(code))) return undefined;
  const b = Buffer.from(code, 'base64url');
  return { address: [...b.subarray(0, 4)].join('.'), port: b.readUInt16BE(4), secret: b.subarray(6).toString('base64url') };
}

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const sameHash = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// The host service's own state: { name, port, slots, clients: [{ name, hash, added }], codes: [{ hash, expires }] }. Hashes only.
export const stateFile = (env = process.env) => join(dirname(env.CLOUDY_CLOUD_CONFIG || join(homedir(), '.config/cloudy-cloud/env')), 'host.json');
export function readState(env) {
  try { return { clients: [], codes: [], ...JSON.parse(readFileSync(stateFile(env), 'utf8')) }; }
  catch (e) { if (e.code === 'ENOENT') return { clients: [], codes: [] }; throw new Error(`Could not read ${stateFile(env)}: ${e.message}`); }
}
export function updateState(env, change) { // synchronous read, change, atomic write
  const file = stateFile(env), state = readState(env);
  const result = change(state);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return result;
}
export function newCode(env, address, port, now = Date.now()) {
  const { code, secret } = makeCode(address, port);
  updateState(env, (s) => { s.codes = [...s.codes.filter((c) => c.expires > now), { hash: sha(secret), expires: now + CODE_MINUTES * 60_000 }]; });
  return code;
}
// Exchanges a code for a key, once.
export function redeemCode(env, secret, client, now = Date.now()) {
  const hash = sha(secret);
  if (!readState(env).codes.some((c) => c.expires > now && sameHash(c.hash, hash))) return undefined;
  const key = `cch_${randomBytes(32).toString('base64url')}`; // the prefix lets log redaction recognise it
  updateState(env, (s) => {
    s.codes = s.codes.filter((c) => c.expires > now && !sameHash(c.hash, hash));
    s.clients.push({ name: client, hash: sha(key), added: new Date(now).toISOString() });
  });
  return key;
}

// This computer's Tailscale address: 100.64.0.0/10 on a tunnel interface. That range alone could be an internet provider's.
export function tailscaleAddress(ifaces = networkInterfaces()) {
  for (const [name, list] of Object.entries(ifaces)) if (/^(utun|tailscale)/.test(name))
    for (const a of list ?? []) { const [x, y] = a.address.split('.').map(Number); if (a.family === 'IPv4' && x === 100 && y >= 64 && y < 128) return a.address; }
  return undefined;
}
