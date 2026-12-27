// The Cloudy Cloud Worker, deployed into the user's own Cloudflare account. All logic is here, with no
// `cloudflare:` imports, so Node tests run it with fakes (test/fake-cloudflare.mjs). index.js wraps it in classes.
//
// - handle(): the HTTP API that providers/cloudflare.mjs calls. Nothing happens before the bearer check.
// - SandboxLogic: one Durable Object and its container per sandbox. It ends the container at deleteAt with
//   no client, and never starts a stopped one again.
// - outbound(): what a container sends out. Key values exist only in its props: never stored, logged or
//   put in the container.
export const PROTOCOL = 1;
const IMAGE = 'cloudflare/debian-trixie';
const INSTANCES = ['lite', 'basic', 'standard-1', 'standard-2', 'standard-3', 'standard-4'];
const MAX_TTL = 86400;
const MAX_HOSTS = 32; // 128 intercept entries per container, 4 per host
const MAX_JSON = 1024 * 1024;
const MAX_ARG = 131071; // Linux limit for one argument
const IDLE_MS = 5 * 60_000;
const ALARM_MS = 60_000;
const TOMBSTONE_MS = 60 * 60_000;
const CMD_DIR = '/tmp/cc-cmd';
const ID_RE = /^cc-[0-9a-f]{8}-[0-9a-f]{16}$/;
const CID_RE = /^[0-9a-f]{16}$/;
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EGRESS_RE = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HOP_HEADERS = ['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade'];

// $1 folder, $2 seconds (0: none), $3 cwd, $4 command. The mkdir is the claim: a commandId starts at most one
// process, and none after a kill that came first. The command leads its own process group (setsid), so a kill
// reaches everything it started.
export const LAUNCHER = `d=$1 secs=$2 cwd=$3 cmd=$4
mkdir -p "\${d%/*}" || exit 1
mkdir "$d" 2>/dev/null || { [ -d "$d" ]; exit; }
(
  cd -- "$cwd" 2>"$d/err" && setsid -w sh -c 'echo $$ >"$1/pid"; [ -e "$1/killed" ] && exit 137; shift; exec timeout -k 5 "$@"' cc-cmd "$d" "$secs" bash -o pipefail -c "$cmd" >"$d/out" 2>"$d/err" </dev/null
  echo $? >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"
) </dev/null >/dev/null 2>&1 &
echo $! >"$d/launcher"`;

// The marker is written before the pid is read, and the launcher writes the pid before it looks for the
// marker, so one of the two always sees the other.
export const KILLER = `d=$1
mkdir -p "$d" && : >"$d/killed" || exit 1
[ -e "$d/exit" ] && exit 0
[ -s "$d/pid" ] && read -r p <"$d/pid" && kill -KILL -- "-$p" 2>/dev/null
exit 0`;

// argv: folder, out offset, err offset, waitMs. The exit code is looked at before the output is read, so it
// is never reported while earlier output is still unreadable.
export const READER = `const fs = require('fs');
const [dir, out, err, wait] = process.argv.slice(1);
const text = (f) => { try { return fs.readFileSync(dir + '/' + f, 'utf8').trim(); } catch { return ''; } };
const alive = (pid) => { try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s[s.lastIndexOf(')') + 2] !== 'Z'; } catch { return false; } };
const code = () => (text('exit') ? Number(text('exit')) : null);
const size = (f) => { try { return fs.statSync(dir + '/' + f).size; } catch { return 0; } };
const read = (f, from) => {
  const n = Math.min(size(f) - from, 1048576);
  if (n <= 0) return Buffer.alloc(0);
  const b = Buffer.alloc(n), fd = fs.openSync(dir + '/' + f);
  try { return b.subarray(0, fs.readSync(fd, b, 0, n, from)); } finally { fs.closeSync(fd); }
};
const end = Date.now() + Number(wait);
(function poll() {
  if (!fs.existsSync(dir)) return process.stdout.write('{"missing":true}');
  let exitCode = code();
  // No exit code and both processes gone: the launcher was killed, or the disk is full.
  if (exitCode === null && text('launcher') && !alive(text('launcher')) && !(text('pid') && alive(text('pid')))) exitCode = code() ?? 137;
  const o = read('out', +out), e = read('err', +err);
  if (!o.length && !e.length && exitCode === null && Date.now() < end) return setTimeout(poll, 100);
  const outNext = +out + o.length, errNext = +err + e.length;
  const more = o.length + e.length > 0 && (size('out') > outNext || size('err') > errNext);
  process.stdout.write(JSON.stringify({ out: o.toString('base64'), err: e.toString('base64'), outNext, errNext, more, exitCode }));
})();`;

