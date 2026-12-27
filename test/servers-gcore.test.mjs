import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriver } from '../src/servers/gcore.mjs';
import { driverSuite } from './driver-contract.mjs';

const TOKEN = '123$gcorefaketoken0123456789';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const uuid = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const marker = (n = 1) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake cloudycloud';
const ORDER = { type: 'bm1-hf-small', region: 'luxembourg-2', sshPublicKey: KEY, marker: marker() };

const flavor = (name, region_id, over) => ({
  name, region_id, capacity: 3, cpu_threads: 16, ram_mib: 32768, architecture: 'x86_64', os_type: 'linux',
  hardware_description: { cpu: '8 cores', ram: '32GB', disk: '2x 480GB SSD (RAID 1)', network: '2x10G', license: '' },
  networking_capabilities: { security_groups: false, port_security: false, allowed_address_pairs: false }, ...over,
});

// A fake of api.gcore.com with the shapes of cloud_api.yaml: { count, results } pages, tasks, problem+json errors.
function fakeGcore() {
  let next = 1;
  const f = {
    env: { GCORE_API_KEY: `apikey ${TOKEN}` },
    secrets: [TOKEN],
    projects: [{ id: 101, name: 'default', is_default: true, state: 'ACTIVE' }],
    regions: [
      { id: 76, slug: 'luxembourg-2', has_baremetal: true, state: 'ACTIVE' },
      { id: 80, slug: 'frankfurt-1', has_baremetal: true, state: 'ACTIVE' },
      { id: 9, slug: 'old', has_baremetal: true, state: 'INACTIVE' },
    ],
    flavors: [
      flavor('bm1-hf-small', 76), flavor('bm1-hf-small', 80),
      flavor('bm1-hf-empty', 76, { capacity: 0 }), flavor('bm1-arm', 76, { architecture: 'aarch64' }),
      flavor('bm3-dpu', 76, { networking_capabilities: { security_groups: true, port_security: true, allowed_address_pairs: true } }),
    ],
    hourly: { 76: 0.3, 80: 0.4 },
    servers: [], ports: [], keys: [], tasks: new Map(), log: [], failures: {},
    lateTask: false, attach: true, failTask: null,
  };
  let orders = 0;
  const task = (created_resources = {}, state = 'FINISHED') => {
    const id = `task-${next++}`;
    f.tasks.set(id, { id, state, error: state === 'ERROR' ? `no luck for ${TOKEN}` : null, created_resources });
    return { tasks: [id] };
  };
  const reply = (status, body) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' } });
  const notFound = () => reply(404, { type: 'not-found', status: 404, detail: 'The resource does not exist.', context: { resource_type: 'x' } });
  const page = (items, q) => {
    const limit = Number(q.get('limit') ?? 100), offset = Number(q.get('offset') ?? 0);
    return reply(200, { count: items.length, results: items.slice(offset, offset + limit) });
  };
  const newServer = (port, body, tags) => {
    const s = { id: uuid(next++), name: `bm-${next}`, status: 'provisioning', region_id: body.region_id, flavor_name: body.flavor_name, tags, created_at: '2026-12-27T12:00:00Z', interfaces: [{ port_id: port.id, ip_assignments: port.ip_assignments }], project: port.project };
    f.servers.push(s);
    return s;
  };
  const newPort = (project, region_id, tags, over) => {
    const n = next++;
    const port = { id: uuid(n), project, region_id, tags, system_tags: {}, created_at: '2026-12-27T12:00:00Z', attached_to: null, security_group_ids: [uuid(9999)], ip_assignments: [{ subnet_id: uuid(1), ip_address: `203.0.${n >> 8}.${n & 255}` }], ...over };
    f.ports.push(port);
    return port;
  };

  f.route = (method, path, q, body) => {
    let m;
    if (method === 'GET' && path === '/iam/clients/me') return reply(200, { id: 1, name: 'Ann', companyName: 'ACME', status: 'active' });
    if (method === 'GET' && path === '/cloud/v1/projects') return page(f.projects, q);
    if (method === 'GET' && path === '/cloud/v1/regions') return page(f.regions, q);
    if ((m = path.match(/^\/cloud\/v1\/tasks\/(.+)$/))) return reply(200, f.tasks.get(m[1]));
    if ((m = path.match(/^\/cloud\/v1\/bmimages\/(\d+)\/(\d+)$/))) {
      const image = (n, name, updated_at, over) => ({ id: uuid(5000 + n + Number(m[2])), name, updated_at, status: 'active', architecture: 'x86_64', ssh_key: 'allow', price_per_hour: null, price_status: null, currency_code: null, ...over });
      return page([image(0, 'ubuntu-24.04-x64-ironic', '2026-11-01T00:00:00Z'), image(100, 'ubuntu-24.04-x64', '2026-12-01T00:00:00Z')], q);
    }
    if ((m = path.match(/^\/cloud\/v1\/ssh_keys\/(\d+)(?:\/(.+))?$/))) {
      const project = Number(m[1]);
      if (method === 'GET') return page(f.keys.filter((k) => k.project === project && k.name.includes(q.get('name') ?? '')), q);
      if (method === 'POST') {
        const key = { id: uuid(next++), ...body, project, state: 'ACTIVE' };
        f.keys.push(key);
        return reply(201, key);
      }
      const i = f.keys.findIndex((k) => k.id === m[2]);
      if (i < 0) return notFound();
      f.keys.splice(i, 1);
      return reply(204);
    }
    if (!(m = path.match(/^\/cloud\/v1\/projects\/(\d+)\/(.+)$/))) return notFound();
    const project = Number(m[1]), rest = m[2], mine = (list) => list.filter((x) => x.project === project);
    if (!f.projects.some((x) => x.id === project)) return notFound();
    if (rest === 'baremetal/flavors') {
      return page(f.flavors.filter((x) => uuid(5000 + x.region_id) === q.get('compatible_with_image_id')), q);
    }
    if (rest === 'pricing/baremetal/flavors') return page(f.flavors.map((x) => ({ flavor_name: x.name, region_id: x.region_id, currency: 'USD', hourly: f.hourly[x.region_id], monthly: 1, discount_percent: 0 })), q);
    if (rest === 'pricing/baremetal/servers') return reply(200, { currency: 'USD', external_ips: { count: 1, hourly: 0.005 }, flavor: { hourly: 0.3 }, egress_traffic: null, tax_percent: 0, hourly: 0.305 });
    if (rest === 'ports') {
      if (method === 'POST') {
        if (f.failTask === 'port') return reply(200, task({}, 'ERROR'));
        return reply(200, task({ ports: [newPort(project, body.region_id, body.tags).id] }));
      }
      return page(mine(f.ports).filter((p) => !q.has('ids') || q.getAll('ids').includes(p.id)), q);
    }
    if ((m = rest.match(/^ports\/(.+)$/))) {
      const port = mine(f.ports).find((p) => p.id === m[1]);
      if (!port) return notFound();
      if (method === 'PATCH') { Object.assign(port, body); return reply(200, task()); }
      if (port.attached_to) return reply(400, { type: 'resource-in-use', status: 400, detail: 'The port is attached.' });
      f.ports.splice(f.ports.indexOf(port), 1);
      return reply(200, { ...task(), resources_to_delete: [], resources_to_preserve: [] });
    }
    if (rest === 'baremetal/servers') {
      if (method === 'GET') return page(mine(f.servers), q);
      const port = f.ports.find((p) => p.id === body.interfaces[0].port_id);
      const flavorOf = f.flavors.find((x) => x.name === body.flavor_name && x.region_id === body.region_id);
      if (!flavorOf.networking_capabilities.security_groups && port.security_group_ids.length) return reply(400, { type: 'validation-error', status: 400, detail: 'The port has security groups.' });
      const s = newServer(port, body, body.tags);
      if (f.attach) port.attached_to = { resource_id: s.id, resource_type: 'baremetal_server' };
      return reply(200, task({ instances: f.lateTask ? [] : [s.id], baremetal_server: [] }, f.lateTask ? 'RUNNING' : 'FINISHED'));
    }
    if ((m = rest.match(/^baremetal\/servers\/(.+)$/))) {
      const s = mine(f.servers).find((x) => x.id === m[1]);
      if (!s) return notFound();
      if (method === 'GET') return reply(200, s);
      for (const i of s.interfaces) {
        const port = f.ports.find((p) => p.id === i.port_id);
        if (!port) continue;
        port.attached_to = null;
        if (q.getAll('port_ids').includes(port.id)) f.ports.splice(f.ports.indexOf(port), 1);
      }
      s.status = 'deleting';
      return reply(200, { ...task(), resources_to_delete: [], resources_to_preserve: [] });
    }
    return notFound();
  };

  const kind = (method, path, q, items) => {
    const servers = /\/projects\/\d+\/baremetal\/servers$/.test(path), one = /\/baremetal\/servers\/./.test(path);
    if (method === 'POST' && servers) return ['order'];
    if (method === 'GET' && one) return ['get'];
    if (method === 'DELETE' && one) return ['release'];
    if (method === 'GET' && servers) return ['list', ...(Number(q.get('offset')) + 100 >= items ? ['lastPage'] : [])];
    return [];
  };
  f.fetchFn = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    f.log.push({ method: init.method, path: pathname, query: searchParams, body: init.body && JSON.parse(init.body) });
    if (init.headers.authorization !== `apikey ${TOKEN}`) return reply(401, { type: 'unauthorized', status: 401, detail: 'The API key or the token is not valid.' });
    const what = kind(init.method, pathname, searchParams, f.servers.length);
    if (what[0] === 'order') orders++;
    const how = what.map((k) => f.failures[k]).find(Boolean);
    if (how && !how.after) {
      if (how.network) throw new TypeError('fetch failed');
      return reply(how.status, how.body);
    }
    const res = f.route(init.method, pathname, searchParams, init.body && JSON.parse(init.body));
    if (how?.after) throw new TypeError('fetch failed');
    return res;
  };
  f.orders = () => orders;
  f.fail = (when, how) => { f.failures[when] = how; };
  f.settle = () => {
    f.servers = f.servers.filter((s) => s.status !== 'deleting');
    for (const s of f.servers) s.status = 'active';
  };
  f.addPort = (tags, over) => newPort(101, 76, tags, over);
  f.addForeign = () => {
    const port = newPort(101, 76, {}, {});
    newServer(port, { region_id: 76, flavor_name: 'bm1-hf-small' }, { team: 'web' });
  };
  f.fill = (n) => Array.from({ length: n }, (_, i) => {
    const tags = { cloudycloud: marker(100 + i) };
    newServer(newPort(101, 76, tags), { region_id: 76, flavor_name: 'bm1-hf-small' }, tags);
    return tags.cloudycloud;
  });
  return f;
}

