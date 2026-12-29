import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { ALLOWED, isOurs, main, serverCommand } from '../src/always-on.mjs';
import { INSTRUCTIONS, tools } from '../src/mcp.mjs';

const root = resolve('.');
// A home folder with a stub `claude` that logs its arguments and edits ~/.claude.json like the real `mcp add|remove`.
function rig({ config, settings } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cc-on-')), bin = join(home, 'bin');
  mkdirSync(bin); mkdirSync(join(home, '.claude'));
  const json = join(home, '.claude.json'), file = join(home, '.claude/settings.json');
  if (config) writeFileSync(json, JSON.stringify(config));
  if (settings !== undefined) writeFileSync(file, settings, { mode: 0o644 });
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), f = ${JSON.stringify(json)};
fs.appendFileSync(${JSON.stringify(join(home, 'calls'))}, a.join(' ') + '\\n');
const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : {}; j.mcpServers ??= {};
if (a[1] === 'add') { const c = a.slice(a.indexOf('--') + 1); j.mcpServers[a[a.indexOf('--') - 1]] = { command: c[0], args: c.slice(1) }; } else delete j.mcpServers[a[2]];
fs.writeFileSync(f, JSON.stringify(j));
`);
  chmodSync(join(bin, 'claude'), 0o755);
  const env = { HOME: home, PATH: bin }, out = [], err = [];
  const run = (...argv) => main(argv, { env, root, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { home, env, file, run, out, err, calls: () => (existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8').trim().split('\n') : []), read: () => JSON.parse(readFileSync(file, 'utf8')), servers: () => JSON.parse(readFileSync(json, 'utf8')).mcpServers };
}

test('on registers the server and allows its tools; again changes nothing; off restores the settings', () => {
  const before = { model: 'x', permissions: { allow: ['Bash(ls:*)'], deny: ['WebFetch'] } };
  const g = rig({ settings: JSON.stringify(before) });
  assert.equal(g.run('state'), 1);
  assert.equal(g.run('on'), 0, g.err.join('\n'));
  assert.equal(g.run('state'), 0);
  assert.deepEqual(g.servers().cloud, { command: join(root, 'bin/cloudy-cloud'), args: ['mcp-server'] });
  const own = { hooks: [{ type: 'command', command: `"${join(root, 'bin/cloudy-cloud')}" end-check`, timeout: 20 }] };
  assert.deepEqual(g.read(), { model: 'x', permissions: { allow: ['Bash(ls:*)', ...ALLOWED], deny: ['WebFetch'] }, hooks: { Stop: [own] } });
  assert.equal(statSync(g.file).mode & 0o777, 0o644);
  assert.equal(g.run('on'), 0);
  assert.equal(g.calls().length, 1);
  assert.equal(g.run('off'), 0);
  assert.equal(g.run('state'), 1);
  assert.deepEqual(g.read(), before);
});

test('the end check is added beside your own Stop hooks, and off removes only ours', () => {
  const before = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [] }] }, permissions: { allow: [] } };
  const g = rig({ settings: JSON.stringify(before) });
  assert.equal(g.run('on'), 0, g.err.join('\n'));
  assert.deepEqual(g.read().hooks.Stop.map((s) => s.hooks[0].command.split(' ').at(-1)), ['done', 'end-check']);
  assert.equal(g.run('on'), 0);
  assert.equal(g.read().hooks.Stop.length, 2);
  assert.equal(g.run('off'), 0);
  assert.deepEqual(g.read(), before);
});

test('Stop hooks in an unknown shape are left as they are', () => {
  const before = { hooks: { Stop: { command: 'say done' } }, permissions: { allow: [] } };
  const g = rig({ settings: JSON.stringify(before) });
  assert.equal(g.run('on'), 0, g.err.join('\n'));
  assert.deepEqual(g.read().hooks, before.hooks);
  assert.equal(g.run('off'), 0);
  assert.deepEqual(g.read(), before);
});

test('a settings file that is not valid JSON is left alone and nothing is registered', () => {
  const g = rig({ settings: '{ "model": ' });
  assert.equal(g.run('on'), 1);
  assert.match(g.err.join(''), /not valid JSON[\s\S]*Next step:/);
  assert.equal(readFileSync(g.file, 'utf8'), '{ "model": ');
  assert.deepEqual(g.calls(), []);
});

test("another MCP server named cloud is never replaced or removed", () => {
  const g = rig({ config: { mcpServers: { cloud: { command: 'other-tool', args: ['serve'] } } } });
  for (const cmd of ['on', 'off']) assert.equal(g.run(cmd), 1);
  assert.match(g.err.join(''), /different MCP server[\s\S]*Next step:/);
  assert.deepEqual(g.calls(), []);
  assert.ok(!existsSync(g.file));
});

test('a working entry added by hand is kept; one whose command is gone is replaced', () => {
  const mine = { command: 'cloudycloud', args: ['mcp-server'], env: { A: '1' } };
  const g = rig({ config: { mcpServers: { cloud: mine } }, settings: JSON.stringify({ permissions: { allow: [ALLOWED[0]] } }) });
  writeFileSync(join(g.home, 'bin/cloudycloud'), '#!/bin/sh\n'); chmodSync(join(g.home, 'bin/cloudycloud'), 0o755);
  assert.equal(g.run('state'), 1); // permissions are missing
  assert.equal(g.run('on'), 0);
  assert.equal(g.run('state'), 0);
  assert.deepEqual(g.calls(), []);
  assert.deepEqual(g.read().permissions.allow, ALLOWED);
  assert.equal(g.run('off'), 1); // says the entry was there before
  assert.match(g.err.join(''), /so it was kept[\s\S]*Next step: .*claude mcp remove cloud/);
  assert.deepEqual(g.servers().cloud, mine);
  assert.deepEqual(g.read().permissions.allow, [ALLOWED[0]]);
  const gone = rig({ config: { mcpServers: { cloud: { command: '/gone/bin/cloudycloud', args: ['mcp-server'] } } } });
  assert.equal(gone.run('state'), 1);
  assert.equal(gone.run('on'), 0);
  assert.equal(gone.servers().cloud.command, join(root, 'bin/cloudy-cloud'));
});

test('a linked settings file stays a link', () => {
  const g = rig();
  const real = join(g.home, 'dotfiles.json'); writeFileSync(real, '{}'); symlinkSync(real, g.file);
  assert.equal(g.run('on'), 0);
  assert.ok(lstatSync(g.file).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(real, 'utf8')).permissions.allow, ALLOWED);
  const d = rig(); symlinkSync(join(d.home, 'missing.json'), d.file);
  assert.equal(d.run('on'), 1);
  assert.ok(lstatSync(d.file).isSymbolicLink());
  assert.deepEqual(d.calls(), []);
});

test('without Claude Code, on says how to install it', () => {
  const g = rig(); g.env.PATH = '/nonexistent';
  assert.equal(g.run('on'), 1);
  assert.match(g.err.join(''), /Next step: install Claude Code/);
  assert.ok(!existsSync(g.file)); // a failed registration leaves no permission behind
});

test("from npx's temporary cache only the installed command is registered", () => {
  const g = rig(), cache = '/x/_npx/ab/node_modules/cloudycloud';
  assert.throws(() => serverCommand(cache, g.env), /Next step: run npm install -g cloudycloud/); // never npx: a repository's .npmrc could redirect it
  const file = join(g.home, 'bin/cloudycloud'); writeFileSync(file, '#!/bin/sh\n'); chmodSync(file, 0o755);
  assert.deepEqual(serverCommand(cache, g.env), [file, 'mcp-server']);
  assert.ok(isOurs({ command: 'npx', args: ['-y', 'cloudycloud', 'mcp-server'] }));
  assert.ok(!isOurs({ command: 'cloud', args: ['mcp-server'] }));
  assert.ok(!isOurs({ command: 'npx', args: ['-y', '@acme/cloudycloud', 'mcp-server'] }));
});

test('the launcher allows the same tools, every one exists, and the instructions fit the client limit', () => {
  const line = readFileSync('bin/cloudy-cloud', 'utf8').split('\n').find((l) => l.startsWith('settings='));
  assert.deepEqual(line.match(/mcp__cloud__\w+/g), ALLOWED);
  const names = tools.map((t) => `mcp__cloud__${t.name}`);
  for (const t of ALLOWED) assert.ok(names.includes(t), t);
  assert.ok(INSTRUCTIONS.length <= 2048, String(INSTRUCTIONS.length));
});

test('a broken entry with its own variables is never replaced, and a relative CLAUDE_CONFIG_DIR names one profile', () => {
  const entry = { command: '/gone/bin/cloudycloud', args: ['mcp-server'], env: { A: '1' } };
  const g = rig({ config: { mcpServers: { cloud: entry } } });
  assert.equal(g.run('on'), 1);
  assert.match(g.err.join(''), /own environment variables[\s\S]*Next step:/);
  assert.deepEqual(g.servers().cloud, entry);
  const p = rig(); p.env.CLAUDE_CONFIG_DIR = relative(process.cwd(), join(p.home, 'profile'));
  writeFileSync(join(p.home, 'bin/claude'), `#!/bin/sh\nprintf %s "$CLAUDE_CONFIG_DIR" > "${p.home}/seen"\n`);
  assert.equal(p.run('on'), 0, p.err.join('\n'));
  assert.equal(readFileSync(join(p.home, 'seen'), 'utf8'), join(p.home, 'profile'));
  assert.ok(existsSync(join(p.home, 'profile/settings.json')));
});

