import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { deploy } from '../src/providers/cloudflare-deploy.mjs';

const TOKEN = 'cfut_token_that_must_never_show';
const ACCOUNT = 'a'.repeat(32);
const URL_ = 'https://cloudycloud-sandbox-0123abcd.acme.workers.dev';
const env = (extra = {}) => {
  const f = join(mkdtempSync(join(tmpdir(), 'cc-cfd-')), 'env');
  writeFileSync(f, '');
  return { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDY_CLOUD_CONFIG: f, CLOUDY_CLOUD_INSTALL_ID: '0123abcd0123abcd', OTHER_API_KEY: 'sk-other-secret', ...extra };
};

// Stands in for `npx wrangler`. outcome(args) returns { code, text }.
function fakeSpawn(outcome = () => ({ code: 0 })) {
  const calls = [];
  const spawn = (file, args, options) => {
    const child = new EventEmitter();
    const call = { file, args, options, stdin: '', files: {} };
    for (const n of readdirSync(options.cwd)) if (statSync(join(options.cwd, n)).isFile()) call.files[n] = readFileSync(join(options.cwd, n), 'utf8');
    calls.push(call);
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(d, _, cb) { call.stdin += d; cb(); } });
    child.stdin.on('finish', () => setImmediate(() => {
      const { code, text = '' } = outcome(args);
      if (args[2] === 'deploy' && code === 0) writeFileSync(options.env.WRANGLER_OUTPUT_FILE_PATH, `{"type":"wrangler-session"}\n${JSON.stringify({ type: 'deploy', targets: [URL_] })}\n`);
      child.stderr.write(text);
      setImmediate(() => child.emit('close', code, null));
    }));
    return child;
  };
  return { spawn, calls };
}

const ok = async () => new Response(JSON.stringify({ ok: true, protocol: 1 }));
const run = (e, deps) => { let clock = 0; return deploy(e, { fetchFn: ok, now: () => clock, sleep: async (ms) => { clock += ms; }, nodeVersion: '22.19.0', ...deps }); };
const caught = (p) => p.then(() => { throw new Error('should reject'); }, (e) => e);

test('deploy: pinned wrangler, token only in the environment, secret only on stdin (TEST-011)', async () => {
  const { spawn, calls } = fakeSpawn();
  const asked = [];
  const r = await run(env(), { spawn, fetchFn: async (url, init) => { asked.push({ url, init }); return asked.length < 3 ? new Response('', { status: 503 }) : ok(); } });
  assert.equal(r.url, URL_);
  assert.match(r.key, /^[0-9a-f]{64}$/);
  assert.deepEqual(calls.map((c) => [c.file, ...c.args]), [
    ['npx', '--yes', 'wrangler@4.177.0', 'deploy', '--config', 'wrangler.jsonc'],
    ['npx', '--yes', 'wrangler@4.177.0', 'secret', 'put', 'SANDBOX_API_KEY', '--config', 'wrangler.jsonc'],
  ]);
  assert.equal(calls[1].stdin, r.key);
  for (const c of calls) {
    assert.ok(!JSON.stringify(c.args).includes(TOKEN) && !JSON.stringify(c.args).includes(r.key));
    assert.ok(!JSON.stringify(c.files).includes(TOKEN) && !JSON.stringify(c.files).includes(r.key));
    assert.equal(c.options.env.CLOUDFLARE_API_TOKEN, TOKEN);
    assert.equal(c.options.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
    assert.equal(c.options.env.OTHER_API_KEY, undefined);
    assert.ok(!c.options.shell);
    assert.equal(existsSync(c.options.cwd), false, 'the temporary folder is gone');
  }
  assert.equal(JSON.parse(calls[0].files['wrangler.jsonc']).name, 'cloudycloud-sandbox-0123abcd');
  assert.deepEqual(Object.keys(calls[0].files).sort(), ['core.js', 'index.js', 'wrangler.jsonc']);
  assert.equal(asked.length, 3);
  assert.equal(asked[0].url, `${URL_}/health`);
  assert.equal(asked[0].init.headers.Authorization, `Bearer ${r.key}`);
});

test('deploy: every deploy makes a new Worker key, so an old one stops working', async () => {
  const { spawn, calls } = fakeSpawn();
  const r = await run(env({ CLOUDFLARE_SANDBOX_API_KEY: 'kept-key-123456' }), { spawn });
  assert.match(r.key, /^[0-9a-f]{64}$/);
  assert.equal(calls[1].stdin, r.key);
});

test('deploy: old Node, a missing token or account spawn nothing', async () => {
  for (const [extra, nodeVersion, code] of [[{}, '20.11.0', 'node_too_old'], [{}, '22.18.9', 'node_too_old'], [{ CLOUDFLARE_API_TOKEN: '' }, '24.0.0', 'no_key'], [{ CLOUDFLARE_ACCOUNT_ID: 'x; rm' }, '24.0.0', 'invalid_request']]) {
    const { spawn, calls } = fakeSpawn();
    const e = await caught(run(env(extra), { spawn, nodeVersion }));
    assert.equal(e.code, code);
    assert.match(e.message, /Nothing was deployed[\s\S]*\nNext step: [^\n]+$/);
    assert.equal(calls.length, 0);
  }
});

test('deploy: known wrangler failures say what happened, that nothing bills, and the next step', async () => {
  for (const [text, code] of [
    ['You can either deploy your worker to one or more routes, or register a workers.dev subdomain here:\nhttps://dash.cloudflare.com/x/workers/onboarding', 'no_subdomain'],
    ['Containers require the Workers Paid plan.', 'no_paid_plan'],
    ['A request to the Cloudflare API failed. Authentication error [code: 10000]', 'no_permission'],
    ['Wrangler requires at least Node.js v22.19.0.', 'node_too_old'],
    ['TypeError: fetch failed (ENOTFOUND api.cloudflare.com)', 'network'],
    [`something odd happened with ${TOKEN}`, 'deploy_failed'],
  ]) {
    const { spawn, calls } = fakeSpawn(() => ({ code: 1, text }));
    const e = await caught(run(env(), { spawn }));
    assert.equal(e.code, code, text);
    assert.match(e.message, /no sandbox is billing/);
    assert.match(e.message, /\nNext step: [^\n]+$/);
    assert.equal(e.message.match(/Next step:/g).length, 1);
    assert.ok(!e.message.includes(TOKEN));
    assert.equal(existsSync(calls[0].options.cwd), false);
  }
});

test('deploy: a Worker that never answers /health is an error without the key or token', async () => {
  const { spawn, calls } = fakeSpawn();
  const e = await caught(run(env({ CLOUDFLARE_SANDBOX_API_KEY: 'kept-key-123456' }), { spawn, fetchFn: async () => { throw new Error(`no route ${TOKEN} kept-key-123456`); } }));
  assert.equal(e.code, 'deploy_failed');
  assert.ok(!e.message.includes(TOKEN) && !e.message.includes('kept-key'));
  assert.match(e.message, /\nNext step: /);
  assert.equal(existsSync(calls[0].options.cwd), false);
});
