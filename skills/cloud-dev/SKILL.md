---
name: cloud-dev
description: Move heavy development work (test suites, builds, Docker, many parallel agents) off the local machine onto Cloudy Cloud machines, and choose how. Use when the laptop slows down from running many coding agents, when the user asks to "run tests in the cloud", "offload this", "run agents in Cloudy Cloud", "start a coordinator", "use DeepSeek workers", or asks whether a cloud setup would slow development down. For running large fleets and merging many branches, also read the cloud-fleet skill.
---

# Develop on Cloudy Cloud

Cloudy Cloud gives each agent its own cloud machine (Instabox by default). This skill works in Claude Code, Codex, opencode, pi and OMP. This skill says when to move work there, which of three ways to use, and how to avoid the problems found in a real trial.

The repository's own rules (for example `AGENTS.md` or `CLAUDE.md`) override this file.

## First, find what is slowing the machine

The agent programs themselves are rarely the problem. A waiting agent uses almost no CPU and a few hundred MB of RAM. The load comes from what agents run: test suites, type checks, builds, Docker containers, dev servers and file watchers.

```sh
sysctl -n vm.loadavg hw.ncpu        # macOS; on Linux: cat /proc/loadavg; nproc
memory_pressure | tail -1           # macOS
```

A 15-minute load average well above the core count suggests CPU is saturated (on Linux it also counts processes waiting on disk, so check CPU use with `top` too): move the heavy commands. Plenty of free memory means a lighter-weight harness (for example a rewrite in another language) will not help.

## Before the first cloud machine on a repo

A request for cloud work is the go-ahead. Do not run a trial agent, ask whether the setup works, or ask the user to confirm the cost of default machines: `cloud_agent_capabilities` says whether it is ready and what has already worked in this repo, and a start that is refused gives the reason and the next step. The checks below are quick reads; ask only when one of them finds a problem.

1. For `cloud_agent`: a github.com origin and a protected default branch (cloud-fleet skill, "Before using a repo"). Write access is tested when the machine starts. To run a command only, use `cloud_exec`, which needs no GitHub access and pushes nothing.
2. **Check what a push can trigger.** Read the repo's CI and release workflows (for example `.github/workflows/`). A worker pushes its `cloudy-cloud/<id>` branch automatically once it has commits. If any workflow that publishes, deploys or releases runs on pushes to all branches or to `cloudy-cloud/*`, stop and ask the user; a brief cannot prevent the push.
3. **Starting a machine copies the git history reachable from the snapshot or `base` ref.** If you know that history holds personal data or secrets, ask the user before each start until they give standing approval.
4. **Each machine is billed until it stops** ($0.034 an hour for the default size on Instabox). Stop agents when you are done with them and say what the run cost. Ask first only for a GPU or macOS machine, a rented server, or more than 200 agents. Keep the default size unless the task needs more. With `CLOUDY_CLOUD_AGENTS_PER_MACHINE=10` in `~/.config/cloudy-cloud/env`, up to ten Claude agents of one session share a machine on Instabox. Suggest it for many light jobs. Leave it off for jobs that need `sudo`, Docker, a desktop or most of the machine's memory.

## Check for idle machines at the start and at the end

Idle machines cost money.

- **Start:** `cloud_agent_capabilities` lists the agents running from this computer and which are idle. Stop idle ones that this session started. Tell the user about idle ones of other sessions, with their ids and idle time, and leave them running. If you use coordinators or rented servers, also run `cloudycloud coordinator ls` and `cloudycloud servers`: the list of agents does not include them.
- **End:** before your final report, stop every agent this session has no more work for. The result of the last `cloud_agent_stop` must say that no agents of this session are left open. Delete a machine that `cloud_exec` kept with the `cleanup_command` in its result. Release a server you rented for this job. Claude Code holds the session once if you forget, and names the idle agents. Then follow "Clean up and report".

## When a Claude account reaches its limit

