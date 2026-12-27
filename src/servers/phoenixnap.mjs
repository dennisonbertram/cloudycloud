// phoenixNAP Bare Metal Cloud. A server and its public IPv4 block are billed separately, so returning one means both.
import { createHash } from 'node:crypto';
import { client, fail, MARKER } from './http.mjs';

const BASE = 'https://api.phoenixnap.com';
const AUTH = 'https://auth.phoenixnap.com/auth/realms/BMC/protocol/openid-connect/token';
const ADD = 'cloudycloud providers add phoenixnap';
const NEXT = {
  no_key: ADD,
  forbidden: `create API credentials with the scopes bmc and bmc.read, then run ${ADD}`,
  out_of_stock: 'cloudycloud servers types phoenixnap',
};
const STATES = { 'powered-on': 'running', 'powered-off': 'failed', error: 'failed', reserved: 'failed', deleting: 'releasing' };
// No 404 is documented for one server, so any of these may mean that it is gone.
const MAYBE_GONE = [400, 403, 404];
// The mark is what still ties a block to its server once the server is gone: "<marker> <server id>", and nothing else.
const markOf = (block) => {
  const [marker, id, ...rest] = String(block.description).split(' ');
  return MARKER.test(marker) && !rest.length ? { marker, id } : {};
};
// Added to the note of a block that may or may not have come with the order. Such a block is reported, never deleted.
const doubtOf = (marker, id) => `[cloudycloud check ${marker} ${id}]`;
const DOUBT = /\[cloudycloud check (cc-[0-9a-f]{8}-[0-9a-f]{8}) ([\w-]+)\]/;
// Our id is "<server id>:<block>.<block>", with the blocks that came with the order. Without ":" they are not known.
const parse = (id) => {
  const m = /^([\w-]+)(?::([\w-]+(?:\.[\w-]+)*))?$/.exec(id ?? '');
  if (!m) throw fail('bad_request', 'This is not a phoenixNAP server id.');
  return { sid: m[1], own: m[2]?.split('.') };
};
const idOf = (sid, blocks) => (blocks.length ? `${sid}:${blocks.join('.')}` : sid);
const blocksOf = (s) => (s?.networkConfiguration?.ipBlocksConfiguration?.ipBlocks ?? []).map((b) => b.id);

