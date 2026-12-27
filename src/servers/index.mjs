// The server drivers (README.md), imported only when used.
const DRIVERS = {
  vultr: () => import('./vultr.mjs'),
  phoenixnap: () => import('./phoenixnap.mjs'),
  scaleway: () => import('./scaleway.mjs'),
  ovh: () => import('./ovh.mjs'),
  gcore: () => import('./gcore.mjs'),
  aws: () => import('./aws.mjs'),
  google: () => import('./google.mjs'),
  latitude: () => import('./latitude.mjs'),
  cherry: () => import('./cherry.mjs'),
};
export const serverProviders = Object.keys(DRIVERS);
export async function loadDriver(name, env, deps) {
  if (!Object.hasOwn(DRIVERS, name)) throw Object.assign(new Error(`That is not a server provider. Known: ${serverProviders.join(', ')}.\nNext step: cloudycloud servers types`), { code: 'bad_request', local: true });
  return (await DRIVERS[name]()).createDriver(env, deps);
}
