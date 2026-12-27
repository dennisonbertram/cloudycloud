import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractSuite } from './provider-contract.mjs';
import { createProvider, listProjects } from '../src/providers/vercel.mjs';
import { classifyCreateFailure } from '../src/create-routing.mjs';

const KEY = 'vcp_testtoken00000000000000';
const GH = 'ghp_vercel_test_secret';
const OAT = 'sk-ant-oat01-verceltest';
const SECRETS = [KEY, GH, OAT, Buffer.from(`x-access-token:${GH}`).toString('base64')];

const json = (status, body, headers) => new Response(JSON.stringify(body), { status, headers });
const apiError = (status, extra = {}, headers) => json(status, { error: { code: 'x', message: `refused ${status} ${KEY}`, ...extra } }, headers);
const line = (stream, data) => `${JSON.stringify({ stream, data })}\n`;
// An NDJSON body; `drop` makes the connection fail after the text.
const ndjson = (text, drop) => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(text)); if (!drop) c.close(); },
  pull(c) { c.error(new TypeError('terminated')); },
}), { status: 200 });

// The documented response shapes of https://openapi.vercel.sh. `hook(call)` may answer a request itself;
// `call.pass()` performs it first, so an answer can be lost after the work was done.
function fakeVercel(hook) {
  const boxes = new Map();
  const fake = { boxes, calls: [], files: new Map(), exit: 0, logs: [line('stdout', 'ok\n')] };
  const view = (b) => ({ sandbox: b.sandbox, session: b.session, routes: b.routes });
  const routesFor = (ports) => ports.map((port) => ({ port, url: `https://sb-${port}.vercel.run`, subdomain: `sb-${port}` }));
  fake.add = (name, tags, extra = {}) => {
    const box = {
      sandbox: { name, status: 'running', persistent: false, createdAt: 1_000_000, timeout: 3_600_000, currentSessionId: `sbx_${name}`, tags, ...extra },
      session: { id: `sbx_${name}`, status: 'running', createdAt: 1_000_000, timeout: extra.timeout ?? 3_600_000, cwd: '/vercel' },
      routes: [],
    };
    boxes.set(name, box);
    return box;
  };
  const serve = (method, path, url, body) => {
    if (method === 'POST' && path === '/v3/sandboxes') {
      const box = fake.add(body.name, body.tags, { timeout: body.timeout });
      return json(200, view(box));
    }
    if (method === 'GET' && path === '/v2/sandboxes') {
      const [k, v] = url.searchParams.get('tags').split(':');
      const all = [...boxes.values()].map((b) => b.sandbox).filter((s) => s.tags?.[k] === v);
      const from = Number(url.searchParams.get('cursor') ?? 0), size = fake.pageSize ?? 50;
      return json(200, { sandboxes: all.slice(from, from + size), pagination: { count: all.length, next: from + size < all.length ? String(from + size) : null } });
    }
    let m = path.match(/^\/v2\/sandboxes\/sessions\/([^/]+)(\/.*)?$/);
    if (m) {
      const rest = m[2] ?? '';
      if (!rest) return json(200, { session: [...boxes.values()].find((b) => b.session.id === m[1]).session, routes: [] });
      if (rest === '/cmd') return json(200, { command: { id: 'cmd_1', exitCode: null } });
      if (rest === '/cmd/cmd_1/logs') return ndjson(fake.logs.join(''));
      if (rest === '/cmd/cmd_1') return json(200, { command: { id: 'cmd_1', exitCode: fake.exit } });
      if (rest === '/cmd/cmd_1/kill') return json(200, { command: { id: 'cmd_1' } });
      if (rest === '/fs/write') return json(200, {});
      if (rest === '/fs/read') return fake.files.has(body.path) ? new Response(fake.files.get(body.path)) : apiError(404);
    }
    m = path.match(/^\/v2\/sandboxes\/([^/]+)$/);
    const box = m && boxes.get(m[1]);
    if (!box) return apiError(404);
    if (method === 'GET') return json(200, view(box));
    if (method === 'DELETE') { boxes.delete(m[1]); return json(200, { sandbox: box.sandbox }); }
    box.routes = routesFor(body.ports);
    return json(200, { sandbox: box.sandbox, routes: box.routes });
  };
  fake.fetchFn = async (href, init = {}) => {
    const url = new URL(href);
    const method = init.method ?? 'GET';
    const isJson = init.headers['Content-Type'] === 'application/json';
    const call = { method, path: url.pathname, url, body: isJson ? JSON.parse(init.body) : init.body, headers: init.headers, signal: init.signal };
    fake.calls.push(call);
    assert.equal(url.origin, 'https://api.vercel.com');
    assert.equal(init.redirect, 'error');
    for (const s of SECRETS) assert.ok(!href.includes(s), 'no key in an address');
    init.signal?.throwIfAborted();
    call.pass = () => serve(method, url.pathname, url, call.body);
    return (await hook?.(call, fake)) ?? call.pass();
  };
  fake.seen = (method, end) => fake.calls.filter((c) => c.method === method && c.path.endsWith(end));
  return fake;
}