driverSuite('gcore', createDriver, fakeGcore);

const setup = (over = {}) => {
  const fake = fakeGcore();
  let clock = NOW;
  const driver = createDriver({ ...fake.env, ...over }, { fetchFn: fake.fetchFn, sleep: async (ms) => { clock += ms; }, now: () => clock });
  return { fake, driver, later: (ms) => { clock += ms; } };
};
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
const writes = (fake) => fake.log.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path.replace(/\/[0-9a-f-]{36}$/, '/ID')}`);

test('gcore: one project, or the one that the setting names', async () => {
  const one = setup();
  assert.deepEqual(await one.driver.check(), { account: 'ACME (Gcore client 1)' });
  assert.deepEqual(writes(one.fake), []);
  for (const [setting, pattern] of [[undefined, /2 projects: 101 default, 205 ci\..*GCORE_CLOUD_PROJECT_ID=101/], ['7', /=7 is not a project/]]) {
    const two = setup({ GCORE_CLOUD_PROJECT_ID: setting });
    two.fake.projects.push({ id: 205, name: 'ci' });
    const e = await thrown(two.driver.check());
    assert.equal(e.code, 'bad_request');
    assert.match(e.message, pattern);
  }
  const chosen = setup({ GCORE_CLOUD_PROJECT_ID: '205' });
  chosen.fake.projects.push({ id: 205, name: 'ci' });
  assert.equal((await chosen.driver.check()).account, 'ACME (Gcore client 1)', 'the chosen project does not change the account');
});

test('gcore: a server is still found and returned after the project setting changed', async () => {
  const { fake, driver } = setup();
  const { id } = await driver.order(ORDER);
  fake.projects.push({ id: 205, name: 'ci' });
  const other = createDriver({ ...fake.env, GCORE_CLOUD_PROJECT_ID: '205' }, { fetchFn: fake.fetchFn, sleep: async () => {} });
  assert.equal((await other.get(id)).marker, marker());
  await other.release(id);
  fake.settle();
  assert.equal(await other.get(id), undefined);
});

test('gcore: rows per price, only what boots and is in stock, unknown price is null', async () => {
  const { fake, driver } = setup();
  assert.equal(driver.currency, 'EUR');
  const rows = await driver.types();
  assert.equal(driver.currency, 'USD');
  assert.deepEqual(rows.map((t) => [t.type, t.regions, t.price.hourly]), [['bm1-hf-small', ['luxembourg-2'], 0.3], ['bm3-dpu', ['luxembourg-2'], 0.3], ['bm1-hf-small', ['frankfurt-1'], 0.4]]);
  assert.deepEqual([rows[0].cores, rows[0].memoryGb, rows[0].diskGb], [8, 32, 960]);
  assert.deepEqual(rows[0].price, { hourly: 0.3, once: 0, extras: [{ name: 'public IPv4 address', hourly: 0.005 }, { name: 'traffic out, per GB', hourly: null }] });
  const route = fake.route;
  fake.route = (method, path, ...rest) => (/\/pricing\//.test(path) ? new Response('{}', { status: 500 }) : route(method, path, ...rest));
  const unpriced = await driver.types();
  assert.ok(unpriced.every((t) => t.price.hourly === null && t.price.extras[0].hourly === null));
});

test('gcore: the order makes a marked key and port, clears security groups, sends no name', async () => {
  const { fake, driver } = setup();
  await driver.order(ORDER);
  assert.deepEqual(writes(fake), ['POST /cloud/v1/ssh_keys/101', 'POST /cloud/v1/projects/101/ports', 'PATCH /cloud/v1/projects/101/ports/ID', 'POST /cloud/v1/projects/101/baremetal/servers']);
  const server = fake.log.find((r) => r.method === 'POST' && r.path.endsWith('/servers')).body;
  assert.equal(server.name, undefined);
  assert.deepEqual(server.tags, { cloudycloud: marker() });
  assert.equal(server.image_id, uuid(5076));
  assert.equal(fake.keys[0].shared_in_project, false);

  const dpu = setup();
  await dpu.driver.order({ ...ORDER, type: 'bm3-dpu' });
  assert.ok(!writes(dpu.fake).some((w) => w.startsWith('PATCH')), 'a DPU server keeps its security group');
});

test('gcore: a refusal leaves no port or key and names the reason', async () => {
  const cases = [
    [{ type: 'quota-exceeded', context: { quotas: [{ name: 'baremetal_hf_count', limit: 0 }] } }, 'quota_exceeded', /baremetal_hf_count, limit 0.*Next step:/],
    [{ type: 'not-available', context: { reason: 'capacity' } }, 'out_of_stock', /Next step: cloudycloud servers types gcore/],
    [{ type: 'not-available', context: { reason: 'balance' } }, 'payment_required', /add funds.*Next step:/],
    [{ type: 'not-available', context: { reason: 'account' } }, 'forbidden', /Next step:/],
  ];
  for (const [body, code, message] of cases) {
    const { fake, driver } = setup();
    fake.fail('order', { status: 400, body });
    const e = await thrown(driver.order(ORDER));
    assert.equal(e.code, code);
    assert.equal(e.ordered, false);
    assert.match(e.message, message);
    assert.deepEqual([fake.ports, fake.keys], [[], []]);
  }
});

test('gcore: a port that cannot be removed leaves the result unknown', async () => {
  const { fake, driver } = setup();
  const route = fake.route;
  fake.route = (method, path, ...rest) => (method === 'DELETE' && /\/ports\//.test(path) ? new Response('{}', { status: 500 }) : route(method, path, ...rest));
  fake.fail('order', { status: 400, body: {} });
  assert.equal((await thrown(driver.order(ORDER))).ordered, undefined);
  assert.equal((await driver.find(marker())).id, `${marker()}:101:-`);
});

test('gcore: a lost answer for the key or the port is never sent again', async () => {
  const lose = (fake, pattern) => {
    const route = fake.route;
    fake.route = (method, path, ...rest) => {
      const res = route(method, path, ...rest);
      if (method === 'POST' && pattern.test(path)) throw new TypeError('fetch failed');
      return res;
    };
  };
  const key = setup();
  lose(key.fake, /ssh_keys/);
  assert.equal((await thrown(key.driver.order(ORDER))).ordered, false);
  assert.deepEqual(key.fake.keys, [], 'the key is removed by its name');

  const port = setup();
  lose(port.fake, /\/ports$/);
  assert.equal((await thrown(port.driver.order(ORDER))).ordered, undefined);
  assert.equal(writes(port.fake).filter((w) => w.endsWith('/ports')).length, 1);
  const found = await port.driver.find(marker());
  assert.deepEqual([found.id, found.state], [`${marker()}:101:-`, 'pending']);
  port.later(31 * 60_000);
  assert.equal((await port.driver.get(found.id)).state, 'failed');
  await port.driver.release(found.id);
  assert.equal(await port.driver.get(found.id), undefined);
  assert.deepEqual(await port.driver.leftovers({ id: found.id, marker: marker() }), []);
});

test('gcore: a failed port task with no port is certainly not an order', async () => {
  const { fake, driver } = setup();
  fake.failTask = 'port';
  const e = await thrown(driver.order(ORDER));
  assert.equal(e.ordered, false);
  assert.ok(!e.message.includes(TOKEN));
  assert.deepEqual(fake.keys, []);
});

test('gcore: the server id is read from the port while the task still runs', async () => {
  const { fake, driver } = setup();
  fake.lateTask = true;
  const { id } = await driver.order(ORDER);
  assert.equal(id, `${marker()}:101:${fake.servers[0].id}`);
});

test('gcore: no server id in 30 minutes, or a refused read, is an unknown result', async () => {
  const slow = setup();
  Object.assign(slow.fake, { lateTask: true, attach: false });
  const e = await thrown(slow.driver.order(ORDER));
  assert.deepEqual([e.code, e.ordered], ['transient', undefined]);

  const refused = setup();
  const route = refused.fake.route;
  refused.fake.route = (method, path, q, body) => (q.has('ids') ? new Response('{}', { status: 401 }) : route(method, path, q, body));
  const r = await thrown(refused.driver.order(ORDER));
  assert.deepEqual([r.code, r.ordered], ['no_key', undefined]);
});

test('gcore: a 404 is not gone while the marked port is attached to the server', async () => {
  const { fake, driver } = setup();
  const { id } = await driver.order(ORDER);
  fake.fail('get', { status: 404, body: { type: 'not-found' } });
  fake.servers = [];
  const s = await driver.get(id);
  assert.deepEqual([s.id, s.state], [id, 'pending']);
});

test('gcore: leftovers are named, and only marked ports are ever deleted', async () => {
  const { fake, driver } = setup();
  const { id } = await driver.order(ORDER);
  const own = fake.ports[0];
  const users = fake.addPort({}, { attached_to: { resource_id: fake.servers[0].id, resource_type: 'baremetal_server' } });
  fake.servers[0].interfaces.push({ port_id: users.id, ip_assignments: users.ip_assignments });
  const spare = fake.addPort({ cloudycloud: marker() });
  await driver.release(id);
  const del = fake.log.find((r) => r.method === 'DELETE' && r.path.includes('/baremetal/servers/'));
  assert.deepEqual([...del.query.keys()], ['port_ids']);
  assert.deepEqual(del.query.getAll('port_ids'), [own.id]);
  assert.deepEqual(fake.ports.map((p) => p.id), [users.id]);
  assert.ok(!fake.ports.includes(spare));

  const left = fake.addPort({ cloudycloud: marker() });
  assert.deepEqual(await driver.leftovers({ id, marker: marker() }), [{ kind: 'public IPv4 address', id: left.id, price: null }]);
  fake.settle();
  await driver.release(id);
  assert.equal(await driver.get(id), undefined);
});

test('gcore: a malformed id sends nothing', async () => {
  const { fake, driver } = setup();
  for (const id of ['', 'web-1:101:-', `${marker()}:101:../ports`, `${marker()}:..:-`, marker()]) assert.equal((await thrown(driver.release(id))).code, 'bad_request');
  assert.equal(fake.log.length, 0);
});

test('gcore: every request goes to api.gcore.com and no error holds the token', async () => {
  const fake = fakeGcore(), urls = [];
  const driver = createDriver({ GCORE_API_KEY: 'APIKey wrong-token' }, { fetchFn: async (url, init) => { urls.push(String(url)); return fake.fetchFn(url, init); } });
  const e = await thrown(driver.check());
  assert.equal(e.code, 'no_key');
  assert.match(e.message, /Next step: cloudycloud providers add gcore/);
  assert.ok(!e.message.includes('wrong-token'));
  assert.ok(urls.every((u) => u.startsWith('https://api.gcore.com/')));
});

test('gcore: the server id is read from the task when the port does not show it', async () => {
  const { fake, driver } = setup();
  fake.attach = false;
  assert.equal((await driver.order(ORDER)).id, `${marker()}:101:${fake.servers[0].id}`);
});

test('gcore: a token that no longer reaches the project does not make the server gone', async () => {
  for (const left of [[], [{ id: 205, name: 'ci' }]]) {
    const { fake, driver } = setup();
    const { id } = await driver.order(ORDER);
    fake.projects = left;
    const other = createDriver(fake.env, { fetchFn: fake.fetchFn, sleep: async () => {} });
    for (const call of [() => other.get(id), () => other.release(id), () => other.leftovers({ id, marker: marker() })]) {
      const e = await thrown(call());
      assert.equal(e.code, 'forbidden');
      assert.match(e.message, /Next step: cloudycloud providers add gcore/);
    }
    if (!left.length) await thrown(other.list());
  }
});

test('gcore: a list that changes between two pages is read again, and never returned short', async () => {
  const { fake, driver } = setup();
  const markers = fake.fill(120), route = fake.route;
  let changes = 1;
  fake.route = (method, path, q, body) => {
    const res = route(method, path, q, body);
    if (path.endsWith('/baremetal/servers') && q.get('offset') === '0' && changes > 0) { changes--; fake.servers.shift(); }
    return res;
  };
  const got = await driver.list();
  assert.deepEqual(got.map((s) => s.marker).sort(), [...markers].sort());
  assert.equal(got.filter((s) => s.type).length, 119, 'the server at the page border is not skipped');
  changes = Infinity;
  fake.fill(60);
  assert.equal((await thrown(driver.list())).code, 'transient');
});

test('gcore: a server that is listed as deleted does not stand for a running one or hide its port', async () => {
  const { fake, driver } = setup();
  const { id } = await driver.order(ORDER);
  fake.servers[0].status = 'deleted';
  fake.ports[0].attached_to = null;
  assert.equal(await driver.get(id), undefined);
  assert.equal((await driver.find(marker())).id, `${marker()}:101:-`);
  await driver.release(id);
  assert.deepEqual([fake.ports, fake.keys], [[], []]);
  assert.deepEqual(await driver.list(), []);
});

test('gcore: a return says so when the server lost its tag, and deletes nothing', async () => {
  const { fake, driver } = setup();
  const { id } = await driver.order(ORDER);
  fake.servers[0].tags = {};
  const e = await thrown(driver.release(id));
  assert.match(e.message, /was not deleted.*still bills/);
  assert.ok(!writes(fake).some((w) => w.startsWith('DELETE')));
  assert.ok(await driver.get(id));
});

test('gcore: a server is never ordered without an SSH key', async () => {
  const { fake, driver } = setup();
  const route = fake.route;
  fake.route = (method, path, ...rest) => (method === 'POST' && /ssh_keys/.test(path) ? new Response('{}', { status: 201 }) : route(method, path, ...rest));
  assert.equal((await thrown(driver.order(ORDER))).ordered, false);
  assert.equal(fake.orders(), 0);
});

test('gcore: slow answers do not stretch the wait for the server', async () => {
  const { fake, driver, later } = setup();
  Object.assign(fake, { lateTask: true, attach: false });
  const route = fake.route;
  fake.route = (method, path, ...rest) => { if (/\/tasks\//.test(path)) later(29_000); return route(method, path, ...rest); };
  const e = await thrown(driver.order(ORDER));
  assert.deepEqual([e.code, e.ordered], ['transient', undefined]);
  assert.ok(fake.log.filter((r) => /\/tasks\//.test(r.path)).length < 60);
});

test('gcore: an empty answer to the order still finds the server by its port', async () => {
  const { fake, driver } = setup();
  const route = fake.route;
  fake.route = (method, path, ...rest) => {
    const res = route(method, path, ...rest);
    return method === 'POST' && /\/projects\/\d+\/baremetal\/servers$/.test(path) ? new Response('', { status: 200 }) : res;
  };
  assert.equal((await driver.order(ORDER)).id, `${marker()}:101:${fake.servers[0].id}`);
  assert.equal(fake.orders(), 1);
});

test('gcore: a refused input is named', async () => {
  const { fake, driver } = setup();
  fake.fail('order', { status: 400, body: { type: 'validation-error', detail: '1 input is not valid.', errors: [{ loc: ['body', 'interfaces', 0, 'port_id'], code: 'incompatible_value', detail: 'x' }] } });
  assert.match((await thrown(driver.order(ORDER))).message, /body\.interfaces\.0\.port_id: incompatible_value/);
});

test('gcore: outgoing traffic is billed per GB, so the total is unknown', async () => {
  const { fake, driver } = setup();
  const route = fake.route;
  fake.route = (method, path, ...rest) => (path.endsWith('/pricing/baremetal/servers')
    ? new Response(JSON.stringify({ currency: 'USD', external_ips: { hourly: 0.005 }, egress_traffic: { per_gb: 0.01 } })) : route(method, path, ...rest));
  const [row] = await driver.types();
  assert.deepEqual(row.price.extras[1], { name: 'traffic out at USD 0.01/GB', hourly: null });
});

test('gcore: a second server with the same tag is left alone', async () => {
  const { fake, driver } = setup();
  const { id } = await driver.order(ORDER);
  const tags = { cloudycloud: marker() };
  const port = fake.addPort(tags);
  const second = { ...fake.servers[0], id: uuid(777), tags, interfaces: [{ port_id: port.id, ip_assignments: [] }] };
  port.attached_to = { resource_id: second.id, resource_type: 'baremetal_server' };
  fake.servers.push(second);

  const e = await thrown(driver.release(`${marker()}:101:-`));
  assert.match(e.message, /2 servers.*Next step:/);
  assert.ok(!writes(fake).some((w) => w.startsWith('DELETE')));

  await driver.release(id);
  fake.settle();
  assert.deepEqual(fake.servers.map((s) => s.id), [second.id]);
  assert.equal(await driver.get(id), undefined);
  assert.deepEqual(await driver.leftovers({ id, marker: marker() }), []);
});
