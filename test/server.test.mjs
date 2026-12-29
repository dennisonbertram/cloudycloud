import './tmp-cleanup.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// These tests spawn the real server over stdio. support/server-entry.mjs is the server with a scripted fake sandbox
// (the production server.mjs builds an Instabox sandbox and cannot take one), so everything from the wire protocol through
// serveStdio, the tool handlers and the task methods is real.
const exec = promisify(execFile);
const ENTRY = new URL('../support/server-entry.mjs', import.meta.url).pathname;
const SERVER_ENTRY = new URL('../src/server.mjs', import.meta.url).pathname;
const TASKS = 'io.modelcontextprotocol/tasks';
const META = (extensions) => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': extensions ? { extensions: { [TASKS]: {} } } : {},
});
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

const children = [];
after(() => children.forEach((c) => c.kill()));

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'cc-srv-'));
  const sh = (c) => exec('sh', ['-c', c], { cwd: dir });
  await sh('git init -q -b main && git config user.name t && git config user.email t@t && echo x > a.txt && git add -A && git commit -qm init && git remote add origin https://github.com/test/repo.git');
  return dir;
}

// A client for one connection. mode: 'modern' (2026-07-28, with or without the tasks extension) or 'legacy' (2025-11-25 initialize).
async function connect(mode, env = {}) {
  const child = spawn('node', [ENTRY], { cwd: await repo(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  children.push(child);
  const pending = new Map();
  let id = 0, buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines.filter(Boolean)) { const m = JSON.parse(l); pending.get(m.id)?.(m); }
  });
  const raw = (method, params) => new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  const meta = mode === 'legacy' ? undefined : META(mode === 'modern+tasks');
  const rpc = (method, params = {}) => raw(method, meta ? { ...params, _meta: meta } : params);
  if (mode === 'legacy') {
    const init = await raw('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-11-25');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  } else {
    const d = await rpc('server/discover');
    assert.deepEqual(d.result.supportedVersions, ['2026-07-28']);
  }
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const poll = async (taskId, until, ms = 8000) => {
    const seen = [];
    for (const end = Date.now() + ms; Date.now() < end; await tick(50)) {
      const r = await rpc('tasks/get', { taskId });
      seen.push(r);
      if (until(r)) return { last: r, seen };
    }
    assert.fail(`timed out; last responses: ${JSON.stringify(seen.slice(-3))}`);
  };
  return { rpc, call, poll, child };
}
const done = (r) => r.result?.status === 'completed' || r.result?.status === 'failed' || r.result?.status === 'cancelled';
const text = (r) => r.result.content[0].text;

