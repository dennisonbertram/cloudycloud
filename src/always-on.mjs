// `cloudy-cloud on|off`: makes the cloud_agent tools available in every ordinary Claude Code session, so nobody has to
// remember to start `cloudy-cloud` instead of `claude`. It registers this server at user scope with Claude Code's own
// `claude mcp add`, and allows the same tools the launcher allows, so an unattended session never stops at a prompt.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helpText } from './cli-help.mjs';

const NAME = 'cloud';
// The launcher (bin/cloudy-cloud) allows the same list; test/always-on.test.mjs compares them.
export const ALLOWED = ['cloud_agent', 'cloud_agent_message', 'cloud_agent_wait', 'cloud_agent_result', 'cloud_agent_list', 'cloud_agent_stop', 'cloud_agent_capabilities', 'cloud_agent_explain', 'cloud_agent_activity', 'cloud_exec'].map((t) => `mcp__${NAME}__${t}`);

const home = (env) => env.HOME || homedir();
const claudeJson = (env) => join(env.CLAUDE_CONFIG_DIR || home(env), '.claude.json');
const settingsFile = (env) => join(env.CLAUDE_CONFIG_DIR || join(home(env), '.claude'), 'settings.json');

function readObject(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`Could not read ${file}: ${e.message}`); }
  if (!text.trim()) return {};
  let value;
  try { value = JSON.parse(text); } catch { value = null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} is not valid JSON, so it was not changed.\nNext step: fix that file, then run this command again.`);
  return value;
}

export const registered = (env) => readObject(claudeJson(env)).mcpServers?.[NAME];
// An entry counts as ours only when it runs this package's MCP server; anything else named "cloud" belongs to the user.
export const isOurs = (entry) => {
  const words = [entry?.command, ...(Array.isArray(entry?.args) ? entry.args : [])].map(String);
  return words.includes('mcp-server') && words.some((w) => /^cloudy-?cloud(@.*)?$/.test(basename(w)));
};
export const isOn = (env) => { try { return isOurs(registered(env)); } catch { return false; } };

// The command Claude Code runs. npx's cache is temporary, so from there use the installed command, else npx itself.
export function serverCommand(root, env) {
  if (!root.split('/').includes('_npx')) return [join(root, 'bin/cloudy-cloud'), 'mcp-server'];
  for (const dir of (env.PATH || '').split(delimiter).filter((d) => d.startsWith('/') && !d.includes('/node_modules/'))) {
    const file = join(dir, 'cloudycloud');
    try { accessSync(file, constants.X_OK); if (!realpathSync(file).includes('/_npx/')) return [file, 'mcp-server']; } catch { /* not here */ }
  }
  return ['npx', '-y', 'cloudycloud', 'mcp-server'];
}

// False for a command file that is gone (a removed checkout) or sits in npx's temporary cache.
function works(command) {
  if (!String(command).startsWith('/')) return true;
  if (command.includes('/_npx/')) return false;
  try { accessSync(command, constants.X_OK); return true; } catch { return false; }
}

// Adds or removes our entries in permissions.allow and keeps everything else. A linked settings file stays a link.
function editAllow(env, on) {
  let file = settingsFile(env);
  const settings = readObject(file);
  const before = settings.permissions?.allow ?? [];
  if (!Array.isArray(before)) throw new Error(`permissions.allow in ${file} is not a list, so it was not changed.\nNext step: fix that file, then run this command again.`);
  const after = on ? [...before, ...ALLOWED.filter((t) => !before.includes(t))] : before.filter((t) => !ALLOWED.includes(t));
  if (after.length === before.length) return;
  settings.permissions = { ...settings.permissions, allow: after };
  mkdirSync(dirname(file), { recursive: true });
  let mode = 0o600;
  try { file = realpathSync(file); mode = statSync(file).mode & 0o777; } catch { /* a new file */ }
  const temp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode, flag: 'wx' }); renameSync(temp, file); } catch (e) { rmSync(temp, { force: true }); throw e; }
}

function claude(args, env) {
  const r = spawnSync('claude', args, { env, encoding: 'utf8', cwd: home(env), timeout: 60_000 });
  if (r.error?.code === 'ENOENT') throw new Error('Claude Code (the claude command) was not found.\nNext step: install it from https://code.claude.com, then run: cloudycloud on');
  if (r.error || r.status !== 0) throw new Error(`claude ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().split('\n')[0]}\nNext step: run claude mcp list to see your servers, then run this command again.`);
}

export function turnOn(root, env) {
  const entry = registered(env);
  if (entry && !isOurs(entry)) throw new Error(`Claude Code already has a different MCP server named "${NAME}", so nothing was changed.\nNext step: rename or remove it (claude mcp remove ${NAME} -s user), then run: cloudycloud on`);
  editAllow(env, true); // first: it can refuse a broken settings file before anything is registered
  if (entry && works(entry.command)) return false; // also keeps an entry the user wrote by hand
  if (entry) claude(['mcp', 'remove', NAME, '-s', 'user'], env);
  claude(['mcp', 'add', '--scope', 'user', NAME, '--', ...serverCommand(root, env)], env);
  return true;
}

export function turnOff(env) {
  const entry = registered(env);
  if (entry && !isOurs(entry)) throw new Error(`The MCP server named "${NAME}" in Claude Code is not Cloudy Cloud's, so nothing was changed.`);
  editAllow(env, false);
  if (entry) claude(['mcp', 'remove', NAME, '-s', 'user'], env);
  return Boolean(entry);
}

export function main(argv, { env = process.env, root = join(dirname(fileURLToPath(import.meta.url)), '..'), out = console.log, err = console.error } = {}) {
  const [cmd, ...rest] = argv;
  if (cmd === 'state' && !rest.length) return isOn(env) ? 0 : 1; // for install.sh
  if (rest.length || !['on', 'off'].includes(cmd)) { err(helpText(cmd === 'off' ? 'off' : 'on', true)); return 2; }
  try {
    if (cmd === 'on') {
      out(turnOn(root, env) ? 'Cloud agents are on in every Claude Code session.' : 'Cloud agents were already on in every Claude Code session.');
      out('Start claude as usual (restart sessions that are open), then ask, for example: use a cloud agent to run the tests.');
      out('Turn it off: cloudycloud off');
    } else out(turnOff(env) ? 'Cloud agents are off in ordinary Claude Code sessions. The cloudycloud command still starts a session with them.' : 'Cloud agents were already off.');
    return 0;
  } catch (e) { err(`cloudy-cloud ${cmd}: ${e.message}`); return 1; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
