# Learnings: deletion deadline from create start

## Assumptions that were wrong

1. **The 6-hour deadline test already covers #234.** It allows 60 s of slack. `createSandbox` in that test returns in well under a second, so `Date.now()` before vs after create is inside the slack.
2. **Injecting `deps.now` is the right seam.** The reverted line is `Date.now() + ttl` after `createSandbox`. A clock only the new line reads would pass a revert. The test has to control the same `Date.now` both lines use (the same stub pattern as the provider-retry deadline test in this file).

## How we checked

- Read `src/run-subagent.mjs` around `createdFrom` and `a.deleteAt`.
- Temporarily restored the pre-#234 assignment, ran the new test (fail), restored `createdFrom` (pass). Both outputs are in the PR description. The revert was not committed.
