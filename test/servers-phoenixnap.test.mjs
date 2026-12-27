import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDriver } from '../src/servers/phoenixnap.mjs';
import { driverSuite } from './driver-contract.mjs';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake cloudycloud';
const MARK = 'cc-0a1b2c3d-00000001';
const env = { PHOENIXNAP_CLIENT_ID: 'clientid-1234567890', PHOENIXNAP_API_KEY: 'client-secret-abcdef' };
const TOKEN = 'token-zyxwvu';
const BASIC = Buffer.from(`${env.PHOENIXNAP_CLIENT_ID}:${env.PHOENIXNAP_API_KEY}`).toString('base64');

const hourly = (location, price) => ({ location, pricingModel: 'HOURLY', price, priceUnit: 'HOUR' });
const product = (productCode, cpu, storage, plans) => ({ productCode, productCategory: 'SERVER', metadata: { cpu, cpuCount: 1, coresPerCpu: 4, ramInGb: 16, storage }, plans });
const PRODUCTS = [
  product('s0.d1.small', 'Single Intel E3-1240v3', '2x 240GB SSD', [hourly('ASH', 0.08), hourly('PHX', 0.08), { location: 'PHX', pricingModel: 'ONE_MONTH_RESERVATION', price: 50, priceUnit: 'MONTH' }]),
  product('a1.c5.large', 'Ampere Altra Q80-30', '2x 1TB NVMe', [hourly('PHX', 0.5)]),
  product('monthly.only', 'Intel Xeon E-2356G', '1x 1TB NVMe', [{ location: 'PHX', pricingModel: 'ONE_MONTH_RESERVATION', price: 90, priceUnit: 'MONTH' }]),
  product('sold.out', 'Intel Xeon E-2388G', '1x 1TB NVMe', [hourly('PHX', 0.3)]),
  product('two.disks', 'Intel Xeon 6767P', '1x 4TB NVMe + 1x 1TB NVMe Boot Drive', [hourly('NLD', 1)]),
];
const stock = (productCode, ...locations) => ({ productCode, productCategory: 'SERVER', locationAvailabilityDetails: locations.map((location) => ({ location, minQuantityAvailable: true, availableQuantity: 3 })) });
const STOCK = [stock('s0.d1.small', 'ASH', 'PHX'), stock('a1.c5.large', 'PHX'), stock('monthly.only', 'PHX'), stock('two.disks', 'NLD')];
const IPS = [['range-31', 0.007], ['range-30', 0.014]].map(([productCode, price]) => ({ productCode, productCategory: 'PUBLIC_IP', plans: [hourly('GLOBAL', price)] }));

