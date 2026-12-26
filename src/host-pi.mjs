// `cloudy-cloud pi|omp|free-pi [args]`: start pi, OMP or free-pi as the main session with the
// cloud_agent tools. pi gets them from a per-session extension that registers `node src/server.mjs` as an MCP server over stdio
// (the handlers do not run inside pi). free-pi-cli takes no extension flag, so the same server is registered in its own mcp.json
// (~/.free-pi/agent) under the name cloudy-cloud, which leaves a user's own `cloud` server alone.
// OMP has no per-session MCP option either, so starting it does what `cloudy-cloud on omp` does.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentOn } from './always-on.mjs';
import { defaultWorkerNote, loadEnv } from './config.mjs';
import { PI_VERSION } from './profiles.mjs';
import { resolveMsbBin } from './providers/microsandbox.mjs';

// Pinned like the workers' installs. free-pi-cli updates itself in place when its server blocks an old version.
const FREE_PI_VERSION = '0.6.23';

export const HOST_PROMPT = `You are the main session of Cloudy Cloud. Delegate coding work to cloud agents with the cloud_agent tools, and do not run long jobs yourself. Call cloud_agent_capabilities when you need to know which worker profiles, providers or machine kinds are ready. Use the profile argument for a non-Claude worker; the configured default profile applies when profile is omitted. Start each agent with cloud_agent, then call cloud_agent_wait for results and again after every cloud_agent_message. Use cloud_agent_message for follow-ups, cloud_agent_list for state, and cloud_agent_stop when an agent is finished. If an agent has a saved recovery checkpoint, use cloud_agent_recover only with a fresh user-authored message. Use the branch returned in the agent result; issue agents use cloudy-cloud/issue-<number>-<id>. Workers stay open for 60 idle minutes, so stop them when done. Starts are paced automatically. When a cloud_agent tool returns an error, follow its Next step and relay its Tell the user line. Keys stay private: never print, read, share or commit anything from ~/.config/cloudy-cloud/env, and never put a key in a prompt to an agent.`;

export const onPath = (name, env = process.env) => String(env.PATH ?? '').split(delimiter).filter(Boolean).some((d) => { try { accessSync(join(d, name), constants.X_OK); return true; } catch { return false; } });

// '' when the saved settings are enough to start cloud agents. No Claude token is needed: profile workers use their own key.
export function missingSetup(env) {
  if (env.CLOUDY_CLOUD_PROVIDER === 'self-hosted') return env.CLOUDY_CLOUD_SELF_HOSTED_LOCAL === '1' || env.CLOUDY_CLOUD_SSH_HOST ? '' : 'self-hosted machine (CLOUDY_CLOUD_SSH_HOST)';
  if (env.CLOUDY_CLOUD_PROVIDER === 'microsandbox') return resolveMsbBin(env) ? '' : 'microsandbox CLI (CLOUDY_CLOUD_MSB_BIN)';
  if (env.CLOUDY_CLOUD_PROVIDER === 'boat') return env.BOAT_API_KEY ? '' : 'Boat API key';
  if (env.CLOUDY_CLOUD_PROVIDER === 'host') return env.CLOUDY_CLOUD_HOSTS ? '' : 'registered host (cloudycloud host add)';
  if (env.CLOUDY_CLOUD_PROVIDER === 'e2b') return env.E2B_API_KEY ? '' : 'E2B API key (E2B_API_KEY)';
  return env.INSTABOX_API_KEY ? '' : 'Instabox API key';
}

