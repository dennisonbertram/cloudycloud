// Scaleway Elastic Metal. One create request both orders the server and installs Ubuntu with the SSH key.
import { randomBytes } from 'node:crypto';
import { client, fail, MARKER } from './http.mjs';

const ZONES = ['fr-par-1', 'fr-par-2', 'nl-ams-1', 'nl-ams-2', 'pl-waw-2', 'pl-waw-3'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_PRICE = 0.005; // flexible IPv4, EUR per hour; IPv6 is free
const CATALOG = '/product-catalog/v2alpha1/public-catalog/products';
const TYPES = {
  denied_authentication: 'no_key', permissions_denied: 'forbidden', locked: 'forbidden', not_found: 'not_found', quotas_exceeded: 'quota_exceeded',
  out_of_stock: 'out_of_stock', transient_state: 'transient', invalid_arguments: 'bad_request', precondition_failed: 'bad_request', resource_expired: 'bad_request',
};
const ADD = 'Next step: cloudycloud providers add scaleway';
const LIST = 'Next step: cloudycloud servers types scaleway';

const servers = (zone) => `/baremetal/v1/zones/${zone}/servers`;
const fipsOf = (zone) => `/flexible-ip/v1alpha1/zones/${zone}/fips`;
const SSH_KEYS = '/iam/v1alpha1/ssh-keys';

// null means unknown, which is never the same as free
const money = (m) => (m && (m.currency_code ?? 'EUR') === 'EUR' ? Number(m.units ?? 0) + Number(m.nanos ?? 0) / 1e9 : null);
const sum = (list, of) => (list ?? []).reduce((n, x) => n + Number(of(x) ?? 0), 0);

// Other periods bind for a month and have a setup fee.
const rentable = (o) => o.enable && o.subscription_period === 'hourly' && ['low', 'available'].includes(o.stock);
// Scaleway documents disk errors and read-only file systems for Ubuntu 26.04 on the EM-A11xX-SSD line.
const works = (offer, os) => !(/^EM-A11\dX-SSD$/i.test(offer.name) && parseInt(os.version, 10) >= 26);

function toServer(s) {
  const state = s.status === 'deleting' ? 'releasing'
    : ['error', 'locked', 'out_of_stock', 'stopped'].includes(s.status) || s.install?.status === 'error' ? 'failed'
      : s.status === 'ready' && s.install?.status === 'completed' ? 'running' : 'pending';
  const marker = s.tags?.find((t) => MARKER.test(t));
  return {
    id: `${s.zone}/${s.id}/${marker}`, marker, type: s.offer_name, region: s.zone,
    address: s.ips?.find((ip) => ip.version === 'IPv4')?.address?.split('/')[0], state, createdAt: s.created_at,
  };
}

export function createDriver(env, { fetchFn, sleep, signal } = {}) {
  const key = env.SCALEWAY_API_KEY, project = env.SCALEWAY_PROJECT_ID;
  const secrets = [key];
  const settings = () => {
    if (!key || !project) throw fail('no_key', `Scaleway needs SCALEWAY_API_KEY (the secret key) and SCALEWAY_PROJECT_ID. ${ADD}`, { ordered: false });
    if (!UUID.test(project)) throw fail('bad_request', `SCALEWAY_PROJECT_ID is not a project ID. ${ADD}`, { ordered: false });
  };
  const request = client({
    name: 'Scaleway', base: 'https://api.scaleway.com', fetchFn, sleep, signal, secrets: () => secrets,
    // The catalog is public, so the key does not go there.
    headers: ({ url }) => (url.includes(CATALOG) ? {} : (settings(), { 'x-auth-token': key })),
    // Elastic Metal answers `{"message":"Not Found"}` without a type for a server that is gone. Any other untyped 404 is a failure.
    codeOf: (status, body) => TYPES[body?.type] ?? (status === 404 && body?.message !== 'Not Found' ? 'transient' : undefined),
  });
  const api = async (method, path, body) => {
    try { return await request(method, path, body); } catch (e) {
      const set = path.startsWith('/iam/') ? 'SSHKeysFullAccess' : 'ElasticMetalFullAccess';
      const next = e.message.includes('Next step:') ? undefined : {
        no_key: `The secret key was refused. ${ADD}`,
        forbidden: `The key needs ${set} on the project, and the resource must not be locked. ${ADD}`,
        payment_required: `Check the payment method in the Scaleway console. ${LIST}`,
        quota_exceeded: `Validate your identity in the Scaleway console or rent another type. ${LIST}`,
        out_of_stock: LIST,
      }[e.code];
      if (next) e.message += ` ${next}`;
      throw e;
    }
  };

  async function all(path, field, query = {}) {
    const out = [];
    let total;
    for (let page = 1; ; page++) {
      const r = await api('GET', `${path}?${new URLSearchParams({ page_size: 50, ...query, page })}`);
      if (!Array.isArray(r?.[field]) || r.total_count == null) throw fail('transient', 'Scaleway sent a list in an unknown form.');
      // An item that leaves moves the later ones to a page that was already read.
      if ((total ??= Number(r.total_count)) !== Number(r.total_count)) throw fail('transient', 'A Scaleway list changed while it was read.');
      out.push(...r[field]);
      if (out.length >= total) return out;
      if (!r[field].length) throw fail('transient', 'Scaleway sent a list that ends before its stated size.');
    }
  }
  const allZones = async (fn) => (await Promise.all(ZONES.map(fn))).flat();

  // The id holds the marker, so that release() can still find the address and the key when the server is gone.
  function parseId(id) {
    const [zone, uuid, marker, more] = String(id).split('/');
    if (!ZONES.includes(zone) || !UUID.test(uuid ?? '') || !MARKER.test(marker) || more !== undefined) throw fail('bad_request', `Not a Scaleway server id: ${id}.`);
    return { zone, uuid, marker };
  }

  async function get(id) {
    const { zone, uuid } = parseId(id);
    try { return { ...toServer(await api('GET', `${servers(zone)}/${uuid}`)), id }; } catch (e) {
      if (e.code !== 'not_found') throw e;
    }
    // The 404 is the same as for an unknown path, so the list of the zone has to agree.
    if ((await all(servers(zone), 'servers', { project_id: project })).some((s) => s.id === uuid)) throw fail('transient', 'Scaleway did not find the server but still lists it.');
    return undefined;
  }

  const remove = async (path) => {
    try { await api('DELETE', path); } catch (e) { if (e.code !== 'not_found') throw e; }
  };

  // The tag and name filters may match more than asked, so both are checked again here: these results get deleted.
  const fips = async (zone, marker) => (await all(fipsOf(zone), 'flexible_ips', { project_id: project, tags: marker })).filter((f) => f.tags?.includes(marker));
  const savedKeys = async (marker) => (await all(SSH_KEYS, 'ssh_keys', { project_id: project, name: marker })).filter((k) => k.name === marker);
  const dropKeys = async (marker) => { for (const k of await savedKeys(marker)) await remove(`${SSH_KEYS}/${k.id}`); };
  const dropFips = (marker) => allZones(async (zone) => { for (const f of await fips(zone, marker)) await remove(`${fipsOf(zone)}/${f.id}`); });

  async function list() {
    const found = await allZones((zone) => all(servers(zone), 'servers', { project_id: project }));
    return found.map(toServer).filter((s) => s.marker);
  }

  async function types() {
    settings();
    const offers = await allZones(async (zone) => (await all(`/baremetal/v1/zones/${zone}/offers`, 'offers', { subscription_period: 'hourly' })).map((o) => ({ ...o, zone })));
    // Offers do not say "end of sale"; only the catalog does. Unit `hour` only: monthly setup fees reuse hourly offer ids.
    const sold = new Set((await all(CATALOG, 'products', { product_types: 'elastic_metal', page_size: 100 }))
      .filter((p) => p.status === 'general_availability' && p.unit_of_measure?.unit === 'hour' && p.properties?.hardware?.cpu?.arch === 'x64')
      .map((p) => `${p.properties.elastic_metal?.offer_id} ${p.locality?.zone}`));
    const rows = new Map();
    for (const o of offers) {
      if (!rentable(o) || !sold.has(`${o.id} ${o.zone}`)) continue;
      const cores = sum(o.cpus, (c) => c.core_count);
      const memoryGb = Math.round(sum(o.memories, (m) => m.capacity) / 1e9); // 32 GB is sent as 32000000000
      if (!cores || !memoryGb) continue;
      const hourly = money(o.price_per_hour) || null;
      const once = o.fee ? money(o.fee) : 0;
      const row = rows.get(o.name);
      if (!row) {
        rows.set(o.name, { type: o.name, regions: [o.zone], cores, memoryGb, diskGb: Math.round(sum(o.disks, (d) => d.capacity) / 1e9), price: { hourly, once, extras: [] } });
        continue;
      }
      // One row per name: the highest price, so the charge is never above what was shown.
      const max = (a, b) => (a === null || b === null ? null : Math.max(a, b));
      row.regions.push(o.zone);
      row.price.hourly = max(row.price.hourly, hourly);
      row.price.once = max(row.price.once, once);
    }
    return [...rows.values()];
  }

  async function order({ marker, type, region, sshPublicKey }) {
    const refuse = (code, message) => fail(code, message, { ordered: false });
    if (!MARKER.test(marker)) throw refuse('bad_request', `Not a Cloudy Cloud marker: ${marker}.`);
    if (!ZONES.includes(region)) throw refuse('bad_request', `Scaleway has no zone ${region}. ${LIST}`);
    if (!type || !/^ssh-\S+ \S+/.test(sshPublicKey ?? '')) throw refuse('bad_request', 'An order needs a type and an SSH public key.');

    let body, saving;
    try {
      const offer = (await all(`/baremetal/v1/zones/${region}/offers`, 'offers', { subscription_period: 'hourly', name: type }))
        .find((o) => o.name === type && rentable(o));
      if (!offer) throw refuse('out_of_stock', `Scaleway has no ${type} by the hour in ${region} now. ${LIST}`);
      const os = (await all(`/baremetal/v1/zones/${region}/os`, 'os', { offer_id: offer.id }))
        .filter((o) => o.name?.toLowerCase() === 'ubuntu' && o.enabled && o.allowed && !o.license_required && !offer.incompatible_os_ids?.includes(o.id) && works(offer, o))
        .sort((a, b) => String(b.version).localeCompare(String(a.version), 'en', { numeric: true }))[0];
      if (!os) throw refuse('bad_request', `Scaleway offers no Ubuntu for ${type} in ${region}. ${LIST}`);
      const install = { os_id: os.id, hostname: marker };
      for (const field of ['user', 'service_user']) if (os[field]?.required) install[field] = os[field].default_value || 'ubuntu';
      // Sign-in is by SSH key; a required password is made up here and thrown away. A default one would be public.
      for (const field of ['password', 'service_password']) {
        if (!os[field]?.required) continue;
        install[field] = randomBytes(24).toString('base64url');
        secrets.push(install[field]);
      }
      saving = true;
      const keyId = (await api('POST', SSH_KEYS, { name: marker, public_key: sshPublicKey, project_id: project }))?.id;
      if (!keyId) throw refuse('transient', 'Scaleway did not confirm the saved SSH key.');
      install.ssh_key_ids = [keyId];
      body = { offer_id: offer.id, project_id: project, name: marker, description: `Cloudy Cloud ${marker}`, tags: [marker], install };
    } catch (e) {
      if (saving) await dropKeys(marker).catch(() => {});
      throw Object.assign(e, { ordered: false }); // the paid request was not sent
    }

    try {
      const made = await api('POST', servers(region), body);
      // No `ordered` property: the server may exist.
      if (!made?.id) throw fail('transient', 'Scaleway accepted the order but sent no server id.');
      return { id: `${region}/${made.id}/${marker}` };
    } catch (e) {
      // Only a certain refusal frees the key; after a lost answer the server may be installing with it.
      if (e.ordered === false) await dropKeys(marker).catch(() => {});
      throw e;
    }
  }

  async function release(id) {
    const { zone, uuid, marker } = parseId(id);
    const errors = [];
    const step = (work) => work.catch((e) => { errors.push(e); });
    // The server costs most, so it goes first. Each step runs even when another fails; the next call repeats them.
    await step((async () => {
      const server = await get(id);
      if (!server || server.state === 'releasing') return;
      if (server.marker !== marker) throw fail('bad_request', `The server no longer has the tag ${marker}, so it was not deleted. Next step: delete it at https://console.scaleway.com/elastic-metal/servers`);
      await remove(`${servers(zone)}/${uuid}`);
    })());
    await step(dropFips(marker));
    await step(dropKeys(marker));
    if (!errors.length) return;
    errors[0].message = errors[0].message.replace(/( Next step:.*)?$/, ' The server or its address may still bill.$1');
    throw errors[0];
  }

  return {
    name: 'scaleway', currency: 'EUR', minimumMinutes: 60,
    sshUser: 'ubuntu', // the fixed `user` of Scaleway's Ubuntu images; every other Linux image has `root`
    keyNames: ['SCALEWAY_API_KEY', 'SCALEWAY_PROJECT_ID'],
    async check() {
      settings();
      const one = `project_id=${project}&page_size=1`;
      await api('GET', `${servers('fr-par-2')}?${one}`);
      await api('GET', `${SSH_KEYS}?${one}`);
      await api('GET', `${fipsOf('fr-par-2')}?${one}`);
      return { account: `project ${project.slice(0, 8)}` };
    },
    types,
    order,
    find: async (marker) => (await list()).find((s) => s.marker === marker),
    get,
    list,
    release,
    async leftovers({ marker } = {}) {
      // An empty tag filter would report every address in the project.
      if (!MARKER.test(marker)) throw fail('bad_request', `Not a Cloudy Cloud marker: ${marker}.`);
      return allZones(async (zone) => (await fips(zone, marker))
        .filter((f) => !String(f.ip_address).includes(':'))
        .map((f) => ({ kind: 'flexible_ip', id: `${zone}/${f.id}`, price: IPV4_PRICE })));
    },
  };
}
