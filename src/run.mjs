#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNamedSessionTransport } from './session-transport.mjs';
import { currentRepo, loadEnv } from './config.mjs';
import { combine, loadProviders } from './providers/index.mjs';
import { explainSubagent } from './run-subagent.mjs';
import { FILES_META } from './files.mjs';
import { CONDITIONAL_STOP_EXTENSION } from './mcp.mjs';

const usage = 'Usage: cloudycloud run [--repo PATH] [--profile NAME] [--workspace PATH] [--session NAME] [--timeout SECONDS] [--check COMMAND] [--check-rounds N] [--check-timeout MINUTES] [--on-loss continue] [--max-minutes N] [--files-in DIR] [--files-out DIR] [--json] [--explain] -- PROMPT';
const resumeUsage = 'Usage: cloudycloud resume RUN-ID [--json] [--timeout SECONDS]';
const MAX_TIMEOUT_SECONDS = 86_400;
const packageVersion = createRequire(import.meta.url)('../package.json').version;
const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
export const isDifferentRunTurn = (candidate, expectedTurnId) => Boolean(expectedTurnId && candidate?.turn_id && candidate.turn_id !== expectedTurnId);
const currentUid = () => process.getuid?.() ?? 0;
const runHome = () => resolve(process.env.CLOUDY_CLOUD_SESSION_HOME || homedir());
const runDirectory = () => join(runHome(), '.config', 'cloudy-cloud', 'runs');
const runFile = (id) => join(runDirectory(), `${id}.json`);
const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function writeRunRecord(record) {
  const dir = runDirectory();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort on platforms without chmod */ }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== currentUid()) || (stat.mode & 0o077)) throw new Error('Run records are not private to this user.');
  const file = runFile(record.id);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}

function readRunRecord(id) {
  if (!runIdPattern.test(id)) throw new Error('Run ID is invalid. Copy the full ID printed by cloudycloud run.');
  const file = runFile(id);
  let stat;
  try { stat = lstatSync(file); } catch (e) { if (e.code === 'ENOENT') throw new Error(`Run ${id} is not available for this user.`); throw e; }
  if (!stat.isFile() || (process.getuid && stat.uid !== currentUid()) || (stat.mode & 0o077)) throw new Error('Run record is not private to this user.');
  let record;
  try { record = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('Run record is unreadable.'); }
  if (record.id !== id || record.uid !== currentUid()) throw new Error('Run record does not belong to this user.');
  return record;
}

export function parse(argv) {
  const out = { json: false, explain: false, timeout: 35 * 60, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { out.rest = argv.slice(i + 1); break; }
    if (arg === '--json') { out.json = true; continue; }
    if (arg === '--explain') { out.explain = true; continue; }
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (['--repo', '--profile', '--workspace', '--session', '--timeout', '--description', '--model', '--issue', '--base', '--prompt', '--check', '--check-rounds', '--check-timeout', '--on-loss', '--max-minutes', '--files-in', '--files-out'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--timeout') {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_TIMEOUT_SECONDS) throw new Error(`--timeout must be from 1 to ${MAX_TIMEOUT_SECONDS} seconds`);
        out.timeout = Number(value);
      } else if (arg === '--check-rounds' || arg === '--check-timeout' || arg === '--max-minutes') {
        if (!/^\d+$/.test(value)) throw new Error(`${arg} needs a whole number`);
        out[{ '--check-rounds': 'check_rounds', '--check-timeout': 'check_timeout_minutes', '--max-minutes': 'max_minutes' }[arg]] = Number(value);
      } else if (arg === '--on-loss' && value !== 'continue') {
        throw new Error('--on-loss takes the value continue');
      } else if (arg.startsWith('--files-')) out[arg.slice(2).replace('-', '_')] = resolve(value);
      else out[arg.slice(2).replaceAll('-', '_')] = value;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    out.rest = argv.slice(i);
    break;
  }
  if (!out.help) out.repo ??= currentRepo();
  out.prompt ??= out.rest.join(' ');
  if (!out.help && !out.prompt.trim()) throw new Error('a task prompt is required');
  return out;
}

function rpcClient(transport) {
  let nextId = 0;
  const pending = new Map();
  transport.onmessage = (message) => {
    if (message?.id === undefined) return;
    const wait = pending.get(message.id);
    if (!wait) return;
    pending.delete(message.id);
    if (message.error) wait.reject(Object.assign(new Error(message.error.message ?? 'MCP request failed'), { code: message.error.code }));
    else wait.resolve(message.result);
  };
  transport.onerror = (error) => {
    for (const wait of pending.values()) wait.reject(error instanceof Error ? error : new Error(String(error)));
    pending.clear();
  };
  transport.onclose = () => {
    for (const wait of pending.values()) wait.reject(new Error('the MCP owner connection closed'));
    pending.clear();
  };
  const request = (method, params = {}, timeoutMs = 10_000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP request ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
    pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
    Promise.resolve(transport.send({ jsonrpc: '2.0', id, method, params })).catch((error) => {
      pending.delete(id);
      reject(error);
    });
  });
  const notify = (method, params = {}) => transport.send({ jsonrpc: '2.0', method, params });
  return { request, notify };
}

