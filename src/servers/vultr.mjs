// Vultr Bare Metal, hourly. Only destroying a server stops its charges.
import { client, fail, MARKER } from './http.mjs';

const BASE = 'https://api.vultr.com';
const OS_ID = 2284; // Ubuntu 24.04 LTS x64
const HOUR = 3_600_000;
const SERVERS = '/v2/bare-metals';
const KEYS = '/v2/ssh-keys';
const AGAIN = 'run the command again';
const NEXT = {
  no_key: 'cloudycloud providers add vultr --new-key',
  forbidden: 'at https://console.vultr.com, check that the user of this key may manage bare metal and SSH keys, and that the IP access list has this computer.',
  payment_required: 'add a payment method or credit at https://console.vultr.com',
  rate_limited: AGAIN,
  transient: AGAIN,
  not_found: 'cloudycloud servers types vultr',
  bad_request: 'cloudycloud servers types vultr',
};

// Vultr's own Terraform provider reads these texts as "it does not exist", next to 404.
const gone = (e, text) => e.status === 404 || (e.status < 500 && e.message.includes(text));

export function createDriver(env = {}, { fetchFn, now = Date.now, sleep, signal } = {}) {
  const key = String(env.VULTR_API_KEY ?? '').trim();
  const request = client({
    name: 'Vultr', base: BASE, fetchFn, sleep, signal,
    secrets: () => [key],
    headers: () => {
      if (!key) throw fail('no_key', 'No Vultr API key is set. Next step: cloudycloud providers add vultr');
      return { authorization: `Bearer ${key}` };
    },
  });

  async function req(method, path, body) {
    try {
      return await request(method, path, body);
    } catch (e) {
      if (e.status === 401) e.message += " The key is wrong or expired, or this computer's IP address is not on its access list. A rented server may still bill.";
      // "Run it again" after an order with an unknown result could rent a second server.
      const next = method === 'POST' && path === SERVERS && e.ordered === undefined
        ? 'cloudycloud ls, before you rent again. The server may be billing.'
        : NEXT[e.code];
      if (next && !e.message.includes('Next step:')) e.message += ` Next step: ${next}`;
      throw e;
    }
  }

  // A short list must never look complete, so an unexpected shape is an error.
  async function all(path, field) {
    const out = [];
    let cursor = '';
    do {
      const page = await req('GET', `${path}?per_page=500${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      if (!Array.isArray(page?.[field]) || !page.meta?.links) throw fail('transient', `Vultr sent an incomplete list. Next step: ${AGAIN}`);
      out.push(...page[field]);
      cursor = page.meta.links.next;
    } while (cursor);
    return out;
  }

  // Picks the fields by name: the answer also holds default_password, which must not leave this function.
  function server(bm) {
    const marker = [bm.label, ...(bm.tags ?? [])].find((m) => MARKER.test(m)) ?? '';
    const address = bm.main_ip && bm.main_ip !== '0.0.0.0' ? bm.main_ip : undefined;
    return { id: bm.id, marker, type: bm.plan, region: bm.region, address, state: bm.status === 'active' && address ? 'running' : 'pending', createdAt: bm.date_created };
  }

  async function get(id) {
    let bm;
    try {
      bm = (await req('GET', `${SERVERS}/${encodeURIComponent(id)}`))?.bare_metal;
    } catch (e) {
      if (gone(e, 'bare metal not found')) return undefined;
      throw e;
    }
    if (!bm?.id) throw fail('transient', `Vultr sent an answer without the server. Next step: ${AGAIN}`);
    return server(bm);
  }

  const dropKey = async (id) => {
    try {
      await req('DELETE', `${KEYS}/${encodeURIComponent(id)}`);
    } catch (e) {
      if (!gone(e, 'Invalid ssh key')) throw e;
    }
  };
  const dropKeys = async (match) => {
    for (const k of await all(KEYS, 'ssh_keys')) if (match(k)) await dropKey(k.id);
  };
  const list = async () => (await all(SERVERS, 'bare_metals')).map(server).filter((s) => s.marker);

  return {
    name: 'vultr', currency: 'USD', minimumMinutes: 60, sshUser: 'root', keyNames: ['VULTR_API_KEY'],
    get,
    list,
    find: async (marker) => (await list()).find((s) => s.marker === marker),

    async check() {
      const { account } = (await req('GET', '/v2/account')) ?? {};
      await req('GET', `${SERVERS}?per_page=1`);
      await req('GET', `${KEYS}?per_page=1`);
      const name = account?.name || account?.email;
      if (!name) throw fail('transient', `Vultr sent no account name. Next step: ${AGAIN}`);
      return { account: name };
    },

    async types() {
      const plans = (await all('/v2/plans-metal', 'plans_metal')).filter((p) =>
        ['Intel', 'AMD'].includes(p.cpu_manufacturer) && p.gpu_brand === 'none' && p.deploy_ondemand === true && p.hourly_cost > 0);
      // `locations` says where a plan is offered, not where it is in stock. Ask each region.
      const stock = new Map();
      for (const region of new Set(plans.flatMap((p) => p.locations ?? []))) {
        const { available_plans: available } = (await req('GET', `/v2/regions/${encodeURIComponent(region)}/availability?type=vbm`)) ?? {};
        if (!Array.isArray(available)) throw fail('transient', `Vultr sent no stock list for ${region}. Next step: ${AGAIN}`);
        stock.set(region, new Set(available));
      }
      return plans.map((p) => ({
        type: p.id,
        regions: [...stock.keys()].filter((r) => stock.get(r).has(p.id)),
        cores: p.cpu_cores,
        memoryGb: Math.floor(p.ram / 1024),
        diskGb: p.disk,
        price: { hourly: p.hourly_cost, once: null, extras: [] }, // no page read says whether there is a one-time charge
      })).filter((t) => t.regions.length);
    },

    async order({ marker, type, region, sshPublicKey }) {
      if (!MARKER.test(marker)) throw fail('bad_request', 'This is not a Cloudy Cloud marker, so nothing was sent.', { ordered: false });
      let keyId;
      try {
        keyId = (await req('POST', KEYS, { name: marker, ssh_key: sshPublicKey }))?.ssh_key?.id;
        if (!keyId) throw fail('transient', `Vultr sent no id for the SSH key, so nothing was ordered. Next step: ${AGAIN}`);
      } catch (e) {
        await dropKeys((k) => k.name === marker).catch(() => {}); // the key may be saved although the answer was lost
        throw Object.assign(e, { ordered: false });
      }
      try {
        const id = (await req('POST', SERVERS, { region, plan: type, os_id: OS_ID, label: marker, hostname: marker, tags: [marker], sshkey_id: [keyId], activation_email: false }))?.bare_metal?.id;
        if (!id) throw fail('transient', 'Vultr accepted the order but sent no server id. Next step: cloudycloud ls, before you rent again. The server may be billing.');
        return { id };
      } catch (e) {
        if (e.ordered === false) await dropKey(keyId).catch(() => {}); // the refusal is the error to report
        throw e;
      }
    },

    async release(id) {
      const s = await get(id);
      if (!s) {
        // The marker went with the server. Remove marker keys that no server uses. A young one may belong to an order in flight.
        const used = new Set((await all(SERVERS, 'bare_metals')).flatMap((b) => [b.label, ...(b.tags ?? [])]));
        await dropKeys((k) => MARKER.test(k.name) && !used.has(k.name) && now() - Date.parse(k.date_created) > HOUR);
        return;
      }
      if (!s.marker) throw fail('bad_request', `Vultr server ${s.id} was not rented by Cloudy Cloud, so it was not destroyed. Next step: destroy it at https://console.vultr.com if you mean to.`);
      // The key first, while the server still names it. A failed key delete must not keep the server billing.
      let keyFailure;
      await dropKeys((k) => k.name === s.marker).catch((e) => { keyFailure = e; });
      try {
        await req('DELETE', `${SERVERS}/${encodeURIComponent(id)}`);
      } catch (e) {
        if (!gone(e, 'bare metal not found')) throw e;
      }
      if (keyFailure) throw keyFailure;
    },

    async leftovers({ marker }) {
      return (await all(KEYS, 'ssh_keys')).filter((k) => k.name === marker).map((k) => ({ kind: 'ssh_key', id: k.id, price: null }));
    },
  };
}
