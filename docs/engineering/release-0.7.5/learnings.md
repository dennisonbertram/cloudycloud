# Learnings — 0.7.5 release-prep

- **Unreleased already had #232.** On `710553b` the named-session Unreleased bullet already included startup grace and early-exit. Moving the heading is enough; a second bullet would duplicate.
- **Kickoff date can lag the calendar.** The task named 2026-12-16; #232 merged 2026-12-17 and the prep ran that day. Date the release with the calendar day of the prep.
- **README can lag STATUS on self-hosted.** STATUS records the 2026-11-26 Studio Docker/SSH check (synthetic credentials, including coordinator snapshot and sibling workers). README still said coordinators had not been run on a Mac Studio.
- **Do not run `site/build-md.py` for a version bump.** It rewrites every page `.md`, sitemap `LASTMOD`, and historical changelog apostrophes. 0.7.3 and 0.7.4 patched the same seven files by hand.
