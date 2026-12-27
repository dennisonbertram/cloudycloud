import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractSuite } from './provider-contract.mjs';
import { createProvider } from '../src/providers/modal.mjs';
import { classifyCreateFailure } from '../src/create-routing.mjs';
import { installId } from '../src/config.mjs';

const KEY = 'ak-TESTID0000000000:as-TESTSECRET000000';
const [TOKEN_ID, TOKEN_SECRET] = KEY.split(':');
const GH = 'ghp_modal_test_secret';
const OAT = 'sk-ant-oat01-modaltest';
const grpc = (code, details) => Object.assign(new Error(`/modal.client.ModalClient/X ${details}`), { name: 'ClientError', code, details });
const named = (name, message) => Object.assign(new Error(message), { name });

// A fake of the parts of modal@0.12.1 the adapter uses, with the SDK's signatures.
function fakeModal() {
  const z = {
    boxes: new Map(), log: [], creates: [], clients: [], command: { out: '', err: '', code: 0 },
    createError: null, createLands: true, buildError: null, stopOnTerminate: true, mode: '600 worker', appExists: false,
  };
  let n = 0;
  const bytes = (s) => new TextEncoder().encode(s);

  // A piped output stream in binary mode: async iterable, with seek().
  const stream = (chunks, dropAfter) => {
    let offset = 0;
    return {
      seek: (o) => { offset = o; },
      readText: async () => chunks.join(''),
      async *[Symbol.asyncIterator]() {
        const all = Buffer.concat(chunks.map((c) => Buffer.from(c)));
        let sent = 0;
        for (const c of chunks) {
          const b = bytes(c);
          if (sent + b.length > offset) yield b.subarray(Math.max(0, offset - sent));
          sent += b.length;
          if (dropAfter !== undefined && sent >= dropAfter && sent < all.length) throw grpc(14, 'connection reset');
        }
      },
    };
  };
  const proc = ({ out = '', err = '', code = 0, hang, dropAfter } = {}, processId = `p${++n}`) => ({
    processId,
    stdout: stream([out].flat(), dropAfter),
    stderr: stream([err].flat()),
    wait: async () => { if (hang) await hang; return code; },
  });

  const box = (id, tags, params) => {
    const b = { id, tags, params, state: 'ready', files: new Map(), execs: [], procs: new Map(), kills: 0, terminations: 0, release: null };
    b.api = {
      sandboxId: id,
      getTags: async () => ({ ...b.tags }),
      status: async () => ({ state: z.statusState ?? b.state, ...(b.state === 'terminated' && { terminationReason: 'user_terminated' }) }),
      terminate: async () => { b.terminations++; if (z.stopOnTerminate) b.state = 'terminated'; },
      createConnectToken: async ({ port }) => ({ url: `https://${id}-${port}.modal.run`, token: 'connect-token-secret' }),
      filesystem: {
        writeBytes: async (data, path) => { if (z.fileError) throw z.fileError; z.log.push(`write ${path}`); b.files.set(path, Buffer.from(data).toString()); },
        readBytes: async (path) => { if (z.fileError) throw z.fileError; if (!b.files.has(path)) throw named('SandboxFilesystemNotFoundError', `no such file ${path}`); return bytes(b.files.get(path)); },
      },
      exec: async (argv, params) => {
        b.execs.push({ argv, params });
        z.log.push(`exec ${argv.join(' ')}`);
        if (argv.includes('setsid')) {
          if (z.execError) throw z.execError;
          let hang;
          if (z.command.hang) hang = new Promise((r) => { b.release = r; });
          const p = proc({ ...z.command, hang });
          // A second attach to the same process reads the same output without dropping.
          b.procs.set(p.processId, () => proc({ ...z.command, hang, dropAfter: undefined }, p.processId));
          return p;
        }
        if (argv[0] === 'bash' && argv[2].includes('kill -KILL')) { b.kills++; b.release?.(); return proc(); }
        if (argv[0] === 'id' && z.firstError) throw z.firstError;
        if (argv[0] === 'stat') return proc({ out: `${z.mode}\n` });
        return proc();
      },
      processes: { get: async (pid) => { if (z.getError) throw z.getError; return b.procs.get(pid)(); } },
    };
    z.boxes.set(id, b);
    return b;
  };

  class OutboundRoute {
    constructor(type, params = {}) { Object.assign(this, { type, ...params }); }
    static https(p) { return new OutboundRoute('https', p); }
    static tls(p) { return new OutboundRoute('tls', p); }
    static any() { return new OutboundRoute('any'); }
    block() { return new OutboundRoute('block'); }
  }
  class OutboundPolicy { constructor(p) { Object.assign(this, p); } }
  class ModalClient {
    constructor(params) {
      z.clients.push(params);
      z.client = this;
      this.profile = { environment: 'from-modal-toml', serverUrl: z.serverUrl ?? 'https://api.modal.com:443,https://api.modal2.com:443', sandboxV2: z.sandboxV2 ?? true };
      const running = () => [...z.boxes.values()].filter((b) => b.state !== 'terminated');
      this.apps = {
        fromName: async (name, p) => {
          if (p?.createIfMissing) z.appExists = true;
          if (z.appError) throw z.appError;
          if (!z.appExists) throw named('NotFoundError', `App '${name}' not found`);
          return { appId: 'ap-1' };
        },
      };
      this.images = { fromRegistry: (tag) => ({ dockerfileCommands: (commands) => ({ tag, commands, build: async () => { z.onBuild?.(); if (z.buildError) throw z.buildError; } }) }) };
      this.secrets = { fromObject: async (values) => ({ values }) };
      this.sandboxes = {
        create: async (app, image, p) => {
          z.creates.push({ app, image, params: p });
          z.log.push('create');
          const id = `sb-${z.creates.length}`;
          if (z.createLands) box(id, { ...p.tags }, p);
          z.onCreate?.();
          if (z.createError) throw z.createError;
          return z.boxes.get(id).api;
        },
        fromId: async (id) => z.boxes.get(id)?.api ?? { sandboxId: id, getTags: async () => { throw grpc(5, 'no such sandbox'); } },
        fromName: async (appName, name) => {
          const b = running().find((x) => x.params.name === name);
          if (!b) throw named('NotFoundError', 'no running sandbox of that name');
          return b.api;
        },
        list: async function* ({ tags }) {
          z.listTags = tags;
          if (z.repeatPage) for (;;) yield [...z.boxes.values()][0].api;
          yield* (z.ignoreFilter ? running() : running().filter((b) => Object.entries(tags).every(([k, v]) => b.tags[k] === v))).map((b) => b.api);
        },
      };
    }
  }
  return { z, box, sdk: { ModalClient, OutboundPolicy, OutboundRoute } };
}

