#!/usr/bin/env node
// `cloudycloud servers ...`: rent bare-metal servers, and give them back. `due` is what the timer runs.
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { helpText } from './cli-help.mjs';
import { loadEnv } from './config.mjs';
import { clock, createServers, money } from './servers.mjs';
import { loadDriver, serverProviders } from './servers/index.mjs';
import { makeUi } from './ui.mjs';

const ask = async (q) => { const rl = createInterface({ input: process.stdin, output: process.stderr }); try { return /^y(es)?$/i.test((await rl.question(q)).trim()); } finally { rl.close(); } };
const wrong = (message, next) => Object.assign(new Error(`${message}\nNext step: ${next}`), { usage: true });

// Splits `NAME --flag value` into { pos, flags }. Only the flags in `known` are allowed; `true` marks one without a value.
function parse(args, known) {
  const pos = [], flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (!Object.hasOwn(known, k)) throw wrong('That option is not known.', 'cloudycloud servers --help');
    flags[k] = known[k] === true ? true : args[++i];
    if (flags[k] === undefined) throw wrong(`${a} needs a value.`, 'cloudycloud servers --help');
  }
  return { pos, flags };
}
const amount = (v, what) => { if (!/^\d{1,6}(\.\d{1,2})?$/.test(v ?? '')) throw wrong(`${what} is an amount such as 5 or 2.50.`, 'cloudycloud servers --help'); return Number(v); };
const hoursOf = (v) => { if (!/^[1-9]\d{0,2}$/.test(v ?? '') || Number(v) > 720) throw wrong('--hours is a whole number from 1 to 720.', 'cloudycloud servers --help'); return Number(v); };

// The servers part of `cloudycloud ls`.
export function serversText({ servers, problems }, ui, now = Date.now()) {
  const lines = [];
  const state = { order_unknown: 'order unknown', setting_up: 'setting up', setup_failed: 'setup failed' };
  if (servers.length) {
    lines.push('Servers', ui.table(['NAME', 'PROVIDER', 'TYPE', 'STATE', 'AGENTS', 'PRICE', 'SO FAR', 'GIVEN BACK'], servers.map((s) => (s.state === 'elsewhere'
      ? [s.name, s.provider, s.type ?? '', 'rented on another computer', '', '', '', '']
      : [s.name, s.provider, s.type ?? '', state[s.state] ?? s.state, s.used === undefined ? '' : `${s.used} of ${s.slots}`, s.hourly === null ? 'unknown' : `${s.currency} ${Number(s.hourly.toFixed(4))}/h`, s.soFar === null ? 'unknown' : `~${money(s.soFar, s.currency)}`, s.state === 'gone' ? '' : s.overdue ? 'overdue' : clock(s.returnAt, now)]))));
    for (const s of servers) {
      if (['order_unknown', 'ordering', 'setup_failed'].includes(s.state)) lines.push(`Next step for ${s.name}: cloudycloud servers resume ${s.name}`);
      else if (s.state !== 'gone' && (s.overdue || s.state === 'returning')) lines.push(`Next step for ${s.name}: cloudycloud servers release ${s.name}`);
      else if (s.state === 'elsewhere') lines.push(`To give ${s.name} back from here: cloudycloud servers release ${s.name} --elsewhere`);
    }
  }
  for (const p of problems) lines.push(`Could not check ${p.provider}: ${p.problem} A server there may still bill.`);
  return lines.join('\n');
}

