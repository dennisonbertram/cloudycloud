import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { savedEnv } from '../src/config.mjs';
import { PROVIDERS, forwardEnv, sandboxNames } from '../src/providers/facts.mjs';
import { loadProviders, providerNames } from '../src/providers/index.mjs';

test('the table and the adapter registry list the same providers in the same order', () => {
  assert.throws(() => providerNames({ CLOUDY_CLOUD_PROVIDER: 'nope' }), { message: `Unknown CLOUDY_CLOUD_PROVIDER "nope". Known: ${sandboxNames().join(', ')}.` });
});

test('the key variable in the table is the one the adapter reads', async () => {
  for (const name of sandboxNames().filter((n) => PROVIDERS[n].keyName)) {
    const [p] = await loadProviders({ CLOUDY_CLOUD_PROVIDER: name }, { baseEnv: {} });
    assert.equal(p.keyName, PROVIDERS[name].keyName, name);
  }
});

test('every row is frozen, names what a missing key is, and the file imports nothing', () => {
  assert.ok(Object.isFrozen(PROVIDERS));
  for (const [name, p] of Object.entries(PROVIDERS)) {
    assert.ok(Object.isFrozen(p) && p.label && ['sandbox', 'own', 'server'].includes(p.kind), name);
    if (p.kind === 'server' || (p.kind === 'sandbox' && name !== 'instabox')) assert.ok(p.about && p.ask.length && /https:\/\//.test(p.ask[0].help) && p.ask.some((a) => a.secret || a.key === 'CLOUDY_CLOUD_GOOGLE_KEY_FILE'), `${name} says how to get its key`);
    for (const a of p.ask ?? []) assert.ok(a.once || [p.keyName, ...(p.settings ?? [])].includes(a.key), `${a.key} is a setting`);
    if (p.needsKey) assert.ok(p.keyName && forwardEnv().includes(p.keyName) && (p.kind === 'sandbox' || p.missing), name);
  }
  assert.doesNotMatch(readFileSync(resolve('src/providers/facts.mjs'), 'utf8'), /^import\b|\bimport\(/m);
});

test('the saved settings file loads every key and setting in the table', () => {
  const names = Object.values(PROVIDERS).flatMap((p) => [p.keyName, ...(p.settings ?? [])]).filter(Boolean);
  const file = join(mkdtempSync(join(tmpdir(), 'cc-facts-')), 'env');
  writeFileSync(file, names.map((n) => `${n}=x\n`).join(''));
  const saved = savedEnv({ CLOUDY_CLOUD_CONFIG: file });
  for (const name of names) assert.equal(saved[name], 'x', name);
});

test('facts-cli prints the key, what to call it, and what to forward', () => {
  const cli = (name) => execFileSync(process.execPath, [resolve('src/providers/facts-cli.mjs'), name], { encoding: 'utf8' }).split('\n');
  assert.deepEqual(cli('e2b').slice(0, 2), ['E2B_API_KEY', 'E2B API key']);
  assert.deepEqual(cli('host').slice(0, 2), ['CLOUDY_CLOUD_HOSTS', 'registered host (cloudycloud host add)']);
  assert.deepEqual(cli('constructor').slice(0, 2), ['', '']);
  assert.equal(cli('boat')[2], forwardEnv().join(' '));
});
