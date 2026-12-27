#!/usr/bin/env node
// `cloudycloud host ...`: run sandboxes on your own computers. On the computer that runs them: start, code, status, revoke, stop.
// On the computer you work on: add, list, keys, rm.
import { execFile } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { helpText } from './cli-help.mjs';
import { loadEnv, savedEnv } from './config.mjs';
import { serve, defaultSlots, VERSION } from './host-server.mjs';
import { formatHosts, HOST_NAME, newCode, parseHosts, PORT, readCode, readState, stateFile, tailscaleAddress, updateState } from './hosts.mjs';
import { providerNames } from './providers/index.mjs';
import { call, createProvider } from './providers/host.mjs';
import { createProvider as microsandbox, resolveMsbBin } from './providers/microsandbox.mjs';
import { keepsKeysOff, listSet, loadOne, saveProviders, writeSettings } from './providers-cli.mjs';
import { makeInput } from './self-hosted-setup.mjs';

const LABEL = 'tech.cloudycloud.host';
const SERVER = fileURLToPath(new URL('./host-server.mjs', import.meta.url));
const CLAUDE = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const stop = (message, next) => { throw new Error(next ? `${message}\nNext step: ${next}` : message); };
const run = (file, args, opts) => new Promise((resolve) => execFile(file, args, { encoding: 'utf8', maxBuffer: 2 ** 24, ...opts }, (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr })));

const running = async (port) => { try { await call({ name: 'this computer', address: '127.0.0.1', port }, 'GET', '/v1/host', { connectMs: 1000, timeoutMs: 5000 }); return true; } catch (e) { return e.status === 401 || e.code === 'no_key'; } };

// ---- on the computer that runs the sandboxes ----

const xml = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function plist({ node, server, env, log }) {
  const vars = Object.entries(env).filter(([, v]) => v).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(server)}</string></array>
<key>EnvironmentVariables</key><dict>${vars}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>LimitLoadToSessionType</key><array><string>Aqua</string><string>Background</string></array>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}
const plistFile = () => join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const domains = () => [`gui/${process.getuid()}`, `user/${process.getuid()}`]; // the second works without anyone at the screen
async function unload() { for (const d of domains()) await run('launchctl', ['bootout', `${d}/${LABEL}`]); }

async function installService(env, port) {
  const log = join(dirname(stateFile(env)), 'host.log');
  const text = plist({ node: process.execPath, server: SERVER, log, env: { HOME: homedir(), PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, CLOUDY_CLOUD_CONFIG: env.CLOUDY_CLOUD_CONFIG, CLOUDY_CLOUD_MSB_BIN: env.CLOUDY_CLOUD_MSB_BIN } });
  // A restart ends the commands that are running, so a service that is already right (a new slot count, for example) stays up.
  let saved;
  try { saved = readFileSync(plistFile(), 'utf8'); } catch { /* first start */ }
  if (saved === text && readState(env).running === VERSION && await running(port)) return;
  await unload();
  mkdirSync(dirname(plistFile()), { recursive: true });
  closeSync(openSync(log, 'a', 0o600));
  writeFileSync(plistFile(), text);

  let last;
  for (let i = 0; i < 8; i++) { // a service that was just stopped can take a moment to go
    for (const d of domains()) { last = await run('launchctl', ['bootstrap', d, plistFile()]); if (last.code === 0) break; }
    if (last.code === 0) break;
    await nap(500);
  }
  if (last.code !== 0) stop(`The background service could not be installed: ${last.stderr.trim()}`, 'run it in this terminal instead: cloudycloud host serve');
  for (let i = 0; i < 40; i++) { if (await running(port)) return; await nap(250); }
  stop('The background service did not start.', `read the end of ${log}`);
}

