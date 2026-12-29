import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentsPerMachine, machineOf, shareMachines } from '../src/providers/shared.mjs';
import { confirmOriginalGone } from '../src/recovery.mjs';
import { startQueue } from '../src/run-subagent.mjs';
import { resolveTarget } from '../src/open.mjs';

// A provider in memory. `ran` holds every command as [machine, command].
function fake({ prepare, refuse } = {}) {
  const up = new Map(), ran = [], deleted = [];
  let count = 0;
  const raw = {
    name: 'instabox', caps: { maxTtlSeconds: 86_400, hasProxySecrets: true },
    async create(o) {
      await new Promise((r) => setTimeout(r, 5));
      if (refuse) throw Object.assign(new Error('full'), { code: 'quota_exceeded' });
      const id = `m_${++count}`;
      const sandbox = { id, home: '/h', files: { write: async () => {} }, commands: { run: async (cmd) => {
        if (!up.has(id)) throw Object.assign(new Error('gone'), { code: 'not_found' });
        ran.push([id, cmd]);
        if (prepare && cmd.includes('probe')) return prepare();
        return { stdout: '', stderr: '', exitCode: 0 };
      } }, kill: () => raw.delete(id) };
      up.set(id, { id, name: id, labels: o.labels, status: 'running', o, sandbox });
      return sandbox;
    },
    async connect(id) { if (!up.has(id)) throw Object.assign(new Error('gone'), { code: 'not_found' }); return up.get(id).sandbox; },
    async delete(id) { if (raw.failDelete) throw new Error('busy'); deleted.push(id); up.delete(id); },
    async list(l = {}) { return [...up.values()].filter((m) => Object.entries(l).every(([k, v]) => m.labels[k] === v)); },
  };
  return { raw, up, ran, deleted };
}
const opts = (agent, more = {}) => ({ image: 'agent-browser', envs: {}, labels: { purpose: 'cloudy-cloud', owner: 'me', parent: 'me', agent, profile: 'claude' }, ttlSeconds: 3600, secrets: ['A'], ...more });
const share = (raw, n = 3) => shareMachines(raw, { n, owner: 'me', log: () => {} });

test('the setting is a whole number, and one agent per machine without it', () => {
  assert.deepEqual(agentsPerMachine({}), { n: 1 });
  assert.deepEqual(agentsPerMachine({ CLOUDY_CLOUD_AGENTS_PER_MACHINE: '10' }), { n: 10 });
  for (const bad of ['0', 'x', '1.5', '51', '-1']) assert.match(agentsPerMachine({ CLOUDY_CLOUD_AGENTS_PER_MACHINE: bad }).error, /1 to 50/);
  assert.equal(machineOf('m_1.s12'), 'm_1');
  assert.equal(machineOf('m_1'), 'm_1');
});

test('agents that start together fill one machine before the next, each in its own folder', async () => {
  const { raw, up, ran } = fake(), p = share(raw);
  const s = await Promise.all(['a', 'b', 'c', 'd'].map((x) => p.create(opts(x))));
  assert.equal(up.size, 2);
  assert.equal(new Set(s.map((x) => x.home)).size, 4);
  assert.equal(new Set(s.map((x) => x.id)).size, 4);
  await s[1].commands.run('echo "it\'s"', { cwd: `${s[1].home}/repo` });
  assert.equal(ran.at(-1)[1].replace(/^CC_ID=[0-9a-f]{16} CC_LEFT=3\d{3} /, ''), `"$HOME/.cc-shared/run" '${s[1].home}' '${s[1].home}/repo' 'echo "it'\\''s"'`);
  const rows = await p.list({ purpose: 'cloudy-cloud', agent: 'b' });
  assert.deepEqual(rows.map((r) => [r.id, r.labels.agent]), [[s[1].id, 'b']]);
  assert.equal((await p.list({ owner: 'me' })).length, 4);
  assert.equal((await raw.list({ owner: 'me' })).length, 2); // what the reaper of a dead session sees and deletes
});

