import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeMode } from '../src/pricing.mjs';

test('routeMode: order by default, order and cheapest trimmed, anything else is an error', () => {
  for (const env of [undefined, {}, { CLOUDY_CLOUD_ROUTE: '' }, { CLOUDY_CLOUD_ROUTE: '  \t' }]) assert.deepEqual(routeMode(env), { mode: 'order' }, JSON.stringify(env));
  assert.deepEqual(routeMode({ CLOUDY_CLOUD_ROUTE: ' cheapest ' }), { mode: 'cheapest' });
  assert.deepEqual(routeMode({ CLOUDY_CLOUD_ROUTE: '\torder\n' }), { mode: 'order' });
  for (const bad of ['fastest', 'Cheapest']) {
    const r = routeMode({ CLOUDY_CLOUD_ROUTE: bad });
    assert.equal(r.mode, undefined, bad);
    assert.match(r.error, /CLOUDY_CLOUD_ROUTE/);
    assert.match(r.error, /"order"/);
    assert.match(r.error, /"cheapest"/);
    assert.match(r.error, /^Next step:/m);
    assert.doesNotMatch(r.error, new RegExp(bad));
  }
});