function printCode(ctx, port) {
  const address = tailscaleAddress(), name = hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '') || 'host';
  if (!address) {
    ctx.out('This computer is not connected to Tailscale, so only it can use its sandboxes.\nTo use them here, run:\n\n  cloudycloud host add --local\n\nTo use them from another computer, connect both to Tailscale, then run here:\n\n  cloudycloud host code');
    return;
  }
  ctx.out(`On the computer you work on, run this within 10 minutes:\n\n  cloudycloud host add ${name} ${newCode(ctx.env, address, port)}\n\nTo use the sandboxes on this computer itself, run:\n\n  cloudycloud host add --local`);
}

async function start(ctx, args) {
  const env = ctx.env;
  let slots;
  if (args.length) {
    if (args[0] !== '--slots' || args.length !== 2 || !/^[1-9]\d{0,2}$/.test(args[1])) stop('host start takes only --slots NUMBER.', 'cloudycloud host start --slots 8');
    slots = Number(args[1]);
  }
  if (process.platform === 'darwin' && process.arch !== 'arm64') stop('Running sandboxes on a Mac needs Apple silicon, and this Mac has an Intel processor.');
  if (!resolveMsbBin(env)) {
    ctx.out('Installing microsandbox, the program that runs the sandboxes (free, open source)...');
    const r = await run('/bin/sh', ['-c', 'set -e; f=$(mktemp); trap \'rm -f "$f"\' EXIT; curl -fsSL https://install.microsandbox.dev -o "$f"; sh "$f"']);
    if (!resolveMsbBin(env)) stop(`microsandbox could not be installed: ${(r.stderr || r.stdout).trim().slice(-300)}`, 'install it from https://microsandbox.dev, then run: cloudycloud host start');
  }
  updateState(env, (s) => { s.port ||= PORT; if (slots) s.slots = slots; s.slots ||= defaultSlots(); });
  const { port, slots: n } = readState(env);
  const provider = microsandbox({ ...env, CLOUDY_CLOUD_MSB_SLOTS: String(n) });
  ctx.out('Getting the worker image and starting a test sandbox. The first time this can take a few minutes...');
  await provider.ensureImage();
  if ((await provider.usage()).used < n) {
    const box = await provider.create({ labels: { purpose: 'cloudy-cloud', role: 'host-test' }, ttlSeconds: 600, includeGithubToken: false });
    try { await box.commands.run('git --version && claude --version', { timeoutMs: 120_000 }); } finally { await box.kill(); }
  }
  if (process.platform !== 'darwin') {
    ctx.out(`Ready: ${n} sandboxes at once. Now keep this command running, for example as a systemd service:\n\n  cloudycloud host serve\n\nThen, in another terminal, run: cloudycloud host code`);
    return 0;
  }
  await installService(env, port);
  ctx.out(`This computer is ready to run ${n} sandboxes at once. It stays awake while the service runs, and the service starts again after a restart, when you log in.\nChange the number with: cloudycloud host start --slots NUMBER\n`);
  printCode(ctx, port);
  return 0;
}

async function status(ctx) {
  const s = readState(ctx.env), on = await running(s.port || PORT);
  ctx.out(on ? 'The host service is running.' : 'The host service is not running.\nNext step: cloudycloud host start');
  if (on) {
    const u = await microsandbox({ ...ctx.env, CLOUDY_CLOUD_MSB_SLOTS: String(s.slots || defaultSlots()) }).usage();
    ctx.out(`Sandboxes: ${u.used} of ${u.slots} in use.\nReachable at: ${tailscaleAddress() ?? 'this computer only (Tailscale is not connected)'}`);
  }
  ctx.out(s.clients.length ? `Registered computers:\n${s.clients.map((c) => `  ${c.name}  since ${c.added.slice(0, 10)}`).join('\n')}` : 'No computer is registered.');
  return on ? 0 : 1;
}

function revoke(ctx, [name]) {
  if (!name) stop('Name the computer to remove.', 'cloudycloud host status lists them');
  const n = updateState(ctx.env, (s) => { const before = s.clients.length; s.clients = s.clients.filter((c) => c.name !== name); return before - s.clients.length; });
  if (!n) stop('No registered computer has that name.', 'cloudycloud host status lists them');
  ctx.out(`Removed ${name}. It can no longer use this host. Its running sandboxes stay until their deadline.`);
  return 0;
}

