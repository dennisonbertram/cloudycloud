// The job file: one JSON file per job in ~/.config/cloudy-cloud/jobs (CLOUDY_CLOUD_JOBS), folder mode 700, files 600.
// It holds ids, codes, times and costs. Never a prompt, description, reply, command output or key.
// `claims/` in the same folder maps a repo's request_id to the agent it started.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './config.mjs';
import { classify } from './errors.mjs';
import { hourly } from './machine.mjs';
import { PROVIDERS } from './providers/facts.mjs';

export const jobsDir = (env = process.env) => resolve(env.CLOUDY_CLOUD_JOBS || join(homedir(), '.config/cloudy-cloud/jobs'));
const KEEP = 5000;
const ID = /^[0-9a-f]{8}$/;
const CODE = /^[A-Za-z0-9_-]{1,40}$/;
const NAME = /^[A-Za-z0-9_.:\/@-]{1,160}$/; // profile, model, size, machine, provider, branch, owner
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OUTCOMES = ['running', 'done', 'failed', 'stopped', 'lost', 'unknown'];
// A create that failed like this may still have made a machine.
const UNSURE = new Set(['transient', 'create_unknown', 'ambiguous', 'cleanup_unconfirmed', 'error']);
export const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const repoOf = (url) => /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url ?? '')?.[1];
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const alivePid = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// USD an hour for one machine, or null when there is no known price (never 0). The one place a price comes from.
export function pricePerHour({ provider, machine, size }) {
  if (PROVIDERS[provider]?.kind === 'own') return 0; // the user's own machine
  if (provider !== 'instabox') return null;
  if (machine === 'linux') return Number(hourly(size ?? '4x8'));
  const gpu = /^gpu(?::l4(?::([1-4]))?)?$/.exec(machine ?? '');
  return gpu ? 0.765 * Number(gpu[1] ?? 1) : null;
}

const opt = (v, ok) => v === null || ok(v);
const str = (re) => (v) => typeof v === 'string' && re.test(v);
const n = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const FIELDS = {
  version: (v) => v === 1, id: str(ID), repo: (v) => opt(v, str(REPO)), branch: str(NAME), base_sha: (v) => opt(v, str(SHA)), pushed_sha: (v) => opt(v, str(SHA)),
  provider: (v) => opt(v, str(NAME)), agent: str(NAME), profile: (v) => opt(v, str(NAME)), model: (v) => opt(v, str(NAME)), size: (v) => opt(v, str(NAME)), machine: str(NAME),
  created: n, started: (v) => opt(v, n), ended: (v) => opt(v, n), start_ms: (v) => opt(v, n), outcome: (v) => OUTCOMES.includes(v), reason: (v) => opt(v, str(CODE)),
  check: (v) => opt(v, (c) => ['passed', 'failed', 'not_run'].includes(c?.status) && opt(c.sha, str(SHA)) && n(c.rounds) && Object.keys(c).length === 3),
  placements: (v) => Array.isArray(v) && v.every((p) => str(NAME)(p?.provider) && str(CODE)(p.code) && n(p.ms) && Object.keys(p).length === 3),
  usd_per_hour: (v) => opt(v, n), deleted: (v) => opt(v, n), prior_s: (v) => opt(v, n), prior_usd: (v) => opt(v, n),
  machine_s: (v) => opt(v, n), machine_usd: (v) => opt(v, n), model_usd: (v) => opt(v, n),
  owner: (v) => opt(v, str(NAME)), pid: n, claim: (v) => opt(v, str(/^[0-9a-f]{64}$/)),
};
// Not in every record: where uncommitted edits were saved, and a move to a replacement machine after a loss.
const EXTRA = {
  rescue: (v) => str(NAME)(v?.branch) && str(SHA)(v.sha) && Object.keys(v).length === 2,
  continued: (v) => str(CODE)(v?.reason) && str(SHA)(v.sha) && Object.keys(v).length === 2,
};
const valid = (r) => !!r && typeof r === 'object' && Object.keys(r).every((k) => k in FIELDS || EXTRA[k]?.(r[k])) && Object.entries(FIELDS).every(([k, ok]) => k in r && ok(r[k]));