test('the machine is deleted with its last agent, and a failed delete can be tried again', async () => {
  const { raw, deleted, up } = fake(), p = share(raw);
  const [a, b] = await Promise.all([p.create(opts('a')), p.create(opts('b'))]);
  await a.kill();
  assert.deepEqual(deleted, []);
  await assert.rejects(p.connect(a.id), { code: 'not_found' });
  raw.failDelete = true;
  await assert.rejects(b.kill(), /busy/);
  const c = await p.create(opts('c')).catch((e) => e); // never on the machine that is being deleted
  assert.notEqual(machineOf(c.id), machineOf(b.id));
  raw.failDelete = false;
  await b.kill();
  await a.kill(); // a late retry reaches nobody
  assert.deepEqual(deleted, [machineOf(b.id)]);
  assert.equal(up.size, 1);
});

test('agents that finish at the same moment share one deletion', async () => {
  const { raw, deleted, up } = fake(), p = share(raw);
  const s = await Promise.all(['a', 'b', 'c'].map((x) => p.create(opts(x))));
  // As on Instabox: a machine that is being deleted refuses commands with an error of its own.
  const machine = up.get(machineOf(s[0].id)).sandbox, remove = raw.delete;
  let deleting = false;
  machine.commands.run = async () => { await new Promise((r) => setTimeout(r, 10)); if (deleting) throw new Error('machine has an active delete operation'); return { stdout: '' }; };
  raw.delete = async (id) => { deleting = true; await new Promise((r) => setTimeout(r, 30)); await remove(id); };
  await Promise.all(s.map((x) => x.kill()));
  assert.deepEqual(deleted, ['m_1']);
  assert.equal(up.size, 0);
});

test('a cancelled command is ended on the machine, a failed one is not', async () => {
  const { raw, up, ran } = fake(), p = share(raw), a = await p.create(opts('a')), stop = new AbortController();
  const machine = up.get('m_1').sandbox, plain = machine.commands.run;
  machine.commands.run = async (cmd, o) => { if (cmd.includes('fails')) throw Object.assign(new Error('1'), { exitCode: 1 }); if (cmd.includes('long')) { stop.abort(); throw new Error('aborted'); } return plain(cmd, o); };
  const before = ran.length;
  await assert.rejects(a.commands.run('fails'));
  assert.equal(ran.length, before);
  await assert.rejects(a.commands.run('long', { signal: stop.signal }), /aborted/);
  assert.match(ran.at(-1)[1], /^CC_END=[0-9a-f]{16} .*--end$/);
});

test('a clean-up that fails after the deletion was accepted is no error', async () => {
  const { raw, deleted, up } = fake(), p = share(raw);
  const [a, b] = await Promise.all(['a', 'b'].map((x) => p.create(opts(x))));
  up.get(machineOf(a.id)).sandbox.commands.run = async () => { await new Promise((r) => setTimeout(r, 30)); throw new Error('machine has an active delete operation'); };
  await Promise.all([a.kill(), b.kill()]);
  assert.deepEqual(deleted, ['m_1']);
});

test("an agent's variables arrive unchanged", async () => {
  const { raw } = fake(), p = share(raw), envs = { ONE: "it's a", TWO: 'two\nlines $HOME `x`', THREE: '' }, create = raw.create;
  let written;
  raw.create = async (o) => { const s = await create(o); s.files.write = async (path, text) => { if (path.endsWith('.env')) written = text; }; return s; };
  await p.create(opts('a', { envs }));
  const out = execFileSync('bash', ['-c', 'eval "$1"; printf "%s|" "$ONE" "$TWO" "$THREE"', '-', written], { encoding: 'utf8' });
  assert.equal(out, `${envs.ONE}|${envs.TWO}||`);
});

test('agents that need something else get a machine of their own', async () => {
  const { raw, up } = fake(), p = share(raw);
  await p.create(opts('a'));
  const own = [{ size: { label: 'x' } }, { egress: ['a.com'] }, { labels: { ...opts('b').labels, profile: 'kimi' } }, { labels: { ...opts('b').labels, role: 'coordinator' } }];
  for (const more of own) assert.equal((await p.create(opts('b', more))).shared, undefined);
  assert.equal(up.size, 5);
  assert.notEqual(machineOf((await p.create(opts('c', { secrets: ['B'] }))).id), 'm_1'); // other secrets
  assert.notEqual(machineOf((await p.create(opts('d', { ttlSeconds: 9000 }))).id), 'm_1'); // not enough time left
  assert.equal(machineOf((await p.create(opts('e'))).id), 'm_1');
});

