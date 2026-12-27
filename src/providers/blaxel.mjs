// Blaxel provider: one sandbox per worker on Blaxel (https://blaxel.ai), over REST with plain fetch.
// The control plane is https://api.blaxel.ai/v0; processes and files are served by the sandbox itself at
// its metadata.url (*.bl.run). BLAXEL_API_KEY goes to those two places only, as a bearer token.
//
// - Ownership: ours = label purpose=cloudy-cloud AND this installation's id (or a name this process created).
//   The list has no label filter, so every row is checked here; connect and delete check before they act.
// - Deadline: spec.runtime.expires. Blaxel deletes the sandbox then, so a lost client still ends it.
// - Credentials: values go on the machine (a mode-600 env file) only after CLOUDY_CLOUD_BLAXEL_TOKEN_ON_BOX=yes.
//   Blaxel's network proxy is not used: sandbox code can make it write a secret into its own request.
// - Commands: started once with keepAlive (an idle sandbox otherwise sleeps and freezes them), then polled.
//   Output is read by byte offset, so a dropped connection loses and repeats nothing.
import { randomBytes, randomUUID } from 'node:crypto';
import { createLimiter, neverReached } from '../limits.mjs';
import { installId, savedEnv } from '../config.mjs';

const API = 'https://api.blaxel.ai/v0'; // fixed: a configurable base could redirect the key
const KEY_NAME = 'BLAXEL_API_KEY';
const CONSENT = 'CLOUDY_CLOUD_BLAXEL_TOKEN_ON_BOX';
const HOME = '/blaxel'; // the image's HOME; setup checks it
const ENVFILE = `${HOME}/.cloudy-cloud-env`;
const IMAGE = 'blaxel/claude-code:latest';
const MAX_TTL_SECONDS = 86400;
const UPLOAD_MAX = 5 * 1024 * 1024;
const ID = /^[a-z0-9-]{1,49}$/; // Blaxel's name rule; also keeps an id from changing the request path
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WAITING = new Set(['UPLOADING', 'BUILDING', 'DEPLOYING', 'BUILT']);
const GONE = new Set(['DELETING', 'TERMINATED']);
const statusOf = (s) => (s === 'DEPLOYED' ? 'running' : WAITING.has(s) ? 'starting' : s === 'FAILED' ? 'failed' : 'stopped');
const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const json = (res) => {
  try { return JSON.parse(res.data.toString('utf8')); } catch { return {}; }
};
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

// The image has Node, git and curl. The core runs `sudo -n` for extra packages, so sudo is installed for root too.
const PROVISION = `set -eu
[ "$HOME" = ${HOME} ] || { echo "the image's HOME is $HOME, not ${HOME}" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
have() { command -v "$1" >/dev/null 2>&1; }
if ! have git || ! have tmux || ! have curl || ! have python3 || ! have ssh || ! have sudo; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends git tmux curl ca-certificates python3 openssh-client sudo
fi
if ! have gh; then
  mkdir -p /usr/share/keyrings
  curl -fsSL -o /usr/share/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends gh
fi
have uv || curl -fsSL "https://astral.sh/uv/0.5.14/install.sh" | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh
claude --version 2>/dev/null | grep -q '^2\\.1\\.322 ' || npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.322`;

