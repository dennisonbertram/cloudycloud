// Scaleway driver against a fake built from the documented shapes and from the real answers recorded in the tests of
// scaleway-cli and terraform-provider-scaleway: decimal memory sizes, Ubuntu's fixed user, an untyped 404 for a server that is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriver } from '../src/servers/scaleway.mjs';
import { driverSuite } from './driver-contract.mjs';

const ZONES = ['fr-par-1', 'fr-par-2', 'nl-ams-1', 'nl-ams-2', 'pl-waw-2', 'pl-waw-3'];
const PROJECT = '1a2b3c4d-0000-4000-8000-000000000000';
const KEY = 'scw-fake-secret-11111111';
const PUB = 'ssh-ed25519 AAAAfake cloudycloud';
const marker = (n) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;
const price = (nanos) => ({ currency_code: 'EUR', units: 0, nanos });
const offer = (id, name, over) => ({ id, name, stock: 'available', enable: true, subscription_period: 'hourly', price_per_hour: price(77_000_000), cpus: [{ core_count: 4 }], memories: [{ capacity: 32_000_000_000 }], disks: [{ capacity: 1e12 }, { capacity: 1e12 }], ...over });
const product = (offerId, zone, status = 'general_availability', arch = 'x64', unit = 'hour') => ({ status, unit_of_measure: { unit }, locality: { zone }, properties: { hardware: { cpu: { arch } }, elastic_metal: { offer_id: offerId } } });

