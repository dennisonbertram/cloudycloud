// Cloudflare provider (EXPERIMENTAL, not run against a real account): one Cloudflare Container per sandbox.
// Cloudflare hosts no sandbox API, so this talks to our own Worker, deployed into the user's account, over
// HTTPS with a bearer secret (CLOUDFLARE_SANDBOX_URL, CLOUDFLARE_SANDBOX_API_KEY).
//
// - Ownership: the adapter picks the sandbox id (cc-<install8>-<random>) and labels it purpose=cloudy-cloud
//   and install=<installId>. Both are re-checked here; a foreign sandbox gets not_found.
// - Lost answers: create, command start, file and delete requests are safe to repeat because the Worker
//   treats the id (and commandId) as the idempotency key. A create that stays unanswered is deleted by id.
// - Deadline: the Worker destroys the sandbox at deleteAt with no client running (caps.hasServerTTL).
// - Keys: the sandbox holds placeholders. The values go to the user's own Worker with the create request, and
//   the Worker adds them to HTTPS requests to each key's exact host. There is no keys-in-the-sandbox mode.
// - Commands start detached and are read by byte offset, so a dropped connection loses no output.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createLimiter, neverReached } from '../limits.mjs';
import { installId } from '../config.mjs';
import { egressOk } from './microsandbox.mjs';
import { CLAUDE_TOKENS } from '../errors.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const KEY_NAME = 'CLOUDFLARE_SANDBOX_API_KEY';
const URL_NAME = 'CLOUDFLARE_SANDBOX_URL';
const PROTOCOL = 1;
const HOME = '/root';
const INSTANCE = 'standard-2';
const MAX_TTL_SECONDS = 86400;
const MAX_UPLOAD = 90 * 1024 * 1024; // under the 100 MB request limit of Workers
const MAX_HOSTS = 32; // 128 intercept entries per container, 4 per host
const ID_RE = /^cc-[0-9a-f]{8}-[0-9a-f]{16}$/;
const ADD = 'Next step: cloudycloud providers add cloudflare';
const CA_FILE = '/etc/cloudflare/certs/cloudflare-containers-ca.crt'; // written by Cloudflare at start
const CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
const CA_ENV = { NODE_EXTRA_CA_CERTS: CA_BUNDLE, REQUESTS_CA_BUNDLE: CA_BUNDLE, SSL_CERT_FILE: CA_BUNDLE };
// Added to a user's allow list: what the setup script downloads from.
const PROVISION_HOSTS = ['deb.debian.org', 'security.debian.org', 'cli.github.com', 'astral.sh', 'releases.astral.sh', 'registry.npmjs.org', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
const REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const SECRETISH = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;
const placeholder = (name) => `cloudy-cloud-placeholder-${name}`;
const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
const cleanupUnconfirmed = (id) => fail('cleanup_unconfirmed', `Cloudflare sandbox ${id} failed to start and its deletion could not be confirmed; refusing to use it or start another provider. The Worker destroys it at its deadline.\nNext step: cloudycloud ls`, { provider: 'cloudflare', machineId: id, allocated: true });

// The managed image (Debian Trixie slim, root) has Node and nothing else we need. apt over plain HTTP works
// before the intercept CA is trusted; every HTTPS download comes after it.
const setupScript = (intercepted) => `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates
${intercepted ? `cp ${CA_FILE} /usr/local/share/ca-certificates/\nupdate-ca-certificates` : ':'}
apt-get install -y -qq --no-install-recommends git tmux curl python3 openssh-client sudo
mkdir -p /usr/share/keyrings
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list
apt-get update -qq
apt-get install -y -qq --no-install-recommends gh
curl -fsSL https://astral.sh/uv/0.5.14/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh
npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.322`;

export function createProvider(env = process.env, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const limiter = deps.limiter ?? createLimiter(8);
  const createdIds = new Set();
  const sensitive = new Set(Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && v).map(([, v]) => v));
  const scrub = (s) => [...sensitive].reduce((t, v) => (typeof v === 'string' && v.length >= 8 ? t.split(v).join('<redacted>') : t), String(s));
  const ours = (labels, id) => labels?.purpose === 'cloudy-cloud' && (labels.install === installId(env) || createdIds.has(id));

  // A repository or a typo must not send the secret, and the keys in a create, to another host.
  const config = () => {
    const key = env[KEY_NAME];
    const url = URL.canParse(env[URL_NAME] ?? '') ? new URL(env[URL_NAME]) : undefined;
    if (!key || url?.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev') || url.port || url.username || url.password)
      throw fail('no_key', api.text.noKeyFix, { local: true });
    sensitive.add(key);
    return { key, base: url.origin, worker: url.hostname.split('.')[0] };
  };

  // Worker error bodies are {error:{code,message}}. Anything else came from Cloudflare itself.
  const httpError = (status, text, headers, worker) => {
    let e;
    try { e = JSON.parse(text)?.error; } catch { /* not JSON */ }
    const code = typeof e?.code === 'string' ? e.code : '';
    const msg = scrub(e?.message ?? '').replaceAll('\n', ' ').slice(0, 300); // scrub before cutting
    const redeploy = (what) => fail('no_key', `The Cloudflare Worker ${worker} ${what}.\n${ADD}`);
    if (status === 429) return fail('rate_limited', 'Cloudflare rate-limited the request.\nNext step: wait, then run the command again.', { retryAfterSeconds: Math.max(1, Math.ceil(Number(headers?.get?.('retry-after')) || 1)) });
    if (code === 'secret_unset' || code === 'unauthorized' || status === 401) return redeploy(`refused the saved secret (HTTP ${status})`);
    if (status === 413) return fail('invalid_request', 'The file is larger than the Cloudflare Worker accepts.\nNext step: push the branch to GitHub first, then start the agent again.');
    if (code === 'not_found' || code === 'gone') return fail('not_found', `Cloudflare: ${msg || 'not found'}\nNext step: cloudycloud ls`, { gone: code === 'gone' });
    if (code === 'bad_request') return fail('invalid_request', `Cloudflare Worker refused the request: ${msg}\nNext step: correct what it names, then run the command again.`);
    // ponytail: the platform's limit texts are unknown until a live run; "limit"/"exceed" is the guess.
    if (code === 'start_failed' && /limit|exceed/i.test(msg)) return fail('quota_exceeded', `Cloudflare: ${msg}\nNext step: stop sandboxes you do not need (cloudycloud ls), then try again.`);
    if (code) return fail('transient', `Cloudflare: ${msg || code}\nNext step: run the command again.`);
    if (status === 404) return redeploy('did not answer as expected (HTTP 404)');
    return fail('transient', `Cloudflare answered HTTP ${status} before the Worker could${text.includes('1010') ? ' (its browser check, error 1010)' : ''}.\nNext step: run the command again; if it repeats, cloudycloud providers test cloudflare`, { lost: status >= 500 });
  };

  // One attempt. `lost` means the Worker may have acted and the answer did not arrive; `unsent` that it cannot have.
  const attempt = async (method, path, { json, bytes, raw, signal, timeoutMs = 120_000 } = {}) => {
    const { key, base, worker } = config();
    if (signal?.aborted) throw abortError();
    const timeout = AbortSignal.timeout(timeoutMs);
    let res, data;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        redirect: 'error', // never follow a redirect while a credential header is attached
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Authorization: `Bearer ${key}`, 'User-Agent': `cloudycloud/${VERSION}`, ...(json && { 'Content-Type': 'application/json' }), ...(bytes && { 'Content-Type': 'application/octet-stream' }) },
        ...(json && { body: JSON.stringify(json) }),
        ...(bytes && { body: bytes }),
      });
      data = res.ok && raw ? Buffer.from(await res.arrayBuffer()) : await res.text();
    } catch (e) {
      if (signal?.aborted) throw abortError();
      const unsent = !res && neverReached(e);
      throw fail('transient', `The Cloudflare Worker ${worker} could not be reached (${scrub(e?.message ?? e).replaceAll('\n', ' ')})\nNext step: check the network, then run the command again.`, unsent ? { unsent: e } : { lost: true });
    }
    if (!res.ok) throw httpError(res.status, data, res.headers, worker);
    if (raw) return data;
    try { return JSON.parse(data); } catch { throw fail('transient', `The Cloudflare Worker ${worker} sent an unreadable answer.\nNext step: run the command again.`, { lost: true }); }
  };

  // Long polls and creates skip the limiter: held for up to minutes, they would stall every other call.
  const call = (method, path, opts) => limiter.run(() => attempt(method, path, opts));

  // Only for requests the Worker makes safe to repeat. Waits 1, 2, 4, 8, then 15 s, or what Retry-After asks (at most 30 s).
  const repeat = async (fn, tries, when = (e) => e.lost || e.unsent || ['transient', 'rate_limited'].includes(e.code)) => {
    for (let n = 1; ; n++) {
      try { return await fn(); } catch (e) {
        if (n >= tries || !when(e)) throw e;
        await sleep(Math.max(Math.min(500 * 2 ** n, 15_000), Math.min((e.retryAfterSeconds ?? 0) * 1000, 30_000)));
      }
    }
  };

  const path = (id) => `/v1/sandboxes/${encodeURIComponent(id)}`;
  // Idempotent on the Worker, also for an id it has not seen yet: it then refuses a create still on its way.
  const destroy = (id) => repeat(async () => {
    const r = await call('DELETE', path(id));
    if (r?.deleted !== true) throw fail('transient', `Cloudflare did not confirm the deletion of ${id}; it may still bill.\nNext step: cloudycloud ls`);
  }, 3);

  const sandbox = (id, deleteAt) => {
    const stopped = (e) => (e.gone ? fail('not_found', `The Cloudflare sandbox ${id} stopped. Its files are lost.\nNext step: cloud_agent_recover with this agent_id, to continue from the last pushed commit.`) : e);
    const fileUrl = (p) => `${path(id)}/files?path=${encodeURIComponent(String(p))}`;
    const files = {
      async write(p, data) {
        const bytes = Buffer.from(data);
        if (bytes.length > MAX_UPLOAD) throw fail('invalid_request', `The file is ${bytes.length} bytes, and a Cloudflare sandbox takes at most ${MAX_UPLOAD}.\nNext step: push the branch to GitHub first, then start the agent again.`);
        // The time limit grows with the size, so 90 MiB still arrives over a 100 kB/s uplink.
        await repeat(() => call('PUT', fileUrl(p), { bytes, timeoutMs: 120_000 + Math.ceil(bytes.length / 100) }), 2).catch((e) => { throw stopped(e); });
        return true;
      },
      async read(p) {
        return repeat(() => call('GET', fileUrl(p), { raw: true }), 2).catch((e) => { throw stopped(e); });
      },
    };
    const run = async (cmd, { cwd, timeoutMs, signal, onStdout, onStderr } = {}) => {
      if (signal?.aborted) throw abortError();
      const secs = timeoutMs > 0 && Number.isFinite(timeoutMs) ? Math.ceil(timeoutMs / 1000) : 0;
      const commandId = randomBytes(8).toString('hex');
      const url = `${path(id)}/commands`;
      const out = { offset: 0, text: '', utf8: new TextDecoder(), emit: onStdout };
      const err = { offset: 0, text: '', utf8: new TextDecoder(), emit: onStderr };
      const take = (s, b64, next, flush) => {
        const text = s.utf8.decode(Buffer.from(b64 ?? '', 'base64'), { stream: !flush });
        s.offset = next;
        s.text += text;
        if (text) try { s.emit?.(text); } catch { /* a bad callback must not kill the call */ }
      };
      const kill = () => repeat(() => call('DELETE', `${url}/${commandId}`, { timeoutMs: 15_000 }), 2).catch(() => {}); // best effort: the deadline still applies
      const t0 = now();
      // The Worker ends commands itself. This ends the wait when it never reports an exit (its launcher was killed, or the disk is full).
      const lateAt = secs ? t0 + secs * 1000 + 60_000 : (deleteAt || Infinity) + 60_000;
      let exitCode;
      try {
        // The same commandId starts at most one process, so a lost start answer is safe to send again.
        await repeat(() => call('POST', url, { json: { commandId, cmd: String(cmd), cwd: cwd || HOME, timeoutMs: secs * 1000 }, signal }), 3);
        for (;;) {
          const r = await repeat(async () => {
            const d = await attempt('GET', `${url}/${commandId}?out=${out.offset}&err=${err.offset}&waitMs=25000`, { signal, timeoutMs: 60_000 });
            // Offsets that disagree with the bytes would lose or repeat output; "more" without bytes would loop forever.
            const size = (b64) => Buffer.from(b64 ?? '', 'base64').length;
            if (d?.outNext !== out.offset + size(d?.out) || d.errNext !== err.offset + size(d.err) || (d.more && !d.out && !d.err)) throw fail('transient', 'Cloudflare sent an unreadable command answer.\nNext step: run the command again.', { lost: true });
            return d;
          }, 8); // about a minute of lost network
          const done = Number.isInteger(r.exitCode) && !r.more;
          take(out, r.out, r.outNext, done);
          take(err, r.err, r.errNext, done);
          if (done) { exitCode = r.exitCode; break; }
          if (signal?.aborted) throw abortError();
          if (r.exitCode == null && now() > lateAt) throw secs ? fail('timeout', `timed out after ${secs} s`, { exitCode: 124 }) : fail('transient', `The command on ${id} was still open after the sandbox's deadline.\nNext step: cloudycloud ls`);
        }
      } catch (e) {
        if (e?.name === 'AbortError' || signal?.aborted) { await kill(); throw abortError(); }
        if (!e.gone) await kill(); // it may be running and nobody will read it
        throw Object.assign(stopped(e), { stdout: scrub(out.text), stderr: scrub(err.text) });
      }
      const stdout = out.text, stderr = err.text;
      // coreutils timeout exits 124, or 137 when the command ignored the first signal and was killed.
      if (secs && (exitCode === 124 || (exitCode === 137 && now() - t0 >= secs * 1000))) throw fail('timeout', `timed out after ${secs} s`, { stdout: scrub(stdout), stderr: scrub(stderr), exitCode: 124 });
      if (exitCode !== 0) throw Object.assign(new Error(scrub(stderr.trim()).slice(-300) || `exit ${exitCode}`), { stdout: scrub(stdout), stderr: scrub(stderr), exitCode });
      return { stdout, stderr, exitCode };
    };
    return { id, home: HOME, deleteAt, files, commands: { run }, kill: () => api.delete(id), loadName: async () => id };
  };

  const ownRecord = async (id) => {
    config();
    if (!ID_RE.test(String(id))) throw fail('not_found', `No cloudy-cloud Cloudflare sandbox ${String(id).slice(0, 60)}\nNext step: cloudycloud ls`);
    const d = await repeat(() => call('GET', path(id)), 3);
    if (!ours(d?.labels, id)) throw fail('not_found', `No cloudy-cloud Cloudflare sandbox ${id} owned by this installation\nNext step: cloudycloud ls`, { foreign: true });
    return d;
  };

  // A refusal made before any request: credentialRefusal lets the core skip to the next provider.
  const refuse = (what, next) => fail('no_key', `${what} Next step: ${next}`, { credentialRefusal: true, local: true, short: what, next });
  const missingKey = (n) => refuse(`Cloudflare has no value for ${n}.`, `add ${n}=<value> to ~/.config/cloudy-cloud/env, then call cloud_agent again.`);

  // secretRules() output with the values filled in. It holds real credentials: it goes into the create request
  // and nowhere else. Errors name the host and header, never the value.
  const filled = (rules) => {
    const out = new Map();
    for (const { host, header, value, basicUser } of rules) {
      let v = value.replace(REF, (_, n) => { if (!env[n]) throw missingKey(n); sensitive.add(env[n]); return env[n]; });
      if (basicUser) v = `Basic ${Buffer.from(`${basicUser}:${v}`).toString('base64')}`;
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(header) || !/^[\x20-\x7e]+$/.test(v))
        throw refuse(`The ${header} header for ${host} is not a valid HTTP header.`, `correct the value of ${[...value.matchAll(REF)].map((m) => m[1]).join(', ')} in ~/.config/cloudy-cloud/env, or run the job on another provider.`);
      sensitive.add(v);
      const slot = `${host} ${header.toLowerCase()}`;
      if (out.has(slot) && out.get(slot).value !== v) throw refuse(`Two credentials need the ${header} header on ${host}, and the Cloudflare Worker sends one value per header.`, 'remove one of them (cloudycloud mcp ls shows the MCP servers, cloudycloud mcp rm NAME removes one), or run the job on another provider.');
      out.set(slot, { host, header, value: v });
    }
    return [...out.values()];
  };

  const unsupported = (what) => new Error(`${what} is not supported on cloudflare.\nNext step: use a provider that has it (cloudycloud providers).`);
  const noDisplay = () => fail('display_unsupported', 'Cloudflare sandboxes have no desktop display.\nNext step: use a provider with desktops (cloudycloud providers).');

  const api = {
    name: 'cloudflare',
    keyName: KEY_NAME,
    caps: {
      hasServerTTL: true, hasProxySecrets: true, localSecrets: true, hasSudo: true, hasEgressPolicy: true,
      hasSizes: false, hasSnapshots: false, hasPortForward: false, hasPublish: false, hasShell: false, hasDisplay: false, hasMetrics: false,
      // startsPerMin and maxConcurrentCalls are our choice: Cloudflare publishes no start rate.
      maxForegroundMs: Infinity, maxTtlSeconds: MAX_TTL_SECONDS, startsPerMin: 30, maxConcurrentCalls: 8, uploadMaxBytes: MAX_UPLOAD, machineKinds: ['linux'],
    },

    // Which header on which exact host carries each secret. The list holds names (`${NAME}`), never values.
    // Throws a credentialRefusal when a key cannot stay out of the sandbox. Same hosts as E2B's proxy mode.
    secretRules({ secrets = [], profile, mcp } = {}) {
      if (profile?.auth === 'chatgpt') throw refuse(`Profile ${profile.name} copies a ChatGPT login file into the sandbox, and Cloudflare sandboxes hold no keys.`, 'use the codex profile with OPENAI_API_KEY, or run the job on another provider.');
      if (mcp?.literal?.length) throw refuse(`MCP server ${mcp.literal[0]} carries a real token into the sandbox, and Cloudflare sandboxes hold no keys.`, `remove it with cloudycloud mcp rm ${mcp.literal[0]}, or run the job on another provider.`);
      for (const n of ['GH_TOKEN', ...secrets]) if (!env[n]) throw missingKey(n);
      const rules = [
        { host: 'github.com', header: 'Authorization', value: '${GH_TOKEN}', basicUser: 'x-access-token' }, // git over HTTPS
        { host: 'api.github.com', header: 'Authorization', value: 'Bearer ${GH_TOKEN}' }, // gh
      ];
      const add = (url, header, value, what) => {
        const u = URL.canParse(url) ? new URL(url) : undefined;
        if (u?.protocol !== 'https:' || u.port || u.hostname.includes('*') || !egressOk(u.hostname))
          throw refuse(`${what} is not at an https DNS name on port 443, so the Cloudflare Worker cannot add its key.`, 'give it an https address on port 443, or run the job on another provider.');
        rules.push({ host: u.hostname, header, value });
      };
      const covered = new Set(['GH_TOKEN']);
      for (const n of secrets) {
        if (profile?.keyName === n) add(profile.baseUrl, 'Authorization', `Bearer \${${n}}`, `Profile ${profile.name}`);
        else if (n === 'ANTHROPIC_API_KEY') add('https://api.anthropic.com', 'x-api-key', '${ANTHROPIC_API_KEY}');
        else if (CLAUDE_TOKENS.includes(n)) add('https://api.anthropic.com', 'Authorization', `Bearer \${${n}}`);
        else continue;
        covered.add(n);
      }
      for (const [server, e] of Object.entries(mcp?.servers ?? {})) {
        const refs = (v) => [...JSON.stringify(v ?? '').matchAll(REF)].map((m) => m[1]);
        const inHeaders = ['http', 'sse'].includes(e.type) ? Object.entries(e.headers ?? {}).filter(([, v]) => refs(v).length) : [];
        if (refs(e).length !== inHeaders.reduce((n, [, v]) => n + refs(v).length, 0))
          throw refuse(`MCP server ${server} needs its token in the sandbox (outside a request header), and Cloudflare sandboxes hold no keys.`, `remove it with cloudycloud mcp rm ${server}, or run the job on another provider.`);
        for (const [header, value] of inHeaders) { add(e.url, header, value, `MCP server ${server}`); refs(value).forEach((n) => covered.add(n)); }
      }
      const unknown = secrets.find((n) => !covered.has(n));
      if (unknown) throw refuse(`No host is known for the secret ${unknown}, so the Cloudflare Worker cannot add it.`, 'run the job on another provider.');
      filled(rules); // checks the values now, before any create
      return rules;
    },

    async create({ envs = {}, labels = {}, name, ttlSeconds, secrets = [], image: _ignored, role = labels.role, kind, egress, signal, includeGithubToken = true, inject }) {
      if (kind && kind.name !== 'linux') throw fail('machine_kind_unsupported', `cloudflare runs only linux sandboxes, not ${kind.name}. Use machine "linux".`);
      if (role === 'coordinator') throw new Error(api.text.coordinatorRefusal);
      const { worker } = config();
      signal?.throwIfAborted?.();

      const rules = includeGithubToken || secrets.length ? filled(inject?.rules ?? api.secretRules({ secrets })) : [];
      // `sensitive` has the values the rules carry, whatever their names; env may have gained keys since this provider was made.
      const real = [...sensitive, ...Object.entries(env).filter(([k]) => SECRETISH.test(k)).map(([, v]) => v)].filter((v) => typeof v === 'string' && v.length >= 8);
      const leaky = Object.keys(envs).find((k) => real.some((v) => String(envs[k]).includes(v)));
      if (leaky) throw refuse(`${leaky} would put a real key into the Cloudflare sandbox, which holds no keys.`, 'run the job on another provider.');

      let allow = null;
      if (egress?.allow?.length) {
        const bad = egress.allow.find((h) => !egressOk(h));
        if (bad) throw fail('invalid_request', `"${bad}" is not a host name.\nNext step: correct CLOUDY_CLOUD_EGRESS_ALLOW in ~/.config/cloudy-cloud/env.`);
        allow = [...new Set([...egress.allow, ...PROVISION_HOSTS])];
      }
      const hosts = new Set([...(allow ?? []), ...rules.map((r) => r.host)]).size;
      if (hosts > MAX_HOSTS) throw fail('invalid_request', `This job names ${hosts} hosts (allow list, setup and keys), and a Cloudflare sandbox takes ${MAX_HOSTS}.\nNext step: shorten CLOUDY_CLOUD_EGRESS_ALLOW or remove an MCP server (cloudycloud mcp rm NAME).`);
      const intercepted = Boolean(allow || rules.length);

      const vars = { ...(intercepted && CA_ENV), ...envs, HOME, IS_SANDBOX: '1' }; // exec inherits only PATH
      for (const n of [...new Set([...(includeGithubToken ? ['GH_TOKEN'] : []), ...secrets])]) vars[n] = placeholder(n);
      for (const n of Object.keys(vars)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) throw new Error(`invalid environment variable name "${n}"`);

      const install = installId(env);
      const id = `cc-${install.slice(0, 8)}-${randomBytes(8).toString('hex')}`;
      const ttl = Math.min(Math.max(1, ttlSeconds || MAX_TTL_SECONDS), MAX_TTL_SECONDS);
      const t0 = now();
      const all = { ...labels, purpose: 'cloudy-cloud', install, ...(role && { role }), ...(name && !labels.name && { name }), startedAt: new Date(t0).toISOString(), deleteAt: new Date(t0 + ttl * 1000).toISOString() };
      for (const [k, v] of Object.entries(all)) if (!/^[A-Za-z0-9_.-]+$/.test(k) || /[\r\n]/.test(v)) throw new Error(`invalid label "${k}"`);

      // Asked first: a missing, old or locked Worker must not receive the keys, and nothing can exist yet.
      let health;
      try { health = await repeat(() => call('GET', '/health', { signal, timeoutMs: 30_000 }), 3); } catch (e) {
        throw e.unsent ? fail('provider_unreachable', e.message, { cause: e.unsent }) : e;
      }
      if (health?.protocol !== PROTOCOL) throw fail('no_key', `The Cloudflare Worker ${worker} speaks another protocol than this cloudycloud. Nothing was started.\n${ADD}`);

      let record;
      let sent = false, lost = false;
      try {
        record = await repeat(async () => {
          try {
            const r = await attempt('POST', '/v1/sandboxes', { json: { id, labels: all, envs: vars, ttlSeconds: ttl, instance: INSTANCE, egress: allow, rules }, signal });
            sent = true;
            if (r?.id !== id) throw fail('transient', 'Cloudflare answered the create without the sandbox.\nNext step: run the command again.', { lost: true });
            if (r.status !== 'running') throw fail('transient', `Cloudflare started the sandbox ${id}, but it is ${r.status}, not running.\nNext step: run the command again.`);
            return r;
          } catch (e) {
            sent ||= !e.unsent;
            lost ||= Boolean(e.lost) || e.name === 'AbortError';
            throw e;
          }
        }, 3, (e) => e.lost || e.unsent);
      } catch (e) {
        if (!sent) throw fail('provider_unreachable', e.message, { cause: e.unsent });
        // These answers mean the Worker started nothing, unless an earlier attempt's answer was lost.
        if (!lost && ['no_key', 'invalid_request', 'rate_limited'].includes(e.code)) throw e;
        try { await destroy(id); } catch { throw cleanupUnconfirmed(id); }
        throw e;
      }

      createdIds.add(id);
      try {
        signal?.throwIfAborted?.();
        const sb = sandbox(id, Date.parse(record.deleteAt) || t0 + ttl * 1000);
        await sb.commands.run(setupScript(intercepted), { timeoutMs: 600_000, signal }).catch((e) => {
          if (e.name !== 'AbortError') e.code ??= 'provision_failed';
          throw e;
        });
        return sb;
      } catch (e) {
        try { await destroy(id); } catch { throw cleanupUnconfirmed(id); }
        throw e;
      }
    },

    async connect(id) {
      const d = await ownRecord(id);
      const deleteAt = Date.parse(d.deleteAt ?? '') || 0;
      if (deleteAt && deleteAt <= now()) { await destroy(id); throw fail('not_found', `the Cloudflare sandbox ${id} passed its deleteAt and was removed\nNext step: cloudycloud ls`); }
      if (d.status !== 'running') throw fail('not_found', `the Cloudflare sandbox ${id} is ${d.status}, not running\nNext step: cloudycloud ls`);
      return sandbox(id, deleteAt);
    },

    async list(labels = {}) {
      const filter = { purpose: 'cloudy-cloud', install: installId(env), ...labels };
      const query = Object.entries(filter).map(([k, v]) => `label=${encodeURIComponent(`${k}:${v}`)}`).join('&');
      const data = await repeat(() => call('GET', `/v1/sandboxes?${query}`), 3);
      // An answer without the list is a failure, never "nothing running".
      if (!Array.isArray(data?.sandboxes)) throw fail('transient', 'Cloudflare sent an unreadable sandbox list; a sandbox there may still bill.\nNext step: cloudycloud ls');
      return data.sandboxes
        .filter((m) => ours(m.labels, m.id) && Object.entries(labels).every(([k, v]) => m.labels[k] === v))
        .map((m) => ({ id: m.id, name: m.labels.name ?? m.id, labels: m.labels, state: m.status, status: ['starting', 'running', 'failed'].includes(m.status) ? m.status : 'stopped', startedAt: Date.parse(m.startedAt) || 0, deleteAt: m.deleteAt }));
    },

    async delete(id) {
      try { await ownRecord(id); } catch (e) {
        // "gone" means the container stopped, not that its record and deadline are cleaned up. Callers read not_found as deleted.
        if (e.gone) throw fail('transient', `Cloudflare did not confirm the deletion of ${id}; it may still bill.\nNext step: cloudycloud ls`);
        if (e.code === 'not_found' && !e.foreign) return;
        throw e;
      }
      await destroy(id);
    },

    async snapshot() { throw unsupported('A snapshot'); },
    async getSnapshot() { throw unsupported('A snapshot'); },
    async forwardPort() { throw unsupported('cloudycloud open'); },
    async publishPort() { throw unsupported('Sharing a port'); },
    async unpublishPort() { throw unsupported('Sharing a port'); },
    shellArgv() { throw unsupported('cloudycloud shell'); },
    async displayLink() { throw noDisplay(); },
    async revokeDisplayLinks() { throw noDisplay(); },
    async screenshot() { throw noDisplay(); },
    async metrics() { throw fail('metrics_unsupported', 'cloudflare reports no sandbox metrics.\nNext step: open the Worker in the Cloudflare dashboard.'); },
    async plan() { return null; },
    localMachineName: () => '',

    text: {
      ssh: (machine) => `no shell on Cloudflare sandboxes (${machine})`,
      listMachines: 'cloudycloud ls',
      noKeyFix: `Cloudflare is not set up (${URL_NAME} and ${KEY_NAME}).\n${ADD}`,
      apiFix: `Check that the Cloudflare Worker answers: cloudycloud providers test cloudflare\n${ADD} redeploys it.`,
      githubTokenHelp: 'Your Cloudflare Worker adds GH_TOKEN to requests to github.com and api.github.com; the sandbox holds a placeholder.\nAdd GH_TOKEN=<a token with write access> to ~/.config/cloudy-cloud/env.',
      missingKey: (n) => missingKey(n).message,
      hostLabel: 'a Cloudflare sandbox',
      coordinatorRefusal: 'Coordinators are not supported on the cloudflare provider. Next step: start workers from your own session with cloud_agent.',
    },
  };
  return api;
}