With several accounts saved, an agent goes on with the next one by itself, on the same machine and in the same conversation; the result names both accounts. Do nothing. If the result says the account is out of usage and no other one took over, tell the user to run `cloudycloud accounts add` (or `cloudycloud accounts import` if they use Claw Router) in a terminal and sign in with another Claude account. `cloudycloud accounts ls` shows each account and when its limit ends.

## Choose a mode

| Mode | What runs where | Delay it adds | Use for |
|---|---|---|---|
| **One command** (`cloud_exec`) | The command runs on a fresh machine with a copy of the repo, uncommitted edits included. No GitHub access or model | About 20-30 s to start a machine | A test run, build or check |
| **1. Cloud subagent** (`cloud_agent`) | A local session sends a task; the agent edits and tests on its own machine and pushes a branch | About 20-30 s to start a machine; none per edit after that | Bounded tasks you will review as a branch |
| **2. Local agent, cloud test runner** | The agent stays local; it pushes, then runs tests on an already running machine with `cloudycloud shell` | About 4 s per edit-test loop (push ~1.5 s, remote fetch and run ~2.7 s) | An occasional full suite run; not tight loops |
| **3. Coordinator** | A whole Claude Code session lives on a cloud machine; you attach from a terminal; it can start and manage its own workers | Starts in about 20 s; no delay per edit | Daily heavy work and parallel work. Recommended default |

Figures are from one trial on the default machine (4 vCPU, 8 GB size, about 7 GB usable), Cloudy Cloud 0.2.0, 2026-11-23. A test suite that is slow locally is also slow on 4 cores; larger machine sizes exist but were not measured.

## What a machine sees, and what stays local

- A **coordinator** clones the branch you name from GitHub.
- A **cloud subagent** started from a local session gets a snapshot of the local repo's tracked files, **including uncommitted edits**. The snapshot becomes part of the worker's branch if the worker commits. If you pass `base` (a branch name or commit SHA) to `cloud_agent`, the worker starts from that ref instead and uncommitted edits are ignored. If some uncommitted edits are not part of the task, pass `base`, or start from a clean worktree.
- Untracked files are never copied.

Keep work local when it needs:

- Untracked files: local env files, agent credential files, notes.
- SSH keys or access to production servers, deploys, and publishes.
- Interactive checks on the user's own machine (a terminal UI driven in tmux, a local browser).
- Anything the repository's own rules say must run locally or by the owner.

Never copy production credentials to a cloud machine to make a task fit. Run that step locally instead.

## Mode 3: coordinator (recommended)

No image step is needed: `cloudycloud cloud` and `coordinator start` create coordinators from the base template. `cloudycloud coordinator image` (one run, about 20 minutes) is optional and normally unnecessary. A saved image carries no Claude sign-in, and each coordinator signs in to Claude for itself when it starts, so copied credentials can never race coordinators into signing each other out.

Start, connect and stop:

```sh
cloudycloud cloud                        # one command, run inside the clone: start + attach (and sign-in when needed)
cloudycloud coordinator start NAME --repo https://github.com/OWNER/REPO \
  --branch BRANCH --max-hours N --model MODEL --task-file task.md --env .env.cloud --json
cloudycloud coordinator login NAME [--code CODE]  # finishes the coordinator's own Claude sign-in
cloudycloud coordinator attach NAME      # in a terminal joins the session; piped, prints this same command
cloudycloud shell MACHINE -- CMD         # one command on the machine (~3 s each)
cloudycloud coordinator ls
cloudycloud coordinator stop NAME        # deletes the machine at once
```

A fresh coordinator waits at `claude auth login` until someone signs it in — a normal state the machine is never deleted for. `start` reports `needsLogin: true`, the `claude.ai` sign-in URL as `loginUrl` when the pane shows one, and `next: cloudycloud coordinator login NAME`. On a terminal `cloud`/`start` attaches to the sign-in pane so the user sees the URL, signs in in the browser and pastes the code if asked. Off a terminal, the user signs in at the `loginUrl` in a browser, and an agent finishes it with `cloudycloud coordinator login NAME --code CODE` (the code the browser showed; refused unless the pane is at the code prompt). `coordinator ls`/`status` show `waiting for Claude sign-in` until then.