const cfg = () => { const f = join(mkdtempSync(join(tmpdir(), 'vc-')), 'env'); writeFileSync(f, ''); return f; };
const mk = (fake = fakeVercel(), env = {}, deps = {}) => createProvider(
  { VERCEL_SANDBOX_API_KEY: KEY, VERCEL_SANDBOX_PROJECT_ID: 'prj_1', GH_TOKEN: GH, CLAUDE_CODE_OAUTH_TOKEN: OAT, CLOUDY_CLOUD_CONFIG: cfg(), ...env },
  { fetchFn: fake.fetchFn, sleep: async () => {}, ...deps },
);
const create = (p, extra = {}) => p.create({ image: 'agent-browser', envs: {}, labels: { purpose: 'cloudy-cloud', agent: 'a1' }, ttlSeconds: 3600, ...extra });
const lost = (method, path) => (c) => {
  if (c.method !== method || c.path !== path) return undefined;
  c.pass();
  throw new TypeError('fetch failed');
};
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (e) => { for (const s of SECRETS) assert.ok(![e.message, e.stdout, e.stderr].join(' ').includes(s), `secret in: ${e.message}`); };
const rejectsCode = (promise, code) => assert.rejects(promise, (e) => { clean(e); assert.equal(e.code, code, e.message); return true; });

contractSuite('vercel', ({ withKey }) => mk(fakeVercel(), withKey ? {} : { VERCEL_SANDBOX_API_KEY: undefined }));

test('vercel: a missing setting is named before any request; a team id goes on every request', async () => {
  const fake = fakeVercel();
  await assert.rejects(create(mk(fake, { VERCEL_SANDBOX_PROJECT_ID: undefined })), (e) => e.code === 'no_key' && /VERCEL_SANDBOX_PROJECT_ID/.test(e.message));
  assert.equal(fake.calls.length, 0);
  const p = mk(fake, { VERCEL_SANDBOX_TEAM_ID: 'team_1' });
  const s = await create(p);
  await s.commands.run('true');
  await p.list();
  await s.kill();
  assert.ok(fake.calls.every((c) => c.url.searchParams.get('teamId') === 'team_1' && c.headers.Authorization === `Bearer ${KEY}`));
});