const toolCall = async (client, name, args, more) => client.request('tools/call', { name, arguments: args, ...more }, name === 'cloud_agent_wait' ? ((args.timeout_seconds ?? 600) * 1000 + 5000) : 15_000);
const outputText = (result) => result?.content?.find((block) => block.type === 'text')?.text ?? '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The conditional stop asks the owner to verify the worker workspace before deleting it. A failure
// other than "not-stopped" is retried; "not-stopped" and success end the loop.
async function attemptConditionalStop(client, agentId, turnId) {
  let outcome, stopError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const stopped = await toolCall(client, 'cloud_agent_stop', { agent_ids: [agentId], expected_turn_id: turnId, expected_status: 'idle' });
      outcome = stopped?.structuredContent?.agents?.[0];
      const stopText = outputText(stopped);
      if (stopped?.isError) stopError = stopText || 'the stop request failed';
      else if (outcome?.status === 'stopped' || outcome?.status === 'not-open') { stopError = undefined; break; }
      else if (outcome?.status === 'not-stopped') { stopError = outcome.message ?? 'the worker changed state before automatic cleanup'; break; }
      else stopError = outcome?.message ?? stopText ?? 'the provider did not confirm machine deletion';
    } catch (error) { stopError = error.message; }
    if (attempt < 2) await pause(250 * (attempt + 1));
  }
  return { outcome, stopError, changedTurn: outcome?.status === 'not-stopped' };
}

// The recheck inside a conditional stop can push (and checkpoint) a commit the turn result did not
// know about; the cached result must then name the newer verified sha.
const CHECKPOINT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const applyStopOutcomeCheckpoint = (record, outcome) =>
  CHECKPOINT_OID.test(outcome?.checkpoint_sha ?? '') && record.cached_result?.checkpoint_sha !== outcome.checkpoint_sha
    ? { ...record, cached_result: { ...record.cached_result, checkpoint_sha: outcome.checkpoint_sha } }
    : record;

const filesMeta = (o) => (o.files_in || o.files_out ? { _meta: { [FILES_META]: { files_in: o.files_in, files_out: o.files_out } } } : {});
const jobOptions = (o) => ({ ...(o.max_minutes !== undefined && { max_minutes: o.max_minutes }), ...checkOptions(o) });
const checkOptions = (o) => (o.check ? { check: o.check, ...(o.check_rounds !== undefined && { check_rounds: o.check_rounds }), ...(o.check_timeout_minutes !== undefined && { check_timeout_minutes: o.check_timeout_minutes }) } : {});
// A check that failed or did not run makes the command exit non-zero, even though the worker itself succeeded.
const checkBad = (result) => Boolean(result.check && result.check.status !== 'passed');