// Machine seconds and estimated cost up to now (or to the confirmed deletion). null = unknown.
export function machineCost(r, { now = Date.now(), alive = alivePid } = {}) {
  if (r.started === null) {
    // A session that ended mid-start may have left a machine behind.
    const unsure = r.placements.some((p) => UNSURE.has(p.code)) || (r.outcome === 'running' && !alive(r.pid));
    return unsure ? { s: null, usd: null } : { s: r.prior_s, usd: r.prior_usd };
  }
  const end = r.deleted ?? (alive(r.pid) ? now : null);
  if (end === null) return { s: null, usd: null };
  const s = Math.max(0, end - r.started) / 1000;
  return {
    s: r.prior_s === null ? null : r.prior_s + s,
    usd: r.prior_usd === null || r.usd_per_hour === null ? null : r.prior_usd + (r.usd_per_hour * s) / 3600,
  };
}
const usd = (v) => (v === null ? 'unknown' : `$${v.toFixed(4)}`);
const costText = (machine, model, ongoing) => `Cost: machine ${usd(machine)}${machine !== null && ongoing ? ' so far' : ''} (estimate), model ${usd(model)}`;

export function createJobs(env = process.env, { owner = null, keep = KEEP, now = Date.now, alive = alivePid } = {}) {
  const dir = jobsDir(env), claims = join(dir, 'claims');
  const file = (id) => join(dir, `${id}.json`);
  const mkdir = (d) => { mkdirSync(d, { recursive: true, mode: 0o700 }); chmodSync(d, 0o700); };
  const tempFile = (target, value) => {
    const temp = `${target}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    return temp;
  };
  const read = (id) => {
    if (!ID.test(String(id))) return;
    try { const r = JSON.parse(readFileSync(file(id), 'utf8')); return valid(r) && r.id === id ? r : undefined; } catch { return; }
  };
  const list = () => {
    let names;
    try { names = readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.flatMap((f) => (f.endsWith('.json') ? [read(f.slice(0, -5))] : [])).filter(Boolean).sort((a, b) => b.created - a.created);
  };
  // ponytail: reads every record once the folder is at the cap; keep an index if job starts ever feel slow.
  const prune = () => {
    if (readdirSync(dir).filter((f) => f.endsWith('.json')).length <= keep) return;
    const rows = list();
    let extra = rows.length - keep;
    for (const r of rows.reverse()) {
      if (extra <= 0) break;
      if (!r.deleted && r.outcome !== 'stopped' && alive(r.pid)) continue; // still open
      rmSync(file(r.id), { force: true });
      if (r.claim) rmSync(join(claims, `${r.claim}.json`), { force: true });
      extra--;
    }
  };
  // A write failure never breaks a job.
  const save = (r) => {
    try {
      mkdir(dir);
      const done = r.deleted === null ? { s: null, usd: null } : machineCost(r);
      r.machine_s = done.s; r.machine_usd = done.usd;
      if (valid(r)) renameSync(tempFile(file(r.id), r), file(r.id));
    } catch { /* best effort */ }
  };

  const claimKey = (repo, requestId) => sha256(`${repo.toLowerCase()}\0${requestId}`);
  const claimFile = (key) => join(claims, `${key}.json`);
  // What a repeat of a claimed request_id gets: { error } or { agent_id, record?, alive }.
  const lookup = (repo, requestId, prompt) => {
    const key = claimKey(repo, requestId), path = claimFile(key);
    let c;
    try { c = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return;
      c = null;
    }
    if (!c || !ID.test(c.agent_id) || typeof c.prompt_sha !== 'string') return { error: `The record of request_id ${requestId} cannot be read, so nothing was started.\nNext step: check cloud_agent_list with all: true for a machine of this job, then call cloud_agent with a new request_id.` };
    if (c.prompt_sha !== sha256(prompt)) return { error: `request_id ${requestId} was already used in ${repo} with a different prompt, so nothing was started.\nNext step: call cloud_agent again with a new request_id.` };
    return { agent_id: c.agent_id, record: read(c.agent_id), alive: alive(c.pid) };
  };

  return {
    dir, read, list, lookup,
    // Exclusive create: returns { key } for the winner, else what lookup() returns. Throws when it cannot write.
    claim(repo, requestId, prompt, agentId) {
      const key = claimKey(repo, requestId), path = claimFile(key);
      mkdir(dir); mkdir(claims);
      const temp = tempFile(path, { repo, request_id: requestId, prompt_sha: sha256(prompt), agent_id: agentId, pid: process.pid, created: now() });
      try { linkSync(temp, path); return { key }; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        return lookup(repo, requestId, prompt);
      } finally { rmSync(temp, { force: true }); }
    },
    // The record of one agent in this process. Every method is safe to call at any time and never throws.
    track(a, claim = null) {
      const prior = read(a.id); // a recovery continues the same job on a new machine
      const carried = prior && machineCost(prior, { alive: () => false });
      const name = (v) => (str(NAME)(v) ? v : null);
      const r = {
        version: 1, id: a.id, repo: repoOf(a.origin) ?? null, branch: a.branch, base_sha: null, pushed_sha: prior?.pushed_sha ?? null,
        provider: null, agent: a.profile?.harness ?? 'claude', profile: name(a.profile?.name), model: name(a.profile?.model ?? a.model), size: name(a.size?.label), machine: name(a.kind?.label) ?? 'linux',
        created: prior?.created ?? now(), started: null, ended: null, start_ms: prior?.start_ms ?? null, outcome: 'running', reason: null, check: prior?.check ?? null,
        placements: prior?.placements ?? [], usd_per_hour: null, deleted: null, prior_s: carried ? carried.s : 0, prior_usd: carried ? carried.usd : 0,
        machine_s: null, machine_usd: null, model_usd: prior ? prior.model_usd : 0, ...(prior?.rescue && { rescue: prior.rescue }), owner: name(owner), pid: process.pid, claim: claim ?? prior?.claim ?? null,
        ...(prior?.continued && { continued: prior.continued }),
      };
      const counted = new WeakSet();
      // Claude Code's total_cost_usd is the running total of its session (a resumed run includes the runs before it), so
      // the latest figure of each session counts, plus what earlier machines of this job had already recorded.
      const sessions = new Map(), priorModelUsd = r.model_usd;
      let attemptAt = null;
      const safe = (fn) => (...args) => { try { return fn(...args); } catch { return undefined; } };
      const started = (provider, at) => {
        r.provider = name(provider);
        r.started = at;
        r.usd_per_hour = pricePerHour({ provider: r.provider, machine: r.machine, size: r.size });
      };
      const note = () => {
        if (!r.continued || !r.base_sha) r.base_sha = SHA.test(a.sha ?? '') ? a.sha : r.base_sha;
        save(r);
      };
      const deleted = safe(() => { if (r.started !== null && r.deleted === null) { r.deleted = now(); note(); } });
      const handle = {
        deleted,
        // Wraps the machine create, so each attempt is recorded with its provider, outcome code and time.
        creating: (create) => async (envs, options, labels, provider) => {
          const from = now();
          attemptAt = from;
          const placed = safe((code) => { r.placements.push({ provider: provider.name, code, ms: Math.max(0, now() - from) }); note(); });
          let sandbox;
          try { sandbox = await create(envs, options, labels, provider); } catch (error) {
            placed(str(CODE)(error?.code) ? error.code : 'error');
            throw error;
          }
          safe(() => { started(provider.name, from); r.deleted = null; })();
          placed('ok');
          return sandbox;
        },
        event: safe((e) => {
          if (e.type === 'machine') { if (r.started === null && e.provider) started(e.provider, attemptAt ?? now()); }
          else if (e.type === 'status' && e.status === 'running') {
            r.start_ms ??= Math.max(0, now() - r.created);
            Object.assign(r, { outcome: 'running', reason: null, ended: null });
          } else if (e.type === 'status' && e.status === 'stopped') {
            if (r.outcome === 'running') Object.assign(r, { outcome: 'stopped', reason: 'stopped', ended: now() });
            deleted();
          } else if (e.type !== 'agent') return;
          note();
        }),
        // The machine is confirmed gone and one replacement follows: what it cost moves to the job's earlier machines.
        continued: safe(({ sha, pushed }) => {
          deleted();
          const spent = machineCost(r);
          Object.assign(r, { prior_s: spent.s, prior_usd: spent.usd, started: null, deleted: null, usd_per_hour: null, continued: { reason: 'machine_gone', sha }, ...(pushed && { pushed_sha: sha }) });
          note();
        }),
        reason: safe((error) => { const c = str(CODE)(error?.code) ? error.code : classify(error?.message); r.reason = c === 'unknown' ? 'start_failed' : c; }),
        turn: safe((result) => {
          r.outcome = result.cancelled ? 'stopped' : result.unconfirmed ? 'unknown' : result.gone ? 'lost' : result.error ? 'failed' : 'done';
          r.reason = result.cancelled ? 'cancelled' : result.unconfirmed ? 'loss_unconfirmed' : result.gone ? 'machine_gone' : result.capped && result.error ? 'max_minutes' : result.error ? r.reason ?? (result.accountRejected ? 'account_rejected' : result.usageLimit ? 'usage_limit' : 'turn_failed') : null;
          r.ended = now();
          if (SHA.test(result.checkpointSha ?? '')) r.pushed_sha = result.checkpointSha;
          // Only the outcome: a.check and result.check.command hold the command, which is never written.
          const c = result.check;
          if (c && ['passed', 'failed', 'not_run'].includes(c.status)) r.check = { status: c.status, sha: SHA.test(c.sha ?? '') ? c.sha : null, rounds: n(c.rounds) ? c.rounds : 0 };
          if (result.gone) deleted();
          note();
        }),
        // A fallback took over during the job: the record names what runs now.
        profile: safe((p) => { r.profile = name(p.name); r.model = name(p.model); note(); }),
        pushed: safe((sha) => { if (SHA.test(sha ?? '') && r.pushed_sha !== sha) { r.pushed_sha = sha; note(); } }),
        rescued: safe(({ branch, sha }) => { r.rescue = { branch, sha }; note(); }),
        // Takes this harness run's figure once and returns the result's cost line. Only Claude Code on its own
        // models reports a true cost; one run without it makes the job's model cost unknown.
        costLine: safe((progress) => {
          if (!counted.has(progress)) {
            counted.add(progress);
            const cost = r.agent === 'claude' && !a.profile ? progress.final?.total_cost_usd : undefined;
            if (r.model_usd !== null && n(cost)) {
              sessions.set(progress.final.session_id ?? progress.sessionId ?? progress, cost);
              r.model_usd = [...sessions.values()].reduce((t, v) => t + v, priorModelUsd);
            } else r.model_usd = null;
            note();
          }
          return `\n${costText(machineCost(r, { now: now(), alive }).usd, r.model_usd, r.deleted === null)}`;
        }),
      };
      safe(() => { save(r); prune(); })();
      return handle;
    },
  };
}

// The outcome as shown: a job still marked running whose process is gone is not running.
export const shownOutcome = (r, alive = alivePid) => (r.outcome === 'running' && !alive(r.pid) ? 'unknown (its session ended)' : r.outcome);

const continuedLine = (c) => `continued once on a new machine (${c.reason}) from commit ${c.sha}`;

// cloud_agent_result for an agent that is not open in this session.
export function jobText(r, { now = Date.now(), alive = alivePid } = {}) {
  const m = machineCost(r, { now, alive });
  return [
    `agent_id: ${r.id}`,
    `status: ${shownOutcome(r, alive)}${r.reason ? ` (${r.reason})` : ''}, from the job file; the agent is not open in this session`,
    `branch: ${r.branch}`,
    `pushed commit: ${r.pushed_sha ?? 'none confirmed'}`,
    ...(r.continued ? [continuedLine(r.continued)] : []),
    ...(r.rescue ? [`uncommitted edits: saved to origin ${r.rescue.branch} at ${r.rescue.sha}`] : []),
    `check: ${r.check ? `${r.check.status}${r.check.sha ? ` at ${r.check.sha}` : ''}, ${r.check.rounds} rounds` : 'none'}`,
    costText(m.usd, r.model_usd, r.deleted === null),
    'The reply text is not kept on this computer.',
    `Next step: git fetch origin ${r.branch}${r.rescue ? ` ${r.rescue.branch}` : ''}`,
  ].join('\n');
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b), h = s.length >> 1; return !s.length ? null : s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

export function summarize(records, opts = {}) {
  const jobs = records.map((r) => {
    const m = machineCost(r, opts);
    return { ...r, outcome: shownOutcome(r, opts.alive), machine_s: m.s, machine_usd: m.usd };
  });
  const sum = (k) => jobs.reduce((t, j) => t + (j[k] ?? 0), 0);
  const totals = {
    jobs: jobs.length,
    unknown_cost: jobs.filter((j) => j.machine_usd === null || j.model_usd === null).length,
    machine_usd: sum('machine_usd'), unknown_machine_cost: jobs.filter((j) => j.machine_usd === null).length,
    model_usd: sum('model_usd'), unknown_model_cost: jobs.filter((j) => j.model_usd === null).length,
  };
  const names = [...new Set(jobs.flatMap((j) => [j.provider, ...j.placements.map((p) => p.provider)]).filter(Boolean))].sort();
  const providers = names.map((provider) => {
    const tries = jobs.flatMap((j) => j.placements).filter((p) => p.provider === provider);
    const ok = tries.filter((p) => p.code === 'ok');
    return { provider, jobs: jobs.filter((j) => j.provider === provider).length, starts_ok: ok.length, starts_tried: tries.length, median_start_ms: median(ok.map((p) => p.ms)), n: ok.length };
  });
  return { jobs, totals, providers };
}

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const USAGE = 'cloudycloud jobs [--since 7d] [--repo OWNER/NAME] [--json] [<id>]';
const secs = (s) => (s === null ? 'unknown' : s < 90 ? `${Math.round(s)}s` : `${Math.round(s / 60)}m`);
const line = (j) => `${j.id}  ${new Date(j.created).toISOString().slice(0, 16)}Z  ${j.repo ?? '?'}  ${j.provider ?? '-'}  ${j.outcome}${j.reason ? ` (${j.reason})` : ''}  ${j.branch}  ${secs(j.ended === null ? null : (j.ended - j.created) / 1000)}  machine ${usd(j.machine_usd)}  model ${usd(j.model_usd)}`;

export function jobsCommand(argv, { env = process.env, now = Date.now, alive = alivePid } = {}) {
  let since, repo, id, json = false;
  const bad = (what) => ({ code: 2, err: `${what}\nNext step: run ${USAGE}` });
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--since') {
      const m = /^(\d+)([mhd])$/.exec(argv[++i] ?? '');
      if (!m) return bad('--since takes a number and m, h or d, such as 7d.');
      since = now() - Number(m[1]) * UNITS[m[2]];
    } else if (a === '--repo') {
      repo = argv[++i];
      if (!REPO.test(repo ?? '')) return bad('--repo takes OWNER/NAME.');
    } else if (!id && ID.test(a)) id = a;
    else if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(a)) return { code: 2, err: `${a} is a run ID, not a job ID.\nNext step: cloudycloud resume ${a}` };
    else return bad(`Unknown argument "${a}".`);
  }
  const rows = createJobs(env).list().filter((r) => (!id || r.id === id) && (since === undefined || r.created >= since) && (!repo || r.repo?.toLowerCase() === repo.toLowerCase()));
  if (id && !rows.length) return { code: 1, err: `No job record for ${id}.\nNext step: run cloudycloud jobs to list the recorded ids.` };
  const report = summarize(rows, { now: now(), alive });
  if (json) return { code: 0, out: JSON.stringify(report) };
  if (!rows.length) return { code: 0, out: 'No jobs recorded.' };
  const t = report.totals;
  const detail = id ? report.jobs.flatMap((j) => [
    `agent ${j.agent}${j.profile ? `, profile ${j.profile}` : ''}, model ${j.model ?? 'default'}, machine ${j.machine}${j.size ? ` ${j.size}` : ''}`,
    `base ${j.base_sha ?? 'unknown'}, pushed ${j.pushed_sha ?? 'none confirmed'}`,
    `check ${j.check ? `${j.check.status}, ${j.check.rounds} rounds` : 'none'}; machine time ${secs(j.machine_s)}; start ${j.start_ms === null ? 'unknown' : secs(j.start_ms / 1000)}`,
    ...(j.continued ? [continuedLine(j.continued)] : []),
    `starts: ${j.placements.map((p) => `${p.provider} ${p.code} ${secs(p.ms / 1000)}`).join(', ') || 'none'}`,
  ]) : [];
  return {
    code: 0,
    out: [
      ...report.jobs.map(line), ...detail, '',
      `${t.jobs} job${t.jobs === 1 ? '' : 's'}, ${t.unknown_cost} with unknown cost. Known machine cost ${usd(t.machine_usd)} (estimate, ${t.unknown_machine_cost} unknown), model cost ${usd(t.model_usd)} (${t.unknown_model_cost} unknown).`,
      ...report.providers.map((p) => `${p.provider}: ${p.jobs} jobs, ${p.starts_ok} of ${p.starts_tried} starts succeeded, median start ${p.median_start_ms === null ? 'unknown' : secs(p.median_start_ms / 1000)} (n=${p.n})`),
    ].join('\n'),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { code, out, err } = jobsCommand(process.argv.slice(2), { env: loadEnv() });
  if (out) console.log(out);
  if (err) console.error(err);
  process.exitCode = code;
}
