# Learnings: deep tool_use serialisation

## Assumptions that were wrong

1. **`mapStrings` being iterative meant deep tool-use events were safe.** `mapStrings` is only the `redactLine` walker. `toolUse` still called V8 `JSON.stringify`, which overflows around depth 5000 and takes `normalise` down with it.
2. **`JSON.parse` of 10000 nested arrays would fail.** On Node v22 it succeeds at every probed depth. The overflow is stringify.
3. **Checking the truncated `input` field is enough to prove a buried secret was redacted.** `INPUT_MAX` is 4096 characters. A secret at the bottom of 5000 nested arrays sits past that cut, so the preview can look clean even if redaction never ran. Prove redaction on the full `jsonText` string, and put a second secret in the first field so the preview has to redact too.
4. **Catching `RangeError` from `JSON.stringify` is as robust as always walking iteratively.** `toolUse` is already several frames into `normalise` → `forEach` → `flatMap`. Remaining stack varies. An iterative walker does not depend on it.

## How we checked

- Isolated `JSON.parse` / `JSON.stringify` at 1000–10000 before changing code.
- Reviewer scripts `deep-tooluse.mjs` and `deep-variants.mjs` on main (throw) and on this branch (events kept).
- `node --test test/stream.test.mjs`, then full `npm test`.
- This VM's git `url.*.insteadOf` rewrite injects an access-token host prefix on GitHub remotes, so `REPO_RE` and `cloud`'s origin regex fail locally; GitHub Actions does not have that rewrite. `yn()` reads `/dev/tty`, so `npm test` in tmux hangs on `setup_claude` unless `setsid` drops the controlling TTY.
- `sleep 1` plus bash `SECONDS` can yield `SPIN_T=2s` on a slow macOS runner (CI run 49889027612). The spinner test should match `\d+s`, not `1s`.