test('when a machine cannot be prepared, a second is tried and then the agents fail, with no machine left', async () => {
  const { raw, up, deleted } = fake({ prepare: () => { throw Object.assign(new Error('no'), { exitCode: 1 }); } }), p = share(raw);
  const r = await Promise.allSettled(['a', 'b', 'c'].map((x) => p.create(opts(x))));
  assert.ok(r.every((x) => x.reason?.code === 'shared_machine_failed' && /Next step/.test(x.reason.message)));
  assert.deepEqual(deleted, ['m_1', 'm_2']);
  assert.equal(up.size, 0);
});

test('a machine found again after a lost answer is deleted when its secrets cannot be attached', async () => {
  const { raw, up } = fake(), p = share(raw), create = raw.create;
  raw.create = async (o) => { await create(o); throw Object.assign(new Error('lost'), { code: 'transient' }); };
  raw.attachSecrets = async () => { throw new Error('no secrets'); };
  await assert.rejects(p.create(opts('a')), { code: 'shared_machine_failed' });
  assert.equal(up.size, 0);
});

test('an agent whose stop failed keeps its machine, a place that never started does not', async () => {
  const { raw, up, deleted } = fake(), p = share(raw), [a, b] = await Promise.all(['a', 'b'].map((x) => p.create(opts(x))));
  const machine = up.get('m_1').sandbox, plain = machine.commands.run;
  machine.commands.run = async () => { throw new Error('unreachable'); };
  await assert.rejects(a.kill(), /unreachable/);
  const c = await p.create(opts('c')); // its folder could not be made on m_1
  assert.equal(machineOf(c.id), 'm_2');
  assert.deepEqual((await p.list({ agent: 'c' })).map((x) => x.id), [c.id]);
  machine.commands.run = plain;
  await b.kill();
  assert.deepEqual(deleted, []); // a may have new work
  await a.kill();
  assert.deepEqual(deleted, ['m_1']);
});

test("an agent's time limit holds on the shared machine", async () => {
  let t = 0;
  const { raw, ran } = fake(), p = shareMachines(raw, { n: 3, owner: 'me', now: () => t, log: () => {} }), a = await p.create(opts('a', { ttlSeconds: 900 }));
  t = 600_000;
  await a.commands.run('x');
  assert.match(ran.at(-1)[1], /CC_LEFT=300 /);
  t = 900_000;
  await assert.rejects(a.commands.run('x'), { code: 'not_found' });
});

test('the machine limit counts shared machines, not the agents on them', async () => {
  const { raw } = fake(), p = share(raw, 2), open = new Map(), agent = (more) => ({ status: 'running', kind: { name: 'linux' }, ...more });
  const queue = startQueue({ CLOUDY_CLOUD_MAX_MACHINES: '1' }, Object.assign(p, { text: {} }), () => open.values(), { sleep: () => new Promise(() => {}) });
  const admitted = async (a) => { let went = false; queue.create(a, async () => { went = true; }).catch(() => {}); await new Promise((r) => setTimeout(r, 20)); return went; };
  open.set('a', agent({ sandbox: await p.create(opts('a', { ttlSeconds: 80_000 })) })); // enough time left for an agent with the default limit
  assert.equal(await admitted(agent({ status: 'starting' })), true);
  open.set('b', agent({ sandbox: await p.create(opts('b')) }));
  assert.equal(await admitted(agent({ status: 'starting' })), false);
});

test('the command line finds the machine of a shared agent and does not delete it by mistake', async () => {
  const events = [{ t: 1, pid: 1, type: 'agent', id: 'abc12345' }, { t: 2, type: 'machine', id: 'abc12345', machine: 'm_1.s4', provider: 'instabox' }, { t: 3, type: 'status', id: 'abc12345', status: 'running' }];
  const machines = [{ id: 'm_1', name: 'm_1', provider: 'instabox', status: 'running', state: 'running', labels: { role: 'shared' } }];
  const found = resolveTarget('abc12345', { machines, events, alive: () => true });
  assert.deepEqual([found.id, found.place], ['m_1', '4']);
});

