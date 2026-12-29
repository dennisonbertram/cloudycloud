// Help for `cloudy-cloud` subcommands.
import { fileURLToPath } from 'node:url';
import { sandboxNames } from './providers/facts.mjs';
// Every line is at most 80 columns. The top-level help lives in bin/cloudy-cloud (it must work without node).
const WIDTH = 80;
const PROVIDER_NAMES = sandboxNames();
const ONE_OF = `${PROVIDER_NAMES.slice(0, -1).join(', ')} or ${PROVIDER_NAMES.at(-1)}`;

// Wraps words to WIDTH; later lines start with `indent`.
function wrap(text, first = '', indent = '') {
  const lines = [];
  let line = first;
  for (const w of text.split(' ')) {
    if (line.trim() && line.length + 1 + w.length > WIDTH) { lines.push(line); line = indent + w; }
    else line += (line.trim() && !line.endsWith(' ') ? ' ' : '') + w;
  }
  return [...lines, line];
}

// usages: arrays of pieces that stay together when a line wraps. Returns the wrapped Usage line(s) only.
function usageLines(usages) {
  return usages.flatMap((u, i) => wrap(u.map((x) => x.replaceAll(' ', '\u00a0')).join(' '), i ? '       cloudycloud' : 'Usage: cloudycloud', '         ').map((l) => l.replaceAll('\u00a0', ' ')));
}

// usages: arrays of pieces that stay together when a line wraps; rows: [option, meaning].
export function render({ desc, usages, rows = [], note }) {
  const out = [...wrap(desc), '', ...usageLines(usages)];
  if (rows.length) {
    const w = Math.min(Math.max(...rows.map(([a]) => a.length)), 22);
    out.push('');
    for (const [a, b] of rows) {
      if (a.length > w) out.push(`  ${a}`, ...wrap(b, `  ${' '.repeat(w)}  `, `  ${' '.repeat(w)}  `));
      else out.push(...wrap(b, `  ${a.padEnd(w)}  `, `  ${' '.repeat(w)}  `));
    }
  }
  if (note) out.push('', ...wrap(note));
  return out.join('\n');
}