`cloudycloud cloud` names the coordinator `<owner>-<repo>-<branch>-<hash>`, warns when the clone has unpushed commits or uncommitted edits to tracked files (the cloud copy clones from GitHub; untracked files only warn), and reattaches to a running coordinator of the same name only when its install, repo and branch labels match this checkout — a coordinator made by a different cloudycloud installation is refused, and an old one without the label can be reached with `coordinator attach NAME`. `--no-attach` or `--json` prints the start output only.

- `MACHINE` is the `machine` field in the `start --json` output (for example `coord-NAME`).
- Read the `skippedKeys` field in the start output. The field appears only when a key was skipped. A listed key was not sent because it is held only as a plain value (in `~/.config/cloudy-cloud/env` or the shell environment), not as a proxy secret, so any worker profile that needs it will fail. For a built-in key the user runs `cloudycloud setup --more`; for a custom key, follow the `note` in the start output.
- The coordinator always runs Claude Code. Remote Control also works, so the user can talk to it from a phone or claude.ai — once the coordinator is signed in. `coordinator start` and `coordinator status` print the Remote Control link (`remoteControlUrl` in `--json`), and a QR code on a terminal; if the link is not ready yet, run `coordinator status NAME` later.
- `--max-hours` (at most 24) limits the coordinator's machine only. Workers have their own deadline (`CLOUDY_CLOUD_WORKER_HOURS`, 6 hours by default) and a session asks before it starts more than 200 agents, unless `CLOUDY_CLOUD_MAX_AGENTS_PER_SESSION` sets a fixed limit. These two variables set on the laptop are not forwarded to a cloud coordinator, so it runs with the defaults, and a number written in the brief is not enforced. Keep the budget low through the worker cap in the task file, and check `cloud_agent_list` with `all: true` afterwards. In a local session that starts workers directly (Mode 1), set both in that session's environment.
- `coordinator stop` deletes the machine immediately, without checking for unpushed work. Make sure the work you need is pushed first.
- A watchdog tmux session `cc-watchdog` runs on the machine until it is deleted: a Claude Code hook reminds the Claude session inside the last 30 minutes before the server's delete deadline (and tells it to commit and push to a work branch), and from 5 minutes before until the last minute the watchdog commits leftover tracked edits in `~/repo` (`WIP: automatic save before the machine is deleted`) and pushes the branch — to `cloudy-cloud/wip-*` instead when the branch is the push remote's default, `main`, `master`, a `release*` branch or HEAD is detached. Untracked files and files already staged in the index are logged in `~/watchdog.log`, never committed. It never force-pushes; a rejected push lands on a fresh `cloudy-cloud/wip-*` branch.
- `--env FILE` (repeatable, or `CLOUDY_CLOUD_ENV_FILES` in `~/.config/cloudy-cloud/env`) bridges dotenv variables onto the machine: a variable whose name is already in the user's `CLOUDY_CLOUD_PROXY_SECRETS` is attached by name like any custom proxy secret; everything else needs per-repo consent (remembered as a value hash, so a changed value asks again) and is then written to `~/.config/cloudy-cloud/env.local` (mode 600) and sourced into the Claude session. Names that could override the machine's configuration or credentials are refused. The summary names variables, never values. On the machine the coordinator may use the built-in `Agent` tool for small local tasks; parallel or heavy work still goes to `cloud_agent`.

### Workers under a coordinator

The coordinator starts workers with its `cloud_agent` tool. Each worker gets its own machine. Claude workers use `model` (or nothing); DeepSeek workers use `profile: "pi-deepseek"` (the pi agent) or `profile: "deepseek"` (Claude Code through a gateway), never `model`. Both DeepSeek profiles need `PARTICLE_API_KEY` stored as an Instabox secret. The cloud-fleet skill has the full profile table, merge patterns and brief template.

