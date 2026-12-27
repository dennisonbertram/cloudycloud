import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractSuite } from './provider-contract.mjs';
import { createProvider } from '../src/providers/daytona.mjs';
import { installId } from '../src/config.mjs';
import { classifyCreateFailure } from '../src/create-routing.mjs';

const KEY = 'dtn_test_key_000000000000000000000000';
const GH = 'ghp_daytona_test_secret';
const OAT = 'sk-ant-oat01-daytonatest';
const API = 'https://app.daytona.io/api';

// A fake of the documented control API and toolbox API, with a clock that moves only when the adapter sleeps.
function fakeDaytona() {
  const log = [], boxes = new Map(), secrets = new Map(), files = new Map(), sessions = new Map(), expired = [];
  const fail = []; // { match: RegExp over "METHOD url", times, reply: () => response, or throws }
  const z = { t: Date.parse('2026-12-27T10:00:00Z'), startState: 'started', exec: () => undefined, kills: 0, cut: 0 };
  let n = 0;
  const reply = (status, body, headers = {}) => new Response(body === undefined || status === 204 ? null : Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers });
  const nope = (status, message, headers) => reply(status, { statusCode: status, message, error: 'x' }, headers);
  const drop = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };

  const route = (method, u, body, init) => {
    if (u.href.startsWith(API)) {
      const path = u.pathname.slice('/api'.length);
      if (path === '/sandbox' && method === 'POST') {
        const id = `box-${++n}`;
        boxes.set(id, {
          id, name: body.name, state: z.startState, labels: body.labels, env: {}, user: 'daytona', public: false,
          toolboxProxyUrl: 'https://proxy.app.daytona.io/toolbox', createdAt: new Date(z.t).toISOString(),
          autoDestroyAt: z.noTtl ? undefined : new Date(z.t + body.ttlMinutes * 60_000).toISOString(),
        });
        return reply(200, boxes.get(id));
      }
      if (path === '/sandbox') {
        const want = Object.entries(JSON.parse(u.searchParams.get('labels')));
        const all = z.unfiltered ? [...boxes.values()] : [...boxes.values()].filter((b) => want.every(([k, v]) => b.labels[k] === v));
        const start = Number(u.searchParams.get('cursor') ?? 0), size = z.pageSize ?? 200;
        return reply(200, { items: all.slice(start, start + size), nextCursor: start + size < all.length ? String(start + size) : null });
      }
      let m = path.match(/^\/sandbox\/([^/]+)\/ports\/(\d+)\/signed-preview-url(?:\/([^/]+)\/expire)?$/);
      if (m) {
        if (m[3]) { expired.push(m[3]); return reply(200, {}); }
        return reply(200, { sandboxId: m[1], port: Number(m[2]), token: 'previewtoken123', url: `https://${m[2]}-previewtoken123.proxy.daytona.works` });
      }
      m = path.match(/^\/sandbox\/([^/]+)$/);
      if (m) {
        const box = boxes.get(m[1]) ?? [...boxes.values()].find((b) => b.name === m[1]);
        if (!box) return nope(404, 'Sandbox not found');
        if (method === 'DELETE') { if (!z.undeletable) boxes.delete(box.id); return reply(200, box); }
        return reply(200, box);
      }
      if (path === '/secret' && method === 'POST') {
        const id = `sec-${++n}`;
        secrets.set(id, { id, ...body, createdAt: new Date(z.t).toISOString() });
        return reply(201, { id, name: body.name, placeholder: `dtn_secret_${n}`, hosts: body.hosts });
      }
      if (path === '/secret/paginated') {
        const items = [...secrets.values()].filter((s) => s.name.includes(u.searchParams.get('name'))).map(({ id, name, createdAt }) => ({ id, name, createdAt }));
        return reply(200, { items, total: items.length, nextCursor: null });
      }
      m = path.match(/^\/secret\/([^/]+)$/);
      if (m && method === 'DELETE') return secrets.delete(m[1]) ? reply(204) : nope(404, 'Secret not found');
    } else {
      const [, id, path] = u.pathname.match(/^\/toolbox\/([^/]+)(\/.*)$/);
      if (!boxes.has(id)) return nope(404, 'Sandbox not found');
      if (z.shell) { // the commands of the adapter run in a real shell on this computer
        if (path === '/user-home-dir') return reply(200, { dir: z.shell });
        if (path.endsWith('/exec')) {
          const s = sessions.get(path.split('/')[3]);
          s.commands.push({ id: 'cmd-1', command: body.command });
          spawn('sh', ['-c', body.command], { stdio: 'ignore' }).on('exit', (code, sig) => { s.commands[0].exitCode = code ?? (sig ? 137 : 0); });
          return reply(202, { cmdId: 'cmd-1' });
        }
        if (path.includes('/command/')) return reply(200, sessions.get(path.split('/')[3]).commands[0]);
        if (path === '/process/execute') {
          const r = spawnSync('sh', ['-c', body.command], { encoding: 'utf8', maxBuffer: 1 << 26 });
          return reply(200, { exitCode: r.status, result: r.stdout + r.stderr });
        }
      }
      if (path === '/user-home-dir') return reply(200, { dir: '/home/daytona' });
      if (path === '/files/upload-v2') { files.set(`${id}:${u.searchParams.get('path')}`, Buffer.from(init.body)); return reply(200, {}); }
      if (path === '/files/download') {
        const f = files.get(`${id}:${u.searchParams.get('path')}`);
        return f ? reply(200, f) : nope(404, 'file not found');
      }
      if (path === '/process/session') { sessions.set(body.sessionId, { commands: [] }); return reply(201); }
      let m = path.match(/^\/process\/session\/([^/]+)(\/exec|\/command\/[^/]+)?$/);
      if (m) {
        const s = sessions.get(m[1]);
        if (!s) return nope(404, 'session not found');
        if (m[2] === '/exec') {
          const r = z.exec(body.command) ?? { out: body.command.includes('stat -c %a') ? '600\n' : body.command.includes('%{http_code}') ? 'closed\n' : '' };
          Object.assign(s, { out: Buffer.from(r.out ?? ''), err: Buffer.from(r.err ?? ''), code: r.code ?? 0, running: r.running ?? 0 });
          s.commands.push({ id: 'cmd-1', command: body.command });
          return reply(202, { cmdId: 'cmd-1' });
        }
        if (m[2]) return reply(200, { ...s.commands[0], ...(s.running-- <= 0 && { exitCode: s.code }) });
        if (method === 'DELETE') { sessions.delete(m[1]); return reply(204); }
        return reply(200, { sessionId: m[1], commands: s.commands });
      }
      if (path === '/process/execute') {
        if (body.command.includes('kill -s TERM')) { z.kills++; return reply(200, { exitCode: 0, result: '' }); }
        const parts = [...body.command.matchAll(/tail -c \+(\d+) \/tmp\/(cc-[0-9a-f]+)\/(out|err)/g)];
        const result = parts.map(([, from, sid, stream]) => `${sessions.get(sid)[stream].subarray(from - 1).toString('base64')}\n`).join('');
        return reply(200, { exitCode: 0, result: z.cut-- > 0 ? '' : `${result}end\n` });
      }
    }
    return nope(404, `unknown route ${method} ${u.pathname}`);
  };
  const fetch = async (url, init = {}) => {
    const u = new URL(url), method = init.method ?? 'GET';
    const body = typeof init.body === 'string' && init.headers['Content-Type'] === 'application/json' ? JSON.parse(init.body) : undefined;
    log.push({ method, url, body, raw: init.body, headers: init.headers, redirect: init.redirect });
    const forced = fail.find((f) => f.times !== 0 && f.match.test(`${method} ${url}`));
    if (forced) {
      forced.times = (forced.times ?? Infinity) - 1;
      if (forced.after) route(method, u, body, init); // the request lands, its answer is lost
      return forced.reply ? forced.reply() : drop();
    }
    return route(method, u, body, init);
  };
  return Object.assign(z, { fetch, log, boxes, secrets, files, sessions, expired, fail, nope });
}

