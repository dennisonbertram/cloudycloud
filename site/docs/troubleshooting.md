# Troubleshooting, security and FAQ

> Fix common errors, see which credentials reach the cloud, and read answers to common questions.

Source: https://cloudycloud.tech/docs/troubleshooting.html

Find the message you see, what causes it, and the command that fixes it. The security and FAQ sections follow.

## Troubleshooting

This page applies to every main session (Claude Code, Codex, opencode, pi, OMP, free-pi) and every worker agent (Claude Code, pi, oh-my-pi, Codex, opencode). Entries that apply to one agent say so.

### "cloudycloud is not set up yet"

A key is missing from `~/.config/cloudy-cloud/env`. In a terminal, `cloudycloud` asks `Run setup now? [Y/n]`. Without a terminal it exits with status 1. Run setup yourself:

```
cloudycloud setup
```

If you changed a key but the session still uses the old one, restart `cloudycloud`. Provider keys and `CLOUDY_CLOUD_PROXY_SECRETS` are re-read from the env file before each new subagent, but the Instabox key is read once, at start.

### The installer rejects a key

- `Got 103 of 108 characters, so it looks cut off`: the Claude token was cut short when pasted. Press Enter at the Claude step so the installer gets the token itself, or copy the whole token again.
- `Got N of 56 characters` or `starts like an Instabox key`: the Instabox key is incomplete or has a typo. The dashboard shows a key only once. If you lost it, create a new one at https://dashboard.instabox.sh/dashboard/api-keys.
- `Claude rejected this token`: the token is revoked or from another login. Run `cloudycloud setup` and press Enter at the Claude step.
- `Stopped the ... step after 3 tries`: nothing was changed and the saved key stays. Run `cloudycloud setup` again.

### "malformed API key" or 401 from Instabox

The Instabox key is wrong or revoked. Run `cloudycloud setup`, replace the key, and restart `cloudycloud`.

### `npm install -g cloudycloud` fails with EEXIST

The package was renamed from `cloudy-cloud` to `cloudycloud`. The old package can leave a `cloudy-cloud` link in npm's global `bin` folder that points nowhere, and npm refuses to install over it. The error names the file, for example `EEXIST: file already exists, symlink ... /bin/cloudy-cloud`. Remove that file, then install again:

```
rm <the path shown in the error>
npm install -g cloudycloud
```

`cloudycloud setup` finds this link and offers to remove it for you.

### No git repository, or no github.com origin

The launcher warns `This folder is not a git repository, so subagents can't start here.` or `This repo has no github.com origin, so subagents can't push their work.` Run `cloudycloud` from inside a repo and add an origin:

```
git remote add origin https://github.com/OWNER/REPO.git
```

Your GitHub token must also include that repository.

### A turn failed or hit the time limit

Each turn is limited to 29 minutes by default (`CLOUDY_CLOUD_TURN_MINUTES`, a whole number from 5). If a turn fails or hits the limit after the agent has started, the agent stays `idle` with its session and the machine. The result is marked as an error. Send `cloud_agent_message` with a message such as "continue where you stopped". A Codex or opencode first turn that times out still fails, because those agents do not report their session id early.

### The GitHub access check failed, or "Push failed"

`The GitHub access check for origin cloudy-cloud/<id> failed` (the setup check runs `git ls-remote origin HEAD`) usually means the `GH_TOKEN` Instabox secret is missing or the token cannot write to this repo. Run `cloudycloud setup`, replace the GitHub token, and check the token's repository list. The secret must be named exactly `GH_TOKEN`. The same fix applies to `The GH_TOKEN Instabox secret could not be attached`.

If the worker committed nothing, no branch is pushed and the result says `No changes, no branch pushed.` That is not a failure.

After each task, `cloudycloud` pushes once more, retrying once after five seconds. If that fails, the result says `Push failed: ...; the agent is still open, ask it to push.` It may also list `Uncommitted changes left in the sandbox`. The tool never commits for the agent. While the agent is open, ask it to commit and push.

