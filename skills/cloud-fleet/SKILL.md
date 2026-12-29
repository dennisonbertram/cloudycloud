---
name: cloud-fleet
description: How to run fleets of Cloudy Cloud subagents (sandbox machines that push cloudy-cloud/<id> branches to GitHub) and keep the output manageable. Use when starting many cloud_agent workers, fanning out a swarm, using coordinators or sub-coordinators, merging many worker branches into one trunk, or avoiding a flood of PRs.
---

# Managing a Cloudy Cloud fleet

This skill applies to the built-in main-session commands (Claude Code, Codex, opencode, pi, free-pi) and worker agents (Claude Code, pi, oh-my-pi, Codex, opencode). Each `cloud_agent` runs a full coding agent on an eligible configured sandbox provider. It works on a copy of the repo and pushes `cloudy-cloud/<id>` to GitHub. The saved default worker profile is Claude Code unless setup changed it; a request can override it. Starting 100 agents is easy. Reviewing 100 PRs is not. This skill is about getting one reviewable result out of many agents.

Tools: `cloud_agent(prompt, description, model?, subagent_type?, profile?, machine?)` (a coordinator also takes `role: "coordinator"` where available), `cloud_agent_message`, `cloud_agent_wait`, `cloud_agent_result` (reads the latest result again), `cloud_agent_list`, `cloud_agent_stop`. In an opencode session the tools are named `cloud_cloud_agent`, `cloud_cloud_agent_wait` and so on. Codex, opencode and pi sessions cannot receive MCP task results, so call `cloud_agent_wait` for results.

## Choosing a worker's model

Workers can run Claude Code, pi, oh-my-pi, Codex or opencode, on Claude or on other models. Do not tell the user otherwise. Your own session may be any supported agent; it does not limit what workers run.

| Want | Use |
| --- | --- |
| A Claude model | `cloud_agent` with `model` (for example `haiku`), or nothing for the default |
| A non-Claude model or another agent | `cloud_agent` with `profile`, never `model` (except `openrouter`, `codex-openrouter` and `opencode-openrouter`, which also need `model`) |