// The settings ride in baseEnv: savedEnv() reads them from the file only once config.mjs lists their names.
const cfg = (lines) => {
  const f = join(mkdtempSync(join(tmpdir(), 'cc-daytona-')), 'env');
  writeFileSync(f, lines, { mode: 0o600 });
  return f;
};
const CONSENT = 'CLOUDY_CLOUD_DAYTONA_TOKEN_ON_BOX=yes\n';
const PROXY = 'CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY=yes\n';
const mk = (z, { env = {}, settings = CONSENT, warnings = [] } = {}) => createProvider({
  DAYTONA_API_KEY: KEY, GH_TOKEN: GH, CLAUDE_CODE_OAUTH_TOKEN: OAT, CLOUDY_CLOUD_CONFIG: cfg(''), ...env,
}, { fetchFn: z.fetch, now: () => z.t, sleep: async (ms) => { z.t += Math.max(ms, 1); }, baseEnv: Object.fromEntries(settings.split('\n').filter(Boolean).map((l) => l.split('='))), warn: (line) => warnings.push(line) });
const create = (p, extra = {}) => p.create({ image: 'x', envs: {}, labels: { purpose: 'cloudy-cloud' }, ttlSeconds: 3600, ...extra });
const posts = (z, path) => z.log.filter((r) => r.method === 'POST' && r.url === `${API}${path}`);
const writes = (z) => z.log.filter((r) => r.method !== 'GET');
const foreign = (z, p) => z.boxes.set('theirs', { id: 'theirs', name: 'cc-other-1', state: 'started', labels: { purpose: 'cloudy-cloud', install: 'ffffffffffffffff' }, toolboxProxyUrl: 'https://proxy.app.daytona.io/toolbox' });
const noKeys = (text) => { for (const secret of [KEY, GH, OAT]) assert.ok(!String(text).includes(secret), `a key is in: ${text}`); };

