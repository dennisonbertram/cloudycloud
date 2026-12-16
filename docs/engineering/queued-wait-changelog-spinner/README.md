# Harden #126 queued-wait test, changelog HTML, spinner assertion

Branch: `cursor/harden-queued-wait-test-f9bc` from `591eef4`. No push to main, no merge, no npm publish, no tags or GitHub releases.

## Checks that prove each item

| Item | How we know it is not broken |
| --- | --- |
| #126 test | `node --test --test-name-pattern 'every queued agent shows why it waits' test/run-subagent.test.mjs` passes. The wait loop now requires **every** started id to show `waiting for a free machine slot (1 running on the pro plan)` in its own list block before asserting, so a late `queue.create` cannot leave the second agent as `starting` while the third is already queued. Whole-file loops: unfixed 32 runs, 0 #126 fails (did not reproduce); fixed 30 runs, 0 #126 fails. |
| Changelog HTML | Unreleased socket bullet in `site/docs/changelog.html` matches `site/docs/changelog.md`: symlink / non-directory / other-owner refusal, leftover `.DS_Store`. Other Unreleased bullets already matched. |
| Spinner assertion | `node --test --test-name-pattern 'the spinner leaves no stray' test/install.test.mjs` passes. A `printf x` between `spin_stop` and `ok` fails the new regex and still passes `/\u001b\[K\u001b\[\?25h/`. |

## What changed

- **`test/run-subagent.test.mjs`:** `runSubagent` returns with `status: 'starting'` at `src/run-subagent.mjs:1674` and kicks off `work()` without awaiting it. `ctx.queue.create` (which sets `queued`) is later, after git snapshot work. The old test waited only until the third id was queued, then required that id to be `2 ahead`. If the second start reached the queue after the third, list showed `starting` and `1 ahead`. Product behaviour is correct. The test now waits until each of the three list blocks includes the machine-slot reason, then checks that someone is `2 ahead` and that `cloud_agent_wait` on all three reports the same reason.
- **`site/docs/changelog.html`:** Unreleased named-session socket bullet now includes the squat/leftover sentences from the markdown.
- **`test/install.test.mjs`:** After cursor restore, only ANSI and whitespace may appear before the result mark.

## What this does not claim

Not a product bug in the start queue. Live providers, Mac Studio, and `checks/*.sh` (not in this repo) are unchanged. This is not an npm release.
