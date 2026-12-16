# E1–E4: stream redaction leak, Linux test portability, CI

Work on `cursor/e1-e4-redaction-ci-58cb` from `2438a81` (release 0.7.4). No push to main, no merge, no npm publish, no tags or GitHub releases.

## Checks that prove each item

| Item | How we know it is not broken |
| --- | --- |
| E1 | `redactLine` probe at depths 10–10000 reports no leak. FUZZ 4 passes. `test/stream.test.mjs` covers depths 4000–10000 and invalid JSON with escaped secrets. `test/leak-guard.test.mjs` stays green. `checks/01-unit-tests.sh` has 0 failing tests. `checks/09-security.sh` is all PASS including the redaction probe. |
| E2 | `node --test test/run-subagent.test.mjs` passes on Linux. The env-file assertion uses `fs.statSync`/`stat().mode & 0o777`, not GNU `stat -f`. |
| E3 | `node --test test/install.test.mjs` passes on Linux. The banner test picks an installed UTF-8 locale (`C.UTF-8` / `C.utf8` / `en_US.utf8`) or skips with a message. |
| E4 | `.github/workflows/ci.yml` runs `npm ci` and `npm test` on `macos-latest` and `ubuntu-latest`, Node 20 and 22, on push and pull_request. CI badge in README. Workflow jobs on the PR are green. Named-session `/tmp` fallback: long-TMPDIR, leftover `.DS_Store` in an owned socket dir still starts, cross-TMPDIR, planted-symlink (target mode unchanged), file-at-socket-dir message, other-owner message. |

## What changed

- **E1 (`src/stream.mjs`):** `mapStrings` was already iterative, but V8 `JSON.stringify` still throws `Maximum call stack size exceeded` at about depth 5000. Parsed lines are re-stringified with an iterative writer so the stored JSONL record stays valid (control characters stay escaped). Invalid JSON still decodes `\uXXXX` then redacts the raw text.
- **E2 (`test/run-subagent.test.mjs`):** GNU `stat -f` is `--file-system` and succeeds, so `stat -c %a` never ran. Node `stat().mode & 0o777` is the same on macOS and Linux.
- **E3 (`test/install.test.mjs`):** bash wordmark rendering needs a generated UTF-8 locale. The test no longer hard-codes `en_US.UTF-8`.
- **E4:** added GitHub Actions CI and a README badge. macOS jobs then failed because named-session sockets under nested `TMPDIR` exceeded Darwin's 104-byte `sun_path`; `sessionPaths` now falls back to `/tmp`. `ensurePrivateSocketDir` lstats first and chmods only through `O_NOFOLLOW`/`fchmod`, so a planted symlink or another user's `/tmp` dir is refused without changing the target's mode. Clearing a stale socket dir treats `ENOTEMPTY` as non-fatal again (a leftover `.DS_Store` must not block start) and unlinks `s` only when the parent is a real directory we own, so `serveNamedSession` reports the same squat messages as `startNamedSession` instead of raw `ENOTDIR`/`EACCES`.
- **Also (`test/launcher.test.mjs`):** `--version` tilde shortening when HOME is `/` (checkout at `/workspace`) matches the launcher, which will not treat `/` as a prefix.

## What this does not claim

Live provider, credential, and Mac Studio integration checks are unchanged. Windows is still unverified. This is not an npm release.
