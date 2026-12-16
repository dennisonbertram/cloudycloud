# Development log

## 2026-12-16 — E1–E4 from 0.7.4 (`2438a81`)

Branch: `cursor/e1-e4-redaction-ci-58cb`.

- Confirmed baseline diagnosis on Linux Node v22: `redactLine` leaks a unicode-escaped secret at nesting depths 5000, 6000, 10000 and on invalid JSON. `JSON.stringify` throws there; `JSON.parse` does not. Depth 4000 stringify succeeds.
- E1: decode `\uXXXX` on the `redactLine` fallback; tests at 4000–10000 and invalid JSON.
- E2: env-file mode via `stat().mode & 0o777`.
- E3: banner test uses an installed UTF-8 locale or skips.
- E4: GitHub Actions `ci.yml` (macos-latest, ubuntu-latest × Node 20, 22) and README badge.
- Extra Linux portability: `--version` tilde test when the checkout is `/workspace` (HOME=/).
- CI: `actions/checkout` `fetch-depth: 0` so coordinator tests can `git fetch` the tool bundle (shallow HEAD bundles omit parent objects).
- E1 follow-up: iterative `stringifyJson` for parsed deep JSON (unicode-decode fallback was leaking control chars into stored JSONL).
- macOS CI: named-session sockets fall back to `/tmp` when TMPDIR would exceed 104 bytes; long-TMPDIR regression in `test/session-transport.test.mjs`. Poll cancel during provider retry wait (Node 22 race).
- `/tmp` fallback made socket-dir squatting matter more: `ensurePrivateSocketDir` now lstats first and chmods via `O_NOFOLLOW`/`fchmod`. Planted symlink leaves the target's mode unchanged and refuses to start. Other-owner `/tmp` dir says it is owned by someone else instead of throwing EPERM. Removed unreachable hashed `/tmp/cc-<16>` fallback (`/tmp/<40>/s` is 47 bytes). Linux `npm test` after this: tests=1993 pass=1991 fail=0 skipped=2.
- Leftover-file regression on `b13688b`: `tryRemoveSocketDir` only ignored `ENOENT`, so a `.DS_Store` in an owned socket dir made both `serveNamedSession` and `startNamedSession` throw `ENOTEMPTY` (reviewer `enotempty.mjs`, long and short TMPDIR). Restored `ENOTEMPTY` as non-fatal; still skip rmdir of a symlink, non-dir, or other-owner dir. Unlink `s` only in an owned real directory so stale sockets are still replaced and `serveNamedSession` no longer surfaces raw `ENOTDIR`/`EACCES`. Regression tests: leftover `.DS_Store` plus stale `s` still starts; regular file at the socket dir says it is not a directory. Leftover test fails on `b13688b` (`ENOTEMPTY`) and passes after. File-at-dir test fails on `b13688b` (raw `ENOTDIR`) and passes after. Reviewer repro: both TMPDIR cases `STARTED`. Linux `npm test` after this: tests=1995 pass=1993 fail=0 skipped=2.
- Release gate on this Linux box (Node v22):
  - G1: 1990 tests, 1988 pass, 0 fail, 2 skipped (`microsandbox end to end…` needs `CLOUDY_CLOUD_IT_MSB=1`; `self-hosted end to end…` needs `CLOUDY_CLOUD_IT_SSH=1`).
  - G2: 8 pass, 0 fail, including FUZZ 4 and redactLine probe at all depths.
  - G3: version/tag/pack contents pass; pack ≠ published tarball (expected: this is not a publish); GitHub release page 404 WARN.
  - G4: 10 pass. G5: 35 pass, 1 warn (`machines --json` plain-text error). G6 docs: 3 pass, 1 warn (prose/proposal command words). G6 links: 2 fail on CI workflow URLs until the workflow exists on GitHub; 5 warn (401/403).
  - G9: unreleased notes in changelog + README CI badge / Linux unit-suite wording. No new live-provider claims.
  - Not run: G7 live-site after deploy, G8 marketing (no launch dir), G10 Mac smoke, G11 tag/publish, G12 X timeline.
