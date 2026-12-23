// Continuing a turn on the configured fallback after the model failed (docs/ROUTER.md, B7): same machine, files and
// conversation, at most once per job. Keys and hosts are fixed when the machine is created, so only a profile with the
// same agent program, key and host qualifies.
import { resolveProfile, piModels, ompModels, gatewayConfig, GATEWAY_PORT } from './profiles.mjs';
import { codexHome, codexConfig } from './harness-codex.mjs';
import { opencodeDir, opencodeConfig } from './harness-opencode.mjs';
import { writeSecretFile } from './providers/index.mjs';

const SH_MS = 120_000;
const WORDS = { model_not_found: 'the model was not found or is not available', out_of_quota: 'the provider quota is used up', overloaded: 'the model provider is overloaded', rate_limited: 'the model provider kept refusing requests (rate limit)' };

// The provider's own error in a harness's final event, or '' when the text could be the worker's words.
export function providerErrorOf(harness, final) {
  if (!final?.is_error || typeof final.result !== 'string') return '';
  if (harness === 'pi' || harness === 'omp') return final.provider_error ?? '';
  if (harness === 'claude') return /^(API Error|There's an issue with the selected model)/.test(final.result) ? final.result : '';
  return final.result;
}

// A key of WORDS when the error can only mean that this model does not serve now, else undefined (a refused key, a bad
// request, a gateway error or a lost connection says nothing about the model).
export function definiteModelError(text) {
  const s = String(text ?? ''), status = Number(/\b([45]\d\d)\b/.exec(s)?.[1]);
  if (/model_not_found/i.test(s)) return 'model_not_found';
  if (status === 401 || /invalid.{0,3}api.{0,3}key/i.test(s)) return undefined;
  if (status === 402 || /insufficient[_ ](quota|credits|balance|funds)|exceeded your current quota|quota (has been )?exceeded|out of (credits|quota)|credit balance is too low/i.test(s)) return 'out_of_quota';
  if (status === 503 || status === 529 || /\boverloaded(_error)?\b/i.test(s)) return 'overloaded';
  if (status >= 500) return undefined;
  if (/model[ _]not[ _]found|no such model|issue with the selected model|no endpoints found for|\bmodel\b.{0,80}\b(does not exist|not found|is not available|no longer available)|model is not supported when using|not_found_error.{0,40}model:/i.test(s)) return 'model_not_found';
  if (status === 429 || /rate.?limit|too many requests/i.test(s)) return 'rate_limited';
}

// The first configured fallback that can take over on this machine: { profile }, or { why } with the reason for each.
export function pickFallback(a, env) {
  const caps = a.provider?.caps ?? {}, now = a.profile, why = [];
  for (const name of a.fallbacks ?? []) {
    const { ok: p, error } = resolveProfile(name, undefined, env, { proxyOnly: Boolean(caps.hasProxySecrets && !caps.localSecrets) });
    const no = error ? error.split('\n')[0]
      : p.harness !== now.harness ? `it runs another agent program (${p.harness}, not ${now.harness})`
        : p.keyName !== now.keyName || p.auth !== now.auth ? 'it uses another key'
          : new URL(p.baseUrl).origin !== new URL(now.baseUrl).origin ? `it uses another host (${new URL(p.baseUrl).host})`
            : p.format !== now.format ? 'it uses another API format'
              : p.model === now.model && p.baseUrl === now.baseUrl ? 'it is the same model' : '';
    if (!no) return { profile: p };
    why.push(`${name}: ${no}`);
  }
  return { why: why.join('; ') };
}

// Rewrites the one file that names the model. Claude Code on an Anthropic-format host needs none (its model is set per run).
async function writeModelConfig(a, p, startGateway) {
  const { home } = a, sh = (cmd) => a.sandbox.commands.run(cmd, { cwd: home, timeoutMs: SH_MS });
  const plain = (path, data) => a.sandbox.files.write(path, data), secret = (path, data) => (a.mcp?.literal?.length ? writeSecretFile(a.sandbox, path, data) : plain(path, data));
  if (p.harness === 'pi') await plain(`${home}/pi-agent/models.json`, piModels(p));
  else if (p.harness === 'omp') await plain(`${home}/omp-agent/models.yml`, ompModels(p));
  else if (p.harness === 'codex') { await secret(`${codexHome(home)}/config.toml`, codexConfig(p, a.mcp?.servers)); await sh(`chmod 600 ${codexHome(home)}/config.toml`); }
  else if (p.harness === 'opencode') { await secret(`${opencodeDir(home)}/opencode.json`, opencodeConfig(p, { home, servers: a.mcp?.servers })); await sh(`chmod 600 ${opencodeDir(home)}/opencode.json`); }
  else if (p.format === 'openai') {
    // The gateway reads its model at start: stop it, make sure it no longer answers, start it with the new one.
    // /proc instead of pkill, which a slim image lacks. The brackets keep this command from matching itself.
    const { stdout } = await sh(`for d in /proc/[0-9]*; do if tr '\\0' ' ' < $d/cmdline 2>/dev/null | grep -q '[l]itellm.* --config ${home}/litellm.yaml'; then kill \${d#/proc/} 2>/dev/null; fi; done; for i in $(seq 1 20); do curl -fsS -m 2 http://127.0.0.1:${GATEWAY_PORT}/health/liveliness >/dev/null 2>&1 || { echo GATEWAYDOWN; exit 0; }; sleep 1; done; echo GATEWAYUP`);
    if (!String(stdout).includes('GATEWAYDOWN')) throw new Error('the running model gateway did not stop');
    await startGateway();
  }
}

// After a turn that ended on `kind`, a definite model error. Returns { note, message } when the turn goes on, on the fallback,
// or { text } with why it does not and the exact calls that continue. `late` is a reason that no attempt may start now.
export async function continueOnFallback(a, ctx, { kind, message, late, pushed, startGateway }) {
  const from = a.profile, failed = `Model error on profile ${from.name}: ${WORDS[kind]}.`;
  const refuse = (why) => {
    const other = a.fallbacks.find((n) => n !== from.name);
    const start = other && `call cloud_agent with profile "${other}"${pushed ? ` and base "${a.branch}" to continue from the pushed commits there` : ' to start the task there'}`;
    const again = a.sessionId && `call cloud_agent_message with agent_id ${a.id} and "continue where you stopped" to try ${from.model} again`;
    return { text: ctx.scrub(`${failed} The job did not move to a fallback, because ${why}.${a.sessionId ? ' The agent stays open with its files and conversation.' : ''}\nNext step: ${[again, start].filter(Boolean).join(', or ')}.`) };
  };
  if (a.modelSwitch) return refuse(`a job does so once, and this one already moved from ${a.modelSwitch.from} to ${a.modelSwitch.to}`);
  if (!a.sessionId) return refuse('the agent reported no session id, so the conversation cannot be continued');
  const { profile, why } = pickFallback(a, ctx.env);
  if (!profile) return refuse(`only a fallback with the same agent program, key and host can take over on a running machine (${why})`);
  if (late) return refuse(late);
  a.modelSwitch = { from: from.name, to: profile.name, reason: kind }; // set first: a failed attempt also counts as the one move
  a.emit?.({ type: 'progress', text: `${failed} Continuing on profile ${profile.name} (${profile.model}) on the same machine` });
  try { await writeModelConfig(a, profile, () => startGateway({ ...a, profile })); }
  catch (e) {
    a.modelSwitch = { ...a.modelSwitch, failed: true };
    await writeModelConfig(a, from, () => startGateway(a)).catch(() => {}); // a message on the old model still works
    return refuse(`profile ${profile.name} could not be set up on the machine (${String(e?.message ?? e).split('\n')[0].slice(0, 200)})`);
  }
  a.profile = profile;
  a.job?.profile(profile);
  return {
    note: `Continued on profile ${profile.name} (${profile.model}) after profile ${from.name} (${from.model}) failed: ${WORDS[kind]}. The machine, files and conversation are the same.`,
    message: `The model that ran this conversation failed (${WORDS[kind]}), so another model continues it. The files are as they were left. Check what is already done and do not repeat it, then finish the task. The last message was:\n\n${message}`,
  };
}
