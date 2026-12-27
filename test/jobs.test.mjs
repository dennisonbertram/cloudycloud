import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJobs, jobsCommand, pricePerHour } from '../src/jobs.mjs';
import { runSubagent, messageAgent, waitAgents, resultAgent, stopAgents } from '../src/run-subagent.mjs';
import { fakeSandbox, setGithub, createFakeProvider } from './fake-provider.mjs';

const exec = promisify(execFile);
const sh = (cwd, cmd) => exec('sh', ['-c', cmd], { cwd });
const text = (r) => r.content[0].text;
const KEY = 'sk-test-SEEDKEY-123456';

async function setup({ provider = 'instabox' } = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'cc-repo-'));
  await sh(repo, 'git init -q -b main && git config user.name t && git config user.email t@t && echo a > a.txt && git add -A && git commit -qm init && git remote add origin https://github.com/test/repo.git');
  const github = await mkdtemp(join(tmpdir(), 'cc-github-'));
  await mkdir(join(github, 'test'));
  await sh(github, `git init -q --bare -b main ${join(github, 'test', 'repo.git')}`);
  setGithub(github);
  const dir = join(await mkdtemp(join(tmpdir(), 'cc-jobs-')), 'jobs');
  const env = { ANTHROPIC_API_KEY: KEY, GH_TOKEN: 'ghp_SEEDTOKEN', CLOUDY_CLOUD_JOBS: dir };
  const made = [];
  // One "server": its own memory, the shared job folder.
  const server = (owner = 'owner1') => ({
    createSandbox: async (envs) => { const s = await fakeSandbox(github); s.envs = envs; made.push(s); return s; },
    provider: createFakeProvider({ FAKE_API_KEY: 'fake-key' }, { name: provider, hasProxySecrets: false, hasConsentedSecrets: true }),
    jobs: createJobs(env, { owner }), owner, env, open: new Map(), tasks: new Map(), cwd: repo,
    bundleRemoteRefs: async () => '',
  });
  const start = async (deps, args = {}) => text(await runSubagent({ description: 'SEEDDESC', prompt: 'hi', ...args }, deps));
  const idOf = (t) => /agent_id: ([0-9a-f]{8})/.exec(t)[1];
  const wait = (deps, id) => waitAgents({ agent_ids: [id], timeout_seconds: 120 }, deps).then(text);
  const stop = (deps, id) => stopAgents({ agent_ids: [id] }, deps);
  return { dir, env, repo, made, server, start, idOf, wait, stop };
}
const files = async (dir) => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath ?? f.path, f.name));

test('two concurrent calls with one request_id create one machine', async () => {
  const f = await setup(), deps = f.server();
  const [a, b] = await Promise.all([f.start(deps, { request_id: 'job:1' }), f.start(deps, { request_id: 'job:1' })]);
  assert.equal(f.idOf(a), f.idOf(b));
  await f.wait(deps, f.idOf(a));
  assert.equal(f.made.length, 1);
  await f.stop(deps, f.idOf(a));
});

test('a repeat after a restart starts nothing; another prompt is refused; a bad id is refused', async () => {
  const f = await setup(), first = f.server();
  const id = f.idOf(await f.start(first, { request_id: 'r1' }));
  await f.wait(first, id);
  await f.stop(first, id);
  const second = f.server('owner2');
  const again = await f.start(second, { request_id: 'r1' });
  assert.equal(f.idOf(again), id);
  assert.match(again, /status: done/);
  assert.match(await f.start(second, { request_id: 'r1', prompt: 'other' }), /different prompt[\s\S]*Next step:/);
  assert.match(await f.start(second, { request_id: 'no spaces' }), /invalid request_id[\s\S]*Next step:/);
  assert.equal(f.made.length, 1);
  assert.equal(second.open.size, 0);
});