function fake() {
  const servers = new Map(), blocks = new Map(), fails = {}, calls = [];
  let n = 0, orders = 0;
  const state = { quota: { id: 'bmc.servers.max_count', limit: 1, used: 0 }, keepBlocks: false, fails, calls, blocks, servers };
  const answer = (status, body) => new Response(body === undefined ? undefined : JSON.stringify(body), { status });
  const add = (hostname, extra) => {
    const id = `srv${++n}`, block = `blk${n}`;
    servers.set(id, { id, status: 'creating', hostname, type: 's0.d1.small', location: 'PHX', publicIpAddresses: [`131.153.0.${n % 250}`], networkConfiguration: { ipBlocksConfiguration: { ipBlocks: [{ id: block }] } }, ...extra });
    blocks.set(block, { id: block, cidrBlockSize: '/31', status: 'assigned', assignedResourceId: id });
    return id;
  };
  const unassign = (b) => { b.status = 'unassigned'; delete b.assignedResourceId; };

  async function fetchFn(url, init) {
    const { hostname, pathname, searchParams } = new URL(url), method = init.method;
    const body = init.body?.startsWith('{') ? JSON.parse(init.body) : undefined;
    if (hostname === 'auth.phoenixnap.com') {
      assert.equal(init.body, 'grant_type=client_credentials');
      if (init.headers.authorization !== `Basic ${BASIC}`) return answer(401, { error: 'invalid_client' });
      return answer(200, { access_token: TOKEN, expires_in: 900 });
    }
    calls.push({ method, pathname, body });
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    const one = pathname.match(/^\/bmc\/v1\/servers\/([^/]+)(\/actions\/deprovision)?$/);
    const block = pathname.match(/^\/ips\/v1\/ip-blocks\/([^/]+)$/);
    const when = pathname === '/bmc/v1/servers' ? (method === 'POST' ? 'order' : fails.lastPage ? 'lastPage' : 'list')
      : one ? (one[2] ? 'release' : 'get') : block ? method.toLowerCase() : pathname;
    const how = fails[when];
    if (when === 'order' && method === 'POST') orders++;
    const failNow = () => { if (how.network) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); return answer(how.status, how.body); };
    if (how && !how.after) return failNow();
    let res;
    if (when === 'order') res = answer(200, servers.get(add(body.hostname)));
    else if (when === 'list' || when === 'lastPage') res = answer(200, [...servers.values()]);
    else if (one) {
      const s = servers.get(one[1]);
      if (!s) res = answer(403, { message: 'This resource cannot be accessed.' });
      else if (!one[2]) res = answer(200, s);
      else {
        s.deleteIpBlocks = body.deleteIpBlocks;
        s.status = 'deleting';
        res = answer(202, 'The server has been deprovisioned.');
      }
    } else if (pathname === '/ips/v1/ip-blocks') res = answer(200, [...blocks.values()]);
    else if (block) {
      const b = blocks.get(block[1]);
      if (!b) res = answer(method === 'PATCH' ? 404 : 403, { message: 'not found' }); // no 404 is documented for DELETE
      else if (method === 'PATCH') res = answer(200, Object.assign(b, body));
      else { blocks.delete(b.id); res = answer(200, { result: 'IP Block has been deleted.', ipBlockId: b.id }); }
    } else if (pathname === '/bmc/v1/quotas') res = answer(200, [state.quota]);
    else if (pathname === '/billing/v1/products') res = answer(200, searchParams.get('productCategory') === 'PUBLIC_IP' ? IPS : PRODUCTS);
    else if (pathname === '/billing/v1/product-availability') res = answer(200, STOCK);
    else res = answer(404, { message: 'no such path' });
    return how ? failNow() : res;
  }

  return Object.assign(state, {
    env, secrets: [env.PHOENIXNAP_CLIENT_ID, env.PHOENIXNAP_API_KEY, TOKEN, BASIC], fetchFn,
    orders: () => orders,
    addForeign: () => add('web-1'),
    fill: (count) => Array.from({ length: count }, (_, i) => { const m = `cc-0a1b2c3d-${(i + 100).toString(16).padStart(8, '0')}`; add(m); return m; }),
    fail: (when, how) => { if (how) fails[when] = how; else delete fails[when]; },
    settle() {
      for (const s of servers.values()) {
        if (s.status === 'creating') s.status = 'powered-on';
        else if (s.status === 'deleting') {
          servers.delete(s.id);
          for (const b of blocks.values()) if (b.assignedResourceId === s.id) { if (state.keepBlocks || !s.deleteIpBlocks) unassign(b); else blocks.delete(b.id); }
        }
      }
    },
  });
}

driverSuite('phoenixnap', createDriver, fake);

const setup = (e = env) => { const f = fake(); return { f, d: createDriver(e, { fetchFn: f.fetchFn, sleep: async () => {} }) }; };
const order = (d, marker = MARK) => d.order({ marker, type: 's0.d1.small', region: 'PHX', sshPublicKey: KEY });
const sent = (f, method) => f.calls.filter((c) => c.method === method);