Profiles: `omp-particle`, `omp-glm`, `omp-deepseek` (the oh-my-pi `omp` harness, no gateway; each worker installs `omp`, so it starts slower); `pi-particle`, `pi-glm`, `pi-deepseek` (the `pi` harness, no gateway, uses no Claude allowance); `particle`, `glm`, `deepseek` (Claude Code through a gateway on the machine); `openrouter`; `opencode-particle`, `opencode-glm`, `opencode-deepseek` and `opencode-openrouter` (opencode, no gateway); `codex` (Codex with `OPENAI_API_KEY`), `codex-chatgpt` (Codex with the user's ChatGPT login file) and `codex-openrouter` (Codex through OpenRouter). Codex and opencode workers have not been run on a real machine yet, so check each branch as the first results arrive. There is no free-pi worker. `particle` means Particle.ai's `particle-1` model.

- Use the `mcp__cloud__cloud_agent` tool. Never use the built-in `Agent` tool or `isolation: "remote"`: it takes Claude models only, and it can silently run on the local machine. Exception: a **coordinator** (its session says so) may use the built-in `Agent` tool for small tasks on its own machine — it is enabled there and runs locally — while parallel or heavy work still goes to `cloud_agent` on separate machines.
- If you do not have `mcp__cloud__cloud_agent`, you are not in a `cloudycloud` session. Say so, and ask the user to restart with `cloudycloud`.

## Choosing a worker's machine

The default `linux` machine is right for almost everything. Pass `machine` only when the task needs something else.

| Task | `machine` | Notes |
| --- | --- | --- |
| Run or test an Android app (`adb`, an emulator) | `android` | Its desktop starts in about 1 second. |
| Training, inference, CUDA builds | `gpu` (or `gpu:TYPE`, `gpu:TYPE:COUNT`) | Costs from $0.765 per GPU-hour. Needs the user's consent. The first desktop start takes about 2 minutes. |
| A Hyprland desktop app | `omarchy` | No screen yet (`display` is refused); use `cloudycloud shell`. |
| Xcode or other Mac builds | `macos` (or `macos:MODEL`) | $0.45 to $1.25 per hour, 24-hour minimum lease. Needs consent. Experimental, not run live. |

`gpu` and `macos` are refused until the user lists them in `CLOUDY_CLOUD_ALLOW_MACHINE_KINDS` (in `~/.config/cloudy-cloud/env`, for example `gpu`; add only the kind the user asked for). linux, android and gpu machines have a screen (`cloudycloud display`; gpu's first start is slow); omarchy does not, and macos is not verified. If `cloud_agent` returns `machine_needs_consent`, nothing was started. Do not retry. Tell the user the kind and price from the error and ask them to add that line, then call `cloud_agent` again. Never edit that file yourself. If a result says the plan lacks the template, or the machine lacks a tool, relay its Next step; `machine: "linux"` is the fallback.

## Seeing and reaching a worker

- `cloudycloud shell <agent-id> -- <command>` runs a command on the worker's machine and returns its exit code.
- `cloudycloud display <agent-id>` prints a view-only link to the desktop. Pass it to your browser tool (`agent-browser open "$(cloudycloud display <agent-id>)"`). Add `--control` only if you must click or type.
- With no browser tool, run `cloudycloud display <agent-id> --screenshot shot.png` and read the PNG.
- A display link is a secret: anyone holding it sees the screen. Never paste it into a PR, an issue, a report or a message. When done, run `cloudycloud display <agent-id> --unshare`.

## Starting a session and credentials

Start the main session from inside the repo: `cloudycloud` (Claude Code), `cloudycloud codex`, `cloudycloud opencode`, `cloudycloud pi` or `cloudycloud free-pi`. Codex needs `npm install -g @openai/codex` and opencode needs `npm install -g opencode-ai`; pi and free-pi run through `npx` if they are not installed. Sign in to the agent itself first (`codex login`); Cloudy Cloud does not do that.

Setup asks which agents the user runs locally (claude, codex, opencode, pi, free-pi) and then asks only for the credentials those workers need. The user can select a saved default worker profile with `cloudycloud setup --default-profile NAME`; Claude Code is the initial default. Check `cloud_agent_capabilities` before choosing a worker profile or relying on provider availability, and when a tool refuses a call, follow its Next step. Credentials per agent, to set up once (the user does this, not you):
- Claude Code workers (no profile): `claude setup-token`, then `cloudycloud setup` and answer claude.
- `codex`: setup asks for the OpenAI key when codex is chosen and stores it as the Instabox secret `OPENAI_API_KEY` (host `api.openai.com`). By hand: `printf %s "$OPENAI_API_KEY" | npx --yes instabox@latest secrets set OPENAI_API_KEY --host api.openai.com`, then add `OPENAI_API_KEY` to `CLOUDY_CLOUD_PROXY_SECRETS` in `~/.config/cloudy-cloud/env`.
- `codex-chatgpt`: run `codex login` with "Sign in with ChatGPT", then `install -m 600 ~/.codex/auth.json ~/.config/cloudy-cloud/codex-auth.json`.
- opencode, pi and omp profiles use `PARTICLE_API_KEY` (or `OPENROUTER_API_KEY`), which setup asks for as an optional step.

### Custom profiles (`profiles.json`)

`~/.config/cloudy-cloud/profiles.json` (or `CLOUDY_CLOUD_PROFILES`) adds profiles or overrides built-in ones. Each entry may set `harness`, the agent that runs the worker: `claude` (the default), `pi`, `omp`, `codex` or `opencode`. It also needs `format` (`openai` or `anthropic`), `baseUrl` and `keyName` (like `NAME_API_KEY`); `model` can be passed per call. `codex`, `omp` and `opencode` need `"format": "openai"`. `codex` also accepts `"auth": "chatgpt"` instead of `keyName`. Example: `{ "my-codex": { "harness": "codex", "format": "openai", "baseUrl": "https://api.openai.com/v1", "model": "default", "keyName": "OPENAI_API_KEY" } }`.

Never ask for these keys in chat.

## Before using a repo

Check 1 and 2 once per repo, before the first subagent or coordinator: they are quick reads, and need a reply from the user only when one fails. Tell the user plainly about any that fail. Never change GitHub settings yourself; the one command that does, `cloudycloud protect`, asks the user for a yes itself.

1. **GitHub origin.** Run `git remote get-url origin`. It must be a github.com URL, because subagents push there. If it isn't, stop and tell the user how to add one.
2. **Main branch protected.** Subagents run with permission checks off and can push to any branch the token reaches.
   - Check with `gh api repos/OWNER/REPO/rulesets --jq 'length'` and `gh api repos/OWNER/REPO/branches/<default>/protection` (a 404 means unprotected).
   - You act as the user, so a ruleset that lets admins bypass does not stop you; only one with no bypass actors does.
   - If the default branch is unprotected, tell the user and offer this exact command: `cloudycloud protect OWNER/REPO`. It shows what it will do, asks for a yes, and creates a ruleset on the default branch (pull request required, no force pushes, no deletion, no bypass actors) using the user's own `gh` sign-in (they must be a repo admin). Tell the user that after it runs their own direct pushes to the default branch are blocked too, and changes go through pull requests. Never run it with `--yes` yourself unless the user told you to in this conversation.
   - If it reports gh not signed in, no admin rights, or a plan without rulesets, relay its next step to the user. Continue without protection only if they say so. A yes covers that repo until they change it.
3. **Token access: do not ask, start.** `cloud_agent` tests write access to the repo while the machine starts, before any model runs. `cloud_agent_capabilities` says whether agents have already pushed to this repo. Only if a start fails with "The GitHub access check for origin ... failed", pass on what git said. The usual cause is that the repo is not in the token, or the token cannot write to it. Offer:
   - **Add it to the current token** (recommended): at https://github.com/settings/personal-access-tokens, open the cloudycloud token, add the repo under "Only select repositories", and save. Permissions apply to every repo in the token: check it has Contents, Pull requests and Workflows read and write, and Actions and Commit statuses read (Autofix cannot open pull requests without Pull requests, or read CI without the other two). The value does not change, so nothing else needs updating.
   - **Generate a new token:** create a fine-grained token at https://github.com/settings/personal-access-tokens/new with "Only select repositories" set to **every** repo they use with cloudycloud, not just this one, with the same permissions. Then store it with `npx instabox@latest secrets set GH_TOKEN --host github.com --host api.github.com`, pasting the token at the prompt.
   - There is only one `GH_TOKEN`, so a new token replaces the old one for every repo. Tell the user that, and to delete the old token on GitHub afterwards.
   - Never ask for the token in chat. The user pastes it into the Instabox CLI prompt themselves. Wait until they say it is done.
   - Never suggest "All repositories". Adding repos one at a time keeps a confused or prompt-injected subagent away from the rest.

## Handing a job to a cloud coordinator

When the user wants a long job to run unattended, start a cloud coordinator instead of running the fleet from this session. The user checks in through Remote Control (claude.ai or the Claude app).

- Hand off when the job is long or large, the user is leaving, and the work needs only what is on GitHub. Do not hand off when it needs untracked local files or the user wants to steer step by step.
- If the user asked for unattended work, start it and report the name, repo, base branch, deadline and stop command. Otherwise ask first: a coordinator is billed until it is stopped. Commit and push what it needs.
- Write the brief from [brief-template.md](brief-template.md), then run `cloudycloud coordinator start NAME --repo URL --branch BASE --task-file FILE --json`. If `cloudycloud` is not found on PATH, run `"$CLOUDY_CLOUD_BIN"` instead; the launcher sets it. Saved Claude accounts are reused automatically: `start` takes `--account LABEL` if given, else the free account used least recently, and a coordinator on a saved account starts already signed in (one account serves one coordinator at a time). When no account is free the coordinator reports `needsLogin: true` with a `loginUrl` — the user opens the URL in a browser and signs in, you finish it with `cloudycloud coordinator login NAME --code CODE` (the code the browser showed), and that sign-in is saved as another account. Each coordinator running at the same time needs its own sign-in once (sign in once per simultaneous coordinator, never again). Several sign-ins of one Claude account share that account's usage limit.
- Tell the user the Remote Control session name, the sign-in step, how to attach, and `cloudycloud coordinator stop NAME`. Do not stop it unless asked. The server deletes it at its deadline (24 hours by default; `--max-hours N` shortens it), and the coordinator deletes itself with `coordinator finish` when its work is pushed.

Full steps, and the rules a coordinator follows when working unattended: [handoff.md](handoff.md).

## Coordinators talking to each other

Cloud coordinators run Remote Control sessions, so they can message each other with Claude's built-in `ListAgents`/`SendMessage` tools. `coordinator start` names the session and passes it the names of this installation's other running coordinators. ListAgents and SendMessage only reach sessions on the same Claude account, so coordinators signed in with different saved accounts cannot message each other that way.

- `ListAgents` shows only sessions alive when it runs: call it again before messaging a peer that was not in the last result. `mcp__cloud__cloud_agent_list` with `all: true` lists every running coordinator by session name, including ones that started later.
- `SendMessage` delivery has no built-in receipt. The convention is the single line `ack` replied to each received message (never ack an ack or a hello); wait by ending your turn rather than sleeping, and resend once on a later turn after calling `ListAgents` if no ack arrived.
- A coordinator announces itself at the start of its first turn: `NAME started`.
- Nested coordinators (`cloud_agent` with `role: "coordinator"`) have no Remote Control session and do not take part.

## Pick a pattern

| Situation | Pattern |
| --- | --- |
| Many unrelated small fixes; reviewers want separate PRs | 1. Flat fan-out |
| One feature or one large job split across many agents | 2. Trunk merging (default) |
| Stage B needs the merged result of stage A | 3. Waves |
| More than about 50 workers, or clearly separate areas | 2, with sub-coordinators |

If unsure, use trunk merging. One PR for one job is almost always what a reviewer wants.

## Pattern 1: flat fan-out, one PR per agent

1. Give each agent one independent task and tell it which files it owns.
2. Start all agents, wait for results.
3. Fetch each branch, run the tests, open one PR per good branch from `cloudy-cloud/<id>`.

Only use this when the tasks really are independent and the user wants separate PRs. Cap it at what a human can review (about 10 to 15).

## Pattern 2: trunk (tree) merging

The coordinator is the session that starts workers. It owns an integration branch and is the only one that merges.

**Where to do the git work:**
- **On a cloud coordinator machine (`~/repo`):** checking out the trunk in place is fine.
- **In the user's own working folder,** for example a `cloudycloud` session on their laptop, never switch that folder's branch. It is the user's checkout, and an installed `cloudycloud` may run from it, so a switch silently changes their files and tools.
  - Do the trunk work in a separate worktree instead: `git worktree add ../<repo>-fleet -b fleet/<topic> origin/<base>`. Run the merge commands below there, and remove the worktree when done.
  - Workers then start from the folder's current commit, so their brief must say to `git fetch origin fleet/<topic> && git rebase origin/fleet/<topic>` first.

1. Create and push the trunk first. Workers copy your tracked files when they start, so commit everything you want them to see before you start them:
   ```sh
   git fetch origin
   git checkout -b fleet/<topic> origin/<base>   # base is usually main
   git push -u origin fleet/<topic>
   ```
   Untracked files are not copied. `git add` and commit anything the workers need. Tell each worker to `git fetch origin fleet/<topic>` and `git rebase origin/fleet/<topic>` (or `git merge`) before it starts if the trunk has moved since it was created.
2. Start the workers (see "Writing briefs"). Each pushes `cloudy-cloud/<id>`.
3. As workers finish, merge them one at a time:
   ```sh
   git fetch origin 'refs/heads/cloudy-cloud/*:refs/remotes/origin/cloudy-cloud/*'
   git checkout fleet/<topic>
   git merge --no-ff origin/cloudy-cloud/<id> -m "Merge <description> (<id>)"   # one-line subject; put any trailers in a second -m
   <test command>
   git push origin fleet/<topic>
   ```
4. If the merge conflicts, either resolve it yourself (small, obvious conflicts) or `git merge --abort` and use `cloud_agent_message` to ask that worker to rebase onto the current trunk, fix it and push again.
5. If the tests fail after a merge, do not push. Revert the merge (`git reset --hard HEAD~1` on your local trunk only) and message the worker with the failing output.
6. When all workers are merged and the full tests pass, open one PR from `fleet/<topic>` to the base. A few PRs are fine if the job is truly separable.

### Sub-coordinators (deep trees)

For large jobs the top coordinator splits the work into areas. Each area gets a sub-coordinator (a `cloud_agent` with `role: "coordinator"`, on Claude) and a sub-trunk `fleet/<topic>/<area>`.

- The top coordinator creates `fleet/<topic>`, pushes it, then gives each sub-coordinator its area, the base branch `fleet/<topic>`, and the name of its sub-trunk.
- Each sub-coordinator creates and pushes `fleet/<topic>/<area>`, runs its own workers, merges them as in step 3, runs the area tests, and reports when its sub-trunk is ready.
- The top coordinator merges each sub-trunk into `fleet/<topic>`, runs the full tests, and opens the PR.
- Git cannot hold both `fleet/x` and `fleet/x/y` as branch names. If that happens, name the sub-trunks `fleet/<topic>-<area>` instead.
- A sub-coordinator's workers run on their own machines and its depth counts toward `CLOUDY_CLOUD_MAX_DEPTH` (3).

## Pattern 3: waves

Use when later work depends on earlier work (for example: wave 1 adds an API, wave 2 writes callers).

1. Run wave 1 as pattern 2 and merge it into `fleet/<topic>`.
2. Push the trunk, then start wave 2 workers. They start from the merged trunk.
3. Never start a dependent worker before its dependency is merged and pushed.

## Tree shapes and models

| Shape | Use for |
| --- | --- |
| 1 Opus coordinator, 10 to 50 workers | One feature, work split by file or module |
| Opus coordinator, 5 Opus sub-coordinators, each 10 to 20 workers | Big migrations, many areas |
| Claude coordinators, open-model workers at the leaves | Bulk work where each task is small and clearly specified |

- Keep coordinators and sub-coordinators on Claude Code. They cannot use a pi, omp, Codex or opencode profile. Merging, resolving conflicts and judging results needs the strongest model.
- Use Claude workers for design, tricky bugs, anything needing judgment, and for tasks that change shared code.
- Use open-model workers for bulk, well-specified tasks: mechanical renames, adding tests to existing code, filling in many similar files, doc updates. Set `profile` to `glm`, `deepseek`, `particle` or `openrouter` (for `openrouter`, also pass `model`), or to a pi, omp, Codex or opencode profile above. The user must have the profile's key installed; a missing key makes `cloud_agent` fail at once.
- Check an open-model worker's output more carefully. Run the tests on every branch before you merge it.

Example: an Opus coordinator starts 5 Opus sub-coordinators. Each starts 15 `deepseek` workers for its area. The result is one PR with 75 workers behind it.

## Writing worker briefs

A worker sees only your prompt and the repo. Write each brief so it can work alone:

- Goal in one or two sentences.
- Files it owns, by path. Give workers disjoint files so merges stay clean. Say "do not edit anything else". If a shared file must change, one worker owns it, or you edit it yourself after merging.
- Base branch: "Your work builds on `fleet/<topic>`."
- The acceptance check and the exact test command, for example `npm test -- test/parser.test.mjs`. Say what passing looks like.
- "Commit early and often, and push to your `cloudy-cloud/<id>` branch before you finish. Work that is not pushed is lost."
- Do not push to `main`, do not open PRs, do not touch other branches.
- What to put in the final reply: one short paragraph, the files changed, the test result.
- A worker has only the MCP servers the user saved with `cloudycloud mcp add` (listed in the reply's `MCP servers:` line). Some agents skip servers they cannot deliver safely, and the reply names each skipped server and why: `pi` skips `sse` servers; Codex skips `sse` servers and entries that put a secret reference inside a longer value; opencode skips servers whose values contain `{env:...}` or `{file:...}`; omp skips headers or env values that start with `!` or are a bare variable name. Do not tell it to use other tools such as a Notion or Linear server unless `cloudycloud mcp ls` shows it.

When a cloud_agent tool returns an error, follow its Next step, and relay its Tell the user line to the user when present.

Use a short `description` (it is the label in `/tasks` and `cloud_agent_list`).

## Running the fleet

- Start all agents first, in one go. The tool queues and paces starts and limits Instabox calls itself. Do not add sleeps or batch them by hand.
- In task mode (terminal Claude Code 2.1.304 or later) results arrive on their own. Do not call `cloud_agent_wait`. Otherwise call `cloud_agent_wait` with all the ids, and again after each `cloud_agent_message`.
- **A nested coordinator's workers are deleted when its reply ends.** Each coordinator turn is one `-p` run, and its workers go when that run exits, pushed or not. A coordinator always calls `cloud_agent_wait` on every worker and does not end its reply until all have finished.
- **`base`:** `cloud_agent` takes `base` (a branch name or a 7 to 40 character commit hash). The worker starts from it instead of your local HEAD, and uncommitted edits are ignored. Use it to start workers from the trunk. A worker that commits nothing pushes no branch (the result says "No changes, no branch pushed.").
- **`check`:** pass `check` (for example `npm ci && npm test`) to get a tested branch. The first line of the result says passed, FAILED or not run for one commit, and a failure goes back to the worker first (`check_rounds`, default 2). Workers only.
- **`issue`:** `cloud_agent` takes `issue` (workers only): a GitHub issue number like `"12"`, or an issue URL in this repo. The title and body are fetched on your computer with `gh` and quoted into the worker's prompt as untrusted text. The branch is `cloudy-cloud/issue-<n>-<id>`, and an autofix pull request says `Fixes #<n>` so merging it closes the issue. Needs `gh` signed in.
- **More providers:** `cloudycloud providers --json` lists where agents run and what else can be connected. A job that cannot get a machine from the first provider starts on the next one in the list.
- **Rented servers:** for a large fleet, one rented server can run many agents at one price. `cloudycloud servers types --json` shows live prices; `cloudycloud servers rent PROVIDER --type TYPE --hours N --max-cost AMOUNT` orders one, and it bills until it is given back. Without a terminal it works only within the limit the user set with `cloudycloud servers limit`; ask the user before you rent. On `gcore`, `aws`, `google` and `latitude` traffic is billed per GB, so there only the user can rent, in a terminal. Give it back with `cloudycloud servers release NAME` when the work is done, and check `cloudycloud servers --json` until it is gone.
- **`preview_port`:** `cloud_agent` takes `preview_port` (a port 1-65535 where the worker's app is already running on its machine). After a turn that pushed, a share link is published, the same as `cloudycloud open <id> <port> --share`, and `Preview: <url>` appears in the result only (never in a pull request, so the private link is not posted publicly). Anyone with the link can open the app until the machine is deleted. It needs a provider with published links (Instabox); if publishing fails the turn still succeeds and the result gives the manual command.
- **Fallback and caps:** `fallback` (a list of profile names) is tried in order when a profile's key is missing or the provider check fails; `preflight: false` skips that check. A profile in `profiles.json` can set `maxConcurrent`; agents over it wait in the queue.
- **Usage limit.** With several accounts saved (`cloudycloud accounts add`), an agent goes on with the next one by itself. A result that says the account has reached its limit means no other account could take over, so do not retry there before the reset. Call `cloud_agent_capabilities`, then start the remaining work with a profile that uses another key.
- **Each turn is limited to 29 minutes** by default (the user can change it with `CLOUDY_CLOUD_TURN_MINUTES`, 5 or more). The prompt of every turn states its end time in UTC, and the environment holds it in `CLOUDY_CLOUD_TURN_DEADLINE`. Size tasks to fit one turn, or tell the agent to commit and push in steps. If a turn fails or hits the limit after the agent has started, the agent stays open: send `cloud_agent_message` (for example "continue where you stopped") and it resumes with its context. Only an agent whose setup failed or whose machine is gone is `failed`.
- Use `cloud_agent_list` to see status and progress. `queued` is normal while machines start.
- Never trust a worker's reply. A worker saying "done" does not mean the work is pushed or correct. Fetch the branch, look at the diff, run the tests, then merge.
- Check the branch exists: `git ls-remote --heads origin 'cloudy-cloud/<id>'`.
- Merge in the order results arrive. Do not wait for the slowest worker before starting.
- When an agent is merged or abandoned, `cloud_agent_stop` it. Idle agents cost money until they time out at 10 minutes.
- Before you start a fleet and before your final report, do the cloud-dev skill's "Check for idle machines at the start and at the end". A fleet is not finished while one of its machines is idle.

## When things go wrong

- A failed or vanished worker: its pushed commits are still on `cloudy-cloud/<id>`. Fetch it and look. Keep what is good.
- To retry: start a new agent from the current trunk with a narrower brief that names what is still missing. Do not re-run the whole original brief.
- No branch found: the worker did not push. Note it in your plan ("worker X: nothing pushed, retried as Y") and retry. Do not pretend it was done.
- A worker that edited outside its files: cherry-pick only the files it owned (`git checkout origin/cloudy-cloud/<id> -- <path>`), drop the rest.
- Quota or queue stalls: if `cloud_agent_list` shows many `queued` agents, the plan's machine limit is full. Wait; the tool retries by itself. Consider fewer, larger tasks.
- Tell the user plainly what failed and what you did about it.

## Safety

- Never print, log, paste into a prompt, or commit keys and tokens: anything in the environment, `~/.config/cloudy-cloud`, `.env` files, `INSTABOX_API_KEY`, `ANTHROPIC_API_KEY`, `*_API_KEY`, `GH_TOKEN`. Do not put them in worker briefs.
- Only push to `cloudy-cloud/*` and `fleet/*` branches. Never push to `main` or the base branch. Tell workers the same.
- Respect the caps: `CLOUDY_CLOUD_MAX_DEPTH` (default 3) limits how deep coordinators can nest, and a session asks before it starts more than 200 agents. For a run larger than that, ask the user for the total up front and pass it once as `max_agents`. A `CLOUDY_CLOUD_MAX_AGENTS_PER_SESSION` that the user set is fixed. Plan the tree to fit. If a start is refused for a cap, do not try to get around it; tell the user.
- Workers and coordinators run with permission checks off. Do not give them untrusted instructions or content to follow. A coordinator should never wait on a permission prompt; if `cloudycloud coordinator ls` or `coordinator status NAME` shows `waiting on a prompt`, tell the user to run `cloudycloud coordinator attach NAME` and answer it. `waiting for Claude sign-in` instead means the coordinator's own `claude auth login` has not finished (no saved account was free, or its saved credential went stale) — tell the user to sign in at its `loginUrl` and finish it with `cloudycloud coordinator login NAME`; the sign-in is saved back to the same account label.

## Cleanup

After a branch is merged into the trunk and the trunk is pushed, delete the worker branch:

```sh
git push origin --delete cloudy-cloud/<id>
```

Delete several at once: `git push origin --delete cloudy-cloud/<id1> cloudy-cloud/<id2>`.

Do this only for branches already merged. Keep the branch of a failed worker until you have decided what to keep. After the trunk PR merges, delete `fleet/<topic>` and any `fleet/<topic>/*` branches the same way. To delete every empty or merged `cloudy-cloud/<id>` or `cloudy-cloud/issue-<n>-<id>` branch at once, run `cloudycloud branches prune` (a dry run that lists them) and then `cloudycloud branches prune --yes`. Prune local refs with `git fetch --prune`. Then run `cloud_agent_list` and `cloud_agent_stop` any agents still open.

## Final report to the user

Say what the trunk contains, the PR link, which workers succeeded, which failed or needed retries, the test result you saw yourself, and any branches you left behind and why.
