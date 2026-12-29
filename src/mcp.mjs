import { Server, ProtocolError, ProtocolErrorCode, fromJsonSchema } from '@modelcontextprotocol/server';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { runSubagent, explainSubagent, recoverAgent, messageAgent, waitAgents, resultAgent, listAgents, stopAgents, getTask, cancelTask, sharedQueue, secretValues } from './run-subagent.mjs';
import { executeRemoteArgv, shellArgv } from './exec.mjs';
import { loadProfiles, resolveProfile } from './profiles.mjs';
import { proxySecrets } from './config.mjs';
import { readActivity, activityText, ago } from './activity.mjs';
import { IDLE_MS } from './events.mjs';
import { readServers } from './servers-file.mjs';
import { PROVIDERS } from './providers/facts.mjs';
import { createJobs, pricePerHour, repoOf } from './jobs.mjs';
import { providerNames, loadProviders } from './providers/index.mjs';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
// Advertised by owners whose cloud_agent_stop verifies the live workspace before deleting a worker.
// The run/resume CLI only sends a conditional stop to an owner carrying this extension.
export const CONDITIONAL_STOP_EXTENSION = 'io.cloudy-cloud/conditional-stop';
const CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const packageVersion = createRequire(import.meta.url)('../package.json').version;
const localExec = promisify(execFile);

