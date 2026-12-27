---
name: brand-voice
description: How Cloudy Cloud sounds. Read before writing or changing any words a user or their agent reads - the site, README, docs, changelog, command output, errors, posts, images and films.
metadata:
  internal: true
---

# Cloudy Cloud's voice

Calm and exact, like a good engineer telling you the work is done. The product takes the load off, and so do the words:
short sentences, plain words, nothing to decode. Confident because the facts are good, never loud.

## The idea behind every line

**You keep working. The heavy work happens somewhere else.** The headline that says it:
"Keep your coding agent. Give it a cloud fleet."

## Rules

1. **Say what the reader gets.** Ask "so what?" of each line. "Your laptop stays free" is a result. "Isolated
   microVMs" is a mechanism: it belongs in the docs.
2. **In a launch post, film or changelog entry, name the feature first.** "Cloud agents now start from shallow clones." Then what it changes.
3. **Give one next step.** One command, prompt or link. Not two. The site's address may stand beside a command.
4. **Use real details only.** Every number, name and output comes from the code, a real run or the changelog.
   A true line can still mislead: if a limit would change what the reader expects, put it in the same text.
5. **Name no single coding agent as the hero.** Headlines, titles and taglines say "your coding agent". Name Claude Code,
   Codex, opencode, pi and OMP only for compatibility and exact commands.
6. **Let the sky do the poetry.** Pictures show clouds, light and quiet. Words stay literal: no cloud puns, no "soar",
   no "sky's the limit".

## Who is reading

| Reader | Tone | Example |
|---|---|---|
| Someone new: site, posts, films | Calm, a result in every line | Tests and builds run in the cloud. Your laptop stays free. |
| Someone working: docs, command output | Exact, in the order they need it | Turn it off: cloudycloud off |
| Their coding agent: errors, tool text, skills | What happened, why, the exact next step | The branch was not pushed: the GitHub token cannot write to this repo. Run `cloudycloud setup` and choose it. |
| Someone whose work went wrong | What happened and what is safe, first. No jokes, no selling | The machine stopped before the push. The last commit is on `cloudy-cloud/1a2b3c4d`. |

Errors are read by an agent that cannot ask what you meant. Never write one without the next step.

## Words

| Say | Not | Because |
|---|---|---|
| cloud agent | worker, remote subagent | One name for one thing. "Subagent" is fine where it explains the idea |
| machine, or computer in a film | VM, instance, box | "Sandbox" only when comparing or choosing providers |
| branch | artifact, output, deliverable | It is a git branch |
| your coding agent | the orchestrator, the host | It is theirs |
| switch providers with one setting | failover, redundancy | It tries the next provider only when a machine cannot start. It does not promise more |
| Cloudy Cloud; `cloudycloud` for the command | CloudyCloud, Cloudy | |

| Write | Instead of |
|---|---|
| Every agent gets its own computer. | Seamlessly orchestrate isolated agent workloads at scale. |
| The work comes back as branches. | Unlock powerful new parallel workflows. |
| Cloudy Cloud now works in Codex, opencode, pi and OMP. | We're excited to announce multi-agent support! |

Never write: excited, thrilled, seamless, effortless, powerful, supercharge, revolutionary, game-changing, cutting-edge,
unlock, unleash, magic, blazing.

## Easy to get wrong

Check these against the code or the docs each time, because they change:

- Agents stop when the session that started them ends, unless it is a named session. Do not write "close your laptop".
- How many run at once depends on the provider's plan.
- Only work pushed to GitHub is kept.
- People bring their own provider account and keys. Say so wherever a reader could think the computers are included.

## Before anyone sees it

1. **Words.** A match needs a rewrite, or a reason to stay:

   ```sh
   grep -nEi 'excited|thrilled|seamless|effortless|powerful|supercharg|revolution|game.chang|cutting.edge|unlock|unleash|magic|blazing|failover|CloudyCloud' draft.txt | grep -vE 'cloudycloud( |\.|$|@|`)'
   ```
2. **A fresh reader,** for anything published. Give a new subagent this page and the text, with no background. It quotes
   each line that breaks a rule, rewrites it, and answers: what does the first line promise me, and what do I now
   believe this does?
3. **Facts, last.** Open the source for every claim, then compare what the reader now believes with what is true.

When the owner rejects a line, add it to the tables above in the same change.
