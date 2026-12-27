import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractSuite } from './provider-contract.mjs';
import { createProvider } from '../src/providers/cloudflare.mjs';
import { classifyCreateFailure } from '../src/create-routing.mjs';
import { installId } from '../src/config.mjs';

const KEY = 'cf_worker_secret_0000000000000000';
const GH = 'ghp_cloudflare_test_secret';
const OAT = 'sk-ant-oat01-cloudflaretest';
const URL_ = 'https://cloudycloud-sandbox-1a2b3c4d.acme.workers.dev';
const SECRETS = [KEY, GH, OAT, Buffer.from(`x-access-token:${GH}`).toString('base64')];

const json = (status, body) => new Response(JSON.stringify(body), { status });
const error = (status, code, message = code) => json(status, { error: { code, message } });
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });

// Our Worker's HTTP API as the spec describes it, in memory. `z.on(method, pathRegex, fn)` overrides one route;
// `z.drop(method, pathRegex, times)` applies the request and then loses the answer.
function fakeWorker() {
  const z = { log: [], store: new Map(), commands: new Map(), starts: 0, files: new Map(), overrides: [], drops: [], chunk: 1024, result: () => ({}) };
  const route = (method, u, body) => {
    const p = u.pathname;
    if (p === '/health') return json(200, { ok: true, protocol: 1 });
    if (p === '/v1/sandboxes' && method === 'POST') {
      if (!z.store.has(body.id)) z.store.set(body.id, { id: body.id, labels: body.labels, status: 'running', startedAt: body.labels.startedAt, deleteAt: body.labels.deleteAt });
      return json(200, z.store.get(body.id));
    }
    if (p === '/v1/sandboxes') {
      const want = u.searchParams.getAll('label').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]);
      return json(200, { sandboxes: [...z.store.values()].filter((r) => z.ignoreFilter || want.every(([k, v]) => r.labels[k] === v)) });
    }
    const [, id, kind, cid] = p.match(/^\/v1\/sandboxes\/([^/]+)(?:\/(commands|files))?(?:\/([^/]+))?$/);
    if (!kind && method === 'DELETE') { z.store.delete(id); return json(200, { deleted: true }); }
    if (!z.store.has(id)) return error(404, 'not_found');
    if (!kind) return json(200, z.store.get(id));
    if (kind === 'files') {
      const name = `${id} ${u.searchParams.get('path')}`;
      if (method === 'PUT') { z.files.set(name, body); return json(200, { ok: true }); }
      return z.files.has(name) ? new Response(z.files.get(name)) : error(404, 'not_found');
    }
    if (method === 'POST') {
      if (!z.commands.has(body.commandId)) { z.starts++; z.commands.set(body.commandId, { ...body, ...z.result(body.cmd) }); }
      return json(200, { commandId: body.commandId });
    }
    if (method === 'DELETE') return json(200, { killed: true });
    const c = z.commands.get(cid);
    if (!c) return error(404, 'not_found');
    const read = (stream, from) => Buffer.from(c[stream] ?? '').subarray(from, from + z.chunk);
    const from = { out: Number(u.searchParams.get('out')), err: Number(u.searchParams.get('err')) };
    const o = read('out', from.out), e = read('err', from.err);
    const more = from.out + o.length < Buffer.byteLength(c.out ?? '') || from.err + e.length < Buffer.byteLength(c.err ?? '');
    return json(200, { out: o.toString('base64'), err: e.toString('base64'), outNext: from.out + o.length, errNext: from.err + e.length, more, exitCode: c.hang ? null : c.code ?? 0 });
  };
  z.on = (method, re, fn) => z.overrides.push({ method, re, fn });
  z.drop = (method, re, times = 1) => z.drops.push({ method, re, times });
  z.fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.headers['Content-Type'] === 'application/json' ? JSON.parse(init.body) : init.body;
    z.log.push({ method: init.method, url: String(url), path: u.pathname, headers: init.headers, body, redirect: init.redirect });
    const forced = z.overrides.find((o) => o.method === init.method && o.re.test(u.pathname))?.fn(u, body, init);
    if (forced !== undefined) return forced;
    const res = route(init.method, u, body);
    const d = z.drops.find((x) => x.method === init.method && x.re.test(u.pathname) && x.times > 0);
    if (d) { d.times--; throw dropped(); }
    return res;
  };
  z.calls = (method, re) => z.log.filter((l) => l.method === method && re.test(l.path));
  return z;
}