const failure = (status, code, message) => ({ error: { status, code, message } });
const notFound = () => failure(404, 'not_found', 'no such sandbox');
const gone = () => failure(410, 'gone', 'the sandbox stopped, was deleted or passed its deadline');
const bad = (message) => Object.assign(new Error(message), { bad: true });
const pub = ({ id, labels, status, startedAt, deleteAt }) => ({ id, labels, status, startedAt: new Date(startedAt).toISOString(), deleteAt: new Date(deleteAt).toISOString() });
const within = (ms, promise) => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`the container was not ready in ${ms / 1000} s`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

export class RegistryLogic {
  constructor(ctx) { this.ctx = ctx; }
  async put(record) { await this.ctx.storage.put(`s:${record.id}`, record); }
  async remove(id) { await this.ctx.storage.delete(`s:${id}`); }
  async list() { return [...(await this.ctx.storage.list({ prefix: 's:' })).values()]; }
}

// Storage: `record` {id, labels, envs, startedAt, deleteAt, status} and `deleted` (when), the tombstone that
// refuses a create arriving late.
export class SandboxLogic {
  constructor(ctx, { registry, now = () => Date.now(), readyMs = 90_000 }) {
    Object.assign(this, { ctx, registry, now, readyMs, deleted: false, creating: undefined });
    // An object restarted by a deploy has lost its timeout.
    if (ctx.container?.running) ctx.container.setInactivityTimeout(IDLE_MS)?.catch(() => {});
  }

  create(spec) {
    this.creating ??= this.#create(spec).finally(() => { this.creating = undefined; });
    return this.creating;
  }

  // this.deleted is checked right before every write and the start, with no await between.
  async #create(spec) {
    const { storage, container } = this.ctx;
    if (await storage.get('deleted')) return gone();
    let record = await storage.get('record');
    if (record && record.status !== 'starting') return pub(await this.#observe(record));
    const rules = spec?.rules ?? [];
    try {
      if (!record) {
        const t = this.now();
        record = { id: spec.id, labels: spec.labels, envs: spec.envs, startedAt: t, deleteAt: t + spec.ttlSeconds * 1000, status: 'starting' };
        if (this.deleted) return gone();
        await storage.put('record', record);
        await storage.setAlarm(Math.min(t + ALARM_MS, record.deleteAt)); // before start: nothing else would end it
        if (this.deleted) return gone();
        await this.registry.put(pub(record));
        await this.#intercept(rules, spec.egress);
        if (this.deleted) return gone();
        container.start({ image: IMAGE, instance: spec.instance, entrypoint: ['sleep', 'infinity'], enableInternet: spec.egress === null });
      } else if (!container.running) {
        throw new Error('the container stopped while it was starting');
      }
      await this.#ready();
      if (this.deleted) { await this.#end(); return gone(); }
      record = { ...record, status: 'running' };
      await storage.put('record', record);
      if (this.deleted) return gone();
      await this.registry.put(pub(record));
      return pub(record);
    } catch (e) {
      if (this.deleted) return gone();
      // The platform's text is kept for the caller, without any value that came with the request.
      let message = String(e?.message ?? e);
      for (const v of [...rules.map((r) => r.value), ...Object.values(record.envs).filter((v) => v.length >= 8)]) message = message.split(v).join('<redacted>');
      await this.#end().catch(() => {}); // the alarm repeats a failed destroy
      return failure(502, 'start_failed', message.slice(0, 500));
    }
  }

  // Exact hosts first: a host registered after a broader glob receives nothing.
  async #intercept(rules, egress) {
    const hosts = new Map();
    for (const { host, header, value } of rules) {
      if (!hosts.has(host)) hosts.set(host, { host, headers: [] });
      hosts.get(host).headers.push([header, value]);
    }
    const allowed = [...(egress ?? [])].sort((a, b) => a.startsWith('*') - b.startsWith('*'));
    for (const host of allowed) if (!hosts.has(host)) hosts.set(host, { host });
    for (const props of hosts.values()) {
      const fetcher = this.ctx.exports.Outbound({ props });
      await this.ctx.container.interceptOutboundHttp(props.host, fetcher);
      await this.ctx.container.interceptOutboundHttps(props.host, fetcher);
    }
  }

