// The records of rented servers: servers/servers.json next to the env file. A record is written before the order is sent, so a
// crash cannot hide a server that bills.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { serversDir } from './hosts.mjs';

const LEAVE_MS = 10 * 60_000; // sandboxes end this long before the server is given back
const LEAST_MS = 10 * 60_000; // no sandbox starts with less time than this
const file = (env) => join(serversDir(env), 'servers.json');

// { servers: [record], spent: [{ at, name, planned, currency, agent }], limit: { USD: 10 } }
export function readServers(env = process.env) {
  try { return { servers: [], spent: [], limit: {}, ...JSON.parse(readFileSync(file(env), 'utf8')) }; }
  catch (e) {
    if (e.code === 'ENOENT') return { servers: [], spent: [], limit: {} };
    throw Object.assign(new Error(`The records of your rented servers could not be read (${file(env)}): ${e.message}. A server may still bill.\nNext step: check your servers on the provider's page, then move that file away`), { local: true });
  }
}

// One synchronous read, change and write at a time, across programs. `change` may throw to change nothing.
export function updateServers(env, change) {
  const lock = `${file(env)}.lock`, mine = randomBytes(8).toString('hex');
  const held = () => { try { return readFileSync(lock, 'utf8') === mine; } catch { return false; } };
  mkdirSync(serversDir(env), { recursive: true, mode: 0o700 });
  for (let n = 0; ; n++) {
    try { writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; } // just released
      if (age > 10_000) rmSync(lock, { force: true }); // held for milliseconds, so this one belongs to a program that died
      else if (n > 400) throw Object.assign(new Error('Another Cloudy Cloud program is changing the server records.\nNext step: run the same command again'), { local: true });
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const state = readServers(env), result = change(state), tmp = `${file(env)}.${mine}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
    // A computer that slept in between comes back with old records, and another program may have added a server since.
    if (!held()) { rmSync(tmp, { force: true }); return updateServers(env, change); }
    renameSync(tmp, file(env));
    return result;
  } finally { if (held()) rmSync(lock, { force: true }); }
}

// When a new sandbox on this server must end (ms), or null when it takes no more.
export function roomUntil(env, name, now = Date.now()) {
  const s = readServers(env).servers.find((x) => x.name === name);
  if (!s || !['ready', 'setting_up', 'setup_failed'].includes(s.state)) return null;
  const until = Date.parse(s.returnAt) - LEAVE_MS;
  return until - now >= LEAST_MS ? until : null;
}

// One line for commands that end the use of Cloudy Cloud, or ''.
export function stillBills(env) {
  const { servers } = readServers(env);
  return servers.length ? `Still rented and billing: ${servers.map((s) => s.name).join(', ')}. This computer gives ${servers.length > 1 ? 'them' : 'it'} back on time.\nTo give one back now: cloudycloud servers release ${servers[0].name}` : '';
}