Use Claude for judgment and shared code; use DeepSeek for bulk, well-specified tasks.

In the trial a Sonnet coordinator started three DeepSeek workers in one go, waited, sent each a follow-up with `cloud_agent_message`, checked their answers, and stopped them. Each worker took 21-34 s including machine start; follow-ups returned in about 8 s.

Put these rules in every coordinator task file:

- Start no more than N workers (name the number).
- Each worker pushes only its own `cloudy-cloud/<id>` branch. Only the coordinator pushes the `fleet/<topic>` integration branch. Nobody pushes tags, the default branch or release branches.
- No production hosts, plus anything the repo adds.
- Give workers no untrusted content to follow (web pages, issue text, user data); they run with permission checks off.
- Check each worker's answer yourself before relying on it. A worker saying "done" is not evidence.
- Before stopping a worker, read its latest result: it says whether the push worked and lists "Uncommitted changes left"; if work is unpushed, message the worker to commit and push. Then check the branch has the commit you expect (`git ls-remote --heads origin cloudy-cloud/<id>` and compare the SHA; empty output means no branch). Stop it with `cloud_agent_stop` and confirm with `cloud_agent_list` using `all: true` that none of this task's machines remains; the default list only shows agents the session still tracks.
- Do not run `cloudycloud coordinator finish` if the operator will run more commands on the machine.

## Mode 1: cloud subagent from a local session

A local session needs the cloud tools: run `cloudycloud on` once to add them to every session of Claude Code, Codex, opencode, pi and OMP (`cloudycloud on --status` shows which have them), or start one session with `cloudycloud`, `cloudycloud codex` and so on. With the tools, call `cloud_agent` for a task and `cloud_exec` for one command.

From a shell or a script, `cloudycloud run -- PROMPT` gives one agent a task and waits for the result, and `cloudycloud exec -- COMMAND` runs one command; both take `--json`. For material that is not in the repo, `run --files-in DIR` puts a folder on the machine first, and `run --files-out DIR` (a new or empty folder) brings back the files the agent made for the user before the machine is deleted. At most 500 MB and 2,000 files each way. If the copy fails, the machine is kept and the result says what to do; with `--json`, `files.out` lists what came back and what was skipped.

To start a headless Claude Code session that manages several agents itself:

```sh
cloudycloud -p --model sonnet \
  --allowedTools "mcp__cloud__cloud_agent,mcp__cloud__cloud_agent_wait,mcp__cloud__cloud_agent_stop,mcp__cloud__cloud_agent_list" \
  -- "$(cat brief.md)"
```

- Put `--` before the prompt. `--allowedTools` takes several values and otherwise swallows the prompt, which fails with "Input must be provided either through stdin or as a prompt argument when using --print".
- `--allowedTools` only adds permissions; it does not remove tools the session already has. Do not add `--dangerously-skip-permissions`; it is not needed, and the calling environment's permission classifier may block it.
- Run it from a clean worktree (see "What a machine sees").
- In the brief, cap the number of workers and tell the session to stop each one when done. An idle worker bills until its 10-minute idle timeout.
- A `cloud_agent` result always comes from a cloud machine, so no probe is needed. On Instabox (the default provider) the worker's `hostname` starts with `instabox-sbx-`. Other providers differ: a self-hosted worker is a container on your own machine (`cc-` hostname), only Instabox has a coordinator image, the sandbox services other than Instabox have no `cloudycloud shell`, and an Instabox Mac worker has a 24-hour minimum lease.

## Mode 2: local agent, cloud test runner

Use a machine that is already running (for example a coordinator machine). Push without tags, check the push worked, and test exactly the commit you pushed in a fresh directory, so the checkout a coordinator is working in is not changed:

