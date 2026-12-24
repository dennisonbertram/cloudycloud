#!/usr/bin/env node
// The host service: runs sandboxes on this computer for the computers registered with it (`cloudycloud host serve`).
// It listens only on 127.0.0.1 and this computer's Tailscale address. Every request but registration needs a registered key.
// Secrets arrive with each create, live in memory for that call, and are never logged or written to disk by this file.
import { spawn as nodeSpawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cpus, hostname, totalmem } from 'node:os';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { API, PORT, readState, redeemCode, sameHash, sha, tailscaleAddress, updateState } from './hosts.mjs';
import { slotsFor } from './self-hosted-setup.mjs';
import { createProvider as microsandbox, portBridge } from './providers/microsandbox.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const JSON_MAX = 16 * 2 ** 20, FILE_MAX = 200 * 2 ** 20;
const KEEPALIVE_MS = 10_000;
const KEEP_BYTES = 64 * 2 ** 20; // output of one command kept for a client that reconnects
const KEEP_DONE_MS = 10 * 60_000; // how long a finished command's result waits for its client
const KEEP_ALL_BYTES = 512 * 2 ** 20; // over this, the results of finished commands are dropped, oldest first
// Names that would change how `msb` itself runs on this computer instead of the sandbox.
const HOST_ENV = /^(MSB_|DYLD_|LD_|(PATH|HOME|TMPDIR|USER)$)/;
const SWEEP_MS = 10 * 60_000;
const ID = '(cc-[0-9a-f]{12})', JOB = /^[0-9a-f-]{36}$/;
const SHELL_ENV = { TERM: 'xterm-256color' };

// Each sandbox may use 2 CPUs and 4 GB, the same rule as the self-hosted provider's.
export const defaultSlots = () => slotsFor(cpus().length, totalmem());

const httpError = (status, code, message) => Object.assign(new Error(message), { status, code });
const STATUS = { not_found: 404, no_key: 400, quota_exceeded: 409, machine_kind_unsupported: 400 };
const errorBody = (e) => ({ code: e.code, message: e.message, ...Object.fromEntries(['exitCode', 'stdout', 'stderr', 'machineId', 'allocated', 'name'].filter((k) => e[k] !== undefined).map((k) => [k, e[k]])) });

