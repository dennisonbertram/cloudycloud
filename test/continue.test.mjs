import './tmp-cleanup.mjs';
// on_loss "continue" (docs/ROUTER.md B5) and what a loss that is not continued says (B6). The machines are fakes whose
// commands really run; `lose` makes one disappear: its commands, the listing and connect all say it is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeProvider, setGithub } from './fake-provider.mjs';
import { createStartQueue } from '../src/limits.mjs';
import { createJobs } from '../src/jobs.mjs';
import { readCheckpoint, recoverFromCheckpoint, saveCheckpoint } from '../src/recovery.mjs';
import { cancelTask, listAgents, messageAgent, recoverAgent, resultAgent, runSubagent, stopAgents, waitAgents } from '../src/run-subagent.mjs';

const exec = promisify(execFile);
const sh = (cwd, cmd) => exec('sh', ['-c', cmd], { cwd }).then((r) => r.stdout.trim());
const text = (r) => r.content[0].text;
const COMMIT = 'git add -A && git -c user.name=x -c user.email=x@x commit -qm';
const PUSH = (name) => `echo ${name} > ${name}.txt && ${COMMIT} ${name} && git push -q origin HEAD`;
const gone = () => Object.assign(new Error('machine not found'), { code: 'not_found' });
const until = async (ok) => { for (let i = 0; i < 1000; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('condition not reached'); };

// turns: one entry per worker turn, over all machines: { run: shell in the checkout, lose: true | 'unreachable', before }.
async function setup(turns, { names = ['a'], env = {}, caps = {} } = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'cc-repo-'));
  await sh(repo, 'git init -q -b main && git config user.name t && git config user.email t@t && echo orig > a.txt && git add -A && git commit -qm init && git remote add origin https://github.com/test/repo.git');
  const github = await mkdtemp(join(tmpdir(), 'cc-github-'));
  const bare = join(github, 'test', 'repo.git'), state = await mkdtemp(join(tmpdir(), 'cc-state-'));
  await mkdir(join(github, 'test'));
  await sh(github, `git init -q --bare -b main ${bare}`);
  setGithub(github);
  // The host reads and fetches the branch from origin too.
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${github}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' });
  const x = { repo, bare, prompts: [], deadlines: [], creates: [], boxes: [], turns: [...turns] };
  x.providers = names.map((name) => {
    const p = createFakeProvider({ FAKE_API_KEY: 'k' }, { name, ...caps[name] });
    const create = p.create;
    p.create = async (opts) => {
      x.creates.push({ name, opts });
      await x.onCreate?.(x.creates.length, p, opts);
      const box = await create(opts);
      x.boxes.push(box);
      const run = box.commands.run, write = box.files.write;
      let lost;
      const check = () => { if (lost === 'unreachable') throw Object.assign(new Error('connection timed out'), { code: 'transient' }); if (lost) throw gone(); };
      box.lose = (how) => { lost = how; if (how === true) p.machines.delete(box.id); };
      box.files.write = async (path, data) => { check(); if (path.endsWith('prompt.txt')) x.prompts.push(String(data)); return write(path, data); };
      box.commands.run = async (cmd, o) => {
        check();
        if (cmd.includes('CHECK_EXIT') && x.onCheck) { await x.onCheck(box); check(); }
        if (cmd.startsWith('gh pr') && x.onGh) return x.onGh(cmd, box);
        if (!/ -p /.test(cmd)) return run(cmd, o);
        x.deadlines.push(/CLOUDY_CLOUD_TURN_DEADLINE=(\S+)/.exec(cmd)[1]);
        const turn = x.turns.shift() ?? {};
        await turn.before?.(box);
        if (turn.run) await run(turn.run, { cwd: o.cwd, timeoutMs: 5000 });
        if (turn.lose) { box.lose(turn.lose); check(); }
        return run(cmd, o);
      };
      return box;
    };
    p.connect = async (id) => { p.log.connect.push(id); if (!p.machines.has(id)) throw gone(); return x.boxes.find((b) => b.id === id); };
    return p;
  });
  const envs = { ANTHROPIC_API_KEY: 'sk-test-secret-123', GH_TOKEN: 'ghp_secret', CLOUDY_CLOUD_PROXY_SECRETS: 'ANTHROPIC_API_KEY', CLOUDY_CLOUD_PROFILES: '/nonexistent/profiles.json', CLOUDY_CLOUD_MCP: '/nonexistent-mcp.json', CLOUDY_CLOUD_RECOVERY: join(state, 'recovery'), CLOUDY_CLOUD_JOBS: join(state, 'jobs'), ...env };
  x.events = [];
  x.deps = { provider: x.providers[0], providers: x.providers, open: new Map(), tasks: new Map(), cwd: repo, owner: 'owner-1', env: envs, jobs: createJobs(envs, { owner: 'owner-1' }), events: (e) => x.events.push(e), queue: createStartQueue({ sleep: async () => {}, quotaRetryMs: 1, quotaGiveUpMs: 0 }), autofixPollMs: 5, autofixGraceMs: 20, sleep: async () => { x.slept = (x.slept ?? 0) + 1; await x.onSleep?.(x.slept); } };
  x.start = async (args = {}) => text(await runSubagent({ description: 'd', prompt: 'build it', ...args }, x.deps)).match(/agent_id: ([0-9a-f]{8})/)[1];
  x.wait = async (id) => { await waitAgents({ agent_ids: [id], timeout_seconds: 60 }, x.deps); return x.deps.open.get(id); };
  x.go = async (args) => { const id = await x.start(args); const a = await x.wait(id); return { id, a, result: a.result.text }; };
  x.say = async (id, message) => { await messageAgent({ agent_id: id, message }, x.deps); const a = await x.wait(id); return { id, a, result: a.result.text }; };
  x.tip = (id) => sh(bare, `git rev-parse cloudy-cloud/${id}`);
  x.live = () => x.providers.reduce((n, p) => n + p.machines.size, 0);
  return x;
}
const CONTINUE = { on_loss: 'continue' };
const copyCall = (result) => JSON.parse(/call cloud_agent with:\n(\{.*\})$/m.exec(result)[1]);

