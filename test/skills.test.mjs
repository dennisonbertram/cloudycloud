import './tmp-cleanup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hashDir, installSkills, main, refreshSkills, removeSkills, skillDir, SKILLS } from '../src/skills.mjs';

const repo = resolve('.');
// A home folder, and a package of the given version under node_modules whose skills say that version.
function rig() {
  const home = mkdtempSync(join(tmpdir(), 'cc-skills-')), env = { HOME: home };
  const pkg = (version) => {
    const root = join(home, `npm-${version}/node_modules/cloudycloud`);
    for (const n of SKILLS) { mkdirSync(join(root, 'skills', n), { recursive: true }); writeFileSync(join(root, 'skills', n, 'SKILL.md'), `${n} ${version}`); }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
    return root;
  };
  const claude = skillDir('claude', env), agents = skillDir('codex', env);
  return { home, env, pkg, claude, agents, read: (dir, n = 'cloud-dev') => readFileSync(join(dir, n, 'SKILL.md'), 'utf8') };
}

test('Codex, opencode, pi and OMP share one folder; Claude Code has its own', () => {
  const env = { HOME: '/h' };
  assert.deepEqual(['claude', 'codex', 'opencode', 'pi', 'omp'].map((a) => skillDir(a, env)), ['/h/.claude/skills', ...Array(4).fill('/h/.agents/skills')]);
  assert.equal(skillDir('claude', { HOME: '/h', CLAUDE_CONFIG_DIR: '/c' }), '/c/skills');
});

test('a newer version updates installed copies once, keeps an edited one, and brings back no deleted one', () => {
  const x = rig(), next = x.pkg('0.12.0');
  assert.equal(installSkills([x.claude, x.agents], x.env, { root: x.pkg('0.11.0') }).changed.length, 6);
  writeFileSync(join(x.claude, 'cloud-fleet/SKILL.md'), 'mine');
  rmSync(join(x.agents, 'cloud-fleet'), { recursive: true });
  assert.equal(refreshSkills(x.env, next).length, 4);
  assert.equal(x.read(x.claude), 'cloud-dev 0.12.0');
  assert.equal(x.read(x.agents), 'cloud-dev 0.12.0');
  assert.equal(x.read(x.claude, 'cloud-fleet'), 'mine');
  assert.equal(existsSync(join(x.agents, 'cloud-fleet')), false);
  assert.deepEqual(refreshSkills(x.env, next), []);
  assert.deepEqual(refreshSkills(x.env, x.pkg('0.11.0')), [], 'an older version never puts old skills back');
  assert.equal(x.read(x.claude), 'cloud-dev 0.12.0');
});

test('refresh installs nothing for someone who never had the skills, and never throws', () => {
  const x = rig(), root = x.pkg('0.12.0');
  assert.deepEqual(refreshSkills(x.env, root), []);
  mkdirSync(x.claude, { recursive: true });
  assert.deepEqual(refreshSkills(x.env, root), []);
  assert.equal(existsSync(join(x.claude, 'cloud-dev')), false);
  assert.deepEqual(refreshSkills({ HOME: '/dev/null' }, root), []);
});

test('a git clone is linked, an npm package is copied, and remove takes out only ours', () => {
  const x = rig();
  installSkills([x.claude], x.env, { root: repo });
  assert.ok(lstatSync(join(x.claude, 'cloud-dev')).isSymbolicLink());
  installSkills([x.claude], x.env, { root: x.pkg('0.11.0') });
  assert.ok(lstatSync(join(x.claude, 'cloud-dev')).isDirectory());
  writeFileSync(join(x.claude, 'cloud-fleet/SKILL.md'), 'mine');
  mkdirSync(join(x.claude, 'other'));
  assert.equal(removeSkills([x.claude], x.env, { root: x.pkg('0.11.0') }).length, 2);
  assert.equal(x.read(x.claude, 'cloud-fleet'), 'mine');
  assert.ok(existsSync(join(x.claude, 'other')));
});

test('one folder behind two names, or a link of the user to our copy, is not reported as edited', () => {
  const x = rig(), root = x.pkg('0.11.0');
  mkdirSync(x.agents, { recursive: true }); mkdirSync(join(x.home, '.claude'));
  symlinkSync(x.agents, x.claude);
  assert.deepEqual(installSkills([x.claude, x.agents], x.env, { root }).kept, []);
  const y = rig(), rooty = y.pkg('0.11.0');
  mkdirSync(y.claude, { recursive: true });
  symlinkSync(join(y.agents, 'cloud-dev'), join(y.claude, 'cloud-dev'));
  installSkills([y.agents], y.env, { root: rooty });
  assert.deepEqual(installSkills([y.claude, y.agents], y.env, { root: rooty }).kept, []);
});

test('a copy is recognized by its content', () => {
  const x = rig(), copy = join(x.home, 'copy');
  cpSync(join(repo, 'skills/cloud-fleet'), copy, { recursive: true });
  assert.equal(hashDir(copy), hashDir(join(repo, 'skills/cloud-fleet')));
  writeFileSync(join(copy, 'extra.md'), 'x');
  assert.notEqual(hashDir(copy), hashDir(join(repo, 'skills/cloud-fleet')));
});

