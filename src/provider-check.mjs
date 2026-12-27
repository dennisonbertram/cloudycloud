// `node provider-check.mjs NAME`, for `setup --check-only`: what would stop NAME running a job, one line each as
// ok|bad|warn, a tab, and the text. It lists machines to check the key and changes nothing.
import { loadEnv } from './config.mjs';
import { loadOne, problems } from './providers-cli.mjs';

const name = process.argv[2], env = loadEnv();
const say = (kind, text, next = '') => console.log(`${kind}\t${String(text).split('\n')[0]}\t${next}`);
try {
  const p = await loadOne(name, env), found = problems(p, env);
  for (const f of found) say('bad', f.problem, f.nextStep);
  if (env[p.keyName]) {
    try { await p.list({ purpose: 'cloudy-cloud' }, { onError: (e) => { throw e; } }); say('ok', `The ${name} key works`); } catch (e) {
      const refused = ['no_key', 'forbidden'].includes(e.code);
      say(refused ? 'bad' : 'warn', e.message, /\nNext step: ([^\n]+)/.exec(e.message)?.[1] ?? `cloudycloud providers ${refused ? 'add' : 'test'} ${name}`);
    }
  }
} catch (e) { say('bad', e.message, `cloudycloud providers add ${name}`); }
process.exit(0);