const CREATE = /^\/v1\/sandboxes$/, ONE = /^\/v1\/sandboxes\/[^/]+$/, START = /\/commands$/, POLL = /\/commands\/[^/]+$/;
const cfg = () => { const f = join(mkdtempSync(join(tmpdir(), 'cc-cf-')), 'env'); writeFileSync(f, ''); return f; };
const mk = (z, env = {}, deps = {}) => createProvider({
  CLOUDFLARE_SANDBOX_URL: URL_, CLOUDFLARE_SANDBOX_API_KEY: KEY, GH_TOKEN: GH, CLAUDE_CODE_OAUTH_TOKEN: OAT, CLOUDY_CLOUD_CONFIG: cfg(), ...env,
}, { fetchFn: z.fetch, sleep: async () => {}, ...deps });
const create = (p, extra = {}) => p.create({ image: 'x', envs: {}, labels: { purpose: 'cloudy-cloud' }, ttlSeconds: 3600, ...extra });
const caught = (promise) => promise.then(() => { throw new Error('should reject'); }, (e) => e);
const clean = (e) => { const text = `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''} ${e.short ?? ''} ${e.next ?? ''}`; for (const s of SECRETS) assert.ok(!text.includes(s), text); };

contractSuite('cloudflare', ({ withKey }) => mk(fakeWorker(), withKey ? {} : { CLOUDFLARE_SANDBOX_API_KEY: undefined }));

test('cloudflare: the Worker URL must be an https workers.dev address, or nothing is sent', async () => {
  for (const url of [undefined, 'http://x.acme.workers.dev', 'https://evil.example', 'https://u:p@x.workers.dev', 'https://x.workers.dev:8443']) {
    const z = fakeWorker();
    const e = await caught(create(mk(z, { CLOUDFLARE_SANDBOX_URL: url })));
    assert.equal(e.code, 'no_key');
    assert.match(e.message, /Next step: cloudycloud providers add cloudflare/);
    assert.equal(z.log.length, 0);
  }
});