let files = 0;
function provider({ fake = fakeModal(), env: extra = {}, consent = true, proxy = false, deps = {} } = {}) {
  const config = join(tmpdir(), `modal-${++files}.env`);
  writeFileSync(config, '');
  const env = { MODAL_API_KEY: KEY, GH_TOKEN: GH, CLOUDY_CLOUD_CONFIG: config, CLOUDY_CLOUD_INSTALL_ID: '0123456789abcdef', ...extra };
  const baseEnv = { ...(consent && { CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX: 'yes' }), ...(proxy && { CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY: 'yes' }) };
  let clock = 1_000_000;
  const p = createProvider(env, { sdk: fake.sdk, nodeVersion: '22.1.0', baseEnv, now: () => clock, sleep: async (ms) => { clock += ms; }, ...deps });
  return { p, fake, env, baseEnv, tick: (ms) => { clock += ms; } };
}
const make = (p, extra = {}) => p.create({ labels: { purpose: 'cloudy-cloud', owner: 'o1', agent: 'a1' }, envs: {}, ttlSeconds: 3600, ...extra });
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true; };

contractSuite('modal', ({ withKey }) => provider({ env: withKey ? {} : { MODAL_API_KEY: '' } }).p);

test('the token: missing, malformed, and never printed in either half', async () => {
  for (const bad of ['', 'ak-only', 'ak-only:', ':as-only']) {
    await assert.rejects(provider({ env: { MODAL_API_KEY: bad }, deps: { importSdk: () => assert.fail('the SDK must not load') } }).p.list(), code('no_key'));
  }
  const { p, fake } = provider();
  fake.z.appError = grpc(13, `boom ${TOKEN_SECRET} ${TOKEN_ID}`);
  await assert.rejects(make(p), (e) => !e.message.includes(TOKEN_SECRET) && !e.message.includes(TOKEN_ID) && e.code === 'provider_unreachable');
  assert.equal(fake.z.clients[0].tokenId, TOKEN_ID);
  assert.equal(fake.z.clients[0].tokenSecret, TOKEN_SECRET);
  assert.equal(fake.z.clients[0].maxThrottleWaitSecs, 30);
});

