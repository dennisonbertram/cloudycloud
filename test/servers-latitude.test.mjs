// Latitude.sh driver against a fake built from the shapes in https://www.latitude.sh/docs/api-reference/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriver } from '../src/servers/latitude.mjs';
import { driverSuite } from './driver-contract.mjs';

const KEY = 'lat-fake-secret-11111111';
const PUB = 'ssh-ed25519 AAAAfake cloudycloud';
const marker = (n) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;
const project = (id, over) => ({ id, type: 'projects', attributes: { name: `name-${id}`, slug: `slug-${id}`, provisioning_type: 'on_demand', billing_type: 'Normal', team: { id: 'team_1', name: 'Acme', currency: { code: 'USD' } }, ...over } });
const region = (sites, hour, over) => ({ locations: { available: sites, in_stock: sites }, stock_level: 'high', pricing: { USD: { hour, month: 99, year: 999 }, BRL: { hour: 9 } }, ...over });
const plan = (slug, { cores = 6, memory = 48, regions = [region(['SAO'], 0.41)], cpu = 'AMD 4244P' } = {}) => ({ id: `plan_${slug}`, type: 'plans', attributes: { slug, specs: { cpu: { type: cpu, cores, count: 1 }, memory: { total: memory }, drives: [{ count: 2, size: '960GB' }, { count: 1, size: '1.9TB' }] }, regions } });

function makeFake() {
  const servers = [], keys = [], failures = {}, bodies = [];
  const projects = [project('proj_a')];
  const plans = [
    plan('m4-metal-small', { regions: [region(['SAO'], 0.41), region(['ASH', 'DAL'], 0.45), region([], 7), region(['LON'], 8, { stock_level: 'unavailable' })] }),
    plan('tiny', { cores: 2 }), plan('little', { memory: 8 }), plan('c2-large-arm', { cpu: 'Ampere Altra' }), plan('gone', { regions: [region([], 1)] }),
  ];
  let n = 0, orders = 0;
  const server = (hostname, over) => {
    const s = { id: `sv_${++n}`, type: 'servers', attributes: { hostname, status: 'deploying', primary_ipv4: null, plan: { slug: 'm4-metal-small', billing: 'hourly' }, region: { site: { slug: 'SAO' } }, project: { id: 'proj_a' }, created_at: null, ...over } };
    servers.push(s);
    return s;
  };
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const gone = () => reply(404, [{ status: '404', code: 'not_found', title: 'Error', detail: 'Specified Record Not Found' }]);

  function answer(method, url, body) {
    const u = new URL(url), q = u.searchParams;
    const [, kind, id] = u.pathname.split('/');
    const page = (items, fail) => {
      const at = Number(q.get('page[number]') ?? 1), size = Number(q.get('page[size]') ?? 20);
      if (fail && at > 1) return reply(fail.status, fail.body);
      return reply(200, { data: items.slice((at - 1) * size, at * size), meta: { stats: { total: { count: items.length } } } });
    };
    if (kind === 'projects') return page(projects);
    if (kind === 'plans') return reply(200, { data: plans, meta: {} });
    if (kind === 'ssh_keys') {
      if (method === 'POST') { const k = { id: `ssh_${++n}`, type: 'ssh_keys', attributes: body.data.attributes }; keys.push(k); return reply(201, { data: k }); }
      if (method === 'DELETE') { const i = keys.findIndex((k) => k.id === id); if (i < 0) return gone(); keys.splice(i, 1); return reply(200, { meta: {} }); }
      return page(keys.filter((k) => !q.get('filter[project]') || k.attributes.project === q.get('filter[project]')));
    }
    if (method === 'POST') { orders++; bodies.push(body.data.attributes); return reply(201, { data: server(body.data.attributes.hostname), meta: {} }); }
    if (!id) return page(servers, failures.lastPage);
    const i = servers.findIndex((s) => s.id === id);
    if (i < 0) return gone();
    if (method === 'DELETE') { servers[i].deleting = true; return reply(204); }
    return reply(200, { data: servers[i] });
  }

  return {
    env: { LATITUDE_API_KEY: KEY },
    secrets: [KEY],
    servers, keys, bodies, projects, plans, server,
    async fetchFn(url, init) {
      const method = init.method, path = new URL(url).pathname;
      assert.equal(init.headers.authorization, `Bearer ${KEY}`);
      const when = !path.startsWith('/servers') ? undefined : method === 'POST' ? 'order' : method === 'DELETE' ? 'release' : path === '/servers' ? 'list' : 'get';
      const how = failures[when];
      if (how?.network) {
        if (how.after) answer(method, url, init.body && JSON.parse(init.body));
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      if (how) { if (when === 'order') { orders++; if (how.after) answer(method, url, JSON.parse(init.body)); } return reply(how.status, how.body); }
      return answer(method, url, init.body && JSON.parse(init.body));
    },
    orders: () => orders,
    addForeign: () => server('web-1'),
    // The exact-match rule: a hostname that only contains a marker is not ours.
    fill: (count) => { server(`${marker(1)}-old`); return Array.from({ length: count }, (_, i) => { server(marker(i + 1)); return marker(i + 1); }); },
    fail: (when, how) => { failures[when] = how; },
    settle() {
      for (let i = servers.length - 1; i >= 0; i--) {
        if (servers[i].deleting) servers.splice(i, 1);
        else Object.assign(servers[i].attributes, { status: 'on', primary_ipv4: '203.0.113.7' });
      }
    },
  };
}

driverSuite('latitude', createDriver, makeFake);

const setup = (env) => {
  const fake = makeFake();
  return { fake, driver: createDriver({ ...fake.env, ...env }, { fetchFn: fake.fetchFn, sleep: async () => {} }) };
};
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
const order = { marker: marker(1), type: 'm4-metal-small', region: 'ASH', sshPublicKey: PUB };

test('lists x86_64 plans in stock with 4 cores and 16 GB, at the highest price, traffic marked unlimited', async () => {
  const { driver } = setup();
  assert.deepEqual(await driver.types(), [{ type: 'm4-metal-small', regions: ['SAO', 'ASH', 'DAL'], cores: 6, memoryGb: 48, diskGb: 3820, price: { hourly: 0.45, once: 0, extras: [{ name: 'traffic out over 20 TB, USD 0.01/GB', hourly: null }] } }]);
});

test('an unknown price is null, and the currency is that of the team', async () => {
  const { driver, fake } = setup();
  fake.plans[0].attributes.regions[1].pricing = {};
  assert.equal((await driver.types())[0].price.hourly, null);
  fake.projects[0] = project('proj_a', { team: { id: 'team_1', currency: { code: 'BRL' } } });
  fake.plans[0].attributes.regions = [region(['SAO'], 0.41)];
  assert.equal((await driver.types())[0].price.hourly, 9);
  assert.equal(driver.currency, 'BRL');
});

test('the order says hourly, with Ubuntu, the marker as hostname and the saved key', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  assert.deepEqual(fake.bodies, [{ project: 'proj_a', plan: 'm4-metal-small', site: 'ASH', operating_system: 'ubuntu_24_04_x64_lts', hostname: order.marker, ssh_keys: [fake.keys[0].id], billing: 'hourly' }]);
  assert.equal(fake.keys[0].attributes.name, order.marker);
});

