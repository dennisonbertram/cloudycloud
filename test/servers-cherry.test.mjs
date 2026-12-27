import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driverSuite } from './driver-contract.mjs';
import { createDriver } from '../src/servers/cherry.mjs';

const KEY = 'cherry-fake-token-000000000000000000';
const PASSWORD = 'fake-root-password-Zz9';
const marker = (n = 1) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;

// The shape of GET https://api.cherryservers.com/v1/plans.
const plan = (slug, { type = 'baremetal', cpu = 'E5-1620v4', cores = 4, memory = 32, stock = 3, price = 0.197, currency = 'EUR', unit = 'Hourly' } = {}) => ({
  id: 1, slug, name: slug, type,
  softwares: [{ image: { slug: 'ubuntu_26_04_64bit' } }, { image: { slug: 'ubuntu_24_04_64bit' } }],
  specs: { cpus: { count: 1, name: cpu, cores, threads: cores * 2 }, memory: { total: memory, unit: 'GB' }, storage: [{ count: 2, size: 250, unit: 'GB' }] },
  pricing: [{ unit: 'Monthly', price: 115, currency }, { unit, price, currency }, { unit: 'Spot hourly', price: 0.01, currency }],
  available_regions: [{ slug: 'LT-Siauliai', stock_qty: stock, spot_qty: 9 }, { slug: 'NL-Amsterdam', stock_qty: 0, spot_qty: 9 }],
});

function fakeCherry() {
  const plans = [
    plan('e5-1620v4'),
    plan('amd-threadripper-pro-7975wx', { cpu: 'AMD Threadripper PRO 7975WX', cores: 32, memory: 768, price: 2.139 }),
    plan('out-of-stock', { stock: 0 }),
    plan('virtual', { type: 'vds' }),
    plan('small', { memory: 8 }),
    plan('two-cores', { cores: 2 }),
    plan('arm', { cpu: 'AmpereONE A192-32X' }),
    plan('monthly-only', { unit: 'Quarterly' }),
  ];
  const projects = [{ id: 7, name: 'main' }];
  const servers = new Map(), keys = new Map(), failing = {}, sent = [];
  let n = 0, orders = 0;
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const size = (url) => Number(url.searchParams.get('offset') ?? 0) + Math.min(50, Number(url.searchParams.get('limit') ?? 50));
  const page = (url, items) => reply(200, items.slice(Number(url.searchParams.get('offset') ?? 0), size(url)));
  const add = ({ project = 7, plan: slug = 'e5-1620v4', region = 'LT-Siauliai', hostname = 'host', tags = {} } = {}) => {
    const id = ++n;
    servers.set(id, { id, project, hostname, tags, plan: { slug }, region: { slug: region }, state: 'provisioning', status: 'deploying', password: PASSWORD, bmc: { password: PASSWORD }, ip_addresses: [], created_at: '2026-12-27T12:00:00+00:00' });
    return id;
  };
  const addKey = (label) => { const id = ++n; keys.set(id, { id, label, key: 'ssh-ed25519 AAAA' }); return id; };
  // `when` is one of the contract's names, or "METHOD /path" for the cases that only this file has.
  const answer = (when, work) => {
    const how = failing[when];
    if (!how) return work();
    if (how.after) work();
    if (how.network) throw new TypeError('fetch failed');
    return reply(how.status, how.body);
  };

  async function fetchFn(address, init) {
    const url = new URL(address), path = url.pathname, method = init.method;
    const body = init.body && JSON.parse(init.body);
    sent.push({ method, path, body, authorization: init.headers.authorization });
    if (path === '/v1/plans') return page(url, plans);
    if (init.headers.authorization !== `Bearer ${KEY}`) return reply(401, { code: 401, message: 'Auth failed' });
    let m;
    if (failing[`${method} ${path}`]) return answer(`${method} ${path}`, () => (method === 'POST' && path === '/v1/ssh-keys' ? addKey(body.label) : undefined));
    if (path === '/v1/teams') return page(url, [{ id: 3, name: 'team' }]);
    if (path === '/v1/teams/3/projects') return page(url, projects);
    if (path === '/v1/ssh-keys') return method === 'POST' ? reply(201, keys.get(addKey(body.label))) : page(url, [...keys.values()]);
    if ((m = path.match(/^\/v1\/ssh-keys\/(\d+)$/))) return answer('release', () => (keys.delete(Number(m[1])) ? reply(204) : reply(404, { message: 'Not found' })));
    if ((m = path.match(/^\/v1\/projects\/(\d+)\/servers$/))) {
      if (method === 'POST') {
        orders++;
        return answer('order', () => reply(201, servers.get(add({ project: Number(m[1]), plan: body.plan, region: body.region, hostname: body.hostname, tags: body.tags }))));
      }
      const mine = [...servers.values()].filter((s) => s.project === Number(m[1]));
      const list = () => page(url, mine);
      return size(url) >= mine.length ? answer('lastPage', () => answer('list', list)) : answer('list', list);
    }
    if ((m = path.match(/^\/v1\/servers\/(\d+)$/))) {
      const s = servers.get(Number(m[1]));
      if (method === 'DELETE') return answer('release', () => { if (!s) return reply(404, { message: 'Not found' }); s.destroyed = true; s.state = 'terminating'; return reply(204); });
      return answer('get', () => (s ? reply(200, s) : reply(404, { code: 404, message: 'Not found' })));
    }
    return reply(404, { message: 'no such path' });
  }

  return {
    env: { CHERRY_API_KEY: KEY }, secrets: [KEY], fetchFn, sent, plans, projects, servers, keys, add, addKey,
    orders: () => orders,
    addForeign: () => add({ hostname: 'web-1', tags: { env: 'prod' } }),
    fill: (count) => Array.from({ length: count }, (_, i) => { add({ tags: { cloudycloud: marker(i + 100) } }); return marker(i + 100); }),
    fail: (when, how) => { failing[when] = how; },
    settle: () => {
      for (const s of servers.values()) {
        if (s.destroyed) servers.delete(s.id);
        else Object.assign(s, { state: 'active', status: 'deployed', ip_addresses: [{ type: 'private-ip', address_family: 4, address: '10.0.0.1' }, { type: 'primary-ip', address_family: 4, address: '203.0.113.7' }] });
      }
    },
  };
}

