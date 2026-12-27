// Google Cloud Compute Engine: a virtual machine with nested virtualization, so the setup finds /dev/kvm. One instances.insert
// creates the server and its boot disk. SSH is opened by one firewall rule per server, named like the server.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { client, fail, MARKER } from './http.mjs';

// Fixed, not the `token_uri` of the key file. https://developers.google.com/identity/protocols/oauth2/service-account
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const COMPUTE = 'https://compute.googleapis.com';
const BILLING = 'https://cloudbilling.googleapis.com';
const COMPUTE_SERVICE = '6F81-5844-456A'; // Compute Engine in the Cloud Billing Catalog
// N2 is Intel, so nested virtualization works, and takes Persistent Disk. The newer C4 and N4 take only Hyperdisk.
// https://docs.cloud.google.com/compute/docs/instances/nested-virtualization/overview
const TYPES = ['n2-standard-8', 'n2-standard-16', 'n2-standard-32'];
const IMAGE = 'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64'; // https://docs.cloud.google.com/compute/docs/images/os-details
const DISK_GB = 100;
// The guest agent makes this user from the key and puts it into google-sudoers, which has NOPASSWD sudo. It must not be
// `cloudycloud`: that is the user of the host service, whose home is erased on return.
const USER = 'ccadmin';
const LABEL = 'cloudycloud';
const ZONE = /^[a-z]+-[a-z]+\d+-[a-z]$/;
const ADD = 'Next step: cloudycloud providers add google';
const TYPES_CMD = 'cloudycloud servers types google';

const regionOf = (zone) => zone.slice(0, zone.lastIndexOf('-'));
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

function readKey(path) {
  const orgNote = 'If your organization blocks new service account keys (policy iam.disableServiceAccountKeyCreation), its policy administrator has to allow one.';
  const bad = (what) => fail('no_key', `${what} ${orgNote} ${ADD}`, { ordered: false });
  if (!path) throw bad('Google Cloud needs CLOUDY_CLOUD_GOOGLE_KEY_FILE, the path of a service account key file in JSON format.');
  const file = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  // The return timer runs in another folder.
  if (!isAbsolute(file)) throw bad('CLOUDY_CLOUD_GOOGLE_KEY_FILE must be a full path or start with ~/.');
  let text, json, key;
  try { text = readFileSync(file, 'utf8'); } catch (e) { throw bad(`The key file ${path} could not be read (${e.code ?? 'error'}).`); }
  // The parser's own message quotes the file, so it is dropped.
  try { json = JSON.parse(text); } catch { throw bad(`The key file ${path} is not JSON.`); }
  if (json?.type !== 'service_account') throw bad(`The file ${path} is not a service account key (its "type" is not "service_account").`);
  if (!/^[a-z0-9][a-z0-9.:-]*[a-z0-9]$/.test(json.project_id) || !json.client_email || !json.private_key) throw bad(`The key file ${path} lacks project_id, client_email or private_key.`);
  try { key = createPrivateKey(json.private_key); } catch { throw bad(`The private key in ${path} could not be read.`); }
  if (key.asymmetricKeyType !== 'rsa') throw bad(`The private key in ${path} is not an RSA key.`);
  return { project: json.project_id, email: json.client_email, keyId: json.private_key_id, key, pem: json.private_key };
}

// The catalog gives one price per unit of use. Anything that is not exactly one SKU in USD with the expected unit is unknown.
// https://docs.cloud.google.com/billing/v1/how-tos/catalog-api
function unitPrice(skus, region, description, unit, { tiers = false } = {}) {
  const hits = skus.filter((s) => description.test(s.description) && s.category?.usageType === 'OnDemand' && (s.serviceRegions?.includes(region) || s.serviceRegions?.includes('global')));
  if (hits.length !== 1) return null;
  const x = hits[0].pricingInfo?.at(-1)?.pricingExpression;
  // The address has a free tier below its list price. The highest rate is never less than what is charged.
  if (x?.usageUnit !== unit || !x.tieredRates?.length || (!tiers && x.tieredRates.length !== 1)) return null;
  const rates = x.tieredRates.map((t) => (t.unitPrice?.currencyCode === 'USD' ? Number(t.unitPrice.units ?? 0) + Number(t.unitPrice.nanos ?? 0) / 1e9 : NaN));
  const price = Math.max(...rates);
  return price > 0 ? price : null;
}

