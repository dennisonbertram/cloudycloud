// What every server driver must do. Each driver's test gives a fake of the provider's API, built from its documentation:
//
//   driverSuite('vultr', createDriver, () => ({
//     env,                 // the driver's settings, with fake keys
//     secrets: ['...'],    // every key and token, including ones the fake hands out
//     fetchFn,             // answers like the provider
//     orders: () => n,     // how many paid order requests arrived
//     addForeign(),        // adds a server without a Cloudy Cloud marker
//     fill(n),             // adds n servers with markers, so that the list has more than one page; returns the markers
//     fail(when, how),     // when: 'order' | 'get' | 'list' | 'lastPage' | 'release'; how: { status, body } | { network: true, after: true }
//                          //   after: the provider did the work, but the answer was lost. Stays on until fail(when, null).
//     settle(),            // lets pending servers run and released ones disappear
//   }))
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MARKER } from '../src/servers/http.mjs';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake cloudycloud';
const CODES = ['no_key', 'forbidden', 'not_found', 'rate_limited', 'quota_exceeded', 'out_of_stock', 'payment_required', 'transient', 'bad_request'];
const marker = (n = 1) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;

export function driverSuite(name, createDriver, makeFake) {
  const setup = () => {
    const fake = makeFake(), sent = [];
    const fetchFn = async (url, init) => { sent.push({ url: String(url), init }); return fake.fetchFn(url, init); };
    return { fake, sent, driver: createDriver(fake.env, { fetchFn, sleep: async () => {}, now: () => Date.parse('2026-12-27T12:00:00Z') }) };
  };
  const pick = async (driver) => { const [t] = await driver.types(); return { type: t.type, region: t.regions[0], sshPublicKey: KEY, returnAt: '2026-12-27T18:00:00.000Z' }; };
  const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
  const it = (what, fn) => test(`${name} driver: ${what}`, fn);

  it('describes itself and its types', async () => {
    const { driver } = setup();
    assert.equal(driver.name, name);
    assert.match(driver.currency, /^[A-Z]{3}$/);
    assert.ok(driver.minimumMinutes >= 1 && driver.sshUser && driver.keyNames.length);
    assert.ok((await driver.check()).account);
    const types = await driver.types();
    assert.ok(types.length);
    for (const t of types) {
      assert.ok(t.type && t.regions.length && t.cores > 0 && t.memoryGb > 0, JSON.stringify(t));
      assert.ok(t.price.hourly === null || t.price.hourly > 0);
      assert.ok(t.price.once === null || t.price.once >= 0);
      assert.ok(Array.isArray(t.price.extras));
    }
  });

  it('orders once with the marker, then finds, runs and returns the server', async () => {
    const { driver, fake } = setup();
    const { id } = await driver.order({ ...await pick(driver), marker: marker() });
    assert.ok(id);
    assert.equal(fake.orders(), 1);
    assert.equal((await driver.find(marker())).id, id);
    fake.settle();
    const s = await driver.get(id);
    assert.equal(s.marker, marker());
    assert.equal(s.state, 'running');
    assert.match(s.address, /^\d+\.\d+\.\d+\.\d+$/);
    await driver.release(id);
    fake.settle();
    await driver.release(id); // a second call also removes what the first could not
    assert.equal(await driver.get(id), undefined);
    assert.deepEqual(await driver.leftovers({ id, marker: marker() }), []);
    assert.deepEqual(await driver.list(), []);
  });

  it('never repeats an order whose answer was lost, and finds it by the marker', async () => {
    const { driver, fake } = setup();
    const o = await pick(driver);
    fake.fail('order', { network: true, after: true });
    const e = await thrown(driver.order({ ...o, marker: marker() }));
    assert.equal(e.ordered, undefined);
    assert.equal(fake.orders(), 1);
    fake.fail('order', null);
    assert.ok((await driver.find(marker())).id);
    assert.equal(await driver.find(marker(2)), undefined);
  });

  it('tells a certain refusal from an unknown result', async () => {
    const { driver, fake } = setup();
    const o = await pick(driver);
    fake.fail('order', { status: 400, body: {} });
    assert.equal((await thrown(driver.order({ ...o, marker: marker() }))).ordered, false);
    fake.fail('order', { status: 502, body: {} });
    const e = await thrown(driver.order({ ...o, marker: marker(2) }));
    assert.equal(e.ordered, undefined);
    assert.equal(e.code, 'transient');
    assert.equal(fake.orders(), 2);
  });

  it('refuses a marker that is not ours before any request', async () => {
    const { driver, fake } = setup();
    const o = await pick(driver);
    assert.equal((await thrown(driver.order({ ...o, marker: 'web-1' }))).ordered, false);
    assert.equal(fake.orders(), 0);
  });

  it('says that a server is gone only when the provider says so', async () => {
    const { driver, fake } = setup();
    const { id } = await driver.order({ ...await pick(driver), marker: marker() });
    fake.fail('get', { status: 500, body: {} });
    await thrown(driver.get(id));
    fake.fail('get', { status: 401, body: {} });
    assert.equal((await thrown(driver.get(id))).code, 'no_key');
    fake.fail('get', { network: true });
    await thrown(driver.get(id));
  });

  it('lists every page, only our servers, and never a short list', async () => {
    const { driver, fake } = setup();
    fake.addForeign();
    const markers = fake.fill(120);
    const got = await driver.list();
    assert.deepEqual(got.map((s) => s.marker).sort(), [...markers].sort());
    assert.ok(got.every((s) => MARKER.test(s.marker)));
    fake.fail('lastPage', { status: 500, body: {} });
    await thrown(driver.list());
    await thrown(driver.find(marker(0xffff)));
  });

  it('reports a return that failed', async () => {
    const { driver, fake } = setup();
    const { id } = await driver.order({ ...await pick(driver), marker: marker() });
    fake.settle();
    fake.fail('release', { status: 500, body: {} });
    await thrown(driver.release(id));
    assert.ok(await driver.get(id));
  });

  it('keeps keys out of addresses and errors, and refuses redirects', async () => {
    const { driver, fake, sent } = setup();
    const o = await pick(driver);
    const errors = [];
    for (const body of [{ message: fake.secrets.join(' ') }, { error: { message: fake.secrets.join(' ') } }]) {
      fake.fail('order', { status: 400, body });
      errors.push(await thrown(driver.order({ ...o, marker: marker() })));
    }
    for (const e of errors) {
      assert.ok(CODES.includes(e.code), e.code);
      for (const s of fake.secrets) assert.ok(!`${e.message} ${e.stack} ${JSON.stringify(e)}`.includes(s), 'a key is in an error');
    }
    for (const { url, init } of sent) {
      assert.match(url, /^https:\/\//);
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal, 'every request has a time limit');
      for (const s of fake.secrets) assert.ok(!url.includes(s), 'a key is in an address');
    }
  });

  it('asks for a missing key with a next step', async () => {
    const { fetchFn } = makeFake();
    const e = await thrown((async () => createDriver({}, { fetchFn, sleep: async () => {} }).check())());
    assert.equal(e.code, 'no_key');
    assert.match(e.message, new RegExp(`Next step: .*cloudycloud providers add ${name}`));
  });
}
