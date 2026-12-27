import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driverSuite } from './driver-contract.mjs';
import { createDriver, sign, xml } from '../src/servers/aws.mjs';

const ACCESS = 'AKIAFAKEFAKEFAKE0000';
const SECRET = 'fake/secret+key/0000000000000000000000';
const KEY = `${ACCESS}:${SECRET}`;
const NOW = Date.parse('2026-12-27T12:00:00Z');
const marker = (n = 1) => `cc-0a1b2c3d-${n.toString(16).padStart(8, '0')}`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const el = (v) => (Array.isArray(v) ? v.map((x) => `<item>${el(x)}</item>`).join('')
  : v && typeof v === 'object' ? Object.entries(v).map(([k, x]) => (x === undefined ? '' : `<${k}>${el(x)}</${k}>`)).join('') : esc(v));

// Answers have the shapes of the EC2, STS and Price List API references.
function fakeAws({ regions = 'us-east-1' } = {}) {
  const instances = new Map(), keys = new Map(), groups = new Map(), volumes = new Map(), nics = new Map();
  const failing = {}, sent = [];
  let n = 0, orders = 0;
  const hex = () => (++n).toString(16).padStart(8, '0');
  const send = (status, text) => new Response(text, { status });
  const ok = (action, body) => send(200, `<?xml version="1.0" encoding="UTF-8"?>\n<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">\n  <requestId>r</requestId>\n  ${el(body)}\n</${action}Response>`);
  const error = (status, code, message = 'nope') => send(status, `<Response><Errors><Error><Code>${code}</Code><Message>${esc(message)}</Message></Error></Errors><RequestID>r</RequestID></Response>`);
  const tagSet = (marker) => (marker ? [{ key: 'cloudycloud-marker', value: marker }] : []);
  const add = (marker, extra) => {
    const id = `i-${hex()}`;
    instances.set(id, { instanceId: id, region: 'us-east-1', instanceType: 'm8i.2xlarge', state: 'pending', launchTime: '2026-12-27T12:00:00.000Z', tag: marker, token: marker, ...extra });
    return id;
  };
  const addKey = (name, tag = name, region = 'us-east-1') => { const id = `key-${hex()}`; keys.set(id, { keyPairId: id, keyName: name, tag, region }); return id; };
  const addGroup = (name, tag = name, region = 'us-east-1') => { const id = `sg-${hex()}`; groups.set(id, { groupId: id, groupName: name, tag, region }); return id; };
  // `when` is one of the contract's names, or an action of the API.
  const answer = (when, work) => {
    const how = failing[when];
    if (!how) return work();
    if (how.after) work();
    if (how.network) throw new TypeError('fetch failed');
    return how.code ? error(how.status ?? 400, how.code, how.message) : send(how.status, how.text ?? JSON.stringify(how.body));
  };
  const filtersOf = (p) => Object.fromEntries([...p].filter(([k]) => /^Filter\.\d+\.Name$/.test(k))
    .map(([k, name]) => [name, [...p].filter(([x]) => x.startsWith(k.replace('Name', 'Value.'))).map(([, v]) => v)]));

  const price = (attributes, unit, USD) => JSON.stringify({ product: { attributes }, terms: { OnDemand: { a: { priceDimensions: { b: { unit, pricePerUnit: { USD } } } } } } });
  const fakePrices = { 'm8i.2xlarge': '0.4233600000', 'c8i.2xlarge': '0.3748400000' };
  const offered = [['m8i.2xlarge', 4, 32768], ['c8i.2xlarge', 4, 16384]];

  function pricingApi(body, init) {
    assert.equal(init.headers['x-amz-target'], 'AWSPriceListService.GetProducts');
    assert.equal(init.headers['content-type'], 'application/x-amz-json-1.1');
    const { ServiceCode, Filters, NextToken } = JSON.parse(body);
    const f = Object.fromEntries(Filters.map((x) => [x.Field, x.Value]));
    let all;
    if (ServiceCode === 'AmazonVPC') all = ['InUseAddress', 'IdleAddress'].map((u, i) => price({ usagetype: `USE1-PublicIPv4:${u}` }, 'Hrs', i ? '0.9' : '0.0050000000'));
    else if (f.volumeApiName === 'gp3') all = [price({}, 'GB-Mo', '0.0800000000')];
    else all = f.instanceType.split(',').filter((t) => fakePrices[t]).map((t) => price({ instanceType: t }, 'Hrs', fakePrices[t]));
    const at = Number(NextToken ?? 0);
    return send(200, JSON.stringify({ PriceList: all.slice(at, at + 1), ...(at + 1 < all.length && { NextToken: String(at + 1) }) }));
  }

  async function fetchFn(address, init) {
    const url = new URL(address), method = init.method;
    assert.match(init.headers.authorization ?? '', new RegExp(`^AWS4-HMAC-SHA256 Credential=${ACCESS}/20261227/[a-z0-9-]+/(ec2|sts|pricing)/aws4_request`));
    if (url.host === 'api.pricing.us-east-1.amazonaws.com') return answer('GetProducts', () => pricingApi(init.body, init));
    assert.equal(init.headers.accept, 'text/xml');
    const p = method === 'GET' ? url.searchParams : new URLSearchParams(init.body);
    const action = p.get('Action'), region = url.host.split('.')[1], f = filtersOf(p);
    sent.push({ action, method, region, p: Object.fromEntries(p) });
    if (action === 'GetCallerIdentity') return answer(action, () => ok(action, { GetCallerIdentityResult: { Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/cloudy' } }));
    const here = (map) => [...map.values()].filter((x) => x.region === region);
    const byTag = (x) => !f['tag:cloudycloud-marker'] || f['tag:cloudycloud-marker'].includes(x.tag);
    const instanceXml = (i) => ({
      instanceId: i.instanceId, instanceState: { code: 0, name: i.state }, instanceType: i.instanceType, launchTime: i.launchTime,
      clientToken: i.token, ipAddress: i.ip, tagSet: tagSet(i.tag),
    });
    const page = (all) => {
      const at = Number(p.get('NextToken') ?? 0), to = at + 50;
      const work = () => ok(action, { reservationSet: all.slice(at, to).map((i) => ({ reservationId: 'r', instancesSet: [instanceXml(i)] })), ...(to < all.length && { nextToken: String(to) }) });
      return to >= all.length ? answer('lastPage', () => answer('list', work)) : answer('list', work);
    };
    switch (action) {
      case 'DescribeInstances': {
        const id = p.get('InstanceId.1');
        if (id) return answer('get', () => (here(instances).some((i) => i.instanceId === id) ? ok(action, { reservationSet: [{ instancesSet: [instanceXml(instances.get(id))] }] }) : error(400, 'InvalidInstanceID.NotFound')));
        return page(here(instances).filter((i) => !f['tag-key'] || i.tag));
      }
      case 'DescribeInstanceTypes':
        return answer(action, () => ok(action, { instanceTypeSet: offered.map(([instanceType, defaultCores, sizeInMiB]) => ({ instanceType, vCpuInfo: { defaultVCpus: 8, defaultCores }, memoryInfo: { sizeInMiB } })) }));
      case 'DescribeVpcs': return answer(action, () => ok(action, { vpcSet: [{ vpcId: 'vpc-1', isDefault: 'true' }] }));
      case 'DescribeSubnets': return answer(action, () => ok(action, { subnetSet: ['a', 'b'].map((z) => ({ subnetId: `subnet-${z}`, mapPublicIpOnLaunch: 'true' })) }));
      case 'DescribeImages':
        return answer(action, () => ok(action, { imagesSet: ['20261001', '20261201'].map((d) => ({ imageId: `ami-${d}`, imageOwnerId: '099720109477', rootDeviceName: '/dev/sda1', creationDate: `${d}` })) }));
      case 'CreateSecurityGroup': return answer(action, () => ok(action, { return: 'true', groupId: addGroup(p.get('GroupName'), p.get('TagSpecification.1.Tag.1.Value'), region) }));
      case 'AuthorizeSecurityGroupIngress': return answer(action, () => ok(action, { return: 'true' }));
      case 'ImportKeyPair': return answer(action, () => ok(action, { keyPairId: addKey(p.get('KeyName'), p.get('TagSpecification.1.Tag.1.Value'), region) }));
      case 'DescribeKeyPairs': return answer(action, () => ok(action, { keySet: here(keys).filter((k) => f['key-name'].includes(k.keyName)).map((k) => ({ keyPairId: k.keyPairId, keyName: k.keyName, tagSet: tagSet(k.tag) })) }));
      case 'DescribeSecurityGroups': return answer(action, () => ok(action, { securityGroupInfo: here(groups).filter((g) => f['group-name'].includes(g.groupName)).map((g) => ({ groupId: g.groupId, groupName: g.groupName, tagSet: tagSet(g.tag) })) }));
      case 'DescribeVolumes': return answer(action, () => ok(action, { volumeSet: here(volumes).filter(byTag).map((v) => ({ volumeId: v.id })) }));
      case 'DescribeNetworkInterfaces': return answer(action, () => ok(action, { networkInterfaceSet: here(nics).filter(byTag).map((v) => ({ networkInterfaceId: v.id })) }));
      case 'DeleteKeyPair': return answer(action, () => { keys.delete(p.get('KeyPairId')); return ok(action, { return: 'true' }); });
      case 'DeleteSecurityGroup': return answer(action, () => {
        const g = groups.get(p.get('GroupId'));
        if (!g) return error(400, 'InvalidGroup.NotFound');
        if (here(instances).some((i) => i.group === g.groupId && i.state !== 'terminated')) return error(400, 'DependencyViolation', 'resource has a dependent object');
        groups.delete(g.groupId);
        return ok(action, { return: 'true' });
      });
      case 'RunInstances': {
        orders++;
        return answer('order', () => {
          const tag = p.get('TagSpecification.1.Tag.1.Value');
          const id = add(tag, { token: p.get('ClientToken'), region, instanceType: p.get('InstanceType'), group: p.get('SecurityGroupId.1') });
          volumes.set(`vol-${id}`, { id: `vol-${id}`, tag, region, of: id });
          nics.set(`eni-${id}`, { id: `eni-${id}`, tag, region, of: id });
          return ok(action, { instancesSet: [instanceXml(instances.get(id))] });
        });
      }
      case 'TerminateInstances': return answer('release', () => {
        const i = instances.get(p.get('InstanceId.1'));
        if (!i) return error(400, 'InvalidInstanceID.NotFound');
        i.state = 'shutting-down';
        return ok(action, { instancesSet: [{ instanceId: i.instanceId, currentState: { code: 32, name: i.state } }] });
      });
      default: return error(400, 'InvalidAction', action);
    }
  }

  return {
    env: { CLOUDY_CLOUD_AWS_API_KEY: KEY, CLOUDY_CLOUD_AWS_REGIONS: regions }, secrets: [KEY, SECRET], fetchFn, sent, instances, keys, groups, volumes, nics, add, addKey, addGroup,
    orders: () => orders,
    addForeign: () => add(undefined),
    fill: (count) => Array.from({ length: count }, (_, i) => { add(marker(i + 100)); return marker(i + 100); }),
    fail: (when, how) => { failing[when] = how; },
    settle: () => {
      for (const i of instances.values()) {
        if (i.state === 'shutting-down' || i.state === 'terminated') {
          i.state = 'terminated';
          i.ip = undefined;
          volumes.delete(`vol-${i.instanceId}`);
          nics.delete(`eni-${i.instanceId}`);
        } else Object.assign(i, { state: 'running', ip: '203.0.113.7' });
      }
    },
  };
}

driverSuite('aws', createDriver, fakeAws);

const setup = (options, now = () => NOW) => {
  const fake = fakeAws(options);
  return { fake, driver: createDriver(fake.env, { fetchFn: fake.fetchFn, sleep: async () => {}, now }) };
};
const order = (driver, n = 1, region = 'us-east-1') => driver.order({ marker: marker(n), type: 'm8i.2xlarge', region, sshPublicKey: 'ssh-ed25519 AAAA' });
const thrown = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected an error'); };
const helpers = (fake) => [...fake.keys.values(), ...fake.groups.values()].map((x) => x.keyName ?? x.groupName).sort();

// From the AWS Signature Version 4 test suite (credentials AKIDEXAMPLE, us-east-1, service "service").
test('aws: signature version 4 matches the official test vectors', () => {
  const at = { accessKey: 'AKIDEXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'service', time: Date.parse('2015-08-30T12:36:00Z') };
  const get = sign({ ...at, method: 'GET', url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1' });
  assert.equal(get.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
  const post = sign({ ...at, method: 'POST', url: 'https://example.amazonaws.com/', body: 'Param1=value1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.match(post.authorization, /SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a$/);
});

test('aws: XML entities are decoded and a broken answer throws', () => {
  assert.deepEqual(xml('<?xml version="1.0"?>\n<a x="1"><b>&lt;&amp;&#65;&#x42;&gt;</b><c/><d><item>1</item></d></a>'), { a: { b: '<&AB>', c: '', d: ['1'] } });
  for (const bad of ['', '<a>', '<a></b>', '<a/><b/>', '<a>&nope;</a>', '<a>x & y</a>', '<a><b></a></b>', 'x<a/>', '<a><![CDATA[x]]></a>']) assert.throws(() => xml(bad), undefined, bad);
});

test('aws: an unexpected answer is never an empty list', async () => {
  const { driver, fake } = setup();
  for (const text of ['<DescribeInstancesResponse><requestId>r</requestId></DescribeInstancesResponse>', '<Other/>', '<html>', '']) {
    fake.fail('list', { status: 200, text });
    assert.equal((await thrown(driver.list())).code, 'transient', text);
  }
});

test('aws: types with prices and extras; unknown without the right, never 0', async () => {
  const { driver, fake } = setup();
  const [m, c] = await driver.types();
  assert.deepEqual(m, {
    type: 'm8i.2xlarge', regions: ['us-east-1'], cores: 4, memoryGb: 32, diskGb: 100,
    price: { hourly: 0.42336, once: 0, extras: [{ name: 'Public IPv4', hourly: 0.005 }, { name: '100 GB disk', hourly: 8 / 672 }, { name: 'traffic out, per GB', hourly: null }] },
  });
  assert.equal(c.price.hourly, 0.37484);
  fake.fail('GetProducts', { status: 400, body: { __type: 'AccessDeniedException', Message: 'no' } });
  const [unknown] = await driver.types();
  assert.equal(unknown.price.hourly, null);
  assert.deepEqual(unknown.price.extras.map((x) => x.hourly), [null, null, null]);
  fake.fail('GetProducts', { status: 500, body: {} });
  assert.equal((await thrown(driver.types())).code, 'transient');
});

test('aws: every region is listed, and one that fails fails the list', async () => {
  const { driver, fake } = setup({ regions: 'us-east-1,eu-west-1' });
  fake.add(marker(1));
  fake.add(marker(2), { region: 'eu-west-1' });
  assert.deepEqual((await driver.list()).map((s) => s.region).sort(), ['eu-west-1', 'us-east-1']);
  assert.deepEqual((await driver.types()).map((t) => t.regions[0]).sort(), ['eu-west-1', 'eu-west-1', 'us-east-1', 'us-east-1']);
  const down = createDriver(fake.env, { fetchFn: async (url, init) => (String(url).includes('eu-west-1') ? new Response('', { status: 500 }) : fake.fetchFn(url, init)), sleep: async () => {}, now: () => NOW });
  await thrown(down.list());
});

test('aws: check returns the account number', async () => {
  assert.deepEqual(await setup().driver.check(), { account: '123456789012' });
});

test('aws: the launch asks for nested virtualization, a safe machine and tags', async () => {
  const { driver, fake } = setup();
  await order(driver);
  const run = fake.sent.find((r) => r.action === 'RunInstances');
  assert.equal(run.method, 'POST');
  for (const [k, v] of Object.entries({
    'CpuOptions.NestedVirtualization': 'enabled', InstanceInitiatedShutdownBehavior: 'terminate', 'MetadataOptions.HttpTokens': 'required', ClientToken: marker(),
    ImageId: 'ami-20261201', 'BlockDeviceMapping.1.Ebs.DeleteOnTermination': 'true', 'BlockDeviceMapping.1.Ebs.VolumeSize': '100', 'BlockDeviceMapping.1.Ebs.VolumeType': 'gp3',
    'TagSpecification.1.ResourceType': 'instance', 'TagSpecification.2.ResourceType': 'volume', 'TagSpecification.3.ResourceType': 'network-interface', 'TagSpecification.3.Tag.1.Value': marker(),
  })) assert.equal(run.p[k], v, k);
  assert.ok(!Object.keys(run.p).some((k) => /IamInstanceProfile|UserData/.test(k)));
  const rule = fake.sent.find((r) => r.action === 'AuthorizeSecurityGroupIngress').p;
  assert.deepEqual([rule['IpPermissions.1.FromPort'], rule['IpPermissions.1.ToPort'], rule['IpPermissions.2.FromPort']], ['22', '22', undefined]);
});

test('aws: refusals say what to do and leave no group or key', async () => {
  for (const [how, code, next] of [
    [{ code: 'VcpuLimitExceeded' }, 'quota_exceeded', /L-1216C47A.*servicequotas.*region=us-east-1/],
    [{ code: 'InsufficientInstanceCapacity', status: 500 }, 'out_of_stock', /servers types aws/],
    [{ code: 'UnauthorizedOperation', status: 403 }, 'forbidden', /ec2:RunInstances/],
    [{ code: 'OptInRequired' }, 'forbidden', /activation/],
    [{ code: 'PendingVerification' }, 'forbidden', /activation/],
    [{ code: 'InvalidParameterCombination', message: 'The instance type is not eligible for Free Tier.' }, 'payment_required', /paid plan/],
  ]) {
    const { driver, fake } = setup();
    fake.fail('order', how);
    const e = await thrown(order(driver));
    assert.deepEqual([e.code, e.ordered], [code, false], how.code);
    assert.match(e.message, next);
    assert.deepEqual(helpers(fake), [], how.code);
  }
});

test('aws: an unknown order result keeps the group and key and never advises to run it again', async () => {
  for (const how of [{ network: true, after: true }, { status: 503, text: '' }, { status: 200, text: '<RunInstancesResponse><instancesSet/></RunInstancesResponse>' }]) {
    const { driver, fake } = setup();
    fake.fail('order', how);
    const e = await thrown(order(driver));
    assert.equal(e.ordered, undefined);
    assert.match(e.message, /Next step: cloudycloud ls, before you rent again/);
    assert.equal(helpers(fake).length, 2);
  }
});

test('aws: a failure before the launch orders nothing and removes what was made', async () => {
  for (const action of ['CreateSecurityGroup', 'AuthorizeSecurityGroupIngress', 'ImportKeyPair']) {
    const { driver, fake } = setup();
    fake.fail(action, { network: true, after: true });
    assert.equal((await thrown(order(driver))).ordered, false);
    assert.equal(fake.orders(), 0);
    assert.deepEqual(helpers(fake), [], action);
  }
});

test('aws: no default VPC says what to do', async () => {
  const { driver, fake } = setup();
  fake.fail('DescribeVpcs', { status: 200, text: '<DescribeVpcsResponse><vpcSet/></DescribeVpcsResponse>' });
  const e = await thrown(order(driver));
  assert.equal(e.ordered, false);
  assert.match(e.message, /no default VPC in us-east-1\. Next step: .*Create default VPC/);
});

test('aws: the group goes after the instance, and release leaves foreign resources alone', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  fake.settle();
  fake.addKey(marker(2));
  fake.addGroup(marker(2));
  fake.addKey('laptop', '');
  await driver.release(id);
  assert.deepEqual((await driver.leftovers({ id, marker: marker() })).map((x) => x.kind), ['security_group', 'volume', 'network_interface']);
  fake.settle();
  await driver.release(id);
  assert.deepEqual(await driver.leftovers({ id, marker: marker() }), []);
  assert.deepEqual(helpers(fake), [marker(2), marker(2), 'laptop'].sort());
});

test('aws: an instance, key or group without the tag of the order is not deleted', async () => {
  const { driver, fake } = setup();
  const foreign = fake.addForeign();
  fake.addKey(marker(1), ''); // same name, not tagged by us
  const e = await thrown(driver.release(`us-east-1/${foreign}/${marker(1)}/0`));
  assert.equal(e.code, 'bad_request');
  assert.ok(!fake.sent.some((r) => r.method === 'POST'));
  await driver.release(`us-east-1/i-0/${marker(1)}/0`);
  assert.equal(fake.keys.size, 1);
});

test('aws: a copy with the same tag is not taken for the server of the order', async () => {
  const { driver, fake } = setup();
  const copy = fake.add(marker(1), { token: 'someone-else' });
  const { id } = await order(driver);
  assert.equal((await driver.find(marker(1))).id, id);
  await thrown(driver.release(`us-east-1/${copy}/${marker(1)}/0`));
  assert.equal(fake.instances.get(copy).state, 'pending');
});

test('aws: an order is found in its region after the setting changed', async () => {
  const { driver, fake } = setup();
  fake.add(marker(1), { region: 'eu-west-1' });
  assert.equal(await driver.find(marker(1)), undefined);
  assert.equal((await driver.find(marker(1), 'eu-west-1')).region, 'eu-west-1');
});

test('aws: subnets that give no public address are refused before the order', async () => {
  const { driver, fake } = setup();
  fake.fail('DescribeSubnets', { status: 200, text: '<DescribeSubnetsResponse><subnetSet><item><subnetId>s</subnetId><mapPublicIpOnLaunch>false</mapPublicIpOnLaunch></item></subnetSet></DescribeSubnetsResponse>' });
  const e = await thrown(order(driver));
  assert.equal(e.ordered, false);
  assert.match(e.message, /no public address.*Next step: /);
  assert.equal(fake.orders(), 0);
});

test('aws: only the capacity code itself makes a server error a refusal, and a page of a gateway is not "gone"', async () => {
  const { driver, fake } = setup();
  fake.fail('order', { code: 'InternalError', status: 500, message: 'after InsufficientInstanceCapacity' });
  assert.equal((await thrown(order(driver))).ordered, undefined);
  fake.fail('get', { status: 404, text: '<html>not here</html>' });
  assert.equal((await thrown(driver.get(`us-east-1/i-1/${marker()}/0`))).code, 'transient');
});

test('aws: a failed cleanup step is reported and the others still run', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  fake.settle();
  fake.fail('DeleteKeyPair', { code: 'InternalError', status: 500 });
  await thrown(driver.release(id));
  fake.settle();
  assert.equal([...fake.instances.values()][0].state, 'terminated');
  await thrown(driver.release(id));
  assert.equal(fake.groups.size, 0);
  assert.equal(fake.keys.size, 1);
});

test('aws: a new server that is not shown yet is not "gone"', async () => {
  let time = NOW;
  const { driver, fake } = setup({}, () => time);
  const { id } = await order(driver);
  fake.fail('get', { code: 'InvalidInstanceID.NotFound' });
  assert.equal((await thrown(driver.get(id))).code, 'transient');
  await thrown(driver.release(id));
  time += 6 * 60_000;
  const later = createDriver(fake.env, { fetchFn: async (url, init) => { init.headers.authorization = init.headers.authorization.replace(/\/2026\d{4}\//, '/20261227/'); return fake.fetchFn(url, init); }, sleep: async () => {}, now: () => time });
  assert.equal(await later.get(id), undefined);
});

test('aws: a running instance without a public address has failed', async () => {
  const { driver, fake } = setup();
  const { id } = await order(driver);
  [...fake.instances.values()][0].state = 'running';
  assert.equal((await driver.get(id)).state, 'failed');
});

test('aws: a missing or odd id is an error, never "gone", and asks nothing', async () => {
  const { driver, fake } = setup();
  for (const id of [undefined, '', 'a/b', `us-east-1/i-1/web/0`, `evil.com/i-1/${marker()}/0`]) {
    assert.equal((await thrown(driver.get(id))).code, 'bad_request');
    assert.equal((await thrown(driver.release(id))).code, 'bad_request');
  }
  assert.equal(fake.sent.length, 0);
});

test('aws: the secret is in no error, also when AWS repeats it', async () => {
  const { driver, fake } = setup();
  fake.fail('order', { code: 'AuthFailure', status: 401, message: `${KEY} ${SECRET}` });
  const e = await thrown(order(driver));
  assert.ok(!`${e.message} ${e.stack}`.includes(SECRET));
  assert.match(e.message, /AuthFailure.*\[hidden\]/);
});
