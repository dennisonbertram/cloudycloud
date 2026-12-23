import './tmp-cleanup.mjs';
// docs/ROUTER.md B7: a model that fails during the job continues on the fallback, on the same machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { definiteModelError, pickFallback, providerErrorOf } from '../src/model-fallback.mjs';
import { loadProfiles } from '../src/profiles.mjs';
import { createJobs } from '../src/jobs.mjs';
import { answeredProfiles, cancelTask } from '../src/run-subagent.mjs';
import { fixture, text, tick, until, COMMIT } from './worker-fixture.mjs';

const SID = '11111111-2222-3333-4444-555555555555';
const fixtures = new URL('./fixtures/', import.meta.url);
const piError = async (message) => (await readFile(new URL('pi-json-error.jsonl', fixtures), 'utf8')).replaceAll('401 invalid api key', message);
const PARTICLE = 'https://api.particle.ai/v1', OR = 'https://openrouter.ai/api';
const profilesFile = (profiles) => { const f = join(mkdtempSync(join(tmpdir(), 'cc-prof-')), 'profiles.json'); writeFileSync(f, JSON.stringify(profiles)); return f; };
const KEYS = { GH_TOKEN: 'ghp_secret', PARTICLE_API_KEY: 'pk-1234', OPENROUTER_API_KEY: 'or-1234', OPENAI_API_KEY: 'oa-1234', CLOUDY_CLOUD_MCP: '/nonexistent-mcp.json', CLOUDY_CLOUD_PROVIDER_RETRIES: '1' };
const envWith = (profiles) => ({ ...KEYS, CLOUDY_CLOUD_PROFILES: profiles ? profilesFile(profiles) : '/nonexistent/profiles.json' });
const modelOf = (cmd) => /--model (\S+)|-m (\S+)|ANTHROPIC_MODEL=(\S+)/.exec(cmd)?.slice(1).find(Boolean);

// Fake pi: `answers[i]` is the error text of run i, or null for a good run.
async function piSetup(answers, over = {}) {
  const runs = [];
  const g = { runs, turn: () => 'true', hook: async (cmd, o, run) => {
    if (!cmd.includes('pi --mode json')) return over.hook?.(cmd, o, run);
    const message = answers[Math.min(runs.length, answers.length - 1)];
    runs.push({ model: modelOf(cmd), session: /--session (\S+)/.exec(cmd)?.[1], cmd });
    if (runs.length === 1) await run('echo half > a.txt', { cwd: o.cwd, timeoutMs: 5000 });
    if (message) return { stdout: await piError(message) };
  } };
  const { hook: _hook, ...deps } = over;
  const x = await fixture(g, { env: envWith(over.profiles), ...deps });
  return Object.assign(x, { runs });
}

test('only an error that is about the model is definite', () => {
  for (const [s, kind] of [
    ['404 {"error":{"code":"model_not_found"}}', 'model_not_found'], ['API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: x-1"}}', 'model_not_found'],
    ["The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.", 'model_not_found'], ["There's an issue with the selected model (x). It may not exist or you may not have access to it.", 'model_not_found'],
    ['503 overloaded', 'overloaded'], ['API Error: Repeated 529 Overloaded errors', 'overloaded'], ['429 insufficient_quota', 'out_of_quota'], ['402 Payment Required', 'out_of_quota'], ['429 too many requests', 'rate_limited'],
  ]) assert.equal(definiteModelError(s), kind, s);
  for (const s of ['', undefined, '401 invalid api key', '403 forbidden', '400 bad request', '500 internal error', '502 bad gateway', 'fetch failed', 'ECONNRESET', 'the model wrote nothing', "This model's maximum context length is 8192 tokens"]) assert.equal(definiteModelError(s), undefined, String(s));
});

test('the worker\'s own words are never read as a provider error', () => {
  assert.equal(providerErrorOf('claude', { is_error: true, result: 'I found that the server is overloaded (503).' }), '');
  assert.equal(providerErrorOf('pi', { is_error: true, result: 'model_not_found is what the test prints' }), '');
  assert.equal(providerErrorOf('codex', { is_error: false, result: '503 overloaded' }), '');
  assert.equal(providerErrorOf('claude', { is_error: true, result: 'API Error: 529 overloaded' }), 'API Error: 529 overloaded');
});