test('vercel: only our own sandboxes are listed or touched, across pages, with packed labels intact', async () => {
  const fake = fakeVercel();
  fake.pageSize = 1;
  const p = mk(fake);
  const labels = { purpose: 'cloudy-cloud', owner: 'o1', parent: 'o1', agent: 'a1', role: 'worker', profile: 'claude', description: 'd'.repeat(60) };
  const s = await create(p, { labels: { ...labels, extra1: 'x'.repeat(60), extra2: 'y'.repeat(60), extra3: 'z'.repeat(60) } });
  const second = await create(p);
  const tags = fake.boxes.get(s.id).sandbox.tags;
  assert.ok(Object.keys(tags).length <= 5 && Object.values(tags).every((v) => v.length <= 256));

  // Another installation's sandbox, one with our tag but not our purpose, and a stopped one.
  fake.add('theirs', { cc: 'ffffffffffffffff', l0: 'purpose=cloudy-cloud;agent=a1' });
  fake.add('nopurpose', { cc: tags.cc, l0: 'purpose=other' });
  fake.add('stopped', tags, { status: 'stopped' });
  const rows = await mk(fake, { CLOUDY_CLOUD_INSTALL_ID: tags.cc }).list();
  assert.deepEqual(rows.map((r) => r.id).sort(), [s.id, second.id].sort());
  const row = rows.find((r) => r.id === s.id);
  assert.equal(row.labels.description, labels.description);
  assert.equal(row.deleteAt, new Date(1_000_000 + 3_600_000).toISOString());
  assert.deepEqual(await p.list({ owner: 'o1' }).then((r) => r.map((x) => x.id)), [s.id]);
  for (const id of ['theirs', 'nopurpose']) {
    await rejectsCode(p.connect(id), 'not_found');
    await rejectsCode(p.delete(id), 'not_found');
    await rejectsCode(p.publishPort(id, 3000), 'not_found');
    assert.ok(fake.boxes.has(id));
  }
  assert.equal(fake.seen('DELETE', 'theirs').length + fake.seen('PATCH', 'theirs').length, 0);
  await p.delete('..'); // never a request: the path would leave /v2/sandboxes/
  assert.ok(!fake.calls.some((c) => c.method === 'DELETE' && !c.path.startsWith('/v2/sandboxes/cc-')));
});

test('vercel: a lost create answer is recovered by the name, with one create', async () => {
  const fake = fakeVercel(lost('POST', '/v3/sandboxes'));
  const s = await create(mk(fake));
  assert.equal(fake.seen('POST', '/v3/sandboxes').length, 1);
  assert.equal(s.id, fake.seen('POST', '/v3/sandboxes')[0].body.name);
  assert.equal(fake.boxes.size, 1);

  // Not found by the name: an uncertain result, so the core reconciles instead of creating again.
  const gone = fakeVercel((c) => { if (c.method === 'POST') throw new TypeError('fetch failed'); });
  await assert.rejects(create(mk(gone)), (e) => classifyCreateFailure(e) === 'reconcile');
  assert.equal(gone.seen('POST', '/v3/sandboxes').length, 1);

  const down = fakeVercel(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); });
  await rejectsCode(create(mk(down)), 'provider_unreachable');
});

test('vercel: the deadline, image and no persistence are set at create; a plan limit retries once at 45 minutes', async () => {
  const fake = fakeVercel((c) => (c.method === 'POST' && c.body.timeout > 2_700_000 ? apiError(400) : undefined));
  const s = await create(mk(fake), { ttlSeconds: 21_600 });
  const posts = fake.seen('POST', '/v3/sandboxes');
  assert.deepEqual(posts.map((c) => c.body.timeout), [21_600_000, 2_700_000]);
  assert.equal(posts[1].body.persistent, false);
  assert.match(posts[1].body.image, /universal/);
  assert.equal(s.deleteAt, 1_000_000 + 2_700_000);
  assert.equal(s.home, '/vercel');
  const always = fakeVercel((c) => (c.method === 'POST' ? apiError(400, { message: `bad ${c.body.timeout}` }) : undefined));
  await assert.rejects(create(mk(always), { ttlSeconds: 21_600 }), (e) => e.code === 'invalid_request' && /bad 21600000/.test(e.message));
});

