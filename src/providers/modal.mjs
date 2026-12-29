// Modal provider (EXPERIMENTAL, not yet run against Modal): one Modal Sandbox per machine, driven through the official
// `modal` package 0.12.1. Modal's API is gRPC and not public, so the version is pinned and the package is optional and
// loaded only on first use. MODAL_API_KEY is "<token id>:<token secret>".
//
// - Ownership: tags purpose=cloudy-cloud and this installation's install id. list re-checks every row; connect, delete
//   and publishPort refuse (not_found) a sandbox that is not ours.
// - Lost create: each create has its own random sandbox name, which Modal keeps unique among running sandboxes of an
//   App. A lost answer is found again by that name; a second create is never sent.
// - Lifetime: Modal ends the sandbox at `timeout` (caps.hasServerTTL), so there is no sweeper.
// - Keys: written after the create to a mode-600 env file, only with CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX=yes; or, with
//   CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY=yes, placeholders on the machine and an Outbound Policy that sets the header.
// - Commands run as `worker`. A dropped output stream is read again from the same process; it is never restarted.
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { createLimiter } from '../limits.mjs';
import { installId, savedEnv } from '../config.mjs';
import { egressOk } from './microsandbox.mjs';
import { CLAUDE_TOKENS } from '../errors.mjs';

const KEY_NAME = 'MODAL_API_KEY';
const CONSENT = 'CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX';
const AT_PROXY = 'CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY';
const APP = 'cloudy-cloud';
const HOME = '/home/worker';
const ENVFILE = `${HOME}/.cloudy-cloud-env`;
const SERVERS = 'https://api.modal.com:443,https://api.modal2.com:443'; // the SDK default; any other value would receive the token
const INSTALL = 'npm install -g modal@0.12.1';
const MAX_TTL_SECONDS = 86400;
const ARG_LIMIT = 60_000; // the SDK rejects 65,536 characters of arguments or more
const CALL_MS = 120_000; // one control call, including the SDK's own retries
const FILE_MS = 900_000; // one file transfer; the SDK waits for it without a limit
const START_MS = 330_000; // a create, or a command start: the SDK itself waits up to 5 minutes for the sandbox to be placed
const BUILD_MS = 1_800_000; // the first image build
const MAX_HEADERS = 25; // header values in one Outbound Policy
const IMAGE = 'node:22-bookworm-slim';
const DOCKERFILE = [
  'RUN apt-get update && apt-get install -y --no-install-recommends git tmux curl ca-certificates python3 openssh-client sudo',
  'RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list && apt-get update && apt-get install -y --no-install-recommends gh',
  'RUN curl -fsSL https://astral.sh/uv/0.5.14/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh',
  'RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.322',
  'RUN useradd -m -d /home/worker -s /bin/bash worker && echo "worker ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/worker && chmod 440 /etc/sudoers.d/worker',
];
const REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRETISH = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;
const placeholder = (name) => `cloudy-cloud-placeholder-${name}`;
const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const cleanupUnconfirmed = (id) => fail('cleanup_unconfirmed', `Modal sandbox ${id} failed setup and its deletion could not be confirmed; refusing to use it or start another provider.\nNext step: cloudycloud machines stop modal:${id}`, { provider: 'modal', machineId: id, allocated: true });

// Settles with `work`, unless the signal aborts or `ms` passes first. The SDK calls themselves cannot be cancelled.
const bounded = (work, { signal, ms, late } = {}) => new Promise((resolve, reject) => {
  const done = (settle, value) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); settle(value); };
  const onAbort = () => done(reject, aborted());
  const timer = ms ? setTimeout(() => done(reject, late()), ms) : undefined;
  work.then((v) => done(resolve, v), (e) => done(reject, e));
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
});

