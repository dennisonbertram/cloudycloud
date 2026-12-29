// Several agents on one machine (CLOUDY_CLOUD_AGENTS_PER_MACHINE). Wraps the Instabox adapter inside the session that starts the
// agents: each agent gets a place, which is its own HOME folder, and every command of that agent runs in a Verso sandbox that can
// write only there. The places live in this process alone. That is enough: only this session puts agents on its machines, every
// other command sees one machine with this session's owner label, and the reaper deletes that machine if this process dies.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { reconcileCreate, classifyCreateFailure } from '../create-routing.mjs';

export const VERSO_VERSION = 'v0.1.3'; // the first release with --allow-rw and a proxy that git can sign in to
const INSTALL = `curl -fsSL https://raw.githubusercontent.com/TheFreeIntelligenceCompany/verso/${VERSO_VERSION}/scripts/install.sh | VERSO_INSTALL_DIR="$HOME/.cc-shared/bin" sh -s -- --version ${VERSO_VERSION} >/dev/null`;
const EXTRA_SECONDS = 3600; // a machine outlives its first agent by this much, so that agents started a little later still fit
const MAX = 50;

/** CLOUDY_CLOUD_AGENTS_PER_MACHINE: { n } (1 means off) or { error }. */
export function agentsPerMachine(env = process.env) {
  const raw = String(env.CLOUDY_CLOUD_AGENTS_PER_MACHINE ?? '').trim();
  if (!raw) return { n: 1 };
  if (/^\d+$/.test(raw) && +raw >= 1 && +raw <= MAX) return { n: +raw };
  return { error: `CLOUDY_CLOUD_AGENTS_PER_MACHINE must be a whole number from 1 to ${MAX}.\nNext step: set CLOUDY_CLOUD_AGENTS_PER_MACHINE to 10 in ~/.config/cloudy-cloud/env, or remove the line to give each agent its own machine, then call cloud_agent again.` };
}

/** The machine an id stands on: a place is `<machine>.s<number>`. */
export const machineOf = (id) => String(id).replace(/\.s\d+$/, '');

const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const gone = (e) => e?.code === 'not_found' || e?.status === 404;
const notFound = (id) => Object.assign(new Error(`No machine ${id}`), { code: 'not_found' });

const RUNNER = readFileSync(new URL('./shared-run.sh', import.meta.url));