test('which built-in profiles can take over for which', () => {
  const env = envWith(), names = Object.keys(loadProfiles(env)).filter((n) => loadProfiles(env)[n].model && n !== 'codex-chatgpt');
  const can = {};
  for (const from of names) {
    const { model, harness = 'claude', ...p } = loadProfiles(env)[from];
    can[from] = names.filter((to) => pickFallback({ profile: { name: from, model, harness, ...p }, fallbacks: [to] }, env).profile);
  }
  assert.deepEqual(can, {
    glm: ['deepseek', 'particle'], deepseek: ['glm', 'particle'], particle: ['glm', 'deepseek'],
    'pi-glm': ['pi-deepseek', 'pi-particle'], 'pi-deepseek': ['pi-glm', 'pi-particle'], 'pi-particle': ['pi-glm', 'pi-deepseek'],
    'omp-glm': ['omp-deepseek', 'omp-particle'], 'omp-deepseek': ['omp-glm', 'omp-particle'], 'omp-particle': ['omp-glm', 'omp-deepseek'],
    codex: [], // one built-in codex profile per key and host
    'opencode-glm': ['opencode-deepseek', 'opencode-particle'], 'opencode-deepseek': ['opencode-glm', 'opencode-particle'], 'opencode-particle': ['opencode-glm', 'opencode-deepseek'],
  });
});

test('a model that is gone during the turn: the fallback continues on the same machine, files and conversation', async () => {
  answeredProfiles.clear();
  const jobs = createJobs();
  const x = await piSetup(['404 model_not_found', null], { jobs });
  const id = await x.start({ prompt: 'SEEDTASK', profile: 'pi-glm', fallback: ['pi-particle'] });
  const t = await x.wait(id);
  assert.match(t, /status: idle/);
  assert.match(t, /Continued on profile pi-particle \(particle-ai\/particle-1\) after profile pi-glm \(z-ai\/glm-5\.3-flash\) failed: the model was not found or is not available\. The machine, files and conversation are the same\./);
  assert.match(t, /hello from pi/);
  assert.deepEqual(x.runs.map((r) => [r.model, r.session]), [['z-ai/glm-5.3-flash', undefined], ['particle-ai/particle-1', SID]]);
  assert.equal(x.provider.log.create.length, 1);
  const s = x.g.sandboxes[0];
  assert.equal(await s.in('cat a.txt'), 'half', 'the edits of the failed run are still there');
  assert.match(String(await s.files.read('/home/user/pi-agent/models.json')), /particle-1/);
  assert.match(x.g.prompts[1], /another model continues it[^]*SEEDTASK/);
  const { route, profile } = (await x.result(id)).structuredContent;
  assert.deepEqual([profile, route.model, route.model_fallback], ['pi-particle', 'particle-ai/particle-1', { from: 'pi-glm', to: 'pi-particle', reason: 'model_not_found' }]);
  assert.match(route.reason, /Moved from profile pi-glm to its fallback pi-particle during the job/);
  assert.ok(x.events.some((e) => e.type === 'progress' && /Continuing on profile pi-particle/.test(e.text)));
  assert.deepEqual([jobs.read(id).profile, jobs.read(id).model], ['pi-particle', 'particle-ai/particle-1']);
  // A follow-up stays on the fallback.
  await x.msg(id, 'more');
  await x.wait(id);
  assert.equal(x.runs[2].model, 'particle-ai/particle-1');
});

test('an overloaded provider is retried first, then the fallback from profiles.json continues', async () => {
  const p = (model, extra) => ({ harness: 'pi', format: 'openai', baseUrl: PARTICLE, model, keyName: 'PARTICLE_API_KEY', ...extra });
  const x = await piSetup(['503 overloaded', '503 overloaded', null], { profiles: { one: p('m1', { fallback: ['two'] }), two: p('m2') } });
  assert.match(await x.wait(await x.start({ profile: 'one' })), /status: idle[^]*Continued on profile two \(m2\)[^]*overloaded/);
  assert.deepEqual(x.runs.map((r) => r.model), ['m1', 'm1', 'm2']);
});

test('the fallback is used once per job', async () => {
  answeredProfiles.clear();
  const x = await piSetup(['404 model_not_found']);
  const id = await x.start({ profile: 'pi-glm', fallback: ['pi-particle', 'pi-deepseek'] });
  const t = await x.wait(id);
  assert.match(t, /status: idle[^]*a job does so once, and this one already moved from pi-glm to pi-particle[^]*Next step: call cloud_agent_message with agent_id [0-9a-f]{8} and "continue where you stopped"/);
  assert.equal(x.provider.machines.size, 1);
  await x.msg(id, 'again');
  await x.wait(id);
  assert.deepEqual(x.runs.map((r) => r.model), ['z-ai/glm-5.3-flash', 'particle-ai/particle-1', 'particle-ai/particle-1']);
});

