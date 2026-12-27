// AWS EC2: virtual machines with nested virtualization, on demand. Only terminating an instance stops its charges.
// https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nested-virtualization.html
import { createHash, createHmac } from 'node:crypto';
import { client, fail, MARKER } from './http.mjs';

const EC2_VERSION = '2016-11-15';
const CANONICAL = '099720109477'; // Ubuntu's publisher: https://documentation.ubuntu.com/aws/aws-how-to/instances/find-ubuntu-images/
const IMAGES = 'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*';
const TAG = 'cloudycloud-marker';
const DISK_GB = 100;
const MONTH_HOURS = 672; // the shortest month, so the disk never costs more than was shown
const TYPES = ['m8i', 'm8i-flex', 'm7i', 'm7i-flex', 'c8i', 'c8i-flex', 'c7i', 'c7i-flex']
  .flatMap((family) => ['2xlarge', '4xlarge', '8xlarge'].map((size) => `${family}.${size}`));
const QUOTA = 'L-1216C47A'; // https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-instance-quotas.html
const FRESH_MS = 5 * 60_000; // EC2 is eventually consistent: a new instance can be "not found" for a while
const ADD = 'cloudycloud providers add aws';

// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html
const CODES = {
  AuthFailure: 'no_key', InvalidClientTokenId: 'no_key', SignatureDoesNotMatch: 'no_key', UnrecognizedClientException: 'no_key', InvalidSignatureException: 'no_key',
  UnauthorizedOperation: 'forbidden', AccessDenied: 'forbidden', AccessDeniedException: 'forbidden', OptInRequired: 'forbidden', PendingVerification: 'forbidden', Blocked: 'forbidden',
  RequestLimitExceeded: 'rate_limited', Throttling: 'rate_limited', ThrottlingException: 'rate_limited',
  VcpuLimitExceeded: 'quota_exceeded', InstanceLimitExceeded: 'quota_exceeded',
  InsufficientInstanceCapacity: 'out_of_stock', Unsupported: 'out_of_stock',
  'InvalidInstanceID.NotFound': 'not_found', 'InvalidGroup.NotFound': 'not_found', 'InvalidKeyPair.NotFound': 'not_found',
};

const hash = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => createHmac('sha256', key).update(s).digest();
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const query = (params) => Object.entries(params).map(([k, v]) => [rfc3986(k), rfc3986(String(v))])
  .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map((p) => p.join('=')).join('&');

