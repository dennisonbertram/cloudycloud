import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, text } from './worker-fixture.mjs';
import { accountLabel, pickClaude, markClaudeLimit, limitedTo, turnLimit, claudeTokens } from '../src/claude-accounts.mjs';
import { limitUntil } from '../src/accounts.mjs';

const T = 'CLAUDE_CODE_OAUTH_TOKEN', SID = '11111111-2222-4333-8444-555555555555';
const LIMIT = "You've hit your weekly limit · resets Jan 1, 2099, 3pm (UTC)";
const envOf = (more = {}) => ({ CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(tmpdir(), 'cc-accounts-')), 'env'), [T]: 'tok-one-aaaaaaaa', [`${T}_2`]: 'tok-two-bbbbbbbb', CLOUDY_CLOUD_TOKEN_ACCOUNT: 'one@example.com', CLOUDY_CLOUD_TOKEN_ACCOUNT_2: 'two@example.com', ...more });
const result = (r) => ({ stdout: `${'session_id' in r ? '' : `${JSON.stringify({ type: 'system', subtype: 'init', session_id: SID })}\n`}${JSON.stringify({ type: 'result', subtype: 'success', session_id: SID, num_turns: 1, ...r })}\n` });
const isTurn = (cmd) => cmd.includes('claude -p');
// answers: what each account says, by the token variable that the command signs in with.
async function start(answers, env = envOf(), usage = async () => ({})) {
  const turns = [], g = {};
  g.hook = (cmd) => {
    if (!isTurn(cmd)) return undefined;
    const key = /CLAUDE_CODE_OAUTH_TOKEN="\$(\w+)"/.exec(cmd)?.[1] ?? T;
    assert.ok(!cmd.includes(`${T}_2`) || cmd.includes(` ${T}_2= `) || cmd.startsWith(`${T}_2= `), 'the second token is not left for the commands that Claude runs');
    turns.push({ key, resumed: cmd.includes(`--resume ${SID}`), prompt: g.prompts.at(-1) });
    return result(answers[key] ?? { is_error: false, result: 'all done' });
  };
  const x = await fixture(g, { claudeUsage: usage });
  delete x.deps.env.ANTHROPIC_API_KEY;
  Object.assign(x.deps.env, env);
  return { x, turns, env, id: await x.start({ prompt: 'do the work' }) };
}

test('a turn that reaches the weekly limit goes on with the next account, in the same conversation and on the same machine', async () => {
  const { x, turns, env, id } = await start({ [T]: { is_error: true, api_error_status: 429, result: LIMIT } });
  const said = await x.wait(id);
  assert.match(said, /Continued on two@example\.com, because one@example\.com reached its usage limit \(resets Jan 1, 2099, 3pm \(UTC\)\)\. The machine, files and conversation are the same\.\nall done/);
  assert.deepEqual(turns.map((t) => [t.key, t.resumed]), [[T, false], [`${T}_2`, true]]);
  assert.match(turns[1].prompt, /do not repeat it.*\n\ndo the work$/s);
  assert.equal(x.g.sandboxes.length, 1);
  assert.equal(limitedTo(env, T), Date.UTC(2099, 0, 1, 15));
  assert.ok(!readFileSync(join(env.CLOUDY_CLOUD_CONFIG, '..', 'claude-limits.json'), 'utf8').includes('tok-'), 'no token in the file');
  assert.ok(!said.includes('tok-'));
  // The next agent starts on the free account at once.
  await x.wait(await x.start({ prompt: 'more work' }));
  assert.equal(turns.at(-1).key, `${T}_2`);
});

test('with every account at its limit the agent stays open and the result says how to add one', async () => {
  const limited = { is_error: true, api_error_status: 429, result: LIMIT };
  const { x, turns, id } = await start({ [T]: limited, [`${T}_2`]: limited });
  const said = await x.wait(id);
  assert.equal(turns.length, 2, 'each account is tried once');
  assert.match(said, /reached its usage limit/);
  assert.match(said, /cloudycloud accounts add/);
  assert.ok(x.deps.open.has(id));
});

test('a rejected account is passed over, and a single account behaves as before', async () => {
  const two = await start({ [T]: { is_error: true, api_error_status: 401, result: 'Failed to authenticate' } });
  assert.match(await two.x.wait(two.id), /one@example\.com was rejected by Claude \(HTTP 401\).*\nall done/);
  const env = envOf(); delete env[`${T}_2`];
  const one = await start({ [T]: { is_error: true, api_error_status: 429, result: LIMIT } }, env);
  assert.match(await one.x.wait(one.id), /reached its usage limit/);
  assert.equal(one.turns.length, 1);
});

test("a worker that only quotes a limit message does not switch the account", () => {
  assert.equal(turnLimit({ error: true, text: `The tests failed.\n${LIMIT}` }), undefined);
  assert.equal(turnLimit({ error: false, text: LIMIT }), undefined);
});

test('the least used account comes first by the reading of Claw Router; a known limit comes before any reading', async () => {
  const env = envOf(), usage = async () => ({ 'one@example.com': 80, 'two@example.com': 5 });
  assert.equal(await pickClaude(env, undefined, { usage }), `${T}_2`);
  markClaudeLimit(env, `${T}_2`, Date.now() + 60_000);
  assert.equal(await pickClaude(env, undefined, { usage }), T);
  markClaudeLimit(env, T, Date.now() + 120_000);
  assert.equal(await pickClaude(env, undefined, { usage }), undefined);
  assert.equal(await pickClaude(env, undefined, { usage, any: true }), `${T}_2`, 'the one that is free again first');
  assert.deepEqual(claudeTokens({ CLOUDY_CLOUD_PROXY_SECRETS: `${T},${T}_3` }), [T, `${T}_3`]);
});

test('the reset time of a weekly limit is read with its day and zone', () => {
  const now = Date.UTC(2026, 11, 29, 19);
  assert.equal(limitUntil("You've hit your weekly limit · resets Jan 1, 2027, 3pm (UTC)", now), Date.UTC(2027, 0, 1, 15));
  assert.equal(limitUntil("You've hit your weekly limit · resets Dec 31, 10:30pm (UTC)", now), Date.UTC(2026, 11, 31, 22, 30));
  assert.equal(limitUntil("You've hit your weekly limit · resets Jan 2, 1am (UTC)", now), Date.UTC(2027, 0, 2, 1), 'the year turns');
  assert.equal(limitUntil("You've hit your weekly limit · resets 10pm (UTC)", now), Date.UTC(2026, 11, 29, 22));
});

test('when the limits cannot be saved, each account is still tried only once', async () => {
  const env = envOf();
  env.CLOUDY_CLOUD_CONFIG = '/dev/null/env';
  const rejected = { is_error: true, api_error_status: 401, result: 'Failed to authenticate' };
  const { x, turns, id } = await start({ [T]: rejected, [`${T}_2`]: rejected }, env);
  await x.wait(id);
  assert.deepEqual(turns.map((t) => t.key), [T, `${T}_2`]);
});

test('without a session to continue, the task is not started again on another account', async () => {
  const { x, turns, id } = await start({ [T]: { is_error: true, api_error_status: 429, result: LIMIT, session_id: undefined } });
  assert.doesNotMatch(await x.wait(id), /Continued on/);
  assert.equal(turns.length, 1);
});

test('a token pasted in place of the email is never shown', () => {
  assert.equal(accountLabel({ CLOUDY_CLOUD_TOKEN_ACCOUNT: 'sk-ant-oat01-secret' }, T), 'Claude account 1');
});