const ID = '<id>';
const WHERE = '<id> is an agent id or a machine name, as `cloudycloud ls` prints them. Use provider:id or provider:name to select a machine when needed.';
const cmds = {
  cloud: { desc: 'Start a cloud coordinator for this repository and attach to its Claude session, in one command. Run inside a git clone whose origin is on github.com.', usages: [['cloud', '[--name N]', '[--branch B]', '[--max-hours H]', '[--model M]', '[--env FILE]...', '[--account LABEL]', '[--no-attach]', '[--json]']], rows: [
    ['--name N', 'Coordinator name (default: <owner>-<repo>-<branch> as a slug)'],
    ['--branch B', 'Branch to clone (default: the current branch)'],
    ['--max-hours H', 'Delete the machine after H hours (up to 24, the default)'],
    ['--model M', 'Claude Code model for the session'],
    ['--env FILE', 'Bridge variables from a dotenv file (repeatable)'],
    ['--account LABEL', 'Use a specific saved Claude account for this coordinator'],
    ['--no-attach', 'Start the coordinator without attaching'],
    ['--json', 'Print the start result as JSON'],
  ], note: 'The repo is the origin URL and the machine clones from GitHub, so local commits and uncommitted edits are flagged first — on a terminal you confirm, off one the command refuses and names the push command. A running coordinator of the same name whose repo and branch match is reattached to instead of restarted.' },
  on: { desc: 'Turn on cloud agents in every session of your coding agents, so plain `claude`, `codex`, `opencode`, `pi` and `omp` can use them.', usages: [['on', '[claude] [codex] [opencode] [pi] [omp]'], ['on', '--status']], rows: [['--status', 'Print which installed agents have cloud agents on']], note: 'With no name it covers every one of these agents that is installed. It adds the MCP server `cloud` to the agent\'s own user settings and lets the agent use its tools without asking. It also installs the Cloudy Cloud skills (~/.claude/skills for Claude Code, ~/.agents/skills for the others), which later versions keep current. The agent\'s built-in subagents stay available. Restart open sessions afterwards. Undo: cloudycloud off' },
  off: { desc: 'Turn off cloud agents in ordinary sessions of your coding agents.', usages: [['off', '[claude] [codex] [opencode] [pi] [omp]']], note: 'With no name it covers every agent that is installed. Removes only what `cloudycloud on` added, and the Cloudy Cloud skills unless you edited them. Your keys stay saved, and `cloudycloud` still starts a session with cloud agents. OMP also reads the MCP servers of Claude Code, Codex and opencode, so turn those off too if OMP should not have cloud agents.' },
  ls: { desc: 'List your Cloudy Cloud machines (short for `machines ls`).', usages: [['ls', '[--json]']] },
  setup: { desc: 'Check your tools and save your keys.', usages: [['setup', '[--more]', '[--check-only]', '[--default-profile NAME]'], ['setup', '--provider NAME']], rows: [
    ['--more', 'Add coordinators, usage alerts and other model keys'],
    ['--check-only', 'Check everything and change nothing'],
    ['--provider NAME', `Check or configure one provider: ${ONE_OF}`],
    ['--default-profile NAME', 'Set the profile used when a request omits profile'],
    ['CLOUDY_CLOUD_PROVIDERS', 'Set a comma-separated provider list to check readiness for every configured provider'],
  ], note: 'Run it in a terminal: it asks for your keys.' },
  providers: { desc: 'The services and computers that run your cloud agents, in the order they are tried.', usages: [['providers', '[--json]'], ['providers', 'add', '<name>', '[--first]'], ['providers', 'test', '<name>', '[--json]'], ['providers', 'rm', '<name>']], rows: [
    ['(no command)', 'Your providers, where your keys go, what would stop one, and what else you can add'],
    ['add <name>', `Add ${ONE_OF}. A sandbox service asks for its key, then starts one small sandbox as a test. Run it again to replace the key`],
    ['--first', 'Try the added provider before the others'],
    ['test <name>', 'Start one small sandbox there, use it and delete it'],
    ['rm <name>', 'Take a provider off the list; its key stays saved'],
  ], note: 'Each service bills you directly. All providers in one list must handle your GitHub and model keys the same way. No key value is printed. To rent whole servers, see: cloudycloud servers --help' },
  host: { desc: 'Run sandboxes on your own computers instead of a sandbox service.', usages: [['host', 'start', '[--slots N]'], ['host', 'add', '<name>', '<code>'], ['host', 'add', '--local'], ['host', 'ls', '[--json]'], ['host', 'keys'], ['host', 'rm', '<name>'], ['host', 'code|status|stop'], ['host', 'revoke', '<computer>']], rows: [
    ['start', 'On the computer that runs sandboxes: set it up, start its background service and print the command that registers it'],
    ['--slots N', 'How many sandboxes may run there at once'],
    ['add <name> <code>', 'On the computer you work on: register a host'],
    ['add --local', 'Use this same computer as a host'],
    ['ls', 'Your hosts, whether they are online, and how full they are'],
    ['keys', 'Save the GitHub and Claude tokens that jobs on your hosts use'],
    ['rm <name>', 'Stop using a host'],
    ['code', 'On the host: print a new registration command'],
    ['status', 'On the host: is the service running, and which computers may use it'],
    ['revoke <computer>', 'On the host: stop a computer from using it'],
    ['stop', 'On the host: stop the background service'],
    ['serve', 'On the host: run the service in this terminal'],
  ], note: 'A Mac needs Apple silicon. Other computers reach a host over Tailscale.' },
  servers: { desc: 'Rent servers that run your cloud agents, and give them back.', usages: [['servers', '[--json]'], ['servers', 'types', '[PROVIDER]', '[--json]'], ['servers', 'rent', 'PROVIDER', '--type TYPE', '--hours N', '[--region R]', '[--max-cost AMOUNT]'], ['servers', 'extend', 'NAME', '--hours N', '[--max-cost AMOUNT]'], ['servers', 'release', 'NAME', '[--elsewhere]'], ['servers', 'resume', 'NAME'], ['servers', 'limit', '[AMOUNT CURRENCY]']], rows: [
    ['(no command)', 'The servers you rent, what they cost and when they are given back'],
    ['types', 'What you can rent now, with live prices'],
    ['rent', 'Show the price, ask, then order a server and set it up. It bills from the order until it is given back'],
    ['extend', 'Give a server back N hours later'],
    ['release', 'Give a server back now'],
    ['--elsewhere', 'Give back a server that was rented on another computer'],
    ['resume', 'Continue a setup that stopped, or repair a server that does not answer'],
    ['limit', 'The most that coding agents may spend on servers in 30 days. It is zero until you set it, in a terminal'],
    ['--max-cost AMOUNT', 'The most that the server may cost in total. Needed without a terminal'],
  ], note: 'This computer gives each server back at the end of its last paid hour, also when no session is open. Add a server provider first: cloudycloud providers add NAME.' },
  shell: { desc: 'Open a shell on a cloud machine, or run one command there.', usages: [['shell', ID, '[-- command [args...]]']], rows: [
    ['(no command)', 'Interactive login shell on the machine'],
    ['-- command', 'Run the command, stream its output and exit with its exit code'],
  ], note: `Each argument after -- reaches the machine unchanged. Do not put secrets in the command. ${WHERE}` },
  display: { desc: "Print a link to a cloud machine's desktop. Only the link goes to stdout.", usages: [['display', ID, '[--control]', '[--ttl SECONDS]'], ['display', ID, '--screenshot FILE'], ['display', ID, '--unshare']], rows: [
    ['(default)', 'View-only link; stops taking new viewers after 1 hour'],
    ['--control', 'Let the viewer click and type'],
    ['--ttl SECONDS', 'Seconds until the link stops taking new viewers, 60 to 86400'],
    ['--screenshot FILE', 'Write a PNG of the screen to FILE and print the path'],
    ['--unshare', 'Revoke every display link for the machine, including connected viewers'],
  ], note: `Display links are available only when the machine's provider supports them; omarchy has no desktop and macos is not verified. ${WHERE}` },
  open: { desc: "Reach an app (for example a dev server) running on a cloud agent's machine.", usages: [['open', ID, '<port>', '[--share]'], ['open', ID, '<port>', '--unshare']], rows: [
    ['<port>', 'App port on the machine, or LOCAL:REMOTE to use another port on your computer'],
    ['(default)', 'Private tunnel to http://127.0.0.1:<port> until you press Ctrl-C'],
    ['--share', 'Publish a share link (private link on Instabox, token-gated on Boat, public URL on E2B)'],
    ['--unshare', 'Remove that link (where supported by the provider)'],
  ], note: "Start the app in the background on the machine (nohup npm run dev > /tmp/dev.log 2>&1 &), because a turn's foreground processes end with the turn. The tunnel and link stop when the machine is deleted." },
  mcp: { desc: 'Choose which MCP servers cloud agents get.', usages: [['mcp', 'add', '<name>', '[--allow-literal]'], ['mcp', 'ls', '[--json]'], ['mcp', 'rm', '<name>']], rows: [
    ['add <name>', 'Give cloud agents the MCP server <name> from your Claude Code settings'],
    ['ls [--json]', 'List the servers cloud agents get (or as JSON)'],
    ['rm <name>', 'Stop giving cloud agents that server'],
    ['--allow-literal', 'Copy the actual credential value into the agent\'s config file on agent machines'],
  ], note: "Claude Code's own `mcp list` and `mcp add <name> -- <command>` still go to claude." },
  'mcp-server': { desc: 'Run the Cloudy Cloud MCP server on stdio, for MCP clients other than the built-in hosts.', usages: [['mcp-server', '[--repo PATH]', '[--session NAME]']], rows: [
    ['--repo PATH', 'Bind cloud agents to this workspace (default: the current directory)'],
    ['--session NAME', 'Share cloud agents across MCP client connections and reconnects; combine with --repo'],
  ], note: 'Named sessions use one private local owner process while agents are open. The server reads its keys from ~/.config/cloudy-cloud/env itself; run `cloudycloud setup` once first. For Claude Code, Codex, opencode, pi and OMP, `cloudycloud on` registers this server for you.' },
  run: { desc: 'Give one cloud agent a task and print its result when it finishes.', usages: [['run', '[--repo PATH]', '[--profile NAME]', '[--workspace PATH]', '[--session NAME]', '[--timeout SECONDS]', '[--description TEXT]', '[--model NAME]', '[--issue N]', '[--base REF]', '[--check COMMAND]', '[--check-rounds N]', '[--check-timeout MINUTES]', '[--on-loss continue]', '[--max-minutes N]', '[--files-in DIR]', '[--files-out DIR]', '[--explain]', '[--json]', '--', '<prompt>']], rows: [
    ['--repo PATH', 'Repository with a github.com origin (default: the one you are in)'],
    ['--profile NAME', 'Profile (model and agent program) (default: saved default profile)'],
    ['--workspace PATH', 'Run the agent in a directory inside the bound repository'],
    ['--session NAME', 'Attach to a named MCP owner session; without it, the command creates a temporary owner'],
    ['--timeout SECONDS', 'Maximum wait (default: 2100 seconds; maximum: 86400)'],
    ['--description TEXT', 'Short label'],
    ['--model NAME', 'Model override where the profile supports it'],
    ['--issue N', 'GitHub issue number or URL'],
    ['--base REF', 'Branch name or commit SHA to start from'],
    ['--check COMMAND', 'Shell command that tests the pushed commit on the agent\'s machine; exit is nonzero unless it passes'],
    ['--check-rounds N', 'Times a failed check goes back to the agent, 0 to 5 (default: 2)'],
    ['--check-timeout MINUTES', 'Time limit for one check run, 1 to 60 (default: 15)'],
    ['--on-loss continue', 'If the machine is confirmed gone during a turn, continue the job once on a new machine from the last pushed commit'],
    ['--max-minutes N', 'Cap for the whole job, 15 or more, counted from the machine start; its work is pushed and the machine deleted before then (default: no cap)'],
    ['--files-in DIR', 'Folder to copy to the agent\'s machine, outside the repo, before it starts'],
    ['--files-out DIR', 'Empty or new folder that gets the files the agent made for you, copied before its machine is deleted'],
    ['--explain', 'Preview local eligibility without starting an agent'],
    ['--prompt TEXT', 'Task prompt, equivalent to text after --'],
    ['--json', 'Write one structured result object to stdout'],
  ], note: 'A real run prints its run ID to stderr once the agent is accepted, before waiting. Resume it as the same local user with `cloudycloud resume RUN-ID`; the saved repo is used. Use -- to separate options from the prompt. Each files folder holds at most 500 MB and 2,000 files; links and .git folders are skipped and listed. If the files cannot be copied back, the machine is kept. Any legacy-config migration notice is written to stderr.' },
  resume: { desc: 'Reconnect to a foreground run started on this computer.', usages: [['resume', 'RUN-ID', '[--json]', '[--timeout SECONDS]']], rows: [
    ['RUN-ID', 'The ID printed by `cloudycloud run`'],
    ['--json', 'Write one structured result object to stdout'],
    ['--timeout SECONDS', 'Maximum wait for the result'],
  ], note: 'Default timeout: 2100 seconds; maximum: 86400. Run as the same local user; the saved repo is used. A cached result remains available after its owner exits. Active work needs the original owner running. Resume never starts a replacement agent.' },
  exec: { desc: 'Run a command on a fresh Linux machine that starts from a local git snapshot.', usages: [['exec', '[--repo PATH]', '[--timeout SECONDS]', '[--json]', '--', 'COMMAND', '[ARG ...]']], rows: [
    ['--repo PATH', 'Local git repository to snapshot (default: the one you are in)'],
    ['--timeout SECONDS', 'Maximum command execution time'],
    ['--json', 'Write one structured result object to stdout'],
    ['-- COMMAND', 'Literal command and arguments'],
  ], note: 'No model or GitHub credentials are sent. The default timeout is 2100 seconds (35 minutes); minimum 1, maximum 86400. Clean, unchanged machines are deleted. Dirty or uncertain state is retained with an inspection command. The CLI streams output where supported; buffered adapters report it at completion.' },
  protect: { desc: "Block direct pushes to a repo's default branch with a GitHub ruleset.", usages: [['protect', '[owner/repo]', '[--yes]']], rows: [
    ['owner/repo', 'The repo (default: the repo of the current folder)'],
    ['--yes', 'Do not ask first (you are saying yes to the change shown)'],
  ], note: 'Changes need a pull request, no force pushes, no deletion, and no bypass actors (it covers you and the cloud agents). A repo admin can still edit or disable the ruleset. Uses your own gh sign-in; you must be a repo admin.' },
  doctor: { desc: 'Check that everything cloud agents need is set up and working.', usages: [['doctor', '[--json]']], rows: [['--json', 'Write one object to stdout: ok, checks (status, message, detail, hints), next_step and agents_on']], note: 'Changes nothing. Checks your tools, keys and provider like `cloudycloud setup --check-only`. A Claude token saved here is tested, which uses a very small amount of Claude usage. With the self-hosted provider it checks your own machine instead.' },
  dashboard: { desc: 'Open a read-only web page about your cloud machines.', usages: [['dashboard', '[--demo]', '[--port N]', '[--no-open]'], ['dashboard', '--prune']], rows: [
    ['--demo', 'Show made-up machines instead of yours'],
    ['--port N', 'Listen on port N (default: 4477)'],
    ['--no-open', 'Print the link but do not open a browser'],
    ['--prune', 'Delete every file in the streams folder older than 30 days (then the oldest over 1 GB), then exit'],
  ], note: 'The page is served on 127.0.0.1 only. Press Ctrl+C to stop.' },
  watch: { desc: 'Follow what your cloud agents do, like tail -f: one line per new step.', usages: [['watch', '[<id>]', '[--json]']], rows: [
    ['<id>', 'Follow one agent (default: every running agent of this install)'],
    ['--json', 'Print one JSON object per line'],
  ], note: 'Each line shows the time, the agent and its step. While it runs, it also reads your running coordinators every 10 seconds. Press Ctrl+C to stop.' },
  statusline: { desc: 'Print one short line of agent activity for a Claude Code status line.', usages: [['statusline']], note: 'Reads local files only and prints nothing when no agent runs. Coordinators show while cloudycloud watch or dashboard runs. Set it in Claude Code settings: "statusLine": {"type": "command", "command": "cloudycloud statusline"}.' },
  machines: { desc: 'List or delete the Cloudy Cloud machines of the active provider.', usages: [['machines', '[ls]', '[--json]'], ['machines', 'rm', ID], ['machines', 'rm', '--all', '[--yes]']], rows: [
    ['ls [--json]', 'One line per machine (or JSON): name, provider, role, state, age and deletion time'],
    ['rm <id>', 'Delete one machine at once (an id, a machine name or an agent id)'],
    ['rm --all', 'Delete every machine in the list (asks once on a terminal)'],
    ['--yes', 'Say yes to that question, or delete without a terminal'],
  ], note: `Only machines Cloudy Cloud made are listed or deleted (labels purpose=cloudy-cloud and the older purpose=claude-cloud); a machine without one is never touched. Use provider:id or provider:name to resolve a shared ID or name. On microsandbox, listing also removes expired microVMs. ${WHERE}` },
  jobs: { desc: 'List the cloud agent jobs recorded on this computer, newest first, with cost and per-provider start results.', usages: [['jobs', '[--since 7d]', '[--repo OWNER/NAME]', '[--json]', '[<id>]']], rows: [
    ['--since 7d', 'Only jobs created in the last N minutes (m), hours (h) or days (d)'],
    ['--repo OWNER/NAME', 'Only jobs of one repository'],
    ['--json', 'Write one structured result object to stdout'],
    ['<id>', 'One job in detail; the id is the agent id'],
  ], note: 'Records live in ~/.config/cloudy-cloud/jobs (CLOUDY_CLOUD_JOBS), private to you. They hold no prompt, reply, command output or key. Costs are estimates; a cost that is not known reads unknown.' },
  branches: { desc: 'List or delete the cloudy-cloud/<id> branches on origin that add nothing to the default branch (empty, or already merged).', usages: [['branches', 'prune', '[--yes]', '[--dry-run]', '[--json]']], rows: [
    ['(default)', 'Dry run: list what would be deleted'],
    ['--yes', 'Actually delete the listed branches'],
    ['--dry-run', 'List only, even together with --yes'],
    ['--json', 'Write one structured result object to stdout'],
  ], note: 'Only branches named cloudy-cloud/<id> are ever listed; every other name is skipped. Run it inside a git repo whose origin you can access.' },
  accounts: { desc: 'Add Claude accounts for cloud agents, and list, remove and re-sync the ones that coordinators sign in with.', usages: [['accounts', 'add'], ['accounts', 'import'], ['accounts', 'ls', '[--json]'], ['accounts', 'rm', '<label>'], ['accounts', 'sync', '[--watch]']], rows: [
    ['add', 'Sign in with one more Claude account for cloud agents. An agent that reaches the limit of its account goes on with the next one, on the same machine and in the same conversation'],
    ['import', 'Do the same for each Claude subscription that is turned on in Claw Router (cr) and not saved yet, one browser sign-in each'],
    ['ls', 'One line per account: label, email, state and last use'],
    ['ls --json', 'The same as a JSON array'],
    ['rm <label>', 'Forget a saved account; refuses while a coordinator holds it'],
    ['sync', 'Copy every leased machine\'s newest credential back to this laptop'],
    ['sync --watch', 'Keep syncing until no leased coordinator remains (start launches it; running it twice is harmless)'],
  ], note: 'Any number of cloud agents can share an account added with add; the one with the most room is used first, by the reading of Claw Router (cr) if it is installed. A coordinator account serves one coordinator at a time. A finished coordinator sign-in is saved as an account automatically; the next coordinator start reuses a free one, or the label given with --account. Saved credentials live under ~/.config/cloudy-cloud/accounts (mode 600; the index holds no tokens). Removing an account deletes only this laptop\'s saved credential — the Claude account itself is unaffected. Coordinators on different Claude accounts cannot message each other through Claude\'s ListAgents/SendMessage.' },
};

