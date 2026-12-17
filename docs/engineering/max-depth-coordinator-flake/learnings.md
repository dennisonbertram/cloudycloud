# Learnings: coordinator max-depth test flake

## Assumptions that were wrong

1. **`x.created.at(-1)` after `wait([coordinatorId])` is the coordinator sandbox.** `created` is chronological create order for every agent on those `deps`. `runSubagent` returns before `createSandbox`. A worker started earlier can still be in `git stash create` / bundle work when the coordinator sandbox is created; the worker then lands last.
2. **The flake is the max-depth refusal at `src/run-subagent.mjs:1598`.** That path does not create a sandbox and does not race. Skipping it fails the first assertions (`r.isError`). The load failures were `undefined !== '3'` on `created.at(-1).envs.CLOUDY_CLOUD_DEPTH`.
3. **Serial tests in one file cannot race two agents.** They can: this test starts a worker and a coordinator without waiting for the worker's sandbox. Parallel whole-file processes make scheduling worse; they are not required for the race.

## How we checked

- Read `runSubagent` (return at `status: starting`, `work()` not awaited), `setup()` (`createSandbox` after snapshot), and the test's `created.at(-1)` assertion.
- Forced the slow worker-create path in the test. Old assertion `created.at(-1).envs.CLOUDY_CLOUD_DEPTH === '3'` failed (`undefined !== '3'`). Fixed identification passed on the same path.
- Mutated the refusal to `if (false && …)`: focused test failed `r.isError` (`undefined !== true`). Reverted. `git diff -- src/run-subagent.mjs` empty.
- Whole-file loops and full `setsid -w npm test` with isolated gitconfig: counts in `docs/dev-log.md` (30/30 file runs; suite 1998/1996/0/2).
