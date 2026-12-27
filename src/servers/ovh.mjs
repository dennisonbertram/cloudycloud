// OVHcloud Metal Instances: x86 bare metal inside a Public Cloud project, billed by the hour. EU API accounts only.
import { createHash } from 'node:crypto';
import { client, fail, MARKER } from './http.mjs';

const BASE = 'https://eu.api.ovh.com/1.0';
const NEXT = 'Next step: cloudycloud providers add ovh';
const QUOTA = 'Raise the quota in the OVHcloud Control Panel: Public Cloud, your project, Project Management, Quotas. Next step: cloudycloud servers types ovh';
// Metal images carry either name; the first one found wins.
const IMAGES = ['Baremetal - Ubuntu 24.04', 'Ubuntu 24.04'];
const STATES = { ACTIVE: 'running', SNAPSHOTTING: 'running', DELETING: 'releasing', SOFT_DELETED: 'releasing' };
for (const s of ['BUILD', 'BUILDING', 'REBOOT', 'HARD_REBOOT', 'REBUILD', 'PASSWORD', 'MIGRATING', 'RESUMING', 'UNKNOWN']) STATES[s] = 'pending';
// Stopped, errored and rescued instances still bill, so they are "failed" and never gone.
for (const s of ['ERROR', 'PAUSED', 'RESCUE', 'RESCUED', 'RESCUING', 'RESIZE', 'RESIZED', 'REVERT_RESIZE', 'SHELVED', 'SHELVED_OFFLOADED', 'SHELVING', 'SHUTOFF', 'STOPPED', 'SUSPENDED', 'UNRESCUING', 'UNSHELVING', 'VERIFY_RESIZE']) STATES[s] = 'failed';

const enc = encodeURIComponent;
const isMetal = (f) => f.planCodes?.hourly?.startsWith('bm-');
const euros = (addon) => { const p = addon?.pricings?.find((x) => x.capacities?.includes('consumption'))?.price; return p > 0 ? p / 1e8 : null; };

