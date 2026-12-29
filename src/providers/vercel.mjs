// Vercel Sandbox provider (EXPERIMENTAL: not yet run against a real account), over the REST API with plain fetch.
// Bring-your-own-key: VERCEL_SANDBOX_API_KEY, VERCEL_SANDBOX_PROJECT_ID and, for a team or account token,
// VERCEL_SANDBOX_TEAM_ID. API: https://openapi.vercel.sh, docs: https://vercel.com/docs/sandbox
//
// What the adapter guarantees:
// - The sandbox name is the id and is chosen before the create, so a lost create answer is found with one get.
// - Ownership: tag cc = this installation's id plus purpose=cloudy-cloud, always read back from Vercel.
//   Nothing else is listed, connected, published or deleted.
// - Deadline: the create sets Vercel's own timeout and persistent: false, so Vercel ends the machine and keeps no disk.
// - Keys never go on the machine. It holds placeholders; Vercel's firewall sets the real header on HTTPS requests
//   to each key's host. The values are in the create body and nowhere else.
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createLimiter, neverReached } from '../limits.mjs';
import { installId } from '../config.mjs';
import { egressOk } from './microsandbox.mjs';
import { CLAUDE_TOKENS } from '../errors.mjs';

const KEY_NAME = 'VERCEL_SANDBOX_API_KEY';
const PROJECT = 'VERCEL_SANDBOX_PROJECT_ID';
const TEAM = 'VERCEL_SANDBOX_TEAM_ID';
const API = 'https://api.vercel.com'; // fixed: a configurable base could send the token and the keys elsewhere
const IMAGE = 'vcr.vercel.com/vercel/sandbox/universal:latest'; // git, gh, node and claude
const MAX_TTL_SECONDS = 86400;
const HOBBY_TTL_SECONDS = 2700;
const MAX_COMMAND_MS = 18_000_000;
const CALL_MS = 60_000;
const SLOW_MS = 300_000; // one exit-code long poll, or one upload
const READY_MS = 60_000;
const MAX_PAGES = 1000;
const LABEL_TAGS = 4; // Vercel allows five tags of 256 characters; `cc` is one
const REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const SECRETISH = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const FINAL = ['not_found', 'no_key', 'invalid_request', 'quota_exceeded', 'concurrency_limit', 'timeout'];
const placeholder = (name) => `cloudy-cloud-placeholder-${name}`;
const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const unsupported = (code, what) => fail(code, `Vercel sandboxes have no ${what}. Next step: run the job on another provider.`);

