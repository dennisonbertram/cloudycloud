import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { redactText } from '../src/events.mjs';
import { jsonText, normalise } from '../src/stream.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
const kinds = (ev) => ev.map((e) => e.kind);

test('claude stream-json: kinds in order, redacted input, result totals', () => {
  const raw = fx('stream-json-sample.jsonl');
  const secret = raw.replace('ls -la', 'echo sk-abcdefghijkl1234');
  const ev = normalise(secret, { harness: 'claude', turn: 1 });
  assert.deepEqual(kinds(ev), ['tool_use', 'tool_use', 'tool_result', 'tool_result', 'text', 'result']);
  assert.deepEqual(ev.map((e) => e.seq), [0, 1, 2, 3, 4, 5]);
  assert.ok(ev.every((e) => e.turn === 1));
  const bash = ev[0];
  assert.equal(bash.name, 'Bash');
  assert.match(bash.input, /echo \[redacted\]/);
  assert.ok(!bash.input.includes('sk-abc'));
  assert.equal(bash.truncated, false);
  assert.ok(bash.inputBytes > 0);
  assert.equal(ev[2].id, ev[1].id); // the Read result comes first and pairs with the Read call
  assert.ok(ev[2].summary.length <= 400);
  const j = JSON.parse(raw.trim().split('\n').pop());
  const r = ev.at(-1);
  assert.equal(r.costUsd, j.total_cost_usd);
  assert.equal(r.usage.output, j.usage.output_tokens);
  assert.equal(r.usage.input, j.usage.input_tokens);
  assert.equal(r.sessionId, j.session_id);
  assert.equal(r.isError, false);
  assert.equal(r.durationMs, j.duration_ms);
  // off is the byte offset of the source line
  assert.equal(ev[0].off, 0);
  assert.equal(ev.at(-1).off, Buffer.byteLength(secret.trimEnd().slice(0, secret.trimEnd().lastIndexOf("\n") + 1)));
});

test('claude: off lets a second call resume at the same list', () => {
  const raw = fx('stream-json-sample.jsonl');
  const all = normalise(raw, { harness: 'claude', turn: 2 });
  const first = normalise(raw.slice(0, raw.indexOf('\n', 2000) + 1), { harness: 'claude', turn: 2 });
  assert.ok(first.length > 0 && first.length < all.length);
  const rest = Buffer.from(raw).subarray(first.next).toString();
  const second = normalise(rest, { harness: 'claude', turn: 2, from: first.next, seq: first.length });
  assert.deepEqual([...first, ...second], [...all]);
});

test('claude: init, thinking marker, retry, error, partial last line, unknown lines', () => {
  const lines = [
    { type: 'system', subtype: 'init', model: 'm1', session_id: 's', tools: ['Bash', 'Read'], mcp_servers: [{ name: 'notion', status: 'connected', secret: 'x' }] },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'my secret plan sk-abcdefghijkl1234' }, { type: 'text', text: 'hi' }] } },
    { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 5, retry_delay_ms: 1000, error_status: 529, error: 'overloaded' },
    { type: 'permission_denied', tool_name: 'Bash' },
    { type: 'rate_limit_event' },
  ].map((o) => JSON.stringify(o));
  const raw = `${lines.join('\n')}\nnot json\n{"type":"assis`;
  const ev = normalise(raw, { harness: 'claude', turn: 1 });
  assert.deepEqual(kinds(ev), ['init', 'thinking', 'text', 'retry', 'error']);
  assert.equal(ev[0].model, 'm1');
  assert.deepEqual(ev[0].mcp, [{ name: 'notion', status: 'connected' }]);
  assert.equal(ev[1].length, 'my secret plan sk-abcdefghijkl1234'.length);
  assert.equal(ev[1].text, undefined);
  assert.equal(ev[3].attempt, 2);
  assert.equal(ev.skipped, 2); // rate_limit_event and "not json"; the cut-off last line is left for the next call
  assert.equal(ev.next, Buffer.byteLength(`${lines.join('\n')}\nnot json\n`));
  const on = normalise(raw, { harness: 'claude', thinking: true });
  assert.equal(on[1].text, 'my secret plan [redacted]');
});

