// Renting, setting up and returning servers, with a fake provider, a fake SSH and a fake clock.
import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeCode, parseHosts, serversDir } from '../src/hosts.mjs';
import { plist, timerName, units } from '../src/return-timer.mjs';
import { main, serversText } from '../src/servers-cli.mjs';
import { readServers, roomUntil, stillBills, updateServers } from '../src/servers-file.mjs';
import { createServers, planned } from '../src/servers.mjs';
import { makeUi } from '../src/ui.mjs';

const HOUR = 3_600_000, START = Date.parse('2026-12-27T12:00:00Z');
const oops = (code, message, x) => Object.assign(new Error(message), { code }, x);

// One computer (env, records) and one provider account. `make(over)` is one run of the program; runs share the computer.
function world({ key = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-servers-')), env = { CLOUDY_CLOUD_CONFIG: join(dir, 'env'), PATH: process.env.PATH };
  writeFileSync(env.CLOUDY_CLOUD_CONFIG, `${key ? 'FAKE_API_KEY=k\n' : ''}GH_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaaa\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaaaa\n`);
  const w = { env, dir, now: START, out: [], orders: 0, servers: new Map(), timer: 0, ssh: [], agents: [], price: 0.5, extras: [], once: 0, regions: ['ams', 'fra'], left: [], boxes: 0, killed: 0, limitSeen: [] };
  w.driver = {
    name: 'fake', currency: 'USD', minimumMinutes: 60, sshUser: 'root', keyNames: ['FAKE_API_KEY'],
    check: async () => ({ account: 'Ada' }),
    types: async () => (w.regions.length ? [{ type: 'small', regions: w.regions, cores: 4, memoryGb: 32, diskGb: 500, price: { hourly: w.price, once: w.once, extras: w.extras } }] : []),
    order: async (o) => { w.orders++; assert.ok(readServers(env).servers.some((s) => s.marker === o.marker), 'the record comes before the order'); assert.ok(w.timer, 'the timer comes before the order'); if (w.orderFails) throw w.orderFails; const id = `srv-${w.orders}`; w.servers.set(id, { id, marker: o.marker, type: o.type, region: o.region, address: '203.0.113.7', state: 'running', createdAt: '2026-12-27T12:00:00Z' }); if (w.answerLost) throw oops('transient', 'lost'); return { id }; },
    find: async (m) => { if (w.findFails) throw w.findFails; return [...w.servers.values()].find((s) => s.marker === m); },
    get: async (id) => { if (w.getFails) throw w.getFails; return w.servers.get(id); },
    list: async () => { if (w.listFails) throw w.listFails; return [...w.servers.values()]; },
    release: async (id) => { if (w.releaseFails) throw w.releaseFails; w.servers.delete(id); },
    leftovers: async () => w.left,
  };
  w.make = (over = {}) => createServers(env, {
    now: () => w.now, sleep: async (ms) => { w.now += ms; }, out: (s) => w.out.push(s), driver: async () => w.driver, providers: ['fake'], pkg: 'cloudycloud@test',
    installTimer: async () => { if (w.timerFails) throw new Error('no launchd'); w.timer++; }, removeTimer: async () => { w.timer = 0; },
    key: async (d) => { const { mkdirSync } = await import('node:fs'); mkdirSync(d, { recursive: true }); return 'ssh-ed25519 AAAA cloudycloud'; },
    ssh: async (target, command, o) => {
      w.ssh.push(command);
      if (w.sshFails?.(command)) throw oops('transient', 'cannot be reached');
      if (command === 'true') { writeFileSync(join(target.dir, target.knownHosts ?? 'known_hosts'), 'x'); return { code: 0, stdout: '', stderr: '' }; }
      if (command.startsWith('sh -s')) { if (w.setupError) { o.onLine(`error ${w.setupError}`); return { code: 1, stdout: '', stderr: '' }; } o.onLine('step check'); o.onLine(`code ${JSON.stringify({ code: makeCode('127.0.0.1', 7717).code })}`); }
      return { code: 0, stdout: '', stderr: '' };
    },
    call: async () => ({ key: `cch_${'a'.repeat(43)}` }),
    provider: () => ({ create: async () => { w.boxes++; if (w.boxFails) throw new Error('no box'); return { commands: { run: async () => ({}) }, kill: async () => { w.killed++; } }; }, list: async () => { if (w.hostDown) throw new Error('down'); return w.agents; }, survey: async () => ({ up: [{ host: { name: readServers(env).servers[0]?.name }, used: 2 }] }) }),
    ...over,
  });
  w.limit = (n) => updateServers(env, (s) => { s.limit.USD = n; });
  w.records = () => readServers(env).servers;
  w.hosts = () => parseHosts(Object.fromEntries(readFileSync(env.CLOUDY_CLOUD_CONFIG, 'utf8').split('\n').filter(Boolean).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^'|'$/g, '')]; })));
  return w;
}
const ask = { provider: 'fake', type: 'small', hours: 4 };
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
const yes = { tty: true, ask: async () => true };
const guided = (e) => { assert.match(e.message, /Next step: /); return e; };

