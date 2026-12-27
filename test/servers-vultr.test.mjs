import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driverSuite } from './driver-contract.mjs';
import { createDriver } from '../src/servers/vultr.mjs';

const KEY = 'VULTRFAKEKEY000000000000000000000000';
const PASSWORD = 'fake-root-password-Zz9';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const marker = (n = 1) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;

const plan = (id, extra) => ({ id, cpu_cores: 4, cpu_manufacturer: 'Intel', ram: 32768, disk: 240, disk_count: 2, hourly_cost: 0.164, gpu_brand: 'none', deploy_ondemand: true, locations: ['sgp', 'sjc'], ...extra });

// The answers have the shapes of govultr and of the public endpoints.
function fakeVultr() {
  const plans = [
    plan('vbm-4c-32gb'),
    plan('vbm-a100-gpu', { gpu_brand: 'NVIDIA' }),
    plan('vbm-gh200', { cpu_manufacturer: 'NVIDIA' }),
    plan('vbm-nowhere'),
    plan('vbm-6c-32gb', { cpu_cores: 6, hourly_cost: 0.253, locations: ['ams'] }),
  ];
  const stock = { sgp: ['vbm-4c-32gb', 'vbm-a100-gpu', 'vbm-gh200'], sjc: [], ams: ['vbm-6c-32gb'] };
  const servers = new Map(), keys = new Map(), failing = {}, sent = [];
  let n = 0, orders = 0;
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  // The cursor ends in "=" like base64 can, so that the driver has to encode it.
  const offset = (url) => Number(Buffer.from(url.searchParams.get('cursor') ?? '', 'base64').toString().split(':')[0]);
  const page = (url, field, items, size) => {
    const at = offset(url);
    const to = at + Math.min(size, Number(url.searchParams.get('per_page')));
    const next = to < items.length ? Buffer.from(`${to}:`.padEnd(4, ':')).toString('base64') : '';
    return reply(200, { [field]: items.slice(at, to), meta: { total: items.length, links: { next, prev: '' } } });
  };
  const add = (extra) => {
    const id = `bm-${++n}`;
    servers.set(id, { id, plan: 'vbm-4c-32gb', region: 'sgp', status: 'pending', main_ip: '0.0.0.0', label: '', tags: [], default_password: PASSWORD, date_created: '2026-12-27T12:00:00+00:00', ...extra });
    return id;
  };
  const addKey = (name, date_created = '2026-12-27T12:00:00+00:00') => {
    const id = `key-${++n}`;
    keys.set(id, { id, name, ssh_key: 'ssh-ed25519 AAAA', date_created });
    return id;
  };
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
    sent.push({ method, path, body });
    if (init.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: 'Invalid API token.', status: 401 });
    let m;
    if (failing[`${method} ${path}`]) return answer(`${method} ${path}`, () => (method === 'POST' && path === '/v2/ssh-keys' ? addKey(body.name) : undefined));
    if (path === '/v2/account') return reply(200, { account: { name: '', email: 'me@example.com' } });
    if (path === '/v2/plans-metal') return page(url, 'plans_metal', plans, 2);
    if ((m = path.match(/^\/v2\/regions\/(\w+)\/availability$/))) return reply(200, { available_plans: stock[m[1]], available_vpc_only_plans: [] });
    if (path === '/v2/ssh-keys') {
      if (method === 'POST') return reply(201, { ssh_key: keys.get(addKey(body.name)) });
      return page(url, 'ssh_keys', [...keys.values()], 50);
    }
    if ((m = path.match(/^\/v2\/ssh-keys\/(.+)$/))) {
      return answer('release', () => (keys.delete(m[1]) ? reply(204) : reply(400, { error: 'Invalid ssh key' })));
    }
    if (path === '/v2/bare-metals') {
      if (method === 'POST') {
        orders++;
        let id;
        return answer('order', () => {
          id = add({ plan: body.plan, region: body.region, label: body.label, tags: body.tags });
          return reply(202, { bare_metal: servers.get(id) });
        });
      }
      const list = () => page(url, 'bare_metals', [...servers.values()], 50);
      return offset(url) + 50 >= servers.size ? answer('lastPage', () => answer('list', list)) : answer('list', list);
    }
    if ((m = path.match(/^\/v2\/bare-metals\/(.+)$/))) {
      const s = servers.get(m[1]);
      if (method === 'DELETE') return answer('release', () => { if (!s) return reply(404, { error: 'bare metal not found' }); s.destroyed = true; return reply(204); });
      return answer('get', () => (s ? reply(200, { bare_metal: s }) : reply(404, { error: 'bare metal not found', status: 404 })));
    }
    return reply(404, { error: 'not found' });
  }

  return {
    env: { VULTR_API_KEY: KEY }, secrets: [KEY], fetchFn, sent, servers, keys, add, addKey,
    orders: () => orders,
    addForeign: () => add({ label: 'web-1', tags: ['prod'] }),
    fill: (count) => Array.from({ length: count }, (_, i) => { add({ label: marker(i + 100) }); return marker(i + 100); }),
    fail: (when, how) => { failing[when] = how; },
    settle: () => {
      for (const s of servers.values()) {
        if (s.destroyed) servers.delete(s.id);
        else Object.assign(s, { status: 'active', main_ip: '203.0.113.7' });
      }
    },
  };
}