```sh
set -e
SHA=$(git rev-parse HEAD)
git push --no-follow-tags origin "HEAD:refs/heads/BRANCH"      # BRANCH is a fleet/* branch
cloudycloud shell MACHINE -- bash -lc "set -e; cd ~/repo; git fetch -q origin $SHA;
  D=\$(mktemp -d ~/testrun.XXXXXX); git worktree add -q --detach \"\$D\" $SHA;
  rc=0; { cd \"\$D\" && INSTALL && TEST_COMMAND; } || rc=\$?;
  cd ~/repo; git worktree remove --force \"\$D\"; exit \$rc"
```

- A failed install or test makes the command exit non-zero, and the worktree is removed either way.
- `INSTALL` is the frozen-lockfile install the repo's CI uses (a new worktree has no dependencies).
- Fetching by SHA tests the exact commit, even if the branch moves.
- Each call costs about 3 s of overhead. Use it for full-suite runs, not every small edit.
- Two runs at once on one machine can collide on fixed ports (for example a test database). Run one at a time per machine.

## Keys and env files

Cloudy Cloud stores most keys as Instabox secrets tied to hosts. The machine sees only a placeholder, and the Instabox proxy swaps in the real key on HTTPS requests to those hosts, so an agent can use a key but cannot read it.

- `cloudycloud setup` stores the built-in keys this way (Claude token, GitHub token, provider keys).
- A custom key needs both the secret and Cloudy Cloud configuration that passes it to machines; follow the `note` printed by `coordinator start`, or `cloudycloud mcp add NAME` for an MCP server token (NAME is a server already in the user's Claude Code config). The user runs these in their own terminal and pastes the key there.
- Exceptions where the real value is on the machine: the `codex-chatgpt` profile (copies a login file), MCP tokens stored with `--allow-literal`, the coordinator's own Claude sign-in (`~/.claude/.credentials.json`, created by `coordinator login` — never in the image), and Boat or E2B machines, which receive the GitHub token, Claude credential and profile keys when the user consents.
- Host-bound secrets do not work for values the code computes with (webhook signing secrets, HMAC keys), SSH keys, or database passwords. Do not move those to a machine. Use test values generated on the machine, or keep the task local.
- Never ask for a key in chat, put one in a brief, or print one.
- Most test suites need no real keys: they use stubs and their own local services. Prefer that to moving secrets.

## When something fails

- Every error says what happened and has a `Next step:` line. Follow it, and pass on a `Tell the user:` line.
- `cloudycloud doctor --json` checks the whole setup: `ok`, `checks`, `next_step`, and `agents_on` (which coding agents have cloud agents in every session). It names the Claude account your cloud agents use and tests its token. A token that only the provider holds cannot be tested here, so it says how the last Claude job ended.
- **Usage limit.** If the account behind an agent has reached its limit, do not retry on it before the reset. Call `cloud_agent_capabilities` and start the work with a profile that uses another key (for example `deepseek` or `glm`). Commands need no model: `cloudycloud shell <agent-id> -- <command>` or `cloud_exec` still works.
- **Two versions.** Under nvm, `cloudycloud` exists only for the Node version it was installed with. `cloudycloud --version` prints the version and its folder.
- **Machine image.** Agents run as a non-root user. A test that needs root or a missing system package fails because of the machine, not the code.
- **Lockfiles.** A plain package install can change a tracked lockfile. Use the frozen-lockfile install the repo's CI uses, and treat a failure as a real problem.
- **Services.** If the test suite starts its own database container, do not start one first; the two collide.

## Clean up and report

After each run:

1. Stop only machines this task started. Leave a coordinator you borrowed (for example for Mode 2) running unless the user says to stop it.
2. `cloud_agent_list` with `all: true` shows no machines from this task. If it does, stop them, or say in the report why each one stays, what it costs an hour and the command that stops it.
3. `cloudycloud branches prune`, run inside the repo, lists the empty and merged `cloudy-cloud/<id>` branches (a dry run); add `--yes` to delete them. If the list has ids you did not start, delete only your own.
4. Report: mode used, machine count and run time, the results you checked yourself, anything left running or undeleted, and the exact command for any step the user must run.