/** Signature Version 4: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html */
export function sign({ method, url, body = '', headers = {}, accessKey, secretKey, region, service, time }) {
  const { host, pathname, searchParams } = new URL(url);
  const date = new Date(time).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const all = { ...headers, 'x-amz-date': date };
  const signed = Object.entries({ ...all, host }).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/ +/g, ' ')]).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([k]) => k).join(';');
  const canonical = [method, pathname, query(Object.fromEntries(searchParams)), ...signed.map(([k, v]) => `${k}:${v}`), '', names, hash(body)].join('\n');
  const scope = [date.slice(0, 8), region, service, 'aws4_request'];
  const signingKey = scope.reduce(hmac, `AWS4${secretKey}`);
  const signature = hmac(signingKey, ['AWS4-HMAC-SHA256', date, scope.join('/'), hash(canonical)].join('\n')).toString('hex');
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope.join('/')}, SignedHeaders=${names}, Signature=${signature}` };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-fA-F]+;|#\d+;|\w+;)?/g, (all, e) => {
  if (e?.startsWith('#')) return String.fromCodePoint(Number(e[1] === 'x' ? `0${e.slice(1, -1)}` : e.slice(1, -1)));
  if (e && Object.hasOwn(ENTITIES, e.slice(0, -1))) return ENTITIES[e.slice(0, -1)];
  throw new Error('bad XML entity');
});

/** The XML of the Query APIs, strictly. An element is its text, an array of its `item`s, or an object of its children. */
export function xml(raw) {
  const root = { children: [], text: '' }, open = [root];
  for (const [all, closing, opening, empty, text, stray] of raw.matchAll(/<\?[^>]*\?>|<\/([\w:.-]+)\s*>|<([\w:.-]+)(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>|([^<]+)|(<)/g)) {
    const top = open.at(-1);
    if (stray) throw new Error('bad XML');
    if (text) top.text += text;
    else if (opening && empty) top.children.push([opening, '']);
    else if (opening) open.push({ name: opening, children: [], text: '' });
    else if (closing) {
      if (top.name !== closing || (top.children.length && top.text.trim())) throw new Error('bad XML');
      open.pop();
      const kids = top.children;
      open.at(-1).children.push([closing, !kids.length ? decode(top.text) : kids.every(([k]) => k === 'item') ? kids.map(([, v]) => v) : Object.fromEntries(kids)]);
    } else if (!all.startsWith('<?')) throw new Error('bad XML');
  }
  if (open.length !== 1 || root.children.length !== 1 || root.text.trim()) throw new Error('bad XML');
  return Object.fromEntries(root.children);
}

// Errors come as <Response><Errors><Error> (EC2) or <ErrorResponse><Error> (STS).
function answer(raw) {
  const doc = xml(raw), error = doc.Response?.Errors?.Error ?? doc.ErrorResponse?.Error;
  return error ? { aws: error.Code, message: `${error.Code}: ${error.Message}` } : doc;
}

const unreadable = () => fail('transient', 'AWS sent an answer in an unknown form. Next step: run the command again');
// A list that is not there is an error, so that it never reads as "nothing".
const items = (value) => { if (value === '') return []; if (!Array.isArray(value)) throw unreadable(); return value; };
const tags = (x) => Object.fromEntries(items(x.tagSet ?? '').map((t) => [t.key, t.value]));
// `Filter.1.Name`, `Filter.1.Value.1`, ...
const filters = (wanted) => Object.fromEntries(Object.entries(wanted).flatMap(([name, values], i) =>
  [[`Filter.${i + 1}.Name`, name], ...[values].flat().map((v, j) => [`Filter.${i + 1}.Value.${j + 1}`, v])]));
const tagged = (i, resource, marker) => ({
  [`TagSpecification.${i}.ResourceType`]: resource,
  [`TagSpecification.${i}.Tag.1.Key`]: TAG, [`TagSpecification.${i}.Tag.1.Value`]: marker,
  [`TagSpecification.${i}.Tag.2.Key`]: 'Name', [`TagSpecification.${i}.Tag.2.Value`]: marker,
});
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;

export function createDriver(env = {}, { fetchFn, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, signal } = {}) {
  const key = String(env.CLOUDY_CLOUD_AWS_API_KEY ?? '').trim();
  const [, accessKey, secretKey] = key.match(/^(\w+):(\S+)$/) ?? [];
  const regions = [...new Set(String(env.CLOUDY_CLOUD_AWS_REGIONS || 'us-east-1').split(/[\s,]+/).filter(Boolean))];
  const settings = () => {
    if (!accessKey) throw fail('no_key', `CLOUDY_CLOUD_AWS_API_KEY is not set as ACCESS_KEY_ID:SECRET_ACCESS_KEY. Next step: ${ADD}`, { ordered: false });
    if (!regions.length || !regions.every((r) => REGION.test(r))) throw fail('bad_request', `CLOUDY_CLOUD_AWS_REGIONS is not a list of regions such as us-east-1,eu-west-1. Next step: ${ADD}`, { ordered: false });
  };

  const api = (service, region, host, options) => client({
    name: 'AWS', base: `https://${host}`, fetchFn, sleep, signal, secrets: () => [key, secretKey, accessKey],
    codeOf: (status, body) => (/free.?(tier|plan)/i.test(body?.message) ? 'payment_required' : CODES[body?.aws ?? body?.__type?.split('#').pop()] ?? (status === 404 ? 'transient' : undefined)),
    ...options,
    headers: ({ method, url, body }) => (settings(), sign({
      method, url, body, accessKey, secretKey, region, service, time: now(),
      headers: options.headers(body),
    })),
  });
  const form = { encode: (p) => new URLSearchParams(p).toString(), parse: answer,
    // STS answers in JSON when JSON is accepted, so XML is asked for.
    headers: (body) => ({ accept: 'text/xml', ...(body !== undefined && { 'content-type': 'application/x-www-form-urlencoded' }) }) };
  const ec2s = new Map();
  const ec2Of = (region) => ec2s.get(region) ?? ec2s.set(region, api('ec2', region, `ec2.${region}.amazonaws.com`, form)).get(region);

  // Adds what the user can do. `right` is the IAM action of the request.
  async function guided(right, region, send) {
    try { return await send(); } catch (e) {
      const run = right === 'ec2:RunInstances';
      const next = run && e.ordered === undefined ? 'cloudycloud ls, before you rent again. The server may be billing.' : {
        no_key: `${ADD}. Also check the clock of this computer, and that the region ${region} is enabled for the account.`,
        forbidden: /OptInRequired|PendingVerification|Blocked/.test(e.message)
          ? 'finish the activation of the account at https://console.aws.amazon.com/billing/, or contact AWS Support.'
          : `add ${run ? 'ec2:RunInstances and ec2:CreateTags' : right} to the IAM policy of this key at https://console.aws.amazon.com/iam/`,
        payment_required: 'upgrade the account to the paid plan at https://console.aws.amazon.com/billing/',
        quota_exceeded: `request more vCPUs for "Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances" (quota ${QUOTA}) at https://console.aws.amazon.com/servicequotas/home/services/ec2/quotas/${QUOTA}?region=${region}`,
        out_of_stock: 'rent another type or region: cloudycloud servers types aws',
        rate_limited: 'run the command again',
        transient: 'run the command again',
      }[e.code] ?? (run ? 'cloudycloud servers types aws' : undefined);
      if (next && !e.message.includes('Next step:')) e.message += ` Next step: ${next}`;
      throw e;
    }
  }

  // Reads are GET, so that they are retried. Writes are POST and sent once.
  async function ec2(region, method, action, params = {}) {
    const all = { Action: action, Version: EC2_VERSION, ...params };
    return guided(`ec2:${action}`, region, async () => {
      const doc = await (method === 'GET' ? ec2Of(region)('GET', `/?${query(all)}`) : ec2Of(region)('POST', '/', all));
      const out = doc?.[`${action}Response`];
      if (!out) throw unreadable();
      return out;
    });
  }

  async function every(region, action, field, params = {}) {
    const out = [], seen = new Set();
    let token;
    do {
      const page = await ec2(region, 'GET', action, { ...params, ...(token && { NextToken: token }) });
      out.push(...items(page[field]));
      token = page.nextToken;
      if (token && seen.has(token)) throw unreadable();
      seen.add(token);
    } while (token);
    return out;
  }

  // ---- prices ----

  // https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_pricing_GetProducts.html
  const pricing = api('pricing', 'us-east-1', 'api.pricing.us-east-1.amazonaws.com', {
    readOnly: true,
    headers: () => ({ 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSPriceListService.GetProducts' }),
  });
  async function products(ServiceCode, wanted) {
    const Filters = Object.entries(wanted).map(([Field, Value]) => ({ Type: Array.isArray(Value) ? 'ANY_OF' : 'TERM_MATCH', Field, Value: String(Value) }));
    const out = [];
    let NextToken;
    do {
      const page = await guided('pricing:GetProducts', 'us-east-1', () => pricing('POST', '/', { ServiceCode, Filters, FormatVersion: 'aws_v1', MaxResults: 100, ...(NextToken && { NextToken }) }));
      if (!Array.isArray(page?.PriceList) || (page.NextToken && page.NextToken === NextToken)) throw unreadable();
      out.push(...page.PriceList.map((p) => (typeof p === 'string' ? JSON.parse(p) : p)));
      NextToken = page.NextToken;
    } while (NextToken);
    return out;
  }
  // The highest price among the matches, so the charge is never above what was shown. null: none found.
  function usd(found, unit) {
    const all = found.flatMap((p) => Object.values(p.terms?.OnDemand ?? {}).flatMap((t) => Object.values(t.priceDimensions ?? {})))
      .filter((d) => d.unit === unit).map((d) => Number(d.pricePerUnit?.USD)).filter((n) => n > 0);
    return all.length ? Math.max(...all) : null;
  }
  // A key without the right to read prices gives unknown prices. Every other failure is one.
  const priced = (ServiceCode, wanted) => products(ServiceCode, wanted).catch((e) => { if (e.code === 'forbidden') return []; throw e; });

  async function typesIn(region) {
    const found = await every(region, 'DescribeInstanceTypes', 'instanceTypeSet', {
      MaxResults: 100, ...filters({ 'instance-type': TYPES, 'processor-info.supported-features': 'nested-virtualization' }),
    });
    if (!found.length) return [];
    const [compute, disk, ip] = await Promise.all([
      priced('AmazonEC2', { regionCode: region, instanceType: found.map((t) => t.instanceType), operatingSystem: 'Linux', tenancy: 'Shared', preInstalledSw: 'NA', capacitystatus: 'Used' }),
      priced('AmazonEC2', { regionCode: region, productFamily: 'Storage', volumeApiName: 'gp3' }),
      priced('AmazonVPC', { regionCode: region, group: 'VPCPublicIPv4Address' }),
    ]);
    const gbMonth = usd(disk, 'GB-Mo');
    const extras = [
      { name: 'Public IPv4', hourly: usd(ip.filter((p) => p.product?.attributes?.usagetype?.endsWith('PublicIPv4:InUseAddress')), 'Hrs') },
      { name: `${DISK_GB} GB disk`, hourly: gbMonth === null ? null : (gbMonth * DISK_GB) / MONTH_HOURS },
      { name: 'traffic out, per GB', hourly: null }, // a charge by use without a limit: https://aws.amazon.com/ec2/pricing/on-demand/
    ];
    return found.map((t) => ({
      type: t.instanceType,
      regions: [region],
      cores: Number(t.vCpuInfo?.defaultCores),
      memoryGb: Math.floor(Number(t.memoryInfo?.sizeInMiB) / 1024),
      diskGb: DISK_GB,
      price: { hourly: usd(compute.filter((p) => p.product?.attributes?.instanceType === t.instanceType), 'Hrs'), once: 0, extras },
    })).filter((t) => TYPES.includes(t.type) && t.cores >= 4 && t.memoryGb >= 16);
  }

  // ---- servers ----

  // The id holds the region and the marker, so that release() can clean up when the instance is gone.
  function parseId(id) {
    const [region, instance, marker, at, more] = String(id).split('/');
    if (!REGION.test(region) || !/^i-[0-9a-f]+$/.test(instance ?? '') || !MARKER.test(marker) || !/^\d+$/.test(at ?? '') || more !== undefined) {
      throw fail('bad_request', 'This is not the id of an AWS server, so AWS was not asked. A server may still bill. Next step: cloudycloud ls');
    }
    return { region, instance, marker, at: at * 1000 };
  }
  const idOf = (region, i, marker, at = Date.parse(i.launchTime)) => `${region}/${i.instanceId}/${marker}/${Math.floor((at || 0) / 1000)}`;
  const instancesIn = async (region, params) => (await every(region, 'DescribeInstances', 'reservationSet', params)).flatMap((r) => items(r.instancesSet));

  function server(region, i, id) {
    // "Launch more like this" copies the tags. The token of the order is only on the server that we ordered.
    const tag = tags(i)[TAG], marker = MARKER.test(tag) && i.clientToken === tag ? tag : '';
    const s = i.instanceState?.name, address = i.ipAddress || undefined;
    // The public address comes with the launch, so a running instance without one never gets it.
    const state = s === 'shutting-down' ? 'releasing' : s === 'pending' ? 'pending' : s === 'running' && address ? 'running' : 'failed';
    return { id: id ?? idOf(region, i, marker), marker, type: i.instanceType, region, address, state, createdAt: i.launchTime };
  }

  // The instance of an id, or undefined when AWS says that it does not exist. A terminated one is listed for about an hour.
  async function lookUp({ region, instance, at }) {
    let found;
    try { found = await instancesIn(region, { 'InstanceId.1': instance }); } catch (e) {
      if (e.code !== 'not_found') throw e;
      if (now() - at < FRESH_MS) throw fail('transient', 'AWS does not show this new server yet. Next step: run the command again in a few minutes');
      return undefined;
    }
    const i = found.find((x) => x.instanceId === instance);
    if (!i?.instanceState?.name) throw unreadable();
    return i.instanceState.name === 'terminated' ? undefined : i;
  }

  async function get(id) {
    const at = parseId(id), i = await lookUp(at);
    return i && server(at.region, i, id);
  }

  async function list(where = regions) {
    settings();
    const all = await Promise.all(where.map(async (region) => (await instancesIn(region, { MaxResults: 100, ...filters({ 'tag-key': TAG }) }))
      .filter((i) => i.instanceState?.name !== 'terminated').map((i) => server(region, i))));
    return all.flat().filter((s) => s.marker);
  }

  // The SSH key and the firewall group of an order. Both have the marker as name and as tag.
  const keyPairs = async (region, marker) => (await every(region, 'DescribeKeyPairs', 'keySet', filters({ 'key-name': marker })))
    .filter((k) => k.keyName === marker && tags(k)[TAG] === marker);
  const groups = async (region, marker) => (await every(region, 'DescribeSecurityGroups', 'securityGroupInfo', filters({ 'group-name': marker })))
    .filter((g) => g.groupName === marker && tags(g)[TAG] === marker);
  const gone = (e) => { if (e.code !== 'not_found') throw e; };

  async function dropHelpers(region, marker) {
    const errors = [];
    const step = (work) => work().catch((e) => { errors.push(e); });
    await step(async () => { for (const k of await keyPairs(region, marker)) await ec2(region, 'POST', 'DeleteKeyPair', { KeyPairId: k.keyPairId }).catch(gone); });
    await step(async () => {
      for (const g of await groups(region, marker)) {
        // While the instance shuts down, its group is in use. leftovers() keeps reporting it until a later call removes it.
        await ec2(region, 'POST', 'DeleteSecurityGroup', { GroupId: g.groupId }).catch((e) => { if (!e.message.includes('DependencyViolation')) gone(e); });
      }
    });
    if (errors.length) throw errors[0];
  }

  async function prepare(region, marker, sshPublicKey) {
    const [vpc] = await every(region, 'DescribeVpcs', 'vpcSet', filters({ 'is-default': 'true' }));
    if (!vpc?.vpcId) throw fail('bad_request', `The AWS account has no default VPC in ${region}. Next step: create it at https://console.aws.amazon.com/vpcconsole/home?region=${region} with Your VPCs, Actions, Create default VPC`);
    // The server gets its public address from the subnet that AWS picks among these.
    const subnets = await every(region, 'DescribeSubnets', 'subnetSet', { MaxResults: 100, ...filters({ 'vpc-id': vpc.vpcId, 'default-for-az': 'true' }) });
    if (!subnets.length || !subnets.every((s) => s.mapPublicIpOnLaunch === 'true')) {
      throw fail('bad_request', `A new server in ${region} would get no public address, so nothing was ordered. Next step: at https://console.aws.amazon.com/vpcconsole/home?region=${region}#subnets: turn on "Enable auto-assign public IPv4 address" for each default subnet, with Actions, Edit subnet settings`);
    }
    const image = (await every(region, 'DescribeImages', 'imagesSet', { 'Owner.1': CANONICAL, ...filters({ name: IMAGES, architecture: 'x86_64', state: 'available' }) }))
      .filter((i) => i.imageOwnerId === CANONICAL && i.imageId && i.rootDeviceName)
      .sort((a, b) => String(b.creationDate).localeCompare(String(a.creationDate)))[0];
    if (!image) throw fail('bad_request', `AWS lists no Ubuntu 24.04 image in ${region}. Next step: cloudycloud servers types aws`);
    const { groupId } = await ec2(region, 'POST', 'CreateSecurityGroup', { GroupName: marker, GroupDescription: 'Cloudy Cloud: SSH only', VpcId: vpc.vpcId, ...tagged(1, 'security-group', marker) });
    if (!groupId) throw unreadable();
    for (let n = 0; ; n++) {
      try {
        await ec2(region, 'POST', 'AuthorizeSecurityGroupIngress', { GroupId: groupId, 'IpPermissions.1.IpProtocol': 'tcp', 'IpPermissions.1.FromPort': 22, 'IpPermissions.1.ToPort': 22, 'IpPermissions.1.IpRanges.1.CidrIp': '0.0.0.0/0' });
        break;
      } catch (e) {
        if (e.code !== 'not_found' || n === 5) throw e; // a new group is not known everywhere at once
        await sleep(1000 * (n + 1));
      }
    }
    await ec2(region, 'POST', 'ImportKeyPair', { KeyName: marker, PublicKeyMaterial: Buffer.from(sshPublicKey).toString('base64'), ...tagged(1, 'key-pair', marker) });
    return { image, groupId };
  }

  // https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RunInstances.html
  async function order({ marker, type, region, sshPublicKey }) {
    const refuse = (message) => fail('bad_request', message, { ordered: false });
    if (!MARKER.test(marker)) throw refuse('This is not a Cloudy Cloud marker, so nothing was sent.');
    settings();
    if (!regions.includes(region) || !TYPES.includes(type)) throw refuse('This type or region is not offered, so nothing was sent. Next step: cloudycloud servers types aws');

    let ready;
    try { ready = await prepare(region, marker, sshPublicKey); } catch (e) {
      await dropHelpers(region, marker).catch(() => {}); // an object may be saved although the answer was lost
      throw Object.assign(e, { ordered: false }); // the paid request was not sent
    }

    try {
      const out = await ec2(region, 'POST', 'RunInstances', {
        ImageId: ready.image.imageId, InstanceType: type, MinCount: 1, MaxCount: 1, KeyName: marker, 'SecurityGroupId.1': ready.groupId,
        ClientToken: marker,
        'CpuOptions.NestedVirtualization': 'enabled',
        InstanceInitiatedShutdownBehavior: 'terminate',
        'MetadataOptions.HttpTokens': 'required', 'MetadataOptions.HttpPutResponseHopLimit': 1,
        'BlockDeviceMapping.1.DeviceName': ready.image.rootDeviceName,
        'BlockDeviceMapping.1.Ebs.VolumeSize': DISK_GB, 'BlockDeviceMapping.1.Ebs.VolumeType': 'gp3', 'BlockDeviceMapping.1.Ebs.DeleteOnTermination': 'true',
        ...tagged(1, 'instance', marker), ...tagged(2, 'volume', marker), ...tagged(3, 'network-interface', marker),
      });
      const [i] = items(out.instancesSet);
      // No `ordered` property: the server may exist.
      if (!i?.instanceId) throw fail('transient', 'AWS accepted the order but sent no server id. Next step: cloudycloud ls, before you rent again. The server may be billing.');
      return { id: idOf(region, i, marker, Date.parse(i.launchTime) || now()) };
    } catch (e) {
      // AWS starts nothing when it lacks capacity, although it can answer that with a server error.
      if (/^AWS answered HTTP \d+: InsufficientInstanceCapacity:/.test(e.message)) Object.assign(e, { ordered: false, message: e.message.replace(/Next step:.*/, 'Next step: rent another type or region: cloudycloud servers types aws') });
      // Only a certain refusal frees the group and the key.
      if (e.ordered === false) await dropHelpers(region, marker).catch(() => {});
      throw e;
    }
  }

  // The instance first, because it bills. Its disk and network card are deleted with it.
  async function release(id) {
    const at = parseId(id), { region, instance, marker } = at;
    let failure;
    try {
      const i = await lookUp(at);
      if (i && server(region, i).marker !== marker) {
        throw fail('bad_request', `AWS instance ${instance} is not the one of this order, so it was not terminated. Next step: check it at https://console.aws.amazon.com/ec2/home?region=${region}`);
      }
      if (i && i.instanceState.name !== 'shutting-down') await ec2(region, 'POST', 'TerminateInstances', { 'InstanceId.1': instance }).catch(gone);
    } catch (e) {
      failure = e;
      e.message = e.message.replace(/( Next step:.*)?$/, ' The server may still bill.$1');
    }
    await dropHelpers(region, marker).catch((e) => { failure ??= e; });
    if (failure) throw failure;
  }

  async function leftovers({ id, marker }) {
    // An empty filter would report what belongs to others.
    if (!MARKER.test(marker)) throw fail('bad_request', 'This is not a Cloudy Cloud marker.');
    const { region } = parseId(id), mine = { MaxResults: 100, ...filters({ [`tag:${TAG}`]: marker }) }; // AWS refuses a large account without MaxResults
    const rows = (kind, list, field) => list.map((x) => ({ kind, id: x[field], price: null }));
    return [
      ...rows('key_pair', await keyPairs(region, marker), 'keyPairId'),
      ...rows('security_group', await groups(region, marker), 'groupId'),
      // Deleted by AWS with the instance. One that stays was detached by someone, so it is only reported.
      ...rows('volume', await every(region, 'DescribeVolumes', 'volumeSet', mine), 'volumeId'),
      ...rows('network_interface', await every(region, 'DescribeNetworkInterfaces', 'networkInterfaceSet', mine), 'networkInterfaceId'),
    ];
  }

  return {
    name: 'aws', currency: 'USD',
    minimumMinutes: 1, // billed by the second, at least 60 seconds: https://aws.amazon.com/ec2/pricing/on-demand/
    sshUser: 'ubuntu', keyNames: ['CLOUDY_CLOUD_AWS_API_KEY'],
    async check() {
      settings();
      // https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html
      const sts = api('sts', regions[0], `sts.${regions[0]}.amazonaws.com`, form);
      const doc = await guided('sts:GetCallerIdentity', regions[0], () => sts('GET', `/?${query({ Action: 'GetCallerIdentity', Version: '2011-06-15' })}`));
      const account = doc?.GetCallerIdentityResponse?.GetCallerIdentityResult?.Account;
      if (!/^\d{12}$/.test(account ?? '')) throw unreadable();
      for (const region of regions) await ec2(region, 'GET', 'DescribeInstances', { MaxResults: 5 });
      return { account };
    },
    async types() {
      settings();
      return (await Promise.all(regions.map(typesIn))).flat();
    },
    order,
    // The region of the order is read too: CLOUDY_CLOUD_AWS_REGIONS may have changed since.
    find: async (marker, region) => (await list([...new Set([...regions, ...(REGION.test(region) ? [region] : [])])])).find((s) => s.marker === marker),
    get,
    list,
    release,
    leftovers,
  };
}