test('old Node, a missing package and a redirected server are refused before any call', async () => {
  await assert.rejects(provider({ deps: { nodeVersion: '20.18.0' } }).p.list(), (e) => e.code === 'provider_unreachable' && e.message.includes('This is Node 20.18.0'));
  const gone = async () => { throw Object.assign(new Error("Cannot find package 'modal'"), { code: 'ERR_MODULE_NOT_FOUND' }); };
  await assert.rejects(provider({ deps: { importSdk: gone } }).p.list(), (e) => e.code === 'provider_unreachable' && e.message.includes('npm install -g modal@0.12.1'));
  for (const change of [{ serverUrl: 'https://evil.example' }, { sandboxV2: false }]) {
    const { p, fake } = provider();
    Object.assign(fake.z, change);
    await assert.rejects(make(p), code('provider_unreachable'));
    assert.equal(fake.z.appExists, false);
  }
});

test('create sends its name, tags, size and deadline, and no key', async () => {
  const { p, fake, env } = provider();
  const s = await make(p, { envs: { CLAUDE_CODE_OAUTH_TOKEN: OAT }, labels: { purpose: 'cloudy-cloud', owner: 'o1', agent: 'a1', description: 'd'.repeat(600) } });
  const { params, image } = fake.z.creates[0];
  assert.match(params.name, /^cc-01234567-[0-9a-f]{16}$/);
  assert.equal(params.timeoutMs, 3_600_000);
  assert.equal(s.deleteAt, 1_000_000 + 3_600_000);
  assert.equal(params.tags.deleteAt, String(s.deleteAt));
  assert.equal(params.tags.install, installId(env));
  assert.ok(Object.keys(params.tags).length <= 10);
  assert.ok(Object.entries(params.tags).reduce((t, [k, v]) => t + k.length + v.length, 0) <= 512);
  assert.deepEqual([params.cpu, params.cpuLimit, params.memoryMiB, params.memoryLimitMiB], [0.5, 4, 2048, 8192]);
  for (const secret of [GH, OAT, TOKEN_SECRET]) assert.ok(!JSON.stringify([params, image]).includes(secret));
  const box = fake.z.boxes.get(s.id);
  assert.ok(box.files.get('/home/worker/.cloudy-cloud-env').includes(`CLAUDE_CODE_OAUTH_TOKEN='${OAT}'`));
  assert.ok(!fake.z.log.some((l) => l.includes(GH) && l.startsWith('exec')));
});

test('list checks labels here again, and another installation is never touched', async () => {
  const { p, fake } = provider();
  const mine = await make(p);
  const foreign = fake.box('sb-foreign', { purpose: 'cloudy-cloud', install: 'ffffffffffffffff', owner: 'o1' }, {});
  const other = await make(p, { labels: { purpose: 'cloudy-cloud', owner: 'o2' } });
  fake.z.ignoreFilter = true;
  assert.deepEqual((await p.list({ owner: 'o1' })).map((r) => r.id), [mine.id]);
  assert.deepEqual((await p.list({})).map((r) => r.id).sort(), [mine.id, other.id].sort());
  await assert.rejects(p.connect('sb-foreign'), code('not_found'));
  await assert.rejects(p.delete('sb-foreign'), code('not_found'));
  await assert.rejects(p.publishPort('sb-foreign', 8080), code('not_found'));
  assert.equal(foreign.terminations, 0);
});

