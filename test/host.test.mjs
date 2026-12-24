// The host service and the host provider, over real loopback HTTP, with an in-memory sandbox backend.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect as tcp, createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractSuite } from './provider-contract.mjs';
import { createHostServer } from '../src/host-server.mjs';
import { main } from '../src/host-cli.mjs';
import { formatHosts, newCode, parseHosts, readCode, readState, tailscaleAddress } from '../src/hosts.mjs';
import { assertProviderListed } from '../src/provider-lookup.mjs';
import { call, createProvider } from '../src/providers/host.mjs';
import { combine } from '../src/providers/index.mjs';
import { reap } from '../src/reaper.mjs';

const dir = mkdtempSync(join(tmpdir(), 'cc-host-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); rmSync(dir, { recursive: true, force: true }); });
let seq = 0;
const fail = (code, message, x) => Object.assign(new Error(message), { code }, x);

// What microsandbox.mjs offers the service, in memory. `seen` records what a create received.
function backend(slots = 3) {
  const boxes = new Map(), files = new Map(), seen = [];
  const provider = (env) => {
    const box = (id) => ({ id, name: boxes.get(id).name ?? id, home: '/home/worker',
      files: { write: async (p, d) => { files.set(id + p, Buffer.from(d)); }, read: async (p) => files.get(id + p) ?? (() => { throw fail('not_found', 'no file'); })() },
      commands: { run: (cmd, o) => commands[cmd.split(' ')[0]](cmd, o, id) } });
    return {
      async create(o) {
        if (boxes.size >= slots) throw fail('quota_exceeded', 'full');
        seen.push({ env, o });
        if (o.labels?.slow) await new Promise((r) => setTimeout(r, 200));
        const id = `cc-${String(++seq).padStart(12, '0')}`;
        boxes.set(id, { name: o.name, labels: o.labels ?? {} });
        return box(id);
      },
      connect: async (id) => { if (!boxes.has(id)) throw fail('not_found', `no ${id}`); return box(id); },
      list: async (l = {}) => [...boxes].filter(([, b]) => Object.entries(l).every(([k, v]) => b.labels[k] === v)).map(([id, b]) => ({ id, name: b.name ?? id, labels: b.labels, status: 'running', state: 'Running', startedAt: 1 })),
      delete: async (id) => { boxes.delete(id); },
      usage: async () => ({ slots, used: boxes.size }),
      openStream: (id, argv) => spawn(argv[0] === 'node' ? process.execPath : argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] }),
    };
  };
  const runs = [];
  const commands = {
    echo: async (cmd, o) => { runs.push(cmd); o.onStdout?.('out\n'); o.onStderr?.('err\n'); return { stdout: 'out\n', stderr: 'err\n', exitCode: 0 }; },
    fail: async (cmd, o) => { o.onStderr?.('bad'); throw fail(undefined, 'exit 3', { exitCode: 3, stdout: '', stderr: 'bad' }); },
    slow: async (cmd, o) => { runs.push(cmd); for (let i = 0; i < 8; i++) { o.onStdout(`${i};`); await new Promise((r) => setTimeout(r, 50)); } return { exitCode: 0 }; },
    hang: (cmd, o) => new Promise((_, rej) => { runs.push(cmd); o.signal.addEventListener('abort', () => { runs.push('stopped'); rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); }); }),
  };
  const b = { provider, boxes, seen, runs };
  commands.git = (...a) => (b.breakRuns ? commands.fail(...a) : commands.echo(...a));
  return b;
}

async function host(name = 'mac', slots = 3) {
  const b = backend(slots), env = { CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(dir, 'h-')), 'env') };
  const shared = { jobs: new Map(), creating: new Set() };
  const server = createHostServer(env, { provider: b.provider, log() {}, ...shared });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  cleanup.push(close);
  const { port } = server.address(), at = { name, address: '127.0.0.1', port };
  const register = async () => ({ ...at, key: (await call(at, 'POST', '/v1/register', { json: { secret: readCode(newCode(env, '127.0.0.1', port)).secret, client: 'laptop' } })).key });
  return Object.assign(b, { env, at, shared, port, close, register, entry: await register() });
}
const client = (entries, env = {}, timing = {}) => createProvider({ CLOUDY_CLOUD_HOSTS: formatHosts(entries), GH_TOKEN: 'ghp_realvalue', ...env }, { timing: { retryMs: 20, connectMs: 500, ...timing } });