test('with the tasks extension, cloud_agent answers with a task; tasks/get shows live progress, then the result', async () => {
  const c = await connect('modern+tasks');
  const r = await c.call('cloud_agent', { prompt: 'SLOW go', description: 'd' });
  const t = r.result;
  assert.equal(t.resultType, 'task');
  assert.match(t.taskId, /^cc-[0-9a-f]{8}-t1$/);
  assert.equal(t.status, 'working');
  assert.equal(t.ttlMs, null);
  assert.ok(t.createdAt && t.lastUpdatedAt);
  assert.ok(t.pollIntervalMs >= 250);

  const { last, seen } = await c.poll(t.taskId, (x) => done(x));
  const working = seen.filter((x) => x.result.status === 'working');
  assert.ok(working.some((x) => /^1 tool use · 1\.0k tokens · \ds · Read src\/a\.ts$/.test(x.result.statusMessage)), JSON.stringify(working.map((x) => x.result.statusMessage)));
  assert.ok(working.every((x) => x.result.resultType === 'complete' && x.result.statusMessage.length <= 200));
  assert.equal(last.result.status, 'completed');
  assert.equal(last.result.resultType, 'complete');
  const out = last.result.result.content[0].text;
  assert.match(out, new RegExp(`agent_id: ${t.taskId.split('-')[1]} \\(turn 1\\)`));
  assert.match(out, /done SLOW/);
  assert.match(out, /Pushed to origin cloudy-cloud\//);
  assert.match(out, /Total: 2 tool uses, 1\.0k in \/ 42 out tokens, \$0\.0123, \d+s$/m);
  assert.equal(last.result.statusMessage.startsWith('2 tool uses · 1.0k tokens'), true);

  // the task result counts as reported, and cloud_agent_list shows the same progress fields
  const w = await c.call('cloud_agent_wait', { agent_ids: [t.taskId.split('-')[1]], timeout_seconds: 5 });
  assert.match(text(w), /already delivered/);
  const list = text(await c.call('cloud_agent_list', {}));
  assert.match(list, /idle\s+provider fake\s+idle 0 min\s+deleted at \S+\s+d\n\s+cc-[0-9a-f]{8}-t1: 2 tool uses · 1\.0k tokens/);
});

test('mcp-server --repo appends every stdio owner for coordinator finish', async () => {
  const root = await repo();
  const config = join(root, 'config', 'env'), marker = join(root, 'config', 'owner');
  const start = () => spawn('node', [SERVER_ENTRY, '--repo', root], {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CLOUDY_CLOUD_CONFIG: config, CLOUDY_CLOUD_PROVIDER: 'instabox', INSTABOX_API_KEY: '' },
  });
  const childrenStarted = [start(), start()];
  children.push(...childrenStarted);
  let content;
  for (let i = 0; i < 100; i++) {
    try { content = await readFile(marker, 'utf8'); if (content.trim().split(/\s+/).length === 2) break; } catch { /* wait for the server to append */ }
    await tick(20);
  }
  const owners = (content ?? '').trim().split(/\s+/);
  assert.equal(owners.length, 2, 'both --repo servers register their owners');
  assert.ok(owners.every((owner) => /^[0-9a-f]{8}-[0-9a-f]{3}$/.test(owner)));
  assert.notEqual(owners[0], owners[1]);
  assert.ok(childrenStarted.every((child) => child.exitCode === null), 'the synthetic servers stay alive until the test closes them');
  childrenStarted.forEach((child) => child.kill());
});

test('cloud_agent_message answers with a task for turn 2 of the same agent', async () => {
  const c = await connect('modern+tasks');
  const t1 = (await c.call('cloud_agent', { prompt: 'OK one', description: 'd' })).result;
  await c.poll(t1.taskId, done);
  const agent = t1.taskId.split('-')[1];
  const t2 = (await c.call('cloud_agent_message', { agent_id: agent, message: 'OK two' })).result;
  assert.equal(t2.resultType, 'task');
  assert.equal(t2.taskId, `cc-${agent}-t2`);
  const { last } = await c.poll(t2.taskId, done);
  assert.match(last.result.result.content[0].text, /done OK/);
});

test('a failed turn is a failed task with error.message', async () => {
  const c = await connect('modern+tasks');
  const t = (await c.call('cloud_agent', { prompt: 'FAIL now', description: 'd' })).result;
  const { last } = await c.poll(t.taskId, done);
  assert.equal(last.result.status, 'failed');
  assert.match(last.result.error.message, /Subagent failed, exit code 3\.\nboom/);
  assert.equal(typeof last.result.error.code, 'number');
  assert.equal(last.result.result, undefined);
});

test('an unknown task id is JSON-RPC error -32602 for tasks/get and tasks/cancel', async () => {
  const c = await connect('modern+tasks');
  for (const m of ['tasks/get', 'tasks/cancel']) {
    const r = await c.rpc(m, { taskId: 'cc-00000000-t1' });
    assert.equal(r.error?.code, -32602, JSON.stringify(r));
  }
});

test('tasks/cancel on cloud_agent stops the whole agent', async () => {
  const c = await connect('modern+tasks');
  const t = (await c.call('cloud_agent', { prompt: 'HANG', description: 'd' })).result;
  await c.poll(t.taskId, (x) => /Read src\/a\.ts/.test(x.result.statusMessage ?? ''));
  const r = await c.rpc('tasks/cancel', { taskId: t.taskId });
  assert.equal(r.result.status, 'cancelled');
  assert.equal((await c.rpc('tasks/get', { taskId: t.taskId })).result.status, 'cancelled');
  assert.match(text(await c.call('cloud_agent_list', {})), /No agents\./);
});

