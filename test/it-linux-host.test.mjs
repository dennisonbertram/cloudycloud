// The host provider on x86_64 Linux with KVM, under systemd. Spike.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const sh = (c, o = {}) => { console.log(`$ ${c}`); const t = Date.now(); try { const r = execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: '/bin/bash', timeout: 600_000, ...o }); console.log(r.trim(), `(${Date.now() - t} ms)`); return r; } catch (e) { console.log('FAILED', e.status, e.stdout, e.stderr); throw e; } };
test('host on Linux', { skip: !(process.platform === 'linux' && existsSync('/dev/kvm')) && 'needs Linux with KVM', timeout: 1_100_000 }, async () => {
  sh('ls -l /dev/kvm; nproc; free -g | sed -n 2p; df -h / | tail -1; lsb_release -d; sudo chmod 666 /dev/kvm');
  sh('./bin/cloudy-cloud host start --slots 2');
  writeFileSync('/tmp/cchost.service', `[Service]\nUser=${process.env.USER}\nEnvironment=HOME=${process.env.HOME}\nEnvironment=PATH=${process.env.PATH}\nExecStart=${process.execPath} ${process.cwd()}/src/host-server.mjs\nRestart=always\nKillMode=process\nLimitNOFILE=65536\n[Install]\nWantedBy=multi-user.target\n`);
  sh('sudo cp /tmp/cchost.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now cchost; sleep 4; systemctl is-active cchost');
  try {
    sh('./bin/cloudy-cloud host add --local; ./bin/cloudy-cloud host ls');
    const { loadProvider } = await import('../src/providers/index.mjs');
    const { loadEnv } = await import('../src/config.mjs');
    const p = await loadProvider({ ...loadEnv(process.env), GH_TOKEN: `ghp_${'fake'.repeat(9)}`, CLOUDY_CLOUD_PROVIDER: 'host', CLOUDY_CLOUD_PROVIDERS: 'host' });
    let t = Date.now();
    const b = await p.create({ labels: { purpose: 'cloudy-cloud', owner: 'spike' }, envs: {}, ttlSeconds: 900 });
    console.log('created', b.id, Date.now() - t, 'ms');
    const run = async (x, c) => (await x.commands.run(c, { timeoutMs: 60_000 })).stdout.trim();
    console.log(await run(b, 'uname -a; git --version; node -v; echo token=$GH_TOKEN; curl -sS -o /dev/null -w "api %{http_code}\\n" https://api.github.com; curl -sS -m 5 http://169.254.169.254/; echo meta=$?'));
    assert.ok(!(await run(b, 'env')).includes('fakefake'), 'the guest must not see the token');
    const boot = await run(b, 'cat /proc/sys/kernel/random/boot_id');
    sh('sudo systemctl restart cchost; sleep 4');
    assert.equal(await run(await p.connect(b.id), 'cat /proc/sys/kernel/random/boot_id'), boot, 'the microVM survived the restart');
    await p.delete(b.id);
    assert.equal((await p.list({ purpose: 'cloudy-cloud' })).length, 0);
  } finally { try { sh('sudo journalctl -u cchost --no-pager | tail -30; ~/.local/bin/msb --version; ~/.local/bin/msb ls; sudo systemctl disable --now cchost'); } catch { /* logs only */ } }
});
