#!/usr/bin/env node
// `cloudycloud providers [add|rm]`: the ordered list of sandbox providers. No key value is ever printed.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { helpText } from './cli-help.mjs';
import { egressAllow, envLine, loadEnv, proxySecrets, savedEnv } from './config.mjs';
import { loadProviders, providerNames } from './providers/index.mjs';

const KNOWN = ['instabox', 'self-hosted', 'microsandbox', 'host', 'boat', 'e2b'];
// The setting that lets a provider keep keys off its machines. It is only suggested when loading the adapter
// with it set really reports hasProxySecrets.
const OPT_IN = { e2b: 'CLOUDY_CLOUD_E2B_KEYS_AT_PROXY' };
const CLAUDE_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];

const configFile = (env) => env.CLOUDY_CLOUD_CONFIG || join(homedir(), '.config/cloudy-cloud/env');
export const listSet = (e) => !!(e.CLOUDY_CLOUD_PROVIDERS || e.CLOUDY_CLOUD_PROVIDER);
export const loadOne = async (name, env) => (await loadProviders({ ...env, CLOUDY_CLOUD_PROVIDERS: name }, { baseEnv: env }))[0];
export const keepsKeysOff = (p) => Boolean(p.caps.hasProxySecrets);
const handling = (off) => (off ? 'keeps your keys off its machines' : 'puts your keys on its machines');

function hasKey(p, env) {
  if (p.name === 'instabox') return !!(env.INSTABOX_API_KEY || env.CLOUDY_CLOUD_INSTABOX_API_KEY);
  // microsandbox has no key: it needs its msb program, found the way the adapter finds it.
  if (p.name === 'microsandbox') {
    return !!env.CLOUDY_CLOUD_MSB_BIN || [join(env.HOME || homedir(), '.local/bin'), ...String(env.PATH ?? '').split(delimiter)].some((d) => d && existsSync(join(d, 'msb')));
  }
  return !!env[p.keyName];
}

const setupStep = (name) => (name === 'host' ? 'cloudycloud host start on the computer that will run sandboxes, then the command it prints here' : name === 'microsandbox' ? 'curl -fsSL https://install.microsandbox.dev | sh' : `cloudycloud setup --provider ${name}`);

// Things that would stop this provider running a job, as far as this computer can tell.
function problems(p, env) {
  const out = [];
  const add = (problem, nextStep) => out.push({ problem, nextStep });
  if (!hasKey(p, env)) add(`${p.keyName} is not set`, setupStep(p.name));
  if (!p.caps.hasProxySecrets && !p.caps.hasConsentedSecrets) add('you have not allowed your keys on its machines', setupStep(p.name));
  // These providers read values from this computer, so a secret that is only named in Instabox does not reach them.
  if (!p.caps.hasProxySecrets || p.caps.localSecrets) {
    const file = configFile(env);
    if (!env.GH_TOKEN) add('GH_TOKEN is not saved, so a worker cannot push', `add GH_TOKEN=<your token> to ${file}`);
    const named = CLAUDE_KEYS.filter((k) => proxySecrets(env).has(k));
    if (named.length && !CLAUDE_KEYS.some((k) => env[k])) add(`${named[0]} is stored only in Instabox, which this provider cannot read`, `add ${named[0]}=<the value> to ${file}`);
  }
  if (!p.caps.hasEgressPolicy && egressAllow(env).list?.length) add('it cannot enforce CLOUDY_CLOUD_EGRESS_ALLOW', `cloudycloud providers rm ${p.name}`);
  return out;
}

