# 0.7.5 release-prep

Branch: `cursor/release-0.7.5-f42c` from `710553b` (main after #232). No push to main, no merge, no npm publish, no tags or GitHub releases.

## What changed

- Version pins: `package.json`, `package-lock.json`, site JSON-LD `softwareVersion`, `site/llms.txt`, changelog "through" lines, `site/llms-full.txt`.
- Changelog: `Unreleased` became `0.7.5 — 2026-12-17` in `site/docs/changelog.md` and `site/docs/changelog.html` (same bullets and wording, straight apostrophes). Kickoff said 2026-12-16; the calendar date of this prep and of #232 is 2026-12-17.
- README: self-hosted coordinator status now matches `docs/STATUS.md` (Studio Docker/SSH check with synthetic credentials; no live model turn).

## How we know it breaks

| Check | Broken if |
| --- | --- |
| Version pin | `node -p "require('./package.json').version"` is not `0.7.5`; `npm pack --dry-run` is not `cloudycloud@0.7.5`. |
| Changelog parity | 0.7.5 bullets differ between `.md` and `.html` after stripping tags. |
| README vs STATUS | README again says self-hosted coordinators have not been run on a Mac Studio. |
| Links | A new URL in modified markdown/HTML is not live. |
| Tests | `setsid -w npm test` with `GIT_CONFIG_GLOBAL=/dev/null` is not 2000 tests / 1998 pass / 0 fail / 2 skipped. |

## Intentionally not changelog'd

#230 and #231 are test-only flake hardening (queued-wait assertion, max-depth create-order). Same user-facing convention as prior releases.

## Gate results (this VM, Linux Node v22)

- `setsid -w npm test` with `GIT_CONFIG_GLOBAL=/dev/null`: tests=2000 pass=1998 fail=0 skipped=2. duration_ms=343341.
- `npm pack --dry-run`: `cloudycloud@0.7.5`, filename `cloudycloud-0.7.5.tgz`, 80 files.

## Historical `0.7.4` left in place

Changelog 0.7.4 entries, engineering notes that started from release 0.7.4, and past `npm pack` / test-count lines in `docs/dev-log.md`.