  async #ready() {
    const { container } = this.ctx;
    await container.setInactivityTimeout(IDLE_MS);
    // monitor() carries the platform's reason for a failed start; exec would only say "not running".
    const exited = container.monitor().then(() => { throw new Error('the container exited while it was starting'); });
    exited.catch(() => {});
    const answered = (async () => {
      const p = await container.exec(['true']);
      if (await p.exitCode !== 0) throw new Error('the container could not run a command');
    })();
    await within(this.readyMs, Promise.race([exited, answered]));
  }

  // A container that stopped stays stopped: the record says so and nothing starts it again.
  async #observe(record) {
    if (record.status !== 'running' || this.ctx.container.running) return record;
    const failed = { ...record, status: 'failed' };
    if (this.deleted) return failed;
    await this.ctx.storage.put('record', failed);
    if (!this.deleted) await this.registry.put(pub(failed));
    return failed;
  }

  // Tombstone first, so a delete wins over a create. The record stays until the container is really gone.
  async #end() {
    const { storage, container } = this.ctx;
    this.deleted = true;
    const t = this.now();
    if (!await storage.get('deleted')) await storage.put('deleted', t);
    await storage.setAlarm(t + 10_000);
    if (container.running) await container.destroy();
    const record = await storage.get('record');
    if (record) await this.registry.remove(record.id);
    await storage.delete('record');
    await storage.setAlarm(t + TOMBSTONE_MS);
  }

  async remove() {
    await this.#end();
    return { deleted: true };
  }

  async get() {
    const record = await this.ctx.storage.get('record');
    return record ? pub(await this.#observe(record)) : notFound();
  }

  async alarm() {
    const { storage, container } = this.ctx;
    const t = this.now();
    let next = t + ALARM_MS;
    try {
      const deletedAt = await storage.get('deleted');
      const record = await storage.get('record');
      if (deletedAt !== undefined) {
        await this.#end();
        next = deletedAt + TOMBSTONE_MS;
        if (t >= next) { await storage.deleteAlarm(); await storage.deleteAll(); next = undefined; }
      } else if (!record) {
        if (container.running) await container.destroy();
        next = undefined;
      } else if (t >= record.deleteAt) {
        await this.#end();
        next = t + TOMBSTONE_MS;
      } else {
        next = Math.min(next, record.deleteAt);
        if (container.running) {
          await container.setInactivityTimeout(IDLE_MS);
          if (record.status === 'starting' && !this.creating) await this.create(); // restarted before it was ready
        } else if (!this.creating) {
          if (record.status === 'starting') await this.#end();
          else await this.#observe(record);
        }
      }
    } catch {
      next = t + 10_000; // always set again: the alarm is what stops the billing
    }
    if (next !== undefined) await storage.setAlarm(next);
  }

  async #live() {
    const record = await this.ctx.storage.get('record');
    if (!record) return await this.ctx.storage.get('deleted') === undefined ? notFound() : gone();
    if (this.deleted || this.now() >= record.deleteAt || (await this.#observe(record)).status !== 'running' || !this.ctx.container.running) return gone();
    return { record };
  }

  async #withContainer(fn) {
    const live = await this.#live();
    if (live.error) return live;
    try { return await fn(live.record); } catch (e) {
      if (!this.ctx.container.running || this.deleted) return gone();
      throw e;
    }
  }

  async #run(argv, options) {
    const p = await this.ctx.container.exec(argv, options);
    const r = await p.output();
    return { exitCode: r.exitCode, stdout: new TextDecoder().decode(r.stdout), stderr: new TextDecoder().decode(r.stderr) };
  }

  startCommand({ commandId, cmd, cwd, timeoutMs }) {
    return this.#withContainer(async ({ envs }) => {
      const r = await this.#run(['bash', '-c', LAUNCHER, 'cc-launch', `${CMD_DIR}/${commandId}`, String(timeoutMs / 1000), cwd, cmd], { env: envs });
      return r.exitCode === 0 ? { commandId } : failure(500, 'internal', 'the command could not be started');
    });
  }

  readCommand({ commandId, out, err, waitMs }) {
    return this.#withContainer(async () => {
      const r = await this.#run(['node', '-e', READER, `${CMD_DIR}/${commandId}`, String(out), String(err), String(waitMs)]);
      if (r.exitCode !== 0) return failure(500, 'internal', 'the command output could not be read');
      const data = JSON.parse(r.stdout);
      return data.missing ? failure(404, 'not_found', 'no such command') : data;
    });
  }

  killCommand({ commandId }) {
    return this.#withContainer(async () => {
      const r = await this.#run(['bash', '-c', KILLER, 'cc-kill', `${CMD_DIR}/${commandId}`]);
      return r.exitCode === 0 ? { killed: true } : failure(500, 'internal', 'the command could not be killed');
    });
  }

  writeFile(path, body) {
    return this.#withContainer(async () => {
      const r = await this.#run(['sh', '-c', 'mkdir -p -- "$(dirname -- "$1")" && cat >"$1"', 'cc-put', path], { ...(body && { stdin: body }), stdout: 'ignore' });
      return r.exitCode === 0 ? { ok: true } : failure(500, 'internal', `the file could not be written: ${r.stderr.trim().slice(-200)}`);
    });
  }

  // The size comes first, so the caller can tell a cut-off download from a whole one.
  readFile(path) {
    return this.#withContainer(async () => {
      const stat = await this.#run(['sh', '-c', '[ -f "$1" ] && [ -r "$1" ] && stat -c %s -- "$1"', 'cc-stat', path]);
      if (stat.exitCode !== 0) return failure(404, 'not_found', 'no such file');
      const p = await this.ctx.container.exec(['head', '-c', stat.stdout.trim(), '--', path], { stderr: 'ignore' });
      return { stream: p.stdout, size: Number(stat.stdout) };
    });
  }
}

