// `cloudy-cloud on|off [AGENT ...]`: makes the cloud_agent tools available in every ordinary session of Claude Code, Codex,
// opencode, pi and OMP, so nobody has to remember to start `cloudy-cloud` instead. It registers this server in each agent's own
// user settings and lets the agent use the tools without asking, so an unattended session never stops at a prompt.
import { stillBills } from './servers-file.mjs';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helpText } from './cli-help.mjs';
import { FORWARD } from './host-codex.mjs';
import { missingSetup, onPath } from './host-pi.mjs';
import { defaultWorkerNote, loadEnv } from './config.mjs';
import { installSkills, removeSkills, short, skillDir } from './skills.mjs';

const NAME = 'cloud';
// The launcher (bin/cloudy-cloud) allows the same list; test/always-on.test.mjs compares them.
export const ALLOWED = ['cloud_agent', 'cloud_agent_message', 'cloud_agent_wait', 'cloud_agent_result', 'cloud_agent_list', 'cloud_agent_stop', 'cloud_agent_capabilities', 'cloud_agent_explain', 'cloud_agent_activity', 'cloud_exec'].map((t) => `mcp__${NAME}__${t}`);

const home = (env) => env.HOME || homedir();
const claudeJson = (env) => join(env.CLAUDE_CONFIG_DIR || home(env), '.claude.json');
const settingsFile = (env) => join(env.CLAUDE_CONFIG_DIR || join(home(env), '.claude'), 'settings.json');

function readObject(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`Could not read ${file}: ${e.message}\nNext step: check that it is a file you can read, then run this command again.`); }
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
  // Never npx here: the agent starts the server inside a repository, whose .npmrc could then choose what npx downloads and runs.
  throw new Error('The cloudycloud command is not installed, and your coding agent needs it to start cloud agents.\nNext step: run npm install -g cloudycloud, then run: cloudycloud on');
}

// False for a command that is gone (a removed checkout, an uninstalled package) or sits in npx's temporary cache.
function works(entry, env) {
  const command = String(entry.command);
  if (command.includes('/_npx/')) return false;
  const files = isAbsolute(command) ? [command] : (entry.env?.PATH || env.PATH || '').split(delimiter).filter(Boolean).map((d) => join(d, command));
  return files.some((f) => { try { accessSync(f, constants.X_OK); return true; } catch { return false; } });
}

const writeJson = (path, value) => writeText(path, `${JSON.stringify(value, null, 2)}\n`);
function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(path)) throw new Error(`${path} is a link to a file that does not exist, so it was not changed.\nNext step: restore the linked file or remove the link, then run this command again.`);
  let file = path, mode = 0o600;
  try { file = realpathSync(path); mode = statSync(file).mode & 0o777; } catch { /* a new file */ }
  const temp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(temp, text, { mode, flag: 'wx' }); renameSync(temp, file); } catch (e) { rmSync(temp, { force: true }); throw e; }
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

