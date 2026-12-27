// Latitude.sh bare metal, billed by the hour. JSON:API; docs at https://www.latitude.sh/docs/api-reference/.
// Tags cannot be set in an order, so the marker is the hostname of the server and the name of its SSH key.
import { client, fail, MARKER } from './http.mjs';

const OS = 'ubuntu_24_04_x64_lts'; // signs in as `ubuntu`: https://www.latitude.sh/docs/servers/operating-systems
const ADD = 'Next step: cloudycloud providers add latitude';
const TYPES = 'Next step: cloudycloud servers types latitude';
const UNSURE = 'Next step: cloudycloud ls, before you rent again. The server may be billing.';
const NEXT = {
  no_key: `The API key is wrong, or this computer's IP address is not on its allowed list. A rented server may still bill. ${ADD}`,
  forbidden: 'Next step: at https://www.latitude.sh/dashboard open Settings & Billing, API Keys, and use a key that is not read-only, belongs to an Owner or Administrator of the team, and allows the IP address of this computer. Then run cloudycloud providers add latitude',
  payment_required: 'Next step: check the card and credit under Usage & billing at https://www.latitude.sh/dashboard. A new account may spend USD 100 on hourly servers; ask for a higher limit at https://www.latitude.sh/contact',
  quota_exceeded: 'Next step: at https://www.latitude.sh/dashboard open Usage & billing, Resource quotas, and click Request increase next to Bare Metal.',
  out_of_stock: TYPES,
  rate_limited: 'Next step: run the command again in a minute',
  transient: 'Next step: run the command again',
};

// https://www.latitude.sh/docs/api-reference/error-objects shows a bare array, the rate limit page `{ errors: [] }`.
function codeOf(status, body) {
  const error = (Array.isArray(body) ? body : body?.errors)?.[0];
  if (error) body.message = error.detail ?? error.title; // where http.mjs looks for the reason
  if (error?.code === 'SERVERS_OUT_OF_STOCK') return 'out_of_stock';
  if (status === 404) return /(^|_)not_found$/i.test(error?.code) ? 'not_found' : 'transient';
  if (![400, 402, 403, 422].includes(status)) return undefined;
  // No codes are documented for these three, so the text decides.
  const text = `${error?.code} ${error?.title} ${error?.detail}`;
  if (/verif/i.test(text)) return 'forbidden';
  if (/spending|payment|credit/i.test(text)) return 'payment_required';
  if (/quota|limit/i.test(text)) return 'quota_exceeded';
  return undefined;
}

const gb = (size) => { const [, n, unit] = /([\d.]+)\s*([GT])B/i.exec(size ?? '') ?? []; return n ? Math.round(n * (unit.toUpperCase() === 'T' ? 1000 : 1)) : 0; };