const ids = { type: 'array', items: { type: 'string' }, description: 'Agent ids' };
export const tools = [
  {
    name: 'cloud_agent',
    description: 'Start a subagent in a remote sandbox on committed and tracked files (no untracked files). The repo needs a github.com origin. Returns at once while the sandbox starts and the task runs in the background. In Claude Code terminal sessions that support MCP tasks, the call becomes a background task: its progress shows in /tasks and the result arrives on its own, with the agent_id. Otherwise it returns an agent_id and you call cloud_agent_wait to get the result. The agent stays open for follow-ups until cloud_agent_stop, 10 idle minutes or its max_minutes cap. Before an idle stop, uncommitted edits to tracked files are saved to a branch cloudy-cloud/<id>-rescue-<random>; if that fails the machine is kept until its deadline. The agent pushes its work to origin branch cloudy-cloud/<id>; nothing is copied into the local repo. The optional machine argument picks another kind of machine (android, omarchy, gpu, macos). Each turn is limited to 29 minutes by default (CLOUDY_CLOUD_TURN_MINUTES changes it, 5 or more); the prompt tells the agent when its turn ends. If a turn fails or hits the limit after the agent has started, the agent stays open: call cloud_agent_message to continue it.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Full task for the subagent' },
        description: { type: 'string', description: 'Short task label' },
        model: { type: 'string', description: 'Optional Claude model name, such as haiku. For any other agent or model use profile instead. Exceptions: the openrouter, codex-openrouter and opencode-openrouter profiles also need model (the OpenRouter model id).' },
        profile: { type: 'string', description: 'Optional profile that runs the worker on another agent or model. If omitted, uses CLOUDY_CLOUD_DEFAULT_PROFILE when configured, otherwise Claude Code. Call cloud_agent_capabilities to discover configured profiles and readiness. Coordinators (role coordinator) cannot use a pi, omp, codex or opencode profile.' },
        role: { type: 'string', enum: ['worker', 'coordinator'], description: 'Optional. worker (default) does the task. coordinator also gets cloudycloud installed and can start its own cloud agents (limited by CLOUDY_CLOUD_MAX_DEPTH, default 3).' },
        fallback: { type: 'array', items: { type: 'string' }, description: 'Optional profile names to try in order when the profile has no key or the provider refuses a one-token check before the machine starts. Overrides the profile\'s fallback in profiles.json. The result says which profile ran. If the model fails during the job (not available, overloaded or out of quota after the normal retries), the first fallback with the same agent program, key and host continues on the same machine and conversation, once per job; for any other fallback the turn stops, the machine is kept, and the result gives the call that continues.' },
        preflight: { type: 'boolean', description: 'Optional, default true. Set false to skip the one-token provider check that runs before the machine is created.' },
        autofix: { type: 'boolean', description: 'Optional, default false. After the worker pushes, the server opens a pull request for its branch and keeps the worker fixing failed checks, review comments and merge conflicts (at most 3 rounds, CLOUDY_CLOUD_AUTOFIX_ROUNDS) before the task ends. The result says whether the pull request is clean. Not for coordinators.' },
        check: { type: 'string', description: 'Optional shell command (up to 2000 characters), such as "npm ci && npm test". After the worker pushes, it runs on the worker\'s machine in the workspace directory. The first line of the result says passed, FAILED or not run, for one named commit. A failure goes back to the same worker to fix before you hear about it; the agent stays open either way. Workers only.' },
        check_rounds: { type: 'integer', minimum: 0, maximum: 5, description: 'Optional, default 2. How many times a failed check goes back to the worker.' },
        check_timeout_minutes: { type: 'integer', minimum: 1, maximum: 60, description: 'Optional, default 15. Time limit for one run of the check.' },
        on_loss: { type: 'string', enum: ['continue'], description: 'Optional. "continue": if the machine is confirmed gone during a turn, the job continues once on a new machine, from the last commit on its branch or from its original start if nothing was pushed, within the time it had left. The new worker is told what may already have happened. Left out, a loss is only reported. When the loss cannot be confirmed, nothing is started and the result gives the cloud_agent call that starts a copy on a new branch. Workers only.' },
        max_minutes: { type: 'integer', minimum: 15, description: 'Optional cap for the whole job in minutes, 15 or more and at most the machine lifetime of the provider (24 hours). It counts from the start of the machine create, over follow-ups, check rounds and autofix; waiting in the queue does not count. The last 5 minutes are kept to push the work and save uncommitted edits to a rescue branch; then the machine is deleted and the result says what was pushed and how to continue.' },
        max_agents: { type: 'integer', minimum: 1, description: 'Only for a session that starts more than 200 agents: the total the user agreed to. Ask the user first, never choose the number yourself. Needed once per session.' },
        machine: { type: 'string', description: 'Optional kind of machine: linux (default), android, omarchy, gpu, gpu:TYPE, gpu:TYPE:COUNT, macos, macos:MODEL. gpu and macos cost much more and need CLOUDY_CLOUD_ALLOW_MACHINE_KINDS in the user\'s cloudycloud env file.' },
        size: { type: 'string', description: 'Optional machine size as VCPUSxGIB, for example 4x8 (default), 2x4 or 8x16. Sizes and cost an hour: 2x4 $0.017, 4x8 $0.034 (default), 8x16 $0.068 on every paid plan; builder adds 16x32 ($0.136); team adds 32x64 ($0.272). Your plan decides which are allowed; a size no plan lists is refused.' },
        base: { type: 'string', description: 'Optional branch name or commit SHA to start the worker from instead of the local HEAD (fetched from origin if needed). Uncommitted edits are ignored when set.' },
        subagent_type: { type: 'string', description: 'Optional Claude Code agent name, passed to claude as --agent. Only for Claude Code workers (no profile, or glm, deepseek, particle, openrouter); pi, omp, Codex and opencode workers ignore it.' },
        issue: { type: 'string', description: 'Optional GitHub issue in this repo\'s origin: a number ("12") or a URL (https://github.com/<owner>/<repo>/issues/<n>). The issue title and body are quoted into the prompt as untrusted data, the branch is named cloudy-cloud/issue-<n>-<id>, and an autofix pull request gets "Fixes #<n>". Workers only.' },
        preview_port: { type: 'integer', description: 'Optional port (1-65535, a digit string also works) of an app already running on the machine; after a turn that pushes, a private link is published (like cloudycloud open <id> <port> --share) and the result shows "Preview: <url>". Needs a provider that supports published links.' },
        request_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$', description: 'Optional id of this job, unique per repo. A second call with the same request_id and prompt returns the first agent and starts nothing, also after a server restart. The same id with another prompt is refused.' },
        workspace: { type: 'string', description: 'Optional directory within the repo bound when this MCP session started. Defaults to the bound repo root. Absolute paths must resolve inside that same repo.' },
      },
      required: ['prompt', 'description'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' }, agent_id: { type: 'string' }, branch: { type: 'string' },
        provider: { type: 'string' }, profile: { type: 'string' }, result: { type: 'string' },
        error: { type: 'boolean' }, message: { type: 'string' }, action: { type: 'string' },
        preserve_worker: { type: 'boolean' }, workspace_dirty: { type: ['boolean', 'null'] }, push_status: { type: 'string' }, turn_id: { type: 'string' }, turn_status: { type: 'string' },
      },
      required: ['status'], additionalProperties: true,
    },
  },
  {
    name: 'cloud_agent_explain',
    description: 'Check a cloud_agent request against local configuration without starting a worker. Reports locally known exclusions and marks provider plan, live capacity, provider acceptance and model preflight checks as unknown; no provider or model service is contacted.',
    inputSchema: { type: 'object', properties: {}, required: ['prompt', 'description'] },
    outputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['eligible', 'conditional', 'ineligible'] },
        eligible_providers: { type: 'array', items: { type: 'object', additionalProperties: true } },
        rejected_providers: { type: 'array', items: { type: 'object', additionalProperties: true } },
        unknown_checks: { type: 'array', items: { type: 'string' } },
        message: { type: 'string' }, request: { type: 'object', additionalProperties: true },
      },
      required: ['status', 'eligible_providers', 'rejected_providers', 'unknown_checks'], additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cloud_exec',
    description: 'Run one command on a fresh cloud machine with a copy of this repo: tracked files, uncommitted edits included. Use it for tests, builds and checks. No model runs and nothing is pushed to GitHub. Pass command (a shell line) or argv. Dependencies are not installed, so include that step, for example "npm ci && npm test". The result has the exit code and output, and the machine is deleted afterwards unless the command left new or changed files or git commits. Installed packages and caches do not count, other ignored build output does. Then preserve_machine is true: run cleanup_command when you do not need the files. The default machine has bash, git, Docker, Node, npm, pnpm, bun, Python, uv, Go, Rust, Java, make, gcc and Chromium, so do not probe for them.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, description: 'A shell line, run with bash in the repo folder. Pass this or argv.' },
        argv: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, description: 'Command and arguments as separate strings, run without a shell. Pass this or command.' },
        repo: { type: 'string', description: 'Optional repository directory within the MCP-bound repo.' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 86400, description: 'Command timeout in seconds; defaults to 2100.' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object', properties: {
        status: { type: 'string' }, exit_code: { type: ['integer', 'null'] }, provider: { type: 'string' }, machine_id: { type: 'string' },
        owner: { type: 'object', additionalProperties: true }, stdout: { type: 'string' }, stderr: { type: 'string' },
        output_truncated: { type: 'boolean' }, workspace_dirty: { type: ['boolean', 'null'] }, workspace_changed: { type: 'boolean' },
        preserve_machine: { type: 'boolean' }, stderr_streamed: { type: 'boolean' }, error: { type: 'boolean' }, message: { type: 'string' }, action: { type: 'string' },
      }, required: ['status'], additionalProperties: true,
    },
  },
  {
    name: 'cloud_agent_capabilities',
    description: 'Says whether cloud agents are ready here, what has already worked in this repo, and which profiles, providers and machine kinds can be used. Also names the agents that sit idle and cost money: call it once at the start of cloud work, in the same step as the first start. It starts nothing and costs nothing.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        profiles: { type: 'array', items: { type: 'object', additionalProperties: true } },
        providers: { type: 'array', items: { type: 'object', additionalProperties: true } },
        machine_kinds: { type: 'array', items: { type: 'string' } },
        default_profile: { type: 'string' },
      },
      required: ['profiles', 'providers', 'machine_kinds'], additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cloud_agent_recover',
    description: 'Restore a worker from its last pushed checkpoint on a fresh machine and start a fresh harness conversation. The message must be newly authored by the user; do not reuse or reconstruct the previous conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'The failed or expired agent id to restore' },
        provider: { type: 'string', description: 'Configured provider name for the new machine' },
        message: { type: 'string', description: 'Fresh user-authored instruction for the restored worker' },
      },
      required: ['agent_id', 'provider', 'message'], additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { status: { type: 'string' }, agent_id: { type: 'string' }, branch: { type: 'string' }, provider: { type: 'string' }, message: { type: 'string' }, error: { type: 'boolean' }, action: { type: 'string' } },
      required: ['status'], additionalProperties: true,
    },
  },
  {
    name: 'cloud_agent_message',
    description: 'Send a follow-up message to an open, idle agent. Returns at once. As an MCP task the reply arrives on its own; otherwise call cloud_agent_wait for it. Rejected if the agent is busy or gone. Each turn is limited to 29 minutes by default (CLOUDY_CLOUD_TURN_MINUTES changes it); a turn that fails or hits the limit leaves the agent open, so send another message to continue.',
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'string' }, message: { type: 'string' } },
      required: ['agent_id', 'message'],
    },
  },
  {
    name: 'cloud_agent_wait',
    description: 'Wait until every listed agent finishes its current turn, or the timeout passes. Returns each agent\'s status (starting, running, idle, failed, stopped) and its latest result once; later calls mark it already reported (read it again with cloud_agent_result).',
    inputSchema: {
      type: 'object',
      properties: { agent_ids: ids, timeout_seconds: { type: 'number', description: 'Default 600, max 1500' } },
      required: ['agent_ids'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cloud_agent_result',
    description: 'Return the latest result of one agent again, as often as asked, even after cloud_agent_wait or a task notification delivered it. Says so if the agent has no result yet or is not open.',
    inputSchema: { type: 'object', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cloud_agent_list',
    description: 'List every agent with its id, description, status, idle minutes and progress (tool uses, tokens, elapsed time, current step), plus CPU and memory use of each running or idle machine, with the sample age (usage n/a (timeout|unavailable|none yet) when it cannot be read). Status idle means the turn finished and the agent waits for a message; it does not mean the machine does nothing. Stop agents you no longer need with cloud_agent_stop, especially quiet ones (under 3 % CPU for 10 minutes while running). A queued agent shows why it waits (a free machine slot on your plan, or the start pace) and how many are ahead; do not start more agents while they wait. The last line gives this month\'s Instabox usage against what the plan includes, when it can be read. With all: true, list every cloudycloud machine on the provider (including other sessions and coordinators) grouped by parent.',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: 'List every cloudycloud machine from the provider, grouped by parent' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cloud_agent_activity',
    description: 'Show what running cloud agents are doing right now: each agent\'s state (working, idle, waiting for sign-in, blocked) and its last ~10 steps, read from local files without calling any machine. Optionally filter by agent id or name. A working agent with no new step for 5 minutes is marked quiet. Coordinators appear while cloudycloud watch or dashboard runs.',
    inputSchema: { type: 'object', properties: { agent: { type: 'string', description: 'Optional agent id or name' } } },
    outputSchema: { type: 'object', properties: { agents: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['agents'], additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cloud_agent_stop',
    description: 'Stop agents and delete their sandboxes. Safe to repeat or to call with unknown ids. Automatic cleanup may include expected_turn_id and expected_status idle so it stops only the same completed turn if the worker has not resumed.',
    inputSchema: { type: 'object', properties: { agent_ids: ids, expected_turn_id: { type: 'string' }, expected_status: { type: 'string', enum: ['idle'] } }, required: ['agent_ids'] },
  },
];
const launchSchema = tools.find((tool) => tool.name === 'cloud_agent').inputSchema;
tools.find((tool) => tool.name === 'cloud_agent_explain').inputSchema = {
  ...launchSchema,
  properties: { ...launchSchema.properties },
  required: [...launchSchema.required],
};
for (const tool of tools) {
  if (tool.outputSchema) continue;
  tool.outputSchema = {
    type: 'object',
    properties: {
      status: { type: 'string' }, agent_id: { type: 'string' }, branch: { type: 'string' }, provider: { type: 'string' }, profile: { type: 'string' },
      result: { type: 'string' }, error: { type: 'boolean' }, message: { type: 'string' }, action: { type: 'string' },
      preserve_worker: { type: 'boolean' }, workspace_dirty: { type: ['boolean', 'null'] }, push_status: { type: 'string' }, turn_id: { type: 'string' }, turn_status: { type: 'string' },
      agents: { type: 'array', items: { type: 'object', properties: { agent_id: { type: 'string' }, status: { type: 'string' }, turn_id: { type: 'string' }, turn_status: { type: 'string' }, preserve_worker: { type: 'boolean' }, workspace_dirty: { type: ['boolean', 'null'] }, push_status: { type: 'string' }, result: { type: 'string' }, error: { type: 'boolean' }, message: { type: 'string' }, action: { type: 'string' } }, additionalProperties: true } },
    },
    additionalProperties: true,
  };
}
const handlers = {
  cloud_agent: runSubagent, cloud_agent_explain: explainSubagent, cloud_agent_recover: recoverAgent, cloud_agent_message: messageAgent, cloud_agent_wait: waitAgents, cloud_agent_result: resultAgent,
  cloud_exec: async (args, deps) => {
    deps.refreshEnv?.(); // keys and network policy added to the env file since startup apply to this exec
    const secrets = secretValues(deps.env ?? process.env, deps.provider?.keyName, [...(deps.literals ?? [])]);
    const scrub = (value) => secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), String(value ?? ''));
    const cleanValue = (value) => typeof value === 'string' ? scrub(value) : Array.isArray(value) ? value.map(cleanValue) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanValue(item)])) : value;
    let repo;
    try {
      const cwd = await realpath(deps.cwd ?? process.cwd());
      // A session started in a subfolder is bound to the repository around it, as for cloud_agent.
      const boundRoot = await localExec('git', ['-C', cwd, 'rev-parse', '--show-toplevel']).then((r) => realpath(r.stdout.replace(/\r?\n$/, '')), () => cwd);
      const requested = await realpath(resolve(cwd, args.repo ?? '.'));
      const withinBound = (path) => {
        const rel = relative(boundRoot, path);
        return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel));
      };
      if (!withinBound(requested)) throw new Error('repo must stay inside the MCP-bound repository.');
      const rootResult = await localExec('git', ['-C', requested, 'rev-parse', '--show-toplevel'], { maxBuffer: 1 << 20 });
      repo = await realpath(rootResult.stdout.trim());
      if (!withinBound(repo)) throw new Error('repo must be the MCP-bound repository or a nested git repository inside it.');
    } catch (error) {
      const result = { status: 'failed', error: true, message: error.message || 'repo must be a git repository inside the MCP-bound root.' };
      return { content: [{ type: 'text', text: scrub(result.message) }], structuredContent: cleanValue(result), isError: true };
    }
    const progressToken = deps.mcpReq?._meta?.progressToken;
    let progress = 0;
    let notifications = Promise.resolve();
    const values = secretValues(deps.env ?? process.env, deps.provider?.keyName, [...(deps.literals ?? [])]);
    const tails = { stdout: '', stderr: '' };
    const partialSecretSuffix = (value) => {
      let longest = 0;
      for (const secret of values) {
        const limit = Math.min(value.length, secret.length - 1);
        for (let length = limit; length > longest; length--) {
          if (value.endsWith(secret.slice(0, length))) { longest = length; break; }
        }
      }
      return longest;
    };
    const report = (stream, chunk, flush = false) => {
      if (progressToken === undefined) return Promise.resolve();
      // Scrub the whole buffer before splitting off a possible in-progress secret prefix: a complete
      // match must never reach the held suffix, where the next chunk could leak it piecemeal.
      const combined = scrub(tails[stream] + String(chunk ?? ''));
      const heldLength = partialSecretSuffix(combined);
      const safeLength = combined.length - heldLength;
      const safe = combined.slice(0, safeLength) + (flush && heldLength ? '[redacted]' : '');
      tails[stream] = flush ? '' : combined.slice(safeLength);
      if (!safe) return Promise.resolve();
      for (let offset = 0; offset < safe.length; offset += 4096) {
        const message = safe.slice(offset, offset + 4096);
        notifications = notifications.then(() => deps.mcpReq.notify({
          method: 'notifications/progress',
          params: { progressToken, progress: ++progress, message: `[${stream}] ${message}` },
        }));
      }
      return notifications;
    };
    const execute = deps.executeRemoteArgv ?? executeRemoteArgv;
    const result = await execute(args.argv ?? shellArgv(args.command), {
      repo, env: deps.env, providers: deps.providers, providerDeps: deps.providerDeps, timeout: args.timeout_seconds ?? 2100,
      ...(progressToken !== undefined && { stdout: (chunk) => report('stdout', chunk), stderr: (chunk) => report('stderr', chunk) }),
    });
    if (progressToken !== undefined) {
      await report('stdout', '', true);
      await report('stderr', '', true);
      await notifications;
    }
    // Serialization escapes secrets (a newline inside a token becomes \n in the JSON), so the text
    // form scrubs both the literal and the JSON-escaped spelling of each secret.
    const scrubJson = (value) => secrets.reduce((text, secret) => {
      const escaped = JSON.stringify(secret).slice(1, -1);
      return text.split(secret).join('[redacted]').split(escaped).join('[redacted]');
    }, String(value ?? ''));
    return { content: [{ type: 'text', text: scrubJson(JSON.stringify(result)) }], structuredContent: cleanValue(result), ...(result?.error ? { isError: true } : {}) };
  },
  cloud_agent_activity: async (args, deps) => {
    const q = typeof args.agent === 'string' ? args.agent : '';
    const agents = readActivity({ env: { ...process.env, ...deps.env } }).filter((r) => !q || r.id === q || r.name === q || r.id.startsWith(q));
    return { content: [{ type: 'text', text: activityText(agents) }], structuredContent: { agents } };
  },
  cloud_agent_list: listAgents, cloud_agent_stop: stopAgents,
};


