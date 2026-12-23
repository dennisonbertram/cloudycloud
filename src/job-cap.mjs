// The time cap of a whole job: cloud_agent's max_minutes (docs/ROUTER.md, D4). It counts from the start of the machine
// create, over follow-ups, check rounds and autofix. Queue waiting does not count; a machine that was deleted and replaced does.
const MINUTE = 60_000;
// Setup can take 3 minutes for the secrets and about 2 for the repository, a turn needs at least 5, and the end keeps 5.
export const CAP_MIN_MINUTES = 15;
const CAP_MARGIN_MS = 5 * MINUTE; // kept at the end for the safety push (two tries of up to 2 minutes), the rescue and the delete
const LAST_MS = MINUTE; // with less working time than this left, no turn starts

// Returns { minutes } (undefined means no cap) or { error }.
export function capArg(value) {
  if (value === undefined || (Number.isInteger(value) && value >= CAP_MIN_MINUTES)) return { minutes: value };
  return { error: `invalid max_minutes: pass a whole number of ${CAP_MIN_MINUTES} or more. Starting a machine can take 5 minutes and the last 5 are kept to push the work.\nNext step: call cloud_agent again with max_minutes ${CAP_MIN_MINUTES} or more, or leave it out for no cap.` };
}
export const capFits = (minutes, p) => minutes * 60 <= (p.caps.maxTtlSeconds ?? Infinity);
export const capTooLong = (minutes, p) => `max_minutes ${minutes} is longer than a ${p.name} machine can live.\nNext step: call cloud_agent again with max_minutes ${Math.floor(p.caps.maxTtlSeconds / 60)} or less.`;

const left = (a) => a.maxMinutes * MINUTE - (a.capUsedMs ?? 0);
// Seconds the next machine may live. `standard` is the lifetime without a cap; the user's own CLOUDY_CLOUD_WORKER_HOURS still limits it.
export const machineSeconds = (a, env, p, standard) => (a.maxMinutes
  ? Math.max(60, Math.min(Math.ceil(left(a) / 1000), Number(env.CLOUDY_CLOUD_WORKER_HOURS) > 0 ? standard : p.caps.maxTtlSeconds ?? Infinity)) : standard);
export const countLostMachine = (a, from) => { if (a.maxMinutes) a.capUsedMs = (a.capUsedMs ?? 0) + Date.now() - from; };

// Called once the machine's real deadline is known: the work ends a margin before the cap or that deadline, whichever is first.
export function startCap(a) {
  if (!a.maxMinutes) return;
  const cap = a.capFrom + left(a), deadline = a.deleteAt ? new Date(a.deleteAt).getTime() : Infinity;
  a.capShort = deadline < cap - MINUTE;
  a.capAt = Math.min(cap, deadline);
  a.workUntil = a.capAt - CAP_MARGIN_MS;
}
// A recovery is the same job, so the time since the first machine started stays used. Returns false when none is left.
export function carryCap(a, previous) {
  if (!previous?.maxMinutes) return true;
  a.maxMinutes = previous.maxMinutes;
  a.capUsedMs = (previous.capUsedMs ?? 0) + (previous.capFrom ? Date.now() - previous.capFrom : 0);
  return left(a) >= CAP_MARGIN_MS + 5 * MINUTE;
}
export const workLeft = (a) => (a.workUntil ?? Infinity) - Date.now();
export const capDue = (a) => workLeft(a) < LAST_MS;
export const capWhy = (a) => `The job reached ${a.capShort ? `the end of its machine's lifetime, which is shorter than its ${a.maxMinutes}-minute cap (max_minutes)` : `its ${a.maxMinutes}-minute cap (max_minutes)`}`;
const nextBase = (a, tip) => (tip ? `call cloud_agent with base "${tip}" and a prompt that says what is left` : 'call cloud_agent again with a larger max_minutes');
// The branch that holds the job's latest work on origin, or undefined.
export const capTip = (a, push) => (a.rescueOld ? undefined : a.rescue?.branch) ?? (push?.sha ?? a.recoveryRecord?.checkpointSha ? a.branch : undefined);
export const capRefusal = (a) => `${capWhy(a)}, so agent ${a.id} takes no more messages.\nNext step: ${nextBase(a, capTip(a))}.`;

// What the result says when the cap ended the job. `saved` is savedText() of the last save, `s` that save.
export function capText(a, s, saved) {
  const pushed = s.push.gone ? `The machine was already gone. Work that was pushed before is on ${a.branch} on origin.` : s.push.sha ? `Pushed to ${a.branch} on origin, last commit ${s.push.sha.slice(0, 7)}.` : 'No commit was pushed, because the worker made none.';
  if (!s.ok) {
    const shell = a.provider?.caps?.hasShell ? `run cloudycloud shell ${a.id} before then and push the work by hand` : 'the work that is only on that machine cannot be reached';
    return `${capWhy(a)}, but its last work could not be saved (${s.why}). Its machine is kept until ${new Date(a.capAt).toISOString()} and is deleted then.\nNext step: ${shell}, then ${nextBase(a, capTip(a, s.push))}.`;
  }
  return [`${capWhy(a)}, so its work was ended and its machine deleted.`, pushed, saved, `Next step: ${nextBase(a, capTip(a, s.push))}.`].filter(Boolean).join('\n');
}