async function run(options, resumeRecord) {
  const repo = await realpath(options.repo).catch(() => { throw new Error(`repo does not exist: ${options.repo}`); });
  if (options.explain) {
    const env = loadEnv();
    const providers = await loadProviders(env);
    const provider = providers.length === 1 ? providers[0] : combine(providers);
    const explained = await explainSubagent({
      prompt: options.prompt,
      description: options.description ?? options.prompt.replace(/\s+/g, ' ').slice(0, 80),
      ...(options.profile && { profile: options.profile }),
      ...(options.workspace && { workspace: options.workspace }),
      ...(options.model && { model: options.model }),
      ...(options.issue && { issue: options.issue }),
      ...(options.base && { base: options.base }),
      ...jobOptions(options),
      ...(options.on_loss && { on_loss: options.on_loss }),
    }, { env, cwd: repo, provider, providers, open: new Map(), tasks: new Map(), mcpReq: filesMeta(options) });
    return explained.structuredContent ?? { status: 'failed', error: true, message: outputText(explained) || 'No explanation was returned.' };
  }
  if (resumeRecord && repo !== resumeRecord.repo) throw new Error(`Run ${resumeRecord.id} belongs to ${resumeRecord.repo}; resume it from that repository.`);
  const id = resumeRecord?.id ?? randomUUID();
  const name = resumeRecord?.session ?? options.session ?? `run-${randomBytes(6).toString('hex')}`;
  let record = resumeRecord ?? { id, uid: currentUid(), repo, session: name, agent_id: null, description: options.description ?? options.prompt.replace(/\s+/g, ' ').slice(0, 80), ...(options.check && { check: options.check }), ...((options.files_in || options.files_out) && { files: true }), created_at: Date.now() };
  if (!resumeRecord) {
    writeRunRecord(record);
  }
  const transport = await createNamedSessionTransport({ name, repo, home: runHome(), requireExisting: !!resumeRecord });
  const client = rpcClient(transport);
  let agentId;
  let final;
  let timedOut = false;
  try {
    await transport.start();
    const init = await client.request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cloudy-cloud-run', version: packageVersion },
    });
    if (init?.protocolVersion !== '2025-11-25') throw new Error('the MCP owner did not accept the CLI protocol');
    // Only an owner advertising the workspace-verifying stop may get the conditional-stop request:
    // a 0.6.0 owner deletes without the live-workspace recheck, so it keeps the worker instead.
    const canConditionalStop = init?.capabilities?.extensions?.[CONDITIONAL_STOP_EXTENSION] !== undefined;
    await client.notify('notifications/initialized');

    const args = resumeRecord ? {} : {
      prompt: options.prompt,
      description: options.description ?? options.prompt.replace(/\s+/g, ' ').slice(0, 80),
      ...(options.profile && { profile: options.profile }),
      ...(options.workspace && { workspace: options.workspace }),
      ...(options.model && { model: options.model }),
      ...(options.issue && { issue: options.issue }),
      ...(options.base && { base: options.base }),
      ...jobOptions(options),
      ...(options.on_loss && { on_loss: options.on_loss }),
    };
    let started;
    try {
      if (resumeRecord) {
        if (!record.agent_id) throw new Error('The worker start was not confirmed before the original terminal disconnected; refusing to start a duplicate worker.');
        agentId = record.agent_id;
        started = { structuredContent: { agent_id: agentId, branch: record.branch, provider: record.provider, profile: record.profile } };
      } else started = await toolCall(client, 'cloud_agent', args, filesMeta(options));
    }
    catch (error) {
      final = {
        status: 'failed', error: true, recoverable: true, session: name, repo,
        run_id: id,
        message: `The CLI could not confirm whether the worker started: ${error.message}`,
        action: `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and call cloud_agent_list to check for the worker described as ${JSON.stringify(args.description)}; stop it after you have preserved any result.`,
      };
      return final;
    }
    const startData = started?.structuredContent;
    agentId = startData?.agent_id ?? /agent_id: ([0-9a-f]{8})/.exec(outputText(started))?.[1];
    if (started?.isError || !agentId) {
      final = { ...(startData ?? {}), status: 'failed', error: true, message: startData?.message ?? outputText(started) };
      final.run_id = id;
      if (agentId) Object.assign(final, { agent_id: agentId, recoverable: true, session: name, repo, action: `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and call cloud_agent_result or cloud_agent_wait for agent ${agentId}.` });
      return final;
    }
    if (!resumeRecord) {
      record = { ...record, agent_id: agentId, turn_id: startData?.turn_id, branch: startData?.branch, provider: startData?.provider, profile: startData?.profile };
      writeRunRecord(record);
      process.stderr.write(`Run ID: ${id}\nResume with: cloudycloud resume ${id}\n`);
      // An older session owner ignores max_minutes; the caller must not believe the job is capped.
      if (options.max_minutes !== undefined && startData?.max_minutes !== options.max_minutes) process.stderr.write(`The session owner does not support --max-minutes, so this job has no cap.\nNext step: restart the session with an updated cloudycloud, or stop the worker by hand.\n`);
    }

    const reconnect = `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)}, then call cloud_agent_result or cloud_agent_wait for agent ${agentId} and stop it after you have preserved the result.`;
    const preserveAction = (agent) => agent?.workspace_dirty === true
      ? `Keep the worker open. Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)}, call cloud_agent_message for ${agentId} to ask it to commit and push the remaining workspace changes, then inspect cloud_agent_result before stopping it.`
      : `Keep the worker open. Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and inspect cloud_agent_result and cloud_agent_list for ${agentId}; workspace status was not confirmed, so do not stop it until you have checked for uncommitted work.`;
    const preserveFailure = (agent) => ({ ...agent, status: 'failed', error: true, preserve_worker: true, recoverable: true, session: name, repo,
      message: agent.files?.out?.status === 'failed' ? `The files of the agent could not be copied to ${agent.files.out.dir}: ${agent.files.out.error}. The machine is kept.` : agent.workspace_dirty === true ? 'The worker left uncommitted workspace changes; the CLI kept it open for recovery.' : 'The worker workspace status could not be confirmed; the CLI kept it open for inspection.',
      action: agent.files?.out?.status === 'failed' ? `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)}. ${agent.files.out.next}` : preserveAction(agent) });
    const changedTurnFailure = () => ({ status: 'failed', error: true, recoverable: true, preserve_worker: true, agent_id: agentId, session: name, repo,
      message: 'The worker has a newer turn than the one attached to this run; the CLI left it open.',
      action: `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and inspect cloud_agent_list and cloud_agent_result for ${agentId} before deciding what to stop.` });
    const deadline = Date.now() + options.timeout * 1000;
    while (Date.now() < deadline) {
      const seconds = Math.max(1, Math.min(1500, Math.ceil((deadline - Date.now()) / 1000)));
      let waited;
      try { waited = await toolCall(client, 'cloud_agent_wait', { agent_ids: [agentId], timeout_seconds: seconds }); }
      catch (error) {
        final = { status: 'failed', agent_id: agentId, branch: startData?.branch, provider: startData?.provider, profile: startData?.profile, error: true, recoverable: true, session: name, repo, message: `Could not confirm worker completion: ${error.message}`, action: `Run cloudycloud resume ${id} to wait for the same worker. Or: ${reconnect}` };
        break;
      }
      let agent = waited?.structuredContent?.agents?.[0];
      if (isDifferentRunTurn(agent, record.turn_id)) {
        final = changedTurnFailure();
        break;
      }
      if (agent && ['idle', 'failed', 'stopped'].includes(agent.status) && (!agent.result || agent.reported)) {
        try {
          const latest = await toolCall(client, 'cloud_agent_result', { agent_id: agentId });
          const latestAgent = latest?.structuredContent;
          if (isDifferentRunTurn(latestAgent, record.turn_id)) {
            final = changedTurnFailure();
            break;
          }
          if (!latest?.isError && latestAgent?.result) agent = { ...agent, ...latestAgent };
        } catch { /* the wait response remains the best available state */ }
      }
      if (agent && (['idle', 'failed', 'stopped'].includes(agent.status) || agent.cap_reached)) {
        if (agent.cap_reached && agent.result) {
          // The owner already saved the work and deleted the machine, or says until when it keeps it. There is nothing to stop.
          final = { ...agent, status: agent.error ? 'failed' : 'completed', error: !!agent.error, session: name, repo, ...(agent.error && { message: agent.result.split('\n').find((l) => l.startsWith('The job reached')) ?? 'The job reached its cap (max_minutes).', ...(!agent.action && { action: 'read the result above' }) }) };
          break;
        }
        if (waited?.isError || !agent.result || agent.error || agent.status !== 'idle') {
          final = { ...agent, status: 'failed', error: true, recoverable: true, session: name, repo, action: reconnect };
          if (agent.preserve_worker) final = preserveFailure(agent);
          break;
        }
        final = { ...agent, status: 'completed', error: false };
        break;
      }
    }
    if (!final) {
      timedOut = true;
      final = { status: 'failed', agent_id: agentId, branch: startData?.branch, profile: startData?.profile, error: true, recoverable: true, session: name, repo, message: `Worker did not finish within ${options.timeout} seconds.`, action: `The worker is still running. Run cloudycloud resume ${id} --timeout ${Math.min(MAX_TIMEOUT_SECONDS, options.timeout * 2)} to keep waiting for it. Or: ${reconnect}` };
    }
    // An older session owner ignores `check`; that must not read as success, now or when `resume` replays the saved result.
    if (record.check && !final.check && !final.error) final.check = { status: 'not_run', command: record.check, reason: 'the session owner did not run it; restart the session with an updated cloudy-cloud' };
    // An older session owner ignores the files options, so the agent ran without them.
    if (record.files && !final.files && final.status === 'completed') {
      final = { ...final, status: 'failed', error: true, preserve_worker: !final.cap_reached, recoverable: true, session: name, repo, message: 'The session owner is an older version that ignored --files-in and --files-out, so the agent ran without your files and none came back.',
        action: `Stop agent ${agentId} when its work is safe (cloudycloud machines stop ${agentId}), then run the command again without --session or with a new session name.` };
    }
    if (final.status === 'completed' && !final.cap_reached) {
      if (final.preserve_worker) {
        final = preserveFailure(final);
      } else if (!final.turn_id) {
        final = { ...final, status: 'failed', error: true, preserve_worker: true, recoverable: true, session: name, repo,
          message: 'The result did not identify its completed turn, so the CLI kept the worker open instead of stopping a possibly resumed task.',
          action: `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and inspect cloud_agent_list before stopping ${agentId}.` };
      } else {
        // Persist the completed result, with cleanup marked pending, before asking the owner to delete the
        // worker: if this process exits while cleanup is in flight, resume re-checks instead of replaying success.
        if (typeof final.result === 'string') {
          record = { ...record, status: 'completed', turn_id: final.turn_id, cleanup_error: true, cached_result: { ...final, run_id: id }, updated_at: Date.now() };
          writeRunRecord(record);
        }
        if (!canConditionalStop) {
          final = { ...final, status: 'failed', error: true, cleanup_error: true, preserve_worker: true, recoverable: true, session: name, repo,
            message: 'The worker finished, but this session owner predates the workspace-verifying automatic stop, so the worker was kept instead of risking deletion.',
            action: `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)}, inspect cloud_agent_result and the workspace for ${agentId}, then call cloud_agent_stop when you have confirmed the work is safe on origin. Restart the session with an updated cloudycloud to enable automatic cleanup.` };
        } else {
          const { outcome, stopError, changedTurn } = await attemptConditionalStop(client, agentId, final.turn_id);
          if (CHECKPOINT_OID.test(outcome?.checkpoint_sha ?? '') && final.checkpoint_sha !== outcome.checkpoint_sha) final = { ...final, checkpoint_sha: outcome.checkpoint_sha };
          record = applyStopOutcomeCheckpoint(record, outcome);
          if (stopError) {
            const action = changedTurn
              ? (outcome?.action ?? `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and inspect cloud_agent_list for ${agentId}; a newer turn may be running, so decide manually whether to stop it.`)
              : `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and retry cloud_agent_stop for ${agentId}. The worker remains tracked while deletion is unconfirmed.`;
            final = { ...final, status: 'failed', error: true, cleanup_error: true, preserve_worker: !changedTurn, recoverable: true, session: name, repo,
              message: changedTurn ? (stopError || 'The worker resumed before automatic cleanup; the CLI did not stop the newer turn.') : `The worker finished, but deletion was not confirmed after three attempts: ${stopError}`,
              action };
          }
        }
      }
    }
    final.run_id = id;
    const { cleanup_error: _pending, ...settled } = record; // the pending marker clears once the stop outcome is known
    record = {
      ...settled,
      status: final.status,
      ...(final.turn_id && { turn_id: final.turn_id }),
      ...(final.cleanup_error && { cleanup_error: true }), // cleanup is recorded separately; the completed result above stays replayable
      ...(!record.cached_result && !timedOut && final.files?.out?.status !== 'failed' && // resume asks the owner again: the copy may have worked since
         final.turn_id && typeof final.result === 'string' && { cached_result: final }),
      updated_at: Date.now(),
    };
    writeRunRecord(record);
    return final;
  } catch (error) {
    error.runId = id;
    throw error;
  } finally {
    await transport.close().catch(() => {});
    if (timedOut) process.exitCode = 124;
  }
}

