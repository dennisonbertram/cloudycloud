#!/usr/bin/env node
// `cloudycloud providers [add|rm]`: the ordered list of sandbox providers. No key value is ever printed.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { helpText } from './cli-help.mjs';
import { egressAllow, envLine, loadEnv, proxySecrets, savedEnv } from './config.mjs';
import { prepare } from './provider-setup.mjs';
import { testProvider } from './provider-test.mjs';
import { PROVIDERS, sandboxNames, serverNames } from './providers/facts.mjs';
import { loadProviders, providerNames } from './providers/index.mjs';
import { makeInput } from './self-hosted-setup.mjs';
import { readServers } from './servers-file.mjs';
import { loadDriver } from './servers/index.mjs';

const KNOWN = sandboxNames();
// The setting that lets a provider keep keys off its machines. It is only suggested when loading the adapter
// with it set really reports hasProxySecrets.
const OPT_IN = Object.fromEntries(KNOWN.flatMap((n) => (PROVIDERS[n].optInFlag ? [[n, PROVIDERS[n].optInFlag]] : [])));
const CLAUDE_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];

const configFile = (env) => env.CLOUDY_CLOUD_CONFIG || join(homedir(), '.config/cloudy-cloud/env');
export const listSet = (e) => !!(e.CLOUDY_CLOUD_PROVIDERS || e.CLOUDY_CLOUD_PROVIDER);
export const loadOne = async (name, env) => (await loadProviders({ ...env, CLOUDY_CLOUD_PROVIDERS: name }, { baseEnv: env }))[0];
export const keepsKeysOff = (p) => Boolean(p.caps.hasProxySecrets);
const handling = (off) => (off ? 'keeps your keys off its machines' : 'puts your keys on its machines');

function hasKey(p, env) {
  // microsandbox has no key: it needs its msb program, found the way the adapter finds it.
  if (p.name === 'microsandbox') {
    return !!env.CLOUDY_CLOUD_MSB_BIN || [join(env.HOME || homedir(), '.local/bin'), ...String(env.PATH ?? '').split(delimiter)].some((d) => d && existsSync(join(d, 'msb')));
  }
  return [p.keyName, ...(PROVIDERS[p.name]?.altKeys ?? [])].some((k) => env[k]);
}

const setupStep = (name) => PROVIDERS[name]?.setupStep ?? (PROVIDERS[name]?.ask && `cloudycloud providers add ${name}`) ?? `cloudycloud setup --provider ${name}`;

// Things that would stop this provider running a job, as far as this computer can tell.
export function problems(p, env) {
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
  const note = shellNote(ctx), tested = readTested(ctx.env), listed = rows.map((r) => r.name);
  for (const row of rows) if (tested[row.name]) row.testedHere = tested[row.name];
  const servers = serverNames().map((name) => ({ name, kind: 'server', key: serverKeySaved(name, env) ? 'present' : 'missing' }));
  const canAdd = [...KNOWN.filter((n) => !listed.includes(n)).map((name) => ({ name, kind: PROVIDERS[name].kind })), ...servers.filter((s) => s.key === 'missing').map(({ name, kind }) => ({ name, kind }))];
  if (json) { ctx.out(JSON.stringify({ providers: rows, serverProviders: servers.filter((s) => s.key === 'present'), canAdd, ...(note && { note }) })); return 0; }
  rows.forEach((r, i) => {
    ctx.out(`${i + 1}. ${r.name}${r.key ? `  key ${r.key} (${r.keyName})  ${handling(r.keysOffMachines)}` : ''}${r.testedHere ? `  tested here ${r.testedHere.slice(0, 10)}` : ''}`);
    for (const p of r.problems) ctx.out(`   Problem: ${p.problem}\n   Next step: ${p.nextStep}`);
  });
  const have = servers.filter((s) => s.key === 'present').map((s) => s.name), kind = (k) => canAdd.filter((c) => c.kind === k).map((c) => c.name).join(', ');
  if (have.length) ctx.out(`Rent servers from: ${have.join(', ')}\n   Next step: cloudycloud servers types`);
  ctx.out(['', 'You can add', ...[['Sandbox services', 'sandbox'], ['Your computers', 'own'], ['Whole servers to rent', 'server']].filter(([, k]) => kind(k)).map(([t, k]) => `  ${t.padEnd(22)} ${kind(k)}`), 'Next step: cloudycloud providers add NAME'].join('\n'));
  if (note) ctx.out(note);
  return 0;
}