// ---- on the computer you work on ----


export function missingKeys(env) {
  const out = [];
  if (!env.GH_TOKEN) out.push('GH_TOKEN');
  if (!CLAUDE.some((k) => env[k])) out.push(CLAUDE[0]);
  return out;
}

export async function keys(ctx, { again = true } = {}) {
  const env = loadEnv(ctx.env), need = again ? ['GH_TOKEN', CLAUDE[0]] : missingKeys(env);
  if (!need.length) return 0;
  if (!ctx.tty) {
    ctx.out(`Still needed before a job can run: ${need.map((k) => (k === 'GH_TOKEN' ? 'a GitHub token' : 'a Claude token')).join(' and ')}.\nNext step: in a terminal, run cloudycloud host keys`);
    return 0;
  }
  ctx.out('Your keys are saved on this computer and sent to a host only while it starts a sandbox. The sandbox itself sees a placeholder.');
  const inp = makeInput(ctx.stdin, ctx.stdout), set = {};
  try {
    if (need.includes('GH_TOKEN')) {
      const v = (await inp.line(`  > Paste a GitHub token that can push to your repos (nothing shows as you paste${env.GH_TOKEN ? '; Enter keeps the saved one' : ''}): `, true)).replace(/\s+/g, '');
      if (v && !/^(gh[a-z]_|github_pat_)[A-Za-z0-9_]{20,}$/.test(v)) stop('That does not look like a GitHub token, so nothing was saved.', 'cloudycloud host keys');
      if (v) set.GH_TOKEN = v;
    }
    if (need.includes(CLAUDE[0])) {
      const v = (await inp.line(`  > Paste a Claude token; "claude setup-token" makes one (nothing shows${CLAUDE.some((k) => env[k]) ? '; Enter keeps the saved one' : ''}): `, true)).replace(/\s+/g, '');
      if (v && !/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/.test(v)) stop('That does not look like a token from "claude setup-token", so nothing was saved.', 'cloudycloud host keys');
      if (v) Object.assign(set, { [CLAUDE[0]]: v, CLOUDY_CLOUD_TOKEN_ACCOUNT: null }); // the saved account was the old token's
    }
  } finally { inp.close(); }
  if (Object.keys(set).length) writeSettings(ctx.env, set);
  const left = missingKeys(loadEnv(ctx.env));
  ctx.out(left.length ? `Not saved: ${left.join(', ')}. Jobs on your hosts need ${left.length > 1 ? 'them' : 'it'}.\nNext step: cloudycloud host keys` : 'Your keys are saved.');
  return 0;
}

export const saveHosts = (ctx, hosts) => writeSettings(ctx.env, { CLOUDY_CLOUD_HOSTS: hosts.length ? formatHosts(hosts) : null });

