import './tmp-cleanup.mjs';
// docs/ROUTER.md D4: max_minutes caps the whole job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createStartQueue } from '../src/limits.mjs';
import { createJobs } from '../src/jobs.mjs';
import { capArg, capTip, carryCap, machineSeconds, startCap } from '../src/job-cap.mjs';
import { explainSubagent, getTask } from '../src/run-subagent.mjs';
import { fixture, text, tick, until, COMMIT } from './worker-fixture.mjs';

const MIN = 60_000;
const isTurn = (cmd) => cmd.includes('claude -p');
const isSave = (cmd) => cmd.includes('RESCUE_SAVED');
// Runs fn with a clock that c.skip(minutes) moves on.
async function clock(fn) {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try { await fn({ skip: (minutes) => { offset += minutes * MIN; } }); } finally { Date.now = real; }
}
const cutTurn = () => { throw Object.assign(new Error('command timed out'), { stdout: '', stderr: 'timed out' }); }; // what a provider throws at the turn limit

test('max_minutes is validated, and must fit the provider', async () => {
  for (const bad of [14, 0, -1, 15.5, '60', null, NaN]) assert.match(capArg(bad).error, /invalid max_minutes[^]*Next step:/, String(bad));
  assert.deepEqual([capArg(undefined).minutes, capArg(15).minutes], [undefined, 15]);
  const x = await fixture();
  assert.match(text(await x.call({ max_minutes: 5 })), /invalid max_minutes[^]*Next step: call cloud_agent again with max_minutes 15/);
  const r = await x.call({ max_minutes: 1441 });
  assert.match(text(r), /longer than a fake machine can live\.\nNext step: call cloud_agent again with max_minutes 1440 or less/);
  assert.equal(x.provider.log.create.length, 0);
  assert.notEqual((await explainSubagent({ prompt: 'x', description: 'd', max_minutes: 60 }, x.deps)).structuredContent.status, 'ineligible');
});

test('the next step names a rescue branch only when no turn ran after it was saved', () => {
  const a = { branch: 'work', rescue: { branch: 'rescue' }, rescueOld: false };
  assert.equal(capTip(a, { sha: 'abc' }), 'rescue');
  assert.equal(capTip({ ...a, rescueOld: true }, { sha: 'abc' }), 'work');
});

test('the machine deadline and the turn limit come from max_minutes', async () => {
  const x = await fixture();
  const id = await x.start({ max_minutes: 20 });
  await x.wait(id);
  assert.equal(x.provider.log.create[0].ttlSeconds, 1200);
  const a = x.deps.open.get(id);
  assert.equal(a.capAt, a.deleteAt);
  const turn = x.g.cmds.find((c) => isTurn(c.cmd));
  assert.ok(turn.timeoutMs <= 15 * MIN && turn.timeoutMs > 14 * MIN, `the turn ends 5 minutes before the cap: ${turn.timeoutMs}`);
  assert.ok(turn.cmd.includes(`This turn ends at ${new Date(a.workUntil).toISOString().slice(0, 16)}`));
  assert.ok(a.idleTimer._idleTimeout <= 15 * MIN, 'the idle timer fires at the cap when that is sooner');
  assert.equal((await x.result(id)).structuredContent.max_minutes, 20);
  // A longer cap than the standard 6 hours is honoured; the user's own CLOUDY_CLOUD_WORKER_HOURS still limits it.
  const p = { caps: { maxTtlSeconds: 86_400 } };
  assert.equal(machineSeconds({ maxMinutes: 600 }, {}, p, 21_600), 36_000);
  assert.equal(machineSeconds({ maxMinutes: 600 }, { CLOUDY_CLOUD_WORKER_HOURS: '2' }, p, 7200), 7200);
  assert.equal(machineSeconds({}, {}, p, 21_600), 21_600);
});

