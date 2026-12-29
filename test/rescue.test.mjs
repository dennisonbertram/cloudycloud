import './tmp-cleanup.mjs';
// docs/ROUTER.md D6: an idle worker with unsaved work is not thrown away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/mcp.mjs';
import { createJobs } from '../src/jobs.mjs';
import { saveWork } from '../src/rescue.mjs';
import { main as branches } from '../src/branches.mjs';
import { stopAgents } from '../src/run-subagent.mjs';
import { fixture, text, tick, until, sh, COMMIT } from './worker-fixture.mjs';

const isSave = (cmd) => cmd.includes('RESCUE_SAVED');
const rescueOf = async (x) => (await x.branches()).filter((b) => b.includes('-rescue-'));
// The state a rescue must not touch: branch, HEAD, index and files.
const STATE = 'git symbolic-ref HEAD; git rev-parse HEAD; git ls-files -s; git status --porcelain; git stash list; cat a.txt b.txt 2>/dev/null; ls -a . .git';

test('idle with edits to tracked files: they reach a rescue branch, then the machine is deleted', async () => {
  const jobs = createJobs();
  const x = await fixture({}, { idleMs: 60, jobs });
  const id = await x.start({ prompt: `echo pushed > c.txt && ${COMMIT} one && echo edited > a.txt && echo secretless > new.txt` });
  assert.match(await x.wait(id), /Uncommitted changes left/);
  assert.ok(await x.gone(id));
  const [branch, ...more] = await rescueOf(x);
  assert.deepEqual(more, []);
  assert.match(branch, new RegExp(`^cloudy-cloud/${id}-rescue-[0-9a-f]{6}$`));
  assert.equal(await x.origin(`git show ${branch}:a.txt`), 'edited');
  assert.equal(await x.origin(`git show ${branch}:c.txt`), 'pushed');
  assert.equal(await x.origin(`git rev-parse ${branch}^`), await x.origin(`git rev-parse cloudy-cloud/${id}`), 'one commit on top of the pushed branch');
  await assert.rejects(x.origin(`git show ${branch}:new.txt`), 'an untracked file is not saved');
  assert.equal(x.provider.machines.size, 0);
  const sha = await x.origin(`git rev-parse ${branch}`);
  const said = new RegExp(`saved to origin ${branch} at ${sha.slice(0, 7)}\\.\\nNot saved, because git does not track them: new\\.txt\\.\\nNext step: git fetch origin ${branch}`);
  const r = await x.result(id);
  assert.match(text(r), said);
  assert.deepEqual(r.structuredContent.rescue, { branch, sha });
  assert.equal(r.structuredContent.status, 'stopped');
  const l = await x.list();
  assert.ok(text(l).includes(branch) && text(l).includes(sha.slice(0, 7)));
  assert.deepEqual(l.structuredContent.agents[0].rescue, { branch, sha });
  assert.match(await x.wait(id), said, 'the result with the note is delivered by the next wait');
  assert.match(await x.wait(id), /already delivered/);
  assert.match(text(await x.msg(id, 'more')), new RegExp(`Next step: git fetch origin ${branch}`));
  // A later session answers from the job file, which holds the branch and commit but no edit.
  x.deps.closed.clear();
  assert.match(text(await x.result(id)), new RegExp(`saved to origin ${branch} at ${sha}`));
  assert.deepEqual(createJobs().read(id).rescue, { branch, sha });
});

test('the rescue leaves the branch, index, files and git folder as they were, and keeps staged and unstaged versions', async () => {
  const x = await fixture({}, { idleMs: 3_600_000 });
  const id = await x.start({ prompt: 'echo staged > a.txt && git add a.txt && echo later > a.txt && git rm -q --cached b.txt && echo n > sub.txt && git add -N sub.txt' });
  await x.wait(id);
  const a = x.deps.open.get(id), s = x.g.sandboxes[0], before = await s.in(STATE);
  const r = await saveWork(a, { scrub: String, sleep: async () => {} }, { push: async () => ({ workspace_dirty: true }) });
  assert.equal(r.ok, true, r.why);
  assert.equal(await s.in(STATE), before);
  const { branch } = r.rescue;
  assert.equal(await x.origin(`git show ${branch}:a.txt`), 'later');
  assert.equal(await x.origin(`git show ${branch}^:a.txt`), 'staged');
  assert.equal(await x.origin(`git show ${branch}:sub.txt`), 'n');
  assert.equal(await x.origin(`git rev-parse ${branch}^^`), a.sha);
});

