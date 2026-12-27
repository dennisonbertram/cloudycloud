import { randomBytes } from 'node:crypto';

// The live test of a sandbox provider: start one sandbox, use it the way a job does, delete it and see that it is gone.
export async function testProvider(p, onStep = () => {}, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, signal } = {}) {
  const agent = `test-${randomBytes(4).toString('hex')}`; // finds the sandbox when the answer to its creation was lost
  const stopped = new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('it was cancelled')), { once: true }));
  stopped.catch(() => {});
  let step, box;
  const run = async (name, fn) => { step = name; const t = now(), r = await (name === 'start' ? fn() : Promise.race([fn(), stopped])); onStep(name, now() - t); return r; };
  const expect = (ok, what) => { if (!ok) throw new Error(what); };
  const gone = async (id) => {
    for (let n = 0; ; n++) {
      if (!(await p.list({ purpose: 'cloudy-cloud' }, { onError: (e) => { throw e; } })).some((m) => m.id === id && m.status !== 'stopped')) return;
      if (n === 15) throw new Error('the sandbox is still listed after it was deleted');
      await sleep(2000);
    }
  };
  try {
    box = await run('start', () => p.create({ image: 'agent-browser', envs: {}, labels: { purpose: 'cloudy-cloud', role: 'provider-test', agent }, signal, ttlSeconds: 600, includeGithubToken: false }));
    await run('command', async () => expect((await box.commands.run('echo cloudy-$((40 + 2))', { timeoutMs: 60_000 })).stdout.trim() === 'cloudy-42', 'the command gave a wrong answer'));
    await run('file', async () => { const f = `${box.home}/cc-test.txt`; await box.files.write(f, 'hello ☁'); expect(Buffer.from(await box.files.read(f)).toString() === 'hello ☁', 'the file came back changed'); });
    await run('git', async () => expect(/^git version/.test((await box.commands.run('git --version', { timeoutMs: 60_000 })).stdout), 'git is not installed there'));
    await run('delete', async () => { await box.kill(); await gone(box.id); });
  } catch (e) {
    const at = step;
    const id = box?.id ?? e.machineId ?? (await p.list({ purpose: 'cloudy-cloud' }).catch(() => [])).find((m) => m.labels?.agent === agent)?.id;
    let left;
    if (id) try { await p.delete(id); await gone(id); } catch { left = id; }
    throw Object.assign(new Error(e.message), { code: e.code, step: at, left });
  }
}
