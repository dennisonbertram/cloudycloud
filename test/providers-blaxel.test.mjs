import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractSuite } from './provider-contract.mjs';
import { createProvider } from '../src/providers/blaxel.mjs';

const KEY = 'blaxel-test-key-000000000000';
const GH = 'ghp_blaxel_test_secret';
const INSTALL = '0123456789abcdef';
const CONSENT = 'CLOUDY_CLOUD_BLAXEL_TOKEN_ON_BOX';

const answer = (status, body, headers) => new Response(typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body), { status, headers });
// The control plane's error body; the sandbox gateway nests the same fields under `error`.
const apiError = (status, error_code, message = error_code, headers) => answer(status, { code: status, error: message, error_code, message }, headers);
const offline = (code = 'ECONNRESET') => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); };
const broken = () => new Response(new ReadableStream({ start: (c) => c.error(new Error('socket hang up')) }), { status: 200 });

// A fake of the documented control plane and sandbox API. `hook(method, url, body)` may answer or throw first.
function fakeBlaxel() {
  const f = { log: [], boxes: new Map(), procs: new Map(), files: new Map(), pageShape: 'bare', hook: () => undefined };
  f.exec = (command) => ({ out: command.includes('stat -c %a') ? '600\n' : '' });
  f.add = (name, labels, extra) => f.boxes.set(name, { metadata: { name, labels, url: `https://sbx-${name}-ws.us-pdx-1.bl.run`, createdAt: '2026-12-27T00:00:00Z' }, status: 'DEPLOYED', ...extra });
  f.sent = (method, part) => f.log.filter((r) => r.method === method && r.url.includes(part));
  f.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    f.log.push({ method, url, headers: init.headers, redirect: init.redirect, body });
    const forced = await f.hook(method, u, body, init);
    if (forced) return forced;
    if (u.host === 'api.blaxel.ai') {
      const name = u.pathname.split('/')[3];
      if (!name && method === 'POST') {
        f.add(body.metadata.name, body.metadata.labels, { spec: body.spec });
        return answer(200, f.boxes.get(body.metadata.name));
      }
      if (!name) {
        const all = [...f.boxes.values()];
        if (f.pageShape === 'bare') return answer(200, all);
        const at = Number(u.searchParams.get('cursor') ?? 0);
        return answer(200, { data: all.slice(at, at + 1), meta: { nextCursor: at + 1 < all.length ? String(at + 1) : '' } });
      }
      const rec = f.boxes.get(name);
      if (!rec) return apiError(404, 'RESOURCE_NOT_FOUND');
      if (method === 'DELETE') f.boxes.delete(name);
      return answer(200, rec);
    }
    if (u.pathname.startsWith('/filesystem/')) {
      const path = decodeURIComponent(u.pathname.slice('/filesystem/'.length));
      if (method === 'PUT') {
        f.files.set(path, Buffer.from(await init.body.get('file').arrayBuffer()));
        return answer(200, { message: 'ok', path });
      }
      if (path === '/blaxel') return answer(200, { files: [], name: 'blaxel', path, subdirectories: [] });
      return f.files.has(path) ? answer(200, f.files.get(path)) : answer(404, { error: 'file or directory not found', code: 'FILE_NOT_FOUND' });
    }
    const [, , name, sub, leaf] = u.pathname.split('/');
    if (!name) {
      f.procs.set(body.name, { command: body.command, out: '', err: '', code: 0, polls: 0, ...f.exec(body.command) });
      return answer(200, { name: body.name, status: 'running' });
    }
    const p = f.procs.get(name);
    if (!p) return answer(404, { error: 'no such process', code: 'PROCESS_NOT_FOUND' });
    if (sub === 'kill') {
      p.killed = true;
      return answer(200, { message: 'killed' });
    }
    if (sub === 'logs' && leaf === 'raw') {
      const all = Buffer.from(u.searchParams.get('stream') === 'stderr' ? p.err : p.out);
      const at = Number(u.searchParams.get('offset'));
      if (at > all.length) return answer(416, { error: 'past the end' });
      return answer(200, new Uint8Array(all.subarray(at, at + Math.min(p.chunk ?? Infinity, Number(u.searchParams.get('limit')) || Infinity))), { 'x-log-offset': String(at), 'x-log-size': String(all.length) });
    }
    const running = !p.killed && p.polls-- > 0;
    return answer(200, { name, status: running ? 'running' : p.killed ? 'killed' : p.code ? 'failed' : 'completed', exitCode: running ? 0 : p.code });
  };
  return f;
}