test('phoenixnap: check names the client, and a missing or rejected value is no_key', async () => {
  assert.deepEqual(await setup().d.check(), { account: 'phoenixNAP API client clientid (' + createHash('sha256').update(env.PHOENIXNAP_CLIENT_ID).digest('hex').slice(0, 12) + ')' });
  for (const e of [{ PHOENIXNAP_CLIENT_ID: 'x' }, { PHOENIXNAP_API_KEY: 'x' }, { ...env, PHOENIXNAP_API_KEY: 'wrong' }]) {
    await assert.rejects(setup(e).d.check(), { code: 'no_key', message: /Next step: cloudycloud providers add phoenixnap$/ });
  }
  await assert.rejects(order(setup({ ...env, PHOENIXNAP_API_KEY: 'wrong' }).d), { code: 'no_key', ordered: false });
});

test('phoenixnap: types are x86_64, hourly and in stock, with the IP block as an extra', async () => {
  const { d, f } = setup();
  const extras = [{ name: 'public IPv4 /31', hourly: 0.007 }];
  assert.deepEqual(await d.types(), [
    { type: 's0.d1.small', regions: ['PHX', 'ASH'], cores: 4, memoryGb: 16, diskGb: 480, price: { hourly: 0.08, once: 0, extras } },
    { type: 'two.disks', regions: ['NLD'], cores: 4, memoryGb: 16, diskGb: 5000, price: { hourly: 1, once: 0, extras } },
  ]);
  const fetchFn = async (url, init) => (String(url).endsWith('PUBLIC_IP') ? new Response('{}', { status: 400 }) : f.fetchFn(url, init));
  assert.equal((await createDriver(env, { fetchFn }).types())[0].price.extras[0].hourly, null);
});

test('phoenixnap: the order is hourly, with only this key, and logs in as ubuntu', async () => {
  const { d, f } = setup();
  await order(d);
  assert.equal(d.sshUser, 'ubuntu');
  assert.deepEqual(sent(f, 'POST')[0].body, {
    hostname: MARK, description: 'Rented by Cloudy Cloud', os: 'ubuntu/noble', type: 's0.d1.small', location: 'PHX',
    pricingModel: 'HOURLY', networkType: 'PUBLIC_ONLY', installDefaultSshKeys: false, sshKeys: [KEY],
  });
});

test('phoenixnap: tells sold out from a full quota, and an unknown result from both', async () => {
  const { d, f } = setup();
  f.fail('order', { status: 406, body: { message: 'no servers available' } });
  await assert.rejects(order(d), { code: 'out_of_stock', ordered: false, message: /Next step: cloudycloud servers types phoenixnap$/ });
  f.fail('order', { status: 403, body: { message: 'refused' } });
  await assert.rejects(order(d), { code: 'forbidden', ordered: false });
  f.quota.used = 1;
  await assert.rejects(order(d), { code: 'quota_exceeded', ordered: false, message: /allows 1 server and 1 is in use.*account-details$/ });
  f.fail('/bmc/v1/quotas', { status: 500, body: {} });
  await assert.rejects(order(d), { code: 'forbidden', message: /refused/ });
  f.fail('order', { status: 409, body: {} });
  await assert.rejects(order(d), (e) => e.code === 'transient' && e.ordered === undefined);
});

test('phoenixnap: a refused id is gone only when the full list does not hold it', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  f.fail('get', { status: 403, body: {} });
  await assert.rejects(d.get(id), { code: 'forbidden' });
  assert.equal(await d.get('absent'), undefined);
  f.fail('list', { status: 500, body: {} });
  await assert.rejects(d.get('absent'), { code: 'transient' });
  await assert.rejects(d.get('../quotas'), { code: 'bad_request' });
});

test('phoenixnap: an IP block that outlives the server is named with its price, then deleted', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  f.settle();
  f.keepBlocks = true;
  await d.release(id);
  f.settle();
  assert.deepEqual(await d.leftovers({ id, marker: MARK }), [{ kind: 'ip-block', id: 'blk1', price: 0.007 }]);
  await d.release(id);
  assert.deepEqual(await d.leftovers({ id, marker: MARK }), []);
  assert.equal(f.blocks.size, 0);
});

