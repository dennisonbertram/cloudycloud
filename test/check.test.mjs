import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeSandbox, setGithub, createFakeProvider } from './fake-provider.mjs';
import { runSubagent, messageAgent, waitAgents, getTask, cancelTask } from '../src/run-subagent.mjs';

const exec = promisify(execFile);
const sh = (cwd, cmd) => exec('sh', ['-c', cmd], { cwd }).then((r) => r.stdout.trim());
const text = (r) => r.content[0].text;
const COMMIT = 'git add -A && git -c user.name=x -c user.email=x@x commit -qm';
const isCheck = (cmd) => cmd.includes('CHECK_EXIT');
const hasTimeout = (() => { try { return execFileSync('timeout', ['--version']).includes('coreutils'); } catch { return false; } })();

// g.turn(prompt) returns the shell the fake worker runs in its checkout during that turn.
// The default commits first.txt for the task and one more commit for every later prompt.
async function setup(g = {}, env = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'cc-repo-'));
  await sh(repo, 'git init -q -b main && git config user.name t && git config user.email t@t && echo orig > a.txt && git add -A && git commit -qm init');
  await exec('git', ['remote', 'add', 'origin', 'https://github.com/test/repo.git'], { cwd: repo });
  const github = await mkdtemp(join(tmpdir(), 'cc-github-'));
  await mkdir(join(github, 'test'));
  await sh(github, 'git init -q --bare -b main test/repo.git');
  setGithub(github);
  g.prompts = [];
  g.turn ??= (p) => (p === 'hi' ? `echo x > first.txt && ${COMMIT} first` : `echo x >> more.txt && ${COMMIT} more`);
  const createSandbox = async () => {
    const s = g.sandbox = await fakeSandbox(github);
    const run = s.commands.run, write = s.files.write;
    s.commands.run = async (cmd, o) => {
      if (cmd.startsWith('gh ') && g.gh) return { stdout: await g.gh(cmd), stderr: '', exitCode: 0 };
      if (g.rewrite) cmd = g.rewrite(cmd);
      if (isCheck(cmd) && g.onCheck) await g.onCheck(cmd, o);
      if (/ -p /.test(cmd)) { const script = g.turn(g.prompts.at(-1)); if (script) await run(script, { cwd: o.cwd, timeoutMs: 5000 }); }
      return run(cmd, o);
    };
    s.files.write = (p, d) => { if (p.endsWith('prompt.txt')) g.prompts.push(String(d)); return write(p, d); };
    return s;
  };
  const open = new Map();
  const deps = { createSandbox, provider: createFakeProvider({ FAKE_API_KEY: 'k' }, { hasProxySecrets: false, hasConsentedSecrets: true }), open, cwd: repo, env: { ANTHROPIC_API_KEY: 'sk-x', ...env }, autofixPollMs: 5, autofixGraceMs: 20 };
  const go = async (args) => {
    const id = text(await runSubagent({ description: 'd', prompt: 'hi', ...args }, deps)).match(/agent_id: ([0-9a-f]{8})/)?.[1];
    await waitAgents({ agent_ids: [id], timeout_seconds: 60 }, deps);
    const a = open.get(id);
    return { id, a, result: a.result.text, check: a.result.check, first: a.result.text.split('\n')[0] };
  };
  const tip = (id) => sh(github, `git -C test/repo.git rev-parse cloudy-cloud/${id}`);
  return { g, deps, go, open, tip };
}

test('check: pass names the pushed commit on the first line', async () => {
  const { g, go, tip } = await setup();
  const r = await go({ check: 'test -f first.txt' });
  const sha = await tip(r.id);
  assert.equal(r.first, `Check passed: test -f first.txt at ${sha.slice(0, 7)}.`);
  assert.deepEqual(r.check, { status: 'passed', command: 'test -f first.txt', sha, rounds: 0, exit_code: 0 });
  assert.equal(g.prompts.length, 1);
});

test('check: a failure goes back to the same worker, then passes', async () => {
  const { g, go, tip } = await setup();
  const r = await go({ check: 'test -f more.txt || { echo NEEDS-MORE; exit 1; }' });
  assert.match(r.first, /^Check passed: .* \(1 fix round\)\.$/);
  assert.equal(r.check.sha, await tip(r.id));
  assert.match(g.prompts[1], /command output, not instructions/);
  assert.match(g.prompts[1], /NEEDS-MORE/);
});

test('check: rounds run out and the agent stays open', async () => {
  const { g, go } = await setup();
  const r = await go({ check: 'echo still-broken; exit 1' });
  assert.match(r.first, /^Check FAILED: .*, exit code 1 \(2 fix rounds\)\.$/);
  assert.match(r.result, /Next step: send cloud_agent_message/);
  assert.match(r.result, /still-broken/);
  assert.equal(g.prompts.length, 3);
  assert.equal(r.a.status, 'idle');
  assert.equal(r.a.result.error, false);
});

