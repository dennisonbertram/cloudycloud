import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { contractSuite } from './provider-contract.mjs';
import { fakeCloudflare, SECRET } from './fake-cloudflare.mjs';
import { createProvider } from '../src/providers/cloudflare.mjs';
import { outbound } from '../src/providers/cloudflare-worker/core.js';

const ID = 'cc-1a2b3c4d-0123456789abcdef';
const CID = '0123456789abcdef';
const GH = 'ghp_cloudflare_test_secret';
const HOUR = 3_600_000;
const BOX = `/v1/sandboxes/${ID}`;
const spec = (extra = {}) => ({ id: ID, labels: { purpose: 'cloudy-cloud' }, envs: { HOME: '/root', GH_TOKEN: 'cloudy-cloud-placeholder-GH_TOKEN' }, ttlSeconds: 3600, instance: 'standard-2', egress: null, rules: [], ...extra });
const create = (z, extra) => z.call('POST', '/v1/sandboxes', spec(extra));
const gate = () => { let open; const wait = new Promise((r) => { open = r; }); return { open, wait }; };
const listed = async (z) => (await z.call('GET', '/v1/sandboxes')).json.sandboxes.map((s) => s.id);
const made = async (extra, options) => { const z = fakeCloudflare(options); assert.equal((await create(z, extra)).status, 200); return { z, b: z.box(ID) }; };

test('worker: closed without its secret, before any storage or container call (TEST-001)', async () => {
  const routes = [['GET', '/health'], ['POST', '/v1/sandboxes'], ['GET', '/v1/sandboxes'], ['GET', BOX], ['DELETE', BOX], ['POST', `${BOX}/commands`], ['GET', `${BOX}/commands/${CID}`], ['DELETE', `${BOX}/commands/${CID}`], ['PUT', `${BOX}/files?path=/a`], ['GET', `${BOX}/files?path=/a`], ['GET', '/nope']];
  for (const [secret, auth, status, code] of [[undefined, 'Bearer undefined', 503, 'secret_unset'], ['', 'Bearer ', 503, 'secret_unset'], [SECRET, 'Bearer wrong', 401, 'unauthorized'], [SECRET, '', 401, 'unauthorized'], [SECRET, SECRET, 401, 'unauthorized']]) {
    const z = fakeCloudflare({ secret: secret ?? null });
    if (secret === undefined) delete z.env.SANDBOX_API_KEY;
    for (const [method, path] of routes) {
      const r = await z.call(method, path, undefined, { auth });
      assert.deepEqual([r.status, r.code], [status, code], `${method} ${path}`);
    }
    assert.equal(z.boxes.size, 0);
    assert.equal(z.registryStorage.calls, 0);
  }
  assert.deepEqual((await fakeCloudflare().call('GET', '/health')).json, { ok: true, protocol: 1 });
});

test('worker: a second create starts nothing and returns the same record (TEST-002)', async () => {
  const z = fakeCloudflare(), slow = gate();
  z.hooks.exec = () => slow.wait;
  const two = [create(z), create(z)];
  slow.open();
  const [a, b] = await Promise.all(two);
  assert.equal(a.json.status, 'running');
  assert.deepEqual(b.json, a.json);
  assert.deepEqual((await create(z)).json, a.json);
  const { starts } = z.box(ID).container;
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0], { image: 'cloudflare/debian-trixie', instance: 'standard-2', entrypoint: ['sleep', 'infinity'], enableInternet: true });
  assert.equal(a.json.deleteAt, new Date(z.clock + HOUR).toISOString());
  assert.deepEqual(await listed(z), [ID]);
});

test('worker: a delete during create wins, wherever it lands (TEST-002)', async () => {
  for (const at of ['intercept', 'exec']) {
    const z = fakeCloudflare(), slow = gate(), reached = gate();
    z.hooks[at] = async () => { reached.open(); await slow.wait; };
    const creating = create(z, { rules: [{ host: 'github.com', header: 'Authorization', value: GH }] });
    await reached.wait;
    assert.deepEqual((await z.call('DELETE', BOX)).json, { deleted: true });
    slow.open();
    const r = await creating;
    assert.deepEqual([r.status, r.code], [410, 'gone'], at);
    assert.equal(z.box(ID).container.running, false);
    assert.equal(z.box(ID).container.starts.length, at === 'exec' ? 1 : 0);
    assert.deepEqual(await listed(z), []);
    assert.equal(z.box(ID).storage.map.has('record'), false);
  }
});