export function createDriver(env = {}, { fetchFn, sleep, signal } = {}) {
  const key = String(env.LATITUDE_API_KEY ?? '').trim(), want = String(env.LATITUDE_PROJECT_ID ?? '').trim();
  let currency = 'USD'; // replaced by the team's own as soon as the project is read
  const request = client({
    name: 'Latitude.sh', base: 'https://api.latitude.sh', fetchFn, sleep, signal, codeOf, secrets: () => [key],
    headers: () => {
      if (!key) throw fail('no_key', `No Latitude.sh API key is set. ${ADD}`);
      // Pinned: https://www.latitude.sh/docs/api-reference/versioning
      return { authorization: `Bearer ${key}`, 'api-version': '2023-06-01' };
    },
  });

  async function api(method, path, body) {
    try { return await request(method, path, body); } catch (e) {
      const order = method === 'POST' && path === '/servers';
      const next = order && e.ordered === undefined ? UNSURE
        : e.code === 'forbidden' && /verif/i.test(e.message) ? 'Next step: verify the account at https://www.latitude.sh/dashboard/verify'
          : NEXT[e.code] ?? (order ? TYPES : undefined);
      if (next && !e.message.includes('Next step:')) e.message += ` ${next}`;
      throw e;
    }
  }

  // Reads until an empty page, so a smaller page size at the provider does not cut the list.
  async function all(path, query = {}) {
    const out = [], seen = new Set();
    let total;
    for (let n = 1; ; n++) {
      const r = await api('GET', `${path}?${new URLSearchParams({ ...query, 'page[size]': 100, 'page[number]': n, 'stats[total]': 'count' })}`);
      if (!Array.isArray(r?.data)) throw fail('transient', `Latitude.sh sent a list in an unknown form. ${NEXT.transient}`);
      total ??= r.meta?.stats?.total?.count;
      if (!r.data.length) {
        // An entry that leaves moves the later ones to a page that was already read, so the first stated size must be met.
        if (total != null && total !== out.length) throw fail('transient', `A Latitude.sh list changed while it was read. ${NEXT.transient}`);
        return out;
      }
      for (const item of r.data) {
        if (seen.has(item.id)) throw fail('transient', `A Latitude.sh list repeated an entry, so it may be incomplete. ${NEXT.transient}`);
        seen.add(item.id);
        out.push(item);
      }
    }
  }

  async function project() {
    const found = (await all('/projects')).map((p) => ({ id: p.id, ...p.attributes }));
    const names = found.map((p) => `${p.name} (${p.id})`).join(', ');
    const chosen = want ? found.find((p) => p.id === want || p.slug === want) : found.length === 1 ? found[0] : undefined;
    if (!chosen) {
      throw fail('bad_request', found.length
        ? `${want ? `LATITUDE_PROJECT_ID=${want} is not a project of this Latitude.sh key. The projects are` : `This Latitude.sh key reaches ${found.length} projects:`} ${names}. Next step: add LATITUDE_PROJECT_ID=${found[0].id} to ~/.config/cloudy-cloud/env, then run cloudycloud providers add latitude`
        : 'This Latitude.sh account has no project. Next step: create an On Demand project at https://www.latitude.sh/dashboard', { ordered: false });
    }
    if (chosen.team?.currency?.code) currency = chosen.team.currency.code;
    return chosen;
  }

  const toServer = (s) => {
    const a = s.attributes ?? {}, address = a.primary_ipv4 || undefined;
    const marker = MARKER.test(a.hostname) ? a.hostname : '';
    return {
      id: `${s.id}/${marker}/${a.project?.id}`, marker, type: a.plan?.slug, region: a.region?.site?.slug, address,
      // `status` is an open set; everything on the way to `on` is pending.
      state: a.status === 'failed_deployment' ? 'failed' : a.status === 'on' && address ? 'running' : 'pending',
      createdAt: a.created_at ?? undefined,
    };
  };

  // The id holds the marker and the project, so release() finds the SSH key when the server is gone.
  function parseId(id) {
    const [server, marker, proj, more] = String(id).split('/');
    // Another path would answer 404, which reads as "gone" while the server bills.
    if (!/^sv_\w+$/.test(server) || !MARKER.test(marker) || !/^proj_\w+$/.test(proj ?? '') || more !== undefined) throw fail('bad_request', 'This is not the id of a Latitude.sh server, so Latitude.sh was not asked. A server may still bill. Next step: cloudycloud ls');
    return { server, marker, proj };
  }

  // The API's hostname filter is not relied on: every server is read and compared here.
  const list = async () => (await all('/servers')).map(toServer).filter((s) => s.marker);

  async function get(id) {
    const { server } = parseId(id);
    try {
      const data = (await api('GET', `/servers/${server}`))?.data;
      if (data?.id !== server) throw fail('transient', `Latitude.sh sent an answer without the server. ${NEXT.transient}`);
      return { ...toServer(data), id };
    } catch (e) {
      if (e.code !== 'not_found') throw e;
    }
    if ((await all('/servers')).some((s) => s.id === server)) throw fail('transient', `Latitude.sh did not find the server but still lists it. ${NEXT.transient}`);
    return undefined;
  }

  const remove = async (path) => {
    try { await api('DELETE', path); } catch (e) { if (e.code !== 'not_found') throw e; }
  };
  const savedKeys = async (marker, proj) => (await all('/ssh_keys', { 'filter[project]': proj })).filter((k) => k.attributes?.name === marker);
  const dropKeys = async (marker, proj) => { for (const k of await savedKeys(marker, proj)) await remove(`/ssh_keys/${encodeURIComponent(k.id)}`); };

  async function types() {
    await project(); // says which currency the team pays in
    const plans = (await api('GET', '/plans'))?.data; // https://www.latitude.sh/docs/api-reference/get-plans has no paging
    if (!Array.isArray(plans)) throw fail('transient', `Latitude.sh sent no list of plans. ${NEXT.transient}`);
    return plans.flatMap(({ attributes: a }) => {
      const cores = (a.specs?.cpu?.cores ?? 0) * (a.specs?.cpu?.count ?? 1), memoryGb = a.specs?.memory?.total ?? 0;
      if (cores < 4 || memoryGb < 16 || /\barm\b|-arm\b|ampere|altra|neoverse/i.test(`${a.slug} ${a.specs.cpu.type}`)) return [];
      const regions = [], prices = [];
      for (const r of a.regions ?? []) {
        if (r.stock_level === 'unavailable') continue;
        for (const site of r.locations?.in_stock ?? []) {
          regions.push(site);
          prices.push(r.pricing?.[currency]?.hour || null); // null means unknown, which is never free
        }
      }
      if (!regions.length) return [];
      return [{
        type: a.slug, regions, cores, memoryGb,
        diskGb: (a.specs.drives ?? []).reduce((n, d) => n + (d.count ?? 1) * gb(d.size), 0),
        price: {
          // One row per plan: the highest price, so the charge is never above what was shown.
          hourly: prices.includes(null) ? null : Math.max(...prices),
          once: 0,
          // https://www.latitude.sh/docs/usage/bandwidth: 20 TB out per server, then a charge without a limit.
          extras: [{ name: 'traffic out over 20 TB, USD 0.01/GB', hourly: null }],
        },
      }];
    });
  }

  async function order({ marker, type, region, sshPublicKey }) {
    const refuse = (code, message) => fail(code, message, { ordered: false });
    if (!MARKER.test(marker)) throw refuse('bad_request', 'This is not a Cloudy Cloud marker, so nothing was sent.');
    if (!type || !region || !/^ssh-\S+ \S+/.test(sshPublicKey ?? '')) throw refuse('bad_request', `An order needs a type, a region and an SSH public key. ${TYPES}`);

    let proj, keyId, saving;
    try {
      const p = await project();
      // Reserved and monthly projects bind for months: https://www.latitude.sh/docs/billing/on-demand-vs-reserved
      if ((p.provisioning_type && p.provisioning_type !== 'on_demand') || ['Yearly', 'Monthly', 'Custom'].includes(p.billing_type)) {
        throw refuse('bad_request', `The Latitude.sh project ${p.name} (${p.id}) is not billed by the hour, so nothing was ordered. Next step: create an On Demand project at https://www.latitude.sh/dashboard, add LATITUDE_PROJECT_ID=its id to ~/.config/cloudy-cloud/env, then run cloudycloud providers add latitude`);
      }
      proj = p.id;
      saving = true;
      keyId = (await api('POST', '/ssh_keys', { data: { type: 'ssh_keys', attributes: { name: marker, project: proj, public_key: sshPublicKey } } }))?.data?.id;
      if (!keyId) throw refuse('transient', `Latitude.sh sent no id for the SSH key, so nothing was ordered. ${NEXT.transient}`);
    } catch (e) {
      if (saving) await dropKeys(marker, proj).catch(() => {}); // the key may be saved although the answer was lost
      throw Object.assign(e, { ordered: false }); // the paid request was not sent
    }

    try {
      const made = (await api('POST', '/servers', {
        // `billing` is sent so that a monthly commitment can never be the default.
        data: { type: 'servers', attributes: { project: proj, plan: type, site: region, operating_system: OS, hostname: marker, ssh_keys: [keyId], billing: 'hourly' } },
      }))?.data?.id;
      // No `ordered` property: the server may exist.
      if (!made) throw fail('transient', `Latitude.sh accepted the order but sent no server id. ${UNSURE}`);
      return { id: `${made}/${marker}/${proj}` };
    } catch (e) {
      // Only a certain refusal frees the key; after a lost answer the server may be installing with it.
      if (e.ordered === false) await remove(`/ssh_keys/${encodeURIComponent(keyId)}`).catch(() => {});
      throw e;
    }
  }

  async function release(id) {
    const { server, marker, proj } = parseId(id);
    // The server costs money, so it goes first. A step that fails is repeated by the next call.
    const found = await get(id);
    if (found) {
      if (found.marker !== marker) throw fail('bad_request', `The server no longer has the hostname ${marker}, so it was not deleted. Next step: delete it at https://www.latitude.sh/dashboard if you mean to.`);
      await remove(`/servers/${server}`);
    }
    await dropKeys(marker, proj);
  }

  return {
    name: 'latitude', get currency() { return currency; }, minimumMinutes: 60, sshUser: 'ubuntu', keyNames: ['LATITUDE_API_KEY'],
    async check() {
      const p = await project();
      if (!p.team?.id) throw fail('transient', `Latitude.sh did not say which team the key belongs to. ${NEXT.transient}`);
      await api('GET', '/servers?page[size]=1');
      await api('GET', '/ssh_keys?page[size]=1');
      return { account: `team ${p.team.id}` }; // the name can change
    },
    types,
    order,
    find: async (marker) => (await list()).find((s) => s.marker === marker),
    get,
    list,
    release,
    async leftovers({ id, marker } = {}) {
      if (!MARKER.test(marker)) throw fail('bad_request', 'This is not a Cloudy Cloud marker. Next step: cloudycloud ls');
      const proj = id ? parseId(id).proj : (await project()).id;
      return (await savedKeys(marker, proj)).map((k) => ({ kind: 'ssh_key', id: k.id, price: null }));
    },
  };
}