test('cloudflare: create sets the deadline and labels, and keys travel only in the rules', async () => {
  const z = fakeWorker();
  const env = { CLOUDY_CLOUD_CONFIG: cfg() };
  const p = mk(z, env, { now: () => 1_000_000 });
  const s = await create(p, { ttlSeconds: 999_999, envs: { FOO: 'bar' }, secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  const [post] = z.calls('POST', CREATE);
  assert.equal(post.body.ttlSeconds, 86400);
  assert.equal(post.body.labels.deleteAt, new Date(1_000_000 + 86_400_000).toISOString());
  assert.equal(post.body.labels.install, installId(env));
  assert.equal(s.deleteAt, 1_000_000 + 86_400_000);
  assert.equal(post.body.egress, null);
  assert.equal(post.body.envs.GH_TOKEN, 'cloudy-cloud-placeholder-GH_TOKEN');
  assert.equal(post.body.envs.CLAUDE_CODE_OAUTH_TOKEN, 'cloudy-cloud-placeholder-CLAUDE_CODE_OAUTH_TOKEN');
  assert.equal(post.body.envs.HOME, '/root');
  assert.deepEqual(post.body.rules.map((r) => r.host), ['github.com', 'api.github.com', 'api.anthropic.com']);
  assert.equal(post.body.rules[2].value, `Bearer ${OAT}`);
  for (const l of z.log) {
    for (const secret of SECRETS.slice(1)) {
      assert.ok(!l.url.includes(secret));
      assert.ok(!JSON.stringify({ ...l.body, rules: undefined }).includes(secret));
    }
    assert.ok(!l.url.includes(KEY));
    assert.equal(l.redirect, 'error');
  }
  assert.match(z.calls('POST', START)[0].body.cmd, /cloudflare-containers-ca\.crt[\s\S]*claude-code/);
});

test('cloudflare: a key that cannot stay out of the sandbox is refused before any request', async () => {
  const z = fakeWorker();
  const p = mk(z);
  for (const bad of [
    () => p.secretRules({ profile: { auth: 'chatgpt', name: 'c' } }),
    () => p.secretRules({ mcp: { literal: ['m'] } }),
    () => p.secretRules({ mcp: { servers: { m: { type: 'stdio', env: { T: '${GH_TOKEN}' } } } } }),
    () => p.secretRules({ secrets: ['UNKNOWN_TOKEN'] }),
  ]) assert.throws(bad, (e) => e.credentialRefusal === true && /Next step:/.test(e.message));
  const e = await caught(create(p, { envs: { SNEAKY: `x ${GH}` } }));
  assert.ok(e.credentialRefusal);
  clean(e);
  assert.ok((await caught(create(mk(z, { GH_TOKEN: undefined })))).credentialRefusal);
  const bad = await caught(create(mk(z, { GH_TOKEN: 'ghp_has\nnewline_0000' })));
  assert.ok(bad.credentialRefusal && !bad.message.includes('newline_0000'));
  assert.equal(z.log.length, 0);
});

test('cloudflare: an egress list adds the setup hosts, and more than 32 hosts is refused', async () => {
  const z = fakeWorker();
  await create(mk(z), { egress: { allow: ['api.anthropic.com'] } });
  assert.ok(z.calls('POST', CREATE)[0].body.egress.includes('deb.debian.org'));
  const n = z.log.length;
  const e = await caught(create(mk(z), { egress: { allow: Array.from({ length: 30 }, (_, i) => `h${i}.example.com`) } }));
  assert.equal(e.code, 'invalid_request');
  assert.equal(z.log.length, n);
});

test('cloudflare: labels are rechecked here and a foreign sandbox is never touched', async () => {
  const z = fakeWorker();
  z.ignoreFilter = true;
  const foreign = 'cc-ffffffff-0000000000000000';
  z.store.set(foreign, { id: foreign, labels: { purpose: 'cloudy-cloud', install: 'someoneelse' }, status: 'running' });
  const p = mk(z);
  const s = await create(p, { labels: { owner: 'o1' } });
  assert.deepEqual((await p.list({ owner: 'o1' })).map((m) => m.id), [s.id]);
  assert.deepEqual((await p.list()).map((m) => m.id), [s.id]);
  await assert.rejects(p.connect(foreign), { code: 'not_found' });
  await assert.rejects(p.delete(foreign), { code: 'not_found' });
  assert.equal(z.calls('DELETE', ONE).length, 0);
  assert.equal((await p.connect(s.id)).id, s.id);
});

test('cloudflare: a lost create answer is recovered by repeating the same id', async () => {
  const z = fakeWorker();
  z.drop('POST', CREATE);
  const s = await create(mk(z));
  const posts = z.calls('POST', CREATE);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.id, posts[1].body.id);
  assert.deepEqual([...z.store.keys()], [s.id]);
});

test('cloudflare: a create that stays unanswered is deleted by its id', async () => {
  const z = fakeWorker();
  z.drop('POST', CREATE, 3);
  const e = await caught(create(mk(z)));
  assert.equal(e.code, 'transient');
  assert.equal(z.store.size, 0);
  assert.equal(z.calls('DELETE', ONE)[0].path.split('/').at(-1), z.calls('POST', CREATE)[0].body.id);

  const y = fakeWorker();
  y.drop('POST', CREATE, 3);
  y.drop('DELETE', ONE, 3);
  const u = await caught(create(mk(y)));
  assert.equal(u.code, 'cleanup_unconfirmed');
  assert.equal(u.allocated, true);
  assert.equal(u.machineId, y.calls('POST', CREATE)[0].body.id);
});

test('cloudflare: provider_unreachable only when nothing could have arrived', async () => {
  const z = fakeWorker();
  z.on('GET', /health/, () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); });
  const e = await caught(create(mk(z)));
  assert.equal(e.code, 'provider_unreachable');
  assert.equal(z.calls('POST', CREATE).length, 0);
});

test('cloudflare: quota, rate limit and Worker errors map to the core codes', async () => {
  const cases = [
    [() => error(502, 'start_failed', 'account instance limit exceeded'), 'quota_exceeded', 'next'],
    [() => new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } }), 'rate_limited', 'next'],
    [() => error(401, 'unauthorized'), 'no_key', 'next'],
    [() => error(503, 'secret_unset'), 'no_key', 'next'],
    [() => new Response('<html>404</html>', { status: 404 }), 'no_key', 'next'],
    [() => error(400, 'bad_request', `bad value ${GH}`), 'invalid_request', undefined],
    [() => new Response('error code: 1010', { status: 403 }), 'transient', 'reconcile'],
    [() => error(502, 'start_failed', 'not ready'), 'transient', 'reconcile'],
  ];
  for (const [answer, code, route] of cases) {
    const z = fakeWorker();
    z.on('POST', CREATE, answer);
    const e = await caught(create(mk(z)));
    assert.equal(e.code, code);
    assert.equal(classifyCreateFailure(e), route, code);
    assert.match(e.message, /Next step:/);
    if (code === 'rate_limited') assert.equal(e.retryAfterSeconds, 7);
    clean(e);
  }
  const z = fakeWorker();
  z.on('GET', /health/, () => json(200, { ok: true, protocol: 2 }));
  assert.equal((await caught(create(mk(z)))).code, 'no_key');
  assert.equal(z.calls('POST', CREATE).length, 0);
});

