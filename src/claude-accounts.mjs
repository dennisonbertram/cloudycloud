// Several Claude accounts for cloud agents. Each saved token (CLAUDE_CODE_OAUTH_TOKEN, _2 ... _9) is one account made with
// `claude setup-token`; these tokens do not rotate, so any number of machines can share one. An agent starts on the account
// with the most room, and when that account reaches its limit the same conversation continues on the next one.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { proxySecrets } from './config.mjs';
import { CLAUDE_TOKENS, accountLimit } from './errors.mjs';
import { limitUntil } from './accounts.mjs';

const BRIEF_MS = 15 * 60_000; // a 429 without a usage-limit message says nothing about a reset
const REJECTED_MS = 24 * 60 * 60_000; // saving a new token of that account ends it at once (forget_limit in install.sh)
const file = (env) => join(dirname(env.CLOUDY_CLOUD_CONFIG || join(homedir(), '.config', 'cloudy-cloud', 'env')), 'claude-limits.json');
const readLimits = (env) => { try { const j = JSON.parse(readFileSync(file(env), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };

export const claudeTokens = (env) => { const named = proxySecrets(env); return CLAUDE_TOKENS.filter((n) => env[n] || named.has(n)); };
const emailVar = (name) => `CLOUDY_CLOUD_TOKEN_ACCOUNT${name.slice(CLAUDE_TOKENS[0].length)}`;
// Shown and saved, so anything else in that line (a pasted token, say) counts as unknown.
export const accountEmail = (env, name) => (/^[^\s@]+@[^\s@]+$/.test(env[emailVar(name)] ?? '') ? env[emailVar(name)] : '');
// The names as they are when a machine starts: a token replaced later in the settings must not take the blame for the old one's limit.
export const accountsNow = (env) => Object.fromEntries(['CLOUDY_CLOUD_CONFIG', 'PATH', 'HOME', ...CLAUDE_TOKENS.map(emailVar)].map((k) => [k, env[k]]));
export const accountLabel = (env, name) => accountEmail(env, name) || `Claude account ${name.slice(CLAUDE_TOKENS[0].length + 1) || 1}`;
// By email when it is known, so a new token of another account does not inherit the old one's limit.
const limitKey = (env, name) => accountEmail(env, name) || name;
export const limitedTo = (env, name, now = Date.now()) => { const t = Number(readLimits(env)[limitKey(env, name)]) || 0; return t > now ? t : 0; };

// Why a Claude turn cannot go on with this account, as { until, why }, or undefined. Only Claude Code's own final message counts, never a worker's words further down.
export function turnLimit(r, now = Date.now()) {
  if (!r?.error || r.gone || r.pushOnly) return undefined;
  const line = [r.limitText, r.text].map((t) => String(t ?? '').split('\n')[0]).find((t) => accountLimit(t));
  if (line) { const { resets } = accountLimit(line); return { until: limitUntil(line, now), why: `reached its usage limit${resets ? ` (${resets})` : ''}` }; }
  if (r.apiStatus === 429) return { until: now + BRIEF_MS, why: 'reached its usage limit' };
  if (r.apiStatus === 401 || r.apiStatus === 403) return { until: now + REJECTED_MS, why: `was rejected by Claude (HTTP ${r.apiStatus})` };
  return undefined;
}

// Never throws: without the file the agent only learns of the limit again by itself.
export function markClaudeLimit(env, name, until, now = Date.now()) {
  try {
    const all = Object.fromEntries(Object.entries(readLimits(env)).filter(([, t]) => t > now)), path = file(env), tmp = `${path}.${process.pid}.tmp`;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ ...all, [limitKey(env, name)]: until }), { mode: 0o600 });
    renameSync(tmp, path);
  } catch { /* see above */ }
}

// Claw Router (`cr`) knows how much of each account is used, also by the sessions on this computer. Its saved reading is
// asked for, without a network call: { email: percent used }, or {} when it is not installed.
export const routerUsage = (env) => new Promise((resolve) => {
  if (!env.PATH) return resolve({});
  execFile('cr', ['status', '--json'], { env: { PATH: env.PATH, HOME: env.HOME }, timeout: 5000, maxBuffer: 4 << 20 }, (e, out) => {
    try {
      resolve(Object.fromEntries(JSON.parse(out).accounts.filter((a) => a.provider === 'claude' && a.email && Number.isFinite(a.usagePct)).map((a) => [a.email.toLowerCase(), a.exhausted ? 100 : a.usagePct])));
    } catch { resolve({}); }
  });
});

// The account to use now among `names`: one without a known limit, the least used first when Claw Router knows. When every
// account is at its limit: undefined, or with `any` the one that is free again soonest.
export async function pickClaude(env, names = claudeTokens(env), { any = false, usage = routerUsage, now = Date.now() } = {}) {
  if (names.length < 2) return names.find((n) => any || !limitedTo(env, n, now));
  const used = await usage(env), pct = (n) => used[accountEmail(env, n).toLowerCase()] ?? 50;
  const free = names.filter((n) => !limitedTo(env, n, now)).sort((a, b) => pct(a) - pct(b));
  // A full account in Claw Router's reading is still tried last: the reading can be old.
  return free[0] ?? (any ? [...names].sort((a, b) => limitedTo(env, a, now) - limitedTo(env, b, now))[0] : undefined);
}