test('a reserved or monthly project is refused before anything is sent', async () => {
  for (const over of [{ provisioning_type: 'reserved', billing_type: 'Yearly' }, { billing_type: 'Monthly' }, { provisioning_type: 'reserved', billing_type: null }]) {
    const { driver, fake } = setup();
    fake.projects[0] = project('proj_a', over);
    const e = await thrown(driver.order(order));
    assert.equal(e.ordered, false);
    assert.match(e.message, /not billed by the hour.*Next step: .*On Demand/);
    assert.equal(fake.orders(), 0);
    assert.deepEqual(fake.keys, []);
  }
});

test('several projects need LATITUDE_PROJECT_ID, which may be an id or a slug', async () => {
  const { driver, fake } = setup();
  fake.projects.push(project('proj_b'));
  const e = await thrown(driver.check());
  assert.match(e.message, /name-proj_a \(proj_a\), name-proj_b \(proj_b\).*Next step: add LATITUDE_PROJECT_ID=/);
  assert.equal((await thrown(driver.order(order))).ordered, false);
  for (const want of ['proj_b', 'slug-proj_b']) {
    const chosen = setup({ LATITUDE_PROJECT_ID: want });
    chosen.fake.projects.push(project('proj_b'));
    await chosen.driver.order(order);
    assert.equal(chosen.fake.bodies[0].project, 'proj_b');
  }
  assert.match((await thrown(setup({ LATITUDE_PROJECT_ID: 'proj_x' }).driver.check())).message, /is not a project/);
});