export function createDriver(env, { fetchFn = fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), signal } = {}) {
  const raw = env.OVH_API_KEY ?? '';
  const parts = raw.split(':');
  let drift, catalog;

  const options = { name: 'OVHcloud', base: BASE, secrets: () => [raw, ...parts], fetchFn, sleep, signal };
  const open = client({ ...options, headers: () => ({}) }); // the clock and the price list need no key
  const signed = client({
    ...options,
    async headers({ method, url, body }) {
      if (!/^[\w-]+:[\w-]+:[\w-]+$/.test(raw)) {
        throw fail('no_key', `${raw ? 'OVH_API_KEY is not application_key:application_secret:consumer_key on one line' : 'No OVHcloud key is set'}. ${NEXT}`);
      }
      const [app, secret, consumer] = parts;
      drift ??= await open('GET', '/auth/time') - Math.floor(now() / 1000);
      const time = String(Math.floor(now() / 1000) + drift);
      const signature = '$1$' + createHash('sha1').update([secret, consumer, method, url, body ?? '', time].join('+')).digest('hex');
      return { 'x-ovh-application': app, 'x-ovh-consumer': consumer, 'x-ovh-timestamp': time, 'x-ovh-signature': signature };
    },
    codeOf(status, body) {
      const why = String(body?.message ?? '');
      if (status === 400 && /out of time/i.test(why)) { drift = undefined; return 'transient'; }
      if (/invalid signature/i.test(why)) return 'no_key'; // a wrong application secret, with status 400
      if (status === 403) return /application key|credential/i.test(why) ? 'no_key' : 'forbidden';
      if (/quota/i.test(why)) return 'quota_exceeded';
      if (/stock/i.test(why)) return 'out_of_stock';
    },
  });

  async function api(method, path, body) {
    try {
      return await signed(method, path, body);
    } catch (e) {
      if (e.status) { // an answer of OVHcloud; our own key errors already say what to do
        if (e.code === 'no_key') e.message += ` Keys of OVHcloud Canada and US accounts do not work here. ${NEXT}`;
        if (e.code === 'forbidden') e.message += ` The key needs the six rights that providers add shows. ${NEXT}`;
        if (e.code === 'quota_exceeded') e.message += ` ${QUOTA}`;
      }
      throw e;
    }
  }

  async function projects() {
    const all = [];
    for (const id of await api('GET', '/cloud/project')) all.push(await api('GET', `/cloud/project/${enc(id)}`));
    return all.filter((p) => p.status !== 'deleted');
  }

  // The project that new servers go in.
  async function project() {
    const all = await projects(), want = env.OVH_PROJECT_ID;
    const usable = all.filter((p) => p.status === 'ok' && (!want || p.project_id === want));
    if (usable.length === 1) return usable[0];
    const listed = all.map((p) => `${p.project_id} (${p.projectName ?? p.description ?? 'no name'}, ${p.status})`).join(', ');
    if (!all.length) throw fail('bad_request', `This OVHcloud account has no Public Cloud project. Create one in the OVHcloud Control Panel under Public Cloud. ${NEXT}`);
    throw fail('bad_request', `${want ? 'OVH_PROJECT_ID names no usable project' : 'There is not exactly one usable project'}. The key reaches: ${listed}. Next step: set OVH_PROJECT_ID to one of these ids, then run cloudycloud providers add ovh`);
  }

  const account = () => api('GET', '/me');
  // Read each time: a price that changed since it was shown must be seen before the order.
  async function prices(subsidiary) {
    catalog = await open('GET', `/order/catalog/public/cloud?ovhSubsidiary=${enc(subsidiary)}`);
    return new Map(catalog.addons.map((a) => [a.planCode, a]));
  }

  function server(projectId, i, flavors) {
    const marker = i.name;
    return {
      id: `${projectId}:${i.id}:${marker}`,
      marker,
      type: flavors.find((f) => f.id === i.flavorId)?.name ?? i.planCode?.split('.')[0],
      region: i.region,
      address: i.ipAddresses?.find((a) => a.type === 'public' && a.version === 4)?.ip,
      state: STATES[i.status] ?? 'pending',
      createdAt: i.created,
    };
  }

  function parse(id) {
    const [p, i, marker, more] = String(id).split(':');
    if (!/^[\w-]+$/.test(p) || !/^[\w-]+$/.test(i ?? '') || !MARKER.test(marker) || more !== undefined) throw fail('bad_request', 'That is not an OVHcloud server id.');
    return [p, i, marker];
  }

  const instances = (p) => api('GET', `/cloud/project/${enc(p)}/instance`);
  const flavorsOf = (p, query = '') => api('GET', `/cloud/project/${enc(p)}/flavor${query}`);

  // undefined only when the instance does not exist. OVHcloud also answers 404 for a project that the key does not reach.
  async function read(p, instance) {
    try {
      const i = await api('GET', `/cloud/project/${enc(p)}/instance/${enc(instance)}`);
      return i.status === 'DELETED' ? undefined : i;
    } catch (e) {
      if (e.code !== 'not_found') throw e;
    }
    try {
      await api('GET', `/cloud/project/${enc(p)}`);
    } catch (e) {
      if (e.code !== 'not_found') throw e;
      throw fail('forbidden', `The saved OVHcloud key does not reach project ${p}, so the server in it may still bill. Save a key of the account that rented it. ${NEXT}`);
    }
  }

  async function list() {
    const out = [];
    for (const { project_id: p } of await projects()) {
      const ours = (await instances(p)).filter((i) => MARKER.test(i.name) && i.status !== 'DELETED');
      if (!ours.length) continue;
      const flavors = await flavorsOf(p);
      out.push(...ours.map((i) => server(p, i, flavors)));
    }
    return out;
  }

  // Everything that can fail before the paid request.
  async function prepare({ marker, type, region, sshPublicKey }) {
    const P = (await project()).project_id;
    const flavor = (await flavorsOf(P, `?region=${enc(region)}`)).find((f) => f.name === type && f.region === region && isMetal(f));
    if (!flavor?.available) throw fail('out_of_stock', `OVHcloud has no ${type} in stock in ${region}. Next step: cloudycloud servers types ovh`);
    if (flavor.quota === 0) throw fail('quota_exceeded', `Your OVHcloud project may start 0 more ${type} servers in ${region}. ${QUOTA}`);
    const images = await api('GET', `/cloud/project/${enc(P)}/image?region=${enc(region)}`);
    const image = IMAGES.flatMap((n) => [flavor.type, null].map((t) => images.find((m) => m.name === n && (m.flavorType ?? null) === t))).find(Boolean);
    if (!image) throw fail('bad_request', `OVHcloud offers no Ubuntu 24.04 image for ${type} in ${region}. Next step: cloudycloud servers types ovh`);
    return [P, {
      name: marker, billingPeriod: 'hourly', flavor: { id: flavor.id }, bootFrom: { imageId: image.id },
      network: { public: true }, sshKeyCreate: { name: marker, publicKey: sshPublicKey },
    }];
  }

  return {
    name: 'ovh',
    // The account's country decides the currency; it is known once types() has read the price list.
    get currency() { return catalog?.locale.currencyCode ?? 'EUR'; },
    minimumMinutes: 60,
    sshUser: 'ubuntu',
    keyNames: ['OVH_API_KEY'],

    async check() {
      const me = await account();
      const p = await project();
      await api('GET', `/cloud/project/${enc(p.project_id)}/sshkey`);
      // Compared later: the handle is unique, and the chosen or renamed project must not change it.
      return { account: `OVHcloud account ${me.nichandle}` };
    },

    async types() {
      const addons = await prices((await account()).ovhSubsidiary);
      const ip = euros(addons.get('publicip.ip.hour.consumption'));
      const types = new Map();
      for (const f of await flavorsOf((await project()).project_id)) {
        if (!f.available || !isMetal(f)) continue;
        if (!types.has(f.name)) {
          const addon = addons.get(f.planCodes.hourly), hw = addon?.blobs?.technical;
          types.set(f.name, {
            type: f.name, regions: [], cores: hw?.cpu?.cores ?? f.vcpus, memoryGb: hw?.memory?.size ?? f.ram,
            diskGb: hw?.storage?.disks?.[0]?.capacity ?? null,
            price: { hourly: euros(addon), once: 0, extras: [{ name: 'public IPv4', hourly: ip }] },
          });
        }
        types.get(f.name).regions.push(f.region);
      }
      return [...types.values()];
    },

    async order(request) {
      const { marker } = request;
      if (!MARKER.test(marker)) throw fail('bad_request', 'The order has no Cloudy Cloud marker.', { ordered: false });
      let P, body;
      try {
        [P, body] = await prepare(request);
      } catch (e) {
        throw Object.assign(e, { ordered: false });
      }
      await api('POST', `/cloud/project/${enc(P)}/region/${enc(request.region)}/instance`, body);
      // OVHcloud answers with an operation, not the instance, so the id is read by name.
      try {
        for (let n = 0; n < 12; n++) {
          const i = (await instances(P)).find((x) => x.name === marker);
          if (i) return { id: `${P}:${i.id}:${marker}` };
          await sleep(5000);
        }
      } catch (e) {
        delete e.ordered; // the order was sent; a refused read says nothing about it
        throw e;
      }
      throw fail('transient', `OVHcloud accepted the order but lists no instance yet. It may be billing. Next step: look for the instance ${marker} in the OVHcloud Control Panel`);
    },

    list,

    async find(marker) {
      const found = (await list()).filter((s) => s.marker === marker);
      if (found.length > 1) throw fail('bad_request', `OVHcloud lists ${found.length} instances named ${marker}. Next step: delete the extra ones in the OVHcloud Control Panel`);
      return found[0];
    },

    async get(id) {
      const [p, instance] = parse(id);
      const i = await read(p, instance);
      return i && { ...server(p, i, await flavorsOf(p)), id };
    },

    async release(id) {
      const [p, instance, marker] = parse(id);
      const gone = (e) => { if (e.code !== 'not_found') throw e; };
      const i = await read(p, instance);
      if (i && i.name !== marker) throw fail('bad_request', `OVHcloud instance ${instance} is no longer named ${marker}, so it was not deleted. It may still bill. Next step: delete it in the OVHcloud Control Panel, or give it the name ${marker} again`);
      if (i && i.status !== 'DELETING') await api('DELETE', `/cloud/project/${enc(p)}/instance/${enc(instance)}`).catch(gone);
      const keys = await api('GET', `/cloud/project/${enc(p)}/sshkey`).catch(gone) ?? [];
      for (const k of keys) if (k.name === marker) await api('DELETE', `/cloud/project/${enc(p)}/sshkey/${enc(k.id)}`).catch(gone);
    },

    // Nothing else is ordered: the public IPv4 ends with the instance, and release() removes the SSH key.
    async leftovers() { return []; },
  };
}