test('first turn, nothing pushed, one provider: one new machine starts from the original uncommitted edits', async () => {
  const x = await setup([{ lose: true }, { run: `cp a.txt seen.txt && ${PUSH('second')}` }]);
  await sh(x.repo, 'echo uncommitted > a.txt');
  const id = await x.start(CONTINUE);
  await until(() => x.prompts.length === 1);
  const start = x.deps.open.get(id).sha;
  await sh(x.repo, 'echo edited-later > a.txt'); // the replacement must not pick this up
  const a = await x.wait(id);
  assert.equal(x.creates.length, 2);
  assert.equal(a.result.error, false);
  assert.equal(a.status, 'idle');
  assert.equal(await sh(x.bare, `git show cloudy-cloud/${id}:seen.txt`), 'uncommitted');
  assert.match(a.result.text, new RegExp(`continued once on a new machine on a from commit ${start} \\(the original start`));
  assert.match(x.prompts[1], new RegExp(`at commit ${start}`));
  assert.match(x.prompts[1], /previous worker on this job was lost[\s\S]*conversation is gone[\s\S]*may already have happened[\s\S]*check what is already done[\s\S]*The task:\n\nbuild it$/);
  assert.equal(a.turn.n, 1, 'the same turn goes on');
  const box = x.providers[0].log.cmds.filter((c) => c.id === a.sandbox.id && / -p /.test(c.cmd));
  assert.doesNotMatch(box[0].cmd, /--resume/);
});

test('loss after a push starts from the tip on origin, and the route, list and job file say so', async () => {
  const x = await setup([{ run: PUSH('one'), lose: true }, { run: `ls > seen.txt && ${PUSH('two')}` }], { names: ['a', 'b'] });
  let tip;
  x.onCreate = async (n) => { if (n === 2) tip = (await sh(x.bare, "git for-each-ref --format='%(objectname)' refs/heads/cloudy-cloud")); };
  const { id, a, result } = await x.go({ ...CONTINUE, prompt: 'build it PRIVATE-PROMPT' });
  assert.equal(x.creates.length, 2);
  assert.match(await sh(x.bare, `git show cloudy-cloud/${id}:seen.txt`), /one\.txt/);
  assert.match(result, new RegExp(`from commit ${tip} \\(the tip of origin cloudy-cloud/${id}\\)`));
  assert.match(x.prompts[1], /the last commit it pushed/);
  const listed = await listAgents({}, x.deps);
  assert.match(text(listed), new RegExp(`continued once from pushed commit ${tip.slice(0, 7)}`));
  const { route } = listed.structuredContent.agents[0];
  assert.deepEqual(route.continued, { reason: 'machine_gone', lost_provider: 'a', from_commit: tip });
  assert.match(route.reason, /continued once/);
  assert.ok(x.events.some((e) => e.type === 'progress' && /continued once from pushed commit/.test(e.text)));
  const job = x.deps.jobs.read(id);
  assert.deepEqual(job.continued, { reason: 'machine_gone', sha: tip });
  assert.equal(job.outcome, 'done');
  assert.equal(job.placements.length, 2);
  assert.notEqual(job.base_sha, tip, 'the job keeps its own start commit');
  assert.equal(job.model_usd, null, 'the lost run reported no cost, so the job total is unknown');
  assert.doesNotMatch(await readFile(join(x.deps.jobs.dir, `${id}.json`), 'utf8'), /PRIVATE-PROMPT|on_loss/);
  assert.equal(a.sandbox.id, x.boxes[1].id);
});

