// Cloud coordinators: long-lived Claude Code sessions on their own cloud machines.
// Usage: node coordinator.mjs image | start NAME --repo URL [--branch B] [--task TEXT | --task-file PATH] [--max-hours N] [--model NAME] [--json] | attach NAME | login NAME [--code CODE|-] | ls | status NAME [--json] | stop NAME | finish [--force]
import { readFileSync, readdirSync, writeFileSync, chmodSync, mkdirSync, renameSync, existsSync, readlinkSync, unlinkSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { homedir, hostname as osHostname, constants as osConstants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, ownerFile, egressAllow, envLine, proxySecrets, installId, DEFAULT_PROVIDER_KEY } from './config.mjs';
import * as accounts from './accounts.mjs';
import { coordinatorKeys, loadProfiles, COORDINATOR_KEY_SECRET } from './profiles.mjs';
import { WATCHDOG_SCRIPT } from './watchdog.mjs';
import { LAUNCH_SCRIPT } from './coordinator-launch.mjs';
import { parseEnvFile, planEnv, consentFile } from './env-bridge.mjs';
import { ownsRepo, toolBundle, toolInstallCmd } from './toolbundle.mjs';
import { loadProvider, writeSecretFile } from './providers/index.mjs';
import { providerFor } from './provider-lookup.mjs';
import { makeUi, cellWidth, fitCells } from './ui.mjs';
import { coordinatorHelp, coordinatorUsage, helpText } from './cli-help.mjs';
import { safeText } from './terminal.mjs';
import { redact } from './events.mjs';
import { renderUnicodeCompact } from 'uqr';
import { paneState } from './pane-state.mjs';
import { FIRST_RUN_SCRIPT } from './first-run.mjs';
import { secretValues } from './run-subagent.mjs';
import { consentedLiterals } from './mcpsync.mjs';
export { FIRST_RUN_SCRIPT };
import { claudeTokens, accountLabel, limitedTo } from './claude-accounts.mjs';
import { guide, guideObj, classify, CODES, SECRET_HOSTS, setCmd } from './errors.mjs';

const TEMPLATE = 'agent-browser';
const SNAPSHOT_KEY = 'CLOUDY_CLOUD_COORDINATOR_SNAPSHOT';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SELECTOR_RE = /^(?:[a-z0-9][a-z0-9-]{0,39}:)?[a-z0-9][a-z0-9-]{0,39}$/;
const REPO_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/;
const SETUP_MS = 600_000;
const TASK_MAX = 100_000; // bytes
// Claude only acts on a first turn, so a coordinator started with peers but no task gets this hello-only
// prompt: it sends the hello its prompt rules describe to each peer, then waits for the user — no other work.
const HELLO_TASK = 'Send the start hello your prompt rules describe to each peer coordinator, then wait for the user. There is no task — start no other work.';
const IMAGE_SECONDS = 2 * 3600;
const deadlineLine = (iso) => `Your machine is deleted by the server at ${iso}; push your work well before then.`;
const q = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

const fail = (msg) => { throw Object.assign(new Error(msg), { local: true }); };
// Coordinators run unrestricted machines: a configured worker egress policy refuses them outright (same text as runSubagent's role refusal).
const refuseEgress = (env, cmd) => { const e = egressAllow(env); if (e.error) guided(e.error, { short: e.short, details: e.details, next: e.next }); const again = cmd === 'cloud' ? 'cloudycloud cloud' : `cloudycloud coordinator ${cmd}`; if (e.list.length) guided(`CLOUDY_CLOUD_EGRESS_ALLOW applies to workers only. Next step: start the coordinator without it — for one command, prefix it: CLOUDY_CLOUD_EGRESS_ALLOW=off ${again} — or call cloud_agent with role "worker".`, { short: 'CLOUDY_CLOUD_EGRESS_ALLOW applies to workers only.', next: `start the coordinator without it — for one command, prefix it: CLOUDY_CLOUD_EGRESS_ALLOW=off ${again} — or call cloud_agent with role "worker"` }); };
// A "not found" or refusal is a normal answer, not a failure. The message stays one paragraph for scripts
// (plain stderr, --json); a terminal renders the fields: ✖ short, dim details and reason, → Next.
// `local` marks an error our own code created (this file, a provider, config): only such an error may carry
// trusted guidance fields or embedded guidance labels — the same labels inside provider text are diagnostics,
// never our instructions.
const guided = (message, fields) => { throw Object.assign(new Error(message), { ...fields, local: true }); };
// The guidance labels a message can carry (author-chosen or appended for start): one parser, used by main()
// for --json (the four origin labels, so nextStep keeps a trailing Run: line as before) and by errorScreen for
// the terminal (which also lifts "Run:"/"Next:" lines into the Next). Lines before the first label are the
// problem; a label line swallows the lines after it into its field. "Tell the user" never prints on a terminal.
const LABELS = 'What happened|Likely cause|Next step|Tell the user';
const parseGuidance = (text, labels = LABELS) => {
  const re = new RegExp(`^(${labels}): ?(.*)$`);
  const head = [], fields = {};
  let cur;
  for (const l of String(text).split('\n')) {
    const m = l.match(re);
    if (m) { cur = m[1]; fields[cur] = m[2]; }
    else if (cur) fields[cur] += `\n${l}`;
    else head.push(l);
  }
  return { head, fields };
};
// A usage error keeps the classic message for piped stderr and --json; the terminal renders the fields:
// the problem (short), the relevant subcommand's wrapped usage (details) and the matching help command (next).
const usageError = (message, cmd, short, details = []) =>
  guided(message, { short, details: [coordinatorUsage(cmd), ...details], next: `cloudycloud coordinator ${cmd ? `${cmd} --help` : '--help'}`, wrapShort: true });
const tilde = (p, env) => { const h = env.HOME || homedir(); return p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p; };
// "→ Next: <cmd>" on one line; a command too long for that wraps whole words onto indented lines: never an ellipsis.
const nextFit = (u, cmd) => { const l = u.next(cmd); return cellWidth(l) <= u.width ? l : [`  ${u.paint(u.col.acc, `${u.utf ? '→' : '->'} Next:`)}`, ...wrapText(u, cmd).map((x) => `    ${x}`)].join('\n'); };
// Same wrap for the "Attach with: <cmd>" hint.
const cmdFit = (u, label, cmd) => (4 + cellWidth(`${label} ${cmd}`) <= u.width
  ? u.hint(`${label} ${cmd}`) : [u.hint(label), ...wrapText(u, cmd).map((l) => `    ${u.dim(l)}`)].join('\n'));
const attachFit = (u, name) => cmdFit(u, 'Attach with:', `cloudycloud coordinator attach ${name}`);
// A hint line whose text wraps whole words onto indented dimmed lines instead of being cut mid-word.
const hintFit = (u, text) => wrapText(u, text).map((l, i) => (i ? `    ${u.dim(l)}` : u.hint(l))).join('\n');
// The longest prefix of s fitting `max` cells (like fitCells but never an ellipsis: nothing is dropped).
const takeCells = (s, max) => { let out = '', w = 0; for (const ch of String(s)) { const cw = cellWidth(ch); if (w + cw > max) break; w += cw; out += ch; } return out; };
// Whole-word wrap for a line of text: words wrap at the room edge. A single word over the room is split at a '/'
// boundary or, failing that, at the room edge — every character is kept and no command, URL or flag is cut.
const wrapText = (u, text, room = u.width - 4) => {
  room = Math.max(1, room); // a terminal too narrow for a useful room still wraps one cell at a time, never loops
  const lines = []; let cur = '';
  for (const w0 of String(text).split(/\s+/).filter(Boolean)) {
    let w = w0;
    while (cellWidth(w) > room) { // a lone word over the room
      if (cur) { lines.push(cur); cur = ''; }
      const head = takeCells(w, room), slash = head.lastIndexOf('/');
      const cut = slash > 0 ? slash + 1 : Math.max(1, head.length);
      lines.push(w.slice(0, cut)); w = w.slice(cut);
    }
    if (cur && cellWidth(cur) + cellWidth(w) + 1 > room) { lines.push(cur); cur = ''; }
    cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines;
};
// A status line (ok/warn) whose detail rides beside the message when it fits — measuring the real mark, so [ok]
// under LANG=C is budgeted too — and otherwise moves to its own dimmed line so it is never dropped.
const statusLine = (u, kind, msg, details = []) => {
  for (const d of details) { const l = u[kind](msg, d); if (cellWidth(l) <= u.width) return l; }
  return `${u[kind](msg)}${details.length ? `\n    ${u.dim(fitCells(details[0], u.width - 4))}` : ''}`;
};

// The path a config write lands on: a symlink chain is walked to its end so the temp-file rename
// replaces the REAL file and a linked config stays a link (a link whose target does not exist yet
// resolves to that target — the write then creates it). A non-link path resolves to itself.
const configTarget = (file) => {
  let p = file;
  for (let i = 0; i < 16; i++) {
    let next;
    try { next = readlinkSync(p); } catch { return p; } // not a link (or nothing there): resolved
    p = resolve(dirname(p), next);
  }
  return p;
};
// Sets and drops config lines in ONE write: temp file in the same folder (mode 600), then rename. Errors other than a missing file propagate.
function updateConfig(file, set = {}, drop = []) {
  const target = configTarget(file);
  let lines = [];
  try { lines = readFileSync(target, 'utf8').split('\n'); if (lines.at(-1) === '') lines.pop(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const names = new Set([...Object.keys(set), ...drop]);
  lines = lines.filter((l) => !names.has(l.slice(0, l.indexOf('='))));
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp${process.pid}`;
  writeFileSync(tmp, `${[...lines, ...Object.entries(set).map(([k, v]) => envLine(k, v))].join('\n')}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}
const saveKey = (file, name, value) => updateConfig(file, { [name]: value });

// The GitHub URL of cloudy-cloud itself, kept as `origin` on the machine for reference only (empty if there is none).
export function toolRepoUrl(root) {
  let u;
  if (!ownsRepo(root)) return ''; // an npm install has no repo of its own
  try { u = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  const m = u.match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?$/);
  const url = m ? `https://github.com/${m[1]}.git` : u;
  return REPO_RE.test(url) ? url : ''; // goes into a quoted shell word
}

// Everything the commands need, injectable for tests.
async function context(deps) {
  const env = deps.env ?? loadEnv();
  const configFile = env.CLOUDY_CLOUD_CONFIG || join(homedir(), '.config/cloudy-cloud/env');
  const out = deps.out ?? ((s) => console.log(s));
  const root = deps.root ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  // Progress for slow steps goes to stderr, and only on a terminal, so piped output stays clean.
  const stderr = deps.stderr ?? process.stderr;
  const ui = deps.ui ?? makeUi();
  const progress = (message) => { if (stderr.isTTY) stderr.write(`${ui.hint(message)}\n`); };
  // A state change the user should see even when stderr is piped (unlike progress): never stdout. On a
  // terminal it wraps whole words to the width, so a command in it is never cut; piped it stays one raw line.
  const note = deps.note ?? ((s) => stderr.write(`${stderr.isTTY ? wrapText(ui, s).join('\n') : s}\n`));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const provider = deps.provider ?? await loadProvider(env, { fetchFn: deps.fetchFn, sdk: deps.sdk, sleep, spawn: deps.cliSpawn });
  const primary = provider.providers?.[0] ?? provider;
  const tty = deps.tty ?? !!(process.stdin.isTTY && process.stdout.isTTY);
  const spawn = deps.spawn ?? spawnSync;
  const now = deps.now ?? Date.now;
  // Launches the detached `accounts sync --watch` process (injected in tests; never spawned for real there).
  const spawnWatcher = deps.spawnWatcher ?? (() => accounts.spawnWatcher(fileURLToPath(import.meta.url)));
  // Prompts write to stderr, never stdout: --json and piped output stay machine-readable.
  const ask = deps.ask ?? (async (question) => { const rl = createInterface({ input: process.stdin, output: process.stderr }); try { return await new Promise((res) => { rl.once('close', () => res('n')); rl.question(question).then(res, () => res('n')); }); } finally { rl.close(); } });
  // `login --code -` reads the code from stdin; an attached terminal blocks on it (the agent form is for pipes).
  const stdin = deps.stdin ?? (async () => { const chunks = []; for await (const x of process.stdin) chunks.push(x); return Buffer.concat(chunks.map((x) => Buffer.from(x))).toString('utf8'); });
  return { env, provider, primary, configFile, out, root, progress, note, ui, sleep, now, tty, spawn, ask, stdin, cwd: deps.cwd, spawnWatcher };
}

// The Remote Control session id is in ~/.claude/sessions/<pid>.json once Remote Control connects. Read exactly the files of
// the tmux pane's process and its descendants (the Claude session), never the screen text. The file text is untrusted: only
// one strict id builds the URL, and none or several distinct ids mean no link.
const LINK_CMD = `p=$(tmux display -p -t claude '#{pane_pid}') || exit 0; for f in $(ps -e -o pid= -o ppid= | awk -v r="$p" '{par[$1]=$2} END{s[r]=1; do{ch=0; for(k in par) if(!(k in s) && (par[k] in s)){s[k]=1; ch=1}}while(ch); for(k in s) print k}'); do grep -ho '"bridgeSessionId" *: *"[^"]*"' ~/.claude/sessions/$f.json 2>/dev/null; done; true`;
function parseLink(stdout = '') {
  const ids = new Set([...String(stdout).matchAll(/"bridgeSessionId"\s*:\s*"([^"]*)"/g)].map((m) => m[1]).filter((id) => /^session_[A-Za-z0-9]{1,64}$/.test(id)));
  return ids.size === 1 ? `https://claude.ai/code/${[...ids][0]}` : '';
}
// A failed or slow link read is never a failed screen read: it only means no link yet.
const readLink = async (sbx) => { try { return parseLink((await sbx.commands.run(LINK_CMD, { timeoutMs: 15_000 })).stdout); } catch { return ''; } };
// A QR code of the link for a phone: only on a UTF-8 terminal where it fits, and never an error.
const qrLines = (u, link) => {
  if (!u.utf) return [];
  try {
    const lines = renderUnicodeCompact(link).split('\n').filter(Boolean);
    return lines.every((l) => cellWidth(l) + 4 <= u.width) ? ['', ...lines.map((l) => `    ${l}`)] : [];
  } catch { return []; }
};
// The link on its own line, or the label then the link when both do not fit (the link itself is never cut).
const linkLines = (u, link, label = 'Remote Control') => (2 + cellWidth(`${label}: ${link}`) <= u.width ? [`  ${label}: ${link}`] : [`  ${label}:`, `    ${link}`]);

const mach = (m) => m.machineName ?? m.name; // the machine's own name; self-hosted rows keep the logical name in `name`
// Every machine a command acts on must be one of ours: the purpose label plus the role. Machines made before the
// rename carry the historical purpose=claude-cloud label; those count as ours too. The name (for attach/status/stop)
// is a second filter, not a substitute — labels decide, never the reported name alone.
export const OUR_PURPOSES = new Set(['cloudy-cloud', 'claude-cloud']);
const find = async (provider, role, name) => {
  const [providerName, target] = name?.includes(':') ? [name.slice(0, name.indexOf(':')), name.slice(name.indexOf(':') + 1)] : [undefined, name];
  const singleProvider = !provider.providers || provider.providers.length === 1;
  const acceptsUntagged = singleProvider && providerName === (provider.name ?? provider.providers?.[0]?.name);
  const providerErrors = [];
  const listed = await provider.list({ role }, { sdk: true, onError: (e) => providerErrors.push({ provider: e.provider, code: e.code ?? 'api' }) });
  const rows = listed.filter((m) => OUR_PURPOSES.has(m.labels?.purpose) && m.labels?.role === role && (!providerName || m.provider === providerName || (acceptsUntagged && !m.provider)) && (!target || m.labels?.name === target || m.name === target || m.id === target));
  Object.defineProperty(rows, 'providerErrors', { value: providerErrors });
  return rows;
};
const uniqueCoordinator = (rows, name) => {
  const providerName = name?.includes(':') ? name.slice(0, name.indexOf(':')) : undefined;
  const unavailable = (rows.providerErrors ?? []).filter((e) => !providerName || !e.provider || e.provider === providerName);
  if (unavailable.length) guided(`Could not verify the coordinator on ${unavailable.map((e) => e.provider).join(', ')}. Retry when those providers are reachable, or use provider:name for a reachable provider.`, { short: `Coordinator lookup is incomplete for ${name}.`, next: 'cloudycloud coordinator ls' });
  if (rows.length > 1) guided(`More than one coordinator is named ${name}. Use provider:name, for example ${rows[0].provider}:${name}.`, { short: `Coordinator name ${name} is ambiguous.`, next: 'cloudycloud coordinator ls' });
  return rows[0];
};
const requireProviderListed = (rows, providerName, target) => {
  const unavailable = (rows.providerErrors ?? []).filter((e) => !e.provider || e.provider === providerName);
  if (unavailable.length) guided(`Could not verify ${target} on ${providerName} because its machine list failed. Retry when ${providerName} is reachable.`, { short: `${target} lookup is incomplete for ${providerName}.`, next: 'cloudycloud coordinator ls' });
};

// Installs or updates cloudy-cloud on the machine and sets up git's GitHub login. Returns the home folder.
async function installTool(sbx, root, note) {
  const run = (cmd, opts) => sbx.commands.run(cmd, { timeoutMs: SETUP_MS, ...opts });
  const home = (await run('printf %s "$HOME"')).stdout.trim() || fail('Could not read $HOME on the machine.');
  await run(`command -v tmux >/dev/null || { sudo -n apt-get update -qq && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tmux; } >/dev/null 2>&1; command -v tmux >/dev/null || { echo 'tmux is not installed on the machine' >&2; exit 1; }`);
  await run('gh auth setup-git'); // before the work-repo clone, so git uses the GH_TOKEN placeholder
  // A fresh machine has no git identity, which the coordinator needs to commit merges and its report. Use the laptop's.
  const ident = (k, d) => { try { return execFileSync('git', [...(ownsRepo(root) ? ['-C', root, 'config'] : ['config', '--global']), k], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || d; } catch { return d; } };
  await run(`git config --global user.name ${q(`${ident('user.name', 'cloudy-cloud')} (coordinator)`)} && git config --global user.email ${q(ident('user.email', 'cloudy-cloud@localhost'))}`);
  // Upload this checkout (HEAD plus uncommitted tracked edits) so the machine runs exactly this version,
  // pushed or not. Credential-looking files never ride the bundle; their names are reported back.
  const b = toolBundle(root);
  if (b.dropped?.length) note?.(`The tool bundle left out ${b.dropped.join(', ')}: file names like these can hold credentials and are never sent to a machine.`);
  await sbx.files.write(`${home}/cloudy-cloud.bundle`, b.data);
  await run(`${toolInstallCmd(b, `${home}/cloudy-cloud.bundle`, toolRepoUrl(root))} && npm install --no-audit --no-fund`, { cwd: home });
  return home;
}

// The machine's name as the server reports it (the adapter fetches it on demand).
const nameOf = async (sbx) => (await sbx.loadName?.()) ?? sbx.name;

// The sign-in check and `claude auth login` must run under the same credential-free environment the session
// itself gets: an API key or OAuth token in the session environment would otherwise satisfy `auth status`
// (or silently pick a different sign-in method) without the claude.ai sign-in each coordinator needs.
export const AUTH_STATUS = accounts.AUTH_STATUS;
// The parsed `claude auth status --json` (null when unreadable or transport-failed; the CLI's exit-1
// signed-out answer still parses): saving an account needs its email too.
const authStatus = accounts.authStatus;
// True when the machine's Claude is signed in to claude.ai through the browser (a setup-token cannot open
// Remote Control sessions); an unreadable status counts as not signed in.
async function signedIn(sbx) {
  const j = await authStatus(sbx);
  return j?.loggedIn === true && j?.authMethod === 'claude.ai';
}

// Is `claude auth login` actually running on the machine? launch.sh holds this marker file for exactly the
// duration of the sign-in attempt — only then can a sign-in URL or a code prompt on the pane be a live login
// attempt rather than transcript text. Any check failure reads as not active.
const loginActive = async (sbx) => { try { await sbx.commands.run('test -f "$HOME/.config/cloudy-cloud/login-active"', { timeoutMs: 15_000 }); return true; } catch { return false; } };

// ---- Saved Claude accounts (src/accounts.mjs): sign in once per account, lease one at a time ----
// The account a coordinator uses is recorded only in the local index lease that names the machine —
// a sign-in email never rides machine metadata, which the whole workspace can read (a machine
// created before this may still carry an `account` label; it is read as a fallback only). Only a
// machine carrying this installation's `install` label is ever delivered a credential or read back —
// the same check attach and login use before they act on a machine.
const machineLease = (c, m) => {
  const mid = m?.id ?? m?.sandboxId;
  if (!mid) return null;
  const dir = accounts.accountsDir(c.env);
  // The LOCAL index is the only trusted record: a lease must name this machine's id and provider,
  // and a pending start reservation is not a usable lease until its credential is delivered.
  return accounts.leasedAccounts(dir).find((a) => !a.leasedBy?.pending && a.leasedBy?.machineId === mid && (a.leasedBy.provider ?? c.primary.name) === (m.provider ?? c.primary.name)) ?? null;
};
// The account a coordinator uses. Read-back and release decisions are bound to the locally recorded
// lease (provider + machineId) — never to an `account` label alone, which a coordinator sharing our
// install id could carry while its lease lives on another laptop.
const ownAccount = (c, m) => (m?.labels?.install === installId(c.env) ? machineLease(c, m)?.label || '' : '');

// After a finished browser sign-in (login --code, or an interactive attach that detached): read the
// machine's credential back and save it under the label the coordinator already leases (the slot the
// sign-in revives), else --account, else the auth-status email sanitised to [a-z0-9._@-], else
// account-N. The account is then leased to this coordinator in the same step — the sign-in is live
// on this machine only, so a second start must never pick it while it runs. One saved label is one
// sign-in: a fresh sign-in of a known Claude identity revives a free signed-out label or is saved
// under a new <email>-N label. Returns the label; '' when
// nothing signed-in-shaped was found to save.
const saveAccountFromMachine = async (c, sbx, m, { labelArg = '', name = '' } = {}) => {
  // An exact install-label match is required before any credential is read back — a machine that
  // carries no install label cannot be verified as this installation's.
  if (m?.labels?.install !== installId(c.env)) return '';
  const [got, j] = await Promise.all([accounts.readMachineCredential(sbx).catch(() => null), authStatus(sbx)]);
  if (!got || j?.loggedIn !== true || j?.authMethod !== 'claude.ai') return '';
  const mid = m?.id ?? m?.sandboxId;
  const carried = machineLease(c, m)?.label || (accounts.validLabel(m?.labels?.account) ? m.labels.account : '');
  if (carried && labelArg && carried !== labelArg) usageError(`Coordinator ${m.labels?.name ?? ''} uses account ${carried} — one account serves one coordinator at a time, so --account ${labelArg} does not apply here.`, 'login', '--account names the label a sign-in is saved under; a leased coordinator keeps its own.');
  const dir = accounts.accountsDir(c.env);
  // The identity check, the save and the lease are one locked step: the index cannot change between
  // them, and a concurrent save cannot slide an older credential under this one.
  const saved = accounts.withLock(dir, () => {
    const idx = accounts.readIndex(dir);
    let label = carried || labelArg || accounts.emailLabel(j.email) || '';
    let dupe;
    // A re-login of the identity the carried label already names renews that label only — an
    // earlier sibling of the same Claude account is never the renewal's target. Only a switch to
    // another identity hops to the sibling label that names it.
    if (carried && !accounts.sameAccount(idx[carried], j)) {
      // A switch to another identity revives a label of that identity only when it is free and signed
      // out; any other label holds a usable sign-in that must survive, so the new one gets a fresh label.
      dupe = Object.keys(idx).find((l) => accounts.sameAccount(idx[l], j) && !idx[l].leasedBy?.name && idx[l].needsSignIn);
      if (dupe) label = dupe;
      else {
        const base = accounts.emailLabel(j.email);
        label = base && !idx[base] ? base : '';
        for (let i = 2; base && !label; i++) if (!idx[`${base}-${i}`]) label = `${base}-${i}`;
      }
    } else if (!carried) {
      // One label = one sign-in: a fresh sign-in of a known identity revives a free signed-out label,
      // else it is saved under a new label for the same identity (<email>-2, -3, ...).
      const same = Object.keys(idx).filter((l) => accounts.sameAccount(idx[l], j));
      const stale = [labelArg, ...same].find((l) => l && same.includes(l) && !idx[l].leasedBy?.name && idx[l].needsSignIn);
      // An explicit --account that names a leased label stands as requested so the lease guard
      // below refuses it — a generated sibling must never stand in for a leased request.
      if (stale) label = stale;
      else if (same.length && !(labelArg && (!idx[labelArg] || !same.includes(labelArg) || idx[labelArg].leasedBy?.name))) {
        const base = accounts.emailLabel(j.email);
        const taken = new Set(accounts.listAccounts(dir).map((a) => a.label));
        label = base ? '' : accounts.nextAccountLabel(dir);
        for (let i = 2; base && !label; i++) if (!taken.has(`${base}-${i}`)) label = `${base}-${i}`;
      }
    }
    label ||= accounts.nextAccountLabel(dir);
    // The lease this machine holds on the carried label, re-read under the lock: when the sign-in
    // lands under a different label the lease moves with the live credential.
    const ours = mid && carried && idx[carried]?.leasedBy?.machineId === mid ? idx[carried].leasedBy : null;
    const holder = idx[label]?.leasedBy;
    if (holder?.name && holder.machineId !== mid) {
      if (labelArg && label === labelArg) usageError(`Account ${labelArg} is used by coordinator ${holder.name} — a saved account serves one coordinator at a time.`, 'login', `Account ${labelArg} is in use by ${holder.name}.`);
      if (dupe || accounts.sameAccount(idx[label], j)) { c.out(`This Claude account is already saved as ${label} and used by coordinator ${holder.name} — the sign-in was not saved under a second label.`); return ''; }
      if (labelArg && label === labelArg) usageError(`Account ${labelArg} is used by coordinator ${holder.name} — a saved account serves one coordinator at a time.`, 'login', `Account ${labelArg} is in use by ${holder.name}.`);
      // A derived label another coordinator's lease already holds falls back to a fresh account-N.
      label = accounts.nextAccountLabel(dir);
    } else if (idx[label] && !accounts.sameAccount(idx[label], j)) {
      // The label already names a DIFFERENT Claude identity — its saved credential is never
      // overwritten (a label collision by sanitised email, or a stolen --account). Explicit
      // --account refuses; a derived label falls back to a fresh account-N.
      if (labelArg && label === labelArg) usageError(`Account ${labelArg} already names a different Claude account (${idx[label].email || idx[label].accountUuid}) — its saved credential is never overwritten. Pick another label.`, 'login', `Account ${labelArg} names a different Claude account.`);
      label = accounts.nextAccountLabel(dir);
    }
    accounts.saveAccount(dir, label, { email: typeof j.email === 'string' ? j.email : undefined, accountUuid: typeof j.accountUuid === 'string' ? j.accountUuid : undefined, credText: got.text, now: c.now() });
    // The lease this machine already holds was the save's slot and stays as it is. A replacement
    // sign-in saved under a different label keeps that lease: it travels with the live credential
    // to the saved label, and the old label is unbound in the same locked step — its saved
    // credential stays (the lease a machine holds always covers the identity it is actually
    // running; a saved sign-in never sits unleased while it is live on that machine). A fresh save
    // is leased to this coordinator (name, machine id, provider, deleteAt — the record start
    // writes).
    if (mid && ours && label !== carried) {
      accounts.lease(dir, label, ours, c.now());
      accounts.release(dir, carried, { machineId: mid });
    } else if (mid && !(holder?.name && holder.machineId === mid)) {
      const deleteAt = m?.deleteAt && Number.isFinite(new Date(m.deleteAt).getTime()) ? new Date(m.deleteAt).toISOString() : undefined;
      accounts.lease(dir, label, { name: m?.labels?.name || name, machineId: mid, provider: m?.provider ?? c.primary.name, deleteAt }, c.now());
    }
    return label;
  });
  if (saved) accounts.ensureWatcher(c.env, c.spawnWatcher); // a live lease starts the sync watcher now
  return saved;
};

// What a coordinator's screen means for the account it uses: a usage-limit line marks the account
// limitedUntil so the next start picks another (a running coordinator's account never switches); a
// sign-in state means the delivered sign-in may have died — needsSignIn is persisted only when the
// machine's own `claude auth status` confirms signed out, never on pane text alone; a healthy
// running one syncs its credential back.
const accountFromScreen = async (c, m, st) => {
  let label = '';
  try { label = ownAccount(c, m); } catch { return; } // a damaged index never blocks the listing
  if (!label || !st?.read) return;
  try {
    const dir = accounts.accountsDir(c.env);
    if (st.blocked && accounts.LIMIT_LINE.test(st.blocked)) { accounts.markLimited(dir, label, accounts.limitUntil(st.blocked, c.now())); return; }
    const sbx = await providerFor(c.provider, m).connect(m.id, { retry: false });
    if (st.signin) {
      const j = await authStatus(sbx);
      if (j?.loggedIn === true) await accounts.syncBack(dir, sbx, label, c.now(), machineLease(c, m)?.leasedBy);
      else if (j) accounts.markNeedsSignIn(dir, label); // auth status confirmed the sign-in died
      return; // an unparseable status confirms nothing — the account is left as it is
    }
    await accounts.syncBack(dir, sbx, label, c.now(), machineLease(c, m)?.leasedBy);
  } catch { /* a failed check loses only the newest credential copy */ }
};

// Returns a predicate: has the lease's machine id vanished even from an UNFILTERED listing of its
// provider? The role-filtered coordinator listing misses a machine whose labels merely changed, so
// absence from it alone never frees an account. The unfiltered listing is fetched once per pass,
// lazily; a failed fetch or a failed provider slice is inconclusive — the lease stays.
const goneChecker = (c) => {
  let check;
  return async (l) => {
    check ??= (async () => {
      const errs = [];
      const rows = await c.provider.list({}, { sdk: true, onError: (e) => errs.push(e) }).catch(() => null);
      return { rows, errs };
    })();
    const { rows, errs } = await check;
    if (!rows || errs.some((e) => !e.provider || e.provider === l.provider)) return false;
    return !rows.some((m) => (m.provider ?? c.primary.name) === l.provider && m.id === l.machineId);
  };
};

// A lease outlives its machine by nothing: when a COMPLETE listing of the lease's own provider no
// longer shows the machine that holds it, the lease is released — conditionally, so a lease that
// moved to another machine since `leased` was read is kept. `leased` must be the pre-listing
// snapshot: a lease created after it is never touched here. providerErrors mean the inventory is
// partial — never release on a failed listing (the same incomplete-inventory rule uniqueCoordinator
// applies), and a lease whose provider is not configured was never listed at all. A released
// account whose newest credential died with the machine is uncertain: it is marked needsSignIn
// before it goes back on offer — unless the saved credential was already verified current while
// the machine lived (`verifiedAt` — a finished sign-in or a successful sync). A start reservation that never got a machine expires by age — and
// only the still-unbound reservation carrying exactly that resId, never one bound or re-reserved
// while the listing was in flight.
const releaseStaleLeases = async (c, rows, leased) => {
  const errors = rows.providerErrors ?? [];
  const dir = accounts.accountsDir(c.env);
  const queried = new Set((c.provider.providers ?? [c.primary ?? c.provider]).map((p) => p.name));
  const gone = goneChecker(c);
  for (const a of leased) {
    const l = a.leasedBy;
    if (l.pending && !l.machineId) {
      if (c.now() - (a.leasedAt ?? 0) > accounts.PENDING_LEASE_MS) accounts.release(dir, a.label, { pending: true, resId: l.resId });
      continue;
    }
    if (!queried.has(l.provider) || errors.some((e) => !e.provider || e.provider === l.provider)) continue;
    const alive = rows.some((m) => (m.provider ?? c.primary.name) === l.provider && m.id === l.machineId);
    if (!alive && await gone(l) && accounts.release(dir, a.label, { machineId: l.machineId }) && !l.pending && !a.verifiedAt) accounts.markNeedsSignIn(dir, a.label);
  }
};

// `accounts sync` and the watcher's pass: copy each leased account's newest credential back from the
// machine holding it, and release leases whose machine a complete listing no longer shows. One
// report line per account; errors fold into their line, never abort the pass.
const syncAccounts = async (c) => {
  const dir = accounts.accountsDir(c.env);
  const leased = accounts.leasedAccounts(dir);
  if (!leased.length) return ['No leased accounts.'];
  const rows = await find(c.provider, 'coordinator');
  const errors = rows.providerErrors ?? [];
  const queried = new Set((c.provider.providers ?? [c.primary ?? c.provider]).map((p) => p.name));
  const lines = [];
  const gone = goneChecker(c);
  for (const a of leased) {
    const l = a.leasedBy;
    if (l.pending && !l.machineId) {
      if (c.now() - (a.leasedAt ?? 0) > accounts.PENDING_LEASE_MS && accounts.release(dir, a.label, { pending: true, resId: l.resId })) lines.push(`${a.label}: the reservation for ${l.name} expired — released.`);
      else lines.push(`${a.label}: the reservation for ${l.name} is still starting; left alone.`);
      continue;
    }
    if (!queried.has(l.provider) || errors.some((e) => !e.provider || e.provider === l.provider)) { lines.push(`${a.label}: ${l.provider} could not be listed; left alone.`); continue; }
    const m = rows.find((x) => (x.provider ?? c.primary.name) === l.provider && x.id === l.machineId);
    if (!m) {
      if (!(await gone(l))) lines.push(`${a.label}: ${l.name} is missing only from the filtered listing; left alone.`);
      else if (accounts.release(dir, a.label, { machineId: l.machineId })) { if (!l.pending && !a.verifiedAt) accounts.markNeedsSignIn(dir, a.label); lines.push(`${a.label}: coordinator ${l.name} is gone — the lease was released.`); }
      else lines.push(`${a.label}: the lease moved to another machine; left alone.`);
      continue;
    }
    if (l.pending) { lines.push(`${a.label}: the reservation for ${l.name} is not delivered yet; left alone.`); continue; }
    if (m.labels?.install !== installId(c.env)) { lines.push(`${a.label}: ${l.name} is not this installation's; left alone.`); continue; }
    if (m.state !== 'running') { lines.push(`${a.label}: ${l.name} is ${safeText(m.state) || 'not running'}; left alone.`); continue; }
    try {
      const sbx = await providerFor(c.provider, m).connect(m.id, { retry: false });
      const r = await accounts.syncBack(dir, sbx, a.label, c.now(), l);
      lines.push(`${a.label}: ${r === 'synced' ? 'synced a newer credential.' : r === 'current' ? 'already current.' : r === 'moved' ? 'the account moved or the sign-in changed; left alone.' : 'could not read the credential.'}`);
    } catch (e) { lines.push(`${a.label}: could not read the machine (${safeText(e.message ?? e)}).`); }
  }
  return lines;
};

// `accounts sync --watch`: the detached process a delivery launches once a lease exists. One
// instance at a time (an exclusive pid file; a second one exits at once); syncs every 30 minutes
// and once more about 10 minutes before the earliest machine deletion; exits when no leased
// coordinator remains — the next cloudy-cloud command resumes it. A failed pass is retried with
// backoff (1m, 2m, 4m … capped at the normal cadence) instead of exiting.
const watchAccounts = async (c) => {
  const dir = accounts.accountsDir(c.env);
  if (!accounts.acquireWatcher(dir)) return;
  let failures = 0;
  try {
    for (;;) {
      if (!accounts.leasedAccounts(dir).length) return;
      let failed = false;
      try { for (const line of await syncAccounts(c)) c.note(`accounts sync: ${line}`); failures = 0; }
      catch (e) { failed = true; c.note(`accounts sync: a pass failed (${safeText(e.message ?? e)}); retrying.`); }
      const leased = accounts.leasedAccounts(dir);
      if (!leased.length) return;
      const wake = failed ? Math.min(accounts.SYNC_EVERY_MS, 60_000 * 2 ** failures++)
        : Math.min(accounts.SYNC_EVERY_MS, ...leased.map((a) => Math.max(0, (a.leasedBy.deleteAt ? new Date(a.leasedBy.deleteAt).getTime() : Infinity) - accounts.BEFORE_DELETE_MS - c.now())));
      await c.sleep(Math.max(60_000, wake));
    }
  } finally { accounts.releaseWatcher(dir); }
};

const PENDING_KEY = 'CLOUDY_CLOUD_PENDING_SNAPSHOT'; // MACHINE_ID:SNAPSHOT_ID of a snapshot still being saved, so a later run waits on it instead of starting another
const SKIPPED_KEYS = 'CLOUDY_CLOUD_SKIPPED_KEYS'; // comma list of skipped optional keys whose store instructions were already shown
// Written with the pending record only after the image machine's credential was verified gone: a pending
// record without it was started by an older cloudy-cloud and may still hold a sign-in.
const PENDING_CLEAN_KEY = 'CLOUDY_CLOUD_PENDING_CLEAN';
// Written with the saved snapshot id by finishSave: an image saved without it may still contain a sign-in.
const SNAPSHOT_CLEAN_KEY = 'CLOUDY_CLOUD_SNAPSHOT_CLEAN';
// The image-sign-in bookkeeping older versions wrote (CLOUDY_CLOUD_SNAPSHOT_ACCOUNT and
// CLOUDY_CLOUD_PENDING_ACCOUNT) is dropped from the config on the next save; a leftover line is ignored.
const LEGACY_ACCOUNT_KEYS = ['CLOUDY_CLOUD_SNAPSHOT_ACCOUNT', 'CLOUDY_CLOUD_PENDING_ACCOUNT'];
const SNAPSHOT_WAIT_MS = 30 * 60_000;
const gone = (e) => e?.code === 'not_found' || e?.status === 404;
// Known limit: two image runs at the same moment can both start a snapshot; nothing serialises them.
const readKey = (file, name) => { // throws on anything but a missing file, so a read error never looks like "no snapshot pending"
  try { return readFileSync(file, 'utf8').split('\n').findLast((l) => l.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''; } catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
};

// Waits for the snapshot, saves its id, deletes the image machine (sbx, when it still exists), then drops the pending entry.
// `pending` is the pending record THIS run owns (mid:sid): the snapshot id is written only while
// that record still stands — an `image --forget` that ran during the wait cleared it, and a save
// must never write the image back after a forget (nor drop another run's pending record).
async function finishSave(c, sbx, snap, pending) {
  const t0 = c.now(); let shown = 0;
  while (snap.status === 'pending') {
    const waited = c.now() - t0;
    if (waited >= SNAPSHOT_WAIT_MS) guided(`The snapshot is still saving. Run cloudycloud coordinator image again to finish; it will not start a second one. (Snapshot ${snap.id}; the image machine was kept.)`, { short: 'The snapshot is still saving.', reason: `Snapshot ${snap.id}; the image machine was kept.`, next: 'cloudycloud coordinator image' });
    await c.sleep(5000);
    const half = Math.floor((c.now() - t0) / 30_000); // progress every 30 s of wall-clock time
    if (half > shown) { shown = half; c.progress(`Saving the image snapshot... ${Math.floor(half / 2)} min`); }
    snap = await c.provider.getSnapshot(snap.id);
  }
  const owned = () => pending === undefined || readKey(c.configFile, PENDING_KEY) === pending;
  const dropPending = () => { if (pending !== undefined && owned()) updateConfig(c.configFile, {}, [PENDING_KEY, PENDING_CLEAN_KEY]); };
  if (snap.status && snap.status !== 'ready') { dropPending(); guided(`Snapshot ${snap.id} has status ${snap.status}. The image machine was kept.`, { short: `Snapshot ${snap.id} has status ${snap.status}.`, reason: 'The image machine was kept.', next: 'cloudycloud coordinator image' }); }
  // SNAPSHOT_CLEAN is exactly the saved snapshot id: a marker naming another snapshot proves nothing.
  // `recorded` is decided BEFORE the pending record is dropped — dropping it is what flips owned().
  const recorded = owned();
  if (recorded) updateConfig(c.configFile, { [SNAPSHOT_KEY]: snap.id, [SNAPSHOT_CLEAN_KEY]: snap.id }, LEGACY_ACCOUNT_KEYS); // the pending entry stays until the machine is deleted, so a failed delete retries only the delete
  if (sbx) await sbx.kill();
  dropPending();
  updateConfig(c.configFile, {}, LEGACY_ACCOUNT_KEYS);
  if (!recorded) return c.out(`Snapshot ${safeText(snap.id)} finished, but the saved-image record was cleared meanwhile (as by coordinator image --forget) — it was NOT saved as the image. The image machine was deleted.`);
  if (c.ui.term) return c.out([c.ui.ok(`Saved snapshot ${safeText(snap.id)}`, 'the image machine is deleted'),
    hintFit(c.ui, `Saved as ${SNAPSHOT_KEY} in ${tilde(c.configFile, c.env)}`),
    c.ui.next('cloudycloud cloud')].join('\n'));
  c.out(`Saved snapshot ${safeText(snap.id)} as ${SNAPSHOT_KEY} in ${c.configFile} and deleted the image machine.\nNext: run cloudycloud cloud inside a repository, or cloudycloud coordinator start NAME --repo https://github.com/OWNER/REPO`);
}

// If an earlier run left a snapshot pending, finish that one (even when its machine is gone). Returns false when none is pending.
async function resumePending(c) {
  const pending = readKey(c.configFile, PENDING_KEY);
  const [mid, sid] = pending.split(':');
  if (!sid) return false;
  // A pending record whose clean mark does not name THIS snapshot predates the credential check (or was
  // tampered with): that snapshot may still hold a sign-in, so it is never adopted as the image. The
  // record is dropped but the snapshot and its machine are left alone.
  if (readKey(c.configFile, PENDING_CLEAN_KEY) !== sid) {
    updateConfig(c.configFile, {}, [PENDING_KEY, PENDING_CLEAN_KEY, ...LEGACY_ACCOUNT_KEYS]);
    guided(`The pending snapshot ${sid} was started by an older cloudycloud and may still contain a Claude sign-in, so it was not saved as the image (the snapshot and its machine were left alone).\nNext step: make a clean image with cloudycloud coordinator image`, { short: 'The pending snapshot may still contain a Claude sign-in.', reason: 'it was started by an older cloudy-cloud; the snapshot and its machine were left alone', next: 'cloudycloud coordinator image' });
  }
  c.progress(`A snapshot (${sid}) is already being saved. Waiting for it.`);
  let snap;
  try { snap = await c.provider.getSnapshot(sid); } catch (e) {
    if (!gone(e)) throw e; // a transient error keeps the entry
    updateConfig(c.configFile, {}, [PENDING_KEY, PENDING_CLEAN_KEY, ...LEGACY_ACCOUNT_KEYS]);
    guided(`The pending snapshot ${sid} no longer exists, so it was forgotten. Run: cloudycloud coordinator image`, { short: `The pending snapshot ${sid} no longer exists.`, reason: 'It was forgotten.', next: 'cloudycloud coordinator image' });
  }
  let sbx = null, foreign = false;
  // The recorded machine id is only a claim: connect (and so finishSave's delete) happens only when a fresh
  // listing verifies it is still our image machine — purpose, role AND this installation's install label.
  // A machine that exists but no longer verifies stays untouched and the pending record is kept, so a later
  // image run can finish it; only a machine that is really gone falls through to finishSave, which clears the
  // record after saving the snapshot id.
  try {
    // Unfiltered: a role-filtered list would miss the machine entirely if its role label is what changed.
    const row = (await c.provider.list({}, { sdk: true })).find((m) => m.id === mid && (!m.provider || m.provider === c.primary.name));
    if (row && OUR_PURPOSES.has(row.labels?.purpose) && row.labels?.role === 'coordinator-image' && row.labels?.install === installId(c.env)) sbx = await providerFor(c.provider, row).connect(mid, { retry: false });
    else foreign = !!row;
  } catch (e) { if (!gone(e)) throw e; }
  if (foreign) guided(`The pending image machine ${mid} still exists, but it could not be verified as ours (its purpose or role labels changed or are gone), so it was left alone and the pending snapshot record was kept.\nNext step: check the machine with cloudycloud machines; if it really is a leftover image machine of yours, delete it and run cloudycloud coordinator image again.`, { short: `The image machine ${mid} could not be verified as ours.`, reason: 'its labels no longer show it as ours; the machine and the pending record were kept', next: 'cloudycloud machines' });
  await finishSave(c, sbx, snap, pending);
  return true;
}

async function saveNew(c, sbx) {
  // No credential ever rides a snapshot: a sign-in the image machine still holds is removed first, then
  // verified gone — the same path launch.sh uses, so CLAUDE_CONFIG_DIR installs are covered too. The
  // pending record carries PENDING_CLEAN_KEY only when this check passed: a record without it is not trusted.
  await sbx.commands.run('c="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"; rm -f "$c" && [ ! -e "$c" ]', { timeoutMs: 30_000 });
  c.progress('Saving the image snapshot. This can take 10 to 20 minutes.');
  const snap = await c.provider.snapshot(sbx, { name: `cloudy-cloud-coordinator-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`, description: 'cloudy-cloud coordinator image' });
  // The pending record goes in even for an instantly-ready snapshot: it is what finishSave checks
  // before writing the image key (an image --forget during the save must stop the write), and
  // PENDING_CLEAN names exactly this snapshot — a mark for another id is never trusted.
  updateConfig(c.configFile, { [PENDING_KEY]: `${sbx.id}:${snap.id}`, [PENDING_CLEAN_KEY]: snap.id }, ['CLOUDY_CLOUD_PENDING_ACCOUNT']);
  return finishSave(c, sbx, snap, `${sbx.id}:${snap.id}`);
}

const STORE_NOTE = 'Stored a coordinator copy of your Instabox key as a proxy secret (machines see a placeholder).';
const ADMIN_NEXT = 'cloudycloud setup --more (or ask a workspace admin)';
// The store notice: stderr for scripts and --json; on a terminal it follows the result on stdout.
// Emitted only after the store succeeded, once.
const storeNotice = (c, res, { json = false } = {}) => { if (res === 'stored') (c.ui.term && !json ? (s) => c.out(c.ui.hint(s)) : c.note)(STORE_NOTE); };

// The store error: a real key still refuses to go on a machine (key_on_machine_refused), but the cause is the failed
// store — a personal or machine key cannot write org secrets (403 missing_scope) — and the next step is setup --more.
// The provider's failure text is quoted in the cause as one line: a newline in it could otherwise forge a
// guidance label inside a message our own error carries.
const storeError = (detail) => Object.assign(new Error(
  `Could not store the coordinator copy of your Instabox key as a proxy secret.\nWhat happened: A real key was about to be placed on a machine whose provider keeps keys off machines.\nLikely cause: Storing the coordinator key needs a workspace-admin Instabox key.${detail ? ` ${String(detail).replaceAll('\n', ' ')}` : ''}\nNext step: ${ADMIN_NEXT}.`),
  { local: true, code: 'key_on_machine_refused', short: 'Could not store the coordinator key.', reason: 'Storing the coordinator key needs a workspace-admin Instabox key.', next: ADMIN_NEXT });

// Records the secret name locally: env for this run, the config file for later ones (the loader's last-line value
// wins, so read it). Write and read failures propagate — reporting success while the name was not saved repeats the write.
const recordCoordinatorSecret = (c) => {
  c.env.CLOUDY_CLOUD_PROXY_SECRETS = [...proxySecrets(c.env), COORDINATOR_KEY_SECRET].join(',');
  const file = readKey(c.configFile, 'CLOUDY_CLOUD_PROXY_SECRETS').split(/[\s,]+/).filter(Boolean);
  if (!file.includes(COORDINATOR_KEY_SECRET)) updateConfig(c.configFile, { CLOUDY_CLOUD_PROXY_SECRETS: [...file, COORDINATOR_KEY_SECRET].join(',') });
};

// The coordinator copy of the Instabox key (the CLOUDY_CLOUD_INSTABOX_API_KEY proxy secret, host api.instabox.sh) is
// stored by `setup --more`, but a plain `setup` leaves a real INSTABOX_API_KEY without it. image and start store it
// themselves the way setup does: the provider's secrets CLI with the value on stdin — never in argv or output.
// The remote decides, not the local name list: another laptop may already have stored it (then only the name is
// recorded here), and a local name whose remote secret is gone is stale (then it is stored again). A placeholder
// (ibsec_...) or a nested coordinator has nothing storable: 'skip', and the caller's refusal explains what to do.
// Returns 'stored' | 'linked' | 'skip'; throws storeError when a store was needed and could not happen.
async function storeCoordinatorSecret(c) {
  if (!c.primary.caps.hasProxySecrets || c.primary.coordinatorEnv || typeof c.primary.storeSecret !== 'function') return 'skip';
  const key = c.env[DEFAULT_PROVIDER_KEY];
  if (!key || key.startsWith('ibsec_') || c.env.CLOUDY_CLOUD_COORDINATOR === '1') return 'skip';
  const local = proxySecrets(c.env).has(COORDINATOR_KEY_SECRET);
  const canList = typeof c.primary.listSecrets === 'function';
  let remote; // true/false when the org's secrets could be listed; undefined when they could not
  if (canList) { try { remote = (await c.primary.listSecrets()).has(COORDINATOR_KEY_SECRET); } catch { remote = undefined; } }
  if (remote === true) { if (local) return 'skip'; recordCoordinatorSecret(c); return 'linked'; }
  if (remote === false || (!local && !canList)) { // absent remotely, or the provider cannot check: store (or repair a stale name)
    try { await c.primary.storeSecret(COORDINATOR_KEY_SECRET, key); } catch (e) { throw storeError(e?.message?.replace(/Could not store the \S+ secret /, '').replaceAll(key, '[redacted]')); }
    recordCoordinatorSecret(c);
    return 'stored';
  }
  if (!local) throw storeError('the Instabox secrets could not be listed'); // remote unverifiable: do not write blind
  return 'skip'; // the local list claims it and the remote could not be checked: keep the name
}

// Optional and normally unnecessary: start uses the base template. Builds (or finishes) the coordinator image: install the tool, remove any Claude credential so no
// sign-in ever rides a snapshot, snapshot, delete the image machine. Each coordinator signs in for
// itself at `start` — there is no sign-in here anymore. A leftover image machine (the provider stops
// these 2 hours after creation) is reused by `image` instead of starting another machine.
// Only an image machine of THIS installation is ever reused, wiped, snapshotted or deleted: the workspace
// is shared, so a same-labelled machine of another installation — or one without an install label (made
// before image machines carried one) — is left alone with a guided message naming it.
async function image(c, args) {
  refuseEgress(c.env, 'image');
  if (args.includes('--forget')) { // only the config keys; the snapshot itself is never deleted
    // The pending record goes too: it is what lets a save still in flight write the snapshot back.
    updateConfig(c.configFile, {}, [SNAPSHOT_KEY, SNAPSHOT_CLEAN_KEY, PENDING_KEY, PENDING_CLEAN_KEY, ...LEGACY_ACCOUNT_KEYS]);
    return c.out('Forgot the saved coordinator image setting. The snapshot itself was not deleted; delete it with: npx instabox snapshot rm ID');
  }
  c.progress('Making the coordinator image takes about 20 minutes. It is safe to interrupt: run cloudycloud coordinator image again and it resumes.');
  const stored = await storeCoordinatorSecret(c); // repair the coordinator key on every path; a failed store is not silent
  if (await resumePending(c)) return storeNotice(c, stored);
  const mine = installId(c.env);
  const images = await find(c.provider, 'coordinator-image');
  requireProviderListed(images, c.primary.name, 'the coordinator image machine');
  const imgs = images.filter((m) => !m.provider || m.provider === c.primary.name).sort((a, b) => b.startedAt - a.startedAt);
  const img = imgs.find((m) => m.labels?.install === mine);
  const unlabeled = imgs.filter((m) => !m.labels?.install);
  if (!img && unlabeled.length) {
    const names = unlabeled.map((m) => safeText(mach(m) ?? m.id)).join(', ');
    guided(`An image machine (${names}) is still running, but it has no installation label — it may belong to another cloudycloud installation or predate labelling, so it was left alone.\nNext step: check it with cloudycloud machines; if it is a leftover of yours, delete it and run cloudycloud coordinator image again`, { short: 'An unlabeled image machine was left alone.', reason: `machine ${names} has no installation label`, next: 'cloudycloud machines' });
  }
  let sbx;
  if (img) {
    c.progress(`Using the image machine ${safeText(img.name)} you already started.`);
    sbx = await providerFor(c.provider, img).connect(img.id, { retry: false });
    await installTool(sbx, c.root); // an earlier run may have stopped during the install
  } else {
    c.progress('Creating the image machine...');
    sbx = await c.provider.create({ image: TEMPLATE, labels: { purpose: 'cloudy-cloud', role: 'coordinator-image', install: mine }, ttlSeconds: IMAGE_SECONDS, neverSuspend: true, retry: false });
    try {
      c.progress('Connecting GitHub and installing tools (this can take a few minutes)...');
      await installTool(sbx, c.root);
    } catch (e) { await sbx.kill().catch(() => {}); throw e; }
  }
  const r = await saveNew(c, sbx);
  storeNotice(c, stored);
  return r;
}

const flag = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
// A repeatable option: every value after an occurrence, in order (`--env` may appear several times).
const flags = (args, name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
// Every env file to bridge: --env FILE arguments plus the comma list in ~/.config/cloudy-cloud/env.
const envFileArgs = (args, env) => [...flags(args, '--env'), ...String(env.CLOUDY_CLOUD_ENV_FILES ?? '').split(/[\s,]+/).filter(Boolean)];

// The env-bridge half of start (env-bridge.mjs): parse each --env file, let planEnv sort names into proxied,
// consented-literal and skipped, and build the sourced file text for the literal ones. A proxied variable is
// attached to the machine by NAME only — it is one of the user's own CLOUDY_CLOUD_PROXY_SECRETS, so the value
// never leaves the laptop and the bridge never stores a secret.
async function bridgeEnv(c, files, origin) {
  const vars = new Map();
  vars.skipped = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(f, 'utf8'); }
    catch { usageError(`Cannot read the --env file ${f}.`, 'start', `Cannot read the --env file ${f}.`); }
    const parsed = parseEnvFile(text);
    for (const [k, v] of parsed) vars.set(k, v);
    vars.skipped.push(...parsed.skipped.map((s) => ({ ...s, file: f })));
  }
  const plan = await planEnv({
    vars, env: c.env, origin, consentPath: consentFile(c.env),
    // No proxy secrets on this provider: a proxy-secret name then needs consent like any other variable.
    proxy: !!c.primary.caps.hasProxySecrets,
    ask: c.tty ? (name) => c.ask(`Copy the real value of ${name} to the cloud machine? [y/N/a] `) : null,
  });
  const secrets = plan.proxied.map((p) => p.name), skipped = [...plan.skipped];
  const lines = [], literal = [], values = [];
  for (const name of plan.literal) {
    const v = String(vars.get(name));
    if (/[\r\n\0]/.test(v)) { skipped.push({ name, reason: 'the value contains a line break' }); continue; }
    lines.push(`${name}='${v.replaceAll("'", "'\\''")}'`);
    literal.push(name);
    if (v.length >= 4) values.push(v); // kept for pane and error scrubbing only — a shorter value would over-redact
  }
  // A malformed line reports only its line number and file: the text itself could be a secret.
  const shown = (s) => s.name ?? `line ${s.line}${s.file ? ` of ${s.file}` : ''}`;
  const summary = [secrets.length && `proxied by name: ${secrets.join(', ')}`, literal.length && `copied literally: ${literal.join(', ')}`, ...skipped.map((s) => `skipped ${shown(s)}: ${s.reason}`)].filter(Boolean);
  return { secrets, literal, values, skipped, summary, text: lines.length ? `${lines.join('\n')}\n` : '' };
}

const customHost = (env, key) => { try { const p = Object.values(loadProfiles(env)).find((x) => x?.keyName === key); return URL.canParse(p?.baseUrl) ? new URL(p.baseUrl).host : undefined; } catch { return undefined; } };
// The owner/repo path of a github.com https URL, without any .git suffix: the value the repo label carries.
const repoPath = (url) => url.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');

async function start(c, args) {
  refuseEgress(c.env, 'start');
  const name = args[0];
  if (!name || !NAME_RE.test(name)) usageError('Usage: cloudycloud coordinator start NAME --repo <github https url> [--branch B]\nNAME: lowercase letters, digits and -, up to 40 characters.', 'start', 'NAME must use lowercase letters, digits and hyphens (1 to 40 characters).');
  const repo = flag(args, '--repo');
  if (!repo || !REPO_RE.test(repo)) usageError('--repo must be a github.com https URL, for example https://github.com/OWNER/REPO', 'start', '--repo must be a github.com https URL.', ['For example https://github.com/OWNER/REPO']);
  const branch = flag(args, '--branch');
  if (branch && !/^[\w./-]+$/.test(branch)) usageError('--branch has characters that are not allowed.', 'start', '--branch has characters that are not allowed.');
  const model = flag(args, '--model');
  if (model !== undefined && !/^[A-Za-z0-9._:\[\]-]+$/.test(model)) usageError('--model has characters that are not allowed. Use a model name such as claude-opus-5-5 or an alias such as opus.', 'start', '--model has characters that are not allowed.', ['Use a model name such as claude-opus-5-5 or an alias such as opus.']);
  const accountArg = flag(args, '--account');
  if (accountArg !== undefined && !accounts.validLabel(accountArg)) usageError('--account takes a saved account label — lowercase letters, digits and ._@- (list them with: cloudycloud accounts ls).', 'start', '--account takes a saved account label.');
  const taskFile = flag(args, '--task-file');
  const task = taskFile ? readFileSync(taskFile, 'utf8') : flag(args, '--task');
  if (task !== undefined) {
    if (!task.trim()) usageError('The task is empty.', 'start', 'The task is empty.');
    if (Buffer.byteLength(task) > TASK_MAX) usageError(`The task is larger than ${TASK_MAX / 1000} KB.`, 'start', `The task is larger than ${TASK_MAX / 1000} KB.`);
  }
  const maxHours = c.primary.caps.maxTtlSeconds / 3600;
  const hours = flag(args, '--max-hours') === undefined ? maxHours : Number(flag(args, '--max-hours'));
  const seconds = Math.round(hours * 3600);
  if (!(seconds >= 60 && seconds <= maxHours * 3600)) usageError(`--max-hours must be a number up to ${maxHours} (${c.provider.name[0].toUpperCase()}${c.provider.name.slice(1)} deletes a machine after at most ${maxHours} hours).`, 'start', `--max-hours must be a number up to ${maxHours}.`, [`${c.provider.name[0].toUpperCase()}${c.provider.name.slice(1)} deletes a machine after at most ${maxHours} hours.`]);
  // Coordinators start from the base template unless a clean saved image is configured. An image saved before
  // the credential check still holds a Claude sign-in, so it is ignored (one note, never a stop).
  let snapshot = c.env[SNAPSHOT_KEY] || TEMPLATE;
  if (c.env[SNAPSHOT_KEY] && c.env[SNAPSHOT_CLEAN_KEY] !== c.env[SNAPSHOT_KEY]) {
    snapshot = TEMPLATE;
    c.note('Your saved coordinator image holds a Claude sign-in and is no longer needed; coordinators now start from the base template. Remove the image setting with: cloudycloud coordinator image --forget');
  }
  // The duplicate check lists by name on the primary provider only (find's role-only scan is for selector
  // lookups); its errors go through the same incomplete-inventory check before a start proceeds.
  const providerErrors = [];
  const named = await c.provider.list({ role: 'coordinator', name }, { sdk: true, onError: (e) => providerErrors.push({ provider: e.provider, code: e.code ?? 'api' }) });
  const existing = named.filter((m) => OUR_PURPOSES.has(m.labels?.purpose) && m.labels?.role === 'coordinator' && (!m.provider || m.provider === c.primary.name));
  if (providerErrors.some((e) => e.provider === c.primary.name)) { Object.defineProperty(existing, 'providerErrors', { value: providerErrors }); uniqueCoordinator(existing, `${c.primary.name}:${name}`); }
  if (existing.length) guided(`A coordinator named ${name} already exists. Stop it first: cloudycloud coordinator stop ${c.primary.name}:${name}`, { short: `A coordinator named ${name} already exists.`, next: `cloudycloud coordinator stop ${c.primary.name}:${name}` });
  // Peers for Remote Control messaging: the running coordinators this same installation made (the install-label
  // check `cloud` reattach uses), by name, excluding the one being started. A failed lookup never fails a start.
  const mine = installId(c.env);
  let peers = [];
  try {
    const all = await find(c.provider, 'coordinator');
    // find also matches machine names and ids: a coordinator named like an existing machine on this provider
    // would make every later selector ambiguous even provider-qualified, so start refuses it like a duplicate.
    if ((all.providerErrors ?? []).some((e) => !e.provider || e.provider === c.primary.name)) guided(`Could not verify the coordinator list on ${c.primary.name}, so ${name} cannot be checked against its machines. Retry when ${c.primary.name} is reachable.`, { short: `Coordinator lookup is incomplete for ${c.primary.name}.`, next: 'cloudycloud coordinator ls' });
    const alias = all.find((m) => (!m.provider || m.provider === c.primary.name) && m.labels?.name !== name && (m.name === name || m.id === name));
    if (alias) guided(`A machine on ${c.primary.name} already answers to ${name} (machine ${safeText(mach(alias) ?? alias.id ?? '')}, id ${safeText(String(alias.id ?? ''))}, coordinator ${alias.labels?.name ?? 'unnamed'}). Selectors match names, machine names and ids, so even ${c.primary.name}:${name} would stay ambiguous. Pick another name, or stop it first: cloudycloud coordinator stop ${c.primary.name}:${name}`, { short: `A machine on ${c.primary.name} already answers to ${name}.`, next: `cloudycloud coordinator stop ${c.primary.name}:${name}` });
    peers = all.filter((m) => m.state === 'running' && m.labels?.install === mine && m.labels?.name !== name && NAME_RE.test(m.labels?.name ?? '')).map((m) => m.labels.name);
  } catch (e) { if (e?.local) throw e; c.progress('Could not list the other coordinators; this one starts without peers.'); }
  let link = '';
  let screenRead = true, waiting = ''; // set when the session's screen waits on a prompt a person answers by attaching
  let needsLogin = false, loginUrl = ''; // set while the coordinator waits for its own Claude sign-in (a normal state)
  // Keys named in CLOUDY_CLOUD_PROXY_SECRETS go as attached secrets; the env file holds their names and the settings only.
  // A plain setup leaves a real INSTABOX_API_KEY without the coordinator copy: store or repair it now, then read the keys.
  const stored = await storeCoordinatorSecret(c); // throws the workspace-admin error when the store was needed and failed
  const keys = coordinatorKeys(c.env, c.primary);
  if (keys.legacy.length) {
    const k = keys.legacy[0];
    // The coordinator copy of the Instabox key is only moved by `setup --more`; other keys keep the generic setup text.
    const g = k === DEFAULT_PROVIDER_KEY
      ? { whatHappened: 'A real key was about to be placed on a machine whose provider keeps keys off machines.', likelyCause: 'The key was passed the old way, not as a proxy secret.', nextStep: 'Run `cloudycloud setup --more` (it stores the coordinator copy of your Instabox key), or ask a workspace admin.' }
      : guideObj('key_on_machine_refused');
    // The terminal fields carry the same facts the embedded labels do — the generic "passed the old way"
    // likely-cause repeats the what-happened, so the fields skip it (the message and --json keep it).
    throw Object.assign(new Error(`${k} is set as a real value, not as a proxy secret.\nWhat happened: ${g.whatHappened}\nLikely cause: ${g.likelyCause}\nNext step: ${g.nextStep}`), { local: true, code: 'key_on_machine_refused', short: `${k} is set as a real value, not as a proxy secret.`, reason: g.whatHappened, next: g.nextStep.replace(/^Run `?/, '').replaceAll('`', '') });
  }
  // An optional key that is not stored as a proxy secret is not sent (never as a value); say so, with the command to store it.
  // ANTHROPIC_API_KEY is skipped on purpose — the session unsets it itself (env -u in the tmux command) — so a
  // terminal never warns about it. The piped line and --json fields still name every skipped key, for scripts.
  const warnSkipped = keys.skipped.filter((k) => k !== 'ANTHROPIC_API_KEY');
  const custom = keys.skipped.filter((k) => !SECRET_HOSTS[k]);
  const skipNote = keys.skipped.length ? `Not sent to the coordinator (not stored as proxy secrets): ${keys.skipped.join(', ')}. Store them with \`cloudycloud setup --more\`${custom.length ? '. For a custom key: ' + custom.map((k) => guideObj('key_on_machine_refused', { secret: k, host: customHost(c.env, k) }).nextStep).join(' ') : ''}` : '';
  // On a terminal the full instructions print once per key set (recorded in the config); a set it already
  // knows gets one line instead. The full text still goes out every time in piped and --json output.
  const shownSkipped = new Set(readKey(c.configFile, SKIPPED_KEYS).split(/[\s,]+/).filter(Boolean));
  const newSkipped = warnSkipped.filter((k) => !shownSkipped.has(k));
  // --env FILE variables (and the CLOUDY_CLOUD_ENV_FILES list): a variable whose name is already in
  // CLOUDY_CLOUD_PROXY_SECRETS attaches by name like any other proxy secret; the summary names names only.
  const envFiles = envFileArgs(args, c.env);
  const bridged = envFiles.length ? await bridgeEnv(c, envFiles, repo) : { secrets: [], literal: [], values: [], skipped: [], summary: [], text: '' };
  for (const line of bridged.summary) c.note(`Environment: ${line}`);
  // A saved account starts this coordinator already signed in: --account names one, else the free
  // account used least recently is picked. A leased label is refused naming the coordinator that
  // holds it; when every saved account is leased, limited or stale, start falls back to the browser
  // sign-in (which then saves as another account).
  const accDir = accounts.accountsDir(c.env);
  let useAccount = '', resId;
  // Selection and reservation are ONE locked step before the machine exists, so a second start can
  // never pick the same account. The lease is written pending: it is not eligible for sync until the
  // credential is delivered (a watcher cannot overwrite the saved file with the image's credential).
  // The reservation carries a unique resId — an expiry or a failed create's release touches only
  // THIS reservation, never a lease that bound or a newer reservation of the same label.
  accounts.withLock(accDir, () => {
    if (accountArg) {
      const entry = accounts.readIndex(accDir)[accountArg];
      if (!entry || !existsSync(accounts.credFile(accDir, accountArg))) guided(`There is no saved account ${accountArg}. List them with: cloudycloud accounts ls`, { short: `No saved account ${accountArg}.`, next: 'cloudycloud accounts ls' });
      if (entry.leasedBy?.name) guided(`Account ${accountArg} is used by coordinator ${entry.leasedBy.name} — a saved account serves one coordinator at a time.\nNext step: pick another with cloudycloud accounts ls, or stop it with cloudycloud coordinator stop ${entry.leasedBy.name}`, { short: `Account ${accountArg} is in use by ${entry.leasedBy.name}.`, next: 'cloudycloud accounts ls' });
      if (entry.needsSignIn) guided(`Account ${accountArg} needs a fresh sign-in — its saved credential may be dead, so it is not delivered.\nNext step: sign it in again with cloudycloud coordinator login NAME --account ${accountArg} (on a coordinator already leasing it), or pick another account: cloudycloud accounts ls`, { short: `Account ${accountArg} needs a fresh sign-in.`, next: 'cloudycloud accounts ls' });
      useAccount = accountArg;
    } else useAccount = accounts.freeAccounts(accDir, c.now())[0]?.label ?? '';
    if (useAccount) { resId = randomUUID(); accounts.lease(accDir, useAccount, { name, pending: true, resId }, c.now()); }
  });
  c.progress('Creating the coordinator machine...');
  // The repo and branch labels are what `cloud` reattach checks against later; repo is the owner/repo path.
  // The install label is this installation's stable id (the same one boat/E2B workers carry): it is what
  // keeps `cloud` and `coordinator attach` off a teammate's coordinator of the same name. The account a
  // coordinator uses never rides machine metadata — machine labels are visible to the whole workspace and
  // the account label is derived from a sign-in email; the local index lease is the only record of it.
  const t0 = Date.now(); // the create timestamp, for the deadline fallback below
  let sbx;
  try {
    sbx = await c.provider.create({ image: snapshot, name: `coord-${name}`, ...((keys.secrets.length + bridged.secrets.length) && { secrets: [...keys.secrets, ...bridged.secrets] }), labels: { purpose: 'cloudy-cloud', role: 'coordinator', name, repo: repoPath(repo), install: installId(c.env), ...(branch ? { branch } : {}) }, ttlSeconds: seconds, neverSuspend: true, retry: false });
  } catch (e) {
    // A create that never produced a machine frees this start's reservation at once — pinned by
    // resId, so a concurrent start's reservation of the same label is never touched.
    if (resId) accounts.release(accDir, useAccount, { resId });
    throw e;
  }
  // The deadline comes from the machine's own deletion time once the provider reports it — the consent
  // prompts above could otherwise eat into a deadline computed before them. Only the list row of THIS
  // machine counts (another coordinator's deadline is wrong), so the fallback is the requested ttl from
  // the timestamp taken just before create — never rows[0].
  const row = await find(c.provider, 'coordinator', name).then((rows) => rows.find((m) => m.id === sbx.id)).catch(() => null);
  const deleteAt = row?.deleteAt && Number.isFinite(new Date(row.deleteAt).getTime()) ? new Date(row.deleteAt).toISOString() : new Date(t0 + seconds * 1000).toISOString();
  // One account serves one coordinator at a time: the pending reservation is bound to this machine's
  // id (the lease generation) and delete deadline — the sync watcher wakes about 10 minutes before
  // it — and released on stop or when a complete listing no longer shows the machine. If the
  // reservation is no longer ours (it expired or moved), the credential is never delivered.
  let leased = '';
  if (useAccount && accounts.bindLease(accDir, useAccount, { name, machineId: sbx.id ?? sbx.sandboxId, provider: c.primary.name, deleteAt, pending: true }, c.now())) leased = useAccount;
  if (useAccount && !leased) {
    await sbx.kill().catch(() => {}); // the machine never got the credential
    guided(`Account ${useAccount} was claimed by another coordinator while this machine was being created; the credential was not delivered and the machine was deleted.`, { short: `Account ${useAccount} could not be reserved.`, next: 'cloudycloud accounts ls' });
  }
  let delivered = false;
  try {
    c.progress('Connecting GitHub and installing tools (this can take a few minutes)...');
    const home = await installTool(sbx, c.root, c.note);
    const dir = `${home}/.config/cloudy-cloud`;
    await sbx.commands.run(`mkdir -p ${q(dir)} && chmod 700 ${q(dir)}`);
    await sbx.files.write(`${dir}/env`, `${keys.lines.join('\n')}\n${envLine('CLOUDY_CLOUD_INSTALL_ID', installId(c.env))}\n`); // values never appear in a command string; the install id lets the coordinator classify this installation's peers
    await sbx.commands.run(`chmod 600 ${q(`${dir}/env`)}`);
    // Consented literal values go in env.local: an empty mode-600 file first (the upload could briefly be 644),
    // the secret file route for the body, a chmod after. tmux sources it into Claude's environment below.
    if (bridged.text) {
      await sbx.commands.run(`umask 077 && : > ${q(`${dir}/env.local`)}`);
      await writeSecretFile(sbx, `${dir}/env.local`, bridged.text);
      await sbx.commands.run(`chmod 600 ${q(`${dir}/env.local`)}`);
    }
    c.progress('Cloning the repository...');
    await sbx.commands.run(`rm -rf ~/repo && git clone -q ${branch ? `-b ${q(branch)} ` : ''}${q(repo)} ~/repo`, { timeoutMs: SETUP_MS });
    c.progress('Starting the Claude session...');
    // Claude Code shows first-run screens (theme, login method, trust, notices) that nobody can answer on an unattended
    // machine, and they block Remote Control. The sign-in itself is per coordinator (launch.sh below); mark the rest done.
    await sbx.commands.run(`node -e ${q(FIRST_RUN_SCRIPT)}`);
    // Give the coordinator's Claude the fleet skill from this laptop, so it matches the instructions the local Claude has.
    const skillDir = join(c.root, 'skills', 'cloud-fleet');
    for (const f of readdirSync(skillDir)) await sbx.files.write(`${home}/.claude/skills/cloud-fleet/${f}`, readFileSync(join(skillDir, f)));
    // The task text goes up as a file, never in a command string; the shell in tmux reads it when Claude starts.
    if (task !== undefined) await sbx.files.write(`${home}/task.md`, `${deadlineLine(deleteAt)}\n\n${task}`);
    // With peers but no task the hello still needs a first turn, so the session opens on a hello-only prompt.
    const helloTask = task === undefined && peers.length ? HELLO_TASK : '';
    const prompt = task !== undefined ? ` "$(cat ${q(`${home}/task.md`)})"` : (helloTask ? ` ${q(helloTask)}` : '');
    // The secrets stay attached to the machine (workers are attached by name), but this Claude must not see them:
    // a setup-token cannot start Remote Control and an env token beats a sign-in (code.claude.com/docs/en/remote-control).
    // CLOUDY_CLOUD_NAME makes the launcher pass --name to claude, so the other coordinators can message this
    // session by name; CLOUDY_CLOUD_PEERS are the peer names known at start, and REPO/BRANCH feed the hello
    // message. Every one is set explicitly — an empty value too — so a bridged env.local cannot inject them.
    // env.local holds the consented literal --env variables; sourcing it here exports them to Claude's environment.
    // launch.sh (coordinator-launch.mjs) first removes any credential the image copied in — once, at the first launch,
    // so a relaunch never deletes this coordinator's own sign-in — then runs `claude auth login` when the coordinator
    // is not signed in, and execs the session command. The pane waits at the sign-in until a person finishes it.
    await sbx.files.write(`${dir}/launch.sh`, LAUNCH_SCRIPT);
    await sbx.commands.run(`chmod 700 ${q(`${dir}/launch.sh`)}`);
    // A leased account's credential is delivered before the session starts: the file is created
    // mode-600, its body travels the secret-file route (never a command string, never logged), and
    // the .credentials-removed marker goes in first so launch.sh's one-time image-credential
    // removal skips what was just delivered instead of deleting it. Only then does the lease become
    // eligible for sync — and the sync watcher starts now, before any blocking attach.
    if (leased) {
      await accounts.deliverCredential(sbx, dir, accounts.readCredential(accDir, leased));
      accounts.markDelivered(accDir, leased, sbx.id ?? sbx.sandboxId);
      delivered = true;
      accounts.ensureWatcher(c.env, c.spawnWatcher);
    }
    await sbx.commands.run(`tmux kill-session -t claude 2>/dev/null; tmux new-session -d -s claude -c ~/repo ${q(`sh ${dir}/launch.sh ${q(`${bridged.text ? `set -a; . ${q(`${dir}/env.local`)}; set +a; ` : ''}env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY CLOUDY_CLOUD_COORDINATOR=1 CLOUDY_CLOUD_DELETE_AT=${deleteAt} CLOUDY_CLOUD_NAME=${name} CLOUDY_CLOUD_PEERS=${peers.join(',')} CLOUDY_CLOUD_REPO=${q(repoPath(repo))} CLOUDY_CLOUD_BRANCH=${q(branch ?? '')} "PATH=${home}/cloudy-cloud/bin:$PATH" ${home}/cloudy-cloud/bin/cloudy-cloud --remote-control ${q(name)}${model ? ` --model ${q(model)}` : ''}${prompt}`)}`)}`);
    // The deadline watchdog runs in its own tmux session so a Claude restart never stops it.
    await sbx.files.write(`${home}/watchdog.sh`, WATCHDOG_SCRIPT);
    await sbx.commands.run(`tmux kill-session -t cc-watchdog 2>/dev/null; tmux new-session -d -s cc-watchdog ${q(`env CLOUDY_CLOUD_COORDINATOR=1 CLOUDY_CLOUD_DELETE_AT=${deleteAt} sh ${home}/watchdog.sh`)}`);
    // A session that started but cannot work (spend limit, a dead session) looks fine from outside. Read its screen.
    // Waiting for the coordinator's own Claude sign-in is a normal state — the machine is never deleted for it.
    await c.sleep(5000);
    let pane = '';
    try { pane = (await sbx.commands.run('tmux capture-pane -t claude -p -J')).stdout ?? ''; } catch (e) {
      // A command that ran and failed carries exitCode (no tmux session). Anything else is the provider or network: the session may be fine.
      if (typeof e?.exitCode === 'number') throw Object.assign(new Error(`The Claude session on the new machine exited right after it started. The machine was deleted.\nLikely cause: the launcher or Claude exited at once.\nNext: run cloudycloud coordinator start ${name} again; if it repeats, run cloudycloud coordinator image for a fresh image.`), { local: true, short: 'The Claude session on the new machine exited right after it started.', reason: 'the launcher or Claude exited at once; the machine was deleted', next: `cloudycloud coordinator start ${name}` });
      screenRead = false;
    }
    // The task is typed into the session, so its own lines can be on screen; they are not errors. Configured values are
    // removed before the screen is classified or fitted into an error, same as for `ls`/`status`.
    const scrub = (text) => [...secretValues(c.env, c.provider.keyName, consentedLiterals(c.env)), ...bridged.values].reduce((t, v) => t.split(v).join('[redacted]'), text);
    const st = paneState(scrub(pane), task ?? helloTask);
    const line = st.blocked;
    if (!line && st.waiting) waiting = st.waiting;
    if (line) {
      // A usage-limit start on a leased account marks it limited so the next start picks another.
      if (leased && accounts.LIMIT_LINE.test(line)) accounts.markLimited(accDir, leased, accounts.limitUntil(line, c.now()));
      // The code comes from the matched line, never from words in this message (classify would read "spend limit" as the cause).
      const [code, cause, next, nextCmd] = /invalid api key/i.test(line)
        ? ['coordinator_invalid_key', 'the session reports an invalid API key', `check the keys the image settings or your --env files send, then run cloudycloud coordinator start ${name} again`, `check the machine's Claude settings and your --env files, then start ${name} again`]
        : ['spend_limit', 'the Claude account on the coordinator has hit its spend or usage limit', `check the plan at claude.ai, then run cloudycloud coordinator start ${name} again`, `check the plan at claude.ai, then start ${name} again`];
      // Remote pane text is diagnostic data, not a trusted field: the cause and next are our authored words only.
      throw Object.assign(new Error(`The coordinator session started but is not working. Its screen shows: ${line}\nThe machine was deleted.\nLikely cause: ${cause}.\nNext: ${next}.`), { local: true, code, short: 'The coordinator session started but is not working.', reason: `${cause}; the machine was deleted`, details: [`screen: ${fitCells(line, 40)}`], next: nextCmd });
    }
    // Every fresh coordinator waits for its own Claude sign-in: the pane sits at `claude auth login` or at Claude's
    // own login screen. That is normal — the machine stays; `coordinator login NAME` finishes the sign-in. The
    // Remote Control link is read only once it is signed in.
    needsLogin = !(await signedIn(sbx));
    if (leased) {
      // Signed-in-false right after delivery means the saved credential was already stale: the
      // account is marked needsSignIn and the coordinator falls back to its browser sign-in.
      if (needsLogin) accounts.markNeedsSignIn(accDir, leased);
      // A first renewal can already have rotated the token on the machine — sync the newest back.
      else await accounts.syncBack(accDir, sbx, leased, c.now(), { machineId: sbx.id ?? sbx.sandboxId, provider: c.primary.name }).catch(() => {});
    }
    if (needsLogin) {
      // A sign-in URL is read back only while `claude auth login` is actually running (the login-active
      // marker): an unrelated claude.ai link left on the pane must never reach the user as a sign-in link.
      if (await loginActive(sbx)) loginUrl = st.loginUrl;
      // The sign-in URL can take a few seconds to appear on the pane; look again briefly, never longer.
      for (let i = 0; i < 3 && !loginUrl && screenRead; i++) {
        await c.sleep(3000);
        try { if (await loginActive(sbx)) loginUrl = paneState(scrub((await sbx.commands.run('tmux capture-pane -t claude -p -J')).stdout ?? ''), task ?? helloTask).loginUrl; } catch { break; }
      }
    } else if (screenRead && !waiting) {
      // Remote Control can take a few seconds to connect: look again briefly, and stop if a prompt appears. A missing link never fails start.
      link = await readLink(sbx);
      for (let i = 0; i < 3 && !link && !waiting; i++) {
        await c.sleep(3000);
        try {
          const again = paneState(scrub((await sbx.commands.run('tmux capture-pane -t claude -p -J')).stdout ?? ''), task ?? helloTask);
          waiting = again.waiting || again.blocked || '';
        } catch { break; }
        if (!waiting) link = await readLink(sbx);
      }
    }
  } catch (e) {
    e.scrubValues = [...(e.scrubValues ?? []), ...bridged.values];
    // The newest credential may already be on the machine: copy it back unless that read fails, in
    // which case the account is uncertain and marked needsSignIn. The lease is released only when
    // the machine's deletion is confirmed — while it may live, the lease stays with it.
    let failedRead = false;
    if (leased && delivered) failedRead = (await accounts.syncBack(accDir, sbx, leased, c.now(), { machineId: sbx.id ?? sbx.sandboxId, provider: c.primary.name }).catch(() => 'failed')) === 'failed';
    const killed = await sbx.kill().then(() => true).catch(() => false);
    if (leased && killed) {
      if (failedRead) accounts.markNeedsSignIn(accDir, leased);
      accounts.release(accDir, leased, { machineId: sbx.id ?? sbx.sandboxId });
    }
    throw e;
  }
  const machine = await nameOf(sbx);
  const shownMachine = safeText(machine ?? ''); // the server-reported name is display data
  // Printed commands need a selector that resolves: with more than one provider configured a bare name can
  // be ambiguous, so they carry the primary provider prefix; one provider keeps the bare name as before.
  const sel = (c.provider.providers?.length ?? 1) > 1 ? `${c.primary.name}:${name}` : name;
  if (!args.includes('--json') && skipNote && !c.ui.term) c.out(skipNote); // a terminal shows it below the success line
  if (args.includes('--json')) { c.out(JSON.stringify({ name, machine: shownMachine, remoteControlName: name, attach: `cloudycloud coordinator attach ${name}`, started: true, ...(leased && { account: leased }), ...(needsLogin ? { needsLogin: true, ...(loginUrl && { loginUrl }), next: `cloudycloud coordinator login ${sel}` } : {}), ...(link && { remoteControlUrl: link }), ...(skipNote && { skippedKeys: keys.skipped, note: skipNote }), ...(waiting && { waiting }), ...(!screenRead && { screenRead: false }) })); storeNotice(c, stored, { json: true }); return { needsLogin, loginUrl, sbx, account: leased, deleteAt }; }
  const needsLook = !screenRead || !!waiting; // only then can the first-run prompts be what blocks it
  if (c.ui.term) {
    const u = c.ui;
    const head = `Coordinator ${name} is running`;
    // The deadline lives in the ok detail; a long name drops it to its own dimmed line rather than dropping it.
    const okLine = statusLine(u, 'ok', head, [`It never pauses; the server deletes it ${u.rel(deleteAt)}.`, `the server deletes it ${u.rel(deleteAt)}`, `deleted ${u.rel(deleteAt)}`]);
    const warn = !screenRead ? [u.warn('Could not read the session screen to check it started'), u.hint('Attach once and accept any trust or Remote Control prompts.')]
      : needsLogin ? [u.warn('Waiting for Claude sign-in'), u.hint('Each coordinator has its own sign-in.')]
      : waiting ? [u.warn('The session is waiting on a prompt', fitCells(waiting, Math.max(8, u.width - 40)))] : [];
    // The block's label column takes 21 cells (Remote Control is the widest at 14). A long name first shortens the
    // Remote Control hint, then moves the two commands onto their own lines so they stay whole and runnable.
    const room = u.width - 21;
    const rc = [`open claude.ai/code or the Claude app, pick "${name}"`, `pick "${name}" on claude.ai/code or the app`, `pick "${name}"`]
      .find((v) => cellWidth(v) <= room) ?? fitCells(`pick "${name}"`, room);
    const reach = (rows) => u.block('Reach it', rows);
    const full = (v) => reach(needsLogin
      ? [['Sign in', `cloudycloud coordinator login ${sel}`], ['Terminal', `cloudycloud coordinator attach ${name}`], ['Stop', `cloudycloud coordinator stop ${name}`]]
      : [...(leased ? [['Claude account', leased]] : []), ['Remote Control', v], ['Terminal', `cloudycloud coordinator attach ${name}`], ['Stop', `cloudycloud coordinator stop ${name}`]]);
    const fits = (t) => t.split('\n').every((l) => cellWidth(l) <= u.width);
    const base = fits(full(rc)) ? full(rc)
      : [reach(needsLogin ? [['Sign in', `cloudycloud coordinator login ${sel}`]] : [...(leased ? [['Claude account', leased]] : []), ['Remote Control', rc]]), `    cloudycloud coordinator attach ${name}`, `    cloudycloud coordinator stop ${name}`].join('\n');
    // The URL goes in the block row when it fits; otherwise on its own line below, whole.
    const linkRow = !needsLogin && link && fits(full(link));
    const block = linkRow ? full(link) : base;
    // The warning wraps whole words: a key name is never cut, and a custom key keeps its host-specific instructions.
    // The full block prints once per key set; a set the config already recorded gets one short line instead.
    const skipBlock = !warnSkipped.length ? [] : !newSkipped.length
      ? [u.warn(`${warnSkipped.length} local key${warnSkipped.length === 1 ? ' was' : 's were'} not sent to the coordinator; see cloudycloud setup --more`)]
      : [
        ...wrapText(u, `Not sent to the coordinator (not stored as proxy secrets): ${warnSkipped.join(', ')}`).map((l, i) => (i ? `    ${u.dim(l)}` : u.warn(l))),
        ...(custom.length < warnSkipped.length ? [u.hint('Store them with `cloudycloud setup --more`.')] : []),
        ...custom.flatMap((k) => wrapText(u, `For ${k}: ${guideObj('key_on_machine_refused', { secret: k, host: customHost(c.env, k) }).nextStep}`).map((l) => `    ${u.dim(l)}`)),
      ];
    if (newSkipped.length) updateConfig(c.configFile, { [SKIPPED_KEYS]: [...shownSkipped, ...newSkipped].join(',') });
    c.out([okLine, ...warn, ...skipBlock, '', block, ...(loginUrl ? linkLines(u, loginUrl, 'Sign-in link') : []), ...(link && !linkRow ? linkLines(u, link) : []), ...(link ? qrLines(u, link) : []),
      ...(!link && !needsLogin ? [cmdFit(u, 'Link not ready yet. Get it with:', `cloudycloud coordinator status ${name}`)] : []),
      ...(stored === 'stored' ? [u.hint(STORE_NOTE)] : []),
      ...(needsLook || needsLogin ? ['', nextFit(u, needsLogin ? `cloudycloud coordinator login ${sel}` : `cloudycloud coordinator attach ${name}`)] : [])].join('\n'));
    return { needsLogin, loginUrl, sbx, account: leased, deleteAt }; // `cloud` attaches to — and health-checks — this same machine
  }
  c.out((!screenRead ? `Could not read the session screen to check it started.\nLook with: cloudycloud coordinator attach ${name}\n\n` : needsLogin ? 'The coordinator is waiting for its Claude sign-in (each coordinator has its own).\n\n' : waiting ? `The session is waiting on a prompt: ${waiting}\nRun: cloudycloud coordinator attach ${name}, then accept the prompt.\n\n` : '') + `Coordinator ${name} is running on machine ${shownMachine}${task !== undefined ? (needsLogin ? ' and starts on the task once it is signed in' : ' and has started on the task') : ''}. It never pauses. The server deletes it at ${deleteAt}.\n\n` +
    (needsLogin ? `Sign in to Claude on it:\n  cloudycloud coordinator login ${sel}${loginUrl ? `\n  Sign-in link: ${loginUrl}` : ''}\n\n`
      : `${leased ? `Signed in with saved account ${leased}.\n` : ''}Reach it:\n  - Remote Control: ${link || `open claude.ai/code or the Claude app and pick the session named "${name}" (the link is not ready yet; get it with: cloudycloud coordinator status ${name})`}\n  - Terminal: cloudycloud coordinator attach ${name}\n\n`) +
    `${needsLook ? 'Attach once and accept any trust or Remote Control prompts.\n' : ''}Stop it earlier with: cloudycloud coordinator stop ${name}`);
  storeNotice(c, stored); // piped stdout keeps only the result; the notice is on stderr
  return { needsLogin, loginUrl, sbx, account: leased, deleteAt };
}

async function attach(c, args, { noAttach = false, machine = null, labelArg = '' } = {}) {
  // `cloud` passes the machine it already validated (`machine`): a same-named machine created after the
  // lookup is not what this attach reaches. Without it the default lookup by name stands.
  const m = machine ?? uniqueCoordinator(await find(c.provider, 'coordinator', args[0] || usageError('Usage: cloudycloud coordinator attach NAME', 'attach', 'attach needs a coordinator name.')), args[0]);
  if (!m) guided(`No coordinator named ${args[0]}. List them with: cloudycloud coordinator ls`, { short: `No coordinator named ${args[0]}.`, next: 'cloudycloud coordinator ls', neutral: true });
  // A coordinator made by a different installation is not ours to attach to. A machine without an install
  // label predates labelling: an explicit `attach NAME` is still how one of those is reached (only `cloud`
  // reattach refuses those).
  if (m.labels?.install && m.labels.install !== installId(c.env)) guided(`Coordinator ${args[0]} belongs to a different cloudycloud installation, so it was not attached.\nNext step: list this installation's coordinators with cloudycloud coordinator ls`, { short: `Coordinator ${args[0]} belongs to a different cloudycloud installation.`, next: 'cloudycloud coordinator ls' });
  const selected = providerFor(c.provider, m);
  if (c.tty && !noAttach) { // on a terminal, open the session here
    const argv = selected.shellArgv(mach(m), ['tmux', 'attach', '-t', 'claude'], { tty: true });
    const r = c.spawn(argv[0], argv.slice(1), { stdio: 'inherit', env: { ...process.env, ...selected.shellEnv?.() }, ...selected.shellSpawnOpts?.(argv) });
    // doctor checks self-hosted boxes only; everywhere else the fix is the missing provider CLI itself.
    if (r?.error) guided(selected.name === 'self-hosted' ? `Could not start ${argv[0]} (${r.error.message}). Install it or run: cloudycloud doctor` : `Could not start ${argv[0]} (${r.error.message}). Install ${argv[0]} first.`,
      selected.name === 'self-hosted' ? { short: `Could not start ${argv[0]} (${r.error.message}).`, reason: 'Install it first, or:', next: 'cloudycloud doctor' } : { short: `Could not start ${argv[0]} (${r.error.message}).`, next: `install ${argv[0]}, then attach again` });
    const code = r?.status ?? (r?.signal ? 128 + (osConstants.signals[r.signal] ?? 0) : 1);
    // After the attach returns, an install-labeled machine runs the same post-sign-in work `login`
    // does — a new sign-in is saved, a leased account's newest credential syncs back, the link is
    // reported. A legacy machine (no install label) only gets the silent credential sync.
    if (m.labels?.install === installId(c.env)) return postAttach(c, args[0], () => selected.connect(m.id, { retry: false }), code, { machine: m, labelArg });
    const accLabel = ownAccount(c, m);
    if (accLabel) { try { const sbx = await selected.connect(m.id, { retry: false }); await accounts.syncBack(accounts.accountsDir(c.env), sbx, accLabel, c.now(), machineLease(c, m)?.leasedBy); } catch { /* the newest copy is all a failed sync loses */ } }
    return code;
  }
  if (c.ui.term) c.out(c.ui.hint('Run this to attach:'));
  c.out(`cloudycloud coordinator attach ${args[0]}`);
}

// The code the browser sign-in shows, typed into the pane's sign-in prompt: word characters only.
const CODE_RE = /^[A-Za-z0-9#_-]{1,512}$/;

// The brief `start` uploads to ~/task.md. Its lines can sit on the pane (the task is typed into the session),
// so the classifier excludes them exactly like start's own check — a quoted error is not the session's own
// error. Read size-capped and never printed; anything unreadable is treated as no brief.
const taskBrief = async (sbx) => {
  try { return (await sbx.commands.run(`head -c ${TASK_MAX + 512} "$HOME/task.md" 2>/dev/null || true`, { timeoutMs: 15_000 })).stdout ?? ''; } catch { return ''; }
};

// The session-health check `start` runs on a new session, applied after a sign-in finishes (login --code or
// an interactive attach): a session that exited, hit a spend or usage limit, or reports an invalid key is
// reported plainly, with the stop command — the machine is NEVER deleted here, so reattaching or finishing
// a sign-in can never destroy work. The only automatic deletion is start's own check on a brand-new machine.
async function afterSignIn(c, sbx, name, m, j = null) {
  let pane = '';
  try { pane = (await sbx.commands.run('tmux capture-pane -t claude -p -J', { timeoutMs: 15_000 })).stdout ?? ''; }
  catch (e) {
    if (typeof e?.exitCode !== 'number') return; // a transport failure is not a verdict: the machine stays
    guided(`The Claude session on ${name} exited. The machine was kept — nothing it did is lost.\nLikely cause: the launcher or Claude exited.\nNext: inspect it with cloudycloud coordinator attach ${name}, or stop it with cloudycloud coordinator stop ${name}.`, { short: `The Claude session on ${name} exited.`, reason: 'the launcher or Claude exited; the machine was kept', next: `cloudycloud coordinator stop ${name}` });
  }
  const line = paneState(secretValues(c.env, c.provider.keyName, consentedLiterals(c.env)).reduce((t, v) => t.split(v).join('[redacted]'), pane), await taskBrief(sbx)).blocked;
  if (!line) return; // waiting on a prompt or still at the sign-in: the machine stays
  // A usage-limit message on a leased account is recorded so the next start picks another; the
  // running coordinator's own account never switches. The mark lands only on a lease whose saved
  // identity the machine's own auth status confirms — a sign-in that switched accounts without
  // being saved leaves the old label blameless (a status carrying no identity blocks nothing).
  const accLabel = m && ownAccount(c, m);
  if (accLabel && accounts.LIMIT_LINE.test(line)) {
    const dir = accounts.accountsDir(c.env);
    const confirmed = !(j?.loggedIn === true && (j.accountUuid || j.email)) || accounts.sameAccount(accounts.readIndex(dir)[accLabel], j);
    if (confirmed) accounts.markLimited(dir, accLabel, accounts.limitUntil(line, c.now()));
  }
  const [code, cause] = /invalid api key/i.test(line)
    ? ['coordinator_invalid_key', "the session reports an invalid API key; check the keys the image settings or your --env files send"]
    : ['spend_limit', 'the Claude account on the coordinator has hit its spend or usage limit; check the plan at claude.ai'];
  guided(`The coordinator session is not working after sign-in. Its screen shows: ${line}\nThe machine was kept — inspect it with cloudycloud coordinator attach ${name}.\nLikely cause: ${cause}.\nNext: cloudycloud coordinator stop ${name}.`, { code, short: 'The coordinator session is not working after sign-in.', reason: `${cause}; the machine was kept`, details: [`screen: ${fitCells(line, 40)}`], next: `cloudycloud coordinator stop ${name}` });
}

// After an interactive attach returns: the account work FIRST — a new sign-in is saved and leased,
// or an already-saved account's newest credential syncs back silently — then the post-sign-in
// health check, then the Remote Control link (and QR, as `status` prints it) once the coordinator
// is signed in. The save runs before the health check so a usage-limit pane can never discard a
// credential the machine is already running — it marks the saved account limitedUntil instead.
// `get` connects the machine the caller already validated — never a second lookup by name; the
// attach exit status passes through.
async function postAttach(c, name, get, code, { machine = null, labelArg = '' } = {}) {
  try {
    const sbx = await get();
    const j = await authStatus(sbx);
    if (j?.loggedIn === true && j?.authMethod === 'claude.ai') {
      const carried = ownAccount(c, machine);
      const entry = carried && accounts.readIndex(accounts.accountsDir(c.env))[carried];
      // Sync or save is chosen by the identity the machine reports, not only by the lease's stale
      // flag: a lease whose saved account the auth status still confirms gets just its newest
      // credential back, but a confirmed switch to another Claude account is saved under the label
      // naming it (the lease travels with the live credential). A status that carries no identity
      // cannot prove a switch — the lease's account stands.
      if (carried && entry && !entry.needsSignIn && (!(j.accountUuid || j.email) || accounts.sameAccount(entry, j))) {
        // The account was already saved: only its newest credential goes back to the laptop.
        try { await accounts.syncBack(accounts.accountsDir(c.env), sbx, carried, c.now(), machineLease(c, machine)?.leasedBy); } catch { /* keep the attach report clean */ }
      } else {
        const label = await saveAccountFromMachine(c, sbx, machine, { labelArg, name });
        if (label) c.out(`Saved this sign-in as account ${label}; new coordinators reuse it.`);
      }
      await afterSignIn(c, sbx, name, machine, j);
      const url = await readLink(sbx);
      if (url) { for (const l of linkLines(c.ui, url)) c.out(l); for (const l of qrLines(c.ui, url)) c.out(l); }
      else c.out(`Signed in. The Remote Control link is not ready yet; get it with: cloudycloud coordinator status ${name}`);
    } else {
      await afterSignIn(c, sbx, name, machine);
      c.out(`Not signed in yet — run: cloudycloud coordinator login ${name}`);
    }
  } catch (e) { if (e?.local) throw e; c.out(`Check the session with: cloudycloud coordinator status ${name}`); }
  return code;
}

// `coordinator login NAME [--code CODE|-]` finishes a coordinator's Claude sign-in. Without --code it attaches
// to the pane so a person signs in there; with --code it types the code into the pane's sign-in prompt — the
// way a local agent completes a sign-in the user finished in the browser. `--code -` reads the code from
// stdin (first line, trimmed): the recommended form for agents, since the code never appears in argv.
async function login(c, args) {
  const name = args[0];
  let code = flag(args, '--code');
  const accountArg = flag(args, '--account');
  if (accountArg !== undefined && !accounts.validLabel(accountArg)) usageError('--account takes a saved account label — lowercase letters, digits and ._@-.', 'login', '--account takes a saved account label.');
  if (code === '-') code = (await c.stdin()).split('\n')[0].trim();
  if (code !== undefined && !CODE_RE.test(code)) usageError('--code takes 1 to 512 characters of letters, digits, #, _ and -, or - to read the code from stdin.', 'login', '--code takes 1 to 512 characters of letters, digits, #, _ and -, or - to read the code from stdin.');
  const m = uniqueCoordinator(await find(c.provider, 'coordinator', name), name);
  if (!m) guided(`No coordinator named ${name}. List them with: cloudycloud coordinator ls`, { short: `No coordinator named ${name}.`, next: 'cloudycloud coordinator ls', neutral: true });
  if (m.labels?.install && m.labels.install !== installId(c.env)) guided(`Coordinator ${name} belongs to a different cloudycloud installation, so it was not signed in.\nNext step: list this installation's coordinators with cloudycloud coordinator ls`, { short: `Coordinator ${name} belongs to a different cloudycloud installation.`, next: 'cloudycloud coordinator ls' });
  // A machine with no install label cannot be verified as this installation's: a code is never typed into it.
  // Signing in there by hand (attach, the same way `coordinator attach` stays open to legacy machines) remains.
  if (code !== undefined && m.labels?.install !== installId(c.env)) guided(`Coordinator ${name} has no installation label, so cloudycloud cannot verify it is yours; the code was not sent.\nNext step: finish the sign-in on the machine itself — attach with cloudycloud coordinator attach ${name}`, { short: `Coordinator ${name} cannot be verified as yours.`, reason: 'it has no installation label; the code was not sent', next: `cloudycloud coordinator attach ${name}` });
  const sbx = await providerFor(c.provider, m).connect(m.id, { retry: false });
  const task = await taskBrief(sbx); // the uploaded brief: its pane lines are quotes, not live state
  const paneOf = async () => {
    const raw = (await sbx.commands.run('tmux capture-pane -t claude -p -J', { timeoutMs: 15_000 })).stdout ?? '';
    // Exact configured values are removed first; paneState then removes key-shaped text.
    return paneState(secretValues(c.env, c.provider.keyName, consentedLiterals(c.env)).reduce((t, v) => t.split(v).join('[redacted]'), raw), task);
  };
  let st;
  try { st = await paneOf(); } catch (e) {
    guided(`Could not read the ${name} session screen${e?.message ? `: ${safeText(e.message)}` : ''}. Check the coordinator with cloudycloud coordinator status ${name}`, { short: `Could not read the ${name} session screen.`, next: `cloudycloud coordinator status ${name}` });
  }
  if (code === undefined) {
    // A terminal is required: signing in means seeing the pane (the URL and the code prompt live there).
    if (!c.tty) guided(`coordinator login opens the session on a terminal. For a non-interactive finish, pass the code the browser showed: cloudycloud coordinator login ${name} --code CODE`, { short: 'coordinator login needs a terminal.', reason: 'the sign-in lives in the session pane', next: `cloudycloud coordinator login ${name} --code CODE` });
    if (/Login expired|\/login/i.test(st.signin)) c.out('Type /login and sign in.');
    const r = await attach(c, args, { machine: m, labelArg: accountArg });
    // The person signs in inside the attach, then detaches: an install-labeled machine already ran
    // the post-sign-in work inside attach; a legacy machine runs it here.
    if (m.labels?.install === installId(c.env)) return r;
    return postAttach(c, name, async () => sbx, r, { machine: m, labelArg: accountArg });
  }
  // The code reaches Claude only at a live sign-in prompt: `claude auth login` must be running on the machine
  // (launch.sh's login-active marker) AND the pane's last lines must be the code prompt — transcript text that
  // merely mentions a code, or a stale prompt, must not swallow the code.
  if (!st.codePrompt || !(await loginActive(sbx))) guided(`Coordinator ${name} is not waiting for a sign-in code. Check its screen with cloudycloud coordinator status ${name}; if Claude is already running in the pane, type /login in it first (attach with cloudycloud coordinator attach ${name})`, { short: `Coordinator ${name} is not waiting for a sign-in code.`, next: `cloudycloud coordinator status ${name}` });
  // The code travels by file, never in a remote command string (a command sits in the remote shell log):
  // written to a mode-600 file in the 700 config dir, loaded into the tmux buffer, pasted, then removed.
  const home = (await sbx.commands.run('printf %s "$HOME"', { timeoutMs: 15_000 })).stdout.trim();
  const codeFile = `${home}/.config/cloudy-cloud/.signin-code`;
  await sbx.commands.run(`umask 077 && : > ${q(codeFile)}`, { timeoutMs: 15_000 });
  await sbx.files.write(codeFile, code);
  await sbx.commands.run(`chmod 600 ${q(codeFile)} && tmux load-buffer ${q(codeFile)} && tmux paste-buffer -t claude && tmux send-keys -t claude Enter; tmux delete-buffer 2>/dev/null; rm -f ${q(codeFile)}`, { timeoutMs: 30_000 });
  const t0 = c.now();
  while (c.now() - t0 < 60_000) {
    if (await signedIn(sbx)) {
      // Signed in — save the sign-in as an account FIRST, so the post-sign-in health check can
      // never lose a credential the machine is already running: a usage-limit pane marks the saved
      // account limitedUntil (afterSignIn does it) instead of discarding the sign-in.
      const label = await saveAccountFromMachine(c, sbx, m, { labelArg: accountArg, name });
      if (label) c.out(`Saved this sign-in as account ${label}; new coordinators reuse it.`);
      await afterSignIn(c, sbx, name, m);
      const url = await readLink(sbx);
      return c.out(`Coordinator ${name} is signed in to Claude.${url ? `\nRemote Control: ${url}` : ''}`);
    }
    await c.sleep(2000);
  }
  guided(`The code was sent, but Claude on ${name} is still not signed in after 60 seconds. Look at the session with cloudycloud coordinator login ${name}: the browser sign-in may not have finished, or the code may be wrong.`, { short: `Claude on ${name} is still not signed in.`, reason: 'the code was sent but the sign-in did not finish in 60 seconds', next: `cloudycloud coordinator login ${name}` });
}

// Reads a coordinator's screen once, read-only. waiting is the prompt line a person must answer ('' if none);
// read is false when the screen could not be read (machine not running, network, no tmux session).
async function screenOf(c, m, { withLink = false } = {}) {
  const none = { read: false, waiting: '', signin: false, loginUrl: '', link: '', blocked: '', stale: '' };
  if (m.state && m.state !== 'running') return none;
  // The sign-in URL is read back only for a coordinator this installation made AND only while `claude auth
  // login` is actually running there (the login-active marker): an unverified machine gets no loginUrl, and
  // an unrelated claude.ai link left on the pane is never reported as the sign-in link.
  let own = false;
  try { own = m.labels?.install === installId(c.env); } catch { /* an unreadable install id verifies nothing */ }
  try {
    const selected = providerFor(c.provider, m);
    const sbx = await selected.connect(m.id, { retry: false });
    const raw = (await sbx.commands.run('tmux capture-pane -t claude -p -J', { timeoutMs: 15_000 })).stdout ?? '';
    // Exact key values (and consented MCP tokens) are removed first; paneState then removes key-shaped text.
    const pane = secretValues(c.env, selected.keyName, consentedLiterals(c.env)).reduce((t, v) => t.split(v).join('[redacted]'), raw);
    const st = paneState(pane);
    const signin = !!st.signin;
    const loginUrl = own && signin && (await loginActive(sbx)) ? st.loginUrl : '';
    // No Remote Control link while the pane waits at the sign-in: there is no session to link to yet.
    // blocked and stale ride along for the account bookkeeping (limitedUntil / needsSignIn marks).
    return { ...none, read: true, waiting: st.waiting || st.blocked, signin, loginUrl, blocked: st.blocked ?? '', stale: st.stale ?? '', link: withLink && !signin ? await readLink(sbx) : '' };
  } catch { return none; }
}
const screenText = (r) => (!r.read ? 'screen not read' : r.signin ? 'waiting for Claude sign-in' : r.waiting ? `waiting on a prompt: ${r.waiting}` : '-');

async function status(c, args) {
  const m = uniqueCoordinator(await find(c.provider, 'coordinator', args[0]), args[0]);
  if (!m) guided(`No coordinator named ${args[0]}. List them with: cloudycloud coordinator ls`, { short: `No coordinator named ${args[0]}.`, next: 'cloudycloud coordinator ls', neutral: true });
  const r = await screenOf(c, m, { withLink: true }), name = args[0], state = safeText(m.state ?? '') || 'unknown';
  // The account the screen implies: limit → limitedUntil, dead sign-in → needsSignIn, healthy → sync back.
  if (r.read) await accountFromScreen(c, m, r);
  const shown = safeText(mach(m) ?? '') || 'unknown'; // the server-reported name is display data
  const multiProvider = (c.provider.providers?.length ?? 1) > 1;
  const attach = `cloudycloud coordinator attach ${name}`;
  // The printed login command must resolve: with several providers configured it carries the row's provider.
  const sel = multiProvider ? `${m.provider ?? c.primary.name}:${name.slice(name.indexOf(':') + 1)}` : name;
  const accLabel = ownAccount(c, m);
  if (args.includes('--json')) return c.out(JSON.stringify({ name, provider: m.provider ?? c.primary.name, machine: shown, state, screenRead: r.read, ...(accLabel && { account: accLabel }), ...(r.signin ? { needsLogin: true, ...(r.loginUrl && { loginUrl: r.loginUrl }), next: `cloudycloud coordinator login ${sel}` } : {}), ...(r.waiting && { waiting: r.waiting }), ...(r.link && { remoteControlUrl: r.link }), attach }));
  if (c.ui.term) {
    const u = c.ui;
    const screen = !r.read ? 'not readable' : r.signin ? u.paint(u.col.warn, 'waiting for Claude sign-in') : r.waiting ? `waiting on a prompt: ${u.paint(u.col.warn, fitCells(r.waiting, Math.max(8, u.width - 35)))}` : 'no prompt waiting';
    // a stopped coordinator has no live session to attach to: no attach action
    return c.out([u.block(`Coordinator ${name}`, [...(multiProvider ? [['Provider', m.provider ?? c.primary.name]] : []), ['Machine', shown], ['State', state], ['Screen', screen]]), ...(r.link ? [...linkLines(u, r.link), ...qrLines(u, r.link)] : []), ...(r.loginUrl ? linkLines(u, r.loginUrl, 'Sign-in link') : []), r.signin ? nextFit(u, `cloudycloud coordinator login ${sel}`) : r.waiting ? nextFit(u, `cloudycloud coordinator attach ${name}`) : state === 'running' ? attachFit(u, name) : ''].filter(Boolean).join('\n'));
  }
  c.out([`Coordinator ${name}${multiProvider ? ` on ${m.provider ?? c.primary.name}` : ''} machine ${shown}: ${state}`, `Screen: ${screenText(r)}`, r.link && `Remote Control: ${r.link}`, r.loginUrl && `Sign-in link: ${r.loginUrl}`, r.signin ? `Next: cloudycloud coordinator login ${sel}` : r.waiting ? `Answer it by attaching, or with Remote Control: ${attach}` : `Attach: ${attach}`].filter(Boolean).join('\n'));
}

async function ls(c, args = []) {
  const asJson = args.includes('--json');
  // The lease snapshot is taken BEFORE the listing: a lease created while the inventory is in
  // flight is newer than it, so it is never a release candidate here.
  let preLeases = [];
  try { preLeases = accounts.leasedAccounts(accounts.accountsDir(c.env)); } catch { /* a damaged index must not break the listing — nothing is released on it */ }
  const rows = await find(c.provider, 'coordinator');
  // A complete listing is also how stale leases die: a coordinator the listing no longer shows
  // cannot still hold its account. providerErrors mean the inventory is partial — release nothing.
  if (preLeases.length) await releaseStaleLeases(c, rows, preLeases);
  for (const e of rows.providerErrors ?? []) c.note(`cloudycloud coordinator: could not list ${e.provider}; that provider's coordinators are omitted.`);
  if (!rows.length) {
    if (asJson) return c.out('[]');
    if (!c.ui.term) return c.out('No coordinators.');
    // On a provider that cannot run coordinators there is no coordinator command to point at.
    if (c.provider.text?.coordinatorRefusal || !c.primary.caps?.hasSnapshots) return c.out('  No coordinators yet.');
    return c.out(['  No coordinators yet.', c.ui.next('cloudycloud cloud')].join('\n'));
  }
  // Names and states come from the server, so strip terminal control characters before printing them.
  const clean = (v) => safeText(v ?? '').replace(/\n/g, ' ');
  const when = (v) => { const d = new Date(v); return Number.isFinite(d.getTime()) ? d.toISOString() : 'unknown'; };
  const data = rows.map((m) => ({ name: clean(m.labels?.name) || 'unnamed', provider: m.provider ?? c.primary.name, state: clean(m.state) || 'unknown', created: when(m.startedAt), machine: clean(mach(m)) || 'unknown',
    deleteAt: m.deleteAt ? clean(m.deleteAt) : '' }));
  const multiProvider = (c.provider.providers?.length ?? 1) > 1;
  // One pane read per coordinator, at most a few at a time so a long list cannot flood the provider.
  const screens = new Array(rows.length), cap = Math.min(4, c.primary.caps?.maxConcurrentCalls || 4);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(cap, rows.length) }, async () => { while (next < rows.length) { const i = next++; screens[i] = await screenOf(c, rows[i]); if (screens[i].read) await accountFromScreen(c, rows[i], screens[i]); } }));
  data.forEach((d, i) => { d.screen = data[i].state === 'running' ? screenText(screens[i]) : '-'; }); // only a running session has a screen to read
  if (asJson) return c.out(JSON.stringify(data));
  if (c.ui.term) {
    const u = c.ui, color = { running: u.col.ok, creating: u.col.warn, suspended: u.col.warn, paused: u.col.warn };
    const noted = data.some((d) => d.screen !== '-'); // a column only when some screen needs a look
    // The "next" hint needs a server name that is also a valid argument; a sign-in gets `login`, a prompt `attach`.
    const argOk = (d, i) => NAME_RE.test(rows[i].labels?.name ?? '');
    const signinRow = data.find((d, i) => d.screen === 'waiting for Claude sign-in' && argOk(d, i));
    const waitingRow = data.find((d, i) => d.screen.startsWith('waiting on a prompt') && argOk(d, i));
    const nextCmd = signinRow ? `cloudycloud coordinator login ${multiProvider ? `${signinRow.provider}:${signinRow.name}` : signinRow.name}` : waitingRow ? `cloudycloud coordinator attach ${waitingRow.name}` : '';
    const done = (text) => c.out(nextCmd ? `${text}\n\n${nextFit(u, nextCmd)}` : text);
    // DELETES is the relative time only; the ISO date stays in the piped TSV.
    const rowCells = (d, machine) => [d.name, ...(multiProvider ? [d.provider] : []), [[d.state, color[d.state] ?? u.col.err]], u.rel(d.created), ...(machine ? [d.machine] : []),
      d.deleteAt ? [[u.rel(d.deleteAt)]] : [['never', u.col.dim]]];
    const fixedTable = (machine) => u.table(['NAME', ...(multiProvider ? ['PROVIDER'] : []), 'STATE', 'STARTED', ...(machine ? ['MACHINE'] : []), 'DELETES'], data.map((d) => rowCells(d, machine)));
    const widest = (t) => Math.max(...t.split('\n').map(cellWidth));
    // The SCREEN column gets the width left after the fixed columns. A prompt that does not fit whole moves to
    // wrapped dimmed sub-lines under its row — it is never cut mid-word with an ellipsis.
    const build = (machine) => {
      const cells = data.map((d) => [...rowCells(d, machine), [[d.screen, d.screen.startsWith('waiting') ? u.col.warn : u.col.dim]]]);
      return u.table(['NAME', ...(multiProvider ? ['PROVIDER'] : []), 'STATE', 'STARTED', ...(machine ? ['MACHINE'] : []), 'DELETES', 'SCREEN'], cells);
    };
    const buildTwo = (machine) => {
      const promptOnly = (d) => d.screen.startsWith('waiting on a prompt:'); // 'waiting for Claude sign-in' stays whole — it names itself
      const cells = data.map((d) => [...rowCells(d, machine), [[promptOnly(d) ? 'waiting' : d.screen, d.screen.startsWith('waiting') ? u.col.warn : u.col.dim]]]);
      const lines = u.table(['NAME', ...(multiProvider ? ['PROVIDER'] : []), 'STATE', 'STARTED', ...(machine ? ['MACHINE'] : []), 'DELETES', 'SCREEN'], cells).split('\n');
      const out = [lines[0]];
      data.forEach((d, i) => { out.push(lines[i + 1]); if (promptOnly(d)) out.push(...wrapText(u, d.screen.slice(21)).map((l) => `    ${u.dim(l)}`)); });
      return out.join('\n');
    };
    const longest = noted ? Math.max(...data.map((d) => cellWidth(d.screen))) : 0;
    for (const machine of [true, false]) {
      const fixed = fixedTable(machine), room = u.width - widest(fixed);
      if (!noted) { if (room >= 0) return done(fixed); continue; }
      if (longest + 3 <= room) return done(build(machine)); // every screen fits whole in its column
      const t = buildTwo(machine);
      if (widest(t) <= u.width) return done(t);
    }
    // A window too narrow even for that gets one short block per coordinator instead of wrapped columns.
    return done(data.map((d) => [`  ${u.bold(d.name)} [${d.state}]`, ...(multiProvider ? [`    Provider: ${d.provider || c.primary.name}`] : []), `    Machine: ${d.machine}`, `    Created: ${d.created}`, `    Deletes: ${d.deleteAt || 'never'}`, ...(d.screen !== '-' ? [`    Screen: ${fitCells(d.screen, u.width - 12)}`] : [])].join('\n')).join('\n\n'));
  }
  c.out(['NAME', ...(multiProvider ? ['PROVIDER'] : []), 'STATE', 'CREATED', 'MACHINE', 'DELETES', 'WAITING'].join('\t'));
  for (const d of data) c.out([d.name, ...(multiProvider ? [d.provider] : []), d.state, d.created, d.machine, d.deleteAt || 'never', d.screen].join('\t'));
}

async function stop(c, args) {
  const name = args[0] || usageError('Usage: cloudycloud coordinator stop NAME', 'stop', 'stop needs a coordinator name.');
  const m = uniqueCoordinator(await find(c.provider, 'coordinator', name), name);
  if (!m) guided(`No coordinator named ${name}. List them with: cloudycloud coordinator ls`, { short: `No coordinator named ${name}.`, next: 'cloudycloud coordinator ls', neutral: true });
  const accLabel = ownAccount(c, m);
  // Before the machine goes, its newest credential comes back to the laptop. 'failed' — or no read
  // at all — means the saved copy was never verified current: the machine carries the newer token
  // away, so the account is marked needsSignIn before its lease is released.
  let verified = false;
  if (accLabel && m.state === 'running') {
    try {
      const sbx = await providerFor(c.provider, m).connect(m.id, { retry: false });
      verified = (await accounts.syncBack(accounts.accountsDir(c.env), sbx, accLabel, c.now(), machineLease(c, m)?.leasedBy)) !== 'failed';
    } catch (e) { c.note(`cloudycloud: could not sync the credential back to account ${accLabel} (${safeText(e.message ?? e)}); the newest token goes with the machine.`); }
  }
  c.progress('Deleting the coordinator machine...');
  const selected = providerFor(c.provider, m);
  await selected.delete(m.id, { sdk: true });
  if (accLabel) {
    const dir = accounts.accountsDir(c.env);
    if (!verified) accounts.markNeedsSignIn(dir, accLabel);
    accounts.release(dir, accLabel, { machineId: m.id });
  }
  // Both name our own command when the provider has one (listMachinesUi), so the provider stays behind cloudy-cloud.
  if (c.ui.term) return c.out([statusLine(c.ui, 'ok', `Deleted coordinator ${name}`, [`${(c.provider.providers?.length ?? 1) > 1 ? `${selected.name} ` : ''}machine ${safeText(mach(m))}`]),
    c.ui.hint('Its workers keep running until their own deadline.'),
    hintFit(c.ui, `List machines: ${c.provider.text.listMachinesUi ?? c.provider.text.listMachines}`)].join('\n'));
  c.out(`Deleted coordinator ${name} (${(c.provider.providers?.length ?? 1) > 1 ? `${selected.name} ` : ''}machine ${safeText(mach(m))}). Its workers keep running until their own delete deadline (6 hours by default). Check with: ${selected.text.listMachinesUi ?? selected.text.listMachines}`);
}

// Run ON a coordinator machine by the coordinator itself: checks that nothing is lost, then deletes this machine.
async function finish(c, args, deps) {
  const force = args.includes('--force');
  const host = deps.hostname ?? osHostname();
  const mname = (c.provider.providers ?? [c.provider]).map((p) => p.localMachineName(host)).find(Boolean) ?? '';
  const notHere = `This is not a coordinator machine (hostname ${host}). finish only runs on a machine started with: cloudycloud coordinator start`;
  const notHereFields = { short: 'This is not a coordinator machine.', reason: `hostname ${host}`, next: 'cloudycloud coordinator start NAME --repo URL' };
  if (!mname) guided(notHere, notHereFields);
  const me = (await c.provider.list({ role: 'coordinator' })).find((m) => mach(m) === providerFor(c.provider, m).localMachineName(host) && OUR_PURPOSES.has(m.labels?.purpose) && m.labels?.role === 'coordinator');
  if (!me?.id) guided(notHere, notHereFields);
  const coordinatorProvider = providerFor(c.provider, me);
  const verified = [`machine ${safeText(mach(me))} (${safeText(me.id)}), coordinator ${safeText(me.labels?.name)}`];
  if (force) verified.push('--force: skipped the git and worker checks');
  else {
    const repo = deps.repoDir ?? join(homedir(), 'repo');
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const problems = [];
    let dirty, current, branches;
    try {
      dirty = git('status', '--porcelain');
      current = git('rev-parse', '--abbrev-ref', 'HEAD');
      branches = git('for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').filter(Boolean);
    } catch (e) { guided(`Could not read the git repo ${repo}: ${e.stderr || e.message}`, { short: `Could not read the git repo ${repo}.`, reason: e.stderr || e.message, details: ['Or skip the checks and delete anyway: cloudy-cloud coordinator finish --force'], next: 'fix the problem above, then run: cloudy-cloud coordinator finish' }); }
    if (dirty) problems.push(`${repo} has uncommitted changes:\n${dirty.split('\n').slice(0, 10).join('\n')}`);
    // Query origin directly. Fetch its advertised heads into a unique private namespace so
    // stale refs/remotes/origin entries cannot prove publication and finish cannot rewrite them.
    const namespace = `refs/cloudycloud/finish-check/${randomUUID()}`;
    let originRefs = [];
    let originError;
    try {
      git('fetch', '--no-tags', '--refmap=', '--no-write-fetch-head', 'origin', `+refs/heads/*:${namespace}/*`);
      originRefs = git('for-each-ref', '--format=%(refname)', namespace).split('\n').filter(Boolean);
    } catch {
      originError = 'Could not verify the current branches on origin. Check that origin is reachable and try again; finish will not delete this machine without a successful check.';
    }
    if (originError) problems.push(originError);
    else {
      const contained = (ref) => {
        const oid = git('rev-parse', '--verify', ref);
        return Boolean(git('for-each-ref', '--format=%(refname)', `--contains=${oid}`, namespace));
      };
      for (const b of branches) {
        if (!contained(b)) problems.push(`Branch ${b.slice('refs/heads/'.length)} has unpushed commits not reachable from any current branch on origin; push it with: git push origin ${q(b.slice('refs/heads/'.length))}`);
      }
      if (current === 'HEAD' && !contained('HEAD')) problems.push('HEAD is detached and is not contained in any current branch on origin, so its commits may be unpushed. Push them to a branch first: git push origin HEAD:refs/heads/<branch>');
    }
    try {
      if (originRefs.length) execFileSync('git', ['-C', repo, 'update-ref', '--stdin'], {
        encoding: 'utf8', input: `${originRefs.map((ref) => `delete ${ref}`).join('\n')}\n`, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch { problems.push('Could not clean up the private origin verification refs; finish will not delete this machine.'); }
    const owners = new Set(), ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{3}$/;
    try {
      const lines = readFileSync(deps.ownerFile ?? ownerFile(c.env), 'utf8').split(/\s+/).filter(Boolean);
      for (const owner of lines) if (ownerPattern.test(owner)) owners.add(owner); else problems.push('The coordinator owner marker is invalid, so finish cannot identify all of its worker machines.');
    } catch (e) { if (e.code !== 'ENOENT') problems.push('The coordinator owner marker could not be read, so finish cannot identify all of its worker machines.'); }
    const sessionDir = deps.sessionMetadataDir ?? join(process.env.CLOUDY_CLOUD_SESSION_HOME || homedir(), '.config/cloudy-cloud/sessions');
    try {
      for (const entry of readdirSync(sessionDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json'))) {
        try {
          const metadata = JSON.parse(readFileSync(join(sessionDir, entry.name), 'utf8'));
          if (!ownerPattern.test(metadata?.owner ?? '')) problems.push('A named-session owner record is invalid, so finish cannot identify all of its worker machines.');
          else owners.add(metadata.owner);
        } catch { problems.push('A named-session owner record could not be read, so finish cannot identify all of its worker machines.'); }
      }
    } catch (e) { if (e.code !== 'ENOENT') problems.push('Named-session owner records could not be read, so finish cannot identify all of their worker machines.'); }
    if (!owners.size) problems.push('Could not verify a coordinator server owner. Start its MCP server before running finish; finish will not delete this machine without a verified owner.');
    let machines = [], listErrors = [];
    try { machines = await c.provider.list({ purpose: 'cloudy-cloud' }, { onError: (e) => listErrors.push(e) }); }
    catch (e) { listErrors.push(e); }
    if (!Array.isArray(machines) || listErrors.length) {
      const providers = (c.provider.providers ?? [c.provider]).map((p) => p.name).join(', ');
      problems.push(`Could not verify the machine inventory on every configured provider (${providers}); finish will not delete this machine.`);
    } else {
      const workers = machines.filter((m) => owners.has(m.labels?.owner) && !(providerFor(c.provider, m) === coordinatorProvider && String(m.id) === String(me.id)) && !/delet/.test(m.state ?? ''));
      if (workers.length) problems.push(`${workers.length} worker machine(s) of this coordinator are still running (${workers.map((m) => m.name || m.id).join(', ')}). Stop them with cloud_agent_stop first.`);
    }
    if (problems.length) guided(`Not deleting this machine, because work could be lost:\n- ${problems.join('\n- ')}\nFix these and run finish again, or use --force to delete anyway.`, { short: 'Not deleting this machine, because work could be lost.', details: [...problems.map((p) => `- ${p}`), 'Fix these and run finish again, or use --force to delete anyway.'], next: 'fix the problems above, then run: cloudy-cloud coordinator finish' });
    verified.push('working tree clean', `pushed: all local branches are reachable from current origin heads: ${safeText(branches.map((b) => b.slice('refs/heads/'.length)).join(', '))}`, 'no running workers');
  }
  // One attempt; list and delete here use the raw API, as finish always has (ls, attach, stop use the SDK).
  await providerFor(c.provider, me).delete(me.id, { retries: 0 }).catch((e) => { throw e.status ? Object.assign(new Error(`Delete failed: HTTP ${e.status}`), { local: true }) : e; });
  if (c.ui.term) return c.out([...verified.flatMap((v) => wrapText(c.ui, v).map((l, i) => (i ? `    ${c.ui.dim(l)}` : c.ui.ok(l)))), ...wrapText(c.ui, `Deleted this machine (${safeText(mach(me))})`).map((l, i) => (i ? `    ${c.ui.dim(l)}` : c.ui.ok(l)))].join('\n'));
  c.out(`Verified: ${verified.join('; ')}.\nDeleted this machine (${safeText(mach(me))}).`);
}

// `cloudy-cloud accounts ls|rm|sync`: the saved Claude accounts coordinators reuse. `ls` and `rm`
// touch only the laptop's saved files and index — the Claude account itself is never affected.
async function accountsCmd(c, args) {
  const dir = accounts.accountsDir(c.env);
  const sub = args[0];
  if (sub === 'ls') {
    // A leased account whose coordinator no longer exists is freed here too — the same complete-
    // inventory check `coordinator ls` runs, with the lease snapshot taken before the listing.
    const pre = accounts.leasedAccounts(dir);
    if (pre.length) await releaseStaleLeases(c, await find(c.provider, 'coordinator'), pre);
    const now = c.now(), list = accounts.listAccounts(dir);
    const agents = claudeTokens(c.env).map((n) => ({ label: accountLabel(c.env, n), state: limitedTo(c.env, n, now) ? `limited until ${new Date(limitedTo(c.env, n, now)).toISOString().slice(0, 16).replace('T', ' ')}` : 'ready' }));
    if (args.includes('--json')) return c.out(JSON.stringify([...list.map((a) => accounts.accountRow(a, now, list)), ...agents.map((a) => ({ ...a, use: 'cloud agents' }))]));
    if (agents.length) c.out(`Cloud agents\n${c.ui.table(['ACCOUNT', 'STATE'], agents.map((a) => [a.label, a.state]))}\nAdd another: cloudycloud accounts add\n\nCoordinators`);
    if (!list.length) return c.out('No saved accounts yet — a coordinator sign-in is saved as an account automatically.');
    const rows = list.map((a) => accounts.accountRow(a, now, list));
    return c.out(c.ui.table(['LABEL', 'EMAIL', 'STATE', 'LAST USED'], rows.map((r) => [r.label, r.email || '-', r.state, r.lastUsed])));
  }
  if (sub === 'rm') {
    const label = args[1];
    if (!accounts.validLabel(label ?? '')) guided(`Usage: cloudycloud accounts rm LABEL`, { short: 'accounts rm needs a saved account label.', details: ['Usage: cloudycloud accounts ls [--json] | add | import | rm LABEL | sync [--watch]', 'List them with: cloudycloud accounts ls'], next: 'cloudycloud accounts ls' });
    // The lease check, the file removal and the index update are one locked step — a lease granted
    // mid-remove can never strand a delivered credential whose index row is already gone.
    accounts.withLock(dir, () => {
      const entry = accounts.readIndex(dir)[label];
      if (!entry && !existsSync(accounts.credFile(dir, label))) guided(`There is no saved account ${label}. List them with: cloudycloud accounts ls`, { short: `No saved account ${label}.`, next: 'cloudycloud accounts ls', neutral: true });
      if (entry?.leasedBy?.name) guided(`Account ${label} is used by coordinator ${entry.leasedBy.name} — a saved account serves one coordinator at a time.\nNext step: stop it with cloudycloud coordinator stop ${entry.leasedBy.name}`, { short: `Account ${label} is in use by ${entry.leasedBy.name}.`, next: `cloudycloud coordinator stop ${entry.leasedBy.name}` });
      // The credential file plus leftover temp files of its writes go together. Only a missing file
      // is ignored — any other unlink failure is reported, and the index entry stays while the
      // credential file does (the account is still there).
      const { gone, failed } = accounts.removeAccountFiles(dir, label);
      if (!gone || failed.length) {
        if (entry && gone) accounts.updateAccount(dir, label, () => null);
        guided(`Could not remove every file of saved account ${label}: ${failed.map((p) => safeText(p)).join('; ')}.${gone ? ' Its index entry was removed anyway.' : ' The account is still saved.'}`, { short: `Could not remove every file of ${label}.`, next: `check the account files under ${tilde(dir, c.env)}, then run cloudycloud accounts rm ${label} again` });
      }
      if (entry) accounts.updateAccount(dir, label, () => null);
    });
    return c.out(`Removed saved account ${label}. The Claude account itself is unaffected — only this laptop's saved credential and lease record were deleted.`);
  }
  if (sub === 'sync') {
    if (args.includes('--watch')) return watchAccounts(c);
    for (const line of await syncAccounts(c)) c.out(line);
    return;
  }
  guided(`Usage: cloudycloud accounts ls [--json] | add | import | rm LABEL | sync [--watch]`, { short: `${sub ? `"${sub}" is not an` : 'accounts needs a'} command.`, details: ['Usage: cloudycloud accounts ls [--json] | add | import | rm LABEL | sync [--watch]'], next: 'cloudycloud accounts --help', wrapShort: true });
}

// Rejects bad arguments before any key is read or the network is touched.
const START_OPTIONS = ['--repo', '--branch', '--task', '--task-file', '--max-hours', '--model', '--env', '--account'];
const CLOUD_OPTIONS = ['--name', '--branch', '--max-hours', '--model', '--env', '--account'];
const CLOUD_FLAGS = ['--no-attach', '--json'];
function validateArgs(cmd, args) {
  const bad = (message, short = message) => usageError(`${message}\nRun: cloudycloud coordinator ${cmd} --help`, cmd, short);
  if (cmd === 'cloud') {
    const seen = new Set();
    const badCloud = (message) => guided(`${message}\nUsage: cloudycloud cloud [--name N] [--branch B] [--max-hours H] [--model M] [--env FILE]... [--no-attach] [--json]`, { short: message, next: 'cloudycloud cloud --help', wrapShort: true });
    for (let i = 0; i < args.length; i++) {
      const option = args[i];
      if (CLOUD_FLAGS.includes(option)) { if (seen.has(option)) badCloud(`Repeated option: ${option}`); seen.add(option); continue; }
      if (!CLOUD_OPTIONS.includes(option)) badCloud(`Unknown argument: ${option}`);
      // --env is repeatable (same as on start): it is not kept in `seen`.
      if (option === '--env') { if (args[i + 1] === undefined || args[i + 1].startsWith('--')) badCloud(`Missing value for ${option}.`); i++; continue; }
      if (seen.has(option)) badCloud(`Repeated option: ${option}`);
      if (args[i + 1] === undefined || args[i + 1].startsWith('--')) badCloud(`Missing value for ${option}.`);
      seen.add(option);
      i++;
    }
    return;
  }
  if (cmd === 'image') { if (args.some((a) => a !== '--save' && a !== '--forget') || args.length > 1) bad('Expected image, image --save or image --forget.'); return; }
  if (cmd === 'status') { if (!SELECTOR_RE.test(args[0] ?? '') || args.slice(1).some((a) => a !== '--json') || args.length > 2) bad('Expected status NAME [--json].'); return; }
  if (cmd === 'ls') { if (args.some((a) => a !== '--json') || args.length > 1) bad('Expected ls [--json].'); return; }
  if (cmd === 'finish') { if (args.some((a) => a !== '--force') || args.length > 1) bad('finish takes only --force.'); return; }
  if (cmd === 'login') {
    if (!SELECTOR_RE.test(args[0] ?? '')) bad('Expected login NAME [--code CODE|-] [--account LABEL].');
    const rest = args.slice(1);
    // --code CODE|- and --account LABEL may each appear once, in either order; the values are checked
    // in login() itself (its own rules decide), so any value shape reaches it.
    const seen = new Set();
    for (let i = 0; i < rest.length; i++) {
      const option = rest[i];
      if (option !== '--code' && option !== '--account') bad('Expected login NAME [--code CODE|-] [--account LABEL].');
      if (seen.has(option)) bad(`Repeated option: ${option}`);
      seen.add(option);
      if (rest[i + 1] === undefined || (option === '--account' && rest[i + 1].startsWith('-'))) bad('Expected login NAME [--code CODE|-] [--account LABEL].');
      i++;
    }
    return;
  }
  if (cmd === 'accounts') {
    const [sub, ...rest] = args;
    const badA = (message, short = message) => guided(`${message}\nUsage: cloudycloud accounts ls [--json] | add | import | rm LABEL | sync [--watch]`, { short, details: ['Usage: cloudycloud accounts ls [--json] | add | import | rm LABEL | sync [--watch]'], next: 'cloudycloud accounts --help', wrapShort: true });
    if (sub === 'ls') { if (rest.length > 1 || rest.some((a) => a !== '--json')) badA('Expected accounts ls [--json].'); return; }
    if (sub === 'rm') { if (rest.length !== 1 || rest[0].startsWith('-')) badA('Expected accounts rm LABEL.'); return; }
    if (sub === 'sync') { if (rest.length > 1 || rest.some((a) => a !== '--watch')) badA('Expected accounts sync [--watch].'); return; }
    badA(sub ? `"${sub}" is not an accounts command.` : 'accounts needs a command.');
  }
  // Keep the original scripted error text. Selector prefixes are accepted by attach/stop here; start still uses NAME_RE.
  if (!(cmd === 'start' ? NAME_RE : SELECTOR_RE).test(args[0] ?? '')) bad('NAME must use lowercase letters, digits and hyphens (1 to 40 characters).', cmd === 'start' && (args[0] === undefined || args[0].startsWith('-')) ? 'start needs a NAME.' : 'NAME must use lowercase letters, digits and hyphens (1 to 40 characters).');
  if (cmd !== 'start') { if (args.length !== 1) bad(`${cmd} takes exactly one NAME.`); return; }
  const seen = new Set();
  for (let i = 1; i < args.length; i++) {
    const option = args[i];
    if (option === '--json') { if (seen.has(option)) bad('Repeated option: --json'); seen.add(option); continue; }
    if (!START_OPTIONS.includes(option)) bad(`Unknown argument: ${option}`);
    if (seen.has(option)) bad(`Repeated option: ${option}`); // --env is repeatable: it is not kept in `seen`
    if (option === '--env') { if (args[i + 1] === undefined || args[i + 1].startsWith('--')) bad(`Missing value for ${option}.`); i++; continue; }
    if (args[i + 1] === undefined || (option !== '--task' && args[i + 1].startsWith('--'))) bad(`Missing value for ${option}.`);
    seen.add(option);
    i++;
  }
}

// `cloudy-cloud cloud`: inside a clone whose origin is on github.com, one step to a coordinator for this
// branch — local work that is not on GitHub is flagged first (the cloud copy is cloned from GitHub, so it
// would not have it), an already-running coordinator of the same name is reattached to instead of restarted.
async function cloud(c, args) {
  refuseEgress(c.env, 'cloud');
  const dir = c.cwd ?? process.cwd();
  const git = (...a) => { const r = c.spawn('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return !r?.error && r.status === 0 ? (r.stdout ?? '').trim() : null; };
  if (git('rev-parse', '--is-inside-work-tree') !== 'true') guided('cloudycloud cloud runs inside a git repository whose origin is on github.com. Run it inside a clone, or start a coordinator the general way: cloudycloud coordinator start NAME --repo URL', { short: 'Not inside a git repository.', next: 'cd into a clone, then run cloudycloud cloud again' });
  const remote = git('remote', 'get-url', 'origin') ?? '';
  // The URL itself is never echoed back: an https remote can carry a credential. Only owner/repo is extracted.
  const m = remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  const repo = m && REPO_RE.test(`https://github.com/${m[1]}`) ? `https://github.com/${m[1]}` : '';
  if (!repo) guided('cloudycloud cloud needs an origin that is a github.com repository (https or ssh). Start a coordinator the general way: cloudycloud coordinator start NAME --repo URL', { short: 'The origin is not a github.com URL.', next: 'cloudycloud coordinator start NAME --repo URL' });
  const branch = flag(args, '--branch') ?? git('branch', '--show-current');
  if (!branch) guided('There is no current branch (HEAD is detached). Check out a branch or pass --branch.', { short: 'No current branch (detached HEAD).', next: 'check out a branch, or pass --branch' });
  if (!/^[\w./-]+$/.test(branch)) guided('--branch has characters that are not allowed.', { short: '--branch has characters that are not allowed.', next: 'cloudycloud cloud --help' });
  const path = repoPath(repo); // owner/repo — the value the machine's repo label stores
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  // The default name is <owner>-<repo>-<branch>-<hash>: the short hash of owner/repo/branch always rides
  // along, so two different repos — or the same repo on two branches — can never collide on the name.
  const wanted = slug(`${path.replace('/', '-')}-${branch}`);
  const auto = `${wanted.slice(0, 32).replace(/-+$/g, '')}-${createHash('sha1').update(`${path}@${branch}`).digest('hex').slice(0, 7)}`;
  const name = flag(args, '--name') ?? auto;
  if (!NAME_RE.test(name)) guided(`The coordinator name "${safeText(name)}" is not valid. Pass one with --name: lowercase letters, digits and hyphens (1 to 40 characters).`, { short: 'The coordinator name must use lowercase letters, digits and hyphens (1 to 40 characters).', next: 'cloudycloud cloud --help' });
  const json = args.includes('--json');
  // Reattach only to a RUNNING coordinator THIS installation made (install label) whose repo and branch
  // labels match this checkout — a bare name match could otherwise hand the session of a teammate's
  // coordinator, a different project, or a stale machine to this repo.
  const existingRows = await find(c.provider, 'coordinator', `${c.primary.name}:${name}`);
  requireProviderListed(existingRows, c.primary.name, `coordinator ${name}`);
  const existing = existingRows.filter((m) => !m.provider || m.provider === c.primary.name);
  const mine = installId(c.env);
  const match = existing.find((m) => m.state === 'running' && m.labels?.install === mine && m.labels?.repo === path && m.labels?.branch === branch);
  if (match || existing.length) {
    if (!match) {
      const m0 = existing[0], labels = m0.labels ?? {};
      const conflict = m0.state !== 'running' ? `it is ${safeText(m0.state ?? '') || 'not running'}`
        : !labels.install ? 'it has no installation label (it was made before coordinators carried one), so cloud cannot verify it is yours'
        : labels.install !== mine ? 'it belongs to a different cloudycloud installation'
        : labels.repo !== path ? `it belongs to ${safeText(labels.repo ?? '') || 'a different repository'}, not ${path}`
        : `it is on branch ${safeText(labels.branch ?? '') || 'another branch'}, not ${branch}`;
      // A legacy coordinator (no install label) can still be attached to by name; a foreign one cannot.
      const next = labels.install ? 'pick a different name with --name, or stop it first' : 'attach to it by name, or pick a different name with --name';
      guided(`A coordinator named ${name} already exists, but ${conflict}.\nNext step: ${next}: cloudycloud ${labels.install ? `coordinator stop ${name}` : `coordinator attach ${name}`} — or: cloudycloud cloud --name OTHER`, { short: `The name ${name} is taken by a different coordinator.`, reason: conflict, next: 'cloudycloud cloud --name OTHER' });
    }
    // --env on a reattach would silently do nothing: say so instead (env files apply at start only).
    if (envFileArgs(args, c.env).length) c.note(`Environment: the env files were not applied — coordinator ${name} already runs (env files are applied at start only).`);
    // --account on a reattach must name the account the coordinator actually uses — a coordinator
    // keeps its account; silently attaching to one on another account would be a lie. The local
    // lease is the live record (a replacement sign-in moves it); the machine's account label was
    // written at creation and can lag it, so it counts only when no lease exists.
    const accountArg = flag(args, '--account');
    const used = machineLease(c, match)?.label || match.labels?.account || '';
    if (accountArg && used !== accountArg) guided(`Coordinator ${name} runs on account ${used || 'none'}, not ${accountArg} — a reattach cannot switch its account.\nNext step: pick another account (cloudycloud accounts ls) and start a new coordinator, or drop --account`, { short: `Coordinator ${name} does not use account ${accountArg}.`, next: 'cloudycloud accounts ls' });
    if (json) return c.out(JSON.stringify({ name, machine: safeText(mach(match) ?? ''), reattached: true, attach: `cloudycloud coordinator attach ${name}` }));
    c.out(`Reattaching to ${name}`);
    const code = await attach(c, [name], { noAttach: args.includes('--no-attach'), machine: match });
    if (!c.tty || args.includes('--no-attach')) return code;
    // An install-labeled machine already ran the post-sign-in work inside attach; a legacy one runs it here.
    if (match.labels?.install === installId(c.env)) return code;
    return postAttach(c, name, async () => c.provider.connect(match.id, { retry: false }), code, { machine: match });
  }
  // A fresh start only: what the GitHub clone would not have — commits the branch has not pushed to
  // origin/<branch> (fetched first), plus edits to tracked files. Untracked files warn but never block.
  const untracked = (git('status', '--porcelain') ?? '').split('\n').filter((l) => l.startsWith('?? ')).length;
  if (untracked) c.note(`${untracked} untracked file(s) are not committed; the cloud clone will not have them.`);
  git('fetch', '-q', 'origin', branch); // best effort: an offline laptop compares against the last fetched ref
  const dirty = git('status', '--porcelain', '--untracked-files=no') ?? '';
  // Local <branch> is compared, not HEAD: --branch may point at a branch that is not checked out. A local
  // branch that does not exist skips the unpushed check (there is nothing local to miss).
  const ahead = git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) === null ? 0
    : git('rev-parse', '--verify', '--quiet', `origin/${branch}`) !== null ? Number(git('rev-list', '--count', `origin/${branch}..${branch}`)) : -1;
  const problems = [ahead === -1 && `the branch ${branch} is not on origin at all`, ahead > 0 && `${ahead} commit(s) on ${branch} are not pushed to origin/${branch}`, dirty && 'uncommitted changes to tracked files'].filter(Boolean);
  if (problems.length) {
    const push = `git push${ahead === -1 ? ` -u origin ${branch}` : ''}`;
    const why = `The cloud clone comes from GitHub, so it will not have:\n- ${problems.join('\n- ')}`;
    // --json means a script is reading: fail like a pipe does instead of prompting (which would touch stdout).
    if (!c.tty || json) guided(`${why}\nPush first (${push}), then run cloudycloud cloud again.`, { short: 'Local work is not on GitHub.', details: problems.map((p) => `- ${p}`), next: `${push}, then run cloudycloud cloud again` });
    c.out(why);
    const answer = (await c.ask('Start anyway? [y/N] '))?.trim() ?? 'n';
    if (!/^y/i.test(answer)) return c.out('Not started.');
  }
  // Same start path as `coordinator start`; the flags that exist on both are passed straight through.
  const startArgs = [name, '--repo', repo, '--branch', branch,
    ...['--max-hours', '--model', '--account'].flatMap((f) => (flag(args, f) !== undefined ? [f, flag(args, f)] : [])),
    ...flags(args, '--env').flatMap((f) => ['--env', f]),
    ...(json ? ['--json'] : [])];
  const res = await start(c, startArgs);
  if (args.includes('--no-attach') || json || !c.tty) return undefined;
  // The machine attach and the post-attach check act on is the one start just made — never a second lookup
  // by name (a same-named machine created meanwhile is not this coordinator). The labels it was created
  // with are reconstructed here: install is what gates the account read-back (the account itself is in
  // the local index, never on the machine).
  const own = { id: res.sbx.id ?? res.sbx.sandboxId, name: res.sbx.name ?? `coord-${name}`, deleteAt: res.deleteAt, labels: { install: mine, name } };
  // A coordinator waiting for its Claude sign-in attaches to the sign-in pane, not to Claude: say so first.
  if (res?.needsLogin) c.out('Sign in to Claude in the window that opens (each coordinator has its own sign-in).');
  // attach runs the post-sign-in work (save/sync, health check, link report) itself.
  return attach(c, [name], { machine: own });
}

async function run(argv, deps) {
  const [cmd, ...args] = argv;
  const commands = { image, start, attach, login, ls, status, stop, finish: (c, a) => finish(c, a, deps), cloud, accounts: accountsCmd };
  const isHelp = (a) => a === '--help' || a === '-h';
  if ((isHelp(cmd) && !args.length) || (Object.hasOwn(commands, cmd) && args.length === 1 && isHelp(args[0]))) {
    return (deps.out ?? console.log)(cmd === 'accounts' ? helpText('accounts') : coordinatorHelp(Object.hasOwn(commands, cmd) ? cmd : undefined));
  }
  if (!Object.hasOwn(commands, cmd)) usageError('Usage: cloudycloud coordinator image [--save] | start NAME --repo URL [--branch B] [--task TEXT | --task-file PATH] [--max-hours N] [--model NAME] [--env FILE]... [--json] | attach NAME | login NAME [--code CODE|-] [--account LABEL] | ls [--json] | status NAME [--json] | stop NAME | finish [--force]\nRun: cloudycloud coordinator --help', undefined, cmd ? `"${cmd}" is not a coordinator command.` : 'coordinator needs a command.');
  try { validateArgs(cmd, args); } catch (e) { throw Object.assign(e, { usage: true }); }
  const c = await context(deps);
  // The detached accounts-sync watcher can die with a laptop sleep: with leases outstanding and no
  // live watcher, the next cloudy-cloud command resumes it (never the watcher process itself — its
  // own run is the resume).
  const isWatcher = cmd === 'accounts' && args[0] === 'sync' && args.includes('--watch');
  // A provider that cannot run coordinators at all says so in its own words first (it may name a working alternative);
  // only then does the generic snapshots check apply. The first sentence is the problem; it wraps, never truncates.
  if (['image', 'start', 'cloud'].includes(cmd) && c.provider.text?.coordinatorRefusal) {
    const s = c.provider.text.coordinatorRefusal.split(/(?<=\.) +/); // a second sentence is the action
    guided(c.provider.text.coordinatorRefusal, { short: s[0], details: s.slice(1, -1), next: s.length > 1 ? s.at(-1) : 'cloudycloud coordinator --help', wrapShort: true });
  }
  if (['image', 'start', 'cloud'].includes(cmd) && !c.primary.caps.hasSnapshots) guided(`Provider ${c.provider.name} has no snapshots, which coordinators need.`, { short: `Provider ${c.provider.name} has no snapshots, which coordinators need.`, next: 'cloudycloud setup --provider instabox' });
  try { const r = await commands[cmd](c, args); if (!isWatcher) accounts.ensureWatcher(c.env, c.spawnWatcher); return r; } catch (e) {
    // The key error always folds into one line for scripts (provider text is flattened so it cannot forge a
    // guidance label); the terminal fields carry our own words, with the provider's text as the diagnostic.
    // An error our own providers mark local keeps the short/next they carry; a foreign one gets generic words.
    if (e?.code === 'no_key') guided(`${String(e.message).replaceAll('\n', ' ')} Run: ${(e.local === true && e.next) || 'cloudycloud setup'}`, { short: (e.local === true && e.short) || `A required ${c.provider.name} key is missing.`, details: [String(e.message)], next: (e.local === true && e.next) || 'cloudycloud setup', nextCmd: (e.local === true && e.nextCmd === true) || undefined });
    throw e;
  }
}

// Every `start` failure (bad arguments, missing key, provider errors) gets guidance, scrubbed of exact configured
// secret values; --json also prints it as one error object.
export async function main(argv, deps = {}) {
  try { return await run(argv, deps); } catch (e) {
    if (argv[0] !== 'start' && argv[0] !== 'cloud') throw e;
    const env = deps.env ?? loadEnv();
    // e.scrubValues carries extra exact values an error may contain (bridged literal --env values).
    const secrets = [...Object.entries(env).filter(([k, v]) => /KEY|TOKEN|SECRET/i.test(k) && String(v ?? '').length >= 8).map(([, v]) => String(v)), ...(Array.isArray(e?.scrubValues) ? e.scrubValues : [])];
    const clean = (s) => secrets.reduce((t, v) => t.split(v).join('[redacted]'), redact(String(s)));
    const message = clean(e?.message ?? e);
    const code = CODES.includes(e?.code) ? e.code : e?.code === 'no_key' ? 'no_key' : classify(message);
    // A message whose own lines start with the guidance labels is already guided — but only when the error is
    // ours (`local`): the same labels inside provider or other foreign text are data, not our guidance.
    const { fields } = parseGuidance(message);
    const has = e?.local === true && !!(fields['What happened']?.trim() && fields['Next step']?.trim());
    const f = (n) => fields[n]?.trim() || undefined;
    // Embedded guidance fields win over the code's template: the message author chose them (e.g. setup --more for the coordinator key).
    const g = has
      ? { code, whatHappened: f('What happened'), likelyCause: f('Likely cause'), nextStep: f('Next step'), tellUser: f('Tell the user') }
      : e?.local === true && code === 'unknown' ? { code, whatHappened: message, likelyCause: clean(e.reason ?? 'The command could not run as it was given.'), nextStep: clean(e.next ?? 'Do what the message says, then run the command again.') }
      : guideObj(code, { message, secrets });
    if (argv.includes('--json')) (deps.out ?? console.log)(JSON.stringify({ error: g }));
    // The terminal view reads e.short/reason/next in errorScreen; plain stderr and --json keep the
    // message plus the appended guidance, as before — so the guide text is appended whenever it was before.
    // The rethrown error keeps `local` when the message ends in our own guidance: it was already ours, or
    // a known code got our template appended. Foreign text alone never becomes trusted guidance (#185):
    // a recognised provider/SDK error is rendered from our template for its code (whatHappened, likelyCause,
    // nextStep), and its original text prints only as a diagnostic detail — never as a headline.
    const foreign = e?.local !== true && code !== 'unknown' && !has;
    const own = (v) => (e?.local === true && v ? clean(v) : undefined);
    throw Object.assign(new Error(code !== 'unknown' && !has ? `${message}\n${guide(code, { message, secrets })}` : message), { code: e?.code, usage: e?.usage, local: e?.local === true || code !== 'unknown', short: own(e?.short) ?? (foreign ? g.whatHappened : undefined), reason: own(e?.reason) ?? (foreign ? g.likelyCause : undefined), next: own(e?.next) ?? (foreign ? g.nextStep : undefined), neutral: e?.neutral, wrapShort: e?.wrapShort, nextCmd: (e?.local === true && e?.nextCmd === true) || undefined, details: e?.local === true && Array.isArray(e?.details) ? e.details.map((d) => clean(d)) : foreign ? [message] : undefined });
  }
}

// A recovery the user can run gets "→ Next:"; an instruction in prose gets the quiet › hint marker.
// A command is a line that starts with a known CLI word and carries no sentence punctuation.
const CMD_HEAD = /^(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:cloudy-?cloud|npx|msb|ssh|git|claude|curl|docker|tmux|instabox|printf|sudo|apt-get|open)\b/;
const runnable = (s) => CMD_HEAD.test(s) && !/[,;:!?]|\.(?:\s|$)/.test(s);

// How an error prints. One guidance layer on a terminal: ✖ short, dim details and reason, then exactly one
// recovery line — → Next for a command, › for prose. Embedded label text parses once (parseGuidance) into the
// same shape; "Tell the user" never prints. Problem and reason text wraps whole words, never an ellipsis.
// Plain stderr is `cloudy-cloud: message`, unchanged for scripts.
export function errorScreen(e, u) {
  const text = redact(safeText(e.message ?? e));
  if (!u.term) return `cloudycloud: ${text}`;
  // Fields reach here uncleaned for non-start errors (main() only scrubs start's): scrub them all the same.
  const scrub = (s) => redact(safeText(String(s ?? '')));
  // Embedded label values are written for agents (markdown); a terminal gets the bare instruction.
  const bare = (s) => s.replaceAll('`', '').replace(/^Run /, '');
  // Agent-directed text ("tell the user ...") is for the MCP caller: a sentence that says it drops whole;
  // a sentence that leads with a command keeps the command and loses the clause.
  const human = (s) => s.split(/(?<=[.!?])\s+/).map((p) => {
    const i = p.search(/\btell the user\b/i);
    if (i < 0) return p;
    const head = p.slice(0, i).replace(/[\s,.;:]*\b(?:and|then)?\s*$/, '');
    return /^(Run: |Call |cloudy-?cloud |`)/i.test(head.trim()) ? head : '';
  }).filter(Boolean).join(' ').replace(/[\s,;:]+$/, '').trim();
  const { head, fields } = parseGuidance(text, `${LABELS}|Next|Run`);
  // Guidance — embedded labels or the short/reason/next/details fields — is trusted only from an error our
  // own code created (`local`). Anything else is provider text: it prints as dim diagnostics under a generic
  // short line, with the generic Next — never as our instructions.
  const ours = e?.local === true;
  const structured = ours && Boolean(e.next || e.short || e.reason || Array.isArray(e.details)); // author-chosen fields: the embedded text is not re-read
  const first = text.split('\n')[0];
  const short = scrub((ours && e.short) || (ours ? (structured ? first : head[0] ?? fields['What happened'] ?? first) : 'Something failed.'));
  let reason = scrub((ours && e.reason) || (structured || !ours ? undefined : bare(fields['Likely cause'] ?? fields['What happened'] ?? ''))) || undefined;
  const next = human(scrub(((ours && e.next) || (structured || !ours ? undefined : [fields['Next step'], fields.Next, fields.Run].map((v) => v && bare(v.trim())).find(Boolean))) ?? 'cloudycloud coordinator --help')) || 'cloudycloud coordinator --help';
  const details = (ours ? (Array.isArray(e.details) ? e.details : structured ? [] : [...head.slice(1), ...(fields['Likely cause'] ? [fields['What happened']] : [])].filter((l) => l !== undefined && l !== '')) : text.split('\n')).map((d) => scrub(String(d)));
  // The short and reason lines wrap at word boundaries; nothing is ever cut mid-word with an ellipsis.
  // The headline's room is the width minus the prefix it renders with — '  [x] ' under LANG=C is wider than '  ✖ '.
  const shortLines = wrapText(u, short, u.width - cellWidth(u.err('')));
  const seen = new Set([short.trim(), ...shortLines.map((l) => l.trim())]); // never print the same line twice
  if (reason && seen.has(reason.trim())) reason = undefined;
  const body = details.flatMap((d) => d.split('\n').flatMap((l) => (l.trim() ? wrapText(u, bare(l)) : ['']))).filter((l) => { const t = l.trim(); if (!t) return true; if (seen.has(t)) return false; seen.add(t); return true; });
  return [
    ...(ours && e.neutral ? shortLines.map((l, i) => (i ? `    ${l}` : `  ${l}`)) : shortLines.map((l, i) => (i ? `    ${u.dim(l)}` : u.err(l)))),
    ...body.map((l) => (l ? `    ${u.dim(l)}` : '')),
    ...(reason ? wrapText(u, reason, u.width - 8).map((l) => `    ${u.dim(l)}`) : []),
    (ours && e.nextCmd === true) || runnable(next) ? nextFit(u, next) : hintFit(u, next),
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { if (typeof code === 'number') process.exitCode = code; }).catch((e) => {
    console.error(errorScreen(e, makeUi({ tty: Boolean(process.stderr.isTTY) })));
    process.exit(e.usage ? 2 : 1);
  });
}