test('vercel: a sandbox that never runs is deleted; an unconfirmed delete stops everything', async () => {
  const failing = (extra) => fakeVercel((c, f) => {
    if (c.method === 'POST' && c.path === '/v3/sandboxes') {
      const box = f.add(c.body.name, c.body.tags);
      box.session.status = 'failed';
      return json(200, { sandbox: box.sandbox, session: box.session, routes: [] });
    }
    return extra?.(c);
  });
  const fake = failing();
  await assert.rejects(create(mk(fake)), (e) => e.code === 'machine_not_ready' && classifyCreateFailure(e) === 'next');
  assert.equal(fake.boxes.size, 0);
  const stuck = failing((c) => (c.method === 'DELETE' ? apiError(500) : undefined));
  await assert.rejects(create(mk(stuck)), (e) => e.code === 'cleanup_unconfirmed' && e.allocated && e.machineId.startsWith('cc-') && e.provider === 'vercel');
});

test('vercel: an abort deletes the sandbox, also when the create answer had not arrived', async () => {
  const abort = new AbortController();
  const fake = fakeVercel((c) => {
    if (c.method !== 'POST') return undefined;
    c.pass();
    abort.abort();
    throw new DOMException('aborted', 'AbortError');
  });
  await assert.rejects(create(mk(fake), { signal: abort.signal }), { name: 'AbortError' });
  assert.equal(fake.boxes.size, 0);
});