// ---- adding a provider that needs only a key ----

const testedFile = (env) => join(dirname(configFile(env)), 'providers-tested.json');
const readTested = (env) => { try { return JSON.parse(readFileSync(testedFile(env), 'utf8')); } catch { return {}; } };
const serverKeySaved = (name, env) => PROVIDERS[name].ask.every((a) => a.optional || env[a.key]);
const human = (message, next) => Object.assign(new Error(`${message}\nNext step: ${next}`), { exitCode: 3 });
const failed = (message, next) => Object.assign(new Error(/\nNext step:/.test(message) ? message : `${message}\nNext step: ${next}`), { exitCode: 1 });
const again = (name, atFront) => `cloudycloud providers add ${name}${atFront ? ' --first' : ''}`;

// A `once` value is used during the setup and not saved, so what it produced (the key) stands for it.
const have = (a, name, env) => a.optional || !!env[a.once ? PROVIDERS[name].keyName : a.key];

// The values `providers add` needs. A saved one is used, or offered again with Enter when `replace` is set.
async function askFor(name, env, replace, atFront, ctx) {
  const { ask, about } = PROVIDERS[name], absent = ask.filter((a) => !have(a, name, env) && !(a.once && env[a.key]));
  if (!replace && !absent.length) return {};
  if (!ctx.tty) throw human(`Not added: ${absent.map((a) => a.key).join(' and ')} ${absent.length > 1 ? 'are' : 'is'} not saved.\nTell the user: run this in your terminal and paste the key there, not in this chat: ${again(name, atFront)}`, again(name, atFront));
  ctx.out(about);
  const inp = ctx.input(), got = {};
  try {
    for (const a of replace ? ask : ask.filter((x) => !env[x.key])) {
      if (a.help) ctx.out(a.help);
      const typed = [];
      for (const label of a.parts ?? [a.label]) {
        typed.push((await inp.line(`  > Paste the ${label}${a.secret ? ' (nothing shows as you paste)' : ''}${typed.length ? '' : env[a.key] || have({ ...a, optional: false }, name, env) ? ', or press Enter to keep the saved one' : a.optional ? ', or press Enter to skip' : ''}: `, !!a.secret)).trim());
        if (!typed[0]) break;
      }
      if (typed[0] && !typed.every(Boolean)) throw failed(`The ${a.label} needs ${a.parts.join(' and ')}. Nothing was saved.`, again(name, atFront));
      const v = typed.join(':');
      if (/[\s\x00-\x1f\x7f]/.test(v) || v.length > 8192) throw failed(`That is not a ${a.label}: it holds a space or a line break. Nothing was saved.`, again(name, atFront));
      if (v) got[a.key] = v;
      else if (!env[a.key] && !have(a, name, env)) throw failed(`No ${a.label} was given. Nothing was saved.`, again(name, atFront));
    }
  } finally { inp.close(); }
  return got;
}