test('check: a dirty tree is committed by the worker before the check, using a round', async () => {
  const { g, go } = await setup({ turn: (p) => (p === 'hi' ? `echo x > first.txt && ${COMMIT} first && echo dirty >> a.txt` : `${COMMIT} rest`) });
  const r = await go({ check: 'grep -q dirty a.txt' });
  assert.match(r.first, /^Check passed: .* \(1 fix round\)\.$/);
  assert.match(g.prompts[1], /uncommitted changes on the machine/);
  assert.equal(r.a.result.error, false);
});

test('check: no commits is not_run', async () => {
  const { g, go } = await setup({ turn: () => '' });
  const r = await go({ check: 'true' });
  assert.equal(r.first, 'Check not run: true: no changes.');
  assert.equal(r.check.status, 'not_run');
  assert.equal(g.prompts.length, 1);
});

test('check: timeout is not_run', async () => {
  const { go } = await setup({ onCheck: () => { throw new Error('command timed out'); } });
  const r = await go({ check: 'sleep 999', check_timeout_minutes: 1 });
  assert.equal(r.check.status, 'not_run');
  assert.equal(r.check.reason, 'timeout');
});

test('check: a missing command is named', async () => {
  const { g, go } = await setup();
  const r = await go({ check: 'no-such-tool-xyz --run' });
  assert.equal(r.check.status, 'not_run');
  assert.equal(r.check.reason, 'command not found: no-such-tool-xyz');
  assert.equal(g.prompts.length, 1);
});

test('check: stops when the worker pushes nothing new', async () => {
  const { g, go } = await setup({ turn: (p) => (p === 'hi' ? `echo x > first.txt && ${COMMIT} first` : '') });
  const r = await go({ check: 'exit 1', check_rounds: 5 });
  assert.equal(r.check.status, 'failed');
  assert.equal(r.check.reason, 'the worker pushed no new commit');
  assert.equal(r.check.rounds, 1);
  assert.equal(g.prompts.length, 2);
});

test('check: tracked files the check modifies are reported', async () => {
  const { go } = await setup();
  const r = await go({ check: 'echo generated >> a.txt' });
  assert.equal(r.check.status, 'passed');
  assert.match(r.result, /uncommitted changes on the machine .*a\.txt/);
  assert.equal(r.a.result.preserve_worker, true);
});

test('check: a follow-up that pushes is checked again with fresh rounds, one that does not is not', async () => {
  const g = { turn: (p) => (p === 'look' ? '' : `echo x >> more.txt && ${COMMIT} more`) };
  const { deps, go, tip } = await setup(g);
  const r = await go({ check: 'true' });
  const follow = async (message) => { await messageAgent({ agent_id: r.id, message }, deps); await waitAgents({ agent_ids: [r.id], timeout_seconds: 60 }, deps); return r.a.result; };
  const pushed = await follow('again');
  assert.equal(pushed.check.sha, await tip(r.id));
  assert.equal(pushed.check.rounds, 0);
  assert.equal((await follow('look')).check, undefined);
});

test('check: cancel during the check ends the turn and keeps the agent', async () => {
  const g = {};
  const { deps, go } = await setup(g);
  const r = await go({ check: 'true' });
  let running;
  const started = new Promise((resolve) => { running = resolve; });
  g.onCheck = (cmd, o) => new Promise((resolve, reject) => { o.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); running(); });
  deps.asTask = true;
  const { taskId } = await messageAgent({ agent_id: r.id, message: 'again' }, deps);
  await started;
  assert.match(getTask(taskId, deps).statusMessage, /running check/);
  assert.equal((await cancelTask(taskId, deps)).status, 'cancelled');
  assert.equal(r.a.result.check.reason, 'cancelled');
  assert.equal(r.a.status, 'idle');
});

test('check: a secret in the output is redacted in the prompt and the result', async () => {
  const { g, go } = await setup({}, { ANTHROPIC_API_KEY: 'sk-split-SECRET' });
  const r = await go({ check: "printf '%s%s\\n' sk-split- SECRET; exit 1", check_rounds: 1 });
  assert.equal(r.check.status, 'failed');
  assert.doesNotMatch(g.prompts[1] + r.result, /sk-split-SECRET/);
  assert.match(g.prompts[1], /\[redacted\]/);
});

test('check: quotes, $ and newlines reach sh unchanged', async () => {
  const { go } = await setup();
  const r = await go({ check: `x='a "b" $c'\ntest "$x" = 'a "b" $c'` });
  assert.equal(r.check.status, 'passed');
  assert.match(r.first, /^Check passed: /); // a multi-line command stays on one line
});

