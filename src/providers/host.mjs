// Host provider: sandboxes on your own computers. Each one runs the host service (src/host-server.mjs) and is registered here with
// `cloudycloud host add`. One provider covers all of them: a new sandbox goes to the reachable host with the most free slots, and
// a machine's ID names its host: <host>_cc-<12 hex>. Keys are sent with each create over the encrypted Tailscale link, over SSH
// (a rented server), or to 127.0.0.1; the host puts them only into requests to that key's own sites, and the sandbox sees placeholders.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { API, parseHosts } from '../hosts.mjs';
import { roomUntil } from '../servers-file.mjs';
import { openTunnel } from '../tunnel.mjs';

const CONNECT_MS = 8_000; // an offline computer on Tailscale does not refuse a connection, it stays silent
const REQUEST_MS = 60_000;
const CREATE_MS = 10 * 60_000; // the first create on a host may download the worker image
const SILENCE_MS = 35_000; // the service sends a ping every 10 s while a command runs
const RECONNECT_MS = 10 * 60_000;
const SHELL = fileURLToPath(new URL('../host-shell.mjs', import.meta.url));
const KEEP = 64 * 2 ** 20; // the most output returned at the end; callbacks get all of it
const keep = (s) => (s.length > 2 * KEEP ? s.slice(-KEEP) : s);
const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
const nap = (ms, signal) => new Promise((r) => { const t = setTimeout(done, ms); function done() { clearTimeout(t); signal?.removeEventListener('abort', done); r(); } if (signal?.aborted) done(); else signal?.addEventListener('abort', done); });

