# Coordinators and fleets

> Run a cloud coordinator that manages many workers, and the limits that apply.

Source: https://cloudycloud.tech/docs/fleets.html

A coordinator is a Claude Code session that starts and manages many worker agents, each on its own cloud machine. This page covers when to use one, how to run one, and how to merge many worker branches into one pull request.

A coordinator always runs Claude Code, whichever agent is your main session, and it cannot use a pi, omp, Codex or opencode profile. Its workers can run any agent through `profile`. A coordinator needs a Claude login even when your main session is Codex, opencode, pi or free-pi: each coordinator signs in to Claude for itself when it starts (see below), and the coordinator's own session is Claude Code. Whether a coordinator can start `codex-chatgpt` workers has not been checked, and the code does not copy your ChatGPT login file (`codex-auth.json`) to a coordinator machine, so plan on `codex-chatgpt` not working from a coordinator.

**Worker credentials on a coordinator.** A coordinator can start a worker only if its machine holds that profile's key. On Instabox, `coordinator start` attaches every provider key that is stored as a proxy secret (listed in `CLOUDY_CLOUD_PROXY_SECRETS`), including `PARTICLE_API_KEY`, `OPENROUTER_API_KEY` and `OPENAI_API_KEY`, and the coordinator's `~/.config/cloudy-cloud/env` holds their names. So before you start a fleet that uses `codex` workers, store `OPENAI_API_KEY` as an Instabox secret and add it to `CLOUDY_CLOUD_PROXY_SECRETS` on your computer, as in [The codex profiles](https://cloudycloud.tech/docs/models.html#codex-profiles). A key that is only a plain line in your env file is not sent; `coordinator start` says which keys it skipped. The opencode, pi and omp profiles use `PARTICLE_API_KEY` or `OPENROUTER_API_KEY`, which setup stores as proxy secrets.

### Picking a worker agent for a fleet

Keep the coordinator and any sub-coordinators on Claude Code. For the workers, set `profile` per task. For bulk, well-specified work (renames, adding tests, filling in similar files, doc updates), use an open-model profile: `glm`, `deepseek` or `particle` (Claude Code), `pi-glm` or `pi-deepseek`, or `omp-glm`. These are the ones verified live. Use `openrouter`, or `codex-openrouter` and `opencode-openrouter`, only with a `model` argument. Keep the default Claude profile for judgment-heavy tasks. Codex and opencode workers are not verified on a real machine (see [the status table](https://cloudycloud.tech/docs/models.html#verified)), so try one before you start many. The `cloud-fleet` skill is a Claude Code skill.

## When to use a coordinator

For a few independent tasks, start plain cloud agents from your own session. You wait for them and review their branches yourself.

Use a **cloud coordinator** when all of these are true:

- The job is long or large.
- You want to leave, or close your laptop.
- The work needs only what is already on GitHub.

Do not hand a job to a cloud coordinator if it needs untracked local files, secrets or services that exist only on your laptop, or if you want to steer it step by step. Run the fleet from your own session instead.

There is also a lighter option. A cloud agent started with `role: "coordinator"` is a Claude subagent that can start its own cloud agents. Use this to build a tree: a coordinator, sub-coordinators for separate areas of the code, then workers. It lives only as long as your session. A cloud coordinator (below) runs on its own machine and keeps working with your laptop closed.

## Cloud coordinator lifecycle

### 1. No image step

Remote Control needs a full Claude login. A token from `claude setup-token` cannot open Remote Control sessions. Each coordinator signs in to Claude for itself when it starts, so a copied credential can never race several coordinators into signing each other out.

Go straight to `cloudycloud cloud`. Coordinators start from the base template, which already has Claude Code, Node, git and gh; the start installs the rest in seconds.

`cloudy-cloud coordinator image` is optional and normally unnecessary. It builds a saved image in one run (about 20 minutes), removing `~/.claude/.credentials.json` before the snapshot so the image holds no sign-in. It is safe to interrupt: run it again and it resumes the pending snapshot. `--save` is an alias. If an older cloudy-cloud saved an image that holds a sign-in, `start` ignores it; clear the setting with `cloudy-cloud coordinator image --forget` (the snapshot itself is not deleted).

### 2. Start a coordinator

```
cloudycloud coordinator start NAME --repo https://github.com/OWNER/REPO --branch main --task-file brief.md
```

- `NAME`: lowercase letters, digits and `-`, up to 40 characters.
- `--repo`: a github.com https URL. The coordinator clones it into `~/repo`.
- `--branch B`: the branch to clone. Optional.
- `--task TEXT` or `--task-file PATH`: the brief. Optional, up to 100 KB. Without one, the coordinator waits for you.
- `--max-hours N`: when the server deletes the machine. Default and maximum 24.
- `--model NAME`: the Claude Code model for the coordinator's session, such as `opus` or `claude-opus-5-5`. Optional.
- `--account LABEL`: sign the coordinator in with the saved Claude account LABEL instead of the least-recently-used free one (see Saved Claude accounts below). A label another coordinator holds is refused, naming that coordinator.
- `--json`: print the machine name, Remote Control name and attach command as JSON, with `started: true`. A coordinator on a saved account also reports `account: LABEL`.

The coordinator sees only the brief and the repo on GitHub. Commit and push everything it needs first. Give it exact acceptance commands, the files each work package owns, and a default for every question you can foresee, because nobody is there to answer.

A coordinator with a free saved account starts already signed in — no browser step. With none saved or free, a fresh coordinator waits at `claude auth login` — a normal state the machine is never deleted for. `coordinator start` prints the sign-in command (and the `claude.ai` sign-in URL when the pane shows one); `cloudycloud cloud` on a terminal attaches you to the sign-in pane itself: open the URL it shows, sign in in your browser, and paste the code if asked. `start --json` reports `needsLogin: true`, the URL as `loginUrl`, and `next: cloudycloud coordinator login NAME`. Finish the sign-in with `cloudycloud coordinator login NAME` (attaches to the pane on a terminal) or `cloudycloud coordinator login NAME --code CODE` (sends the code the browser showed; `--code -` reads it from stdin, the recommended form for agents; refused unless the pane is at the code prompt while the sign-in runs). `coordinator ls` and `coordinator status NAME` show `waiting for Claude sign-in` until then.

### 3. Reach it

- **Remote Control:** open claude.ai/code or the Claude app and pick the session named `NAME` (once the coordinator is signed in).
- **Terminal:** `cloudycloud coordinator attach NAME` opens its tmux session on a terminal. When piped, it prints that same command; run it in your own terminal.

The first time, attach once and accept any trust or Remote Control prompts. To list your coordinators, their delete times and any `waiting for Claude sign-in` state, run `cloudycloud coordinator ls`.

### 4. Finish or stop

- The coordinator ends its own job with `~/cloudy-cloud/bin/cloudy-cloud coordinator finish`. This deletes its machine only if the working tree is clean, the current branch and every `fleet/*` branch are pushed, and no worker is still running. If a check fails it tells you what to fix. `--force` skips the git and worker checks.
- You can delete it at any time with `cloudycloud coordinator stop NAME`.
- If neither happens, the server deletes the machine at its deadline.

> Warning: A coordinator is billed until it is stopped, finished or deleted. Its `~/.config/cloudy-cloud/env` holds the names of your proxy secrets, and its own Claude sign-in (`~/.claude/.credentials.json`, created when you finish `coordinator login`) is a real login. Anyone who can SSH into the machine can use them. Use an account you can revoke.

## Saved Claude accounts

When a coordinator finishes its browser sign-in, cloudycloud reads the machine's credential back and saves it on your laptop under `~/.config/cloudy-cloud/accounts/` — each sign-in is saved once and reused by later coordinators. One saved label is one sign-in. The label is the account email (or `--account LABEL` on `coordinator login`, or `account-N` when neither applies). Each coordinator that runs at the same time needs its own sign-in: sign in once per simultaneous coordinator, never again. A second browser sign-in to the same Claude account is saved as `EMAIL-2`, then `-3`, and so on. Several sign-ins of one Claude account share that account's usage limit: when one is limited, `accounts ls` shows all of them as limited and a new coordinator takes a different Claude account.

One sign-in serves one coordinator at a time: the refresh token rotates about every eight hours and a second machine renewing with an old copy loses the sign-in. So a saved account is **leased** to exactly one coordinator — the machine carries an `account: LABEL` label, and the index records who holds it. `coordinator start` (and `cloudycloud cloud`) picks `--account LABEL` if given, else the free account used least recently; it delivers the credential before the session starts, so the coordinator is signed in with no prompt. With every saved account leased, usage-limited or stale, the coordinator falls back to the browser sign-in — which is then saved as another account (a new label, even for the same Claude account).

The machine's newest credential comes back to your laptop on `coordinator stop` (before the machine is deleted), on `coordinator ls`, `status` and after an attach, and from a detached `accounts sync --watch` process that `start` launches — the next cloudycloud command resumes it if the laptop slept. A lease releases on `coordinator stop` and whenever a complete machine listing no longer shows the holder — a failed listing never frees one. A coordinator whose saved sign-in expired shows `waiting for Claude sign-in` and marks the account `needs sign-in`; sign it in again and the new credential overwrites the label.

```
cloudycloud accounts ls          # label, email, state (free / used by NAME / limited until T / needs sign-in), last used
cloudycloud accounts ls --json   # the same as JSON
cloudycloud accounts rm LABEL    # forget one (refuses while leased; the Claude account itself is unaffected)
cloudycloud accounts sync        # copy every leased machine's newest credential back now
```

## Coordinators talking to each other

Two cloud coordinators can message each other over Remote Control with Claude's built-in `ListAgents`/`SendMessage` tools — **only when they run on the same Claude account**. Those tools reach sessions on the same account, so coordinators signed in with different saved accounts cannot message each other that way. `coordinator start` names the session `--name NAME` and tells it which coordinators of this installation were already running, so it greets each peer `ListAgents` shows as a Remote Control session with `NAME started`. Claude only acts on a first turn, so a start with peers but no `--task` opens on a hello-only prompt — it sends the hello, then waits for the user, starting no other work. `ListAgents` shows only sessions alive when it runs, so a peer finds a coordinator that started later by calling `ListAgents` again or by `cloud_agent_list` with `all: true`, which prints each coordinator's session name and marks the ones this installation made.

`SendMessage` delivery has no built-in receipt, so coordinators use an ack convention: reply `ack` to each real message received — never to an ack or a hello (a `NAME started` line needs no answer). Waiting for a reply means ending the turn, since replies arrive as new messages — never running `sleep` in Bash. If a later turn still shows no ack, resend once, then report the peer as gone. A nested coordinator (`cloud_agent` with `role: "coordinator"`) has no Remote Control session and does not take part.

## Getting one result from many workers

Each worker pushes a branch named `cloudy-cloud/<id>`. Starting 100 workers is easy. Reviewing 100 pull requests is not. The `cloud-fleet` skill teaches Claude these patterns:

| Situation | Pattern |
|---|---|
| Many unrelated small fixes, and reviewers want separate PRs | Flat fan-out: one PR per branch. Keep it to about 10 to 15. |
| One feature or one large job split across many workers | Trunk merging (the default) |
| Stage B needs the merged result of stage A | Waves |
| More than about 50 workers, or clearly separate areas | Trunk merging with sub-coordinators |

### Trunk merging

The coordinator creates an integration branch `fleet/<topic>` and is the only one that merges into it.

Create and push the trunk before starting workers. Workers copy only tracked files, so commit everything they need first.

```
git fetch origin
git checkout -b fleet/<topic> origin/<base>
git push -u origin fleet/<topic>
```

2. Start the workers. Give each a brief with its goal, the files it owns, the base branch `fleet/<topic>`, the exact test command, and an instruction to push to its `cloudy-cloud/<id>` branch before it finishes.

As workers finish, fetch their branches and merge them one at a time, running the tests after each merge:

```
git fetch origin 'refs/heads/cloudy-cloud/*:refs/remotes/origin/cloudy-cloud/*'
git checkout fleet/<topic>
git merge --no-ff origin/cloudy-cloud/<id> -m "Merge <description> (<id>)"
git push origin fleet/<topic>
```

4. On a conflict, resolve small ones yourself, or abort the merge and ask the worker to rebase. If the tests fail after a merge, do not push it. Send the worker the failing output.
5. When every good branch is merged and the full tests pass, open one PR from `fleet/<topic>`.
6. Delete merged worker branches: `git push origin --delete cloudy-cloud/<id>`, or run `cloudycloud branches prune --yes` to delete every empty or merged `cloudy-cloud/<id>` branch (without `--yes` it only lists them). Keep the branch of a failed worker until you decide what to keep.

> Note: Do not trust a worker that says it is done. Fetch its branch, read the diff and run the tests before merging. If a worker pushed nothing, retry it with a narrower brief that names what is missing.

Only push to `cloudy-cloud/*` and `fleet/*` branches. Never push to `main`. Protect your main branch with a GitHub ruleset, because workers run with permission checks off.

### Sub-coordinators and waves

For large jobs, the top coordinator gives each area to a sub-coordinator with its own sub-trunk `fleet/<topic>/<area>`. Each sub-coordinator merges its workers, tests its area, and reports. The top coordinator merges the sub-trunks and opens the PR. Git cannot hold both `fleet/x` and `fleet/x/y`, so if that happens name them `fleet/<topic>-<area>`.

For waves, merge wave 1 into the trunk and push it before you start wave 2. Never start a dependent worker before its dependency is merged and pushed.

Keep coordinators on Claude Code, because merging and judging results needs a strong model. Open-model workers suit bulk, well-specified tasks. See [Models and keys](https://cloudycloud.tech/docs/models.html). Check their branches more carefully.

## Limits and costs to watch

| Limit | Value |
|---|---|
| Cloud coordinator delete deadline | 24 hours by default and at most; set shorter with `--max-hours N`. It cannot be extended. A job that must run longer needs a new coordinator from a pushed branch. |
| Worker and nested coordinator delete deadline | `CLOUDY_CLOUD_WORKER_HOURS`, default 6, at most 24 |
| Idle agent | Stopped after 60 minutes with nothing to do |
| One task | Stopped after 29 minutes |
| Nesting depth | `CLOUDY_CLOUD_MAX_DEPTH`, default 3 |
| Agents per session | Asks before going past 200. `CLOUDY_CLOUD_MAX_AGENTS_PER_SESSION` sets a fixed limit |
| Start rate | `CLOUDY_CLOUD_STARTS_PER_MIN`, default 25 a minute. Extra agents show as `queued`. |
| Instabox calls at once | `CLOUDY_CLOUD_MAX_INSTABOX_CALLS`, default 24 |

Every machine in a tree counts against your Instabox machine limit and start rate. If many agents stay `queued`, the machine limit is full. Wait, or use fewer, larger tasks. Stop agents you no longer need with `cloud_agent_stop`, because idle agents cost money until they time out.

> Warning: Only work pushed to GitHub survives. A worker's unpushed work is lost with its machine. When you stop a coordinator, its workers are deleted by its cleanup process or at their own deadline (6 hours by default), so stop or collect them first. Machines your laptop session started are deleted when that session ends, so push or collect their work before you exit.

To see what is running, use the [dashboard](https://cloudycloud.tech/docs/dashboard.html).