test('tasks/cancel on cloud_agent_message stops only that turn; the agent stays open and takes another message', async () => {
  const c = await connect('modern+tasks');
  const t1 = (await c.call('cloud_agent', { prompt: 'OK one', description: 'd' })).result;
  await c.poll(t1.taskId, done);
  const agent = t1.taskId.split('-')[1];
  const t2 = (await c.call('cloud_agent_message', { agent_id: agent, message: 'HANG' })).result;
  await c.poll(t2.taskId, (x) => /Read src\/a\.ts/.test(x.result.statusMessage ?? ''));
  const r = await c.rpc('tasks/cancel', { taskId: t2.taskId });
  assert.equal(r.result.status, 'cancelled');
  assert.match(text(await c.call('cloud_agent_list', {})), new RegExp(`${agent}  idle`));
  const t3 = (await c.call('cloud_agent_message', { agent_id: agent, message: 'OK three' })).result;
  assert.equal(t3.taskId, `cc-${agent}-t3`);
  const { last } = await c.poll(t3.taskId, done);
  assert.equal(last.result.status, 'completed');
  // cancelling a finished task changes nothing
  assert.equal((await c.rpc('tasks/cancel', { taskId: t3.taskId })).result.status, 'completed');
});

test('modern revision without the tasks extension: immediate result, cloud_agent_wait collects it', async () => {
  const c = await connect('modern');
  const r = await c.call('cloud_agent', { prompt: 'OK plain', description: 'd' });
  assert.notEqual(r.result.resultType, 'task');
  assert.match(text(r), /agent_id: [0-9a-f]{8}\nstatus: starting\nIt will push to cloudy-cloud\/[0-9a-f]{8}\.\n(?:[^\n]*\n)*Call cloud_agent_wait/);
  const id = text(r).match(/agent_id: ([0-9a-f]{8})/)[1];
  const w = await c.call('cloud_agent_wait', { agent_ids: [id], timeout_seconds: 10 });
  assert.match(text(w), /status: idle\ndone OK/);
  assert.match(text(w), /Total: 2 tool uses/);
});

test('older protocol revision (2025-11-25): all eight tools are listed and work with immediate results', async () => {
  const c = await connect('legacy');
  const list = (await c.rpc('tools/list')).result.tools;
  assert.deepEqual(list.map((t) => t.name), ['cloud_agent', 'cloud_agent_explain', 'cloud_exec', 'cloud_agent_capabilities', 'cloud_agent_recover', 'cloud_agent_message', 'cloud_agent_wait', 'cloud_agent_result', 'cloud_agent_list', 'cloud_agent_activity', 'cloud_agent_stop']);
  assert.deepEqual(list.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name), ['cloud_agent_explain', 'cloud_agent_capabilities', 'cloud_agent_wait', 'cloud_agent_result', 'cloud_agent_list', 'cloud_agent_activity']);
  const r = await c.call('cloud_agent', { prompt: 'OK old', description: 'd' });
  assert.equal(r.result.resultType, undefined);
  const id = text(r).match(/agent_id: ([0-9a-f]{8})/)[1];
  assert.match(text(await c.call('cloud_agent_wait', { agent_ids: id, timeout_seconds: 10 })), /done OK/);
  assert.match(text(await c.call('cloud_agent_message', { agent_id: id, message: 'OK again' })), /status: running/);
  assert.match(text(await c.call('cloud_agent_wait', { agent_ids: [id], timeout_seconds: 10 })), /done OK/);
  assert.match(text(await c.call('cloud_agent_stop', { agent_ids: [id] })), /stopped/);
});

test('start pacing is shared by every cloud_agent call of one server', async () => {
  const c = await connect('modern', { CLOUDY_CLOUD_STARTS_PER_MIN: '1' });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(text(await c.call('cloud_agent', { prompt: 'HANG pace', description: `d${i}` })).match(/agent_id: ([0-9a-f]{8})/)[1]);
  await tick(500);
  const list = text(await c.call('cloud_agent_list', {}));
  assert.equal(ids.filter((id) => new RegExp(`${id}  queued`).test(list)).length, 2, list);
  assert.match(list, /queued for a machine \(1 ahead\)/);
  await c.call('cloud_agent_stop', { agent_ids: ids });
});

// A token the user allowed onto the machine (mcp add --allow-literal). Not a real credential.
const TOKEN = 'OpaqueCredentialExample938412';
async function literalMcp() {
  const file = join(await mkdtemp(join(tmpdir(), 'cc-mcp-')), 'mcp.json');
  await writeFile(file, JSON.stringify({ mcpServers: { yes: { type: 'http', url: 'https://l.example.com/mcp', headers: { 'X-Api-Key': TOKEN }, cloudyCloudAllowLiteral: true } } }));
  return { CLOUDY_CLOUD_MCP: file };
}

