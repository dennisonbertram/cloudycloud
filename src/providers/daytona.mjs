// Daytona provider: one sandbox per agent on Daytona (https://www.daytona.io, API v0), over plain fetch.
// The control API is at app.daytona.io; commands and files go to the sandbox's toolbox through its
// toolboxProxyUrl. Nothing here has been run against a real Daytona account.
//
// Guards the adapter enforces:
// - Ownership: an organization key sees other people's sandboxes, so one is ours only with
//   labels.purpose === 'cloudy-cloud' AND labels.install === this installation. Re-checked here on every row.
// - Lifetime: ttlMinutes destroys the sandbox server-side and is never moved. Auto-stop is off (its default
//   would kill a long turn) and auto-delete is immediate (a stopped sandbox bills disk).
// - Keys (CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY=yes, wins): one host-limited Daytona Secret per key per sandbox,
//   deleted with it. Secrets outlive a TTL-destroyed sandbox, so their names carry a deadline and the next create sweeps them.
// - Keys on the sandbox (CLOUDY_CLOUD_DAYTONA_TOKEN_ON_BOX=yes): only in a mode-600 file, never in the
//   create `env`, which GET /sandbox returns to every key of the organization.
// - Egress: below account tier 3 an allow list may be accepted and not enforced, so it is probed.
import { randomBytes, randomUUID } from 'node:crypto';
import { createLimiter, neverReached } from '../limits.mjs';
import { installId, savedEnv } from '../config.mjs';
import { CLAUDE_TOKENS } from '../errors.mjs';

const API = 'https://app.daytona.io/api'; // fixed: a configurable base could redirect the API key
const KEY_NAME = 'DAYTONA_API_KEY';
const CONSENT = 'CLOUDY_CLOUD_DAYTONA_TOKEN_ON_BOX';
const AT_PROXY = 'CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY';
const WAITING = new Set(['creating', 'pending_build', 'pulling_snapshot', 'building_snapshot', 'starting', 'restoring', 'unknown', 'resuming']);
const STATUS = {
  ...Object.fromEntries([...WAITING].map((s) => [s, 'starting'])),
  started: 'running', resizing: 'running', snapshotting: 'running', forking: 'running',
  stopping: 'stopped', stopped: 'stopped', pausing: 'stopped', paused: 'stopped', archiving: 'stopped', archived: 'stopped',
  error: 'failed', build_failed: 'failed', destroying: 'stopped',
};
// Essential services that stay reachable when Daytona does not enforce a list; each URL answers 200.
const PROBES = [['registry.npmjs.org', '/-/ping'], ['pypi.org', '/simple/pip/'], ['proxy.golang.org', '/']];
const CONTROL_PORTS = new Set(['2280', '22222', '33333']); // toolbox API, web terminal, recordings: a link to one gives the whole sandbox
const MAX_WAIT_S = 60; // longest Retry-After waited for here; a longer one goes to the caller
const CHUNK = 262144; // most output bytes of one stream read by one poll
const REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRETISH = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;
const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`; // POSIX single-quote, inside the sandbox's shell
const enc = encodeURIComponent;
const portOf = (port) => {
  const p = String(port);
  if (!/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535) throw new Error(`port must be a number from 1 to 65535, not "${p.slice(0, 30)}"`);
  return p;
};
// Daytona's '*.example.com' also covers example.com itself.
const covered = (host, list) => list.some((h) => h === host || (h.startsWith('*.') && `.${host}`.endsWith(h.slice(1))));
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const notify = (callback, text) => { try { callback?.(text); } catch { /* a bad callback must not kill the call */ } };

// The default snapshot's tools are not documented beyond Python, Node and Claude Code, so check them all
// and install only what is missing. Exit 42 names what cannot be installed.
const PROVISION = `set -eu
export DEBIAN_FRONTEND=noninteractive
have() { command -v "$1" >/dev/null 2>&1; }
missing=""; for t in git gh tmux node claude; do have $t || missing="$missing $t"; done
[ -z "$missing" ] && exit 0
SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo -n"
if ! have apt-get || ! $SUDO true; then echo "$missing"; exit 42; fi
if ! have git || ! have tmux || ! have curl; then
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq --no-install-recommends git tmux curl ca-certificates openssh-client
fi
if ! have gh; then
  $SUDO mkdir -p /usr/share/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | $SUDO tee /usr/share/keyrings/githubcli-archive-keyring.gpg >/dev/null
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | $SUDO tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq --no-install-recommends gh
fi
if ! have node; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash -
  $SUDO apt-get install -y -qq --no-install-recommends nodejs
