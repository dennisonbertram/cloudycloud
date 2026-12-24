#!/usr/bin/env node
// What `cloudycloud shell` starts for a sandbox on one of your hosts: a terminal in it, or one command.
import { loadEnv } from './config.mjs';
import { parseHosts } from './hosts.mjs';
import { createProvider, tunnel } from './providers/host.mjs';

const [id, , ...cmd] = process.argv.slice(2);
const env = loadEnv();
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
try {
  if (cmd.length) {
    const sandbox = await createProvider(env).connect(id);
    const abort = new AbortController();
    for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => abort.abort());
    const out = (stream) => (d) => { stream.write(d); };
    const r = await sandbox.commands.run(`bash -lc ${q(cmd.map(q).join(' '))}`, { onStdout: out(process.stdout), onStderr: out(process.stderr), signal: abort.signal })
      .catch((e) => { if (e.name === 'AbortError') return { exitCode: 130 }; if (e.exitCode === undefined) throw e; return e; });
    process.exitCode = r.exitCode;
  } else {
    await createProvider(env).connect(id); // a clear error before the terminal changes mode
    const at = id.lastIndexOf('_'), host = parseHosts(env).find((h) => h.name === id.slice(0, at));
    const socket = await tunnel(host, `/v1/sandboxes/${id.slice(at + 1)}/shell?rows=${process.stdout.rows ?? 24}&cols=${process.stdout.columns ?? 80}`);
    process.stdin.setRawMode?.(true);
    process.stdin.pipe(socket).pipe(process.stdout);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { process.stdin.setRawMode?.(false); process.exit(0); });
  }
} catch (e) {
  console.error(`cloudy-cloud shell: ${e.message}`);
  process.exitCode = 1;
}