test('worker: a create after a delete of the same id starts nothing', async () => {
  const z = fakeCloudflare();
  assert.deepEqual((await z.call('DELETE', BOX)).json, { deleted: true });
  z.box(ID).restart(); // the tombstone is stored, not only in memory
  assert.equal((await create(z)).status, 410);
  assert.equal(z.box(ID).container.starts.length, 0);
});

test('worker: a start that fails answers 502 without request values, and leaves nothing', async () => {
  for (const fail of [
    (z) => { z.hooks.start = () => { throw new Error(`instance limit exceeded ${GH}`); }; },
    (z) => { z.hooks.exec = (argv, b) => { b.container.crash(new Error(`instance limit exceeded ${GH}`)); return new Promise(() => {}); }; },
    (z) => { z.hooks.exec = () => new Promise(() => {}); },
  ]) {
    const z = fakeCloudflare({ readyMs: 20 });
    fail(z);
    const r = await create(z, { rules: [{ host: 'github.com', header: 'Authorization', value: GH }] });
    assert.deepEqual([r.status, r.code], [502, 'start_failed']);
    assert.match(r.json.error.message, /limit exceeded <redacted>|not ready in/);
    assert.equal(z.box(ID).container.running, false);
    assert.deepEqual(await listed(z), []);
  }
});

test('worker: files round trip binary bytes; a missing file is 404 (TEST-004)', async () => {
  const { z, b } = await made();
  const data = Buffer.from([0, 255, 10, 13, 0]);
  assert.deepEqual((await z.call('PUT', `${BOX}/files?path=${encodeURIComponent('/root/a b;$(x)')}`, data)).json, { ok: true });
  assert.ok(b.container.execs.at(-1).argv.includes('/root/a b;$(x)'), 'the path is its own argument');
  const read = await z.call('GET', `${BOX}/files?path=${encodeURIComponent('/root/a b;$(x)')}`);
  assert.deepEqual([read.status, read.data], [200, data]);
  await z.call('PUT', `${BOX}/files?path=/root/empty`, Buffer.alloc(0));
  assert.equal((await z.call('GET', `${BOX}/files?path=/root/empty`)).data.length, 0);
  assert.equal((await z.call('GET', `${BOX}/files?path=/root/none`)).status, 404);
  for (const path of ['', 'relative', `/${'a'.repeat(5000)}`, '/a%00b']) assert.equal((await z.call('GET', `${BOX}/files?path=${path}`)).status, 400, path);
});

test('worker: a download cut short is an error, not a short file', async () => {
  const { z } = await made();
  z.env.SANDBOX.getByName = () => ({ readFile: async () => ({ stream: new Blob(['abc']).stream(), size: 10 }) });
  await assert.rejects(z.call('GET', `${BOX}/files?path=/f`), /cut off/);
});

test('worker: the alarm is set before the start, and the deadline ends the container (TEST-006)', async () => {
  const z = fakeCloudflare();
  let alarmAtStart;
  z.hooks.start = (b) => { alarmAtStart = b.storage.alarm; };
  await create(z);
  const b = z.box(ID);
  assert.equal(alarmAtStart, z.clock + 60_000);

  await b.logic.alarm();
  assert.equal(b.storage.alarm, z.clock + 60_000);
  assert.equal(b.container.timeouts.at(-1), 300_000);

  z.clock += HOUR - 1000;
  await b.logic.alarm();
  assert.equal(b.storage.alarm, z.clock + 1000, 'not later than deleteAt');
  assert.equal(b.container.running, true);

  z.clock += 1000;
  assert.equal((await z.call('POST', `${BOX}/commands`, { commandId: CID, cmd: 'x', cwd: '/', timeoutMs: 0 })).status, 410);
  assert.equal((await z.call('GET', `${BOX}/files?path=/a`)).status, 410);
  z.hooks.destroy = () => { throw new Error('platform trouble'); };
  await b.logic.alarm();
  assert.equal(b.container.running, true);
  assert.equal(b.storage.alarm, z.clock + 10_000, 'an alarm is set again after an error');
  assert.deepEqual(await listed(z), [ID]);

  delete z.hooks.destroy;
  await b.logic.alarm();
  assert.equal(b.container.running, false);
  assert.deepEqual(await listed(z), []);
  assert.equal((await z.call('GET', BOX)).status, 404);
  assert.equal((await z.call('GET', `${BOX}/commands/${CID}`)).status, 410);

  z.clock = b.storage.alarm;
  b.storage.alarm = null;
  await b.logic.alarm(); // an hour after the delete: the tombstone is wiped
  assert.equal(b.storage.map.size, 0);
  assert.equal(b.storage.alarm, null);
});