export function createDriver(env = {}, { fetchFn = fetch, now = Date.now, sleep = nap, signal } = {}) {
  const zones = [...new Set(String(env.CLOUDY_CLOUD_GOOGLE_ZONES || 'us-central1-a').split(',').map((z) => z.trim()).filter(Boolean))];
  const secrets = [];
  let account, cached;
  const settings = () => {
    if (!account) {
      account = readKey(String(env.CLOUDY_CLOUD_GOOGLE_KEY_FILE ?? '').trim());
      secrets.push(account.pem);
    }
    return account;
  };

  async function newToken() {
    const { email, keyId, key } = settings();
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const at = Math.floor(now() / 1000);
    const head = `${b64({ alg: 'RS256', typ: 'JWT', kid: keyId })}.${b64({ iss: email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: TOKEN_URL, iat: at, exp: at + 3600 })}`;
    const assertion = `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
    secrets.push(assertion);
    let res, json;
    try {
      const limit = AbortSignal.timeout(30_000);
      res = await fetchFn(TOKEN_URL, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      });
      json = await res.json();
    } catch {
      if (!res) throw fail('transient', 'The connection to the Google sign-in failed. Next step: run the command again.');
    }
    if (!res.ok || !json?.access_token) {
      const wrong = res.status >= 400 && res.status < 500 && res.status !== 429;
      const why = /^[\w ]{1,40}$/.test(json?.error) ? `: ${json.error}` : '';
      throw fail(wrong ? 'no_key' : 'transient', `Google did not give a token (HTTP ${res.status}${why}). ${wrong ? `The key may be deleted or disabled, or the clock of this computer is wrong. ${ADD}` : 'Next step: run the command again.'}`);
    }
    secrets.push(json.access_token);
    return { token: json.access_token, until: now() + (Number(json.expires_in ?? 3600) - 300) * 1000 };
  }

  async function headers() {
    if (cached && (await cached.catch(() => undefined))?.until <= now()) cached = undefined;
    cached ??= newToken().catch((e) => { cached = undefined; throw e; });
    return { authorization: `Bearer ${(await cached).token}` };
  }

  const codeOf = (status, body) => {
    const reasons = [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])].map((x) => x?.reason);
    const text = String(body?.error?.message ?? '');
    if (status === 404 && !body?.error) return 'transient';
    if (reasons.includes('rateLimitExceeded') || reasons.includes('RATE_LIMIT_EXCEEDED')) return 'rate_limited';
    if (reasons.includes('quotaExceeded') || /^Quota '.+' exceeded/.test(text)) return 'quota_exceeded';
    if (reasons.includes('BILLING_DISABLED') || reasons.includes('billingNotEnabled') || /requires billing|billing (account )?(is |has )?(not |been )?(enabled|disabled)/i.test(text)) return 'payment_required';
    return undefined;
  };
  const options = { fetchFn, sleep, signal, headers, codeOf, secrets: () => secrets };
  const compute = client({ name: 'Google Cloud', base: COMPUTE, ...options });
  const billing = client({ name: 'Google Cloud Billing', base: BILLING, ...options });

  function nextStep(e) {
    const page = (path) => `https://console.cloud.google.com/${path}?project=${account?.project}`;
    if (/has not been used|it is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(e.message)) return `enable the Compute Engine API at ${page('apis/library/compute.googleapis.com')}, wait a minute, then run the command again.`;
    const permission = /Required '([\w.]+)' permission/.exec(e.message)?.[1];
    return {
      forbidden: `${permission ? `add the permission ${permission}` : 'give the roles Compute Instance Admin (v1) and Compute Security Admin'} to the service account at ${page('iam-admin/iam')}`,
      payment_required: `link an active billing account at ${page('billing/linkedaccount')}`,
      quota_exceeded: `ask for a higher limit (CPUS_ALL_REGIONS, N2_CPUS) at ${page('iam-admin/quotas')}, or rent a smaller type: ${TYPES_CMD}`,
      out_of_stock: `set CLOUDY_CLOUD_GOOGLE_ZONES to another zone, or try again later: ${TYPES_CMD}`,
      rate_limited: 'run the command again.',
      transient: 'run the command again.',
    }[e.code];
  }

  async function api(method, path, body) {
    const { project } = settings();
    try {
      return await compute(method, `/compute/v1/projects/${project}${path}`, body);
    } catch (e) {
      const next = e.message.includes('Next step:') ? undefined : nextStep(e);
      if (next) e.message += ` Next step: ${next}`;
      throw e;
    }
  }
  // undefined only when Google says that it does not exist.
  async function maybe(path) {
    let r;
    try { r = await api('GET', path); } catch (e) { if (e.code === 'not_found') return undefined; throw e; }
    if (!r) throw fail('transient', 'Google Cloud sent an empty answer. Next step: run the command again.');
    return r;
  }
  const remove = (path) => api('DELETE', path).catch((e) => { if (e.code !== 'not_found') throw e; });

  async function pages(path, query, each) {
    let pageToken;
    do {
      const q = new URLSearchParams({ maxResults: 500, ...query, ...(pageToken && { pageToken }) });
      const r = await api('GET', `${path}?${q}`);
      if (!r?.kind) throw fail('transient', 'Google Cloud sent a list in an unknown form.');
      each(r);
      pageToken = r.nextPageToken;
    } while (pageToken);
  }

  // Google's own number of the server tells it from a later one with the same name.
  const idOf = (zone, name, uid = '') => `${zone}/${name}/${uid}`;
  function parseId(id) {
    const [zone, marker, uid = '', more] = String(id).split('/');
    if (!ZONE.test(zone) || !MARKER.test(marker) || !/^\d*$/.test(uid) || more !== undefined) throw fail('bad_request', `Not a Google Cloud server id: ${id}.`);
    return { zone, marker, uid, server: `/zones/${zone}/instances/${marker}` };
  }

  // https://docs.cloud.google.com/compute/docs/instances/instance-life-cycle
  const STATES = { RUNNING: 'running', PROVISIONING: 'pending', STAGING: 'pending', PENDING: 'pending', REPAIRING: 'pending', STOPPING: 'releasing' };
  const toServer = (s, zone) => ({
    id: idOf(zone, s.name, s.id), marker: s.labels?.[LABEL], type: String(s.machineType).split('/').pop(), region: zone,
    address: s.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP, state: STATES[s.status] ?? 'failed', createdAt: s.creationTimestamp,
  });

  // An accepted order whose server does not show yet would look gone, and then appear and bill.
  async function ordering(zone, marker) {
    let found;
    await pages(`/zones/${zone}/operations`, {}, (r) => {
      found ??= (r.items ?? []).find((o) => o.operationType === 'insert' && o.status !== 'DONE' && o.targetLink?.endsWith(`/zones/${zone}/instances/${marker}`));
    });
    return found && { id: idOf(zone, marker, found.targetId), marker, region: zone, state: 'pending' };
  }
  const same = (s, uid) => !uid || String(s.id) === uid;

  async function get(id) {
    const { zone, marker, uid, server } = parseId(id);
    const s = await maybe(server);
    if (s && same(s, uid)) return { ...toServer(s, zone), id };
    const pending = await ordering(zone, marker);
    return pending && { ...pending, id };
  }

  async function list() {
    const out = [];
    await pages('/aggregated/instances', {}, (r) => {
      const scopes = Object.entries(r.items ?? {});
      const missed = [...(r.unreachables ?? []), ...scopes.filter(([, v]) => v.warning && v.warning.code !== 'NO_RESULTS_ON_PAGE').map(([k]) => k)];
      if (missed.length) throw fail('transient', `Google Cloud could not list ${missed.slice(0, 3).join(', ')}. Next step: run the command again.`);
      for (const [scope, v] of scopes) {
        for (const s of v.instances ?? []) if (MARKER.test(s.labels?.[LABEL]) && s.name === s.labels[LABEL]) out.push(toServer(s, scope.replace('zones/', '')));
      }
    });
    return out;
  }

  async function skus() {
    const out = [];
    let pageToken;
    do {
      const r = await billing('GET', `/v1/services/${COMPUTE_SERVICE}/skus?${new URLSearchParams({ currencyCode: 'USD', pageSize: 5000, ...(pageToken && { pageToken }) })}`);
      out.push(...r.skus);
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  function priceOf(catalog, region, cores, memoryGb) {
    const core = unitPrice(catalog, region, /^N2 Instance Core running in /, 'h');
    const ram = unitPrice(catalog, region, /^N2 Instance Ram running in /, 'GiBy.h');
    const disk = unitPrice(catalog, region, /^Balanced PD Capacity( in .+)?$/, 'GiBy.mo');
    const ip = unitPrice(catalog, region, /^External IP Charge on a Standard VM$/, 'h', { tiers: true });
    const round = (n) => Math.round(n * 1e6) / 1e6;
    return {
      hourly: core === null || ram === null ? null : round(cores * core + memoryGb * ram),
      once: 0,
      extras: [
        // Google counts 730 hours to a month. https://cloud.google.com/compute/disks-image-pricing
        { name: `${DISK_GB} GB disk`, hourly: disk === null ? null : round((disk * DISK_GB) / 730) },
        { name: 'public IPv4', hourly: ip },
        { name: 'traffic out, billed per GB', hourly: null }, // https://cloud.google.com/vpc/network-pricing
      ],
    };
  }

  const zoneList = () => {
    const wrong = zones.find((z) => !ZONE.test(z));
    if (wrong || !zones.length) throw fail('bad_request', `CLOUDY_CLOUD_GOOGLE_ZONES has "${wrong ?? ''}", which is not a zone. Next step: set it to zones such as us-central1-a.`, { ordered: false });
    return zones;
  };

  async function types() {
    settings();
    const found = (await Promise.all(zoneList().flatMap((zone) => TYPES.map(async (type) => {
      const t = await maybe(`/zones/${zone}/machineTypes/${type}`);
      return t && !t.deprecated && { type, zone, cores: t.guestCpus, memoryGb: Math.floor(t.memoryMb / 1024) };
    })))).filter(Boolean);
    // Without the catalog (its API may be off) the prices are unknown, and only the user can agree to an order.
    const catalog = await skus().catch((e) => { if (e.name === 'AbortError') throw e; return []; });
    const rows = new Map();
    for (const { type, zone, cores, memoryGb } of found) {
      const key = `${type} ${regionOf(zone)}`;
      const row = rows.get(key);
      if (row) row.regions.push(zone);
      else rows.set(key, { type, regions: [zone], cores, memoryGb, diskGb: DISK_GB, price: priceOf(catalog, regionOf(zone), cores, memoryGb) });
    }
    return [...rows.values()];
  }

  // Waits for a change that Google accepted. Resolves with the finished operation, or undefined when it takes too long.
  async function done(path, op) {
    for (let n = 0; op.status !== 'DONE' && n < 60; n++) {
      await sleep(2000);
      op = await api('GET', `${path}/operations/${op.name}`);
    }
    return op.status === 'DONE' ? op : undefined;
  }

  // An operation can fail after a successful answer. https://docs.cloud.google.com/compute/docs/troubleshooting/troubleshooting-vm-creation
  function failure(op) {
    const { code = '', message = '' } = op.error.errors?.[0] ?? {};
    const kind = /RESOURCE_POOL_EXHAUSTED/.test(code) ? 'out_of_stock' : /QUOTA/.test(code) ? 'quota_exceeded' : /PERMISSION|FORBIDDEN/.test(code) ? 'forbidden' : 'bad_request';
    const e = fail(kind, `Google Cloud did not create it: ${code} ${String(message).slice(0, 300)}`.trim(), { ordered: false });
    const next = nextStep(e);
    e.message += `${/[.!]$/.test(e.message) ? '' : '.'} Next step: ${next ?? TYPES_CMD}`;
    return e;
  }

  // Our rule is named like the server and reaches only the server with that tag.
  async function dropRule(marker) {
    const rule = await maybe(`/global/firewalls/${marker}`);
    if (rule?.targetTags?.includes(marker)) await remove(`/global/firewalls/${marker}`);
  }

  async function order({ marker, type, region: zone, sshPublicKey }) {
    const refuse = (message) => fail('bad_request', message, { ordered: false });
    if (!MARKER.test(marker)) throw refuse(`Not a Cloudy Cloud marker: ${marker}.`);
    if (!zoneList().includes(zone)) throw refuse(`The zone ${zone} is not in CLOUDY_CLOUD_GOOGLE_ZONES. Next step: ${TYPES_CMD}`);
    if (!TYPES.includes(type) || !/^ssh-\S+ \S+/.test(sshPublicKey ?? '')) throw refuse(`An order needs one of ${TYPES.join(', ')} and an SSH public key. Next step: ${TYPES_CMD}`);

    // The default network usually allows SSH already, but a project can lack that rule, so each server brings its own.
    try {
      const op = await api('POST', '/global/firewalls', {
        name: marker, description: `Cloudy Cloud ${marker}`, network: 'global/networks/default', direction: 'INGRESS',
        allowed: [{ IPProtocol: 'tcp', ports: ['22'] }], sourceRanges: ['0.0.0.0/0'], targetTags: [marker],
      });
      const end = await done('/global', op);
      if (end?.error) throw failure(end);
      if (!end) throw fail('transient', 'Google Cloud is slow to make the firewall rule. Next step: run the command again.');
    } catch (e) {
      // A lost answer may have made the rule.
      await dropRule(marker).catch(() => {});
      if (e.code === 'not_found') e.message += ' This project may have no network named "default". Next step: create one at https://console.cloud.google.com/networking/networks/list';
      throw Object.assign(e, { ordered: false }); // the paid request was not sent
    }

    // https://docs.cloud.google.com/compute/docs/reference/rest/v1/instances/insert : the same requestId is carried out once.
    const h = createHash('sha256').update(marker).digest('hex');
    const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    let op;
    try {
      op = await api('POST', `/zones/${zone}/instances?requestId=${requestId}`, {
        name: marker,
        machineType: `zones/${zone}/machineTypes/${type}`,
        labels: { [LABEL]: marker },
        tags: { items: [marker] },
        disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: IMAGE, diskSizeGb: String(DISK_GB), diskType: `zones/${zone}/diskTypes/pd-balanced`, labels: { [LABEL]: marker } } }],
        networkInterfaces: [{ network: 'global/networks/default', accessConfigs: [{ type: 'ONE_TO_ONE_NAT', name: 'External NAT' }] }],
        serviceAccounts: [], // the server gets no access to Google Cloud
        advancedMachineFeatures: { enableNestedVirtualization: true },
        // https://docs.cloud.google.com/compute/docs/connect/add-ssh-keys
        metadata: { items: [{ key: 'ssh-keys', value: `${USER}:${sshPublicKey}` }, { key: 'block-project-ssh-keys', value: 'TRUE' }, { key: 'enable-oslogin', value: 'FALSE' }] },
      });
      // No `ordered` property: the server may exist.
      if (!op?.name) throw fail('transient', 'Google Cloud accepted the order but sent no operation.');
    } catch (e) {
      if (e.ordered === false) await dropRule(marker).catch(() => {});
      else e.message = `${e.message.replace(/ Next step:.*/s, '')} Next step: cloudycloud ls, before you rent again. The server may be billing.`;
      throw e;
    }

    const id = idOf(zone, marker, op.targetId);
    let end, server;
    try {
      end = await done(`/zones/${zone}`, op);
      if (!end?.error) return { id };
      server = await maybe(`/zones/${zone}/instances/${marker}`);
    } catch { return { id }; } // accepted; get() tells what became of it
    if (server) return { id };
    await dropRule(marker).catch(() => {});
    throw failure(end);
  }

  async function release(id) {
    const { marker, uid, server } = parseId(id);
    let s = await maybe(server);
    if (s && !same(s, uid)) s = undefined; // ours is gone, and this one is not ours
    if (s && s.labels?.[LABEL] !== marker) throw fail('bad_request', `The server ${marker} no longer has the label ${LABEL}=${marker}, so it was not deleted. Next step: delete it at https://console.cloud.google.com/compute/instances`);
    const errors = [];
    // The server costs most, so it goes first. The rule goes even when that fails; the next call repeats both.
    if (s && s.status !== 'STOPPING') await remove(server).catch((e) => errors.push(e));
    await dropRule(marker).catch((e) => errors.push(e));
    if (errors.length) throw errors[0];
  }

  return {
    name: 'google', currency: 'USD', minimumMinutes: 1, // per second, at least one minute: https://cloud.google.com/compute/vm-instance-pricing
    sshUser: USER,
    keyNames: ['CLOUDY_CLOUD_GOOGLE_KEY_FILE'],
    async check() {
      const { project } = settings();
      await api('GET', '/aggregated/instances?maxResults=1');
      await api('GET', '/global/firewalls?maxResults=1');
      return { account: project };
    },
    types,
    order,
    find: async (marker, zone) => (await list()).find((s) => s.marker === marker) ?? (ZONE.test(zone) ? ordering(zone, marker) : undefined),
    get,
    list,
    release,
    // The boot disk goes with the server unless someone turned that off; then it is theirs to delete.
    async leftovers({ id } = {}) {
      const { zone, marker } = parseId(id);
      const [disk, rule] = await Promise.all([maybe(`/zones/${zone}/disks/${marker}`), maybe(`/global/firewalls/${marker}`)]);
      return [
        ...(disk?.labels?.[LABEL] === marker ? [{ kind: 'disk', id, price: null }] : []),
        ...(rule?.targetTags?.includes(marker) ? [{ kind: 'firewall_rule', id: marker, price: 0 }] : []),
      ];
    },
  };
}
