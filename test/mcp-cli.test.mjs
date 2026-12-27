import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/mcp-cli.mjs';

function setup(claude, { project, provider } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mcpcli-'));
  const env = { HOME: home, CLOUDY_CLOUD_MCP: join(home, '.config/cloudy-cloud/mcp.json'), CLOUDY_CLOUD_CLAUDE_JSON: join(home, '.claude.json'), CLOUDY_CLOUD_CONFIG: join(home, '.config/cloudy-cloud/env') };
  writeFileSync(env.CLOUDY_CLOUD_CLAUDE_JSON, JSON.stringify(claude));
  if (provider) { mkdirSync(join(home, '.config/cloudy-cloud'), { recursive: true }); writeFileSync(env.CLOUDY_CLOUD_CONFIG, `CLOUDY_CLOUD_PROVIDER=${provider}\n`); }
  if (project) writeFileSync(join(home, '.mcp.json'), JSON.stringify(project));
  return { home, env };
}
async function run(argv, env, home, extra = {}) {
  const out = [], err = [];
  const code = await main(argv, { env, cwd: home, isTTY: true, out: (s) => out.push(s), err: (s) => err.push(s), ...extra });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const TOKEN = 'ntn_abcdefghijklmnop9f3a';
const notion = { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { Authorization: `Bearer ${TOKEN}` } };

test('add: user-scope http server with a Bearer header is stored as a reference', async () => {
  const { home, env } = setup({ mcpServers: { notion } });
  const r = await run(['add', 'notion'], env, home);
  assert.equal(r.code, 0);
  assert.equal(r.out, [
    'Found notion in ~/.claude.json (user scope):',
    '  type     http',
    '  url      https://mcp.notion.com/…',
    '  headers  Authorization: Bearer ntn_…9f3a',
    'This server sends a secret. Cloud machines run agents with permission checks off, so the value is not copied.',
    'It is written as ${MCP_NOTION_TOKEN}; Instabox adds the real value to requests to mcp.notion.com only.',
    '  Store it once:  printf %s "$TOKEN" | npx --yes instabox@latest secrets set MCP_NOTION_TOKEN --host mcp.notion.com',
    'Added notion to ~/.config/cloudy-cloud/mcp.json. Every cloud subagent you start from now on gets it.',
  ].join('\n'));
  const text = readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8');
  assert.match(text, /Bearer \$\{MCP_NOTION_TOKEN\}/);
  assert.ok(!text.includes(TOKEN) && !r.out.includes(TOKEN) && !r.err.includes(TOKEN));
  assert.equal(statSync(env.CLOUDY_CLOUD_MCP).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, '.config/cloudy-cloud')).mode & 0o777, 0o700);
});

test('add: on microsandbox the secret instruction warns that tokens do not reach workers yet', async () => {
  const { home, env } = setup({ mcpServers: { notion } }, { provider: 'microsandbox' });
  const r = await run(['add', 'notion'], env, home);
  assert.equal(r.code, 0);
  assert.match(r.out, /written as \$\{MCP_NOTION_TOKEN\}/);
  assert.match(r.out, /MCP server tokens do not reach workers on the microsandbox provider yet/);
  assert.match(r.out, /cloudycloud mcp add notion --allow-literal/);
  assert.ok(!r.out.includes('instabox') && !r.out.includes('Instabox'), r.out);
  assert.match(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8'), /Bearer \$\{MCP_NOTION_TOKEN\}/);
  assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN));
});