test('worker: an object restarted before the sandbox was ready finishes or removes it', async () => {
  for (const running of [true, false]) {
    const z = fakeCloudflare(), lost = gate();
    z.hooks.exec = () => lost.wait; // the first object gets no answer before the restart
    const first = create(z);
    const b = z.box(ID);
    while (!b.container.starts.length) await new Promise((r) => setImmediate(r));
    assert.ok(b.storage.alarm);
    delete z.hooks.exec;
    b.restart();
    b.container.running = running;
    await b.logic.alarm();
    assert.equal((await z.call('GET', BOX)).json?.status, running ? 'running' : undefined);
    assert.equal(b.container.starts.length, 1);
    lost.open(); // lets the first object's timer go
    await first;
  }
});

test('worker: a stopped container is failed, never started again, and removed at its deadline', async () => {
  const { z, b } = await made();
  b.container.crash();
  await b.logic.alarm();
  assert.deepEqual((await z.call('GET', '/v1/sandboxes?label=purpose%3Acloudy-cloud')).json.sandboxes.map((s) => s.status), ['failed']);
  assert.equal((await create(z)).json.status, 'failed');
  assert.equal((await z.call('GET', BOX)).status, 200);
  assert.equal((await z.call('POST', `${BOX}/commands`, { commandId: CID, cmd: 'x', cwd: '/', timeoutMs: 0 })).status, 410);
  assert.equal(b.container.starts.length, 1);
  z.clock += HOUR;
  await b.logic.alarm();
  assert.deepEqual(await listed(z), []);
});

test('worker: a delete is not confirmed until the container is destroyed', async () => {
  const { z, b } = await made();
  z.hooks.destroy = () => { throw new Error('platform trouble'); };
  const r = await z.call('DELETE', BOX);
  assert.deepEqual([r.status, r.code], [500, 'internal']);
  assert.equal((await z.call('GET', BOX)).status, 200, 'still there, so it is deleted again');
  assert.equal(b.storage.alarm, z.clock + 10_000);
  delete z.hooks.destroy;
  await b.logic.alarm();
  assert.equal(b.container.running, false);
});

test('worker: keys reach only the handler props, and the header only the exact https host (TEST-007)', async () => {
  const rules = [{ host: 'github.com', header: 'Authorization', value: `Basic ${GH}` }, { host: 'mcp.example.com', header: 'Authorization', value: `Bearer ${GH}` }, { host: 'mcp.example.com', header: 'X-Org', value: GH }];
  const { z, b } = await made({ rules });
  await z.call('POST', `${BOX}/commands`, { commandId: CID, cmd: 'env', cwd: '/', timeoutMs: 0 });
  const kept = JSON.stringify([b.container.starts, b.container.execs, [...b.storage.map], [...z.registryStorage.map], (await z.call('GET', BOX)).json]);
  assert.ok(!kept.includes(GH), kept);
  assert.equal(b.container.intercepts.length, 4);
  const mcp = b.container.intercepts.find((i) => i.host === 'mcp.example.com').props;
  assert.equal(mcp.headers.length, 2, 'one host, two headers');

  const sent = [];
  const send = async (url, props, init) => (await outbound(new Request(url, init), props, (req, options) => { sent.push({ req, options }); return new Response('ok'); })).status;
  assert.equal(await send('https://mcp.example.com/x', mcp, { method: 'POST', body: 'hi' }), 200);
  assert.equal(sent[0].req.headers.get('authorization'), `Bearer ${GH}`);
  assert.equal(sent[0].req.headers.get('x-org'), GH);
  assert.equal(await sent[0].req.text(), 'hi');
  assert.equal(sent[0].options.redirect, 'manual');
  for (const url of ['http://mcp.example.com/', 'https://evil.example/', 'https://mcp.example.com.evil.example/', 'https://mcp.example.com:8443/', 'https://sub.mcp.example.com/'])
    assert.equal(await send(url, mcp), 403, url);
  assert.equal(sent.length, 1);
  // Without a key the Host header is still checked, or an allowed TLS name would reach any host.
  assert.equal(await send('http://deb.debian.org/x', { host: 'deb.debian.org' }), 200);
  assert.equal(await send('https://a.b.example.com/', { host: '*.example.com' }), 200);
  for (const [url, host] of [['https://evil.example/', 'deb.debian.org'], ['https://example.com/', '*.example.com'], ['https://evilexample.com/', '*.example.com']])
    assert.equal(await send(url, { host }), 403, url);
  assert.equal(sent.at(-1).options.redirect, 'manual');
});

