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
  vercel: {
    label: 'Vercel Sandbox', kind: 'sandbox', keyName: 'VERCEL_SANDBOX_API_KEY', needsKey: true, keyPrefix: 'vcp_', plainKeyOk: true,
    settings: ['VERCEL_SANDBOX_PROJECT_ID', 'VERCEL_SANDBOX_TEAM_ID'], forwardEnv: ['VERCEL_SANDBOX_API_KEY', 'VERCEL_SANDBOX_PROJECT_ID', 'VERCEL_SANDBOX_TEAM_ID'],
    about: 'Vercel Sandbox runs each agent in its own sandbox. Vercel bills you directly.',
    ask: [
      { key: 'VERCEL_SANDBOX_API_KEY', label: 'token', help: 'Open https://vercel.com/account/tokens and create a token. Under Scope choose your team, then one project.', secret: true },
      { key: 'VERCEL_SANDBOX_PROJECT_ID', label: 'Project ID', help: "That project's ID is in Vercel under the project, Settings, General. It is found for you when the token reaches one project.", optional: true },
    ],
  },
  daytona: {
    label: 'Daytona', kind: 'sandbox', keyName: 'DAYTONA_API_KEY', needsKey: true, keyPrefix: 'dtn_', plainKeyOk: true,
    settings: ['CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY', 'CLOUDY_CLOUD_DAYTONA_TOKEN_ON_BOX', 'DAYTONA_SNAPSHOT', 'DAYTONA_TARGET'],
    forwardEnv: ['DAYTONA_API_KEY', 'CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY', 'CLOUDY_CLOUD_DAYTONA_TOKEN_ON_BOX', 'DAYTONA_SNAPSHOT', 'DAYTONA_TARGET'],
    optInFlag: 'CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY', consent: 'CLOUDY_CLOUD_DAYTONA_TOKEN_ON_BOX',
    about: 'Daytona runs each agent in its own sandbox. Daytona bills you directly.',
    ask: [{ key: 'DAYTONA_API_KEY', label: 'API key', help: 'Open https://app.daytona.io/dashboard/keys and create a key with the permissions Sandboxes: write and delete. Add Secrets: manage to keep your GitHub and model keys off the sandboxes.', secret: true }],
  },
  blaxel: {
    label: 'Blaxel', kind: 'sandbox', keyName: 'BLAXEL_API_KEY', needsKey: true, plainKeyOk: true,
    settings: ['CLOUDY_CLOUD_BLAXEL_TOKEN_ON_BOX', 'BLAXEL_WORKSPACE', 'BLAXEL_MEMORY_MB'],
    forwardEnv: ['BLAXEL_API_KEY', 'CLOUDY_CLOUD_BLAXEL_TOKEN_ON_BOX', 'BLAXEL_WORKSPACE', 'BLAXEL_MEMORY_MB'], consent: 'CLOUDY_CLOUD_BLAXEL_TOKEN_ON_BOX',
    about: 'Blaxel runs each agent in its own sandbox. Blaxel bills you directly.',
    ask: [{ key: 'BLAXEL_API_KEY', label: 'API key', help: 'Open https://app.blaxel.ai, then Workspace settings > Service accounts > Create workspace API key. Then set the role of that account to member.', secret: true }],
  },
  modal: {
    label: 'Modal', kind: 'sandbox', keyName: 'MODAL_API_KEY', needsKey: true, keyPrefix: ['ak-', 'as-'], plainKeyOk: true,
    settings: ['CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY', 'CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX', 'MODAL_ENVIRONMENT'],
    forwardEnv: ['MODAL_API_KEY', 'CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY', 'CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX', 'MODAL_ENVIRONMENT'],
    optInFlag: 'CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY', consent: 'CLOUDY_CLOUD_MODAL_TOKEN_ON_BOX',
    about: 'Modal runs each agent in its own sandbox. Modal bills you directly, and needs a payment method on the account.',
    ask: [
      { key: 'MODAL_API_KEY', label: 'token', parts: ['token ID', 'token secret'], help: 'Open https://modal.com/settings/workspace-management/service-users, create a service user, and give it the Contributor role on one environment only.', secret: true },
      { key: 'MODAL_ENVIRONMENT', label: 'environment name', help: 'Only needed when that environment is not your default one.', optional: true },
    ],
  },
  cloudflare: {
    label: 'Cloudflare', kind: 'sandbox', keyName: 'CLOUDFLARE_SANDBOX_API_KEY', needsKey: true, keyPrefix: ['cfut_', 'cfat_', 'cfk_', 'cfoat_'], plainKeyOk: true,
    settings: ['CLOUDFLARE_SANDBOX_URL'], forwardEnv: ['CLOUDFLARE_SANDBOX_API_KEY', 'CLOUDFLARE_SANDBOX_URL'],
    about: 'Cloudflare runs each agent in its own container. Cloudflare bills you directly, and needs the Workers Paid plan (USD 5 a month).\nCloudy Cloud deploys one Worker into your account. Your GitHub and model keys stay out of the containers.',
    // `once`: used to deploy the Worker and never saved. What is saved is the Worker's address and its own key.
    ask: [
      { key: 'CLOUDFLARE_API_TOKEN', label: 'API token', help: 'Open https://dash.cloudflare.com/?to=/:account/settings/profile/api-tokens and create a token for one account with the permissions Workers Scripts Edit and Containers Edit.', secret: true, once: true },
      { key: 'CLOUDFLARE_ACCOUNT_ID', label: 'account ID', help: 'Where to find it: https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/', once: true },
    ],
  },
  vultr: {
    label: 'Vultr', kind: 'server', keyName: 'VULTR_API_KEY', about: 'Vultr rents whole servers by the hour. Cloudy Cloud can turn one into a host for many agents. Vultr bills you directly.',
    ask: [{ key: 'VULTR_API_KEY', label: 'API key', help: "Open https://console.vultr.com, click your user name, then Manage User, then API Access, and create an API key. If an access list there limits IP addresses, add this computer's address.", secret: true }],
  },
  phoenixnap: {
    label: 'phoenixNAP', kind: 'server', keyName: 'PHOENIXNAP_API_KEY', settings: ['PHOENIXNAP_CLIENT_ID'], about: 'phoenixNAP rents whole servers by the hour. Cloudy Cloud can turn one into a host for many agents. phoenixNAP bills you directly.',
    ask: [
      { key: 'PHOENIXNAP_CLIENT_ID', label: 'Client ID', help: 'Open https://bmc.phoenixnap.com/portal/credentials, create credentials, and tick the scopes bmc and bmc.read.' },
      { key: 'PHOENIXNAP_API_KEY', label: 'Client Secret', secret: true },
    ],
  },
  scaleway: {
    label: 'Scaleway', kind: 'server', keyName: 'SCALEWAY_API_KEY', settings: ['SCALEWAY_PROJECT_ID'], about: 'Scaleway rents whole servers by the hour. Cloudy Cloud can turn one into a host for many agents. Scaleway bills you directly.',
    ask: [
      { key: 'SCALEWAY_API_KEY', label: 'secret key', help: 'Open https://console.scaleway.com/iam/api-keys and create a key for an application that has ElasticMetalFullAccess and SSHKeysFullAccess on one project.', secret: true },
      { key: 'SCALEWAY_PROJECT_ID', label: 'Project ID', help: "That project's ID is at https://console.scaleway.com/project/credentials." },
    ],
  },
  ovh: {
    label: 'OVHcloud', kind: 'server', keyName: 'OVH_API_KEY', settings: ['OVH_PROJECT_ID'], about: 'OVHcloud rents whole servers by the hour. Cloudy Cloud can turn one into a host for many agents. OVHcloud bills you directly.',
    ask: [
      { key: 'OVH_API_KEY', label: 'keys', parts: ['application key', 'application secret', 'consumer key'], help: 'Open https://api.eu.ovhcloud.com/createToken/?GET=/me&GET=/cloud/project&GET=/cloud/project/*&POST=/cloud/project/*/region/*/instance&DELETE=/cloud/project/*/instance/*&DELETE=/cloud/project/*/sshkey/*\nCheck that six rights are listed, and set the validity to Unlimited.', secret: true },
      { key: 'OVH_PROJECT_ID', label: 'Public Cloud project ID', help: 'Only needed when the account has more than one Public Cloud project.', optional: true },
    ],
  },
  gcore: {
    label: 'Gcore', kind: 'server', keyName: 'GCORE_API_KEY', settings: ['GCORE_CLOUD_PROJECT_ID'], about: 'Gcore rents whole servers by the minute. Cloudy Cloud can turn one into a host for many agents. Gcore bills you directly.\nOutgoing traffic is billed per GB and is not part of the hourly price.',
    ask: [
      { key: 'GCORE_API_KEY', label: 'API token', help: 'Open https://portal.gcore.com, click your avatar, choose Profile, then API tokens, and click Create token. Pick the role Engineers for Cloud, the lowest role offered for everything else, and an expiry after your last rental.', secret: true },
      { key: 'GCORE_CLOUD_PROJECT_ID', label: 'project ID', help: 'Only needed when the account has more than one project.', optional: true },
    ],
  },
  aws: {
    label: 'AWS', kind: 'server', keyName: 'CLOUDY_CLOUD_AWS_API_KEY', settings: ['CLOUDY_CLOUD_AWS_REGIONS'], about: 'AWS rents virtual servers by the second. Cloudy Cloud can turn one into a host for many agents. AWS bills you directly.\nOutgoing traffic is billed per GB and is not part of the hourly price.',
    ask: [
      { key: 'CLOUDY_CLOUD_AWS_API_KEY', label: 'access key', parts: ['access key ID', 'secret access key'], help: "Open https://console.aws.amazon.com/iam, create a policy from https://github.com/dennisonbertram/cloudycloud/blob/main/docs/PROVIDERS.md#aws, create a user with that policy, then open the user's Security credentials and create an access key.\nA new AWS account may use 5 vCPUs, and the smallest server here has 8. Ask for more at https://console.aws.amazon.com/servicequotas/home/services/ec2/quotas/L-1216C47A", secret: true },
      { key: 'CLOUDY_CLOUD_AWS_REGIONS', label: 'regions', help: 'The regions your AWS account uses, separated by commas, such as us-east-2. Leave it empty for us-east-1.', optional: true },
    ],
  },
  google: {
    label: 'Google Cloud', kind: 'server', keyName: 'CLOUDY_CLOUD_GOOGLE_KEY_FILE', settings: ['CLOUDY_CLOUD_GOOGLE_ZONES'], about: 'Google Cloud rents virtual servers by the second. Cloudy Cloud can turn one into a host for many agents. Google bills you directly.\nOutgoing traffic is billed per GB and is not part of the hourly price.',
    ask: [
      { key: 'CLOUDY_CLOUD_GOOGLE_KEY_FILE', label: 'path of the key file', help: 'Open https://console.cloud.google.com and pick a project with billing. Under APIs & Services, Library, enable Compute Engine API and Cloud Billing API. Under IAM & Admin, Service Accounts, create an account with the roles Compute Instance Admin (v1) and Compute Security Admin. Open it, then Keys, Add key, JSON. If Google refuses to make the key, an administrator of your organization has to allow it (policy iam.disableServiceAccountKeyCreation). Keep the file in a private folder and give its full path.' },
      { key: 'CLOUDY_CLOUD_GOOGLE_ZONES', label: 'zones', help: 'Separated by commas. Leave it empty for us-central1-a.', optional: true },
    ],
  },
  latitude: {
    label: 'Latitude.sh', kind: 'server', keyName: 'LATITUDE_API_KEY', settings: ['LATITUDE_PROJECT_ID'], about: 'Latitude.sh rents whole servers by the hour. Cloudy Cloud can turn one into a host for many agents. Latitude.sh bills you directly.\nOutgoing traffic over the allowance (20 TB per server, shared in a project) is billed per GB and is not part of the hourly price.',
    ask: [
      { key: 'LATITUDE_API_KEY', label: 'API key', help: 'Verify the account at https://www.latitude.sh/dashboard/verify and create an On Demand project. Then open Settings & Billing, API Keys, and create a key that is not read-only, as an Owner or Administrator. If you limit it by IP address, include this computer.', secret: true },
      { key: 'LATITUDE_PROJECT_ID', label: 'project ID', help: 'Only needed when the account has more than one project.', optional: true },
    ],
  },
  cherry: {
    label: 'Cherry Servers', kind: 'server', keyName: 'CHERRY_API_KEY', settings: ['CHERRY_PROJECT_ID'], about: "Cherry Servers rents whole servers by the hour. Cloudy Cloud can turn one into a host for many agents. Cherry Servers charges your team's credit.",
    ask: [
      { key: 'CHERRY_API_KEY', label: 'API key', help: 'Open https://portal.cherryservers.com, verify your identity under your profile icon, Verification, and add credit under Team, Billing, Top-up. Then create a key at https://portal.cherryservers.com/settings/api-keys', secret: true },
      { key: 'CHERRY_PROJECT_ID', label: 'project ID', help: 'Only needed when the account has more than one project.', optional: true },
    ],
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