const guides = {
  image: ['Prepare the image coordinators start from (no sign-in: each coordinator signs in to Claude itself).', 'image [--forget]', [
    ['image', 'Build and save an image in one run (about 20 minutes)'],
    ['image --save', 'Same as image (kept for old scripts)'],
    ['image --forget', 'Remove the saved image setting (keeps the snapshot)'],
  ], 'Optional: start uses the base template without it. Safe to interrupt: run image again to resume. The image carries no Claude sign-in — a coordinator signs in at start (coordinator login). The image machine is deleted 2 hours after it is created.'],
  start: ['Start an always-on cloud coordinator (it runs Claude Code).', 'start NAME --repo URL [--branch BRANCH] [--task TEXT | --task-file PATH] [--max-hours N] [--model NAME] [--env FILE]... [--account LABEL] [--json]', [
    ['NAME', 'Lowercase letters, digits and hyphens, up to 40'],
    ['--repo URL', 'Required GitHub https URL'],
    ['--branch BRANCH', 'Branch to clone (default: the repo default)'],
    ['--task TEXT', 'Start the coordinator on this task'],
    ['--task-file PATH', 'Same, read from a file'],
    ['--max-hours N', 'Delete the machine after N hours (up to 24, the default)'],
    ['--model NAME', 'Claude Code model for the session (for example opus or claude-opus-5-5)'],
    ['--env FILE', 'Bridge variables from a dotenv file (repeatable)'],
    ['--account LABEL', 'Sign in with the saved account LABEL (default: the free account used least recently)'],
    ['--json', 'Print the result as JSON (includes started: true)'],
  ], 'No image step is needed. A free saved account (cloudycloud accounts ls) signs the coordinator in itself; with none free the coordinator waits for its own Claude sign-in: finish it with coordinator login NAME. Stop the coordinator when you are done.'],
  attach: ['Open a coordinator\'s Claude session.', 'attach NAME', [], 'On a terminal it opens the session. When piped, it prints cloudycloud coordinator attach NAME instead; run that in your own terminal.'],
  login: ['Finish a coordinator\'s Claude sign-in and save it as an account the next coordinator reuses.', 'login NAME [--code CODE|-] [--account LABEL]', [
    ['NAME', 'The coordinator that waits for sign-in'],
    ['--code CODE', 'The code the browser sign-in showed, sent to the pane\'s prompt (letters, digits, #, _ and -)'],
    ['--code -', 'Read the code from stdin (first line) — the recommended form for agents'],
    ['--account LABEL', 'Save the sign-in under this label instead of the account email'],
  ], 'Without --code it attaches to the session so you sign in there. With --code it types the code for you — how an agent finishes a sign-in the user did in the browser. A finished sign-in is saved as an account (cloudycloud accounts ls) unless the machine already leases one.'],
  ls: ['List your cloud coordinators and whether one waits on a prompt.', 'ls [--json]', [
    ['--json', 'Print the list as a JSON array'],
  ], 'When piped without --json, prints tab-separated NAME, STATE, CREATED, MACHINE, DELETES, WAITING, or "No coordinators.". It reads each running coordinator\'s screen once. "waiting for Claude sign-in" finishes with coordinator login NAME.'],
  status: ['Show one coordinator: state, the prompt it waits on (if any) and the attach command.', 'status NAME [--json]', [], 'Read-only. Reads the screen once. A coordinator runs with permission checks off, so a waiting prompt is unexpected: attach and answer it. A coordinator waiting for its Claude sign-in shows the login command.'],
  stop: ['Delete one coordinator machine.', 'stop NAME', [], 'Use provider:NAME when coordinator names are shared across providers. Its cloud agents are cleaned up separately; check for remaining machines afterwards.'],
  finish: ['Run on a coordinator machine by the coordinator: check nothing is lost, then delete this machine.', 'finish [--force]', [
    ['--force', 'Skip the git and agent checks'],
  ], 'Refuses while work is unpushed or agents are running.'],
};


