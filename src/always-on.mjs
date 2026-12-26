// `cloudy-cloud on|off`: makes the cloud_agent tools available in every ordinary Claude Code session, so nobody has to
// remember to start `cloudy-cloud` instead of `claude`. It registers this server at user scope with Claude Code's own
// `claude mcp add`, and allows the same tools the launcher allows, so an unattended session never stops at a prompt.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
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
  return words.includes('mcp-server') && words.some((w) => /^cloudy-?cloud(@.*)?$/.test(isAbsolute(w) ? basename(w) : w)); // @someone/cloudycloud is not ours
};
// A server started with --repo sends every session's work to that one repository.
const pinned = (entry) => (entry.args ?? []).some((a) => /^--repo(=|$)/.test(a));
// On means it works: our entry, a command that exists, and permission for every tool. Anything less, and setup offers it again.
export const isOn = (env) => { try { const e = registered(env), a = readObject(settingsFile(env)).permissions?.allow; return isOurs(e) && !pinned(e) && works(e, env) && ALLOWED.every((t) => a?.includes(t)); } catch { return false; } };
// What `on` added to this Claude Code profile, so `off` removes that and nothing the user had before.
const recordFile = (env) => join(dirname(settingsFile(env)), 'cloudy-cloud-on.json');

// The command Claude Code runs. npx's cache is temporary, so from there use the installed command.
export function serverCommand(root, env) {
  if (!root.split('/').includes('_npx')) return [join(root, 'bin/cloudy-cloud'), 'mcp-server'];
  for (const dir of (env.PATH || '').split(delimiter).filter((d) => d.startsWith('/') && !d.includes('/node_modules/'))) {
    const file = join(dir, 'cloudycloud');
    try { accessSync(file, constants.X_OK); if (!realpathSync(file).includes('/_npx/')) return [file, 'mcp-server']; } catch { /* not here */ }
  }
  // Never npx here: Claude Code starts the server inside a repository, whose .npmrc could then choose what npx downloads and runs.
  throw new Error('The cloudycloud command is not installed, and Claude Code needs it to start cloud agents.\nNext step: run npm install -g cloudycloud, then run: cloudycloud on');
}

// False for a command that is gone (a removed checkout, an uninstalled package) or sits in npx's temporary cache.
function works(entry, env) {
  const command = String(entry.command);
  if (command.includes('/_npx/')) return false;
  const files = isAbsolute(command) ? [command] : (entry.env?.PATH || env.PATH || '').split(delimiter).filter(Boolean).map((d) => join(d, command));
  return files.some((f) => { try { accessSync(f, constants.X_OK); return true; } catch { return false; } });
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  let file = path, mode = 0o600;
  try { file = realpathSync(path); mode = statSync(file).mode & 0o777; } catch { /* a new file */ }
  const temp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: 'wx' }); renameSync(temp, file); } catch (e) { rmSync(temp, { force: true }); throw e; }
}

// The settings and their allow list, or an error that says how to fix the file. A linked settings file stays a link.
function readSettings(env) {
  const file = settingsFile(env);
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    try { realpathSync(file); } catch { throw new Error(`${file} is a link to a file that does not exist, so it was not changed.\nNext step: restore the linked file or remove the link, then run this command again.`); }
  }
  const settings = readObject(file), allow = settings.permissions?.allow ?? [];
  if (!Array.isArray(allow)) throw new Error(`permissions.allow in ${file} is not a list, so it was not changed.\nNext step: fix that file, then run this command again.`);
  return { settings, allow };
}
function writeAllow(env, settings, allow) {
  settings.permissions = { ...settings.permissions, allow };
  writeJson(settingsFile(env), settings);
}

function claude(args, env) {
  const r = spawnSync('claude', args, { env, encoding: 'utf8', cwd: home(env), timeout: 60_000 });
  if (r.error?.code === 'ENOENT') throw new Error('Claude Code (the claude command) was not found.\nNext step: install it from https://code.claude.com, then run: cloudycloud on');
  if (r.error || r.status !== 0) throw new Error(`claude ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().split('\n')[0]}\nNext step: run claude mcp list to see your servers, then run this command again.`);
}

export function turnOn(root, env) {
  const entry = registered(env);
  if (entry && !isOurs(entry)) throw new Error(`Claude Code already has a different MCP server named "${NAME}", so nothing was changed.\nNext step: rename or remove it (claude mcp remove ${NAME} -s user), then run: cloudycloud on`);
  if (entry && pinned(entry)) throw new Error(`The "${NAME}" MCP server in Claude Code always uses one repository (--repo), so it cannot serve every session. Nothing was changed.\nNext step: run claude mcp remove ${NAME} -s user, then run: cloudycloud on`);
  const { settings, allow } = readSettings(env); // can refuse a broken file before anything changes
  const record = { registered: false, allow: [], ...readObject(recordFile(env)) };
  const add = !entry || !works(entry, env); // a working entry the user wrote by hand is kept
  if (add) {
    if (entry && Object.keys(entry.env ?? {}).length) throw new Error(`The "${NAME}" MCP server in Claude Code has its own environment variables, but its command no longer works (${entry.command}), so nothing was changed.\nNext step: save those variables, run claude mcp remove ${NAME} -s user, then run: cloudycloud on`);
    const start = serverCommand(root, env); // can refuse, so it comes before the old entry is removed
    if (entry) claude(['mcp', 'remove', NAME, '-s', 'user'], env);
    claude(['mcp', 'add', '--scope', 'user', NAME, '--', ...start], env);
    const { command, args } = registered(env) ?? {};
    record.registered = { command, args };
    writeJson(recordFile(env), record);
  }
  // Permission comes last, so a failed registration leaves none behind.
  const missing = ALLOWED.filter((t) => !allow.includes(t));
  if (missing.length) {
    record.allow = [...new Set([...record.allow, ...missing])];
    writeJson(recordFile(env), record);
    writeAllow(env, settings, [...allow, ...missing]);
  }
  return add || missing.length > 0;
}

export function turnOff(env) {
  const entry = registered(env);
  if (entry && !isOurs(entry)) throw new Error(`The MCP server named "${NAME}" in Claude Code is not Cloudy Cloud's, so nothing was changed.`);
  const { settings, allow } = readSettings(env);
  const record = { registered: false, allow: [], ...readObject(recordFile(env)) };
  const kept = allow.filter((t) => !record.allow.includes(t));
  if (kept.length < allow.length) writeAllow(env, settings, kept);
  // The user may have put their own entry in place of ours since.
  const added = entry && !Object.keys(entry.env ?? {}).length && JSON.stringify({ command: entry.command, args: entry.args }) === JSON.stringify(record.registered);
  if (added) claude(['mcp', 'remove', NAME, '-s', 'user'], env);
  rmSync(recordFile(env), { force: true });
  if (entry && !added) throw new Error(`The "${NAME}" MCP server in Claude Code was not added by cloudycloud on, so it was kept.\nNext step: to remove it too, run: claude mcp remove ${NAME} -s user`);
  return Boolean(entry);
}

export function main(argv, { env = process.env, root = join(dirname(fileURLToPath(import.meta.url)), '..'), out = console.log, err = console.error } = {}) {
  const [cmd, ...rest] = argv;
  if (env.CLAUDE_CONFIG_DIR) env = { ...env, CLAUDE_CONFIG_DIR: resolve(env.CLAUDE_CONFIG_DIR) }; // claude runs from the home folder below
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