// One request. Resolves the response once its headers arrive. An error has `reached`: whether a connection was made, so
// `reached: false` proves that the host never got the request. Through SSH a connection to the local socket counts as reached.
export async function open(host, method, path, { data, type, signal, timeoutMs = REQUEST_MS, connectMs = CONNECT_MS, headersMs = timeoutMs, headers } = {}) {
  if (signal?.aborted) throw aborted();
  const socketPath = host.ssh && await openTunnel(host).catch((e) => { throw Object.assign(e, { reached: false }); });
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    let reached = false;
    const req = http.request({ ...(socketPath ? { socketPath } : { host: host.address, port: host.port }), method, path, agent: false, headers: { ...(host.key && { authorization: `Bearer ${host.key}` }), ...(data !== undefined && { 'content-type': type ?? 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers } });
    const lost = (why) => req.destroy(fail('transient', `The host ${host.name} (${host.address}) ${why}.`));
    const connect = setTimeout(() => lost('did not answer'), connectMs);
    const total = setTimeout(() => lost(`did not finish the request in ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    const first = setTimeout(() => lost('accepted the request but did not answer'), headersMs);
    const stop = () => req.destroy(aborted());
    const clear = () => { clearTimeout(connect); clearTimeout(first); clearTimeout(total); signal?.removeEventListener('abort', stop); };
    signal?.addEventListener('abort', stop, { once: true });
    req.on('socket', (s) => s.once('connect', () => { reached = true; clearTimeout(connect); s.setKeepAlive(true, 15_000); }));
    req.on('error', (e) => { clear(); reject(e.name === 'AbortError' ? e : Object.assign(fail('transient', e.code === 'transient' ? e.message : `The connection to the host ${host.name} (${host.address}) failed: ${e.code ?? e.message}.`, { cause: e }), { reached })); });
    req.on('response', (res) => { clearTimeout(first); res.on('close', clear); resolve(res); });
    req.on('upgrade', (res, socket, head) => { clear(); resolve(Object.assign(res, { socket, head })); });
    req.end(data);
  });
}
const text = async (res) => { const parts = []; for await (const c of res) parts.push(c); return Buffer.concat(parts); };
async function check(host, res) {
  if (res.statusCode < 300) return res;
  let e = {};
  try { e = JSON.parse((await text(res)).toString('utf8')).error ?? {}; } catch { /* not JSON */ }
  if (res.statusCode === 401) throw fail('no_key', `The host ${host.name} no longer accepts this computer.\nNext step: run cloudycloud host code on ${host.name}, then here: cloudycloud host add ${host.name} CODE`, { local: true });
  const { message, name, ...rest } = e;
  throw Object.assign(new Error(message ?? `The host ${host.name} answered HTTP ${res.statusCode}.`), rest, name === 'AbortError' && { name }, { status: res.statusCode, answered: true });
}
// A small JSON request.
export const call = async (host, method, path, { json, ...o } = {}) => {
  const res = await check(host, await open(host, method, path, { ...o, ...(json !== undefined && { data: JSON.stringify(json) }) }));
  try { return JSON.parse((await text(res)).toString('utf8')); }
  catch (e) { throw fail('transient', `The answer from the host ${host.name} was cut off.`, { cause: e, reached: true }); }
};

export function createProvider(env = process.env, deps = {}) {
  const hosts = () => parseHosts(env);
  const timing = { connectMs: CONNECT_MS, silenceMs: SILENCE_MS, reconnectMs: RECONNECT_MS, retryMs: 1000, ...deps.timing };
  const req = (h, m, p, o) => call(h, m, p, { connectMs: timing.connectMs, ...o });
  const need = () => { const list = hosts(); if (!list.length) throw fail('no_key', api.text.noKeyFix, { local: true }); return list; };
  const locate = (id) => {
    const at = String(id).lastIndexOf('_'), name = String(id).slice(0, at), box = String(id).slice(at + 1);
    if (at < 1 || !/^cc-[0-9a-f]{12}$/.test(box)) throw fail('not_found', `No machine ${id} on your registered hosts.`);
    const host = need().find((h) => h.name === name);
    // The machine may well be running: `foreign` keeps callers from reading this as proof that it is gone.
    if (!host) throw fail('not_found', `The machine ${id} is on the host ${name}, which is not registered here.\nNext step: run cloudycloud host code on ${name}, then here: cloudycloud host add ${name} CODE`, { foreign: true, local: true });
    return { host, path: `/v1/sandboxes/${box}` };
  };

  async function run(host, path, cmd, { cwd, timeoutMs, signal, onStdout, onStderr, stdin } = {}) {
    if (stdin !== undefined) throw fail('bad_request', 'stdin is not supported on a host.');
    const id = randomUUID();
    let after = 0, stdout = '', stderr = '', end, started = false, sent = false, lostAt;
    const cb = (f, d) => { try { f?.(d); } catch { /* a bad callback must not kill the call */ } };
    const cancel = () => { req(host, 'DELETE', `/v1/commands/${id}`, { timeoutMs: 15_000 }).catch(() => {}); };
    while (!end) {
      if (signal?.aborted) { if (sent) cancel(); throw aborted(); }
      sent = true;
      try {
        const res = await check(host, await open(host, 'POST', `${path}/commands`, {
          data: JSON.stringify({ id, after, ...(started ? { attach: true } : { cmd, cwd, timeoutMs }) }), signal, connectMs: timing.connectMs, headersMs: timing.silenceMs, timeoutMs: 2 ** 31 - 1,
        }));
        started = true;
        lostAt = undefined;
        let rest = '';
        res.setEncoding('utf8');
        const quiet = () => res.destroy(new Error('silent'));
        let timer = setTimeout(quiet, timing.silenceMs);
        try {
          for await (const chunk of res) {
            clearTimeout(timer); timer = setTimeout(quiet, timing.silenceMs);
            const lines = (rest + chunk).split('\n');
            rest = lines.pop();
            for (const line of lines) {
              const ev = JSON.parse(line);
              if (ev.n) after = ev.n;
              if (ev.t === 'o') { stdout = keep(stdout + ev.d); cb(onStdout, ev.d); }
              else if (ev.t === 'e') { stderr = keep(stderr + ev.d); cb(onStderr, ev.d); }
              else if (ev.t === 'exit' || ev.t === 'error') end = ev;
            }
          }
        } finally { clearTimeout(timer); }
        if (!end) throw new Error('the connection closed early');
      } catch (e) {
        if (end) break;
        if (signal?.aborted) continue;
        if (e.answered || e.code === 'no_key') throw Object.assign(e, { code: ['command_lost', 'output_lost'].includes(e.code) ? 'transient' : e.code, status: undefined, stdout, stderr });
        if (e.reached !== false) started = true; // the host may have the command, so it is never sent twice
        lostAt ??= Date.now();
        if (Date.now() - lostAt >= timing.reconnectMs) throw fail('transient', `The connection to the host ${host.name} was lost and did not come back.`, { stdout, stderr, cause: e });
        await nap(timing.retryMs, signal);
      }
    }
    if (end.t === 'exit') return { stdout, stderr, exitCode: end.exitCode };
    const { message, name, ...extra } = end.error;
    throw Object.assign(new Error(message), extra, name === 'AbortError' && { name }, { stdout, stderr });
  }

  function sandbox(host, box) {
    const id = `${host.name}_${box.id}`, path = `/v1/sandboxes/${box.id}`;
    const at = (p) => `${path}/files?path=${encodeURIComponent(p)}`;
    return {
      id, name: box.name && box.name !== box.id ? box.name : id, home: box.home,
      files: {
        async write(p, data) { await req(host, 'PUT', at(p), { data: typeof data === 'string' ? data : Buffer.from(data), type: 'application/octet-stream', timeoutMs: CREATE_MS }); return true; },
        async read(p) {
          const res = await check(host, await open(host, 'GET', at(p), { connectMs: timing.connectMs, timeoutMs: CREATE_MS }));
          const data = await text(res).catch((e) => { throw fail('transient', `Reading ${p} from the host ${host.name} was cut off.`, { cause: e }); });
          return data;
        },
      },
      commands: { run: (cmd, opts) => run(host, path, cmd, opts) },
      kill: () => api.delete(id),
      loadName: async () => id,
    };
  }

  // What each host can take now, best first. `down` holds the ones that cannot be used, with the reason.
  async function survey() {
    const list = need(), up = [], down = [];
    await Promise.all(list.map(async (host) => {
      try {
        const s = await req(host, 'GET', '/v1/host', { timeoutMs: 15_000 });
        if (s.api !== API) throw fail('version', `The host ${host.name} runs Cloudy Cloud ${s.version}, which does not work with this version.\nNext step: update Cloudy Cloud on both computers, then run cloudycloud host start on ${host.name}.`);
        up.push({ host, ...s, free: s.slots - s.used });
      } catch (error) { down.push({ host, error }); }
    }));
    return { up: up.sort((a, b) => b.free - a.free), down };
  }

  const noDisplay = () => fail('display_unsupported', 'Sandboxes on your hosts have no desktop display.');
  const api = {
    name: 'host',
    keyName: 'CLOUDY_CLOUD_HOSTS',
    owns: (id) => /^.+_cc-[0-9a-f]{12}$/.test(String(id)), // an ID names its host, so no listing is needed to route it
    survey,
    caps: {
      hasServerTTL: true, hasProxySecrets: true, localSecrets: true, hasSudo: false, hasEgressPolicy: true, hasSnapshots: false, hasPortForward: true,
      hasPublish: false, hasSizes: false, hasShell: true, hasDisplay: false, hasMetrics: false,
      maxForegroundMs: Infinity, maxTtlSeconds: 86400, startsPerMin: 60, maxConcurrentCalls: 32, uploadMaxBytes: 200 * 1024 * 1024,
      machineKinds: ['linux'],
    },

    async create({ image: _ignored, secrets = [], includeGithubToken = true, signal, inject: _inject, ...o } = {}) {
      if (o.kind && o.kind.name !== 'linux') throw fail('machine_kind_unsupported', `Your hosts run only linux machines, not ${o.kind.name}. Use machine "linux".`, { local: true });
      if ((o.role ?? o.labels?.role) === 'coordinator') throw fail('role_unsupported', 'Coordinators cannot run on your own hosts yet.\nNext step: start workers directly with cloud_agent, or use Instabox for coordinators.', { local: true });
      need();
      const values = {};
      for (const n of new Set([...(includeGithubToken ? ['GH_TOKEN'] : []), ...secrets])) {
        if (!env[n]) throw fail('no_key', `${n} is not saved on this computer, and your hosts need it.\nNext step: run cloudycloud host keys`, { local: true });
        values[n] = env[n];
      }
      const { up, down } = await survey();
      let last, full = up.some((u) => u.free < 1);
      for (const { host, free } of up) {
        // A rented server is given back at a set time, and every sandbox on it must end before that.
        const until = host.ssh ? roomUntil(env, host.name) : undefined;
        if (until === null) full = true;
        if (free < 1 || until === null) continue;
        const ttlSeconds = until ? Math.min(o.ttlSeconds ?? Infinity, Math.floor((until - Date.now()) / 1000)) : o.ttlSeconds;
        const deleteAt = until && ttlSeconds !== o.ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
        try {
          const box = await req(host, 'POST', '/v1/sandboxes', { json: { ...o, ttlSeconds, kind: undefined, secrets, includeGithubToken, values }, signal, timeoutMs: CREATE_MS });
          return Object.assign(sandbox(host, box), deleteAt && { deleteAt });
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          if (e.machineId) throw Object.assign(e, { provider: 'host', machineId: `${host.name}_${e.machineId}` });
          if (e.reached === false) { down.push({ host, error: e }); continue; }
          if (e.code !== 'quota_exceeded') throw e;
          last = e;
        }
      }
      const offline = down.length ? ` Not usable now: ${down.map((d) => d.host.name).join(', ')}.` : '';
      if (last || full) throw fail('quota_exceeded', `quota_exceeded: every sandbox slot on your hosts is in use.${offline}`, { local: true });
      const version = down.find((d) => d.error.code === 'version' || d.error.code === 'no_key');
      throw version ? Object.assign(version.error, { code: 'provider_unreachable' }) : fail('provider_unreachable', `None of your hosts answered (${down.map((d) => d.host.name).join(', ')}).\nNext step: ${down.every((d) => d.host.ssh) ? 'cloudycloud ls' : 'check that the computer is on and connected to Tailscale, then run: cloudycloud host list'}`, { local: true });
    },

    async connect(id) {
      const { host, path } = locate(id);
      return sandbox(host, await req(host, 'GET', path));
    },

    // A host that cannot be asked is reported through onError; without onError the listing fails rather than look complete.
    async list(labels = {}, { onError } = {}) {
      const errors = [], rows = [];
      await Promise.all(need().map(async (host) => {
        try {
          const r = await req(host, 'GET', `/v1/sandboxes?${new URLSearchParams(labels)}`);
          for (const s of r.sandboxes) { const id = `${host.name}_${s.id}`; rows.push({ ...s, id, machineName: id, name: s.name === s.id ? id : s.name }); }
        } catch (e) { errors.push(Object.assign(e, { host: host.name })); }
      }));
      if (errors.length && (!onError || errors.length === hosts().length)) throw errors[0];
      for (const e of errors) onError(e); // `host` marks a partial failure: the rows of the other hosts are complete
      return rows;
    },

    async delete(id, { retries = 2, log } = {}) {
      let at;
      try { at = locate(id); } catch (e) { if (e.code === 'not_found' && !e.foreign) return; throw e; }
      for (let n = 0; ; n++) {
        try { return void await req(at.host, 'DELETE', at.path); } catch (e) {
          if (e.code === 'not_found') return;
          if (n >= retries || e.code === 'no_key') throw e;
          log?.(`delete ${id} failed (${e.message}); retrying`);
          await nap(500 * (n + 1));
        }
      }
    },

    async snapshot() { throw new Error('Your hosts do not support snapshots.'); },
    async getSnapshot() { throw new Error('Your hosts do not support snapshots.'); },

    async forwardPort(id, localRemote, { signal } = {}) {
      const [lport, remote = lport] = String(localRemote).split(':');
      if (!/^\d+$/.test(lport) || !/^\d+$/.test(remote)) throw new Error(`port must be a number or local:remote, not "${localRemote}"`);
      const { host, path } = locate(id);
      await req(host, 'GET', path, { signal });
      return new Promise((resolve, reject) => {
        const socks = new Set();
        const server = createServer({ allowHalfOpen: true }, async (sock) => {
          socks.add(sock); sock.on('close', () => socks.delete(sock)); sock.on('error', () => sock.destroy());
          try { join(sock, await tunnel(host, `${path}/port?port=${remote}`)); } catch { sock.destroy(); }
        });
        server.on('error', reject);
        server.listen(Number(lport), '127.0.0.1');
        const stop = () => { for (const s of socks) s.destroy(); server.close(() => resolve(0)); };
        if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
      });
    },
    async publishPort() { throw new Error('Your hosts do not publish links.'); },
    async unpublishPort() { return 1; },
    localMachineName: () => '', // a sandbox does not know which host it is on
    shellEnv: () => ({ CLOUDY_CLOUD_HOSTS: env.CLOUDY_CLOUD_HOSTS }),
    shellArgv: (id, cmd = []) => [process.execPath, SHELL, id, ...(cmd.length ? ['--', ...cmd] : [])],
    async displayLink() { throw noDisplay(); },
    async revokeDisplayLinks() { throw noDisplay(); },
    async screenshot() { throw noDisplay(); },
    async plan() { return null; },
    async metrics() { throw fail('metrics_unsupported', 'Sandboxes on your hosts have no usage numbers.', { provider: 'host' }); },

    text: {
      ssh: (machine, cmd) => `cloudycloud shell ${machine}${cmd ? ` -- ${cmd}` : ''}`,
      listMachines: 'cloudycloud machines',
      noKeyFix: 'No host is registered.\nNext step: on the computer that will run sandboxes, run cloudycloud host start, then run the cloudycloud host add command it prints.',
      apiFix: 'Check your hosts: cloudycloud host list',
      githubTokenHelp: 'Save a GitHub token with write access: cloudycloud host keys',
      missingKey: (name) => `${name} is not saved on this computer, and your hosts need it.\nNext step: run cloudycloud host keys`,
      hostLabel: 'your host',
    },
  };
  return api;
}

export async function tunnel(host, path, opts) {
  const res = await open(host, 'GET', path, { ...opts, headers: { connection: 'Upgrade', upgrade: 'cloudycloud' } });
  if (!res.head) { await check(host, res); throw fail('transient', `The host ${host.name} did not open the stream.`); }
  if (res.head.length) res.socket.unshift(res.head);
  return res.socket;
}
function join(a, b) {
  const end = () => { a.destroy(); b.destroy(); };
  b.on('error', end); a.on('close', () => b.destroy());
  a.pipe(b).pipe(a);
}