test('the planned total counts the smallest charge, one-time charges and extras, and is unknown when a part is', () => {
  const p = { hourly: 0.5, once: 3, extras: [{ name: 'IPv4', hourly: 0.1 }] };
  assert.equal(planned(p, 4, 60).toFixed(2), '5.40');
  assert.equal(planned(p, 1, 180).toFixed(2), '4.80');
  assert.equal(planned({ ...p, extras: [{ name: 'IPv4', hourly: null }] }, 4, 60), null);
  assert.equal(planned({ ...p, once: null }, 4, 60), null);
});

test('rent: order, set up, test sandbox, registered as a host; release: gone, forgotten, timer removed', async () => {
  const w = world(), s = w.make(yes);
  await s.rent(ask);
  const [r] = w.records();
  assert.equal(r.state, 'ready');
  assert.match(r.marker, /^cc-[0-9a-f]{8}-[0-9a-f]{8}$/);
  assert.equal(Date.parse(r.returnAt), START + 4 * HOUR - 600_000);
  assert.equal(w.boxes, 1); assert.equal(w.killed, 1);
  const [h] = w.hosts();
  assert.deepEqual([h.name, h.address, h.port, h.ssh.user], [r.name, '203.0.113.7', 7717, 'root']);
  assert.match(readFileSync(w.env.CLOUDY_CLOUD_CONFIG, 'utf8'), /CLOUDY_CLOUD_PROVIDER='?host/);
  const text = w.out.join('\n');
  assert.match(text, /Billed to +Ada/); assert.match(text, /Planned total +USD 2\.00 for 4 hours/); assert.match(text, /asleep, off or offline/);
  assert.doesNotMatch(text, /cch_/);
  await s.release(r.name);
  assert.equal(w.servers.size, 0); assert.deepEqual(w.records(), []); assert.equal(w.timer, 0);
  assert.deepEqual(w.hosts(), []); assert.ok(!existsSync(join(serversDir(w.env), r.name)));
  assert.match(w.ssh.at(-1), /rm -rf \/home\/cloudycloud/);
});

test('without a terminal: --max-cost, a limit set by the user, and a known price are all needed', async () => {
  const w = world(), s = w.make();
  assert.match(guided(await thrown(s.rent(ask))).message, /--max-cost/);
  const e = guided(await thrown(s.rent({ ...ask, maxCost: 5 })));
  assert.equal(e.human, true); assert.match(e.message, /Tell the user: .*cloudycloud servers limit 2 USD/);
  assert.equal(guided(await thrown((async () => s.limit(10, 'USD'))())).human, true);
  w.limit(3);
  assert.match(guided(await thrown(s.rent({ ...ask, maxCost: 1.99 }))).message, /more than --max-cost/);
  w.extras = [{ name: 'IPv4', hourly: null }];
  assert.equal(guided(await thrown(s.rent({ ...ask, maxCost: 5 }))).human, true);
  w.extras = [];
  assert.equal(w.orders, 0); assert.deepEqual(w.records(), []);
  await s.rent({ ...ask, maxCost: 5 });
  assert.match((await thrown(s.rent({ ...ask, maxCost: 5 }))).message, /USD 2\.00 is already used/); // 2 + 2 > 3
  assert.equal(w.orders, 1);
  await s.release(w.records()[0].name);
  assert.match((await thrown(s.rent({ ...ask, maxCost: 5 }))).message, /already used/); // returning does not give the money back
  w.now += 31 * 24 * HOUR;
  await s.rent({ ...ask, maxCost: 5 });
  assert.equal(w.orders, 2);
});

test('nothing is ordered when a check before the order fails', async () => {
  for (const [set, want] of [
    [(w) => { w.regions = []; }, /in stock/], [(w) => { w.timerFails = true; }, /no launchd/],
  ]) {
    const w = world(); w.limit(100); set(w);
    assert.match(guided(await thrown(w.make().rent({ ...ask, maxCost: 50 }))).message, want);
    assert.equal(w.orders, 0); assert.deepEqual(w.records(), []); assert.deepEqual(readServers(w.env).spent, []);
  }
  const noKey = world({ key: false });
  assert.match(guided(await thrown(noKey.make(yes).rent(ask))).message, /providers add fake/);
  const noGit = world(); writeFileSync(noGit.env.CLOUDY_CLOUD_CONFIG, 'FAKE_API_KEY=k\n'); noGit.limit(9);
  assert.match(guided(await thrown(noGit.make().rent({ ...ask, maxCost: 5 }))).message, /cloudycloud host keys/); assert.equal(noGit.orders, 0);
  const no = world();
  await thrown(no.make({ tty: true, ask: async () => false }).rent(ask));
  assert.equal(no.orders, 0); assert.deepEqual(no.records(), []);
  const moved = world(); // the price changes while the question is open
  assert.match((await thrown(moved.make({ tty: true, ask: async () => { moved.price = 0.9; return true; } }).rent(ask))).message, /price just changed/);
  assert.equal(moved.orders, 0);
});

test('a type with a price per region is ordered at the price of the region that was shown', async () => {
  const go = async (region) => {
    const w = world(), [row] = await w.driver.types();
    w.driver.types = async () => [{ ...row, regions: ['ams'], price: { ...row.price, hourly: 3 } }, { ...row, regions: ['fra'], price: { ...row.price, hourly: 1 } }];
    await w.make(yes).rent({ ...ask, region }); return [w.records()[0].region, w.records()[0].planned, /USD 3 per hour/.test(w.out.join('\n'))];
  };
  assert.deepEqual(await go('ams'), ['ams', 12, true]); assert.deepEqual(await go(), ['fra', 4, false], 'without a region, the cheapest');
});

test('an unknown order is not forgotten with the key of another account', async () => {
  const w = world(); w.orderFails = oops('transient', '502');
  await thrown(w.make(yes).rent(ask));
  w.driver.check = async () => ({ account: 'Bob' });
  assert.match(guided(await thrown(w.make(yes).release(w.records()[0].name))).message, /account "Bob".*may still bill/); assert.equal(w.records().length, 1);
});

test('two rentals at once cannot both pass while one order is unknown', async () => {
  const w = world(); w.orderFails = oops('transient', '502');
  const all = await Promise.all([1, 2].map(() => thrown(w.make(yes).rent(ask))));
  assert.equal(w.orders, 1); assert.ok(all.some((e) => /not known yet/.test(e.message)));
});

test('an order is not sent when its record is old or gone, and one that was sent keeps a record', async () => {
  const slow = world(), make = slow.make;
  assert.match(guided(await thrown(make({ ...yes, installTimer: async () => { slow.now += HOUR; } }).rent(ask))).message, /took too long/);
  assert.equal(slow.orders, 0); assert.deepEqual(slow.records(), []);
  const lost = world(), order = lost.driver.order;
  lost.driver.order = async (o) => { const r = await order(o); updateServers(lost.env, (s) => { s.servers = []; }); return r; };
  await lost.make(yes).rent(ask);
  assert.equal(lost.records()[0].id, 'srv-1');
});

test('the saved key is used, because the timer has no other', async () => {
  const w = world(); w.env.FAKE_API_KEY = 'shell'; const seen = [];
  await w.make({ ...yes, driver: async (_, e) => { seen.push(e.FAKE_API_KEY); return w.driver; } }).types('fake');
  assert.deepEqual(seen, ['k']);
});

test('a price that changed is noticed even when a part of it is unknown', async () => {
  const w = world(); w.once = null;
  assert.match((await thrown(w.make({ tty: true, ask: async () => { w.price = 9; return true; } }).rent(ask))).message, /price just changed/); assert.equal(w.orders, 0);
});

test('a server that was renamed at its provider is not erased', async () => {
  const w = world(); await w.make(yes).rent(ask);
  [...w.servers.values()][0].marker = 'mine-now'; w.ssh.length = 0;
  await thrown(w.make(yes).release(w.records()[0].name));
  assert.ok(!w.ssh.some((c) => c.includes('rm -rf'))); assert.equal(w.servers.size, 1);
});

test('one return that takes long does not hold up the others', async () => {
  const w = world(); await w.make(yes).rent(ask); await w.make(yes).rent(ask);
  const release = w.driver.release, [slow] = w.servers.keys();
  w.driver.release = async (id) => (id === slow ? new Promise(() => {}) : release(id));
  w.now = Date.parse(w.records()[1].returnAt) + 1;
  w.make().due(); // never ends, because of the first one
  for (let n = 0; n < 200 && w.records().length > 1; n++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.records().map((r) => r.id), [slow]);
});

test('a failed later setup does not hide running agents from a release', async () => {
  const w = world(); await w.make(yes).rent(ask); const { name } = w.records()[0];
  updateServers(w.env, (s) => { s.servers[0].state = 'setup_failed'; });
  w.agents = [{ id: `${name}_cc-1`, name: 'a', labels: { agent: 'busy' } }];
  assert.match((await thrown(w.make({ tty: false }).release(name))).message, /busy/); assert.equal(w.servers.size, 1);
});

test('a program that slept while it held the lock does not write its old records over new ones', () => {
  const w = world(); let n = 0;
  updateServers(w.env, (st) => {
    if (!n++) { rmSync(join(w.dir, 'servers', 'servers.json.lock')); updateServers(w.env, (s) => { s.servers.push({ name: 'paid' }); }); }
    st.limit.USD = 7;
  });
  assert.equal(n, 2); assert.deepEqual(w.records(), [{ name: 'paid' }]); assert.equal(readServers(w.env).limit.USD, 7);
});

test('each settings folder has its own timer', () => {
  const names = [{}, { CLOUDY_CLOUD_CONFIG: '/a/env' }, { CLOUDY_CLOUD_CONFIG: '/b/env' }].map(timerName);
  assert.equal(new Set(names).size, 3); assert.equal(names[0], 'tech.cloudycloud.servers');
});

test('a certain refusal leaves no record; a lost answer is found by the marker and never ordered twice', async () => {
  const refused = world(); refused.orderFails = oops('payment_required', 'no card', { ordered: false });
  assert.match(guided(await thrown(refused.make(yes).rent(ask))).message, /Nothing was ordered/);
  assert.deepEqual(refused.records(), []); assert.equal(refused.timer, 0);
  const lost = world(); lost.answerLost = true;
  await lost.make(yes).rent(ask);
  assert.equal(lost.orders, 1); assert.equal(lost.records()[0].state, 'ready');
  const unknown = world(); unknown.orderFails = oops('transient', '502');
  assert.match(guided(await thrown(unknown.make(yes).rent(ask))).message, /may be billing/);
  assert.equal(unknown.records()[0].state, 'order_unknown');
  assert.match(guided(await thrown(unknown.make(yes).rent(ask))).message, /not known yet/);
  assert.equal(unknown.orders, 1);
});

test('an order that never shows up is cleared after an hour, or when the user confirms', async () => {
  const w = world(); w.orderFails = oops('transient', '502');
  await thrown(w.make(yes).rent(ask));
  const { name } = w.records()[0];
  guided(await thrown(w.make({ tty: false }).release(name)));
  assert.equal(w.records()[0].state, 'order_unknown');
  w.findFails = oops('transient', 'down');
  await thrown(w.make(yes).release(name));
  assert.equal(w.records().length, 1, 'a failed search proves nothing');
  w.findFails = undefined;
  await w.make(yes).release(name);
  assert.deepEqual(w.records(), []);
});

test('a program that dies at any step leaves a record that resume or the timer can finish', async () => {
  // Each point is where the program stops for good: nothing after it runs, not even its error handling.
  for (const point of ['order', 'get', 'true', 'sh -s', 'call', 'create']) {
    const w = world(), dead = () => new Promise(() => {});
    let reached; const at = new Promise((r) => { reached = r; });
    const hang = async () => { reached(); return dead(); };
    const real = { ...w.driver }, over = { ...yes };
    if (point === 'order') w.driver.order = async (o) => { await real.order(o); return hang(); };
    if (point === 'get') w.driver.get = hang;
    if (point === 'true' || point === 'sh -s') over.ssh = async (t, c) => { if (c.startsWith(point)) return hang(); writeFileSync(join(t.dir, t.knownHosts ?? 'known_hosts'), 'x'); return { code: 0, stderr: '' }; };
    if (point === 'call') over.call = hang;
    if (point === 'create') over.provider = () => ({ create: hang });
    w.make(over).rent(ask); await at;
    Object.assign(w.driver, real);
    const [r] = w.records();
    assert.ok(r, point);
    const later = structuredClone(r);
    await w.make().resume(r.name);
    assert.equal(w.records()[0].state, 'ready', point); assert.equal(w.orders, 1, point);
    // And without anyone: the timer returns it.
    updateServers(w.env, (s) => { s.servers = [later]; });
    w.now = Date.parse(later.returnAt) + 1;
    assert.equal(await w.make().due(), 0, point);
    assert.equal(w.servers.size, 0, point); assert.deepEqual(w.records(), [], point);
  }
});

test('a setup that fails says that it bills, and can be continued', async () => {
  const w = world(); w.setupError = 'this server has no /dev/kvm';
  const e = guided(await thrown(w.make(yes).rent(ask)));
  assert.match(e.message, /no \/dev\/kvm/); assert.match(e.message, /bills until it is given back/); assert.match(e.message, /servers release fake-/);
  assert.equal(w.records()[0].state, 'setup_failed'); assert.deepEqual(w.hosts(), []);
  w.setupError = undefined;
  await w.make().resume(w.records()[0].name);
  assert.equal(w.records()[0].state, 'ready'); assert.equal(w.orders, 1);
});

test('"returned" is said only when the provider confirms it; the timer tries again', async () => {
  const w = world(), s = w.make(yes);
  await s.rent(ask);
  const { name } = w.records()[0];
  for (const [set, clear] of [
    [() => { w.releaseFails = oops('transient', 'down'); }, () => { w.releaseFails = undefined; }],
    [() => { w.getFails = oops('no_key', 'key refused'); }, () => { w.getFails = undefined; }],
    [() => { w.left = [{ kind: 'address', id: 'ip-1' }]; }, () => {}],
  ]) {
    w.out.length = 0; set();
    assert.match(guided(await thrown(s.release(name))).message, /not confirmed as returned/);
    assert.doesNotMatch(w.out.join('\n'), /Returned|stopped/);
    assert.equal(w.records()[0].state, 'returning'); assert.deepEqual(w.hosts(), [], 'no new job goes there');
    assert.ok(w.timer);
    clear();
  }
  w.left = [];
  assert.equal(await w.make().due(), 0);
  assert.deepEqual(w.records(), []);
});

test('the timer leaves servers alone until their time, and one failure does not stop the others', async () => {
  const w = world(), s = w.make(yes);
  await s.rent(ask); await s.rent(ask);
  await s.due();
  assert.equal(w.servers.size, 2);
  const [a, b] = w.records(), real = w.driver.release;
  w.driver.release = async (id) => { if (id === a.id) throw oops('transient', 'down'); return real(id); };
  w.now = Date.parse(b.returnAt);
  assert.equal(await s.due(), 1);
  assert.deepEqual(w.records().map((x) => x.name), [a.name]);
  assert.ok(w.timer);
});

test('release without a terminal refuses while agents run or when the server does not answer', async () => {
  const w = world(); await w.make(yes).rent(ask);
  const { name } = w.records()[0];
  w.agents = [{ id: `${name}_cc-1`, name: 'x', labels: { agent: 'fix-login' } }];
  const e = guided(await thrown(w.make().release(name)));
  assert.equal(e.human, true); assert.match(e.message, /1 agent is running .*fix-login/s);
  w.hostDown = true;
  assert.equal(guided(await thrown(w.make().release(name))).human, true);
  assert.equal(w.servers.size, 1); assert.equal(w.records()[0].state, 'ready');
  w.hostDown = false; w.agents = [];
  await w.make().release(name);
  assert.equal(w.servers.size, 0);
});

test('extend moves the return time, within the same rules for money', async () => {
  const w = world(); await w.make(yes).rent(ask);
  const { name, returnAt } = w.records()[0], s = w.make();
  assert.match(guided(await thrown(s.extend(name, 2))).message, /--max-cost/);
  assert.match(guided(await thrown(s.extend(name, 2, 2.5))).message, /more than --max-cost/);
  assert.equal(guided(await thrown(s.extend(name, 2, 3))).human, true);
  assert.equal(w.records()[0].returnAt, returnAt);
  w.limit(1);
  await s.extend(name, 2, 3);
  assert.equal(Date.parse(w.records()[0].returnAt), Date.parse(returnAt) + 2 * HOUR); assert.equal(w.records()[0].planned, 3);
});

test('a return that starts during the setup wins', async () => {
  const w = world(), s = w.make({ ...yes, call: async () => { await w.make().release(w.records()[0].name).catch(() => {}); return { key: `cch_${'a'.repeat(43)}` }; } });
  await thrown(s.rent(ask));
  assert.deepEqual(w.hosts(), []); assert.equal(w.servers.size, 0);
});

test('list: used slots, servers from elsewhere, a provider that fails, and one that is gone', async () => {
  const w = world(), s = w.make(yes); await s.rent(ask);
  w.servers.set('other', { id: 'other', marker: 'cc-ffffffff-00000001', type: 'small', region: 'fra', state: 'running' });
  let l = await s.list();
  assert.deepEqual(l.servers.map((x) => x.state), ['ready', 'elsewhere']); assert.equal(l.servers[0].used, 2);
  const text = serversText(l, makeUi({ tty: false }), w.now);
  assert.match(text, /2 of 4/); assert.match(text, /release cc-ffffffff-00000001 --elsewhere/);
  w.listFails = oops('transient', 'the API is down.');
  l = await s.list();
  assert.equal(l.servers[0].state, 'ready'); assert.match(serversText(l, makeUi({ tty: false }), w.now), /Could not check fake: .*may still bill/);
  w.listFails = undefined;
  await thrown(w.make({ tty: false }).releaseElsewhere('cc-ffffffff-00000001'));
  await s.releaseElsewhere('cc-ffffffff-00000001');
  w.servers.clear();
  w.left = [{ kind: 'ip', id: 'ip-1', price: null }];
  assert.equal((await s.list()).servers[0].state, 'returning'); assert.equal(w.records().length, 1, 'an address that still bills keeps the record');
  updateServers(w.env, (st) => { st.servers[0].state = 'ready'; }); w.left = [];
  assert.equal((await s.list()).servers[0].state, 'gone');
  assert.deepEqual((await s.list()).servers, []);
});

test('a return is not confirmed with the key of another account, and a server that is not ours is left alone', async () => {
  const w = world(), s = w.make(yes); await s.rent(ask);
  const id = w.records()[0].id, mine = w.servers.get(id);
  w.servers.set(id, { ...mine, marker: 'cc-ffffffff-00000001' });
  assert.match(guided(await thrown(s.release(w.records()[0].name))).message, /was left alone/); assert.equal(w.servers.size, 1);
  w.servers.clear(); w.driver.check = async () => ({ account: 'Bob' });
  assert.match(guided(await thrown(s.release(w.records()[0].name))).message, /account "Bob".*rented with "Ada"/); assert.equal(w.records().length, 1);
  w.driver.check = async () => ({ account: 'Ada' });
  await s.release(w.records()[0].name); assert.deepEqual(w.records(), []);
});

test('a sandbox on a rented server ends before the return, and none starts shortly before it', () => {
  const w = world();
  updateServers(w.env, (s) => { s.servers.push({ name: 'a', state: 'ready', returnAt: new Date(START + HOUR).toISOString() }); });
  assert.equal(roomUntil(w.env, 'a', START), START + HOUR - 600_000);
  assert.equal(roomUntil(w.env, 'a', START + HOUR - 19 * 60_000), null);
  assert.equal(roomUntil(w.env, 'b', START), null);
  assert.match(stillBills(w.env), /cloudycloud servers release a/);
  updateServers(w.env, (s) => { s.servers[0].state = 'returning'; });
  assert.equal(roomUntil(w.env, 'a', START), null);
});

test('records that cannot be read stop everything instead of looking empty', () => {
  const w = world(); updateServers(w.env, () => {});
  writeFileSync(join(serversDir(w.env), 'servers.json'), '{');
  assert.throws(() => readServers(w.env), /may still bill.*\nNext step/s);
  assert.throws(() => updateServers(w.env, () => {}), /may still bill/);
});

test('command line: exit codes, and no order for wrong input', async () => {
  const calls = [], err = [], servers = { rent: async (o) => { calls.push(o); throw Object.assign(new Error('x'), { human: true }); }, release: async () => { throw new Error('y'); }, limit: () => {} };
  const go = (...a) => main(a, { servers, out: () => {}, err: (s) => err.push(s), tty: false });
  for (const bad of [['rent'], ['rent', 'nope', '--type', 'a', '--hours', '1'], ['rent', 'vultr', '--hours', '1'], ['rent', 'vultr', '--type', 'a', '--hours', '0'], ['rent', 'vultr', '--type', 'a', '--hours', '1', '--max-cost', '-1'], ['rent', 'vultr', '--type', 'a', '--hours', '1', '--yes'], ['release'], ['limit', '5'], ['what']]) assert.equal(await go(...bad), 2, bad.join(' '));
  assert.equal(calls.length, 0);
  assert.equal(await go('rent', 'vultr', '--type', 'a', '--hours', '4', '--max-cost', '2.50'), 3);
  assert.deepEqual(calls, [{ provider: 'vultr', type: 'a', region: undefined, hours: 4, maxCost: 2.5 }]);
  assert.equal(await go('release', 'a'), 1);
  assert.equal(await go('limit', '5', 'USD'), 0);
});

test('the timer files hold paths with special characters', () => {
  assert.match(plist('n', ['/a & b/node', 'due'], { HOME: '/h' }, '/l'), /<string>\/a &amp; b\/node<\/string>/);
  const u = units(['/a b/100%/$x/node', 'due'], { HOME: '/h' });
  assert.match(u.service, /ExecStart="\/a b\/100%%\/\$\$x\/node" "due"/); assert.match(u.timer, /OnUnitInactiveSec=5min/);
});