test('cap reached during a turn: push, save edits, delete, and say how to continue', () => clock(async (c) => {
  const jobs = createJobs(), order = [];
  const x = await fixture({ hook: async (cmd, o, run) => {
    if (cmd.includes('PUSHOK')) order.push('push');
    if (isSave(cmd)) order.push('save');
    if (!isTurn(cmd)) return;
    await run(`echo done > c.txt && ${COMMIT} part && echo half > a.txt`, { cwd: o.cwd, timeoutMs: 5000 });
    c.skip(15);
    cutTurn();
  } }, { jobs });
  const create = x.provider.create;
  x.provider.create = async (o) => { const s = await create(o), kill = s.kill; s.kill = () => { order.push('delete'); return kill(); }; return s; };
  const id = await x.start({ max_minutes: 20 });
  const t = await x.wait(id), rescue = (await x.branches()).find((b) => b.includes('-rescue-'));
  assert.deepEqual(order, ['push', 'push', 'save', 'delete']);
  assert.equal(x.provider.machines.size, 0);
  assert.equal(await x.origin(`git show cloudy-cloud/${id}:c.txt`), 'done');
  assert.equal(await x.origin(`git show ${rescue}:a.txt`), 'half');
  assert.match(t, new RegExp(`status: stopped\\nThe job reached its 20-minute cap \\(max_minutes\\), so its work was ended and its machine deleted\\.\\nPushed to cloudy-cloud/${id} on origin, last commit [0-9a-f]{7}\\.\\nUncommitted edits were saved to origin ${rescue} at [0-9a-f]{7}\\.\\nNext step: call cloud_agent with base "${rescue}"`));
  assert.match(t, /The turn ended for the job's time cap \(max_minutes 20\)/);
  assert.doesNotMatch(t, /ask the agent to commit/);
  const r = (await x.result(id)).structuredContent;
  assert.deepEqual([r.status, r.error, r.cap_reached, r.preserve_worker], ['stopped', true, true, false]);
  assert.match(r.action, /^call cloud_agent with base/);
  assert.deepEqual([jobs.read(id).outcome, jobs.read(id).reason], ['failed', 'max_minutes']);
  assert.notEqual(jobs.read(id).deleted, null);
  assert.match(getTask(`cc-${id}-t1`, x.deps).error.message, /reached its 20-minute cap/, 'the task answer carries it too');
}));

test('the cap covers follow-ups: a later turn gets only what is left, and none starts after it', () => clock(async (c) => {
  const x = await fixture();
  const id = await x.start({ max_minutes: 40 });
  await x.wait(id);
  c.skip(20);
  await x.msg(id, 'true');
  await x.wait(id);
  const turns = x.g.cmds.filter((k) => isTurn(k.cmd));
  assert.ok(turns[0].timeoutMs > 28 * MIN && turns[1].timeoutMs <= 15 * MIN, turns.map((k) => k.timeoutMs).join());
  c.skip(15);
  assert.match(text(await x.msg(id, 'true')), /reached its 40-minute cap \(max_minutes\), so agent [0-9a-f]{8} takes no more messages\.\nNext step: call cloud_agent/);
  assert.equal(x.g.cmds.filter((k) => isTurn(k.cmd)).length, 2);
}));

test('an idle job that reaches its cap is saved, deleted and explained', () => clock(async (c) => {
  const x = await fixture({}, { idleMs: 80 });
  const id = await x.start({ prompt: `echo x > c.txt && ${COMMIT} one`, max_minutes: 30 });
  await x.wait(id);
  c.skip(25);
  assert.ok(await x.gone(id));
  assert.equal(x.provider.machines.size, 0);
  assert.match(text(await x.result(id)), new RegExp(`reached its 30-minute cap[^]*Pushed to cloudy-cloud/${id} on origin[^]*Next step: call cloud_agent with base "cloudy-cloud/${id}"`));
}));

test('waiting in the queue does not count', () => clock(async (c) => {
  const x = await fixture({}, { queue: createStartQueue({ sleep: async () => { c.skip(10); }, quotaRetryMs: 1 }) });
  const create = x.provider.create;
  let calls = 0;
  x.provider.create = async (o) => { if (++calls < 4) throw Object.assign(new Error('full'), { code: 'quota_exceeded' }); return create(o); };
  const id = await x.start({ max_minutes: 20 });
  assert.match(await x.wait(id), /status: idle/);
  assert.equal(x.provider.log.create[0].ttlSeconds, 1200, 'the 30 minutes of waiting left the cap whole');
  assert.ok(x.g.cmds.find((k) => isTurn(k.cmd)).timeoutMs > 14 * MIN);
}));

test('a machine that was deleted and replaced does count', () => clock(async (c) => {
  const x = await fixture();
  const create = x.provider.create;
  let calls = 0;
  x.provider.create = async (o) => { if (++calls === 1) { c.skip(4); throw Object.assign(new Error('secrets not applied'), { code: 'machine_not_ready', cleaned: true }); } return create(o); };
  await x.wait(await x.start({ max_minutes: 20 }));
  const { ttlSeconds } = x.provider.log.create[0];
  assert.ok(ttlSeconds <= 960 && ttlSeconds > 900, String(ttlSeconds));
}));

test('a machine that is ready too late runs no turn, and the cap still holds', () => clock(async (c) => {
  const x = await fixture();
  const create = x.provider.create;
  x.provider.create = async (o) => { const s = await create(o); c.skip(14.5); return s; };
  const t = await x.wait(await x.start({ max_minutes: 15 }));
  assert.match(t, /reached its 15-minute cap[^]*No commit was pushed[^]*Next step: call cloud_agent again with a larger max_minutes[^]*No worker turn ran/);
  assert.ok(!x.g.cmds.some((k) => isTurn(k.cmd)));
  assert.equal(x.provider.machines.size, 0);
}));

test('work that cannot be saved at the cap keeps the machine until the cap, then it is deleted', () => clock(async (c) => {
  const x = await fixture({ hook: async (cmd, o, run) => {
    if (isSave(cmd)) return { stdout: 'ERR denied\nRESCUE_FAIL\n' };
    if (!isTurn(cmd)) return;
    await run('echo half > a.txt', { cwd: o.cwd, timeoutMs: 5000 });
    c.skip(15);
    cutTurn();
  } });
  const id = await x.start({ max_minutes: 20 });
  const t = await x.wait(id), a = x.deps.open.get(id);
  assert.match(t, new RegExp(`could not be saved \\(denied\\)\\. Its machine is kept until ${new Date(a.capAt).toISOString()}[^]*Next step: run cloudycloud shell ${id}`));
  assert.equal(x.provider.machines.size, 1);
  assert.equal((await x.result(id)).structuredContent.preserve_worker, true);
  assert.ok(a.idleTimer._idleTimeout <= 5 * MIN);
  assert.match(text(await x.msg(id, 'true')), /takes no more messages/);
  c.skip(5);
  a.idleTimer._onTimeout(); // the timer that endWork set
  assert.ok(await x.gone(id));
  assert.equal(x.provider.machines.size, 0);
  assert.match(text(await x.result(id)), /reached its deadline[^]*unsaved work is lost/);
}));

test('check rounds count towards the cap', () => clock(async (c) => {
  const x = await fixture({ turn: () => `echo x >> c.txt && ${COMMIT} more`, hook: (cmd) => { if (cmd.includes('CHECK_EXIT')) c.skip(12); } });
  const id = await x.start({ prompt: 'go', max_minutes: 30, check: 'exit 1', check_rounds: 5 });
  const t = await x.wait(id);
  assert.match(t, /Check FAILED: exit 1[^\n]*\(1 fix round\)[^]*The job reached its 30-minute cap/);
  assert.doesNotMatch(t, /send cloud_agent_message/);
  assert.equal(x.g.cmds.filter((k) => isTurn(k.cmd)).length, 2);
  assert.equal(x.provider.machines.size, 0);
}));

test('a deletion that is not confirmed at the cap is reported and can be retried', () => clock(async (c) => {
  const x = await fixture({ hook: async (cmd) => { if (isTurn(cmd)) { c.skip(15); cutTurn(); } } });
  const create = x.provider.create;
  let fails = 2;
  x.provider.create = async (o) => { const s = await create(o), kill = s.kill; s.kill = async () => { if (fails-- > 0) throw new Error('api down'); return kill(); }; return s; };
  const id = await x.start({ max_minutes: 20 });
  assert.match(await x.wait(id), /status: stop-pending[^]*deletion is not confirmed yet \(api down\); call cloud_agent_stop/);
  assert.match(text(await x.stop(id)), /: stopped/);
  assert.equal(x.provider.machines.size, 0);
}));

test('a stop while the cap is being handled wins', () => clock(async (c) => {
  let release, saving = false;
  const gate = new Promise((r) => { release = r; });
  const x = await fixture({ hook: async (cmd, o, run) => {
    if (isSave(cmd)) { saving = true; await gate; }
    if (isTurn(cmd)) { await run('echo half > a.txt', { cwd: o.cwd, timeoutMs: 5000 }); c.skip(15); cutTurn(); }
  } });
  const id = await x.start({ max_minutes: 20 });
  assert.ok(await until(() => saving));
  assert.match(text(await x.stop(id)), /: stopped/);
  release();
  await tick(150);
  assert.equal(x.provider.machines.size, 0);
  assert.equal(x.deps.open.size + x.deps.closed.size, 0);
}));

test('a shorter provider deadline ends the work in time, and a recovery keeps the used time', () => clock(async (c) => {
  const a = { maxMinutes: 60, capFrom: Date.now(), deleteAt: new Date(Date.now() + 20 * MIN).toISOString() };
  startCap(a);
  assert.equal(a.workUntil, new Date(a.deleteAt).getTime() - 5 * MIN);
  assert.equal(a.capShort, true);
  c.skip(30);
  const next = {};
  assert.equal(carryCap(next, a), true);
  assert.equal(next.maxMinutes, 60);
  assert.equal(Math.round(next.capUsedMs / MIN), 30);
  c.skip(25);
  assert.equal(carryCap({}, a), false, 'nothing useful is left');
  assert.equal(carryCap({}, undefined), true);
}));

test('cloudycloud run --max-minutes takes a whole number', async () => {
  const bin = resolve(import.meta.dirname, '../bin/cloudy-cloud');
  const e = await promisify(execFile)(bin, ['run', '--repo', '.', '--max-minutes', 'x', '--', 'hi']).catch((error) => error);
  assert.match(e.stderr, /--max-minutes needs a whole number[^]*\[--max-minutes N\]/);
});
