// `node facts-cli.mjs NAME`, for bin/cloudy-cloud when the provider setting is not plain Instabox. Prints three
// lines: the key variable NAME needs (empty when it needs none), what to call that key when it is missing, and
// every variable to forward to the MCP server.
import { PROVIDERS, forwardEnv } from './facts.mjs';

const row = Object.hasOwn(PROVIDERS, process.argv[2]) ? PROVIDERS[process.argv[2]] : undefined;
const key = row?.needsKey ? row.keyName : '';
const missing = !key ? '' : row.kind === 'sandbox' ? `${row.label} API key` : row.missing;
console.log([key, missing, forwardEnv().join(' ')].join('\n'));