export const commandNames = Object.keys(cmds);

// Text for one command; `short` leaves out the description (for error messages that start with Usage).
export function helpText(name, short = false) {
  const text = render(cmds[name]);
  return short ? text.slice(text.indexOf('Usage:')) : text;
}

// A guide usage string ('start NAME --repo URL [--branch B]') split into pieces that never break across
// lines: a bracketed option group, and any word inside it, stays whole on one line.
const usagePieces = (usage) => { let depth = 0; return usage.split('').map((c) => { if (c === '[') depth++; if (c === ']') depth--; return c === ' ' && !depth ? '\n' : c; }).join('').split('\n'); };

// The wrapped Usage line(s) for one coordinator subcommand (or the general form): for error messages.
export function coordinatorUsage(command) {
  return usageLines([['coordinator', ...(command && guides[command] ? usagePieces(guides[command][1]) : ['<command>'])]]).join('\n');
}

export function coordinatorHelp(command) {
  if (command && guides[command]) {
    const [desc, usage, rows, note] = guides[command];
    return render({ desc, usages: [['coordinator', ...usagePieces(usage)]], rows, note: `${note} All coordinator commands: cloudycloud coordinator --help` });
  }
  return render({
    desc: 'Cloudy Cloud coordinators: always-on Claude Code sessions on their own cloud machines. A coordinator always runs Claude Code, never pi, omp, Codex or opencode.',
    usages: [['coordinator', '<command>']],
    rows: [
      ['image [--forget]', 'Optional: build a saved image (normally unneeded)'],
      ['start NAME --repo URL', 'Start a coordinator'],
      ['login NAME [--code CODE]', 'Finish its Claude sign-in (attaches, or sends the browser code)'],
      ['ls [--json]', 'List your coordinators (or as JSON)'],
      ['status NAME [--json]', 'Show one coordinator and whether it waits on a prompt'],
      ['attach NAME', 'Open its session (prints the command when piped)'],
      ['stop NAME', 'Delete one'],
      ['finish [--force]', 'Used by a coordinator itself to delete its own machine'],
    ],
    note: 'More on one command: cloudycloud coordinator <command> --help. Each coordinator signs in to Claude for itself (coordinator login); a finished sign-in is saved as an account the next coordinator reuses — see cloudycloud accounts --help. Machines do not pause on their own. Stop coordinators when you are done.',
  });
}

