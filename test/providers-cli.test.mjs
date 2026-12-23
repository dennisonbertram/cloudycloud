import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  const code = await main(argv, { env: t.env, out: (s) => out.push(s), err: (s) => err.push(s), ...extra });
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
  const r = await run(t, ['add', 'e2b', '--first']);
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
  assert.equal(r.code, 1);
  assert.match(r.err, /E2B_API_KEY is not set/);
  assert.match(r.err, /Next step: run cloudycloud setup --provider e2b\n.*cloudycloud providers add boat --first/);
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
  const r = await run(t, ['add', 'e2b']);
  assert.equal(r.code, 0, r.err);
  assert.equal(t.read(), `${head}CLOUDY_CLOUD_PROVIDERS=boat,e2b\r\n${BOATS.replaceAll('\n', '\r\n')}`);
});

test('a shell override is pointed out and does not replace the saved list', async () => {
  const t = setup(`${BOATS}CLOUDY_CLOUD_PROVIDER=boat\n`, { CLOUDY_CLOUD_PROVIDERS: 'e2b' });
  const r = await run(t, ['add', 'e2b']);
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
  assert.match(text.out, /Next step: cloudycloud setup --provider e2b/);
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
