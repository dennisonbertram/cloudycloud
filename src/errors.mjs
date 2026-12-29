import { FORMS, SIZES_BY_PLAN } from './machine.mjs';
import { PROVIDERS } from './providers/facts.mjs';

// Error guidance: every tool error says what happened, the likely cause, the next step and, when only the human can
// fix it, what to tell the user. guide(code, detail) returns the text; guideObj returns the same as fields.
// detail: { id, message, seconds, profiles, secret, host, secrets: [values to redact] }.

// Hosts that each secret is swapped for on the way out (Instabox proxy secrets).
// One token per Claude account, from `claude setup-token`: the first name, then _2 to _9.
export const CLAUDE_TOKENS = ['CLAUDE_CODE_OAUTH_TOKEN', ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `CLAUDE_CODE_OAUTH_TOKEN_${n}`)];
export const SECRET_HOSTS = { ...Object.fromEntries(CLAUDE_TOKENS.map((n) => [n, 'api.anthropic.com'])), ANTHROPIC_API_KEY: 'api.anthropic.com', PARTICLE_API_KEY: 'api.particle.ai', OPENROUTER_API_KEY: 'openrouter.ai', CLOUDY_CLOUD_INSTABOX_API_KEY: 'api.instabox.sh' };

// A host from profile data goes into a shell command, so only a plain hostname (optional port) is printed.
const safeHost = (h) => (typeof h === 'string' && /^[A-Za-z0-9.-]+(:\d+)?$/.test(h) ? h : undefined);
export const setCmd = (d) => `printf %s "$KEY" | npx --yes instabox@latest secrets set ${d.secret} --host ${safeHost(d.host) ?? SECRET_HOSTS[d.secret] ?? '<host>'}`;
// The setup command that asks for a key: only `setup --more` asks for the other model keys and the coordinator's Instabox-key copy.
const MORE_KEYS = new Set(['PARTICLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'CLOUDY_CLOUD_INSTABOX_API_KEY']);
const SETTINGS = (secret) => `cloudycloud setup${MORE_KEYS.has(secret) ? ' --more' : ''}`;
// Keys setup prompts you to paste: the base keys in plain setup, the other model keys in `setup --more`.
const SETUP_ASKS = new Set(['INSTABOX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'PARTICLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY']);
// secret_missing tellUser: names the real step for secrets setup stores itself or never asks for.
const secretTell = (d) => {
  if (d.secret === 'CLOUDY_CLOUD_INSTABOX_API_KEY') return 'Run `cloudycloud setup --more`; it stores the coordinator copy of your Instabox key itself.';
  if (SETUP_ASKS.has(d.secret)) return `The ${d.secret} secret is missing; paste the key when \`${SETTINGS(d.secret)}\` asks.`;
  return `The ${d.secret} secret is missing; create it with the command above.`;
};

// Plan wording (d.plan comes from provider.plan(); absent when the provider has no plan). Names the tier and the number hit.
// One upgrade instruction everywhere: the next tier (or `to`), where <workspace> comes from, and the billing page.
const NEXT = { free: 'pro', pro: 'builder', builder: 'team' };
const NPX = 'npx --yes instabox@latest';
const upgrade = (tier, to = NEXT[tier]) => (to ? `Upgrade with \`${NPX} workspace plan <workspace> ${to}\` (needs \`${NPX} login\`; <workspace> is the name that \`${NPX} workspace ls\` prints), or on the Instabox dashboard billing page.` : 'Upgrade on the Instabox dashboard billing page.');
// Plan limits come from any provider with a plan(); only Instabox has upgrade commands.
const upgradePlan = (d) => (d.provider && d.provider !== 'instabox' && PROVIDERS[d.provider] ? `Upgrade your ${PROVIDERS[d.provider].label} plan.` : upgrade(d.plan.tier));
const waitedFor = (d) => (d.waited ? `Cloudy Cloud already retried for ${d.waited} minutes, so do not call cloud_agent again at once. ` : '');
const tier = (d) => (d.plan?.tier ? `${d.plan.tier} plan` : '');
const lim = (n, unit) => (n > 0 ? `${n} ${unit}` : '');

// [what, cause, next, tell]. Cause text contains "likely" when it is not certain.
const T = {
  model_not_found: (d) => ['The model is not available on this provider.', 'Likely a typo in the model name, or the key has no access to this model.', `Retry once after a wait, or call cloud_agent with another profile (known profiles: ${d.profiles ?? 'see cloud_agent'}).`, 'The key has no access to this model; pick another model or check the provider plan.'],
  provider_unavailable: (d) => [`The model provider kept returning errors${d.profile ? ` for profile ${d.profile}` : ''}.`, 'Likely a rate or concurrency limit on that model, or the provider is down.', `Wait a few minutes and call cloud_agent_message with agent_id ${d.id ?? '<id>'} and the message "continue", or start the task with another profile (cloud_agent with profile or fallback).`],
  rate_limited: (d) => {
    const t = tier(d), n = lim(d.plan?.startsPerMinute, 'starts a minute');
    return ['The provider is limiting how fast machines or requests start.', t && n ? `Likely too many agents started at once; the ${t} allows ${n}.` : 'Likely too many agents started at once.', `${d.waited ? `Cloudy Cloud already retried for about ${d.waited} minutes. Do not retry at once. ` : ''}First stop agents you no longer need (cloud_agent_list, then cloud_agent_stop) or lower CLOUDY_CLOUD_STARTS_PER_MIN, then wait ${d.waited ?? 10} minutes before calling cloud_agent again.${t ? ` If it keeps happening, tell the user: ${upgradePlan(d)}` : ''}`];
  },
  quota_exceeded: (d) => {
    const t = tier(d), n = lim(d.plan?.maxMachines, 'machines');
    return ['The provider machine limit is reached.', t && n ? `The ${t} allows ${n} at once, paused machines included.` : 'The plan allows no more machines at once.', `${waitedFor(d)}Call cloud_agent_list, then cloud_agent_stop on agents you no longer need, then retry cloud_agent. If every agent is needed, tell the user the upgrade path.`, t ? `The ${t} machine limit (${n || 'reached'}) is reached; delete leftover machines or wait. ${upgradePlan(d)}` : 'The plan machine limit is reached; upgrade the plan or wait for machines to finish.'];
  },
  concurrency_limit: (d) => {
    const t = tier(d), n = lim(d.plan?.maxRunning, 'machines running');
    return ['The provider limit on machines running at once is reached.', t && n ? `The ${t} allows ${n} at once.` : 'The plan allows no more machines running at once.', `${waitedFor(d)}Call cloud_agent_list, then cloud_agent_stop on agents you no longer need, then retry cloud_agent. If every agent is needed, tell the user the upgrade path.`, t ? `The ${t} limit (${n || 'reached'}) is reached; wait for agents to finish. ${upgradePlan(d)}` : 'The plan running-machine limit is reached; upgrade the plan or wait for agents to finish.'];
  },
  spend_limit: () => ['The Claude spend limit is reached, so no turn can run.', 'The account hit its usage cap.', 'Do not retry now. Call cloud_agent_list to see which agents are affected, and cloud_agent_stop on those you no longer need.', 'Your Claude spend limit is reached; raise it in your Claude usage settings or wait for the reset.'],
  usage_limit: (d) => [`The Claude account that runs agent ${d.id ?? '<id>'} has reached its usage limit, so its turn did not run${d.resets ? `. It ${d.resets}` : ''}.`, 'The account is out of usage. Every agent on that account stops the same way until the reset.', `Do not retry on this account before the reset. To go on now, call cloud_agent_capabilities to see which profiles are ready, then call cloud_agent with a profile that uses another key. Or ask the user to run \`cloudycloud accounts add\` in a terminal and sign in with another Claude account: agents started after that move to it by themselves at a limit (the Claude login on this computer is separate). After the reset, call cloud_agent_message with agent_id ${d.id ?? '<id>'} and "continue"; an idle agent closes after about an hour, so if it is gone, call cloud_agent again${d.branch ? ` with base ${d.branch}` : ''}. Commands need no model: \`cloudycloud shell ${d.id ?? '<id>'} -- <command>\` runs one on this machine, and cloud_exec runs one on a fresh machine.`, `The Claude account your cloud agents use has reached its usage limit${d.resets ? ` and ${d.resets}` : ''}. Wait for the reset, run \`cloudycloud setup\` and sign in with another account (the Claude login on this computer is separate), or add another model key with \`cloudycloud setup --more\`.`],
  account_rejected: (d) => [`The Claude account saved for cloud agents was rejected${d.status ? ` (HTTP ${d.status})` : ''}, so the turn of agent ${d.id ?? '<id>'} did not run.`, 'Likely the saved token expired or was revoked, or its organization does not allow Claude Code.', `Do not send "continue": it fails the same way. Ask the user to run \`cloudycloud setup\`, replace the Claude token and sign in with another account, then call cloud_agent again${d.branch ? ` with base ${d.branch} if it pushed work` : ''}. The Claude login on this computer is separate.`, 'Claude rejected the account saved for cloud agents. Run `cloudycloud setup` and sign in with another account; the Claude login on this computer is separate.'],
  coordinator_login_expired: () => ['The coordinator is waiting for its Claude sign-in.', 'Each coordinator signs in to Claude for itself; the sign-in did not finish.', 'Run `cloudycloud coordinator login NAME` — it attaches to the sign-in, or send the code the browser showed with `cloudycloud coordinator login NAME --code CODE`.', 'The coordinator waits for its Claude sign-in; finish it with `cloudycloud coordinator login NAME`.'],
  coordinator_invalid_key: () => ['The coordinator session reports an invalid API key.', 'An environment key the session read, or the sign-in it finished, is not valid.', 'Check the keys your image settings or --env files send, then run `cloudycloud coordinator start NAME` again.', 'The coordinator session says its API key is invalid; fix the keys it reads and start it again.'],
  turn_timeout: (d) => ['The turn ran out of time before the agent finished.', 'Likely the task was too large for one turn.', `Call cloud_agent_message with agent_id ${d.id ?? '<id>'} and the message "continue".`],
  no_key: () => ['The key of the service that runs your cloud machines is missing.', 'Setup has not been run on this computer, or it did not finish.', 'Ask the user to run `cloudycloud setup` in a terminal. To see everything that is missing, run `cloudycloud doctor --json`.', 'Cloudy Cloud is not set up yet. Run `cloudycloud setup` in your terminal.'],
  login_required: () => ['Claude Code on the machine is not logged in.', 'No valid Claude token reached the machine.', 'Run `claude setup-token`, then `cloudycloud setup` and replace the Claude token. Then start the agent again with cloud_agent.', 'Claude login is missing; run `claude setup-token`, then `cloudycloud setup`.'],
  mcp_prompt_blocked: () => ['Claude Code is waiting on an interactive prompt that nobody can answer.', 'Likely an MCP server needs approval or a login.', 'Run `cloudycloud setup`, then start the agent again with cloud_agent.', 'An MCP server needs approval; approve it in Claude Code or remove it from the repo MCP config.'],
  push_failed: (d) => ['The agent branch could not be pushed to GitHub.', 'Likely the GitHub token cannot write to this repo.', `Call cloud_agent_message with agent_id ${d.id ?? '<id>'} and ask it to commit and push.`, 'The GitHub token cannot write to this repo; run `cloudycloud setup` and check the token repository list.'],
  no_origin: () => ['This repo has no origin remote on github.com.', 'Each agent pushes its branch to origin, so one is required.', 'Run `git remote add origin https://github.com/OWNER/REPO.git`, then retry cloud_agent.'],
  token_missing: () => ['The GitHub token is missing.', 'The GH_TOKEN secret was never set up.', 'Run `cloudycloud setup` and enter the GitHub token.', 'A GitHub token is needed; create one with write access to this repo and enter it in `cloudycloud setup`.'],
  agent_busy: (d) => [`Agent ${d.id ?? ''} is still working.`.replace('  ', ' '), 'Messages are not queued while a turn runs.', `Call cloud_agent_wait with agent_ids ["${d.id ?? '<id>'}"], then send the message.`],
  agent_gone: (d) => [`Agent ${d.id ?? ''} is not open.`.replace('  ', ' '), 'Likely it was stopped, idle for 10 minutes, or never existed.', `Call cloud_agent_list to see open agents. Work it pushed is on origin ${d.branch ?? `cloudy-cloud/${d.id ?? '<id>'}`}: run \`git fetch origin ${d.branch ?? `cloudy-cloud/${d.id ?? '<id>'}`}\`.`],
  turn_failed_open: (d) => [`The turn of agent ${d.id ?? ''} failed (details above), but the agent is still open and keeps its session.`.replace('  ', ' '), `Likely the turn hit the ${d.minutes ?? 29}-minute limit (CLOUDY_CLOUD_TURN_MINUTES) or the model provider returned an error.`, `Call cloud_agent_message with agent_id ${d.id ?? '<id>'} and a message such as "continue where you stopped" to resume it, or cloud_agent_stop if the agent is not needed. Work it pushed is on origin ${d.branch ?? `cloudy-cloud/${d.id ?? '<id>'}`}.`],
  agent_failed: (d) => [`Agent ${d.id ?? ''} failed and cannot be resumed, so it cannot take messages.`.replace('  ', ' '), 'Its setup failed, its machine is gone, or it never reported a session id.', `Call cloud_agent_result with agent_id ${d.id ?? '<id>'} to read the error, then cloud_agent_stop.`],
  agent_result_pending: (d) => [`Agent ${d.id ?? ''} has no result yet (status ${d.status ?? 'running'}).`.replace('  ', ' '), 'The current turn has not finished.', `Call cloud_agent_wait with agent_ids ["${d.id ?? '<id>'}"].`],
  invalid_args: (d) => ['The call was not accepted (see the message).', 'The arguments of the call, or the state it needs, were not accepted.', `Correct the call as the message says, then call ${d.tool ?? 'cloud_agent'} again.`],
  worker_error: (d) => [`The turn of agent ${d.id ?? ''} ended with an error (details above).`.replace('  ', ' '), 'See the error text above.', `Call cloud_agent_message with agent_id ${d.id ?? '<id>'} to retry or fix it, or cloud_agent_stop if the agent is not needed.`],
  secret_missing: (d) => [`The Instabox secret ${d.secret} is not in your org.`, 'The secret was never created, or it was created under another name.', `Run \`${SETTINGS(d.secret)}\` or: \`${setCmd(d)}\`.`, secretTell(d)],
  secret_not_applied: (d) => [`Instabox did not apply the secrets to the machine in ${d.seconds ?? 180} seconds.`, 'Likely Instabox is slow right now.', `Retry cloud_agent. If it repeats, run \`npx instabox@latest secrets show ${d.id ?? '<machine>'}\`.`],
  secret_host_mismatch: (d) => [`The provider host ${d.host ?? '<host>'} is not in the host list of secret ${d.secret}.`, 'Likely the secret was created for other hosts, so the placeholder reached the provider unswapped (HTTP 401).', `Run \`${setCmd(d)}\` with every host the secret needs, and paste the key again.`, `The ${d.secret} secret does not cover ${d.host ?? 'this provider'}; paste the key again when asked.`],
  key_on_machine_refused: (d) => ['A real key was about to be placed on a machine whose provider keeps keys off machines.', 'The key was passed the old way, not as a proxy secret.',
    d.secret === 'CLOUDY_CLOUD_INSTABOX_API_KEY'
      ? 'Run `cloudycloud setup --more`; it stores the coordinator copy from your saved Instabox key.'
      : d.secret
        ? `Run \`${setCmd(d)}\`, add ${d.secret} to CLOUDY_CLOUD_PROXY_SECRETS in ~/.config/cloudy-cloud/env (comma-separated), then delete the plain ${d.secret}= line from that file. (\`${SETTINGS(d.secret)}\` only moves the built-in keys.)`
        : 'Run `cloudycloud setup`, which stores keys as proxy secrets.'],
  secret_set_needs_login: () => ['Instabox refused to create the secret (missing_scope).', 'An API key cannot create secrets; a logged-in session can.', 'Run `npx --yes instabox@latest login`, then run `cloudycloud setup` again.', 'Instabox needs you to log in; run `npx --yes instabox@latest login` in your terminal.'],
  // Machine kinds, shell and display (#89).
  machine_kind_unknown: (d) => [`The machine "${d.message ?? '?'}" is not a known kind.`, 'The machine argument has a typo, an unsupported form, or a GPU count outside 1-4.', `Use one of: ${FORMS}. Then call cloud_agent again.`],
  machine_kind_unsupported: (d) => [`The provider ${d.provider ?? '<provider>'} cannot start a ${d.kind ?? 'this'} machine (it offers: ${d.kinds ?? 'linux'}).`, 'This provider runs only the kinds listed.', 'Call cloud_agent again with machine "linux". For other kinds set CLOUDY_CLOUD_PROVIDER=instabox: run `cloudycloud setup`.'],
  machine_needs_consent: (d) => [`A ${d.kind ?? 'gpu or macos'} machine costs money, so it is refused until you allow it. ${d.price ?? 'It costs more than a linux machine'}.`, 'Machines that cost money need your consent first. Nothing was started.', `Do not retry. Ask the user to add \`CLOUDY_CLOUD_ALLOW_MACHINE_KINDS=${d.kind ?? '<kind>'}\` to ~/.config/cloudy-cloud/env (it applies to the next cloud_agent call, no restart), then call cloud_agent again.`, `To allow a ${d.kind ?? 'gpu or macos'} machine, add CLOUDY_CLOUD_ALLOW_MACHINE_KINDS=${d.kind ?? '<kind>'} to ~/.config/cloudy-cloud/env.`],
  machine_not_on_plan: (d) => [`The plan does not include a ${d.kind ?? 'this'} machine (HTTP 403 template_not_allowed).`, 'The Instabox plan lacks this template.', 'Call cloud_agent again with machine "linux".', tier(d) ? `Your Instabox ${tier(d)} does not include ${d.kind ?? 'this machine kind'}. ${upgrade(d.plan.tier)} Or pick another kind.` : `Your Instabox plan does not include ${d.kind ?? 'this machine kind'}; upgrade the plan or pick another kind.`],
  machine_no_capacity: (d) => [`Instabox has no free ${d.kind ?? 'machine'} capacity right now (HTTP 503).`, 'Capacity for this GPU type or Mac model is used up.', 'Wait a few minutes, then call cloud_agent again, or use another GPU type or Mac model (for example machine "gpu:l4").'],
  size_not_allowed: (d) => {
    const z = d.size ?? '?', t = d.tier ? `${d.tier} plan` : '';
    return [d.onPlan ? `Instabox refused the size ${z}.` : d.notOffered ? `The size ${z} is not an Instabox size.` : `The size ${z} is not on your Instabox plan${d.tier ? ` (${d.tier})` : ''}.`,
      d.onPlan ? `The ${t} lists ${z}, but Instabox refused it anyway.` : d.notOffered ? `Instabox does not offer ${z} on any plan. It offers ${SIZES_BY_PLAN}.` : t ? `The ${t} doesn't include ${z}${d.plan ? `; the ${d.plan} plan does` : ''}.` : 'Likely the plan does not include it.',
      d.onPlan ? `Call cloud_agent again with a smaller size or without size${d.sizes ? ` (one of: ${d.sizes})` : ''}.` : d.sizes ? `Call cloud_agent again with one of: ${d.sizes}${d.plan && !d.notOffered ? ', or ask the user to upgrade' : ''}.` : `Call cloud_agent again without size${d.notOffered ? '' : ', or ask the user to upgrade'}.`,
      d.onPlan ? `If it keeps happening, tell the user Instabox refused a size their plan includes (see https://instabox.sh/pricing or contact Instabox support); no plan change helps.`
        : d.notOffered ? `Size ${z} does not exist, so no plan change helps; the agent should pick a listed size.`
        : `Size ${z} needs ${d.plan ? `the ${d.plan} plan${d.fee ? ` ($${d.fee}/month, which includes usage equal to the fee)` : ''} or higher. ${upgrade(d.tier, d.plan)} Pricing: https://instabox.sh/pricing.` : 'a larger plan than any listed; see https://instabox.sh/pricing'}${d.largest ? ` Or use ${d.largest}.` : ''}`];
  },
  machine_gpu_limit: () => ['The organisation has reached its limit of 8 GPUs (HTTP 403 template_limit).', 'Running GPU agents already use the 8 GPUs the API allows.', 'Call cloud_agent_list, then cloud_agent_stop on an idle GPU agent, then call cloud_agent again.', 'The 8-GPU limit of the organisation is reached; stop a GPU agent or ask Instabox for more.'],
  machine_missing_tools: (d) => [`The ${d.kind ?? 'machine'} image lacks tools the agent needs (${d.tools ?? 'git, node, claude'}).`, 'The image does not include them.', `The machine was stopped. Call cloud_agent again with machine "linux"${/^(omarchy|macos)/.test(d.kind ?? '') ? '.' : ', or set CLOUDY_CLOUD_APT_PACKAGES to the missing packages (in ~/.config/cloudy-cloud/env).'}`],
  machine_not_running: (d) => [`Machine ${d.id ?? ''} is not running.`.replace('  ', ' '), 'It was stopped, suspended or deleted.', 'Call cloud_agent_list to see open agents, then start a new one with cloud_agent.'],
  shell_unsupported: (d) => [`The provider ${d.provider ?? '<provider>'} has no shell for this machine.`, 'This provider cannot open an interactive shell.', 'Use cloud_agent_message to give the agent the command to run, or run `cloudycloud doctor` to check the provider.'],
  display_unsupported: (d) => [`The provider ${d.provider ?? '<provider>'} has no desktop display.`, 'Only providers with remote desktops (Instabox) offer a display.', 'Open a shell with `cloudycloud shell` instead, or set CLOUDY_CLOUD_PROVIDER=instabox: run `cloudycloud setup`.'],
  display_forbidden: () => ['Instabox refused the display link (HTTP 403 permission_denied).', 'The Instabox key is a workspace key, which cannot open display links.', 'Run `cloudycloud display` with `--screenshot` to get a picture instead.', 'The Instabox key is a workspace key; use a personal key (run `cloudycloud setup`) or ask for a screenshot with `cloudycloud display --screenshot`.'],
  desktop_unavailable: (d) => [`The ${d.kind ?? 'linux'} machine has no desktop.`, 'linux, android and gpu machines have a screen (the first gpu start is slow); omarchy has none yet and macos is not verified.', 'Run `cloudycloud shell` to work in a terminal, or start a linux, android or gpu machine with cloud_agent.'],
  // Usage numbers (#116).
  metrics_unavailable: () => ['Instabox has no usage numbers for this machine right now (HTTP 503 metrics_unavailable).', 'Likely the metrics service is briefly down.', 'Do not retry in a loop. Call cloud_agent_list to see the agent; it keeps working without the numbers.', 'Instabox has no usage numbers right now; agents keep working.'],
  metrics_forbidden: () => ['Instabox refused the usage numbers (HTTP 403 missing_scope).', 'The Instabox key lacks the machines:read scope.', 'Create a key with the machines:read scope at instabox.sh, then run `cloudycloud setup` and enter it.', 'The Instabox key cannot read usage numbers; create a key with machines:read at instabox.sh, then run `cloudycloud setup`.'],
  metrics_unsupported: (d) => [`The provider ${d.provider ?? '<provider>'} has no usage numbers.`, 'Only Instabox reports CPU, memory and network use.', `Run \`cloudycloud shell ${d.id ?? '<id>'} -- top -bn1\` to see the machine load.`],
};
export const CODES = Object.keys(T);
export const HUMAN_CODES = CODES.filter((c) => T[c]({})[3]);
export const UNCERTAIN_CODES = CODES.filter((c) => /likely/i.test(T[c]({})[1]));

const scrubber = (d) => (s) => (d.secrets ?? []).filter(Boolean).reduce((t, v) => t.split(v).join('[redacted]'), String(s));

export function guideObj(code, d = {}) {
  const s = scrubber(d);
  const [what, cause, next, tell] = T[code]?.(d) ?? [
    `Something failed: ${d.message ?? 'unknown error'}`, 'Likely a cause cloudycloud does not recognise.',
    'Call cloud_agent_list to see the state of every agent, then retry. If it repeats, report it at https://github.com/dennisonbertram/cloudycloud/issues with the message above.',
    'An unexpected error occurred; if it repeats, report it with the message above.'];
  return { code: T[code] ? code : 'unknown', whatHappened: s(what), likelyCause: s(cause), nextStep: s(next), tellUser: tell ? s(tell) : undefined };
}

export function guide(code, d = {}) {
  const o = guideObj(code, d);
  return [`What happened: ${o.whatHappened}`, `Likely cause: ${o.likelyCause}`, `Next step: ${o.nextStep}`, o.tellUser && `Tell the user: ${o.tellUser}`].filter(Boolean).join('\n');
}

// Claude Code's own line when its account is out of usage, for example "You've hit your weekly limit · resets 10pm (UTC)".
// -> { resets } or undefined. A spend limit is another case (spend_limit).
export function accountLimit(text) {
  const m = /^\s*You've hit your (?![\w -]*spend)[\w -]*limit(?:\s*·\s*(resets [^\n]{1,60}))?/im.exec(String(text ?? ''));
  return m ? { resets: m[1]?.trim() } : undefined;
}

// Maps raw error text to a code.
export function classify(text) {
  const s = String(text);
  if (accountLimit(s)) return 'usage_limit';
  if (/spend limit|usage limit/i.test(s)) return 'spend_limit';
  if (/quota_exceeded/.test(s)) return 'quota_exceeded';
  if (/concurrency_limit/.test(s)) return 'concurrency_limit';
  if (/rate_limited/.test(s)) return 'rate_limited';
  if (/model.{0,20}not found|not_found_error/i.test(s)) return 'model_not_found';
  if (/not logged in|\/login/i.test(s)) return 'login_required';
  return 'unknown';
}