async function body(req, max) {
  const parts = [];
  let size = 0;
  for await (const c of req) { if ((size += c.length) > max) throw httpError(413, 'too_large', 'The request is too large.'); parts.push(c); }
  return Buffer.concat(parts);
}
const json = async (req) => {
  let j;
  try { j = JSON.parse((await body(req, JSON_MAX)).toString('utf8') || '{}'); } catch (e) { throw e.status ? e : httpError(400, 'bad_request', 'The request is not JSON.'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw httpError(400, 'bad_request', 'The request is not a JSON object.');
  return j;
};

// deps: { provider(env), log, jobs, creating }. `jobs` and `creating` are shared by the listeners of one service, so a command
// survives its address going away and coming back.
export function createHostServer(env = process.env, deps = {}) {
  const makeProvider = deps.provider ?? ((e) => microsandbox(e));
  const log = deps.log ?? ((s) => console.log(`${new Date().toISOString()} ${s}`));
  const slots = () => readState(env).slots || defaultSlots();
  // The service has no keys of its own: a create gets exactly the values its client sent.
  const base = (values = {}) => makeProvider({ HOME: env.HOME, PATH: env.PATH, CLOUDY_CLOUD_CONFIG: env.CLOUDY_CLOUD_CONFIG, CLOUDY_CLOUD_MSB_BIN: env.CLOUDY_CLOUD_MSB_BIN, ...values, CLOUDY_CLOUD_MSB_SLOTS: String(slots()) });
  const creating = deps.creating ?? new Set(); // creates still running: { labels, done }
  const jobs = deps.jobs ?? new Map(); // command id -> { sandbox, client, events, bytes, base, done, abort, wake }

  const clientOf = (req) => {
    const key = /^Bearer (cch_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!key) return undefined;
    const hash = sha(key);
    return readState(env).clients.find((c) => sameHash(c.hash, hash));
  };

  function startJob(id, sandboxId, client, { cmd, cwd, timeoutMs }) {
    const job = { sandbox: sandboxId, client, events: [], bytes: 0, first: 0, done: false, abort: new AbortController(), wake: new Set() };
    jobs.set(id, job);
    const push = (event) => {
      job.events.push(event);
      job.bytes += event.d?.length ?? 0;
      while (job.bytes > KEEP_BYTES && job.events.length > 1) { job.bytes -= job.events.shift().d?.length ?? 0; job.first++; }
      let total = 0;
      for (const j of jobs.values()) total += j.bytes;
      if (total > KEEP_ALL_BYTES) for (const [k, j] of jobs) if (j.done && j !== job) { jobs.delete(k); if ((total -= j.bytes) <= KEEP_ALL_BYTES) break; }
      for (const w of [...job.wake]) w();
    };
    (async () => {
      let last;
      try {
        const sbx = await base().connect(sandboxId);
        const r = await sbx.commands.run(cmd, { discard: true, cwd, timeoutMs, signal: job.abort.signal, onStdout: (d) => push({ t: 'o', d }), onStderr: (d) => push({ t: 'e', d }) });
        last = { t: 'exit', exitCode: r.exitCode };
      } catch (e) {
        const { stdout, stderr, ...error } = errorBody(e); // the output was already streamed
        last = { t: 'error', error };
      }
      job.done = true;
      push(last);
      setTimeout(() => jobs.delete(id), KEEP_DONE_MS).unref();
    })();
    return job;
  }

  // Sends a command's output from event `after` on. The connection may drop and come back; the command keeps running.
  async function follow(job, after, res, req) {
    if (after < job.first) throw httpError(410, 'output_lost', 'The output produced while disconnected was too large to keep.');
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.flushHeaders(); // a silent command must still tell its client that it started
    let n = after, gone = false, wake;
    const poke = () => wake?.();
    res.on('close', () => { gone = true; poke(); });
    job.wake.add(poke);
    const beat = setInterval(() => { if (clientOf(req)) res.write('{"t":"ping"}\n'); else res.destroy(); }, KEEPALIVE_MS); // a revoked computer is cut off
    try {
      for (;;) {
        while (!gone && n < job.first + job.events.length) {
          if (n < job.first) return void res.destroy(); // a slow reader fell behind what is kept: it reconnects and is told
          const event = job.events[n - job.first];
          n++;
          if (!res.write(`${JSON.stringify({ n, ...event })}\n`) && !gone) await new Promise((r) => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
        }
        if (gone || job.done) break;
        await new Promise((r) => { wake = r; });
        wake = undefined;
      }
    } finally { clearInterval(beat); job.wake.delete(poke); }
    res.end();
  }

  const send = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://host'), path = url.pathname, is = (m, re) => (req.method === m ? new RegExp(`^${re}$`).exec(path) : null);
    // A web page must never reach this service, even with a local browser: programs send no Origin header.
    if (req.headers.origin !== undefined) throw httpError(403, 'forbidden', 'Browsers cannot use this service.');
    if (is('POST', '/v1/register')) {
      const { secret, client } = await json(req);
      const key = redeemCode(env, String(secret ?? ''), String(client ?? '').replace(/[^\w.-]/g, '').slice(0, 60) || 'unnamed');
      if (!key) throw httpError(403, 'bad_code', 'That registration code is wrong, used or expired.');
      log('registered a computer');
      return send(res, 200, { key, api: API, version: VERSION, hostname: hostname() });
    }
    const client = clientOf(req);
    if (!client) throw httpError(401, 'unauthorized', 'This key is not registered with the host.');
    let m;
    if (is('GET', '/v1/host')) return send(res, 200, { api: API, version: VERSION, hostname: hostname(), ...(await base().usage()) });
    if (is('DELETE', '/v1/clients/self')) {
      updateState(env, (s) => { s.clients = s.clients.filter((c) => c.hash !== client.hash); });
      return send(res, 200, {});
    }
    if (is('POST', '/v1/sandboxes')) {
      const o = await json(req);
      const { values = {}, ...rest } = o;
      for (const k of Object.keys(values)) if (!/^[A-Z][A-Z0-9_]{1,80}$/.test(k) || k.startsWith('CLOUDY_CLOUD_') || HOST_ENV.test(k) || typeof values[k] !== 'string') throw httpError(400, 'bad_request', 'A secret has an invalid name or value.');
      const pick = Object.fromEntries(['envs', 'labels', 'name', 'ttlSeconds', 'secrets', 'role', 'kind', 'egress', 'includeGithubToken'].filter((k) => rest[k] !== undefined).map((k) => [k, rest[k]]));
      for (const k of Object.keys(pick.envs ?? {})) if (HOST_ENV.test(k)) throw httpError(400, 'bad_request', `The variable ${k} cannot be set on a host.`);
      const create = base(values).create(pick), entry = { labels: pick.labels ?? {}, done: create.catch(() => {}) };
      creating.add(entry);
      const sbx = await create.finally(() => creating.delete(entry));
      log(`created ${sbx.id}`);
      return send(res, 200, { id: sbx.id, name: sbx.name, home: sbx.home });
    }
    if (is('GET', '/v1/sandboxes')) {
      // A client that lost its create asks here whether a machine exists, so a create that is still running must finish first.
      const labels = Object.fromEntries(url.searchParams);
      await Promise.all([...creating].filter((c) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).map((c) => c.done));
      return send(res, 200, { sandboxes: await base().list(labels) });
    }
    if ((m = is('GET', `/v1/sandboxes/${ID}`))) { const s = await base().connect(m[1]); return send(res, 200, { id: s.id, name: s.name, home: s.home }); }
    if ((m = is('DELETE', `/v1/sandboxes/${ID}`))) {
      for (const j of jobs.values()) if (j.sandbox === m[1]) j.abort.abort();
      await base().delete(m[1]);
      log(`deleted ${m[1]}`);
      return send(res, 200, {});
    }
    if ((m = is(req.method, `/v1/sandboxes/${ID}/files`))) {
      const file = url.searchParams.get('path');
      if (!file || file.includes('\0')) throw httpError(400, 'bad_request', 'The file path is missing.');
      const s = await base().connect(m[1]);
      if (req.method === 'PUT') { await s.files.write(file, await body(req, FILE_MAX)); return send(res, 200, {}); }
      if (req.method === 'GET') { const data = await s.files.read(file); res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length }); return void res.end(data); }
    }
    if ((m = is('POST', `/v1/sandboxes/${ID}/commands`))) {
      const o = await json(req);
      if (!JOB.test(o.id ?? '')) throw httpError(400, 'bad_request', 'The command id is missing.');
      let job = jobs.get(o.id);
      if (!job) {
        if (o.attach) throw httpError(404, 'command_lost', 'The host service no longer knows this command. It was probably restarted.');
        if (typeof o.cmd !== 'string') throw httpError(400, 'bad_request', 'The command is missing.');
        job = startJob(o.id, m[1], client.hash, o);
      }
      if (job.client !== client.hash || job.sandbox !== m[1]) throw httpError(404, 'command_lost', 'The host service does not know this command.');
      return follow(job, Number(o.after) || 0, res, req);
    }
    if ((m = is('DELETE', '/v1/commands/([0-9a-f-]{36})'))) {
      const job = jobs.get(m[1]);
      if (job?.client === client.hash) job.abort.abort();
      return send(res, 200, {});
    }
    throw httpError(404, 'no_route', 'Unknown request.');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      send(res, e.status ?? STATUS[e.code] ?? 500, { error: errorBody(e) });
    });
  });
  server.requestTimeout = 0; // a large upload over a slow link may take long; the size is capped instead

  // Raw two-way streams: a port inside a sandbox, or a terminal.
  server.on('upgrade', (req, socket, head) => {
    const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on('error', () => socket.destroy());
    (async () => {
      if (req.headers.origin !== undefined) return refuse('403 Forbidden');
      if (!clientOf(req)) return refuse('401 Unauthorized');
      const url = new URL(req.url, 'http://host');
      const m = new RegExp(`^/v1/sandboxes/${ID}/(port|shell)$`).exec(url.pathname), num = (k, max) => Math.min(max, Math.max(1, Math.trunc(Number(url.searchParams.get(k))) || 0));
      if (!m) return refuse('404 Not Found');
      const provider = base();
      await provider.connect(m[1]);
      // `script` gives the shell a terminal inside the guest, so none is needed here.
      const argv = m[2] === 'port' ? portBridge(num('port', 65535))
        : ['env', ...Object.entries(SHELL_ENV).map(([k, v]) => `${k}=${v}`), 'script', '-qfc', `stty rows ${num('rows', 500)} cols ${num('cols', 1000)}; exec bash -l`, '/dev/null'];
      const child = provider.openStream(m[1], argv);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: cloudycloud\r\n\r\n');
      const check = setInterval(() => { if (!clientOf(req)) end(); }, KEEPALIVE_MS);
      const end = () => { clearInterval(check); socket.destroy(); child.kill(); };
      child.on('error', end);
      child.stdin.on('error', end);
      socket.on('error', end);
      socket.on('close', end);
      child.on('close', () => socket.end());
      if (head.length) child.stdin.write(head);
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
    })().catch((e) => refuse(e.code === 'not_found' ? '404 Not Found' : '500 Internal Server Error'));
  });

  // Sandboxes past their deadline are removed by a listing, and nobody else may ask for one.
  let sweep; // only once it listens: a server that could not get its port must leave no timer behind
  server.on('listening', () => { sweep = setInterval(() => { base().list().catch((e) => log(`sweep failed: ${e.message}`)); }, SWEEP_MS).unref(); });
  server.on('close', () => clearInterval(sweep));
  return server;
}

