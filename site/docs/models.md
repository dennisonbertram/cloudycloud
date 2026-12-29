# Models and keys

> Choose the agent and model for a subagent (Claude Code, pi, oh-my-pi, Codex or opencode) and set up the keys each one needs.

Source: https://cloudycloud.tech/docs/models.html

Cloudy Cloud uses your own keys. Workers use the configured default profile (Claude Code unless you changed it), or a request can name a profile.

This page covers the supported worker profiles: Claude Code, pi, oh-my-pi (`omp`), Codex and opencode. Each section says which credential that agent needs. The main session, which you start with a built-in launcher or connect through the standalone MCP server, is covered in [Getting started](https://cloudycloud.tech/docs/index.html#other-hosts).

## Bring your own keys

Each user supplies their own credentials, because Anthropic's terms require each end user to use their own.

You pay your providers directly. Cloudy Cloud does not resell model access, and this page gives no prices.

## Claude credentials

Applies to workers whose selected profile runs Claude Code (including the saved default when it resolves to Claude), and to a Claude Code main session. Workers on pi, omp, Codex or opencode profiles do not use it. Setup asks for it if you choose Claude workers. See [Getting started](https://cloudycloud.tech/docs/index.html#agent-credentials).

Claude Code subagents need one Claude credential. The setup step (`cloudycloud setup`) asks for it when you choose claude (or want Claude workers); it does not ask if you run only Codex, opencode or pi. Two kinds work:

- **A token from `claude setup-token`** (starts with `sk-ant-oat01-`). This uses your Claude subscription. At the Claude step, press Enter and setup runs `claude setup-token` for you, or paste a token you made yourself. Setup checks the token with one small Claude request. It is saved as `CLAUDE_CODE_OAUTH_TOKEN`.
- **An Anthropic API key** (`ANTHROPIC_API_KEY`). Setup does not ask for it. Add the line `ANTHROPIC_API_KEY=...` to the env file yourself (see below). Usage is billed per use.

If both are saved, subagents use the token and not the API key.

To keep working past a usage limit, save more than one Claude account: run `cloudycloud accounts add` once for each and sign in with that account in the browser. Run `cloudycloud accounts import` to do that for each Claude subscription that is turned on in [Claw Router](https://github.com/dennisonbertram/claw-router) and not saved yet: it names each account and opens the sign-in. A sign-in lasts a year and does not change the one that Claw Router uses. When an agent reaches the session or weekly limit of its account, the same conversation goes on with the next account, on the same machine and with the same files, and the result says so. New agents start on the account with the most room. If [Claw Router](https://github.com/dennisonbertram/claw-router) (`cr`) is installed, its reading of each account decides which one that is; otherwise the saved order does, and an account at its limit is left out until it resets. On Vercel, Modal, E2B, Daytona and Cloudflare a running agent keeps the account it started on, and the next agent starts on another.

Setup saves all keys to `~/.config/cloudy-cloud/env`. Setup creates the folder with mode 700 and writes the file so that only your user account can read it. The file is plain text with one `NAME=value` line per key. To use another location, set `CLOUDY_CLOUD_CONFIG`.

## Default model and choosing another

When a request has no `profile`, Cloudy Cloud uses the saved default worker profile. It is Claude Code unless you set another profile with `cloudycloud setup --default-profile NAME`. To pick a Claude model, pass the optional `model` argument of `cloud_agent`, for example `haiku`.

To run a subagent on another agent or a non-Claude model, pass the `profile` argument of `cloud_agent`. Do not use `model` for non-Claude models, except as noted for `openrouter`, `codex-openrouter` and `opencode-openrouter`. You can ask in plain language, for example "use a glm subagent for this". Follow-up messages to that subagent reuse its profile.

## What has been verified

This table is the one status list. Other pages link here. "Verified live" means it ran on a real machine and the result was checked. "Partly verified" means only the named check was done. "Not verified on a real machine" means tests with a fake sandbox only. The same terms apply to [your own machine](https://cloudycloud.tech/docs/self-hosted.html), where no Codex, opencode, pi or omp worker has run.

| Agent | As main session | As worker |
|---|---|---|
| Claude Code | Verified live | Verified live |
| pi | Partly verified: MCP connection only, no model turn | Verified live |
| oh-my-pi (OMP) | Partly verified: MCP connection only, no model turn | Verified live (follow-ups by unit tests only) |
| Codex | Verified live (codex-cli 0.180.0) | Not verified on a real machine |
| opencode | Verified live | Not verified on a real machine |
| free-pi | Partly verified: `mcp list` only | Cannot be a worker |

## Worker agents at a glance

| Agent on the machine | Profiles | Credential it needs | Started as | Status |
|---|---|---|---|---|
| Claude Code (default) | none, or `glm`, `deepseek`, `particle`, `openrouter` | Claude token or API key; for the four profiles, the provider key instead | `claude -p ... --output-format stream-json` | Verified live, including GLM and DeepSeek through Particle.ai |
| pi | `pi-glm`, `pi-deepseek`, `pi-particle` | `PARTICLE_API_KEY` | `pi --mode json --provider worker --model ... --session ID` | Verified live (`pi-glm`) |
| oh-my-pi | `omp-glm`, `omp-deepseek`, `omp-particle` | `PARTICLE_API_KEY` | `omp -p --mode json --model worker/MODEL [--session ID] ...` | Verified live (`omp-glm`) |
| Codex | `codex`, `codex-chatgpt`, `codex-openrouter` | `OPENAI_API_KEY`, your ChatGPT login file, or `OPENROUTER_API_KEY` | `CODEX_HOME=~/codex-home codex exec [resume ID] --json --dangerously-bypass-approvals-and-sandbox -c developer_instructions=... -` | Not verified on a real machine |
| opencode | `opencode-glm`, `opencode-deepseek`, `opencode-particle`, `opencode-openrouter` | `PARTICLE_API_KEY` or `OPENROUTER_API_KEY` | `opencode run --format json --model worker/MODEL [--session ses_...]` | Not verified on a real machine |

free-pi can be a main session but not a worker: free-pi-cli has no headless mode, and its terms forbid scripted use.

## Built-in profiles

| Profile | Provider | Model id | Key needed | Notes |
|---|---|---|---|---|
| `glm` | Particle.ai | `z-ai/glm-5.3-flash` | `PARTICLE_API_KEY` | Runs Claude Code on the model. |
| `deepseek` | Particle.ai | `deepseek-ai/deepseek-v41-flash-1017` | `PARTICLE_API_KEY` | Runs Claude Code on the model. |
| `particle` | Particle.ai | `particle-ai/particle-1` | `PARTICLE_API_KEY` | Runs Claude Code on the model. |
| `pi-glm` | Particle.ai | `z-ai/glm-5.3-flash` | `PARTICLE_API_KEY` | Runs the pi coding agent, not Claude Code. |
| `pi-deepseek` | Particle.ai | `deepseek-ai/deepseek-v41-flash-1017` | `PARTICLE_API_KEY` | Runs the pi coding agent. |
| `pi-particle` | Particle.ai | `particle-ai/particle-1` | `PARTICLE_API_KEY` | Runs the pi coding agent. |
| `omp-glm` | Particle.ai | `z-ai/glm-5.3-flash` | `PARTICLE_API_KEY` | Runs the oh-my-pi (`omp`) coding agent, not Claude Code. |
| `omp-deepseek` | Particle.ai | `deepseek-ai/deepseek-v41-flash-1017` | `PARTICLE_API_KEY` | Runs the oh-my-pi coding agent. |
| `omp-particle` | Particle.ai | `particle-ai/particle-1` | `PARTICLE_API_KEY` | Runs the oh-my-pi coding agent. |
| `codex` | OpenAI | Codex's own default | `OPENAI_API_KEY` | Runs the Codex CLI. See The codex profiles. |
| `codex-chatgpt` | OpenAI, through your ChatGPT plan | Codex's own default | The login file `~/.config/cloudy-cloud/codex-auth.json` | Runs the Codex CLI. |
| `codex-openrouter` | OpenRouter | None built in. You pass one. | `OPENROUTER_API_KEY` | Runs the Codex CLI. |
| `opencode-glm` | Particle.ai | `z-ai/glm-5.3-flash` | `PARTICLE_API_KEY` | Runs opencode. See The opencode profiles. |
| `opencode-deepseek` | Particle.ai | `deepseek-ai/deepseek-v41-flash-1017` | `PARTICLE_API_KEY` | Runs opencode. |
| `opencode-particle` | Particle.ai | `particle-ai/particle-1` | `PARTICLE_API_KEY` | Runs opencode. |
| `opencode-openrouter` | OpenRouter | None built in. You pass one. | `OPENROUTER_API_KEY` | Runs opencode. |
| `openrouter` | OpenRouter | None built in. You pass one. | `OPENROUTER_API_KEY` | Runs Claude Code. See OpenRouter. |

A profile worker receives only its own provider key. It never receives your Claude credential. The one exception to "a key" is `codex-chatgpt`, which receives your ChatGPT login file. If the key for a profile is missing, `cloud_agent` fails at once and names the key. Coordinators always run Claude Code, so a coordinator cannot use a pi, omp, Codex or opencode profile.

### The pi profiles

The `pi-*` profiles run the [pi coding agent](https://pi.dev) in the worker instead of Claude Code. They use none of your Claude allowance. Results from pi workers have no cost line. They get the MCP servers from `cloudycloud mcp add`, except `sse` servers, because pi has no SSE transport. See [MCP servers for subagents](https://cloudycloud.tech/docs/mcp.html).

### The omp profiles

The `omp-*` profiles run [oh-my-pi](https://github.com/can1357/oh-my-pi) (the `omp` command) in the worker instead of Claude Code. oh-my-pi is a fork of pi rewritten as a coding-first agent. It adds LSP support, persistent Python and Bun kernels, subagents and many providers. The profiles use the same three Particle.ai models as the pi profiles, and none of your Claude allowance.

Each omp worker installs the pinned oh-my-pi release v18.18.7 with the official installer, which checks the binary's SHA-256. The binary is about 243 MB and is downloaded on every omp worker, so an omp worker starts slower than a pi or Claude worker. In one live check the whole omp worker setup (clone, first push, omp install and config) took about 20 seconds from machine creation to running, against 11 seconds for a pi worker started at the same time (one run each). Results from omp workers have no cost line. A follow-up resumes the same omp session. omp workers get the servers from `cloudycloud mcp add`, including `sse` servers.

### The codex profiles

The `codex`, `codex-chatgpt` and `codex-openrouter` profiles run the [Codex CLI](https://github.com/openai/codex) in the worker. Cloudy Cloud installs the pinned `@openai/codex@0.166.0` under `~/.local` and runs `codex exec --json` with `CODEX_HOME=~/codex-home`. Follow-up messages use `codex exec resume ID`. Servers from `cloudycloud mcp add` go into `~/codex-home/config.toml`, except `sse` servers and entries that Codex cannot read a secret from. Skipped servers are named in the reply.

Codex only speaks the Responses API, and Particle.ai does not offer it, so there is no `codex-glm`. Set up the credential for the profile you use:

**`codex` (OpenAI API key).** Create a key at [platform.openai.com/api-keys](https://platform.openai.com/api-keys). `cloudycloud setup --more` asks for it when codex is chosen or installed (plain setup asks when codex is chosen and no other worker credential is saved), and stores it as an Instabox secret. To do it by hand on Instabox, store it as a proxy secret limited to OpenAI, then add the name to `CLOUDY_CLOUD_PROXY_SECRETS` in `~/.config/cloudy-cloud/env`:

```
printf %s "$OPENAI_API_KEY" | npx --yes instabox@latest secrets set OPENAI_API_KEY --host api.openai.com
```

- On a self-hosted machine, add the line `OPENAI_API_KEY=...` to the env file.

**`codex-chatgpt` (ChatGPT plan).** On your computer run `codex login` and choose "Sign in with ChatGPT". Then copy the login file where Cloudy Cloud reads it:

```
install -m 600 ~/.codex/auth.json ~/.config/cloudy-cloud/codex-auth.json
```

- Set `CLOUDY_CLOUD_CODEX_AUTH` to use another path. The file must have mode 600. This is the one real credential that Cloudy Cloud sends to a machine as a file, even on Instabox, because a ChatGPT login cannot be a proxy secret. Its tokens are scrubbed from replies, and the machine may refresh them. Do not pass `model` unless your plan supports it: with no model, Codex uses the default model of your plan.
- **`codex-openrouter`.** Uses `OPENROUTER_API_KEY`, set up as in OpenRouter. Pass the OpenRouter model id in `model`.

> Note: Not verified on a real machine (see the status table). Resume and the ChatGPT-login error message were also recorded locally with `codex exec`.

### The opencode profiles

The `opencode-*` profiles run [opencode](https://opencode.ai) in the worker. Cloudy Cloud installs the pinned `opencode-ai@1.18.31` with npm under `~/.local` and runs `opencode run --format json --model worker/MODEL`. A follow-up passes `--session ses_...`. The configuration is `~/opencode-agent/opencode.json` (mode 600). It holds key names such as `{env:PARTICLE_API_KEY}` for the model provider — never the model key itself — plus the servers from `cloudycloud mcp add`; an MCP header or env value you consented to copy with `--allow-literal` is written into this file as a real value. Keys: `opencode-glm`, `opencode-deepseek` and `opencode-particle` use `PARTICLE_API_KEY`, and `opencode-openrouter` uses `OPENROUTER_API_KEY` and needs `model`. Both are set up with `cloudycloud setup --more` (see OpenRouter for the second).

No profile uses opencode's own login, because that would copy a login to the machine.

> Note: Not verified on a real machine (see the status table).

## OpenRouter

To use OpenRouter:

1. Create a key at [openrouter.ai/keys](https://openrouter.ai/keys).
2. Run `cloudycloud setup --more` and paste it at the OpenRouter step. It is saved as `OPENROUTER_API_KEY`.
3. Start a subagent with `profile: "openrouter"` (Claude Code), `"codex-openrouter"` (Codex) or `"opencode-openrouter"` (opencode), and pass the OpenRouter model id in `model`. These are the cases where `model` goes with a non-Claude model, because the profiles have no built-in model.

If you pass no model, the call fails with "needs a model". To avoid passing it every time, set a `model` for `openrouter` in `profiles.json` (below).

> Note: Signing in with OpenRouter is not available: you paste an API key. A ChatGPT sign-in works only through the `codex-chatgpt` profile (see above).

## Your own profiles

Create `~/.config/cloudy-cloud/profiles.json` (or point `CLOUDY_CLOUD_PROFILES` at another file) to override a built-in profile or add one:

```
{
  "openrouter": {
    "format": "anthropic",
    "baseUrl": "https://openrouter.ai/api",
    "model": "MODEL-ID",
    "keyName": "OPENROUTER_API_KEY"
  }
}
```

`format` is `anthropic` or `openai`. `keyName` must be a key in your env file whose name ends in `_API_KEY`. An optional `"harness"` is `"claude"` (the default), `"pi"`, `"omp"`, `"codex"` or `"opencode"`. It picks the agent that runs on the machine. The `codex` and `opencode` harnesses need `"format": "openai"`, and `codex` needs a provider that offers the Responses API. A `codex` profile can use `"auth": "chatgpt"` instead of `keyName`. Replace `MODEL-ID` with a model id from your provider.

Two more optional fields on any profile:

- `"fallback"`: a list of profile names. When the profile has no key, or the provider refuses a one-token check before the machine starts, the server tries these profiles in order. The result says which profile ran. A `fallback` argument on `cloud_agent` overrides it, and `"preflight": false` on the call skips the check.
- `"maxConcurrent"`: a positive whole number, the most agents this profile runs at once. Extra agents wait in the queue. `CLOUDY_CLOUD_PROFILE_MAX` sets the same cap for every profile that has no `maxConcurrent`.

```
{ "my-openrouter": { "format": "anthropic", "baseUrl": "https://openrouter.ai/api", "model": "MODEL-ID", "keyName": "OPENROUTER_API_KEY", "fallback": ["glm"], "maxConcurrent": 6 } }
```

## Adding or changing keys later

- Run `cloudycloud setup` again (`--more` for the Particle.ai and OpenRouter steps). It shows each saved key masked and asks before replacing it. The optional steps can be skipped with Enter. `setup --more` asks for `OPENAI_API_KEY` when codex is chosen or installed; plain setup asks for it when codex is chosen and no other worker credential is saved. Setup does not set up the Codex login file: see The codex profiles.
- Or edit `~/.config/cloudy-cloud/env` directly. Keep the file private. To remove all saved keys, delete it.
- Worker and profile keys in `~/.config/cloudy-cloud/env` reload before each new worker. Replacing the provider API key (such as `INSTABOX_API_KEY`) requires restarting `cloudycloud`.

> Warning: On Instabox and microsandbox, provider keys stay behind proxy/host-side substitution so workers see only placeholders. On providers without proxy secrets (self-hosted, boat, and e2b unless `CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes`), the key is stored on each worker machine that uses that profile, where a prompt-injected worker could read it. Use keys you can revoke.