async function add(ctx, args) {
  const local = args.includes('--local'), [name = local ? 'local' : undefined, given, ...extra] = args.filter((a) => a !== '--local');
  if (!name || extra.length || (local ? given : !given)) stop('host add needs a name and a code.', 'run cloudycloud host code on the computer that runs the sandboxes; it prints the full command');
  if (!HOST_NAME.test(name)) stop('A host name may have small letters, digits and hyphens, up to 30 characters.');
  const port = readState(ctx.env).port || PORT;
  if (local && !(await running(port))) stop('The host service is not running on this computer.', 'cloudycloud host start');
  const at = readCode(local ? newCode(ctx.env, '127.0.0.1', port) : given);
  if (!at) stop('That is not a registration code.', 'run cloudycloud host code on the computer that runs the sandboxes, then use the command it prints');
  const ok = /^127\.0\.0\.1$/.test(at.address) || (/^100\./.test(at.address) && at.address.split('.')[1] >= 64 && at.address.split('.')[1] < 128);
  if (!ok) stop('That is not a registration code.', 'run cloudycloud host code on the computer that runs the sandboxes, then use the command it prints');
  const host = { name, address: at.address, port: at.port };
  // One computer has one name: a second one would list its machines twice, and a rename would orphan the running ones.
  const before = parseHosts(savedEnv(ctx.env)), same = before.find((h) => h.name !== name && h.address === at.address && h.port === at.port);
  if (same) stop(`That computer is already registered as ${same.name}.`, `cloudycloud host ls; to rename it, first run cloudycloud host rm ${same.name}`);
  let r;
  try { r = await call(host, 'POST', '/v1/register', { json: { secret: at.secret, client: hostname().split('.')[0] } }); } catch (e) {
    if (e.code === 'bad_code') stop('The host refused that code: it is wrong, already used or older than 10 minutes.', `run cloudycloud host code on ${name}, then use the command it prints`);
    if (e.code === 'transient') stop(`Could not reach the host at ${at.address}.`, 'check that both computers are connected to Tailscale, then run the same command again');
    throw e;
  }
  const entry = { ...host, key: r.key };
  const env = { ...loadEnv(ctx.env), CLOUDY_CLOUD_HOSTS: formatHosts([entry]) };
  const provider = createProvider(env);
  const forget = (h) => call(h, 'DELETE', '/v1/clients/self', { timeoutMs: 10_000 }).catch(() => {});
  let up;
  try {
    const s = await provider.survey();
    if (s.down.length) throw s.down[0].error;
    up = s.up;
    if (up[0].free > 0) {
      const box = await provider.create({ labels: { purpose: 'cloudy-cloud', role: 'host-test' }, ttlSeconds: 600, includeGithubToken: false });
      try { await box.commands.run('git --version', { timeoutMs: 60_000 }); } finally { await box.kill(); }
    }
  } catch (e) {
    await forget(entry);
    stop(`The test of ${name} failed, so it was not registered: ${e.message}`, `fix that, then run cloudycloud host code on ${name} and use the new command it prints`);
  }
  saveHosts(ctx, [...before.filter((h) => h.name !== name), entry]);
  await Promise.all(before.filter((h) => h.name === name).map(forget)); // the replaced key
  ctx.out(`Registered ${name}: ${up[0].slots} sandboxes at once, ${up[0].used} in use.${up[0].free > 0 ? '\nA test sandbox started, ran a command and was deleted.' : ''}`);
  await useHosts(ctx);
  return keys(ctx, { again: false });
}

// Puts `host` first in the provider list and keeps the others, when they treat keys the same way.
export async function useHosts(ctx) {
  const saved = savedEnv(ctx.env), env = loadEnv(ctx.env);
  const names = listSet(saved) || env.INSTABOX_API_KEY ? providerNames(saved) : [];
  if (names.includes('host')) return;
  if (names.length && !keepsKeysOff(await loadOne(names[0], env))) {
    ctx.out(`Your jobs still run on ${names[0]}: it puts your keys on its machines and hosts do not, so one list cannot hold both.\nTo use your hosts instead, set CLOUDY_CLOUD_PROVIDERS=host in ${env.CLOUDY_CLOUD_CONFIG || '~/.config/cloudy-cloud/env'}`);
    return;
  }
  saveProviders(ctx.env, ['host', ...names]);
  ctx.out(names.length ? `Jobs now go to your hosts first, then to ${names.join(', ')} when no host has room.\nTo use only your hosts, run: cloudycloud providers rm ${names[0]}` : 'Jobs now go to your hosts.');
}

