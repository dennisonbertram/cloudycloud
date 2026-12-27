// Google Cloud driver against a fake built from the shapes of the Compute Engine and Cloud Billing discovery documents.
// The catalog's SKU descriptions are not in them; the N2 ones give the published n2-standard-8 price in us-central1.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDriver } from '../src/servers/google.mjs';
import { driverSuite } from './driver-contract.mjs';

const { privateKey: PEM, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const TOKEN = 'ya29.fake-token-22222222';
const PROJECT = 'my-project-123';
const ZONE = 'us-central1-a';
const PUB = 'ssh-ed25519 AAAAfake cloudycloud';
const marker = (n) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;
const NOW = Date.parse('2026-12-27T12:00:00Z');

const dir = mkdtempSync(join(tmpdir(), 'cc-google-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name, content) => { writeFileSync(join(dir, name), content); return join(dir, name); };
const KEY_FILE = file('key.json', JSON.stringify({ type: 'service_account', project_id: PROJECT, private_key_id: 'kid-1', private_key: PEM, client_email: `cc@${PROJECT}.iam.gserviceaccount.com`, token_uri: 'https://evil.example/token' }));

const sku = (description, usageUnit, nanos, regions = ['us-central1'], tiers) => ({
  description, serviceRegions: regions, category: { usageType: 'OnDemand' },
  pricingInfo: [{ pricingExpression: { usageUnit, tieredRates: tiers ?? [{ startUsageAmount: 0, unitPrice: { currencyCode: 'USD', units: '0', nanos } }] } }],
});

function makeFake() {
  const instances = [], rules = [], disks = [], ops = [], failures = {}, inserts = [], tokens = [], calls = [];
  let orders = 0, n = 0, opError, instanceAfterError = false, stuck = false;
  const catalog = [
    sku('N2 Instance Core running in Americas', 'h', 31_611_000),
    sku('N2 Instance Ram running in Americas', 'GiBy.h', 4_237_000),
    sku('N2 Custom Instance Core running in Americas', 'h', 99_000_000),
    sku('N2 Instance Core running in Frankfurt', 'h', 40_000_000, ['europe-west3']),
    { ...sku('N2 Instance Core running in Americas', 'h', 1), category: { usageType: 'Preemptible' } },
    sku('Balanced PD Capacity', 'GiBy.mo', 100_000_000),
    sku('External IP Charge on a Standard VM', 'h', 0, ['global'], [{ startUsageAmount: 0, unitPrice: { currencyCode: 'USD', nanos: 0 } }, { startUsageAmount: 744, unitPrice: { currencyCode: 'USD', nanos: 5_000_000 } }]),
  ];

  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const gone = () => reply(404, { error: { code: 404, message: 'The resource was not found', errors: [{ reason: 'notFound' }] } });
  const operation = (over) => { const o = { kind: 'compute#operation', name: `operation-${++n}`, status: stuck ? 'RUNNING' : 'DONE', ...over }; ops.push(o); return o; };
  const add = (zone, name, labels, over) => {
    const s = { id: String(++n), zone, name, labels, status: 'PROVISIONING', machineType: `zones/${zone}/machineTypes/n2-standard-8`, creationTimestamp: '2026-12-27T12:00:00Z', networkInterfaces: [{ accessConfigs: [{}] }], ...over };
    instances.push(s);
    return s;
  };

  function compute(method, u, body) {
    const q = u.searchParams;
    const [scope, ...rest] = u.pathname.replace(`/compute/v1/projects/${PROJECT}/`, '').split('/');
    const page = (items, make) => {
      const at = Number(q.get('pageToken') ?? 0), size = Math.min(50, Number(q.get('maxResults')));
      if (failures.lastPage && at + size >= items.length) return reply(failures.lastPage.status, failures.lastPage.body);
      return reply(200, { ...make(items.slice(at, at + size)), ...(at + size < items.length && { nextPageToken: String(at + size) }) });
    };
    if (scope === 'aggregated') {
      return page(instances, (some) => ({ kind: 'compute#instanceAggregatedList', items: { 'zones/europe-west1-b': { warning: { code: 'NO_RESULTS_ON_PAGE' } }, ...Object.fromEntries(some.map((s) => s.zone).map((z) => [`zones/${z}`, { instances: some.filter((s) => s.zone === z) }])) } }));
    }
    const [zone, kind, name] = scope === 'zones' ? rest : ['global', ...rest];
    if (kind === 'operations') {
      if (name) return reply(200, ops.find((o) => o.name === name));
      return reply(200, { kind: 'compute#operationList', items: ops.filter((o) => o.zone === zone) });
    }
    if (kind === 'firewalls') {
      if (method === 'POST') { rules.push(body); return reply(200, operation()); }
      if (!name) return reply(200, { kind: 'compute#firewallList', items: rules });
      const i = rules.findIndex((r) => r.name === name);
      if (i < 0) return gone();
      if (method === 'DELETE') { rules.splice(i, 1); return reply(200, operation()); }
      return reply(200, rules[i]);
    }
    if (kind === 'machineTypes') {
      const cpus = Number(name.split('-').pop());
      return name.startsWith('n2-') ? reply(200, { name, guestCpus: cpus, memoryMb: cpus * 4096 }) : gone();
    }
    if (kind === 'disks') { const d = disks.find((x) => x.zone === zone && x.name === name); return d ? reply(200, d) : gone(); }
    if (method === 'POST') {
      orders++;
      inserts.push({ body, requestId: q.get('requestId') });
      const targetId = `77${orders}`;
      const op = operation({ operationType: 'insert', zone, targetId, targetLink: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${zone}/instances/${body.name}`, ...(opError && { error: { errors: [opError] } }) });
      if (!opError || instanceAfterError) {
        add(zone, body.name, body.labels, { id: targetId });
        disks.push({ zone, name: body.name, labels: body.disks[0].initializeParams.labels, autoDelete: true });
      }
      return reply(200, op);
    }
    const s = instances.find((x) => x.zone === zone && x.name === name);
    if (!s) return gone();
    if (method === 'DELETE') { s.status = 'STOPPING'; return reply(200, operation()); }
    return reply(200, s);
  }

  const fake = {
    env: { CLOUDY_CLOUD_GOOGLE_KEY_FILE: KEY_FILE },
    secrets: [PEM, TOKEN],
    instances, rules, disks, ops, inserts, catalog, tokens, calls, add,
    operationFails: (code, keep = false) => { opError = code && { code, message: 'no room' }; instanceAfterError = keep; },
    operationHangs: (on) => { stuck = on; },
    async fetchFn(url, init) {
      const u = new URL(url), method = init.method;
      calls.push(`${method} ${u.host}${u.pathname}`);
      if (u.host === 'oauth2.googleapis.com') {
        tokens.push(new URLSearchParams(init.body));
        return reply(200, { access_token: TOKEN, expires_in: 3600, token_type: 'Bearer' });
      }
      assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
      if (u.host === 'cloudbilling.googleapis.com') {
        if (failures.billing) return reply(403, { error: { message: 'Cloud Billing API has not been used' } });
        const at = Number(u.searchParams.get('pageToken') ?? 0);
        return reply(200, { skus: catalog.slice(at, at + 3), ...(at + 3 < catalog.length && { nextPageToken: String(at + 3) }) });
      }
      assert.equal(u.host, 'compute.googleapis.com');
      const isServer = /\/(instances)(\/|$)/.test(u.pathname);
      const when = !isServer ? undefined : method === 'POST' ? 'order' : method === 'DELETE' ? 'release' : /instances\/./.test(u.pathname) ? 'get' : 'list';
      const how = failures[when];
      const body = init.body && JSON.parse(init.body);
      if (how?.network) {
        if (how.after) compute(method, u, body);
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      if (how) { if (when === 'order') orders++; return reply(how.status, how.body); }
      return compute(method, u, body);
    },
    orders: () => orders,
    addForeign: () => add('europe-west4-a', 'web', { team: 'x' }),
    fill: (count) => Array.from({ length: count }, (_, i) => { add('us-east1-b', marker(i + 1), { cloudycloud: marker(i + 1) }); return marker(i + 1); }),
    fail: (when, how) => { failures[when] = how; },
    settle() {
      for (const o of ops) o.status = 'DONE';
      for (let i = instances.length - 1; i >= 0; i--) {
        const s = instances[i];
        if (s.status !== 'STOPPING') { Object.assign(s, { status: 'RUNNING', networkInterfaces: [{ accessConfigs: [{ natIP: '203.0.113.7' }] }] }); continue; }
        instances.splice(i, 1);
        const d = disks.findIndex((x) => x.name === s.name && x.autoDelete);
        if (d >= 0) disks.splice(d, 1);
      }
    },
  };
  return fake;
}

driverSuite('google', createDriver, makeFake);

const setup = (env, fake = makeFake(), over) => ({ fake, driver: createDriver({ ...fake.env, ...env }, { fetchFn: fake.fetchFn, sleep: async () => {}, now: () => NOW, ...over }) });
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
const order = { marker: marker(1), type: 'n2-standard-8', region: ZONE, sshPublicKey: PUB };
const id = `${ZONE}/${marker(1)}/771`;
const inserted = (f) => f.calls.filter((c) => c.startsWith('POST') && c.endsWith('/instances')).length;

test('the token request is signed with the key and goes to the fixed address, once while it is valid', async () => {
  const fake = makeFake();
  let at = NOW;
  const { driver } = setup({}, fake, { now: () => at });
  assert.deepEqual(await driver.check(), { account: PROJECT });
  await driver.check();
  assert.equal(fake.tokens.length, 1);
  assert.equal(fake.tokens[0].get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [head, claims, signature] = fake.tokens[0].get('assertion').split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, signature, 'base64url'));
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://oauth2.googleapis.com/token');
  at += 3400_000;
  await driver.check();
  assert.equal(fake.tokens.length, 2);
});

test('a key file that cannot be used is named, with no part of it in the error', async () => {
  const cases = {
    'could not be read': join(dir, 'absent.json'),
    'is not JSON': file('bad.json', `{"private_key": "${PEM}`),
    'not a service account key': file('user.json', '{"type":"authorized_user","refresh_token":"x"}'),
    'lacks project_id': file('half.json', '{"type":"service_account"}'),
    'could not be read.': file('pem.json', JSON.stringify({ type: 'service_account', project_id: PROJECT, client_email: 'a@b', private_key: 'MIIsecret' })),
    'must be a full path': 'key.json',
  };
  for (const [text, path] of Object.entries(cases)) {
    const { driver, fake } = setup({ CLOUDY_CLOUD_GOOGLE_KEY_FILE: path });
    const e = await thrown(driver.order(order));
    assert.equal(e.code, 'no_key');
    assert.equal(e.ordered, false);
    assert.ok(e.message.includes(text), e.message);
    assert.match(e.message, /disableServiceAccountKeyCreation.*Next step: cloudycloud providers add google$/);
    assert.ok(!e.message.includes('MII') && !e.message.includes('PRIVATE KEY'));
    assert.deepEqual(fake.calls, []);
  }
});

test('a refused sign-in orders nothing', async () => {
  const fake = makeFake();
  const fetchFn = async () => new Response('{"error":"invalid_grant"}', { status: 400 });
  const e = await thrown(setup({}, fake, { fetchFn }).driver.order(order));
  assert.equal(e.ordered, false);
  assert.match(e.message, /invalid_grant.*Next step: cloudycloud providers add google/);
});

test('the server has no Google access, only its own SSH key, nested virtualization and a rule for port 22', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  await driver.order({ ...order, marker: marker(2) });
  const [{ body, requestId }, second] = fake.inserts;
  assert.deepEqual(body.serviceAccounts, []);
  assert.equal(body.advancedMachineFeatures.enableNestedVirtualization, true);
  assert.equal(body.disks[0].autoDelete, true);
  assert.equal(body.scheduling, undefined);
  assert.deepEqual(body.metadata.items.map((x) => [x.key, x.value]), [['ssh-keys', `ccadmin:${PUB}`], ['block-project-ssh-keys', 'TRUE'], ['enable-oslogin', 'FALSE']]);
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(second.requestId, requestId);
  assert.deepEqual(fake.rules[0].targetTags, body.tags.items);
  assert.deepEqual(fake.rules[0].allowed, [{ IPProtocol: 'tcp', ports: ['22'] }]);
  assert.equal(driver.sshUser, 'ccadmin');
});

test('prices are the sum of the vCPU and memory SKUs of the region, with disk and address as extras', async () => {
  const { driver } = setup();
  const [t] = await driver.types();
  assert.deepEqual(t, { type: 'n2-standard-8', regions: [ZONE], cores: 8, memoryGb: 32, diskGb: 100, price: { hourly: 0.388472, once: 0, extras: [{ name: '100 GB disk', hourly: 0.013699 }, { name: 'public IPv4', hourly: 0.005 }, { name: 'traffic out, billed per GB', hourly: null }] } });
});

test('zones of one region share a row, and another region has its own price', async () => {
  const { driver } = setup({ CLOUDY_CLOUD_GOOGLE_ZONES: 'us-central1-a, us-central1-b,europe-west3-c' });
  const rows = (await driver.types()).filter((t) => t.type === 'n2-standard-8');
  assert.deepEqual(rows.map((t) => [t.regions, t.price.hourly]), [[['us-central1-a', 'us-central1-b'], 0.388472], [['europe-west3-c'], null]]);
});

test('a price that the catalog does not settle is unknown, never zero', async () => {
  const breaks = [
    (c) => c.splice(0, 1),
    (c) => c.push({ ...c[0] }),
    (c) => { c[0].pricingInfo[0].pricingExpression.usageUnit = 'mo'; },
    (c) => { c[0].pricingInfo[0].pricingExpression.tieredRates[0].unitPrice.nanos = 0; },
    (c) => { c[0].pricingInfo[0].pricingExpression.tieredRates[0].unitPrice.currencyCode = 'EUR'; },
    (c) => { c[0].pricingInfo[0].pricingExpression.tieredRates.push({ startUsageAmount: 1, unitPrice: { currencyCode: 'USD', nanos: 1 } }); },
  ];
  for (const change of breaks) {
    const { driver, fake } = setup();
    change(fake.catalog);
    assert.equal((await driver.types())[0].price.hourly, null, String(change));
  }
  const { driver, fake } = setup();
  fake.fail('billing', true);
  const [t] = await driver.types();
  assert.deepEqual([t.price.hourly, ...t.price.extras.map((x) => x.hourly)], [null, null, null, null]);
});

test('an operation that fails after the answer is a certain refusal, and the rule goes', async () => {
  for (const [code, kind, next] of [['ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS', 'out_of_stock', /CLOUDY_CLOUD_GOOGLE_ZONES/], ['QUOTA_EXCEEDED', 'quota_exceeded', /iam-admin\/quotas\?project=my-project-123/]]) {
    const { driver, fake } = setup();
    fake.operationFails(code);
    const e = await thrown(driver.order(order));
    assert.equal(e.code, kind);
    assert.equal(e.ordered, false);
    assert.match(e.message, next);
    assert.deepEqual(fake.rules, []);
  }
});

test('a failed operation that left a server is not called refused', async () => {
  const { driver, fake } = setup();
  fake.operationFails('INTERNAL_ERROR', true);
  assert.deepEqual(await driver.order(order), { id });
  assert.equal(fake.rules.length, 1);
});

test('a server that does not show yet is pending, not gone', async () => {
  const { driver, fake } = setup();
  fake.operationHangs(true);
  fake.operationFails('LATER', false);
  fake.rules.length = 0;
  const fetchFn = async (url, init) => {
    // The firewall operation finishes; only the insert hangs.
    if (url.includes('/global/operations/')) return new Response('{"name":"x","status":"DONE"}');
    return fake.fetchFn(url, init);
  };
  const hanging = setup({}, fake, { fetchFn }).driver;
  assert.deepEqual(await hanging.order(order), { id });
  assert.equal((await driver.get(id)).state, 'pending');
  assert.equal((await driver.find(marker(1), ZONE)).id, id);
  fake.settle();
  assert.equal(await driver.get(id), undefined);
});

test('refusals name what to do', async () => {
  const cases = [
    [{ message: 'Compute Engine API has not been used in project 1 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] }, 'forbidden', /apis\/library\/compute\.googleapis\.com\?project=my-project-123/],
    [{ message: "Required 'compute.instances.create' permission for 'projects/x'" }, 'forbidden', /add the permission compute\.instances\.create/],
    [{ message: 'This API method requires billing to be enabled.' }, 'payment_required', /billing\/linkedaccount/],
    [{ message: "Quota 'N2_CPUS' exceeded. Limit: 8.0", errors: [{ reason: 'quotaExceeded' }] }, 'quota_exceeded', /iam-admin\/quotas/],
    [{ message: 'slow down', errors: [{ reason: 'rateLimitExceeded' }] }, 'rate_limited', /run the command again/],
  ];
  for (const [error, code, next] of cases) {
    const { driver, fake } = setup();
    fake.fail('order', { status: 403, body: { error } });
    const e = await thrown(driver.order(order));
    assert.equal(e.code, code, error.message);
    assert.equal(e.ordered, false);
    assert.match(e.message, next);
    assert.deepEqual(fake.rules, []);
  }
});

test('a lost order keeps the rule and does not say to run it again', async () => {
  const { driver, fake } = setup();
  fake.fail('order', { status: 503, body: {} });
  const e = await thrown(driver.order(order));
  assert.equal(e.ordered, undefined);
  assert.match(e.message, /Next step: cloudycloud ls, before you rent again/);
  assert.equal(fake.rules.length, 1);
  assert.equal(inserted(fake), 1);
});

test('without the firewall rule nothing is ordered', async () => {
  for (const fails of ['POST', 'GET']) {
    const fake = makeFake();
    fake.operationHangs(true);
    const fetchFn = async (url, init) => (url.includes(fails === 'POST' ? '/global/firewalls' : '/global/operations/') && init.method === fails ? new Response('{}', { status: 500 }) : fake.fetchFn(url, init));
    const e = await thrown(setup({}, fake, { fetchFn }).driver.order(order));
    assert.equal(e.ordered, false);
    assert.equal(inserted(fake), 0);
    assert.deepEqual(fake.rules, []);
  }
});

test('a zone that is not one, or not chosen, is refused before any request', async () => {
  for (const env of [{ CLOUDY_CLOUD_GOOGLE_ZONES: 'us-central1' }, { CLOUDY_CLOUD_GOOGLE_ZONES: 'us-east1-b' }]) {
    const { driver, fake } = setup(env);
    assert.equal((await thrown(driver.order(order))).ordered, false);
    assert.deepEqual(fake.calls, []);
  }
});

test('return leaves other rules, servers and a kept disk alone', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  fake.rules.push({ name: 'default-allow-ssh' }, { name: marker(2), targetTags: ['web'] });
  fake.add(ZONE, `${marker(1)}-copy`, { cloudycloud: marker(1) });
  fake.disks[0].autoDelete = false;
  assert.equal((await driver.list()).length, 1);
  await driver.release(id);
  fake.settle();
  await driver.release(id);
  assert.deepEqual(fake.rules.map((r) => r.name), ['default-allow-ssh', marker(2)]);
  assert.deepEqual(fake.instances.map((s) => s.name), [`${marker(1)}-copy`]);
  assert.deepEqual(await driver.leftovers({ id, marker: marker(1) }), [{ kind: 'disk', id, price: null }]);
});

test('a later server with the same name is not ours', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  fake.instances[0].id = '999';
  assert.equal(await driver.get(id), undefined);
  await driver.release(id);
  assert.equal(fake.instances[0].status, 'PROVISIONING');
});

test('an empty answer or the page of a gateway is not "gone"', async () => {
  for (const [text, status] of [['', 200], ['null', 200], ['<html>', 404]]) {
    const { driver, fake } = setup();
    await driver.order(order);
    const odd = setup({}, fake, { fetchFn: async (url, init) => (url.includes('/instances/') ? new Response(text, { status }) : fake.fetchFn(url, init)) }).driver;
    assert.equal((await thrown(odd.get(id))).code, 'transient', text);
  }
});

test('return does not delete a server that lost the label, nor its rule', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  fake.instances[0].labels = {};
  assert.match((await thrown(driver.release(id))).message, /Next step: .*console/);
  assert.equal(fake.instances[0].status, 'PROVISIONING');
  assert.equal(fake.rules.length, 1);
});

test('a rule that cannot be removed does not keep the server, and is still reported', async () => {
  const fake = makeFake();
  await setup({}, fake).driver.order(order);
  const fetchFn = async (url, init) => (url.includes('/firewalls/') && init.method === 'DELETE' ? new Response('{}', { status: 500 }) : fake.fetchFn(url, init));
  const { driver } = setup({}, fake, { fetchFn });
  await thrown(driver.release(id));
  fake.settle();
  assert.equal(await driver.get(id), undefined);
  assert.deepEqual(await driver.leftovers({ id, marker: marker(1) }), [{ kind: 'firewall_rule', id: marker(1), price: 0 }]);
});

test('a list that misses a zone is not taken as complete', async () => {
  for (const extra of [{ unreachables: ['zones/us-east1-b'] }, { items: { 'zones/us-east1-b': { warning: { code: 'UNREACHABLE' } } } }]) {
    const fake = makeFake();
    const fetchFn = async (url, init) => (url.includes('/aggregated/') ? new Response(JSON.stringify({ kind: 'x', ...extra })) : fake.fetchFn(url, init));
    await thrown(setup({}, fake, { fetchFn }).driver.list());
  }
});

test('a firewall operation that fails orders nothing', async () => {
  const fake = makeFake();
  fake.operationHangs(true);
  const fetchFn = async (url, init) => (url.includes('/global/operations/') ? new Response('{"status":"DONE","error":{"errors":[{"code":"QUOTA_EXCEEDED"}]}}') : fake.fetchFn(url, init));
  const e = await thrown(setup({}, fake, { fetchFn }).driver.order(order));
  assert.equal(e.code, 'quota_exceeded');
  assert.equal(e.ordered, false);
  assert.equal(inserted(fake), 0);
});

test('a rule with our name that no longer targets our server stays', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  fake.rules[0].targetTags = ['web'];
  await driver.release(id);
  assert.equal(fake.rules.length, 1);
});

test('a server that cannot be deleted is reported, and the rule still goes', async () => {
  const { driver, fake } = setup();
  await driver.order(order);
  fake.fail('release', { status: 500, body: {} });
  await thrown(driver.release(id));
  assert.deepEqual(fake.rules, []);
});
