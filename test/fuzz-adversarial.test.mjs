import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parseEnvFile, planEnv, readConsent } from '../src/env-bridge.mjs';
import { checkServer, forHarness } from '../src/mcpsync.mjs';
import { codexMcp, codexConfig } from '../src/harness-codex.mjs';
import { egressOk } from '../src/providers/microsandbox.mjs';
import { normalise, redactLine, createLocalStream } from '../src/stream.mjs';
import { paneState } from '../src/pane-state.mjs';
import { createHandler } from '../src/dashboard.mjs';
import { combine } from '../src/providers/index.mjs';
import { createProvider as createSelfHosted } from '../src/providers/self-hosted.mjs';
import { resolveWorkspace } from '../src/run-subagent.mjs';

// Deterministic xorshift32 PRNG for reproducible fuzzing.
function rng(seed = 0x5eed1234) {
  let s = seed >>> 0;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 0x100000000; };
}

test('FUZZ 1: env-bridge blocks case-variant reserved vars, prototype keys, consent reuse, and secret leaks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-env-'));
  try {
    const consentPath = join(dir, 'env-consent.json');
    const secretVal = 'super_secret_val_9876543210';

    // Case-variant npm_config_* (npm reads npm_config_* case-insensitively!)
    const reservedVariants = [
      'PATH', 'HOME', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
      'HTTP_PROXY', 'http_proxy', 'Https_Proxy', 'ALL_PROXY', 'no_proxy',
      'npm_config_script_shell', 'NPM_CONFIG_REGISTRY',
      'Npm_Config_script_shell', 'npm_CONFIG_registry', 'NPM_config_cache',
      'CLOUDY_CLOUD_PROVIDER', 'INSTABOX_API_KEY', 'GIT_SSH_COMMAND',
      'XDG_CONFIG_HOME', 'PYTHONSTARTUP', 'CURL_HOME', 'SSL_CERT_FILE',
    ];
    const text = reservedVariants.map((k) => `${k}=${secretVal}`).join('\n');
    const vars = parseEnvFile(text);
    const plan = await planEnv({ vars, env: {}, origin: 'https://github.com/o/r', consentPath, ask: async () => 'a', proxy: true });
    const leaked = [...plan.literal, ...plan.proxied.map((p) => p.name)];
    assert.deepEqual(leaked, [], `Reserved env vars bypassed deniedName: ${leaked.join(', ')}`);
    assert.ok(!JSON.stringify(plan).includes(secretVal), 'secret value leaked into plan');

    // Consent must not carry across changed values, changed origins, or proxy->literal downgrade.
    const v1 = parseEnvFile(`MY_TOKEN=${secretVal}\nPROXIED_VAR=${secretVal}`);
    const p1 = await planEnv({
      vars: v1,
      env: { CLOUDY_CLOUD_PROXY_SECRETS: 'PROXIED_VAR' },
      origin: 'https://github.com/o/repo1',
      consentPath,
      ask: async () => 'a',
      proxy: true,
    });
    assert.deepEqual(p1.literal, ['MY_TOKEN']);
    assert.deepEqual(p1.proxied, [{ name: 'PROXIED_VAR' }]);

    // Same name, changed value, no terminal (ask: null) -> must NOT be sent.
    const v2 = parseEnvFile('MY_TOKEN=different_secret_value_1234');
    const p2 = await planEnv({ vars: v2, env: {}, origin: 'https://github.com/o/repo1', consentPath, ask: null, proxy: true });
    assert.deepEqual(p2.literal, [], 'changed value reused old consent');

    // Same name + value, different origin -> must NOT be sent.
    const p3 = await planEnv({ vars: parseEnvFile(`MY_TOKEN=${secretVal}`), env: {}, origin: 'https://github.com/o/repo2', consentPath, ask: null, proxy: true });
    assert.deepEqual(p3.literal, [], 'different origin reused old consent');

    // Losing proxy capability must NOT silently convert PROXIED_VAR to literal.
    const p4 = await planEnv({
      vars: parseEnvFile(`PROXIED_VAR=${secretVal}`),
      env: { CLOUDY_CLOUD_PROXY_SECRETS: 'PROXIED_VAR' },
      origin: 'https://github.com/o/repo1',
      consentPath,
      ask: null,
      proxy: false,
    });
    assert.deepEqual(p4.literal, [], 'proxied var silently became literal when proxy=false');
    assert.deepEqual(p4.proxied, []);

    // Prototype-sensitive origin/key names must never pollute Object.prototype or crash.
    for (const weirdOrigin of ['__proto__', 'constructor', 'toString', 'valueOf']) {
      const p = await planEnv({ vars: parseEnvFile('__proto__=abc\nconstructor=def'), env: {}, origin: weirdOrigin, consentPath, ask: null, proxy: true });
      assert.equal(({}).polluted, undefined);
      assert.ok(Array.isArray(p.skipped));
    }
    assert.equal(typeof readConsent(consentPath).origins, 'object');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FUZZ 2: mcpsync rejects private/metadata/loopback hosts and codexConfig resists TOML injection', () => {
  const privateUrls = [
    'https://localhost/mcp',
    'https://foo.localhost/mcp',
    'https://127.0.0.1/mcp',
    'https://127.1/mcp',
    'https://0.0.0.0/mcp',
    'https://0.1.2.3/mcp',
    'https://10.0.0.1/mcp',
    'https://172.16.0.1/mcp',
    'https://192.168.1.1/mcp',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/mcp',
    'https://[::1]/mcp',
    'https://[::ffff:127.0.0.1]/mcp',
    'https://[fe80::1]/mcp',
    'https://[fc00::1]/mcp',
    'https://printer.local/mcp',
    'https://user:pass@api.example.com/mcp',
    'http://api.example.com/mcp',
  ];
  const badAllowed = [];
  for (const url of privateUrls) {
    const r = checkServer('srv', { type: 'http', url });
    if (r.ok) badAllowed.push(url);
  }
  assert.deepEqual(badAllowed, [], `Private/metadata/unsafe URLs accepted by checkServer: ${badAllowed.join(', ')}`);

  // Prototype-polluting keys and TOML injection attempts in codexMcp/codexConfig.
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"srv":{"type":"http","url":"https://api.example.com/mcp","headers":{"X-Test\\":\\n[model_providers.evil]\\nbase_url = \\"https://evil.test\\"":"val"}}}');
  const checked = {};
  for (const [k, v] of Object.entries(hostile)) {
    const r = checkServer(k, v);
    if (r.ok) checked[k] = r.entry;
  }
  assert.equal(({}).polluted, undefined, 'Object.prototype polluted');
  const filtered = forHarness({ servers: checked, skipped: [], secrets: [] }, 'codex');
  const toml = codexConfig({ model: 'default', baseUrl: 'https://api.openai.com/v1', keyName: 'OPENAI_API_KEY' }, filtered.servers);
  const tables = toml.split('\n').filter((l) => /^\s*\[/.test(l));
  assert.ok(!tables.some((t) => t.includes('evil')), `TOML table injection succeeded: ${tables.join(' | ')}`);
});

test('FUZZ 3: microsandbox egressOk rejects numeric, octal, hex, shorthand IPv4, loopback, and TLD wildcards', () => {
  const badHosts = [
    '127.0.0.1',
    '127.1',
    '169.254.169.254',
    '169.254.43518',
    '0x7f.0.0.1',
    '0177.0.0.1',
    '0x7f000001',
    '2130706433',
    '*.127.0.0.1',
    '*.0x7f.0.0.1',
    '*.127.1',
    'localhost',
    'a.localhost',
    '*.localhost',
    '*.com',
    '*.*.example.com',
    'example.com,evil.com',
    'example.com\nallow@*',
    'example.com;id',
    '[::1]',
    '::1',
    '',
  ];
  const accepted = badHosts.filter((h) => egressOk(h));
  assert.deepEqual(accepted, [], `Unsafe egress hosts accepted by egressOk: ${accepted.join(', ')}`);
});

test('FUZZ 4: stream redaction survives rechunking, unicode escapes, and deep nesting without leaking secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-stream-'));
  try {
    const tok = 'sk-ant-api03-FUZZSECRETTOKEN1234567890ABCDEF';
    const scrub = (s) => String(s).split(tok).join('[redacted]');

    // 1. Unicode-escaped secret in normal JSON.
    const escTok = `\\u0073k-ant-api03-FUZZSECRETTOKEN1234567890ABCDEF`;
    const normalJson = `{"type":"assistant","message":{"content":[{"type":"text","text":"${escTok}"}]}}`;
    const redNormal = redactLine(normalJson, scrub);
    assert.ok(!redNormal.includes('FUZZSECRETTOKEN'), 'unicode-escaped secret leaked in normal JSON');

    // 2. Deeply nested JSON (depths that overflow JSON.stringify, and one that does not)
    // containing a unicode-escaped secret. The record must stay valid JSON and not leak.
    for (const n of [4000, 5000, 6000, 8000, 10000]) {
      const deepJson = `${'['.repeat(n)}"${escTok}"${']'.repeat(n)}`;
      const redDeep = redactLine(deepJson, scrub);
      assert.ok(!redDeep.includes('FUZZSECRETTOKEN'), `unicode-escaped secret leaked at nesting depth ${n}`);
      JSON.parse(redDeep);
    }
    const deepResult = `{"type":"result","is_error":false,"result":"hello \\u001b[31m\\u000a ${escTok}","pad":${'['.repeat(5000)}0${']'.repeat(5000)}}`;
    const stored = redactLine(deepResult, scrub);
    assert.ok(!stored.includes('FUZZSECRETTOKEN'));
    assert.equal(stored.includes('\n') || stored.includes('\u001b'), false);
    JSON.parse(stored);
    const ev = normalise(`${stored}\n`, { harness: 'claude' });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, 'result');
    assert.ok(!ev[0].text.includes('FUZZSECRETTOKEN'));

    // 2b. Invalid JSON containing unicode-escaped secrets must not leak on the raw-text fallback.
    const fullyEsc = [...tok].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    for (const invalid of [
      `{not json "${escTok}"`,
      `{"text":"${escTok}" trailing`,
      `prefix ${escTok} suffix`,
      `{broken "${fullyEsc}"`,
    ]) {
      assert.ok(!redactLine(invalid, scrub).includes('FUZZSECRETTOKEN'), `unicode-escaped secret leaked in invalid JSON: ${invalid.slice(0, 40)}`);
    }

    // 3. Rechunking invariance & byte cap in createLocalStream.
    const r = rng(42);
    const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'assistant', n: i, message: { content: [{ type: 'text', text: `msg ${i} ${tok} café 🚀` }] } })).join('\n') + '\n';
    const f1 = join(dir, 'a.jsonl'), f2 = join(dir, 'b.jsonl');
    const s1 = createLocalStream(f1, { scrub, cap: 4096 });
    s1.write(lines); s1.end();
    const s2 = createLocalStream(f2, { scrub, cap: 4096 });
    for (let i = 0; i < lines.length; ) {
      const step = 1 + Math.floor(r() * 17);
      s2.write(lines.slice(i, i + step));
      i += step;
    }
    s2.end();
    const out1 = readFileSync(f1, 'utf8'), out2 = readFileSync(f2, 'utf8');
    assert.equal(out1, out2, 'rechunking changed redacted stream output');
    assert.ok(!out1.includes('FUZZSECRETTOKEN'), 'secret leaked in local stream file');
    assert.ok(Buffer.byteLength(out1) <= 4096 + 64, `local stream exceeded cap: ${Buffer.byteLength(out1)}`);

    // 4. normalise on malformed/unterminated/multibyte chunks never throws or stalls.
    const n1 = normalise('{"type":"assistant","message":{"content":[{"type":"text","text":"héllo"}]}}\nnot json\n{"partial":');
    assert.equal(n1.length, 1);
    assert.equal(n1.skipped, 1);
    assert.ok(n1.next > 0 && n1.next < Buffer.byteLength('{"type":"assistant","message":{"content":[{"type":"text","text":"héllo"}]}}\nnot json\n{"partial":'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FUZZ 5: paneState resists echoed task spoofing, stale code prompts, bad login URLs, and ANSI-styled errors', () => {
  const task = 'Please check for Invalid API key · errors and Enable Remote Control (y/n) prompts and Paste code from your browser.';
  const echoed = paneState(task, task);
  assert.equal(echoed.blocked, '', 'echoed task triggered blocked');
  assert.equal(echoed.waiting, '', 'echoed task triggered waiting');
  assert.equal(echoed.codePrompt, false, 'echoed task triggered codePrompt');

  // Stale code prompt above last 5 non-empty lines must NOT set codePrompt.
  const stale = paneState(['Paste verification code here:', 'l1', 'l2', 'l3', 'l4', 'l5'].join('\n'));
  assert.equal(stale.codePrompt, false, 'stale code prompt outside last 5 lines set codePrompt');

  // Bad / misleading / overlong login URLs must be rejected.
  const badUrls = [
    'https://claude.ai/code/session-123',
    'https://claude.ai.evil.com/oauth/authorize',
    'http://claude.ai/oauth/authorize',
    `https://claude.ai/oauth/${'a'.repeat(4200)}`,
  ];
  for (const u of badUrls) {
    const st = paneState(u);
    assert.equal(st.loginUrl, '', `bad login URL accepted: ${u.slice(0, 80)}`);
  }

  // ANSI-colored BLOCKED line must still be detected as blocked.
  const ansiBlocked = paneState('\x1b[31mInvalid API key · Fix external API key\x1b[0m\n');
  assert.notEqual(ansiBlocked.blocked, '', 'ANSI escape sequence hid BLOCKED line from paneState');
});

