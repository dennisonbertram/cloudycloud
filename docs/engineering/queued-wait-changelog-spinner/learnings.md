# Learnings: queued-wait flake, changelog HTML, spinner assertion

## Assumptions that were wrong

1. **Waiting until the third `start()` id is queued is enough to freeze queue order.** `runSubagent` returns the id while `a.status` is still `'starting'`. `work()` → `setup()` does `git stash create` / bundle on the shared test repo, then `ctx.queue.create`. The third agent can reach the queue before the second, especially when the second hits `index.lock` and retries.
2. **`c` is last in line because it was started last.** Queue order is arrival at `createStartQueue`, not `start()` return order. Asserting `${c} … 2 ahead` is the flake. The intent is that every *queued* agent shows why it waits.
3. **The second agent showing `starting` means the queue granted it a slot.** `liveCount` is `() => 1` and `maxRunning` is `() => 1`, so nobody is granted. `starting` is the status set at registration, before `queue.create` sets `queued`.
4. **This Cloud Agent's `git` is a clean test git.** A global `url.*.insteadOf` rewrite injects a GitHub access-token host prefix, which wins over the test's local fake-GitHub insteadOf. Two origin-base tests then hit real GitHub (`Repository not found`). Isolate with `GIT_CONFIG_GLOBAL` pointing at a gpgsign-off file and no url rewrites. Not a product bug; GitHub Actions does not have that rewrite.
5. **`assert.match(last, /\e[K\e[?25h/)` means nothing prints after `spin_stop`.** That sequence is a prefix. `printf x` after `spin_stop` still matches. Require that only ANSI/whitespace follow until the `✔`/`[ok]` mark.

## How we checked

- Read `runSubagent` return (`status: starting`, `work()` not awaited) vs `queue.create` in `setup()`.
- Isolated #126 test after the wait-loop change. After the review: `queued, ${ahead + 1} ahead` in `queuedText` produced list ahead counts `[0, 2, 3]` (still contains `2 ahead` elsewhere); the new per-entry `{0,1,2}` assertion failed. Reverted; focused test passed.
- Spinner proof: clean run passes old and new regexes; `spin_stop; printf x; ok` passes old, fails new.
- Whole-file loops of `test/run-subagent.test.mjs` with isolated gitconfig, 6 workers × own TMPDIR (counts in the PR / `docs/dev-log.md`). Unfixed: 32 runs, 0 #126 fails (did not reproduce). Fixed: 30 runs, 0 #126 fails. Unrelated flake under that load: `a coordinator at max depth is refused before any sandbox` (1/32 unfixed, 5/30 fixed).
- Full `setsid npm test` on this Linux box with isolated gitconfig: 1998 tests, 1996 pass, 0 fail, 2 skipped (`CLOUDY_CLOUD_IT_MSB=1`, `CLOUDY_CLOUD_IT_SSH=1`).
