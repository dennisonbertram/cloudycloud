# Cloudy Cloud as a router for agent jobs

The caller hands over a repository and a task. Cloudy Cloud picks the machine, keeps going when a machine, a provider or
a model fails, runs the caller's check, and returns a branch with the check result for the exact commit.

"Agent" is the coding agent that calls the tools. "User" is the person who owns the keys and the bill.
State is what the code did before this work: **built**, **part** or **gap**. All 23 stories are built in 0.8.0;
[STATUS.md](STATUS.md) says which were run on real machines.

## Rules every story must keep

1. **One worker at a time.** No replacement starts until the first machine is confirmed gone: a complete listing omits it
   and `connect` answers `not_found`. A definite refusal, or a deletion the provider confirmed, also counts.
2. **No weaker keys.** The credential mode (keys kept off the machine, or allowed on it) is fixed by the first provider in
   the user's own order. Nothing later (ranking, failover, recovery) may move a job to a weaker mode.
3. **No weaker limits.** Network allowlist, size and machine kind carry over, or the job stops.
4. **No silent loss.** Uncommitted work is never deleted without being saved or reported.
5. **Bounded.** Every retry, round and replacement has a stated maximum.
6. **Stop means stop**, during every retry, check round and move.
7. **Every failure names each provider or model tried, its reason, and an exact next step.**

## Stories

### Send a job
| # | Story | Done when | State |
|---|---|---|---|
| A1 | I send a repo and a task in one call and get a branch back. | The result names the pushed branch and commit. | built |
| A2 | Before starting, I ask where a job could run. | `cloud_agent_explain` lists eligible providers in the order they would be tried and gives a reason for every rejected one, including missing or refused credentials. | part |
| A3 | I give a check command and get a tested branch. | `check: "npm ci && npm test"` runs after the worker finishes. The result says `passed`, `failed` or `not_run` with a reason, for one named commit. A result never describes a commit other than the one tested. | gap |
| A4 | A failed check goes back to the worker before I hear about it. | The failure output is sent to the same worker, 2 rounds by default and 5 at most. The result gives the last outcome and the rounds used. | gap |
| A5 | Sending the same job twice starts one job. | Two calls with one `request_id` return one agent id and create one machine, also after a server restart. | gap |

### Keep going when something fails
| # | Story | Done when | State |
|---|---|---|---|
| B1 | I list the providers I allow, in order; a provider that cannot do the job is skipped. | `CLOUDY_CLOUD_PROVIDERS`; capabilities filter first. | built |
| B2 | A provider refuses a machine: use the next. | Capacity, quota, rate limit, missing key. | built |
| B3 | A provider is down: use the next. | A request that provably never reached the provider (name lookup failed, connection refused) moves on. A timeout after sending is still reconciled first. | gap |
| B4 | A machine starts but its secrets are never applied: use another. | Once its deletion is confirmed, one replacement is tried: the next provider, or the same one if it is the only one. A missing secret or a refused token is not retried. | gap |
| B5 | A machine disappears mid-job: continue from what was pushed. | With `on_loss: "continue"`, at most once per job, also in the first turn and with one provider. The replacement starts from the branch tip on origin, or the original start if nothing was pushed, and is told that later actions may already have happened and must be checked first. | part |
| B6 | The loss cannot be confirmed: tell me what is safe. | The result says `unknown, not retried`, names the last commit on origin, and gives the exact call that starts a copy on a new branch. | gap |
| B7 | A model fails during the job: continue on the fallback. | After the normal retries, a fallback with the same agent, key and host continues on the same machine, files and conversation. Any other fallback stops the turn and keeps the machine. | gap |

### Know what happened and what it cost
| # | Story | Done when | State |
|---|---|---|---|
| C1 | I see where a job ran and why. | Result fields for provider, agent, model, providers skipped and tried, and reasons. | part |
| C2 | I see what a job cost. | Estimated machine cost so far, and model cost over every turn where the agent reports it. Unknown prints as `unknown`. | part |
| C3 | Next week, or from a new session, I can see every job. | `cloudycloud jobs --since 7d` lists repo, provider, outcome, reason, branch, duration and cost, with totals and per-provider success, start time and sample size. `cloud_agent_result` answers for a job from an ended session. | gap |
| C4 | My history stays on my computer. | The job file is private to the user and holds no prompt, reply, key or command output. | gap |

### Stay in control
| # | Story | Done when | State |
|---|---|---|---|
| D1 | I add a second provider without losing the first. | `cloudycloud providers add NAME` refuses a pair that cannot be combined and says why, saves a compatible pair in order, and `cloudycloud providers` lists them with key and credential mode. | gap |
| D2 | My second hosted provider keeps my keys off its machines too. | E2B inserts keys at its network proxy; no key value is in the machine's environment, files or commands. | gap |
| D3 | I prefer the cheapest provider. | `CLOUDY_CLOUD_ROUTE=cheapest` reorders providers after rule 2 has been applied. One with no known price stays after the priced ones, in the user's order. | gap |
| D4 | I cap a job. | `max_minutes` ends the worker's turn early enough to push, then the machine is deleted. | gap |
| D5 | I cap everything at once. | `CLOUDY_CLOUD_MAX_MACHINES` limits this session's machines, replacements included; more jobs wait. | gap |
| D6 | An idle worker with unsaved work is not thrown away. | Before an idle stop, tracked edits are saved to a rescue branch; if that fails, the machine is kept until its deadline. | gap |

## Not in this version

- **Ranking by speed or reliability, and moving a failing provider down the order.** The job file collects the data first.
- **Jobs that outlive a plain session.** Closing one deletes its machines. Named sessions (`mcp-server --session NAME`) keep
  jobs running today.
- **Spend caps in money.** Providers bill differently and model cost is not always known. D4 and D5 bound machine time.
- **A fallback model with another key or agent mid-job.** Keys and allowed hosts are fixed when the machine is created.
- **Hosted accounts and one bill.**
- **Saving stashes, or commits on other local branches of the worker's machine,** before an idle or capped stop. Commits on the job's
  branch are pushed, edits to tracked files go to a rescue branch, and untracked files are named in the result.
- **Counting `cloud_exec` machines, or the workers of a cloud coordinator, toward `CLOUDY_CLOUD_MAX_MACHINES`.**

## Design

| Part | Where | Stories |
|---|---|---|
| Placement | `src/create-routing.mjs`, `place()` in `src/run-subagent.mjs`, `src/providers/instabox.mjs` | A2, B3, B4, C1, D3, D5 |
| Check and repair | new `src/check.mjs`, called from `work()` | A3, A4 |
| Job file | new `src/jobs.mjs`, `cloudycloud jobs` | A5, C2, C3, C4 |
| Keys at E2B's proxy | `src/providers/e2b.mjs`, `credentialsFor()` | D2 |
| Provider commands | new `src/providers-cli.mjs` | D1 |
| Continue after a loss | `src/recovery.mjs`, `work()` | B5, B6, B7, D4, D6 |
