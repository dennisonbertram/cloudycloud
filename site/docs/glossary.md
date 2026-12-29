# Glossary

> The terms used in the Cloudy Cloud docs, such as subagent, worker, coordinator, profile and delete deadline.

Source: https://cloudycloud.tech/docs/glossary.html

The terms used in the Cloudy Cloud docs, with one short definition each.

## Terms

### Subagent

A helper agent that your main session (Claude Code, Codex, opencode, pi, OMP or free-pi) hands a piece of work to. Cloudy Cloud runs each subagent on its own cloud machine instead of on your laptop.

### Cloud agent

A subagent started with the `cloud_agent` tool. It uses the saved default worker profile (Claude Code initially), or a profile selected for that request. It runs in a remote sandbox on the committed and tracked files of your repo and pushes its work to its own branch.

### Worker

The default role of a cloud agent: it does the task it was given and does not start agents of its own.

### Coordinator

A cloud agent started with `role: "coordinator"`, which gets `cloudycloud` installed and can start its own cloud agents, limited by `CLOUDY_CLOUD_MAX_DEPTH` (default 3). A cloud coordinator is the longer-lived kind that runs on its own machine and keeps working with your laptop closed.

### Box (machine)

A sandbox machine created by a configured provider for one cloud agent. It is deleted when the agent stops or at its delete deadline.

### Profile

A named setting that runs a worker on another model or another agent, such as `glm`, `pi-glm`, `omp-glm`, `codex`, `opencode-glm` or `openrouter`. Without a request-specific profile, a worker uses the saved default profile (Claude Code initially). See [Models and keys](https://cloudycloud.tech/docs/models.html).

### Harness

The coding agent that runs on a worker machine: `claude` (Claude Code), `pi`, `omp` (oh-my-pi), `codex` or `opencode`. A profile sets it, and `"harness"` sets it in `profiles.json`.

### Main session (host)

The coding agent you talk to, started with `cloudycloud` (Claude Code), `cloudycloud codex`, `cloudycloud opencode`, `cloudycloud pi`, `cloudycloud omp` or `cloudycloud free-pi`. It gets the `cloud_agent` tools. It is separate from the harness of the workers it starts.

### MCP sync

The opt-in copy of chosen MCP servers from your Claude Code settings to cloud subagents, whichever agent each one runs (Claude Code, pi, oh-my-pi, Codex or opencode). You add each server with `cloudycloud mcp add NAME`. The list is saved in `~/.config/cloudy-cloud/mcp.json`, and tokens stay in Instabox. See [MCP servers for subagents](https://cloudycloud.tech/docs/mcp.html).

### Branch cloudy-cloud/<id>

The git branch a subagent works on and pushes to your `origin` remote; `<id>` is the agent id shown by `cloud_agent_list`.

### Task mode

The way `cloud_agent` runs as a background task when your Claude Code supports MCP tasks, so its progress shows in `/tasks` and its result arrives on its own.

### Idle stop

Cloudy Cloud stops a subagent after 10 idle minutes. Default ephemeral sessions also stop agents when the session ends; named MCP sessions can reconnect to a local owner.

### Delete deadline

The fixed time at which Instabox deletes a machine in any state: 6 hours by default for workers (set `CLOUDY_CLOUD_WORKER_HOURS`, up to 24), counted from when machine creation starts, not when it finishes, and at most 24 hours for a cloud coordinator. It cannot be extended, so push your work before it.

### Reaper

A separate cleanup process that the session starts. After the session is gone, even after a hard kill, it deletes every machine the session created.

### Setup-token

The long-lived token that `claude setup-token` creates (it starts with `sk-ant-oat01-`). It lets cloud agents use your Claude subscription, as `CLAUDE_CODE_OAUTH_TOKEN`.

### Event log

The file `~/.config/cloudy-cloud/events.jsonl`, where the MCP server appends one JSON line per agent event. It stays on your computer and the dashboard reads it.

### Dashboard

A read-only web page on your own machine, opened with `cloudycloud dashboard`, that shows every box and the messages between your session and each subagent.

## Related pages

See [How it works](https://cloudycloud.tech/docs/how-it-works.html), [Command and tool reference](https://cloudycloud.tech/docs/reference.html) and the [FAQ](https://cloudycloud.tech/docs/faq.html).