test('max_minutes keeps counting over a continuation: the time of the lost machine stays used', async () => {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try {
    const x = await setup([{ before: () => { offset = 20 * 60_000; }, lose: true }, { run: PUSH('two') }]);
    const { a } = await x.go({ ...CONTINUE, max_minutes: 60 });
    assert.equal(x.creates.length, 2);
    assert.equal(a.result.error, false);
    const ttl = x.creates[1].opts.ttlSeconds;
    assert.ok(ttl <= 40 * 60 && ttl > 39 * 60, `the new machine gets the 40 minutes left: ${ttl}`);
    assert.ok(a.capUsedMs >= 20 * 60_000, 'a later recovery sees the time already used');
    assert.equal(a.capShort, false, 'the end is the cap, not a short machine lifetime');
    await stopAgents({ agent_ids: [a.id] }, x.deps);
  } finally { Date.now = real; }
});

test('a recovery after the job was closed keeps the time cap and on_loss, and says that no check runs', async () => {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try {
    const x = await setup([{ run: PUSH('one') }, { run: PUSH('two') }], { names: ['a', 'b'] });
    const { id } = await x.go({ ...CONTINUE, max_minutes: 60, check: 'true' });
    offset = 20 * 60_000;
    await stopAgents({ agent_ids: [id] }, x.deps);
    assert.equal(x.deps.open.has(id), false);
    assert.match(text(await recoverAgent({ agent_id: id, provider: 'b', message: 'go on' }, x.deps)), /check command of the job was not saved/);
    const a = await x.wait(id);
    const ttl = x.creates[1].opts.ttlSeconds;
    assert.ok(ttl <= 40 * 60 && ttl > 39 * 60, `40 minutes were left: ${ttl}`);
    assert.equal(a.maxMinutes, 60);
    assert.equal(a.onLoss, 'continue');
    await stopAgents({ agent_ids: [id] }, x.deps);
    offset = 55 * 60_000;
    const late = await recoverAgent({ agent_id: id, provider: 'a', message: 'go on' }, x.deps);
    assert.equal(late.isError, true);
    assert.match(text(late), /used up its 60-minute cap/);
  } finally { Date.now = real; }
});

test('without on_loss, a machine that is unreachable and then confirmed gone is reported lost, not retained', async () => {
  const x = await setup([{ before: (box) => x.providers[0].machines.delete(box.id), lose: 'unreachable' }]);
  const { id, a, result } = await x.go();
  assert.equal(a.status, 'failed');
  assert.match(result, /confirmed gone: a no longer lists it. No pushed commit is confirmed[^]*Next step: call cloud_agent again to start the job over/);
  assert.doesNotMatch(result, /sandbox is retained|remains tracked|remains open/);
  assert.equal(x.deps.jobs.read(id).outcome, 'lost');
  assert.equal(x.creates.length, 1);
  const y = await setup([{ run: PUSH('one') }, { before: (box) => y.providers[0].machines.delete(box.id), lose: 'unreachable' }]);
  const first = await y.go();
  assert.match((await y.say(first.id, 'more')).result, new RegExp(`Next step: call cloud_agent again with base "cloudy-cloud/${first.id}"`));
});

