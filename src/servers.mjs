// Rents whole bare-metal servers and turns each into a host for sandboxes (host.mjs). A server bills until its provider confirms
// that it is gone, so: the record is written before the order, an order is sent once, and "returned" is only said when the
// provider no longer lists the server or anything that was ordered with it.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { installId, loadEnv, savedEnv } from './config.mjs';
import { dropHost, keys, missingKeys, saveHosts, useHosts } from './host-cli.mjs';
import { formatHosts, parseHosts, PORT, readCode, serversDir } from './hosts.mjs';
import { keepsKeysOff, listSet, loadOne } from './providers-cli.mjs';
import { providerNames } from './providers/index.mjs';
import { call, createProvider } from './providers/host.mjs';
import { installTimer, removeTimer } from './return-timer.mjs';
import { readServers, updateServers } from './servers-file.mjs';
import { loadDriver, serverProviders } from './servers/index.mjs';
import { knows, makeKey, sshRun } from './tunnel.mjs';

const MIN = 60_000, HOUR = 60 * MIN, MONTH = 30 * 24 * HOUR;
const EARLY_MS = 10 * MIN; // given back inside the last paid hour, not just after it
const FIND_MS = 2 * MIN, BOOT_MS = 90 * MIN, SSH_MS = 10 * MIN, SETUP_MS = 25 * MIN, WIPE_MS = 2 * MIN, GONE_MS = 10 * MIN;
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const fail = (message, next, extra) => Object.assign(new Error(next ? `${message}\nNext step: ${next}` : message), { local: true }, extra);
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
export const money = (n, currency) => (n === null || n === undefined ? 'unknown' : `${currency} ${n.toFixed(2)}`);
const perHour = (n, c) => (n === null ? 'unknown' : `${c} ${Number(n.toFixed(4))}`);
export function clock(iso, now) {
  const d = new Date(iso), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date(now).toDateString() ? `today at ${t}` : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} at ${t}`;
}
export const slotsFor = (t) => Math.max(1, Math.min(t.cores, Math.floor((t.memoryGb - 4) / 4)));
const hourlyTotal = (price) => { const parts = [price.hourly, ...price.extras.map((x) => x.hourly)]; return parts.includes(null) ? null : parts.reduce((a, b) => a + b, 0); };

// Everything that will be charged for `hours`, or null when a part of the price is not known.
export function planned(price, hours, minimumMinutes) {
  const hourly = hourlyTotal(price);
  return hourly === null || price.once === null ? null : price.once + hourly * Math.max(hours, Math.ceil(minimumMinutes / 60));
}
// Stands for this installation in the names of its servers.
const markerId = (env) => installId(env).replace(/[^0-9a-f]/gi, '').toLowerCase().padEnd(8, '0').slice(0, 8);

// deps can replace every outside effect in tests.
export function createServers(env = process.env, deps = {}) {
  const d = { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), out: (s) => console.log(s), driver: loadDriver, providers: serverProviders, ssh: sshRun, key: makeKey, installTimer, removeTimer, provider: createProvider, call, pkg: `cloudycloud@${VERSION}`, ask: async () => false, tty: false, signal: undefined, keys, ...deps };
  const settings = () => loadEnv(env);
  // The saved key wins over one in the shell: the timer that gives the server back only has the saved one.
  const driverOf = (name) => d.driver(name, { ...settings(), ...savedEnv(env) }, { signal: d.signal, sleep: d.sleep, now: d.now });
  const dirOf = (name) => join(serversDir(env), name);
  const get = (name) => readServers(env).servers.find((s) => s.name === name);
  const need = (name) => { const s = get(name); if (!s) throw fail('No rented server on this computer has that name.', 'cloudycloud ls'); return s; };
  // Changes a record, but only while it is in one of the states `from`: another program may be returning the server.
  const patch = (name, fields, from) => updateServers(env, (st) => {
    const s = st.servers.find((x) => x.name === name);
    if (!s || (from && !from.includes(s.state))) throw fail(`${name} was given back by another Cloudy Cloud program.`, 'cloudycloud ls');
    return Object.assign(s, fields);
  });
  const alive = ['ordering', 'order_unknown', 'setting_up', 'setup_failed', 'ready'];

  // ---- money ----

  const agentSpent = (st, currency) => st.spent.filter((x) => x.agent && x.currency === currency && d.now() - Date.parse(x.at) < MONTH).reduce((n, x) => n + x.planned, 0);
  function withinLimit(st, add, currency, nothing = 'Nothing was ordered.') {
    const limit = st.limit[currency] ?? 0, used = agentSpent(st, currency);
    if (used + add <= limit + 1e-9) return;
    const cmd = `cloudycloud servers limit ${Math.ceil(used + add)} ${currency}`;
    throw fail(`${nothing} ${limit ? `Coding agents may spend ${money(limit, currency)} on servers in 30 days, ${money(used, currency)} is already used, and this needs ${money(add, currency)}.` : 'Coding agents may not rent servers on this computer yet.'}\nTell the user: to allow this, run this in your terminal: ${cmd}`, cmd, { human: true });
  }

  // ---- rent ----

  async function types(provider) {
    const driver = await driverOf(provider), list = await driver.types();
    return { provider, currency: driver.currency, minimumMinutes: driver.minimumMinutes, types: list.map((t) => ({ ...t, agents: slotsFor(t) })).sort((a, b) => (a.price.hourly ?? Infinity) - (b.price.hourly ?? Infinity)) };
  }

  async function rent({ provider, type, region, hours, maxCost }) {
    const driver = await driverOf(provider);
    const absent = driver.keyNames.find((k) => !savedEnv(env)[k]);
    if (absent) throw fail(`Nothing was ordered. ${absent} is not saved on this computer, and it is needed to give the server back.`, `cloudycloud providers add ${provider}`);
    if (!d.tty && maxCost === undefined) throw fail('Nothing was ordered. Without a terminal, --max-cost says how much the server may cost.', `cloudycloud servers rent ${provider} --type ${type} --hours ${hours} --max-cost AMOUNT`);
    // A server that no job can use would only cost money, so this is checked first.
    const saved = savedEnv(env), names = listSet(saved) || settings().INSTABOX_API_KEY ? providerNames(saved) : [];
    if (names.length && !names.includes('host') && !keepsKeysOff(await loadOne(names[0], settings()))) throw fail(`Nothing was ordered. ${names[0]} puts your keys on its machines and a rented server does not, so one provider list cannot hold both.`, 'cloudycloud providers');

    if (d.tty) await d.keys({ env, out: d.out, tty: true, stdin: process.stdin, stdout: process.stdout }, { again: false });
    if (missingKeys(loadEnv(env)).length) throw fail('Nothing was ordered. Agents on a rented server need a GitHub token and a Claude token, and one is not saved on this computer.\nTell the user: run this in your terminal: cloudycloud host keys', 'cloudycloud host keys', { human: true });

    // One type can have a row, and a price, per region. The row must be the one of the region that is ordered.
    const look = async (at) => {
      const rows = (await driver.types()).filter((x) => x.type === type).sort((a, b) => (hourlyTotal(a.price) ?? Infinity) - (hourlyTotal(b.price) ?? Infinity));
      if (!rows.length) throw fail(`Nothing was ordered. ${provider} has no server of type ${type} in stock.`, `cloudycloud servers types ${provider}`);
      const t = at ? rows.find((x) => x.regions.includes(at)) : rows[0];
      if (!t) throw fail(`Nothing was ordered. ${type} is in stock in ${rows.flatMap((x) => x.regions).join(', ')}, not in ${at}.`, `cloudycloud servers types ${provider}`);
      return { t, total: planned(t.price, hours, driver.minimumMinutes) };
    };
    const { account } = await driver.check();
    let { t, total } = await look(region);
    const c = driver.currency, where = region ?? t.regions[0];
    if (!d.tty && total === null) throw fail('Nothing was ordered. A part of the price is not known, so only the user can agree to it.', `the user runs this in a terminal: cloudycloud servers rent ${provider} --type ${type} --hours ${hours}`, { human: true });
    const underMax = () => { if (maxCost !== undefined && (total === null || total > maxCost)) throw fail(`Nothing was ordered. The planned total is ${money(total, c)}, more than --max-cost ${maxCost}.`, `cloudycloud servers types ${provider}`); };
    underMax();
    if (!d.tty) withinLimit(readServers(env), total, c);
    const noneUnsure = (st) => {
      const unsure = st.servers.find((s) => s.provider === provider && ['ordering', 'order_unknown'].includes(s.state));
      if (unsure) throw fail(`Nothing was ordered. It is not known yet whether the earlier order ${unsure.name} went through.`, `cloudycloud servers resume ${unsure.name}`);
    };
    noneUnsure(readServers(env));

    const back = () => new Date(d.now() + hours * HOUR - EARLY_MS).toISOString();
    const least = driver.minimumMinutes >= 60 ? `${driver.minimumMinutes / 60} hour` : `${driver.minimumMinutes} minute`;
    d.out([`Rent 1 server from ${provider}`,
      `  Type            ${t.type}: ${t.cores} cores, ${t.memoryGb} GB, room for ${slotsFor(t)} agents, in ${where}`,
      `  Billed to       ${account}`,
      `  Price           ${perHour(t.price.hourly, c)} per hour, smallest charge ${least}${/^1 /.test(least) ? '' : 's'}`,
      ...t.price.extras.map((x) => `  ${x.name.padEnd(15)} ${x.hourly === null ? 'billed on top, not in the total' : `${perHour(x.hourly, c)} per hour`}`),
      ...(t.price.once !== 0 ? [`  Once            ${money(t.price.once, c)}`] : []),
      `  Planned total   ${money(total, c)} for ${hours} hour${hours > 1 ? 's' : ''}`,
      `  Given back      ${clock(back(), d.now())}, by this computer`,
      `If this computer is asleep, off or offline then, the server keeps billing ${perHour(hourlyTotal(t.price), c)} per hour until Cloudy Cloud next runs here.`].join('\n'));
    if (d.tty && !await d.ask('Rent it? [y/N] ')) throw fail('Nothing was ordered.');

    const seen = total, price = JSON.stringify(t.price); // the answer may have taken a while
    ({ t, total } = await look(where));
    if (JSON.stringify(t.price) !== price) {
      if (d.tty) throw fail(`Nothing was ordered. The price just changed${total === seen ? '' : ` from ${money(seen, c)} to ${money(total, c)}`}.`, 'run the same command again');
      underMax();
      if (total === null) throw fail('Nothing was ordered. A part of the price is no longer known.', `cloudycloud servers types ${provider}`);
    }

    const id = randomBytes(4).toString('hex'), name = `${provider}-${id.slice(0, 4)}`, marker = `cc-${markerId(env)}-${id}`;
    const orderedAt = new Date(d.now()).toISOString();
    let record;
    updateServers(env, (st) => {
      noneUnsure(st); // both again: another agent may have rented meanwhile
      if (!d.tty) withinLimit(st, total, c);
      if (st.servers.some((s) => s.name === name)) throw fail('Nothing was ordered. The new name is already in use.', 'run the same command again');
      record = { name, provider, marker, type, region: where, account, slots: slotsFor(t), state: 'ordering', orderedAt, returnAt: back(), price: t.price, currency: c, planned: total };
      st.servers.push(record);
      st.spent = [...st.spent.filter((x) => d.now() - Date.parse(x.at) < MONTH), { at: orderedAt, name, planned: total ?? 0, currency: c, ...(!d.tty && { agent: true }) }];
    });
    const undo = () => { updateServers(env, (st) => { st.servers = st.servers.filter((s) => s.name !== name); st.spent = st.spent.filter((x) => x.name !== name || x.at !== orderedAt); }); rmSync(dirOf(name), { recursive: true, force: true }); };
    let sshPublicKey;
    try { sshPublicKey = await d.key(dirOf(name)); } catch (e) { undo(); throw fail(`Nothing was ordered. An SSH key could not be made: ${e.message}`, 'install OpenSSH, then run the same command again'); }
    // After the record, because a timer that finds no record removes itself.
    try { await d.installTimer(env); } catch (e) {
      const alone = d.tty && await d.ask(`${e.message}\nRent it anyway, and give it back yourself with: cloudycloud servers release ${name}? [y/N] `);
      if (!alone) { undo(); throw fail(`Nothing was ordered. ${e.message}`, d.tty ? undefined : 'the user rents the server in a terminal and gives it back by hand', { human: true }); }
    }
    // This program may have been asleep since the question. Then the price is old, and the record may be gone.
    if (d.now() - Date.parse(orderedAt) > 10 * MIN || !get(name)) { undo(); await lastOneOut(); throw fail('Nothing was ordered. This took too long after the price was shown.', 'run the same command again'); }
    // Whatever happened to the record while the order was sent, a server that may bill has one.
    const keep = (fields) => updateServers(env, (st) => { const s = st.servers.find((x) => x.name === name); if (s) Object.assign(s, fields, s.state === 'returning' && { state: s.state }); else st.servers.push({ ...record, ...fields }); });
    let ordered;
    try { ordered = await driver.order({ marker, type, region: where, sshPublicKey, returnAt: back() }); } catch (e) {
      if (e.ordered === false) { undo(); await lastOneOut(); throw fail(`Nothing was ordered. ${e.message}`, /Next step:/.test(e.message) ? undefined : `cloudycloud servers types ${provider}`); }
      keep({ state: 'order_unknown' });
    }
    if (ordered) {
      keep({ id: ordered.id, state: 'setting_up' });
      d.out(`Ordered ${name}. It bills from now.`);
    }
    return setUp(name);
  }

  // ---- from ordered to ready ----

  async function until(ms, every, step) {
    for (const end = d.now() + ms; ;) {
      if (d.signal?.aborted) throw aborted();
      const r = await step();
      if (r) return r;
      if (d.now() >= end) return undefined;
      await d.sleep(every);
    }
  }
  const since = (t) => { const s = Math.round((d.now() - t) / 1000); return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`; };

  async function findOrder(name) {
    const s = need(name), driver = await driverOf(s.provider);
    let error;
    const found = await until(FIND_MS, 10_000, async () => { try { error = undefined; return await driver.find(s.marker, s.region); } catch (e) { if (e.name === 'AbortError') throw e; error = e; return undefined; } });
    if (found) return patch(name, { id: found.id, state: 'setting_up' }, ['ordering', 'order_unknown']);
    throw fail(`We could not tell whether ${s.provider} accepted the order. It may be billing.${error ? `\n${error.message.split('\n')[0]}` : ''}\nThe next step looks for it and never orders a second one. To give it back instead: cloudycloud servers release ${name}`, `cloudycloud servers resume ${name}`);
  }

  async function setUp(name) {
    let s = need(name);
    try {
      if (s.state === 'returning') throw fail(`${name} is being given back.`, `cloudycloud servers release ${name}`);
      if (['ordering', 'order_unknown'].includes(s.state)) s = await findOrder(name);
      if (Date.parse(s.returnAt) - d.now() < 20 * MIN) throw fail(`${name} is given back ${clock(s.returnAt, d.now())}, too soon to set it up.`, `cloudycloud servers extend ${name} --hours 1`);
      const driver = await driverOf(s.provider);
      let t = d.now();
      const up = await until(BOOT_MS, 15_000, async () => {
        let now;
        try { now = await driver.get(s.id); } catch (e) { if (e.code !== 'transient' && e.code !== 'rate_limited') throw e; return undefined; }
        if (!now && d.now() - Date.parse(s.orderedAt) > FIND_MS) throw fail(`${s.provider} no longer lists ${name}.`, `cloudycloud servers release ${name}`);
        if (now?.state === 'failed') throw fail(`${s.provider} could not start ${name}. It may bill.`, `cloudycloud servers release ${name}`);
        return now?.state === 'running' && now.address ? now : undefined;
      });
      if (!up) throw fail(`${name} did not start within 90 minutes. It bills.`, `cloudycloud servers release ${name}`);
      s = patch(name, { address: up.address }, alive);
      d.out(`  server is up       ${since(t)}`);

      t = d.now();
      const target = { user: driver.sshUser, address: up.address, dir: dirOf(name) };
      const code = await bootstrap(name, target, s.slots);
      d.out(`  host installed     ${since(t)}`);
      t = d.now();
      await register(name, target, code);
      patch(name, { state: 'ready' }, alive);
      await d.installTimer(env).catch((e) => d.out(`${e.message}\nGive ${name} back yourself: cloudycloud servers release ${name}`)); // another program that returned the last server may have removed it
      d.out(`  test sandbox       ${since(t)}`);
      d.out(`Ready: ${name} runs up to ${s.slots} agents at once and is given back ${clock(s.returnAt, d.now())}.`);
      await useHosts({ env, out: d.out });
      d.out(`Give it back early: cloudycloud servers release ${name}`);
      return get(name);
    } catch (e) {
      const now = get(name);
      if (e.name === 'AbortError' || !now || ['ordering', 'order_unknown', 'returning'].includes(now.state)) throw e;
      patch(name, { state: 'setup_failed' }, alive);
      if (e.local) throw e;
      throw fail(`${name} could not be set up: ${e.message.replace(/\nNext step:.*/s, '')}\nIt bills until it is given back. To give it back: cloudycloud servers release ${name}`, `cloudycloud servers resume ${name}`);
    }
  }

  async function bootstrap(name, target, slots) {
    const script = readFileSync(new URL('./servers/bootstrap.sh', import.meta.url), 'utf8');
    // A running server may not take connections yet. Until the first sign-in works, the identity it shows is not kept: an
    // installer can answer at the same address first.
    // Each program checks into its own file, so one that fails cannot remove what another one confirmed.
    const known = knows(target.dir), first = known ? target : { ...target, knownHosts: `known_hosts.${process.pid}` };
    let error;
    const ready = await until(SSH_MS, 10_000, async () => {
      try { const r = await d.ssh(first, 'true', { name, timeoutMs: 30_000, signal: d.signal }); if (r.code === 0) return true; error = new Error(r.stderr); } catch (e) { if (e.name === 'AbortError' || e.code === 'no_ssh' || (known && e.code === 'host_changed')) throw e; error = e; }
      if (!known) rmSync(join(target.dir, first.knownHosts), { force: true });
      return undefined;
    });
    if (!ready) throw error;
    if (!known) { if (knows(target.dir)) rmSync(join(target.dir, first.knownHosts), { force: true }); else renameSync(join(target.dir, first.knownHosts), join(target.dir, 'known_hosts')); }
    let code, problem;
    const r = await d.ssh(target, `${target.user === 'root' ? '' : 'sudo -n '}sh -s -- ${slots} '${d.pkg}'`, { name, input: script, timeoutMs: SETUP_MS, signal: d.signal, onLine: (l) => {
      if (l.startsWith('error ')) problem = l.slice(6);
      if (l.startsWith('code ')) { try { code = JSON.parse(l.slice(5)).code; } catch { /* reported below */ } }
    } });
    if (r.code !== 0 || !code) throw new Error(problem ?? `the setup ended with code ${r.code}: ${r.stderr.trim().slice(-200)}`);
    return code;
  }

  async function register(name, target, code) {
    const at = readCode(code);
    if (!at) throw new Error('the server sent no registration code');
    const host = { name, address: target.address, port: PORT, ssh: { user: target.user, address: target.address, dir: target.dir } };
    const { key } = await d.call(host, 'POST', '/v1/register', { json: { secret: at.secret, client: hostname().split('.')[0] } });
    const entry = { ...host, key };
    const box = await d.provider({ ...settings(), CLOUDY_CLOUD_HOSTS: formatHosts([entry]) }).create({ labels: { purpose: 'cloudy-cloud', role: 'host-test' }, ttlSeconds: 600, includeGithubToken: false });
    try { await box.commands.run('git --version', { timeoutMs: 60_000 }); } finally { await box.kill(); }
    updateServers(env, (st) => {
      if (!alive.includes(st.servers.find((s) => s.name === name)?.state)) throw fail(`${name} was given back by another Cloudy Cloud program.`, 'cloudycloud ls');
      saveHosts({ env }, [...parseHosts(savedEnv(env)).filter((h) => h.name !== name), entry]);
    });
  }

  // ---- give back ----

  const forget = (name) => { updateServers(env, (st) => { dropHost({ env }, name); st.servers = st.servers.filter((s) => s.name !== name); }); rmSync(dirOf(name), { recursive: true, force: true }); };
  async function lastOneOut() { if (!readServers(env).servers.length) await d.removeTimer(env); }

  // To the key of another account every server of this one looks gone.
  async function otherAccount(driver, s) {
    const { account } = s.account ? await driver.check() : {};
    return s.account && account !== s.account ? `The saved key is for the account "${account}", but the server was rented with "${s.account}".` : undefined;
  }

  // Resolves true once the provider confirms that nothing bills. The record stays until then. false: the order was never found.
  async function giveBack(name, { gone = false, ifDue = false } = {}) {
    let s = updateServers(env, (st) => {
      const x = st.servers.find((y) => y.name === name);
      if (!x) throw fail('No rented server on this computer has that name.', 'cloudycloud ls');
      if (ifDue && !isDue(x)) return undefined; // kept longer since the list was read
      dropHost({ env }, name);
      return Object.assign(x, { state: 'returning' });
    });
    if (!s) return false;
    const driver = await driverOf(s.provider);
    if (!s.id) {
      const found = await driver.find(s.marker, s.region);
      if (!found) {
        // A complete list without it, an hour after the order or on the user's word, means that it was never ordered.
        if (gone || d.now() - Date.parse(s.orderedAt) > HOUR) {
          const other = await otherAccount(driver, s);
          if (other) throw fail(`${other} It may still bill, so its record is kept.`, `cloudycloud providers add ${s.provider}`);
          forget(name);
          return true;
        }
        patch(name, { state: 'order_unknown' });
        return false;
      }
      s = patch(name, { id: found.id });
    }
    // Only the disk of our own server is erased: the user may have renamed it at the provider to keep it.
    const ours = s.address && knows(dirOf(name)) && (await driver.get(s.id).catch(() => undefined))?.marker === s.marker;
    if (ours) {
      // Your code was on this disk. A server that does not answer is returned anyway, because it bills.
      const wipe = 'systemctl disable cloudycloud-host; systemctl kill --signal=KILL cloudycloud-host; systemctl stop cloudycloud-host; sleep 1; rm -rf /home/cloudycloud && sync';
      const r = await d.ssh({ user: driver.sshUser, address: s.address, dir: dirOf(name) }, `${driver.sshUser === 'root' ? '' : 'sudo -n '}sh -c '${wipe}'`, { name, timeoutMs: WIPE_MS }).catch(() => undefined);
      if (r?.code !== 0) d.out(`The disk of ${name} could not be cleaned before the return.`);
    }
    let problem;
    const done = await until(GONE_MS, 10_000, async () => {
      try {
        problem = undefined;
        const now = await driver.get(s.id);
        if (now && now.marker !== s.marker) { problem = `The server with its id at ${s.provider} does not carry the name that Cloudy Cloud gave it, so it was left alone.`; return undefined; }
        await driver.release(s.id);
        const server = await driver.get(s.id), left = await driver.leftovers({ id: s.id, marker: s.marker });
        if (!server && !left.length) {
          const other = await otherAccount(driver, s);
          if (!other) return true;
          problem = other;
          return undefined;
        }
        problem = server ? `${s.provider} accepted the return but still lists the server.` : `The server is gone, but ${left.map((x) => `${x.kind} ${x.id}`).join(' and ')} may still bill.`;
      } catch (e) { if (e.name === 'AbortError') throw e; problem = e.message.split('\n')[0]; }
      return undefined;
    });
    if (!done) throw fail(`${name} is not confirmed as returned, so it may bill. ${problem ?? ''}\nThis computer tries again every 5 minutes. If it keeps failing, the user can delete the server on the page of ${s.provider}.`, `cloudycloud servers release ${name}`);
    forget(name);
    return true;
  }

  async function agentsOn(name) {
    const rows = await d.provider(settings()).list({ purpose: 'cloudy-cloud' }, { onError: (e) => { if (e.host === name) throw e; } });
    return rows.filter((r) => r.id.startsWith(`${name}_`) && r.labels?.role !== 'host-test');
  }

  async function release(name) {
    const s = need(name);
    // Registered means that agents may run there, also when a later setup failed.
    if (s.state !== 'returning' && parseHosts(savedEnv(env)).some((h) => h.name === name)) {
      let running, unknown;
      try { running = await agentsOn(name); } catch { unknown = true; }
      if (unknown || running.length) {
        const what = unknown ? `${name} does not answer, so its agents cannot be listed.` : `${running.length} agent${running.length > 1 ? 's are' : ' is'} running on ${name}: ${running.map((r) => r.labels?.agent ?? r.name).join(', ')}. Work that is not pushed is lost.`;
        if (!d.tty) throw fail(`Nothing was changed. ${what}\nTell the user: to give ${name} back now, run this in your terminal: cloudycloud servers release ${name}`, unknown ? `cloudycloud servers resume ${name}` : 'wait for the agents to finish, then run the same command again', { human: true });
        d.out(what);
      }
    }
    if (d.tty && !await d.ask(`Give ${name} back now? [y/N] `)) throw fail(`Nothing was changed. ${name} still bills.`);
    let ok = await giveBack(name);
    if (!ok) {
      d.out(`${s.provider} does not list ${name}, but the order was sent less than an hour ago and may still appear.`);
      if (d.tty && await d.ask(`Does the page of ${s.provider} show no such server either? [y/N] `)) ok = await giveBack(name, { gone: true });
      if (!ok) throw fail(`${name} may be billing.`, `cloudycloud servers release ${name}`);
    }
    d.out(`Returned ${name}: ${s.provider} no longer lists it, so its billing stopped.`);
    await lastOneOut();
  }

  // A server that another computer with the same account rented, or one whose record was lost. `marker` names it exactly.
  async function releaseElsewhere(marker) {
    if (!d.tty) throw fail('Nothing was changed. That server was rented on another computer, and its agents cannot be seen from here.', `the user runs this in a terminal: cloudycloud servers release ${marker} --elsewhere`, { human: true });
    if (readServers(env).servers.some((s) => s.marker === marker || s.name === marker)) throw fail('That server was rented on this computer.', 'cloudycloud ls');
    for (const { provider, currency, rows, error } of await everywhere()) {
      if (error) { d.out(`Could not check ${provider}: ${error.message.split('\n')[0]}`); continue; }
      const s = rows.find((r) => r.marker === marker);
      if (!s) continue;
      d.out(`${provider} server ${s.id}, ${s.type} in ${s.region}, rented ${s.createdAt ?? 'at an unknown time'}. Its running agents cannot be seen from here, and their work is lost.`);
      if (!await d.ask('Give it back now? [y/N] ')) throw fail('Nothing was changed. The server still bills.');
      const now = new Date(d.now()).toISOString(), { account } = await (await driverOf(provider)).check();
      updateServers(env, (st) => { st.servers.push({ name: marker, provider, marker, account, id: s.id, type: s.type, region: s.region, state: 'returning', orderedAt: s.createdAt ?? now, returnAt: now, currency, price: { hourly: null, once: null, extras: [] }, planned: null }); });
      await d.installTimer(env).catch(() => {}); // tries again if this return is not confirmed
      await giveBack(marker);
      d.out(`Returned ${marker}: ${provider} no longer lists it, so its billing stopped.`);
      return lastOneOut();
    }
    throw fail('No server with that name was found at the providers that could be checked.', 'cloudycloud ls');
  }

  // Run by the timer: returns what is due and tries again what was not confirmed. One failure does not stop the others.
  // All at once: one that takes long must not push the others into another paid hour.
  const isDue = (s) => s.state === 'returning' || Date.parse(s.returnAt) <= d.now();
  async function due() {
    let bad = 0;
    await Promise.all(readServers(env).servers.filter(isDue).map(async (s) => {
      const at = new Date(d.now()).toISOString();
      try { if (await giveBack(s.name, { ifDue: true })) d.out(`${at} returned ${s.name}`); } catch (e) { bad++; d.out(`${at} ${s.name}: ${e.message}`); }
    }));
    await lastOneOut();
    return bad;
  }

  async function extend(name, hours, maxCost) {
    const s = need(name);
    if (s.state === 'returning') throw fail(`${name} is being given back.`, 'cloudycloud ls');
    const t = (await (await driverOf(s.provider)).types()).find((x) => x.type === s.type && x.regions.includes(s.region)); // absent when the type is out of stock
    const hourly = hourlyTotal(t?.price ?? s.price), more = hourly === null ? null : hourly * hours;
    const total = more === null || s.planned === null ? null : s.planned + more, returnAt = new Date(Date.parse(s.returnAt) + hours * HOUR).toISOString();
    d.out(`${name} is given back ${clock(returnAt, d.now())} instead of ${clock(s.returnAt, d.now())}.\nPlanned total since the order: ${money(total, s.currency)}, ${money(more, s.currency)} more.\nAgents that already run there keep their old end time. New ones get the new one.`);
    if (d.tty) { if (!await d.ask('Keep it longer? [y/N] ')) throw fail('Nothing was changed.'); }
    else {
      if (maxCost === undefined) throw fail('Nothing was changed. Without a terminal, --max-cost says how much the server may cost since its order.', `cloudycloud servers extend ${name} --hours ${hours} --max-cost AMOUNT`);
      if (total === null || total > maxCost) throw fail(`Nothing was changed. The planned total is ${money(total, s.currency)}, more than --max-cost ${maxCost}.`, 'cloudycloud ls');
    }
    updateServers(env, (st) => {
      const x = st.servers.find((y) => y.name === name && y.state !== 'returning' && y.returnAt === s.returnAt);
      if (!x) throw fail(`${name} was changed by another Cloudy Cloud program.`, 'cloudycloud ls');
      if (!d.tty) withinLimit(st, more, s.currency, 'Nothing was changed.');
      Object.assign(x, { returnAt, planned: total });
      st.spent.push({ at: new Date(d.now()).toISOString(), name, planned: more ?? 0, currency: s.currency, ...(!d.tty && { agent: true }) });
    });
    d.out(`Saved. ${name} is given back ${clock(returnAt, d.now())}.`);
  }

  function limit(amount, currency) {
    if (amount === undefined) {
      const st = readServers(env), all = Object.entries(st.limit);
      d.out(all.length ? all.map(([c, n]) => `Coding agents may spend ${money(n, c)} on servers in 30 days. Used: ${money(agentSpent(st, c), c)}.`).join('\n') : 'Coding agents may not rent servers on this computer.\nNext step: cloudycloud servers limit 10 USD');
      return;
    }
    const cmd = `cloudycloud servers limit ${amount} ${currency}`;
    if (!d.tty) throw fail(`Nothing was changed. Only the user can set this limit.\nTell the user: run this in your terminal: ${cmd}`, cmd, { human: true });
    updateServers(env, (st) => { st.limit[currency] = amount; });
    d.out(`Coding agents may now spend up to ${money(amount, currency)} on servers in 30 days.`);
  }

  // ---- look ----

  // What every server provider with a saved key says, with the reason when one could not be asked.
  async function everywhere() {
    const e = settings();
    const drivers = (await Promise.all(d.providers.map(async (n) => { try { return await driverOf(n); } catch { return undefined; } }))).filter((x) => x?.keyNames.every((k) => e[k]));
    return Promise.all(drivers.map(async (x) => { const at = { provider: x.name, currency: x.currency, rows: [] }; try { return { ...at, rows: await x.list() }; } catch (error) { return { ...at, error }; } }));
  }

  // { servers, problems }. A server that its provider confirms as gone is shown once as `gone`.
  async function list() {
    const rented = parseHosts(settings()).some((h) => h.ssh);
    const [asked, { up }] = await Promise.all([everywhere(), rented ? d.provider(settings()).survey().catch(() => ({ up: [] })) : { up: [] }]);
    const mine = readServers(env).servers, servers = [];
    const problems = asked.filter((a) => a.error).map((a) => ({ provider: a.provider, problem: a.error.message.split('\n')[0] }));
    for (const s of mine) {
      const a = asked.find((x) => x.provider === s.provider);
      let state = s.state;
      if (s.id && s.state === 'ready' && a && !a.error && !a.rows.some((r) => r.marker === s.marker)) {
        // An address or a disk can bill after the server itself is gone. Then the timer keeps trying to return the rest.
        const bills = await driverOf(s.provider).then(async (x) => await x.get(s.id) ? 'ready' : (await x.leftovers({ id: s.id, marker: s.marker })).length ? 'returning' : await otherAccount(x, s) ? 'ready' : undefined).catch(() => 'ready');
        if (bills === 'returning') patch(s.name, { state: 'returning' }, ['ready']);
        else if (!bills) forget(s.name);
        state = bills ?? 'gone';
      }
      if (!a && !problems.some((p) => p.provider === s.provider)) problems.push({ provider: s.provider, problem: 'its key is not saved here.' });
      const hourly = hourlyTotal(s.price), hours = Math.max(1, Math.ceil((d.now() - Date.parse(s.orderedAt)) / HOUR));
      servers.push({ name: s.name, provider: s.provider, type: s.type, region: s.region, state, slots: s.slots, used: up.find((x) => x.host.name === s.name)?.used, currency: s.currency, hourly, soFar: hourly === null ? null : hours * hourly + (s.price.once ?? 0), returnAt: s.returnAt, overdue: Date.parse(s.returnAt) < d.now() });
    }
    for (const a of asked) for (const r of a.rows) if (!mine.some((s) => s.marker === r.marker)) servers.push({ name: r.marker, provider: a.provider, type: r.type, region: r.region, state: 'elsewhere', createdAt: r.createdAt });
    return { servers, problems };
  }

  return { types, rent, resume: setUp, release, releaseElsewhere, extend, limit, due, list };
}
