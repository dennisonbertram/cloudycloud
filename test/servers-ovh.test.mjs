// The OVHcloud driver against a fake API with the response shapes of https://eu.api.ovh.com/1.0/cloud.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDriver } from '../src/servers/ovh.mjs';
import { driverSuite } from './driver-contract.mjs';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const [A, B] = ['a'.repeat(32), 'b'.repeat(32)];
const KEY = 'appkeyFAKE1:appsecretFAKE2:consumerFAKE3';
const marker = (n = 1) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;
const sha = (s) => '$1$' + createHash('sha1').update(s).digest('hex');
const addon = (planCode, price, technical) => ({ planCode, pricings: [{ price, capacities: ['consumption'] }], ...(technical && { blobs: { technical } }) });
const hw = (cores, size) => ({ cpu: { cores }, memory: { size }, storage: { disks: [{ capacity: 960, number: 2 }] } });

function makeFake() {
  const [app, secret, consumer] = KEY.split(':');
  const state = { orders: 0, instances: [], keys: [], fails: {}, calls: [], projects: [{ project_id: A, projectName: 'agents', status: 'ok' }, { project_id: B, projectName: 'website', status: 'ok' }] };
  const flavor = (name, region, more) => ({ id: `${name}-${region}`, name, region, type: 'metal', osType: 'baremetal-linux', available: true, quota: 5, vcpus: 8, ram: 32, planCodes: { hourly: `${name}.consumption` }, ...more });
  state.flavors = [flavor('bm-s1', 'GRA11'), flavor('bm-s1', 'SBG7'), flavor('bm-m1', 'GRA11', { available: false }), flavor('bm-x9', 'GRA11'), flavor('metal.eg-32', 'GRA11'), flavor('b3-8', 'GRA11')];
  state.images = [{ id: 'img-vm', name: 'Ubuntu 24.04', flavorType: null }, { id: 'img-metal', name: 'Baremetal - Ubuntu 24.04', flavorType: null }];
  const add = (name, project, more) => {
    const i = { id: `inst-${state.instances.length + 1}`, name, project, region: 'GRA11', status: 'BUILD', created: '2026-12-27T12:00:00Z', flavorId: 'bm-s1-GRA11', planCode: 'bm-s1.consumption', ipAddresses: [], ...more };
    state.instances.push(i);
    return i;
  };
  const answer = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status });
  const notFound = () => answer(404, { class: 'Client::NotFound', message: 'Object not found' });

  function route(method, path, query, body) {
    if (path === '/me') return answer(200, { nichandle: 'xx11111-ovh', ovhSubsidiary: 'IE' });
    if (path === '/cloud/project') return answer(200, state.projects.map((p) => p.project_id));
    const [, , , P, what, a, b] = path.split('/');
    const known = state.projects.find((p) => p.project_id === P);
    if (!known) return answer(404, { class: 'Client::NotFound', message: `The requested object (serviceName = ${P}) does not exist` });
    if (!what) return answer(200, known);
    if (what === 'flavor') return answer(200, state.flavors.filter((f) => !query.get('region') || f.region === query.get('region')));
    if (what === 'image') { assert.equal(query.get('osType'), null); return answer(200, state.images); }
    if (what === 'region' && b === 'instance' && method === 'POST') {
      state.created = body;
      add(body.name, P, { region: a });
      state.keys.push({ id: `key-${body.name}`, name: body.sshKeyCreate.name, project: P });
      return answer(200, { id: 'op-1', action: 'instance#create', status: 'created', resourceId: null });
    }
    if (what === 'sshkey' && method === 'GET') return answer(200, state.keys.filter((k) => k.project === P));
    if (what === 'sshkey') { state.keys = state.keys.filter((k) => k.id !== a); return answer(200); }
    if (what === 'instance' && !a) return answer(200, state.instances.filter((i) => i.project === P));
    const i = state.instances.find((x) => x.id === a && x.project === P);
    if (!i) return notFound();
    if (method === 'DELETE') { i.status = 'DELETING'; return answer(200); }
    return answer(200, i);
  }

  async function fetchFn(address, init) {
    const url = new URL(address), path = url.pathname.replace('/1.0', ''), method = init.method;
    state.calls.push(`${method} ${path}`);
    if (path === '/auth/time') return answer(200, NOW / 1000 + 100);
    if (path === '/order/catalog/public/cloud') return answer(200, { locale: { currencyCode: state.currency ?? 'EUR' }, addons: [addon('bm-s1.consumption', 50000000, hw(4, 32)), addon('bm-m1.consumption', 85000000, hw(8, 64)), addon('publicip.ip.hour.consumption', 270000)] });
    const h = init.headers;
    if (h['x-ovh-application'] !== app || h['x-ovh-signature'] !== sha([secret, consumer, method, address, init.body ?? '', h['x-ovh-timestamp']].join('+'))) {
      return answer(403, { class: 'Client::Forbidden', message: 'This application key is invalid' });
    }
    const when = method === 'POST' ? 'order' : method === 'DELETE' && path.includes('/instance/') ? 'release'
      : /\/instance\/[^/]+$/.test(path) ? 'get' : path.endsWith('/instance') ? 'list' : undefined;
    if (when === 'order') state.orders++;
    const how = state.fails[when] ?? (when === 'list' && path.includes(B) ? state.fails.lastPage : undefined);
    if (how?.network) {
      if (how.after) route(method, path, url.searchParams, init.body && JSON.parse(init.body));
      throw new TypeError('fetch failed');
    }
    if (how) return answer(how.status, how.body);
    return route(method, path, url.searchParams, init.body && JSON.parse(init.body));
  }

  return {
    state, add, fetchFn,
    env: { OVH_API_KEY: KEY, OVH_PROJECT_ID: A },
    secrets: [KEY, app, secret, consumer],
    orders: () => state.orders,
    addForeign: () => add('web-1', A, { status: 'ACTIVE' }),
    // OVHcloud has no pages: a long list spans projects, and the last project is the last "page".
    fill: (n) => Array.from({ length: n }, (_, k) => add(marker(k + 100), k % 2 ? B : A, { status: 'ACTIVE' }).name),
    fail: (when, how) => { state.fails[when] = how; },
    settle: () => {
      state.instances = state.instances.filter((i) => i.status !== 'DELETING');
      for (const i of state.instances) Object.assign(i, { status: 'ACTIVE', ipAddresses: [{ ip: '2001:db8::1', type: 'public', version: 6 }, { ip: '203.0.113.7', type: 'public', version: 4 }] });
    },
  };
}