export async function serve(env = process.env, { log = (s) => console.log(s) } = {}) {
  const port = readState(env).port || PORT;
  updateState(env, (s) => { s.running = VERSION; });
  const listening = new Map(), shared = { jobs: new Map(), creating: new Set() };
  const listen = (address) => new Promise((resolve, reject) => {
    const s = createHostServer(env, shared);
    s.once('error', reject);
    s.listen(port, address, () => { listening.set(address, s); log(`listening on ${address}:${port}`); resolve(s); });
  });
  // Another copy may hold the port, for example one started before anyone logged in. Wait for it instead of exiting.
  for (let told = false; ; told = true) {
    try { await listen('127.0.0.1'); break; } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      if (!told) log(`port ${port} is in use, probably by a host service that already runs; waiting for it to stop`);
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  // Tailscale may start after this service, or get another address.
  const follow = async () => {
    const now = tailscaleAddress();
    for (const [a, s] of listening) if (a !== '127.0.0.1' && a !== now) { s.close(); s.closeAllConnections(); listening.delete(a); }
    if (now && !listening.has(now)) await listen(now).catch((e) => log(`cannot listen on ${now}: ${e.message}`));
  };
  await follow();
  setInterval(follow, 15_000);
  // Keep the computer awake for as long as this service runs. The display may still sleep.
  if (process.platform === 'darwin') nodeSpawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await serve();