test('a lost create answer is recovered by its own name, and only one create is sent', async () => {
  const { p, fake } = provider();
  fake.z.createError = grpc(14, 'connection reset');
  const s = await make(p);
  assert.equal(s.id, 'sb-1');
  assert.equal(fake.z.creates.length, 1);
});

test('a lost create names the sandbox, and delete takes that name', async () => {
  const { p, fake } = provider();
  fake.z.createError = grpc(14, 'lost');
  fake.z.createLands = false;
  const e = await make(p).catch((x) => x);
  assert.match(String(e.machineId), /^cc-/);
  fake.z.boxes.set('sb-late', { params: { name: e.machineId }, state: 'ready', api: { sandboxId: 'sb-late', getTags: async () => ({ purpose: 'cloudy-cloud', install: fake.z.creates[0].params.tags.install }), terminate: async () => { fake.z.boxes.get('sb-late').state = 'terminated'; }, status: async () => ({ state: fake.z.boxes.get('sb-late').state }) } });
  await p.delete(e.machineId);
  assert.equal(fake.z.boxes.get('sb-late').state, 'terminated');
});

test('a lost create with nothing found is transient; a server refusal keeps its code', async () => {
  for (const [error, want] of [
    [grpc(14, 'connection reset'), 'transient'],
    [grpc(8, 'sandbox concurrency limit reached'), 'quota_exceeded'],
    [grpc(8, 'rate limit exceeded'), 'rate_limited'],
    [grpc(9, 'workspace spend limit'), 'quota_exceeded'],
    [grpc(3, 'bad tag'), 'invalid_request'],
    [grpc(7, 'no access'), 'no_key'],
    [grpc(16, 'bad token'), 'no_key'],
  ]) {
    const { p, fake } = provider();
    Object.assign(fake.z, { createError: error, createLands: false });
    await assert.rejects(make(p), (e) => {
      assert.equal(e.code, want, e.message);
      assert.match(e.message, /Next step:/);
      assert.equal(classifyCreateFailure(e), want === 'transient' ? 'reconcile' : want === 'invalid_request' ? undefined : 'next');
      return true;
    });
    assert.equal(fake.z.creates.length, 1);
  }
  const { p, fake } = provider();
  fake.z.buildError = named('Error', `Image build for im-1 failed with the exception:\n${GH}`);
  await assert.rejects(make(p), (e) => e.code === 'provision_failed' && !e.message.includes(GH));
  assert.equal(fake.z.creates.length, 0);
});

test('a refusal that follows a lost first try still finds the sandbox', async () => {
  // The SDK repeats a lost create itself, and the repeat can be refused although the first try started a sandbox.
  const { p, fake } = provider();
  fake.z.createError = grpc(8, 'sandbox concurrency limit reached');
  assert.equal((await make(p)).id, 'sb-1');
  assert.equal(fake.z.creates.length, 1);
});

test('the image build does not move the deadline, and a revoked proxy setting stops the create', async () => {
  const slow = provider();
  slow.fake.z.onBuild = () => slow.tick(600_000);
  const s = await make(slow.p);
  assert.equal(slow.fake.z.creates[0].params.timeoutMs, 3_000_000);
  assert.equal(s.deleteAt, 1_000_000 + 3_600_000);

  const off = provider({ proxy: true });
  off.fake.z.onBuild = () => { delete off.baseEnv.CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY; };
  await assert.rejects(make(off.p), (e) => e.credentialRefusal === true);
  assert.equal(off.fake.z.creates.length, 0);
});