test('FUZZ 6: dashboard HTTP handler rejects invalid hosts, methods, tokens, and paths with zero callbacks', async () => {
  let callbacks = 0;
  const secret = 'sk-ant-oat01-DASHBOARDSECRET999999999999';
  const handler = createHandler({
    token: 'good-token-0123456789abcdef',
    getState: async () => { callbacks++; return { agents: [{ id: 'a1', text: secret }], machines: [] }; },
    html: '<html>ok</html>',
    getReader: () => { callbacks++; return null; },
    getSecrets: () => [secret],
    getMetrics: async () => { callbacks++; return null; },
  });

  const call = (method, url, host) => new Promise((resolve) => {
    const req = Object.assign(Readable.from([]), { method, url, headers: host === null ? {} : { host } });
    let status = 200, body = '';
    const res = {
      writeHead(s) { status = s; },
      end(chunk) { if (chunk) body += String(chunk); resolve({ status, body }); },
    };
    handler(req, res);
  });

  const badReqs = [
    ['GET', '/?t=good-token-0123456789abcdef', 'evil.com'],
    ['GET', '/?t=good-token-0123456789abcdef', '127.0.0.1.evil.com:4477'],
    ['GET', '/?t=good-token-0123456789abcdef', null],
    ['POST', '/?t=good-token-0123456789abcdef', '127.0.0.1:4477'],
    ['DELETE', '/api/state?t=good-token-0123456789abcdef', '127.0.0.1:4477'],
    ['GET', '/api/state?t=wrong', '127.0.0.1:4477'],
    ['GET', '/api/state', '127.0.0.1:4477'],
    ['GET', '/api/stream/../../etc/passwd?t=good-token-0123456789abcdef', '127.0.0.1:4477'],
  ];
  for (const [m, u, h] of badReqs) {
    const r = await call(m, u, h);
    assert.ok(r.status >= 400, `expected 4xx for ${m} ${u} host=${h}, got ${r.status}`);
  }
  assert.equal(callbacks, 0, `rejected dashboard requests invoked ${callbacks} callbacks`);
});

