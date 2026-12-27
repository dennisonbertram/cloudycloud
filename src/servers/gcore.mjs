// Gcore Bare Metal. A server needs a public port made first; the port bills and can outlive the server,
// so the marker goes on the port, the server and the SSH key, and every lookup reads ports as well as servers.
import { client, fail, MARKER } from './http.mjs';

const ADD = 'Next step: cloudycloud providers add gcore';
const TYPES = 'Next step: cloudycloud servers types gcore';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4 = /^\d+(\.\d+){3}$/;
const PENDING_PORT_MS = 30 * 60_000; // provisioning takes 10 to 15 minutes; a young port may still get its server
const tasks = (id) => `/cloud/v1/tasks/${id}`;
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

function codeOf(status, body) {
  const reason = body?.context?.reason;
  if (body?.type === 'quota-exceeded') return 'quota_exceeded';
  if (body?.type === 'not-available') return reason === 'capacity' ? 'out_of_stock' : reason === 'balance' ? 'payment_required' : 'forbidden';
  // A 400 or 409 that goes away by itself: the parent calls again.
  if (body?.type === 'resource-busy' || body?.type === 'resource-in-use') return 'transient';
}

function advice(code, body) {
  if (code === 'no_key') return ` Tell the user: create a new Gcore token at https://portal.gcore.com (avatar, Profile, API tokens). ${ADD}`;
  if (code === 'forbidden' && body?.type === 'not-available') return ' Tell the user: check the Gcore account at https://portal.gcore.com. Next step: cloudycloud providers test gcore';
  if (code === 'forbidden') return ` Tell the user: create a token with the Cloud role Administrators, or ask your account owner for one. ${ADD}`;
  if (code === 'quota_exceeded') {
    const q = (body?.context?.quotas ?? []).map((x) => `${x.name}, limit ${x.limit}`).join('; ');
    return `${q && ` Quota: ${q}.`} Tell the user: ask Gcore for a bare metal quota in Cloud, Cloud Management, Quotas Viewer. ${TYPES}`;
  }
  if (code === 'payment_required') return ` Tell the user: add funds at https://portal.gcore.com. ${TYPES}`;
  if (code === 'out_of_stock') return ` ${TYPES}`;
  // `detail` only counts the wrong inputs. Name them, without their values.
  if (body?.type === 'validation-error' && body.errors?.length) return ` Inputs: ${body.errors.slice(0, 5).map((x) => `${(x.loc ?? []).join('.')}: ${x.code}`).join('; ')}.`;
  return '';
}