driverSuite('cherry', createDriver, fakeCherry);

const setup = (env) => {
  const fake = fakeCherry();
  return { fake, driver: createDriver({ ...fake.env, ...env }, { fetchFn: fake.fetchFn, sleep: async () => {} }) };
};
const order = (driver, n = 1) => driver.order({ marker: marker(n), type: 'e5-1620v4', region: 'LT-Siauliai', sshPublicKey: 'ssh-ed25519 AAAA' });
const labels = (fake) => [...fake.keys.values()].map((k) => k.label).sort();
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };

test('cherry: types are dedicated x86_64 plans with an hourly price and stock, read without the key', async () => {
  const { driver, fake } = setup();
  assert.deepEqual(await driver.types(), [
    { type: 'e5-1620v4', regions: ['LT-Siauliai'], cores: 4, memoryGb: 32, diskGb: 500, price: { hourly: 0.197, once: 0, extras: [] } },
    { type: 'amd-threadripper-pro-7975wx', regions: ['LT-Siauliai'], cores: 32, memoryGb: 768, diskGb: 500, price: { hourly: 2.139, once: 0, extras: [] } },
  ]);
  assert.ok(fake.sent.every((r) => r.authorization === undefined));
});

test('cherry: a server that is still listed is not "gone"', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  fake.fail('get', { status: 404, body: { message: 'Not found' } });
  assert.equal((await thrown(driver.get(id))).code, 'transient');
  await thrown(driver.release(id));
});

test('cherry: a price that is zero or not in EUR is unknown', async () => {
  const { driver, fake } = setup();
  fake.plans.splice(0, fake.plans.length, plan('free', { price: 0 }), plan('usd', { currency: 'USD' }));
  assert.deepEqual((await driver.types()).map((t) => t.price.hourly), [null, null]);
});

test('cherry: the order body, and no SSH key is left after a refusal', async () => {
  const { driver, fake } = setup();
  await order(driver);
  const [key] = fake.keys.keys();
  const post = fake.sent.find((r) => r.method === 'POST' && r.path === '/v1/projects/7/servers');
  assert.deepEqual(post.body, { plan: 'e5-1620v4', region: 'LT-Siauliai', image: 'ubuntu_24_04_64bit', hostname: marker(), tags: { cloudycloud: marker() }, ssh_keys: [key], spot_market: false, cycle: 'hourly' });
  fake.fail('order', { status: 400, body: { message: 'bad plan' } });
  assert.match((await thrown(order(driver, 2))).message, /bad plan.*Next step: cloudycloud servers types cherry/);
  assert.deepEqual(labels(fake), [marker()]);
});

test('cherry: credit, verification, stock and limit refusals name the next step', async () => {
  const { driver, fake } = setup();
  for (const [message, code, next] of [
    ['Not enough credit in team balance', 'payment_required', /Team > Billing > Top-up/],
    ['Identity verification required', 'forbidden', /Verification \(KYC\)/],
    ['Plan is out of stock', 'out_of_stock', /servers types cherry/],
    ['Server limit reached', 'quota_exceeded', /raise the limit/],
  ]) {
    fake.fail('order', { status: 400, body: { message } });
    const e = await thrown(order(driver));
    assert.equal(e.code, code);
    assert.equal(e.ordered, false);
    assert.match(e.message, next);
  }
  assert.equal(fake.keys.size, 0);
});