test('a fallback with another host, key or agent program is refused, and the result gives the exact calls', async () => {
  const p = (extra) => ({ harness: 'pi', format: 'openai', baseUrl: PARTICLE, model: 'm1', keyName: 'PARTICLE_API_KEY', ...extra });
  const profiles = { one: p(), host: p({ baseUrl: 'https://other.example/v1', model: 'm2' }), key: p({ keyName: 'OPENROUTER_API_KEY', model: 'm2' }), agent: p({ harness: 'omp', model: 'm2' }), http: p({ baseUrl: PARTICLE.replace('https', 'http'), model: 'm2' }) };
  for (const [name, why] of [['host', /host: it uses another host \(other\.example\)/], ['key', /key: it uses another key/], ['agent', /agent: it runs another agent program \(omp, not pi\)/], ['http', /another host/]]) {
    answeredProfiles.clear();
    const x = await piSetup(['404 model_not_found'], { profiles });
    const id = await x.start({ profile: 'one', fallback: [name] });
    const t = await x.wait(id);
    assert.match(t, /status: idle/, name);
    assert.match(t, why);
    assert.match(t, new RegExp(`Next step: call cloud_agent_message with agent_id ${id} and "continue where you stopped" to try m1 again, or call cloud_agent with profile "${name}" to start the task there\\.`));
    assert.equal(x.runs.length, 1);
    assert.equal(x.provider.machines.size, 1, 'the machine is kept');
  }
  // With pushed commits the call names the branch to continue from.
  answeredProfiles.clear();
  const x = await piSetup(['404 model_not_found'], { profiles, hook: undefined });
  const hook = x.g.hook;
  x.g.hook = async (cmd, o, run) => { if (cmd.includes('pi --mode json')) await run(`echo c > c.txt && ${COMMIT} c`, { cwd: o.cwd, timeoutMs: 5000 }); return hook(cmd, o, run); };
  const id = await x.start({ profile: 'one', fallback: ['host'] });
  assert.match(await x.wait(id), new RegExp(`with profile "host" and base "cloudy-cloud/${id}" to continue from the pushed commits`));
});

test('an ambiguous error, a refused key, or a turn that timed out does not switch', async () => {
  for (const message of ['502 bad gateway', '401 invalid api key', '400 bad request']) {
    const x = await piSetup([message]);
    const t = await x.wait(await x.start({ profile: 'pi-glm', fallback: ['pi-particle'] }));
    assert.doesNotMatch(t, /Continued on/);
    assert.match(t, /status: idle[^]*Next step: /);
    assert.ok(x.runs.every((r) => r.model === 'z-ai/glm-5.3-flash'));
    assert.equal(x.provider.machines.size, 1);
  }
  const x = await piSetup([null]);
  const id = await x.start({ profile: 'pi-glm', fallback: ['pi-particle'] });
  await x.wait(id);
  const out = await piError('404 model_not_found');
  x.g.hook = async (cmd) => { if (cmd.includes('pi --mode json')) { x.runs.push({ model: modelOf(cmd) }); throw Object.assign(new Error('command timed out'), { stdout: out, stderr: '' }); } };
  await x.msg(id, 'go');
  assert.doesNotMatch(await x.wait(id), /Continued on/);
  assert.deepEqual(x.runs.map((r) => r.model), ['z-ai/glm-5.3-flash', 'z-ai/glm-5.3-flash']);
});

test('without a configured fallback nothing changes', async () => {
  answeredProfiles.clear();
  const x = await piSetup(['404 model_not_found']);
  const t = await x.wait(await x.start({ profile: 'pi-glm' }));
  assert.match(t, /not available to this key/);
  assert.doesNotMatch(t, /fallback, because/);
});

test('a fallback that cannot be set up leaves the agent on its model, open for a message', async () => {
  answeredProfiles.clear();
  const x = await piSetup(['404 model_not_found', null]);
  const create = x.provider.create;
  x.provider.create = async (o) => { const s = await create(o), write = s.files.write; s.files.write = (p, d) => { if (p.endsWith('models.json') && String(d).includes('particle-1')) throw new Error('disk full'); return write(p, d); }; return s; };
  const id = await x.start({ profile: 'pi-glm', fallback: ['pi-particle'] });
  assert.match(await x.wait(id), /status: idle[^]*profile pi-particle could not be set up on the machine \(disk full\)[^]*Next step: call cloud_agent_message/);
  await x.msg(id, 'continue');
  assert.match(await x.wait(id), /hello from pi/);
  assert.equal(x.runs[1].model, 'z-ai/glm-5.3-flash');
  assert.match(String(await x.g.sandboxes[0].files.read('/home/user/pi-agent/models.json')), /glm-5\.3-flash/);
});

