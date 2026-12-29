import './tmp-cleanup.mjs';
// CLOUDY_CLOUD_ROUTE is read by routeMode: unset, blank or padded values must not break routing, and a typo
// must be refused with a next step instead of silently falling back to the user's order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeMode } from '../src/pricing.mjs';

test('routeMode defaults to order, trims the value and rejects anything else with a next step', () => {
  for (const env of [undefined, {}, { CLOUDY_CLOUD_ROUTE: '' }, { CLOUDY_CLOUD_ROUTE: '  ' }, { CLOUDY_CLOUD_ROUTE: ' order\n' }]) {
    assert.deepEqual(routeMode(env), { mode: 'order' }, JSON.stringify(env));
  }
  assert.deepEqual(routeMode({ CLOUDY_CLOUD_ROUTE: ' cheapest ' }), { mode: 'cheapest' });
  for (const bad of ['Cheapest', 'cheap', 'fastest', 'order,cheapest']) {
    const r = routeMode({ CLOUDY_CLOUD_ROUTE: bad });
    assert.equal(r.mode, undefined, bad);
    assert.match(r.error, /CLOUDY_CLOUD_ROUTE is not a known value/, bad);
    assert.match(r.error, /Next step: /, bad);
  }
});
