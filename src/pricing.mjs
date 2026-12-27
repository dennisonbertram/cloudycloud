import { hourly } from './machine.mjs';
import { PROVIDERS } from './providers/facts.mjs';

// Hourly prices used by CLOUDY_CLOUD_ROUTE=cheapest. Only prices recorded in docs/research/sandbox-providers.md are listed.
// Boat has none, and E2B's is for a size its adapter cannot request, so both count as unknown.
const DEFAULT_SIZE = '4x8';
export const PRICES = {
  instabox: { usd: (size) => Number(hourly(size)), source: 'https://instabox.sh/docs/account/pricing.md', read: '2026-11-09' },
  // One size: 2 vCPU, 8 GB and 10 GB of disk.
  daytona: { usd: () => 0.166, source: 'https://www.daytona.io/pricing', read: '2026-12-27' },
  // The user's own machines.
  ...Object.fromEntries(Object.entries(PROVIDERS).filter(([, p]) => p.kind === 'own').map(([name]) => [name, { usd: () => 0 }])),
};

export function routeMode(env = {}) {
  const mode = String(env.CLOUDY_CLOUD_ROUTE ?? '').trim() || 'order';
  return ['order', 'cheapest'].includes(mode) ? { mode }
    : { error: 'CLOUDY_CLOUD_ROUTE is not a known value; it must be "order" or "cheapest".\nNext step: set CLOUDY_CLOUD_ROUTE=order or CLOUDY_CLOUD_ROUTE=cheapest in ~/.config/cloudy-cloud/env, or remove the line, then call cloud_agent again.' };
}

// Cheapest first. The sort is stable, so equal and unknown prices keep the user's order; unknown prices go last.
export const byPrice = (providers, size = DEFAULT_SIZE) => {
  const price = (p) => PRICES[p.name]?.usd(size) ?? Number.MAX_VALUE;
  return [...providers].sort((x, y) => price(x) - price(y));
};