test('the machine cost covers both machines', async () => {
  const env = { CLOUDY_CLOUD_JOBS: await mkdtemp(join(tmpdir(), 'cc-jobs-')) };
  let now = 1_000_000;
  const a = { id: 'deadbeef', branch: 'cloudy-cloud/deadbeef', origin: 'https://github.com/o/r', kind: { label: 'linux' }, sha: 'a'.repeat(40) };
  const jobs = createJobs(env, { now: () => now });
  const job = jobs.track(a), create = job.creating(async () => ({}));
  await create({}, {}, {}, { name: 'instabox' });
  now += 3_600_000;
  job.continued({ sha: 'b'.repeat(40), pushed: true });
  now += 600_000; // no machine: free
  await create({}, {}, {}, { name: 'instabox' });
  now += 3_600_000;
  job.deleted();
  const r = jobs.read(a.id);
  assert.equal(r.machine_s, 7200);
  assert.ok(Math.abs(r.machine_usd - 2 * r.usd_per_hour) < 1e-9);
  assert.equal(r.pushed_sha, 'b'.repeat(40));
});

test('a loss in a follow-up turn continues with that message', async () => {
  const x = await setup([{ run: PUSH('one') }, { run: PUSH('two'), lose: true }, { run: `ls > seen.txt && ${PUSH('three')}` }, {}]);
  const { id } = await x.go(CONTINUE);
  const { a, result } = await x.say(id, 'now add tests');
  assert.equal(x.creates.length, 2);
  assert.equal(a.result.error, false);
  assert.match(x.prompts[2], /follow-up message[\s\S]*now add tests$/);
  assert.doesNotMatch(x.prompts[2], /build it/);
  assert.match(await sh(x.bare, `git show cloudy-cloud/${id}:seen.txt`), /two\.txt/);
  assert.match(result, /continued once on a new machine/);
  const again = await x.say(id, 'and docs');
  assert.equal(again.a.status, 'idle');
  assert.equal(x.prompts[3], 'and docs', 'a later turn is an ordinary follow-up');
  assert.doesNotMatch(again.result, /The job continued once/);
});

test('a second loss stops the job', async () => {
  const x = await setup([{ lose: true }, { run: PUSH('one'), lose: true }]);
  const { id, a, result } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 2);
  assert.equal(a.status, 'failed');
  assert.match(result, /not continued: it was already continued once/);
  assert.match(result, /is confirmed gone/);
  const call = copyCall(result);
  assert.deepEqual(call, { description: 'd', prompt: 'build it', on_loss: 'continue', base: await x.tip(id) });
  assert.equal(x.deps.jobs.read(id).outcome, 'lost');
});

test('an unconfirmed loss is unknown, not retried, and the given call starts a copy on a new branch', async () => {
  for (const args of [CONTINUE, {}]) {
    for (const [label, change] of [
      ['incomplete listing', (p) => { const list = p.list; p.list = async (l, o) => { o?.onError?.(new Error('page 2 failed')); return list(l, o); }; }],
      ['connect succeeds', (p) => { p.connect = async (id) => ({ id }); }],
    ]) {
      const x = await setup([{ run: PUSH('one'), lose: true }, { run: `ls > seen.txt && ${PUSH('copy')}` }]);
      change(x.providers[0]);
      const { id, a, result } = await x.go({ ...args, request_id: 'job-1' });
      const tip = await x.tip(id);
      assert.equal(x.creates.length, 1, label);
      assert.match(result, /unknown, not retried/, label);
      assert.match(result, /may still be running/, label);
      assert.doesNotMatch(result, /sandbox is confirmed gone/, label);
      assert.match(result, new RegExp(`Last commit on origin cloudy-cloud/${id}: ${tip}`), label);
      assert.equal(a.status, 'idle', 'the agent stays open so its machine can still be deleted');
      assert.equal(x.boxes[0].killed, false);
      assert.equal(x.deps.jobs.read(id).outcome, 'unknown');
      const call = copyCall(result);
      assert.equal(call.base, tip);
      assert.equal(call.request_id, undefined);
      const copy = await x.go(call);
      assert.notEqual(copy.id, id);
      assert.match(await sh(x.bare, `git show cloudy-cloud/${copy.id}:seen.txt`), /one\.txt/);
      assert.equal(await x.tip(id), tip);
    }
  }
});

