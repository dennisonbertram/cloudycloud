// Fake Cloudflare bindings for providers/cloudflare-worker/core.js: a container, Durable Object storage, an
// alarm and a clock. exec() either answers from memory, or (real: true, Linux) runs the argv here.
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { handle, RegistryLogic, SandboxLogic } from '../src/providers/cloudflare-worker/core.js';

export const SECRET = 'cf_worker_secret_0000000000000000';
const bytes = (b) => new ReadableStream({ type: 'bytes', start(c) { if (b.length) c.enqueue(new Uint8Array(b)); c.close(); } });
const done = (exitCode, stdout = '', stderr = '') => {
  const out = Buffer.from(stdout), err = Buffer.from(stderr);
  return { exitCode: Promise.resolve(exitCode), stdout: bytes(Buffer.from(out)), output: async () => ({ exitCode, stdout: out, stderr: err }) };
};

function realExec([file, ...args], { env, stdin } = {}) {
  const child = spawn(file, args, { env: { PATH: process.env.PATH, ...env } });
  child.stdin.on('error', () => {});
  if (stdin) Readable.fromWeb(stdin).pipe(child.stdin); else child.stdin.end();
  const out = [], err = [];
  child.stdout.on('data', (d) => out.push(d));
  child.stderr.on('data', (d) => err.push(d));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(done(code, Buffer.concat(out), Buffer.concat(err))));
  });
}

export function fakeStorage() {
  const map = new Map();
  const s = {
    map, alarm: null, calls: 0,
    async get(k) { s.calls++; return structuredClone(map.get(k)); },
    async put(k, v) { s.calls++; map.set(k, structuredClone(v)); },
    async delete(k) { s.calls++; map.delete(k); },
    async list({ prefix }) { s.calls++; return new Map([...map].filter(([k]) => k.startsWith(prefix))); },
    async deleteAll() { s.calls++; map.clear(); },
    async setAlarm(t) { s.calls++; s.alarm = t; },
    async deleteAlarm() { s.alarm = null; },
  };
  return s;
}

export function fakeCloudflare({ real = false, secret = SECRET, readyMs } = {}) {
  const z = { clock: 1_000_000, boxes: new Map(), commands: new Map(), files: new Map(), result: () => ({}), hooks: {} };
  const registry = new RegistryLogic({ storage: (z.registryStorage = fakeStorage()) });

  const answer = async (argv, options) => {
    const [, , , name, a] = argv;
    if (argv[0] === 'true') return done(0);
    if (name === 'cc-launch') {
      if (!z.commands.has(a)) z.commands.set(a, { cmd: argv[7], ...z.result(argv[7]) });
      return done(0);
    }
    if (argv[0] === 'node') {
      const c = z.commands.get(argv[3]);
      if (!c) return done(0, '{"missing":true}');
      const read = (s, from) => Buffer.from(c[s] ?? '').subarray(from, from + 1024);
      const o = read('out', +argv[4]), e = read('err', +argv[5]);
      const outNext = +argv[4] + o.length, errNext = +argv[5] + e.length;
      const more = outNext < Buffer.byteLength(c.out ?? '') || errNext < Buffer.byteLength(c.err ?? '');
      return done(0, JSON.stringify({ out: o.toString('base64'), err: e.toString('base64'), outNext, errNext, more, exitCode: c.hang ? null : c.code ?? 0 }));
    }
    if (name === 'cc-kill') return done(0);
    if (name === 'cc-put') { z.files.set(a, Buffer.from(options.stdin ? await new Response(options.stdin).arrayBuffer() : [])); return done(0); }
    if (name === 'cc-stat') return z.files.has(a) ? done(0, `${z.files.get(a).length}\n`) : done(1);
    if (argv[0] === 'head') return done(0, z.files.get(argv[4]));
    throw new Error(`unexpected exec ${argv.join(' ')}`);
  };

  const box = (id) => {
    if (z.boxes.has(id)) return z.boxes.get(id);
    const storage = fakeStorage();
    let exit;
    const container = {
      running: false, starts: [], intercepts: [], execs: [], destroys: 0, timeouts: [],
      start(options) { z.hooks.start?.(b); container.starts.push(options); container.running = true; },
      // Stops the container without destroy(), as the platform may.
      crash(error) { container.running = false; exit?.(error); },
      async destroy() { await z.hooks.destroy?.(b); container.destroys++; container.crash(new Error('destroyed')); },
      monitor() { return new Promise((resolve, reject) => { exit = (e) => (e ? reject(e) : resolve()); }); },
      async setInactivityTimeout(ms) { container.timeouts.push(ms); },
      async interceptOutboundHttp(host, f) { await z.hooks.intercept?.(b); container.intercepts.push({ scheme: 'http', host, props: f.props }); },
      async interceptOutboundHttps(host, f) { container.intercepts.push({ scheme: 'https', host, props: f.props }); },
      async exec(argv, options = {}) {
        await z.hooks.exec?.(argv, b);
        if (!container.running) throw new Error('the container is not running');
        container.execs.push({ argv, env: options.env });
        return real ? realExec(argv, options) : answer(argv, options);
      },
    };
    const ctx = { storage, container, exports: { Outbound: ({ props }) => ({ props }) } };
    const b = { id, storage, container, ctx };
    // What a deploy does: a new object over the same storage and container.
    b.restart = () => (b.logic = new SandboxLogic(ctx, { registry, now: () => z.clock, readyMs }));
    b.restart();
    z.boxes.set(id, b);
    return b;
  };
  z.box = box;
  z.env = {
    SANDBOX_API_KEY: secret,
    SANDBOX: { getByName: (id) => new Proxy({}, { get: (_, m) => (...args) => box(id).logic[m](...args) }) },
    REGISTRY: { getByName: () => registry },
  };
  z.fetch = (url, init) => handle(new Request(url, init), z.env);
  z.call = async (method, path, body, { auth = `Bearer ${SECRET}` } = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await z.fetch(`https://w.acme.workers.dev${path}`, { method, headers: { Authorization: auth }, ...(body !== undefined && { body: raw ? body : typeof body === 'string' ? body : JSON.stringify(body) }) });
    const data = Buffer.from(await res.arrayBuffer());
    let json;
    try { json = JSON.parse(data); } catch { /* raw bytes */ }
    return { status: res.status, json, data, code: json?.error?.code, text: data.toString() };
  };
  return z;
}
