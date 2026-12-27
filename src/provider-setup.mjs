// What `cloudycloud providers add` does for one provider between the typed values and the live test. Each step gets the
// settings with the new values in them and returns further settings to save; it throws when the provider cannot be used.
// Nothing is saved before the step ends.
const problem = (message, next, code = 'no_key') => Object.assign(new Error(`${message}\nNext step: ${next}`), { code });

const STEPS = {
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
export const hasSetup = (name) => Object.hasOwn(STEPS, name);
export const prepare = async (name, env, deps) => (hasSetup(name) ? STEPS[name](env, deps) : {});
