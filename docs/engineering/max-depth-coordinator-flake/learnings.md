# Learnings: coordinator max-depth test flake

## Assumptions that were wrong

1. **`x.created.at(-1)` after `wait([coordinatorId])` is the coordinator sandbox.** `created` is chronological create order for every agent on those `deps`. `runSubagent` returns before `createSandbox`. A worker started earlier can still be in `git stash create` / bundle work when the coordinator sandbox is created; the worker then lands last.
2. **The flake is the max-depth refusal at `src/run-subagent.mjs:1598`.** That path does not create a sandbox and does not race. Skipping it fails the first assertions (`r.isError`). The load failures were `undefined !== '3'` on `created.at(-1).envs.CLOUDY_CLOUD_DEPTH`.
3. **Serial tests in one file cannot race two agents.** They can: this test starts a worker and a coordinator without waiting for the worker's sandbox. Parallel whole-file processes make scheduling worse; they are not required for the race.
4. **Forcing coordinator-first and then asserting `created.at(-1)` is the worker is enough.** The worker sandbox may still not exist after `wait([coordinator])`. A 1.5s delay on the worker's `createSandbox` (before or after the hold) makes `created.at(-1)` the coordinator (`'3' !== undefined`). Identify by id/env; wait until both sandboxes exist if you need both; do not assert create order.
5. **A hold without a timeout fails at `waitAgents`.** If the coordinator never creates a sandbox, the worker stays parked and the test stalls ~120s. Give the hold its own few-second timeout and `clearTimeout` on release.

## How we checked

- Read `runSubagent` (return at `status: starting`, `work()` not awaited), `setup()` (`createSandbox` after snapshot), and the test's `created.at(-1)` assertion.
- Forced the slow worker-create path in the test. Old assertion `created.at(-1).envs.CLOUDY_CLOUD_DEPTH === '3'` failed (`undefined !== '3'`). Fixed identification passed on the same path.
- Mutated the refusal to `if (false && …)`: focused test failed `r.isError` (`undefined !== true`). Reverted. `git diff -- src/run-subagent.mjs` empty.
- Delay worker `createSandbox` 1.5s before hold, after hold, and with no hold: focused test 3/3 pass each. Skip coordinator `releaseWorker`: fail in ~5.3s with the hold timeout message. Reverted delays and skip.
- Whole-file loops and full `setsid -w npm test` with isolated gitconfig: counts in `docs/dev-log.md`.