async function list(ctx, args) {
  if (args.some((a) => a !== '--json')) { ctx.err(helpText('host', true)); return 2; }
  const env = loadEnv(ctx.env), hosts = parseHosts(env);
  if (!hosts.length) { ctx.out(args.includes('--json') ? '{"hosts":[]}' : createProvider(env).text.noKeyFix); return 0; }
  const { up, down } = await createProvider(env).survey();
  const rows = hosts.map((h) => {
    const u = up.find((x) => x.host.name === h.name), d = down.find((x) => x.host.name === h.name);
    return { name: h.name, address: h.address, ...(h.ssh && { rented: true }), online: !!u, ...(u && { slots: u.slots, used: u.used, version: u.version }), ...(d && { problem: d.error.message }) };
  });
  if (args.includes('--json')) ctx.out(JSON.stringify({ hosts: rows }));
  else for (const r of rows) ctx.out(r.online ? `${r.name}  online  ${r.used} of ${r.slots} sandboxes in use` : `${r.name}  not usable\n  ${r.problem.replaceAll('\n', '\n  ')}`);
  return 0;
}

// Forgets a host. With the last one gone, `host` leaves the provider list too.
export function dropHost(ctx, name) {
  const hosts = parseHosts(savedEnv(ctx.env)), rest = hosts.filter((h) => h.name !== name), names = providerNames(savedEnv(ctx.env));
  if (rest.length === hosts.length) return;
  saveHosts(ctx, rest);
  if (!rest.length && names.includes('host')) {
    const others = names.filter((n) => n !== 'host');
    if (others.length) saveProviders(ctx.env, others); else writeSettings(ctx.env, { CLOUDY_CLOUD_PROVIDERS: null, CLOUDY_CLOUD_PROVIDER: null });
  }
}

async function rm(ctx, [name]) {
  const hosts = parseHosts(savedEnv(ctx.env)), host = hosts.find((h) => h.name === name);
  if (!host) stop('No registered host has that name.', 'cloudycloud host ls');
  if (host.ssh) stop(`${name} is a rented server and still bills.`, `give it back: cloudycloud servers release ${name}`);
  const told = await call(host, 'DELETE', '/v1/clients/self', { timeoutMs: 10_000 }).then(() => true, (e) => e.code === 'no_key');
  dropHost(ctx, name);
  ctx.out(`Removed ${name}. Its running sandboxes stay until their deadline.${told ? '' : `\nThe host did not answer, so it still has this computer registered. On ${name}, run: cloudycloud host revoke ${hostname().split('.')[0]}`}`);
  return 0;
}

export async function main(argv, ctx = {}) {
  ctx = { env: process.env, out: (s) => console.log(s), err: (s) => console.error(s), tty: process.stdin.isTTY && process.stdout.isTTY, stdin: process.stdin, stdout: process.stdout, ...ctx };
  const [cmd, ...args] = argv;
  try {
    // The host side reads its settings from the same file.
    if (cmd === 'start') return await start({ ...ctx, env: { ...loadEnv(ctx.env) } }, args);
    if (cmd === 'serve') { await serve({ ...loadEnv(ctx.env) }); return undefined; }
    if (cmd === 'code') { const port = readState(ctx.env).port || PORT; if (!(await running(port))) stop('The host service is not running.', 'cloudycloud host start'); if (args.includes('--json')) ctx.out(JSON.stringify({ code: newCode(ctx.env, '127.0.0.1', port) })); else printCode(ctx, port); return 0; }
    if (cmd === 'status') return await status({ ...ctx, env: { ...loadEnv(ctx.env) } });
    if (cmd === 'revoke') return revoke(ctx, args);
    if (cmd === 'stop' && !args.length) { if (process.platform !== 'darwin') stop('Cloudy Cloud did not start the host service on this computer, so it cannot stop it.', 'end the program that runs cloudycloud host serve'); { await unload(); rmSync(plistFile(), { force: true }); } ctx.out('The host service is stopped and will not start again by itself. Running sandboxes stay until their deadline.'); return 0; }
    if (cmd === 'add') return await add(ctx, args);
    if (cmd === 'ls' || cmd === 'list') return await list(ctx, args);
    if (cmd === 'keys') return await keys(ctx);
    if (cmd === 'rm') return await rm(ctx, args);
  } catch (e) { ctx.err(`cloudycloud host: ${e.message}`); return 1; }
  ctx.err(helpText('host', true));
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) { const code = await main(process.argv.slice(2)); if (code !== undefined) process.exit(code); }
