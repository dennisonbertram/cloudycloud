import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prepare } from '../src/provider-setup.mjs';
import { testProvider } from '../src/provider-test.mjs';
import { main } from '../src/providers-cli.mjs';

const KEYS = ['ibk_SECRETinstabox', 'boat_SECRETboat', 'e2b_SECRETe2b', 'ghp_SECRETgithub'];
const [IBK, BOAT, E2B, GH] = KEYS;
const BOATS = `BOAT_API_KEY=${BOAT}\nCLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes\nE2B_API_KEY=${E2B}\nCLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes\nGH_TOKEN=${GH}\n`;

function setup(text, shell = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'providers-'));
  const file = join(dir, 'env');
  if (text !== undefined) writeFileSync(file, text, { mode: 0o644 });
  return { dir, file, env: { HOME: dir, PATH: '', CLOUDY_CLOUD_CONFIG: file, ...shell }, read: () => readFileSync(file, 'utf8') };
}
async function run(t, argv, extra = {}) {
  const out = [], err = [];
  const code = await main(argv, { liveTest: async () => {}, tty: false, env: t.env, out: (s) => out.push(s), err: (s) => err.push(s), ...extra });
  const r = { code, out: out.join('\n'), err: err.join('\n') };
  for (const k of KEYS) assert.ok(!(r.out + r.err).includes(k), 'a key value was printed');
  return r;
}

