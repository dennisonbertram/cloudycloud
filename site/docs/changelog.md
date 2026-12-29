# Changelog

> Release history for Cloudy Cloud (cloudycloud on npm), from 0.1.0 through 0.15.0.

Source: https://cloudycloud.tech/docs/changelog.html

Every published release of [`cloudycloud` on npm](https://www.npmjs.com/package/cloudycloud). Upgrade anytime with `npm install -g cloudycloud@latest`.

## 0.15.0 — 2026-12-29

- **Agents start the real work straight away.** `cloud_agent_capabilities` opens with whether Cloudy Cloud is ready and what has already worked in your repository. The bundled skills no longer have agents ask you about the GitHub token or the cost of default machines. Write access to GitHub is tested while a machine starts, before any model runs.
- **Agents keep working past a Claude usage limit.** Save several Claude accounts with `cloudycloud accounts add`. `cloudycloud accounts import` takes the list from Claw Router and asks for one sign-in each. When an agent reaches the session or weekly limit of its account, the same conversation goes on with the next account, on the same machine and with the same files. New agents start on the account with the most room, by the reading of Claw Router if it is installed.
- **Claude Code asks before it leaves a machine running.** A session that is about to finish while its own cloud agents sit idle is held once and told which ones to stop or explain. Run `cloudycloud on` again to add this to plain `claude` sessions.
- **Idle agents stop after 10 minutes** instead of 60. Their work is saved and pushed first, and the machine is kept if that fails. An agent that shows no new step for 30 minutes is stopped the same way.
- **Failed clean-ups are tried again.** A machine that could not be deleted is tried again every minute. Work that could not be saved is tried again every 10 minutes, and the machine is deleted as soon as it is safe.
- The start check also names rented servers that still cost money. Stopping a coordinator now says that its workers keep running until their own deadline.
- **Idle agents are named.** The readiness check lists the agents started from your computer that sit idle, and every result and every stop names the ones still costing money. The start check does the same for work that shows no progress. The skills check at the start and at the end of a job, stop their own idle agents and tell you about the others.
- **`cloudycloud exec` and `cloud_exec` work with large repositories.** When the git history is too big to send, only the latest files are sent, and the result says so. Uploads over a provider's file limit are sent in parts.
- `cloud_exec` takes a normal shell line as `command`. Installed packages such as `node_modules` no longer keep its machine running.
- The files that carry a command and your code to an exec machine are removed before the command starts.
- `--files-out` refuses a path that runs through a file before a machine starts.

## 0.14.0 — 2026-12-27

- **Files in and out of a cloud job.** `cloudycloud run --files-in DIR` puts a folder that is not in your repository on the agent's machine before it starts. `--files-out DIR` brings back the files it made for you before the machine is deleted, up to 500 MB and 2,000 files each way. If the copy fails, the machine is kept and the result says what to do.
- **Doctor checks your Claude account.** `cloudycloud doctor` names the account your cloud agents use and says whether its token works, was rejected or is at its usage limit. A token stored as an Instabox secret cannot be tested from your computer, so doctor says how the last Claude job ended.
- Setup tests a new Claude token before it saves it, and names an account that was rejected or is at its limit.
- `cloudycloud host keys` forgets the old account name when you replace the Claude token.

## 0.13.0 — 2026-12-27

- **Four more places to rent servers.** `cloudycloud servers rent` now also works with AWS, Google Cloud, Latitude.sh and Cherry Servers. AWS and Google Cloud rent virtual servers by the second; the other two rent whole physical servers by the hour.

## 0.12.0 — 2026-12-27

- **Five more sandbox services.** Cloud agents can run on Vercel Sandbox, Daytona, Blaxel, Modal and Cloudflare, with your own account at each. `cloudycloud providers add NAME` asks for the key, tests it with one small sandbox, and adds the service to your list.
- **Rent whole servers.** `cloudycloud servers rent` orders a bare-metal server from Vultr, phoenixNAP, Scaleway, OVHcloud or Gcore, sets it up to run many agents, each in its own microVM, and gives it back at the end of its last paid hour. It shows the price and asks first.
- Coding agents can rent servers only up to the amount you set with `cloudycloud servers limit`. It starts at zero.
- `cloudycloud providers` now shows where your keys go, what would stop each provider, and what else you can add. `cloudycloud providers test NAME` tests one again.
- A session no longer stops for good at 200 agents. Your agent asks how many it may start in total, and continues with that number.
- On Boat, a cancelled start now deletes the sandbox it began.

## 0.11.0 — 2026-12-26

- **Skills for every coding agent.** `cloudycloud setup` and `cloudycloud on` now install the Cloudy Cloud skills for Codex, opencode, pi and OMP (`~/.agents/skills`) as well as Claude Code (`~/.claude/skills`).
- **Skills stay current.** After an npm update, the installed skills update themselves the next time a session starts. A skill you edited is kept, and one you deleted stays deleted. `cloudycloud off` removes them.
- The skills now cover all five agents, usage limits, `doctor --json`, `run` and `exec`.

## 0.10.1 — 2026-12-26

- Cloud agents and `cloud_exec` now start from a shallow clone (`git clone --depth 1`). Before, the machine refused the repository with “did not send all necessary objects”.

## 0.10.0 — 2026-12-25

- **Cloud agents in every session of your coding agent.** `cloudycloud on` adds the cloud agent tools to plain `claude`, `codex`, `opencode`, `pi` and `omp`, whichever you have, with permission to use them. `cloudycloud off` removes them. Setup offers it at the end.
- **One consistent command line.** Every message says `cloudycloud` (`cloudy-cloud` still works), the main help starts with what to do first, listing is always `ls`, deleting is always `rm` (`stop` still works for machines and coordinators), and a wrong option always exits with 2.
- `cloudycloud doctor --json` gives every check, the next step and which coding agents have cloud agents on, for scripts and agents. `cloudycloud on --status` prints the last part.
- When the Claude account of your cloud agents reaches its session or weekly limit, the result says so, says when it resets, and says how to go on with another model key.
- When an agent runs `cloudycloud setup`, it gets the exact message to pass on to you. `cloudycloud on` says when a key is still missing.
- `cloudycloud omp` starts OMP (oh-my-pi) as the main session.
- **Setup with one Enter.** A first setup lists what it will do and asks once. It signs you in to Instabox with your browser and creates the API key, does the same for Claude, and uses your GitHub CLI sign-in as the GitHub token. Without `gh`, GitHub's token page opens with the permissions filled in. Answer `n` to choose each step, paste your own keys, or limit the token to some repos.
- The MCP server now tells the session when and how to use cloud agents, so it works without the launcher's prompt.
- The launcher also allows `cloud_exec`, `cloud_agent_explain` and `cloud_agent_activity`, so unattended sessions are not denied them.
- `cloudycloud run` and `exec` use the repository you are in when `--repo` is left out.
- `cloudycloud doctor` checks the setup on every provider, `cloudycloud ls` lists your machines, and `cloudycloud watch` says when no agent is running.
- Clearer next steps: a run that times out gives the `resume` command, a repository without commits says to commit first, and a missing Instabox key is named before other keys.

## 0.9.0 — 2026-12-24

- **Run sandboxes on your own computers.** `cloudycloud host start` turns a Mac with Apple silicon into a host, and `cloudycloud host add NAME CODE` registers it from the computer you work on. Jobs go to the host with the most free slots, then to the next provider in your list. No sandbox service, Docker or Remote Login is needed.
- The worker image is published, so microsandbox downloads it instead of asking you to build it.
- Fixed simultaneous starts on microsandbox cancelling each other when the last slots filled up.

## 0.8.0 — 2026-12-23

- **Tested branches.** `cloud_agent` takes `check`, a command such as `npm ci && npm test` that runs on the worker's machine after the push. A failure goes back to the same worker (2 rounds by default, 5 at most), and the result says passed, failed or not run for one named commit. `cloudycloud run` has `--check`, `--check-rounds` and `--check-timeout`, and exits nonzero unless the check passes.
- **Continue after a lost machine.** With `on_loss: "continue"` (`run --on-loss continue`) a job whose machine is confirmed gone moves once to a new machine, starting from the last commit on its branch, or from its original start if nothing was pushed. When the loss cannot be confirmed, nothing is started, and the result names the last pushed commit and the exact call that starts a copy.
- **More failures move to another provider or machine.** A provider that cannot be reached is skipped with its reason. A machine whose secrets are never applied is deleted, and one replacement is tried.
- **Model fallback during a job.** When the model is not found, overloaded, out of quota or still rate limited after the normal retries, a configured `fallback` with the same agent program, key and host continues on the same machine, files and conversation, once per job.
- **Job history.** `cloudycloud jobs` lists every job with its repo, provider, outcome, reason, branch, duration and estimated cost, plus totals per provider. The files are private to your user and hold no prompt, reply, key or command output. `cloud_agent_result` also answers for jobs of an ended session.
- **One job per request.** Two `cloud_agent` calls with the same `request_id` return one agent and create one machine, also after a restart.
- **Limits.** `max_minutes` (`run --max-minutes`) caps a whole job: its work is pushed and saved, then its machine is deleted. `CLOUDY_CLOUD_MAX_MACHINES` caps the machines of a session; more jobs wait.
- **Unsaved edits are kept.** Before an idle worker is stopped, its uncommitted edits to tracked files are pushed to a rescue branch. If that fails, the machine is kept until its deadline.
- **Several providers.** `cloudycloud providers`, `providers add NAME` and `providers rm NAME` manage the ordered list and refuse pairs that handle keys differently. `CLOUDY_CLOUD_ROUTE=cheapest` tries the lowest known hourly price first. Results have a `route` field that says where a job ran, what was skipped or tried, and why.
- **E2B with keys at its proxy (experimental).** With `CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes`, E2B sandboxes hold placeholders and E2B's network proxy adds each key to requests for its own host, so E2B can be listed after Instabox.
- A "not found" answer from a command no longer deletes a worker's machine by itself. The provider's listing and a new connection must confirm that the machine is gone.
- A run whose worker ran `git fetch` no longer ends as failed with its machine left running: tags that origin also has do not count as unsaved work.

## 0.7.5 — 2026-12-22

- Fixed `normalise` throwing `RangeError` (maximum call stack) on `tool_use` payloads nested about 5000 levels or more. Tool arguments are serialised iteratively, then redacted and truncated as before (`src/stream.mjs`).
- Fixed a stream redaction leak: deeply nested JSON is re-stringified with an iterative writer so escaped secrets cannot leak and the stored line stays valid JSON; invalid JSON still decodes `\uXXXX` before the raw-text fallback (`src/stream.mjs`).
- GitHub Actions runs `npm ci` and `npm test` on macOS and Ubuntu, Node 20 and 22.
- Named-session Unix sockets fall back to `/tmp` when `TMPDIR` would exceed the platform path cap (104 bytes on macOS), so `cloudycloud run` still opens the private socket. Creating that directory now refuses a planted symlink, a non-directory, or a directory owned by another user without changing the target's mode. A leftover file in an owned socket dir (for example `.DS_Store`) no longer stops the session from starting. A newly listening owner also waits a startup grace before idle-exit, so a client delayed on the event loop still finds the socket; a spawned owner that dies before it listens fails promptly instead of waiting the full start timeout (`src/session-transport.mjs`).
- Unit tests for coordinator env-file mode, the setup banner, and `--version` tilde shortening now pass on Linux (portable `fs.stat` mode check; UTF-8 locale picked from those installed; `HOME=/` is not treated as a tilde prefix).
- Workers no longer fail to start when Instabox is slow to apply secrets to a new machine: the wait is now 3 minutes instead of 60 seconds, and the error names the real limit (`src/providers/instabox.mjs`).

## 0.7.4 — 2026-11-30

- Fixed saved Claude sign-ins staying marked “needs sign-in” after you sign in by typing the code straight into a coordinator’s Claude screen. When the coordinator copies the working sign-in back, the mark is now cleared, so new coordinators can use it again (`src/accounts.mjs`).

## 0.7.3 — 2026-11-30

- **Agent-friendly CLI & `--json` output:** added `--json` output to `cloudycloud machines [ls]`, `cloudycloud coordinator ls`, `cloudycloud mcp ls`, and `cloudycloud branches prune`, surfaced `[--json]` across all JSON-capable commands in `--help`, and noted `(alias: cloudycloud)` in top-level usage.
- **Security & adversarial fuzzing fixes:** added an adversarial fuzz suite (`test/fuzz-adversarial.test.mjs`) and fixed 7 edge cases caught across the codebase.
- Blocked case-variant `npm_config_*` variables in the dotenv bridge (`src/env-bridge.mjs`).
- Blocked cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), `0.0.0.0/8`, `*.localhost`, and private IPv6 ranges in MCP URL validation (`src/mcpsync.mjs`), plus octal/hex/shorthand IPv4 and `*.localhost` bypasses in microsandbox egress validation (`src/providers/microsandbox.mjs`).
- Replaced recursive JSON string redaction with an iterative walker (`src/stream.mjs`) so deeply nested JSON cannot overflow the stack and leak unicode-escaped secrets.
- Stripped ANSI escapes before matching coordinator pane states (`src/pane-state.mjs`), fixed sticky `listIncomplete` recovery in multi-provider routing (`src/providers/index.mjs`), and canonicalized symlinked repo roots in `resolveWorkspace` (`src/run-subagent.mjs`).

