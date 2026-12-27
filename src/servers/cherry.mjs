// Cherry Servers dedicated servers, billed by the hour from the team's credit. Only deleting a server stops its charges.
// API: https://api.cherryservers.com/doc/
import { client, fail, MARKER } from './http.mjs';

const BASE = 'https://api.cherryservers.com';
const PORTAL = 'https://portal.cherryservers.com';
const IMAGE = 'ubuntu_24_04_64bit';
const TAG = 'cloudycloud';
const PLANS = '/v1/plans'; // public
const KEYS = '/v1/ssh-keys';
const ADD = 'cloudycloud providers add cherry';
const TOP_UP = `add credit at ${PORTAL}: profile icon > Team > Billing > Top-up.`;
const VERIFY = `verify your identity at ${PORTAL}: profile icon > Verification (KYC).`;
const TYPES = 'cloudycloud servers types cherry';
const AGAIN = 'run the command again';

// Cherry documents no error code besides the HTTP status, so a refusal is told apart by its message.
function codeOf(status, body) {
  if (![400, 402, 403, 422].includes(status)) return undefined;
  const text = String(body?.message ?? '');
  if (/credit|balance|funds/i.test(text)) return 'payment_required';
  if (/verif|identity|kyc/i.test(text)) return 'forbidden';
  if (/stock/i.test(text)) return 'out_of_stock';
  if (/limit|quota/i.test(text)) return 'quota_exceeded';
  return undefined;
}

// The server answer also holds its root password and BMC login, so fields are picked by name.
function toServer(s) {
  const marker = [s.tags?.[TAG], s.hostname].find((m) => MARKER.test(m)) ?? '';
  const address = s.ip_addresses?.find((ip) => ip.type === 'primary-ip' && ip.address_family === 4)?.address;
  const state = s.state === 'terminating' ? 'releasing'
    : s.state === 'suspended' || s.status === 'failed deployment' ? 'failed'
      : s.state === 'active' && s.status === 'deployed' && address ? 'running' : 'pending';
  return { id: `${s.id}/${marker}`, marker, type: s.plan?.slug, region: s.region?.slug, address, state, createdAt: s.created_at };
}

// The id holds the marker, so that release() can still remove the SSH key when the server is gone.
function parseId(id) {
  const [, server, marker] = /^(\d+)\/(.*)$/.exec(id ?? '') ?? [];
  // Another path would answer 404, which reads as "gone" while the server bills.
  if (!server) throw fail('bad_request', 'This is not the id of a Cherry Servers server, so Cherry Servers was not asked. A server may still bill. Next step: cloudycloud ls');
  return { server, marker: MARKER.test(marker) ? marker : '' };
}