test('a merge conflict is saved as the files stand', async () => {
  const x = await fixture({}, { idleMs: 60 });
  const id = await x.start({ prompt: `git checkout -q -b other && echo o > a.txt && ${COMMIT} o && git checkout -q - && echo m > a.txt && ${COMMIT} m && { git -c user.name=x -c user.email=x@x merge other || true; }` });
  await x.wait(id);
  assert.ok(await x.gone(id));
  assert.match(await x.origin(`git show ${(await rescueOf(x))[0]}:a.txt`), /<<<<<<<[^]*m\n=======\no/);
});

test('a clean tree stops as before: no rescue branch, no note', async () => {
  const x = await fixture({}, { idleMs: 60 });
  const id = await x.start({ prompt: `echo x > c.txt && ${COMMIT} one` });
  await x.wait(id);
  assert.ok(await x.gone(id));
  assert.deepEqual(await x.branches(), [`cloudy-cloud/${id}`]);
  assert.ok(!x.g.cmds.some((c) => isSave(c.cmd)));
  assert.match(text(await x.list()), /No agents/);
  assert.equal(x.provider.machines.size, 0);
});

test('untracked files alone make no branch, and at most 20 names are given', async () => {
  const x = await fixture({}, { idleMs: 60 });
  const id = await x.start({ prompt: 'for i in $(seq 10 34); do echo x > "u$i.txt"; done' });
  await x.wait(id);
  assert.ok(await x.gone(id));
  assert.deepEqual(await rescueOf(x), []);
  const t = text(await x.result(id));
  assert.match(t, /Not saved, because git does not track them: u10\.txt[^\n]*u29\.txt, and 5 more\./);
  assert.doesNotMatch(t.split('Not saved')[1], /u30/);
});

test('a commit made after the turn is pushed before the idle stop', async () => {
  const x = await fixture({}, { idleMs: 250 });
  const id = await x.start();
  await x.wait(id);
  await x.g.sandboxes[0].in(`echo late > late.txt && ${COMMIT} late`);
  assert.ok(await x.gone(id));
  assert.equal(await x.origin(`git show cloudy-cloud/${id}:late.txt`), 'late');
});

test('a failed rescue push keeps the machine, says so once and does not retry in a loop', async () => {
  const x = await fixture({ hook: (cmd) => (isSave(cmd) ? { stdout: 'ERR remote: denied ghp_secret\nRESCUE_FAIL\n' } : undefined) }, { idleMs: 60 });
  const id = await x.start({ prompt: 'echo edited > a.txt' });
  await x.wait(id);
  assert.ok(await until(() => x.deps.open.get(id)?.unsaved));
  await tick(300);
  const a = x.deps.open.get(id);
  assert.equal(a.status, 'idle');
  assert.equal(x.provider.machines.size, 1);
  assert.equal(x.g.cmds.filter((c) => isSave(c.cmd)).length, 2, 'one save with one retry');
  assert.ok(a.idleTimer._idleTimeout <= 600_000, 'the next try comes within 10 minutes');
  const t = text(await x.result(id));
  assert.equal(t.match(/could not be saved/g).length, 1);
  assert.match(t, /remote: denied \[redacted\][^]*kept until \d{4}-[^]*Next step: call cloud_agent_message/);
  // The agent still takes a message, and its next idle stop saves the work.
  x.g.hook = undefined;
  await x.msg(id, 'echo again > b.txt');
  assert.match(await x.wait(id), /status: idle/);
  assert.ok(await x.gone(id));
  assert.equal(await x.origin(`git show ${(await rescueOf(x))[0]}:a.txt`), 'edited');
});