driverSuite('vultr', createDriver, fakeVultr);

const setup = () => {
  const fake = fakeVultr();
  return { fake, driver: createDriver(fake.env, { fetchFn: fake.fetchFn, sleep: async () => {}, now: () => NOW }) };
};
const order = (driver, n = 1) => driver.order({ marker: marker(n), type: 'vbm-4c-32gb', region: 'sgp', sshPublicKey: 'ssh-ed25519 AAAA' });
const names = (fake) => [...fake.keys.values()].map((k) => k.name).sort();
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };

test('vultr: types are only the x86_64 plans in stock, in the regions that have them', async () => {
  const { driver, fake } = setup();
  assert.deepEqual(await driver.types(), [
    { type: 'vbm-4c-32gb', regions: ['sgp'], cores: 4, memoryGb: 32, diskGb: 240, price: { hourly: 0.164, once: null, extras: [] } },
    { type: 'vbm-6c-32gb', regions: ['ams'], cores: 6, memoryGb: 32, diskGb: 240, price: { hourly: 0.253, once: null, extras: [] } },
  ]);
  fake.fail('GET /v2/regions/sjc/availability', { status: 500, body: {} });
  assert.equal((await thrown(driver.types())).code, 'transient');
});

test('vultr: check names the account by email when it has no name', async () => {
  assert.deepEqual(await setup().driver.check(), { account: 'me@example.com' });
});

test('vultr: two accounts with the same name are told apart', async () => {
  const account = async (email) => {
    const { fake } = setup();
    const fetchFn = async (url, init) => (String(url).endsWith('/v2/account') ? new Response(JSON.stringify({ account: { name: 'Ann', email } })) : fake.fetchFn(url, init));
    return (await createDriver(fake.env, { fetchFn }).check()).account;
  };
  assert.deepEqual([await account('a@example.com'), await account('b@example.com')], ['Ann <a@example.com>', 'Ann <b@example.com>']);
});

test('vultr: the order body, and no SSH key is left after a refusal', async () => {
  const { driver, fake } = setup();
  await order(driver);
  const [key] = fake.keys.keys();
  assert.deepEqual(fake.sent.find((r) => r.method === 'POST' && r.path === '/v2/bare-metals').body, {
    region: 'sgp', plan: 'vbm-4c-32gb', os_id: 2284, label: marker(), hostname: marker(), tags: [marker()], sshkey_id: [key], activation_email: false,
  });
  fake.fail('order', { status: 400, body: { error: 'no stock' } });
  const e = await thrown(order(driver, 2));
  assert.match(e.message, /no stock.*Next step: cloudycloud servers types vultr/);
  assert.deepEqual(names(fake), [marker()]);
});

test('vultr: an order with an unknown result keeps the key and never advises to run it again', async () => {
  const { driver, fake } = setup();
  for (const how of [{ network: true, after: true }, { status: 503, body: {} }, { status: 202, body: {} }]) {
    fake.fail('order', how);
    const e = await thrown(order(driver));
    assert.equal(e.ordered, undefined);
    assert.match(e.message, /Next step: cloudycloud ls, before you rent again/);
    assert.doesNotMatch(e.message, /run the command again/);
  }
  assert.equal(fake.keys.size, 3);
});