// A gzipped tar holding one file: the only upload format the API takes. A path over ustar's 100 bytes goes in a pax record.
function archive(name, data) {
  const entry = (entryName, type, body) => {
    const h = Buffer.alloc(512);
    h.write(entryName, 0, 100);
    h.write('0000644\x000000000\x000000000\x00', 100);
    h.write(`${body.length.toString(8).padStart(11, '0')}\x00`, 124);
    h.write('00000000000\x00        ', 136); // mtime, then the checksum field as spaces
    h.write(type, 156);
    h.write('ustar\x0000', 257);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\x00`, 148);
    return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  };
  const parts = [];
  if (Buffer.byteLength(name) > 100) {
    const rest = ` path=${name}\n`;
    let n = Buffer.byteLength(rest);
    while (n !== Buffer.byteLength(rest) + String(n).length) n = Buffer.byteLength(rest) + String(n).length;
    parts.push(entry('pax', 'x', Buffer.from(`${n}${rest}`)));
  }
  return gzipSync(Buffer.concat([...parts, entry(name, '0', data), Buffer.alloc(1024)]));
}

// Five tags cannot hold the core's labels one each, so they are packed as k=v;k=v into l0..l3.
function pack(labels) {
  const join = (entries) => entries.map(([k, v]) => {
    if (/[;=]/.test(k) || String(v).includes(';')) throw new Error(`invalid label "${k}"`);
    return `${k}=${v}`;
  }).join(';');
  const entries = Object.entries(labels).filter(([, v]) => v !== undefined && v !== '');
  let text = join(entries);
  if (text.length > LABEL_TAGS * 256) text = join(entries.filter(([k]) => k !== 'description'));
  if (text.length > LABEL_TAGS * 256) throw new Error('The labels of this sandbox do not fit in Vercel\'s tags.');
  return Object.fromEntries((text.match(/.{1,256}/g) ?? []).map((part, i) => [`l${i}`, part]));
}
const unpack = (tags = {}) => Object.fromEntries(Array.from({ length: LABEL_TAGS }, (_, i) => tags[`l${i}`] ?? '').join('')
  .split(';').filter(Boolean).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));

export function createProvider(env = process.env, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const limiter = deps.limiter ?? createLimiter(8);
  const quietMs = deps.quietMs ?? 15_000; // how long a log may stay silent after its command ended
  const homes = new Map(); // sandbox name -> the project this process created or saw it in
  const sensitive = new Set(Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && v).map(([, v]) => v));
  const scrub = (s) => [...sensitive].reduce((t, v) => (typeof v === 'string' && v.length >= 8 ? t.split(v).join('<redacted>') : t), String(s))
    .replace(/vcp_[A-Za-z0-9]+/g, '<redacted>');

  // A sleep that a cancel ends.
  const pause = async (ms, signal) => {
    if (signal?.aborted) throw aborted();
    if (!signal) return sleep(ms);
    let stop;
    try { await Promise.race([sleep(ms), new Promise((_, no) => { stop = () => no(aborted()); signal.addEventListener('abort', stop, { once: true }); })]); }
    finally { signal.removeEventListener('abort', stop); }
  };

  const token = () => {
    if (!env[KEY_NAME]) throw fail('no_key', api.text.noKeyFix, { local: true });
    sensitive.add(env[KEY_NAME]);
    return env[KEY_NAME];
  };
  const project = () => {
    token();
    if (!env[PROJECT]) throw fail('no_key', `No Vercel project is saved (${PROJECT}).\nNext step: run cloudycloud providers add vercel`, { local: true });
    return env[PROJECT];
  };
  const homeOf = (id) => homes.get(id) ?? project();
  const ours = (tags) => tags?.cc === installId(env) && unpack(tags).purpose === 'cloudy-cloud';

  const httpError = (status, body, retryAfter) => {
    const e = body?.error ?? {};
    // Scrubbed whole, then cut: cutting first could leave part of a token.
    const msg = scrub(e.message ?? '').replaceAll('\n', ' ').slice(0, 200) || `HTTP ${status}`;
    const make = (code, text, extra) => fail(code, text, { status, ...extra });
    if (status === 401 || (status === 403 && (e.invalidToken || e.missingToken)))
      return make('no_key', `Vercel refused the token (HTTP ${status}).\nNext step: create a token at https://vercel.com/account/tokens, then run cloudycloud providers add vercel`);
    if (status === 403)
      return make('no_key', `The token cannot use Vercel project ${env[PROJECT]} (HTTP 403: ${msg}). Check ${PROJECT}; for a team or account token, also set ${TEAM}.\nNext step: cloudycloud providers add vercel`);
    if (status === 402)
      return make('quota_exceeded', `Vercel did not start a sandbox (HTTP 402): the included usage is used up, the project is paused, or a payment method is missing. Nothing new was started.\nTell the user: check Usage and Billing for your team at https://vercel.com/dashboard\nNext step: cloudycloud providers test vercel`);
    if (status === 429) {
      if (/concurren/i.test(`${e.code} ${e.message}`)) return make('concurrency_limit', 'Vercel is running as many sandboxes as your plan allows. Nothing new was started.\nNext step: cloudycloud ls');
      return make('rate_limited', 'Vercel rate-limited the request.\nNext step: wait a minute, then run the command again.', Number(retryAfter) > 0 ? { retryAfterSeconds: Math.ceil(Number(retryAfter)) } : undefined);
    }
    if (status === 404 || status === 410 || (status === 422 && ['sandbox_stopping', 'sandbox_snapshotting'].includes(e.code)))
      return make('not_found', `Vercel: the sandbox or file is gone (${msg}).\nNext step: cloudycloud ls`);
    if (status === 400 || status === 422) return make('invalid_request', `Vercel refused the request: ${msg}\nNext step: cloudycloud providers test vercel`);
    return make('transient', `Vercel failed: ${msg}\nNext step: run the command again.`);
  };

  // One API call. A 429 did nothing, so it is sent once more; a read is also repeated after a lost or 5xx answer.
  // Nothing else is sent twice: a repeated POST could create a second sandbox or run a command again.
  // `detach`: a cancel stops the next attempt but not a request on its way, whose answer says what was made.
  const call = async (method, path, { query = {}, json, body, headers = {}, signal, timeoutMs = CALL_MS, read = method === 'GET', as = 'json', slot = true, detach = false } = {}) => {
    const auth = `Bearer ${token()}`;
    const url = new URL(path, API);
    for (const [k, v] of Object.entries({ ...query, ...(env[TEAM] && { teamId: env[TEAM] }) })) url.searchParams.set(k, v);
    for (let n = 0; ; n++) {
      if (signal?.aborted) throw aborted();
      let err;
      try {
        const signals = [!detach && signal, timeoutMs && AbortSignal.timeout(timeoutMs)].filter(Boolean);
        const send = () => fetchFn(url.href, {
          method, redirect: 'error',
          headers: { Authorization: auth, ...(json && { 'Content-Type': 'application/json' }), ...headers },
          ...(signals.length && { signal: AbortSignal.any(signals) }),
          ...((json || body) && { body: json ? JSON.stringify(json) : body }),
        });
        // Long polls take no limiter slot: eight running commands would otherwise block every other call.
        const res = await (slot ? limiter.run(send) : send());
        if (res.ok) {
          if (as === 'response') return res;
          if (as === 'bytes') return Buffer.from(await res.arrayBuffer());
          return JSON.parse(await res.text());
        }
        err = httpError(res.status, await res.json().catch(() => ({})), res.headers.get('retry-after'));
      } catch (e) {
        if (!detach && signal?.aborted) throw aborted();
        err = fail('transient', `Vercel could not be reached or its answer could not be read (${scrub(e?.message ?? e).replaceAll('\n', ' ')}).\nNext step: run the command again.`, neverReached(e) ? { unsent: e } : undefined);
      }
      if (n === 0 && err.code === 'rate_limited' && !(err.retryAfterSeconds > 20)) { await pause((err.retryAfterSeconds ?? 1) * 1000, signal); continue; }
      if (n === 0 && read && err.code === 'transient') continue;
      throw err;
    }
  };

  const named = (id) => {
    if (!NAME.test(String(id))) throw fail('not_found', `${scrub(id)} is not a Vercel sandbox name.\nNext step: cloudycloud ls`, { status: 404 });
    return `/v2/sandboxes/${id}`;
  };
  // One page of the project's sandboxes. A 404 here is about the project or team, never about a sandbox.
  const listPage = async (query, signal, projectId = project()) => {
    const data = await call('GET', '/v2/sandboxes', { query: { project: projectId, tags: `cc:${installId(env)}`, ...query }, signal }).catch((e) => {
      if (e.status !== 404) throw e;
      throw fail('no_key', `Vercel finds no project ${projectId} for this token (HTTP 404). Check ${PROJECT}; for a team or account token, also set ${TEAM}.\nNext step: cloudycloud providers add vercel`);
    });
    if (!Array.isArray(data?.sandboxes)) throw fail('transient', 'Vercel\'s list answer had no sandboxes.\nNext step: cloudycloud ls');
    return data;
  };
  // Ownership gate for every destructive or privileged call. `foreign` tells delete it exists but is not ours.
  const owned = async (id, signal) => {
    const projectId = homeOf(id);
    const got = await call('GET', named(id), { query: { projectId }, signal }).catch(async (e) => {
      // A wrong project or team also answers 404. The sandbox is gone only if the project itself can be read.
      if (e.status === 404) await listPage({ limit: '1' }, signal, projectId);
      throw e;
    });
    if (!got?.sandbox) throw fail('transient', 'Vercel\'s answer had no sandbox.\nNext step: run the command again.');
    if (!ours(got.sandbox.tags)) throw fail('not_found', `No cloudy-cloud Vercel sandbox ${id} owned by this installation.\nNext step: cloudycloud ls`, { foreign: true });
    homes.set(id, projectId);
    return got;
  };

  // ---- commands and files run against the session, the running machine behind a sandbox ----
  const handle = (id, session) => {
    const base = `/v2/sandboxes/sessions/${encodeURIComponent(session.id)}`;
    const home = session.cwd || '/vercel';

    const run = async (cmd, { cwd, timeoutMs, signal, onStdout, onStderr } = {}) => {
      if (signal?.aborted) throw aborted();
      const secs = timeoutMs > 0 ? Math.min(Math.ceil(timeoutMs / 1000), MAX_COMMAND_MS / 1000 - 10) : 0; // Vercel's own limit comes 10 s later
      const started = now();
      let command;
      try {
        // Always under `timeout` (0 means none): it passes a cancel signal on to the whole process group.
        // No abort signal here: without the command id in the answer there is nothing to stop.
        ({ command } = await call('POST', `${base}/cmd`, { json: { command: 'timeout', args: ['-k', '5', String(secs), 'bash', '-c', cmd], cwd: cwd || home, ...(secs && { timeout: (secs + 10) * 1000 }) } }));
        if (!command?.id) throw fail('transient', 'Vercel returned no command id.');
      } catch (e) {
        if (e.code !== 'transient') throw e;
        throw fail('transient', `Vercel: the command could not be started. It may have run. ${e.message}`);
      }
      const at = `${base}/cmd/${encodeURIComponent(command.id)}`;
      const out = { stdout: '', stderr: '' };
      const output = () => ({ stdout: scrub(out.stdout), stderr: scrub(out.stderr) });
      const emit = { stdout: onStdout, stderr: onStderr };

      // One read of the log. It replays from the start, so what was already delivered is skipped by length.
      // No time limit: Vercel closes a connection that is silent for 340 s, and it is simply read again.
      const readLog = async (until, heard) => {
        const skip = { stdout: out.stdout.length, stderr: out.stderr.length };
        const res = await call('GET', `${at}/logs`, { signal: until, timeoutMs: 0, read: false, as: 'response', slot: false });
        const line = (text) => {
          if (!text.trim()) return;
          const { stream, data } = JSON.parse(text); // a half line throws, and the log is read again
          // A closed stream does not prove that the sandbox is gone. The next request says so, with a 404 or 410.
          if (stream === 'error') throw fail('transient', `Vercel closed the log stream (${scrub(data?.code ?? 'unknown')}).`);
          if (!(stream in skip)) return;
          const fresh = data.slice(skip[stream]);
          skip[stream] = Math.max(0, skip[stream] - data.length);
          if (!fresh) return;
          out[stream] += fresh;
          try { emit[stream]?.(fresh); } catch { /* a bad callback must not kill the call */ }
        };
        const utf8 = new TextDecoder();
        let buffered = '';
        for await (const chunk of res.body) {
          heard();
          const lines = (buffered + utf8.decode(chunk, { stream: true })).split('\n');
          buffered = lines.pop();
          lines.forEach(line);
        }
        line(buffered);
      };
      // Reads are repeated until five in a row fail quickly.
      const persist = async (fn, until = signal) => {
        for (let quick = 0; ;) {
          const t = now();
          try { return await fn(); } catch (e) {
            if (until?.aborted) throw aborted();
            quick = now() - t < 30_000 ? quick + 1 : 0;
            if (FINAL.includes(e.code) || quick >= 5) throw fail(typeof e.code === 'string' ? e.code : 'transient', scrub(e.message));
            await pause(Math.max(quick * 5, e.retryAfterSeconds ?? 0) * 1000, until);
          }
        }
      };
      // Follows the log to its end. A background process can hold the log open after the command ended:
      // from then on, a log that is silent for quietMs counts as read.
      const halt = new AbortController();
      let over = false;
      const follow = async () => {
        const stop = new AbortController();
        const until = AbortSignal.any([signal, halt.signal, stop.signal].filter(Boolean));
        let reading = false, silent = false;
        const timer = setInterval(() => { if (over && reading && silent) stop.abort(); silent = over; }, quietMs);
        try {
          await persist(async () => {
            reading = true; silent = false;
            try { await readLog(until, () => { silent = false; }); } finally { reading = false; }
          }, until);
        } catch (e) { if (!stop.signal.aborted) throw e; } finally { clearInterval(timer); }
      };
      let exitCode, logEnd;
      try {
        const live = follow().then(() => { logEnd = now(); }, () => {}); // a log that cannot be read is tried again below
        const limit = secs ? started + (secs + 60) * 1000 : Infinity;
        try {
          exitCode = await persist(async () => {
            const left = limit - now();
            if (left <= 0) throw fail('timeout', `timed out after ${secs} s; Vercel did not report the end of the command`);
            const got = await call('GET', at, { query: { wait: 'true' }, signal, timeoutMs: Math.min(SLOW_MS, left), read: false, slot: false });
            if (typeof got?.command?.exitCode !== 'number') throw fail('transient', 'Vercel returned no exit code.');
            return got.command.exitCode;
          });
        } catch (e) {
          if (signal?.aborted) throw e;
          over = true;
          await live; // what the log still holds belongs in the error
          throw fail(e.code, e.code === 'timeout' ? e.message : `The command's result could not be read; it may still be running. ${e.message}`, output());
        }
        over = true;
        const ended = now();
        await live;
        // The log could not be read, or it ended well before the command did: read what is missing.
        if (logEnd === undefined || ended - logEnd > 2000) {
          await follow().catch((e) => { throw signal?.aborted ? e : fail(e.code, `The command ended with exit code ${exitCode}, but not all of its output could be read. ${e.message}`, output()); });
        }
        if (signal?.aborted) throw aborted();
      } catch (e) {
        // SIGTERM, not SIGKILL: `timeout` forwards it to the children and kills them 5 s later.
        if (signal?.aborted) { await call('POST', `${at}/kill`, { json: { signal: 15 }, read: true }).catch(() => {}); throw aborted(); }
        throw e;
      } finally { halt.abort(); }
      if (secs && (exitCode === 124 || (exitCode === 137 && now() - started >= secs * 1000))) throw fail('timeout', `timed out after ${secs} s`, { ...output(), exitCode });
      if (exitCode !== 0) throw Object.assign(new Error(scrub(out.stderr.trim()).slice(-300) || `exit ${exitCode}`), { ...output(), exitCode });
      return { ...out, exitCode };
    };

    const files = {
      async write(path, data) {
        const body = archive(String(path).replace(/^\/+/, ''), Buffer.from(data));
        // Writing the same bytes again is harmless, so this POST may be repeated.
        await call('POST', `${base}/fs/write`, { body, headers: { 'Content-Type': 'application/gzip', 'x-cwd': '/' }, timeoutMs: SLOW_MS, read: true });
        return true;
      },
      read: (path) => call('POST', `${base}/fs/read`, { json: { path: String(path) }, as: 'bytes', read: true, timeoutMs: SLOW_MS }),
    };
    // createdAt is before the start, so this is never later than Vercel's own deadline.
    return { id, name: id, home, deleteAt: session.createdAt + session.timeout, files, commands: { run }, kill: () => api.delete(id), loadName: async () => id };
  };

  const ready = async (id, session, signal) => {
    for (const until = now() + READY_MS; session.status === 'pending' && now() < until;) {
      await pause(1000, signal);
      ({ session } = await call('GET', `/v2/sandboxes/sessions/${encodeURIComponent(session.id)}`, { signal }));
    }
    if (signal?.aborted) throw aborted();
    // Still pending is not gone: only an ended session is reported as not_found.
    if (session.status !== 'running') throw fail(session.status === 'pending' ? 'transient' : 'not_found', `Vercel sandbox ${id} is not running (${scrub(session.status)}).\nNext step: cloudycloud ls`);
    return handle(id, session);
  };

  // Keys as header rules. Throws a credentialRefusal for whatever cannot stay off the machine.
  const refuse = (what, next) => fail('no_key', `${what} Next step: ${next}`, { credentialRefusal: true, local: true, short: what, next });
  const missingKey = (n) => refuse(`Vercel has no value for ${n}.`, `add ${n}=<value> to ~/.config/cloudy-cloud/env, then call cloud_agent again.`);
  const headerRules = (rules) => {
    const hosts = {};
    for (const { host, header, value, basicUser } of rules) {
      let v = value.replace(REF, (_, n) => { if (!env[n]) throw missingKey(n); return env[n]; });
      if (basicUser) v = `Basic ${Buffer.from(`${basicUser}:${v}`).toString('base64')}`;
      if (!/^[\x20-\x7e]+$/.test(v)) throw refuse(`The ${header} header for ${host} is not printable ASCII.`, `correct the value of ${[...value.matchAll(REF)].map((m) => m[1]).join(', ')} in ~/.config/cloudy-cloud/env.`);
      sensitive.add(v);
      const headers = (hosts[host] ??= {});
      const same = Object.keys(headers).find((k) => k.toLowerCase() === header.toLowerCase());
      if (same && headers[same] !== v) throw refuse(`Two credentials need the ${header} header on ${host}, and one rule covers every request to a host.`, 'remove one of them (cloudycloud mcp ls shows the MCP servers, cloudycloud mcp rm NAME removes one), or run the job on another provider.');
      headers[same ?? header] = v;
    }
    return hosts;
  };
  // Host is pinned on every rule, so a request cannot take the key to another site behind the same address.
  const networkPolicy = (hosts, allow) => {
    for (const h of allow) if (!egressOk(h)) throw new Error(`invalid egress host "${h}"`);
    if (!Object.keys(hosts).length) return allow.length ? { allow } : undefined;
    const rule = (host) => [{ transform: [{ headers: { ...Object.fromEntries(Object.entries(hosts[host]).filter(([k]) => k.toLowerCase() !== 'host')), Host: host } }] }];
    const listed = (h) => allow.some((a) => a === h || (a.startsWith('*.') && h.endsWith(a.slice(1))));
    // With an egress list the machine reaches only that list; a key host outside it gets no rule.
    const keyed = Object.keys(hosts).filter((h) => !allow.length || listed(h));
    return { allow: Object.fromEntries([...(allow.length ? allow : ['*']).map((h) => [h, []]), ...keyed.map((h) => [h, rule(h)])]) };
  };

  const api = {
    name: 'vercel',
    keyName: KEY_NAME,
    caps: {
      hasServerTTL: true, hasProxySecrets: true, localSecrets: true, hasConsentedSecrets: false, hasSudo: true, hasEgressPolicy: true,
      hasSizes: false, hasSnapshots: false, hasPortForward: false, hasPublish: true, hasShell: false, hasDisplay: false, hasMetrics: false,
      maxForegroundMs: MAX_COMMAND_MS, maxTtlSeconds: MAX_TTL_SECONDS,
      startsPerMin: 10, // the Hobby plan's 20 vCPU per minute at 2 vCPU each
      maxConcurrentCalls: 8, uploadMaxBytes: 50 * 1024 * 1024, machineKinds: ['linux'],
    },

    // Which header on which host carries each secret, by name (`${NAME}`), never by value.
    secretRules({ secrets = [], profile, mcp } = {}) {
      if (profile?.auth === 'chatgpt') throw refuse(`Profile ${profile.name} copies a ChatGPT login file onto the machine, and Vercel sandboxes get no real keys.`, 'use the codex profile with OPENAI_API_KEY, or run the job on another provider.');
      if (mcp?.literal?.length) throw refuse(`MCP server ${mcp.literal[0]} carries a real token onto the machine, and Vercel sandboxes get no real keys.`, `remove it with cloudycloud mcp rm ${mcp.literal[0]}, or run the job on another provider.`);
      for (const n of ['GH_TOKEN', ...secrets]) if (!env[n]) throw missingKey(n);
      const rules = [
        { host: 'github.com', header: 'Authorization', value: '${GH_TOKEN}', basicUser: 'x-access-token' }, // git over HTTPS
        { host: 'api.github.com', header: 'Authorization', value: 'Bearer ${GH_TOKEN}' }, // gh
      ];
      const add = (url, header, value, what) => {
        const u = URL.canParse(url) ? new URL(url) : undefined;
        if (u?.protocol !== 'https:' || u.port || u.hostname.includes('*') || !egressOk(u.hostname))
          throw refuse(`${what} is not at an https DNS name on port 443, so Vercel's firewall cannot add its key.`, 'give it an https address on port 443, or run the job on another provider.');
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
          throw refuse(`MCP server ${server} needs its token on the machine (outside a request header), and Vercel sandboxes get no real keys.`, `remove it with cloudycloud mcp rm ${server}, or run the job on another provider.`);
        for (const [header, value] of inHeaders) { add(e.url, header, value, `MCP server ${server}`); refs(value).forEach((n) => covered.add(n)); }
      }
      const unknown = secrets.find((n) => !covered.has(n));
      if (unknown) throw refuse(`No host is known for the secret ${unknown}, so Vercel's firewall cannot add it.`, 'run the job on another provider.');
      headerRules(rules); // checks the values now, before any create
      return rules;
    },

    async create({ envs = {}, labels = {}, name, ttlSeconds, secrets = [], image: _ignored, role = labels.role, kind, egress, signal, includeGithubToken = true, inject }) {
      if (kind && kind.name !== 'linux') throw fail('machine_kind_unsupported', `vercel runs only linux sandboxes, not ${kind.name}. Use machine "linux".`);
      if (role === 'coordinator') throw new Error(api.text.coordinatorRefusal);
      const projectId = project();
      const hosts = includeGithubToken || secrets.length ? headerRules(inject?.rules ?? api.secretRules({ secrets })) : {};
      const policy = networkPolicy(hosts, egress?.allow ?? []);
      const real = Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && v?.length >= 8).map(([, v]) => v);
      const leaky = Object.keys(envs).find((k) => real.some((v) => String(envs[k]).includes(v)));
      if (leaky) throw refuse(`${leaky} would put a real key on the Vercel machine.`, 'run the job on another provider.');
      const vars = { ...envs };
      for (const n of [...(includeGithubToken ? ['GH_TOKEN'] : []), ...secrets]) vars[n] = placeholder(n);
      for (const n of Object.keys(vars)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) throw new Error(`invalid environment variable name "${n}"`);
      for (const v of Object.values(envs)) sensitive.add(v);
      const tags = { cc: installId(env), ...pack({ ...labels, purpose: 'cloudy-cloud', ...(role && { role }), ...(name && !labels.name && { name }) }) };
      signal?.throwIfAborted?.();

      const id = `cc-${installId(env).slice(0, 8)}-${randomBytes(8).toString('hex')}`;
      homes.set(id, projectId);
      const post = (seconds) => call('POST', '/v3/sandboxes', {
        json: { projectId, name: id, image: IMAGE, timeout: seconds * 1000, persistent: false, ports: [], env: vars, tags, ...(policy && { networkPolicy: policy }) },
        signal, detach: true, timeoutMs: SLOW_MS,
      });
      // The create may have happened: the name is known, so delete works without its answer.
      const remove = async () => {
        try { await api.delete(id); } catch {
          throw fail('cleanup_unconfirmed', `Vercel did not confirm that sandbox ${id} was deleted. It can bill until its deadline; refusing to start another.\nNext step: cloudycloud machines stop ${id}`, { provider: 'vercel', machineId: id, allocated: true });
        }
      };

      const ttl = Math.min(Math.max(1, Math.ceil(ttlSeconds || MAX_TTL_SECONDS)), MAX_TTL_SECONDS);
      let got;
      try {
        try { got = await post(ttl); } catch (e) {
          if (e.code !== 'invalid_request' || ttl <= HOBBY_TTL_SECONDS) throw e;
          // A plan with a shorter limit (Hobby): once more at that limit, and report the first refusal if it was not that.
          got = await post(HOBBY_TTL_SECONDS).catch((again) => { throw again.code === 'invalid_request' ? e : again; });
        }
        if (!got?.session?.id) throw fail('transient', 'Vercel\'s create answer carried no session.\nNext step: cloudycloud ls');
      } catch (e) {
        if (e.name === 'AbortError') throw e; // cancelled before a request that could create anything
        const refused = e.unsent || e.code !== 'transient';
        if (refused && signal?.aborted) throw aborted();
        if (e.unsent) throw fail('provider_unreachable', e.message, { cause: e.unsent });
        if (refused) throw e;
        // The answer was lost: look for the name. The create itself is never repeated.
        got = undefined;
        for (let n = 0; n < 3 && !got; n++) {
          if (n) await sleep(5000);
          got = await owned(id).catch(() => undefined);
        }
        if (signal?.aborted) { await remove(); throw aborted(); }
        // The name goes with the error, so the caller can delete what may be running.
        if (!got?.session?.id) throw Object.assign(e, { provider: 'vercel', machineId: id, message: `${e.message.split('\nNext step:')[0]}\nVercel may have started the sandbox ${id}.\nNext step: cloudycloud machines stop vercel:${id}` });
      }
      try {
        return await ready(id, got.session, signal);
      } catch (e) {
        await remove();
        if (signal?.aborted) throw aborted();
        // `cleaned` lets the core start a replacement: nothing is left of this one.
        throw fail('machine_not_ready', `Vercel sandbox ${id} did not become ready and was deleted: ${e.message}\nNext step: cloudycloud providers test vercel`, { cleaned: true });
      }
    },

    async connect(id) {
      const got = await owned(id);
      if (!got.session?.id) throw fail('transient', 'Vercel\'s answer had no session.\nNext step: run the command again.');
      return ready(id, got.session);
    },

    async list(labels = {}) {
      const query = { limit: '50' };
      const projectId = project();
      const rows = [], seen = new Set();
      for (;;) {
        const data = await listPage(query, undefined, projectId);
        const page = data.sandboxes;
        for (const s of page) {
          // The server filter is a hint: ownership and every label asked for are checked here.
          const l = unpack(s.tags);
          if (!ours(s.tags)) continue;
          homes.set(s.name, projectId);
          if (s.status === 'stopped' || !Object.entries(labels).every(([k, v]) => l[k] === v)) continue;
          const status = { pending: 'starting', running: 'running', failed: 'failed', aborted: 'failed' }[s.status] ?? 'stopped';
          rows.push({
            id: s.name, name: l.name ?? s.name, labels: l, state: s.status, status, startedAt: s.createdAt ?? 0,
            ...(s.createdAt && s.timeout && { deleteAt: new Date(s.createdAt + s.timeout).toISOString() }),
          });
        }
        const next = data.pagination?.next;
        if (!next) return rows;
        // Only a missing cursor ends the list: a filtered page can be empty. Never return part of it as the whole.
        if (seen.has(next) || seen.size >= MAX_PAGES) throw fail('transient', 'Vercel\'s list of sandboxes did not end.\nNext step: cloudycloud ls');
        seen.add(next);
        query.cursor = String(next);
      }
    },

    async delete(id, { retries = 2, log } = {}) {
      for (let attempt = 0; ; attempt++) {
        try {
          await owned(id); // again on every attempt: a delete whose answer was lost shows up as gone
          await call('DELETE', named(id), { query: { projectId: homeOf(id) }, timeoutMs: SLOW_MS });
          return;
        } catch (e) {
          if (e.foreign) throw e;
          if (e.status === 404) {
            // A name this installation cannot have made, or a project this process knows: it is gone.
            if (homes.has(id) || !String(id).startsWith(`cc-${installId(env).slice(0, 8)}-`)) return;
            // Never seen here: the project setting may have changed since it was created.
            throw fail('cleanup_unconfirmed', `Vercel project ${env[PROJECT]} has no sandbox ${id}, but Cloudy Cloud cannot tell which project it was created in. If ${PROJECT} was changed, it may still bill in the old project; if not, it is already gone.\nNext step: check the sandboxes at https://vercel.com/dashboard, or set ${PROJECT} to the old project and run cloudycloud machines stop vercel:${id}`);
          }
          // 410 and 422 (stopping, snapshotting) say that it is ending, not that it is deleted.
          const err = e.code === 'not_found' ? fail('transient', `Vercel has not confirmed that ${id} is deleted. ${e.message}`) : e;
          if (attempt >= retries || !['transient', 'rate_limited'].includes(err.code)) throw err;
          log?.(`delete ${id} failed (${err.message}); retrying`);
          await sleep(Math.max(500 * (attempt + 1), Math.min(err.retryAfterSeconds ?? 0, 60) * 1000));
        }
      }
    },

    async publishPort(id, port) {
      const p = portOf(port);
      const url = await setPorts(id, (ports) => (ports.includes(p) ? undefined : [...ports, p]));
      return { url: url.find((r) => r.port === p).url };
    },
    async unpublishPort(id, port) {
      const p = portOf(port);
      await setPorts(id, (ports) => (ports.includes(p) ? ports.filter((x) => x !== p) : undefined));
      return 0;
    },
    async forwardPort() { throw new Error('Vercel has no private port tunnel. Next step: cloudycloud open AGENT --port PORT --share'); },

    async snapshot() { throw new Error('vercel does not support cloudycloud snapshots'); },
    async getSnapshot() { throw new Error('vercel does not support cloudycloud snapshots'); },
    async displayLink() { throw unsupported('display_unsupported', 'desktop display'); },
    async revokeDisplayLinks() { throw unsupported('display_unsupported', 'desktop display'); },
    async screenshot() { throw unsupported('display_unsupported', 'desktop display'); },
    async metrics() { throw unsupported('metrics_unsupported', 'machine metrics'); },
    async plan() { return null; },
    localMachineName: () => '',
    shellArgv() { throw new Error('cloudycloud shell is not supported on vercel. Next step: cloudycloud exec -- <command>'); },

    text: {
      ssh: (machine, cmd) => `the sandbox ${machine} at https://vercel.com/dashboard${cmd ? `, then run: ${cmd}` : ''}`,
      listMachines: `echo 'header = "Authorization: Bearer '"$${KEY_NAME}"'"' | curl -s -K - "https://api.vercel.com/v2/sandboxes?project=$${PROJECT}${env[TEAM] ? `&teamId=$${TEAM}` : ''}"`,
      listMachinesUi: 'cloudycloud ls',
      noKeyFix: `No Vercel token is saved (${KEY_NAME}).\nNext step: run cloudycloud providers add vercel`,
      apiFix: 'Check that the Vercel API answers.\nNext step: cloudycloud providers test vercel',
      githubTokenHelp: 'Vercel\'s firewall adds GH_TOKEN to requests to github.com and api.github.com; the sandbox holds a placeholder.\nAdd GH_TOKEN=<a token with write access> to ~/.config/cloudy-cloud/env.',
      missingKey: (n) => missingKey(n).message,
      hostLabel: 'a Vercel sandbox',
      coordinatorRefusal: 'Coordinators are not supported on the vercel provider (it has no snapshots). Start workers directly from your own session with cloud_agent.',
    },
  };

  function portOf(port) {
    const p = Number(port);
    if (!/^\d+$/.test(String(port)) || p < 1024 || p > 65535 || p === 23456) throw new Error(`Vercel can share ports 1024 to 65535 only (not 23456), not "${String(port).slice(0, 30)}".\nNext step: run the app on port 3000, then cloudycloud open AGENT --port 3000 --share`);
    return p;
  }

  // PATCH takes the whole port list. The routes are read back, which also settles a PATCH whose answer was lost.
  // `change` returns the new list, or undefined when the list is already right.
  async function setPorts(id, change) {
    for (let n = 0; ; n++) {
      // Vercel's own routes (`system`) are not part of the list that PATCH takes.
      const routes = ((await owned(id)).routes ?? []).filter((r) => !r.system);
      const ports = change(routes.map((r) => r.port));
      if (!ports) return routes;
      if (ports.length > 15) throw new Error('Vercel allows 15 shared ports per sandbox.\nNext step: cloudycloud open AGENT --port PORT --unshare');
      if (n === 2) throw fail('transient', `Vercel did not change the shared ports of ${id}.\nNext step: run the command again.`);
      await call('PATCH', named(id), { query: { projectId: homeOf(id) }, json: { ports } }).catch((e) => { if (e.code !== 'transient') throw e; });
    }
  }

  return api;
}