// MCP revision 2026-07-28: every request carries the client's capabilities in its envelope. The client can take a task
// answer only when it lists the tasks extension. Older revisions have no envelope, so those calls answer at once.
const canTask = (ctx) => ctx.mcpReq?.envelope?.[CAPABILITIES_META]?.extensions?.[TASKS_EXTENSION] !== undefined;

const taskParams = fromJsonSchema({ type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] });

// Sent to every client at connection. It is the only guidance a plain `claude` session gets (`cloudy-cloud on`), because
// the launcher's system prompt is not there. Clients may cut it at 2048 characters.
export const INSTRUCTIONS = [
  'Cloudy Cloud runs coding agents and commands on separate cloud machines, each with a copy of this git repo. Each agent gets its own branch.',
  'Use cloud_agent when the user asks for a subagent, a cloud agent or parallel work, and for builds, test suites and other heavy tasks that would slow this computer. Use cloud_exec for one command that needs no agent. Do small edits and quick lookups yourself.',
  'When the user has asked for cloud work, start it, without a trial run or a question about cost. In the same step call cloud_agent_capabilities once: it names idle agents. Ask first only if a push to cloudy-cloud/* would deploy or publish, the default branch is unprotected, the git history holds secrets, or a tool or the repo\'s rules require it.',
  'Start as many agents as the work needs at once; starts are queued automatically. An agent sees committed and tracked files, not untracked ones, and none of this conversation, so put everything it needs in the prompt.',
  'For work nobody is watching, pass check (a test command that must pass on the pushed commit) and on_loss: "continue". If a turn reaches its time limit, call cloud_agent_message with "continue".',
  'If the start returns an agent id instead of a background task, call cloud_agent_wait for the result. Then fetch the branch named in the result with git fetch origin <branch>.',
  'Idle machines cost money. Stop each agent with cloud_agent_stop once you have no more work for it, and leave none of yours open when you finish.',
  'If a cloud_exec result has preserve_machine true, its machine keeps running with the files it left: run its cleanup_command when you do not need them.',
  'Ending this session deletes the machines of its agents. Pushed commits stay on their branches; work that was not pushed is lost, so wait for running agents before you finish.',
  'When a tool returns an error, follow its Next step line and pass on its Tell the user line.',
].join('\n');

