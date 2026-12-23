import './tmp-cleanup.mjs';
// A machine adopted after an uncertain create: its secrets are normally attached inside create(), so they must be
// confirmed before a worker uses it (docs/ROUTER.md, rules 1 and 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStartQueue } from '../src/limits.mjs';
import { createProvider } from '../src/providers/instabox.mjs';
import { createProvider as createBoat } from '../src/providers/boat.mjs';
import { runSubagent, waitAgents, stopAgents } from '../src/run-subagent.mjs';
import { fakeSandbox, setGithub, createFakeProvider } from './fake-provider.mjs';

const exec = promisify(execFile);
const sh = (cwd, cmd) => exec('sh', ['-c', cmd], { cwd }).then((r) => r.stdout.trim());
const text = (r) => r.content[0].text;
const applied = { proxy: { revision: 2, appliedRevision: 2 }, guest: { revision: 2, appliedRevision: 2 } };
const pending = { proxy: { revision: 2, appliedRevision: 1 }, guest: { revision: 2, appliedRevision: 2 } };

// The real Instabox adapter over a fake SDK. The first create makes a machine and loses the answer.
async function setup(over = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'cc-repo-'));
  await sh(repo, 'git init -q -b main && git config user.name t && git config user.email t@t && echo orig > a.txt && git add -A && git commit -qm init && git remote add origin https://github.com/test/repo.git');
  const github = await mkdtemp(join(tmpdir(), 'cc-github-'));
  await mkdir(join(github, 'test'));
  await sh(github, 'git init -q --bare -b main test/repo.git');
  setGithub(github);
  const x = { patches: [], machines: new Map(), creates: 0, killFails: 0, workers: [] };
  const Sandbox = {
    async create(_image, opts) {
      const id = `m-${++x.creates}`, sbx = await fakeSandbox(github), run = sbx.commands.run;
      sbx.sandboxId = id;
      sbx.commands.run = (cmd, o) => { if (/ -p /.test(cmd)) x.workers.push(id); return run(cmd.replaceAll('/data/home', '/home/user'), { ...o, background: undefined, cwd: o.cwd?.replaceAll('/data/home', '/home/user') }).then((r) => (o.background ? { wait: async (w) => { await w.onStdout?.(r.stdout); return r; }, kill: async () => {} } : r)); };
      const { write } = sbx.files;
      sbx.files.write = (p, d) => write(p.replaceAll('/data/home', '/home/user'), d);
      sbx.kill = async () => { if (x.killFails-- > 0) throw new Error('delete failed'); x.machines.delete(id); };
      x.machines.set(id, { sbx, row: { id, state: 'running', metadata: opts.metadata } });
      if (x.creates === 1) throw Object.assign(new Error('POST /v1/machines failed'), { code: 'network_error' });
      return sbx;
    },
    async connect(id) { return x.machines.get(id).sbx; },
  };
  const fetchFn = async (url, init = {}) => {
    const id = /machines\/([^/]+)\/secrets/.exec(url)?.[1];
    if (id && init.method === 'PATCH') { x.patches.push({ id, body: init.body }); return Response.json({}); }
    if (id) { await over.onPoll?.(id); return Response.json(over.never?.includes(id) ? pending : applied); }
    if (init.method === 'DELETE') { if (x.killFails-- > 0) return new Response('', { status: 500 }); x.machines.delete(/machines\/([^/?]+)/.exec(url)[1]); return Response.json({}); }
    return Response.json({ machines: [...x.machines.values()].map((m) => m.row) });
  };
  const env = { INSTABOX_API_KEY: 'k', CLOUDY_CLOUD_PROXY_SECRETS: 'ANTHROPIC_API_KEY', CLOUDY_CLOUD_PROFILES: '/nonexistent/profiles.json', CLOUDY_CLOUD_MCP: '/nonexistent-mcp.json' };
  const provider = createProvider(env, { sdk: { Sandbox }, fetchFn, timing: { pollMs: 2, timeoutMs: 30 } });
  provider.plan = async () => null;
  const deps = { provider, providers: [provider], open: new Map(), cwd: repo, env, queue: createStartQueue({ sleep: async () => {} }) };
  x.start = async () => text(await runSubagent({ description: 'd', prompt: 'hi' }, deps)).match(/agent_id: ([0-9a-f]{8})/)?.[1];
  x.wait = (id) => waitAgents({ agent_ids: [id], timeout_seconds: 60 }, deps).then(text);
  return Object.assign(x, { deps });
}

test('an adopted Instabox machine gets the same secrets before the worker starts', async () => {
  const x = await setup();
  const id = await x.start();
  assert.match(await x.wait(id), /status: idle[^]*Recovered the existing machine/);
  assert.equal(x.creates, 1);
  assert.deepEqual(x.patches, [{ id: 'm-1', body: '{"secrets":["GH_TOKEN","ANTHROPIC_API_KEY"]}' }]);
  assert.deepEqual(x.workers, ['m-1']);
});

test('an adopted machine whose secrets are never applied is deleted and replaced once', async () => {
  const x = await setup({ never: ['m-1'] });
  assert.match(await x.wait(await x.start()), /status: idle[^]*machine_not_ready/);
  assert.equal(x.creates, 2);
  assert.deepEqual([...x.machines.keys()], ['m-2']);
  assert.deepEqual(x.workers, ['m-2'], 'no worker ran on the machine without secrets');
  const y = await setup({ never: ['m-1', 'm-2'] });
  assert.match(await y.wait(await y.start()), /status: failed[^]*already tried a replacement machine/);
  assert.equal(y.creates, 2);
  assert.equal(y.machines.size, 0);
  assert.deepEqual(y.workers, []);
});

test('an adopted machine without secrets whose deletion is not confirmed is neither used nor replaced', async () => {
  const x = await setup({ never: ['m-1'] });
  x.killFails = 1;
  const id = await x.start();
  assert.match(await x.wait(id), /status: failed[^]*could not be confirmed/);
  assert.equal(x.creates, 1);
  assert.deepEqual(x.workers, []);
  await stopAgents({ agent_ids: [id] }, x.deps);
  assert.equal(x.machines.size, 0, 'a later stop deletes that machine');
});

test('a stop while an adopted machine waits for its secrets leaves no machine and no worker', async () => {
  let id, stopping;
  const x = await setup({ never: ['m-1'], onPoll: () => { stopping ??= stopAgents({ agent_ids: [id] }, x.deps); } });
  id = await x.start();
  await x.wait(id);
  await stopping;
  assert.equal(x.creates, 1);
  assert.equal(x.machines.size, 0);
  assert.deepEqual(x.workers, []);
});

test('an adopted machine that cannot be finished (Boat) is deleted and the next provider is used', async () => {
  const x = await setup();
  const a = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'a' }), b = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'b' });
  a.attachSecrets = createBoat({}).attachSecrets;
  const create = a.create.bind(a);
  a.create = async (o) => { await create(o); throw Object.assign(new Error('response lost'), { code: 'transient' }); };
  Object.assign(x.deps, { provider: a, providers: [a, b] });
  assert.match(await x.wait(await x.start()), /status: idle[^]*Started on b because a could not start it \(machine_not_ready/);
  assert.equal(a.machines.size, 0);
});