test('a machine that is still listed while its provider deletes it is looked at again, then continued', async () => {
  const x = await setup([{ run: PUSH('one'), lose: 'unreachable' }, { run: PUSH('two') }]);
  x.onSleep = (n) => { if (n === 3) x.providers[0].machines.delete(x.boxes[0].id); };
  const { a } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 2);
  assert.equal(x.slept, 3);
  assert.equal(a.result.error, false);
});

test('an unreachable machine that is still listed is unknown; one that is confirmed gone is continued', async () => {
  const x = await setup([{ lose: 'unreachable' }]);
  const { id, result } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 1);
  assert.match(result, /unknown, not retried: the original machine is still listed/);
  assert.match(result, new RegExp(`No commit was pushed to origin cloudy-cloud/${id}`));
  const y = await setup([{ before: (box) => y.providers[0].machines.delete(box.id), lose: 'unreachable' }, { run: PUSH('one') }]);
  assert.equal((await y.go(CONTINUE)).a.result.error, false);
  assert.equal(y.creates.length, 2);
});

test('a tip that does not descend from the start is refused', async () => {
  const x = await setup([{ run: `git checkout -q --orphan other && ${COMMIT} other && git push -q origin HEAD:refs/heads/$(git config --get-regexp 'branch\\..*\\.merge' | sed 's,.*refs/heads/,,')`, lose: true }]);
  const { id, a, result } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 1);
  assert.equal(a.status, 'failed');
  assert.match(result, new RegExp(`is at ${await x.tip(id)}, which does not descend from`));
});

test('a branch that disappeared after a confirmed push, or a start commit that is gone, is refused', async () => {
  const x = await setup([{ run: PUSH('one') }, { before: () => sh(x.bare, 'git branch -D $(git for-each-ref --format="%(refname:short)" refs/heads/cloudy-cloud)'), lose: true }]);
  const { id } = await x.go(CONTINUE);
  assert.match((await x.say(id, 'more')).result, /was pushed to .* earlier, but the branch is no longer on origin/);
  assert.equal(x.creates.length, 1);
  const y = await setup([{ before: () => sh(y.repo, 'git gc -q --prune=now'), lose: true }]);
  await sh(y.repo, 'echo uncommitted > a.txt');
  assert.match((await y.go(CONTINUE)).result, /no longer in the local repo, so the same start cannot be rebuilt/);
  assert.equal(y.creates.length, 1);
});

test('stop during confirmation starts nothing', async () => {
  const x = await setup([{ lose: true }]);
  const p = x.providers[0], list = p.list;
  let release, listing = false;
  const id = await x.start(CONTINUE);
  p.list = async (...args) => { listing = true; await new Promise((r) => { release = r; }); return list(...args); };
  await until(() => listing);
  await stopAgents({ agent_ids: [id] }, x.deps);
  release();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(x.creates.length, 1);
  assert.equal(x.live(), 0);
  assert.equal(x.deps.open.size, 0);
});

test('stop, or cancelling a follow-up, during the replacement create leaves no machine', async () => {
  for (const followUp of [false, true]) {
    const x = await setup(followUp ? [{ run: PUSH('one') }, { lose: true }] : [{ lose: true }]);
    let release;
    x.onCreate = (n) => (n === 2 ? new Promise((r) => { release = r; }) : undefined);
    const id = await x.start(CONTINUE);
    let ended;
    if (followUp) {
      await x.wait(id);
      await messageAgent({ agent_id: id, message: 'more' }, x.deps);
      await until(() => release);
      ended = cancelTask(x.deps.open.get(id).turn.id, { ...x.deps, cancelWaitMs: 2000 });
    } else {
      await until(() => release);
      ended = stopAgents({ agent_ids: [id] }, x.deps);
    }
    release();
    await ended;
    await until(() => x.deps.open.size === 0);
    assert.equal(x.creates.length, 2);
    assert.equal(x.live(), 0);
    assert.equal(x.boxes[1].killed, true);
    assert.equal(x.prompts.length, followUp ? 2 : 1, 'the replacement worker never ran');
  }
});

test('a replacement that waits for a machine slot ends at the time limit of the job', async () => {
  const real = Date.now;
  let full = false;
  try {
    const x = await setup([{ before: () => {
      const a = [...x.deps.open.values()][0], record = a.job.continued;
      a.deleteAt = Date.now() + 150_000; // a replacement may start in the next 90 seconds
      a.job.continued = (...args) => { Date.now = () => real() + 89_000; return record(...args); };
      full = true;
    }, lose: true }]);
    x.deps.queue = createStartQueue({ sessionMax: () => 1, sessionCount: () => (full ? 1 : 0) });
    const { a, result } = await x.go(CONTINUE);
    assert.equal(x.creates.length, 1);
    assert.equal(a.status, 'failed');
    assert.match(result, /No replacement machine was ready before the time limit/);
  } finally { Date.now = real; }
});