// deps: { createSandbox, env, open, tasks, cwd? }. One server per connection.
export function buildServer(deps) {
  deps.count ??= { started: 0 }; // agents started by this server, for the per-session cap
  // Each tool call gets a copy of deps, so anything shared between calls must exist before the copy is made.
  deps.tasks ??= new Map();
  sharedQueue(deps);
  deps.literals ??= new Set(); // tokens to redact, added when an agent starts and needed by every later call
  deps.closed ??= new Map(); // results of agents this server stopped by itself
  deps.stoppedBranches ??= new Map(); // branches of stopped agents, for the not-open error of a later call
  const server = new Server({ name: 'cloud', version: packageVersion }, { capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {}, [CONDITIONAL_STOP_EXTENSION]: { workspaceProbe: true } } }, instructions: INSTRUCTIONS });
  server.setRequestHandler('tools/list', async () => ({ tools }));
  server.setRequestHandler('tools/call', async (req, ctx) => {
    if (req.params.name === 'cloud_agent_capabilities') return capabilities(deps);
    const h = handlers[req.params.name];
    if (!h) return { isError: true, content: [{ type: 'text', text: `unknown tool ${req.params.name}` }] };
    return h(req.params.arguments ?? {}, { ...deps, asTask: canTask(ctx), mcpReq: ctx.mcpReq });
  });
  // tasks/get and tasks/cancel are the two task methods the tasks extension keeps; the SDK has no typed API for them.
  const taskMethod = (fn) => async (params) => {
    const r = await fn(params.taskId, deps);
    if (!r) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown task ${params.taskId}`);
    return r;
  };
  server.setRequestHandler('tasks/get', { params: taskParams }, taskMethod(getTask));
  server.setRequestHandler('tasks/cancel', { params: taskParams }, taskMethod(cancelTask));
  return server;
}

const safeCaps = (caps = {}) => Object.fromEntries(Object.entries(caps).filter(([key, value]) => typeof value === 'boolean' || key === 'machineKinds').map(([key, value]) => [key, value]));

// What this computer's job records prove, so an agent need not run a trial or ask the user whether the setup works.
export async function trackRecord(deps, env = deps.env ?? process.env, now = Date.now()) {
  const origin = await localExec('git', ['-C', deps.cwd ?? process.cwd(), 'remote', 'get-url', 'origin']).then((r) => r.stdout.trim(), () => '');
  const repo = repoOf(origin) ?? null;
  let jobs = [];
  try { jobs = createJobs(env).list(); } catch { /* unreadable records prove nothing */ }
  const pushed = repo ? jobs.filter((j) => j.pushed_sha && j.repo?.toLowerCase() === repo.toLowerCase()) : [];
  const done = jobs.filter((j) => j.outcome === 'done');
  const when = (list) => ago(now - Math.max(...list.map((j) => j.ended ?? j.created)));
  return {
    repo, pushed: pushed.length, done: done.length,
    lines: [
      ...(done.length ? [`Last agent that finished its work: ${when(done)}.`] : []),
      !repo ? 'This folder has no github.com origin. cloud_exec works here; cloud_agent needs one, because agents push their work to GitHub.'
        : pushed.length ? `${repo}: ${pushed.length} agent${pushed.length === 1 ? ' has' : 's have'} pushed work here, last ${when(pushed)} (the time its job ended). Do not ask the user about the GitHub token first.`
          : `${repo}: this computer has no record of an agent pushing here. Start the work as usual: write access to GitHub is tested while the machine starts, before any model runs, and a refusal says how to add the repo to the token.`,
    ],
  };
}

// Agents this computer started that sit idle, from the local activity log. Only this session's own may be stopped without asking.
export function idleLine(rows, open = new Map(), now = Date.now()) {
  const idle = rows.filter((r) => r.state === 'idle'), quiet = rows.filter((r) => r.quietMin);
  const elsewhere = 'Machines of other computers, crashed sessions and cloud_exec are only in cloud_agent_list with all: true.';
  if (!rows.length) return `No agents of this computer are running. ${elsewhere}`;
  const name = (list) => list.map((r) => `${r.id} (${Math.max(0, Math.floor((now - (r.idleSince ?? r.t)) / 60_000))} min)`).join(', ');
  const mine = idle.filter((r) => open.has(r.id)), others = idle.filter((r) => !open.has(r.id));
  return [`Running from this computer: ${rows.length} agent${rows.length === 1 ? '' : 's'}, ${idle.length} idle.`,
    ...(mine.length ? [`Idle in this session: ${name(mine)}. Stop the ones you have no more work for with cloud_agent_stop.`] : []),
    ...(others.length ? [`Idle in other sessions: ${name(others)}. Tell the user, and do not stop them yourself. A worker normally stops by itself after ${IDLE_MS / 60_000} idle minutes.`] : []),
    ...(quiet.length ? [`Working without a new step: ${quiet.map((r) => `${r.id} (${r.quietMin} min)`).join(', ')}.`] : []), elsewhere].join(' ');
}

// Rented servers cost money until they are given back, also with no agent on them.
export function serverLine(read) {
  let paid;
  try { paid = read().servers.map((s) => `${s.name} (${s.state === 'returning' ? 'being given back, not confirmed yet' : `until ${s.returnAt}`})`); }
  catch { return ['The records of rented servers could not be read, and a server may still cost money. Tell the user to run cloudycloud servers.']; }
  return paid.length ? [`Rented servers that cost money until they are given back: ${paid.join(', ')}. When no more work is planned on one, tell the user the command that gives it back now: cloudycloud servers release NAME.`] : [];
}

async function capabilities(deps) {
  const env = deps.env ?? process.env;
  const provider = deps.provider;
  const adapters = deps.providers ?? await loadProviders(env).catch(() => provider ? [provider] : []);
  const names = typeof providerNames === 'function' ? providerNames(env) : providerNames;
  const ordered = [...names];
  for (const adapter of adapters) if (adapter?.name && !ordered.includes(adapter.name)) ordered.push(adapter.name);
  if (provider?.name && !ordered.includes(provider.name)) ordered.push(provider.name);
  const profiles = [];
  const configured = loadProfiles(env);
  const secrets = proxySecrets(env);
  const claudeCredential = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'].some((key) => !!env[key] || secrets.has(key));
  const claudeProviders = adapters.filter((adapter) => claudeCredential && (!adapter.caps?.hasProxySecrets || adapter.caps?.localSecrets || secrets.has('CLAUDE_CODE_OAUTH_TOKEN') || secrets.has('ANTHROPIC_API_KEY'))).map((adapter) => adapter.name);
  profiles.push({ name: 'claude', harness: 'claude', ready: claudeProviders.length > 0, ...(claudeProviders.length ? { providers: claudeProviders } : { reason: 'Claude credentials are not configured for an available provider' }) });
  for (const name of Object.keys(configured)) {
    const model = configured[name]?.model ?? 'capability-check';
    const usableOn = adapters.filter((adapter) => resolveProfile(name, model, env, { proxyOnly: !!adapter.caps?.hasProxySecrets && !adapter.caps?.localSecrets }).ok).map((adapter) => adapter.name);
    profiles.push({ name, harness: configured[name]?.harness ?? 'claude', ...(configured[name]?.model && configured[name].model !== 'default' && { model: configured[name].model }), ...(configured[name]?.model === undefined && { requires_model: true }), ready: usableOn.length > 0, ...(usableOn.length ? { providers: usableOn } : { reason: 'profile credentials or configuration are unavailable' }) });
  }
  const providers = ordered.map((name) => {
    const adapter = adapters.find((candidate) => candidate.name === name) ?? (provider?.name === name ? provider : undefined);
    const facts = PROVIDERS[name];
    const ready = !!adapter && (!facts?.needsKey || [facts.keyName, ...(facts.altKeys ?? [])].some((k) => env[k]));
    return { name, configured: !!adapter, ready, active: name === provider?.name, ...(adapter?.caps && { capabilities: safeCaps(adapter.caps) }), ...(!ready && { reason: adapter ? 'no API key' : 'not selected or not configured' }) };
  });
  const wanted = env.CLOUDY_CLOUD_DEFAULT_PROFILE || 'claude';
  const machines = providers.some((p) => p.ready), chosen = profiles.find((p) => p.name === wanted);
  const setup = '\nNext step: ask the user to run `cloudycloud setup` in a terminal.';
  const record = await trackRecord(deps, env);
  const price = pricePerHour({ provider: provider?.name, machine: 'linux', size: null });
  const summary = [
    !machines ? `Not ready: no cloud provider has a key.${setup}`
      : chosen?.ready && !record.repo ? 'cloud_exec is ready. cloud_agent needs a folder with a github.com origin.'
      : chosen?.ready ? `Ready. Start the real work now with cloud_agent or cloud_exec; no trial run is needed. A start that is refused returns the reason and the next step.${chosen.requires_model ? ` The ${wanted} profile also needs model.` : ''}`
        : `cloud_exec is ready. cloud_agent is not: the ${wanted} profile has no usable sign-in or key.${setup}`,
    ...record.lines,
    idleLine(readActivity({ env: { ...process.env, ...env } }), deps.open),
    ...serverLine(() => readServers(env)),
    ...(price ? [`A default machine costs $${price} an hour and is deleted when its agent stops.`] : []),
  ].join('\n');
  const value = { summary, profiles, providers, machine_kinds: [...new Set(adapters.flatMap((adapter) => adapter.caps?.machineKinds ?? ['linux']))], ...(env.CLOUDY_CLOUD_DEFAULT_PROFILE && { default_profile: env.CLOUDY_CLOUD_DEFAULT_PROFILE }) };
  return { content: [{ type: 'text', text: `${summary}\nprofiles\n${profiles.map((p) => `  ${p.name}  ${p.ready ? 'configured' : p.reason}`).join('\n')}\nproviders\n${providers.map((p) => `  ${p.name}${p.active ? '  active' : ''}  ${p.ready ? 'configured' : 'not configured'}`).join('\n')}\nmachine kinds\n  ${value.machine_kinds.join(', ')}` }], structuredContent: value };
}