contractSuite('daytona', ({ withKey }) => mk(fakeDaytona(), withKey ? {} : { env: { DAYTONA_API_KEY: undefined } }));

test('daytona: the create body sets the deadline, the ownership labels and no key', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p, { ttlSeconds: 3659, envs: { CLAUDE_CODE_OAUTH_TOKEN: OAT } });
  const [{ body }] = posts(z, '/sandbox');
  assert.equal(body.ttlMinutes, 60); // rounded down, never past what was asked
  assert.equal(body.autoStopInterval, 0);
  assert.equal(body.autoDeleteInterval, 0);
  assert.equal(body.public, false);
  assert.equal(body.env, undefined);
  assert.equal(body.snapshot, 'daytona-medium');
  assert.equal(body.labels.purpose, 'cloudy-cloud');
  assert.match(body.labels.install, /^[0-9a-f]{16}$/);
  assert.equal(Date.parse(body.labels.deleteAt), s.deleteAt);
  noKeys(JSON.stringify(body));
  noKeys(z.log.map((r) => r.url + JSON.stringify(r.body ?? '')).join('\n'));
  assert.ok(z.log.every((r) => r.redirect === 'error'));
  const envFile = z.files.get(`${s.id}:/home/daytona/.cloudy-cloud-env`).toString();
  assert.ok(envFile.includes(`GH_TOKEN='${GH}'`) && envFile.includes(OAT));
});

test('daytona: without consent no key goes on a sandbox and nothing is requested', async () => {
  const z = fakeDaytona();
  await assert.rejects(create(mk(z, { settings: '' })), (e) => e.credentialRefusal === true && /Next step:/.test(e.message));
  assert.equal(z.log.length, 0);
});