test('worker: with an egress list there is no internet and only those hosts are intercepted (TEST-010)', async () => {
  const { b } = await made({ egress: ['*.example.com', 'deb.debian.org', 'github.com'], rules: [{ host: 'github.com', header: 'Authorization', value: GH }] });
  assert.equal(b.container.starts[0].enableInternet, false);
  assert.deepEqual(b.container.intercepts.map((i) => `${i.scheme} ${i.host}`), ['github.com', 'deb.debian.org', '*.example.com'].flatMap((h) => [`http ${h}`, `https ${h}`]));
  assert.ok(b.container.intercepts[0].props.headers);
  assert.ok((await made({ egress: [] })).b.container.starts[0].enableInternet === false);
  const many = await create(fakeCloudflare(), { egress: Array.from({ length: 33 }, (_, i) => `h${i}.example.com`) });
  assert.deepEqual([many.status, many.code], [400, 'bad_request']);
  assert.match(many.json.error.message, /Next step:/);
});

test('worker: input of the wrong shape is refused before any sandbox is touched', async () => {
  const z = fakeCloudflare();
  const rule = { host: 'github.com', header: 'Authorization', value: 'v' };
  for (const extra of [
    { id: 'x' }, { id: undefined }, { labels: null }, { labels: { a: 1 } }, { labels: { a: 'x\ny' } }, { envs: { 'A=B': 'x' } }, { envs: { A: 'x\0' } },
    { ttlSeconds: 0 }, { ttlSeconds: 1.5 }, { instance: 'huge' }, { egress: ['*'] }, { egress: 'a.example.com' }, { rules: null },
    { rules: [{ ...rule, host: '*.github.com' }] }, { rules: [{ ...rule, header: 'Host' }] }, { rules: [{ ...rule, header: 'a b' }] }, { rules: [{ ...rule, value: 'a\r\nb' }] },
    { envs: { A: 'x'.repeat(2 * 1024 * 1024) } },
  ]) {
    const r = await create(z, extra);
    assert.equal(r.status, 400, JSON.stringify(extra).slice(0, 80));
  }
  assert.equal((await z.call('POST', '/v1/sandboxes', 'not json')).status, 400);
  assert.equal(z.boxes.size, 0);
  await create(z);
  const command = { commandId: CID, cmd: 'x', cwd: '/', timeoutMs: 0 };
  for (const extra of [{ commandId: '../x' }, { cmd: '' }, { cmd: 'a\0' }, { cmd: 'x'.repeat(200_000) }, { cwd: 'rel' }, { timeoutMs: -1 }, { timeoutMs: '5' }])
    assert.equal((await z.call('POST', `${BOX}/commands`, { ...command, ...extra })).status, 400, JSON.stringify(extra).slice(0, 80));
  assert.equal((await z.call('GET', `${BOX}/commands/${CID}?out=-1`)).status, 400);
  assert.equal((await z.call('GET', `${BOX}/commands/${CID}`)).status, 404);
  assert.equal((await z.call('GET', '/v1/sandboxes/cc-1a2b3c4d-ffffffffffffffff')).status, 404);
  assert.equal((await z.call('PATCH', BOX)).status, 404);
  assert.equal((await create(z, { id: 'cc-1a2b3c4d-aaaaaaaaaaaaaaaa', ttlSeconds: 999_999 })).json.deleteAt, new Date(z.clock + 86_400_000).toISOString());
});

// ---- The real adapter against the real Worker code (TEST-012) ----

