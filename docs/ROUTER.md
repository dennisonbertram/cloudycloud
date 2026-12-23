# Cloudy Cloud as a router for agent jobs

Status: draft for review. The caller hands over a repository and a task. Cloudy Cloud picks the machine, the agent and
the model, keeps going when one of them fails, and returns a branch with the result of the checks that were run on it.

Limits that hold throughout: users bring their own keys; there is no hosted service; a request that keeps keys off the
machine never moves to a provider that puts them on it; a possible duplicate machine is never started silently.

"Agent" below is the coding agent that calls the tools. "User" is the person who owns the keys and the bill.

## Stories

State: **built** (works today), **part** (some of it works), **gap** (does not exist).

### Send a job
| # | Story | Done when | State |
|---|---|---|---|
| A1 | As an agent, I send a repo and a task in one call and get a branch back. | `cloud_agent` returns an id; the result names the pushed branch. | built |
| A2 | As an agent, I ask which machines and models could run a job before I start it. | `cloud_agent_explain` lists eligible and rejected providers with reasons, in the order they would be tried, and starts nothing. | part: no order or ranking |
| A3 | As an agent, I give a check command and get a branch that was tested. | `check: "npm test"` runs on the machine after the agent finishes. The result says passed, failed or could not run, for the exact pushed commit. | gap |
| A4 | As an agent, I want a failed check sent back to the worker before I hear about it. | The failure output goes to the same worker, at most a fixed number of rounds; the result gives the last outcome and the rounds used. | gap (autofix does this only through a pull request) |

### Choose where it runs
| # | Story | Done when | State |
|---|---|---|---|
| B1 | As a user, I list the providers I allow, in order. | `CLOUDY_CLOUD_PROVIDERS` is honoured. | built |
| B2 | As a user, I ask for the cheapest, the fastest or the most reliable provider. | One setting and one per-call argument choose the order; a provider with no data is never ranked on a guess. | gap |
| B3 | As a user, a provider that cannot do what the job needs is skipped. | Capabilities filter first, ranking second. | built |
| B4 | As an agent, I see which provider, agent and model ran the job and why. | The result carries the choice, everything skipped or tried, and the reasons, as text and as fields. | part: text only |
| B5 | As a user with a second cloud provider, my keys stay off its machines too. | A second hosted provider passes the provider contract with proxy secrets. | gap |

### Keep going when something fails
| # | Story | Done when | State |
|---|---|---|---|
| C1 | A provider refuses a machine: use the next one. | Capacity, quota, rate limit and missing key move on. | built |
| C2 | A machine starts but never becomes ready (for example its secrets are not applied): use another. | The machine is confirmed deleted, then the next provider is tried. With one provider, one fresh machine is tried. | gap |
| C3 | A provider keeps failing: stop sending it every new job. | After repeated recent failures it moves to the end of the order for a short time, then gets another chance. | gap |
| C4 | A machine disappears mid-job: continue elsewhere from the last pushed commit. | With `on_loss: "continue"`, the loss is confirmed, a new machine starts from the checkpoint, and the worker is told what happened. | part: by hand with `cloud_agent_recover` |
| C5 | A model has no key or is refused at start: use the fallback. | Profile `fallback`. | built |
| C6 | A model provider fails during the job: continue on the fallback model. | After the normal retries, the job continues on the next profile from the last pushed commit. | gap |
| C7 | Nothing can run the job: say so and say how to fix it. | One message with each provider's reason and an exact next step. | built |

### Know what it costs and how well it works
| # | Story | Done when | State |
|---|---|---|---|
| D1 | As a user, I see what a job cost. | The result gives machine time and price, and model cost where the agent reports it; unknown is shown as unknown. | gap (model cost only) |
| D2 | As a user, I compare providers on my own jobs. | `cloudycloud stats` shows, per provider, jobs, start success, median start time and cost, with sample sizes. | gap |
| D3 | As a user, my job history stays on my computer. | Records are local, private to the user, and hold no prompts, keys, repo names or output. | gap |
| D4 | As a user, I cap what a job may use. | A per-job time limit deletes the machine. | part: one global limit |

### Trust
| # | Story | Done when | State |
|---|---|---|---|
| E1 | A retry never runs the same job twice at once. | No replacement starts until the first machine is confirmed gone. | built; must hold for C2, C4 and C6 |
| E2 | Failover never weakens a rule the job was given. | Secret handling, network limits, size and machine kind carry over or the job stops. | built; must hold for C2, C4 and C6 |
| E3 | Stop means stop. | Stopping during any retry, check round or move leaves no machine behind. | built; must hold for new paths |
