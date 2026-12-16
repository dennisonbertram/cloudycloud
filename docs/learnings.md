# Project learnings

Facts that keep being true across tasks. Details of one change live next to that work under `docs/engineering/`.

- **Redaction fallback is a security boundary.** If `JSON.parse` or `JSON.stringify` throws, raw-text redaction must decode JSON `\uXXXX` (and similar encodings) before matching secret shapes. An iterative JSON walker does not help when stringify itself overflows (~5000 nested arrays in V8).
- **Do not use `stat -f` with a GNU fallback.** GNU `stat -f` is `--file-system` and succeeds. Use `fs.statSync(path).mode & 0o777` when a test needs a file mode on macOS and Linux.
- **Do not hard-code `en_US.UTF-8` in tests.** Many Linux images only have `C.UTF-8` / `C.utf8`. Pick an installed UTF-8 locale, or skip with a message. Bash multibyte wordmarks split if the locale cannot be set.
- **Check how you will know a change is broken before choosing an approach.** Record the command, not only the intent.
- **Never mark an unrun test as passing.** Opt-in live checks (microsandbox, self-hosted, real providers) are NOT RUN, never PASS.
- **`HOME=/` is not a tilde prefix.** `bin/cloudy-cloud --version` skips shortening when home is `/`. Tests that set HOME to `dirname(repo)` break if the repo is `/workspace`.
- **Redirected `node --test` is TAP.** Grep for `ℹ tests` misses counts; also parse `# tests`.