test('unpushed commits or an unreadable workspace keep the machine too', async () => {
  for (const out of ['PUSHFAIL\nERR denied\nSHA abc\nSTATUS_OK\n', 'NOCHANGE\nREMOTE_SHA \nSHA abc\nSTATUS_FAIL\nSTATUSERR bad index\n']) {
    const x = await fixture({ hook: (cmd) => (cmd.includes('PUSHOK') ? { stdout: out } : undefined) }, { idleMs: 60 });
    const id = await x.start();
    await x.wait(id);
    assert.ok(await until(() => x.deps.open.get(id)?.unsaved), out);
    assert.equal(x.provider.machines.size, 1);
  }
});

test('at the deadline a machine whose work could not be saved is deleted, and the result says what was lost', async () => {
  const x = await fixture({ hook: (cmd) => (isSave(cmd) ? { stdout: 'ERR denied\nRESCUE_FAIL\n' } : undefined) }, { idleMs: 60 });
  const id = await x.start({ prompt: 'echo edited > a.txt' });
  await x.wait(id);
  x.deps.open.get(id).deleteAt = Date.now() + 700; // the idle stop fires first, and the deadline soon after
  assert.ok(await until(() => x.deps.open.get(id)?.unsaved));
  assert.ok(await x.gone(id));
  assert.equal(x.provider.machines.size, 0);
  assert.match(text(await x.result(id)), /reached its deadline[^]*could not be saved \(denied\)[^]*Next step:/);
});

test('a submodule with new commits cannot be saved, so the machine is kept', async () => {
  const x = await fixture({}, { idleMs: 60 });
  const id = await x.start({ prompt: `git init -q s && cd s && echo 1 > f && ${COMMIT} s1 && cd .. && git add s 2>/dev/null && printf '[submodule "s"]\\n\\tpath = s\\n\\turl = ./s\\n' > .gitmodules && ${COMMIT} sub && cd s && echo 2 > f && ${COMMIT} s2` });
  await x.wait(id);
  assert.ok(await until(() => x.deps.open.get(id)?.unsaved || !x.deps.open.has(id)));
  assert.match(x.deps.open.get(id)?.unsaved ?? 'stopped', /submodule/);
});

test('a staged submodule commit cannot be saved either', async () => {
  const x = await fixture({}, { idleMs: 60 });
  const id = await x.start({ prompt: `git init -q s && cd s && echo 1 > f && ${COMMIT} s1 && cd .. && git add s 2>/dev/null && printf '[submodule "s"]\\n\\tpath = s\\n\\turl = ./s\\n' > .gitmodules && ${COMMIT} sub && cd s && echo 2 > f && ${COMMIT} s2 && cd .. && git add s` });
  await x.wait(id);
  assert.ok(await until(() => x.deps.open.get(id)?.unsaved || !x.deps.open.has(id)));
  assert.match(x.deps.open.get(id)?.unsaved ?? 'stopped', /submodule/);
});

test('a stop during the rescue wins', async () => {
  let release, saving = false;
  const gate = new Promise((r) => { release = r; });
  const x = await fixture({ hook: async (cmd) => { if (isSave(cmd)) { saving = true; await gate; } } }, { idleMs: 60 });
  const id = await x.start({ prompt: 'echo edited > a.txt' });
  await x.wait(id);
  assert.ok(await until(() => saving));
  assert.match(text(await x.stop(id)), /: stopped/);
  release();
  await tick(200);
  assert.equal(x.provider.machines.size, 0);
  assert.equal(x.deps.open.size, 0);
  assert.equal(x.deps.closed.size, 0, 'the caller stopped it, so nothing is reported as closed by the server');
});

test('a message during the rescue keeps the agent, and its turn starts after the save', async () => {
  let release, saving = false;
  const gate = new Promise((r) => { release = r; });
  const x = await fixture({ hook: async (cmd) => { if (isSave(cmd)) { saving = true; await gate; } } }, { idleMs: 60 });
  const id = await x.start({ prompt: 'echo edited > a.txt' });
  await x.wait(id);
  assert.ok(await until(() => saving));
  x.deps.idleMs = 3_600_000;
  await x.msg(id, 'echo second > b.txt');
  await tick(100);
  assert.equal(x.g.prompts.length, 1, 'the turn waits for the save');
  release();
  assert.match(await x.wait(id), /status: idle/);
  assert.equal(x.provider.machines.size, 1);
  const r = await x.result(id);
  assert.equal(r.structuredContent.rescue.branch, (await rescueOf(x))[0]);
});