test('daytona: another installation is never listed, entered or deleted, even if the server returns it', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  foreign(z);
  z.unfiltered = true;
  z.pageSize = 1;
  assert.deepEqual((await p.list({ purpose: 'cloudy-cloud' })).map((r) => r.id), [s.id]);
  const before = writes(z).length;
  for (const call of [() => p.connect('theirs'), () => p.delete('theirs'), () => p.publishPort('theirs', 3000)]) {
    await assert.rejects(call(), (e) => e.code === 'not_found');
  }
  assert.equal(writes(z).length, before);
});

test('daytona: a lost create answer is recovered by our own name and marker, with one create', async () => {
  const z = fakeDaytona(), p = mk(z);
  z.fail.push({ match: /^POST \S+\/api\/sandbox$/, after: true, times: 1 });
  const s = await create(p);
  assert.equal(z.boxes.size, 1);
  assert.equal(s.id, [...z.boxes.keys()][0]);
  assert.equal(posts(z, '/sandbox').length, 1);
});

test('daytona: a create that is never found throws create_unknown and deletes its Secrets', async () => {
  const z = fakeDaytona(), p = mk(z, { settings: PROXY });
  z.fail.push({ match: /^POST \S+\/api\/sandbox$/, times: 1 });
  await assert.rejects(create(p), (e) => e.code === 'create_unknown' && e.machineId?.startsWith('cc-') && /may bill until 2026-12-27T11:00/.test(e.message) && classifyCreateFailure(e) === 'reconcile');
  assert.equal(z.secrets.size, 0);
  await assert.rejects(p.attachSecrets('box-9', {}), (e) => e.code === 'machine_not_ready');
});

