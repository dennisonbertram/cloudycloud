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
  assert.deepEqual(g.read(), { model: 'x', permissions: { allow: ['Bash(ls:*)', ...ALLOWED], deny: ['WebFetch'] } });
  assert.equal(statSync(g.file).mode & 0o777, 0o644);
  assert.equal(g.run('on'), 0);
  assert.equal(g.calls().length, 1);
  assert.equal(g.run('off'), 0);
  assert.equal(g.run('state'), 1);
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
  assert.match(g.err.join(''), /Next step: install it/);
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
