import { continuedText } from './continue.mjs';
import { classifyProviderError, isQuotaExceeded, isRateLimited, neverReached } from './limits.mjs';

// A create can be retried on another provider only when the adapter identifies a refusal that
// happens before allocation. Transport failures need exact-label reconciliation first.
export function classifyCreateFailure(error) {
  const code = String(error?.code ?? '');
  // The adapter created a machine and confirmed its deletion. Only a machine that was never ready is worth replacing.
  if (code === 'machine_not_ready' || error?.cleaned) return code === 'machine_not_ready' && error.cleaned === true ? 'next' : undefined;
  // An explicit uncertain-create code wins over message text: a transient error that merely
  // mentions quota or rate limits still needs exact-label reconciliation first.
  if (['transient', 'create_unknown', 'ambiguous'].includes(code)) return 'reconcile';
  if (neverReached(error)) return 'next';
  // The Instabox SDK's codes for a lost connection and a timed-out request: the create may have arrived.
  if (['network_error', 'request_timeout'].includes(code)) return 'reconcile';
  if (isRateLimited(error) || isQuotaExceeded(error) || ['no_key', 'provider_unreachable', 'machine_no_capacity',
    'size_not_allowed', 'machine_not_on_plan', 'machine_gpu_limit'].includes(code)) return 'next';
  if (!code && classifyProviderError(error?.message)?.kind === 'connection') return 'reconcile';
  return undefined;
}

const unique = (rows = []) => [...new Map(rows.map((r) => [JSON.stringify(r), r])).values()];

// The `route` field of a result: where the job ran and why. The caller scrubs it.
export function routeOf(a, agent) {
  const provider = a.provider?.name ?? null, skipped = unique(a.skipped), tried = unique(a.tried), cheapest = a.routeMode === 'cheapest';
  const reason = (a.providerNote ?? (provider ? `Started on ${provider}, the first provider that can run this request.`
    : tried.length || skipped.length ? 'No provider has started a machine for this job.' : 'No provider has been tried yet.'))
    + (a.modelSwitch && !a.modelSwitch.failed ? ` Moved from profile ${a.modelSwitch.from} to its fallback ${a.modelSwitch.to} during the job (${a.modelSwitch.reason}).` : '')
    + (cheapest ? ' Providers were ordered by hourly price (CLOUDY_CLOUD_ROUTE=cheapest).' : '')
    + (a.continued ? ` The job was ${continuedText(a.continued)}.` : '');
  return { provider, agent, model: a.profile?.model ?? a.model ?? null, skipped, tried, reason, ...(a.modelSwitch && { model_fallback: { ...a.modelSwitch } }), ...(a.continued && { continued: { reason: 'machine_gone', lost_provider: a.continued.provider, from_commit: a.continued.sha } }) };
}

const ambiguous = (provider, message, extra = {}) => Object.assign(
  new Error(message), { code: 'ambiguous', provider: provider.name, ...extra },
);

// An adopted machine may have lost its create answer before its secrets were attached. Attach them again (safe to repeat),
// or delete the machine: it is never used without them. A confirmed deletion marks the error `cleaned`, as a create does.
export async function secureAdopted(provider, { sandbox, owner }, opts) {
  try { await provider.attachSecrets?.(owner.machine_id, opts); }
  catch (error) {
    try { await sandbox.kill(); }
    catch (e) {
      if (e?.code !== 'not_found' && e?.status !== 404) throw Object.assign(new Error(`Machine ${owner.machine_id} on ${provider.name} has no confirmed secrets and its deletion could not be confirmed; refusing to use it or start another machine.`), { code: 'cleanup_unconfirmed', provider: provider.name, machineId: owner.machine_id, allocated: true });
    }
    throw Object.assign(error, { cleaned: true });
  }
}

// Reconcile a failed create with labels that identify exactly one owned machine. Never return
// a bare ID: provider identity is part of the selector because IDs can collide across adapters.
export async function reconcileCreate(provider, labels) {
  let rows;
  let listError;
  try {
    rows = await provider.list(labels, { onError: (error) => { listError ??= error; } });
    if (listError) throw listError;
  } catch (error) {
    throw ambiguous(provider, `Provider ${provider.name} returned an uncertain create and its machines could not be listed; refusing another create.`, { cause: error });
  }
  const matches = rows.filter((machine) => Object.entries(labels).every(([key, value]) => machine.labels?.[key] === value));
  if (matches.length !== 1) {
    const ids = matches.map((machine) => String(machine.id));
    const owners = ids.map((machine_id) => ({ provider: provider.name, machine_id, selector: `${provider.name}:${machine_id}` }));
    const label = labels.agent ? `agent ${labels.agent}` : `owner ${labels.owner ?? 'labels'}`;
    throw ambiguous(provider, matches.length
      ? `Provider ${provider.name} returned an uncertain create and multiple machines carry ${label}; refusing to select one.`
      : `Provider ${provider.name} returned an uncertain create and no matching machine could be confirmed; refusing another create.`,
    { machineIds: ids, owners });
  }
  let sandbox;
  try { sandbox = await provider.connect(matches[0].id); }
  catch (error) {
    const machineId = String(matches[0].id);
    throw ambiguous(provider, `Provider ${provider.name} returned an uncertain create; machine ${machineId} could not be connected, so another create was refused.`, {
      machineIds: [machineId], owners: [{ provider: provider.name, machine_id: machineId, selector: `${provider.name}:${machineId}` }], cause: error,
    });
  }
  const machineId = String(matches[0].id);
  return {
    sandbox,
    machine: matches[0],
    owner: { provider: provider.name, machine_id: machineId, selector: `${provider.name}:${machineId}` },
    reconciled: true,
  };
}
