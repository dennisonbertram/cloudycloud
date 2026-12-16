# Development log — deep tool_use serialisation

## 2026-12-16

Branch: `cursor/deep-tooluse-stringify-b495` from `origin/main` (`2438a81`).

- Confirmed on Linux Node v22: `JSON.stringify` throws at nested-array depths 5000, 6000, 10000; parse succeeds. Depth 4000 stringify succeeds.
- Reviewer `deep-tooluse.mjs`: `normalise` throws `RangeError` at 5000+ after `redactLine` (stored line stays valid JSON via the raw-text fallback).
- Reviewer `deep-variants.mjs`: array and object input throw; string input does not.
- Fix: `jsonText` iterative walker used by `toolUse` and dashboard `fullEvent`. Independent of PR #228's `stringifyJson` / `redactLine` change (different helper name, different call site).
- Tests in `test/stream.test.mjs`: depths 4000–10000, array/object, buried and headed secrets, unicode-escaped secret through `redactLine` then `normalise`, pi `tool_execution_start`.
- Dashboard `fullEvent` uses `jsonText` too; regression in `test/dashboard.test.mjs`.
- Serial `node --test` per file (no `install.test.mjs`): tests=1837 pass=1801 fail=34 skipped=2. The 34 fails are pre-existing on this Linux box (FUZZ 4 / git-origin / `stat -f`), not `toolUse`.
- Reviewer scripts: no throw at 5000–10000 after the fix.

## 2026-12-16 — merge `origin/main` (`6b553bf`, PR #228)

- Merge commit, not rebase. Conflicts in `README.md`, `docs/learnings.md`, `site/docs/changelog.md`, `site/docs/changelog.html`; kept both sides.
- `src/stream.mjs` auto-merged: `jsonText`/`toolUse` (#229) plus `stringifyJson`/`redactLine` (#228).

## 2026-12-16 — spinner timing flake (main CI run 49889027612)

- macOS Node 20 on `6b553bf`: 1995 tests, 1992 pass, 1 fail, 2 skipped. Ubuntu 20/22 and macOS 22 passed.
- Failed: `pty: the spinner leaves no stray characters and shows the result line`. Assertion `/Finished {2}\\u001b\\[[0-9;]*m1s/` vs actual `✔ Finished  2s` (EXIT:0, spinner frames otherwise clean).
- Fix: match `\\d+s` so the result line still requires two spaces, an ANSI colour, and a seconds duration, without pinning wall-clock `1s`.
- Local Linux Node v22 `npm test` after the merge + this assertion: tests=1998 pass=1996 fail=0 skipped=2 EXIT:0.
- Push run 49893511809 on `bb44514`: all four jobs success (1998/1996/0/2). Pull-request run 49893531097: ubuntu-20 failed `#126 every queued agent shows why it waits` (`efda95fc` had `1 ahead` because extra queued rows from parallel tests). Unrelated to stringify; same SHA passed ubuntu-20 on the push run. Retrigger after this note.
