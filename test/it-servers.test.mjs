// The whole path of a rented server on real parts: SSH, the setup script, a microVM through the tunnel, the timer and the clean-up.
// The CI runner plays the rented server, because it is x86_64 with KVM. It changes the computer it runs on (users, firewall,
// services), so it runs only there.
import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '../src/config.mjs';
import { createProvider } from '../src/providers/host.mjs';
import { readServers } from '../src/servers-file.mjs';
import { createServers } from '../src/servers.mjs';
import { timerName } from '../src/return-timer.mjs';
import { closeTunnels } from '../src/tunnel.mjs';

const skip = !(process.env.GITHUB_ACTIONS && process.platform === 'linux' && existsSync('/dev/kvm')) && 'runs only in CI, on Linux with KVM';
const sudo = (script) => execFileSync('sudo', ['-n', 'bash', '-c', script], { encoding: 'utf8' }).trim();

test('rent, run a sandbox and give back, over real SSH', { skip, timeout: 900_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-it-servers-')), env = { ...process.env, CLOUDY_CLOUD_CONFIG: join(dir, 'env') };
  writeFileSync(env.CLOUDY_CLOUD_CONFIG, 'FAKE_API_KEY=k\nGH_TOKEN=ghp_fakefakefakefakefakefakefakefakefake\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-fakefakefakefakefakefake\n', { mode: 0o600 });
  const tarball = join(dir, execFileSync('npm', ['pack', '--silent', '--pack-destination', dir], { encoding: 'utf8' }).trim().split('\n').pop());
  sudo(`chmod 755 ${dir}; mkdir -p /run/sshd /root/.ssh; chmod 700 /root/.ssh; systemctl start ssh || /usr/sbin/sshd`);
  let server;
  const driver = {
    name: 'fake', currency: 'USD', minimumMinutes: 60, sshUser: 'root', keyNames: ['FAKE_API_KEY'],
    check: async () => ({ account: 'CI' }),
    types: async () => [{ type: 'runner', regions: ['ci'], cores: 2, memoryGb: 12, diskGb: 14, price: { hourly: 1, once: 0, extras: [] } }],
    order: async (o) => { execFileSync('sudo', ['-n', 'tee', '-a', '/root/.ssh/authorized_keys'], { input: `${o.sshPublicKey}\n` }); server = { id: '1', marker: o.marker, type: o.type, region: o.region, address: '127.0.0.1', state: 'running' }; return { id: '1' }; },
    find: async () => server, get: async () => server, list: async () => (server ? [server] : []), release: async () => { server = undefined; }, leftovers: async () => [],
  };
  const out = (s) => t.diagnostic(s);
  const servers = createServers(env, { driver: async () => driver, providers: ['fake'], pkg: tarball, tty: true, ask: async () => true, out });
  try {
    // The worker image of a new version is published after the merge. Until then the first setup fails at its test sandbox,
    // the last published image is loaded under the new version, and `resume` has to finish the setup.
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')), image = 'ghcr.io/dennisonbertram/cloudy-cloud-worker';
    const published = (() => { try { execFileSync('docker', ['manifest', 'inspect', `${image}:${version}`], { stdio: 'ignore' }); return true; } catch { return false; } })();
    if (published) await servers.rent({ provider: 'fake', type: 'runner', hours: 2 });
    else {
      await assert.rejects(servers.rent({ provider: 'fake', type: 'runner', hours: 2 }), /the test sandbox did not run[\s\S]*Next step: cloudycloud servers resume/);
      const last = execFileSync('npm', ['view', 'cloudycloud', 'version'], { encoding: 'utf8' }).trim(), ref = `cloudy-cloud-worker:${version}`;
      execFileSync('docker', ['pull', '-q', `${image}:${last}`]);
      execFileSync('docker', ['tag', `${image}:${last}`, ref]);
      sudo(`set -o pipefail; docker save ${ref} | runuser -u cloudycloud -- env -i HOME=/home/cloudycloud PATH=/home/cloudycloud/.local/bin:/usr/bin:/bin msb load`);
      await servers.resume(readServers(env).servers[0].name);
    }
    const [{ name, returnAt }] = readServers(env).servers;

    const p = createProvider(loadEnv(env));
    const box = await p.create({ labels: { purpose: 'cloudy-cloud', owner: 'it' }, envs: {}, ttlSeconds: 86_400 });
    assert.ok(box.id.startsWith(`${name}_cc-`));
    assert.ok(box.deleteAt < Date.parse(returnAt), 'the sandbox ends before the server is given back');
    const run = async (c) => (await box.commands.run(c, { timeoutMs: 60_000 })).stdout.trim();
    assert.match(await run('git --version'), /^git version/);
    assert.ok(!(await run('env')).includes('fakefake'), 'the sandbox must not see a key');
    await box.files.write('/tmp/a', 'hello');
    assert.equal(String(await box.files.read('/tmp/a')), 'hello');
    assert.equal((await servers.list()).servers[0].used, 1);
    const boot = await run('cat /proc/sys/kernel/random/boot_id');
    sudo('systemctl restart cloudycloud-host; sleep 3');
    assert.equal(await run('cat /proc/sys/kernel/random/boot_id'), boot, 'the sandbox survived a restart of the service');
    assert.match(sudo('ufw status'), /22\/tcp +ALLOW/);
    assert.doesNotMatch(sudo('ss -ltnH'), /(0\.0\.0\.0|\*|\[::\]):7717/);
    await box.kill();
    assert.equal((await p.list({ purpose: 'cloudy-cloud' })).length, 0);

    // Another computer at this address is refused before anything is sent.
    closeTunnels();
    const known = join(dir, 'servers', name, 'known_hosts'), good = readFileSync(known, 'utf8');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'other')]);
    writeFileSync(known, `127.0.0.1 ${readFileSync(join(dir, 'other.pub'), 'utf8')}`);
    const { down } = await createProvider(loadEnv(env)).survey();
    assert.match(down[0].error.message, /not the server that Cloudy Cloud set up/);
    writeFileSync(known, good);

    // The timer that is installed now finds the time reached and runs from its own copy of the program.
    const unit = execFileSync('systemctl', ['--user', 'cat', `${timerName(env)}.service`], { encoding: 'utf8', env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, ...process.env } });
    assert.match(unit, /servers\/program\/src\/servers-cli\.mjs" "due"/);
    const due = JSON.parse(readFileSync(join(dir, 'servers', 'servers.json'), 'utf8'));
    assert.equal(due.servers[0].state, 'ready');

    await servers.release(name);
    assert.equal(server, undefined);
    assert.deepEqual(readServers(env).servers, []);
    assert.equal(sudo('ls -d /home/cloudycloud 2>/dev/null || true'), '', 'nothing of yours is left on the disk');
    assert.equal(sudo("pgrep -u cloudycloud -a || true"), '');
  } finally {
    closeTunnels();
    try { t.diagnostic(sudo('journalctl -u cloudycloud-host --no-pager | tail -30')); } catch { /* logs only */ }
  }
});