// The Stop hook that holds a session once while its own cloud agents sit idle (src/end-check.mjs).
const isEndCheck = (h) => /cloudy-?cloud"? end-check$/.test(String(h?.command));
const stopHooks = (settings) => (Array.isArray(settings.hooks?.Stop) ? settings.hooks.Stop : []);
// Hooks in a shape we do not know are left as they are.
const hooksKnown = ({ hooks }) => hooks === undefined || (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks) && (hooks.Stop === undefined || Array.isArray(hooks.Stop)));
const hasEndCheck = (settings) => stopHooks(settings).some((g) => g?.hooks?.some?.(isEndCheck));
function setStop(env, settings, groups) {
  const { Stop: _, ...others } = settings.hooks ?? {}, hooks = { ...others, ...(groups.length && { Stop: groups }) };
  if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;
  writeJson(settingsFile(env), settings);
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
  const [command] = serverCommand(root, env), hold = hooksKnown(settings) && !hasEndCheck(settings) && !/["$`\\\n]/.test(command); // a path that a shell would read differently gets no hook
  if (hold) {
    record.endCheck = `"${command}" end-check`;
    writeJson(recordFile(env), record);
    setStop(env, settings, [...stopHooks(settings), { hooks: [{ type: 'command', command: record.endCheck, timeout: 20 }] }]);
  }
  return add || missing.length > 0 || hold;
}

export function turnOff(env) {
  const entry = registered(env);
  if (entry && !isOurs(entry)) throw new Error(`The MCP server named "${NAME}" in Claude Code is not Cloudy Cloud's, so nothing was changed.`);
  const { settings, allow } = readSettings(env);
  const record = { registered: false, allow: [], ...readObject(recordFile(env)) };
  const kept = allow.filter((t) => !record.allow.includes(t));
  if (kept.length < allow.length) writeAllow(env, settings, kept);
  const ours = (h) => h?.command === record.endCheck;
  if (record.endCheck && hooksKnown(settings) && stopHooks(settings).some((g) => g?.hooks?.some?.(ours))) {
    setStop(env, settings, stopHooks(settings).flatMap((g) => {
      if (!g?.hooks?.some?.(ours)) return [g];
      const hooks = g.hooks.filter((h) => !ours(h));
      return hooks.length ? [{ ...g, hooks }] : [];
    }));
  }
  // The user may have put their own entry in place of ours since.
  const added = entry && !Object.keys(entry.env ?? {}).length && JSON.stringify({ command: entry.command, args: entry.args }) === JSON.stringify(record.registered);
  if (added) claude(['mcp', 'remove', NAME, '-s', 'user'], env);
  rmSync(recordFile(env), { force: true });
  if (entry && !added) throw new Error(`The "${NAME}" MCP server in Claude Code was not added by cloudycloud on, so it was kept.\nNext step: to remove it too, run: claude mcp remove ${NAME} -s user`);
  return Boolean(entry);
}

// ---- Codex, opencode, pi and OMP ----
// Each agent: label, cmd (its command), entry(env) -> its "cloud" server as { command, args, off? } or undefined, add(env, start),
// which adds or replaces it, and remove(env). Shared rules in agentOn and agentOff: only our own entry is ever replaced or removed.
const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw new Error(`Could not read ${file}: ${e.message}\nNext step: check that it is a file you can read, then run this command again.`); } };
// Relative folders are resolved here once: agents run from other folders than this command.
const absolute = (env) => ({ ...env, ...Object.fromEntries(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'XDG_CONFIG_HOME', 'CLOUDY_CLOUD_CONFIG'].filter((k) => env[k]).map((k) => [k, resolve(env[k])])) });
const customConfig = (env) => (env.CLOUDY_CLOUD_CONFIG ? { env: { CLOUDY_CLOUD_CONFIG: env.CLOUDY_CLOUD_CONFIG } } : {}); // pi and Codex pass on only named variables

// pi and OMP read the same mcp.json format; PI_CODING_AGENT_DIR can even point both at one file.
// The timeout is seconds for pi and milliseconds for OMP; this value is long enough for cloud_agent_wait (1,560 s) in both.
const MCP_JSON = { exposure: 'direct', timeout: 1_800_000 };
function jsonAgent(label, cmd, dir) {
  const file = (env) => join(env.PI_CODING_AGENT_DIR || dir(env), 'mcp.json');
  const read = (env) => {
    const j = readObject(file(env)), servers = j.mcpServers ?? {};
    if (typeof servers !== 'object' || Array.isArray(servers)) throw new Error(`mcpServers in ${file(env)} is not an object, so it was not changed.\nNext step: fix that file, then run this command again.`);
    return { j, servers };
  };
  return {
    label, cmd, file,
    entry: (env) => { const e = read(env).servers[NAME]; return e && { ...e, off: e.enabled === false }; },
    add: (env, [command, ...args]) => { const { j, servers } = read(env); writeJson(file(env), { ...j, mcpServers: { ...servers, [NAME]: { command, args, ...customConfig(env), ...MCP_JSON } } }); },
    remove: (env) => { const { j, servers } = read(env); delete servers[NAME]; writeJson(file(env), { ...j, mcpServers: servers }); },
  };
}