// Resume over a record whose cached result finished but whose cleanup never confirmed deletion:
// reconnect to the session owner and retry the conditional stop instead of replaying a plain success.
// An owner without the workspace-verifying capability keeps the worker and gets told how to stop it.
async function settleCachedCleanup(record) {
  const { session: name, repo } = record;
  let result = { ...record.cached_result, run_id: record.id };
  const keep = (message, action) => ({ ...result, status: 'failed', error: true, cleanup_error: true, preserve_worker: true, recoverable: true, session: name, repo, message, action });
  if (!record.agent_id || !record.turn_id) {
    return keep('The worker finished, but deletion was never confirmed and the run record cannot drive a conditional stop.',
      `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)}, inspect cloud_agent_result and cloud_agent_list, then call cloud_agent_stop when you have confirmed the work is safe on origin.`);
  }
  let transport;
  try {
    transport = await createNamedSessionTransport({ name, repo, home: runHome(), requireExisting: true });
    await transport.start();
    const client = rpcClient(transport);
    const init = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cloudy-cloud-run', version: packageVersion } });
    await client.notify('notifications/initialized');
    if (init?.capabilities?.extensions?.[CONDITIONAL_STOP_EXTENSION] === undefined) {
      return keep('The worker finished, but this session owner predates the workspace-verifying automatic stop, so the worker was kept instead of risking deletion.',
        `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)}, inspect cloud_agent_result and the workspace for ${record.agent_id}, then call cloud_agent_stop when you have confirmed the work is safe on origin. Restart the session with an updated cloudycloud to enable automatic cleanup.`);
    }
    const { outcome, stopError, changedTurn } = await attemptConditionalStop(client, record.agent_id, record.turn_id);
    const updated = applyStopOutcomeCheckpoint(record, outcome);
    if (updated !== record) result = { ...updated.cached_result, run_id: record.id };
    if (!stopError) {
      const { cleanup_error, ...cleared } = updated;
      writeRunRecord({ ...cleared, status: 'completed', updated_at: Date.now() });
      return result;
    }
    writeRunRecord({ ...updated, updated_at: Date.now() }); // the checkpoint correction still lands
    const action = changedTurn
      ? (outcome?.action ?? `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and inspect cloud_agent_list for ${record.agent_id}; a newer turn may be running, so decide manually whether to stop it.`)
      : `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and retry cloud_agent_stop for ${record.agent_id}. The worker remains tracked while deletion is unconfirmed.`;
    return keep(changedTurn ? (stopError || 'The worker resumed before automatic cleanup; the CLI did not stop the newer turn.') : `The worker finished, but deletion was not confirmed after three attempts: ${stopError}`, action);
  } catch (error) {
    return keep(`The worker finished, but the cleanup retry could not reach the session owner: ${error.message}`,
      `Reconnect with cloudycloud mcp-server --session ${name} --repo ${shellQuote(repo)} and retry cloud_agent_stop for ${record.agent_id ?? 'the worker'}; the worker remains tracked while deletion is unconfirmed.`);
  } finally {
    await transport?.close?.().catch(() => {});
  }
}