test('a stop or a cancel while the fallback is being set up wins', async () => {
  for (const how of ['stop', 'cancel']) {
    answeredProfiles.clear();
    let release, waiting = false;
    const gate = new Promise((r) => { release = r; });
    const x = await piSetup([null, '404 model_not_found', null]);
    const create = x.provider.create;
    x.provider.create = async (o) => { const s = await create(o), write = s.files.write; s.files.write = async (p, d) => { if (p.endsWith('models.json') && String(d).includes('particle-1')) { waiting = true; await gate; } return write(p, d); }; return s; };
    const id = await x.start({ profile: 'pi-glm', fallback: ['pi-particle'] });
    await x.wait(id);
    answeredProfiles.clear(); // so the missing model is not retried first
    await x.msg(id, 'go');
    assert.ok(await until(() => waiting));
    x.deps.cancelWaitMs = 20;
    if (how === 'stop') await x.stop(id); else await cancelTask(`cc-${id}-t2`, x.deps);
    release();
    if (how === 'stop') await tick(100); else assert.match(await x.wait(id), /status: idle[^]*Turn cancelled/);
    assert.equal(x.runs.length, 2, `${how}: no run on the fallback`);
    assert.equal(x.provider.machines.size, how === 'stop' ? 0 : 1);
  }
});

test('Claude Code on an Anthropic-format host switches by its environment; on the gateway the gateway restarts first', async () => {
  const init = `{"type":"system","subtype":"init","session_id":"${SID}"}\n`;
  const failed = `${init}{"type":"result","subtype":"success","is_error":true,"session_id":"${SID}","result":"API Error: Repeated 529 Overloaded errors"}\n`;
  const p = (model, extra) => ({ format: 'anthropic', baseUrl: OR, model, keyName: 'OPENROUTER_API_KEY', ...extra });
  for (const [profiles, from, to] of [[{ one: p('m1'), two: p('m2') }, 'one', 'two'], [undefined, 'glm', 'particle']]) {
    const steps = [];
    const x = await fixture({ hook: async (cmd) => {
      if (cmd.includes('GATEWAYDOWN')) { steps.push('gateway stopped'); return { stdout: 'GATEWAYDOWN\n' }; }
      if (cmd.startsWith('nohup uvx')) { steps.push(`gateway ${/model: \S+/.exec(await x.g.sandboxes[0].files.read('/home/user/litellm.yaml'))[0]}`); return { stdout: '' }; }
      if (cmd.includes('GATEWAYOK')) return { stdout: 'GATEWAYOK\n' };
      if (!cmd.includes('claude -p')) return;
      steps.push(`claude ${modelOf(cmd)} ${/--resume \S+/.exec(cmd) ?? 'new'}`);
      if (steps.filter((s) => s.startsWith('claude')).length === 1) throw Object.assign(new Error('exit'), { exitCode: 1, stdout: failed, stderr: '' });
    } }, { env: envWith(profiles) });
    assert.match(await x.wait(await x.start({ prompt: 'true', profile: from, fallback: [to] })), new RegExp(`status: idle[^]*Continued on profile ${to}`));
    assert.deepEqual(steps, profiles ? ['claude m1 new', `claude m2 --resume ${SID}`]
      : ['gateway model: openai/z-ai/glm-5.3-flash', 'claude worker new', 'gateway stopped', 'gateway model: openai/particle-ai/particle-1', `claude worker --resume ${SID}`]);
  }
});

test('codex: the first turn fails with a thread id, and the fallback resumes that thread', async () => {
  const p = (model) => ({ harness: 'codex', format: 'openai', baseUrl: 'https://api.openai.com/v1', model, keyName: 'OPENAI_API_KEY' });
  const lines = (...e) => `${e.map((j) => JSON.stringify(j)).join('\n')}\n`, runs = [];
  const x = await fixture({ hook: async (cmd) => {
    if (!cmd.includes('codex exec')) return;
    runs.push([modelOf(cmd), /resume (\S+)/.exec(cmd)?.[1]]);
    if (runs.length === 1) throw Object.assign(new Error('exit'), { exitCode: 1, stderr: '', stdout: lines({ type: 'thread.started', thread_id: SID }, { type: 'turn.failed', error: { message: 'The model `g1` does not exist or you do not have access to it.' } }) });
    return { stdout: lines({ type: 'thread.started', thread_id: SID }, { type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'finished' } }, { type: 'turn.completed', usage: {} }) };
  } }, { env: envWith({ one: p('g1'), two: p('g2') }) });
  assert.match(await x.wait(await x.start({ profile: 'one', fallback: ['two'] })), /status: idle[^]*Continued on profile two \(g2\)[^]*finished/);
  assert.deepEqual(runs, [['g1', undefined], ['g2', SID]]);
  assert.match(String(await x.g.sandboxes[0].files.read('/home/user/codex-home/config.toml')), /model = "g2"/);
});