test('a recovered job that was already continued is not continued again, and keeps the notice about its check', async () => {
  const x = await setup([{ run: PUSH('one'), lose: true }, {}, {}], { names: ['a', 'b'] });
  const { id } = await x.go({ ...CONTINUE, check: 'true' });
  assert.equal(x.creates.length, 2);
  const saved = await readCheckpoint(x.deps.env, id);
  assert.equal(saved.onLoss, undefined);
  assert.equal(saved.checked, true);
  await stopAgents({ agent_ids: [id] }, x.deps);
  const other = x.creates[1].name === 'a' ? 'b' : 'a';
  await recoverAgent({ agent_id: id, provider: other, message: 'go on' }, x.deps);
  assert.equal((await x.wait(id)).onLoss, undefined);
  assert.equal((await readCheckpoint(x.deps.env, id)).checked, true);
});

test('the machine and turn deadlines are not reset', async () => {
  const hour = 3_600_000;
  let ends;
  const x = await setup([{ before: async () => { await new Promise((r) => setTimeout(r, 20)); const a = [...x.deps.open.values()][0]; ends = a.deleteAt -= 5 * hour; }, lose: true }, { run: PUSH('one') }]);
  const { a } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 2);
  assert.equal(x.creates[0].opts.ttlSeconds, 6 * 3600);
  assert.ok(x.creates[1].opts.ttlSeconds <= 3600);
  assert.ok(a.deleteAt <= ends);
  assert.equal(x.deadlines.length, 2);
  assert.equal(x.deadlines[1], x.deadlines[0], 'the turn still ends when the lost one would have');

  const y = await setup([{ before: () => { [...y.deps.open.values()][0].deleteAt = Date.now() + 60_000; }, lose: true }]);
  assert.match((await y.go(CONTINUE)).result, /its machine time ends at .* a replacement does not extend it/);
  assert.equal(y.creates.length, 1);
});

test('the check runs on the replacement, also when it had nothing to add or the machine was lost during the check', async () => {
  const x = await setup([{ run: PUSH('one'), lose: true }, {}]);
  const r = await x.go({ ...CONTINUE, check: 'test -f one.txt' });
  assert.equal(x.creates.length, 2);
  assert.equal(r.a.result.check.status, 'passed');
  assert.equal(r.a.result.check.sha, await x.tip(r.id));
  assert.match(r.result, /^Check passed/);
  const y = await setup([{ run: PUSH('one') }, {}]);
  y.onCheck = (box) => { if (box === y.boxes[0]) box.lose(true); };
  const s = await y.go({ ...CONTINUE, check: 'test -f one.txt' });
  assert.equal(y.creates.length, 2);
  assert.equal(s.a.result.check.status, 'passed');
});

test('the replacement counts toward CLOUDY_CLOUD_MAX_MACHINES and a failed one is reported with the copy call', async () => {
  const x = await setup([{ lose: true }], { names: ['a', 'b'] });
  x.onCreate = (n) => { if (n > 1) throw Object.assign(new Error('full'), { code: 'machine_no_capacity' }); };
  const { a, result } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 3, 'one placement over the two providers');
  assert.equal(a.status, 'failed');
  assert.match(result, /not continued: the replacement machine could not be started/);
  assert.equal(copyCall(result).prompt, 'build it');

  let release;
  const env = { CLOUDY_CLOUD_MAX_MACHINES: '1' };
  const y = await setup([{ lose: true }, { before: () => new Promise((r) => { release = r; }) }, {}], { env });
  delete y.deps.queue; // the server's own queue, which applies the cap
  // Another job takes the only place while the loss is being confirmed.
  let other;
  const p = y.providers[0], list = p.list;
  p.list = async (...args) => { if (!other && y.prompts.length === 1) other = { id: 'other', status: 'running', sandbox: {}, kind: {} }, y.deps.open.set('other', other); return list(...args); };
  const id = await y.start(CONTINUE);
  await until(() => y.deps.open.get(id).status === 'queued');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(y.creates.length, 1, 'the replacement waits for a free place');
  y.deps.open.delete('other');
  y.deps.queue.poke();
  await until(() => release);
  release();
  await y.wait(id);
  assert.equal(y.creates.length, 2);
});