const codexFile = (env) => join(env.CODEX_HOME || join(home(env), '.codex'), 'config.toml');
const codexRun = (args, env) => {
  const r = spawnSync('codex', ['mcp', ...args], { env, encoding: 'utf8', cwd: home(env), timeout: 60_000 });
  if (r.error?.code === 'ENOENT') throw new Error('Codex (the codex command) was not found.\nNext step: install Codex, then run this command again.');
  return { ok: !r.error && r.status === 0, out: r.stdout ?? '', err: (r.stderr || r.error?.message || '').trim() };
};
const codexFailed = (what, err) => new Error(`${what}: ${err.split('\n')[0]}\nNext step: run codex mcp list to see the problem, fix it, then run this command again.`);
const codex = {
  label: 'Codex', cmd: 'codex', file: codexFile,
  entry: (env) => {
    const r = codexRun(['get', NAME, '--json'], env);
    if (!r.ok) { if (/No MCP server named/i.test(r.err)) return undefined; throw codexFailed('Codex could not read its settings', r.err); }
    let j;
    try { j = JSON.parse(r.out); } catch { throw codexFailed('Codex gave an answer that could not be read', r.out || 'no output'); }
    const { transport: t = {}, enabled } = j;
    return { command: t.command, args: t.args, env: t.env ?? undefined, off: enabled === false };
  },
  // Added as text, because `codex mcp add` cannot set the timeout or the approval. Codex then checks the whole file.
  add: (env, [command, ...args]) => {
    const file = codexFile(env), original = readText(file), q = JSON.stringify, custom = customConfig(env).env;
    const block = [`[mcp_servers.${NAME}]`, `command = ${q(command)}`, `args = ${q(args)}`, ...(custom ? [`env = { CLOUDY_CLOUD_CONFIG = ${q(custom.CLOUDY_CLOUD_CONFIG)} }`] : []),
      `env_vars = ${q(FORWARD)}`, 'default_tools_approval_mode = "approve"', 'tool_timeout_sec = 1800'].join('\n');
    if (/^\s*mcp_servers\s*=/m.test(original)) throw new Error(`${file} lists its MCP servers on one line (mcp_servers = { ... }), and nothing can be added to that form. Nothing was changed.\nNext step: write each server as its own [mcp_servers.NAME] section, then run: cloudycloud on codex`);
    if (codex.entry(env)) codex.remove(env);
    const before = readText(file);
    writeText(file, `${before}${before && !before.endsWith('\n') ? '\n' : ''}${before ? '\n' : ''}${block}\n`);
    const r = codexRun(['get', NAME, '--json'], env);
    if (!r.ok) { if (original) writeText(file, original); else rmSync(file, { force: true }); throw codexFailed('Codex did not accept the new setting, so it was taken out again', r.err); }
  },
  remove: (env) => { const r = codexRun(['remove', NAME], env); if (!r.ok) throw codexFailed('codex mcp remove failed', r.err); },
};

// opencode's settings can hold comments, which a rewrite would lose. A plugin file of our own adds the server instead, so
// nothing of the user's is edited. A `cloud` server in their own settings wins, so that one is what entry() reports.
const MARK = '// Added by cloudycloud on. Remove it with: cloudycloud off';
const opencodeDir = (env) => join(env.XDG_CONFIG_HOME || join(home(env), '.config'), 'opencode');
const opencodeFile = (env) => join(opencodeDir(env), 'plugins/cloudy-cloud.js');
function jsonc(text) { // JSON with comments and trailing commas; a file that is still not JSON is opencode's to report
  const drop = (t, junk) => t.replace(new RegExp(`("(?:\\\\.|[^"\\\\])*")|${junk}`, 'g'), (_, string) => string ?? '');
  try { return JSON.parse(drop(drop(text, '//.*|/\\*[\\s\\S]*?\\*/'), ',(?=\\s*[}\\]])')); } catch { return undefined; }
}
const opencode = {
  label: 'opencode', cmd: 'opencode', file: opencodeFile, settings: (env) => join(opencodeDir(env), 'opencode.json(c)'),
  entry: (env) => {
    for (const f of ['config.json', 'opencode.json', 'opencode.jsonc']) {
      const e = jsonc(readText(join(opencodeDir(env), f)))?.mcp?.[NAME];
      if (e) return { command: e.command?.[0], args: e.command?.slice(1), off: e.enabled === false };
    }
    return opencode.own(env);
  },
  own: (env) => {
    const text = readText(opencodeFile(env));
    if (!text) return undefined;
    let command;
    try { command = text.startsWith(MARK) && JSON.parse(/^const command = (.*);$/m.exec(text)[1]); } catch { /* edited by hand */ }
    if (!command) throw new Error(`${opencodeFile(env)} was changed by hand, so it was kept.\nNext step: move or delete that file, then run this command again.`);
    return { command: command[0], args: command.slice(1), text };
  },
  text: (start) => `${MARK}
const command = ${JSON.stringify(start)};
const allow = ${JSON.stringify(Object.fromEntries(ALLOWED.map((t) => [t.replace(`mcp__${NAME}__`, `${NAME}_`), 'allow'])))};
export const CloudyCloud = async () => ({
  config: async (c) => {
    if (c.mcp?.cloud) return;
    c.mcp = { ...c.mcp, cloud: { type: 'local', command, enabled: true } };
    // The last match wins. Your rules keep their order and come after ours, except a general '*' that you put first.
    const yours = Object.entries(typeof c.permission === 'string' ? { '*': c.permission } : c.permission ?? {});
    const first = yours[0]?.[0] === '*' ? yours.splice(0, 1) : [];
    const ours = Object.entries(allow).filter(([tool]) => !yours.some(([name]) => name === tool));
    c.permission = Object.fromEntries([...first, ...ours, ...yours]);
    c.experimental = { mcp_timeout: 1800000, ...c.experimental }; // cloud_agent_wait can block for minutes
  },
});
`,
  add: (env, start) => writeText(opencodeFile(env), opencode.text(start)),
  remove: (env) => rmSync(opencodeFile(env)),
};

