// Gives rented servers back on time: launchd or systemd runs `servers-cli.mjs due` every 5 minutes, also after a restart or
// sleep. It runs a copy of this program, because an npx folder or an uninstalled package can disappear while a server bills.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serversDir } from './hosts.mjs';

// Each settings folder has its own timer, so two of them do not replace each other's.
export const timerName = (env) => `tech.cloudycloud.servers${env.CLOUDY_CLOUD_CONFIG ? `.${createHash('sha256').update(serversDir(env)).digest('hex').slice(0, 8)}` : ''}`;
// systemctl --user needs XDG_RUNTIME_DIR, which is not set under cron, for example.
const run = (file, args) => new Promise((resolve) => execFile(file, args, { encoding: 'utf8', env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, ...process.env } }, (e, stdout, stderr) => resolve({ ok: !e, why: (stderr || e?.message || '').trim().slice(-200) })));
const xml = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const plistFile = (name) => join(homedir(), 'Library/LaunchAgents', `${name}.plist`);
const unitDir = () => join(homedir(), '.config/systemd/user');
const domain = () => `gui/${process.getuid()}`;

export const plist = (name, argv, env, log) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${argv.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
const quote = (s) => `"${String(s).replace(/[\\"]/g, '\\$&').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`;
export const units = (argv, env) => ({
  service: `[Unit]\nDescription=Give rented servers back on time\n[Service]\nType=oneshot\n${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}\n`).join('')}ExecStart=${argv.map(quote).join(' ')}\n`,
  timer: '[Unit]\nDescription=Give rented servers back on time\n[Timer]\nOnActiveSec=5min\nOnBootSec=1min\nOnUnitInactiveSec=5min\n[Install]\nWantedBy=timers.target\n',
});

export async function installTimer(env) {
  const NAME = timerName(env), dir = serversDir(env), program = join(dir, 'program'), log = join(dir, 'return.log'), from = dirname(fileURLToPath(import.meta.url));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (from !== join(program, 'src')) {
    // Complete before it replaces the one that servers may depend on now.
    const fresh = `${program}.${process.pid}`, old = `${fresh}.old`;
    try {
      cpSync(from, join(fresh, 'src'), { recursive: true });
      cpSync(join(from, '../package.json'), join(fresh, 'package.json'));
      if (existsSync(program)) renameSync(program, old);
      renameSync(fresh, program);
    } finally { if (!existsSync(program) && existsSync(old)) renameSync(old, program); for (const x of [fresh, old]) rmSync(x, { recursive: true, force: true }); }
  }
  const argv = [process.execPath, join(program, 'src/servers-cli.mjs'), 'due'];
  const vars = { HOME: homedir(), PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, ...(env.CLOUDY_CLOUD_CONFIG && { CLOUDY_CLOUD_CONFIG: env.CLOUDY_CLOUD_CONFIG }) };
  let r;
  if (process.platform === 'darwin') {
    const f = plistFile(NAME), text = plist(NAME, argv, vars, log);
    // One that runs with the same settings stays: between unloading and loading there is none.
    if (existsSync(f) && readFileSync(f, 'utf8') === text && (await run('launchctl', ['print', `${domain()}/${NAME}`])).ok) return;
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
    await run('launchctl', ['bootout', `${domain()}/${NAME}`]);
    for (let n = 0; n < 8 && !r?.ok; n++) { if (n) await new Promise((f) => setTimeout(f, 500)); r = await run('launchctl', ['bootstrap', domain(), f]); } // an old one can take a moment to go
  } else {
    const u = units(argv, vars);
    mkdirSync(unitDir(), { recursive: true });
    for (const x of ['service', 'timer']) writeFileSync(join(unitDir(), `${NAME}.${x}`), u[x]);
    const linger = await run('loginctl', ['enable-linger']); // otherwise it stops when you sign out
    await run('systemctl', ['--user', 'daemon-reload']);
    r = await run('systemctl', ['--user', 'enable', '--now', `${NAME}.timer`]);
    if (r.ok && !linger.ok) r = { ok: false, why: `the timer stops when you sign out, because loginctl enable-linger failed: ${linger.why}` };
  }
  if (!r.ok) throw new Error(`This computer could not be set up to give servers back by itself: ${r.why}`);
}

export async function removeTimer(env) {
  const NAME = timerName(env);
  if (process.platform === 'darwin') { rmSync(plistFile(NAME), { force: true }); await run('launchctl', ['bootout', `${domain()}/${NAME}`]); } // last: it ends this program when the timer started it
  else { await run('systemctl', ['--user', 'disable', '--now', `${NAME}.timer`]); for (const x of ['service', 'timer']) rmSync(join(unitDir(), `${NAME}.${x}`), { force: true }); }
}