export function createProvider(env = process.env, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const limiter = deps.limiter ?? createLimiter(8);
  const baseEnv = deps.baseEnv ?? process.env;
  // Read fresh each time: the env object is shared and refreshed, so only the file shows a revoked line.
  const consented = () => (baseEnv[CONSENT] || savedEnv(env)[CONSENT]) === 'yes';
  const createdIds = new Set();
  const ours = (rec) => rec?.metadata?.labels?.purpose === 'cloudy-cloud'
    && (rec.metadata.labels.install === installId(env) || createdIds.has(rec.metadata.name));
  const sensitive = new Set(Object.entries(env).filter(([k]) => /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/.test(k)).map(([, v]) => v));
  const scrub = (s) => [...sensitive].reduce((t, v) => (typeof v === 'string' && v.length >= 8 ? t.split(v).join('<redacted>') : t), String(s));
  const apiKey = () => {
    if (!env[KEY_NAME]) throw fail('no_key', api.text.noKeyFix, { local: true });
    return env[KEY_NAME];
  };

  // Gateway and sandbox errors nest their fields under `error`; control plane errors have them at the top level.
  const httpError = (status, text, headers) => {
    let j;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    const e = (j?.error && typeof j.error === 'object' ? j.error : j) ?? {};
    const code = String(e.error_code || (typeof e.code === 'string' && e.code) || headers.get('x-blaxel-error-code') || '');
    const msg = scrub(e.message || (typeof e.error === 'string' && e.error) || text).replaceAll('\n', ' ').slice(0, 200);
    const out = (c, m, extra) => fail(c, m, { status, ...extra });
    const said = `Blaxel: ${msg || code || `HTTP ${status}`}`;
    if (['WORKSPACE_REQUIRED', 'WORKSPACE_NOT_FOUND'].includes(code))
      return out('forbidden', `${said}.\nNext step: add BLAXEL_WORKSPACE=<workspace name> to ~/.config/cloudy-cloud/env, then run cloudycloud providers test blaxel`);
    if (code === 'USAGE_LIMIT_EXCEEDED' || status === 402)
      return out('quota_exceeded', `Blaxel says the workspace has no credits left.\nNext step: add credit at https://app.blaxel.ai`);
    if (['QUOTA_EXCEEDED', 'PLAN_LIMIT_REACHED'].includes(code))
      return out('quota_exceeded', `Blaxel quota reached: ${msg}.\nNext step: see https://app.blaxel.ai/account/plan-quotas`);
    if (status === 429)
      return out('rate_limited', `Blaxel rate-limited the request${msg ? ` (${msg})` : ''}`, { retryAfterSeconds: Math.max(1, Math.ceil(Number(headers.get('retry-after')) || (code === 'WORKSPACE_RATE_LIMIT_EXCEEDED' ? 1 : 5))) });
    if (status === 401) return out('no_key', `Blaxel rejected the key (HTTP 401).\nNext step: cloudycloud providers add blaxel`);
    if (code === 'REQUEST_BLOCKED') return out('forbidden', `Blaxel's edge firewall blocked the request.\nNext step: cloudycloud providers test blaxel`);
    if (code === 'ACCOUNT_SUSPENDED') return out('forbidden', `Blaxel says the account is suspended.\nNext step: contact Blaxel support`);
    if (status === 403) return out('forbidden', `Blaxel refused this action (${msg || 'HTTP 403'}).\nNext step: set the service account's role to member in Blaxel, then run cloudycloud providers test blaxel`);
    // These two 404 codes mean "not reachable yet", not "gone": reading them as gone would report a live sandbox deleted.
    if (['WORKLOAD_UNAVAILABLE', 'RESOURCE_NOT_DEPLOYED'].includes(code)) return out('transient', said);
    if (status === 404 || code === 'WORKLOAD_FAILED') return out('not_found', said);
    if (status === 409) return out(code === 'RESOURCE_BUSY' ? 'transient' : 'conflict', said);
    if (status === 408 || status === 499 || status >= 500) return out('transient', said);
    return out('invalid_request', `${said}.\nNext step: cloudycloud providers test blaxel`);
  };

  // One request. The body is read here, so a connection that drops halfway counts as a failed request.
  const send = async (url, { method = 'GET', headers = {}, body, signal } = {}) => {
    const key = apiKey();
    sensitive.add(key);
    let res, data;
    try {
      await limiter.run(async () => {
        res = await fetchFn(url, {
          method, body, signal, redirect: 'error', // never follow a redirect with the key attached
          headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'cloudycloud', ...(env.BLAXEL_WORKSPACE && { 'X-Blaxel-Workspace': env.BLAXEL_WORKSPACE }), ...headers },
        });
        data = Buffer.from(await res.arrayBuffer());
      });
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw aborted();
      throw fail('transient', `Blaxel could not be reached (${scrub(e?.message ?? e).replaceAll('\n', ' ')})`, neverReached(e) ? { unsent: e } : undefined);
    }
    if (!res.ok) throw httpError(res.status, data.toString('utf8'), res.headers);
    return { data, headers: res.headers };
  };
  const post = (value) => ({ method: 'POST', body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } });

  // Only for requests that are safe to repeat: reads, a kill, and a file write of the same bytes.
  const again = async (fn, signal) => {
    for (let n = 0; ; n++) {
      try {
        return await fn();
      } catch (e) {
        if (n >= 6 || !['transient', 'rate_limited'].includes(e.code) || signal?.aborted) throw e;
        await sleep((e.retryAfterSeconds ?? Math.min(2 ** n, 15)) * 1000);
      }
    }
  };

  const record = async (id) => {
    if (!ID.test(id)) throw fail('not_found', `No cloudycloud Blaxel sandbox ${id}`);
    return json(await send(`${API}/sandboxes/${id}`));
  };
  const owned = async (id) => {
    const rec = await again(() => record(id));
    if (!ours(rec) || rec.metadata.name !== id) throw fail('not_found', `No cloudycloud Blaxel sandbox ${id}`, { foreign: true });
    return rec;
  };
  const unconfirmed = (name) => fail('cleanup_unconfirmed', `Blaxel did not confirm that sandbox ${name} is deleted. It may still bill until its deadline.\nNext step: delete ${name} in the Blaxel console`, { provider: 'blaxel', machineId: name, allocated: true });

  const sandbox = (rec) => {
    const id = rec.metadata.name;
    const url = URL.canParse(rec.metadata.url) ? new URL(rec.metadata.url) : undefined;
    // The address comes from an API answer and receives the key, so its host is checked.
    if (url?.protocol !== 'https:' || !url.hostname.endsWith('.bl.run') || url.port || url.username || url.password)
      throw fail('provision_failed', `Blaxel sandbox ${id} has no https address under bl.run, so the key was not sent to it.\nNext step: cloudycloud providers test blaxel`);
    const base = `${url.origin}${url.pathname.replace(/\/$/, '')}`;
    const box = (path, o) => send(`${base}${path}`, o);
    // An encoded leading slash keeps a path absolute on the sandbox API.
    const filePath = (p) => `/filesystem/${encodeURIComponent(String(p).startsWith('/') ? p : `${HOME}/${p}`)}`;

    const run = async (cmd, { cwd, timeoutMs, signal, onStdout, onStderr } = {}) => {
      if (signal?.aborted) throw aborted();
      const secs = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 0;
      const deadline = secs ? now() + timeoutMs : Infinity;
      const name = `cc-${randomBytes(8).toString('hex')}`;
      const out = { stdout: '', stderr: '' }, at = { stdout: 0, stderr: 0 };
      const decoder = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      const add = (stream, text) => {
        if (!text) return;
        out[stream] += text;
        try { (stream === 'stdout' ? onStdout : onStderr)?.(text); } catch { /* a bad callback must not end the call */ }
      };
      const status = () => again(() => box(`/process/${name}`, { signal }), signal).then(json);
      const pull = async (stream) => {
        let res;
        try {
          res = await again(() => box(`/process/${name}/logs/raw?stream=${stream}&offset=${at[stream]}`, { signal }), signal);
        } catch (e) {
          if (e.status === 416) return; // nothing new
          throw e;
        }
        // The sandbox keeps a bounded tail; the header says where this answer really starts.
        at[stream] = Number(res.headers.get('x-log-offset') ?? at[stream]) + res.data.length;
        add(stream, decoder[stream].decode(res.data, { stream: true }));
      };
      const kill = async () => {
        try {
          await again(() => box(`/process/${name}/kill`, { method: 'DELETE' }));
          for (let i = 0; i < 5 && json(await box(`/process/${name}`)).status === 'running'; i++) await sleep(500);
        } catch { /* already over, or unreachable: the sandbox's deadline still ends it */ }
      };
      let st;
      try {
        // The sandbox runs as root, where Claude Code refuses --dangerously-skip-permissions without IS_SANDBOX.
        const command = `export IS_SANDBOX=1; set -a; [ ! -f ${ENVFILE} ] || . ${ENVFILE}; set +a; exec bash -c ${q(cmd)}`;
        try {
          await box('/process', { ...post({ command, name, workingDir: cwd || HOME, keepAlive: true, timeout: secs, waitForCompletion: false }), signal });
        } catch (e) {
          if (e.code !== 'transient') throw e;
          // It may be running. Look it up by name; it is never sent twice.
          await status().catch((x) => {
            throw x.code === 'not_found' ? fail('transient', `${e.message}; the command was not found on the sandbox and was not sent again`) : x;
          });
        }
        for (let wait = 100; ; wait = Math.min(wait * 2, 2000)) {
          st = await status();
          await pull('stdout'); // read after the status, so a finished command's output is complete
          await pull('stderr');
          if (now() >= deadline) throw fail('timeout', `timed out after ${secs} s`);
          if (st.status !== 'running') break;
          await sleep(Math.min(wait, deadline - now()));
          if (signal?.aborted) throw aborted();
        }
      } catch (e) {
        await kill();
        if (e.name === 'AbortError' || signal?.aborted) throw aborted();
        throw Object.assign(e, { stdout: scrub(out.stdout), stderr: scrub(out.stderr) });
      }
      add('stdout', decoder.stdout.decode());
      add('stderr', decoder.stderr.decode());
      const exitCode = st.status === 'completed' ? st.exitCode ?? 0 : st.exitCode || 1;
      if (exitCode !== 0) throw Object.assign(new Error(scrub(out.stderr.trim()).slice(-300) || `exit ${exitCode}`), { stdout: scrub(out.stdout), stderr: scrub(out.stderr), exitCode });
      return { ...out, exitCode };
    };

    return {
      id, name: id, home: HOME,
      deleteAt: Date.parse(rec.metadata.labels?.deleteAt ?? '') || undefined,
      files: {
        async write(path, data) {
          const bytes = Buffer.from(data);
          if (bytes.length > UPLOAD_MAX) throw fail('invalid_request', `${path} is over the 5 MiB upload limit for Blaxel.\nNext step: send a smaller file`);
          await again(() => {
            const body = new FormData();
            body.append('file', new Blob([bytes]), 'file');
            return box(filePath(path), { method: 'PUT', body });
          });
          return true;
        },
        async read(path) {
          return (await again(() => box(filePath(path), { headers: { Accept: 'application/octet-stream' } }))).data;
        },
      },
      commands: { run },
      kill: () => api.delete(id),
    };
  };

  const noDisplay = () => fail('display_unsupported', 'Blaxel sandboxes have no desktop here.');
  const unsupported = (what) => async () => { throw new Error(`cloudycloud ${what} is not supported on Blaxel.`); };

  const api = {
    name: 'blaxel',
    keyName: KEY_NAME,
    caps: {
      hasServerTTL: true, hasProxySecrets: false, hasSudo: true, hasEgressPolicy: false,
      hasSnapshots: false, hasPortForward: false, hasPublish: false, hasSizes: false, hasShell: false,
      hasDisplay: false, hasMetrics: false,
      // startsPerMin and maxConcurrentCalls are our defaults; Blaxel's limits depend on the account.
      maxForegroundMs: Infinity, maxTtlSeconds: MAX_TTL_SECONDS, startsPerMin: 8, maxConcurrentCalls: 8,
      uploadMaxBytes: UPLOAD_MAX, machineKinds: ['linux'],
      get hasConsentedSecrets() { return consented(); },
    },

    async create({ envs = {}, labels = {}, name, ttlSeconds, secrets = [], role = labels.role, kind, size, egress, signal, includeGithubToken = true } = {}) {
      if (egress) throw fail('egress_unsupported', 'Blaxel machines cannot limit which hosts are reached here.\nNext step: remove CLOUDY_CLOUD_EGRESS_ALLOW or use another provider');
      if (kind && kind.name !== 'linux') throw fail('machine_kind_unsupported', `Blaxel runs only linux sandboxes, not ${kind.name}. Use machine "linux".`);
      if (role === 'coordinator') throw new Error(api.text.coordinatorRefusal);
      if (size) throw fail('size_not_allowed', 'Blaxel sandbox size is set by BLAXEL_MEMORY_MB, not per machine.');
      apiKey();
      const credentialled = Boolean(includeGithubToken || secrets.length || Object.keys(envs).length);
      const requireConsent = () => {
        if (credentialled && !consented())
          throw fail('no_key', `Blaxel cannot keep GitHub and model keys off its machines.\nNext step: add ${CONSENT}=yes to ~/.config/cloudy-cloud/env, then call cloud_agent again.`, { credentialRefusal: true });
      };
      requireConsent();
      const vars = { ...envs };
      for (const n of new Set([...(includeGithubToken ? ['GH_TOKEN'] : []), ...secrets])) {
        if (env[n] === undefined) throw fail('no_key', `The secret ${n} cannot be put on a Blaxel sandbox. ${api.text.githubTokenHelp}`);
        vars[n] = env[n];
      }
      for (const n of Object.keys(vars)) if (!ENV_NAME.test(n)) throw new Error(`invalid environment variable name "${n}"`);
      for (const v of Object.values(vars)) sensitive.add(v);
      const memory = Number(env.BLAXEL_MEMORY_MB || 8192);
      if (!Number.isInteger(memory) || memory <= 0) throw fail('invalid_request', 'BLAXEL_MEMORY_MB must be a whole number of megabytes.\nNext step: correct it in ~/.config/cloudy-cloud/env');
      if (signal?.aborted) throw aborted();

      const ttl = Math.min(Math.max(1, ttlSeconds || MAX_TTL_SECONDS), MAX_TTL_SECONDS);
      const t0 = now();
      const deleteAt = new Date(t0 + ttl * 1000).toISOString();
      const ccid = randomUUID();
      const boxName = `cc-${randomBytes(6).toString('hex')}`; // one name per create: with ccid it finds a lost answer
      const all = { ...labels, purpose: 'cloudy-cloud', install: installId(env), ...(role && { role }), ...(name && !labels.name && { name }), ccid, startedAt: new Date(t0).toISOString(), deleteAt };
      for (const [k, v] of Object.entries(all)) if (typeof v !== 'string') throw new Error(`invalid label value for "${k}"`);

      const discard = async () => {
        try { await api.delete(boxName); } catch { throw unconfirmed(boxName); }
      };
      // Our marker on the sandbox of that name proves the lost create was ours. Anything else is left alone.
      const recover = async (cause) => {
        let found;
        try {
          found = await again(() => record(boxName));
        } catch (e) {
          throw e.code === 'not_found' ? fail('transient', cause.message) : unconfirmed(boxName);
        }
        if (found?.metadata?.labels?.ccid !== ccid) throw cause;
        return found;
      };
      let rec;
      try {
        rec = json(await send(`${API}/sandboxes`, {
          ...post({ metadata: { name: boxName, labels: all }, spec: { region: 'auto', runtime: { image: IMAGE, memory, expires: deleteAt } } }),
          signal,
        }));
      } catch (e) {
        if (e.unsent) throw fail('provider_unreachable', e.message, { cause: e.unsent });
        if (e.name === 'AbortError') {
          const landed = await recover(e).catch((x) => { if (x.code === 'cleanup_unconfirmed') throw x; });
          if (landed) await discard();
          throw e;
        }
        if (!['transient', 'conflict'].includes(e.code)) throw e;
        rec = await recover(e);
      }
      if (rec?.metadata?.name !== boxName) rec = await recover(fail('transient', 'the Blaxel create answer carried no sandbox'));
      createdIds.add(boxName);
      try {
        for (const until = now() + 300_000; !rec.status || WAITING.has(rec.status); ) {
          if (signal?.aborted) throw aborted();
          if (now() >= until) throw fail('transient', 'the Blaxel sandbox did not become ready within 300 s');
          await sleep(1000);
          rec = await again(() => record(boxName), signal);
        }
        if (rec.status !== 'DEPLOYED') throw fail('provision_failed', `the Blaxel sandbox failed while starting (${scrub(rec.errors?.at(-1)?.message ?? rec.status)}).\nNext step: cloudycloud providers test blaxel`);
        const sb = sandbox(rec);
        await sb.commands.run(PROVISION, { timeoutMs: 600_000, signal });
        // The file is private before any value is written to it, and that is checked afterwards.
        await sb.commands.run(`install -m 600 /dev/null ${ENVFILE}`, { timeoutMs: 30_000, signal });
        requireConsent(); // it may have been withdrawn while the sandbox started
        await sb.files.write(ENVFILE, Object.entries(vars).map(([k, v]) => `${k}=${q(v)}\n`).join(''));
        const mode = (await sb.commands.run(`chmod 600 ${ENVFILE} && stat -c %a ${ENVFILE}`, { timeoutMs: 30_000, signal })).stdout.trim();
        if (mode !== '600') throw fail('provision_failed', `${ENVFILE} is mode ${mode}, not 600, so the sandbox was not used.\nNext step: cloudycloud providers test blaxel`);
        if (signal?.aborted) throw aborted();
        return sb;
      } catch (e) {
        await discard();
        throw e;
      }
    },

    // The values given to create() are not passed here, so a sandbox whose create answer was lost has none
    // and no setup. The core deletes it.
    async attachSecrets(id) { throw fail('machine_not_ready', `The answer to the Blaxel create was lost before sandbox ${id} was set up, so it was not used.`); },

    async connect(id) {
      const rec = await owned(id);
      if (rec.status === 'DEPLOYED') return sandbox(rec); // asleep or awake: the next request wakes it
      if (WAITING.has(rec.status)) throw fail('transient', `the Blaxel sandbox ${id} is still starting (${rec.status})`);
      throw fail('not_found', `the Blaxel sandbox ${id} is ${rec.status}`, { exists: true });
    },

    async list(labels = {}) {
      const rows = [];
      const seen = new Set();
      for (let cursor = ''; ; ) {
        const body = json(await again(() => send(`${API}/sandboxes?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)));
        // The default API version answers with a bare array, later versions with {data, meta}.
        const page = Array.isArray(body) ? body : body.data;
        if (!Array.isArray(page)) throw fail('transient', 'the Blaxel sandbox list had an unknown shape');
        for (const rec of page) {
          const l = rec?.metadata?.labels ?? {};
          if (!ours(rec) || !Object.entries(labels).every(([k, v]) => l[k] === v)) continue;
          rows.push({
            id: rec.metadata.name, name: l.name ?? rec.metadata.name, machineName: rec.metadata.name, labels: l,
            state: rec.status ?? '', status: statusOf(rec.status),
            startedAt: Date.parse(l.startedAt ?? '') || Date.parse(rec.metadata.createdAt ?? '') || 0, deleteAt: l.deleteAt,
          });
        }
        cursor = body.meta?.nextCursor;
        if (!cursor || seen.has(cursor) || !page.length) return rows;
        seen.add(cursor);
      }
    },

    async delete(id, { log } = {}) {
      let rec;
      try {
        rec = await owned(id);
      } catch (e) {
        if (e.code === 'not_found' && !e.foreign) return;
        throw e;
      }
      for (let attempt = 0; !GONE.has(rec?.status); attempt++) {
        try {
          await send(`${API}/sandboxes/${id}`, { method: 'DELETE' });
          return;
        } catch (e) {
          if (e.code === 'not_found') return;
          if (!['transient', 'rate_limited'].includes(e.code)) throw e;
          // The answer may be lost after the delete happened: look before asking again.
          rec = await record(id).catch((x) => (x.code === 'not_found' ? { status: 'TERMINATED' } : undefined));
          if (GONE.has(rec?.status)) return;
          if (attempt >= 1) throw e;
          log?.(`delete ${id} failed (${e.message}); retrying`);
          await sleep((e.retryAfterSeconds ?? 1) * 1000);
        }
      }
    },

    snapshot: unsupported('snapshots'),
    getSnapshot: unsupported('snapshots'),
    forwardPort: unsupported('open'),
    publishPort: unsupported('open --share'),
    unpublishPort: unsupported('open --unshare'),
    shellArgv() { throw new Error('cloudycloud shell is not supported on Blaxel.'); },
    async displayLink() { throw noDisplay(); },
    async revokeDisplayLinks() { throw noDisplay(); },
    async screenshot() { throw noDisplay(); },
    async metrics() { throw fail('metrics_unsupported', 'Blaxel usage numbers are not read by Cloudy Cloud.', { provider: 'blaxel' }); },
    async plan() { return null; },
    localMachineName: () => '',

    text: {
      ssh: (machine, cmd) => `the sandbox terminal in the Blaxel console (sandbox: ${machine})${cmd ? `, then run: ${cmd}` : ''}`,
      listMachines: 'cloudycloud ls',
      noKeyFix: 'No Blaxel key is saved.\nNext step: cloudycloud providers add blaxel',
      apiFix: 'Check that Blaxel answers:\n  cloudycloud providers test blaxel',
      githubTokenHelp: `Blaxel cannot keep keys off its machines, so GH_TOKEN is written onto the sandbox.\nAdd GH_TOKEN=<a token with write access> and ${CONSENT}=yes to ~/.config/cloudy-cloud/env.`,
      hostLabel: 'a Blaxel sandbox',
      coordinatorRefusal: 'Coordinators are not supported on the blaxel provider. Start workers directly from your own session with cloud_agent.',
    },
  };
  return api;
}