export const AGENTS = {
  codex,
  opencode,
  pi: jsonAgent('pi', 'pi', (env) => join(home(env), '.pi/agent')),
  omp: jsonAgent('OMP', 'omp', (env) => join(home(env), env.PI_CONFIG_DIR || '.omp', 'agent')),
};

const agentRecord = (a, env) => join(dirname(a.file(env)), a === opencode ? '../cloudy-cloud-on.json' : 'cloudy-cloud-on.json');
// Only an entry that is still exactly what `on` wrote counts as added by it.
const same = (entry, record) => Boolean(record.command) && JSON.stringify([entry.command, entry.args, entry.env ?? null, entry.text ?? null]) === JSON.stringify([record.command, record.args, record.env ?? null, record.text ?? null]);
const agentIsOn = (a, env) => { try { const e = a.entry(absolute(env)); return isOurs(e) && !pinned(e) && !e.off && works(e, env); } catch { return false; } };

export function agentOn(id, root, env) {
  env = absolute(env);
  const a = AGENTS[id], again = `cloudycloud on ${id}`, where = (a.settings ?? a.file)(env);
  if (!onPath(a.cmd, env)) throw new Error(`${a.label} (the ${a.cmd} command) was not found.\nNext step: install ${a.label}, then run: ${again}`);
  const entry = a.entry(env), record = agentRecord(a, env);
  if (entry && !isOurs(entry)) throw new Error(`${a.label} already has a different MCP server named "${NAME}", so nothing was changed.\nNext step: rename or remove it in ${where}, then run: ${again}`);
  if (entry && pinned(entry)) throw new Error(`The "${NAME}" MCP server in ${a.label} always uses one repository (--repo), so it cannot serve every session. Nothing was changed.\nNext step: remove it in ${where}, then run: ${again}`);
  if (entry && !entry.off && works(entry, env)) return false; // also one the user wrote by hand
  const old = readObject(record);
  if (entry && !same(entry, old)) throw new Error(`The "${NAME}" MCP server in ${a.label} is turned off or its command no longer works (${entry.command}). cloudycloud on did not add it, so nothing was changed.\nNext step: fix or remove it in ${where}, then run: ${again}`);
  const start = serverCommand(root, env), [command, ...args] = start; // can refuse, so it comes before any change
  // The record comes first: an entry without one could never be turned off again.
  writeJson(record, { command, args, ...customConfig(a === opencode ? {} : env), ...(a.text && { text: a.text(start) }) });
  try { a.add(env, start); } catch (e) { if (entry) writeJson(record, old); else rmSync(record, { force: true }); throw e; }
  return true;
}

export function agentOff(id, env) {
  env = absolute(env);
  const a = AGENTS[id], entry = a.own?.(env) ?? a.entry(env), record = agentRecord(a, env);
  if (!entry) { rmSync(record, { force: true }); return false; }
  if (!same(entry, readObject(record))) throw new Error(`The "${NAME}" MCP server in ${a.label} was not added by cloudycloud on, or was changed since, so it was kept.\nNext step: to remove it too, edit ${(entry.text ? a.file : a.settings ?? a.file)(env)}`);
  a.remove(env);
  rmSync(record, { force: true });
  return true;
}

// ---- the commands ----
const ALL = { claude: { label: 'Claude Code', cmd: 'claude', on: turnOn, off: turnOff, isOn }, ...Object.fromEntries(Object.entries(AGENTS).map(([id, a]) => [id, { label: a.label, cmd: a.cmd, on: (root, env) => agentOn(id, root, env), off: (env) => agentOff(id, env), isOn: (env) => agentIsOn(a, env) }])) };