test('vercel: keys go only into firewall rules, never onto the machine or into an error', async () => {
  const fake = fakeVercel();
  const p = mk(fake);
  const s = await create(p, { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  const { body } = fake.seen('POST', '/v3/sandboxes')[0];
  assert.equal(body.env.GH_TOKEN, 'cloudy-cloud-placeholder-GH_TOKEN');
  assert.equal(body.env.CLAUDE_CODE_OAUTH_TOKEN, 'cloudy-cloud-placeholder-CLAUDE_CODE_OAUTH_TOKEN');
  const { networkPolicy, ...rest } = body;
  for (const s2 of SECRETS) assert.ok(!JSON.stringify(rest).includes(s2));
  const headers = (h) => networkPolicy.allow[h][0].transform[0].headers;
  assert.deepEqual(headers('api.github.com'), { Authorization: `Bearer ${GH}`, Host: 'api.github.com' });
  assert.deepEqual(headers('api.anthropic.com'), { Authorization: `Bearer ${OAT}`, Host: 'api.anthropic.com' });
  assert.deepEqual(networkPolicy.allow['*'], []);
  await s.kill();

  await create(p, { egress: { allow: ['*.github.com', 'example.com'] } });
  const limited = fake.seen('POST', '/v3/sandboxes')[1].body.networkPolicy.allow;
  assert.deepEqual(Object.keys(limited).sort(), ['*.github.com', 'api.github.com', 'example.com'], 'no "*", and no host outside the list');

  await create(p, { includeGithubToken: false });
  assert.equal(fake.seen('POST', '/v3/sandboxes')[2].body.networkPolicy, undefined);

  const before = fake.calls.length;
  await assert.rejects(create(p, { egress: { allow: ['10.0.0.1'] } }), /invalid egress host/);
  await assert.rejects(create(p, { envs: { X: `v ${GH}` } }), (e) => e.credentialRefusal === true);
  assert.throws(() => p.secretRules({ profile: { auth: 'chatgpt', name: 'codex-login' } }), (e) => e.credentialRefusal === true);
  assert.equal(fake.calls.length, before);
});

test('vercel: API failures carry the core codes, a next step, and no key', async () => {
  for (const [res, code] of [
    [() => apiError(402), 'quota_exceeded'],
    [() => apiError(429, {}, { 'retry-after': '60' }), 'rate_limited'],
    [() => apiError(429, { message: 'concurrency limit exceeded' }, { 'retry-after': '60' }), 'concurrency_limit'],
    [() => apiError(403, { invalidToken: true }), 'no_key'],
    [() => apiError(403), 'no_key'],
    [() => apiError(410), 'not_found'],
    [() => apiError(500), 'transient'],
  ]) {
    const p = mk(fakeVercel(res));
    await assert.rejects(p.list(), (e) => { clean(e); assert.equal(e.code, code); assert.match(e.message, /Next step:/); if (code === 'rate_limited') assert.equal(e.retryAfterSeconds, 60); return true; });
  }
  // No Retry-After: the core's own default wait applies, not one second.
  await assert.rejects(mk(fakeVercel(() => apiError(429))).list(), (e) => e.code === 'rate_limited' && e.retryAfterSeconds === undefined);
});

test('vercel: a long command survives a dropped log stream without losing or repeating output', async () => {
  let reads = 0;
  const fake = fakeVercel((c) => {
    if (!c.path.endsWith('/logs')) return undefined;
    // The first read dies in the middle of a line; the second replays from the start.
    if (++reads === 1) return ndjson(line('stdout', 'one ') + line('stderr', 'warn ') + '{"stream":"std', true);
    return ndjson(line('stdout', 'one two ') + line('stderr', 'warn ') + line('stdout', `three ${GH}`));
  });
  const got = [];
  const s = await create(mk(fake));
  const r = await s.commands.run('make', { onStdout: (d) => got.push(d) });
  assert.equal(r.stdout, `one two three ${GH}`);
  assert.equal(got.join(''), r.stdout);
  assert.equal(r.stderr, 'warn ');
  assert.equal(fake.seen('POST', '/cmd').length, 1);
});

test('vercel: output written after the stream ended is read once the command ends', async () => {
  let t = 0, reads = 0;
  const fake = fakeVercel(async (c) => {
    if (c.path.endsWith('/logs')) return ndjson(++reads === 1 ? line('stdout', 'early ') : line('stdout', 'early ') + line('stdout', 'late'));
    if (c.path.endsWith('/cmd/cmd_1')) { await tick(30); t += 10_000; } // the log ends first
    return undefined;
  });
  const s = await create(mk(fake, {}, { now: () => t }));
  assert.equal((await s.commands.run('make')).stdout, 'early late');
});

test('vercel: a command is started once; failures, time limits and cancel are reported', async () => {
  const fake = fakeVercel();
  const s = await create(mk(fake));
  fake.exit = 2;
  fake.logs = [line('stderr', `boom ${GH}`)];
  await assert.rejects(s.commands.run('false'), (e) => { clean(e); assert.equal(e.exitCode, 2); assert.match(e.stderr, /boom/); return true; });
  fake.exit = 124;
  await rejectsCode(s.commands.run('sleep 9', { timeoutMs: 1000 }), 'timeout');
  assert.deepEqual(fake.seen('POST', '/cmd').at(-1).body.args, ['-k', '5', '1', 'bash', '-c', 'sleep 9']);

  const starting = fakeVercel((c) => { if (c.path.endsWith('/cmd')) throw new TypeError('fetch failed'); });
  const s2 = await create(mk(starting));
  await assert.rejects(s2.commands.run('x'), (e) => e.code === 'transient' && /It may have run/.test(e.message));
  assert.equal(starting.seen('POST', '/cmd').length, 1);

  const abort = new AbortController();
  const slow = fakeVercel((c) => {
    if (!c.path.endsWith('/logs')) return undefined;
    abort.abort();
    throw new DOMException('aborted', 'AbortError');
  });
  const s3 = await create(mk(slow));
  await assert.rejects(s3.commands.run('x', { signal: abort.signal }), { name: 'AbortError' });
  assert.deepEqual(slow.seen('POST', '/kill').map((c) => c.body), [{ signal: 15 }]);
});

test('vercel: files go up as a gzip tar that the system tar unpacks, and a missing file is not_found', async () => {
  const fake = fakeVercel();
  const s = await create(mk(fake));
  for (const path of ['/vercel/a/b.bin', `/vercel/${'deep/'.repeat(30)}c.bin`]) {
    const data = Buffer.from([0, 1, 2, 255, 10, 13]);
    await s.files.write(path, data);
    const call = fake.seen('POST', '/fs/write').at(-1);
    assert.equal(call.headers['x-cwd'], '/');
    const dir = mkdtempSync(join(tmpdir(), 'vc-tar-'));
    writeFileSync(join(dir, 'a.tgz'), call.body);
    execFileSync('tar', ['-xzf', join(dir, 'a.tgz'), '-C', dir]);
    assert.deepEqual(readFileSync(join(dir, path.slice(1))), data);
  }
  fake.files.set('/vercel/out', Buffer.from('hi'));
  assert.equal((await s.files.read('/vercel/out')).toString(), 'hi');
  await rejectsCode(s.files.read('/vercel/nope'), 'not_found');
});

test('vercel: sharing adds a port once, survives a lost answer, and unsharing keeps the others', async () => {
  let drop = true;
  const fake = fakeVercel((c) => {
    if (c.method !== 'PATCH' || !drop) return undefined;
    drop = false;
    c.pass();
    throw new TypeError('fetch failed');
  });
  const p = mk(fake);
  const s = await create(p);
  assert.equal((await p.publishPort(s.id, '3000')).url, 'https://sb-3000.vercel.run');
  await p.publishPort(s.id, 3000);
  assert.equal(fake.seen('PATCH', s.id).length, 1);
  await p.publishPort(s.id, 4000);
  assert.equal(await p.unpublishPort(s.id, 3000), 0);
  assert.equal(await p.unpublishPort(s.id, 3000), 0);
  assert.deepEqual(fake.boxes.get(s.id).routes.map((r) => r.port), [4000]);
  const before = fake.calls.length;
  for (const port of [80, 23456, 'x']) await assert.rejects(p.publishPort(s.id, port), /1024/);
  assert.equal(fake.calls.length, before);
});

test('vercel: a delete whose answer was lost counts as done', async () => {
  const fake = fakeVercel((c) => {
    if (c.method !== 'DELETE') return undefined;
    c.pass();
    throw new TypeError('fetch failed');
  });
  const p = mk(fake);
  const s = await create(p);
  await p.delete(s.id);
  assert.equal(fake.boxes.size, 0);
  assert.equal(fake.seen('DELETE', s.id).length, 1);
});

test('vercel: listProjects returns the choices, or nothing when the id has to be typed', async () => {
  const env = { VERCEL_SANDBOX_API_KEY: KEY };
  const ask = (res) => listProjects(env, { fetchFn: async () => res });
  assert.deepEqual(await ask(json(200, { projects: [{ id: 'prj_1', name: 'a', other: 1 }], pagination: { next: null } })), [{ id: 'prj_1', name: 'a' }]);
  assert.equal(await ask(apiError(403)), undefined);
  await rejectsCode(ask(apiError(403, { invalidToken: true })), 'no_key');
});

// ---- found in review against the API description and the official client ----

test('vercel: a cancel during the create waits for the answer and deletes the sandbox that it made', async () => {
  const abort = new AbortController();
  const fake = fakeVercel(async (c) => {
    if (c.method !== 'POST') return undefined;
    abort.abort();
    // The request is already at Vercel: hanging up does not stop the create, which lands a little later.
    if (c.signal.aborted) { setTimeout(() => c.pass(), 20); throw new DOMException('aborted', 'AbortError'); }
    await tick(20);
    return c.pass();
  });
  await assert.rejects(create(mk(fake), { signal: abort.signal }), { name: 'AbortError' });
  await tick(40);
  assert.equal(fake.boxes.size, 0);
  // A refusal after the cancel must not lead to the second, shorter create.
  const abort2 = new AbortController();
  const refused = fakeVercel((c) => { if (c.method === 'POST') { abort2.abort(); return apiError(400); } });
  await assert.rejects(create(mk(refused), { ttlSeconds: 21_600, signal: abort2.signal }), { name: 'AbortError' });
  assert.equal(refused.seen('POST', '/v3/sandboxes').length, 1);
});

test('vercel: a sandbox whose state cannot be read is not reported as gone', async () => {
  let broken = false;
  const fake = fakeVercel((c) => (broken && c.path.includes('/sessions/') ? apiError(500) : undefined));
  const p = mk(fake);
  const s = await create(p);
  fake.boxes.get(s.id).session.status = 'pending';
  broken = true;
  await rejectsCode(p.connect(s.id), 'transient');
  broken = false;
  fake.boxes.get(s.id).session.status = 'stopped';
  await rejectsCode(p.connect(s.id), 'not_found');
});

test('vercel: a 404 for the project is not a deleted sandbox', async () => {
  let wrong = false;
  const fake = fakeVercel(() => (wrong ? apiError(404) : undefined));
  const p = mk(fake);
  const s = await create(p);
  wrong = true;
  await rejectsCode(p.delete(s.id), 'no_key');
  await rejectsCode(p.connect(s.id), 'no_key');
  await rejectsCode(p.list(), 'no_key');
});

test('vercel: a delete refused with 410 or 422 is not a finished delete', async () => {
  for (const res of [() => apiError(422, { code: 'sandbox_stopping' }), () => apiError(410)]) {
    let refusals = 9;
    const fake = fakeVercel((c) => (c.method === 'DELETE' && refusals-- > 0 ? res() : undefined));
    const p = mk(fake);
    const s = await create(p);
    await rejectsCode(p.delete(s.id), 'transient');
    refusals = 1;
    await p.delete(s.id);
    assert.equal(fake.boxes.size, 0);
  }
});

test('vercel: an empty page with a cursor does not end the list, and a repeated cursor is an error', async () => {
  const fake = fakeVercel((c) => (c.path === '/v2/sandboxes' && !c.url.searchParams.has('cursor') ? json(200, { sandboxes: [], pagination: { count: 0, next: '0' } }) : undefined));
  const p = mk(fake);
  const s = await create(p);
  assert.deepEqual((await p.list()).map((r) => r.id), [s.id]);
  const loop = fakeVercel(() => json(200, { sandboxes: [], pagination: { count: 0, next: 'same' } }));
  await rejectsCode(mk(loop).list(), 'transient');
});

test('vercel: routes of the system are never sent back as ports', async () => {
  const fake = fakeVercel((c, f) => {
    if (c.method !== 'GET' || !/\/v2\/sandboxes\/cc-[^/]+$/.test(c.path)) return undefined;
    const box = f.boxes.get(c.path.split('/').at(-1));
    return json(200, { sandbox: box.sandbox, session: box.session, routes: [{ port: 23456, url: 'https://sys.vercel.run', subdomain: 'sys', system: true }, ...box.routes] });
  });
  const p = mk(fake);
  const s = await create(p);
  await p.publishPort(s.id, 3000);
  assert.deepEqual(fake.seen('PATCH', s.id).map((c) => c.body), [{ ports: [3000] }]);
});

test('vercel: a background process that holds the log open does not hold the command', { timeout: 20_000 }, async () => {
  const fake = fakeVercel((c) => {
    if (!c.path.endsWith('/logs')) return undefined;
    return new Response(new ReadableStream({
      start(ctl) {
        c.signal?.addEventListener('abort', () => ctl.error(c.signal.reason));
        setTimeout(() => ctl.enqueue(new TextEncoder().encode(line('stdout', 'started'))), 30); // after the exit code
      },
    }));
  });
  const s = await create(mk(fake, {}, { quietMs: 60 }));
  assert.equal((await s.commands.run('server &')).stdout, 'started');
});

test('vercel: a closed log stream is read again, not taken for a lost sandbox', async () => {
  let reads = 0;
  const fake = fakeVercel((c) => {
    if (!c.path.endsWith('/logs')) return undefined;
    return ndjson(++reads === 1 ? line('stdout', 'a') + line('error', { code: 'sandbox_stream_closed', message: 'closed' }) : line('stdout', 'a') + line('stdout', 'b'));
  });
  const s = await create(mk(fake));
  assert.equal((await s.commands.run('make')).stdout, 'ab');
  // A sandbox that is really gone answers 410 to the next request.
  const dead = fakeVercel((c) => (c.path.includes('/cmd/') ? apiError(410) : undefined));
  const s2 = await create(mk(dead));
  await rejectsCode(s2.commands.run('make'), 'not_found');
});

test('vercel: a time limit ends the wait even when Vercel never reports the end', { timeout: 20_000 }, async () => {
  let t = 0;
  const fake = fakeVercel((c) => {
    if (!c.path.endsWith('/cmd/cmd_1')) return undefined;
    t += 40_000;
    throw new TypeError('terminated');
  });
  const s = await create(mk(fake, {}, { now: () => t }));
  await assert.rejects(s.commands.run('make', { timeoutMs: 30_000 }), (e) => e.code === 'timeout' && e.stdout === 'ok\n');
});

test('vercel: a sandbox of our generated name with other tags is not ours, and cleanup leaves it', async () => {
  const abort = new AbortController();
  const fake = fakeVercel((c, f) => {
    if (c.method !== 'POST') return undefined;
    f.add(c.body.name, { cc: 'ffffffffffffffff', l0: 'purpose=cloudy-cloud' });
    abort.abort();
    throw new TypeError('fetch failed');
  });
  await assert.rejects(create(mk(fake), { signal: abort.signal }));
  assert.equal(fake.seen('DELETE', '').length, 0);
  assert.equal(fake.boxes.size, 1);
});

test('vercel: a changed project setting never turns a 404 into a confirmed delete of a sandbox made elsewhere', async () => {
  const projects = new Map();
  const fake = fakeVercel((c) => {
    if (c.method === 'POST' && c.path === '/v3/sandboxes') projects.set(c.body.name, c.body.projectId);
    const name = c.path.match(/^\/v2\/sandboxes\/([^/]+)$/)?.[1];
    if (name && projects.get(name) !== c.url.searchParams.get('projectId')) return apiError(404);
    return undefined;
  });
  const env = { VERCEL_SANDBOX_API_KEY: KEY, VERCEL_SANDBOX_PROJECT_ID: 'prj_1', GH_TOKEN: GH, CLOUDY_CLOUD_CONFIG: cfg() };
  const p = createProvider(env, { fetchFn: fake.fetchFn, sleep: async () => {} });
  const s = await create(p);
  env.VERCEL_SANDBOX_PROJECT_ID = 'prj_2';
  // A process that never saw it cannot say it is gone.
  await assert.rejects(createProvider(env, { fetchFn: fake.fetchFn }).delete(s.id), (e) => e.code === 'cleanup_unconfirmed' && /Next step:/.test(e.message));
  assert.equal(fake.boxes.size, 1);
  await p.delete(s.id); // the one that made it still asks the old project
  assert.equal(fake.boxes.size, 0);
  await p.delete(s.id);
});

test('vercel: a lost create that cannot be looked up names the sandbox, so it can be deleted', async () => {
  const fake = fakeVercel((c) => {
    if (c.method === 'POST') { c.pass(); throw new TypeError('fetch failed'); }
    return c.method === 'GET' ? apiError(500) : undefined;
  });
  await assert.rejects(create(mk(fake)), (e) => e.machineId === [...fake.boxes.keys()][0] && e.message.includes(e.machineId) && classifyCreateFailure(e) === 'reconcile');
});