function makeFake() {
  const servers = [], keys = [], fips = [], failures = {}, bodies = [];
  let n = 0, orders = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const offers = Object.fromEntries(ZONES.map((z) => [z, [offer('o-a', 'EM-A', { price_per_hour: price(z === 'fr-par-2' ? 78_000_000 : 77_000_000) })]]));
  offers['fr-par-1'].push(offer('o-eos', 'EM-EOS'), offer('o-riscv', 'EM-RV'), offer('o-empty', 'EM-EMPTY', { stock: 'empty' }), offer('o-off', 'EM-OFF', { enable: false }), offer('o-fee', 'EM-FEE-ONLY'));
  const catalog = [
    ...ZONES.map((z) => product('o-a', z)), product('o-eos', 'fr-par-1', 'end_of_sale'), product('o-eos', 'fr-par-1', 'general_availability', 'x64', 'setup'),
    product('o-riscv', 'fr-par-1', 'general_availability', 'riscv'), product('o-empty', 'fr-par-1'), product('o-off', 'fr-par-1'), product('o-fee', 'fr-par-1', 'general_availability', 'x64', 'setup'),
    ...Array.from({ length: 100 }, () => product('o-old', 'fr-par-1', 'retired')),
  ];
  const oses = [
    { id: 'os-22', name: 'Ubuntu', version: '22.04 LTS (Jammy Jellyfish)', enabled: true, allowed: true },
    { id: 'os-24', name: 'Ubuntu', version: '24.04 LTS (Noble Numbat)', enabled: true, allowed: true, user: { editable: false, required: false, default_value: 'ubuntu' }, password: { required: true, default_value: 'changeme' } },
    { id: 'os-26', name: 'Ubuntu', version: '26.04', enabled: true, allowed: false },
    { id: 'os-deb', name: 'Debian', version: '99', enabled: true, allowed: true },
  ];
  const server = (zone, tags, over) => {
    const s = { id: uuid(), zone, tags, status: 'delivering', offer_name: 'EM-A', created_at: '2026-12-27T12:00:00Z', ips: [], install: { status: 'to_install' }, ...over };
    servers.push(s);
    return s;
  };

  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const gone = () => reply(404, { type: 'not_found', message: 'resource is not found' });
  const goneServer = () => reply(404, { message: 'Not Found' }); // recorded: this API sends no type

  function answer(method, url, body) {
    const u = new URL(url), q = u.searchParams;
    const page = (field, items, fail) => {
      const at = Number(q.get('page') ?? 1), size = Number(q.get('page_size') ?? 20);
      if (fail && at * size >= items.length) return reply(fail.status, fail.body);
      return reply(200, { total_count: items.length, [field]: items.slice((at - 1) * size, at * size) });
    };
    if (u.pathname.startsWith('/product-catalog/')) return page('products', catalog);
    if (u.pathname.startsWith('/iam/')) {
      const id = u.pathname.split('/')[4];
      if (method === 'POST') { const k = { id: uuid(), ...body }; keys.push(k); return reply(200, k); }
      if (method === 'DELETE') { const i = keys.findIndex((k) => k.id === id); if (i < 0) return gone(); keys.splice(i, 1); return reply(204); }
      return page('ssh_keys', keys.filter((k) => !q.get('name') || k.name.includes(q.get('name'))));
    }
    const [, api, , , zone, kind, id] = u.pathname.split('/');
    if (api === 'flexible-ip') {
      if (method === 'DELETE') { fips.splice(fips.findIndex((f) => f.id === id), 1); return reply(204); }
      return page('flexible_ips', fips.filter((f) => f.zone === zone && (!q.get('tags') || f.tags.includes(q.get('tags')))));
    }
    if (kind === 'offers') return page('offers', offers[zone].filter((o) => !q.get('name') || o.name === q.get('name')));
    if (kind === 'os') return page('os', oses);
    if (method === 'POST') {
      orders++;
      bodies.push(body);
      return reply(200, server(zone, body.tags, { name: body.name }));
    }
    if (!id) return page('servers', servers.filter((s) => s.zone === zone), zone === 'pl-waw-3' && failures.lastPage);
    const s = servers.find((x) => x.id === id && x.zone === zone);
    if (!s) return goneServer();
    if (method === 'DELETE') s.status = 'deleting';
    return reply(200, s);
  }

  const fake = {
    env: { SCALEWAY_API_KEY: KEY, SCALEWAY_PROJECT_ID: PROJECT },
    secrets: [KEY],
    servers, keys, fips, bodies, offers, oses, server,
    async fetchFn(url, init) {
      const method = init.method, path = new URL(url).pathname;
      assert.equal(init.headers['x-auth-token'], path.startsWith('/product-catalog/') ? undefined : KEY);
      const isServer = /\/servers(\/|$)/.test(path);
      const when = !isServer ? undefined : method === 'POST' ? 'order' : method === 'DELETE' ? 'release' : /servers\/./.test(path) ? 'get' : 'list';
      const how = failures[when];
      if (how?.network) {
        if (how.after) answer(method, url, init.body && JSON.parse(init.body));
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      if (how) { if (when === 'order') orders++; return reply(how.status, how.body); }
      return answer(method, url, init.body && JSON.parse(init.body));
    },
    orders: () => orders,
    addForeign: () => server('fr-par-1', ['web']),
    fill: (count) => Array.from({ length: count }, (_, i) => { server('pl-waw-3', [marker(i + 1)]); return marker(i + 1); }),
    fail: (when, how) => { failures[when] = how; },
    settle() {
      for (let i = servers.length - 1; i >= 0; i--) {
        if (servers[i].status === 'deleting') servers.splice(i, 1);
        else Object.assign(servers[i], { status: 'ready', install: { status: 'completed' }, ips: [{ version: 'IPv6', address: '2001:db8::1' }, { version: 'IPv4', address: '203.0.113.7/32' }] });
      }
    },
  };
  return fake;
}

driverSuite('scaleway', createDriver, makeFake);

const setup = (env) => {
  const fake = makeFake(), sent = [];
  const fetchFn = async (url, init) => { sent.push(`${init.method} ${url}`); return fake.fetchFn(url, init); };
  return { fake, sent, driver: createDriver(env ?? fake.env, { fetchFn, sleep: async () => {} }) };
};
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
const order = { marker: marker(1), type: 'EM-A', region: 'nl-ams-1', sshPublicKey: PUB };

test('settings are checked before any request', async () => {
  for (const [env, code] of [[{ SCALEWAY_API_KEY: KEY }, 'no_key'], [{ SCALEWAY_API_KEY: KEY, SCALEWAY_PROJECT_ID: 'x&y' }, 'bad_request']]) {
    const { driver, sent } = setup(env);
    for (const p of [driver.check(), driver.types(), driver.list(), driver.order(order)]) assert.equal((await thrown(p)).code, code);
    assert.deepEqual(sent, []);
  }
});

test('a missing permission names the set', async () => {
  const { fake } = setup();
  const fetchFn = async (url, init) => (url.includes('/ssh-keys') ? new Response('{"type":"permissions_denied","message":"insufficient permissions"}', { status: 403 }) : fake.fetchFn(url, init));
  const e = await thrown(createDriver(fake.env, { fetchFn }).check());
  assert.equal(e.code, 'forbidden');
  assert.match(e.message, /SSHKeysFullAccess.*Next step: cloudycloud providers add scaleway$/);
});

test('lists only hourly x86_64 offers in sale and stock, at the highest zone price', async () => {
  const { driver } = setup();
  assert.deepEqual(await driver.types(), [{ type: 'EM-A', regions: ZONES, cores: 4, memoryGb: 32, diskGb: 2000, price: { hourly: 0.078, once: 0, extras: [] } }]);
});

test('a price that one zone does not give is unknown', async () => {
  const { driver, fake } = setup();
  delete fake.offers['nl-ams-1'][0].price_per_hour;
  assert.equal((await driver.types())[0].price.hourly, null);
});

test('one create installs the newest allowed Ubuntu with the saved key', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  const [{ install, tags }] = fake.bodies;
  assert.deepEqual(tags, [order.marker]);
  assert.equal(install.os_id, 'os-24');
  assert.deepEqual(install.ssh_key_ids, [fake.keys[0].id]);
  assert.equal(fake.keys[0].name, order.marker);
  assert.ok(install.password.length >= 24, 'a public default password must not be used');
  assert.equal(driver.sshUser, 'ubuntu');
});