test('phoenixnap: a block whose mark failed is still reported and deleted', async () => {
  const { d, f } = setup();
  f.fail('patch', { status: 500, body: {} });
  const { id } = await order(d);
  assert.equal(f.orders(), 1);
  f.settle();
  f.keepBlocks = true;
  await d.release(id);
  assert.equal(f.servers.get('srv1').status, 'deleting');
  f.settle();
  assert.deepEqual((await d.leftovers({ id, marker: MARK })).map((x) => x.id), ['blk1']);
  await d.release(id);
  assert.equal(f.blocks.size, 0);
});

const attach = (f, description) => {
  f.blocks.set('mine', { id: 'mine', cidrBlockSize: '/29', status: 'assigned', assignedResourceId: 'srv1', description });
  f.servers.get('srv1').networkConfiguration.ipBlocksConfiguration.ipBlocks.push({ id: 'mine' });
};

test('phoenixnap: a block that the user attached later is neither renamed nor deleted', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  f.settle();
  attach(f, 'my addresses');
  await d.release(id);
  f.settle();
  await d.release(id);
  assert.deepEqual([...f.blocks.values()].map((b) => [b.id, b.description]), [['mine', 'my addresses']]);
  assert.deepEqual(await d.leftovers({ id, marker: MARK }), []);
});

test('phoenixnap: when the ordered blocks are not known, none is deleted and they stay reported', async () => {
  const { d, f } = setup();
  f.fail('order', { network: true, after: true });
  await assert.rejects(order(d));
  f.fail('order', null);
  const { id } = await d.find(MARK);
  f.settle();
  attach(f, 'my addresses');
  f.fail('patch', { status: 500, body: {} });
  await assert.rejects(d.release(id), { code: 'transient' });
  assert.equal(f.servers.get('srv1').status, 'powered-on');
  f.fail('patch', null);
  await d.release(id);
  f.settle();
  await assert.rejects(d.release(id), { message: /IP block blk1, mine .*Next step:/ });
  assert.equal(f.blocks.size, 2);
  assert.match(f.blocks.get('mine').description, /^my addresses \[cloudycloud check /);
  assert.deepEqual((await d.leftovers({ id, marker: MARK })).map((x) => x.id), ['blk1', 'mine']);
});

test('phoenixnap: the block is marked at the order, so it is found after the server was deleted elsewhere', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  assert.equal(f.blocks.get('blk1').description, `${MARK} srv1`);
  f.servers.delete('srv1'); // in the portal, which kept the block
  f.blocks.set('blk1', { ...f.blocks.get('blk1'), status: 'unassigned', assignedResourceId: undefined });
  assert.equal((await d.leftovers({ marker: MARK })).length, 1);
  await d.release(id);
  assert.equal(f.blocks.size, 0);
});

test('phoenixnap: a block whose own note mentions the server is not ours', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  f.settle();
  f.blocks.set('mine', { id: 'mine', cidrBlockSize: '/29', status: 'unassigned', description: `keep this, was on ${id} ${MARK}` });
  await d.release(id);
  f.settle();
  await d.release(id);
  assert.deepEqual([...f.blocks.keys()], ['mine']);
  assert.deepEqual(await d.leftovers({ id, marker: MARK }), []);
});

test('phoenixnap: a server without a marker is never returned', async () => {
  const { d, f } = setup();
  const id = f.addForeign();
  await assert.rejects(d.release(id), { code: 'bad_request' });
  assert.ok(f.calls.every((c) => c.method === 'GET'));
});

test('phoenixnap: a refused delete counts as done only when the block is gone', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  f.settle();
  f.keepBlocks = true;
  await d.release(id);
  f.settle();
  f.fail('delete', { status: 403, body: {} });
  await assert.rejects(d.release(id), { code: 'forbidden' });
  f.fail('delete', { status: 403, body: {}, after: true }); // phoenixNAP removed it in between
  await d.release(id);
  assert.equal(f.blocks.size, 0);
});

test('phoenixnap: a server that is deleting is not deprovisioned again', async () => {
  const { d, f } = setup();
  const { id } = await order(d);
  f.settle();
  await d.release(id);
  await d.release(id);
  assert.equal(sent(f, 'POST').filter((c) => c.pathname.endsWith('/deprovision')).length, 1);
});