test('add: the default provider plus one more makes a list of two, private and atomic', async () => {
  // microsandbox keeps keys off its machines, like the default instabox.
  const t = setup(`INSTABOX_API_KEY=${IBK}\nGH_TOKEN=${GH}\n`, { CLOUDY_CLOUD_MSB_BIN: '/opt/msb' });
  const r = await run(t, ['add', 'microsandbox']);
  assert.equal(r.code, 0, r.err);
  assert.match(t.read(), /^CLOUDY_CLOUD_PROVIDERS=instabox,microsandbox$/m);
  assert.equal(statSync(t.file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(t.dir), ['env']);
});

test('add: --first, and the legacy single setting is the starting list', async () => {
  const t = setup(`${BOATS}CLOUDY_CLOUD_PROVIDER=boat\n`);
  const r = await run(t, ['add', 'e2b', '--first'], { load: fakeLoad() });
  assert.equal(r.code, 0, r.err);
  assert.match(t.read(), /^CLOUDY_CLOUD_PROVIDERS=e2b,boat$/m);
});

test('add: a different credential mode is refused and the file is byte-identical', async () => {
  const before = `# mine\r\nINSTABOX_API_KEY=${IBK}\r\n${BOATS}`;
  const t = setup(before);
  const r = await run(t, ['add', 'boat']);
  assert.equal(r.code, 1);
  assert.match(r.err, /boat puts your keys on its machines, but instabox keeps your keys off/);
  assert.match(r.err, /Next step: .*cloudycloud providers add microsandbox/);
  assert.equal(t.read(), before);
});

test('add: names the opt-in setting when the adapter keeps keys off with it', async () => {
  const load = async (name, env) => ({ name, keyName: `${name}_KEY`, caps: { hasProxySecrets: name === 'instabox' || env.CLOUDY_CLOUD_E2B_KEYS_AT_PROXY === 'yes' } });
  const t = setup(`INSTABOX_API_KEY=${IBK}\n`);
  const r = await run(t, ['add', 'e2b'], { load });
  assert.equal(r.code, 1);
  assert.match(r.err, /Next step: add CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes to /);
});

test('add: a missing key is refused with the setup command, and the file is unchanged', async () => {
  const before = `BOAT_API_KEY=${BOAT}\nCLOUDY_CLOUD_PROVIDER=boat\n`;
  const t = setup(before);
  const r = await run(t, ['add', 'e2b']);
  assert.equal(r.code, 3);
  assert.match(r.err, /E2B_API_KEY is not saved/);
  assert.match(r.err, /Tell the user: .*not in this chat.*\nNext step: cloudycloud providers add e2b$/s);
  assert.equal(t.read(), before);
});

test('add: a provider already listed changes nothing and exits 0', async () => {
  const before = `${BOATS}CLOUDY_CLOUD_PROVIDERS=boat,e2b\n`;
  const t = setup(before);
  const r = await run(t, ['add', 'e2b']);
  assert.equal(r.code, 0);
  assert.match(r.out, /already in your provider list/);
  assert.equal(t.read(), before);
});

test('add: an unknown name is refused without echoing it', async () => {
  const t = setup('');
  const r = await run(t, ['add', E2B]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Next step:/);
});

test('rm: refuses the last provider', async () => {
  const before = `INSTABOX_API_KEY=${IBK}\n`;
  const t = setup(before);
  const r = await run(t, ['rm', 'instabox']);
  assert.equal(r.code, 1);
  assert.match(r.err, /only provider[\s\S]*Next step:/);
  assert.equal(t.read(), before);
});

test('rm: keeps the key and saves one provider as the single setting', async () => {
  const t = setup(`${BOATS}CLOUDY_CLOUD_PROVIDERS=boat,e2b\n`);
  const r = await run(t, ['rm', 'boat']);
  assert.equal(r.code, 0, r.err);
  assert.equal(t.read(), `${BOATS}CLOUDY_CLOUD_PROVIDER=e2b\n`);
  assert.match(r.out, /BOAT_API_KEY was not changed/);
});

test('writes keep comments, CRLF, quoting and unknown lines', async () => {
  const head = `# comment = here\r\n\r\nOTHER="quoted value"\r\n`;
  const t = setup(`${head}CLOUDY_CLOUD_PROVIDERS=boat\r\n${BOATS.replaceAll('\n', '\r\n')}`);
  const r = await run(t, ['add', 'e2b'], { load: fakeLoad() });
  assert.equal(r.code, 0, r.err);
  assert.equal(t.read(), `${head}CLOUDY_CLOUD_PROVIDERS=boat,e2b\r\n${BOATS.replaceAll('\n', '\r\n')}`);
});

test('a shell override is pointed out and does not replace the saved list', async () => {
  const t = setup(`${BOATS}CLOUDY_CLOUD_PROVIDER=boat\n`, { CLOUDY_CLOUD_PROVIDERS: 'e2b' });
  const r = await run(t, ['add', 'e2b'], { load: fakeLoad() });
  assert.equal(r.code, 0, r.err);
  assert.match(t.read(), /^CLOUDY_CLOUD_PROVIDERS=boat,e2b$/m);
  assert.match(r.out, /Next step: unset CLOUDY_CLOUD_PROVIDERS/);
});

test('providers: lists order, key, credential mode and problems, as text and JSON', async () => {
  const t = setup(`BOAT_API_KEY=${BOAT}\nCLOUDY_CLOUD_PROVIDERS=boat,e2b\n`);
  const text = await run(t, []);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /1\. boat {2}key present \(BOAT_API_KEY\) {2}puts your keys on its machines/);
  assert.match(text.out, /2\. e2b {2}key missing/);
  assert.match(text.out, /Next step: cloudycloud providers add e2b/);
  const json = JSON.parse((await run(t, ['--json'])).out);
  assert.deepEqual(json.providers.map((p) => [p.name, p.key, p.keysOffMachines]), [['boat', 'present', false], ['e2b', 'missing', false]]);
});

