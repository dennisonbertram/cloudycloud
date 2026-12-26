# Development log

## 2026-12-26 — 0.11.0: skills for every agent, kept current

- `src/skills.mjs` installs the bundled skills in the two folders the five agents read, records a hash of each copy, and updates unedited copies when a newer version's MCP server first starts. Copies from before the record are recognized by a fixed list of shipped hashes.

## 2026-12-26 — 0.10.1: shallow clones

- Testing the published 0.10.0 in tmux with Claude Code and Codex, both in `git clone --depth 1` checkouts, every cloud agent failed at setup: a bundle made in a shallow clone names parents it does not hold. The machine's new repository now gets the same `.git/shallow` boundary before it fetches the bundle (`shallowCommits` and `markShallow` in `src/snapshot.mjs`).

## 2026-12-26 — 0.10.0: `cloudycloud on` for Codex, opencode, pi and OMP

- Each agent has an adapter in `src/always-on.mjs`. Codex gets a text block in `config.toml`, because `codex mcp add` cannot set the timeout or the approval; Codex then reads the file, and a refusal puts the old text back. opencode gets a plugin file of our own, because a rewrite of `opencode.jsonc` would lose comments. pi and OMP get an `mcp.json` entry.
- OMP reads the MCP servers of the other agents too, and has no per-session option, so `cloudycloud omp` registers the server first.

## 2026-12-25 — 0.10.0: fewer setup steps and an always-on mode

Branch: `feat/easy-start`. Two testers who saw only the public docs and code, plus a new-user walk with an empty home folder, found the sticking points this release fixes.

- `src/always-on.mjs`: `cloudycloud on` uses Claude Code's own `claude mcp add` and merges `permissions.allow`. It refuses a broken settings file before it registers anything, and keeps a working `cloud` entry written by hand.
- The guidance a session needs moved into the MCP server's `instructions`, because a plain session has no launcher prompt. A live headless session with only the MCP server chose `cloud_exec` and answered with no permission stop.
- Setup creates the Instabox key after a browser sign-in. The setup walk ran against stub commands; creating a real key that way has not been run live.
- Known limit: ending a session still deletes its machines without saving unpushed edits. The instructions say so.

## 2026-12-24 — 0.9.0: sandboxes on your own computers

Branch: `feat/hosts`. A host service wraps the microsandbox provider behind HTTP; one `host` provider on the client covers all registered hosts.

- Registered hosts are one settings line, `CLOUDY_CLOUD_HOSTS`, so every place that checks a provider's key works unchanged.
- A command has an ID chosen by the client and its output is numbered, so a dropped connection is resumed without running the command twice.
- `src/providers/microsandbox.mjs`: slots are reserved inside the process. Before, simultaneous starts each saw the others over the limit and all removed themselves.
- `.github/workflows/worker-image.yml` publishes `ghcr.io/dennisonbertram/cloudy-cloud-worker:VERSION`, so a host does not need Docker.

## 2026-12-23 — 0.8.0: a router for agent jobs

Branch: `router/all`. Stories, rules and design: `docs/ROUTER.md`. Live evidence: `docs/STATUS.md`.

- New modules: `check.mjs`, `jobs.mjs`, `continue.mjs`, `job-cap.mjs`, `rescue.mjs`, `model-fallback.mjs`, `pricing.mjs`, `providers-cli.mjs`.
- An independent review found that one HTTP 429 while secrets are attached lost the machine and failed the job, and that a recovery of a closed job dropped `max_minutes`. Both are fixed with tests, with three smaller ones: a replacement waited in the queue without a limit, a confirmed loss without `on_loss` read as retained, and `cloud_agent_explain` ignored MCP secrets.
- A provider can list a machine while it deletes it. Only the live run showed this; the fakes delete at once.

## 2026-12-22 — Deletion deadline from create start (#234 regression test)

Branch: `cursor/deleteat-from-create-start-c875` from `9742d30`. Test-only lock of `a.deleteAt = createdFrom + ttl`. No tag, no GitHub release, no npm publish.

- New test in `test/run-subagent.test.mjs`: stub `Date.now`, jump 90 s inside `createSandbox`, assert deadline is `createBegan + 6h` not `createBegan + 90s + 6h`.
- Revert of the #234 assignment: test fails (`1700021690000` vs `1700021600000`). Restore: pass. Revert not committed.
- README / RUNBOOK / how-it-works / glossary: deadline counted from creation start.
- `setsid -w npm test` empty gitconfig: tests=2003 pass=2001 fail=0 skipped=2. duration_ms=326966.
- `npm pack --dry-run`: cloudycloud@0.7.5, 80 files.

## 2026-12-17 — 0.7.5 release-prep

Branch: `cursor/release-0.7.5-f42c` from `710553b`. Version bump only; no tag, no GitHub release, no npm publish.