const shared = await host('mac', 50);
contractSuite('host', ({ withKey }) => (withKey ? client([shared.entry]) : createProvider({})));

test('a code works once, expires, and the state file holds only hashes', async () => {
  const h = await host();
  const { secret } = readCode(newCode(h.env, '127.0.0.1', h.port));
  const { key } = await call(h.at, 'POST', '/v1/register', { json: { secret } });
  await assert.rejects(call(h.at, 'POST', '/v1/register', { json: { secret } }), (e) => e.code === 'bad_code');
  const old = readCode(newCode(h.env, '127.0.0.1', h.port, Date.now() - 11 * 60_000));
  await assert.rejects(call(h.at, 'POST', '/v1/register', { json: { secret: old.secret } }), (e) => e.code === 'bad_code');
  const file = join(h.env.CLOUDY_CLOUD_CONFIG, '..', 'host.json'), text = readFileSync(file, 'utf8');
  assert.ok(!text.includes(key) && !text.includes(secret));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('no request works without a registered key, or from a web page', async () => {
  const h = await host();
  const status = (method, path, headers) => new Promise((r) => { http.request({ host: '127.0.0.1', port: h.port, method, path, headers }, (res) => { res.resume(); r(res.statusCode); }).end(); });
  for (const [m, p] of [['GET', '/v1/host'], ['POST', '/v1/sandboxes'], ['GET', '/v1/sandboxes'], ['DELETE', '/v1/sandboxes/cc-000000000001'], ['POST', '/v1/sandboxes/cc-000000000001/commands'], ['GET', '/v1/sandboxes/cc-000000000001/files?path=/x'], ['DELETE', '/v1/clients/self']]) {
    assert.equal(await status(m, p, {}), 401, `${m} ${p}`);
    assert.equal(await status(m, p, { authorization: `Bearer cch_${'A'.repeat(43)}` }), 401, `${m} ${p}`);
    assert.equal(await status(m, p, { authorization: `Bearer ${h.entry.key}`, origin: 'http://evil.example' }), 403, `${m} ${p}`);
  }
  for (const headers of [{}, { authorization: `Bearer ${h.entry.key}`, origin: 'http://evil.example' }])
    assert.notEqual(await status('GET', '/v1/sandboxes/cc-000000000001/shell', { connection: 'Upgrade', upgrade: 'x', ...headers }), 101);
  assert.equal(await status('DELETE', '/v1/sandboxes/--all', { authorization: `Bearer ${h.entry.key}` }), 404);
  await call(h.entry, 'DELETE', '/v1/clients/self');
  await assert.rejects(client([h.entry]).list(), (e) => e.code === 'no_key');
});

test('create sends only the named secrets, and none is stored on the host or shown in the request options', async () => {
  const h = await host();
  await client([h.entry], { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-real', OTHER_API_KEY: 'not-asked' }).create({ labels: { purpose: 'cloudy-cloud' }, secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  const { env, o } = h.seen[0];
  assert.equal(env.GH_TOKEN, 'ghp_realvalue');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-real');
  assert.equal(env.OTHER_API_KEY, undefined);
  assert.ok(!JSON.stringify(o).includes('real'));
  assert.ok(!readFileSync(join(h.env.CLOUDY_CLOUD_CONFIG, '..', 'host.json'), 'utf8').includes('real'));
  await assert.rejects(call(h.entry, 'POST', '/v1/sandboxes', { json: { values: { MSB_BACKEND: 'cloud' } } }), (e) => e.code === 'bad_request');
  await assert.rejects(createProvider({ CLOUDY_CLOUD_HOSTS: formatHosts([h.entry]) }).create({}), (e) => e.code === 'no_key' && /host keys/.test(e.message));
});

test('a new sandbox goes to the host with the most room; full and offline hosts are passed over', async () => {
  const small = await host('small', 1), big = await host('big', 3), off = await host('off', 9);
  await off.close();
  const p = client([small.entry, big.entry, off.entry]);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await p.create({ labels: { purpose: 'cloudy-cloud' } })).id.split('_')[0]);
  assert.equal(ids.filter((x) => x === 'big').length, 3);
  assert.equal(ids.filter((x) => x === 'small').length, 1);
  await assert.rejects(p.create({}), (e) => e.code === 'quota_exceeded' && /off/.test(e.message));
  await assert.rejects(client([off.entry]).create({}), (e) => e.code === 'provider_unreachable');
  const errors = [];
  assert.equal((await p.list({}, { onError: (e) => errors.push(e) })).length, 4);
  assert.equal(errors.length, 1);
  await assert.rejects(p.list({})); // never an incomplete list without saying so
});

test('commands stream output and keep exit codes; files are binary safe', async () => {
  const s = await client([shared.entry]).create({ labels: {} });
  const got = [];
  assert.deepEqual(await s.commands.run('echo', { onStdout: (d) => got.push(d) }), { stdout: 'out\n', stderr: 'err\n', exitCode: 0 });
  assert.deepEqual(got, ['out\n']);
  await assert.rejects(s.commands.run('fail'), (e) => e.exitCode === 3 && e.stderr === 'bad');
  const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 256));
  await s.files.write('/home/worker/a b&c', data);
  assert.ok(data.equals(await s.files.read('/home/worker/a b&c')));
  await s.kill();
});