test('a refusal of the provider reaches the caller, and a lost machine is replaced', async () => {
  await assert.rejects(share(fake({ refuse: true }).raw).create(opts('a')), { code: 'quota_exceeded' });
  const { raw, up } = fake(), p = share(raw);
  await p.create(opts('a'));
  up.delete('m_1');
  assert.equal(machineOf((await p.create(opts('b'))).id), 'm_2');
});

test('an agent cancelled while its machine starts leaves nothing behind', async () => {
  const { raw, up } = fake(), p = share(raw), stop = new AbortController();
  const a = p.create(opts('a', { signal: stop.signal })), b = p.create(opts('b'));
  stop.abort();
  await assert.rejects(a, /cancelled/);
  await (await b).kill();
  assert.equal(up.size, 0);
});

test('recovery does not start a duplicate while the shared machine still runs', async () => {
  const { raw, up } = fake(), p = share(raw);
  const a = await p.create(opts('a')), b = await p.create(opts('b'));
  const record = { id: 'a', machine: a.id, owner: 'me' };
  assert.equal((await confirmOriginalGone(record, raw)).ok, false); // another process, which sees only the machine
  assert.equal((await confirmOriginalGone(record, p)).ok, false);
  await a.kill();
  assert.equal((await confirmOriginalGone(record, p)).ok, true); // this session knows that only b is left
  assert.equal((await confirmOriginalGone({ ...record, id: 'b', machine: b.id }, p)).ok, false);
  up.clear();
  assert.equal((await confirmOriginalGone(record, raw)).ok, true);
});

test('the runner passes variables by name, keeps the exit code, and ends an agent with its processes', { skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-shared-'))), dir = `${home}/places/1`, other = `${home}/places/2`;
  for (const d of [`${home}/.cc-shared/bin`, `${dir}/tmp`, `${other}/tmp`]) mkdirSync(d, { recursive: true });
  writeFileSync(`${dir}.env`, "OWN='it is'\n"); writeFileSync(`${other}.env`, '');
  // Stands in for verso: logs its arguments, applies -e, runs what follows --.
  writeFileSync(`${home}/.cc-shared/bin/verso`, '#!/bin/bash\nprintf "%s\\n" "$@" > "$HOME/args"\nwhile [ "$1" != -- ]; do [ "$1" = -e ] && export "$2"; shift; done; shift; exec "$@"\n', { mode: 0o755 });
  const run = new URL('../src/providers/shared-run.sh', import.meta.url).pathname;
  const env = { HOME: home, PATH: process.env.PATH, TOKEN: 'secret-value', HTTPS_PROXY: 'http://x' };
  assert.equal(execFileSync('bash', [run, dir, dir, 'pwd; echo "$OWN $HOME"'], { env, encoding: 'utf8' }), `${dir}\nit is ${dir}\n`);
  const args = execFileSync('cat', [`${home}/args`], { encoding: 'utf8' });
  assert.match(args, /-E\nTOKEN\n/);
  assert.ok(!args.includes('secret-value') && !args.includes('HTTPS_PROXY'));
  assert.throws(() => execFileSync('bash', [run, dir, dir, 'exit 7'], { env }), { status: 7 });
  const cut = spawn('bash', [run, dir, dir, 'sleep 60 & wait'], { env: { ...env, CC_ID: 'one' } }), cutEnded = new Promise((r) => cut.on('exit', r));
  const mine = spawn('bash', [run, dir, dir, 'sleep 60 & wait'], { env: { ...env, CC_ID: 'two' } }), theirs = spawn('bash', [run, other, other, 'exec sleep 60'], { env });
  await new Promise((r) => setTimeout(r, 500));
  const ended = new Promise((r) => mine.on('exit', r));
  execFileSync('bash', [run, '--end'], { env: { ...env, CC_END: 'one' } }); // one command only
  await cutEnded;
  assert.equal(mine.exitCode ?? mine.signalCode, null);
  assert.ok(existsSync(dir));
  execFileSync('bash', [run, '--end'], { env: { ...env, CC_FREE: dir } });
  await ended;
  assert.ok(!existsSync(dir) && !existsSync(`${dir}.env`) && existsSync(other));
  assert.equal(theirs.exitCode, null);
  assert.equal(theirs.signalCode, null);
  theirs.kill('SIGKILL');
});