const config = () => { const f = join(mkdtempSync(join(tmpdir(), 'cc-cfw-')), 'env'); writeFileSync(f, ''); return f; };
const adapter = (z, env = {}) => createProvider({ CLOUDFLARE_SANDBOX_URL: 'https://w.acme.workers.dev', CLOUDFLARE_SANDBOX_API_KEY: SECRET, GH_TOKEN: GH, CLOUDY_CLOUD_CONFIG: config(), ...env }, { fetchFn: z.fetch, sleep: async () => {}, now: () => z.clock });

contractSuite('cloudflare worker', ({ withKey }) => adapter(fakeCloudflare(), withKey ? {} : { CLOUDFLARE_SANDBOX_API_KEY: undefined }));

test('cloudflare worker: the adapter creates, runs, reads output, moves files and deletes (TEST-012)', async () => {
  const z = fakeCloudflare();
  const p = adapter(z);
  const s = await p.create({ envs: {}, labels: { purpose: 'cloudy-cloud' }, ttlSeconds: 3600, egress: { allow: ['api.anthropic.com'] } });
  const long = 'héllo €\n'.repeat(900);
  z.result = () => ({ out: long, err: 'warn\n' });
  assert.deepEqual(await s.commands.run('cat big'), { stdout: long, stderr: 'warn\n', exitCode: 0 });
  z.result = () => ({ code: 3 });
  await assert.rejects(s.commands.run('x'), { exitCode: 3 });
  await s.files.write('/root/f', Buffer.from([0, 1, 255]));
  assert.deepEqual(await s.files.read('/root/f'), Buffer.from([0, 1, 255]));
  await assert.rejects(s.files.read('/root/none'), { code: 'not_found' });
  assert.equal((await p.connect(s.id)).id, s.id);
  await s.kill();
  assert.equal(z.box(s.id).container.running, false);
  await assert.rejects(p.connect(s.id), { code: 'not_found' });
  await p.delete(s.id);
  await assert.rejects(s.commands.run('x'), { code: 'not_found' });
});

// ---- The real launcher, reader and killer, with real processes (TEST-003) ----

const linux = { skip: process.platform !== 'linux' && 'needs Linux (/proc, setsid)', timeout: 60_000 };
const dead = async (pid) => {
  for (let n = 0; n < 100; n++) {
    try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); if (s[s.lastIndexOf(')') + 2] === 'Z') return true; } catch { return true; }
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};

async function machine(envs = {}) {
  const work = mkdtempSync(join(tmpdir(), 'cc-cfx-'));
  const { z, b } = await made({ envs: { HOME: work, ...envs } }, { real: true });
  const dirs = [];
  const start = async (cmd, { timeoutMs = 0, cwd = work, id = randomBytes(8).toString('hex') } = {}) => {
    dirs.push(`/tmp/cc-cmd/${id}`);
    assert.deepEqual((await z.call('POST', `${BOX}/commands`, { commandId: id, cmd, cwd, timeoutMs })).json, { commandId: id });
    return id;
  };
  const poll = async (id, out = 0, err = 0, waitMs = 5000) => {
    const r = (await z.call('GET', `${BOX}/commands/${id}?out=${out}&err=${err}&waitMs=${waitMs}`)).json;
    return { ...r, stdout: Buffer.from(r.out, 'base64'), stderr: Buffer.from(r.err, 'base64') };
  };
  const all = async (id) => {
    let out = 0, err = 0, stdout = [], stderr = [], polls = 0;
    for (;;) {
      const r = await poll(id, out, err);
      polls++;
      stdout.push(r.stdout); stderr.push(r.stderr); out = r.outNext; err = r.errNext;
      if (r.exitCode !== null && !r.more) return { exitCode: r.exitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), polls };
    }
  };
  const kill = async (id) => { dirs.push(`/tmp/cc-cmd/${id}`); assert.deepEqual((await z.call('DELETE', `${BOX}/commands/${id}`)).json, { killed: true }); };
  const done = () => { for (const d of [work, ...dirs]) rmSync(d, { recursive: true, force: true }); };
  return { z, b, work, start, poll, all, kill, done };
}

