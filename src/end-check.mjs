// `cloudycloud end-check`: Claude Code's Stop hook. When a session is about to finish while cloud agents of its own sit idle, it
// is held once and told which machines to stop or explain. Any problem here lets the session finish.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDLE_MS, eventsFile, foldAgents, readEvents } from './events.mjs';

const DAY_MS = 24 * 60 * 60_000;

// The agents to name. Claude Code starts both this hook (through a shell) and the server that owns the agents, so the server's
// parent is the first program above the hook that is not a shell. Further up can be another session that started this one.
export function idleHere(agents, table, pid, held = {}) {
  const parentOf = (p) => table.get(p)?.parent;
  let session = parentOf(pid);
  while (session > 1 && /^-?(ba|da|z|k|fi)?sh$/.test(table.get(session)?.name)) session = parentOf(session);
  return agents.filter((a) => a.status === 'idle' && session > 1 && parentOf(a.pid) === session && !held[a.id]);
}

export const holdText = (agents, now) => `These cloud agents of this session are idle, and their machines still cost money: ${agents.map((a) => `${a.id} (${a.description ? `${a.description}, ` : ''}idle ${Math.max(0, Math.floor((now - (a.idleSince ?? now)) / 60_000))} min)`).join('; ')}.
Next step: call cloud_agent_stop with the ones you have no more work for. If one has to stay, tell the user which one, why, and that it stops by itself after ${IDLE_MS / 60_000} idle minutes, once its work is saved. Then finish.`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    if (!input.stop_hook_active) {
      const file = eventsFile(process.env), record = join(dirname(file), 'end-check.json'), now = Date.now();
      const table = new Map(execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(l)).filter(Boolean).map(([, id, parent, name]) => [Number(id), { parent: Number(parent), name: basename(name) }]));
      let held = {};
      try { held = Object.fromEntries(Object.entries(JSON.parse(readFileSync(record, 'utf8'))).filter(([, t]) => now - t < DAY_MS)); } catch { /* the first time */ }
      const idle = idleHere(foldAgents(readEvents(file)), table, process.pid, held);
      if (idle.length) {
        // Without the record the session could be held at every turn, so it is written first.
        writeFileSync(record, JSON.stringify({ ...held, ...Object.fromEntries(idle.map((a) => [a.id, now])) }), { mode: 0o600 });
        process.stdout.write(JSON.stringify({ decision: 'block', reason: holdText(idle, now) }));
      }
    }
  } catch { /* never in the way */ }
}