- Pins: `package.json` / `package-lock.json` 0.7.5; site JSON-LD `softwareVersion`; `site/llms.txt`; changelog "through" lines; `site/llms-full.txt` 0.7.5 section.
- Changelog: Unreleased → `0.7.5 — 2026-12-17` in `.md` and `.html` (parity, including #232 already in the named-session bullet on main). #230/#231 test-only, not listed.
- README: self-hosted coordinators now match STATUS (2026-11-26 Studio check, synthetic credentials; no live model turn).
- Historical 0.7.4 changelog entries and engineering notes left as-is.
- Full `setsid -w npm test` Linux Node v22, `GIT_CONFIG_GLOBAL=/dev/null`: tests=2000 pass=1998 fail=0 skipped=2. duration_ms=343341. `npm pack --dry-run`: cloudycloud@0.7.5, filename cloudycloud-0.7.5.tgz, 80 files.

## 2026-12-17 — Named-session owner idle vs waitForOwner

Branch: `cursor/session-transport-flake-f46c` from `a9e0035`.

- Job 153976914380 (Ubuntu Node 22, run 49955303671) log was readable: test 1918, 8038ms, `Named session "shared" owner did not open its private socket`, stack `startNamedSession` line 268, `Promise.all` index 0. Suite 1998 tests, 1995 pass, 1 fail, 2 skipped.
- Ruled out two callers both spawning: lock `wx` serializes; loser error is `Timed out waiting`. Leftover `.DS_Store` / stale `s` / `O_NOFOLLOW` / `/tmp` fallback did not delete the listening socket.
- Root cause: test owner idle 100ms starts at listen; `waitForOwner` probes every 50ms and drops the connection. A delayed parent misses that window; owner unlinks metadata so `stopWhenOwnerExited` cannot fire; full 8s timeout.
- Unfixed + 500ms parent stall after spawn: exact CI error in 8518ms. Fixed: same stall 3/3 pass. Grace=0: idle test `ENOENT`. No child `exit` watch: crash test 8026ms. Stall hook reverted.
- Product: first idle `max(idleCheckMs, 10s)`; watch spawned child exit; waiters follow `metadata.socket`.
- Stress: 8 workers × 7 file runs = **56/56 pass**, 728/728 tests. Full `setsid -w npm test`: tests=2000 pass=1998 fail=0 skipped=2. `npm pack --dry-run`: 80 files, 0.7.4.

## 2026-12-17 — Max-depth test: drop create-order assertion, hold timeout

Branch: `cursor/max-depth-flake-1db6` (same as #231). Product code unchanged.

- Remaining timing assumption: after waiting only for the coordinator, `created.at(-1)` was asserted to be the worker. Delaying the worker's `createSandbox` by 1.5s (before or after the hold) made that assertion fail 3/3 (`'3' !== undefined`).
- Fix: wait for the hold then both agents; identify coordinator by env/`open.get(id)`, worker by `open.get(workerId)`; do not assert `created.at(-1)`. Hold timeout 5s with `clearTimeout` on release.
- Slow worker (fixed test): delay 1.5s before hold **3/3 pass**; delay 1.5s after hold **3/3 pass**; no hold **3/3 pass**. Skip coordinator release: fail in 5313ms with `coordinator sandbox was not created within 5000ms; worker createSandbox is still held`. Reverted delays and skip.
- Whole-file `test/run-subagent.test.mjs` loops (8 parallel workers, own TMPDIR each, isolated gitconfig, 01:44:48Z–01:52:25Z): **16/16 pass**, 263/263 each, max-depth fail = 0. Earlier `84e5ddb` 30/30 still stands.
- Full `setsid -w npm test` Linux Node v22, isolated gitconfig: tests=1998 pass=1996 fail=0 skipped=2 (microsandbox / self-hosted live). duration_ms=319874. `npm pack --dry-run` after.
- First `3a5db5d` push CI: ubuntu Node 22 failed on `test/session-transport.test.mjs` (`Named session "shared" owner did not open its private socket`), 1995 pass / 1 fail. Same SHA pull_request ubuntu Node 22 passed; the other 7 jobs passed. Unrelated to the max-depth test. Trivial commit retriggers CI (Actions reruns are 403).

## 2026-12-17 — Coordinator max-depth test flake

Branch: `cursor/max-depth-flake-1db6` from `1e7baac` (#230).

- Root cause is a test race, not the refusal at `src/run-subagent.mjs:1598`. `start()` returns before `createSandbox`. The test waited only for the depth-2 coordinator, then asserted `created.at(-1).envs.CLOUDY_CLOUD_DEPTH === '3'`. Under load the coordinator sandbox is often first, so `at(-1)` is the worker (`undefined !== '3'`). Same start-before-sandbox ordering as #126.
- Fix: gate the worker create until the coordinator sandbox exists; identify the coordinator by env and `open.get(id)`; assert `created.at(-1)` is the worker.
- Forced race: old `at(-1)` assertion failed (`undefined !== '3'`). Fixed test passed on the same gate.
- Product mutation (`if (false &&` on the max-depth refusal): focused test failed `r.isError` (`undefined !== true`). Reverted. `git diff -- src/run-subagent.mjs` empty.
- Whole-file `test/run-subagent.test.mjs` loops (8 parallel workers, own TMPDIR each, isolated gitconfig, 00:32:06Z–00:46:45Z): **30/30 pass**, 263/263 each, max-depth fail = 0. Unfixed natural loops were already counted on #230 (1/32 on `591eef4`, 5/30 on the first #230 push). Forced-race unfixed assertion: 1/1 fail (`undefined !== '3'`).
- Full `setsid -w npm test` Linux Node v22, isolated gitconfig: tests=1998 pass=1996 fail=0 skipped=2 (microsandbox / self-hosted live). duration_ms=317965. `npm pack --dry-run`: cloudycloud@0.7.4, 80 files.

## 2026-12-16 — Review of #230: docs URLs, exact ahead counts, apostrophe

Branch: `cursor/harden-queued-wait-test-f9bc` (same as #230).

- Docs: the link checker treated a git `url.*.insteadOf` rewrite (access-token host prefix) as a URL and 404'd. Reworded every such mention in markdown and HTML so no rewrite URL appears in prose. No token value.
- #126: list and wait now assert ahead counts `{0,1,2}` on each agent's own entry. Mutation: `queued, ${ahead + 1} ahead` produced `[0, 2, 3]` and still contained `2 ahead` in the list (old assertion would pass); new test failed. Reverted; focused test then passed.
- `changelog.html` Unreleased socket bullet: `target's` (straight apostrophe) to match `changelog.md`.
- Whole-file `test/run-subagent.test.mjs` × 3 parallel: 263/263 pass each, #126 pass. Full `setsid npm test`: tests=1998 pass=1996 fail=0 skipped=2, duration_ms=324339.

## 2026-12-16 — Harden #126 queued-wait test, changelog HTML, spinner assertion

Branch: `cursor/harden-queued-wait-test-f9bc` from `591eef4`.

- Confirmed the #126 flake against the code: `runSubagent` returns `status: starting` and does not await `work()`; `ctx.queue.create` is later in `setup()`. Not a product bug. The test waited only until the third id was queued, then required that id to be `2 ahead`.
- Test now waits until each of the three list blocks includes `waiting for a free machine slot (1 running on the pro plan)`, then asserts someone is `2 ahead` and `wait` on all three shows the reason.
- `site/docs/changelog.html` Unreleased socket bullet now matches `changelog.md` (symlink / non-directory / other-owner / leftover file). Other Unreleased bullets already matched.
- Spinner test: after `\e[K\e[?25h`, only ANSI/whitespace until `✔`/`[`. Proof: `printf x` after `spin_stop` still passes the old regex and fails the new one. Clean run passes both.
- This VM's global git insteadOf rewrite injects an access-token host prefix on GitHub remotes, so two origin-base tests hit real GitHub. Loops and `npm test` use `GIT_CONFIG_GLOBAL=/tmp/cc-test-gitconfig` and `GIT_TERMINAL_PROMPT=0`. `npm test` inside tmux hung on `install.test.mjs` (controlling TTY); `setsid -w npm test` matches #229 and finishes.
- Whole-file `test/run-subagent.test.mjs` loops (6 parallel workers, own TMPDIR each, ~220–280s/run under load):
  - Unfixed (`591eef4`): 2 sequential + 30 parallel = 32 runs. **#126 fail = 0** (did not reproduce). 1 unrelated fail: `a coordinator at max depth is refused before any sandbox`.
  - Fixed (`4419684`): 30 parallel runs. **#126 fail = 0**. 5 unrelated fails, all the same coordinator-max-depth test (12-way load with the before loop).
- Isolated #126 test after the fix: pass, 436ms. Spinner test: pass, 1.1s. Spinner proof: `printf x` after `spin_stop` passes the old regex, fails the new one.
- Full `setsid npm test` Linux Node v22: tests=1998 pass=1996 fail=0 skipped=2 (microsandbox / self-hosted live). duration_ms=330471. `npm pack --dry-run`: cloudycloud@0.7.4, 80 files.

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

- Uniform command line (0.10.0): two agents that had never seen the tool tried setup and 12 daily jobs from the help text alone. Fixed what misled them: mixed command names, wrong options that were ignored or exited 1, `list`/`ls` and `stop`/`rm`, `setup` naming `./install.sh`, `on` reporting success with no key saved, no health check for scripts (`doctor --json`, `on --status`), and a used-up Claude account whose advice was to retry.