// What leaves a container. The URL comes from the Host header, which code in the container controls, while the
// intercept matched the TLS name: so the hostname is checked for every request, not only those with a key.
export async function outbound(request, { host, headers }, fetchFn) {
  const url = new URL(request.url);
  const matches = host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host;
  if (!matches || url.port || (headers && url.protocol !== 'https:')) return new Response('Forbidden', { status: 403 });
  if (!headers) return fetchFn(request, { redirect: 'manual' });
  const keyed = new Request(url, request);
  for (const [name, value] of headers) keyed.headers.set(name, value);
  return fetchFn(keyed, { redirect: 'manual' }); // a redirect must not carry the key elsewhere
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const reply = (r) => (r?.error ? json(r.error.status, { error: { code: r.error.code, message: r.error.message } }) : json(200, r));

async function authorized(request, secret) {
  const hash = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([hash(request.headers.get('Authorization') ?? ''), hash(`Bearer ${secret}`)]);
  // timingSafeEqual is a Workers extension; Node's Web Crypto (tests) has none.
  return crypto.subtle.timingSafeEqual?.(a, b) ?? a.reduce((diff, x, i) => diff | (x ^ b[i]), 0) === 0;
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_JSON) throw bad('the request body is too large');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(await new Blob(chunks).text()); } catch { throw bad('the body is not JSON'); }
  if (!value || typeof value !== 'object') throw bad('the body is not a JSON object');
  return value;
}

const strings = (o, key, max) => o && typeof o === 'object' && !Array.isArray(o) && Object.entries(o).every(([k, v]) => key.test(k) && typeof v === 'string' && v.length <= max && !v.includes('\0'));

function createSpec({ id, labels, envs, ttlSeconds, instance, egress, rules }) {
  if (!ID_RE.test(id)) throw bad('bad sandbox id');
  if (!strings(labels, /^[A-Za-z0-9_.-]+$/, 2000) || Object.values(labels).some((v) => /[\r\n]/.test(v))) throw bad('bad labels');
  if (!strings(envs, /^[A-Za-z_][A-Za-z0-9_]*$/, MAX_ARG)) throw bad('bad envs');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) throw bad('bad ttlSeconds');
  if (!INSTANCES.includes(instance)) throw bad('bad instance');
  if (egress !== null && !(Array.isArray(egress) && egress.every((h) => typeof h === 'string' && h.length <= 253 && EGRESS_RE.test(h)))) throw bad('bad egress list');
  const ok = (r) => typeof r?.host === 'string' && r.host.length <= 253 && HOST_RE.test(r.host)
    && typeof r.header === 'string' && HEADER_RE.test(r.header) && !HOP_HEADERS.includes(r.header.toLowerCase())
    && typeof r.value === 'string' && r.value.length <= 16_000 && /^[\x20-\x7e]+$/.test(r.value);
  if (!Array.isArray(rules) || rules.length > 64 || !rules.every(ok)) throw bad('bad rules');
  const hosts = new Set([...(egress ?? []), ...rules.map((r) => r.host)]).size;
  if (hosts > MAX_HOSTS) throw bad(`${hosts} hosts, and a sandbox takes ${MAX_HOSTS}. Next step: shorten the egress allow list.`);
  return { id, labels, envs, ttlSeconds: Math.min(ttlSeconds, MAX_TTL), instance, egress, rules };
}