driverSuite('ovh', createDriver, makeFake);

const setup = (env = {}, more = {}) => {
  const fake = makeFake();
  return { fake, driver: createDriver({ ...fake.env, ...env }, { fetchFn: fake.fetchFn, sleep: async () => {}, now: () => NOW, ...more }) };
};
const order = (driver, more) => driver.order({ marker: marker(), type: 'bm-s1', region: 'GRA11', sshPublicKey: 'ssh-ed25519 AAAA', ...more });
const writes = (fake) => fake.state.calls.filter((c) => !c.startsWith('GET'));

test('ovh: check only reads; a key that is not three parts sends nothing', async () => {
  const { fake, driver } = setup();
  assert.deepEqual(await driver.check(), { account: 'OVHcloud account xx11111-ovh' });
  assert.deepEqual(writes(fake), []);
  const bad = setup({ OVH_API_KEY: 'one:two' });
  await assert.rejects(bad.driver.check(), { code: 'no_key', message: /Next step: cloudycloud providers add ovh/ });
  assert.deepEqual(bad.fake.state.calls, []);
});

test('ovh: signs with the server time and reads it again after a stale-time answer', async () => {
  const fake = makeFake(), sent = [];
  let stale = true;
  const driver = createDriver(fake.env, { now: () => NOW, sleep: async () => {}, fetchFn: async (url, init) => {
    sent.push({ url, init });
    if (url.endsWith('/me') && stale) { stale = false; return new Response('{"message":"Query out of time"}', { status: 400 }); }
    return fake.fetchFn(url, init);
  } });
  await assert.rejects(driver.check(), { code: 'transient' });
  await driver.check();
  assert.equal(sent.filter((r) => r.url.endsWith('/auth/time')).length, 2);
  const me = sent.find((r) => r.url.endsWith('/me')).init.headers;
  assert.equal(me['x-ovh-timestamp'], String(NOW / 1000 + 100));
  assert.equal(me['x-ovh-signature'], sha(`appsecretFAKE2+consumerFAKE3+GET+https://eu.api.ovh.com/1.0/me++${NOW / 1000 + 100}`));
});

test('ovh: types are the metal flavors in stock, priced in the account currency', async () => {
  const { fake, driver } = setup();
  fake.state.currency = 'GBP';
  const [s1, x9, ...rest] = await driver.types();
  assert.deepEqual(rest, []);
  assert.equal(driver.currency, 'GBP');
  assert.deepEqual(s1, { type: 'bm-s1', regions: ['GRA11', 'SBG7'], cores: 4, memoryGb: 32, diskGb: 960, price: { hourly: 0.5, once: 0, extras: [{ name: 'public IPv4', hourly: 0.0027 }] } });
  assert.equal(x9.price.hourly, null); // no catalog entry
});

test('ovh: orders the metal image with exactly the documented body', async () => {
  const { fake, driver } = setup();
  assert.deepEqual(await order(driver), { id: `${A}:inst-1:${marker()}` });
  assert.deepEqual(fake.state.created, {
    name: marker(), billingPeriod: 'hourly', flavor: { id: 'bm-s1-GRA11' }, bootFrom: { imageId: 'img-metal' },
    network: { public: true }, sshKeyCreate: { name: marker(), publicKey: 'ssh-ed25519 AAAA' },
  });
});