/** Returns `raw` with a create() that puts up to `n` plain Claude agents on one machine. */
export function shareMachines(raw, { n, owner, install = INSTALL, now = Date.now, log = console.error }) {
  const machines = new Set(); // { key, id, sandbox, ready, until, places: Map(id -> place), closing, dead, removal }
  let off = false; // set when a machine could not be prepared: later agents get their own instead of failing the same way
  let lastPlace = 0; // never reused, so a late retry for one agent cannot reach another

  const findPlace = (id) => { for (const m of machines) if (m.places.has(id)) return { m, p: m.places.get(id) }; };
  const onMachine = (m, cmd) => m.sandbox.commands.run(cmd, { cwd: m.sandbox.home, timeoutMs: 120_000 });

  async function start(m, opts) {
    const labels = { purpose: 'cloudy-cloud', ...(owner && { owner, parent: owner }), agent: `shared-${randomBytes(4).toString('hex')}`, role: 'shared', description: `up to ${n} agents` };
    const ttlSeconds = Math.min(raw.caps.maxTtlSeconds, opts.ttlSeconds + EXTRA_SECONDS);
    m.until = now() + ttlSeconds * 1000;
    // No signal: the first agent may be cancelled while others already wait for this machine.
    const { signal, envs, ...rest } = opts;
    try { m.sandbox = await raw.create({ ...rest, envs: {}, labels, ttlSeconds }); }
    catch (e) {
      if (classifyCreateFailure(e) !== 'reconcile') throw e;
      m.sandbox = (await reconcileCreate(raw, { purpose: labels.purpose, ...(owner && { owner }), agent: labels.agent })).sandbox;
      await raw.attachSecrets?.(m.sandbox.id, { secrets: opts.secrets });
    }
    m.id = m.sandbox.id;
    await onMachine(m, 'umask 077; mkdir -p "$HOME/.cc-shared/bin" "$HOME/places"');
    await m.sandbox.files.write(`${m.sandbox.home}/.cc-shared/run`, RUNNER);
    // The probe runs the same way as an agent's command, so a machine that cannot isolate agents is never shared.
    await onMachine(m, `chmod 700 "$HOME/.cc-shared/run" && ${install} && mkdir -p "$HOME/places/probe/tmp" && : > "$HOME/places/probe.env" && [ "$("$HOME/.cc-shared/run" "$HOME/places/probe" "$HOME/places/probe" 'echo ok > f; cat f; ls "$HOME/.." 2>/dev/null')" = ok ]`);
  }

  // Frees one place. The machine goes with its last place; until its deletion is confirmed the place stays, so a retry tries again.
  async function free(id) {
    const found = findPlace(id);
    if (!found) return;
    const { m, p } = found;
    clearTimeout(p.timer);
    p.freeing = true;
    try {
      if (![...m.places.values()].every((x) => x.freeing)) await onMachine(m, `CC_FREE=${q(p.dir)} "$HOME/.cc-shared/run" --end`);
    } catch (e) {
      if (gone(e)) m.dead = true;
      else if (!m.closing) throw e; // the last agent may have finished meanwhile, and then the machine is already on its way out
    }
    if ([...m.places.values()].every((x) => x.freeing)) {
      m.closing = true; // no new agent comes here, also when the deletion has to be tried again
      m.removal ??= Promise.resolve(raw.delete(m.id)).catch((e) => { m.removal = undefined; throw e; }); // kept once it worked
      try { await m.removal; } catch (e) { if (!gone(e)) throw e; }
    }
    m.places.delete(id);
    if (!m.places.size) machines.delete(m);
  }

  function placeSandbox(m, p) {
    const run = async (cmd, { cwd, ...opts } = {}) => {
      const id = randomBytes(8).toString('hex');
      try { return await m.sandbox.commands.run(`CC_ID=${id} "$HOME/.cc-shared/run" ${q(p.dir)} ${q(cwd ?? p.dir)} ${q(cmd)}`, { ...opts, cwd: m.sandbox.home }); } catch (e) {
        // A cancel or a timeout reaches only the first process; Verso runs the command in a process group of its own.
        if (opts.signal?.aborted || typeof e?.exitCode !== 'number' || e.exitCode === 124) await onMachine(m, `CC_END=${id} "$HOME/.cc-shared/run" --end`).catch(() => {});
        throw e;
      }
    };
    // ponytail: files are written by the machine's own user, outside Verso. All agents here belong to one person; if that changes, write through the runner.
    return { id: p.id, name: p.id, home: p.dir, shared: true, files: m.sandbox.files, commands: { run }, kill: () => free(p.id), loadName: async () => p.id };
  }

  async function place(opts) {
    const key = JSON.stringify([...(opts.secrets ?? [])].sort());
    const needs = now() + opts.ttlSeconds * 1000;
    let m = [...machines].find((x) => x.key === key && !x.closing && !x.dead && x.places.size < n && (x.until ?? Infinity) >= needs);
    const fresh = !m;
    if (fresh) machines.add(m = { key, places: new Map() });
    const p = { n: ++lastPlace, labels: opts.labels ?? {}, startedAt: now() };
    p.id = `starting.s${p.n}`;
    m.places.set(p.id, p);
    if (fresh) m.ready = start(m, opts);
    try { await m.ready; } catch (e) {
      m.dead = true;
      m.places.delete(p.id);
      if (!m.places.size) machines.delete(m);
      if (!m.id) throw e; // the provider refused; the caller knows what to do with its codes
      if (!off) log(`A machine could not be prepared for several agents (${String(e.stderr || e.message).trim().slice(-300)}). Each agent gets its own machine for the rest of this session.`);
      off = true;
      // Everyone who waited for it comes here; the machine is deleted once.
      await (m.removed ??= raw.delete(m.id).catch((x) => {
        if (!gone(x)) throw Object.assign(new Error(`Machine ${m.id} could not be prepared for several agents, and its deletion is not confirmed.`), { code: 'cleanup_unconfirmed', allocated: true, machineId: m.id, provider: raw.name });
      }));
      return undefined;
    }
    m.places.delete(p.id);
    p.id = `${m.id}.s${p.n}`;
    p.dir = `${m.sandbox.home}/places/${p.n}`;
    m.places.set(p.id, p);
    try {
      if (opts.signal?.aborted) throw new Error('cancelled');
      await onMachine(m, `umask 077; mkdir -p ${q(`${p.dir}/tmp`)} && : > ${q(`${p.dir}.env`)}`);
      const lines = Object.entries(opts.envs ?? {}).map(([k, v]) => `${k}=${q(v)}\\n`).join('');
      if (lines) await m.sandbox.files.write(`${p.dir}.env`, lines);
    } catch (e) {
      const lost = gone(e);
      if (lost) m.dead = true; // not offered again
      await free(p.id);
      if (lost) return undefined;
      throw e;
    }
    // The provider deletes the machine at the machine's own deadline, which is later than this agent's.
    p.timer = setTimeout(() => { free(p.id).catch((e) => log(`Could not remove agent ${p.labels.agent} from machine ${m.id}: ${e.message}`)); }, opts.ttlSeconds * 1000);
    p.timer.unref?.();
    return placeSandbox(m, p);
  }

  const shareable = (o) => o.labels?.profile === 'claude' && !o.labels.role?.startsWith('coordinator') && (!o.kind || o.kind.name === 'linux') && !o.size && !o.egress && !o.inject;

  return {
    ...raw,
    async create(opts) {
      for (let tries = 0; tries < 3 && !off && shareable(opts); tries++) {
        const sandbox = await place(opts);
        if (sandbox) return sandbox;
        if (opts.signal?.aborted) throw new Error('cancelled');
      }
      return raw.create(opts);
    },
    async connect(id, o) {
      if (id === machineOf(id)) return raw.connect(id, o);
      const found = findPlace(id);
      if (!found) throw notFound(id);
      await raw.connect(found.m.id, o); // throws when the machine is gone
      return placeSandbox(found.m, found.p);
    },
    delete: (id, o) => (id === machineOf(id) ? raw.delete(id, o) : free(id)),
    async attachSecrets(id, o) { if (id === machineOf(id)) await raw.attachSecrets?.(id, o); }, // a shared machine has them before its first place
    async list(labels = {}, o) {
      const mine = [...machines].filter((m) => m.id);
      if (!mine.length) return raw.list(labels, o);
      // Rows of our own places come from here, for the machines that the provider still lists.
      const { agent, profile, role, ...wide } = labels;
      const rows = await raw.list(wide, o);
      const has = (row) => Object.entries(labels).every(([k, v]) => row.labels?.[k] === v);
      return rows.flatMap((row) => {
        const m = mine.find((x) => x.id === row.id);
        return m ? [...m.places.values()].filter((p) => p.dir).map((p) => ({ ...row, id: p.id, name: p.id, labels: { purpose: 'cloudy-cloud', ...p.labels }, startedAt: p.startedAt })) : [row];
      }).filter(has);
    },
  };
}