test('vultr: a lost answer on the SSH key orders nothing and removes the key', async () => {
  const { driver, fake } = setup();
  fake.fail('POST /v2/ssh-keys', { network: true, after: true });
  assert.equal((await thrown(order(driver))).ordered, false);
  assert.equal(fake.orders(), 0);
  assert.equal(fake.keys.size, 0);
});

test('vultr: a server is gone on 404 or on the text, never on another failure', async () => {
  const { driver, fake } = setup();
  assert.equal(await driver.get('none'), undefined);
  fake.fail('get', { status: 400, body: { error: 'bare metal not found' } });
  assert.equal(await driver.get('none'), undefined);
  for (const how of [{ status: 400, body: { error: 'other' } }, { status: 500, body: { error: 'bare metal not found' } }, { status: 200, body: {} }]) {
    fake.fail('get', how);
    await thrown(driver.get('none'));
  }
});

test('vultr: a server without a marker is not destroyed', async () => {
  const { driver, fake } = setup();
  const id = fake.addForeign();
  assert.equal((await thrown(driver.release(id))).code, 'bad_request');
  assert.ok(!fake.sent.some((r) => r.method === 'DELETE'));
});

test('vultr: a failed key delete still destroys the server, and is reported', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  const [key] = fake.keys.keys();
  fake.fail(`DELETE /v2/ssh-keys/${key}`, { status: 500, body: {} });
  await thrown(driver.release(id));
  assert.equal(fake.servers.get(id).destroyed, true);
  assert.deepEqual(await driver.leftovers({ id, marker: marker() }), [{ kind: 'ssh_key', id: key, price: null }]);
});

test('vultr: a key left behind by a server that is gone is removed, whatever its age, and no other key', async () => {
  const { fake } = setup();
  fake.addKey(marker(1));
  fake.addKey(marker(2), '2026-12-27T10:00:00+00:00'); // another computer on the same account
  fake.addKey('laptop', '2026-12-27T10:00:00+00:00');
  const fresh = createDriver(fake.env, { fetchFn: fake.fetchFn, sleep: async () => {}, now: () => NOW });
  await fresh.release('bm-gone');
  assert.deepEqual(names(fake), [marker(1), marker(2), 'laptop'].sort());
  assert.equal((await fresh.leftovers({ id: 'bm-gone', marker: marker(1) })).length, 1);
  await fresh.release('bm-gone');
  assert.deepEqual(names(fake), [marker(2), 'laptop'].sort());
  await fresh.leftovers({ id: 'bm-gone', marker: 'laptop' });
  await fresh.release('bm-gone');
  assert.deepEqual(names(fake), [marker(2), 'laptop'].sort());
});

test('vultr: a missing or odd id is an error, never "gone"', async () => {
  const { driver, fake } = setup();
  for (const id of [undefined, null, '', '..', 'a/b']) {
    assert.equal((await thrown(driver.get(id))).code, 'bad_request');
    assert.equal((await thrown(driver.release(id))).code, 'bad_request');
  }
  assert.equal(fake.sent.length, 0);
});

test('vultr: a list whose next page is unknown or repeats is an error, not a short list or a hang', { timeout: 5000 }, async () => {
  for (const links of [{}, { next: 'c2FtZQ==' }]) {
    let n = 0;
    const fetchFn = async () => { if (++n > 50) await new Promise(() => {}); return new Response(JSON.stringify({ bare_metals: [], meta: { links } })); };
    const e = await thrown(createDriver({ VULTR_API_KEY: KEY }, { fetchFn, sleep: async () => {} }).list());
    assert.equal(e.code, 'transient');
  }
});

test('vultr: a refused return says that the server may bill, not to look at types', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  fake.fail(`DELETE /v2/bare-metals/${id}`, { status: 400, body: { error: 'server is locked' } });
  const e = await thrown(driver.release(id));
  assert.match(e.message, /server is locked.*may still bill\. Next step: .*console\.vultr\.com/);
  assert.doesNotMatch(e.message, /servers types/);
});

test('vultr: the root password is in no answer and no error', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  const out = [await driver.get(id), await driver.list(), await driver.find(marker())];
  fake.addForeign();
  out.push(await thrown(driver.release([...fake.servers.keys()].at(-1))).then((e) => e.message));
  assert.ok(!JSON.stringify(out).includes(PASSWORD));
});