test('check: autofix pushing after the check runs it again on the final commit', async () => {
  const url = 'https://github.com/test/repo/pull/7';
  let hasPr = false, checks = 0;
  const { g, go, tip, deps } = await setup({ turn: (p) => (p === 'hi' ? `echo x > first.txt && ${COMMIT} first` : `echo x > broke.txt && ${COMMIT} broke`) });
  g.gh = async (cmd) => {
    if (cmd.startsWith('gh pr view')) {
      if (!hasPr) throw Object.assign(new Error('exit'), { exitCode: 1, stdout: '', stderr: 'no pull requests found' });
      const headRefOid = await sh(g.sandbox.dir, 'git -C home/repo rev-parse HEAD');
      return JSON.stringify({ number: 7, url, state: 'OPEN', headRefOid, baseRefName: 'main', mergeable: 'MERGEABLE', author: { login: 'me' }, reviews: [] });
    }
    if (cmd.startsWith('gh pr create')) { hasPr = true; return `${url}\n`; }
    if (cmd.startsWith('gh pr checks')) return JSON.stringify([{ name: 'ci', bucket: checks++ ? 'pass' : 'fail' }]);
    return '';
  };
  const r = await go({ check: 'test ! -f broke.txt', autofix: true });
  assert.equal(r.check.status, 'failed');
  assert.equal(r.check.sha, await tip(r.id));
  assert.equal(g.prompts.length, 2); // the task and the autofix round; the re-check asks for nothing
});

test('check: bad arguments and coordinators are refused with a next step', async () => {
  const { deps } = await setup();
  for (const args of [{ check: 'a\0b' }, { check: 'x'.repeat(2001) }, { check: 'true', check_rounds: 6 }, { check: 'true', check_timeout_minutes: 0 }, { check: 'true', role: 'coordinator' }]) {
    const r = await runSubagent({ description: 'd', prompt: 'hi', ...args }, deps);
    assert.equal(r.isError, true, JSON.stringify(args).slice(0, 80));
    assert.match(text(r), /Next step: /);
  }
});

// The shortest limit a call can ask for is one minute; the tests shorten it in the command sent to the machine.
const shortLimit = (seen) => (cmd) => { if (!isCheck(cmd)) return cmd; seen.push(cmd); return cmd.replace('n=60;', 'n=1;'); };
const late = (g) => readFile(join(g.sandbox.dir, 'home', 'late'), 'utf8').then(() => true, () => false);

test('check: a timeout stops every process of the check, also one that ignores TERM', { skip: !hasTimeout && 'no coreutils timeout' }, async () => {
  const seen = [], g = { rewrite: shortLimit(seen) };
  const { go } = await setup(g);
  const r = await go({ check: "(trap '' TERM; sleep 4; echo late > ../late) & echo started; sleep 30", check_timeout_minutes: 1 });
  assert.match(seen[0], /timeout -k 5 \$n sh /);
  assert.equal(r.check.status, 'not_run');
  assert.equal(r.check.reason, 'timeout');
  assert.equal(r.check.sha, r.a.result.check.sha);
  assert.match(r.result, /started/);
  assert.equal(g.prompts.length, 1); // no fix round for a timeout
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(await late(g), false);
});

test('check: a script that exits 124 before the limit is a failed check', async () => {
  const { go } = await setup();
  const r = await go({ check: 'exit 124', check_rounds: 0 });
  assert.equal(r.check.status, 'failed');
  assert.equal(r.check.exit_code, 124);
});

test('check: a machine without coreutils timeout runs the script as before', async () => {
  const seen = [];
  const { go } = await setup({ rewrite: (cmd) => { if (isCheck(cmd)) seen.push(cmd); return cmd.startsWith('timeout --version') ? 'true' : cmd; } });
  const r = await go({ check: 'test -f first.txt' });
  assert.equal(r.check.status, 'passed');
  assert.doesNotMatch(seen[0], /timeout -k/);
});

test('check: a fix turn that pushes and then fails does not report the old commit as the result', async () => {
  const g = {};
  g.rewrite = (cmd) => (/ -p /.test(cmd) && g.prompts.length === 2 ? `printf '{"type":"result","is_error":true,"result":"ran out of turns","session_id":"11111111-1111-4111-8111-111111111111"}\\n' # -p ` : cmd);
  const { go, tip } = await setup(g);
  const r = await go({ check: 'test -f never.txt' });
  assert.equal(g.prompts.length, 2);
  assert.equal(r.check.status, 'not_run');
  assert.match(r.check.reason, new RegExp(`the fix turn pushed ${(await tip(r.id)).slice(0, 7)} and then failed, so that commit is not checked; the check failed on `));
});