// Replaces or removes NAME=value lines and keeps every other byte. Atomic, mode 600.
export function writeSettings(env, settings) {
  let file = configFile(env);
  try { file = realpathSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } // keep a symlinked env file a symlink
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const eol = text.includes('\r\n') ? '\r' : '';
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(settings)) {
    const hit = (l) => l.slice(0, l.indexOf('=')) === key;
    const at = lines.findIndex(hit);
    const kept = lines.filter((l) => !hit(l));
    if (value !== null) kept.splice(at < 0 ? kept.length : at, 0, envLine(key, value) + eol);
    lines.splice(0, lines.length, ...kept);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// One provider is saved as the single setting, so `setup --provider` can still switch it.
export const saveProviders = (env, names) => writeSettings(env, names.length === 1
  ? { CLOUDY_CLOUD_PROVIDERS: null, CLOUDY_CLOUD_PROVIDER: names[0] }
  : { CLOUDY_CLOUD_PROVIDERS: names.join(',') });

function shellNote(ctx) {
  const key = ['CLOUDY_CLOUD_PROVIDERS', 'CLOUDY_CLOUD_PROVIDER'].find((k) => ctx.env[k]);
  // The legacy setting does not override a saved list.
  if (!key || (key === 'CLOUDY_CLOUD_PROVIDER' && savedEnv(ctx.env).CLOUDY_CLOUD_PROVIDERS)) return '';
  return `${key} is set in your shell and overrides ${configFile(ctx.env)}.\nNext step: unset ${key}`;
}

async function status(name, env, ctx) {
  try {
    const p = await ctx.load(name, env);
    return { name, keyName: p.keyName, key: hasKey(p, env) ? 'present' : 'missing', keysOffMachines: keepsKeysOff(p), problems: problems(p, env) };
  } catch (e) {
    return { name, problems: [{ problem: e.message, nextStep: `fix the setting in ${configFile(env)}` }] };
  }
}

async function ls(ctx, json) {
  const env = loadEnv(ctx.env);
  const rows = [];
  for (const name of providerNames(env)) rows.push(await status(name, env, ctx));
  for (const row of rows.slice(1)) {
    if (row.keysOffMachines !== undefined && rows[0].keysOffMachines !== undefined && row.keysOffMachines !== rows[0].keysOffMachines) {
      row.problems.push({ problem: `skipped: it ${handling(row.keysOffMachines)} and ${rows[0].name} does not work that way`, nextStep: `cloudycloud providers rm ${row.name}` });
    }
  }
  const note = shellNote(ctx);
  if (json) { ctx.out(JSON.stringify({ providers: rows, ...(note && { note }) })); return 0; }
  rows.forEach((r, i) => {
    ctx.out(`${i + 1}. ${r.name}${r.key ? `  key ${r.key} (${r.keyName})  ${handling(r.keysOffMachines)}` : ''}`);
    for (const p of r.problems) ctx.out(`   Problem: ${p.problem}\n   Next step: ${p.nextStep}`);
  });
  if (note) ctx.out(note);
  return 0;
}

// Why NAME cannot join the list: the credential handling differs from the first provider's.
async function mixRefusal(name, names, added, first, env, ctx) {
  const lines = [`Not added: ${name} ${handling(keepsKeysOff(added))}, but ${first.name} ${handling(keepsKeysOff(first))}.`,
    'A job that moves from one to the other would change how your keys are handled, so one list cannot hold both.'];
  const all = [...names, name];
  const withOptIns = { ...env };
  for (const n of all) if (OPT_IN[n]) withOptIns[OPT_IN[n]] = 'yes';
  const after = await Promise.all(all.map((n) => ctx.load(n, withOptIns)));
  if (after.every(keepsKeysOff)) {
    const before = await Promise.all(all.map((n) => ctx.load(n, env)));
    const settings = before.filter((p) => !keepsKeysOff(p)).map((p) => `${OPT_IN[p.name]}=yes`);
    lines.push(`It becomes possible when every provider keeps keys off its machines.`, `Next step: add ${settings.join(' and ')} to ${configFile(env)}, then run: cloudycloud providers add ${name}`);
  } else {
    const same = [];
    for (const n of KNOWN) if (!all.includes(n) && keepsKeysOff(await ctx.load(n, env)) === keepsKeysOff(first)) same.push(n);
    lines.push(`It becomes possible only with providers that all handle keys the same way.`,
      same.length ? `Next step: add one that works like ${first.name} (${same.join(', ')}): cloudycloud providers add ${same[0]}` : 'Next step: keep the list as it is: cloudycloud providers');
  }
  return lines.join('\n');
}

async function change(cmd, name, atFront, ctx) {
  const env = loadEnv(ctx.env);
  // The saved list is what gets edited, so a shell override never replaces it. With nothing saved, start from
  // the effective list (the shell's, or the default).
  const saved = savedEnv(ctx.env);
  const names = providerNames(listSet(saved) ? saved : env);
  const file = configFile(env);
  // The argument is not echoed: it could be a key pasted by mistake.
  if (!KNOWN.includes(name)) { ctx.err(`That is not a provider name. Known: ${KNOWN.join(', ')}.\nNext step: cloudycloud providers ${cmd} <one of these names>`); return 1; }
  const note = shellNote(ctx);
  if (cmd === 'rm') {
    if (!names.includes(name)) { ctx.err(`${name} is not in your provider list.\nNext step: cloudycloud providers`); return 1; }
    if (names.length === 1) { ctx.err(`Not removed: ${name} is your only provider.\nNext step: add another one first: cloudycloud providers add <name>`); return 1; }
    const { keyName } = await ctx.load(name, env);
    const rest = names.filter((n) => n !== name);
    saveProviders(ctx.env, rest);
    ctx.out(`Removed ${name}. Providers, in the order tried: ${rest.join(', ')}.\n${keyName} was not changed: what you saved stays in ${file}.`);
  } else {
    if (names.includes(name)) { ctx.out(`${name} is already in your provider list (${names.join(', ')}). Nothing changed.`); return 0; }
    const added = await ctx.load(name, env);
    const first = await ctx.load(names[0], env);
    if (keepsKeysOff(added) !== keepsKeysOff(first)) { ctx.err(await mixRefusal(name, names, added, first, env, ctx)); return 1; }
    if (!hasKey(added, env)) {
      let next = `Next step: run ${setupStep(name)}\nThen run: cloudycloud providers add ${name}${atFront ? ' --first' : ''}`;
      // Without a saved list, setup makes NAME the only provider, so the follow-up puts the current one back.
      if (!['microsandbox', 'host'].includes(name) && !saved.CLOUDY_CLOUD_PROVIDERS && names.length === 1) {
        next = `Next step: run ${setupStep(name)}\nSetup makes ${name} your only provider, so then run: cloudycloud providers add ${names[0]}${atFront ? '' : ' --first'}`;
      }
      ctx.err(`Not added: ${added.keyName} is not set.\n${next}`);
      return 1;
    }
    const list = atFront ? [name, ...names] : [...names, name];
    saveProviders(ctx.env, list);
    ctx.out(`Added ${name}. Providers, in the order tried: ${list.join(', ')}. Saved in ${file}.`);
    for (const p of problems(added, env)) ctx.out(`Before ${name} can run a job: ${p.problem}.\nNext step: ${p.nextStep}`);
  }
  if (note) ctx.out(note);
  return 0;
}

// ctx: { env, out, err, load } can all be replaced in tests.
export async function main(argv, ctx = {}) {
  ctx = { env: process.env, out: (s) => console.log(s), err: (s) => console.error(s), load: loadOne, ...ctx };
  const json = argv.includes('--json');
  const atFront = argv.includes('--first');
  const [cmd, name, ...extra] = argv.filter((a) => a !== '--json' && a !== '--first');
  try {
    if (!cmd && !atFront) return await ls(ctx, json);
    if (name && !extra.length && !json && (cmd === 'add' || (cmd === 'rm' && !atFront))) return await change(cmd, name, atFront, ctx);
  } catch (e) {
    // providerNames quotes the saved value in its message, which could be a pasted key.
    const why = /^Unknown CLOUDY_CLOUD_PROVIDER/.test(e.message) ? `Your provider setting holds a name that is not a provider. Known: ${KNOWN.join(', ')}.` : e.message;
    ctx.err(`${why}\nNext step: fix ${configFile(ctx.env)}, then run: cloudycloud providers`);
    return 1;
  }
  ctx.err(`${helpText('providers', true)}\nNext step: cloudycloud providers --help`);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main(process.argv.slice(2)));