test('long tool input is truncated at 4 KB with the real size', () => {
  const big = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Write', input: { content: 'x'.repeat(10000) } }] } });
  const [e] = normalise(big, { harness: 'claude' });
  assert.equal(e.truncated, true);
  assert.ok(e.inputBytes > 10000);
  assert.ok(e.input.length <= 4096 + 20);
});

test('pi and omp fixtures', () => {
  const pi = normalise(fx('pi-json-sample.jsonl'), { harness: 'pi', turn: 1 });
  assert.deepEqual(kinds(pi), ['init', 'tool_use', 'tool_result', 'text', 'result']);
  assert.equal(pi[1].name, 'bash');
  assert.match(pi[1].input, /ls/);
  assert.equal(pi.at(-1).text, 'hello from pi');
  assert.equal(pi.at(-1).isError, false);
  assert.equal(pi.at(-1).usage.input, 350); // 100+50 + 200, cache counts as input like progress-pi
  const omp = normalise(fx('omp-json-sample.jsonl'), { harness: 'omp', turn: 1 });
  assert.deepEqual(kinds(omp), ['init', 'tool_use', 'tool_result', 'text', 'result']);
  const err = normalise(fx('omp-json-error.jsonl'), { harness: 'omp' });
  assert.equal(err.at(-1).kind, 'result');
  assert.equal(err.at(-1).isError, true);
  assert.match(err.at(-1).text, /401/);
  const piErr = normalise(fx('pi-json-error.jsonl'), { harness: 'pi' });
  assert.equal(piErr.at(-1).isError, true);
});

test('prune removes files older than 30 days, then the oldest until under the size limit; dashboard --prune runs it', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pruneStreams } = await import('../src/stream.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cc-prune-'));
  const put = (agent, name, bytes, ageDays) => {
    mkdirSync(join(dir, agent), { recursive: true });
    const f = join(dir, agent, name);
    writeFileSync(f, 'x'.repeat(bytes));
    const t = (Date.now() - ageDays * 86_400_000) / 1000;
    utimesSync(f, t, t);
  };
  put('a', 't1.jsonl', 10, 40); // too old
  put('b', 't1.jsonl', 600, 3); // oldest of the recent two
  put('c', 't1.jsonl', 600, 1);
  const r = pruneStreams(dir, { maxBytes: 1000 });
  assert.equal(r.removed, 2);
  assert.ok(!existsSync(join(dir, 'a')) && !existsSync(join(dir, 'b', 't1.jsonl')));
  assert.ok(existsSync(join(dir, 'c', 't1.jsonl')));
  put('d', 't1.jsonl', 5, 31);
  const { main } = await import('../src/dashboard.mjs');
  process.env.CLOUDY_CLOUD_STREAMS = dir;
  const logs = [];
  const log = console.log;
  console.log = (m) => logs.push(m);
  try { await main(['--prune']); } finally { console.log = log; }
  assert.match(logs[0], /removed 1 file/);
  assert.ok(!existsSync(join(dir, 'd')));
});

