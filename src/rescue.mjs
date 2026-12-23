// Saving a worker's uncommitted edits before its machine is deleted without the caller asking (docs/ROUTER.md, rule 4 and D6).
import { randomBytes } from 'node:crypto';
import { redactText } from './events.mjs';

const SAVE_MS = 120_000;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

// Commits the edits to tracked files on top of HEAD and pushes that commit to `branch`, a new branch. The worker's branch,
// index and files stay as they are: the edits are staged in a copy of the index. Staged content that differs from the file
// gets a commit of its own first, so neither version is lost. Always exits 0; the last marker line says how it went.
// A submodule with new commits (staged or not) or edits fails the save, because a commit here cannot hold them.
const script = (id, branch) => {
  const commit = (tree, parent, what) => `git -c user.name=cloudy-cloud -c user.email=cloudy-cloud@localhost commit-tree ${tree} -p ${parent} -m ${q(`${what} of agent ${id}, saved before its machine was deleted`)}`;
  return `export GIT_OPTIONAL_LOCKS=0; T="$(git rev-parse --absolute-git-dir)/cloudy-cloud-rescue-$$"; E="$T.err"; trap 'rm -f "$T" "$E"' EXIT;` +
    ` save() { H=$(git rev-parse HEAD) && HT=$(git rev-parse 'HEAD^{tree}') && cp "$(git rev-parse --git-path index)" "$T" || return 1;` +
    ` S=$(git status --porcelain=v2 --untracked-files=no --ignore-submodules=none) || return 1;` +
    ` if printf '%s\\n' "$S" | awk '$3 ~ /^S(C|.M)/ || ($5 == "160000" && $2 !~ /^\\./) {f=1} END {exit !f}'; then echo 'a submodule has new commits or edits' >&2; return 1; fi;` +
    ` C=$H; IT=$HT; if [ -z "$(git ls-files -u)" ]; then IT=$(GIT_INDEX_FILE="$T" git write-tree) || return 1; fi;` +
    ` GIT_INDEX_FILE="$T" git add -u -- . && WT=$(GIT_INDEX_FILE="$T" git write-tree) || return 1;` +
    ` if [ "$IT" != "$HT" ] && [ "$IT" != "$WT" ]; then C=$(${commit('"$IT"', '"$C"', 'Staged edits')}) || return 1; HT=$IT; fi;` +
    ` if [ "$WT" != "$HT" ]; then C=$(${commit('"$WT"', '"$C"', 'Uncommitted edits')}) || return 1; fi;` +
    ` [ "$C" = "$H" ] && return 0; git push -q origin "$C:refs/heads/${branch}" || return 1;` +
    ` [ "$(git ls-remote --heads origin refs/heads/${branch} | awk 'NR==1 {print $1}')" = "$C" ] || { echo 'the pushed commit was not found on origin' >&2; return 1; }; };` +
    ` if git status --porcelain --untracked-files=normal > "$T" 2>/dev/null; then grep '^??' "$T" | cut -c4- | sed 's/^/UNTRACKED /'; fi;` +
    ` if save 2> "$E"; then if [ "$C" = "$H" ]; then echo RESCUE_NONE; else echo "RESCUE_SAVED $C"; fi; else tail -n 8 "$E" | sed 's/^/ERR /'; echo RESCUE_FAIL; fi; true`;
};

// Makes everything on the machine safe that a commit can hold: `push` (the safety push) covers commits, a rescue branch
// covers edits to tracked files. Never throws. Returns { ok, push, rescue?: {branch, sha}, untracked?: [names], why? }.
export async function saveWork(a, ctx, { push, gone }) {
  const p = await push(a, ctx);
  const no = (why) => ({ ok: false, push: p, why: ctx.scrub(why) });
  if (p.gone) { const why = await gone(a, ctx); return why ? no(why) : { ok: true, push: p }; }
  if (p.failed || typeof p.workspace_dirty !== 'boolean') return no(p.where);
  if (!p.workspace_dirty) return { ok: true, push: p };
  const branch = `cloudy-cloud/${a.id}-rescue-${randomBytes(3).toString('hex')}`; // 6 characters: never read as an agent's own branch, which ends in 8
  let why;
  for (let n = 1; n <= 2; n++) {
    if (n > 1) await (ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(5000);
    if (a.stopPending || a.status === 'stopped') return no('the agent is being stopped');
    try {
      const lines = String((await a.sandbox.commands.run(script(a.id, branch), { cwd: `${a.home}/repo`, timeoutMs: SAVE_MS })).stdout ?? '').split('\n');
      const names = lines.filter((l) => l.startsWith('UNTRACKED ')).map((l) => redactText(ctx.scrub(l.slice(10))).slice(0, 200));
      const untracked = names.length ? { untracked: names.length > 20 ? [...names.slice(0, 20), `and ${names.length - 20} more`] : names } : {};
      const sha = lines.find((l) => l.startsWith('RESCUE_SAVED '))?.slice(13);
      if (SHA.test(sha ?? '')) return { ok: true, push: p, rescue: { branch, sha }, ...untracked };
      if (lines.includes('RESCUE_NONE')) return { ok: true, push: p, ...untracked };
      why = redactText(ctx.scrub(lines.filter((l) => l.startsWith('ERR ')).map((l) => l.slice(4)).join(' '))).replace(/:\/\/[^/@\s]+@/g, '://[redacted]@').slice(-500) || 'the machine gave no answer';
    } catch (e) { why = e?.message ?? 'the machine could not be reached'; }
  }
  return no(why);
}

// What was saved and what was not, one line each. Empty when there was nothing to save.
export const savedText = (s) => [
  s.rescue && `Uncommitted edits were saved to origin ${s.rescue.branch} at ${s.rescue.sha.slice(0, 7)}.`,
  s.untracked && `Not saved, because git does not track them: ${s.untracked.join(', ')}.`,
].filter(Boolean).join('\n');
