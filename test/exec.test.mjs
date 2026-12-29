import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { executeRemoteArgv, main as execMain, parseExecArgs } from '../src/exec.mjs';
import { currentRepo } from '../src/config.mjs';
import { parse as parseRunArgs } from '../src/run.mjs';
import { classifyCreateFailure } from '../src/create-routing.mjs';

const run = promisify(execFile);

async function localRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'cc-exec-repo-'));
  await run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await run('git', ['config', 'user.name', 'exec test'], { cwd: dir });
  await run('git', ['config', 'user.email', 'exec@test.invalid'], { cwd: dir });
  await (await import('node:fs/promises')).writeFile(join(dir, 'tracked.txt'), 'initial\n');
  await run('git', ['add', 'tracked.txt'], { cwd: dir });
  await run('git', ['commit', '-qm', 'initial'], { cwd: dir });
  return dir;
}

function provider({ transportLoss = false, createError, name = 'fake', duplicateMatches = false, deleteAt, hasShell = true } = {}) {
  const home = join(tmpdir(), `cc-exec-machine-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const state = { createAttempts: 0, created: 0, deleted: 0, commands: 0, calls: [], labels: undefined, sandbox: undefined, writes: [], secretWrites: [] };
  const adapter = {
    name,
    caps: { machineKinds: ['linux'], uploadMaxBytes: 10_000_000, maxTtlSeconds: 86_400, hasEgressPolicy: true, hasShell },
    async create(options) {
      state.createAttempts++;
      if (createError && !createError.afterAllocation) throw Object.assign(new Error(createError.message ?? 'create refused'), createError);
      state.created++;
      state.labels = options.labels;
      await mkdir(home, { recursive: true });
      const put = (list) => async (path, bytes) => { list.push(path); await mkdir(join(path, '..'), { recursive: true }).catch(() => {}); const { writeFile } = await import('node:fs/promises'); await writeFile(path, bytes); };
      const sandbox = {
        id: 'same-id', home, deleteAt,
        kill: async () => { await adapter.delete(); },
        files: { write: put(state.writes), writeSecret: put(state.secretWrites) },
        commands: { async run(cmd, opts = {}) {
          state.commands++;
          state.calls.push({ cmd, opts });
          try {
            const result = await run('sh', ['-c', cmd], { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
            opts.onStdout?.(result.stdout);
            opts.onStderr?.(result.stderr);
            if (transportLoss && state.commands === 2) throw Object.assign(new Error('connection dropped after command ran'), { code: 'transient', stdout: result.stdout, stderr: result.stderr });
            return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
          } catch (error) {
            if (error?.code === 'transient') throw error;
            const exitCode = Number.isInteger(error.code) ? error.code : 1;
            opts.onStdout?.(error.stdout ?? '');
            opts.onStderr?.(error.stderr ?? '');
            throw Object.assign(error, { exitCode, stdout: error.stdout ?? '', stderr: error.stderr ?? '' });
          }
        } },
      };
      state.sandbox = sandbox;
      if (createError) throw Object.assign(new Error(createError.message ?? 'create response lost'), createError);
      return sandbox;
    },
    async delete() { state.deleted++; await rm(home, { recursive: true, force: true }); },
    async list(labels) {
      if (!state.labels || !Object.entries(labels).every(([k, v]) => state.labels[k] === v)) return [];
      const row = { id: 'same-id', labels: state.labels };
      return duplicateMatches ? [row, { id: 'other-id', labels: state.labels }] : [row];
    },
    async connect() { return state.sandbox; },
  };
  return { adapter, state, home };
}

async function invoke(repo, instance, argv, extras = {}) {
  const home = await mkdtemp(join(tmpdir(), 'cc-exec-home-'));
  const env = { HOME: home, CLOUDY_CLOUD_CONFIG: join(home, 'missing-env') };
  try {
    return await executeRemoteArgv(argv, { repo, providers: [instance.adapter], env, ...extras });
  } finally { await rm(home, { recursive: true, force: true }); }
}

test('exec parses the command boundary and validates timeout', () => {
  assert.deepEqual(parseExecArgs(['--repo', '.', '--timeout', '9', '--', 'printf', '%s', 'a b']), {
    repo: '.', timeout: 9, json: false, argv: ['printf', '%s', 'a b'],
  });
  assert.throws(() => parseExecArgs(['--repo', '.', '--timeout', '0', '--', 'true']), /--timeout/);
});

test('shared create routing preserves message-based provider refusal classification', () => {
  assert.equal(classifyCreateFailure(new Error('provider says rate_limited')), 'next');
  assert.equal(classifyCreateFailure(new Error('quota_exceeded')), 'next');
  assert.equal(classifyCreateFailure(new Error('unexpected transport failure')), undefined);
});

test('create routing honors an explicit transient code before message text', () => {
  const transient = (message) => Object.assign(new Error(message), { code: 'transient' });
  assert.equal(classifyCreateFailure(transient('the create request was dropped; response mentioned quota_exceeded')), 'reconcile');
  assert.equal(classifyCreateFailure(Object.assign(new Error('retry timed out during rate_limited backoff'), { code: 'create_unknown' })), 'reconcile');
  assert.equal(classifyCreateFailure(Object.assign(new Error('rate_limited'), { code: 'rate_limited' })), 'next');
});

test('exec preserves literal argv, streams both streams, and deletes a verified clean machine', async () => {
  const repo = await localRepo(), instance = provider();
  const streamed = { out: '', err: '' };
  try {
    const result = await invoke(repo, instance, [
      'node', '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write("early-stderr")',
      'a; touch PWNED', '$(touch PWNED)',
    ], { stdout: (chunk) => { streamed.out += chunk; }, stderr: (chunk) => { streamed.err += chunk; } });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.exit_code, 0);
    assert.equal(result.preserve_machine, false);
    assert.equal(instance.state.deleted, 1);
    assert.equal(streamed.out, '["a; touch PWNED","$(touch PWNED)"]');
    assert.equal(streamed.err, 'early-stderr');
    assert.equal(result.stderr_streamed, true);
    await assert.rejects(readFile(join(instance.home, 'repo', 'PWNED')));
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec returns the exact nonzero code and cleans an unchanged workspace', async () => {
  const repo = await localRepo(), instance = provider();
  try {
    const result = await invoke(repo, instance, ['node', '-e', 'process.exit(37)']);
    assert.equal(result.status, 'failed');
    assert.equal(result.exit_code, 37);
    assert.equal(result.workspace_dirty, false, JSON.stringify(result));
    assert.equal(result.workspace_changed, false);
    assert.equal(result.preserve_machine, false);
    assert.equal(instance.state.deleted, 1);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec prints the log of a failing Instabox-style command once (merged log in stdout, stderr empty)', async () => {
  const repo = await localRepo(), instance = provider();
  const create = instance.adapter.create;
  instance.adapter.create = async (o) => {
    const sandbox = await create(o), real = sandbox.commands.run;
    // Instabox background jobs return one merged log: it streams as stdout and the failure carries no stderr.
    sandbox.commands.run = (cmd, opts = {}) => /; s=\$\?;/.test(cmd)
      ? (async () => { await opts.onStdout?.('out-ok\nerr-ok\n'); throw Object.assign(new Error('exit 1'), { exitCode: 1, stdout: 'out-ok\nerr-ok\n', stderr: '' }); })()
      : real(cmd, opts);
    return sandbox;
  };
  const streamed = { out: '', err: '' };
  try {
    const result = await invoke(repo, instance, ['sh', '-c', 'true'], { stdout: (c) => { streamed.out += c; }, stderr: (c) => { streamed.err += c; } });
    assert.equal(result.exit_code, 1);
    assert.equal(streamed.out, 'out-ok\nerr-ok\n');
    assert.equal(streamed.err, '');
    assert.equal(result.stdout, 'out-ok\nerr-ok\n');
    assert.equal(result.stderr, '');
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec bounds captured output while continuing to stream the full stdout', async () => {
  const repo = await localRepo(), instance = provider();
  let streamed = 0;
  try {
    const result = await invoke(repo, instance, ['node', '-e', 'process.stdout.write("x".repeat(140000))'], {
      stdout: (chunk) => { streamed += Buffer.byteLength(chunk); },
    });
    assert.equal(result.output_truncated, true);
    assert.equal(streamed, 140000);
    assert.ok(Buffer.byteLength(result.stdout) <= 131_072 + 100);
    assert.match(result.stdout, /output truncated/);
    assert.equal(instance.state.deleted, 1);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec keeps dirty work and a clean new commit for inspection', async () => {
  const repo = await localRepo(), dirty = provider(), committed = provider();
  try {
    const dirtyResult = await invoke(repo, dirty, ['node', '-e', "require('fs').writeFileSync('new.txt','work')"]);
    assert.equal(dirtyResult.status, 'completed');
    assert.equal(dirtyResult.error, false);
    assert.equal(dirtyResult.workspace_dirty, true, JSON.stringify(dirtyResult));
    assert.equal(dirtyResult.preserve_machine, true);
    assert.equal(dirty.state.deleted, 0);
    assert.equal(dirtyResult.owner.selector, 'fake:same-id');
    assert.match(dirtyResult.action, /cloudycloud shell 'fake:same-id'/);
    assert.equal(dirtyResult.cleanup_command, "cloudycloud machines stop 'fake:same-id'");

    const commitResult = await invoke(repo, committed, [
      'sh', '-c', 'echo committed > new.txt && git add new.txt && git -c user.name=exec -c user.email=exec@test.invalid commit -qm saved',
    ]);
    assert.equal(commitResult.workspace_dirty, false);
    assert.equal(commitResult.workspace_changed, true);
    assert.equal(commitResult.preserve_machine, true);
    assert.equal(committed.state.deleted, 0);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(dirty.home, { recursive: true, force: true }), rm(committed.home, { recursive: true, force: true })]); }
});

test('exec keeps the machine when the command adds a linked worktree with a commit', async () => {
  const repo = await localRepo(), instance = provider();
  try {
    const result = await invoke(repo, instance, [
      'sh', '-c', 'git worktree add ../linked --detach && cd ../linked && git -c user.name=x -c user.email=x@x commit -qm linked-work --allow-empty',
    ]);
    assert.equal(result.preserve_machine, true, JSON.stringify(result));
    assert.equal(instance.state.deleted, 0);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(instance.home, { recursive: true, force: true })]); }
});

test('exec never puts argv or the snapshot bundle in a provider command string', async () => {
  const repo = await localRepo(), instance = provider();
  try {
    const result = await invoke(repo, instance, ['node', '-e', 'process.stdout.write("ok")', 'sk-literal-credential-9']);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    for (const { cmd } of instance.state.calls) assert.ok(!cmd.includes('sk-literal-credential-9'), `argv leaked into a command string: ${cmd}`);
    assert.ok(instance.state.secretWrites.some((p) => p.endsWith('/in.bundle')), 'the snapshot bundle must use the upload-only write route');
    assert.ok(instance.state.secretWrites.some((p) => p.includes('exec-argv')), 'the argv file must use the upload-only write route');
    assert.ok(!instance.state.writes.some((p) => p.endsWith('/in.bundle') || p.includes('exec-argv')), 'secret material must not use the plain write route when writeSecret exists');
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('CLI returns zero and prints the locator when a successful command leaves dirty work', async () => {
  const repo = await localRepo(), instance = provider();
  const output = { out: '', err: '' };
  try {
    const code = await execMain(['--repo', repo, '--', 'node', '-e', "require('fs').writeFileSync('new.txt','work')"], {
      providers: [instance.adapter],
      env: { HOME: tmpdir(), CLOUDY_CLOUD_CONFIG: join(tmpdir(), 'missing-exec-env') },
      writeOut: (text) => { output.out += text; },
      writeErr: (text) => { output.err += text; },
    });
    assert.equal(code, 0);
    assert.match(output.err, /cloudycloud shell 'fake:same-id'/);
    assert.equal(instance.state.deleted, 0);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(instance.home, { recursive: true, force: true })]); }
});

test('exec retains the machine when a command transport drops after the command ran', async () => {
  const repo = await localRepo(), instance = provider({ transportLoss: true });
  try {
    const result = await invoke(repo, instance, ['node', '-e', 'process.stdout.write("ran")']);
    assert.equal(result.error, true);
    assert.equal(result.exit_code, null);
    assert.equal(result.preserve_machine, true);
    assert.equal(instance.state.deleted, 0);
    assert.match(result.action, /fake:same-id/);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec advances after a definite create refusal and runs on the next eligible provider', async () => {
  const repo = await localRepo();
  const refused = provider({ name: 'first', createError: { code: 'no_key', message: 'missing provider key' } });
  const ready = provider({ name: 'second' });
  try {
    const result = await executeRemoteArgv(['node', '-e', 'process.stdout.write("ok")'], {
      repo, providers: [refused.adapter, ready.adapter], env: { HOME: tmpdir(), CLOUDY_CLOUD_CONFIG: join(tmpdir(), 'missing-exec-env') },
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.provider, 'second');
    assert.equal(refused.state.createAttempts, 1);
    assert.equal(ready.state.createAttempts, 1);
    assert.equal(ready.state.deleted, 1);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec refuses duplicate matches after an uncertain create and returns provider-qualified locators', async () => {
  const repo = await localRepo();
  const uncertain = provider({ name: 'first', createError: { code: 'transient', afterAllocation: true }, duplicateMatches: true });
  const next = provider({ name: 'second' });
  try {
    const result = await executeRemoteArgv(['true'], {
      repo, providers: [uncertain.adapter, next.adapter], env: { HOME: tmpdir(), CLOUDY_CLOUD_CONFIG: join(tmpdir(), 'missing-exec-env') },
    });
    assert.equal(result.error, true);
    assert.equal(result.preserve_machine, true);
    assert.equal(uncertain.state.createAttempts, 1);
    assert.equal(next.state.createAttempts, 0);
    assert.deepEqual(result.owners.map((owner) => owner.selector), ['first:same-id', 'first:other-id']);
    assert.match(result.action, /cloudycloud machines ls/);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(uncertain.home, { recursive: true, force: true })]); }
});

test('exec makes the argv file private and removes it (and the bundle) when the command ends', async () => {
  const repo = await localRepo(), instance = provider();
  try {
    // The leftover file keeps the machine, so the removal is checked on a retained machine.
    const result = await invoke(repo, instance, ['node', '-e', "require('fs').writeFileSync('left.txt','work'); process.exit(37)"]);
    assert.equal(result.exit_code, 37);
    assert.equal(result.preserve_machine, true);
    const setup = instance.state.calls.find(({ cmd }) => cmd.includes('git init -q repo'))?.cmd;
    assert.match(setup ?? '', /chmod 600 .*exec-argv\.sh/, 'the uploaded argv script is locked down before the command runs');
    await assert.rejects(readFile(join(instance.home, 'exec-argv.sh')), 'the argv script must not survive the command');
    await assert.rejects(readFile(join(instance.home, 'in.bundle')), 'the uploaded bundle must not survive the command');
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(instance.home, { recursive: true, force: true })]); }
});

test('exec keeps the machine when the command leaves only ignored build output', async () => {
  const repo = await localRepo();
  await (await import('node:fs/promises')).writeFile(join(repo, '.gitignore'), '*.log\n');
  await run('git', ['add', '.gitignore'], { cwd: repo });
  await run('git', ['commit', '-qm', 'ignore logs'], { cwd: repo });
  const instance = provider();
  try {
    const result = await invoke(repo, instance, ['node', '-e', "require('fs').writeFileSync('build.log','artifact')"]);
    assert.equal(result.workspace_dirty, true, `ignored output must count as work: ${JSON.stringify(result)}`);
    assert.equal(result.preserve_machine, true);
    assert.equal(instance.state.deleted, 0);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(instance.home, { recursive: true, force: true })]); }
});

test('exec deletes a sandbox whose granted lifetime cannot cover the command and tries the next provider', async () => {
  const repo = await localRepo();
  const short = provider({ name: 'short', deleteAt: Date.now() + 5_000 }); // granted 5 s against a 2,100 s default
  const ready = provider({ name: 'ready' });
  try {
    const result = await executeRemoteArgv(['node', '-e', 'process.stdout.write("ok")'], {
      repo, providers: [short.adapter, ready.adapter], env: { HOME: tmpdir(), CLOUDY_CLOUD_CONFIG: join(tmpdir(), 'missing-exec-env') },
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.provider, 'ready');
    assert.equal(short.state.deleted, 1, 'the too-short sandbox was deleted before moving on');
    assert.equal(short.state.commands, 0, 'no command ran on the expiring sandbox');
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('exec tells the truth when a retained machine has no shell', async () => {
  const repo = await localRepo(), instance = provider({ hasShell: false, name: 'noshell' });
  try {
    const result = await invoke(repo, instance, ['node', '-e', "require('fs').writeFileSync('left.txt','work')"]);
    assert.equal(result.preserve_machine, true);
    assert.match(result.action, /no shell/);
    assert.doesNotMatch(result.action, /cloudycloud shell/);
    assert.match(result.action, /noshell:same-id/);
    assert.match(result.cleanup_command, /cloudycloud machines stop 'noshell:same-id'/);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(instance.home, { recursive: true, force: true })]); }
});

test('without --repo, run and exec use the repository around the current folder', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cc-repo-'))), repo = join(base, 'app '); // git prints the trailing space
  mkdirSync(join(repo, 'src/deep'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  assert.equal(currentRepo(join(repo, 'src/deep')), repo);
  const cwd = process.cwd();
  try {
    process.chdir(join(repo, 'src/deep'));
    assert.equal(parseExecArgs(['--', 'true']).repo, repo);
    assert.equal(parseRunArgs(['hi']).repo, repo);
  } finally { process.chdir(cwd); }
});

test('exec refuses a --repo that is a subfolder of a repository, before creating any machine', async () => {
  const repo = await localRepo(), instance = provider();
  try {
    const sub = join(repo, 'pkg');
    mkdirSync(sub);
    await assert.rejects(invoke(sub, instance, ['true']), /--repo must name the root of a git repository/);
    assert.equal(instance.state.createAttempts, 0);
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(instance.home, { recursive: true, force: true })]); }
});

test('exec sends only the latest files, in parts, when the full history is over the upload limit', async () => {
  const repo = await localRepo();
  const { writeFile } = await import('node:fs/promises');
  const { randomBytes } = await import('node:crypto');
  const instance = provider();
  instance.adapter.caps.uploadMaxBytes = 5 * 1024 * 1024;
  try {
    await writeFile(join(repo, 'old.bin'), randomBytes(3 * 1024 * 1024));
    await run('git', ['add', '-A'], { cwd: repo });
    await run('git', ['commit', '-qm', 'old'], { cwd: repo });
    await writeFile(join(repo, 'old.bin'), randomBytes(5 * 1024 * 1024));
    await run('git', ['commit', '-qam', 'new'], { cwd: repo });
    await writeFile(join(repo, 'tracked.txt'), 'uncommitted\n');
    const result = await executeRemoteArgv(['sh', '-c', 'cat tracked.txt; wc -c < old.bin; git rev-list --count HEAD; ls -A ..'], { repo, env: {}, providers: [instance.adapter] });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.match(result.stdout, /^uncommitted\n\s*5242880\n\s*1\n/);
    assert.match(result.history, /only the latest commit/);
    assert.equal(instance.state.secretWrites.filter((p) => /in\.bundle\.\d{4}$/.test(p)).length, 2);
    assert.doesNotMatch(result.stdout, /in\.bundle\.\d/, 'the parts are removed once joined');
    assert.equal(instance.state.deleted, 1);
    const before = instance.state.created;
    await assert.rejects(executeRemoteArgv(['true'], { repo, env: {}, providers: [instance.adapter], latestOnlyMax: 1024 }), /tracked files of this repo are too large[^]*Nothing was started[^]*Next step:/);
    assert.equal(instance.state.created, before);
  } finally { await rm(repo, { recursive: true, force: true }); await rm(instance.home, { recursive: true, force: true }); }
});

test('installed packages do not keep a machine, build output next to them does', async () => {
  const repo = await localRepo();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(repo, '.gitignore'), 'node_modules/\ndist/\n');
  await run('git', ['add', '-A'], { cwd: repo });
  await run('git', ['commit', '-qm', 'ignore'], { cwd: repo });
  try {
    for (const [cmd, dirty] of [['mkdir -p node_modules/x app/node_modules/y && touch node_modules/x/a app/node_modules/y/b', false], ['mkdir -p node_modules/x dist && touch node_modules/x/a dist/out.js', true]]) {
      const instance = provider();
      const result = await executeRemoteArgv(['sh', '-c', cmd], { repo, env: {}, providers: [instance.adapter] });
      assert.equal(result.workspace_dirty, dirty, cmd);
      assert.equal(instance.state.deleted, dirty ? 0 : 1);
      await rm(instance.home, { recursive: true, force: true });
    }
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('jobs that start together wait for each other\'s git index lock', async () => {
  const { stashCreate } = await import('../src/snapshot.mjs');
  const { writeFile } = await import('node:fs/promises');
  const repo = await localRepo(), lock = join(repo, '.git', 'index.lock');
  await writeFile(join(repo, 'tracked.txt'), 'edited\n');
  await writeFile(lock, '');
  setTimeout(() => rm(lock), 150);
  const git = (cwd, ...args) => run('git', args, { cwd }).then((r) => r.stdout.trim());
  const sha = await stashCreate(git, repo);
  assert.equal(await git(repo, 'show', `${sha}:tracked.txt`), 'edited');
});