### "The sandbox could not be reached to push"

The machine is gone or not answering. The result continues: `Only work the agent already pushed to origin cloudy-cloud/<id> survives.` Fetch that branch:

```
git fetch origin cloudy-cloud/<id>
```

Unpushed work on that machine is lost. A failed agent cannot take messages. Use `cloud_agent_wait` to read the error, then `cloud_agent_stop`.

### "Subagent failed, exit code N"

The agent run on the machine exited with an error. The paragraph below is for Claude Code workers; for Codex see Codex problems for opencode, pi and omp see opencode, pi and oh-my-pi problems.

For a Claude Code worker, the run exited with an error. The result includes its error output, the push status and the token totals. If the output says `Not logged in · Please run /login` or shows a 401, no valid Claude token reached the machine. Run `claude setup-token`, then `cloudycloud setup` and replace the Claude token, then restart. This also happens if you only export `ANTHROPIC_API_KEY`, because wrappers such as cmux's `claude` remove it.

### The agent for `cloudycloud codex`, `opencode`, `pi` or `free-pi` is not found

- Codex: `the codex command was not found.` Run `npm install -g @openai/codex`.
- opencode: `opencode is not installed.` Run `npm install -g opencode-ai`.
- pi and free-pi: if `pi` or `free-pi-cli` is not on your PATH, Cloudy Cloud runs a pinned copy through `npx`, so Node.js and network access are needed. If registering the tools fails it prints `Could not register the cloud tools with free-pi` with the command to retry.
- All four need the Instabox key (or the self-hosted settings). Without it they print `cloudycloud is not set up yet` and tell you to run `cloudycloud setup`.

### "Profile NAME needs KEY, which is not set"

The profile's provider key is missing: `PARTICLE_API_KEY` for the pi, omp and opencode profiles, `OPENROUTER_API_KEY` for the OpenRouter profiles, `OPENAI_API_KEY` for `codex`. Add it with `cloudycloud setup` (Particle.ai and OpenRouter) or as described in [The codex profiles](https://cloudycloud.tech/docs/models.html#codex-profiles) (OpenAI). If the message says the key is set as a real value, not as a proxy secret, store it as an Instabox secret: on Instabox a real key is never copied to a machine.

### Codex problems

- `The Codex ChatGPT login file ... was not found`: sign in on your computer with `codex login` (choose "Sign in with ChatGPT"), then run `install -m 600 ~/.codex/auth.json ~/.config/cloudy-cloud/codex-auth.json`.
- `The Codex login file ... can be read by other users`: run `chmod 600 ~/.config/cloudy-cloud/codex-auth.json`.
- A 401 or an expired token with `codex-chatgpt`: run `codex login` again and repeat the `install` command above.
- `model is not supported when using Codex with a ChatGPT account`: start the worker without `model`, or use a model your plan supports.
- `incorrect api key` with `codex`: check `OPENAI_API_KEY` in your Instabox secrets and in `CLOUDY_CLOUD_PROXY_SECRETS`.