test('a failure before the create orders nothing; a refused create also removes the key', async () => {
  for (const [part, method] of [['/os?', 'GET'], ['/ssh-keys', 'POST']]) {
    const { fake } = setup();
    const fetchFn = async (url, init) => (url.includes(part) && init.method === method ? new Response('{}', { status: 502 }) : fake.fetchFn(url, init));
    const e = await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).order(order));
    assert.equal(e.ordered, false);
    assert.equal(fake.orders(), 0);
  }
  const { driver, fake } = setup();
  fake.fail('order', { status: 403, body: { type: 'quotas_exceeded' } });
  assert.equal((await thrown(driver.order(order))).code, 'quota_exceeded');
  assert.deepEqual(fake.keys, []);
  fake.fail('order', { network: true });
  await thrown(driver.order(order));
  assert.equal(fake.keys.length, 1); // the server may be installing with it
});

test('a server is running only when it is installed', async () => {
  const { driver, fake } = setup();
  for (const [status, install, state] of [['ready', 'installing', 'pending'], ['ready', 'completed', 'running'], ['stopped', 'completed', 'failed'], ['ready', 'error', 'failed'], ['deleting', 'completed', 'releasing']]) {
    const s = fake.server('fr-par-1', [marker(1)], { status, install: { status: install } });
    assert.equal((await driver.get(`fr-par-1/${s.id}/${marker(1)}`)).state, state, `${status} ${install}`);
  }
});

test('a 404 that is not Scaleway saying not_found is not "gone"', async () => {
  const { driver, fake } = setup();
  fake.fail('get', { status: 404, body: { message: 'unknown route' } });
  await thrown(driver.get(`fr-par-1/00000000-0000-4000-8000-000000000001/${marker(1)}`));
  assert.equal((await thrown(driver.get('fr-par-1/../x'))).code, 'bad_request');
});

