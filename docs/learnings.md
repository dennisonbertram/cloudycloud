# Project learnings

Facts that keep being true across tasks. Details of one change live next to that work under `docs/engineering/`.

- **V8 `JSON.stringify` is recursive.** `JSON.parse` of 10000 nested arrays succeeds on Node v22; stringify throws `RangeError` around depth 5000. An iterative JS walker (`mapStrings`) does not make later `JSON.stringify` safe. Tool-use events must serialise without the C++ call stack. That is a different bug from `redactLine`'s stringify-fallback leak (escaped secrets in the stored JSONL line).
- **A 4 KB truncated preview is not a redaction proof.** A secret at the leaves of a deep tree sits past `INPUT_MAX`. Assert redaction on the full serialised payload (`redactText`, not length-capped `redact`).
- **Check how you will know a change is broken before choosing an approach.** Record the command, not only the intent.
- **Never mark an unrun test as passing.** Opt-in live checks (microsandbox, self-hosted, real providers) are NOT RUN, never PASS.