function print(value, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }
  if (value.result) process.stdout.write(`${value.result}\n`);
  if (value.error) {
    process.stderr.write(`${value.message ?? 'Worker failed.'}${value.action && !/^Next step:/m.test(value.message ?? '') ? `\nNext step: ${value.action}` : ''}\n`);
  } else {
    if (['eligible', 'conditional', 'ineligible'].includes(value.status)) {
      process.stdout.write(`${value.message ?? `Request is ${value.status}.`}\n`);
      for (const provider of value.eligible_providers ?? []) process.stdout.write(`Eligible provider: ${provider.name}${provider.profile ? ` (profile ${provider.profile})` : ''}\n`);
      for (const provider of value.rejected_providers ?? []) process.stdout.write(`Rejected provider: ${provider.name}: ${provider.reason}\n`);
      for (const check of value.unknown_checks ?? []) process.stdout.write(`Unknown until launch: ${check}\n`);
      return;
    }
    if (value.branch) process.stdout.write(`Branch: ${value.branch}\n`);
    if (value.provider) process.stdout.write(`Provider: ${value.provider}\n`);
    if (value.profile) process.stdout.write(`Profile: ${value.profile}\n`);
    if (checkBad(value)) process.stderr.write(`Check ${value.check.status === 'failed' ? 'failed' : 'did not run'}${value.check.reason ? `: ${value.check.reason}` : ''}.\nNext step: cloudycloud run --repo PATH${value.branch ? ` --base ${value.branch}` : ''} --check ${shellQuote(value.check.command)} -- "fix the failing check"\n`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === '--resume') {
    let id, json = false, timeout = 35 * 60;
    try {
      for (let i = 1; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--json') json = true;
        else if (arg === '--help' || arg === '-h') { process.stdout.write(`${resumeUsage}\n`); return 0; }
        else if (arg === '--timeout') {
          const value = argv[++i];
          if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_TIMEOUT_SECONDS) { id = undefined; throw new Error(`--timeout must be from 1 to ${MAX_TIMEOUT_SECONDS} seconds`); }
          timeout = Number(value);
        } else if (arg.startsWith('-')) { id = undefined; throw new Error(`unknown option ${arg}`); }
        else if (!id) id = arg;
        else { id = undefined; throw new Error(`unexpected argument ${arg}`); }
      }
      if (!id) throw new Error('a run ID is required');
      const record = readRunRecord(id);
      if (record.cached_result) {
        // The result replays at once; when the recorded cleanup never confirmed deletion, resume is
        // the user's retry handle — it settles the worker instead of hiding it behind a replay.
        const result = record.cleanup_error ? await settleCachedCleanup(record) : { ...record.cached_result, run_id: id };
        print(result, json);
        return result.error || checkBad(result) ? 1 : 0;
      }
      const result = await run({ repo: record.repo, timeout }, record);
      result.run_id = id;
      print(result, json);
      return result.error || checkBad(result) ? (process.exitCode === 124 ? 124 : 1) : 0;
    } catch (error) {
      if (!id) { process.stderr.write(`${error.message}\n${resumeUsage}\n`); return 2; }
      const result = { status: 'failed', error: true, recoverable: true, run_id: id, message: error.message, action: /not available for this user|Run ID is invalid/.test(error.message) ? 'Copy the run ID that cloudycloud run printed. Past agents: cloudycloud jobs.' : /No live named session/.test(error.message) ? 'The program that owned this run has ended, so there is nothing to reconnect to. Run cloudycloud jobs to see what the agent did, or start again with cloudycloud run.' : 'Retry resume; it uses the repository recorded for this run and never starts a replacement worker.' };
      print(result, json);
      return 1;
    }
  }
  let options;
  try { options = parse(argv); }
  catch (error) { process.stderr.write(`${error.message}\n${usage}\n`); return 2; }
  if (options.help) { process.stdout.write(`${usage}\n`); return 0; }
  try {
    const result = await run(options);
    print(result, options.json);
    return result.error || checkBad(result) ? (process.exitCode === 124 ? 124 : 1) : 0;
  } catch (error) {
    const result = { status: 'failed', error: true, ...(error.runId && { run_id: error.runId }), message: error.message, action: error.runId
      ? 'A worker may already be running. Run cloudycloud ls first; if this job is there, use or stop it instead of starting it again. If it is not, run cloudycloud doctor, then run the command again'
      : 'run cloudycloud doctor to check your setup, then run the command again' };
    print(result, options.json);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main();