function setup({ withKey = true, deps = {}, env: extra = {}, consent = true, fake = fakeBlaxel() } = {}) {
  const env = { CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(tmpdir(), 'bl-')), 'env'), CLOUDY_CLOUD_INSTALL_ID: INSTALL, GH_TOKEN: GH, ...(withKey && { BLAXEL_API_KEY: KEY }), ...extra };
  const baseEnv = consent ? { [CONSENT]: 'yes' } : {};
  let clock = Date.parse('2026-12-27T12:00:00Z');
  const p = createProvider(env, { fetchFn: fake.fetch, baseEnv, now: () => clock, sleep: async (ms) => { clock += ms; }, ...deps });
  const create = (o = {}) => p.create({ labels: { purpose: 'cloudy-cloud', owner: 'o1' }, ttlSeconds: 3600, ...o });
  return { p, fake, env, baseEnv, create };
}

contractSuite('blaxel', ({ withKey }) => setup({ withKey }).p);

test('create sets the deadline, the image and the memory, and sends the key only with redirects refused', async () => {
  const { fake, create } = setup({ env: { BLAXEL_WORKSPACE: 'team', BLAXEL_MEMORY_MB: '4096' } });
  const s = await create({ envs: { MODE: "it's" } });
  const [post] = fake.sent('POST', 'api.blaxel.ai/v0/sandboxes');
  assert.deepEqual(post.body.spec, { region: 'auto', runtime: { image: 'blaxel/claude-code:latest', memory: 4096, expires: '2026-12-27T13:00:00.000Z' } });
  assert.equal(post.body.metadata.labels.deleteAt, '2026-12-27T13:00:00.000Z');
  assert.equal(post.body.metadata.labels.install, INSTALL);
  assert.equal(s.deleteAt, Date.parse('2026-12-27T13:00:00Z'));
  assert.equal(s.home, '/blaxel');
  for (const r of fake.log) {
    assert.equal(r.redirect, 'error');
    assert.equal(r.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(r.headers['User-Agent'], 'cloudycloud');
    assert.equal(r.headers['X-Blaxel-Workspace'], 'team');
    assert.ok(!r.url.includes(KEY) && !r.url.includes(GH));
    assert.ok(!JSON.stringify(r.body ?? '').includes(GH), 'a secret value is only ever in the uploaded env file');
  }
  assert.equal(String(fake.files.get('/blaxel/.cloudy-cloud-env')), `MODE='it'\\''s'\nGH_TOKEN='${GH}'\n`);
  for (const r of fake.sent('POST', '/process')) assert.match(r.body.command, /^export IS_SANDBOX=1;/);
  const order = fake.log.map((r) => r.body?.command ?? r.method);
  const made = order.findIndex((c) => c.includes('install -m 600'));
  assert.ok(made > 0 && made < order.indexOf('PUT') && order.indexOf('PUT') < order.findIndex((c) => c.includes('stat -c %a')));
});

test('foreign and unlabelled sandboxes are never listed, entered or deleted, in either list shape', async () => {
  const { p, fake, create } = setup();
  const mine = await create();
  fake.add('theirs', { purpose: 'cloudy-cloud', install: 'ffffffffffffffff', owner: 'o1' });
  fake.add('plain', undefined);
  for (const shape of ['bare', 'paged']) {
    fake.pageShape = shape;
    assert.deepEqual((await p.list()).map((r) => r.id), [mine.id]);
    assert.deepEqual(await p.list({ owner: 'other' }), []);
  }
  for (const id of ['theirs', 'plain']) {
    await assert.rejects(p.connect(id), (e) => e.code === 'not_found');
    await assert.rejects(p.delete(id), (e) => e.code === 'not_found');
    await assert.rejects(p.publishPort(id, 80));
  }
  await p.delete('../workspaces');
  assert.equal(fake.sent('DELETE', '/sandboxes/').length, 0);
  assert.equal(fake.sent('GET', 'workspaces').length, 0);
});

test('a repeating cursor stops the listing', async () => {
  const { p, fake } = setup();
  fake.add('a', { purpose: 'cloudy-cloud', install: INSTALL });
  fake.hook = (method) => method === 'GET' && answer(200, { data: [...fake.boxes.values()], meta: { nextCursor: 'same' } });
  await p.list();
  assert.equal(fake.log.length, 2);
});

test('a lost create answer is found by name and marker, with one create', async () => {
  const { fake, create } = setup();
  fake.hook = (method, u, body) => {
    if (method === 'POST' && u.host === 'api.blaxel.ai') {
      fake.add(body.metadata.name, body.metadata.labels);
      return apiError(408, 'SANDBOX_CREATION_INCOMPLETE');
    }
  };
  const s = await create();
  assert.ok(fake.boxes.has(s.id));
  assert.equal(fake.sent('POST', 'api.blaxel.ai').length, 1);
});

test('a lost create: another marker is left alone, missing is transient, unreadable is unconfirmed', async () => {
  for (const [look, code] of [['other', 'transient'], ['missing', 'transient'], ['unreadable', 'cleanup_unconfirmed']]) {
    const { fake, create } = setup();
    fake.hook = (method, u, body) => {
      if (u.host !== 'api.blaxel.ai') return;
      if (method === 'POST') {
        if (look === 'other') fake.add(body.metadata.name, { purpose: 'cloudy-cloud', install: INSTALL, ccid: 'someone-else' });
        offline();
      }
      if (look === 'unreadable') return apiError(500, 'INTERNAL_ERROR');
    };
    await assert.rejects(create(), (e) => e.code === code, look);
    assert.equal(fake.sent('POST', 'api.blaxel.ai').length, 1);
    assert.equal(fake.sent('DELETE', 'api.blaxel.ai').length, 0);
  }
});

test('a create that never reached Blaxel lets the next provider run', async () => {
  const { fake, create } = setup();
  fake.hook = () => offline('ENOTFOUND');
  await assert.rejects(create(), (e) => e.code === 'provider_unreachable');
});

test('an adopted sandbox is refused, because its create values are unknown here', async () => {
  await assert.rejects(setup().p.attachSecrets('cc-abc', {}), (e) => e.code === 'machine_not_ready');
});

test('a failed setup deletes the sandbox; an unconfirmed delete says so', async () => {
  for (const deletes of [true, false]) {
    const { fake, create } = setup();
    fake.exec = () => ({ code: 1, err: `no network ${GH}` });
    if (!deletes) fake.hook = (method, u) => method === 'DELETE' && u.host === 'api.blaxel.ai' && apiError(500, 'INTERNAL_ERROR');
    await assert.rejects(create(), (e) => {
      assert.ok(!e.message.includes(GH) && !e.stderr?.includes(GH));
      return deletes ? e.exitCode === 1 : e.code === 'cleanup_unconfirmed' && e.allocated && fake.boxes.has(e.machineId);
    });
    assert.equal(fake.boxes.size, deletes ? 0 : 1);
  }
});

test('a failed or slow start, a wrong env file mode and a foreign address all delete the sandbox', async () => {
  const cases = [
    ['failed', (f) => { f.hook = (m, u, b) => { if (m === 'POST' && u.host === 'api.blaxel.ai') { f.add(b.metadata.name, b.metadata.labels, { status: 'FAILED' }); return answer(200, f.boxes.get(b.metadata.name)); } }; }, 'provision_failed'],
    ['slow', (f) => { f.hook = (m, u, b) => { if (m === 'POST' && u.host === 'api.blaxel.ai') { f.add(b.metadata.name, b.metadata.labels, { status: 'DEPLOYING' }); return answer(200, f.boxes.get(b.metadata.name)); } }; }, 'transient'],
    ['mode', (f) => { f.exec = () => ({ out: '644\n' }); }, 'provision_failed'],
    ['address', (f) => { f.hook = (m, u, b) => { if (m === 'POST' && u.host === 'api.blaxel.ai') { f.add(b.metadata.name, b.metadata.labels); f.boxes.get(b.metadata.name).metadata.url = 'https://evil.example.com'; return answer(200, f.boxes.get(b.metadata.name)); } }; }, 'provision_failed'],
  ];
  for (const [label, arrange, code] of cases) {
    const { fake, create } = setup();
    arrange(fake);
    await assert.rejects(create(), (e) => e.code === code, label);
    assert.equal(fake.boxes.size, 0, label);
    assert.ok(!fake.log.some((r) => r.url.includes('evil.example.com')), 'the key never goes to another host');
  }
});

test('abort kills the running command and deletes the sandbox', async () => {
  const { fake, create } = setup();
  const stop = new AbortController();
  fake.exec = () => ({ polls: 1000 });
  fake.hook = (method, u) => { if (method === 'GET' && u.pathname.includes('/logs/raw')) stop.abort(); };
  await assert.rejects(create({ signal: stop.signal }), (e) => e.name === 'AbortError');
  assert.ok([...fake.procs.values()][0].killed);
  assert.equal(fake.boxes.size, 0);
});

test('abort during the create request deletes what landed', async () => {
  const { fake, create } = setup();
  const stop = new AbortController();
  fake.hook = (method, u, body) => {
    if (method === 'POST') {
      fake.add(body.metadata.name, body.metadata.labels);
      stop.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
  };
  await assert.rejects(create({ signal: stop.signal }), (e) => e.name === 'AbortError');
  assert.equal(fake.boxes.size, 0);
});

test('no key goes on a machine without consent, and withdrawn consent stops the upload', async () => {
  const none = setup({ consent: false });
  await assert.rejects(none.create(), (e) => e.code === 'no_key' && e.credentialRefusal && e.message.includes(`${CONSENT}=yes`));
  assert.equal(none.fake.log.length, 0);
  await none.create({ includeGithubToken: false }); // carries no credential, as `cloudycloud exec` does

  const { fake, create, baseEnv } = setup();
  fake.exec = (command) => { if (command.includes('install -m 600')) delete baseEnv[CONSENT]; return {}; };
  await assert.rejects(create(), (e) => e.credentialRefusal);
  assert.equal(fake.sent('PUT', '/filesystem/').length, 0);
  assert.equal(fake.boxes.size, 0);
});

test('a command is started once: a lost answer is looked up by name, and missing is not resent', async () => {
  for (const landed of [true, false]) {
    const { fake, create } = setup();
    const s = await create();
    const before = fake.sent('POST', '/process').length;
    fake.exec = () => ({ out: 'hi\n' });
    fake.hook = (method, u, body) => {
      if (method === 'POST' && u.pathname === '/process') {
        if (landed) fake.procs.set(body.name, { out: 'hi\n', err: '', code: 0, polls: 0 });
        offline();
      }
    };
    if (landed) assert.equal((await s.commands.run('echo hi')).stdout, 'hi\n');
    else await assert.rejects(s.commands.run('echo hi'), (e) => e.code === 'transient' && e.message.includes('not sent again'));
    assert.equal(fake.sent('POST', '/process').length, before + 1);
  }
});

test('output of a long command arrives whole and once across dropped connections', async () => {
  const { fake, create } = setup();
  const s = await create();
  const text = 'héllo wörld ✓ '.repeat(8);
  fake.exec = () => ({ out: text, polls: 40, chunk: 5 }); // 5-byte pieces split multibyte characters
  let n = 0;
  fake.hook = (method, u) => {
    if (method !== 'GET' || !u.pathname.startsWith('/process/')) return;
    n += 1;
    if (n % 7 === 0) offline();
    if (n % 11 === 0) return broken();
    if (n % 13 === 0) return answer(502, { error: { code: 'UPSTREAM_ERROR', message: 'upstream' } });
  };
  const seen = [];
  const r = await s.commands.run('long', { onStdout: (c) => seen.push(c) });
  assert.equal(r.stdout, text);
  assert.equal(seen.join(''), text);
  const start = fake.sent('POST', '/process').at(-1).body;
  assert.equal(start.keepAlive, true);
  assert.equal(start.timeout, 0);
});

test('a non-zero exit and a timeout reject with scrubbed output, and the timeout kills', async () => {
  const { fake, create } = setup();
  const s = await create();
  fake.exec = () => ({ code: 3, out: 'o', err: `bad ${KEY}` });
  await assert.rejects(s.commands.run('x'), (e) => e.exitCode === 3 && e.stdout === 'o' && !e.stderr.includes(KEY) && !e.message.includes(KEY));
  fake.exec = () => ({ polls: 1000 });
  await assert.rejects(s.commands.run('sleep', { timeoutMs: 5000 }), (e) => e.code === 'timeout');
  assert.ok([...fake.procs.values()].at(-1).killed);
  assert.equal(fake.sent('POST', '/process').at(-1).body.timeout, 5);
});

test('files round-trip by absolute path and refuse more than 5 MiB', async () => {
  const { fake, create } = setup();
  const s = await create();
  await s.files.write('/tmp/a b', 'data');
  assert.ok(fake.sent('PUT', '/filesystem/%2Ftmp%2Fa%20b').length);
  assert.equal(String(await s.files.read('/tmp/a b')), 'data');
  await assert.rejects(s.files.write('/tmp/big', Buffer.alloc(5 * 1024 * 1024 + 1)), (e) => e.code === 'invalid_request');
  await assert.rejects(s.files.read('/nope'), (e) => e.code === 'not_found');
});

test('provider answers map to core codes with a next step, without the key', async () => {
  const cases = [
    [401, 'AUTHENTICATION_FAILED', 'no_key'],
    [403, 'FORBIDDEN', 'forbidden'],
    [403, 'REQUEST_BLOCKED', 'forbidden'],
    [403, 'ACCOUNT_SUSPENDED', 'forbidden'],
    [403, 'PLAN_LIMIT_REACHED', 'quota_exceeded'],
    [429, 'QUOTA_EXCEEDED', 'quota_exceeded'],
    [402, 'USAGE_LIMIT_EXCEEDED', 'quota_exceeded'],
    [400, 'WORKSPACE_REQUIRED', 'forbidden'],
    [404, 'WORKSPACE_NOT_FOUND', 'forbidden'],
    [400, 'FIELD_INVALID_FORMAT', 'invalid_request'],
  ];
  for (const [status, error_code, code] of cases) {
    const { fake, create } = setup();
    fake.hook = () => apiError(status, error_code, `refused ${KEY}`);
    await assert.rejects(create(), (e) => e.code === code && e.message.includes('Next step:') && !e.message.includes(KEY), error_code);
    assert.equal(fake.log.length, 1, `${error_code} is not retried`);
  }
  for (const [error_code, header, seconds] of [['WORKSPACE_RATE_LIMIT_EXCEEDED', undefined, 1], ['REGION_RATE_LIMIT_EXCEEDED', undefined, 5], ['DEPENDENCY_THROTTLED', { 'retry-after': '9' }, 9]]) {
    const { fake, create } = setup();
    fake.hook = () => apiError(429, error_code, 'slow down', header);
    await assert.rejects(create(), (e) => e.code === 'rate_limited' && e.retryAfterSeconds === seconds);
  }
});

test('a delete whose answer is lost is checked, and a failing one is reported', async () => {
  const { p, fake, create } = setup();
  const s = await create();
  fake.hook = (method) => {
    if (method === 'DELETE') {
      fake.boxes.delete(s.id);
      offline();
    }
  };
  await p.delete(s.id);
  const other = await create();
  fake.hook = (method) => method === 'DELETE' && apiError(500, 'INTERNAL_ERROR');
  await assert.rejects(p.delete(other.id), (e) => e.code === 'transient');
});

const TAKEN = { purpose: 'cloudy-cloud', install: INSTALL };

test('only a Blaxel code that says "not found" counts as gone; status 404 is never passed on otherwise', async () => {
  for (const [code, body] of [
    ['transient', { error: { code: 'WORKLOAD_UNAVAILABLE', message: 'x' } }],
    ['forbidden', { error: { code: 'WORKSPACE_NOT_FOUND', message: 'x' } }],
    ['invalid_request', { error_code: 'ROUTE_NOT_FOUND', message: 'x' }],
    ['transient', '<html>404</html>'],
  ]) {
    const { p, fake } = setup();
    fake.add('cc-a', TAKEN);
    fake.hook = () => answer(404, body);
    for (const act of [() => p.delete('cc-a'), () => p.connect('cc-a')]) await assert.rejects(act(), (e) => e.code === code && e.status !== 404, JSON.stringify(body));
  }
  const { p, fake } = setup();
  fake.hook = () => answer(200, '<html>login</html>');
  await assert.rejects(p.connect('cc-a'), (e) => e.code === 'transient');
});

test('a command the sandbox forgot, or a failed sandbox, is not reported as a missing machine', async () => {
  const { fake, create } = setup();
  const s = await create();
  fake.exec = () => ({ polls: 5 });
  fake.hook = (method, u) => { if (method === 'GET' && u.pathname.includes('/logs/raw')) fake.procs.clear(); };
  await assert.rejects(s.commands.run('x'), (e) => e.code === 'transient' && e.status !== 404 && e.message.includes('not sent again'));
  fake.hook = () => answer(503, { error: { code: 'WORKLOAD_FAILED', message: 'x' } });
  await assert.rejects(s.commands.run('x'), (e) => e.code === 'provision_failed');
});

test('a terminated sandbox is gone; a failed one still exists', async () => {
  for (const [status, exists] of [['TERMINATED', false], ['FAILED', true]]) {
    const { p, fake } = setup();
    fake.add('cc-a', TAKEN, { status });
    await assert.rejects(p.connect('cc-a'), (e) => e.code === 'not_found' && e.exists === exists);
  }
});

test('a request that hangs ends: a read is repeated, a create is looked up, a command stops at its limit', async () => {
  const hang = (init) => new Promise((_, no) => init.signal?.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  const { p, fake, create } = setup({ deps: { requestMs: 20 } });
  let first = true;
  fake.hook = (method, u, body, init) => {
    if (method === 'POST' && u.host === 'api.blaxel.ai') { fake.add(body.metadata.name, body.metadata.labels); return hang(init); }
    if (method === 'GET' && u.pathname.endsWith('/sandboxes') && first) { first = false; return hang(init); }
  };
  const s = await create();
  assert.equal(fake.sent('POST', 'api.blaxel.ai').length, 1);
  assert.equal((await p.list()).length, 1);
  fake.exec = () => ({ polls: 1e9 });
  fake.hook = (method, u, body, init) => (method === 'GET' && u.pathname.startsWith('/process/') ? hang(init) : undefined);
  await assert.rejects(s.commands.run('x', { timeoutMs: 1000 }), (e) => ['timeout', 'transient'].includes(e.code));
  assert.ok([...fake.procs.values()].at(-1).killed);
});

test('a create or a command that appears after its answer was lost is still found', async () => {
  const { fake, create } = setup();
  let late, looks = 0;
  fake.hook = (method, u, body) => {
    if (u.host !== 'api.blaxel.ai') return;
    if (method === 'POST') { late = body.metadata; offline(); }
    if (method === 'GET' && ++looks === 3) fake.add(late.name, late.labels);
  };
  const s = await create();
  assert.equal(fake.sent('POST', 'api.blaxel.ai').length, 1);
  let started, asks = 0;
  fake.hook = (method, u, body) => {
    if (method === 'POST') { started = body.name; offline(); }
    if (method === 'GET' && u.pathname.startsWith('/process/') && ++asks === 3) fake.procs.set(started, { out: 'hi', err: '', code: 0, polls: 0 });
  };
  assert.equal((await s.commands.run('x')).stdout, 'hi');
});

test('an abort during a lost create deletes a sandbox that appears late', async () => {
  const { fake, create } = setup();
  const stop = new AbortController();
  let late, looks = 0;
  fake.hook = (method, u, body) => {
    if (method === 'POST') { late = body.metadata; stop.abort(); offline(); }
    if (method === 'GET' && ++looks === 2) fake.add(late.name, late.labels);
  };
  await assert.rejects(create({ signal: stop.signal }), (e) => e.name === 'AbortError');
  assert.equal(looks > 2, true);
  assert.equal(fake.boxes.size, 0);
});

test('a setup failure after a confirmed delete is marked cleaned, so a quota answer does not start more sandboxes', async () => {
  const { fake, create } = setup();
  fake.hook = (method, u) => (method === 'POST' && u.pathname === '/process' ? answer(400, { error: 'not in plan', code: 'KEEP_ALIVE_UNAVAILABLE' }) : undefined);
  await assert.rejects(create(), (e) => e.code === 'quota_exceeded' && e.cleaned === true);
  assert.equal(fake.boxes.size, 0);
  const big = setup();
  big.fake.hook = () => apiError(400, 'REQUEST_EXCEEDS_LIMIT');
  await assert.rejects(big.create(), (e) => e.code === 'size_not_allowed' && e.message.includes('BLAXEL_MEMORY_MB'));
});

test('a command that finished by the time limit keeps its result, and a kill by Blaxel at the limit is a timeout', async () => {
  const { fake, create } = setup();
  const s = await create();
  // The clock moves only while the adapter sleeps: 100 + 200 + 400 + 300 ms reach the limit, then the status says completed.
  fake.exec = () => ({ out: 'done', polls: 4 });
  assert.equal((await s.commands.run('x', { timeoutMs: 1000 })).stdout, 'done');
  fake.exec = () => ({ polls: 1e9 });
  fake.hook = (method, u) => { const p = [...fake.procs.values()].at(-1); if (method === 'GET' && /^\/process\/[^/]+$/.test(u.pathname) && p.polls < 1e9 - 3) p.killed = true; };
  await assert.rejects(s.commands.run('x', { timeoutMs: 1000 }), (e) => e.code === 'timeout');
});

test('a finished command is read to the end in pieces, a gap is named, and an answer without a status is not an exit', async () => {
  const { fake, create } = setup();
  const s = await create();
  fake.exec = () => ({ out: 'abcdefghij', polls: 0, chunk: 3 });
  assert.equal((await s.commands.run('x')).stdout, 'abcdefghij');
  assert.ok(Number(new URL(fake.sent('GET', '/logs/raw').at(-1).url).searchParams.get('limit')) > 0);
  let bad = true;
  fake.hook = (method, u) => {
    if (method === 'GET' && /^\/process\/[^/]+$/.test(u.pathname) && bad) { bad = false; return answer(200, '<html></html>'); }
    if (u.searchParams.get('stream') === 'stdout') return answer(200, 'tail', { 'x-log-offset': '100', 'x-log-size': '104', 'x-log-truncated': 'true' });
  };
  const r = await s.commands.run('x');
  assert.equal(r.stdout, 'tail');
  assert.match(r.stderr, /100 bytes of stdout/);
});

test('a delete that Blaxel refuses while the sandbox is busy is repeated', async () => {
  const { p, fake } = setup();
  fake.add('cc-a', TAKEN);
  let n = 0;
  fake.hook = (method) => (method === 'DELETE' && ++n < 4 ? apiError(n === 1 ? 423 : 409, n === 1 ? 'RESOURCE_LOCKED' : 'RESOURCE_BUSY') : undefined);
  await p.delete('cc-a');
  assert.equal(fake.boxes.size, 0);
});

test('a repeated delete checks the labels again', async () => {
  const { p, fake } = setup();
  fake.add('cc-a', TAKEN);
  fake.hook = (method) => {
    if (method !== 'DELETE') return;
    fake.add('cc-a', { purpose: 'cloudy-cloud', install: 'ffffffffffffffff' }); // the name now belongs to somebody else
    offline();
  };
  await assert.rejects(p.delete('cc-a'), (e) => e.code === 'not_found');
  assert.equal(fake.sent('DELETE', 'cc-a').length, 1);
});

test('delete resolves only once the sandbox is gone, and one being deleted stays listed', async () => {
  const { p, fake } = setup();
  fake.add('cc-a', TAKEN);
  fake.hook = (method) => {
    if (method !== 'DELETE') return;
    fake.boxes.get('cc-a').status = 'DELETING';
    return answer(200, fake.boxes.get('cc-a'));
  };
  await assert.rejects(p.delete('cc-a'), (e) => e.code === 'transient' && /may still bill/.test(e.message));
  assert.deepEqual((await p.list()).map((r) => r.id), ['cc-a']);
  await assert.rejects(p.delete('cc-a'), /may still bill/);
  assert.equal(fake.sent('DELETE', 'cc-a').length, 1);
  let looks = 0;
  fake.hook = (method) => { if (method === 'GET' && ++looks === 3) fake.boxes.delete('cc-a'); };
  await p.delete('cc-a');
  assert.equal(looks, 3);
});

test('a lost create that is never found names the sandbox', async () => {
  const { fake, create } = setup();
  fake.hook = (method) => { if (method === 'POST') offline(); };
  await assert.rejects(create(), (e) => e.code === 'transient' && /^cc-/.test(e.machineId) && e.message.includes(e.machineId));
});
