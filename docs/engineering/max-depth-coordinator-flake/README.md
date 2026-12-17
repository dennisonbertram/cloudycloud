# Coordinator max-depth test flake

Branch: `cursor/max-depth-flake-1db6` from `1e7baac` (#230). No push to main, no merge, no npm publish, no tags or GitHub releases.

## Checks that prove it

| Check | How we know it is not broken |
| --- | --- |
| Max-depth refusal | `node --test --test-name-pattern 'a coordinator at max depth' test/run-subagent.test.mjs` passes. A coordinator at `CLOUDY_CLOUD_DEPTH=3` is an error matching `maximum depth of 3` and `created.length` stays 0. Temporarily skipping the refusal at `src/run-subagent.mjs:1598` makes `r.isError` undefined; the test fails at the first assertion. Reverted (`git diff -- src/run-subagent.mjs` empty). |
| Slow worker | Delaying the worker's `createSandbox` by 1.5s before the hold, after the hold, or with no hold: focused test **3/3 pass** each. The coordinator is identified by `envs.CLOUDY_CLOUD_DEPTH === '3'` and `open.get(id)`; the worker by `open.get(workerId)`. `created.at(-1)` is not asserted (it is whoever finished last). |
| Hold timeout | Skipping `releaseWorker` on the coordinator sandbox: focused test **fails in ~5.3s** with `coordinator sandbox was not created within 5000ms; worker createSandbox is still held` (not `waitAgents`' ~120s). Reverted. |
| Whole-file load | `test/run-subagent.test.mjs` only, isolated gitconfig (`GIT_CONFIG_GLOBAL=/dev/null`), 8 parallel workers each with its own `TMPDIR`. This follow-up: **16/16 pass**, 263/263 each, max-depth fail = 0 (01:44:48Z–01:52:25Z). Earlier on `84e5ddb`: 30/30. Unfixed natural loops: 1/32 on `591eef4`, 5/30 on the first #230 push. |

## Cause

Not a product bug. `runSubagent` returns `status: starting` and does not await `work()`. `createSandbox` runs later, after git snapshot work, and `setup()`'s `created` list is every sandbox in creation order.

The test started a worker (no wait), then a coordinator at depth 2, waited only for the coordinator, and asserted `x.created.at(-1).envs.CLOUDY_CLOUD_DEPTH === '3'`. Under load the coordinator sandbox is often created first (the worker's `work()` is still in snapshot or waiting on `index.lock`). The last `created` entry is then the worker, whose env has no depth. That is the same start-before-sandbox ordering as the #126 queue-list flake.

The first fix still asserted `created.at(-1)` was the worker after waiting only for the coordinator. Delaying the worker's `createSandbox` by 1.5s (before or after the hold) made `created.at(-1)` the coordinator (`'3' !== undefined`). A hold with no timeout stalled `waitAgents` (~120s) if the coordinator never created a sandbox.

The refusal path at `src/run-subagent.mjs:1598` is before any sandbox and was not the failing line.

## What changed

**`test/run-subagent.test.mjs`:** keep the refusal assertions. Gate the worker's sandbox create until the coordinator sandbox exists (the race that flaked), with a 5s timeout that rejects with a clear error and `clearTimeout` on release. Await the gate, then wait for both agents. Identify the coordinator by env and `open.get(id)`, the worker by `open.get(workerId)`. Do not assert `created.at(-1)`.

Product code is unchanged.

## What this does not claim

Live providers, Mac Studio, and `checks/*.sh` (not in this repo) are unchanged. This is not an npm release. The first `3a5db5d` push job `test (ubuntu-latest, node 22)` failed on `session-transport` (`Named session "shared" owner did not open its private socket`); the matching pull_request job on that SHA passed, as did main at `1e7baac`. That test is outside this change.