test('cost is summed over two turns, and no prompt, reply or key is written', async () => {
  const f = await setup(), deps = f.server();
  const started = await f.start(deps, { prompt: 'ECHO SEEDPROMPT', request_id: 'r2' });
  const id = f.idOf(started);
  assert.match(await f.wait(deps, id), /SEEDPROMPT[\s\S]*Cost: machine \$0\.\d{4} so far \(estimate\), model \$0\.0100/);
  await messageAgent({ agent_id: id, message: 'ECHO SEEDFOLLOWUP' }, deps);
  assert.match(await f.wait(deps, id), /model \$0\.0200/);
  await f.stop(deps, id);
  const r = deps.jobs.read(id);
  assert.equal(r.outcome, 'done');
  assert.equal(r.model_usd, 0.02);
  assert.ok(r.machine_usd > 0 && r.machine_s > 0 && r.deleted && r.start_ms >= 0);
  assert.deepEqual(r.placements.map((p) => [p.provider, p.code]), [['instabox', 'ok']]);
  for (const file of await files(f.dir)) {
    const body = await readFile(file, 'utf8');
    for (const seed of ['SEEDPROMPT', 'SEEDFOLLOWUP', 'SEEDDESC', 'SEEDKEY', 'SEEDTOKEN']) assert.ok(!body.includes(seed), `${seed} in ${file}`);
    assert.equal((await stat(file)).mode & 0o777, 0o600, file);
  }
  assert.equal((await stat(f.dir)).mode & 0o777, 0o700);

  const saved = text(await resultAgent({ agent_id: id }, f.server('owner2')));
  assert.match(saved, /status: done, from the job file/);
  assert.match(saved, /reply text is not kept[\s\S]*Next step: git fetch origin cloudy-cloud\//);
  assert.match(text(await resultAgent({ agent_id: '00000000' }, f.server())), /not open/i);
});

test('a price or model cost that is not known reads unknown, never 0', async () => {
  assert.equal(pricePerHour({ provider: 'e2b', machine: 'linux' }), null);
  assert.equal(pricePerHour({ provider: 'instabox', machine: 'macos' }), null);
  const f = await setup({ provider: 'fake' }), deps = f.server();
  const id = f.idOf(await f.start(deps));
  assert.match(await f.wait(deps, id), /Cost: machine unknown \(estimate\), model \$0\.0100/);
  await f.stop(deps, id);
  assert.equal(deps.jobs.read(id).machine_usd, null);
  const h = createJobs(f.env).track({ id: 'aaaaaaaa', branch: 'cloudy-cloud/aaaaaaaa', profile: { name: 'glm', model: 'z-ai/glm' } });
  assert.match(h.costLine({ final: { total_cost_usd: 5 } }), /model unknown/);
  const out = jobsCommand(['--json'], { env: f.env }).out;
  assert.equal(JSON.parse(out).totals.unknown_cost, 2);
});

test('a damaged file is skipped, and a dead owner shows as unknown', async () => {
  const f = await setup(), jobs = createJobs(f.env);
  jobs.track({ id: 'bbbbbbbb', branch: 'cloudy-cloud/bbbbbbbb', origin: 'https://github.com/test/repo.git' });
  await writeFile(join(f.dir, 'cccccccc.json'), '{"id":');
  await writeFile(join(f.dir, 'dddddddd.json'), '{"id":"dddddddd","prompt":"x"}');
  assert.deepEqual(jobs.list().map((r) => r.id), ['bbbbbbbb']);
  const shown = jobsCommand(['--since', '7d', '--repo', 'test/repo'], { env: f.env, alive: () => false }).out;
  assert.match(shown, /unknown \(its session ended\)[\s\S]*1 job, 1 with unknown cost/);
  assert.match(jobsCommand(['--since', 'week'], { env: f.env }).err, /Next step:/);
});

test('pruning keeps the newest records and never an open job', async () => {
  const f = await setup();
  let t = 1000;
  const open = createJobs(f.env, { keep: 2, now: () => t++ });
  const track = (jobs, id) => jobs.track({ id, branch: `cloudy-cloud/${id}` });
  track(open, '11111111');
  const closed = track(open, '22222222');
  closed.event({ type: 'status', status: 'stopped' });
  track(open, '33333333');
  track(open, '44444444');
  assert.deepEqual(open.list().map((r) => r.id), ['44444444', '33333333', '11111111']);
});

test('the check outcome is recorded from the turn result, without the command or its output', async () => {
  const f = await setup(), deps = f.server();
  const id = f.idOf(await f.start(deps, { prompt: 'EDIT', check: 'echo SEED""OUTPUT; grep -q SEEDCHECK a.txt || test -f a.txt', check_rounds: 0 }));
  await f.wait(deps, id);
  const { check } = deps.open.get(id).result;
  assert.equal(check.status, 'passed');
  assert.deepEqual(deps.jobs.read(id).check, { status: 'passed', sha: check.sha, rounds: 0 });
  await f.stop(deps, id);
  for (const file of await files(f.dir)) {
    const body = await readFile(file, 'utf8');
    for (const seed of ['SEEDCHECK', 'SEEDOUTPUT', 'SEED""OUTPUT', 'a.txt']) assert.ok(!body.includes(seed), `${seed} in ${file}`);
  }
  assert.match(text(await resultAgent({ agent_id: id }, f.server('owner2'))), new RegExp(`check: passed at ${check.sha}, 0 rounds`));
});

test('a failed check is recorded as failed', async () => {
  const f = await setup(), deps = f.server();
  const id = f.idOf(await f.start(deps, { prompt: 'EDIT', check: 'exit 1', check_rounds: 0 }));
  await f.wait(deps, id);
  const { check } = deps.open.get(id).result;
  assert.deepEqual(deps.jobs.read(id).check, { status: 'failed', sha: check.sha, rounds: 0 });
  await f.stop(deps, id);
});

test('model cost keeps the latest total of each session and sums different sessions', async () => {
  const f = await setup();
  const h = createJobs(f.env).track({ id: 'eeeeeeee', branch: 'cloudy-cloud/eeeeeeee' });
  const run = (session_id, total_cost_usd) => h.costLine({ final: { session_id, total_cost_usd } });
  assert.match(run('s1', 0.0085), /model \$0\.0085/);
  assert.match(run('s1', 0.0095), /model \$0\.0095/);
  assert.match(run('s2', 0.02), /model \$0\.0295/);
  assert.match(run('s1', 0.0105), /model \$0\.0305/);
  assert.match(run('s1', undefined), /model unknown/);
  assert.match(run('s1', 0.0115), /model unknown/);
});

test('jobs <id> refuses a run ID and an unknown job id, each with a next step', async () => {
  const f = await setup();
  createJobs(f.env).track({ id: 'ffffffff', branch: 'cloudy-cloud/ffffffff' });
  const runId = '123e4567-e89b-12d3-a456-426614174000';
  assert.deepEqual(jobsCommand([runId], { env: f.env }), { code: 2, err: `${runId} is a run ID, not a job ID.\nNext step: cloudycloud resume ${runId}` });
  const missing = jobsCommand(['00000000'], { env: f.env });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No job record for 00000000\.\nNext step: run cloudycloud jobs/);
  assert.equal(jobsCommand(['ffffffff'], { env: f.env }).code, 0);
});