test('branches prune never lists or deletes a rescue branch', async () => {
  const x = await fixture({}, { idleMs: 60 });
  await sh(x.repo, `git config url.${x.github}/.insteadOf https://github.com/ && git push -q origin main`);
  const id = await x.start({ prompt: 'echo edited > a.txt' });
  await x.wait(id);
  assert.ok(await x.gone(id));
  const [rescue] = await rescueOf(x);
  await x.origin('git branch cloudy-cloud/0badf00d main');
  const out = [];
  assert.equal(await branches(['prune', '--yes'], { cwd: x.repo, out: (l) => out.push(l), err: (l) => out.push(l) }), 0, out.join('\n'));
  assert.deepEqual((await x.branches()).sort(), [rescue, 'main'].sort());
  assert.ok(!out.join('\n').includes('rescue'));
});

test('the saved note survives between tool calls of a real server', async () => {
  const x = await fixture({}, { idleMs: 60 });
  const server = buildServer(x.deps);
  const call = async (name, args) => (await server._requestHandlers.get('tools/call')({ method: 'tools/call', params: { name, arguments: args } }, { mcpReq: { requestState: () => undefined } }));
  const id = (await call('cloud_agent', { prompt: 'echo edited > a.txt', description: 'd' })).structuredContent.agent_id;
  assert.ok(await until(async () => (await rescueOf(x)).length && !x.deps.open.has(id)));
  assert.match(text(await call('cloud_agent_list', {})), /-rescue-/);
});

test('a tag fetched from origin does not block the stop after a run; a tag that exists only on the machine does', async () => {
  for (const [prompt, stopped] of [
    ['git push -q origin HEAD:refs/tags/v1 && git fetch -q origin refs/tags/v1:refs/tags/v1', true],
    ['git tag local-only', false],
  ]) {
    const x = await fixture();
    const id = await x.start({ prompt });
    await x.wait(id);
    const turn = x.deps.open.get(id).turn.id;
    const r = await stopAgents({ agent_ids: [id], expected_turn_id: turn, expected_status: 'idle' }, x.deps);
    assert.equal(x.provider.machines.size, stopped ? 0 : 1, text(r));
    if (!stopped) assert.match(JSON.stringify(r.structuredContent), /local ref refs\/tags\/local-only/);
  }
});

test('a worker that reports nothing for too long is stopped, with its work saved first', async () => {
  const g = {}, isTurn = (cmd) => cmd.includes('claude -p');
  g.hook = (cmd, opts, run) => (isTurn(cmd) ? (async () => {
    await run('echo half > a.txt', { cwd: opts.cwd, timeoutMs: 5000 });
    await new Promise((_, no) => opts.signal.addEventListener('abort', () => no(new Error('aborted'))));
  })() : undefined);
  const x = await fixture(g, { stuckMs: 200 });
  const id = await x.start({ prompt: 'work' });
  const said = await x.wait(id);
  const [branch] = await rescueOf(x);
  assert.match(said, /made no new step for 0 minutes, so it was stopped and its machine deleted/);
  assert.equal(await x.origin(`git show ${branch}:a.txt`), 'half');
  assert.ok(await x.gone(id));
  assert.equal(x.provider.machines.size, 0);
});

test('work that a later try saves is reported as saved, and the machine is deleted', async () => {
  const x = await fixture({ hook: (cmd) => (cmd.includes('PUSHOK') ? { stdout: 'PUSHFAIL\nERR denied\nSHA abc\nSTATUS_OK\n' } : undefined) }, { idleMs: 60 });
  const id = await x.start({ prompt: `echo x > c.txt && ${COMMIT} one` });
  await x.wait(id);
  assert.ok(await until(() => x.deps.open.get(id)?.unsaved));
  x.g.hook = undefined;
  x.deps.open.get(id).idleTimer._onTimeout(); // the next try, now
  assert.ok(await x.gone(id));
  assert.equal(x.provider.machines.size, 0);
  assert.match(text(await x.result(id)), /Its work is saved now, on branch cloudy-cloud\/[^]*Next step: git fetch origin cloudy-cloud\//);
});