fi
have claude || $SUDO npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.322`;

export function createProvider(env = process.env, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const limiter = deps.limiter ?? createLimiter(8);
  const warn = deps.warn ?? ((line) => process.stderr.write(`${line}\n`));
  // Read fresh from the file each time: the env object the provider was built with may hold a revoked line.
  const baseEnv = deps.baseEnv ?? process.env;
  const saidYes = (name) => (baseEnv[name] || savedEnv(env)[name]) === 'yes';
  const atProxy = () => saidYes(AT_PROXY);
  const consented = () => saidYes(CONSENT);
  const mine = () => `cc-${installId(env).slice(0, 8)}-`;
  const ours = (rec) => rec?.labels?.purpose === 'cloudy-cloud' && rec.labels.install === installId(env);
  const sensitive = new Set(Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && typeof v === 'string' && v.length >= 8).map(([, v]) => v));
  const scrub = (s) => [...sensitive].reduce((t, v) => (typeof v === 'string' && v.length >= 8 ? t.split(v).join('<redacted>') : t), String(s));
  const apiKey = () => {
    if (!env[KEY_NAME]) throw fail('no_key', api.text.noKeyFix);
    sensitive.add(env[KEY_NAME]);
    return env[KEY_NAME];
  };
  // A refusal made before any request: credentialRefusal lets the core go on to the next provider.
  const refuse = (what, next) => fail('no_key', `${what} Next step: ${next}`, { credentialRefusal: true, short: what, next });
  const missingKey = (n) => refuse(`Daytona has no value for ${n}.`, `add ${n}=<value> to ~/.config/cloudy-cloud/env, then call cloud_agent again.`);

  // ---- HTTP ----
  const httpError = (status, text, headers, path) => {
    let j = {};
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    // Scrub the whole text before cutting it: a cut first could leave part of a key visible.
    const msg = scrub(j?.message ?? text).replaceAll('\n', ' ').slice(0, 200);
    const say = (code, what, next, extra) => fail(code, `Daytona: ${what}\nNext step: ${next}`, { status, ...extra });
    if (status === 401) return fail('no_key', `The Daytona API key was refused (HTTP 401).\n${api.text.noKeyFix}`, { status });
    if (status === 403) return say('forbidden', `${msg || 'forbidden'}. The key lacks a permission, or your organization role does not allow this.`, 'ask your Daytona organization owner for the Developer assignment, or create a key with Sandboxes: write and delete, then run cloudycloud providers add daytona.');
    if (status === 404) return say('not_found', msg || 'not found', 'cloudycloud ls');
    if (status === 429) {
      // The header is Retry-After-<throttler name>, so any name is accepted.
      const wait = Math.max(0, ...[...(headers?.entries?.() ?? [])].filter(([k]) => k.toLowerCase().startsWith('retry-after')).map(([, v]) => Number(v) || 0));
      return say('rate_limited', 'the request was rate-limited.', 'wait, then call cloud_agent again.', { retryAfterSeconds: Math.max(1, Math.ceil(wait)) });
    }
    if (path.startsWith('/secret') && status >= 400 && status < 500 && /quota|limit/i.test(msg)) return say('quota_exceeded', `${msg}. The Secret limit of your organization is full.`, 'delete unused Secrets at https://app.daytona.io/dashboard/secrets, then call cloud_agent again.');
    if (status === 400 && /limit|quota/i.test(msg) && /exceed/i.test(msg)) return say('concurrency_limit', `${msg}. The CPU, memory or disk limit of your account is full; a higher Daytona tier raises it.`, 'cloudycloud ls');
    if (status === 408 || status >= 500) return say('transient', msg || `HTTP ${status}`, 'call cloud_agent again.');
    return say('invalid_request', msg || `HTTP ${status}`, 'run cloudycloud providers test daytona.');
  };

  // One call. Only reads are retried (429, 5xx, no answer): a write whose answer is lost may have happened.
  const call = async (method, url, { body, raw, signal, timeoutMs = 30_000, read = method === 'GET', bytes } = {}) => {
    const key = apiKey();
    let sent = false;
    for (let attempt = 0; ; attempt++) {
      let error;
      // One signal for the caller's abort and the timeout. Not AbortSignal.any: Node 20.0 to 20.2 lack it.
      const gone = new AbortController();
      const cancel = () => gone.abort();
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        const res = await limiter.run(async () => {
          const r = await fetchFn(url, {
            method, redirect: 'error', // never follow a redirect while the key is attached
            signal: gone.signal,
            headers: { Authorization: `Bearer ${key}`, ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(raw !== undefined && { 'Content-Type': 'application/octet-stream' }) },
            ...(body !== undefined && { body: JSON.stringify(body) }),
            ...(raw !== undefined && { body: raw }),
          });
          // The body is read inside the slot and the try: a connection can drop half way through it.
          return { ok: r.ok, status: r.status, headers: r.headers, data: bytes && r.ok ? Buffer.from(await r.arrayBuffer()) : await r.text() };
        });
        if (res.ok) {
          if (bytes) return res.data;
          try { return JSON.parse(res.data); } catch { return {}; }
        }
        sent = true;
        error = httpError(res.status, res.data, res.headers, url.startsWith(API) ? url.slice(API.length) : '');
      } catch (e) {
        if (signal?.aborted) throw aborted();
        sent ||= !neverReached(e);
        error = fail('transient', `Daytona could not be reached (${scrub(e?.message ?? e).replaceAll('\n', ' ')})\nNext step: call cloud_agent again.`, sent ? undefined : { unsent: e });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
      if (read && attempt < 3 && ['rate_limited', 'transient'].includes(error.code) && !(error.retryAfterSeconds > MAX_WAIT_S)) {
        await sleep((error.retryAfterSeconds ?? attempt + 1) * 1000);
        continue;
      }
      throw error;
    }
  };
  const ctl = (method, path, opts) => call(method, `${API}${path}`, opts);
  const getSandbox = (id) => ctl('GET', `/sandbox/${enc(id)}`);
  const owned = async (id) => {
    const rec = await getSandbox(id);
    if (!ours(rec)) throw fail('not_found', `No cloudycloud Daytona sandbox ${id}\nNext step: cloudycloud ls`, { foreign: true });
    return rec;
  };

  // ---- Secrets ----
  const secretsNamed = async (name) => {
    const items = [], seen = new Set();
    for (let cursor = ''; ;) {
      const page = await ctl('GET', `/secret/paginated?name=${enc(name)}&limit=200${cursor && `&cursor=${enc(cursor)}`}`);
      items.push(...(page?.items ?? []));
      cursor = page?.nextCursor;
      if (!cursor || seen.has(cursor) || !page.items?.length) break;
      seen.add(cursor);
    }
    return items.filter((s) => String(s.name).startsWith(name)); // the server's filter is a partial match
  };
  const deleteSecrets = async (rows, log) => {
    const left = [];
    for (const s of rows) await ctl('DELETE', `/secret/${enc(s.id)}`, { read: true }).catch((e) => { if (e.code !== 'not_found') left.push(s.name); });
    if (left.length) log(`Daytona Secrets with your keys could not be deleted: ${left.join(', ')}.\nNext step: delete them at https://app.daytona.io/dashboard/secrets`);
  };
  // A sandbox its TTL destroyed leaves its Secrets behind. Only ours whose named deadline passed are deleted.
  // Run by create() only, so that list() changes nothing. A failure here must not stop the create; a key without manage:secrets gets 403 and has none.
  const sweep = async () => {
    try {
      const prefix = mine();
      const rows = await secretsNamed(prefix);
      await deleteSecrets(rows.filter((s) => {
        const m = /^[0-9a-f]{12}-(\d+)-\d+$/.exec(s.name.slice(prefix.length));
        return m && Number(m[1]) * 1000 <= now();
      }), warn);
    } catch (e) {
      if (e.code !== 'forbidden' && e.code !== 'no_key') warn(`Old Daytona Secrets could not be checked (${e.message})`);
    }
  };

  // ---- Sandbox ----
  const sandbox = (rec) => {
    const { id } = rec;
    let url;
    try { url = new URL(rec.toolboxProxyUrl); } catch { /* refused below */ }
    if (url?.protocol !== 'https:' || !url.hostname.endsWith('.daytona.io')) throw fail('provision_failed', 'Daytona named a toolbox address that is not https on daytona.io, so the API key was not sent to it.\nNext step: run cloudycloud providers test daytona.');
    const box = `${url.href.replace(/\/$/, '')}/${enc(id)}`;
    const tool = (method, path, opts) => call(method, `${box}${path}`, opts);
    const envFile = () => `${api_.home}/.cloudy-cloud-env`;
    // A short shell command whose output comes back in the answer. It may run through a shell or not: wrap it.
    const execute = async (script, { signal, read, timeout = 20 } = {}) => {
      const r = await tool('POST', '/process/execute', { body: { command: `sh -c ${q(script)}`, timeout }, signal, read, timeoutMs: (timeout + 10) * 1000 });
      if (r?.exitCode) throw fail('transient', `a command on the Daytona sandbox failed (exit ${r.exitCode})`);
      return String(r?.result ?? '');
    };

    // The command runs in a session with its output in two files, which are polled by byte offset: a dropped
    // connection loses nothing, and nothing is bound by the 10 s default of /process/execute.
    const run = async (cmd, { cwd, timeoutMs, signal, onStdout, onStderr } = {}) => {
      if (signal?.aborted) throw aborted();
      const session = `cc-${randomBytes(8).toString('hex')}`;
      const dir = `/tmp/${session}`;
      const env_ = envFile();
      const script = `umask 077; mkdir -p ${dir}; echo $$ > ${dir}/pid; umask 022; set -a; [ ! -f ${q(env_)} ] || . ${q(env_)}; set +a; ${cwd ? `cd -- ${q(cwd)} || exit 1; ` : ''}exec sh -c ${q(cmd)} > ${dir}/out 2> ${dir}/err`;
      // TERM the whole process group, then KILL what is left after 5 s. A command just started gets 3 s to name its pid.
      const stop = async () => {
        const kill = `for i in 1 2 3; do [ -s ${dir}/pid ] && break; sleep 1; done; p=$(cat ${dir}/pid) || exit 0; kill -s TERM -- -$p; for i in 1 2 3 4 5; do kill -s 0 -- -$p || exit 0; sleep 1; done; kill -s KILL -- -$p; true`;
        await execute(kill, { read: true }).catch((e) => warn(`A command on Daytona sandbox ${id} may still be running (${e.message})`));
        await tool('DELETE', `/process/session/${session}`).catch(() => {});
      };
      let stdout = '', stderr = '';
      const partial = () => ({ stdout: scrub(stdout), stderr: scrub(stderr) });
      try {
        // Safe to send again: the name is ours, so 409 means an earlier attempt made it.
        await tool('POST', '/process/session', { body: { sessionId: session }, signal, read: true }).catch((e) => { if (e.status !== 409) throw e; });
        let cmdId;
        try {
          cmdId = (await tool('POST', `/process/session/${session}/exec`, { body: { command: `setsid -w sh -c ${q(script)}`, runAsync: true }, signal }))?.cmdId;
        } catch (e) {
          if (e.code !== 'transient') throw e;
        }
        // The start is never repeated: a lost answer can mean it runs. The session says which.
        if (!cmdId) {
          const listed = (await tool('GET', `/process/session/${session}`, { signal }))?.commands ?? [];
          if (listed.length !== 1) throw fail('transient', 'the answer to a command start was lost and the command is not listed, so it was not started again\nNext step: call cloud_agent again.');
          cmdId = listed[0].id;
        }
        const deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity;
        const decoders = [new TextDecoder(), new TextDecoder()];
        const offsets = [0, 0];
        for (let failures = 0; ;) {
          if (signal?.aborted) throw aborted();
          let status, chunks;
          try {
            // Status first: output read after an exit code is seen is complete.
            status = await tool('GET', `/process/session/${session}/command/${enc(cmdId)}`, { signal });
            chunks = (await execute(['out', 'err'].map((f, i) => `tail -c +${offsets[i] + 1} ${dir}/${f} 2>/dev/null | head -c ${CHUNK} | base64 | tr -d '\\n'; echo`).join('; ')
              .concat('; echo end'), { signal, read: true })).split('\n');
            // A cut or empty answer must not read as "no more output".
            if (chunks[2]?.trim() !== 'end') throw fail('transient', 'the Daytona sandbox returned incomplete command output\nNext step: call cloud_agent again.');
            failures = 0;
          } catch (e) {
            if (e?.name === 'AbortError') throw e;
            if (['transient', 'rate_limited'].includes(e.code) && now() >= deadline) {
              await stop();
              throw fail('timeout', `timed out after ${Math.ceil(timeoutMs / 1000)} s`, partial());
            }
            if (!['transient', 'rate_limited'].includes(e.code) || ++failures >= 10) throw Object.assign(e, partial());
            await sleep(Math.min((e.retryAfterSeconds ?? 3), MAX_WAIT_S) * 1000);
            continue;
          }
          const got = [0, 1].map((i) => Buffer.from(chunks[i] ?? '', 'base64'));
          const last = typeof status?.exitCode === 'number' && got.every((b) => b.length < CHUNK);
          got.forEach((bytes, i) => {
            offsets[i] += bytes.length;
            const text = decoders[i].decode(bytes, { stream: !last });
            if (!text) return;
            if (i) { stderr += text; notify(onStderr, text); } else { stdout += text; notify(onStdout, text); }
          });
          if (now() >= deadline) {
            await stop();
            throw fail('timeout', `timed out after ${Math.ceil(timeoutMs / 1000)} s`, partial());
          }
          if (got.some((b) => b.length === CHUNK)) continue; // more is waiting
          if (last) {
            const exitCode = status.exitCode;
            if (exitCode !== 0) throw Object.assign(new Error(scrub(stderr.trim()).slice(-300) || `exit ${exitCode}`), { ...partial(), exitCode });
            return { stdout, stderr, exitCode };
          }
          await sleep(Math.min(1000, deadline - now()));
        }
      } catch (e) {
        if (e?.name === 'AbortError' || signal?.aborted) { await stop(); throw aborted(); }
        throw e;
      }
    };

    const api_ = {
      id, name: rec.name ?? id, home: undefined, // asked of the sandbox by open()
      deleteAt: Date.parse(rec.autoDestroyAt ?? rec.labels?.deleteAt ?? '') || undefined,
      files: {
        // The same bytes to the same path: safe to send once more.
        write: async (path, data) => {
          const put = () => tool('POST', `/files/upload-v2?path=${enc(String(path))}`, { raw: Buffer.from(data), timeoutMs: 120_000 });
          await put().catch((e) => { if (e.code !== 'transient') throw e; return put(); });
          return true;
        },
        read: (path) => tool('GET', `/files/download?path=${enc(String(path))}`, { bytes: true, timeoutMs: 120_000 }),
      },
      commands: { run },
      kill: () => api.delete(id),
      userHome: async (signal) => {
        const dir = (await tool('GET', '/user-home-dir', { signal }))?.dir;
        if (!dir) throw fail('transient', 'the Daytona sandbox did not name its home directory\nNext step: call cloud_agent again.');
        api_.home = dir;
      },
    };
    return api_;
  };

  const open = async (rec, signal) => {
    const sb = sandbox(rec);
    await sb.userHome(signal);
    return sb;
  };

  const rowOf = (rec) => ({
    id: rec.id, name: rec.labels?.name ?? rec.name, machineName: rec.name, labels: rec.labels ?? {},
    state: rec.state ?? '', status: STATUS[rec.state] ?? 'stopped',
    startedAt: Date.parse(rec.labels?.startedAt ?? '') || Date.parse(rec.createdAt ?? '') || 0,
    deleteAt: rec.autoDestroyAt ?? rec.labels?.deleteAt,
  });

  const api = {
    name: 'daytona',
    keyName: KEY_NAME,
    caps: {
      hasServerTTL: true,
      // Getters: a setting added or removed in the env file applies to the next create.
      get hasProxySecrets() { return atProxy(); },
      get localSecrets() { return atProxy(); },
      get hasConsentedSecrets() { return !atProxy() && consented(); },
      // Fixed here although support depends on the account tier; create() probes and fails closed.
      hasEgressPolicy: true,
      hasSudo: false, // not documented for the default snapshot
      hasSnapshots: false, hasPortForward: false, hasPublish: true, hasSizes: false, hasShell: false,
      hasDisplay: false, hasMetrics: false,
      maxForegroundMs: Infinity, maxTtlSeconds: 86400, startsPerMin: 30, maxConcurrentCalls: 8,
      uploadMaxBytes: 100 * 1024 * 1024, // ours; Daytona states no limit
      machineKinds: ['linux'],
    },

    // Which exact hosts each secret may be sent to, by name. Daytona substitutes in request headers only, so
    // anything a job needs elsewhere cannot stay off the sandbox. undefined when keys mode is off.
    secretRules({ secrets = [], profile, mcp } = {}) {
      if (!atProxy()) return undefined;
      if (profile?.auth === 'chatgpt') throw refuse(`Profile ${profile.name} copies a ChatGPT login file onto the sandbox, and ${AT_PROXY}=yes keeps keys off Daytona sandboxes.`, 'use the codex profile with OPENAI_API_KEY, or run the job on another provider.');
      if (mcp?.literal?.length) throw refuse(`MCP server ${mcp.literal[0]} carries a real token onto the sandbox, and ${AT_PROXY}=yes keeps keys off Daytona sandboxes.`, `remove it with cloudycloud mcp rm ${mcp.literal[0]}, or run the job on another provider.`);
      const hosts = new Map([['GH_TOKEN', new Set(['github.com', 'api.github.com'])]]);
      const add = (name, url, what) => {
        const u = URL.canParse(url) ? new URL(url) : undefined;
        if (u?.protocol !== 'https:' || !u.hostname.includes('.') || u.hostname.includes('*')) throw refuse(`${what} is not at an https DNS name, so Daytona cannot add its key.`, 'give it an https address, or run the job on another provider.');
        if (!hosts.has(name)) hosts.set(name, new Set());
        hosts.get(name).add(u.hostname);
      };
      for (const n of secrets) {
        if (profile?.keyName === n) add(n, profile.baseUrl, `Profile ${profile.name}`);
        else if (n === 'ANTHROPIC_API_KEY' || CLAUDE_TOKENS.includes(n)) add(n, 'https://api.anthropic.com', n);
      }
      for (const [server, e] of Object.entries(mcp?.servers ?? {})) {
        const refs = (v) => [...JSON.stringify(v ?? '').matchAll(REF)].map((m) => m[1]);
        const inHeaders = ['http', 'sse'].includes(e.type) ? Object.values(e.headers ?? {}).flatMap(refs) : [];
        if (refs(e).length !== inHeaders.length) throw refuse(`MCP server ${server} needs its token on the sandbox (outside a request header), and ${AT_PROXY}=yes keeps keys off Daytona sandboxes.`, `remove it with cloudycloud mcp rm ${server}, or run the job on another provider.`);
        for (const n of inHeaders) add(n, e.url, `MCP server ${server}`);
      }
      const unknown = secrets.find((n) => !hosts.has(n));
      if (unknown) throw refuse(`No host is known for the secret ${unknown}, so Daytona cannot add it.`, 'run the job on another provider.');
      for (const n of hosts.keys()) if (!env[n]) throw missingKey(n);
      return [...hosts].map(([name, set]) => ({ name, hosts: [...set] }));
    },

    async create({ envs = {}, labels = {}, name, ttlSeconds, secrets = [], image: _ignored, role = labels.role, kind, size, egress, signal, includeGithubToken = true, inject }) {
      if (kind && kind.name !== 'linux') throw fail('machine_kind_unsupported', `daytona runs only linux sandboxes, not ${kind.name}. Use machine "linux".`);
      if (role === 'coordinator') throw new Error(api.text.coordinatorRefusal);
      if (size) throw fail('size_not_allowed', 'Cloudy Cloud does not map sizes to Daytona. Set DAYTONA_SNAPSHOT to pick one.');
      apiKey(); // no_key before the consent check: the key is required either way
      const wanted = [...new Set([...(includeGithubToken ? ['GH_TOKEN'] : []), ...secrets])];
      const credentialled = Boolean(wanted.length || Object.keys(envs).length);
      const proxied = atProxy();
      if (inject && !proxied) throw refuse(`${AT_PROXY} is no longer yes, and this job started with keys kept off the sandbox.`, `add ${AT_PROXY}=yes to ~/.config/cloudy-cloud/env, then call cloud_agent again.`);
      const needsConsent = () => refuse(`Daytona would write every worker credential (GH_TOKEN, the Claude credential, profile keys) onto the sandbox, where the agent and any key of your Daytona organization can read it.`, `add ${CONSENT}=yes to ~/.config/cloudy-cloud/env to allow that, or run cloudycloud providers add daytona with a key that has Secrets: manage, then call cloud_agent again.`);
      if (credentialled && !proxied && !consented()) throw needsConsent();
      signal?.throwIfAborted();

      const allow = egress?.allow ?? [];
      const probe = PROBES.find(([host]) => !covered(host, allow));
      const noEgress = (why) => fail('egress_unsupported', `${why} Daytona enforces allow lists from account tier 3.\nNext step: remove the allow list and call cloud_agent again, or add a provider that enforces it.`);
      if (allow.length > 100) throw noEgress('Daytona takes at most 100 allow list entries.');
      if (allow.length && !probe) throw noEgress('The allow list covers every host that could show whether Daytona enforces it, so it was not used.');

      const vars = { ...(proxied && { NODE_USE_ENV_PROXY: '1' }), ...envs };
      if (proxied) {
        const real = Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && typeof v === 'string' && v.length >= 8).map(([, v]) => v);
        const leaky = Object.keys(envs).find((k) => real.some((v) => String(envs[k]).includes(v)));
        if (leaky) throw refuse(`${leaky} would put a real key on the Daytona sandbox, and ${AT_PROXY}=yes keeps keys off it.`, 'run the job on another provider.');
      }
      const rules = proxied && wanted.length ? inject?.rules ?? api.secretRules({ secrets }) : [];
      const keys = [];
      for (const n of wanted) {
        if (!env[n]) throw missingKey(n);
        if (!proxied) { vars[n] = env[n]; continue; }
        const hosts = rules.find((r) => r.name === n)?.hosts;
        if (!hosts?.length) throw refuse(`No host is known for the secret ${n}, so Daytona cannot add it.`, 'run the job on another provider.'); // a Secret without hosts is sent anywhere
        keys.push({ variable: n, value: env[n], hosts });
      }
      for (const n of Object.keys(vars)) if (!ENV_NAME.test(n)) throw new Error(`invalid environment variable name "${n}"`);
      for (const v of Object.values(vars)) if (typeof v === 'string') sensitive.add(v);
      for (const k of keys) sensitive.add(k.value);

      const t0 = now();
      const ttlMinutes = Math.min(1440, Math.max(1, Math.floor((ttlSeconds || 86400) / 60)));
      const deadline = t0 + ttlMinutes * 60_000;
      const ccid = randomUUID();
      const boxName = `${mine()}${ccid.replaceAll('-', '').slice(0, 12)}`;
      const all = { ...labels, purpose: 'cloudy-cloud', install: installId(env), ...(role && { role }), ...(name && !labels.name && { name }), ccid, startedAt: new Date(t0).toISOString(), deleteAt: new Date(deadline).toISOString() };
      for (const [k, v] of Object.entries(all)) if (typeof v !== 'string' || /[\r\n]/.test(k + v)) throw new Error(`invalid label "${k}"`);

      await sweep();
      const made = [];
      const dropSecrets = () => deleteSecrets(made, warn);
      // Until the sandbox is asked for, nothing bills: `cleaned` stops the core from searching for a lost machine.
      const before = async (e) => {
        await dropSecrets();
        if (e.unsent) return fail('provider_unreachable', e.message, { cause: e.unsent }); // no sandbox was asked for: the next provider may run
        return e.code === 'transient' ? Object.assign(e, { cleaned: true }) : e;
      };
      try {
        for (const [i, k] of keys.entries()) {
          signal?.throwIfAborted();
          // Named after the sandbox, with the time after which it is safe to sweep (5 minutes past the TTL).
          const secretName = `${boxName}-${Math.ceil(deadline / 1000) + 300}-${i + 1}`;
          try {
            const s = await ctl('POST', '/secret', { body: { name: secretName, value: k.value, hosts: k.hosts, description: 'cloudycloud: deleted with its sandbox' }, signal });
            made.push({ id: s.id, name: secretName, variable: k.variable });
          } catch (e) {
            // The answer can be lost after the Secret exists: find it by its exact name so it is deleted too.
            const lost = await secretsNamed(secretName).catch(() => []);
            made.push(...lost.filter((s) => s.name === secretName));
            throw e;
          }
        }
      } catch (e) { throw await before(e); }

      const body = {
        name: boxName, snapshot: env.DAYTONA_SNAPSHOT || 'daytona-medium', labels: all, public: false,
        autoStopInterval: 0, autoDeleteInterval: 0, ttlMinutes,
        ...(env.DAYTONA_TARGET && { target: env.DAYTONA_TARGET }),
        ...(allow.length && { domainAllowList: allow.join(',') }),
        ...(made.length && { secrets: made.map((s) => ({ [s.variable]: s.name })) }),
      };
      // Our own name finds it at once; the list is only eventually consistent. Labels prove it is ours.
      const recover = async () => {
        for (let i = 0; i < 6; i++) {
          const found = await getSandbox(boxName).catch(() => undefined);
          if (found?.id && ours(found) && found.labels.ccid === ccid) return found;
          await sleep(5000);
        }
        return undefined;
      };
      const unconfirmed = (id) => fail('cleanup_unconfirmed', `Daytona sandbox ${id} failed during setup and could not be confirmed deleted. It may bill until ${all.deleteAt}.\nNext step: cloudycloud ls`, { provider: 'daytona', machineId: id, allocated: true });
      const remove = async (id) => { try { await api.delete(id); } catch { throw unconfirmed(id); } await dropSecrets(); };

      let rec, error, asked = false;
      try {
        signal?.throwIfAborted();
        asked = true;
        rec = await ctl('POST', '/sandbox', { body, signal, timeoutMs: 120_000 });
      } catch (e) { error = e; }
      if (signal?.aborted) {
        const found = rec?.id ? rec : asked && !error?.unsent ? await recover() : undefined;
        if (found) await remove(found.id);
        else {
          await dropSecrets();
          // A definite refusal created nothing; a lost answer may have, and an abort carries no message of its own.
          if (asked && !error?.unsent && !error?.status) warn(`The start was cancelled before Daytona answered. If the sandbox ${boxName} exists, it may bill until ${all.deleteAt}.\nNext step: cloudycloud ls`);
        }
        throw aborted();
      }
      if (error?.unsent) { await dropSecrets(); throw fail('provider_unreachable', error.message, { cause: error.unsent }); }
      if (error && error.code !== 'transient') { await dropSecrets(); throw error; }
      if (!rec?.id) {
        rec = await recover();
        if (!rec) {
          await dropSecrets();
          throw fail('create_unknown', `We could not tell whether Daytona created the sandbox ${boxName}. It may bill until ${all.deleteAt}, when Daytona destroys it.\nNext step: cloudycloud ls`, { provider: 'daytona', machineId: boxName });
        }
      }

      const { id } = rec;
      try {
        const notReady = (why) => fail('machine_not_ready', `The Daytona sandbox ${why}, so it was deleted.\nNext step: call cloud_agent again.`);
        for (const until = now() + 120_000; rec.state !== 'started'; ) {
          if (!WAITING.has(rec.state)) throw notReady(`failed while starting (${scrub(rec.errorReason ?? rec.state)})`);
          if (now() >= until) throw notReady('did not start within 120 s');
          await sleep(1000);
          signal?.throwIfAborted();
          rec = await getSandbox(id);
        }
        // Auto-stop is off, so this deadline is all that ends the sandbox if this computer never comes back.
        if (!rec.autoDestroyAt) rec = await getSandbox(id);
        if (!Date.parse(rec.autoDestroyAt ?? '')) throw fail('provision_failed', 'Daytona did not confirm a deadline for the sandbox, so it was deleted.\nNext step: run cloudycloud providers test daytona.');
        const sb = await open(rec, signal);
        if (allow.length) {
          if (rec.networkPolicyError) throw noEgress(`Daytona did not apply the network allow list, so the sandbox was deleted.`);
          const [host, path] = probe;
          // An HTTP success from a host outside the list means the list is not enforced; a block page is not a
          // success. No answer proves a block only if a listed host does answer: else the network may just be down.
          const listed = allow.slice(0, 5).map((h) => q(`https://${h.replace(/^\*\./, '')}/`)).join(' ');
          const said = (await sb.commands.run(`command -v curl >/dev/null || exit 3; get() { curl -sk -o /dev/null -w '%{http_code}' --max-time 10 "$1"; }; for i in 1 2 3; do case "$(get https://${host}${path})" in [23]*) echo open; exit 0;; esac; sleep 1; done; for u in ${listed}; do case "$(get "$u")" in [1-5]*) echo closed; exit 0;; esac; done; echo unknown`, { timeoutMs: 120_000, signal })
            .catch((e) => { if (e.name === 'AbortError') throw e; return { stdout: '' }; })).stdout.trim();
          if (said !== 'closed') throw noEgress(said === 'open' ? 'Daytona did not enforce the network allow list, so the sandbox was deleted.' : 'Whether Daytona enforces the network allow list could not be checked, so the sandbox was deleted.');
        }
        await sb.commands.run(PROVISION, { timeoutMs: 600_000, signal }).catch((e) => {
          if (e.name === 'AbortError') throw e;
          throw fail('provision_failed', `The Daytona sandbox lacks tools that could not be installed (${String(e.stdout ?? '').trim() || e.message}).\nNext step: set DAYTONA_SNAPSHOT in ~/.config/cloudy-cloud/env to a snapshot that has git, gh, tmux, Node and Claude Code, then call cloud_agent again.`);
        });
        if (credentialled && !proxied && !consented()) throw needsConsent();
        // The file is private before any value lands in it; the upload may replace it, so the mode is checked again.
        const envFile = `${sb.home}/.cloudy-cloud-env`;
        await sb.commands.run(`install -m 600 /dev/null ${q(envFile)}`, { timeoutMs: 30_000, signal });
        await sb.files.write(envFile, Object.entries(vars).map(([k, v]) => `${k}=${q(v)}\n`).join(''));
        const mode = (await sb.commands.run(`chmod 600 ${q(envFile)} && stat -c %a ${q(envFile)}`, { timeoutMs: 30_000, signal })).stdout.trim();
        if (mode !== '600') throw fail('provision_failed', `The env file on the Daytona sandbox is mode ${mode}, not 600.\nNext step: run cloudycloud providers test daytona.`);
        return sb;
      } catch (e) {
        await remove(id);
        // Confirmed gone: without this the core would search for a lost machine after a transient error.
        // Other codes keep their meaning (a rate limit still moves to the next provider).
        if (!e.code || e.code === 'transient' || e.code === 'machine_not_ready') e.cleaned = true;
        throw e;
      }
    },

    // Only reached for a sandbox the core found after create() gave up: it was never probed or provisioned,
    // and its Secrets are deleted. Refusing makes the core delete it.
    async attachSecrets(id) { throw fail('machine_not_ready', `The answer to the Daytona create was lost before sandbox ${id} was set up, so it was not used.`); },

    async connect(id) {
      const rec = await owned(id);
      if (rec.state === 'started') return open(rec);
      if (WAITING.has(rec.state)) throw fail('transient', `the Daytona sandbox ${id} is still starting (${rec.state})\nNext step: try again.`);
      throw fail('not_found', `the Daytona sandbox ${id} is ${rec.state}\nNext step: cloudycloud ls`, { exists: true });
    },

    async list(labels = {}) {
      const filter = { ...labels, purpose: 'cloudy-cloud', install: installId(env) };
      const rows = [], seen = new Set();
      for (let cursor = ''; ;) {
        const page = await ctl('GET', `/sandbox?labels=${enc(JSON.stringify(filter))}&includeErroredDeleted=true&limit=200${cursor && `&cursor=${enc(cursor)}`}`); // a failed delete is hidden without it
        if (!Array.isArray(page?.items)) throw fail('transient', 'the Daytona list answer carried no items\nNext step: cloudycloud ls'); // not an empty list
        for (const rec of page.items) {
          if (!ours(rec) || rec.state === 'destroyed' || !Object.entries(labels).every(([k, v]) => rec.labels[k] === v)) continue;
          rows.push(rowOf(rec));
        }
        cursor = page.nextCursor;
        if (!cursor || seen.has(cursor) || !page.items.length) break;
        seen.add(cursor);
      }
      return rows;
    },

    async delete(id, { log = warn } = {}) {
      let rec;
      try { rec = await owned(id); } catch (e) { if (e.code === 'not_found' && !e.foreign) return; throw e; }
      // Daytona answers when the request is accepted, so the state is read until it is gone, before the Secrets go.
      // A refused DELETE (a rate limit, a 5xx, a state change in progress) is sent again: it is safe to repeat.
      let refused, ask = rec.state !== 'destroying';
      for (const until = now() + 60_000; ; ) {
        if (ask) {
          try { await ctl('DELETE', `/sandbox/${enc(rec.id)}`); refused = undefined; ask = false; } catch (e) { refused = e; }
        }
        const state = await getSandbox(rec.id).then((r) => r.state, (e) => (e.code === 'not_found' ? 'destroyed' : undefined));
        if (state === 'destroyed') break;
        if (now() >= until || ['no_key', 'forbidden'].includes(refused?.code)) throw fail(refused?.code ?? 'transient', `Daytona sandbox ${rec.id} is not confirmed deleted${refused ? ` (${refused.message.split('\n')[0]})` : ''}. It may bill until ${rec.autoDestroyAt ?? rec.labels.deleteAt}.\nNext step: cloudycloud ls`);
        await sleep(Math.min(refused?.retryAfterSeconds ?? 2, 30) * 1000);
      }
      if (!String(rec.name).startsWith(mine())) return;
      await secretsNamed(`${rec.name}-`).then((rows) => deleteSecrets(rows, log))
        .catch((e) => { if (e.code !== 'forbidden') log(`The Daytona Secrets of ${rec.name} could not be listed (${e.message}); they are deleted after its deadline.`); });
    },

    async snapshot() { throw fail('invalid_request', 'Cloudy Cloud does not use Daytona snapshots.'); },
    async getSnapshot() { throw fail('invalid_request', 'Cloudy Cloud does not use Daytona snapshots.'); },
    async forwardPort() { throw new Error('Daytona has no private port tunnel for `cloudycloud open`; use --share for a signed preview link.'); },

    // A signed URL carries its own token and opens one port, unlike the standard preview token.
    async publishPort(id, port) {
      const p = portOf(port);
      if (CONTROL_PORTS.has(p)) throw fail('invalid_request', `Port ${p} controls the whole Daytona sandbox, so it is not shared.\nNext step: run your server on another port and share that one.`);
      const sb = await api.connect(id);
      const left = sb.deleteAt ? Math.floor((sb.deleteAt - now()) / 1000) : 86400;
      const r = await ctl('GET', `/sandbox/${enc(id)}/ports/${p}/signed-preview-url?expiresInSeconds=${Math.min(86400, Math.max(1, left))}`);
      if (!r?.url || !r.token) throw fail('transient', 'the Daytona preview answer carried no URL\nNext step: share the port again.');
      sensitive.add(r.url);
      sensitive.add(r.token);
      // unpublish needs every token of the port, from any process: an earlier link stays valid until it is expired.
      const file = `${sb.home}/.cc-preview-${p}`;
      const earlier = await sb.files.read(file).then(String, (e) => { if (e.code === 'not_found') return ''; throw e; });
      await sb.files.write(file, `${earlier}${r.token}\n`);
      return { url: r.url };
    },
    async unpublishPort(id, port) {
      const p = portOf(port);
      const sb = await api.connect(id);
      const file = `${sb.home}/.cc-preview-${p}`;
      const tokens = await sb.files.read(file).then((b) => String(b).split('\n').filter(Boolean), (e) => { if (e.code === 'not_found') return []; throw e; });
      if (!tokens.length) return 1;
      for (const token of tokens) {
        sensitive.add(token);
        // Expiring twice is harmless; a token Daytona no longer knows is already expired.
        await ctl('POST', `/sandbox/${enc(id)}/ports/${p}/signed-preview-url/${enc(token)}/expire`, { read: true }).catch((e) => { if (e.code !== 'not_found') throw e; });
      }
      await sb.files.write(file, '\n');
      return 0;
    },

    localMachineName: () => '',
    shellArgv() { throw new Error('cloudycloud shell is not supported on daytona; open the sandbox terminal at https://app.daytona.io/dashboard/sandboxes.'); },
    async displayLink() { throw noDisplay(); },
    async revokeDisplayLinks() {},
    async screenshot() { throw noDisplay(); },
    async metrics() { throw fail('metrics_unsupported', 'Cloudy Cloud reads no usage numbers from Daytona.', { provider: 'daytona' }); },
    async plan() { return null; }, // no tier field is documented

    text: {
      ssh: (machine, cmd) => `the sandbox terminal at https://app.daytona.io/dashboard/sandboxes (sandbox: ${machine})${cmd ? `, then run: ${cmd}` : ''}`,
      listMachines: 'cloudycloud ls',
      noKeyFix: 'Open https://app.daytona.io/dashboard/keys and create a key with the permissions Sandboxes: write and delete. Add Secrets: manage to keep your GitHub and model keys off the sandboxes.\nNext step: cloudycloud providers add daytona',
      apiFix: 'Check that Daytona answers and the key works:\n  cloudycloud providers test daytona',
      get githubTokenHelp() {
        return atProxy() ? 'Daytona adds GH_TOKEN to requests to github.com and api.github.com; the sandbox holds a placeholder.\nAdd GH_TOKEN=<a token with write access> to ~/.config/cloudy-cloud/env.'
          : `This adapter writes GH_TOKEN onto the sandbox in plaintext.\nAdd GH_TOKEN=<a token with write access> and ${CONSENT}=yes to ~/.config/cloudy-cloud/env.`;
      },
      missingKey: (n) => missingKey(n).message,
      hostLabel: 'a Daytona sandbox',
      coordinatorRefusal: 'Coordinators are not supported on the daytona provider. Start workers directly from your own session with cloud_agent.',
    },
  };
  const noDisplay = () => fail('display_unsupported', 'Daytona desktops are not wired into cloudycloud.');
  return api;
}