test('refusals name the page to open and free the key', async () => {
  for (const [status, code, detail, want, page] of [
    [422, 'SERVERS_OUT_OF_STOCK', 'No servers available', 'out_of_stock', /servers types latitude/],
    [403, 'FORBIDDEN', 'Your account is not verified', 'forbidden', /dashboard\/verify/],
    [422, 'UNPROCESSABLE_ENTITY', 'Spending limit reached', 'payment_required', /Usage & billing.*contact/],
    [422, 'UNPROCESSABLE_ENTITY', 'Server limit reached for this project', 'quota_exceeded', /Resource quotas/],
    [403, 'FORBIDDEN', 'The request was forbidden', 'forbidden', /API Keys/],
  ]) {
    const { driver, fake } = setup();
    fake.fail('order', { status, body: { errors: [{ code, detail }] } });
    const e = await thrown(driver.order(order));
    assert.equal(e.code, want, detail);
    assert.equal(e.ordered, false);
    assert.ok(e.message.includes(detail), e.message);
    assert.match(e.message, page);
    assert.deepEqual(fake.keys, []);
  }
});

test('an order with a lost answer or a 5xx keeps the key and is found by its marker', async () => {
  for (const how of [{ network: true, after: true }, { status: 500, body: [], after: true }]) {
    const { driver, fake } = setup();
    fake.fail('order', how);
    const e = await thrown(driver.order(order));
    assert.equal(e.ordered, undefined);
    assert.match(e.message, /before you rent again/);
    assert.equal(fake.keys.length, 1);
    fake.fail('order', null);
    const found = await driver.find(order.marker);
    await driver.release(found.id);
    assert.deepEqual(fake.keys, []);
  }
});

test('a key saved by a request whose answer was lost is removed, and nothing is ordered', async () => {
  const { fake } = setup();
  const fetchFn = async (url, init) => {
    const res = await fake.fetchFn(url, init);
    if (url.includes('/ssh_keys') && init.method === 'POST') throw new TypeError('fetch failed');
    return res;
  };
  assert.equal((await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).order(order))).ordered, false);
  assert.equal(fake.orders(), 0);
  assert.deepEqual(fake.keys, []);
});

test('return deletes only the server and the key of this order', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  fake.addForeign();
  fake.keys.push({ id: 'ssh_users', attributes: { name: `${order.marker}-mine`, project: 'proj_a' } });
  await driver.release(id);
  fake.settle();
  await driver.release(id);
  assert.deepEqual(fake.servers.map((s) => s.attributes.hostname), ['web-1']);
  assert.deepEqual(fake.keys.map((k) => k.id), ['ssh_users']);
});

test('return does not delete a renamed server', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  fake.servers[0].attributes.hostname = 'mine-now';
  assert.match((await thrown(driver.release(id))).message, /Next step: .*dashboard/);
  assert.equal(fake.servers[0].deleting, undefined);
});

test('a key that cannot be deleted is reported, does not keep the server, and goes on the next call', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  const fetchFn = async (url, init) => (url.includes('/ssh_keys/') ? new Response('[]', { status: 500 }) : fake.fetchFn(url, init));
  await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).release(id));
  assert.equal(fake.servers[0].deleting, true);
  fake.settle();
  assert.deepEqual(await driver.leftovers({ id, marker: order.marker }), [{ kind: 'ssh_key', id: fake.keys[0].id, price: null }]);
  await driver.release(id);
  assert.deepEqual(fake.keys, []);
});

test('a 404 is gone only when it is Latitude saying not_found and the list agrees', async () => {
  const { driver, fake } = setup();
  const { id } = await driver.order(order);
  fake.fail('get', { status: 404, body: { message: 'unknown route' } });
  assert.equal((await thrown(driver.get('sv_99/' + id.slice(id.indexOf('/') + 1)))).code, 'transient');
  fake.fail('get', { status: 404, body: [{ code: 'not_found' }] });
  assert.equal((await thrown(driver.get(id))).code, 'transient'); // still listed
  assert.equal((await thrown(driver.get('sv_1/../x'))).code, 'bad_request');
});

test('a server is running only when it is on and has an address', async () => {
  const { driver, fake } = setup();
  for (const [status, ip, state] of [['on', '203.0.113.7', 'running'], ['on', null, 'pending'], ['off', '203.0.113.7', 'pending'], ['commissioning', null, 'pending'], ['failed_deployment', null, 'failed']]) {
    const s = fake.server(marker(1), { status, primary_ipv4: ip });
    assert.equal((await driver.get(`${s.id}/${marker(1)}/proj_a`)).state, state, `${status} ${ip}`);
  }
});

test('a list that changes between pages is not taken as complete', async () => {
  const { fake } = setup();
  fake.fill(120);
  const fetchFn = async (url, init) => {
    const res = await fake.fetchFn(url, init);
    if (url.includes('/servers?') && url.includes('number%5D=1&')) fake.servers.shift();
    return res;
  };
  await thrown(createDriver(fake.env, { fetchFn, sleep: async () => {} }).list());
});