// -> { setup?: { cmd, args }, run: { cmd, args } }. Argument arrays only, nothing goes through a shell.
export function hostPlan(agent, { root, env, args, note = '', onPath: has = onPath }) {
  const server = `${root}/src/server.mjs`;
  if (agent === 'pi') {
    const pre = ['-e', `${root}/src/host-pi-extension.mjs`, '--append-system-prompt', note ? `${HOST_PROMPT} ${note.replace(/\n/g, ' ')}` : HOST_PROMPT, ...args];
    return { run: has('pi', env) ? { cmd: 'pi', args: pre } : { cmd: 'npx', args: ['--yes', `@earendil-works/pi-coding-agent@${PI_VERSION}`, ...pre] } };
  }
  if (agent === 'omp') return { on: true, run: { cmd: 'omp', args: ['--append-system-prompt', note ? `${HOST_PROMPT} ${note.replace(/\n/g, ' ')}` : HOST_PROMPT, ...args] } };
  const bin = has('free-pi-cli', env) ? { cmd: 'free-pi-cli', pre: [] } : { cmd: 'npx', pre: ['--yes', `free-pi-cli@${FREE_PI_VERSION}`] };
  // free-pi-cli has no prompt flag; the server's `description` is shown in its system prompt, so the profile hint goes there.
  const description = `Cloudy Cloud: start coding agents on their own cloud machines. Start with cloud_agent, get results with cloud_agent_wait, stop with cloud_agent_stop.${note ? ` ${note.replace(/\n/g, ' ')}` : ''}`;
  // timeout is in seconds (pi's mcp-servers schema; default 60): cloud_agent_wait can block for 1,500 s.
  return { register: { name: FREE_PI_SERVER, entry: { command: 'node', args: [server], ...(env.CLOUDY_CLOUD_CONFIG && { env: { CLOUDY_CLOUD_CONFIG: env.CLOUDY_CLOUD_CONFIG } }), exposure: 'direct', timeout: 1800, description } }, run: { cmd: bin.cmd, args: [...bin.pre, ...args] } };
}

export const FREE_PI_SERVER = 'cloudy-cloud';
export const freePiFile = () => join(homedir(), '.free-pi/agent/mcp.json');
// Adds or updates our server in free-pi's mcp.json and leaves every other entry as it was. An entry of the same name that differs
// in anything but its description is not ours to replace. Returns {} or { error }.
export function registerFreePi(file, name, entry) {
  let j = {};
  try { j = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return { error: `Could not read ${file}: ${e.message}\nNext step: fix or remove that file, then run cloudy-cloud free-pi again.` }; }
  if (!j || typeof j !== 'object' || Array.isArray(j) || (j.mcpServers !== undefined && (typeof j.mcpServers !== 'object' || !j.mcpServers || Array.isArray(j.mcpServers)))) return { error: `${file} is not a free-pi MCP file (expected an object with mcpServers).\nNext step: fix or remove that file, then run cloudy-cloud free-pi again.` };
  const old = j.mcpServers?.[name];
  const same = (x) => JSON.stringify({ ...x, description: undefined }) === JSON.stringify({ ...entry, description: undefined });
  if (old !== undefined && !same(old)) return { error: `${file} already has a server named ${name} that cloudy-cloud did not write (or that points at another install).\nNext step: run: free-pi-cli mcp remove ${name}, then run cloudy-cloud free-pi again.` };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...j, mcpServers: { ...j.mcpServers, [name]: entry } }, null, 2)}\n`, { mode: 0o600 });
  return {};
}

function main(agent, args) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  if (!['pi', 'omp', 'free-pi'].includes(agent)) { console.error('usage: cloudy-cloud pi|omp|free-pi [args]'); return 2; }
  const start = ({ cmd, args: a }) => {
    const r = spawnSync(cmd, a, { stdio: 'inherit', env: { ...process.env, CLOUDY_CLOUD_BIN: join(root, 'bin/cloudy-cloud') } });
    if (r.error) { console.error(`Could not start ${cmd}: ${r.error.message}`); return 1; }
    return r.status ?? 1;
  };
  // Help and version start no session, so they need no setup and change no settings.
  if (args.length === 1 && ['-h', '--help', '-v', '--version'].includes(args[0])) return start(hostPlan(agent, { root, env: process.env, args }).run);
  const env = loadEnv();
  const missing = missingSetup(env);
  if (missing) { console.error(`cloudy-cloud is not set up yet: no ${missing} in ${process.env.CLOUDY_CLOUD_CONFIG || '~/.config/cloudy-cloud/env'}\n  Next step: run cloudy-cloud setup`); return 1; }
  const note = defaultWorkerNote(env);
  if (note) console.error(`  ! ${note.replace(/\n/g, '\n    ')}`);
  const plan = hostPlan(agent, { root, env: process.env, args, note });
  if (plan.on) {
    try { if (agentOn(agent, root, process.env)) console.error(`  Cloud agents are now on in every OMP session. Undo: cloudycloud off ${agent}`); } catch (e) { console.error(`cloudy-cloud ${agent}: ${e.message}`); return 1; }
  }
  if (plan.register) {
    const r = registerFreePi(freePiFile(), plan.register.name, plan.register.entry);
    if (r.error) { console.error(r.error); return 1; }
  }
  return start(plan.run);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv[2], process.argv.slice(3)));