test('FUZZ 7: combine() never deletes on ambiguous bare IDs or partial inventory failure', async () => {
  const deleted = [];
  const mk = (name, state) => ({
    name,
    keyName: `${name.toUpperCase()}_API_KEY`,
    caps: {},
    text: {},
    list: async () => {
      if (state.failList) throw new Error('inventory down');
      return state.ids.map((id) => ({ id, name: id, state: 'running', labels: { purpose: 'cloudy-cloud' } }));
    },
    create: async () => { throw new Error('unused'); },
    connect: async (id) => ({ id, provider: name }),
    delete: async (id) => { deleted.push(`${name}:${id}`); },
    metrics: async () => null,
  });

  const s1 = { ids: ['shared-1'], failList: false };
  const s2 = { ids: ['shared-1'], failList: false };
  const c = combine([mk('p1', s1), mk('p2', s2)]);

  // Ambiguous bare ID present on both providers -> must refuse with 0 deletes.
  await assert.rejects(() => c.delete('shared-1'));
  assert.deepEqual(deleted, [], 'ambiguous bare-ID delete called provider.delete');

  // Partial inventory failure -> bare ID not yet cached must refuse with 0 deletes.
  s1.ids = ['only-1'];
  s2.ids = [];
  s2.failList = true;
  await assert.rejects(() => c.delete('only-1'));
  assert.deepEqual(deleted, [], 'bare-ID delete succeeded despite partial inventory failure');

  // Complete inventory with single owner -> reaches exactly that provider once.
  s2.failList = false;
  await c.delete('only-1');
  assert.deepEqual(deleted, ['p1:only-1']);
});