export function createProvider(env = process.env, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const limiter = deps.limiter ?? createLimiter(8);
  const importSdk = deps.importSdk ?? (async () => deps.sdk ?? import('modal'));
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  // Consent is read again from the file at every use, so a revoked line stops the next write.
  const baseEnv = deps.baseEnv ?? process.env;
  const saidYes = (name) => (baseEnv[name] || savedEnv(env)[name]) === 'yes';
  const atProxy = () => saidYes(AT_PROXY);
  const consented = () => saidYes(CONSENT);
  const createdIds = new Set();
  const ours = (tags, id) => tags?.purpose === 'cloudy-cloud' && (tags.install === installId(env) || createdIds.has(id));

  const sensitive = new Set(Object.entries(env).filter(([k]) => SECRETISH.test(k)).map(([, v]) => v));
  const scrub = (s) => {
    const [id, ...rest] = String(env[KEY_NAME] ?? '').split(':');
    return [env[KEY_NAME], rest.join(':'), id, ...sensitive].reduce((t, v) => (typeof v === 'string' && v.length >= 4 ? t.split(v).join('<redacted>') : t), String(s));
  };

  // Every Modal failure becomes a core code with a next step. `refused` marks an answer that proves nothing was made.
  const mapped = (e) => {
    if ((typeof e?.code === 'string' && /^[a-z_]+$/.test(e.code)) || e?.name === 'AbortError') return e; // already ours (Node's codes are upper case)
    const grpc = e?.code;
    const said = scrub(e?.details || e?.message || e).replaceAll('\n', ' ').slice(0, 300);
    const out = (code, message, extra) => fail(code, message, { refused: true, ...extra });
    if (e?.name === 'NotFoundError' || e?.name === 'SandboxFilesystemNotFoundError' || grpc === 5) return out('not_found', `Modal: ${said}\nNext step: cloudycloud ls`, { path: e.name === 'SandboxFilesystemNotFoundError' });
    if (grpc === 16) return out('no_key', `Modal refused the token in ${KEY_NAME}. ${api.text.noKeyFix}`);
    if (grpc === 7) return out('no_key', `Modal refused access to ${env.MODAL_ENVIRONMENT ? `the environment "${env.MODAL_ENVIRONMENT}"` : 'the default environment'} (${said}).\nTell the user: give the service user the Contributor role on that environment at https://modal.com/settings/workspace-management/service-users, or set MODAL_ENVIRONMENT to one it can reach.\nNext step: cloudycloud providers add modal`);
    const limit = 'Tell the user: check the budget and spend limit at https://modal.com/settings/usage\nNext step: cloudycloud providers test modal';
    // Modal's texts are not documented (TBD): a rate limit is told from a full quota by its wording.
    if ((grpc === 8 || e?.name === 'ResourceExhaustedError') && /rate|too many requests|throttl/i.test(said)) return out('rate_limited', `Modal rate-limited the request (${said}).\nNext step: wait a minute, then try again.`, { retryAfterSeconds: 60 });
    if (grpc === 8 || e?.name === 'ResourceExhaustedError' || (grpc === 9 && /spend|budget|limit|payment|billing/i.test(said))) return out('quota_exceeded', `Modal: the workspace reached a limit (${said}).\n${limit}`);
    if (grpc === 3 || grpc === 9 || e?.name === 'InvalidError') return out('invalid_request', `Modal refused the request: ${said}\nNext step: cloudycloud providers test modal`);
    return fail('transient', `Modal: ${said}\nNext step: try again.`);
  };
  // Most SDK calls have no time limit of their own.
  const late = (ms) => () => fail('transient', `Modal did not answer within ${ms / 1000} s.\nNext step: try again.`);
  const call = async (fn, ms = CALL_MS) => { try { return await limiter.run(() => bounded(fn(), { ms, late: late(ms) })); } catch (e) { throw mapped(e); } };

  const finished = (id, reason) => fail('not_found', `The Modal sandbox ${id} has finished (${reason ?? 'no reason given'}).\nNext step: cloudycloud ls`);
  // Inside a sandbox the SDK says "not found" for a lost connection (every file call) and for an expired process, and the
  // core takes not_found as proof that the machine is gone. Only Modal's own status may say that.
  const settled = async (sb, e) => {
    const err = mapped(e);
    if (err.path || !['not_found', 'transient'].includes(err.code)) return err;
    const status = await call(() => sb.status()).catch(() => undefined);
    if (status?.state === 'terminated') return finished(sb.sandboxId, status.terminationReason);
    return err.code === 'transient' ? err : fail('transient', err.message.replace(/\nNext step:.*$/s, '\nNext step: try again.'));
  };
  const inside = async (sb, fn, ms) => { try { return await call(fn, ms); } catch (e) { throw await settled(sb, e); } };

  // The SDK and its client, built on first use and again when the saved key changes.
  let loaded;
  const load = async (key) => {
    const at = key.indexOf(':');
    const tokenId = key.slice(0, at), tokenSecret = key.slice(at + 1);
    if (at < 1 || !tokenSecret) throw fail('no_key', api.text.noKeyFix, { local: true });
    if (Number(nodeVersion.split('.')[0]) < 22) throw fail('provider_unreachable', `Modal needs Node 22 or later. This is Node ${nodeVersion}. Nothing is billing.\nNext step: install Node 22, then run cloudycloud providers test modal`);
    let sdk;
    try { sdk = await importSdk(); } catch (e) {
      if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
      throw fail('provider_unreachable', `The "modal" package is not installed. Nothing is billing.\nNext step: ${INSTALL}`);
    }
    const quiet = () => {};
    const client = new sdk.ModalClient({ tokenId, tokenSecret, ...(env.MODAL_ENVIRONMENT && { environment: env.MODAL_ENVIRONMENT }), maxThrottleWaitSecs: 30, logger: { debug: quiet, info: quiet, warn: quiet, error: quiet } });
    // The SDK also reads MODAL_SERVER_URL and ~/.modal.toml; neither may redirect the token. No call has been made yet.
    // Nor may ~/.modal.toml choose the environment: switching its profile would hide running sandboxes from list.
    client.profile.environment = env.MODAL_ENVIRONMENT || undefined;
    if (client.profile.serverUrl !== SERVERS || !client.profile.sandboxV2) throw fail('provider_unreachable', 'The Modal settings on this computer select another server or the old sandbox backend. Nothing is billing.\nNext step: remove MODAL_SERVER_URL and MODAL_SANDBOX_V2 from the environment, and server_url and sandbox_v2 from ~/.modal.toml.');
    return { sdk, client };
  };
  const modal = () => {
    const key = env[KEY_NAME];
    if (!key) return Promise.reject(fail('no_key', api.text.noKeyFix, { local: true }));
    const id = `${key}\n${env.MODAL_ENVIRONMENT ?? ''}`;
    if (loaded?.id !== id) loaded = { id, promise: load(key).catch((e) => { loaded = undefined; throw mapped(e); }) };
    return loaded.promise;
  };

  // A short setup command as the SDK's exec user (root): resolves its stdout, throws on a non-zero exit.
  const sh = async (sb, argv, { signal, ms = 90_000 } = {}) => {
    const work = (async () => {
      const p = await call(() => sb.exec(argv), START_MS);
      const [stdout, stderr, code] = await Promise.all([p.stdout.readText(), p.stderr.readText(), p.wait()]);
      if (code !== 0) throw fail('transient', `The command ${argv[0]} failed on the Modal sandbox (exit ${code}: ${scrub(stderr).trim().slice(-200)}).`);
      return stdout;
    })();
    try { return await bounded(work, { signal, ms, late: () => fail('transient', `The Modal sandbox did not answer within ${ms / 1000} s.`) }); } catch (e) { throw await settled(sb, e); }
  };

  const writeFile = async (sb, path, data) => {
    const file = posix.resolve(HOME, String(path));
    await sh(sb, ['runuser', '-u', 'worker', '--', 'mkdir', '-p', '--', posix.dirname(file)]); // parents the worker owns
    await inside(sb, () => sb.filesystem.writeBytes(Buffer.from(data), file), FILE_MS);
    await sh(sb, ['chown', 'worker:worker', '--', file]);
  };

  // The env file is private to the worker before any value lands, and is checked again afterwards.
  const writeEnv = async (sb, vars, { signal, before } = {}) => {
    const locked = async () => {
      const mode = (await sh(sb, ['stat', '-c', '%a %U', ENVFILE], { signal })).trim();
      if (mode !== '600 worker') throw fail('provision_failed', `${ENVFILE} is "${mode}", not mode 600 of worker; refusing to keep credentials in it.\nNext step: cloudycloud providers test modal`);
    };
    await sh(sb, ['install', '-m', '600', '-o', 'worker', '-g', 'worker', '/dev/null', ENVFILE], { signal });
    await locked();
    before?.();
    await inside(sb, () => sb.filesystem.writeBytes(Buffer.from(Object.entries(vars).map(([k, v]) => `${k}=${q(v)}\n`).join('')), ENVFILE));
    await sh(sb, ['chown', 'worker:worker', ENVFILE], { signal });
    await sh(sb, ['chmod', '600', ENVFILE], { signal });
    await locked();
  };

  // Terminates and waits until Modal reports the sandbox finished.
  const destroy = async (sb, { retries = 2, log } = {}) => {
    const ended = async () => (await call(() => sb.status())).state === 'terminated';
    for (let attempt = 0; ; attempt++) {
      try {
        await call(() => sb.terminate());
        break;
      } catch (e) {
        if (e.code === 'not_found' || await ended().catch(() => false)) return;
        if (attempt >= retries || !['transient', 'rate_limited'].includes(e.code)) throw e;
        log?.(`delete ${sb.sandboxId} failed (${e.message}); retrying`);
        await sleep(500 * (attempt + 1));
      }
    }
    for (const until = now() + 60_000; ; await sleep(1000)) {
      try { if (await ended()) return; } catch (e) { if (e.code === 'not_found') return; if (now() >= until) throw e; }
      if (now() >= until) throw fail('transient', `Modal accepted the delete but sandbox ${sb.sandboxId} has not stopped. It may still bill until its deadline.\nNext step: cloudycloud machines stop modal:${sb.sandboxId}`);
    }
  };

  const handle = (sb, tags) => {
    const id = sb.sandboxId;
    const run = async (cmd, { cwd, timeoutMs, signal, onStdout, onStderr } = {}) => {
      if (signal?.aborted) throw aborted();
      const secs = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 0;
      const tag = `/tmp/cc-${randomBytes(6).toString('hex')}`;
      let shell = `-c ${q(cmd)}`;
      if (Buffer.byteLength(shell) > ARG_LIMIT) { await writeFile(sb, `${tag}.sh`, cmd); shell = `${tag}.sh`; }
      // setsid gives the command its own process group, whose id the pid file records: that group is what a kill ends.
      const script = `echo $$ > ${tag}.pid; set -a; [ ! -f ${ENVFILE} ] || . ${ENVFILE}; set +a; exec ${secs ? `timeout -k 5 ${secs} ` : ''}bash ${shell} </dev/null`; // Modal leaves stdin open, and a command that reads it would never end
      const argv = ['runuser', '-u', 'worker', '--', 'env', `HOME=${HOME}`, 'USER=worker', 'LOGNAME=worker', 'setsid', '--wait', 'bash', '-c', script];
      // An abort can arrive before the script wrote its pid, so the kill waits for the file.
      const kill = () => sh(sb, ['bash', '-c', `for i in 1 2 3 4 5; do [ -s ${tag}.pid ] && break; sleep 1; done; kill -KILL -- -"$(cat ${tag}.pid)" 2>/dev/null || true`], { ms: 30_000 }).catch(() => {});
      const t0 = now();
      // Never retried: a lost answer can mean the command is already running.
      const starting = call(() => sb.exec(argv, { mode: 'binary', workdir: cwd || HOME }), START_MS);
      let proc;
      try { proc = await bounded(starting, { signal }); } catch (e) {
        if (e?.name === 'AbortError') starting.then(kill, () => {}); // it can still start after the kill below
        if (!e?.refused) await kill();
        throw e?.name === 'AbortError' ? e : await settled(sb, e);
      }

      const out = { stdout: '', stderr: '' };
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      const listeners = { stdout: onStdout, stderr: onStderr };
      let closed = false;
      const emit = (name, text) => {
        if (!text || closed) return;
        out[name] += text;
        try { listeners[name]?.(text); } catch { /* a bad callback must not kill the call */ }
      };
      // A broken connection attaches to the same process again, at most twice without new output in between.
      const attached = async (use) => {
        for (let p = proc, n = 0; ; n++) {
          try { return await use(p, () => { n = 0; }); } catch (e) {
            if (n >= 2 || closed) throw e;
            await sleep(500 * (n + 1));
            p = await call(() => sb.processes.get(proc.processId, { mode: 'binary' }));
          }
        }
      };
      const read = (name) => {
        let offset = 0; // bytes already delivered
        return attached(async (p, progress) => {
          if (offset) p[name].seek(offset);
          for await (const chunk of p[name]) { offset += chunk.length; progress(); emit(name, decoders[name].decode(chunk, { stream: true })); }
        });
      };
      const collect = async () => {
        await Promise.all([read('stdout'), read('stderr')]);
        for (const name of ['stdout', 'stderr']) emit(name, decoders[name].decode());
        return attached((p) => p.wait());
      };
      const result = (exitCode) => ({ stdout: scrub(out.stdout), stderr: scrub(out.stderr), exitCode });
      const timedOut = () => fail('timeout', `timed out after ${secs} s`);
      // The SDK waits for an exit code without a limit, also when the sandbox has ended.
      let watch;
      const died = new Promise((_, reject) => {
        watch = setInterval(async () => {
          const status = await call(() => sb.status()).catch(() => undefined);
          if (status?.state === 'terminated') reject(finished(id, status.terminationReason));
        }, deps.watchMs ?? 60_000);
      });
      let exitCode;
      try {
        // timeout(1) in the sandbox ends the command; the local limit covers a stream that never ends.
        exitCode = await bounded(Promise.race([collect(), died]), { signal, ms: secs ? (secs + 30) * 1000 : 0, late: timedOut });
      } catch (e) {
        closed = true;
        await kill();
        if (e?.name === 'AbortError') throw e;
        throw Object.assign(await settled(sb, e), result(e?.code === 'timeout' ? 124 : undefined));
      } finally { clearInterval(watch); }
      // timeout(1) answers 124, or 137 when it had to send SIGKILL.
      if (secs && (exitCode === 124 || (exitCode === 137 && now() - t0 >= secs * 1000))) throw Object.assign(timedOut(), result(124));
      if (exitCode !== 0) throw Object.assign(new Error(scrub(out.stderr).trim().slice(-300) || `exit ${exitCode}`), result(exitCode));
      return { ...out, exitCode };
    };
    return {
      id, name: tags.name ?? id, home: HOME, deleteAt: Number(tags.deleteAt) || undefined,
      files: {
        async write(path, data) { await writeFile(sb, path, data); return true; },
        async read(path) { return Buffer.from(await inside(sb, () => sb.filesystem.readBytes(posix.resolve(HOME, String(path))), FILE_MS)); },
      },
      commands: { run },
      kill: () => api.delete(id),
      loadName: async () => tags.name ?? id,
    };
  };

  // Fetch and ownership check in one. `foreign` tells delete "exists but not ours" from "gone".
  const owned = async (id) => {
    const { client } = await modal();
    // After a lost create only the sandbox name is known (ids are "sb-...", names are ours, "cc-...").
    const sb = await call(() => (String(id).startsWith('cc-') ? client.sandboxes.fromName(APP, String(id)) : client.sandboxes.fromId(String(id))));
    const tags = await call(() => sb.getTags());
    if (!ours(tags, sb.sandboxId)) throw fail('not_found', `No cloudy-cloud Modal sandbox ${id} owned by this installation.\nNext step: cloudycloud ls`, { foreign: true });
    return { sb, tags };
  };

  const refuse = (what, next) => fail('no_key', `${what} Next step: ${next}`, { credentialRefusal: true, local: true, short: what, next });
  const missingKey = (n) => refuse(`Modal has no value for ${n}.`, `add ${n}=<value> to ~/.config/cloudy-cloud/env, then call cloud_agent again.`);

  // secretRules() output with the values filled in, as one header map per host. It holds real credentials.
  const headerRules = (rules) => {
    const hosts = {};
    for (const { host, header, value, basicUser } of rules) {
      let v = value.replace(REF, (_, n) => { if (!env[n]) throw missingKey(n); return env[n]; });
      if (basicUser) v = `Basic ${Buffer.from(`${basicUser}:${v}`).toString('base64')}`;
      if (!/^[\x20-\x7e]+$/.test(v)) throw refuse(`The ${header} header for ${host} is not printable ASCII.`, `correct the value of ${[...value.matchAll(REF)].map((m) => m[1]).join(', ')} in ~/.config/cloudy-cloud/env.`);
      sensitive.add(v);
      const headers = (hosts[host] ??= {});
      const same = Object.keys(headers).find((k) => k.toLowerCase() === header.toLowerCase());
      if (same && headers[same] !== v) throw refuse(`Two credentials need the ${header} header on ${host}, and Modal sets one value for every request to a host.`, 'remove one of them (cloudycloud mcp ls shows the MCP servers, cloudycloud mcp rm NAME removes one), or run the job on another provider.');
      headers[same ?? header] = v;
    }
    if (Object.values(hosts).reduce((n, h) => n + Object.keys(h).length, 0) > MAX_HEADERS) throw refuse(`This job needs more than ${MAX_HEADERS} key headers, Modal's limit for one sandbox.`, 'remove MCP servers you do not need with cloudycloud mcp rm NAME, or run the job on another provider.');
    return hosts;
  };

  // The Outbound Policy: key hosts are decrypted and get their header; an allow list ends in a block.
  const outboundPolicy = async ({ sdk, client }, hosts, allow) => {
    const { OutboundPolicy, OutboundRoute } = sdk;
    const values = {};
    const replacements = Object.entries(hosts).map(([host, headers]) => ({ host, headers: Object.fromEntries(Object.entries(headers).map(([header, v]) => {
      const name = `CC_H${Object.keys(values).length}`;
      values[name] = v;
      return [header, `$${name}`];
    })) }));
    const secret = replacements.length ? await call(() => client.secrets.fromObject(values)) : undefined;
    const others = (allow ?? []).filter((h) => !Object.hasOwn(hosts, h));
    return new OutboundPolicy({
      allowTlsDecryption: Boolean(secret),
      routes: [
        ...replacements.map((r) => OutboundRoute.https({ domains: [r.host], headerReplacements: [{ secret, headers: r.headers }] })),
        ...(others.length ? [OutboundRoute.tls({ domains: others })] : []),
        allow ? OutboundRoute.any().block() : OutboundRoute.any(),
      ],
    });
  };

  const api = {
    name: 'modal',
    keyName: KEY_NAME,
    caps: {
      hasServerTTL: true, get hasProxySecrets() { return atProxy(); }, get localSecrets() { return atProxy(); },
      get hasConsentedSecrets() { return !atProxy() && consented(); }, hasSudo: true, hasEgressPolicy: true,
      hasSnapshots: false, hasPortForward: false, hasPublish: true, hasSizes: false, hasShell: false,
      hasDisplay: false, hasMetrics: false,
      maxForegroundMs: Infinity, maxTtlSeconds: MAX_TTL_SECONDS, startsPerMin: 60, maxConcurrentCalls: 8,
      uploadMaxBytes: 100 * 1024 * 1024, machineKinds: ['linux'],
    },

    // Names (`${NAME}`), never values: which header on which exact host carries each secret.
    secretRules({ secrets = [], profile, mcp } = {}) {
      if (!atProxy()) return undefined;
      if (profile?.auth === 'chatgpt') throw refuse(`Profile ${profile.name} copies a ChatGPT login file onto the machine, and ${AT_PROXY}=yes keeps keys off Modal machines.`, 'use the codex profile with OPENAI_API_KEY, or run the job on another provider.');
      if (mcp?.literal?.length) throw refuse(`MCP server ${mcp.literal[0]} carries a real token onto the machine, and ${AT_PROXY}=yes keeps keys off Modal machines.`, `remove it with cloudycloud mcp rm ${mcp.literal[0]}, or run the job on another provider.`);
      for (const n of ['GH_TOKEN', ...secrets]) if (!env[n]) throw missingKey(n);
      const rules = [
        { host: 'github.com', header: 'Authorization', value: '${GH_TOKEN}', basicUser: 'x-access-token' }, // git over HTTPS
        { host: 'api.github.com', header: 'Authorization', value: 'Bearer ${GH_TOKEN}' }, // gh
      ];
      const add = (url, header, value, what) => {
        const u = URL.canParse(url) ? new URL(url) : undefined;
        if (u?.protocol !== 'https:' || u.port || u.hostname.includes('*') || !egressOk(u.hostname))
          throw refuse(`${what} is not at an https DNS name on port 443, so Modal's proxy cannot add its key.`, 'give it an https address on port 443, or run the job on another provider.');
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
          throw refuse(`MCP server ${server} needs its token on the machine (outside a request header), and ${AT_PROXY}=yes keeps keys off Modal machines.`, `remove it with cloudycloud mcp rm ${server}, or run the job on another provider.`);
        for (const [header, value] of inHeaders) { add(e.url, header, value, `MCP server ${server}`); refs(value).forEach((n) => covered.add(n)); }
      }
      const unknown = secrets.find((n) => !covered.has(n));
      if (unknown) throw refuse(`No host is known for the secret ${unknown}, so Modal's proxy cannot add it.`, 'run the job on another provider.');
      headerRules(rules); // checks the values and Modal's limit before any create
      return rules;
    },

    async create({ envs = {}, labels = {}, name, ttlSeconds, secrets = [], image: _ignored, role = labels.role, kind, size, egress, signal, includeGithubToken = true, inject } = {}) {
      if (kind && kind.name !== 'linux') throw fail('machine_kind_unsupported', `modal runs only linux sandboxes, not ${kind.name}. Use machine "linux".`);
      if (role === 'coordinator') throw new Error(api.text.coordinatorRefusal);
      if (size) throw fail('size_not_allowed', 'Cloudy Cloud does not map a size for Modal sandboxes.\nNext step: leave size out.');
      if (!env[KEY_NAME]) throw fail('no_key', api.text.noKeyFix, { local: true });
      for (const h of egress?.allow ?? []) if (!egressOk(h)) throw new Error(`invalid egress host "${h}"`);

      const credentialled = Boolean(includeGithubToken || secrets.length || Object.keys(envs).length);
      const proxied = atProxy();
      const proxyOff = () => refuse(`${AT_PROXY} is no longer yes, and this job started with keys kept off the machine.`, `add ${AT_PROXY}=yes to ~/.config/cloudy-cloud/env, then call cloud_agent again.`);
      if (inject && !proxied) throw proxyOff();
      const noConsent = () => fail('no_key', `Cloudy Cloud would write every worker credential (GH_TOKEN, the Claude credential, profile keys) into the Modal sandbox, where anything running there can read it.\nTo allow that, add ${CONSENT}=yes to ~/.config/cloudy-cloud/env, then call cloud_agent again. To keep the values off the sandbox instead, add ${AT_PROXY}=yes.`, { local: true });
      if (credentialled && !proxied && !consented()) throw noConsent();

      const vars = { ...envs };
      for (const n of new Set([...(includeGithubToken ? ['GH_TOKEN'] : []), ...secrets])) {
        if (env[n] === undefined) throw fail('no_key', `The secret ${n} cannot be put into a Modal sandbox. ${api.text.githubTokenHelp}`, { local: true });
        vars[n] = proxied ? placeholder(n) : env[n];
      }
      for (const n of Object.keys(vars)) if (!ENV_NAME.test(n)) throw new Error(`invalid environment variable name "${n}"`);
      const rules = proxied && (includeGithubToken || secrets.length) ? inject?.rules ?? api.secretRules({ secrets }) : undefined;
      const hosts = rules ? headerRules(rules) : {};
      if (proxied) {
        const real = Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && typeof v === 'string' && v.length >= 8).map(([, v]) => v);
        const leaky = Object.keys(envs).find((k) => real.some((v) => String(envs[k]).includes(v)));
        if (leaky) throw refuse(`${leaky} would put a real key on the Modal machine, and ${AT_PROXY}=yes keeps keys off it.`, 'run the job on another provider.');
      }
      for (const v of Object.values(vars)) if (typeof v === 'string' && v.length >= 8) sensitive.add(v);

      const ttl = Math.min(Math.max(1, Math.floor(ttlSeconds || MAX_TTL_SECONDS)), MAX_TTL_SECONDS);
      const t0 = now();
      const install = installId(env);
      const tags = Object.fromEntries(Object.entries({ ...labels, purpose: 'cloudy-cloud', install, ...(role && { role }), deleteAt: String(t0 + ttl * 1000), startedAt: String(t0) }).filter(([, v]) => v));
      if (name && !tags.name && Object.keys(tags).length < 10) tags.name = String(name).slice(0, 60);
      const bytes = () => Object.entries(tags).reduce((n, [k, v]) => n + Buffer.byteLength(k) + Buffer.byteLength(String(v)), 0);
      if (tags.description && bytes() > 512) tags.description = tags.description.slice(0, Math.max(0, tags.description.length - (bytes() - 512)));
      if (Object.keys(tags).length > 10 || bytes() > 512) throw new Error('too many sandbox labels for Modal (at most 10 tags and 512 bytes)');

      signal?.throwIfAborted();
      const sdk = await modal();
      const { client } = sdk;
      const sandboxName = `cc-${install.slice(0, 8)}-${randomBytes(8).toString('hex')}`;
      let app, image, policy;
      try {
        app = await call(() => client.apps.fromName(APP, { createIfMissing: true }));
        image = client.images.fromRegistry(IMAGE).dockerfileCommands(DOCKERFILE);
        try { await bounded(image.build(app), { signal, ms: BUILD_MS, late: late(BUILD_MS) }); } catch (e) {
          if (e?.code !== undefined || e?.name !== 'Error') throw mapped(e);
          throw fail('provision_failed', `Modal could not build the agent image: ${scrub(e.message).slice(-600)}\nNext step: cloudycloud providers test modal`);
        }
        if (rules || egress?.allow?.length) policy = await outboundPolicy(sdk, hosts, egress?.allow?.length ? egress.allow : undefined);
      } catch (e) {
        // No sandbox was asked for yet, so another provider may be used.
        const err = mapped(e);
        if (err.code === 'transient') Object.assign(err, { code: 'provider_unreachable', message: err.message.replace('try again.', 'cloudycloud providers test modal') });
        throw err;
      }
      signal?.throwIfAborted();
      // In proxy mode the create itself carries the keys, and the build above can take minutes.
      const stillAllowed = () => { if (credentialled && (proxied ? !atProxy() : !consented())) throw proxied ? proxyOff() : noConsent(); };
      stillAllowed();

      // The sandbox this create asked for, found by its own name. Undefined when there is none or it cannot be asked.
      const lookup = async (tries) => {
        for (let n = 1; n <= tries; n++) {
          try {
            const sb = await call(() => client.sandboxes.fromName(APP, sandboxName));
            if ((await call(() => sb.getTags())).install === install) return sb;
          } catch { /* not found yet, or the same outage */ }
          if (n < tries) await sleep(2000);
        }
      };
      let sb;
      try {
        sb = await call(() => client.sandboxes.create(app, image, {
          cpu: 0.5, cpuLimit: 4, memoryMiB: 2048, memoryLimitMiB: 8192,
          timeoutMs: Math.max(1, Math.ceil((t0 + ttl * 1000 - now()) / 1000)) * 1000, // the build does not move the deadline
          name: sandboxName, tags, ...(policy && { outboundPolicy: policy }),
        }), START_MS);
      } catch (e) {
        // The SDK repeats a lost create by itself, so even a refusal can follow a try that did start the sandbox.
        sb = await lookup(e.refused ? 1 : 2);
        if (!sb && e.refused && !signal?.aborted) throw e;
        if (!sb) throw signal?.aborted ? aborted() : fail('transient', `${e.message}\nModal may have started the sandbox ${sandboxName}; Cloudy Cloud did not send a second create.\nNext step: cloudycloud machines stop modal:${sandboxName}`, { provider: 'modal', machineId: sandboxName });
      }
      const id = sb.sandboxId;
      createdIds.add(id);
      // Everything after the create is covered by cleanup: a failure deletes the sandbox.
      let ready = false;
      try {
        if (signal?.aborted) throw aborted();
        await sh(sb, ['id', '-u', 'worker'], { signal, ms: 300_000 }); // the first command waits until the sandbox runs
        ready = true;
        if (Object.keys(vars).length) await writeEnv(sb, vars, { signal, before: stillAllowed });
        return handle(sb, tags);
      } catch (e) {
        try { await destroy(sb); } catch { throw cleanupUnconfirmed(id); }
        const err = !ready && ['transient', 'not_found'].includes(e.code) ? fail('machine_not_ready', e.message) : e;
        throw Object.assign(err, { cleaned: true }); // tells the core that this machine is confirmed deleted
      }
    },

    // The core passes secret names only, not the values the create was given, so an adopted sandbox cannot be completed.
    async attachSecrets(id) { throw fail('machine_not_ready', `The answer to the Modal create was lost before sandbox ${id} got its credentials, so it was not used.`); },

    async connect(id) {
      const { sb, tags } = await owned(id);
      const status = await call(() => sb.status());
      if (['terminating', 'terminated'].includes(status.state)) throw finished(id, status.terminationReason);
      if (Number(tags.deleteAt) && Number(tags.deleteAt) <= now()) {
        await destroy(sb);
        throw fail('not_found', `The Modal sandbox ${id} passed its deadline and was removed.\nNext step: cloudycloud ls`);
      }
      return handle(sb, tags);
    },

    async list(labels = {}) {
      const { client } = await modal();
      let app;
      try { app = await call(() => client.apps.fromName(APP)); } catch (e) { if (e.code === 'not_found') return []; throw e; }
      const install = installId(env);
      const found = await call(async () => {
        const all = new Map(), times = {};
        for await (const sb of client.sandboxes.list({ appId: app.appId, tags: { purpose: 'cloudy-cloud', install, ...labels } })) {
          // The SDK follows page tokens without a limit. Pages can overlap once; a page that repeats fails the list.
          if ((times[sb.sandboxId] = (times[sb.sandboxId] ?? 0) + 1) > 2) throw fail('transient', 'Modal repeated a page of the sandbox list, so the list is not complete.\nNext step: try again.');
          all.set(sb.sandboxId, sb);
        }
        return [...all.values()];
      });
      const rows = await Promise.all(found.map(async (sb) => {
        let tags;
        try { tags = await call(() => sb.getTags()); } catch (e) { if (e.code === 'not_found') return; throw e; }
        // The server filter is not trusted alone: ownership and every requested label are checked again.
        if (!ours(tags, sb.sandboxId) || !Object.entries(labels).every(([k, v]) => tags[k] === v)) return;
        const deleteAt = Number(tags.deleteAt) || undefined;
        // ponytail: no status call per row, so a sandbox that is still starting reads as running.
        return { id: sb.sandboxId, name: tags.name ?? sb.sandboxId, labels: tags, state: 'running', status: 'running', startedAt: Number(tags.startedAt) || 0, deleteAt, archiveAt: deleteAt };
      }));
      return rows.filter(Boolean);
    },

    async delete(id, opts) {
      let sb;
      try { ({ sb } = await owned(id)); } catch (e) { if (e.code === 'not_found' && !e.foreign) return; throw e; }
      await destroy(sb, opts);
    },

    async publishPort(id, port) {
      const p = Number(port);
      if (!/^\d+$/.test(String(port)) || p < 1 || p > 65535) throw new Error(`port must be a number from 1 to 65535, not "${String(port).slice(0, 30)}"`);
      const { sb } = await owned(id);
      const { url, token } = await call(() => sb.createConnectToken({ port: p }));
      sensitive.add(token);
      const u = new URL(url);
      u.searchParams.set('_modal_connect_token', token);
      return { url: u.href }; // the token is the access control: treat the link as a secret
    },
    async unpublishPort() { throw new Error('Modal share links cannot be revoked one by one; they stop working when the sandbox is deleted (cloudycloud machines stop / cloud_agent_stop).'); },

    async forwardPort() { throw new Error('modal has no private port tunnel for `cloudycloud open`; use --share for a preview link.'); },
    async snapshot() { throw new Error('modal does not support cloudycloud snapshots'); },
    async getSnapshot() { throw new Error('modal does not support cloudycloud snapshots'); },
    async displayLink() { throw noDisplay(); },
    async revokeDisplayLinks() { throw noDisplay(); },
    async screenshot() { throw noDisplay(); },
    async metrics() { throw fail('metrics_unsupported', 'modal reports no metrics to Cloudy Cloud. See the Modal dashboard at https://modal.com/apps.'); },
    async plan() { return null; },
    localMachineName: () => '',
    shellArgv() { throw new Error('cloudycloud shell is not supported on modal; see the sandbox at https://modal.com/apps.'); },

    text: {
      ssh: (machine, cmd) => `the Modal dashboard at https://modal.com/apps (sandbox: ${machine})${cmd ? `, then run: ${cmd}` : ''}`,
      listMachines: 'cloudycloud ls',
      noKeyFix: `No usable Modal token is saved (${KEY_NAME}=<token id>:<token secret>).\nNext step: cloudycloud providers add modal`,
      apiFix: 'Check that Modal answers:\n  cloudycloud providers test modal',
      get githubTokenHelp() {
        return atProxy() ? 'Modal\'s proxy adds GH_TOKEN to requests to github.com and api.github.com; the sandbox holds a placeholder.\nAdd GH_TOKEN=<a token with write access> to ~/.config/cloudy-cloud/env.'
          : `This adapter writes GH_TOKEN into the sandbox in plaintext.\nAdd GH_TOKEN=<a token with write access> and ${CONSENT}=yes to ~/.config/cloudy-cloud/env.`;
      },
      missingKey: (n) => missingKey(n).message,
      hostLabel: 'a Modal sandbox',
      coordinatorRefusal: 'Coordinators are not supported on the modal provider. Start workers directly from your own session with cloud_agent.',
    },
  };
  function noDisplay() { return fail('display_unsupported', 'modal sandboxes have no desktop display.'); }
  return api;
}
