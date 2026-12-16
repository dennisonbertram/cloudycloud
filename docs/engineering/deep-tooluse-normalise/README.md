# Deep `tool_use` serialisation

Work on `cursor/deep-tooluse-stringify-b495` from `2438a81` (release 0.7.4). Independent of PR #228 (`cursor/e1-e4-redaction-ci-58cb`), which fixes the `redactLine` stringify fallback leak in the same file. No push to main, no merge, no npm publish, no tags.

## How we knew it was broken (before choosing a fix)

On main, V8 `JSON.parse` of 10000 nested arrays succeeds. `JSON.stringify` of the same value throws `RangeError: Maximum call stack size exceeded` at depth 5000, 6000, and 10000 (depth 4000 succeeds).

`toolUse` in `src/stream.mjs` called `JSON.stringify(input)`. `normalise` does not catch that, so one deep tool-use line aborted the whole turn (neighbouring `text` and `result` events were lost too).

Attached reviewer scripts (`deep-tooluse.mjs`, `deep-variants.mjs`):

- array and object `tool_use` input: `normalise` throws at 5000+
- string `tool_use` input: does not throw (not nested)

PR #228 comment 4950304142 points at the same `toolUse` call. That PR's iterative writer is for `redactLine` only and is still on a different branch.

## Behaviour chosen

Iterative serialisation that matches `JSON.stringify` for values `JSON.parse` can produce, then the existing `redact` + 4 KB `cut`.

Why not a truncation note only: `inputBytes` is the real size, secrets can sit anywhere in the tree, and the dashboard already expects JSON of the arguments (then redacted). Walking the whole value, redacting the full string, then cutting keeps that contract. A note-only fallback would hide arguments that still fit in 4 KB after redaction.

`jsonText` lives next to `toolUse` and is not named `stringifyJson`, so it does not collide with PR #228's helper when the two merge.

## Checks

| Check | How we know it is not broken |
| --- | --- |
| No throw at 5000–10000 | `node --test test/stream.test.mjs`; reviewer scripts against this checkout |
| Secret buried at the leaves | Full `jsonText` + `redactText` must not contain the secret (`redact` truncates at 20 KB, so it is not a proof) |
| Secret in the first field of a deep object | Preview must show `echo [redacted]`, not the key |
| Escaped `\u0073k-ant-…` | After parse, serialise, redact: token body absent from events |
| Neighbours survive | kinds stay `text,tool_use,result` |
| pi harness | `tool_execution_start` args use the same `toolUse` path |
| Shallow behaviour | existing stream tests; `jsonText` equals `JSON.stringify` on fixtures including depth 4000 |
| Dashboard `full=1` | `test/dashboard.test.mjs` `/api/stream full tool_use does not throw…` (uses `jsonText` in `fullEvent`) |
| Full suite | Serial `node --test` per file on this Linux box (install.test.mjs skipped: `setup_claude` hangs). GitHub Actions CI is not on main yet. |

## Test counts (Linux, Node v22.24.0)

Reviewer scripts on `2438a81` (main): `normalise` **throws RangeError** at depths 5000, 6000, 10000 for array and object tool input.

This branch, same scripts: `events=3 skipped=0 kinds=text,tool_use,result` at every depth through 10000.

`test/stream.test.mjs`: **9/9** (two new tests). `test/dashboard.test.mjs`: **pass** including the new deep `full=1` test.

Serial run of every `test/*.test.mjs` except `install.test.mjs`, plus `support/test-*.mjs`:

| | tests | pass | fail | skipped |
| --- | --- | --- | --- | --- |
| This branch (no install.test) | 1837 | 1801 | 34 | 2 |

The 34 fails are the same classes already on main here, not this change:

- FUZZ 4 (`redactLine` unicode-escaped leak at depth 6000) — PR #228
- `run-subagent` env-file `stat -f` (E2) and two `ls-remote` origin tests
- `coordinator` / `golden-coordinator` / `run-cli` / `recovery` hitting real `github.com` instead of a local fake

Skipped: microsandbox and self-hosted live checks. `install.test.mjs` was not run to completion (`setup_claude` blocked on network).