async function addServerProvider(name, ctx) {
  const env = loadEnv(ctx.env), had = serverKeySaved(name, savedEnv(ctx.env));
  const got = await askFor(name, env, had && ctx.tty, false, ctx), next = { ...env, ...got };
  const driver = await ctx.driver(name, next);
  let account;
  try { ({ account } = await driver.check()); } catch (e) { throw failed(`${PROVIDERS[name].label} did not accept the key. Nothing was saved.\n${e.message}`, `cloudycloud providers add ${name}`); }
  // A key of another account could not give these servers back.
  const other = readServers(ctx.env).servers.find((s) => s.provider === name && s.account && s.account !== account);
  if (other) throw failed(`That key belongs to ${account}, but ${other.name} was rented by ${other.account}. Nothing was saved.`, `cloudycloud servers release ${other.name}`);
  const values = Object.fromEntries(PROVIDERS[name].ask.filter((a) => next[a.key]).map((a) => [a.key, next[a.key]]));
  writeSettings(ctx.env, values);
  ctx.out(`${had && Object.keys(got).length ? 'Replaced' : 'Saved'} the key for ${account}, in ${configFile(ctx.env)} on this computer. Whether it may order servers was not checked, because that would rent one.\nNothing bills yet.\nNext step: cloudycloud servers types ${name}`);
  return 0;
}

// Everything that does not need the live test: the values, the key check and the consent. Resolves the saved settings, loaded.
async function connect(name, replace, atFront, ctx, fits) {
  const { ask, consent, label } = PROVIDERS[name], had = ask.every((a) => have(a, name, savedEnv(ctx.env)));
  let env = loadEnv(ctx.env);
  const set = await askFor(name, env, replace, atFront, ctx);
  env = { ...env, ...set };
  const line = ctx.tty ? async (q) => { const inp = ctx.input(); try { return await inp.line(q); } finally { inp.close(); } } : undefined;
  try { Object.assign(set, await ctx.prepare(name, env, { out: ctx.out, typed: { ...set }, line })); } catch (e) { throw failed(e.message, again(name, atFront)); }
  env = { ...env, ...set };
  for (const a of ask) if (a.once) { delete set[a.key]; delete env[a.key]; }
  let p = await ctx.load(name, env);
  try { await p.list({ purpose: 'cloudy-cloud' }, { onError: (e) => { throw e; } }); } catch (e) {
    throw failed(e.code === 'no_key' || e.code === 'forbidden' ? `${label} refused the key${Object.keys(set).length ? ', so it was not saved' : ''}.` : `${label} could not be checked, so nothing was changed: ${e.message.split('\n')[0]}`, again(name, atFront));
  }
  await fits(p, env);
  if (!p.caps.hasProxySecrets && !p.caps.hasConsentedSecrets && consent) {
    const question = `Your GitHub and model keys will be on each ${label} machine while it runs, where the agent can read them.`;
    if (!ctx.tty) throw human(`Not added: ${question}\nTell the user: to allow that, run this in your terminal: ${again(name, atFront)}`, again(name, atFront));
    ctx.out(question);
    const inp = ctx.input();
    try { if (!/^y(es)?$/i.test(await inp.line('  > Allow this? [y/N] '))) throw failed('Not added, and nothing was saved.', 'cloudycloud providers'); } finally { inp.close(); }
    set[consent] = 'yes';
  }
  // What came from the shell is saved too, because a background agent does not see this shell.
  for (const a of ask) if (env[a.key] && savedEnv(ctx.env)[a.key] !== env[a.key]) set[a.key] = env[a.key];
  // A replacement that fails its test must not end what worked. A redeployed Worker has only its new key.
  const old = savedEnv(ctx.env), undo = had && !ask.some((a) => a.once) && Object.keys(set).length ? () => writeSettings(ctx.env, Object.fromEntries(Object.keys(set).map((k) => [k, old[k] ?? null]))) : undefined;
  if (Object.keys(set).length) {
    writeSettings(ctx.env, set);
    ctx.out(`${had ? 'Replaced' : 'Saved'} the key in ${configFile(ctx.env)} on this computer.`);
  }
  p = await ctx.load(name, loadEnv(ctx.env));
  return { p, undo };
}