test('ovh: refuses before payment', async () => {
  const cases = [
    [{}, (s) => { s.flavors[0].quota = 0; }, 'quota_exceeded'],
    [{}, (s) => { s.flavors[0].available = false; }, 'out_of_stock'],
    [{}, (s) => { s.images = []; }, 'bad_request'],
    [{ OVH_PROJECT_ID: '' }, () => {}, 'bad_request'], // two projects, none chosen
    [{ OVH_PROJECT_ID: 'c'.repeat(32) }, () => {}, 'bad_request'],
  ];
  for (const [env, change, code] of cases) {
    const { fake, driver } = setup(env);
    change(fake.state);
    await assert.rejects(order(driver), { code, ordered: false, message: /Next step:/ });
    assert.deepEqual(writes(fake), []);
  }
});

test('ovh: a read that fails after the order never says "not ordered"', async () => {
  const { fake, driver } = setup();
  fake.fail('list', { status: 403, body: { message: 'This call has not been granted' } });
  const e = await order(driver).catch((x) => x);
  assert.equal(e.code, 'forbidden');
  assert.ok(!('ordered' in e));
  assert.equal(fake.orders(), 1);
});

test('ovh: an order that never shows up is unknown, after one POST', async () => {
  const fake = makeFake();
  const driver = createDriver(fake.env, { now: () => NOW, sleep: async () => { fake.state.instances = []; }, fetchFn: async (url, init) => {
    const res = await fake.fetchFn(url, init);
    if (init.method === 'POST') fake.state.instances = [];
    return res;
  } });
  const e = await order(driver).catch((x) => x);
  assert.equal(e.code, 'transient');
  assert.ok(!('ordered' in e));
  assert.equal(fake.orders(), 1);
});

test('ovh: servers in another project are seen; stopped is failed, deleted is gone; two of a name are an error', async () => {
  const { fake, driver } = setup();
  const i = fake.add(marker(), B, { status: 'SHUTOFF' });
  const [s] = await driver.list();
  assert.deepEqual([s.id, s.state, s.type], [`${B}:${i.id}:${marker()}`, 'failed', 'bm-s1']);
  i.status = 'DELETED';
  assert.equal(await driver.get(s.id), undefined);
  assert.deepEqual(await driver.list(), []);
  fake.add(marker(2), A);
  fake.add(marker(2), B);
  await assert.rejects(driver.find(marker(2)), { code: 'bad_request' });
});

test('ovh: release removes the SSH key, also when the instance is already gone', async () => {
  const { fake, driver } = setup();
  const { id } = await order(driver);
  fake.state.instances = [];
  await driver.release(id);
  assert.deepEqual(fake.state.keys, []);
  await assert.rejects(driver.release('a:../b:c'), { code: 'bad_request' });
});

test('ovh: a project that the key does not reach is no proof that the server is gone', async () => {
  const { fake, driver } = setup();
  const { id } = await order(driver);
  const [mine, other] = fake.state.projects;
  fake.state.projects = [other]; // the saved key now belongs to another account
  await assert.rejects(driver.get(id), { code: 'forbidden', message: /may still bill.*Next step:/ });
  await assert.rejects(driver.release(id), { code: 'forbidden' });
  fake.state.projects = [mine, other];
  assert.equal((await driver.get(id)).id, id);
});

test('ovh: an instance that no longer has our name is reported as it is and never deleted', async () => {
  const { fake, driver } = setup();
  const { id } = await order(driver);
  fake.state.instances[0].name = 'web-1';
  assert.equal((await driver.get(id)).marker, 'web-1');
  await assert.rejects(driver.release(id), { code: 'bad_request', message: /may still bill.*Next step:/ });
  assert.ok(!fake.state.calls.some((c) => c.startsWith('DELETE')));
});

test('ovh: a repeated release does not delete an instance that is already being deleted', async () => {
  const { fake, driver } = setup();
  const { id } = await order(driver);
  await driver.release(id);
  fake.fail('release', { status: 409, body: { message: 'Instance is being deleted' } });
  await driver.release(id);
  assert.equal((await driver.get(id)).state, 'releasing');
});

test('ovh: a wrong application secret asks for a new key', async () => {
  const { fake, driver } = setup();
  fake.fail('order', { status: 400, body: { errorCode: 'INVALID_SIGNATURE', message: 'Invalid signature' } });
  await assert.rejects(order(driver), { code: 'no_key', ordered: false, message: /Next step: cloudycloud providers add ovh/ });
});

test('ovh: a price that changed is seen on the next look', async () => {
  const { fake } = setup();
  let price = 50000000;
  const driver = createDriver(fake.env, { sleep: async () => {}, now: () => NOW, fetchFn: async (url, init) => (String(url).includes('/catalog/')
    ? new Response(JSON.stringify({ locale: { currencyCode: 'EUR' }, addons: [addon('bm-s1.consumption', price, hw(4, 32))] })) : fake.fetchFn(url, init)) });
  assert.equal((await driver.types())[0].price.hourly, 0.5);
  price = 70000000;
  assert.equal((await driver.types())[0].price.hourly, 0.7);
});