test('a consented literal MCP token is redacted in the reply to a follow-up message, not only in the first reply', async () => {
  const c = await connect('modern', await literalMcp());
  const id = text(await c.call('cloud_agent', { prompt: `ECHO ${TOKEN}`, description: 'd' })).match(/agent_id: ([0-9a-f]{8})/)[1];
  const r1 = text(await c.call('cloud_agent_wait', { agent_ids: [id], timeout_seconds: 10 }));
  assert.ok(r1.includes('[redacted]') && !r1.includes(TOKEN), r1);
  await c.call('cloud_agent_message', { agent_id: id, message: `ECHO again ${TOKEN}` });
  const r2 = text(await c.call('cloud_agent_wait', { agent_ids: [id], timeout_seconds: 10 }));
  assert.ok(r2.includes('ECHO again [redacted]'), r2);
  assert.ok(!r2.includes(TOKEN), r2);
  await c.call('cloud_agent_stop', { agent_ids: [id] });
});

test('with the tasks extension, no task response of a follow-up turn holds a consented literal MCP token', async () => {
  const c = await connect('modern+tasks', await literalMcp());
  const t1 = (await c.call('cloud_agent', { prompt: `ECHO ${TOKEN}`, description: 'd' })).result;
  const first = await c.poll(t1.taskId, done);
  const agent = t1.taskId.split('-')[1];
  const t2 = (await c.call('cloud_agent_message', { agent_id: agent, message: `ECHO again ${TOKEN}` })).result;
  const second = await c.poll(t2.taskId, done);
  assert.match(second.last.result.result.content[0].text, /ECHO again \[redacted\]/);
  assert.ok(!JSON.stringify([t1, first.seen, t2, second.seen]).includes(TOKEN));
  await c.call('cloud_agent_stop', { agent_ids: [agent] });
});

test("the shared start queue uses the provider's startsPerMin when CLOUDY_CLOUD_STARTS_PER_MIN is unset", async () => {
  const { buildServer } = await import('../src/mcp.mjs');
  const { createFakeProvider } = await import('./fake-provider.mjs');
  const p = createFakeProvider();
  const deps = { provider: { ...p, caps: { ...p.caps, startsPerMin: 1 } }, env: {}, open: new Map() };
  buildServer(deps);
  const a = {}, b = {};
  await deps.queue.create(a, async () => 'm1');
  const second = deps.queue.create(b, async () => 'm2');
  await tick(50);
  assert.equal(b.status, 'queued', 'the second create in one minute waits when the provider allows 1 per minute');
  deps.queue.cancel(b);
  await assert.rejects(second, /cancelled/);
});

test('server starts the reaper on microsandbox when msb is only on PATH, not CLOUDY_CLOUD_MSB_BIN', async () => {
  // The real src/server.mjs spawns a detached reaper; a stub msb on PATH logs the reaper's list call.
  const dir = await mkdtemp(join(tmpdir(), 'cc-srvmsb-'));
  const log = join(dir, 'msb-calls');
  await writeFile(join(dir, 'msb'), `#!/bin/sh\necho "msb $*" >> "${log}"\ncase "$1" in ls) echo '[]' ;; *) exit 0 ;; esac\n`);
  await chmod(join(dir, 'msb'), 0o755);
  const home = await mkdtemp(join(tmpdir(), 'cc-srvhome-'));
  const child = spawn('node', [new URL('../src/server.mjs', import.meta.url).pathname], {
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: `${dir}:${process.env.PATH}`, HOME: home, CLOUDY_CLOUD_PROVIDER: 'microsandbox', CLOUDY_CLOUD_CONFIG: join(home, 'env') },
  });
  children.push(child);
  await tick(800); // let the server boot and spawn the reaper
  child.stdin.end(); // the server exits; the reaper sees the dead pid and lists machines
  const { existsSync, readFileSync } = await import('node:fs');
  for (let i = 0; i < 60 && !existsSync(log); i++) await tick(250);
  assert.ok(existsSync(log), 'the reaper never called msb');
  assert.match(readFileSync(log, 'utf8'), /msb ls /);
});