test('a job with keys kept off its machine never continues on a provider that would put them there', async () => {
  const x = await setup([{ before: () => { x.providers[0].caps.hasProxySecrets = false; }, lose: true }]);
  const { a } = await x.go(CONTINUE);
  assert.equal(x.creates.length, 1);
  assert.equal(a.status, 'failed');
  assert.match(a.result.text, /keys kept off it/);
});

test('a loss during autofix is confirmed and continued too', async () => {
  const x = await setup([{ run: PUSH('one') }, {}]);
  x.onGh = (cmd, box) => { if (box === x.boxes[0]) { box.lose(true); throw gone(); } throw Object.assign(new Error('exit'), { exitCode: 1, stdout: '', stderr: 'HTTP 502' }); };
  const { a, result } = await x.go({ ...CONTINUE, autofix: true });
  assert.equal(x.creates.length, 2);
  assert.equal(a.status, 'idle');
  assert.match(result, /continued once on a new machine[\s\S]*Autofix stopped: gh could not create a pull request/);
});

test('without on_loss a confirmed loss is reported as before', async () => {
  const x = await setup([{ run: PUSH('one'), lose: true }]);
  const { id, a, result } = await x.go();
  assert.equal(x.creates.length, 1);
  assert.equal(a.status, 'failed');
  assert.match(result, /The sandbox is confirmed gone before the safety push/);
  assert.doesNotMatch(result, /not retried|continued/);
  assert.equal(x.deps.jobs.read(id).outcome, 'lost');
  assert.equal('continued' in x.deps.jobs.read(id), false);
  assert.equal((await resultAgent({ agent_id: id }, x.deps)).structuredContent.route.continued, undefined);
});

test('on_loss takes only "continue" and works for workers only', async () => {
  const x = await setup([]);
  for (const args of [{ on_loss: 'retry' }, { on_loss: true }, { on_loss: 'continue', role: 'coordinator' }]) {
    const r = await runSubagent({ description: 'd', prompt: 'p', ...args }, x.deps);
    assert.equal(r.isError, true);
    assert.match(text(r), /on_loss[\s\S]*Next step:/);
  }
  assert.equal(x.creates.length, 0);
});

test('recovery uses the credential mode the job started with, and today\'s settings for an old checkpoint', async () => {
  const x = await setup([{ run: PUSH('one') }]);
  const { id } = await x.go();
  const saved = await readCheckpoint(x.deps.env, id);
  assert.equal(saved.keysOffMachine, true);
  await assert.rejects(saveCheckpoint(x.deps.env, { ...saved, keysOffMachine: 'yes' }), /credential mode/);
  const { keysOffMachine, ...old } = saved;
  let starts = 0;
  const recover = (record, oldKeysOff, newKeysOff) => saveCheckpoint(x.deps.env, record).then(() => recoverFromCheckpoint({ agent_id: id, provider: 'z', message: 'go on' }, {
    env: x.deps.env, cwd: x.repo, verifyCheckpoint: async () => ({ ok: true, sha: record.checkpointSha }),
    providers: [{ name: 'a', caps: { hasProxySecrets: oldKeysOff }, list: async () => [], connect: async () => { throw gone(); } }, { name: 'z', caps: { hasProxySecrets: newKeysOff } }],
    startRecovery: async (_r, _p, control) => { starts++; await control.release(); return { content: [{ type: 'text', text: 'started' }] }; },
  }));
  // The setting changed after the start: the provider now says keys go on the machine, the job says they do not.
  assert.match(text(await recover(saved, false, false)), /started with keys kept off it/);
  assert.match(text(await recover(old, true, false)), /started with keys kept off it/);
  assert.equal(starts, 0);
  assert.equal((await recover(saved, false, true)).isError, undefined);
  assert.equal((await recover(old, false, false)).isError, undefined);
  assert.equal((await recover({ ...saved, keysOffMachine: false }, true, false)).isError, undefined);
  assert.equal(starts, 3);
  assert.ok((await readdir(x.deps.env.CLOUDY_CLOUD_RECOVERY)).includes(`${id}.json`));
});