test('the launcher runs providers before the setup check', () => {
  const t = setup('');
  const r = spawnSync(resolve('bin/cloudy-cloud'), ['providers', '--json'], { encoding: 'utf8', env: { ...t.env, PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).providers[0].name, 'instabox');
});

test('install.sh: the list hint keeps a saved list and names the add command', () => {
  const hint = (saved, name) => {
    const t = setup(saved);
    const r = spawnSync('/bin/bash', ['-c', `. "${resolve('install.sh')}"; list_hint "$1"`, '_', name], { encoding: 'utf8', env: { ...t.env, PATH: process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(t.read(), saved);
    return r.stdout;
  };
  assert.match(hint('CLOUDY_CLOUD_PROVIDERS=boat,e2b\n', 'self-hosted'), /providers add self-hosted/);
  assert.equal(hint('CLOUDY_CLOUD_PROVIDERS=boat,e2b\n', 'e2b'), '');
  assert.equal(hint('CLOUDY_CLOUD_PROVIDER=boat\n', 'e2b'), '');
});

// ---- add with a key, and test ----

const fakeLoad = (o = {}) => async (name, env) => ({ name, keyName: `${name.toUpperCase()}_API_KEY`, caps: { hasProxySecrets: !!o.off, hasConsentedSecrets: env[`CLOUDY_CLOUD_${name.toUpperCase()}_TOKEN_ON_BOX`] === 'yes' }, list: async () => { if (o.refuse) throw Object.assign(new Error(`refused ${E2B}`), { code: 'no_key' }); return []; } });
const typed = (...lines) => ({ tty: true, input: () => ({ line: async () => lines.shift() ?? '', close: () => {} }) });
const boatOnly = `BOAT_API_KEY=${BOAT}\nCLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes\nGH_TOKEN=${GH}\nCLOUDY_CLOUD_PROVIDER=boat\n`;

test('add at a terminal: asks for the key, checks it, asks for consent, tests, then joins the list', async () => {
  const t = setup(boatOnly); let tested = 0;
  const r = await run(t, ['add', 'e2b', '--first'], { load: fakeLoad(), ...typed(E2B, 'y'), liveTest: async () => { tested++; assert.doesNotMatch(t.read(), /PROVIDERS=/, 'joins only after the test'); } });
  assert.equal(r.code, 0, r.err); assert.equal(tested, 1);
  assert.match(t.read(), new RegExp(`E2B_API_KEY=${E2B}`)); assert.match(t.read(), /CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes/); assert.match(t.read(), /CLOUDY_CLOUD_PROVIDERS=e2b,boat/);
  assert.match(r.out, /E2B bills you directly[\s\S]*where the agent can read them[\s\S]*Saved the key in/);
});

test('add: a refused key, a refused consent or an empty answer saves nothing', async () => {
  for (const [load, answers, want] of [[fakeLoad({ refuse: true }), [E2B], /refused the key, so it was not saved/], [fakeLoad(), [E2B, 'n'], /nothing was saved/], [fakeLoad(), [''], /No API key was given/], [fakeLoad(), ['two words'], /Nothing was saved/]]) {
    const t = setup(boatOnly), r = await run(t, ['add', 'e2b'], { load, ...typed(...answers), liveTest: async () => assert.fail('no test') });
    assert.equal(r.code, 1); assert.match(r.err, want); assert.match(r.err, /Next step: /); assert.equal(t.read(), boatOnly);
  }
});

test('add: a failed test keeps the key, leaves the list alone, and the next step keeps --first', async () => {
  const t = setup(boatOnly);
  const r = await run(t, ['add', 'e2b', '--first'], { load: fakeLoad(), ...typed(E2B, 'y'), liveTest: async () => { throw Object.assign(new Error('no quota'), { step: 'start', left: 'sbx1' }); } });
  assert.equal(r.code, 1);
  assert.match(r.err, /failed at "start": no quota[\s\S]*machines rm e2b:sbx1[\s\S]*Next step: .*providers add e2b --first/);
  assert.match(t.read(), /E2B_API_KEY=/); assert.match(t.read(), /CLOUDY_CLOUD_PROVIDER=boat/);
});

test('add without a terminal: consent is left to a person', async () => {
  const t = setup(`${boatOnly}E2B_API_KEY=${E2B}\n`), r = await run(t, ['add', 'e2b'], { load: fakeLoad(), liveTest: async () => assert.fail('no test') });
  assert.equal(r.code, 3); assert.match(r.err, /Tell the user: /);
});

test('add again at a terminal replaces the key and keeps the place in the list', async () => {
  const t = setup(`${BOATS}CLOUDY_CLOUD_PROVIDERS=boat,e2b\n`), r = await run(t, ['add', 'e2b'], { load: fakeLoad(), ...typed('e2b_other') });
  assert.equal(r.code, 0, r.err); assert.match(r.out, /Replaced the key/); assert.match(r.out, /stays provider 2/);
  assert.match(t.read(), /E2B_API_KEY=e2b_other/); assert.match(t.read(), /PROVIDERS=boat,e2b/);
});

test('test: reports each step as JSON and does not change the list', async () => {
  const t = setup(`${BOATS}CLOUDY_CLOUD_PROVIDER=boat\n`), r = await run(t, ['test', 'e2b', '--json'], { load: fakeLoad(), liveTest: async (p, on) => { on('start', 5); } });
  assert.equal(r.code, 0, r.err); assert.deepEqual(JSON.parse(r.out), { name: 'e2b', ok: true, steps: [{ step: 'start', ms: 5 }] });
  assert.match(t.read(), /CLOUDY_CLOUD_PROVIDER=boat/);
});

test('the live test uses a sandbox like a job does, and never leaves one behind', async () => {
  const make = (over = {}) => { const boxes = new Set(), files = new Map(); return { boxes, p: {
    create: async () => { boxes.add('s1'); return { id: 's1', home: '/h', commands: { run: async (c) => ({ stdout: c.startsWith('git') ? 'git version 2' : 'cloudy-42\n' }) }, files: { write: async (f, d) => files.set(f, d), read: async (f) => files.get(f) }, kill: async () => { boxes.delete('s1'); }, ...over.box }; },
    list: async () => [...boxes].map((id) => ({ id, status: 'running' })), delete: async (id) => { boxes.delete(id); }, ...over.p } }; };
  const steps = [], ok = make();
  await testProvider(ok.p, (s) => steps.push(s));
  assert.deepEqual(steps, ['start', 'command', 'file', 'git', 'delete']); assert.equal(ok.boxes.size, 0);
  const bad = make({ box: { commands: { run: async () => ({ stdout: '' }) } } });
  await assert.rejects(testProvider(bad.p), (e) => e.step === 'command' && e.left === undefined); assert.equal(bad.boxes.size, 0);
  const stuck = make({ box: { kill: async () => {} }, p: { delete: async () => { throw new Error('no'); } } });
  await assert.rejects(testProvider(stuck.p, undefined, { sleep: async () => {} }), (e) => e.step === 'delete' && e.left === 's1');
});

test('add on a fresh install: the first provider is the only one, whatever Instabox does with keys', async () => {
  const t = setup(''), r = await run(t, ['add', 'e2b'], { load: fakeLoad(), ...typed(E2B, 'y') });
  assert.equal(r.code, 0, r.err); assert.match(t.read(), /^CLOUDY_CLOUD_PROVIDER='?e2b'?$/m);
});

test('add daytona: the permissions of the key decide where your keys go, and a missing one is named before anything is saved', async () => {
  const load = async (name, env) => ({ name, keyName: `${name.toUpperCase()}_API_KEY`, caps: { hasProxySecrets: name === 'instabox' || env.CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY === 'yes' }, list: async () => [] });
  const go = async (permissions, status = 200) => {
    const t = setup(`INSTABOX_API_KEY=${IBK}\nGH_TOKEN=${GH}\n`), before = t.read();
    const fetchFn = async (url, o) => { assert.equal(o.headers.Authorization, 'Bearer dtn_key'); return new Response(JSON.stringify({ permissions }), { status }); };
    return { t, before, r: await run(t, ['add', 'daytona'], { load, ...typed('dtn_key'), prepare: (n, e, d) => prepare(n, e, { ...d, fetchFn }) }) };
  };
  const all = await go(['write:sandboxes', 'delete:sandboxes', 'manage:secrets']);
  assert.equal(all.r.code, 0, all.r.err); assert.match(all.t.read(), /DAYTONA_KEYS_AT_PROXY=yes/); assert.match(all.t.read(), /PROVIDERS=instabox,daytona/);
  for (const [perms, status, want] of [[['write:sandboxes'], 200, /delete:sandboxes/], [[], 401, /refused the key/], [['write:sandboxes', 'delete:sandboxes'], 200, /but instabox keeps your keys off/]]) {
    const x = await go(perms, status);
    assert.equal(x.r.code, 1); assert.match(x.r.err, want); assert.match(x.r.err, /Next step: /); assert.equal(x.t.read(), x.before);
  }
});

test('add a server provider: asks for every value, saves the key without joining the list, and rm deletes it', async () => {
  const t = setup(boatOnly), seen = [], driver = async (name, env) => ({ check: async () => { seen.push(env.PHOENIXNAP_CLIENT_ID, env.PHOENIXNAP_API_KEY); return { account: 'Ada' }; } });
  let r = await run(t, ['add', 'phoenixnap'], { driver, ...typed('id1', 'secret1') });
  assert.equal(r.code, 0, r.err); assert.deepEqual(seen, ['id1', 'secret1']); assert.match(r.out, /Ada[\s\S]*Nothing bills yet[\s\S]*servers types phoenixnap/); assert.doesNotMatch(r.out, /secret1/);
  assert.match(t.read(), /PHOENIXNAP_CLIENT_ID=id1/); assert.match(t.read(), /CLOUDY_CLOUD_PROVIDER=boat/);
  r = await run(t, ['rm', 'phoenixnap']); assert.equal(r.code, 0, r.err); assert.equal(t.read(), boatOnly);
  r = await run(t, ['add', 'phoenixnap'], { driver, ...typed('id1', 'bad'), driver: async () => ({ check: async () => { throw new Error('No.'); } }) });
  assert.equal(r.code, 1); assert.equal(t.read(), boatOnly);
});

test('add modal and add ovh: the parts of one key are asked one by one and saved as one line', async () => {
  const load = async (name) => ({ name, keyName: 'MODAL_API_KEY', caps: { hasConsentedSecrets: true }, list: async () => [] });
  let t = setup('GH_TOKEN=' + GH + '\n'), r = await run(t, ['add', 'modal'], { load, ...typed('ak-1', 'as-2', '') });
  assert.equal(r.code, 0, r.err); assert.match(t.read(), /^MODAL_API_KEY=ak-1:as-2$/m); assert.doesNotMatch(t.read(), /MODAL_ENVIRONMENT/);
  t = setup(boatOnly); r = await run(t, ['add', 'ovh'], { driver: async () => ({ check: async () => ({ account: 'Ada' }) }), ...typed('a', 'b', 'c', '') });
  assert.equal(r.code, 0, r.err); assert.match(t.read(), /^OVH_API_KEY=a:b:c$/m);
  t = setup(boatOnly); r = await run(t, ['add', 'ovh'], { ...typed('a', '', 'c', '') });
  assert.equal(r.code, 1); assert.match(r.err, /application key and application secret and consumer key/); assert.equal(t.read(), boatOnly);
});

test('add: a provider that only the shell names is saved after its test', async () => {
  const t = setup(`${BOATS}`, { CLOUDY_CLOUD_PROVIDER: 'e2b' }), r = await run(t, ['add', 'e2b'], { load: fakeLoad(), ...typed() });
  assert.equal(r.code, 0, r.err); assert.match(t.read(), /^CLOUDY_CLOUD_PROVIDER=e2b$/m);
});

test('add: a replacement that fails its test puts the working key back', async () => {
  const before = `${BOATS}CLOUDY_CLOUD_PROVIDERS=boat,e2b\n`, t = setup(before);
  const r = await run(t, ['add', 'e2b'], { load: fakeLoad(), ...typed('e2b_other'), liveTest: async () => { throw new Error('no quota'); } });
  assert.equal(r.code, 1); assert.match(r.err, /earlier settings are back/); assert.match(t.read(), new RegExp(`E2B_API_KEY=${E2B}`));
});

test('add: a new key that changes how keys are handled does not break the list', async () => {
  const load = async (name, env) => ({ name, keyName: 'DAYTONA_API_KEY', caps: { hasProxySecrets: name === 'instabox' || env.CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY === 'yes', hasConsentedSecrets: true }, list: async () => [] });
  const before = `INSTABOX_API_KEY=${IBK}\nDAYTONA_API_KEY=old\nCLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY=yes\nCLOUDY_CLOUD_PROVIDERS=instabox,daytona\n`, t = setup(before);
  const r = await run(t, ['add', 'daytona'], { load, ...typed('new'), prepare: async () => ({ CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY: 'no' }), liveTest: async () => assert.fail('no test') });
  assert.equal(r.code, 1); assert.equal(t.read(), before);
});

test('add: Cloudflare is refused before anything is deployed when it does not fit the list', async () => {
  const load = async (name) => ({ name, keyName: 'K', caps: { hasProxySecrets: name === 'cloudflare', hasConsentedSecrets: true }, list: async () => [] });
  const r = await run(setup(boatOnly), ['add', 'cloudflare'], { load, ...typed('tok', 'a'.repeat(32)), prepare: async () => assert.fail('deployed') });
  assert.equal(r.code, 1); assert.match(r.err, /Not added/);
});

test('the live test deletes its sandbox when it is cancelled, or when the answer to the creation was lost', async () => {
  const boxes = new Map(), cancel = new AbortController();
  const p = { create: async ({ labels }) => { boxes.set('s1', labels); return { id: 's1', home: '/h', commands: { run: () => { cancel.abort(); return new Promise(() => {}); } }, kill: async () => {} }; }, list: async () => [...boxes].map(([id, labels]) => ({ id, labels, status: 'running' })), delete: async (id) => { boxes.delete(id); } };
  await assert.rejects(testProvider(p, undefined, { signal: cancel.signal }), (e) => e.step === 'command' && !e.left); assert.equal(boxes.size, 0);
  const create = p.create;
  await assert.rejects(testProvider({ ...p, create: async (o) => { await create(o); throw new Error('lost'); } }), (e) => e.step === 'start' && !e.left); assert.equal(boxes.size, 0);
});

test('add vercel: the one project a token reaches is used, and several are named instead of guessed', async () => {
  const load = async (name) => ({ name, keyName: 'VERCEL_SANDBOX_API_KEY', caps: { hasProxySecrets: true }, list: async () => [] });
  const go = async (projects, pick) => {
    const t = setup('GH_TOKEN=' + GH + '\n'), fetchFn = async () => new Response(JSON.stringify({ projects, pagination: {} }), { status: 200 });
    return { t, r: await run(t, ['add', 'vercel'], { load, ...typed('vcp_x', '', pick), prepare: (n, e, d) => prepare(n, e, { ...d, fetchFn }) }) };
  };
  const one = await go([{ id: 'prj_1', name: 'agents' }]);
  assert.equal(one.r.code, 0, one.r.err); assert.match(one.t.read(), /^VERCEL_SANDBOX_PROJECT_ID=prj_1$/m);
  const two = await go([{ id: 'prj_1', name: 'agents' }, { id: 'prj_2', name: 'site' }]);
  assert.equal(two.r.code, 1); assert.match(two.r.err, /site \(prj_2\)/); assert.doesNotMatch(two.t.read(), /VERCEL/);
  const picked = await go([{ id: 'prj_1', name: 'agents' }, { id: 'prj_2', name: 'site' }], 'prj_2');
  assert.equal(picked.r.code, 0, picked.r.err); assert.match(picked.t.read(), /PROJECT_ID=prj_2/);
});

test('add cloudflare: deploys with the token, saves only what the deploy returned, and Enter keeps the Worker', async () => {
  const load = async (name) => ({ name, keyName: 'CLOUDFLARE_SANDBOX_API_KEY', caps: { hasProxySecrets: true }, list: async () => [] });
  const t = setup('GH_TOKEN=' + GH + '\n'), seen = [], account = 'a'.repeat(32);
  const deploy = async (env) => { seen.push(env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID); return { url: 'https://w.x.workers.dev', key: 'workerkey' }; };
  const ctx = (...lines) => ({ load, ...typed(...lines), prepare: (n, e, d) => prepare(n, e, { ...d, deploy }) });
  let r = await run(t, ['add', 'cloudflare'], ctx('cfat_secret', account));
  assert.equal(r.code, 0, r.err); assert.deepEqual(seen, ['cfat_secret', account]);
  assert.match(t.read(), /CLOUDFLARE_SANDBOX_URL=https:\/\/w\.x\.workers\.dev/); assert.doesNotMatch(t.read() + r.out, /cfat_secret|CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);
  r = await run(t, ['add', 'cloudflare'], ctx('', '')); assert.equal(r.code, 0, r.err); assert.equal(seen.length, 2);
  const bad = setup(boatOnly);
  r = await run(bad, ['add', 'cloudflare'], { ...ctx('cfat_secret', account), prepare: async () => { throw Object.assign(new Error('Refused.\nNext step: retry'), { code: 'no_permission' }); } });
  assert.equal(r.code, 1); assert.equal(bad.read(), boatOnly);
});