async function liveTest(name, p, ctx, next) {
  ctx.out(`Testing ${name}: this starts one small sandbox and deletes it.`);
  // Ctrl+C ends the test, not the clean-up. A second one ends the program.
  const cancel = new AbortController(), stop = () => { ctx.err('Cancelled. Deleting the sandbox.'); cancel.abort(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { await ctx.liveTest(p, (step, ms) => ctx.out(`  ${step.padEnd(8)} ${(ms / 1000).toFixed(1)} s`), { signal: cancel.signal }); } catch (e) {
    throw failed(`The test failed at "${e.step ?? 'start'}": ${e.message.split('\n')[0]}${e.left ? `\nThe sandbox ${e.left} may still run and bill. To delete it: cloudycloud machines rm ${name}:${e.left}` : ''}`, `fix that, then run: ${next}`);
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  try { writeFileSync(testedFile(ctx.env), JSON.stringify({ ...readTested(ctx.env), [name]: new Date().toISOString() }), { mode: 0o600 }); } catch { /* only shown in the list */ }
}

async function test(name, json, ctx) {
  const env = loadEnv(ctx.env);
  if (PROVIDERS[name].kind === 'server') {
    const { account } = await (await ctx.driver(name, env)).check();
    ctx.out(json ? JSON.stringify({ name, ok: true, account }) : `${PROVIDERS[name].label} accepts the key of ${account}. Nothing was rented.\nNext step: cloudycloud servers types ${name}`);
    return 0;
  }
  const steps = [], out = ctx.out;
  await liveTest(name, await ctx.load(name, env), json ? { ...ctx, out: () => {}, liveTest: (p, on, o) => ctx.liveTest(p, (step, ms) => { steps.push({ step, ms }); on(step, ms); }, o) } : ctx, `cloudycloud providers test ${name}`);
  const listed = providerNames(env).includes(name);
  out(json ? JSON.stringify({ name, ok: true, steps }) : `${name} works.${listed ? '' : `\nIt is not in your provider list yet.\nNext step: cloudycloud providers add ${name}`}`);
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
  // Without a saved list or an Instabox key, nothing is set up yet and the first provider added is the only one.
  const names = cmd === 'rm' || listSet(env) || listSet(saved) || hasKey({ name: 'instabox', keyName: 'INSTABOX_API_KEY' }, env) || name === 'instabox' ? providerNames(listSet(saved) ? saved : env) : [];
  const file = configFile(env);
  // The argument is not echoed: it could be a key pasted by mistake.
  if (cmd !== 'rm' && serverNames().includes(name)) return addServerProvider(name, ctx);
  if (cmd === 'rm' && serverNames().includes(name)) {
    const rented = readServers(ctx.env).servers.find((s) => s.provider === name);
    if (rented) { ctx.err(`Not removed: ${rented.name} is still rented, and the key is needed to give it back.\nNext step: cloudycloud servers release ${rented.name}`); return 1; }
    writeSettings(ctx.env, Object.fromEntries(PROVIDERS[name].ask.map((a) => [a.key, null])));
    ctx.out(`Removed ${name} and deleted its key from ${file}.`);
    return 0;
  }
  if (!KNOWN.includes(name)) { ctx.err(`That is not a provider name. Known: ${[...KNOWN, ...serverNames()].join(', ')}.\nNext step: cloudycloud providers ${cmd} <one of these names>`); return 1; }
  const note = shellNote(ctx);
  if (cmd === 'rm') {
    if (!names.includes(name)) { ctx.err(`${name} is not in your provider list.\nNext step: cloudycloud providers`); return 1; }
    if (names.length === 1) { ctx.err(`Not removed: ${name} is your only provider.\nNext step: add another one first: cloudycloud providers add <name>`); return 1; }
    const { keyName } = await ctx.load(name, env);
    const rest = names.filter((n) => n !== name);
    saveProviders(ctx.env, rest);
    ctx.out(`Removed ${name}. Providers, in the order tried: ${rest.join(', ')}.\n${keyName} was not changed: what you saved stays in ${file}. To delete it, remove that line from the file.`);
  } else {
    const withKey = !!PROVIDERS[name].ask, listed = names.includes(name);
    // `setup --provider NAME` and a shell variable name a provider that is not saved yet.
    const kept = listed && (!listSet(env) || (listSet(saved) && providerNames(saved).includes(name)));
    if (listed && !(withKey && (ctx.tty || !kept))) { ctx.out(`${name} is already in your provider list (${names.join(', ')}). Nothing changed.`); return 0; }
    let added = await ctx.load(name, env);
    const peers = names.filter((n) => n !== name), first = peers.length ? await ctx.load(peers[0], env) : added;
    const apart = listed && keepsKeysOff(added) !== keepsKeysOff(first); // already so; a new key does not change it
    const fits = async (p, e) => { if (peers.length && !apart && keepsKeysOff(p) !== keepsKeysOff(first)) throw failed(await mixRefusal(name, peers, p, first, e, ctx), 'cloudycloud providers'); };
    if (name !== 'daytona') await fits(added, env); // the permissions of a Daytona key decide this, so it is only known later
    if (withKey) {
      const { p, undo } = await connect(name, kept, atFront, ctx, fits);
      added = p;
      try { await liveTest(name, added, ctx, again(name, atFront)); } catch (e) { if (undo) { undo(); ctx.err('Your earlier settings are back.'); } throw e; }
      if (kept && !atFront) { ctx.out(`${name} works, and stays provider ${names.indexOf(name) + 1}.`); return 0; }
    } else if (!hasKey(added, env)) {
      let next = `Next step: run ${setupStep(name)}\nThen run: cloudycloud providers add ${name}${atFront ? ' --first' : ''}`;
      // Without a saved list, setup makes NAME the only provider, so the follow-up puts the current one back.
      if (!PROVIDERS[name].setupStep && !saved.CLOUDY_CLOUD_PROVIDERS && names.length === 1) {
        next = `Next step: run ${setupStep(name)}\nSetup makes ${name} your only provider, so then run: cloudycloud providers add ${names[0]}${atFront ? '' : ' --first'}`;
      }
      ctx.err(`Not added: ${added.keyName} is not set.\n${next}`);
      return 1;
    }
    const others = names.filter((n) => n !== name), list = atFront ? [name, ...others] : [...others, name];
    saveProviders(ctx.env, list);
    ctx.out(`Added ${name}. Providers, in the order tried: ${list.join(', ')}. Saved in ${file}.`);
    for (const p of problems(added, loadEnv(ctx.env))) ctx.out(`Before ${name} can run a job: ${p.problem}.\nNext step: ${p.nextStep}`);
  }
  if (note) ctx.out(note);
  return 0;
}

// ctx: { env, out, err, load } can all be replaced in tests.
export async function main(argv, ctx = {}) {
  ctx = { env: process.env, out: (s) => console.log(s), err: (s) => console.error(s), load: loadOne, prepare, driver: loadDriver, liveTest: testProvider, tty: !!(process.stdin.isTTY && process.stdout.isTTY), input: () => makeInput(process.stdin, process.stdout), ...ctx };
  const json = argv.includes('--json');
  const atFront = argv.includes('--first');
  const [cmd, name, ...extra] = argv.filter((a) => a !== '--json' && a !== '--first');
  try {
    if (!cmd && !atFront) return await ls(ctx, json);
    if (cmd === 'test' && name && !extra.length && !atFront && Object.hasOwn(PROVIDERS, name)) return await test(name, json, ctx);
    if (name && !extra.length && !json && (cmd === 'add' || (cmd === 'rm' && !atFront))) return await change(cmd, name, atFront, ctx);
  } catch (e) {
    if (e.exitCode || e.code) { ctx.err(/\nNext step:/.test(e.message) ? e.message : `${e.message}\nNext step: cloudycloud providers`); return e.exitCode ?? 1; }
    // providerNames quotes the saved value in its message, which could be a pasted key.
    const why = /^Unknown CLOUDY_CLOUD_PROVIDER/.test(e.message) ? `Your provider setting holds a name that is not a provider. Known: ${KNOWN.join(', ')}.` : e.message;
    ctx.err(`${why}\nNext step: fix ${configFile(ctx.env)}, then run: cloudycloud providers`);
    return 1;
  }
  ctx.err(`${helpText('providers', true)}\nNext step: cloudycloud providers --help`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main(process.argv.slice(2)));