// A TCP relay that can cut every connection, like a laptop changing networks.
async function relay(port) {
  const socks = new Set();
  let accept = true, target = port;
  const server = tcpServer((a) => { if (!accept) return a.destroy(); const b = tcp(target, '127.0.0.1'); for (const s of [a, b]) { socks.add(s); s.on('error', () => {}); s.on('close', () => { a.destroy(); b.destroy(); }); } a.pipe(b); b.pipe(a); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { for (const s of socks) s.destroy(); server.close(r); }));
  return { port: server.address().port, cut: () => { for (const s of socks) s.destroy(); }, down: (v) => { accept = !v; }, to: (p) => { target = p; } };
}

test('a dropped connection does not stop, repeat or lose output of a command', async () => {
  const h = await host(), link = await relay(h.port);
  const s = await client([{ ...h.entry, port: link.port }]).create({});
  const job = s.commands.run('slow');
  setTimeout(() => { link.down(true); link.cut(); }, 120);
  setTimeout(() => link.down(false), 250);
  assert.equal((await job).stdout, '0;1;2;3;4;5;6;7;');
  assert.deepEqual(h.runs, ['slow']);
});

test('a host that never comes back ends the command as transient', async () => {
  const h = await host(), link = await relay(h.port);
  const s = await client([{ ...h.entry, port: link.port }], {}, { reconnectMs: 100 }).create({});
  setTimeout(() => { link.down(true); link.cut(); }, 80);
  await assert.rejects(s.commands.run('slow'), (e) => e.code === 'transient');
});

test('a command survives its listener being closed and opened again', async () => {
  const h = await host(), s = await client([h.entry]).create({}), job = s.commands.run('slow');
  await new Promise((r) => setTimeout(r, 120));
  await h.close(); // Tailscale went away
  const again = createHostServer(h.env, { provider: h.provider, log() {}, ...h.shared });
  await new Promise((r) => again.listen(h.port, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { again.close(r); again.closeAllConnections(); }));
  assert.equal((await job).stdout, '0;1;2;3;4;5;6;7;');
  assert.deepEqual(h.runs, ['slow']);
});