test('scripts: exit code, both streams, output over several polls, one run per commandId', linux, async () => {
  const m = await machine({ WHO: 'sandbox' });
  try {
    const id = await m.start('echo $WHO; echo oops >&2; echo run >>runs; head -c 3000000 /dev/zero | tr "\\0" a; exit 7');
    await m.start('echo again >>runs', { id });
    const r = await m.all(id);
    assert.equal(r.exitCode, 7);
    assert.equal(r.stdout, `sandbox\n${'a'.repeat(3000000)}`);
    assert.equal(r.stderr, 'oops\n');
    assert.ok(r.polls >= 3);
    assert.equal(readFileSync(join(m.work, 'runs'), 'utf8'), 'run\n');
    assert.equal((await m.poll(id, 2)).stdout.subarray(0, 6).toString(), 'ndbox\n');
    assert.equal((await m.all(await m.start('false | true'))).exitCode, 1, 'pipefail');
    assert.equal((await m.all(await m.start(`printf %s 'a"b $(x)'`))).stdout, 'a"b $(x)');
    const lost = await m.all(await m.start('echo no', { cwd: join(m.work, 'missing') }));
    assert.notEqual(lost.exitCode, 0);
    assert.equal(lost.stdout, '');
    assert.match(lost.stderr, /missing/);
  } finally { m.done(); }
});

test('scripts: a poll returns output while the command runs', linux, async () => {
  const m = await machine();
  try {
    const id = await m.start('echo first; while [ ! -e go ]; do sleep 0.05; done; echo second');
    const first = await m.poll(id);
    assert.deepEqual([first.stdout.toString(), first.exitCode, first.more], ['first\n', null, false]);
    const quiet = await m.poll(id, first.outNext, 0, 200);
    assert.deepEqual([quiet.stdout.length, quiet.exitCode], [0, null]);
    writeFileSync(join(m.work, 'go'), '');
    assert.equal((await m.all(id)).stdout, 'first\nsecond\n');
  } finally { m.done(); }
});

test('scripts: kill and time limit end the whole process group', linux, async () => {
  const m = await machine();
  try {
    const id = await m.start('sleep 60 & echo $!; wait');
    const child = Number((await m.poll(id)).stdout);
    assert.ok(child > 0);
    await m.kill(id);
    assert.equal((await m.all(id)).exitCode, 137);
    assert.ok(await dead(child), 'the grandchild is dead');

    const timed = await m.all(await m.start('sleep 60 & echo $!; wait', { timeoutMs: 1000 }));
    assert.equal(timed.exitCode, 124);
    assert.ok(await dead(Number(timed.stdout)));
  } finally { m.done(); }
});

test('scripts: a kill before the launch, or before the pid is recorded, is not lost', linux, async () => {
  const shim = mkdtempSync(join(tmpdir(), 'cc-cfs-'));
  // Stands where setsid is, so the marker appears after the claim and before the pid.
  writeFileSync(join(shim, 'setsid'), '#!/bin/sh\n: >"$KILLDIR/killed"\nexec /usr/bin/setsid "$@"\n', { mode: 0o755 });
  const id = randomBytes(8).toString('hex');
  const m = await machine({ PATH: `${shim}:${process.env.PATH}`, KILLDIR: `/tmp/cc-cmd/${id}` });
  try {
    await m.start('echo ran >ran', { id });
    assert.equal((await m.all(id)).exitCode, 137);
    assert.equal(existsSync(join(m.work, 'ran')), false);

    const early = randomBytes(8).toString('hex');
    await m.kill(early); // before any start
    await m.start('echo ran >ran', { id: early });
    assert.equal(existsSync(`/tmp/cc-cmd/${early}/launcher`), false, 'nothing was launched');
    assert.equal(existsSync(join(m.work, 'ran')), false);
  } finally { m.done(); rmSync(shim, { recursive: true, force: true }); }
});

test('scripts: a killed launcher gives 137 once the command has ended, not before', linux, async () => {
  const m = await machine();
  try {
    const id = await m.start('echo up; while [ ! -e go ]; do sleep 0.05; done; echo end');
    await m.poll(id);
    process.kill(Number(readFileSync(`/tmp/cc-cmd/${id}/launcher`, 'utf8')), 'SIGKILL');
    const alive = await m.poll(id, 3, 0, 300);
    assert.equal(alive.exitCode, null);
    writeFileSync(join(m.work, 'go'), '');
    const r = await m.all(id);
    assert.deepEqual([r.exitCode, r.stdout], [137, 'up\nend\n']);
  } finally { m.done(); }
});
