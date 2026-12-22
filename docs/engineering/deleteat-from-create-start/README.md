# Deletion deadline starts when machine creation starts

Branch: `cursor/deleteat-from-create-start-c875` from `9742d30` (main after #233, which includes #234). Test-only lock of the `src/run-subagent.mjs` deadline origin from #234. No push to main, no merge, no npm publish, no tags or GitHub releases.

## What #234 changed

`a.deleteAt` is `createdFrom + deleteAfterSeconds * 1000`, and `createdFrom` is `Date.now()` taken immediately before `createSandbox`. Before #234 it was `Date.now()` after `createSandbox` returned. A secrets wait (Instabox, up to 3 minutes) must count against the machine's lifetime.

## How we know it is broken

The existing 6-hour deadline test allows 60 s of slack around `Date.now()`, so reverting the #234 line still leaves all ~2000 tests passing.

| Check | Broken if |
| --- | --- |
| New test | `node --test --test-name-pattern 'the deletion deadline is counted from when machine creation starts' test/run-subagent.test.mjs` fails. |
| Revert proof | Restoring `a.deleteAt = Date.now() + deleteAfterSeconds * 1000` (after `createSandbox`) makes that test fail; restoring `createdFrom` makes it pass. No real sleep: `Date.now` is stubbed and jumps 90 s inside `createSandbox`. |

## What changed

- **`test/run-subagent.test.mjs`:** stub `Date.now`, advance 90 s inside `createSandbox`, assert `deleteAt === createBegan + 6h` and not `createBegan + 90s + 6h`.
- **README / RUNBOOK:** the 6-hour deadline is counted from creation start, not finish.

## Revert proof (not committed)

Focused command:

```
node --test --test-name-pattern 'the deletion deadline is counted from when machine creation starts' test/run-subagent.test.mjs
```

Revert (local only): `a.deleteAt = Date.now() + deleteAfterSeconds * 1000;`

On current `createdFrom` (pass, 366 ms):

```
# tests 1
# pass 1
# fail 0
# duration_ms 366.389915
EXIT:0
```

After revert (fail, 347 ms): expected `1700021600000` (`createBegan + 6h`), actual `1700021690000` (`createBegan + 90s + 6h`).

```
not ok 1 - the deletion deadline is counted from when machine creation starts, not when it finishes
    deadline starts when createSandbox is called, before it returns
    + actual - expected
    + 1700021690000
    - 1700021600000
# tests 1
# pass 0
# fail 1
# duration_ms 346.978337
EXIT:1
```

After restore (pass, 348 ms): `# tests 1` `# pass 1` `# fail 0` `EXIT:0`. `git diff -- src/run-subagent.mjs` empty.

## Gate results (this VM, Linux Node v22)

- `setsid -w npm test` with empty `GIT_CONFIG_GLOBAL`: tests=2003 pass=2001 fail=0 skipped=2. duration_ms=326966. EXIT:0.
- `npm pack --dry-run`: `cloudycloud@0.7.5`, filename `cloudycloud-0.7.5.tgz`, 80 files.

No test-suite docs section 13 in this repo; these are the documented pre-release checks (full suite + pack dry-run).

## What this does not claim

Live Instabox secrets-wait timing is unchanged. This is not an npm release.