test('keys are redacted too; the byte count is right for large lines; an unterminated line cannot grow without bound', async () => {
  const { mkdtempSync, readFileSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { redactLine, createLocalStream } = await import('../src/stream.mjs');
  assert.ok(!redactLine('{"sk-abcdefghijkl1234":1,"n":{"ghp_abcdefghijkl":2}}').includes('abcdefghijkl'));
  const tok = 'sk-ant-api03-FUZZSECRETTOKEN1234567890ABCDEF';
  const esc = '\\u0073k-ant-api03-FUZZSECRETTOKEN1234567890ABCDEF';
  const scrub = (s) => String(s).split(tok).join('[redacted]');
  for (const n of [4000, 5000, 6000, 8000, 10000]) {
    const deep = '['.repeat(n) + `"${esc}"` + ']'.repeat(n);
    const out = redactLine(deep, scrub);
    assert.ok(!out.includes('FUZZSECRETTOKEN'), `unicode-escaped secret leaked at depth ${n}`);
    JSON.parse(out);
  }
  // Valid JSON that overflows JSON.stringify must stay one JSONL record, including escaped controls.
  const deepResult = `{"type":"result","is_error":false,"result":"hello \\u001b[31m\\u000a world ${esc}","pad":${'['.repeat(5000)}0${']'.repeat(5000)}}`;
  const stored = redactLine(deepResult, scrub);
  assert.ok(!stored.includes('FUZZSECRETTOKEN'));
  assert.equal(stored.includes('\n'), false, 'a decoded line feed would split the JSONL record');
  assert.equal(stored.includes('\u001b'), false, 'a literal ESC would make the stored line invalid JSON');
  JSON.parse(stored);
  const ev = normalise(`${stored}\n`, { harness: 'claude' });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'result');
  assert.match(ev[0].text, /hello/);
  assert.ok(!ev[0].text.includes('FUZZSECRETTOKEN'));
  const fullyEsc = [...tok].map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  for (const invalid of [`{not json "${esc}"`, `{"text":"${esc}" trailing`, `prefix ${esc} suffix`, `{broken "${fullyEsc}"`]) {
    assert.ok(!redactLine(invalid, scrub).includes('FUZZSECRETTOKEN'), `unicode-escaped secret leaked in invalid JSON: ${invalid.slice(0, 40)}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'cc-cap2-'));
  const line = `${JSON.stringify({ p: 'p'.repeat(120) })}\n`; // ~130 bytes
  const w = createLocalStream(join(dir, 't.jsonl'), { cap: 200 });
  w.write(line); w.write(line); w.end();
  const size = readFileSync(join(dir, 't.jsonl')).length;
  assert.ok(size <= 200 + 45, `file is ${size} bytes`); // one line plus the truncated note, not two lines
  const w2 = createLocalStream(join(dir, 'u.jsonl'), { cap: 200 });
  w2.write('x'.repeat(150)); w2.write('x'.repeat(150)); w2.write('x'.repeat(150));
  w2.end();
  assert.equal(readFileSync(join(dir, 'u.jsonl'), 'utf8'), '{"type":"cloudy-cloud","note":"truncated"}\n');
  assert.ok(existsSync(join(dir, 'u.jsonl')));
});

function nestArray(n, inner) { return '['.repeat(n) + inner + ']'.repeat(n); }
function nestObject(n, inner) { return '{"a":'.repeat(n) + inner + '}'.repeat(n); }
function claudeToolLine(inputJson) {
  return '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":' + inputJson + '}]}}';
}

test('jsonText matches JSON.stringify on shallow JSON and does not throw at depth 10000', () => {
  const samples = [{}, [], { a: 1, b: 'x"y', c: null, d: true, e: [1, 'hi', false] }, 'plain', 3, null, true];
  for (const v of samples) assert.equal(jsonText(v), JSON.stringify(v), JSON.stringify(v));
  const deep = JSON.parse(nestArray(4000, '1'));
  assert.equal(jsonText(deep), JSON.stringify(deep));
  const very = JSON.parse(nestArray(10000, '{"k":"v"}'));
  const out = jsonText(very);
  assert.equal(out.slice(0, 10), '[[[[[[[[[[');
  assert.match(out, /\{"k":"v"\}/);
  assert.equal(out.length, 10000 + '{"k":"v"}'.length + 10000);
});

test('deep tool_use input does not overflow; buried and escaped secrets stay redacted', async () => {
  const { redactLine } = await import('../src/stream.mjs');
  const secret = 'sk-abcdefghijkl1234';
  const token = 'sk-ant-api03-DEEPTOOLUSESECRET99';
  const escaped = '\\u0073k-ant-api03-DEEPTOOLUSESECRET99';
  const hello = '{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}';
  const done = '{"type":"result","subtype":"success","result":"done"}';
  const depths = [4000, 5000, 6000, 10000];
  const shapes = [
    ['array', nestArray],
    ['object', nestObject],
  ];
  const noSecret = (blob, label) => {
    assert.ok(!blob.includes(secret), `${label} leaked ${secret}`);
    assert.ok(!blob.includes('sk-abc'), `${label} leaked sk-abc prefix`);
    assert.ok(!blob.includes('DEEPTOOLUSESECRET99'), `${label} leaked token body`);
    assert.ok(!blob.includes(token), `${label} leaked ${token}`);
  };

  for (const n of depths) {
    for (const [shape, nest] of shapes) {
      // Secret at the leaves (truncation would hide it) and as the first field of a
      // deep object (so the 4 KB preview still has to redact, not just cut).
      const buried = nest(n, JSON.stringify(secret));
      const headed = '{"cmd":' + JSON.stringify('echo ' + secret) + ',"pad":' + nest(n, '1') + '}';
      for (const [place, inputJson] of [['buried', buried], ['headed', headed]]) {
        const line = claudeToolLine(inputJson);
        const parsed = JSON.parse(line);
        const dumped = jsonText(parsed.message.content[0].input);
        assert.ok(dumped.includes(secret), `fixture ${shape} ${place} depth ${n} should hold the secret before redaction`);
        noSecret(redactText(dumped), `full jsonText+redactText ${shape} ${place} depth ${n}`);
        const ev = normalise(`${hello}\n${line}\n${done}\n`, { harness: 'claude' });
        assert.deepEqual(kinds(ev), ['text', 'tool_use', 'result'], `claude ${shape} ${place} depth ${n} kinds`);
        const tu = ev[1];
        assert.equal(tu.name, 'Bash');
        assert.equal(tu.inputBytes, Buffer.byteLength(dumped), `claude ${shape} ${place} depth ${n} inputBytes`);
        assert.ok(tu.input.length <= 4096, `claude ${shape} ${place} depth ${n} input length ${tu.input.length}`);
        noSecret(JSON.stringify(ev), `claude ${shape} ${place} depth ${n}`);
        if (place === 'headed') assert.match(tu.input, /echo \[redacted\]/);
      }
    }
  }

  for (const n of depths) {
    const raw = claudeToolLine(nestArray(n, `"${escaped}"`));
    const stored = redactLine(raw, (s) => s);
    const ev = normalise(`${hello}\n${stored}\n${done}\n`, { harness: 'claude' });
    assert.deepEqual(kinds(ev), ['text', 'tool_use', 'result'], `escaped array depth ${n} kinds`);
    const parsed = JSON.parse(stored);
    noSecret(redactText(jsonText(parsed.message.content[0].input)), `escaped full dump depth ${n}`);
    noSecret(JSON.stringify(ev), `escaped array depth ${n}`);
  }

  for (const n of depths) {
    const piLine = '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":' + nestObject(n, JSON.stringify(secret)) + '}';
    const dumped = jsonText(JSON.parse(piLine).args);
    noSecret(redactText(dumped), `pi full dump depth ${n}`);
    const ev = normalise(`${piLine}\n`, { harness: 'pi' });
    assert.equal(ev.length, 1, `pi depth ${n}`);
    assert.equal(ev[0].kind, 'tool_use');
    assert.equal(ev[0].inputBytes, Buffer.byteLength(dumped));
    noSecret(JSON.stringify(ev), `pi depth ${n}`);
  }
});

test('local stream copy stops at the cap with one truncated marker and drops later lines', async () => {
  const { mkdtempSync, readFileSync: read, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createLocalStream } = await import('../src/stream.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cc-test-stream-'));
  try {
    const file = join(dir, 'a', 't1.jsonl'), one = '{"n":1}\n';
    const s = createLocalStream(file, { cap: Buffer.byteLength(one) * 2 });
    s.write(one + one + one + one);
    s.write(one);
    s.end();
    assert.equal(read(file, 'utf8'), one + one + '{"type":"cloudy-cloud","note":"truncated"}\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