test('cherry: an order with an unknown result keeps the key and never advises to run it again', async () => {
  const { driver, fake } = setup();
  for (const how of [{ network: true, after: true }, { status: 503, body: {} }, { status: 201, body: {} }]) {
    fake.fail('order', how);
    const e = await thrown(order(driver));
    assert.equal(e.ordered, undefined);
    assert.match(e.message, /Next step: cloudycloud ls, before you rent again/);
    assert.doesNotMatch(e.message, /run the command again/);
  }
  assert.equal(fake.keys.size, 3);
});

test('cherry: a lost answer on the SSH key orders nothing and removes the key', async () => {
  const { driver, fake } = setup();
  fake.fail('POST /v1/ssh-keys', { network: true, after: true });
  assert.equal((await thrown(order(driver))).ordered, false);
  assert.equal(fake.orders(), 0);
  assert.equal(fake.keys.size, 0);
});

test('cherry: several projects need CHERRY_PROJECT_ID, and the error lists them', async () => {
  const two = (env) => { const s = setup(env); s.fake.projects.push({ id: 8, name: 'other' }); return s; };
  const { driver, fake } = two();
  const e = await thrown(order(driver));
  assert.equal(e.ordered, false);
  assert.match(e.message, /main \(7\), other \(8\).*set CHERRY_PROJECT_ID/);
  assert.equal(fake.sent.filter((r) => r.method === 'POST').length, 0);
  const chosen = two({ CHERRY_PROJECT_ID: '8' });
  assert.deepEqual(await chosen.driver.check(), { account: 'project 8' });
  await order(chosen.driver);
  assert.equal([...chosen.fake.servers.values()][0].project, 8);
  assert.match((await thrown(two({ CHERRY_PROJECT_ID: '9' }).driver.check())).message, /none of the projects.*main \(7\)/);
});

test('cherry: a server in another project is still found', async () => {
  const { driver, fake } = setup({ CHERRY_PROJECT_ID: '7' });
  fake.projects.push({ id: 8, name: 'other' });
  fake.add({ project: 8, hostname: marker() });
  assert.equal((await driver.find(marker())).marker, marker());
});

test('cherry: a list that moves or ignores the offset is an error, not a short list', { timeout: 5000 }, async () => {
  let n = 0;
  for (const pages of [[[{ id: 1 }, { id: 2 }], [{ id: 3 }]], [[{ id: 1 }, { id: 2 }], [{ id: 1 }, { id: 2 }]]]) {
    n = 0;
    const fetchFn = async () => new Response(JSON.stringify(pages[Math.min(n++, 1)]));
    assert.equal((await thrown(createDriver({ CHERRY_API_KEY: KEY }, { fetchFn, sleep: async () => {} }).list())).code, 'transient');
  }
});

test('cherry: release leaves a server without our name and the keys of others', async () => {
  const { driver, fake } = setup();
  const foreign = fake.addForeign(), renamed = fake.add({ tags: { cloudycloud: marker(2) } });
  fake.addKey(marker(2));
  fake.addKey('laptop');
  for (const id of [`${foreign}/`, `${renamed}/${marker(1)}`]) assert.match((await thrown(driver.release(id))).message, /was not deleted/);
  assert.ok(!fake.sent.some((r) => r.method === 'DELETE'));
  await driver.release(`999/${marker(1)}`);
  assert.deepEqual(labels(fake), [marker(2), 'laptop'].sort());
});

test('cherry: a failed key delete still deletes the server, and the key is a leftover', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  const [key] = fake.keys.keys();
  fake.fail(`DELETE /v1/ssh-keys/${key}`, { status: 500, body: {} });
  await thrown(driver.release(id));
  assert.ok([...fake.servers.values()][0].destroyed);
  assert.equal((await driver.get(id)).state, 'releasing');
  assert.deepEqual(await driver.leftovers({ id, marker: marker() }), [{ kind: 'ssh_key', id: String(key), price: null }]);
});

test('cherry: a refused delete says that the server may bill', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  fake.fail(`DELETE /v1/servers/${id.split('/')[0]}`, { status: 403, body: { message: 'Access denied' } });
  assert.match((await thrown(driver.release(id))).message, /Access denied.*may still bill\. Next step: .*portal\.cherryservers\.com/);
  assert.equal(fake.keys.size, 0);
});

test('cherry: suspended is failed, and no password leaves the driver', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  [...fake.servers.values()][0].state = 'suspended';
  const out = [await driver.get(id), await driver.list()];
  assert.equal(out[0].state, 'failed');
  assert.ok(!JSON.stringify(out).includes(PASSWORD));
});

test('cherry: a missing or odd id is an error, never "gone"', async () => {
  const { driver, fake } = setup();
  for (const id of [undefined, '', '..', '1', 'a/b']) {
    assert.equal((await thrown(driver.get(id))).code, 'bad_request');
    assert.equal((await thrown(driver.release(id))).code, 'bad_request');
  }
  assert.equal(fake.sent.length, 0);
});
