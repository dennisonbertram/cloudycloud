import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { idleHere } from '../src/end-check.mjs';

const BIN = fileURLToPath(new URL('../bin/cloudy-cloud', import.meta.url));

test('only idle agents of this very session are named', () => {
  // 10: this session's Claude Code, 11: its server, 12: the hook's shell, 13: the hook. 5: the session that started this one directly, 6: its server.
  const table = new Map([[13, 12, 'node'], [12, 10, 'sh'], [11, 10, 'node'], [10, 5, 'claude'], [6, 5, 'node'], [5, 1, 'claude'], [21, 20, 'node'], [20, 1, 'claude']].map(([id, parent, name]) => [id, { parent, name }]));
  const agents = [{ id: 'mine', status: 'idle', pid: 11 }, { id: 'busy', status: 'running', pid: 11 }, { id: 'outer', status: 'idle', pid: 6 }, { id: 'other', status: 'idle', pid: 21 }, { id: 'gone', status: 'idle', pid: 99 }];
  assert.deepEqual(idleHere(agents, table, 13).map((a) => a.id), ['mine']);
  assert.deepEqual(idleHere(agents, table, 13, { mine: 1 }), [], 'named once');
});

test('the hook holds a session once, and never one without idle agents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-end-')), events = join(dir, 'events.jsonl');
  const server = spawn('sleep', ['30']); // a child of this process, as the server is a child of Claude Code
  const hook = (input) => new Promise((resolve) => {
    let out = '';
    const p = spawn('sh', ['-c', `"${BIN}" end-check`], { env: { ...process.env, CLOUDY_CLOUD_EVENTS: events } });
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve([code, out]));
    p.stdin.end(JSON.stringify(input));
  });
  try {
    assert.deepEqual(await hook({}), [0, ''], 'no events yet');
    writeFileSync(events, [{ type: 'agent', description: 'run the tests' }, { type: 'status', status: 'idle' }].map((e, i) => `${JSON.stringify({ id: 'ab12cd34', pid: server.pid, t: Date.now() - 180_000 + i, ...e })}\n`).join(''));
    assert.deepEqual(await hook({ stop_hook_active: true }), [0, '']);
    const [code, out] = await hook({ stop_hook_active: false });
    assert.equal(code, 0);
    assert.equal(JSON.parse(out).decision, 'block');
    assert.match(JSON.parse(out).reason, /ab12cd34 \(run the tests, idle [23] min\)\.\nNext step: call cloud_agent_stop/);
    assert.deepEqual(await hook({}), [0, ''], 'the second time it may finish');
  } finally { server.kill(); }
});
