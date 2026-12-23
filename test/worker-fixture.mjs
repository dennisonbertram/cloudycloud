// A repo, a bare "GitHub" and one fake worker machine whose agent runs the shell command given as the prompt.
// Shared by rescue, job-cap and model-fallback tests.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeSandbox, setGithub, createFakeProvider } from './fake-provider.mjs';
import { createStartQueue } from '../src/limits.mjs';
import { runSubagent, messageAgent, waitAgents, resultAgent, listAgents, stopAgents } from '../src/run-subagent.mjs';

const exec = promisify(execFile);
export const sh = (cwd, cmd) => exec('sh', ['-c', cmd], { cwd }).then((r) => r.stdout.trim());
export const text = (r) => r.content[0].text;
export const tick = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (ok, ms = 15_000) => { for (const end = performance.now() + ms; performance.now() < end;) { if (await ok()) return true; await tick(10); } return false; };
export const COMMIT = 'git add -A && git -c user.name=x -c user.email=x@x commit -qm';

// g.hook(cmd, opts, run) may answer a machine command itself. g.turn(prompt) gives the shell of a turn (default: the prompt).
export async function fixture(g = {}, over = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'cc-repo-')), github = await mkdtemp(join(tmpdir(), 'cc-github-'));
  await sh(repo, 'git init -q -b main && git config user.name t && git config user.email t@t && echo orig > a.txt && echo orig > b.txt && git add -A && git commit -qm init && git remote add origin https://github.com/test/repo.git');
  await mkdir(join(github, 'test'));
  await sh(github, 'git init -q --bare -b main test/repo.git');
  setGithub(github);
  Object.assign(g, { prompts: [], cmds: [], sandboxes: [] });
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, { hasProxySecrets: false, hasConsentedSecrets: true });
  const create = provider.create.bind(provider);
  provider.create = async (o) => {
    const s = await create(o), run = s.commands.run, write = s.files.write;
    g.sandboxes.push(s);
    s.in = (cmd) => sh(join(s.dir, 'home', 'repo'), cmd);
    s.commands.run = async (cmd, opts) => {
      g.cmds.push({ cmd, timeoutMs: opts.timeoutMs });
      const answer = await g.hook?.(cmd, opts, run);
      if (answer) return answer;
      if (/(claude|pi|omp|codex|opencode) (-p|--mode|exec|run) /.test(cmd)) { const script = g.turn ? g.turn(g.prompts.at(-1)) : g.prompts.at(-1); await run(script, { cwd: opts.cwd, timeoutMs: 5000 }); }
      return run(cmd, opts);
    };
    s.files.write = (p, d) => { if (p.endsWith('prompt.txt')) g.prompts.push(String(d)); return write(p, d); };
    return s;
  };
  const events = [];
  const deps = { provider, open: new Map(), cwd: repo, env: { ANTHROPIC_API_KEY: 'sk-x', GH_TOKEN: 'ghp_secret', CLOUDY_CLOUD_PROFILES: '/nonexistent/profiles.json', CLOUDY_CLOUD_MCP: '/nonexistent-mcp.json', CLOUDY_CLOUD_RECOVERY: join(repo, '.git', 'recovery') },
    queue: createStartQueue({ sleep: async () => {} }), sleep: async () => {}, fetchFn: async () => ({ status: 200, text: async () => '{}' }), events: (e) => events.push(e), ...over };
  const x = { repo, github, provider, deps, events, g };
  x.origin = (cmd) => sh(join(github, 'test', 'repo.git'), cmd);
  x.branches = async () => (await x.origin("git for-each-ref --format='%(refname:short)'")).split('\n').filter(Boolean);
  x.call = (args) => runSubagent({ description: 'd', prompt: 'true', ...args }, deps);
  x.start = async (args) => { const r = text(await x.call(args)); const id = /agent_id: ([0-9a-f]{8})/.exec(r)?.[1]; if (!id) throw new Error(r); return id; };
  x.wait = (id) => waitAgents({ agent_ids: [id], timeout_seconds: 60 }, deps).then(text);
  x.msg = (id, message) => messageAgent({ agent_id: id, message }, deps);
  x.result = (id) => resultAgent({ agent_id: id }, deps);
  x.list = () => listAgents({}, deps);
  x.stop = (id) => stopAgents({ agent_ids: [id] }, deps);
  x.gone = (id) => until(() => !deps.open.has(id));
  return x;
}