test('off keeps an entry the user put in place of ours', () => {
  const g = rig(); assert.equal(g.run('on'), 0);
  const mine = { command: join(root, 'bin/cloudy-cloud'), args: ['mcp-server'], env: { A: '1' } };
  writeFileSync(join(g.home, '.claude.json'), JSON.stringify({ mcpServers: { cloud: mine } }));
  assert.equal(g.run('off'), 1);
  assert.deepEqual(g.servers().cloud, mine);
  assert.deepEqual(g.read().permissions.allow, []);
});

test('an entry tied to one repository is not used for every session', () => {
  const entry = { command: join(root, 'bin/cloudy-cloud'), args: ['mcp-server', '--repo', '/x'] };
  const g = rig({ config: { mcpServers: { cloud: entry } } });
  assert.equal(g.run('state'), 1);
  assert.equal(g.run('on'), 1);
  assert.match(g.err.join(''), /always uses one repository[\s\S]*Next step:/);
  assert.deepEqual(g.servers().cloud, entry);
  assert.ok(!existsSync(g.file));
});

// ---- Codex, opencode, pi and OMP ----
// A home folder with stub commands. The stub codex reads and removes [mcp_servers.cloud] and
// refuses a file that says `broken`, or one with both `picky` and the cloud block.
function agentRig({ cmds = ['codex', 'opencode', 'pi', 'omp'], env: extra = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cc-agents-')), bin = join(home, 'bin');
  mkdirSync(bin);
  for (const c of cmds) {
    writeFileSync(join(bin, c), c !== 'codex' ? '#!/bin/sh\n' : `#!${process.execPath}
const fs = require('fs'), f = require('path').join(process.env.CODEX_HOME || ${JSON.stringify(join(home, '.codex'))}, 'config.toml'), t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
if (/^broken/m.test(t) || (/^picky/m.test(t) && t.includes('[mcp_servers.cloud]'))) { console.error('Error: failed to load configuration'); process.exit(1); }
const m = /\\n?\\[mcp_servers\\.cloud\\]\\n((?:[^\\[\\n].*\\n)*)/.exec(t);
if (!m) { console.error("Error: No MCP server named 'cloud' found."); process.exit(1); }
if (process.argv[3] === 'remove') fs.writeFileSync(f, t.replace(m[0], ''));
else { const v = (k) => { const x = new RegExp('^' + k + ' = (.*)$', 'm').exec(m[1]); return x && JSON.parse(x[1]); }; console.log(JSON.stringify({ enabled: v('enabled') ?? true, transport: { command: v('command'), args: v('args'), env: m[1].includes('CLOUDY_CLOUD_CONFIG = ') ? { CLOUDY_CLOUD_CONFIG: JSON.parse(/CLOUDY_CLOUD_CONFIG = (".*?")/.exec(m[1])[1]) } : null } })); }
`);
    chmodSync(join(bin, c), 0o755);
  }
  const env = { HOME: home, PATH: bin, ...extra }, out = [], err = [];
  const run = (...argv) => main(argv, { env, root, out: (s) => out.push(s), err: (s) => err.push(s) });
  const put = (file, text) => { mkdirSync(join(home, file, '..'), { recursive: true }); writeFileSync(join(home, file), text); };
  return { home, env, run, out, err, put, get: (file) => readFileSync(join(home, file), 'utf8'), has: (file) => existsSync(join(home, file)) };
}
const START = { command: join(root, 'bin/cloudy-cloud'), args: ['mcp-server'] };
const FILES = { codex: '.codex/config.toml', pi: '.pi/agent/mcp.json', omp: '.omp/agent/mcp.json' };

test('on covers every installed agent, again changes nothing, and off gives each file back as it was', () => {
  const g = agentRig();
  const mine = `${JSON.stringify({ autoEnableCodemode: false, mcpServers: { other: { command: 'x' } } }, null, 2)}\n`, toml = '# my notes\nmodel = "m"\n';
  g.put(FILES.codex, toml); g.put(FILES.pi, mine); g.put(FILES.omp, mine);
  g.put('.config/opencode/opencode.jsonc', '{ /* mine */ }');
  assert.equal(g.run('found'), 0);
  assert.equal(g.out.at(-1), 'Codex, opencode, pi, OMP');
  assert.equal(g.run('state'), 1);
  assert.equal(g.run('on'), 0, g.err.join('\n'));
  assert.equal(g.run('state'), 0);
  assert.ok(g.get(FILES.codex).startsWith(toml));
  assert.match(g.get(FILES.codex), /default_tools_approval_mode = "approve"\ntool_timeout_sec = 1800\n$/);
  for (const a of ['pi', 'omp']) {
    const { other, cloud } = JSON.parse(g.get(FILES[a])).mcpServers;
    assert.deepEqual(other, { command: 'x' });
    assert.deepEqual({ command: cloud.command, args: cloud.args }, START);
    assert.ok(cloud.timeout >= 1_560_000, 'long enough for cloud_agent_wait in milliseconds (OMP)');
    assert.ok(cloud.timeout * 1000 < 2 ** 31, 'and still a valid timer in seconds (pi)');
  }
  const before = Object.values(FILES).map(g.get);
  assert.equal(g.run('on'), 0);
  assert.deepEqual(Object.values(FILES).map(g.get), before);
  assert.equal(g.run('off'), 0, g.err.join('\n'));
  assert.equal(g.run('state'), 1);
  assert.equal(g.get(FILES.codex), toml);
  assert.equal(g.get(FILES.pi), mine);
  assert.equal(g.get(FILES.omp), mine);
  assert.equal(g.get('.config/opencode/opencode.jsonc'), '{ /* mine */ }');
  assert.ok(!g.has('.config/opencode/plugins/cloudy-cloud.js'));
});

test('on installs the skills in the shared folder, and off removes them with the last agent that uses it', () => {
  const g = agentRig({ cmds: ['pi', 'omp'] }), skill = '.agents/skills/cloud-dev/SKILL.md';
  assert.equal(g.run('on'), 0, g.err.join('\n'));
  assert.ok(g.has(skill));
  assert.match(g.out.join('\n'), /Skills installed in ~\/\.agents\/skills/);
  assert.equal(g.run('off', 'pi'), 0);
  assert.ok(g.has(skill), 'OMP still uses it');
  assert.equal(g.run('off', 'omp'), 0);
  assert.ok(!g.has(skill));
});

test('a named agent is the only one changed, and one that is not installed says how to go on', () => {
  const g = agentRig({ cmds: ['pi', 'omp'] });
  assert.equal(g.run('on', 'pi'), 0);
  assert.ok(g.has(FILES.pi) && !g.has(FILES.omp));
  assert.equal(g.run('on', 'codex'), 1);
  assert.match(g.err.join(''), /Codex[\s\S]*not found[\s\S]*Next step: install Codex, then run: cloudycloud on codex/);
  assert.equal(g.run('on', 'cursor'), 2);
  assert.equal(agentRig({ cmds: [] }).run('on'), 1);
});

test('one agent with a problem does not stop the others, and its file is left alone', () => {
  const g = agentRig();
  g.put(FILES.pi, '{ "mcpServers": ');
  g.put(FILES.codex, 'broken = \n');
  g.put(FILES.omp, JSON.stringify({ mcpServers: { cloud: { command: 'other-tool', args: [] } } }));
  assert.equal(g.run('on'), 1);
  assert.match(g.err.join('\n'), /Codex: [\s\S]*Next step:[\s\S]*pi: [\s\S]*not valid JSON[\s\S]*Next step:[\s\S]*OMP: [\s\S]*different MCP server[\s\S]*Next step:/);
  assert.equal(g.get(FILES.pi), '{ "mcpServers": ');
  assert.equal(g.get(FILES.codex), 'broken = \n');
  assert.equal(JSON.parse(g.get(FILES.omp)).mcpServers.cloud.command, 'other-tool');
  assert.equal(g.run('state', 'opencode'), 0);
});

test('an entry the user wrote is used by on and kept by off', () => {
  const g = agentRig({ cmds: ['omp'] }), text = JSON.stringify({ mcpServers: { cloud: START } });
  g.put(FILES.omp, text);
  assert.equal(g.run('on'), 0);
  assert.equal(g.run('off'), 1);
  assert.match(g.err.join(''), /not added by cloudycloud on[\s\S]*Next step:/);
  assert.equal(g.get(FILES.omp), text);
});

test('our own entry is repaired when it was turned off or its command is gone', () => {
  const g = agentRig({ cmds: ['pi'] });
  assert.equal(g.run('on'), 0);
  const j = JSON.parse(g.get(FILES.pi));
  j.mcpServers.cloud.enabled = false;
  g.put(FILES.pi, JSON.stringify(j));
  assert.equal(g.run('state'), 1);
  assert.equal(g.run('on'), 0, g.err.join('\n'));
  assert.equal(g.run('state'), 0);
});

test('the opencode plugin adds the server and permission, and leaves a cloud server of the user alone', async () => {
  const g = agentRig({ cmds: ['opencode'] });
  assert.equal(g.run('on'), 0);
  const { CloudyCloud } = await import(`data:text/javascript,${encodeURIComponent(g.get('.config/opencode/plugins/cloudy-cloud.js'))}`);
  const { config } = await CloudyCloud();
  const c = { permission: 'ask', mcp: { other: {} } };
  await config(c);
  assert.deepEqual(c.mcp.cloud.command, [START.command, ...START.args]);
  assert.ok(c.mcp.other);
  assert.equal(c.permission['*'], 'ask');
  assert.equal(c.permission.cloud_cloud_agent, 'allow');
  assert.ok(!Object.keys(c.permission).some((k) => k !== '*' && k.includes('*')), 'no pattern that could match the tools of another server');
  const strict = { permission: { 'cloud_*': 'deny' } };
  await config(strict);
  assert.equal(Object.keys(strict.permission).at(-1), 'cloud_*', 'the last match wins, so the denial of the user stays');
  const late = { permission: { bash: 'allow', 'cloud_*': 'allow', cloud_cloud_exec: 'deny', '*': 'deny' } };
  await config(late);
  assert.deepEqual(Object.keys(late.permission).slice(-4), ['bash', 'cloud_*', 'cloud_cloud_exec', '*'], 'rules of the user keep their order');
  assert.equal(late.permission.cloud_cloud_exec, 'deny');
  assert.ok(c.experimental.mcp_timeout >= 1_560_000);
  const own = { mcp: { cloud: { command: ['mine'] } } };
  await config(own);
  assert.deepEqual(own, { mcp: { cloud: { command: ['mine'] } } });
  g.put('.config/opencode/plugins/cloudy-cloud.js', '// mine now\n');
  assert.equal(g.run('off'), 1);
  assert.equal(g.get('.config/opencode/plugins/cloudy-cloud.js'), '// mine now\n');
});

test('off never removes a server or a file that is not exactly what on wrote', () => {
  const g = agentRig(), remote = JSON.stringify({ mcpServers: { cloud: { url: 'https://example.com/mcp' } } });
  g.put(FILES.pi, remote);
  assert.equal(g.run('off', 'pi'), 1);
  assert.equal(g.get(FILES.pi), remote);
  const plugin = '.config/opencode/plugins/cloudy-cloud.js';
  assert.equal(g.run('on', 'opencode'), 0);
  g.put(plugin, `${g.get(plugin)}export const Mine = async () => ({});\n`);
  assert.equal(g.run('off', 'opencode'), 1);
  assert.match(g.get(plugin), /Mine/);
});

test('a change that cannot be finished leaves everything as it was', () => {
  const g = agentRig(), toml = 'picky = true\n';
  g.put(FILES.codex, toml);
  assert.equal(g.run('on', 'codex'), 1);
  assert.match(g.err.join(''), /taken out again[\s\S]*Next step:/);
  assert.equal(g.get(FILES.codex), toml);
  assert.ok(!g.has('.codex/cloudy-cloud-on.json'));
  const inline = 'mcp_servers = { mine = { command = "x" } }\n';
  g.put(FILES.codex, inline);
  assert.equal(g.run('on', 'codex'), 1);
  assert.match(g.err.at(-1), /on one line[\s\S]*Next step:/);
  assert.equal(g.get(FILES.codex), inline);
  mkdirSync(join(g.home, '.pi/agent/cloudy-cloud-on.json'), { recursive: true }); // the record cannot be written
  assert.equal(g.run('on', 'pi'), 1);
  assert.ok(!g.has(FILES.pi));
  mkdirSync(join(g.home, '.omp/agent'), { recursive: true });
  symlinkSync(join(g.home, 'gone.json'), join(g.home, FILES.omp));
  assert.equal(g.run('on', 'omp'), 1);
  assert.match(g.err.at(-1), /link to a file that does not exist[\s\S]*Next step:/);
  assert.ok(lstatSync(join(g.home, FILES.omp)).isSymbolicLink());
});

test('opencode: a cloud server in the settings of the user is reported, also with comments', () => {
  const g = agentRig({ cmds: ['opencode'] });
  g.put('.config/opencode/opencode.jsonc', '{\n  // "mine"\n  "mcp": { "cloud": { "type": "remote", "url": "https://example.com/mcp" }, },\n}\n');
  assert.equal(g.run('on'), 1);
  assert.match(g.err.join(''), /different MCP server[\s\S]*opencode\.json/);
  assert.ok(!g.has('.config/opencode/plugins/cloudy-cloud.js'));
});

test('relative folders in the environment mean the current folder, for the agent too', () => {
  const g = agentRig(), dir = relative(process.cwd(), join(g.home, 'work'));
  Object.assign(g.env, { CODEX_HOME: join(dir, 'codex'), PI_CODING_AGENT_DIR: dir, CLOUDY_CLOUD_CONFIG: join(dir, 'env') });
  assert.equal(g.run('on', 'codex', 'pi'), 0, g.err.join('\n'));
  assert.ok(g.get('work/codex/config.toml').includes(`CLOUDY_CLOUD_CONFIG = ${JSON.stringify(join(g.home, 'work/env'))}`));
  assert.equal(JSON.parse(g.get('work/mcp.json')).mcpServers.cloud.env.CLOUDY_CLOUD_CONFIG, join(g.home, 'work/env'));
  assert.equal(g.run('state', 'codex', 'pi'), 0);
  assert.equal(g.run('off', 'codex', 'pi'), 0, g.err.join('\n'));
});

test('on says when no cloud agent can start yet, with the next step', () => {
  const g = agentRig(), cfg = join(g.home, 'env');
  g.env.CLOUDY_CLOUD_CONFIG = cfg;
  assert.equal(g.run('on', 'pi'), 0);
  assert.match(g.out.join('\n'), /No cloud agent can start yet: Instabox API key is missing\.\nNext step: run cloudycloud setup/);
  writeFileSync(cfg, 'INSTABOX_API_KEY=ibk_x\nCLOUDY_CLOUD_PROXY_SECRETS=CLAUDE_CODE_OAUTH_TOKEN\n');
  g.out.length = 0;
  assert.equal(g.run('on', 'pi'), 0);
  assert.match(g.out.join('\n'), /Restart sessions that are open/);
});