test('a skills folder that is a link into a checkout is never touched: those are the originals', () => {
  const x = rig(), checkout = join(x.home, 'checkout');
  cpSync(join(repo, 'skills'), join(checkout, 'skills'), { recursive: true });
  mkdirSync(join(checkout, 'bin')); writeFileSync(join(checkout, 'bin/cloudy-cloud'), ''); // any version has this file
  mkdirSync(join(x.home, '.claude')); symlinkSync(join(checkout, 'skills'), x.claude);
  assert.deepEqual(removeSkills([x.claude], x.env), []);
  installSkills([x.claude], x.env, { root: x.pkg('0.11.0') });
  assert.equal(hashDir(join(checkout, 'skills/cloud-dev')), hashDir(join(repo, 'skills/cloud-dev')));
});

test('a link of the user that leads nowhere right now is kept', () => {
  const x = rig(), dest = join(x.claude, 'cloud-dev');
  mkdirSync(x.claude, { recursive: true });
  symlinkSync('/Volumes/unplugged/skills/cloud-dev', dest);
  installSkills([x.claude], x.env, { root: x.pkg('0.11.0') });
  removeSkills([x.claude], x.env, { root: x.pkg('0.11.0') });
  assert.ok(lstatSync(dest).isSymbolicLink());
});

test('turning on one agent also updates the copies of the others, and a second process waits its turn', () => {
  const x = rig(), next = x.pkg('0.12.0'), lock = join(x.home, '.config/cloudy-cloud/skills.json.lock');
  installSkills([x.agents], x.env, { root: x.pkg('0.11.0') });
  installSkills([x.claude], x.env, { root: next });
  assert.equal(x.read(x.agents), 'cloud-dev 0.12.0');
  writeFileSync(lock, '1');
  assert.deepEqual(refreshSkills(x.env, x.pkg('0.13.0')), []);
  assert.throws(() => installSkills([x.claude], x.env, { root: next }), /another Cloudy Cloud process/);
  utimesSync(lock, 1, 1); // left by a crash
  assert.equal(refreshSkills(x.env, x.pkg('0.13.0')).length, 6);
});

test('each Claude Code profile is updated on its own first start, and a link of an old checkout becomes a copy', () => {
  const x = rig(), next = x.pkg('0.12.0'), other = { ...x.env, CLAUDE_CONFIG_DIR: join(x.home, 'work') }, old = join(x.home, 'checkout');
  installSkills([x.claude], x.env, { root: x.pkg('0.11.0') });
  installSkills([skillDir('claude', other)], other, { root: x.pkg('0.11.0') });
  assert.equal(refreshSkills(x.env, next).length, 3);
  assert.equal(refreshSkills(other, next).length, 3);
  assert.equal(x.read(skillDir('claude', other)), 'cloud-dev 0.12.0');
  mkdirSync(join(old, 'bin'), { recursive: true }); writeFileSync(join(old, 'bin/cloudy-cloud'), '');
  cpSync(join(repo, 'skills/cloud-dev'), join(old, 'skills/cloud-dev'), { recursive: true }); mkdirSync(x.agents, { recursive: true });
  symlinkSync(join(old, 'skills/cloud-dev'), join(x.agents, 'cloud-dev'));
  writeFileSync(join(old, 'skills/cloud-dev/extra.md'), 'mine');
  installSkills([x.agents], x.env, { root: next });
  assert.ok(lstatSync(join(x.agents, 'cloud-dev')).isSymbolicLink(), 'an edited checkout stays in use');
  rmSync(join(old, 'skills/cloud-dev/extra.md'));
  // Stand in for the list of shipped hashes, which knows real releases only.
  const file = join(x.home, '.config/cloudy-cloud/skills.json'), record = JSON.parse(readFileSync(file, 'utf8'));
  record.copies.old = hashDir(join(old, 'skills/cloud-dev')); writeFileSync(file, JSON.stringify(record));
  installSkills([x.agents], x.env, { root: next });
  assert.equal(x.read(x.agents), 'cloud-dev 0.12.0');
  assert.ok(existsSync(join(old, 'skills/cloud-dev')), 'only the link was replaced');
});

test('the install.sh entry reports installed, up to date, and kept-your-own with ~ paths', () => {
  const x = rig(), root = x.pkg('0.11.0'), lines = [], out = (l) => lines.push(l);
  assert.equal(main(['claude'], { env: x.env, root, out }), 0);
  assert.deepEqual(lines.splice(0), ['Skills installed in ~/.claude/skills']);
  assert.equal(main(['claude'], { env: x.env, root, out }), 0);
  assert.deepEqual(lines.splice(0), ['Skills are up to date in ~/.claude/skills']);
  writeFileSync(join(x.claude, 'cloud-fleet/SKILL.md'), 'mine');
  assert.equal(main(['claude'], { env: x.env, root: x.pkg('0.12.0'), out }), 0);
  assert.equal(readFileSync(join(x.claude, 'cloud-fleet/SKILL.md'), 'utf8'), 'mine');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^Kept your own version of ~\/\.claude\/skills\/cloud-fleet\. /);
});

// Every agent reads these: a name that matches its folder, at most 64 characters, and a description of at most 1024.
test('the bundled skills are valid for every agent', () => {
  for (const n of SKILLS) {
    const text = readFileSync(join(repo, 'skills', n, 'SKILL.md'), 'utf8');
    assert.equal(/^name: (.*)$/m.exec(text)[1], n);
    const d = /^description: (.*)$/m.exec(text)[1];
    assert.ok(d.length > 20 && d.length <= 1024, `${n}: ${d.length}`);
  }
});
