// What the launcher, the CLI and the reaper need to know about each provider without loading it, in the order
// providers are listed. No imports, so reading it loads no SDK. A new provider is one adapter file and one row
// here (and its lazy import in index.mjs, which a test holds to this table).
//
// label        name in messages
// kind         'sandbox' (a service), 'own' (the user's computers, which cost nothing) or 'server' (rents whole servers,
//              src/servers/; never in the ordered list)
// keyName      the variable the adapter reads its key from
// needsKey     keyName (or an altKeys name) must be set before this provider can start a machine
// altKeys      other names that hold the same key
// keyPrefix    what its keys start with (a regular expression source), for redaction
// forwardEnv   variables a launcher passes to the MCP server
// settings     other names the saved settings file may hold
// missing      what `cloudycloud pi` calls a missing key, when "<label> API key" is wrong; an 'own' row with
//              needsKey must have it, and the launcher shows it too
// plainKeyOk   a model key saved as a plain value is usable here; elsewhere it must be a proxy secret
// optInFlag    the setting that lets it keep keys off its machines
// ask          what `cloudycloud providers add` asks for: [{ key, label, help, secret }]; the first help says where to make the key
// consent      the setting that allows keys on its machines, asked by `providers add` when nothing keeps them off
// about        one line on what it is and who bills
// setupStep    how to set it up, when `cloudycloud setup --provider <name>` is not the way
export const PROVIDERS = deepFreeze({
  instabox: {
    label: 'Instabox', kind: 'sandbox', keyName: 'INSTABOX_API_KEY', needsKey: true, altKeys: ['CLOUDY_CLOUD_INSTABOX_API_KEY'],
    keyPrefix: 'ibk_', forwardEnv: ['INSTABOX_API_KEY'],
  },
  'self-hosted': { label: 'self-hosted', kind: 'own', plainKeyOk: true },
  microsandbox: { label: 'microsandbox', kind: 'own', plainKeyOk: true, setupStep: 'curl -fsSL https://install.microsandbox.dev | sh' },
  host: {
    label: 'host', kind: 'own', keyName: 'CLOUDY_CLOUD_HOSTS', needsKey: true, keyPrefix: 'cch_', forwardEnv: ['CLOUDY_CLOUD_HOSTS'],
    missing: 'registered host (cloudycloud host add)', plainKeyOk: true,
    setupStep: 'cloudycloud host start on the computer that will run sandboxes, then the command it prints here',
  },
  boat: {
    label: 'Boat', kind: 'sandbox', keyName: 'BOAT_API_KEY', needsKey: true, keyPrefix: 'boat_',
    forwardEnv: ['BOAT_API_KEY', 'CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX'], settings: ['CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX'], plainKeyOk: true,
    consent: 'CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX', about: 'Boat runs each agent in its own sandbox. Boat bills you directly.',
    ask: [{ key: 'BOAT_API_KEY', label: 'API key', help: 'Open https://boat.dev, then Settings > API keys, and create a key.', secret: true }],
  },
  e2b: {
    label: 'E2B', kind: 'sandbox', keyName: 'E2B_API_KEY', needsKey: true, keyPrefix: 'e2b_',
    forwardEnv: ['E2B_API_KEY', 'CLOUDY_CLOUD_E2B_TOKEN_ON_BOX', 'CLOUDY_CLOUD_E2B_KEYS_AT_PROXY'],
    settings: ['CLOUDY_CLOUD_E2B_TOKEN_ON_BOX', 'CLOUDY_CLOUD_E2B_KEYS_AT_PROXY', 'E2B_TEMPLATE'],
    missing: 'E2B API key (E2B_API_KEY)', plainKeyOk: true, optInFlag: 'CLOUDY_CLOUD_E2B_KEYS_AT_PROXY',
    consent: 'CLOUDY_CLOUD_E2B_TOKEN_ON_BOX', about: 'E2B runs each agent in its own sandbox. E2B bills you directly.',
    ask: [{ key: 'E2B_API_KEY', label: 'API key', help: 'Open https://e2b.dev/dashboard, then API Keys, and create a key.', secret: true }],
  },
});

function deepFreeze(value) {
  for (const inner of Object.values(value)) if (inner && typeof inner === 'object') deepFreeze(inner);
  return Object.freeze(value);
}

// The providers that run sandboxes: every row but a server provider (kind 'server'), should one be added.
export const sandboxNames = () => Object.keys(PROVIDERS).filter((name) => PROVIDERS[name].kind !== 'server');
export const serverNames = () => Object.keys(PROVIDERS).filter((name) => PROVIDERS[name].kind === 'server');
export const forwardEnv = () => Object.values(PROVIDERS).flatMap((p) => p.forwardEnv ?? []);