## 0.7.2 — 2026-11-28

- Completed a two-pass documentation and CLI help audit across the README, runbook, skills, built-in `--help` screens, and docs site.
- Aligned docs with actual code behavior for Instabox proxy-secret enforcement (`key_on_machine_refused`), `CLOUDY_CLOUD_EGRESS_ALLOW` on both `microsandbox` and `e2b`, coordinator peer-messaging ack rules, cross-session profile caps, and Boat/E2B preview links.
- Added missing CLI flags, MCP parameters (`cloud_agent_result`, `cloud_agent_stop` guards), and environment variables to the reference docs and CLI help.
- Restored exact internal identifier names where required (`cloudy-cloud` MCP server entry for `free-pi`, GitHub ruleset name, and the `cloudy-cloud` bin alias).

## 0.7.1 — 2026-11-28

- Standardized user-facing documentation and skills on `cloudycloud` (no hyphen) while keeping the `cloudy-cloud` command alias and runtime config paths intact.
- Sanitized pasted optional provider keys (`PARTICLE_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`) with `clean_paste` in `install.sh`.
- Set `ANTHROPIC_SMALL_FAST_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL` for Anthropic-format profiles (such as `openrouter`).

## 0.7.0 — 2026-11-27

- **Live agent activity:** added `cloudycloud watch`, `cloudycloud statusline` (for Claude Code's status line), the `cloud_agent_activity` MCP tool, and a compact live activity strip in the dashboard with coordinator transcript polling.
- **Zero-image coordinator starts:** `cloudycloud cloud` and `coordinator start` now boot directly from the base template with Remote Control pre-enabled; `coordinator image` is optional.
- **Reusable coordinator Claude accounts:** added `cloudycloud accounts ls|rm|sync` and `--account LABEL` so finished coordinator sign-ins are saved, leased per coordinator, and reused across runs while sharing per-account usage limits.
- Improved Instabox background-job output deduplication and automatic retries when an error lands at the end of a merged log.

## 0.6.0 — 2026-11-26

- **Isolated command execution:** added `cloudycloud exec` and the `cloud_exec` MCP tool to run literal argv commands in a fresh Linux sandbox with no model or GitHub credentials.
- **CLI run and resume:** added `cloudycloud run` and `cloudycloud resume RUN-ID` alongside named sessions (`mcp-server --session NAME`) so separate connections can reconnect to active or cached runs.
- **Per-coordinator login and peer messaging:** each cloud coordinator signs in to Claude independently via `cloudycloud coordinator login NAME [--code CODE]`, and coordinators on the same Claude account can coordinate through `ListAgents` / `SendMessage`.

## 0.5.0 — 2026-11-26

- **Multi-provider routing and failover:** added ordered `CLOUDY_CLOUD_PROVIDERS` selection with strict credential-model boundaries (proxy-only providers vs. consented token-on-box providers) and automatic failover on eligible creation failures.
- **Recovery and introspection:** added `cloud_agent_recover` (checkpoint recovery across eligible providers), `cloud_agent_explain`, and `cloud_agent_capabilities`.
- Added uncertain-creation reconciliation, provider-qualified machine selectors (`provider:id`), complete-inventory safety checks before deletes, and retention of uncommitted worker files on failed turns.

## 0.4.0 — 2026-11-23

- **One-command cloud sessions:** added `cloudycloud cloud` to start or reattach to a cloud coordinator for the current GitHub repository and branch in one step.
- **Dotenv bridging:** added repeatable `--env FILE` (and `CLOUDY_CLOUD_ENV_FILES`) to pass environment variables to coordinators as proxy secrets or, with explicit consent, literal values in `env.local`.

## 0.3.0 — 2026-11-23

- **New sandbox providers:** added experimental `boat` (boat.dev VMs), `e2b` (E2B Firecracker microVMs), and `microsandbox` (local microVMs with `CLOUDY_CLOUD_EGRESS_ALLOW` egress allowlists).
- **New commands and skills:** added `cloudycloud machines` (`ls` and `stop`), standalone `cloudycloud mcp-server --repo PATH`, the `cloud-dev` skill, and Remote Control links + terminal QR codes on coordinator start and status.
- **Security hardening:** isolated the `npx` fallback in a clean temp directory with an allowlisted environment (preventing malicious repo `.npmrc` execution), hardened self-hosted consent isolation, and completed a code-to-docs audit.

## 0.2.0 — 2026-11-18

- **Multi-agent hosts and workers:** added `cloudycloud codex`, `cloudycloud opencode`, `cloudycloud pi`, and `cloudycloud free-pi` main sessions, plus `codex`, `codex-chatgpt`, `codex-openrouter`, and `opencode-*` worker profiles.
- **Agent-neutral setup:** setup now detects installed agents, supports `--default-profile`, and no longer requires a Claude token for non-Claude workflows.
- **Autofix and worker controls:** added opt-in `autofix: true` PR/CI fix loops (with trusted-author review filtering), `base`, `issue`, `preview_port`, `fallback`, `preflight`, and `cloudycloud branches prune`.
- Switched Claude workers to a single merged, owner-only MCP config with `--strict-mcp-config` so repo `.mcp.json` files are never loaded unexpectedly.

## 0.1.4 — 2026-11-16

- **Machine kinds:** added the `machine` parameter on `cloud_agent` (`linux`, `android`, `gpu`, `omarchy`, `macos`) with explicit cost consent via `CLOUDY_CLOUD_ALLOW_MACHINE_KINDS`.
- **Inspect and interact with machines:** added `cloudycloud shell` (interactive shell or one-off command) and `cloudycloud display` (view-only or interactive desktop links and PNG screenshots).
- Enabled cloud coordinator setup directly on npm installs (no git clone required).

## 0.1.3 — 2026-11-16

- **Self-hosted provider:** added Docker/Podman containers on your own machine over SSH (`cloudycloud setup --provider self-hosted` and `cloudycloud doctor`).
- **Proxy secrets for all model keys:** moved Claude tokens, provider keys, and coordinator Instabox keys into Instabox proxy secrets (`CLOUDY_CLOUD_PROXY_SECRETS`) and refused plain keys on Instabox machines.
- Added `cloudycloud protect` to create a no-bypass GitHub branch ruleset, live stream inspection and `--prune` in the dashboard, and the `omp` (oh-my-pi) worker harness.

## 0.1.2 — 2026-11-10

- **Opt-in MCP server sharing:** added `cloudycloud mcp add|ls|rm` to share selected remote HTTPS, `npx`, or `uvx` MCP servers with cloud workers using `MCP_<NAME>_TOKEN` proxy secrets (or confirmed `--allow-literal`).
- Polished coordinator CLI output and expanded the README and documentation site.

## 0.1.1 — 2026-11-09

- Added `cloudycloud --help` and `--version`, documented `npx -y cloudycloud setup` and non-interactive `-p` usage with `--allowedTools`, and added automatic detection and cleanup of legacy `cloudy-cloud` global links during install.

## 0.1.0 — 2026-11-09

- Initial public release of `cloudycloud` on npm.
- Run Claude Code subagents on isolated Instabox cloud machines with per-agent `cloudy-cloud/<id>` GitHub branches, MCP 2026-07-28 task progress (`/tasks`) and `cloud_agent_wait` fallback.
- Included open-model worker profiles (`glm`, `deepseek`, `particle`, `openrouter`, and `pi-*`), nested and cloud coordinators, the local read-only dashboard (`cloudycloud dashboard`), `cloudycloud open` port forwarding and sharing, detached cleanup reaper, server-side delete deadlines, and the `cloud-fleet` skill.
