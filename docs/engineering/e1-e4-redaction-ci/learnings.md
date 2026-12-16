# Learnings: E1–E4

## Assumptions that were wrong

1. **The 0.7.3 iterative `mapStrings` already closed the deep-nesting leak.** It only closed the JS-walker stack overflow. V8 `JSON.stringify` is still recursive. On this Node v22, parse+stringify succeed at depth 4000 and stringify throws at 5000, 6000, and 10000. The leak is the catch path, not the walker.
2. **`JSON.parse` of 10000-deep arrays would fail.** It succeeded in isolation at every probed depth. The overflow is stringify, then the fallback.
3. **This Linux box matches the diagnostic environment's locales.** The write-up said only C, C.utf8, and POSIX. This environment also has `en_US.utf8`. The banner test still hard-coded `en_US.UTF-8`, which is a different name, so the portable fix remains necessary for CI images that do not generate `en_US.UTF-8`.
4. **GNU `stat -f %Lp` would fail and fall through to `stat -c`.** On GNU coreutils `-f` is `--file-system` and exits 0, so the `||` fallback never runs.
5. **`--version` tilde test assumes the repo is not `/<name>`.** The launcher refuses `HOME=/` as a tilde prefix. A checkout at `/workspace` sets the test's HOME to `/`; expect the unshortened path in that case.
6. **`node --test` writes TAP when stdout is not a TTY.** Growth checks that grep spec-reporter `ℹ tests` lines look like total failure on redirected runs. Parse `# tests` as well.
7. **GitHub Actions default checkout is shallow (`fetch-depth: 1`).** `toolBundle` of HEAD then cannot be `git fetch`ed into a coordinator sandbox (`Failed to traverse parents`). CI must use `fetch-depth: 0`. The same failure hits a user who cloned with `--depth 1`.
8. **Decoding `\uXXXX` on a parsed line is not a safe stringify fallback.** It turns `\u001b` / `\u000a` into literals, so `normalise` drops the record. Parsed values need an iterative JSON writer; unicode-decode is only for invalid JSON.
9. **macOS CI named-session failures were one cause:** Unix socket path 114 bytes (`/private/var/folders/…/T/cc-test-XXXXXX/cc-<8>-<28>/s`). `listen` returns without creating the file; `chmod` is ENOENT; `cloudycloud run` says the owner did not open its private socket. Default user TMPDIR is ~90 bytes and fine; nested TMPDIR is not. Product falls back to `/tmp`.
10. **Node 22-only cancel test** (`working` vs `cancelled`) is a race: cancel can land before the retry sleep starts. Poll `cancelTask` until it reports cancelled. Unrelated to sockets.
11. **`chmodSync` follows a symlink.** `ensurePrivateSocketDir` used to mkdir, chmod, then lstat. A planted symlink to a 755 dir we own is flipped to 700, then refused as not a directory. lstat first; chmod only via `open(O_NOFOLLOW|O_DIRECTORY)` + `fchmod`. On this Node, `open` of a symlink with those flags is `ENOTDIR`, not `ELOOP`.
12. **Hashed `/tmp/cc-<16>` socket fallback is unreachable.** `dirName` is always 40 bytes (`cc-<8>-<28>`). `/tmp/<40>/s` is 47 bytes, under Darwin 103 and Linux 107. The third candidate was dead code.
13. **Ignoring only `ENOENT` on rmdir of the socket dir is a start-blocking regression.** The old `clearStale` also ignored `ENOTEMPTY`. After the squat-safe rmdir, a leftover `.DS_Store` (Finder) in an owned dir made `serveNamedSession` and `startNamedSession` throw `ENOTEMPTY` on every retry. `ENOTEMPTY` is non-fatal again; symlink / non-dir / other-owner still skip rmdir and are refused later. Unlink `<dir>/s` only when `lstat` says the parent is a directory we own, or `rmSync` of `s` follows a planted symlink (`EACCES`) or hits `ENOTDIR` when the path is a regular file.

## How we checked

- Direct `redactLine` probe (same depths as `checks/09-security.sh`) before and after the fix.
- Isolated `JSON.parse` / `JSON.stringify` at 3000–10000 to split walker vs stringify.
- Invalid JSON containing `\u0073k-ant-…` and a fully `\uXXXX`-escaped token.
- Focused `node --test` files, then the full suite under `env -i` via `checks/01-unit-tests.sh`.
- Reviewer squat scripts: symlink to a 755 dir we own was chmod'd to 700 on `3cc050f`; after the fix the target stays 755 and the session refuses. `/tmp/cc-<8>-<28>/s` is 47 bytes.