test('a sandbox that never became ready is deleted and marked cleaned, so the core may use the next provider', async () => {
  const { p, fake } = provider();
  fake.z.firstError = grpc(14, 'no answer');
  await assert.rejects(make(p), (e) => e.code === 'machine_not_ready' && e.cleaned === true && classifyCreateFailure(e) === 'next');
  assert.equal(fake.z.boxes.get('sb-1').state, 'terminated');
});

test('the environment comes from Cloudy Cloud, not from ~/.modal.toml', async () => {
  const { p, fake } = provider();
  await p.list();
  assert.equal(fake.z.client.profile.environment, undefined);
  const named = provider({ env: { MODAL_ENVIRONMENT: 'dev' } });
  await named.p.list();
  assert.equal(named.fake.z.client.profile.environment, 'dev');
});

test('a list page that repeats fails the list', { timeout: 5000 }, async () => {
  const { p, fake } = provider();
  await make(p);
  fake.z.repeatPage = true;
  await assert.rejects(p.list(), code('transient'));
});

test('a lost connection is never read as a sandbox that is gone', async () => {
  // The SDK turns UNAVAILABLE in a file call into this NotFoundError.
  const unavailable = named('NotFoundError', 'The Sandbox is unavailable. This Sandbox may have already shut down.');
  const { p, fake } = provider();
  const s = await make(p);
  fake.z.fileError = unavailable;
  await assert.rejects(s.files.read('/x'), code('transient'));
  await assert.rejects(s.files.write('/x', 'y'), code('transient'));
  fake.z.command = { out: ['a', 'b'], dropAfter: 1 };
  fake.z.getError = named('NotFoundError', 'Container process not found in this Sandbox or has expired');
  await assert.rejects(s.commands.run('x'), code('transient'));
  fake.z.statusState = 'terminated';
  await assert.rejects(s.files.read('/x'), code('not_found'));
  await assert.rejects(s.commands.run('x'), code('not_found'));
});

test('a command without a time limit ends when its sandbox has ended', { timeout: 5000 }, async () => {
  const { p, fake } = provider({ deps: { watchMs: 5 } });
  const s = await make(p);
  fake.z.command = { out: 'half', hang: true };
  fake.z.statusState = 'terminated';
  await assert.rejects(s.commands.run('sleep 100'), (e) => e.code === 'not_found' && e.stdout === 'half');
});

test('an abort while a command starts returns at once and still kills it', { timeout: 5000 }, async () => {
  const { p, fake } = provider();
  const s = await make(p);
  const box = fake.z.boxes.get(s.id);
  const exec = box.api.exec;
  let land;
  box.api.exec = async (argv, o) => { if (argv.includes('setsid')) await new Promise((r) => { land = r; }); return exec(argv, o); };
  const ac = new AbortController();
  const running = s.commands.run('git push', { signal: ac.signal });
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(running, (e) => e.name === 'AbortError');
  const before = box.kills;
  land();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(before >= 1 && box.kills > before);
});

test('failed setup deletes the sandbox; an unconfirmed delete says so', async () => {
  for (const stops of [true, false]) {
    const { p, fake } = provider();
    Object.assign(fake.z, { mode: '644 worker', stopOnTerminate: stops });
    await assert.rejects(make(p), (e) => {
      if (stops) return e.code === 'provision_failed' && e.cleaned === true;
      return e.code === 'cleanup_unconfirmed' && e.allocated === true && e.machineId === 'sb-1';
    });
    assert.equal(fake.z.boxes.get('sb-1').terminations, 1);
    assert.ok(!fake.z.log.includes('write /home/worker/.cloudy-cloud-env'), 'no value written to a loose file');
  }
});

test('delete succeeds only once Modal reports the sandbox finished', async () => {
  const { p, fake } = provider();
  const s = await make(p);
  fake.z.stopOnTerminate = false;
  await assert.rejects(p.delete(s.id), code('transient'));
  fake.z.stopOnTerminate = true;
  await p.delete(s.id);
  await p.delete(s.id);
  await assert.rejects(p.connect(s.id), code('not_found'));
});