export function createDriver(env = {}, { fetchFn, now = Date.now, sleep = nap, signal } = {}) {
  const token = String(env.GCORE_API_KEY ?? '').trim().replace(/^apikey\s+/i, '');
  let problem; // the last error body; requests run one at a time
  let currency = 'EUR', knownProjects, knownRegions;
  const http = client({
    name: 'Gcore', base: 'https://api.gcore.com', fetchFn, sleep, signal,
    secrets: () => [token],
    headers: () => {
      if (!token) throw fail('no_key', `Gcore needs an API token in GCORE_API_KEY. ${ADD}`);
      return { authorization: `apikey ${token}` };
    },
    codeOf: (status, body) => { problem = body; return codeOf(status, body); },
  });
  const request = async (...args) => {
    try { return await http(...args); } catch (e) {
      if (e.status) e.message += advice(e.code, problem);
      throw e;
    }
  };
  const gone = (p) => p.catch((e) => { if (e.code !== 'not_found') throw e; });

  // Pages are counted by position: an item removed between two pages moves another one out of sight. Such a list is read again.
  async function all(path) {
    for (let n = 0; n < 5; n++) {
      const list = await pages(path);
      if (list) return list;
      await sleep(1000);
    }
    throw fail('transient', 'A Gcore list changed each time while it was read.');
  }
  async function pages(path) {
    const out = [];
    let total;
    for (;;) {
      const page = await request('GET', `${path}${path.includes('?') ? '&' : '?'}limit=100&offset=${out.length}`);
      if (!Array.isArray(page?.results) || !Number.isInteger(page.count)) throw fail('transient', 'Gcore sent a list without results or count.');
      total ??= page.count;
      if (page.count !== total) return undefined;
      out.push(...page.results);
      if (out.length >= total) {
        const ids = out.map((x) => x.id).filter(Boolean);
        return new Set(ids).size === ids.length ? out : undefined;
      }
      if (!page.results.length) throw fail('transient', `Gcore sent ${out.length} of ${page.count} entries of a list.`);
    }
  }
  async function projects() {
    const list = knownProjects ??= await all('/cloud/v1/projects');
    if (!list.length) throw fail('forbidden', `This Gcore token reaches no project. Tell the user: create a token that can use a Cloud project. ${ADD}`);
    return list;
  }
  const regions = async () => (knownRegions ??= await all('/cloud/v1/regions'));

  // Where new things are ordered. A silent choice could rent in the wrong project.
  async function project() {
    const list = await projects();
    const want = String(env.GCORE_CLOUD_PROJECT_ID ?? '').trim();
    const found = want ? list.find((p) => String(p.id) === want) : list.length === 1 && list[0];
    if (found) return found;
    const names = list.map((p) => `${p.id} ${p.name}`).join(', ');
    throw fail('bad_request', `${want ? `GCORE_CLOUD_PROJECT_ID=${want} is not a project of this Gcore token. The projects are` : `This Gcore token reaches ${list.length} projects:`} ${names}. Next step: add GCORE_CLOUD_PROJECT_ID=${list[0].id} to ~/.config/cloudy-cloud/env, then run cloudycloud providers add gcore`);
  }

  // Lookups do not use the setting, so a changed one cannot hide a server that bills. Without `only`, every project is read.
  // `only` comes from a server id. A token that does not reach that project cannot say that the server is gone.
  async function everywhere(path, only) {
    const out = [], list = await projects();
    if (only && !list.some((p) => String(p.id) === only)) throw fail('forbidden', `This Gcore token does not reach project ${only}, where this server was ordered. The server may still bill. Tell the user: create a token of the same Gcore account that can use project ${only}. ${ADD}`);
    for (const p of only ? [{ id: only }] : list) for (const item of await all(path(p.id))) out.push({ ...item, project: p.id });
    return out;
  }
  const P = (p) => `/cloud/v1/projects/${p}`;
  const marked = (x) => MARKER.test(x.tags?.cloudycloud ?? '');
  const allServers = async (only) => (await everywhere((p) => `${P(p)}/baremetal/servers`, only)).filter((s) => marked(s) && s.status !== 'deleted');
  const allPorts = async (only) => (await everywhere((p) => `${P(p)}/ports`, only)).filter(marked);
  const keys = async (marker, only) => (await everywhere((p) => `/cloud/v1/ssh_keys/${p}?name=${marker}`, only)).filter((k) => k.name === marker);
  async function dropKeys(marker, only) {
    for (const k of await keys(marker, only)) await gone(request('DELETE', `/cloud/v1/ssh_keys/${k.project}/${k.id}`));
  }

  async function serverAt(project, uuid) {
    const s = await gone(request('GET', `${P(project)}/baremetal/servers/${uuid}`));
    return s && { ...s, project };
  }

  const slug = (list, id) => list.find((r) => r.id === id)?.slug ?? String(id);
  const address = (ips) => ips.map((a) => a.floating_ip?.ip_address ?? a.ip_address).find((a) => IPV4.test(a));
  const utc = (t) => (/(Z|[+-]\d\d:?\d\d)$/.test(t) ? t : `${t}Z`);
  function view(s, list, id) {
    const marker = s.tags?.cloudycloud;
    const ip = address((s.interfaces ?? []).flatMap((i) => i.ip_assignments ?? []));
    const state = s.status === 'active' && ip ? 'running' : s.status === 'error' || s.status === 'stopped' ? 'failed' : s.status === 'deleting' ? 'releasing' : 'pending';
    return { id: id ?? `${marker}:${s.project}:${s.id}`, marker, type: s.flavor_name, region: slug(list, s.region_id), address: ip, state, createdAt: s.created_at };
  }
  // A port whose server is not listed: it bills, so it stands for the server.
  function portView(port, list) {
    const marker = port.tags.cloudycloud;
    const server = port.attached_to?.resource_type === 'baremetal_server' && port.attached_to.resource_id;
    const young = now() - Date.parse(utc(port.created_at)) < PENDING_PORT_MS;
    return { id: `${marker}:${port.project}:${server || '-'}`, marker, type: undefined, region: slug(list, port.region_id), address: address(port.ip_assignments ?? []), state: server || young ? 'pending' : 'failed', createdAt: port.created_at };
  }
  async function list(only) {
    const servers = await allServers(only), ports = await allPorts(only), where = await regions();
    const out = servers.map((s) => view(s, where));
    const seen = new Set(out.map((s) => s.marker));
    for (const port of ports) {
      if (seen.has(port.tags.cloudycloud)) continue;
      seen.add(port.tags.cloudycloud);
      out.push(portView(port, where));
    }
    return out;
  }
  const find = async (marker, only) => (await list(only)).find((s) => s.marker === marker);

  function parse(id) {
    const [marker, project, uuid, more] = String(id).split(':');
    if (!MARKER.test(marker) || !/^\d+$/.test(project) || more !== undefined || !(uuid === '-' || UUID.test(uuid))) throw fail('bad_request', 'This is not a Gcore server id of Cloudy Cloud.');
    return { marker, project, uuid: uuid === '-' ? undefined : uuid };
  }

  // The newest public Ubuntu 24.04 image for bare metal in a region.
  async function image(p, regionId) {
    const found = await all(`/cloud/v1/bmimages/${p}/${regionId}?visibility=public&os_distro=ubuntu&os_version=24.04&include_prices=true`);
    return found.filter((i) => i.status === 'active' && i.architecture === 'x86_64' && i.name.endsWith('-ironic') && i.ssh_key !== 'deny')
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
  }
  // Only the flavors that can boot that image, which also limits them to its region.
  const flavors = (p, img) => all(`${P(p)}/baremetal/flavors?compatible_with_image_id=${img.id}`);

  async function finished(task) {
    const t = await request('GET', tasks(task));
    if (t?.state === 'ERROR') throw fail('transient', `Gcore could not finish a task: ${String(t.error).replaceAll(token, '[hidden]').slice(0, 300)}`, { taskFailed: true });
    return t?.state === 'FINISHED' ? t : undefined;
  }
  // Counted and timed: slow answers must not stretch the 5 minutes.
  async function wait(answer) {
    const end = now() + 5 * 60_000;
    let last;
    for (const id of answer?.tasks ?? []) {
      for (let n = 0; !(last = await finished(id)); n++) {
        if (n >= 60 || now() >= end) throw fail('transient', 'Gcore did not finish a task in 5 minutes.');
        await sleep(5000);
      }
    }
    return last;
  }
  async function deletePort(p, id) {
    const answer = await gone(request('DELETE', `${P(p)}/ports/${id}`));
    if (answer) await wait(answer);
  }

  async function order({ marker, type, region, sshPublicKey }) {
    if (!MARKER.test(marker)) throw fail('bad_request', 'The marker is not a Cloudy Cloud marker.', { ordered: false });
    let p, regionId, img, flavor, key;
    try {
      p = (await project()).id;
      regionId = (await regions()).find((r) => r.slug === region)?.id;
      if (regionId === undefined) throw fail('bad_request', `Gcore has no region ${region}. ${TYPES}`);
      img = await image(p, regionId);
      flavor = img && (await flavors(p, img)).find((f) => f.name === type);
      if (!flavor) throw fail('out_of_stock', `Gcore has no ${type} with Ubuntu 24.04 in ${region}. ${TYPES}`);
      key = await request('POST', `/cloud/v1/ssh_keys/${p}`, { name: marker, public_key: sshPublicKey, shared_in_project: false });
      if (!key?.id) throw fail('transient', 'Gcore did not say which SSH key it saved.'); // without it nobody could log in
    } catch (e) {
      await dropKeys(marker, String(p)).catch(() => {}); // the key may exist although its answer was lost
      throw Object.assign(e, { ordered: false });
    }

    const tags = { cloudycloud: marker };
    let answer, portId;
    try {
      answer = await request('POST', `${P(p)}/ports`, { region_id: regionId, tags });
    } catch (e) {
      if (e.ordered === false) await dropKeys(marker, String(p)).catch(() => {});
      throw e;
    }
    try {
      portId = (await wait(answer))?.created_resources?.ports?.[0];
      if (!portId) throw fail('transient', 'Gcore did not say which port it made.');
    } catch (e) {
      delete e.ordered; // a failed read says nothing about the port
      if (e.taskFailed) {
        try {
          if (!(await allPorts(String(p))).some((x) => x.tags.cloudycloud === marker)) { await dropKeys(marker, String(p)); e.ordered = false; }
        } catch { /* unknown: the port stays findable by its marker */ }
      }
      throw e;
    }

    // Nothing was ordered: take back the port and the key. `ordered: false` only if both are gone.
    const undo = async (e) => {
      try { await deletePort(p, portId); await dropKeys(marker, String(p)); e.ordered = false; } catch { delete e.ordered; }
      throw e;
    };
    // A new port has the default security group, and a server without a DPU refuses such a port.
    // A DPU server enforces the groups, where an empty list would block all traffic.
    if (!flavor.networking_capabilities?.security_groups) {
      try { await wait(await request('PATCH', `${P(p)}/ports/${portId}`, { security_group_ids: [] })); } catch (e) { await undo(e); }
    }
    let created;
    try {
      // No name: Gcore's guide says that it refuses one. The tag carries the marker.
      created = await request('POST', `${P(p)}/baremetal/servers`, { region_id: regionId, flavor_name: type, image_id: img.id, interfaces: [{ port_id: portId }], ssh_key_id: key.id, tags });
    } catch (e) {
      if (e.ordered === false) await undo(e);
      throw e;
    }

    // The server id comes late. The port shows it as soon as it is attached; the task at the latest.
    try {
      const end = now() + 30 * 60_000;
      for (let n = 0; n < 180 && now() < end; n++) {
        const [port] = await all(`${P(p)}/ports?ids=${portId}`);
        let uuid = port?.attached_to?.resource_id;
        if (!uuid) {
          for (const task of created?.tasks ?? []) {
            const made = (await finished(task))?.created_resources; // the guide and both SDKs read `instances`; the OpenAPI file also has `baremetal_server`
            uuid ??= made?.instances?.[0] ?? made?.baremetal_server?.[0];
          }
        }
        if (uuid) return { id: `${marker}:${p}:${uuid}` };
        await sleep(10_000);
      }
      throw fail('transient', 'Gcore did not show the new server in 30 minutes. It may be billing.');
    } catch (e) {
      delete e.ordered; // the order was sent: a refused read must not look like a refused order
      throw e;
    }
  }

  async function types() {
    const p = (await project()).id;
    const known = async (read) => { try { return await read(); } catch { return undefined; } }; // a price that cannot be read is null
    const prices = await known(() => all(`${P(p)}/pricing/baremetal/flavors`)) ?? [];
    const rows = new Map();
    for (const region of (await regions()).filter((r) => r.has_baremetal && r.state === 'ACTIVE')) {
      const img = await image(p, region.id);
      if (!img) continue;
      const stock = (await flavors(p, img)).filter((f) => f.region_id === region.id && f.architecture === 'x86_64' && f.capacity > 0);
      if (!stock.length) continue;
      const preview = await known(() => request('POST', `${P(p)}/pricing/baremetal/servers`, { region_id: region.id, flavor_name: stock[0].name, interfaces: [{}] })); // changes nothing
      const extras = [{ name: 'public IPv4 address', hourly: preview?.external_ips?.hourly ?? null }];
      // Billed per GB with no limit, so the total is unknown: only the user can agree to it.
      const perGb = preview?.egress_traffic?.per_gb;
      if (perGb !== 0) extras.push({ name: perGb > 0 ? `traffic out at ${preview.currency} ${perGb}/GB` : 'traffic out, per GB', hourly: null });
      if (img.price_per_hour > 0 || img.price_status === 'error') extras.push({ name: 'image', hourly: img.price_per_hour || null });
      for (const f of stock) {
        const price = prices.find((x) => x.flavor_name === f.name && x.region_id === region.id);
        currency = price?.currency ?? preview?.currency ?? currency;
        const hourly = price?.hourly > 0 ? price.hourly : null;
        const id = JSON.stringify([f.name, hourly, extras]);
        const disks = [...(f.hardware_description?.disk ?? '').matchAll(/(\d+)\s*x\s*([\d.]+)\s*(GB|TB)/gi)];
        if (!rows.has(id)) {
          rows.set(id, {
            type: f.name, regions: [], cores: Math.floor(f.cpu_threads / 2), memoryGb: Math.round(f.ram_mib / 1024),
            diskGb: disks.length ? Math.round(disks.reduce((sum, [, n, size, unit]) => sum + n * size * (unit.toUpperCase() === 'TB' ? 1000 : 1), 0)) : null,
            price: { hourly, once: 0, extras },
          });
        }
        rows.get(id).regions.push(region.slug);
      }
    }
    return [...rows.values()].sort((a, b) => (a.price.hourly ?? Infinity) - (b.price.hourly ?? Infinity));
  }

  return {
    name: 'gcore',
    get currency() { return currency; }, // the account's; known after types()
    minimumMinutes: 1,
    sshUser: 'ubuntu',
    keyNames: ['GCORE_API_KEY'],

    async check() {
      const p = await project();
      let me;
      try { me = await request('GET', '/iam/clients/me'); } catch (e) { if (e.code !== 'forbidden') throw e; }
      // Compared later, so it names the account by its number, and not the project that the setting happens to choose.
      return { account: me?.id ? `${me.companyName || me.name || 'Gcore'} (Gcore client ${me.id})` : `Gcore project ${p.name} (${p.id})` };
    },
    types,
    order,
    find,
    list,

    async get(id) {
      const { marker, project: at, uuid } = parse(id);
      const s = uuid && await serverAt(at, uuid);
      if (s) return s.status === 'deleted' ? undefined : view(s, await regions(), id);
      // A 404 is no proof: a new server may not be listed yet, while its port already bills.
      // Another server with the same tag is not this one.
      const other = (await list(at)).find((o) => o.marker === marker && (!uuid || [uuid, '-'].includes(parse(o.id).uuid ?? '-')));
      return other && { ...other, id };
    },

    // Deletes only the server that the id names, and only ports and keys that carry this marker. Never floating IPs.
    async release(id) {
      const { marker, project: at, uuid } = parse(id);
      const mine = (x) => x.tags?.cloudycloud === marker;
      const servers = (await allServers(at)).filter((s) => mine(s) && (!uuid || s.id === uuid));
      if (!uuid && servers.length > 1) throw fail('bad_request', `Gcore has ${servers.length} servers with the tag cloudycloud=${marker} (${servers.map((s) => s.id).join(', ')}), and it is not known which one was rented, so none was deleted. They still bill. Next step: delete the ones you do not need at https://portal.gcore.com, then run cloudycloud servers`);
      if (uuid && !servers.some((s) => s.id === uuid)) {
        const s = await serverAt(at, uuid);
        if (s && s.status !== 'deleted') {
          if (!mine(s)) throw fail('bad_request', `Gcore server ${uuid} does not carry the tag cloudycloud=${marker}, so it was not deleted. It still bills. Tell the user: delete it at https://portal.gcore.com, or add the tag again. Next step: cloudycloud servers`);
          servers.push(s);
        }
      }
      const ports = (await allPorts(at)).filter(mine);
      const withServer = new Set();
      for (const s of servers) {
        const own = (s.interfaces ?? []).map((i) => i.port_id).filter((x) => ports.some((port) => port.id === x));
        for (const x of own) withServer.add(x);
        if (s.status === 'deleting') continue;
        const query = own.map((x) => `port_ids=${x}`).join('&');
        await gone(request('DELETE', `${P(s.project)}/baremetal/servers/${s.id}${query && `?${query}`}`));
      }
      // An attached port cannot be deleted. It stays in leftovers() and the parent calls again.
      for (const port of ports) if (!port.attached_to && !withServer.has(port.id)) await deletePort(port.project, port.id);
      await dropKeys(marker, at);
    },

    async leftovers({ id, marker = String(id).split(':')[0] }) {
      const { project: at, uuid } = id === undefined ? {} : parse(id);
      // A port in use by another server is that server's.
      const elsewhere = (x) => uuid && x.attached_to?.resource_type === 'baremetal_server' && x.attached_to.resource_id !== uuid;
      if (!MARKER.test(marker)) throw fail('bad_request', 'The marker is not a Cloudy Cloud marker.');
      return [
        ...(await allPorts(at)).filter((x) => x.tags.cloudycloud === marker && !elsewhere(x)).map((x) => ({ kind: 'public IPv4 address', id: x.id, price: null })),
        ...(await keys(marker, at)).map((x) => ({ kind: 'SSH key', id: x.id, price: 0 })),
      ];
    },
  };
}
