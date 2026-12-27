// What `cloudycloud providers add` does for one provider between the typed values and the live test. Each step gets the
// settings with the new values in them and returns further settings to save; it throws when the provider cannot be used.
// Nothing is saved before the step ends.
const problem = (message, next, code = 'no_key') => Object.assign(new Error(`${message}\nNext step: ${next}`), { code });

const STEPS = {
  async vercel(env, { fetchFn = fetch, out, line }) {
    if (env.VERCEL_SANDBOX_PROJECT_ID) return {};
    const { listProjects } = await import('./providers/vercel.mjs'), found = await listProjects(env, { fetchFn });
    if (found?.length === 1) { out(`Vercel project: ${found[0].name}`); return { VERCEL_SANDBOX_PROJECT_ID: found[0].id }; }
    if (found?.length && line) {
      out(`This token reaches several projects. The project only groups the sandboxes.\n${found.slice(0, 20).map((x) => `  ${x.id}  ${x.name}`).join('\n')}`);
      const id = await line('  > Paste the project ID to use: ');
      if (found.some((x) => x.id === id)) return { VERCEL_SANDBOX_PROJECT_ID: id };
    }
    throw problem(`Which Vercel project to use is not known, so nothing was saved.${found?.length ? ` This token reaches: ${found.slice(0, 20).map((x) => `${x.name} (${x.id})`).join(', ')}.` : ''} The project only groups the sandboxes.`, 'run cloudycloud providers add vercel again and give the Project ID', 'bad_request');
  },
  // Deploys our Worker into the user's account. The token goes to wrangler only and is not returned, so it is never saved.
  async cloudflare(env, { out, typed, deploy }) {
    if (env.CLOUDFLARE_SANDBOX_API_KEY && env.CLOUDFLARE_SANDBOX_URL && !typed.CLOUDFLARE_API_TOKEN) return {};
    deploy ??= (await import('./providers/cloudflare-deploy.mjs')).deploy;
    out(`Deploying the Worker into the Cloudflare account ${env.CLOUDFLARE_ACCOUNT_ID}. This takes a few minutes.`);
    const { url, key } = await deploy(env);
    out('Deployed. The token was not saved.');
    return { CLOUDFLARE_SANDBOX_URL: url, CLOUDFLARE_SANDBOX_API_KEY: key };
  },

  // Says which permissions the key has, so a missing one is named now and not at the first job.
  async daytona(env, { fetchFn = fetch, out }) {
    const again = 'cloudycloud providers add daytona', page = 'https://app.daytona.io/dashboard/keys';
    let res;
    try { res = await fetchFn('https://app.daytona.io/api/api-keys/current', { headers: { Authorization: `Bearer ${env.DAYTONA_API_KEY}` }, redirect: 'error', signal: AbortSignal.timeout(20_000) }); } catch { throw problem('Daytona could not be reached, so nothing was saved.', again, 'transient'); }
    if (res.status === 401 || res.status === 403) throw problem(`Daytona refused the key, so it was not saved. Create a new one at ${page}.`, again);
    if (!res.ok) throw problem(`Daytona could not check the key (HTTP ${res.status}), so nothing was saved.`, again, 'transient');
    const { permissions, expiresAt } = await res.json(), has = (p) => Array.isArray(permissions) && permissions.includes(p);
    const missing = ['write:sandboxes', 'delete:sandboxes'].filter((p) => !has(p));
    if (missing.length) throw problem(`The key does not have the permission ${missing.join(' and ')}, so it was not saved. Create one that has it at ${page}.`, again, 'forbidden');
    if (expiresAt) out(`This key stops working on ${String(expiresAt).slice(0, 10)}.`);
    if (!has('manage:secrets')) return { CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY: 'no' };
    out('Your keys stay off the sandboxes: for each sandbox they are stored as Daytona Secrets and deleted with it.');
    return { CLOUDY_CLOUD_DAYTONA_KEYS_AT_PROXY: 'yes' };
  },
};

// Whether keys can stay off the machines is only known after the step.
const hasSetup = (name) => Object.hasOwn(STEPS, name);
export const prepare = async (name, env, deps) => (hasSetup(name) ? STEPS[name](env, deps) : {});