for (const provider of ['self-hosted', 'e2b', 'vercel']) test(`add: on ${provider} the secret instruction names the consent path, not Instabox`, async () => {
  const { home, env } = setup({ mcpServers: { notion } }, { provider });
  const r = await run(['add', 'notion'], env, home);
  assert.equal(r.code, 0);
  assert.match(r.out, new RegExp(`cannot store this token at ${provider},`));
  assert.match(r.out, /cloudycloud mcp add notion --allow-literal/);
  assert.ok(!r.out.includes('secrets set') && !r.out.includes('Instabox'), r.out);
  assert.match(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8'), /Bearer \$\{MCP_NOTION_TOKEN\}/);
});

test('add: when the source already holds a reference, the --allow-literal hint says to put the real value in first', async () => {
  const refOnly = { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer ${MCP_NOTION_TOKEN}' } };
  for (const provider of ['microsandbox', 'self-hosted']) {
    const { home, env } = setup({ mcpServers: { notion: refOnly } }, { provider });
    const r = await run(['add', 'notion'], env, home);
    assert.equal(r.code, 0, `${provider}: ${r.err}`);
    assert.match(r.out, /put the real token in the notion entry/i, `${provider}: ${r.out}`);
    assert.match(r.out, /--allow-literal/, `${provider}: ${r.out}`);
    assert.doesNotMatch(r.out, /keep the real token on each machine:|To allow it:\s+cloudy-cloud/, `${provider}: ${r.out}`);
  }
});

test('add: a secret-free server prints no secret block whatever the provider', async () => {
  for (const provider of [undefined, 'microsandbox', 'self-hosted']) {
    const { home, env } = setup({ mcpServers: { c7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } } }, { provider });
    const r = await run(['add', 'c7'], env, home);
    assert.equal(r.code, 0, `${provider}: ${r.err}`);
    assert.ok(!r.out.includes('sends a secret') && !r.out.includes('instabox'), `${provider}: ${r.out}`);
  }
});

test('add: local scope wins over user scope', async () => {
  const { home, env } = setup({ mcpServers: { x: { type: 'http', url: 'https://user.example.com/mcp' } } });
  const claude = { mcpServers: { x: { type: 'http', url: 'https://user.example.com/mcp' } }, projects: { [home]: { mcpServers: { x: { type: 'http', url: 'https://local.example.com/mcp' } } } } };
  writeFileSync(env.CLOUDY_CLOUD_CLAUDE_JSON, JSON.stringify(claude));
  const r = await run(['add', 'x'], env, home);
  assert.match(r.out, /\(local scope\)/);
  assert.match(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8'), /local\.example\.com/);
});

test('add: project .mcp.json is used when there is no local entry', async () => {
  const { home, env } = setup({}, { project: { mcpServers: { p: { type: 'http', url: 'https://p.example.com/mcp' } } } });
  const r = await run(['add', 'p'], env, home);
  assert.match(r.out, /Found p in .*\.mcp\.json \(project scope\)/);
});

test('add: stdio server with an env secret asks for hosts and prints --host', async () => {
  const { home, env } = setup({ mcpServers: { 'my-srv': { command: 'npx', args: ['-y', '@x/mcp'], env: { NOTION_API_KEY: 'ntn_secretsecret1234' } } } });
  let asked;
  const r = await run(['add', 'my-srv'], env, home, { ask: async (q) => { asked = q; return 'api.notion.com, b.example.com'; } });
  assert.equal(r.code, 0);
  assert.match(asked, /Which HTTPS hosts does this server send the token to\? \(comma-separated, exact hostnames, required\)/);
  assert.match(r.out, /NOTION_API_KEY=ntn_…1234/);
  assert.match(r.out, /secrets set MCP_MY_SRV_TOKEN --host api\.notion\.com --host b\.example\.com/);
  const text = readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8');
  assert.match(text, /\$\{MCP_MY_SRV_TOKEN\}/);
  assert.ok(!text.includes('secretsecret'));
});

test('add: two secrets get distinct names', async () => {
  const { home, env } = setup({ mcpServers: { s: { type: 'http', url: 'https://a.example.com', headers: { Authorization: 'Bearer abcdefghijklmnop', 'X-Api-Key': 'zzzzzzzzzz' } } } });
  const r = await run(['add', 's'], env, home);
  assert.match(r.out, /secrets set MCP_S_TOKEN --host a\.example\.com/);
  assert.match(r.out, /secrets set MCP_S_2_TOKEN --host a\.example\.com/);
});

test('add: stdio secret with an empty host answer or no terminal writes nothing', async () => {
  const { home, env } = setup({ mcpServers: { s: { command: 'npx', args: ['x'], env: { API_TOKEN: 'abcdefghijkl' } } } });
  const a = await run(['add', 's'], env, home, { ask: async () => '  ' });
  assert.equal(a.code, 1);
  assert.equal(a.err, 'Not added: a secret without a host list would be sent to any host the subagent reaches.');
  const b = await run(['add', 's'], env, home, { isTTY: false });
  assert.equal(b.code, 1);
  assert.match(b.err, /Run this in a terminal\./);
  const c = await run(['add', 's'], env, home, { ask: async () => 'not a host!' });
  assert.equal(c.code, 1);
  assert.ok(!existsSync(env.CLOUDY_CLOUD_MCP));
});

test('add: rejections from the core check print the reason and write nothing', async () => {
  const { home, env } = setup({ mcpServers: { bad: { command: '/usr/local/bin/x' }, oa: { type: 'http', url: 'https://o.example.com', oauth: {} } } });
  const a = await run(['add', 'bad'], env, home);
  assert.equal(a.code, 1);
  assert.equal(a.err, 'Not added: the command is not npx or uvx; only npx and uvx servers can run on a cloud machine');
  const b = await run(['add', 'oa'], env, home);
  assert.equal(b.err, 'Not added: uses OAuth sign-in, which a headless subagent cannot complete');
  assert.ok(!existsSync(env.CLOUDY_CLOUD_MCP));
});

test('add: unknown name exits 1', async () => {
  const { home, env } = setup({});
  const r = await run(['add', 'nope'], env, home);
  assert.equal(r.code, 1);
  assert.equal(r.err, 'No MCP server named nope in your Claude Code config. See: claude mcp list');
});

test('ls, replace and rm', async () => {
  const { home, env } = setup({ mcpServers: { notion, c7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } } });
  assert.equal((await run(['ls'], env, home)).out, 'No MCP servers are shared with cloud subagents. Add one with: cloudycloud mcp add <name>');
  assert.deepEqual(JSON.parse((await run(['ls', '--json'], env, home)).out), []);
  await run(['add', 'notion'], env, home);
  await run(['add', 'c7'], env, home);
  assert.equal((await run(['add', 'c7'], env, home)).out.split('\n')[0], 'Found c7 in ~/.claude.json (user scope):');
  assert.match((await run(['add', 'c7'], env, home)).out, /Replacing the existing c7 entry\./);
  assert.equal((await run(['ls'], env, home)).out, 'notion  http  mcp.notion.com  needs MCP_NOTION_TOKEN\nc7  stdio  npx @upstash/context7-mcp');
  const jsonLs = await run(['ls', '--json'], env, home);
  assert.equal(jsonLs.code, 0);
  assert.ok(!jsonLs.out.includes(TOKEN));
  assert.deepEqual(JSON.parse(jsonLs.out), [
    { name: 'notion', type: 'http', target: 'mcp.notion.com', secrets: ['MCP_NOTION_TOKEN'], allowLiteral: false },
    { name: 'c7', type: 'stdio', target: 'npx @upstash/context7-mcp', secrets: [], allowLiteral: false },
  ]);
  const rm = await run(['rm', 'notion'], env, home);
  assert.equal(rm.out, 'Removed notion from ~/.config/cloudy-cloud/mcp.json.');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8')).mcpServers), ['c7']);
  const again = await run(['rm', 'notion'], env, home);
  assert.equal(again.code, 1);
  assert.equal(again.err, 'No server named notion in ~/.config/cloudy-cloud/mcp.json.');
});

// The real src/mcpsync.mjs decides; these cases leaked a literal value before the CLI and the loader shared one rule.
const FAKE = 'FAKEFAKEFAKE5678';
const noLeak = (home, env, r) => {
  assert.ok(!r.out.includes(FAKE) && !r.err.includes(FAKE), r.out + r.err);
  assert.ok(!existsSync(env.CLOUDY_CLOUD_MCP) || !readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8').includes(FAKE));
};

test('add: a Basic Authorization header is masked and stored as a reference', async () => {
  const { home, env } = setup({ mcpServers: { basic: { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: `Basic dXNl${FAKE}` } } } });
  const r = await run(['add', 'basic'], env, home);
  assert.equal(r.code, 0, r.err);
  assert.match(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8'), /"Authorization": "\$\{MCP_BASIC_TOKEN\}"/);
  assert.match(r.out, /secrets set MCP_BASIC_TOKEN --host api\.example\.com/);
  noLeak(home, env, r);
});

test('add: a key in the url or in an argument is never printed and not added', async () => {
  const { home, env } = setup({ mcpServers: {
    u: { type: 'http', url: `https://mcp.exa.ai/mcp?exaApiKey=${FAKE}` },
    a: { command: 'npx', args: ['-y', 'x-mcp', `--api-key=sk-${FAKE}`] },
  } });
  const u = await run(['add', 'u'], env, home);
  assert.equal(u.code, 1);
  assert.match(u.err, /^Not added: url carries a secret value/);
  noLeak(home, env, u);
  const a = await run(['add', 'a'], env, home);
  assert.equal(a.code, 1);
  assert.match(a.err, /^Not added: argument 3 carries a secret value/);
  noLeak(home, env, a);
});

test('add: two servers whose names map to the same secret name are refused', async () => {
  const h = (n) => ({ type: 'http', url: `https://${n}.example.com`, headers: { Authorization: 'Bearer abcdefghijklmnop' } });
  const { home, env } = setup({ mcpServers: { 'my-srv': h('a'), my_srv: h('b') } });
  assert.equal((await run(['add', 'my-srv'], env, home)).code, 0);
  const r = await run(['add', 'my_srv'], env, home);
  assert.equal(r.code, 1);
  assert.equal(r.err, 'Not added: my-srv already uses MCP_MY_SRV_TOKEN. Rename one of the two servers in Claude Code first.');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8')).mcpServers), ['my-srv']);
});

test('add: local scope is found under the current folder inside a git repo', async () => {
  const { home, env } = setup({});
  execFileSync('git', ['init', '-q'], { cwd: home });
  const sub = join(home, 'sub');
  mkdirSync(sub);
  writeFileSync(env.CLOUDY_CLOUD_CLAUDE_JSON, JSON.stringify({ projects: { [sub]: { mcpServers: { x: { type: 'http', url: 'https://x.example.com' } } } } }));
  const out = [], err = [];
  const code = await main(['add', 'x'], { env, cwd: sub, isTTY: true, out: (s) => out.push(s), err: (s) => err.push(s) });
  assert.equal(code, 0, err.join('\n'));
  assert.match(out[0], /\(local scope\)/);
});

test('add --allow-literal: warns, asks (default No), and stores the real value with the consent flag only after yes', async () => {
  const { home, env } = setup({ mcpServers: { notion } });
  const no = await run(['add', 'notion', '--allow-literal'], env, home, { ask: async () => '' });
  assert.equal(no.code, 1);
  assert.match(no.out, /WARNING: .*permission checks off|permission checks off/);
  assert.ok(!existsSync(env.CLOUDY_CLOUD_MCP));
  const yes = await run(['add', 'notion', '--allow-literal'], env, home, { ask: async () => 'y' });
  assert.equal(yes.code, 0);
  const e = JSON.parse(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8')).mcpServers.notion;
  assert.equal(e.cloudyCloudAllowLiteral, true);
  assert.equal(e.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(!yes.out.includes(TOKEN) && !yes.err.includes(TOKEN));
  const plain = await run(['add', 'notion'], env, home);
  assert.ok(!JSON.parse(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8')).mcpServers.notion.cloudyCloudAllowLiteral);
  assert.equal(plain.code, 0);
});

test('add --allow-literal on a server that already uses only references asks nothing and stores it the normal way', async () => {
  const refd = { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer ${MCP_NOTION_TOKEN}' } };
  const { home, env } = setup({ mcpServers: { notion: refd } });
  let asked = false;
  const r = await run(['add', 'notion', '--allow-literal'], env, home, { ask: async () => { asked = true; return 'y'; } });
  assert.equal(r.code, 0, r.err);
  assert.equal(asked, false);
  assert.doesNotMatch(r.out, /WARNING/);
  assert.equal(JSON.parse(readFileSync(env.CLOUDY_CLOUD_MCP, 'utf8')).mcpServers.notion.cloudyCloudAllowLiteral, undefined);
  assert.match(r.out, /secrets set MCP_NOTION_TOKEN --host mcp\.notion\.com/);
});

test('add: a url host with shell characters is refused, so no command with it is printed', async () => {
  const { home, env } = setup({ mcpServers: { x: { type: 'http', url: 'https://example.com;id/mcp', headers: { Authorization: `Bearer ${TOKEN}` } } } });
  const r = await run(['add', 'x'], env, home);
  assert.equal(r.code, 1);
  assert.match(r.err, /not a plain hostname/);
  assert.ok(!r.out.includes('secrets set'), r.out);
});

test('add: every printed value is shell-quoted', async () => {
  const { home, env } = setup({ mcpServers: { x: { command: 'npx', args: ['srv'], env: { X_TOKEN: TOKEN } } } });
  const r = await run(['add', 'x'], env, home, { ask: async () => 'a.example.com' });
  assert.equal(r.code, 0);
  assert.match(r.out, /secrets set MCP_X_TOKEN --host a\.example\.com$/m);
  const { shq } = await import('../src/mcp-cli.mjs');
  assert.equal(shq('a.com'), 'a.com');
  assert.equal(shq('a;id'), "'a;id'");
  assert.equal(shq("it's"), "'it'\\''s'");
});

test('add: the preview never prints a secret in a url path, a userinfo or an argument', async () => {
  const t = 'ghp_abcdefghijklmnopqrstu';
  const { home, env } = setup({ mcpServers: {
    u: { type: 'http', url: `https://alice:secretpass@example.com/${t}/mcp?k=1` },
    a: { command: 'npx', args: ['srv', '--password=hunter2', `/tmp/${t}`] },
  } });
  for (const n of ['u', 'a']) {
    const r = await run(['add', n], env, home);
    assert.equal(r.code, 1);
    for (const bad of [t, 'secretpass', 'alice', 'hunter2']) assert.ok(!(r.out + r.err).includes(bad), `${n}: ${bad}\n${r.out}\n${r.err}`);
  }
  assert.match((await run(['add', 'u'], env, home)).out, /url {6}https:\/\/example\.com\/…/);
});