test('daytona: a create that never reached Daytona lets the next provider run', async () => {
  const z = fakeDaytona();
  z.fail.push({ match: /./, reply: () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
  await assert.rejects(create(mk(z)), (e) => e.code === 'provider_unreachable' && classifyCreateFailure(e) === 'next');
});

test('daytona: keys at the proxy are one host-limited Secret each, deleted with the sandbox', async () => {
  const z = fakeDaytona(), p = mk(z, { settings: PROXY });
  const secrets = ['CLAUDE_CODE_OAUTH_TOKEN'];
  const s = await create(p, { secrets, inject: { rules: p.secretRules({ secrets }) } });
  assert.deepEqual(posts(z, '/secret').map((r) => r.body.hosts), [['github.com', 'api.github.com'], ['api.anthropic.com']]);
  const [{ body }] = posts(z, '/sandbox');
  assert.deepEqual(body.secrets.map((x) => Object.keys(x)[0]), ['GH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
  noKeys(JSON.stringify(body));
  const elsewhere = z.log.filter((r) => r.url !== `${API}/secret`).map((r) => `${r.url} ${r.raw ?? ''}`).join('\n');
  noKeys(elsewhere.replaceAll(`Bearer ${KEY}`, ''));
  assert.equal(z.secrets.size, 2);
  await s.kill();
  assert.equal(z.boxes.size, 0);
  assert.equal(z.secrets.size, 0);
});

test('daytona: a failed second Secret or a failed create deletes what was made', async () => {
  for (const match of [/^POST \S+\/api\/secret$/, /^POST \S+\/api\/sandbox$/]) {
    const z = fakeDaytona(), p = mk(z, { settings: PROXY });
    let seen = 0;
    const second = match.source.includes('secret');
    z.fail.push({ match: { test: (line) => match.test(line) && (!second || ++seen === 2) }, after: second, reply: () => z.nope(400, `bad ${GH}`) });
    await assert.rejects(create(p, { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] }), (e) => { noKeys(e.message); return /Next step:/.test(e.message); });
    assert.equal(z.secrets.size, 0);
    assert.equal(z.boxes.size, 0);
  }
});

test('daytona: only our expired Secrets are swept, and a refused Secret list leaves a create working', async () => {
  const z = fakeDaytona(), config = cfg(''), p = mk(z, { env: { CLOUDY_CLOUD_CONFIG: config } });
  const install = `cc-${installId({ CLOUDY_CLOUD_CONFIG: config }).slice(0, 8)}-`;
  const past = Math.floor(z.t / 1000) - 1, future = past + 3600;
  for (const [id, name] of [['old', `${install}0123456789ab-${past}-1`], ['live', `${install}0123456789ab-${future}-1`], ['theirs', `cc-ffffffff-0123456789ab-${past}-1`], ['manual', 'MY_KEY']]) z.secrets.set(id, { id, name });
  await create(p);
  assert.deepEqual([...z.secrets.keys()].sort(), ['live', 'manual', 'theirs']);
  z.fail.push({ match: /secret\/paginated/, reply: () => z.nope(403, 'forbidden') });
  await create(p);
});

test('daytona: a failed setup deletes the sandbox; an unconfirmed delete is cleanup_unconfirmed', async () => {
  for (const undeletable of [false, true]) {
    const z = fakeDaytona(), p = mk(z);
    z.undeletable = undeletable;
    z.exec = (cmd) => (cmd.includes('have()') ? { code: 42, out: ' gh' } : undefined);
    await assert.rejects(create(p), (e) => (undeletable
      ? e.code === 'cleanup_unconfirmed' && e.allocated === true && e.machineId === 'box-1'
      : e.code === 'provision_failed' && /gh.*\n.*DAYTONA_SNAPSHOT/s.test(e.message)));
    assert.equal(z.boxes.size, undeletable ? 1 : 0);
  }
});

test('daytona: a sandbox that fails to start is deleted and replaceable', async () => {
  const z = fakeDaytona();
  z.startState = 'error';
  await assert.rejects(create(mk(z)), (e) => e.code === 'machine_not_ready' && classifyCreateFailure(e) === 'next');
  assert.equal(z.boxes.size, 0);
});

test('daytona: a transient failure after the create does not send the core looking for the deleted sandbox', async () => {
  const z = fakeDaytona();
  z.fail.push({ match: /user-home-dir/, reply: () => z.nope(500, 'boom') });
  await assert.rejects(create(mk(z)), (e) => e.code === 'transient' && e.cleaned === true && classifyCreateFailure(e) === undefined);
  assert.equal(z.boxes.size, 0);
});

test('daytona: an allow list that is not enforced or cannot be checked runs nothing', async () => {
  for (const said of ['open\n', '']) {
    const z = fakeDaytona();
    z.exec = (cmd) => (cmd.includes('%{http_code}') ? { out: said, code: said ? 0 : 3 } : undefined);
    await assert.rejects(create(mk(z), { egress: { allow: ['github.com'] } }), (e) => e.code === 'egress_unsupported');
    assert.equal(z.boxes.size, 0);
    assert.equal(z.files.size, 0); // no key file before the check
  }
  const z = fakeDaytona();
  await create(mk(z), { egress: { allow: ['github.com', '*.anthropic.com'] } });
  assert.equal(posts(z, '/sandbox')[0].body.domainAllowList, 'github.com,*.anthropic.com');
  await assert.rejects(create(mk(z), { egress: { allow: ['*.npmjs.org', 'pypi.org', 'proxy.golang.org'] } }), (e) => e.code === 'egress_unsupported');
});

test('daytona: an abort during create deletes the sandbox and its Secrets', async () => {
  const z = fakeDaytona(), p = mk(z, { settings: PROXY }), stop = new AbortController();
  z.fail.push({ match: /^POST \S+\/api\/sandbox$/, after: true, times: 1, reply: () => { stop.abort(); throw new DOMException('aborted', 'AbortError'); } });
  await assert.rejects(create(p, { signal: stop.signal }), (e) => e.name === 'AbortError');
  assert.equal(z.boxes.size, 0);
  assert.equal(z.secrets.size, 0);
});

test('daytona: long output survives a dropped connection, once and in order', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  const long = 'é'.repeat(200_000); // 400 kB: more than one poll, and a character split across polls
  z.exec = () => ({ out: long, err: 'warn', running: 3 });
  z.fail.push({ match: /process\/execute|\/command\//, times: 6 });
  let seen = '';
  const r = await s.commands.run('make', { onStdout: (t) => { seen += t; } });
  assert.equal(r.stdout, long);
  assert.equal(seen, long);
  assert.equal(r.stderr, 'warn');
  assert.equal(z.log.filter((x) => x.url.endsWith('/exec') && x.body.command.includes('make')).length, 1);
});

test('daytona: a lost command start is adopted from its session and never repeated', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  const starts = () => z.log.filter((x) => x.url.endsWith('/exec')).length;
  z.exec = () => ({ out: 'done' });
  let before = starts();
  z.fail.push({ match: /\/exec$/, after: true, times: 1 });
  assert.equal((await s.commands.run('make')).stdout, 'done');
  assert.equal(starts(), before + 1);
  before = starts();
  z.fail.push({ match: /\/exec$/, times: 1 });
  await assert.rejects(s.commands.run('make'), (e) => e.code === 'transient');
  assert.equal(starts(), before + 1);
});

test('daytona: a failed command carries its output; timeout and abort kill the group', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  z.exec = () => ({ out: 'a', err: `no ${GH}`, code: 2 });
  await assert.rejects(s.commands.run('x'), (e) => { noKeys(`${e.message}${e.stderr}`); return e.exitCode === 2 && e.stdout === 'a'; });
  z.exec = () => ({ running: Infinity });
  await assert.rejects(s.commands.run('x', { timeoutMs: 5000 }), (e) => e.code === 'timeout');
  assert.equal(z.kills, 1);
  const stop = new AbortController();
  z.exec = () => ({ out: 'tick', running: Infinity });
  await assert.rejects(s.commands.run('x', { signal: stop.signal, onStdout: () => stop.abort() }), (e) => e.name === 'AbortError');
  assert.equal(z.kills, 2);
});

test('daytona: a delete that is not confirmed fails and keeps the Secrets', async () => {
  const z = fakeDaytona(), p = mk(z, { settings: PROXY });
  const s = await create(p);
  z.undeletable = true;
  await assert.rejects(p.delete(s.id), /may bill until/);
  assert.equal(z.secrets.size, 1);
});

test('daytona: rate limits and account limits get codes the core waits on', async () => {
  for (const [status, message, headers, code] of [
    [429, 'Rate limit exceeded', { 'Retry-After-sandbox-create': '7' }, 'rate_limited'],
    [400, 'Total CPU limit exceeded. Maximum allowed: 10.', {}, 'concurrency_limit'],
    [403, 'Access denied', {}, 'forbidden'],
  ]) {
    const z = fakeDaytona();
    z.fail.push({ match: /^POST \S+\/api\/sandbox$/, reply: () => z.nope(status, message, headers) });
    await assert.rejects(create(mk(z)), (e) => e.code === code && /Next step:/.test(e.message) && (status !== 429 || e.retryAfterSeconds === 7));
  }
  const z = fakeDaytona();
  z.fail.push({ match: /^POST \S+\/api\/secret$/, reply: () => z.nope(400, 'Secret quota exceeded') });
  await assert.rejects(create(mk(z, { settings: PROXY })), (e) => e.code === 'quota_exceeded');
});

test('daytona: the key is not sent to a toolbox address outside daytona.io', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  z.boxes.get(s.id).toolboxProxyUrl = 'https://evil.example/toolbox';
  const before = z.log.length;
  await assert.rejects(p.connect(s.id), (e) => e.code === 'provision_failed');
  assert.ok(z.log.slice(before).every((r) => r.url.startsWith(API)));
});

test('daytona: a preview is signed, ends with the sandbox and can be revoked', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p, { ttlSeconds: 600 });
  assert.match((await p.publishPort(s.id, 3000)).url, /^https:/);
  assert.ok(z.log.some((r) => r.url.endsWith('/ports/3000/signed-preview-url?expiresInSeconds=600')));
  assert.equal(await p.unpublishPort(s.id, 3000), 0);
  assert.deepEqual(z.expired, ['previewtoken123']);
  assert.equal(await p.unpublishPort(s.id, 3001), 1);
});

