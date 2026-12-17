# Coordinator max-depth test flake

Branch: `cursor/max-depth-flake-1db6` from `1e7baac` (#230). No push to main, no merge, no npm publish, no tags or GitHub releases.

## Checks that prove it

| Check | How we know it is not broken |
| --- | --- |
| Max-depth refusal | `node --test --test-name-pattern 'a coordinator at max depth' test/run-subagent.test.mjs` passes. A coordinator at `CLOUDY_CLOUD_DEPTH=3` is an error matching `maximum depth of 3` and `created.length` stays 0. Temporarily skipping the refusal at `src/run-subagent.mjs:1598` makes `r.isError` undefined; the test fails at the first assertion. Reverted (`git diff -- src/run-subagent.mjs` empty). |
| Forced race | The test holds the worker's `createSandbox` until the coordinator sandbox exists, so `created.at(-1)` is the worker (`CLOUDY_CLOUD_DEPTH` unset). The coordinator is identified by `envs.CLOUDY_CLOUD_DEPTH === '3'` and `open.get(id).envs`. Restoring `assert.equal(x.created.at(-1).envs.CLOUDY_CLOUD_DEPTH, '3')` with that gate fails (`undefined !== '3'`). |
| Whole-file load | `test/run-subagent.test.mjs` only, isolated gitconfig (`GIT_CONFIG_GLOBAL=/dev/null`), 8 parallel workers each with its own `TMPDIR`: **30/30 pass**, 263/263 each, max-depth fail = 0. Unfixed natural loops: 1/32 on `591eef4`, 5/30 on the first #230 push. |

## Cause

Not a product bug. `runSubagent` returns `status: starting` and does not await `work()`. `createSandbox` runs later, after git snapshot work, and `setup()`'s `created` list is every sandbox in creation order.

The test started a worker (no wait), then a coordinator at depth 2, waited only for the coordinator, and asserted `x.created.at(-1).envs.CLOUDY_CLOUD_DEPTH === '3'`. Under load the coordinator sandbox is often created first (the worker's `work()` is still in snapshot or waiting on `index.lock`). The last `created` entry is then the worker, whose env has no depth. That is the same start-before-sandbox ordering as the #126 queue-list flake.

The refusal path at `src/run-subagent.mjs:1598` is before any sandbox and was not the failing line. The flake was the later `created.at(-1)` assertion.

## What changed

**`test/run-subagent.test.mjs`:** keep the refusal assertions. Gate the worker's sandbox create until the coordinator sandbox exists (the race that flaked). Assert the coordinator by env and by `open.get(id)`, and that `created.at(-1)` is the worker. Wait for the worker, then `killAll`.

Product code is unchanged.

## What this does not claim

Live providers, Mac Studio, and `checks/*.sh` (not in this repo) are unchanged. This is not an npm release.