const hosts = {
  codex: 'starts the Codex CLI with the cloud_agent tools. Its own help: cloudycloud codex --help',
  opencode: 'starts opencode with the cloud_agent tools. Its own help: cloudycloud opencode --help',
  pi: 'starts pi as the main session with the cloud_agent tools. Its own help: cloudycloud pi --help',
  omp: 'starts OMP (oh-my-pi) as the main session with the cloud_agent tools. Its own help: cloudycloud omp --help',
  'free-pi': 'starts free-pi as the main session with the cloud_agent tools. Its own help: cloudycloud free-pi --help',
};

// `node cli-help.mjs <command> [subcommand]` (from bin/cloudy-cloud for `help <command>` and `<command> --help`).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [name, sub, ...extra] = process.argv.slice(2).filter((a) => a !== '--help' && a !== '-h');
  const subs = { providers: ['add', 'ls', 'rm', 'test'], mcp: ['add', 'ls', 'rm'], servers: ['types', 'rent', 'extend', 'release', 'resume', 'limit'], host: ['start', 'add', 'list', 'ls', 'keys', 'rm', 'code', 'status', 'revoke', 'stop', 'serve'], machines: ['ls', 'rm', 'stop'], branches: ['prune'], accounts: ['add', 'import', 'ls', 'rm', 'sync'] };
  // Options after a known command do not change which help is shown (e.g. `machines stop --all --help`).
  const opts = extra.every((a) => a.startsWith('-'));
  const ok = (name === 'coordinator' && (sub === undefined || Object.hasOwn(guides, sub)) && opts)
    || ((Object.hasOwn(cmds, name) || Object.hasOwn(hosts, name)) && (sub === undefined || subs[name]?.includes(sub)) && opts);
  if (!ok) { console.error(`cloudycloud: no help for "${[name, sub].filter(Boolean).join(' ')}". See: cloudycloud --help`); process.exitCode = 2; }
  else if (name === 'coordinator') console.log(coordinatorHelp(sub));
  else console.log(Object.hasOwn(hosts, name) ? `cloudycloud ${name} ${hosts[name]}` : helpText(name));
}