test('daytona: a sandbox without a server deadline is deleted, not left to bill', async () => {
  const z = fakeDaytona();
  z.noTtl = true;
  await assert.rejects(create(mk(z)), (e) => e.code === 'provision_failed' && /deadline/.test(e.message));
  assert.equal(z.boxes.size, 0);
});

test('daytona: a refused delete is sent again until the sandbox is gone', async () => {
  for (const [status, message] of [[400, 'Sandbox state change in progress'], [500, 'boom']]) {
    const z = fakeDaytona(), p = mk(z);
    const s = await create(p);
    z.fail.push({ match: /^DELETE \S+\/api\/sandbox\//, times: 2, reply: () => z.nope(status, message) });
    await p.delete(s.id);
    assert.equal(z.boxes.size, 0);
  }
});

test('daytona: a sandbox whose deletion failed on the server is asked for in the list', async () => {
  const z = fakeDaytona();
  await mk(z).list();
  assert.ok(z.log.some((r) => /\/sandbox\?.*includeErroredDeleted=true/.test(r.url)));
});

test('daytona: a cancelled create whose sandbox cannot be found is reported, not silent', async () => {
  const z = fakeDaytona(), warnings = [], p = mk(z, { warnings }), stop = new AbortController();
  z.fail.push({ match: /^POST \S+\/api\/sandbox$/, times: 1, reply: () => { stop.abort(); throw new DOMException('aborted', 'AbortError'); } });
  await assert.rejects(create(p, { signal: stop.signal }), (e) => e.name === 'AbortError');
  assert.match(warnings.join('\n'), /may bill until 2026-12-27T11:00/);
});

test('daytona: a Secret request that never left lets the next provider run', async () => {
  const z = fakeDaytona();
  z.fail.push({ match: /^POST \S+\/api\/secret$/, reply: () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
  await assert.rejects(create(mk(z, { settings: PROXY })), (e) => e.code === 'provider_unreachable' && classifyCreateFailure(e) === 'next');
});

test('daytona: an hour-long Retry-After is not waited out', async () => {
  const z = fakeDaytona(), p = mk(z), t0 = z.t;
  z.fail.push({ match: /GET \S+\/api\/sandbox\?/, reply: () => z.nope(429, 'Rate limit exceeded', { 'Retry-After-authenticated': '3600' }) });
  await assert.rejects(p.list(), (e) => e.code === 'rate_limited' && e.retryAfterSeconds === 3600);
  assert.ok(z.t - t0 < 60_000);
});

test('daytona: an incomplete output answer after the exit loses nothing', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  z.exec = () => ({ out: 'all of it' });
  z.cut = 2;
  assert.equal((await s.commands.run('make')).stdout, 'all of it');
});

test('daytona: a command past its time is stopped even while Daytona does not answer', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  z.exec = () => ({ running: Infinity });
  z.fail.push({ match: /\/command\// });
  await assert.rejects(s.commands.run('x', { timeoutMs: 5000 }), (e) => e.code === 'timeout');
  assert.equal(z.kills, 1);
});

test('daytona: a lost session answer is sent again and its conflict is ours', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  z.exec = () => ({ out: 'done' });
  z.fail.push({ match: /^POST \S+\/process\/session$/, after: true, times: 1 }, { match: /^POST \S+\/process\/session$/, times: 1, reply: () => z.nope(409, 'session already exists') });
  assert.equal((await s.commands.run('make')).stdout, 'done');
});

test('daytona: the egress check needs an answer from a listed host and knows what a wildcard covers', async () => {
  const z = fakeDaytona();
  let script = '';
  z.exec = (cmd) => { if (cmd.includes('%{http_code}')) { script = cmd; return { out: 'unknown\n' }; } };
  await assert.rejects(create(mk(z), { egress: { allow: ['*.npmjs.org', '*.pypi.org', 'github.com'] } }), (e) => e.code === 'egress_unsupported');
  assert.equal(z.boxes.size, 0);
  assert.match(script, /https:\/\/proxy\.golang\.org\//); // '*.pypi.org' covers pypi.org too
  assert.match(script, /https:\/\/github\.com\//);
});

test('daytona: unpublish ends every link of the port, and control ports are never shared', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  await p.publishPort(s.id, 3000);
  await p.publishPort(s.id, 3000);
  assert.equal(await p.unpublishPort(s.id, 3000), 0);
  assert.equal(z.expired.length, 2);
  assert.equal(await p.unpublishPort(s.id, 3000), 1);
  for (const port of [2280, 22222, 33333]) await assert.rejects(p.publishPort(s.id, port), (e) => e.code === 'invalid_request');
});

test('daytona: the command wrapper works in a real shell', { skip: spawnSync('sh', ['-c', 'command -v setsid']).status !== 0 && 'no setsid here' }, async () => {
  const z = fakeDaytona(), env = { CLOUDY_CLOUD_CONFIG: cfg('') };
  const { id } = await create(mk(z, { env }));
  z.shell = mkdtempSync(join(tmpdir(), "cc-daytona-it's-"));
  writeFileSync(join(z.shell, '.cloudy-cloud-env'), "A_VALUE='it'\\''s \"$HOME\"'\n");
  z.boxes.get(id).autoDestroyAt = new Date(Date.now() + 3600_000).toISOString();
  const s = await createProvider({ DAYTONA_API_KEY: KEY, ...env }, { fetchFn: z.fetch, baseEnv: {}, sleep: (ms) => new Promise((r) => { setTimeout(r, Math.min(ms, 50)); }) }).connect(id);
  const r = await s.commands.run('pwd; printf "%s\\n" "$A_VALUE"; echo oops >&2', { cwd: z.shell });
  assert.deepEqual([r.stdout, r.stderr, r.exitCode], [`${z.shell}\nit's "$HOME"\n`, 'oops\n', 0]);
  const big = await s.commands.run('head -c 700000 /dev/zero | tr "\\0" x; printf é; exit 0');
  assert.equal(big.stdout, `${'x'.repeat(700_000)}é`);
  await assert.rejects(s.commands.run('echo no >&2; exit 7'), (e) => e.exitCode === 7 && e.stderr === 'no\n');
  const pidFile = join(z.shell, 'child');
  await assert.rejects(s.commands.run(`sleep 300 & echo $! > ${JSON.stringify(pidFile)}; wait`, { timeoutMs: 1500 }), (e) => e.code === 'timeout');
  assert.ok(existsSync(pidFile));
  assert.notEqual(spawnSync('sh', ['-c', `s=$(ps -o stat= -p ${readFileSync(pidFile, 'utf8').trim()}); case "$s" in ''|Z*) exit 1;; esac`]).status, 0); // the grandchild is gone too
});

test('daytona: a sandbox still being destroyed is listed and not reported deleted', async () => {
  const z = fakeDaytona(), p = mk(z);
  const s = await create(p);
  z.undeletable = true;
  z.boxes.get(s.id).state = 'destroying';
  await assert.rejects(p.delete(s.id), /not confirmed deleted/);
  assert.deepEqual((await p.list()).map((r) => [r.id, r.status]), [[s.id, 'stopped']]);
});

test('daytona: list changes nothing, also with expired Secrets', async () => {
  const z = fakeDaytona(), config = cfg(''), p = mk(z, { env: { CLOUDY_CLOUD_CONFIG: config } });
  z.secrets.set('old', { id: 'old', name: `cc-${installId({ CLOUDY_CLOUD_CONFIG: config }).slice(0, 8)}-0123456789ab-1-1` });
  await p.list();
  assert.deepEqual(writes(z), []);
  assert.equal(z.secrets.size, 1);
});
