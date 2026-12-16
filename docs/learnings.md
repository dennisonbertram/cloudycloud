# Project learnings

Facts that keep being true across tasks. Details of one change live next to that work under `docs/engineering/`.

- **V8 `JSON.stringify` is recursive.** `JSON.parse` of 10000 nested arrays succeeds on Node v22; stringify throws `RangeError` around depth 5000. An iterative JS walker (`mapStrings`) does not make later `JSON.stringify` safe. Tool-use events must serialise without the C++ call stack. That is a different bug from `redactLine`'s stringify-fallback leak (escaped secrets in the stored JSONL line).
- **A 4 KB truncated preview is not a redaction proof.** A secret at the leaves of a deep tree sits past `INPUT_MAX`. Assert redaction on the full serialised payload (`redactText`, not length-capped `redact`).
- **Redaction fallback is a security boundary.** Invalid JSON must decode `\uXXXX` before raw-text redaction. Valid JSON that overflows `JSON.stringify` (~5000 nested arrays in V8) must be re-stringified with an iterative writer: decoding `\uXXXX` in place turns control characters into literals, which drops the JSONL record.
- **Do not use `stat -f` with a GNU fallback.** GNU `stat -f` is `--file-system` and succeeds. Use `fs.statSync(path).mode & 0o777` when a test needs a file mode on macOS and Linux.
- **Do not hard-code `en_US.UTF-8` in tests.** Many Linux images only have `C.UTF-8` / `C.utf8`. Pick an installed UTF-8 locale, or skip with a message. Bash multibyte wordmarks split if the locale cannot be set.
- **Check how you will know a change is broken before choosing an approach.** Record the command, not only the intent.
- **Never mark an unrun test as passing.** Opt-in live checks (microsandbox, self-hosted, real providers) are NOT RUN, never PASS.
- **`HOME=/` is not a tilde prefix.** `bin/cloudy-cloud --version` skips shortening when home is `/`. Tests that set HOME to `dirname(repo)` break if the repo is `/workspace`.
- **Redirected `node --test` is TAP.** Grep for `ℹ tests` misses counts; also parse `# tests`.
- **macOS Unix sockets are 104 bytes including NUL.** `os.tmpdir()` plus `cc-<8>-<28>/s` is usually safe (~90 bytes under `/var/folders/…/T`). Nested TMPDIR (test `tmp-cleanup.mjs`, IDEs) overflows; Node then `listen`s without creating the file and `chmod` is ENOENT. Fall back to `/tmp`, as the SSH control socket already does. `/tmp/cc-<8>-<28>/s` is 47 bytes, so a hashed `/tmp/cc-<16>` name is unused.
- **`chmodSync` follows symlinks.** Private socket dirs must `lstat` first and chmod only through `open(O_NOFOLLOW|O_DIRECTORY)` + `fchmod`. Otherwise a squat in `/tmp` chmod's the target, then refuses. Another user's dir should say it is owned by someone else, not a bare `EPERM`.
- **`rmdir` of an owned socket dir must still ignore `ENOTEMPTY`.** Finder `.DS_Store` (and other leftover files) must not stop a named session from starting. Unlink `<dir>/s` only when the parent is a real directory we own; otherwise `rmSync` of `s` is `ENOTDIR` on a file or `EACCES` through a squat symlink.
- **Spinner elapsed time is bash `SECONDS`, an integer.** After `sleep 1`, `SPIN_T` is usually `1s` and can be `2s` on a loaded runner. Assert `\d+s` on the result line, not a fixed second count.
- **`#126` queue-list can flake under `node --test` parallelism.** Extra live agents from other files reorder `listAgents`, so the third start is not `2 ahead`. Same SHA can pass the other seven GHA jobs.