/**
 * For `providers add`: the projects the token reaches, or undefined when the user has to type the Project ID
 * (a one-project token may not be allowed to list, and a second page is not worth a picker).
 */
export async function listProjects(env = process.env, { fetchFn = fetch } = {}) {
  const url = new URL('/v10/projects', API);
  url.searchParams.set('limit', '100');
  if (env[TEAM]) url.searchParams.set('teamId', env[TEAM]);
  let res;
  try { res = await fetchFn(url.href, { headers: { Authorization: `Bearer ${env[KEY_NAME]}` }, redirect: 'error', signal: AbortSignal.timeout(CALL_MS) }); }
  catch { throw fail('transient', 'Vercel could not be reached.\nNext step: cloudycloud providers add vercel'); }
  if (res.status === 403) {
    const body = await res.json().catch(() => ({}));
    if (!body.error?.invalidToken && !body.error?.missingToken) return undefined;
  }
  if (res.status === 401 || res.status === 403) throw fail('no_key', 'Vercel refused this token.\nNext step: create a new one at https://vercel.com/account/tokens, then run cloudycloud providers add vercel');
  if (!res.ok) throw fail('transient', `Vercel could not list projects (HTTP ${res.status}).\nNext step: cloudycloud providers add vercel`);
  const data = await res.json();
  if (data?.pagination?.next) return undefined;
  return (Array.isArray(data) ? data : data?.projects ?? []).map(({ id, name }) => ({ id, name }));
}