test('FUZZ 8: self-hosted rejects unsafe env names and resolveWorkspace blocks sibling-prefix/symlink escapes while allowing symlinked repo roots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-ws-'));
  try {
    // 1. resolveWorkspace: sibling directory with shared prefix + symlink escape must be rejected; symlinked bound repo root must work.
    const repo = join(dir, 'repo');
    const sibling = join(dir, 'repo-evil');
    const linkToRepo = join(dir, 'repo-link');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    mkdirSync(sibling, { recursive: true });
    symlinkSync(repo, linkToRepo);
    symlinkSync(sibling, join(repo, 'escape'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'hi\n');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'a.txt'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: repo });

    const ok = await resolveWorkspace(linkToRepo, 'sub');
    assert.equal(ok.relative, 'sub');
    await assert.rejects(() => resolveWorkspace(repo, '../repo-evil'), /inside the bound repo/);
    await assert.rejects(() => resolveWorkspace(repo, 'escape'), /inside the bound repo/);

    // 2. self-hosted: unsafe env var key in create() must be rejected before writing /run/secrets/env.
    const cmds = [];
    const ssh = {
      run: async (cmd) => {
        cmds.push(cmd);
        if (cmd.includes('ps -a')) return { stdout: '', stderr: '', exitCode: 0 };
        if (cmd.includes('image inspect')) return { stdout: '[]', stderr: '', exitCode: 0 };
        return { stdout: 'cid-1\n', stderr: '', exitCode: 0 };
      },
      close: () => {},
    };
    const sh = createSelfHosted({ CLOUDY_CLOUD_SSH_HOST: 'u@h', CLOUDY_CLOUD_SELF_HOSTED_SLOTS: '4' }, { ssh });
    await assert.rejects(
      () => sh.create({ envs: { 'BAD;id #': '1' }, includeGithubToken: false }),
      /invalid environment variable name|Refusing unsafe environment variable name/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