export async function main(argv, ctx = {}) {
  const c = { env: process.env, out: (s) => console.log(s), err: (s) => console.error(s), tty: !!(process.stdin.isTTY && process.stdout.isTTY), ask, ...ctx };
  const [cmd, ...args] = argv, abort = new AbortController();
  const servers = c.servers ?? createServers(c.env, { out: c.out, tty: c.tty, ask: c.ask, signal: abort.signal });
  const stop = () => abort.abort();
  if (!c.servers) { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  const helped = 'cloudycloud servers types';
  let name;
  try {
    if (cmd === undefined || (cmd === '--json' && !args.length)) {
      const all = await servers.list();
      c.out(cmd ? JSON.stringify(all) : serversText(all, makeUi()) || `No rented servers.\nNext step: ${helped}`);
      return 0;
    }
    if (cmd === 'types') {
      const { pos, flags } = parse(args, { json: true });
      if (pos.length > 1) throw wrong('servers types takes one provider at most.', 'cloudycloud servers types');
      const env = loadEnv(c.env), names = pos.length ? pos : [];
      if (!pos.length) for (const n of serverProviders) { const d = await loadDriver(n, env).catch(() => undefined); if (d?.keyNames.every((k) => env[k])) names.push(n); }
      if (!names.length) throw Object.assign(new Error(`No server provider is added. Known: ${serverProviders.join(', ')}.\nNext step: cloudycloud providers add ${serverProviders[0]}`), { local: true });
      const all = await Promise.all(names.map((n) => servers.types(n).catch((e) => { if (names.length === 1) throw e; return { provider: n, problem: e.message, types: [] }; })));
      if (flags.json) { c.out(JSON.stringify({ providers: all })); return 0; }
      const ui = makeUi();
      for (const p of all) {
        if (p.problem) { c.out(`${p.provider}: ${p.problem}`); continue; }
        if (!p.types.length) { c.out(`${p.provider} has no suitable server in stock now.`); continue; }
        c.out(`${p.provider}   prices read just now; smallest charge ${p.minimumMinutes >= 60 ? `${p.minimumMinutes / 60} hour` : `${p.minimumMinutes} minute`}`);
        c.out(ui.table(['TYPE', 'CPU', 'MEMORY', 'AGENTS', 'PRICE', 'ONCE', 'WHERE'], p.types.map((t) => [t.type, `${t.cores} cores`, `${t.memoryGb} GB`, String(t.agents), t.price.hourly === null ? 'unknown' : `${p.currency} ${t.price.hourly}/h`, t.price.once === 0 ? '' : money(t.price.once, p.currency), t.regions.slice(0, 3).join(', ') + (t.regions.length > 3 ? ` and ${t.regions.length - 3} more` : '')])));
        c.out(`Next step: cloudycloud servers rent ${p.provider} --type ${p.types[0].type} --hours 4`);
      }
      return 0;
    }
    if (cmd === 'rent') {
      const { pos, flags } = parse(args, { type: 1, region: 1, hours: 1, 'max-cost': 1 });
      if (pos.length !== 1 || !serverProviders.includes(pos[0])) throw wrong(`servers rent needs one provider: ${serverProviders.join(', ')}.`, 'cloudycloud servers types');
      if (!flags.type) throw wrong('--type says which server to rent.', `cloudycloud servers types ${pos[0]}`);
      await servers.rent({ provider: pos[0], type: flags.type, region: flags.region, hours: hoursOf(flags.hours), maxCost: flags['max-cost'] === undefined ? undefined : amount(flags['max-cost'], '--max-cost') });
      return 0;
    }
    if (cmd === 'limit') {
      const { pos } = parse(args, {});
      if (pos.length && (pos.length !== 2 || !/^[A-Z]{3}$/.test(pos[1]))) throw wrong('servers limit takes an amount and a currency.', 'cloudycloud servers limit 10 USD');
      if (pos.length) servers.limit(amount(pos[0], 'The limit'), pos[1]); else servers.limit();
      return 0;
    }
    if (cmd === 'due' && !args.length) return await servers.due() ? 1 : 0;
    if (['resume', 'extend', 'release'].includes(cmd)) {
      const { pos, flags } = parse(args, { extend: { hours: 1, 'max-cost': 1 }, release: { elsewhere: true }, resume: {} }[cmd]);
      if (pos.length !== 1) throw wrong(`servers ${cmd} needs the name of one server.`, 'cloudycloud ls');
      [name] = pos;
      if (cmd === 'resume') await servers.resume(name);
      else if (cmd === 'extend') await servers.extend(name, hoursOf(flags.hours), flags['max-cost'] === undefined ? undefined : amount(flags['max-cost'], '--max-cost'));
      else if (flags.elsewhere) await servers.releaseElsewhere(name);
      else await servers.release(name);
      return 0;
    }
  } catch (e) {
    if (e.name === 'AbortError') { c.err('Stopped here. A server that was ordered still bills until it is given back.\nNext step: cloudycloud ls'); return 130; }
    c.err(e.message);
    return e.usage ? 2 : e.human ? 3 : 1;
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  c.err(helpText('servers'));
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main(process.argv.slice(2)));