export function createDriver(env = {}, { fetchFn, sleep, signal } = {}) {
  const key = String(env.CHERRY_API_KEY ?? '').trim();
  const wanted = String(env.CHERRY_PROJECT_ID ?? '').trim();
  const request = client({
    name: 'Cherry Servers', base: BASE, fetchFn, sleep, signal, codeOf,
    secrets: () => [key],
    headers: ({ url }) => {
      if (url.startsWith(`${BASE}${PLANS}?`)) return {};
      if (!key) throw fail('no_key', `No Cherry Servers API key is set. Next step: ${ADD}`);
      return { authorization: `Bearer ${key}` };
    },
  });

  async function req(method, path, body) {
    try {
      return await request(method, path, body);
    } catch (e) {
      // "Run it again" after an order with an unknown result could rent a second server.
      const order = method === 'POST' && path.endsWith('/servers');
      const next = order && e.ordered === undefined ? 'cloudycloud ls, before you rent again. The server may be billing.' : {
        no_key: `make a key at ${PORTAL}/settings/api-keys, then run ${ADD}`,
        forbidden: /verif|identity|kyc/i.test(e.message) ? VERIFY : `check at ${PORTAL} that the user of this key has access to the project.`,
        payment_required: TOP_UP,
        quota_exceeded: `ask Cherry Servers support at ${PORTAL} to raise the limit.`,
        out_of_stock: TYPES,
        rate_limited: AGAIN,
        transient: AGAIN,
      }[e.code] ?? (order ? `${TYPES}. If the message is about credit, ${TOP_UP} If it is about verification, ${VERIFY}` : undefined);
      if (next && !e.message.includes('Next step:')) e.message += ` Next step: ${next}`;
      throw e;
    }
  }

  // limit and offset are the paging parameters. Each page starts with the last item already read: if it does not,
  // the list moved while it was read (or offset was ignored), and a short list must never look complete.
  async function all(path) {
    const out = [];
    for (;;) {
      const page = await req('GET', `${path}?limit=100&offset=${Math.max(0, out.length - 1)}`);
      if (!Array.isArray(page) || (out.length && page[0]?.id !== out.at(-1).id)) throw fail('transient', `Cherry Servers sent an incomplete list. Next step: ${AGAIN}`);
      const more = page.slice(out.length ? 1 : 0);
      if (!more.length) return out;
      out.push(...more);
    }
  }

  async function projects() {
    const out = [];
    for (const team of await all('/v1/teams')) out.push(...await all(`/v1/teams/${team.id}/projects`));
    return out;
  }

  // Where orders go.
  async function project() {
    const found = await projects();
    const p = wanted ? found.find((x) => String(x.id) === wanted) : found.length === 1 ? found[0] : undefined;
    if (p) return p.id;
    if (!found.length) throw fail('bad_request', `This Cherry Servers account has no project. Next step: create one at ${PORTAL}, then run the command again.`);
    const names = found.map((x) => `${x.name} (${x.id})`).join(', ');
    throw fail('bad_request', `${wanted ? 'CHERRY_PROJECT_ID is none of the projects of this account' : 'This Cherry Servers account has more than one project'}: ${names}. Next step: ${ADD}, and set CHERRY_PROJECT_ID to one of these ids.`);
  }

  // All projects, so that a server is still seen after CHERRY_PROJECT_ID changes.
  async function everyServer() {
    const out = [];
    for (const p of await projects()) out.push(...await all(`/v1/projects/${p.id}/servers`));
    return out;
  }
  const list = async () => (await everyServer()).map(toServer).filter((s) => s.marker);

  async function get(id) {
    const { server } = parseId(id);
    let s;
    try {
      s = await req('GET', `/v1/servers/${server}`);
    } catch (e) {
      if (e.status !== 404) throw e;
      // One wrong 404 would end the record of a server that bills, so the lists have to agree.
      if ((await everyServer()).some((x) => String(x.id) === server)) throw fail('transient', `Cherry Servers did not find the server but still lists it. Next step: ${AGAIN}`);
      return undefined;
    }
    if (!s?.id) throw fail('transient', `Cherry Servers sent an answer without the server. Next step: ${AGAIN}`);
    return { ...toServer(s), id };
  }

  const remove = async (path) => {
    try { await req('DELETE', path); } catch (e) { if (e.status !== 404) throw e; }
  };
  const savedKeys = async (marker) => (MARKER.test(marker) ? (await all(KEYS)).filter((k) => k.label === marker) : []);
  const dropKeys = async (marker) => { for (const k of await savedKeys(marker)) await remove(`${KEYS}/${k.id}`); };

  return {
    name: 'cherry', currency: 'EUR', minimumMinutes: 60, // no smaller unit is documented
    sshUser: 'root', keyNames: ['CHERRY_API_KEY'],
    get,
    list,
    find: async (marker) => (await list()).find((s) => s.marker === marker),

    async check() {
      const id = await project();
      await req('GET', `/v1/projects/${id}/servers?limit=1`);
      await req('GET', `${KEYS}?limit=1`);
      return { account: `project ${id}` }; // ids do not change, names can
    },

    async types() {
      return (await all(PLANS)).flatMap((p) => {
        const { cpus, memory, storage } = p.specs ?? {};
        const hourly = p.pricing?.find((x) => x.unit === 'Hourly'); // "Spot hourly" is another unit
        const regions = (p.available_regions ?? []).filter((r) => r.stock_qty > 0).map((r) => r.slug);
        // "baremetal" is the dedicated kind; the others are virtual. The CPU name is the only mark of ARM.
        if (p.type !== 'baremetal' || /ampere|arm/i.test(cpus?.name) || !/intel|amd|e[35]-|xeon|epyc|ryzen/i.test(cpus?.name)) return [];
        if (!(cpus.cores >= 4 && memory?.total >= 16) || !hourly || !regions.length || !p.softwares?.some((s) => s.image?.slug === IMAGE)) return [];
        return [{
          type: p.slug, regions, cores: cpus.cores, memoryGb: memory.total,
          diskGb: (storage ?? []).reduce((n, d) => n + d.count * d.size * (d.unit === 'TB' ? 1000 : 1), 0),
          // Before tax. Traffic over the allowance slows the server down and is never charged by itself.
          price: { hourly: hourly.currency === 'EUR' && hourly.price > 0 ? hourly.price : null, once: 0, extras: [] },
        }];
      });
    },

    async order({ marker, type, region, sshPublicKey }) {
      if (!MARKER.test(marker)) throw fail('bad_request', 'This is not a Cloudy Cloud marker, so nothing was sent.', { ordered: false });
      let projectId, keyId, saving;
      try {
        projectId = await project();
        saving = true;
        keyId = (await req('POST', KEYS, { label: marker, key: sshPublicKey }))?.id;
        if (!keyId) throw fail('transient', `Cherry Servers sent no id for the SSH key, so nothing was ordered. Next step: ${AGAIN}`);
      } catch (e) {
        if (saving) await dropKeys(marker).catch(() => {}); // the key may be saved although the answer was lost
        throw Object.assign(e, { ordered: false }); // the paid request was not sent
      }
      try {
        const made = await req('POST', `/v1/projects/${projectId}/servers`, {
          plan: type, region, image: IMAGE, hostname: marker, tags: { [TAG]: marker }, ssh_keys: [keyId], spot_market: false, cycle: 'hourly',
        });
        if (!made?.id) throw fail('transient', 'Cherry Servers accepted the order but sent no server id. Next step: cloudycloud ls, before you rent again. The server may be billing.');
        return { id: `${made.id}/${marker}` };
      } catch (e) {
        if (e.ordered === false) await remove(`${KEYS}/${keyId}`).catch(() => {}); // the refusal is the error to report
        throw e;
      }
    },

    async release(id) {
      const { server, marker } = parseId(id);
      const errors = [];
      // The server bills, so it goes first. The key step runs even when this one fails.
      try {
        const s = await get(id);
        if (s && s.state !== 'releasing') {
          if (!marker || s.marker !== marker) throw fail('bad_request', `Cherry Servers server ${server} does not carry the name that Cloudy Cloud gave it, so it was not deleted. Next step: delete it at ${PORTAL} if you mean to.`);
          await remove(`/v1/servers/${server}`);
        }
      } catch (e) {
        if (!e.message.includes('delete it at')) e.message = `${e.message.replace(/ Next step:.*/s, '')} The server may still bill. Next step: run the command again. If it fails again, delete the server at ${PORTAL}`;
        errors.push(e);
      }
      await dropKeys(marker).catch((e) => errors.push(e));
      if (errors.length) throw errors[0];
    },

    // Only the SSH key is made besides the server: its IP address is part of it, and nothing else is ordered.
    async leftovers({ marker } = {}) {
      return (await savedKeys(marker)).map((k) => ({ kind: 'ssh_key', id: String(k.id), price: null }));
    },
  };
}