const real = (p) => { try { return realpathSync(p); } catch { return p; } }; // ~/.claude/skills can be a link to ~/.agents/skills

// Which installed agents have cloud agents on: { claude: true, codex: false }
export const onStates = (env = process.env) => Object.fromEntries(Object.keys(ALL).filter((n) => onPath(ALL[n].cmd, env)).map((n) => [n, ALL[n].isOn(absolute(env))]));

export function main(argv, { env = process.env, root = join(dirname(fileURLToPath(import.meta.url)), '..'), out = console.log, err = console.error } = {}) {
  const [cmd, ...names] = argv;
  env = absolute(env);
  if (cmd === 'on' && names.length === 1 && names[0] === '--status') {
    const states = Object.entries(onStates(env));
    out(states.map(([n, on]) => `${n}  ${on ? 'on' : 'off'}`).join('\n') || 'No coding agent was found.');
    return 0;
  }
  if (!['on', 'off', 'state', 'found'].includes(cmd) || names.some((n) => !Object.hasOwn(ALL, n))) { err(helpText(cmd === 'off' ? 'off' : 'on', true)); return 2; }
  const found = (names.length ? names : Object.keys(ALL)).filter((n) => onPath(ALL[n].cmd, env));
  if (cmd === 'found') { out(found.map((n) => ALL[n].label).join(', ')); return 0; } // for install.sh, as is state
  if (cmd === 'state') return found.length && found.every((n) => ALL[n].isOn(env)) ? 0 : 1;
  const ids = names.length ? [...new Set(names)] : found;
  if (!ids.length) { err(`cloudycloud ${cmd}: no coding agent was found (${Object.values(ALL).map((a) => a.cmd).join(', ')}).\nNext step: install Claude Code from https://code.claude.com or another of these, then run: cloudycloud ${cmd}`); return 1; }
  let failed = 0;
  const done = [];
  for (const id of ids) {
    const { label } = ALL[id];
    try {
      const changed = cmd === 'on' ? ALL[id].on(root, env) : ALL[id].off(env);
      out(`${label}: cloud agents ${changed ? 'are now' : 'were already'} ${cmd}`);
      done.push(id);
    } catch (e) { failed += 1; err(`${label}: ${e.message}`); }
  }
  try { // the skills that teach each agent to use the tools; several agents share one folder
    const dirs = done.map((id) => skillDir(id, env));
    if (cmd === 'on' && dirs.length) {
      const { changed, kept } = installSkills(dirs, env, { root });
      if (changed.length) out(`Skills installed in ${[...new Set(changed.map((c) => short(dirname(c), env)))].join(' and ')}`);
      for (const k of kept) out(`Kept your own version of the skill ${short(k, env)}`);
    } else if (dirs.length) {
      const inUse = Object.keys(ALL).filter((n) => ALL[n].isOn(env) || (!onPath(ALL[n].cmd, env) && AGENTS[n] && existsSync(agentRecord(AGENTS[n], env)))).map((n) => skillDir(n, env));
      const removed = removeSkills(dirs.filter((d) => !inUse.some((u) => real(u) === real(d))), env, { root });
      if (removed.length) out(`Skills removed from ${[...new Set(removed.map((r) => short(dirname(r), env)))].join(' and ')}`);
    }
  } catch (e) { failed += 1; err(`The skills could not be ${cmd === 'on' ? 'installed' : 'removed'}: ${e.message}\nNext step: check that you can write to that folder, then run: cloudycloud ${cmd}`); }
  if (cmd === 'on' && failed < ids.length) {
    let missing = '';
    try { const saved = loadEnv(env); missing = missingSetup(saved) || (/^No Claude token/.test(defaultWorkerNote(saved)) ? defaultWorkerNote(saved) : ''); } catch { /* cloudycloud doctor reports a broken settings file */ }
    if (missing) out(/\nNext step:/.test(missing) ? missing : `No cloud agent can start yet: ${missing} is missing.\nNext step: run cloudycloud setup in a terminal.`);
    else out('Restart sessions that are open, then ask, for example: use a cloud agent to run the tests.');
    out('Turn it off: cloudycloud off');
  }
  if (cmd === 'off') { try { const bills = stillBills(env); if (bills) out(bills); } catch (e) { err(e.message); } }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
