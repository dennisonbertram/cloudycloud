// deploy(): puts providers/cloudflare-worker/ into the user's own Cloudflare account with a pinned wrangler.
// The Cloudflare token reaches only wrangler's environment, and the Worker secret only wrangler's stdin.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId } from '../config.mjs';
import { PROTOCOL } from './cloudflare-worker/core.js';

export const WRANGLER = 'wrangler@4.177.0';
const MIN_NODE = [22, 19];
const WORKER = fileURLToPath(new URL('./cloudflare-worker/', import.meta.url));
const PASS = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'npm_config_registry'];
const IDLE = 'No sandbox was started, so no sandbox is billing.';

const fail = (code, what, next) => Object.assign(new Error(`${what}\nNext step: ${next}`), { code });
const AGAIN = 'cloudycloud providers add cloudflare';

// Wrangler's text to what the user can do. The wording of the plan refusal is not yet seen on a live account.
const KNOWN = [
  [/requires at least Node/i, 'node_too_old', 'wrangler needs Node 22.19 or later.', `install Node 22.19 or later, then run ${AGAIN}`],
  [/workers\.dev subdomain|workers\/onboarding/i, 'no_subdomain', 'This Cloudflare account has no workers.dev subdomain.', `register one at https://dash.cloudflare.com/ACCOUNT/workers/onboarding, then run ${AGAIN}`],
  [/workers paid|paid plan|purchase the workers|containers? (is|are) not (enabled|available)/i, 'no_paid_plan', 'Cloudflare Containers need the Workers Paid plan ($5 a month), and this account does not have it.', `turn it on at https://dash.cloudflare.com/ACCOUNT/workers/plans, then run ${AGAIN}`],
  [/code:\s*(10000|9109)\b|authentication error|invalid (api|access) token|unauthorized|forbidden|missing.*permission/i, 'no_permission', 'Cloudflare refused the API token.', `create a token with the permissions Workers Scripts Edit and Containers Edit for this account at https://dash.cloudflare.com/profile/api-tokens, then run ${AGAIN}`],
  [/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed/i, 'network', 'The network failed while deploying.', `check the connection, then run ${AGAIN}`],
];

export async function deploy(env, { spawn = nodeSpawn, fetchFn = fetch, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), nodeVersion = process.versions.node } = {}) {
  const [major, minor] = nodeVersion.split('.').map(Number);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1]))
    throw fail('node_too_old', `Setting up Cloudflare needs Node ${MIN_NODE.join('.')} or later (this is ${nodeVersion}). Nothing was deployed. Running agents afterwards works on Node 20.`, `install Node ${MIN_NODE.join('.')} or later, then run ${AGAIN}`);
  const token = env.CLOUDFLARE_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!token) throw fail('no_key', 'No Cloudflare API token was given. Nothing was deployed.', `run ${AGAIN} and paste a token`);
  if (!/^[0-9a-f]{32}$/.test(account ?? '')) throw fail('invalid_request', 'The Cloudflare account ID is missing or is not 32 hex characters. Nothing was deployed.', `copy the account ID from the Cloudflare dashboard, then run ${AGAIN}`);

  const key = randomBytes(32).toString('hex'); // new on every deploy, so deploying again shuts out a key that leaked
  const scrub = (s) => [token, key, env.CLOUDFLARE_SANDBOX_API_KEY].filter(Boolean).reduce((t, v) => t.split(v).join('<redacted>'), String(s));
  const name = `cloudycloud-sandbox-${installId(env).slice(0, 8)}`;
  const dir = await mkdtemp(join(tmpdir(), 'cc-cf-deploy-')); // mode 700
  try {
    await cp(WORKER, dir, { recursive: true });
    const config = join(dir, 'wrangler.jsonc');
    await writeFile(config, (await readFile(config, 'utf8')).replace('"cloudycloud-sandbox"', JSON.stringify(name)));
    const output = join(dir, 'output.jsonl');
    const childEnv = {
      ...Object.fromEntries(PASS.filter((k) => env[k] ?? process.env[k]).map((k) => [k, env[k] ?? process.env[k]])),
      CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account,
      CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_OUTPUT_FILE_PATH: output, WRANGLER_LOG_PATH: join(dir, 'logs'),
    };
    childEnv.PATH = [dirname(process.execPath), childEnv.PATH].filter(Boolean).join(delimiter); // npx of the Node checked above

    const wrangler = (args, input) => new Promise((resolve, reject) => {
      let text = '';
      const failed = (why) => {
        const clean = scrub(`${text}\n${why}`);
        const known = KNOWN.find(([re]) => re.test(clean));
        if (known) return reject(fail(known[1], `${known[2]} ${IDLE}`, known[3].replace('ACCOUNT', account)));
        reject(fail('deploy_failed', `Deploying the Cloudflare Worker ${name} failed. ${IDLE}\n${clean.trim().slice(-800)}`, `correct what wrangler names above, then run ${AGAIN}`));
      };
      const child = spawn('npx', ['--yes', WRANGLER, ...args, '--config', 'wrangler.jsonc'], { cwd: dir, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], timeout: 10 * 60_000 });
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { text = (text + d).slice(-20_000); });
      child.on('error', (e) => failed(e.message));
      child.on('close', (code, signal) => (code === 0 ? resolve(text) : failed(signal ? `wrangler was stopped by ${signal} after 10 minutes` : '')));
      child.stdin.on('error', () => {}); // a child that ended early; its exit code says why
      child.stdin.end(input ?? '');
    });

    await wrangler(['deploy']);
    const lines = (await readFile(output, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const url = lines.flatMap((l) => { try { const o = JSON.parse(l); return o.type === 'deploy' ? o.targets ?? [] : []; } catch { return []; } })
      .find((t) => /^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(t));
    if (!url) throw fail('deploy_failed', `wrangler deployed ${name} but reported no workers.dev address. ${IDLE}`, `register a workers.dev subdomain at https://dash.cloudflare.com/${account}/workers/onboarding, then run ${AGAIN}`);
    // Until this the new Worker answers 503 to everything; a redeploy keeps the old secret until it is replaced.
    await wrangler(['secret', 'put', 'SANDBOX_API_KEY'], key);

    // A new address and secret take a while to reach every location.
    let last = 'no answer';
    for (const end = now() + 120_000; now() < end; await sleep(2000)) {
      try {
        const res = await fetchFn(`${url}/health`, { headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'cloudycloud' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
        last = `HTTP ${res.status}`;
        if (res.ok && (await res.json()).protocol === PROTOCOL) return { url, key };
      } catch (e) { last = scrub(e?.message ?? e); }
    }
    throw fail('deploy_failed', `The Cloudflare Worker ${name} was deployed but ${url}/health did not answer within 2 minutes (${last}). ${IDLE}`, `wait a few minutes, then run ${AGAIN}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