test('an abort during create deletes the sandbox when the create returns', async () => {
  const { p, fake } = provider();
  const ac = new AbortController();
  fake.z.onCreate = () => ac.abort();
  await assert.rejects(make(p, { signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.equal(fake.z.boxes.get('sb-1').state, 'terminated');
});

test('no consent means no call; consent revoked after the create writes nothing', async () => {
  const none = provider({ consent: false });
  await assert.rejects(make(none.p), /CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX=yes/);
  assert.equal(none.fake.z.clients.length, 0);

  const later = provider();
  later.fake.z.onCreate = () => { delete later.baseEnv.CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX; };
  await assert.rejects(make(later.p), code('no_key'));
  assert.equal(later.fake.z.boxes.get('sb-1').state, 'terminated');
  assert.ok(!later.fake.z.log.includes('write /home/worker/.cloudy-cloud-env'));

  await assert.rejects(provider().p.attachSecrets('sb-1', { secrets: [] }), code('machine_not_ready'));
});

test('keys at the proxy: placeholders on the machine, a route per key host, and an allow list that ends in a block', async () => {
  const { p, fake } = provider({ proxy: true, consent: false, env: { CLAUDE_CODE_OAUTH_TOKEN: OAT } });
  const inject = { rules: p.secretRules({ secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] }) };
  assert.ok(!JSON.stringify(inject).includes(OAT));
  const s = await make(p, { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'], inject, egress: { allow: ['github.com', 'pypi.org'] } });
  const box = fake.z.boxes.get(s.id);
  const onMachine = JSON.stringify([box.params.tags, [...box.files], box.execs]);
  assert.ok(!onMachine.includes(OAT) && !onMachine.includes(GH));
  const { routes, allowTlsDecryption } = box.params.outboundPolicy;
  assert.equal(allowTlsDecryption, true);
  assert.deepEqual(routes.map((r) => [r.type, r.domains]), [['https', ['github.com']], ['https', ['api.github.com']], ['https', ['api.anthropic.com']], ['tls', ['pypi.org']], ['block', undefined]]);
  const [{ secret, headers }] = routes[2].headerReplacements;
  assert.equal(secret.values[headers.Authorization.slice(1)], `Bearer ${OAT}`);
  assert.throws(() => p.secretRules({ profile: { auth: 'chatgpt', name: 'x' } }), (e) => e.credentialRefusal === true);
  await assert.rejects(make(p, { envs: { SNEAK: GH } }), (e) => e.credentialRefusal === true);
});

test('an allow list without the proxy blocks everything else and decrypts nothing', async () => {
  const { p, fake } = provider();
  await make(p, { egress: { allow: ['example.com'] } });
  const policy = fake.z.creates[0].params.outboundPolicy;
  assert.equal(policy.allowTlsDecryption, false);
  assert.deepEqual(policy.routes.map((r) => r.type), ['tls', 'block']);
  await assert.rejects(make(p, { egress: { allow: ['10.0.0.1'] } }), /invalid egress host/);
});

test('commands run as worker; a non-zero exit carries the output, scrubbed', async () => {
  const { p, fake } = provider();
  const s = await make(p);
  fake.z.command = { out: 'ok\n', err: '', code: 0 };
  assert.deepEqual(await s.commands.run('echo ok', { cwd: '/tmp' }), { stdout: 'ok\n', stderr: '', exitCode: 0 });
  const { argv, params } = fake.z.boxes.get(s.id).execs.at(-1);
  assert.deepEqual(argv.slice(0, 4), ['runuser', '-u', 'worker', '--']);
  assert.equal(params.workdir, '/tmp');
  assert.match(argv.at(-1), /<\/dev\/null/);
  fake.z.command = { out: 'half', err: `bad ${GH}`, code: 3 };
  await assert.rejects(s.commands.run('false'), (e) => e.exitCode === 3 && e.stdout === 'half' && !e.stderr.includes(GH) && !e.message.includes(GH));
  fake.z.command = { code: 124 };
  await assert.rejects(s.commands.run('sleep 9', { timeoutMs: 1000 }), code('timeout'));
});

test('a dropped connection re-reads the same process: whole output, no repeats, one start', async () => {
  const { p, fake } = provider();
  const s = await make(p);
  fake.z.command = { out: ['one é\n', 'two\n', 'three\n'], code: 0, dropAfter: 7 };
  let seen = '';
  const r = await s.commands.run('long', { onStdout: (t) => { seen += t; } });
  assert.equal(r.stdout, 'one é\ntwo\nthree\n');
  assert.equal(seen, r.stdout);
  assert.equal(fake.z.boxes.get(s.id).execs.filter((e) => e.argv.includes('setsid')).length, 1);
});

test('a command start is never repeated', async () => {
  const { p, fake } = provider();
  const s = await make(p);
  fake.z.execError = grpc(14, 'lost');
  await assert.rejects(s.commands.run('git push'), code('transient'));
  const box = fake.z.boxes.get(s.id);
  assert.equal(box.execs.filter((e) => e.argv.includes('setsid')).length, 1);
  assert.equal(box.kills, 1); // it may be running although its start was not confirmed
});

test('abort kills the process group; a long command goes through a script file', async () => {
  const { p, fake } = provider();
  const s = await make(p);
  const box = fake.z.boxes.get(s.id);
  fake.z.command = { hang: true };
  const ac = new AbortController();
  const running = s.commands.run('sleep 100', { signal: ac.signal });
  setImmediate(() => ac.abort());
  await assert.rejects(running, (e) => e.name === 'AbortError');
  assert.equal(box.kills, 1);
  fake.z.command = {};
  const long = `echo ${'x'.repeat(70_000)}`;
  await s.commands.run(long);
  assert.ok(box.execs.at(-1).argv.join(' ').length < 60_000);
  assert.ok([...box.files.values()].includes(long));
});

test('files, and a share link whose token is the only key to it', async () => {
  const { p } = provider();
  const s = await make(p);
  await s.files.write('/home/worker/a/b.txt', 'hi');
  assert.equal((await s.files.read('/home/worker/a/b.txt')).toString(), 'hi');
  await assert.rejects(s.files.read('/nope'), code('not_found'));
  const { url } = await p.publishPort(s.id, 3000);
  assert.equal(url, `https://${s.id}-3000.modal.run/?_modal_connect_token=connect-token-secret`);
  await assert.rejects(p.publishPort(s.id, '70000'), /port must be/);
  await assert.rejects(p.unpublishPort(s.id, 3000), /cannot be revoked/);
});

// No network: the real package's constructor and policy classes only check what they are given.
test('modal@0.12.1 accepts the client settings and the policy the adapter builds', async (t) => {
  const sdk = await import('modal').catch(() => null);
  if (!sdk || Number(process.versions.node.split('.')[0]) < 22) return t.skip('needs the modal package and Node 22');
  const client = new sdk.ModalClient({ tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET, maxThrottleWaitSecs: 30 });
  assert.equal(client.profile.serverUrl, 'https://api.modal.com:443,https://api.modal2.com:443');
  assert.equal(client.profile.sandboxV2, true);
  for (const method of [client.apps.fromName, client.images.fromRegistry, client.secrets.fromObject, client.sandboxes.create, client.sandboxes.fromId, client.sandboxes.fromName, client.sandboxes.list]) assert.equal(typeof method, 'function');
  assert.equal(typeof client.images.fromRegistry('node:22-bookworm-slim').dockerfileCommands(['RUN true']).build, 'function');
  const secret = await client.secrets.fromObject({ CC_H0: 'v' });
  new sdk.OutboundPolicy({
    allowTlsDecryption: true,
    routes: [sdk.OutboundRoute.https({ domains: ['github.com'], headerReplacements: [{ secret, headers: { Authorization: '$CC_H0' } }] }), sdk.OutboundRoute.tls({ domains: ['pypi.org'] }), sdk.OutboundRoute.any().block()],
  })._validate();
});