Codex and opencode workers are not verified on a real machine ([status table](https://cloudycloud.tech/docs/models.html#verified)). If one fails in a way not listed here, the error text in the result is the best clue; please report it.

### A subagent stays "queued"

Starts are paced (`CLOUDY_CLOUD_STARTS_PER_MIN`, default 25 a minute), or your Instabox plan's machine limit is full (`quota_exceeded`). Paused machines count toward the limit. A subagent blocked by the quota retries every 60 seconds for up to 30 minutes, then fails with Instabox's message. Stop subagents you do not need, delete leftover machines (below), or upgrade the plan.

If you see `rate_limited` after 5 tries, lower `CLOUDY_CLOUD_STARTS_PER_MIN` and restart `cloudycloud`.

### An agent was stopped for being idle

An agent with nothing to do is stopped after 60 minutes and its machine is deleted. A message to it then returns `Agent <id> is not open. It may have been stopped, been idle for 60 minutes, or never existed.` A single task is also stopped after 29 minutes. Start a new subagent from the branch the old one pushed.

### "This session has already started N agents"

A session asks before it starts more than 200 agents. Tell your agent how many it may start in total, and it continues. If you set `CLOUDY_CLOUD_MAX_AGENTS_PER_SESSION`, raise it and start a new session. Stopping agents does not lower the count.

### Leftover machines

When a session ends, a separate cleanup process deletes that session's machines, even after a hard kill. It deletes only machines labelled with that session's id, so it never touches coordinators. Instabox also deletes every machine at its delete deadline (6 hours by default for workers, 24 at most). To check by hand:

```
npx instabox@latest ls
npx instabox@latest rm <name>
```

Machines made by this tool have the label `purpose=cloudy-cloud`. To stop a cloud coordinator, run `cloudycloud coordinator stop NAME`.

### What is on the cloud machine

Machines start from Instabox's `agent-browser` image. cloudycloud does not build it. Present: Chromium at `/usr/bin/chromium`, Docker, Node, pnpm, git and gh. Absent: `ffmpeg`, `psql` and `agent-browser`. The disk is 20 GB, with about 16 GB free after the image.

- **Extra packages.** Set `CLOUDY_CLOUD_APT_PACKAGES="ffmpeg postgresql-client"` in `~/.config/cloudy-cloud/env`. Each new worker then runs one `sudo -n apt-get install` for those names after the repo is set up. Names must match `[a-z0-9][a-z0-9.+-]*`, or the agent is refused at start. With the setting empty, nothing extra runs.
- **Chromium with Playwright.** Launch it with `executablePath: "/usr/bin/chromium"` and the argument `--no-sandbox`.
- **Playwright in a pnpm monorepo.** `playwright` may not resolve from the repo root, because pnpm does not hoist it. Import the copy under `node_modules/.pnpm/playwright-core@*/node_modules/playwright-core` instead.

### The session says the built-in Agent tool is unavailable

This is expected. `cloudycloud` turns off Claude Code's built-in `Agent` and `Workflow` tools. Ask for "a subagent" and it uses `cloud_agent`. Plain `claude` keeps its built-in tools.

### Dashboard problems

- `This dashboard link is missing its access key, or it is from an earlier run.` (a plain 401 page), or the heading `This link is from an earlier run` on an open dashboard page: you opened an old or edited link, or the dashboard was restarted. Open the newest link that `cloudycloud dashboard` printed, or run it again. The token changes on every run.
- `The dashboard cannot reach its server`, or the banner `The dashboard server is not answering` (the list may be out of date): the dashboard process stopped. Run `cloudycloud dashboard` again and open the new link.
- `Live machines unavailable.`: the page could not list machines from Instabox. Check your connection and that `INSTABOX_API_KEY` in `~/.config/cloudy-cloud/env` is still valid. Session history still shows.

See [Dashboard and app previews](https://cloudycloud.tech/docs/dashboard.html) for the full dashboard guide.

### MCP server problems

- `The Instabox secret MCP_..._TOKEN could not be attached`: the secret does not exist. Create it with `printf %s "$TOKEN" | npx --yes instabox@latest secrets set MCP_NAME_TOKEN --host HOST`. Creating a secret needs your `instabox login` session, not the API key.
- `MCP servers skipped: NAME (REASON)` at the end of a reply: the entry in `mcp.json` did not pass the checks for that worker's agent. Fix the entry (in Claude Code's settings, then `cloudycloud mcp add NAME` again) and see [MCP servers](https://cloudycloud.tech/docs/mcp.html#files) for each agent's rules: Codex skips `sse` servers and entries that put a secret reference inside a longer value; opencode skips entries that contain `{env:...}` or `{file:...}`; pi skips `sse` servers; omp skips values that start with `!` or are a bare variable name.
- `MCP servers: ... (failed: NAME)`: the server was sent but did not connect on the machine. Check the token, the host in `--host` and the server's address.
- `Could not read FILE: ...`: `mcp.json` is not valid JSON. Fix or delete the file.

See [MCP servers for subagents](https://cloudycloud.tech/docs/mcp.html) for what a cloud machine can and cannot run.

## Security

### opencode, pi and oh-my-pi problems

- `Could not install opencode in the sandbox`, `Could not install pi in the sandbox` or `Could not install omp in the sandbox`: the worker installs its agent when it starts, so the machine needs network access to npm (omp: `omp.sh`). The message ends with the install error.
- opencode, a provider key is missing: opencode reads its key name from `~/opencode-agent/opencode.json` on the worker. The profile needs `PARTICLE_API_KEY` (`opencode-glm`, `opencode-deepseek`, `opencode-particle`) or `OPENROUTER_API_KEY` (`opencode-openrouter`, which also needs `model`). See Profile NAME needs KEY.
- A follow-up to an opencode, pi, omp or Codex worker fails, or the result says `No valid session_id came back, so the agent cannot be resumed`: a first turn that failed has no session to continue. Start a new agent instead of sending a message.
- pi and omp workers: read the error text in the result. If the `MCP servers skipped` line names a server, see [MCP servers](https://cloudycloud.tech/docs/mcp.html#files) for why.
- `free-pi` stops at its first-run consent prompt: `free-pi-cli` asks for consent the first time it runs, and that needs an interactive terminal. Start it once yourself in a terminal, answer the prompt, then use `cloudycloud free-pi`.

### What runs where

Your main session (Claude Code, Codex, opencode, pi, OMP or free-pi) and the `cloudycloud` tool server run on your machine. Each subagent runs its agent (`claude -p` by default, or pi, omp, Codex or opencode for a profile) on its own Instabox machine, on a snapshot of your repo's tracked files. Subagents run with permission checks off, so protect your main branch with a GitHub ruleset that blocks direct pushes. The GitHub token can push to any branch it reaches.

### Which credentials reach the cloud machine

- **Worker credential:** Cloudy Cloud provides the credential required by the selected profile (and a Claude credential to cloud coordinators). Which credential is needed depends on the worker profile and configured sandbox provider.
- **Claude token:** placed on each Claude Code worker without a profile (and sent to cloud coordinators for their workers, where the launcher keeps it out of the coordinator's own session). It can only make model requests. Workers on pi, omp, Codex or opencode do not get it.
- **Coordinator sign-in:** a cloud coordinator's own Claude login (`~/.claude/.credentials.json`) is created on its machine when you finish `cloudycloud coordinator login NAME`. The coordinator image never holds it — the credential file is removed before the image is saved. It is a real login; use an account you can revoke.
- **GitHub token:** never reaches the machine. Instabox stores it as the secret `GH_TOKEN`. The machine sees a placeholder that Instabox's proxy replaces on requests to `github.com` and `api.github.com`.
- **Instabox key:** stays in `~/.config/cloudy-cloud/env` (readable only by you) and in the tool server. It is never put in process arguments.
- **MCP server tokens:** only for servers you added with `cloudycloud mcp add`. The token stays in Instabox as `MCP_<NAME>_TOKEN`, and the machine sees a placeholder that Instabox replaces in request headers to the host you named. The subagent can use the token against that host but cannot read it. Never create the secret without `--host`. With `--allow-literal` the real token is on the machine. See [MCP servers for subagents](https://cloudycloud.tech/docs/mcp.html).
- **ChatGPT login file** (`codex-chatgpt` only): your `codex-auth.json` is written to the worker machine, even on Instabox, because it cannot be a proxy secret. Its tokens are scrubbed from replies. Revoke it by signing out in your ChatGPT account.
- **Provider keys** (for example Particle, OpenRouter, OpenAI): on Instabox, setup stores provider keys as proxy secrets so workers see only a placeholder (a plain value in the env file is refused with `key_on_machine_refused`). On providers without proxy secrets (self-hosted, boat, and e2b unless `CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes`), keys are written to the worker machine only with your consent. See [Models and keys](https://cloudycloud.tech/docs/models.html).

Create the GitHub token as a fine-grained token, limited to the repos you use, with Contents read and write, Pull requests read and write, Workflows read and write (to push files under `.github/workflows`), and Actions and Commit statuses read (so subagents and Autofix can see CI results).

### The dashboard is local only

The dashboard is a read-only page on `127.0.0.1`. Requests without the random per-run token, or with another `Host` header, are refused. Keys never reach the browser.

### The event log

The tool server appends one JSON line per event to `~/.config/cloudy-cloud/events.jsonl` (folder mode 700, file mode 600). Prompts can contain code, so the file stays on your machine. Exact secret values are scrubbed and key-shaped text is redacted before writing. The file is never rotated. Delete it to clear history.

### Revoking keys

Revoke the Instabox key in the Instabox dashboard, the GitHub token at https://github.com/settings/personal-access-tokens, the Claude token by revoking it in your Claude account, and any OpenAI, Particle.ai or OpenRouter key in that provider's dashboard. If you used `codex-chatgpt`, sign out in your ChatGPT account and delete the copy `~/.config/cloudy-cloud/codex-auth.json`, because that file is sent to worker machines. Then run `cloudycloud setup` to enter new ones. To remove saved keys from your machine:

```
rm ~/.config/cloudy-cloud/env
```

> Warning: On an Instabox cloud coordinator, `~/.config/cloudy-cloud/env` holds only secret names and settings while Instabox attaches placeholders for `CLOUDY_CLOUD_INSTABOX_API_KEY`, your Claude token and provider keys; `~/.claude/.credentials.json` holds the coordinator's own Claude sign-in. On a self-hosted coordinator, the real keys are written to the container. Anyone who can SSH into the coordinator can use those credentials, so use keys and an account you can revoke.

## FAQ

### What does it cost?

The tool itself has no price in this repo. You pay for your Instabox plan, your Claude subscription or API usage, and any open-model provider you use. The free Instabox plan is too small for more than a few subagents at once. Results end with a token total, and a cost when Claude reports one.

### Which models can subagents use?

Workers use the saved default profile (Claude Code unless changed with `cloudycloud setup --default-profile NAME`). A request can select a profile for one worker. See [Models and keys](https://cloudycloud.tech/docs/models.html).

### Does it copy untracked files?

No. A subagent gets files tracked by git, including uncommitted edits to them. Add a new file with `git add` if the subagent needs it.

### Can work continue with my laptop closed?

Not from a laptop session: subagents stop when the session ends. For work that must continue with the laptop closed, use a [cloud coordinator](https://cloudycloud.tech/docs/fleets.html).

### What is kept after a subagent stops?

Only work pushed to GitHub on branch `cloudy-cloud/<id>`. The machine is deleted.

### Does it change plain `claude`?

No. Only sessions you start with `cloudycloud` use the cloud.

### How do I uninstall it?

Delete leftover machines first (see above). If you installed with `npx cloudycloud setup`, run:

```
cloudycloud off
npm uninstall -g cloudycloud
rm -rf ~/.config/cloudy-cloud
```

`cloudycloud off` also removes the skills it installed from `~/.claude/skills` and `~/.agents/skills`. A skill you edited is kept.

If you installed from a git clone, run `npm unlink -g cloudycloud` instead (also `npm unlink -g cloudy-cloud` for a clone from before the package was renamed), then delete the clone.

To delete only the empty or merged subagent branches on GitHub, run `cloudycloud branches prune` in your repo (a dry run), then `cloudycloud branches prune --yes`. To delete all of them, run this in your repo:

```
git ls-remote --heads origin 'cloudy-cloud/*' | awk '{print $2}' | xargs -n 50 git push origin --delete
```

### Is it affiliated with Anthropic?

No.
