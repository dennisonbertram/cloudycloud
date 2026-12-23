// Continue after a lost machine (docs/ROUTER.md, stories B5 and B6): decide whether a job may move to one replacement
// machine and from which commit, and write what the caller and the replacement worker are told.
// Nothing here creates or deletes a machine; run-subagent.mjs does that.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { confirmOriginalGone } from './recovery.mjs';

// Bounded and never prompting: a job must not hang because origin does not answer.
const boundedGit = async (cwd, ...args) => (await promisify(execFile)('git', args, { cwd, maxBuffer: 1 << 20, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();

export const MIN_LEFT_MS = 2 * 60_000; // less than this left of the turn or the machine time: no replacement
// A provider can keep listing a machine while it deletes it, so an unconfirmed loss is looked at again for up to 2 minutes.
const CONFIRM_TRIES = 24, CONFIRM_WAIT_MS = 5000;
const short = (sha) => sha.slice(0, 7);

// True when a turn result says that the machine is gone or could not be reached. A turn the user cancelled is left alone.
export const lossSuspected = (r) => !r.cancelled && Boolean(r.gone || r.unreachable);

// Returns { on_loss } checked, or { error }.
export function onLossArg(value, role) {
  if (value === undefined) return {};
  if (value !== 'continue') return { error: 'invalid on_loss: the only value is "continue".\nNext step: call cloud_agent again with on_loss "continue", or leave it out to get the loss reported instead.' };
  if (role === 'coordinator') return { error: 'on_loss works for workers only, because the workers of a lost coordinator may still be running.\nNext step: call cloud_agent again with role "worker" and on_loss, or start the coordinator without on_loss.' };
  return { onLoss: value };
}

// The branch tip on origin: { sha }, { none: true } or { error: true }.
async function originTip(a, git) {
  let rows;
  try { rows = await git(a.root, 'ls-remote', '--heads', 'origin', `refs/heads/${a.branch}`); } catch { return { error: true }; }
  if (!rows) return { none: true };
  const sha = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\//.exec(rows)?.[1];
  return sha ? { sha } : { error: true };
}

// Returns { gone, reason, tip, machine, provider } plus `from` { sha, pushed } when a replacement may start, or `refused` when
// the caller asked for one and it may not. The tip is read after the loss is confirmed, so the lost worker cannot move it.
export async function assessLoss(a, { provider, owner, deadline, git = boundedGit, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), halted = () => false }) {
  const machine = String(a.sandbox.id);
  let state = await confirmOriginalGone({ id: a.id, machine, owner }, provider);
  const since = now();
  for (let n = 0; !state.ok && now() - since < CONFIRM_TRIES * CONFIRM_WAIT_MS && a.onLoss === 'continue' && !a.continued && n < CONFIRM_TRIES && !halted(); n++) {
    await sleep(CONFIRM_WAIT_MS);
    if (!halted()) state = await confirmOriginalGone({ id: a.id, machine, owner }, provider);
  }
  if (state.ok && a.onLoss !== 'continue') return { gone: true, provider: provider.name }; // reported as before, without asking origin
  const tip = await originTip(a, git);
  const loss = { gone: state.ok, reason: state.reason, tip, machine, provider: provider.name };
  if (!state.ok) return loss;
  const refuse = (refused) => ({ ...loss, refused });
  if (a.continued) return refuse('it was already continued once, the maximum for a job');
  if (a.deleteAt && a.deleteAt - now() < MIN_LEFT_MS) return refuse(`its machine time ends at ${new Date(a.deleteAt).toISOString()}, and a replacement does not extend it`);
  if (deadline && deadline - now() < MIN_LEFT_MS) return refuse(`its turn ends at ${new Date(deadline).toISOString()}, and a replacement does not extend it`);
  if (tip.error) return refuse('origin could not be read from this computer, so the commit to continue from is unknown (git here needs read access to the repository; gh auth setup-git gives it)');
  const known = a.recoveryRecord?.checkpointSha;
  if (tip.none) {
    if (known) return refuse(`commit ${known} was pushed to ${a.branch} earlier, but the branch is no longer on origin`);
    // The start may be a snapshot of uncommitted edits, which exists only as a commit object in the local repo.
    try { await git(a.root, 'cat-file', '-e', `${a.sha}^{commit}`); } catch { return refuse(`nothing was pushed, and the start commit ${a.sha} is no longer in the local repo, so the same start cannot be rebuilt`); }
    return { ...loss, from: { sha: a.sha, pushed: false, advanced: false } };
  }
  const base = known ?? a.sha;
  try { await git(a.root, 'fetch', '-q', 'origin', tip.sha); } catch { return refuse(`commit ${tip.sha} of ${a.branch} could not be fetched from origin`); }
  try { await git(a.root, 'merge-base', '--is-ancestor', base, tip.sha); } catch (e) {
    return refuse(e?.code === 1 ? `origin ${a.branch} is at ${tip.sha}, which does not descend from ${base}, the last commit known to belong to this job` : `it could not be proved that ${tip.sha} on origin ${a.branch} descends from ${base}`);
  }
  return { ...loss, from: { sha: tip.sha, pushed: true, advanced: tip.sha !== known } }; // advanced: pushed by the lost turn itself
}

// What the caller gets when no replacement started. `message` is the follow-up that was running, or undefined in the first turn.
export function lossText(a, loss, message) {
  const { tip } = loss, known = a.recoveryRecord?.checkpointSha;
  const base = tip.sha ?? known ?? a.sha;
  const last = tip.sha ? `Last commit on origin ${a.branch}: ${tip.sha}.`
    : tip.none ? `${known ? `Origin no longer has ${a.branch}; the last commit confirmed there was ${known}` : `No commit was pushed to origin ${a.branch}; the job started from ${a.sha}`}.`
      : `Origin could not be read. ${known ? `The last commit confirmed on ${a.branch} was ${known}` : `No commit was confirmed on ${a.branch}; the job started from ${a.sha}`}.`;
  const { issue, ...args } = a.callArgs ?? {};
  const call = { ...args, ...(message === undefined ? issue !== undefined && { issue } : { prompt: message }), base };
  return [
    loss.gone ? `The job was not continued: ${loss.refused}.` : `Machine state: unknown, not retried: ${loss.reason}.`,
    loss.gone ? `The old machine ${loss.machine} on ${loss.provider} is confirmed gone.` : `The old machine ${loss.machine} on ${loss.provider} may still be running and may still push to ${a.branch}. Agent ${a.id} stays open: cloud_agent_message continues it if the machine answers again, and cloud_agent_stop deletes the machine.`,
    last,
    `Next step: to start a copy on a new branch from ${short(base)}, call cloud_agent with:\n${JSON.stringify(call)}`,
  ].join('\n');
}

export const continuedText = (c) => `continued once from ${c.pushed ? 'pushed' : 'start'} commit ${short(c.sha)} after machine ${c.machine} on ${c.provider} was lost`;

// The first lines of the result of a continued turn.
export const continuedNote = (a) => `The machine of this job was lost during this turn (${a.continued.machine} on ${a.continued.provider}, confirmed gone). The job continued once on a new machine${a.provider?.name ? ` on ${a.provider.name}` : ''} from commit ${a.continued.sha} (${a.continued.pushed ? `the tip of origin ${a.branch}` : 'the original start, because nothing was pushed'}). The lost worker's conversation and unpushed work are gone.`;

export const replacementPrompt = (a, message, first) => `A previous worker on this job was lost together with its machine, and you replace it. You are on branch ${a.branch} at commit ${a.continued.sha}, ${a.continued.pushed ? 'the last commit it pushed' : 'the original start of the job, because it pushed nothing'}. Its earlier conversation is gone, and so is any work it did not push.
Its later actions (pushes, pull requests, comments, calls to other services) may already have happened. Before you repeat any of them, check what is already done: read the git log, and look at existing pull requests, comments and outside state.

${first ? 'The task' : 'The follow-up message it was working on (messages before this one are gone; use the git log for context)'}:

${message}`;