test('cloudflare: a failed setup deletes the sandbox, or says the deletion is unconfirmed', async () => {
  const z = fakeWorker();
  z.result = () => ({ code: 100, err: `E: apt failed ${OAT}` });
  const e = await caught(create(mk(z)));
  assert.equal(e.code, 'provision_failed');
  clean(e);
  assert.equal(z.store.size, 0);

  z.on('DELETE', ONE, () => error(500, 'internal'));
  assert.equal((await caught(create(mk(z)))).code, 'cleanup_unconfirmed');
});

test('cloudflare: abort deletes the sandbox', async () => {
  for (const [method, re] of [['POST', CREATE], ['POST', START]]) {
    const z = fakeWorker();
    const ac = new AbortController();
    z.on(method, re, (u, body) => {
      if (re === CREATE) z.store.set(body.id, { id: body.id, labels: body.labels });
      ac.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const e = await caught(create(mk(z), { signal: ac.signal }));
    assert.equal(e.name, 'AbortError');
    assert.equal(z.store.size, 0);
  }
});

test('cloudflare: a lost start answer starts the command once', async () => {
  const z = fakeWorker();
  const s = await create(mk(z));
  const before = z.starts;
  z.drop('POST', START);
  await s.commands.run('echo hi');
  assert.equal(z.starts, before + 1);
});

test('cloudflare: long output survives dropped polls, byte for byte', async () => {
  const z = fakeWorker();
  const s = await create(mk(z));
  const long = 'héllo wörld €\n'.repeat(500);
  z.result = () => ({ out: long, err: 'warn\n' });
  z.chunk = 101; // splits multibyte characters between reads
  z.drop('GET', POLL, 3);
  let streamed = '';
  const r = await s.commands.run('cat big', { onStdout: (c) => { streamed += c; } });
  assert.equal(r.stdout, long);
  assert.equal(streamed, long);
  assert.equal(r.stderr, 'warn\n');
});

test('cloudflare: exit codes, timeouts, abort and a stopped sandbox', async () => {
  const z = fakeWorker();
  const s = await create(mk(z));
  z.result = () => ({ code: 2, out: 'o', err: `bad ${GH}` });
  const e = await caught(s.commands.run('x'));
  assert.equal(e.exitCode, 2);
  clean(e);
  z.result = () => ({ code: 124 });
  assert.equal((await caught(s.commands.run('x', { timeoutMs: 5000 }))).code, 'timeout');

  const ac = new AbortController();
  z.result = () => ({ hang: true });
  z.on('GET', POLL, () => { if (ac.signal.aborted) return undefined; ac.abort(); return undefined; });
  assert.equal((await caught(s.commands.run('sleep 99', { signal: ac.signal }))).name, 'AbortError');
  assert.equal(z.calls('DELETE', POLL).length, 1);

  z.overrides.length = 0;
  z.on('POST', START, () => error(410, 'gone'));
  const gone = await caught(s.commands.run('x'));
  assert.equal(gone.code, 'not_found');
  assert.match(gone.message, /files are lost[\s\S]*Next step:/);
});

test('cloudflare: files round trip, and an unconfirmed or missing delete is never success', async () => {
  const z = fakeWorker();
  const p = mk(z);
  const s = await create(p);
  const bytes = Buffer.from([0, 255, 10, 13]);
  await s.files.write('/root/a b', bytes);
  assert.deepEqual(await s.files.read('/root/a b'), bytes);
  await assert.rejects(s.files.read('/root/none'), { code: 'not_found' });
  await assert.rejects(s.files.write('/root/big', Buffer.alloc(90 * 1024 * 1024 + 1)), { code: 'invalid_request' });

  z.on('DELETE', ONE, () => new Response('<html>ok</html>'));
  await assert.rejects(s.kill(), { code: 'transient' });
  z.overrides.length = 0;
  z.on('GET', ONE, () => new Response('<html>404</html>', { status: 404 }));
  await assert.rejects(s.kill(), { code: 'no_key' });
  z.overrides.length = 0;
  z.on('GET', CREATE, () => json(200, {}));
  await assert.rejects(p.list(), { code: 'transient' });
});

test('cloudflare: a command that never reports an exit code is killed and times out', async () => {
  const z = fakeWorker();
  let clock = 1_000_000;
  const s = await create(mk(z, {}, { now: () => clock }));
  z.result = () => ({ hang: true, out: 'partial' });
  let polls = 0;
  z.on('GET', POLL, () => { if (++polls > 50) throw new Error('still polling'); clock += 25_000; return undefined; });
  const e = await caught(s.commands.run('x', { timeoutMs: 60_000 }));
  assert.equal(e.code, 'timeout');
  assert.equal(e.stdout, 'partial');
  assert.equal(z.calls('DELETE', POLL).length, 1);

  polls = 0;
  clock = s.deleteAt - 60_000;
  const late = await caught(s.commands.run('x')); // no time limit of its own: the sandbox deadline ends it
  assert.equal(late.code, 'transient');
  assert.ok(polls < 50);
  assert.equal(z.calls('DELETE', POLL).length, 2);
});

test('cloudflare: any failed poll kills the command, and a rate limit is waited out', async () => {
  const z = fakeWorker();
  const waits = [];
  const s = await create(mk(z, {}, { sleep: async (ms) => { waits.push(ms); } }));
  z.result = () => ({ hang: true });
  z.on('GET', POLL, () => error(500, 'internal'));
  assert.equal((await caught(s.commands.run('x'))).code, 'transient');
  assert.equal(z.calls('DELETE', POLL).length, 1);
  assert.ok(waits.reduce((a, b) => a + b, 0) >= 45_000, 'a short network outage must not end a long command');

  z.overrides.length = 0;
  z.result = () => ({ out: 'ok' });
  let n = 0;
  waits.length = 0;
  z.on('GET', POLL, () => (n++ ? undefined : new Response('slow', { status: 429, headers: { 'Retry-After': '7' } })));
  assert.equal((await s.commands.run('x')).stdout, 'ok');
  assert.deepEqual(waits, [7000]);
});

test('cloudflare: a rate-limited delete is repeated, so the sandbox does not keep billing', async () => {
  const z = fakeWorker();
  const s = await create(mk(z));
  let n = 0;
  z.on('DELETE', ONE, () => (n++ ? undefined : new Response('slow', { status: 429 })));
  await s.kill();
  assert.equal(z.store.size, 0);
});

test('cloudflare: a poll whose offsets do not match its bytes is not used', async () => {
  const z = fakeWorker();
  const s = await create(mk(z));
  z.result = () => ({ out: 'hello' });
  let n = 0;
  z.on('GET', POLL, () => (n++ ? undefined : json(200, { out: Buffer.from('he').toString('base64'), err: '', outNext: 5, errNext: 0, more: true, exitCode: null })));
  assert.equal((await s.commands.run('x')).stdout, 'hello');
  z.overrides.length = 0;
  let polls = 0;
  z.on('GET', POLL, () => { if (++polls > 50) throw new Error('still polling'); return json(200, { out: '', err: '', outNext: 0, errNext: 0, more: true, exitCode: 0 }); });
  assert.equal((await caught(s.commands.run('x'))).code, 'transient');
  assert.ok(polls < 50);
});

test('cloudflare: a created sandbox that is not running is deleted and not used', async () => {
  const z = fakeWorker();
  z.on('POST', CREATE, (u, body) => { const r = { id: body.id, labels: body.labels, status: 'failed' }; z.store.set(body.id, r); return json(200, r); });
  assert.equal((await caught(create(mk(z)))).code, 'transient');
  assert.equal(z.calls('POST', START).length, 0);
  assert.equal(z.store.size, 0);
});

test('cloudflare: "gone" is not a confirmed delete, and a refused list does not say nothing was started', async () => {
  const z = fakeWorker();
  const p = mk(z);
  const s = await create(p);
  z.on('GET', ONE, () => error(410, 'gone'));
  assert.equal((await caught(p.delete(s.id))).code, 'transient'); // callers read not_found as deleted
  z.on('GET', CREATE, () => error(401, 'unauthorized'));
  const e = await caught(p.list());
  assert.equal(e.code, 'no_key');
  assert.doesNotMatch(e.message, /Nothing was started/);
});

test('cloudflare: a named secret without a secret-like name is kept out of the sandbox too', async () => {
  const z = fakeWorker();
  const p = mk(z, { LINEAR_KEY: 'lin_real_value_123' });
  const rules = p.secretRules({ secrets: ['LINEAR_KEY'], mcp: { servers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_KEY}' } } } } });
  const e = await caught(create(p, { secrets: ['LINEAR_KEY'], inject: { rules }, envs: { X: 'lin_real_value_123' } }));
  assert.ok(e.credentialRefusal);
  assert.equal(z.log.length, 0);
});

test('cloudflare: the setup hosts include where astral.sh redirects its installer', async () => {
  const z = fakeWorker();
  await create(mk(z), { egress: { allow: ['api.anthropic.com'] } });
  assert.ok(z.calls('POST', CREATE)[0].body.egress.includes('releases.astral.sh'));
});