test('a listing waits for a create whose client went away, so its machine is found', async () => {
  const h = await host(), p = client([h.entry]), ac = new AbortController();
  const create = p.create({ labels: { slow: '1' }, signal: ac.signal });
  setTimeout(() => ac.abort(), 80);
  await assert.rejects(create, (e) => e.name === 'AbortError');
  assert.equal((await p.list({ slow: '1' })).length, 1);
});

test('a machine on a host that is no longer registered is never reported as gone', async () => {
  const a = await host('a'), b = await host('b'), s = await client([a.entry]).create({}), p = client([b.entry]);
  await assert.rejects(p.connect(s.id), (e) => e.code === 'not_found' && e.foreign === true);
  await assert.rejects(p.delete(s.id), (e) => e.foreign === true);
  assert.equal(a.boxes.size, 1);
});

test('a create cannot change the environment msb itself runs with', async () => {
  const h = await host();
  for (const k of ['HOME', 'MSB_HOME', 'DYLD_INSERT_LIBRARIES']) await assert.rejects(client([h.entry]).create({ envs: { [k]: 'x' } }), (e) => e.code === 'bad_request');
  assert.equal(h.seen.length, 0);
});

test('host add leaves nothing behind when the test fails, and one computer keeps one entry', async () => {
  const h = await host('x', 2), cfg = join(mkdtempSync(join(dir, 'f-')), 'env');
  writeFileSync(cfg, 'CUSTOM=kept\n');
  const err = [], ctx = { env: { CLOUDY_CLOUD_CONFIG: cfg }, out() {}, err: (s) => err.push(s), tty: false };
  const code = () => newCode(h.env, '127.0.0.1', h.port), n = readState(h.env).clients.length;
  h.breakRuns = true;
  assert.equal(await main(['add', 'mac', code()], ctx), 1);
  assert.match(err[0], /not registered[\s\S]*host code/);
  assert.equal(readFileSync(cfg, 'utf8'), 'CUSTOM=kept\n');
  assert.equal(readState(h.env).clients.length, n);
  h.breakRuns = false;
  assert.equal(await main(['add', 'mac', code()], ctx), 0);
  assert.equal(await main(['add', 'studio', code()], ctx), 1);
  assert.match(err.at(-1), /already registered as mac/);
  assert.equal(await main(['add', 'mac', code()], ctx), 0);
  assert.deepEqual(parseHosts({ CLOUDY_CLOUD_HOSTS: /^CLOUDY_CLOUD_HOSTS=(.*)$/m.exec(readFileSync(cfg, 'utf8'))[1] }).map((x) => x.name), ['mac']);
  assert.equal(readState(h.env).clients.length, n + 1);
});

test('an offline host does not block a machine that another host listed', async () => {
  const a = await host('a'), b = await host('b'), all = combine([client([a.entry, b.entry])]), s = await client([a.entry]).create({ labels: { owner: 'o' } });
  await b.close();
  const errors = [], rows = await all.list({}, { onError: (e) => errors.push(e) });
  Object.defineProperties(rows, { providerErrors: { value: errors }, providerNames: { value: ['host'] } });
  assertProviderListed(rows, undefined, 'x', s.id);
  assertProviderListed(rows, 'host', 'x', `host:${s.id}`);
  assert.throws(() => assertProviderListed(rows, undefined, 'x', 'a-name'), (e) => e.code === 'provider_list_incomplete');
  assert.throws(() => assertProviderListed(rows, undefined, 'stop --all'));
  assert.equal((await all.connect(s.id)).id, s.id);
  await assert.rejects(all.list({}));
  assert.equal(await reap({ owner: 'o', provider: all }), 1);
  assert.equal(a.boxes.size, 0);
});

test('a host that accepts a command but never answers is retried, not waited for', async () => {
  const h = await host(), s0 = await client([h.entry]).create({});
  const mute = tcpServer((s) => { s.on('error', () => {}); s.resume(); });
  await new Promise((r) => mute.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => mute.close(r)));
  const link = await relay(h.port), s = await client([{ ...h.entry, port: link.port }], {}, { silenceMs: 60, reconnectMs: 100 }).connect(s0.id);
  link.to(mute.address().port);
  await assert.rejects(s.commands.run('echo'), (e) => e.code === 'transient');
});