const count = (value, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0) throw bad('bad number');
  return Math.min(n, max);
};
const absolute = (p, what) => {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > 4096 || p.includes('\0')) throw bad(`${what} must be an absolute path`);
  return p;
};

// A stream cut short ends cleanly, so count the bytes and fail the response instead.
const whole = (stream, size) => {
  let seen = 0;
  return stream.pipeThrough(new TransformStream({
    transform(chunk, out) { seen += chunk.byteLength; out.enqueue(chunk); },
    flush(out) { if (seen !== size) out.error(new Error('the file was cut off')); },
  }));
};

async function route(request, env) {
  const url = new URL(request.url);
  const q = url.searchParams;
  const method = request.method;
  if (url.pathname === '/health' && method === 'GET') return json(200, { ok: true, protocol: PROTOCOL });
  const match = url.pathname.match(/^\/v1\/sandboxes(?:\/([^/]+)(?:\/(commands|files)(?:\/([^/]+))?)?)?$/);
  const nothing = () => reply(failure(404, 'not_found', 'no such route'));
  if (!match) return nothing();
  const [, id, kind, commandId] = match;
  if (!id) {
    if (method === 'POST') {
      const spec = createSpec(await body(request));
      return reply(await env.SANDBOX.getByName(spec.id).create(spec));
    }
    if (method !== 'GET') return nothing();
    const want = q.getAll('label').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]);
    const all = await env.REGISTRY.getByName('registry').list();
    return json(200, { sandboxes: all.filter((r) => want.every(([k, v]) => Object.hasOwn(r.labels, k) && r.labels[k] === v)) });
  }
  if (!ID_RE.test(id)) throw bad('bad sandbox id');
  const sandbox = env.SANDBOX.getByName(id);
  if (!kind) {
    if (method === 'GET') return reply(await sandbox.get());
    return method === 'DELETE' ? reply(await sandbox.remove()) : nothing();
  }
  if (kind === 'files') {
    if (commandId) return nothing();
    const path = absolute(q.get('path'), 'path');
    if (method === 'PUT') return reply(await sandbox.writeFile(path, request.body));
    if (method !== 'GET') return nothing();
    const file = await sandbox.readFile(path);
    return file.error ? reply(file) : new Response(whole(file.stream, file.size), { headers: { 'Content-Type': 'application/octet-stream' } });
  }
  if (!commandId) {
    if (method !== 'POST') return nothing();
    const { commandId: cid, cmd, cwd, timeoutMs } = await body(request);
    if (!CID_RE.test(cid)) throw bad('bad commandId');
    if (typeof cmd !== 'string' || !cmd || cmd.includes('\0') || new TextEncoder().encode(cmd).length > MAX_ARG) throw bad('bad cmd');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0) throw bad('bad timeoutMs');
    return reply(await sandbox.startCommand({ commandId: cid, cmd, cwd: absolute(cwd, 'cwd'), timeoutMs: Math.min(timeoutMs, MAX_TTL * 1000) }));
  }
  if (!CID_RE.test(commandId)) throw bad('bad commandId');
  if (method === 'DELETE') return reply(await sandbox.killCommand({ commandId }));
  if (method !== 'GET') return nothing();
  return reply(await sandbox.readCommand({ commandId, out: count(q.get('out')), err: count(q.get('err')), waitMs: count(q.get('waitMs'), 25_000) }));
}

export async function handle(request, env) {
  if (!env.SANDBOX_API_KEY) return reply(failure(503, 'secret_unset', 'SANDBOX_API_KEY is not set'));
  if (!await authorized(request, env.SANDBOX_API_KEY)) return reply(failure(401, 'unauthorized', 'wrong or missing bearer secret'));
  try {
    return await route(request, env);
  } catch (e) {
    // Only our own refusals are passed on: a platform error text could hold a value from the request.
    return reply(e?.bad ? failure(400, 'bad_request', e.message) : failure(500, 'internal', 'the Worker failed'));
  }
}