test('return deletes only what carries the marker', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  const [zone, serverId] = id.split('/');
  fake.fips.push(
    { id: 'ours', zone, tags: [order.marker], ip_address: '203.0.113.9/32', server_id: serverId },
    { id: 'users', zone, tags: [], ip_address: '203.0.113.10/32', server_id: serverId },
  );
  fake.keys.push({ id: 'users-key', name: `${order.marker}-mine` });
  assert.deepEqual(await driver.leftovers({ marker: order.marker }), [{ kind: 'flexible_ip', id: `${zone}/ours`, price: 0.005 }]);
  await driver.release(id);
  await driver.release(id);
  assert.deepEqual(fake.fips.map((f) => f.id), ['users']);
  assert.deepEqual(fake.keys.map((k) => k.id), ['users-key']);
});

test('an address that cannot be read does not keep the server', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  const fetchFn = async (url, init) => (url.includes('/flexible-ip/') ? new Response('{}', { status: 500 }) : fake.fetchFn(url, init));
  const e = await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).release(id));
  assert.match(e.message, /may still bill/);
  assert.equal((await driver.get(id)).state, 'releasing');
  assert.deepEqual(fake.keys, []);
});

test('a 404 counts as gone only when the zone list agrees', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  fake.fail('get', { status: 404, body: { message: 'Not Found' } });
  assert.equal((await thrown(driver.get(id))).code, 'transient');
  fake.fail('list', { status: 500, body: {} });
  await thrown(driver.get(id));
});

test('a second return still removes the address and the key after the server is gone', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  fake.fips.push({ id: 'ours', zone: order.region, tags: [order.marker], ip_address: '203.0.113.9' });
  const fetchFn = async (url, init) => (/fips|ssh-keys/.test(url) ? new Response('{}', { status: 500 }) : fake.fetchFn(url, init));
  await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).release(id));
  fake.settle();
  assert.equal(await driver.get(id), undefined);
  await driver.release(id);
  assert.deepEqual(await driver.leftovers({ marker: order.marker }), []);
  assert.deepEqual(fake.keys, []);
});

test('return does not delete a server that lost the marker', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  fake.servers[0].tags = [];
  assert.match((await thrown(driver.release(id))).message, /Next step: .*console/);
  assert.equal(fake.servers[0].status, 'delivering');
});

test('a monthly offer is neither listed nor ordered', async () => {
  const { driver, fake } = setup();
  for (const zone of ZONES) fake.offers[zone][0].subscription_period = 'monthly';
  assert.deepEqual(await driver.types(), []);
  assert.equal((await thrown(driver.order(order))).code, 'out_of_stock');
  assert.equal(fake.orders(), 0);
});

test('EM-A11xX servers do not get Ubuntu 26.04, which corrupts their disks', async () => {
  const { driver, fake } = setup();
  fake.oses[2].allowed = true;
  fake.offers['nl-ams-1'].push(offer('o-a116', 'EM-A116X-SSD'));
  await driver.order({ ...order, type: 'EM-A116X-SSD' });
  await driver.order({ ...order, marker: marker(2) });
  assert.deepEqual(fake.bodies.map((b) => b.install.os_id), ['os-24', 'os-26']);
});

test('a list that changes between two pages is not taken as complete', async () => {
  const { fake } = setup();
  fake.fill(51);
  const fetchFn = async (url, init) => {
    const res = await fake.fetchFn(url, init);
    if (url.includes('pl-waw-3/servers?')) fake.servers.shift(); // the 51st server moves to the page that was already read
    return res;
  };
  await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).list());
});

test('a key saved by a request whose answer was lost is removed', async () => {
  const { fake } = setup();
  const fetchFn = async (url, init) => {
    const res = await fake.fetchFn(url, init);
    if (url.includes('/ssh-keys') && init.method === 'POST') throw new TypeError('fetch failed');
    return res;
  };
  assert.equal((await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).order(order))).ordered, false);
  assert.deepEqual(fake.keys, []);
});