test('abort stops the command on the host', async () => {
  const h = await host(), s = await client([h.entry]).create({}), ac = new AbortController();
  setTimeout(() => ac.abort(), 60);
  await assert.rejects(s.commands.run('hang', { signal: ac.signal }), (e) => e.name === 'AbortError');
  for (let i = 0; i < 50 && !h.runs.includes('stopped'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(h.runs, ['hang', 'stopped']);
});

test('forwardPort reaches a server through the host', async () => {
  const app = http.createServer((q, r) => r.end('hello'));
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { app.close(r); app.closeAllConnections(); }));
  const free = await new Promise((r) => { const t = tcpServer().listen(0, '127.0.0.1', () => { const { port } = t.address(); t.close(() => r(port)); }); });
  const p = client([shared.entry]), s = await p.create({}), ac = new AbortController();
  const done = p.forwardPort(s.id, `${free}:${app.address().port}`, { signal: ac.signal });
  let body;
  for (let i = 0; i < 50 && !body; i++) body = await fetch(`http://127.0.0.1:${free}/`).then((r) => r.text(), () => new Promise((r) => setTimeout(r, 40)));
  assert.equal(body, 'hello');
  ac.abort();
  assert.equal(await done, 0);
  await s.kill();
});

test('host add registers, tests, puts hosts first and keeps the other provider; rm undoes it', async () => {
  const h = await host('x', 2), cfg = join(mkdtempSync(join(dir, 'c-')), 'env');
  writeFileSync(cfg, 'INSTABOX_API_KEY=ibk_test\nCUSTOM=kept\n');
  const out = [], err = [], ctx = { env: { CLOUDY_CLOUD_CONFIG: cfg }, out: (s) => out.push(s), err: (s) => err.push(s), tty: false };
  assert.equal(await main(['add', 'studio', newCode(h.env, '127.0.0.1', h.port)], ctx), 0, err.join('\n'));
  let saved = readFileSync(cfg, 'utf8');
  assert.match(saved, /^CLOUDY_CLOUD_PROVIDERS=host,instabox$/m);
  assert.match(saved, /^CUSTOM=kept$/m);
  const [{ key }] = parseHosts({ CLOUDY_CLOUD_HOSTS: /^CLOUDY_CLOUD_HOSTS=(.*)$/m.exec(saved)[1] });
  assert.ok(!out.join('\n').includes(key));
  assert.match(out.join('\n'), /cloudycloud host keys/);
  assert.equal(h.boxes.size, 0, 'the test sandbox is deleted');
  assert.equal(await main(['list'], ctx), 0);
  assert.match(out.at(-1), /studio {2}online {2}0 of 2/);
  assert.equal(await main(['rm', 'studio'], ctx), 0);
  saved = readFileSync(cfg, 'utf8');
  assert.doesNotMatch(saved, /CLOUDY_CLOUD_HOSTS|=.*host/);
  assert.equal(readState(h.env).clients.length, 1, 'only the fixture is left');
  assert.equal(await main(['add', 'studio', readCodeFor('8.8.8.8')], ctx), 1);
  assert.match(err.at(-1), /not a registration code/);
});
const readCodeFor = (ip) => { const env = { CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(dir, 'r-')), 'env') }; return newCode(env, ip, 7717); };

test('only a tunnel interface in 100.64.0.0/10 counts as Tailscale', () => {
  const v4 = (address) => [{ family: 'IPv4', address }];
  assert.equal(tailscaleAddress({ en0: v4('100.71.1.2'), utun3: v4('10.0.0.2') }), undefined);
  assert.equal(tailscaleAddress({ utun4: v4('100.71.1.2') }), '100.71.1.2');
  assert.equal(tailscaleAddress({ utun4: v4('100.128.1.2') }), undefined);
});