export function createDriver(env = {}, { fetchFn = fetch, now = Date.now, sleep, signal } = {}) {
  const clientId = env.PHOENIXNAP_CLIENT_ID, secret = env.PHOENIXNAP_API_KEY;
  const basic = clientId && secret ? Buffer.from(`${clientId}:${secret}`).toString('base64') : undefined;
  const issued = [];
  let token, expires = 0;

  async function bearer() {
    if (!basic) throw fail('no_key', 'phoenixNAP needs PHOENIXNAP_CLIENT_ID and PHOENIXNAP_API_KEY.');
    if (token && now() < expires) return { authorization: `Bearer ${token}` };
    const limit = AbortSignal.timeout(30_000);
    let res, json;
    try {
      res = await fetchFn(AUTH, {
        method: 'POST', body: 'grant_type=client_credentials', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      });
      json = await res.json().catch(() => undefined);
    } catch (e) {
      throw fail('transient', `The sign-in at phoenixNAP failed: ${e.cause?.code ?? e.name}.`);
    }
    // The answer is never quoted: it may repeat what was sent.
    if (res.status === 400 || res.status === 401) throw fail('no_key', 'phoenixNAP did not accept the Client ID and Client Secret.');
    if (!res.ok || !json?.access_token) throw fail('transient', `The sign-in at phoenixNAP failed: HTTP ${res.status}.`);
    token = json.access_token;
    issued.push(token);
    expires = now() + (json.expires_in ? json.expires_in - 60 : 14 * 60) * 1000;
    return { authorization: `Bearer ${token}` };
  }

  const request = client({
    name: 'phoenixNAP', base: BASE, headers: bearer, secrets: () => [secret, basic, clientId, ...issued],
    fetchFn, sleep, signal, codeOf: (status) => ({ 406: 'out_of_stock', 409: 'transient' })[status],
  });
  const api = async (method, path, body) => {
    try { return await request(method, path, body); } catch (e) {
      if (NEXT[e.code]) e.message += ` Next step: ${NEXT[e.code]}`;
      throw e;
    }
  };
  // Anything but a list must not pass for an empty one.
  const listOf = async (path) => {
    const got = await api('GET', path);
    if (!Array.isArray(got)) throw fail('transient', 'phoenixNAP sent an answer that is not a list.');
    return got;
  };
  // An id becomes part of an address.
  const serverPath = (id) => `/bmc/v1/servers/${parse(id).sid}`;

  // The server as phoenixNAP sends it, or undefined only when the full list agrees that it is gone.
  async function read(id) {
    try {
      const s = await api('GET', serverPath(id));
      if (!s?.id) throw fail('transient', 'phoenixNAP sent a server without an id.');
      return s;
    } catch (e) {
      if (!MAYBE_GONE.includes(e.status) || (await listOf('/bmc/v1/servers')).some((s) => s.id === id)) throw e;
      return undefined;
    }
  }

  const blockPath = (id) => `/ips/v1/ip-blocks/${encodeURIComponent(id)}`;
  const mark = (block, marker, id) => api('PATCH', blockPath(block), { description: `${marker} ${id}` });

  const server = (s, id) => ({
    id, marker: s.hostname, type: s.type, region: s.location,
    address: s.publicIpAddresses?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)),
    state: STATES[s.status] ?? 'pending', createdAt: s.provisionedOn,
  });

  const list = async () => {
    const ours = (await listOf('/bmc/v1/servers')).filter((s) => MARKER.test(s.hostname));
    const blocks = ours.length ? await listOf('/ips/v1/ip-blocks') : [];
    return ours.map((s) => server(s, idOf(s.id, blocks.filter((b) => markOf(b).id === s.id).map((b) => b.id))));
  };

  // USD per hour by block size, for example '/31'. A price that cannot be read is unknown, not an error.
  async function ipPrices() {
    let products;
    try { products = await listOf('/billing/v1/products?productCategory=PUBLIC_IP'); } catch (e) {
      if (signal?.aborted) throw e;
      return () => null;
    }
    return (size) => products.find((p) => p.productCode === `range-${String(size).slice(1)}`)?.plans?.find((p) => p.pricingModel === 'HOURLY')?.price || null;
  }

  return {
    name: 'phoenixnap',
    currency: 'USD',
    minimumMinutes: 60,
    sshUser: 'ubuntu',
    keyNames: ['PHOENIXNAP_CLIENT_ID', 'PHOENIXNAP_API_KEY'],

    async check() {
      await listOf('/bmc/v1/quotas');
      // The API gives no account name. The hash tells apart clients that start alike.
      return { account: `phoenixNAP API client ${clientId.slice(0, 8)} (${createHash('sha256').update(clientId).digest('hex').slice(0, 12)})` };
    },

    async types() {
      const products = await listOf('/billing/v1/products?productCategory=SERVER');
      const stock = await listOf('/billing/v1/product-availability?productCategory=SERVER&minQuantity=1');
      const ip = (await ipPrices())('/31');
      return products.flatMap((p) => {
        const m = p.metadata ?? {};
        const there = stock.find((a) => a.productCode === p.productCode)?.locationAvailabilityDetails ?? [];
        const plans = (p.plans ?? []).filter((x) => x.pricingModel === 'HOURLY' && there.some((l) => l.location === x.location && l.availableQuantity > 0));
        const cores = m.cpuCount * m.coresPerCpu;
        // Ampere processors are Arm.
        if (!plans.length || !(cores > 0) || !(m.ramInGb > 0) || /ampere/i.test(m.cpu)) return [];
        const disks = [...String(m.storage).matchAll(/(\d+)x ([\d.]+)\s*(GB|TB)/g)];
        const prices = plans.map((x) => x.price).filter((x) => x > 0);
        return [{
          type: p.productCode,
          regions: plans.map((x) => x.location).sort((a, b) => (b === 'PHX') - (a === 'PHX')),
          cores,
          memoryGb: m.ramInGb,
          diskGb: disks.length ? Math.round(disks.reduce((sum, [, n, size, unit]) => sum + n * size * (unit === 'TB' ? 1000 : 1), 0)) : null,
          price: { hourly: prices.length ? Math.max(...prices) : null, once: 0, extras: [{ name: 'public IPv4 /31', hourly: ip }] },
        }];
      });
    },

    async order({ marker, type, region, sshPublicKey }) {
      if (!MARKER.test(marker)) throw fail('bad_request', 'The marker is not a Cloudy Cloud marker.', { ordered: false });
      let got;
      try {
        got = await api('POST', '/bmc/v1/servers', {
          hostname: marker, description: 'Rented by Cloudy Cloud', os: 'ubuntu/noble', type, location: region,
          // Without this the server joins the account's private network, next to the user's other servers.
          pricingModel: 'HOURLY', networkType: 'PUBLIC_ONLY', installDefaultSshKeys: false, sshKeys: [sshPublicKey],
        });
      } catch (e) {
        // How phoenixNAP words a full quota is not documented, so the quota is read after a refusal.
        if (e.ordered !== false || !e.status || e.code === 'out_of_stock') throw e;
        const q = await listOf('/bmc/v1/quotas').then((all) => all.find((x) => x.id === 'bmc.servers.max_count'), () => undefined);
        if (!(q?.used >= q?.limit)) throw e;
        throw fail('quota_exceeded', `Your phoenixNAP account allows ${q.limit} server${q.limit === 1 ? '' : 's'} and ${q.used} ${q.used === 1 ? 'is' : 'are'} in use. `
          + 'Next step: release a server, or ask for a higher server quota at https://bmc.phoenixnap.com/portal/user-management/account-details', { ordered: false });
      }
      if (!got?.id) throw fail('transient', 'phoenixNAP accepted the order but sent no server id.');
      // Only now is it certain which blocks came with the order: later the user may attach more.
      let own = blocksOf(got);
      if (!own.length) own = blocksOf(await read(got.id).catch(() => undefined));
      // Marked now, a block is still found when the server is deleted in the portal. release() marks it again.
      for (const block of own) await mark(block, marker, got.id).catch(() => {});
      return { id: idOf(got.id, own) };
    },

    async find(marker) {
      return (await list()).find((s) => s.marker === marker);
    },

    async get(id) {
      const s = await read(parse(id).sid);
      return s && server(s, id);
    },

    list,

    async release(id) {
      const { sid, own } = parse(id);
      const s = await read(sid);
      if (s && !MARKER.test(s.hostname)) throw fail('bad_request', 'This server does not carry a Cloudy Cloud marker, so it was not returned. Next step: check it at https://bmc.phoenixnap.com');
      const ours = (b) => own?.includes(b.id) || markOf(b).id === sid;
      if (s) {
        const attached = blocksOf(s);
        // The order's blocks are known from the id, so a failed read or mark does not stop the return.
        const blocks = await listOf('/ips/v1/ip-blocks').catch((e) => { if (!own) throw e; return []; });
        const proven = (x) => own?.includes(x) || blocks.some((b) => b.id === x && ours(b));
        for (const x of attached) {
          if (proven(x)) await mark(x, s.hostname, sid).catch(() => {});
          else if (!own) {
            // Which blocks were ordered is not known. The note is all that finds this one after the server is gone,
            // so the server is not returned before it is written.
            const note = String(blocks.find((b) => b.id === x)?.description ?? '');
            if (!DOUBT.test(note)) await api('PATCH', blockPath(x), { description: `${note.slice(0, 180)} ${doubtOf(s.hostname, sid)}`.trim() });
          }
        }
        if (s.status !== 'deleting') {
          // deleteIpBlocks deletes every block of the server, also one that the user attached.
          const deleteIpBlocks = attached.length > 0 && attached.every(proven);
          try { await api('POST', `${serverPath(sid)}/actions/deprovision`, { deleteIpBlocks }); } catch (e) {
            if (!MAYBE_GONE.includes(e.status) || await read(sid)) throw e;
          }
        }
      }
      const blocks = await listOf('/ips/v1/ip-blocks');
      for (const b of blocks) {
        if (!ours(b) || b.status !== 'unassigned') continue;
        try { await api('DELETE', blockPath(b.id)); } catch (e) {
          // Deprovisioning may have deleted it first, and no 404 is documented.
          if (!MAYBE_GONE.includes(e.status) || (await listOf('/ips/v1/ip-blocks')).some((x) => x.id === b.id)) throw e;
        }
      }
      const doubtful = blocks.filter((b) => !ours(b) && DOUBT.exec(b.description)?.[2] === sid).map((b) => b.id);
      if (!s && doubtful.length) {
        throw fail('bad_request', `It is not known whether phoenixNAP IP block ${doubtful.join(', ')} came with this server, so it was not deleted. It may still bill. Next step: delete it at https://bmc.phoenixnap.com, or remove "[cloudycloud check ...]" from its description to keep it`);
      }
    },

    async leftovers({ id, marker }) {
      const { sid, own } = id ? parse(id) : {};
      const left = (await listOf('/ips/v1/ip-blocks')).filter((b) => {
        const m = markOf(b), doubt = DOUBT.exec(b.description);
        return (sid && (m.id === sid || doubt?.[2] === sid || own?.includes(b.id) || (!own && b.assignedResourceId === sid)))
          || (marker && (m.marker === marker || doubt?.[1] === marker));
      });
      if (!left.length) return [];
      const price = await ipPrices();
      return left.map((b) => ({ kind: 'ip-block', id: b.id, price: price(b.cidrBlockSize) }));
    },
  };
}
