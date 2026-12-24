// Tests for .githooks/commit-msg (the commit gate wiring).
// Run: node --test tests/commit-msg-hook.test.js
// Rules under test:
//   H1 the hook is tracked as an executable shell script with LF line endings;
//   H2 when Claude Code commits (CLAUDECODE=1) and ~/.claude/hooks/commit-gate.js exists, the hook runs it
//      with the message file, and the commit is refused when the gate exits 2;
//   H3 the gate exits 0 → the commit is made;
//   H4 without CLAUDECODE=1 (unset or 0) the gate is not run and the commit is made;
//   H5 no gate script → the commit is made;
//   H6 the gate fails some other way (exit 1) → the commit is made, with one warning line.
//   H7 GIT_DIR inherited from outside does not send the sample repositories' git to another repository;
//   H8 node cannot be found → the commit is made, with one warning line.
// Each case commits in a throwaway repository under tests/fixtures/ that uses this repository's hook, with
// HOME pointing at a throwaway folder (with a space in its name) that holds a stand-in gate script. Every git
// call runs without inherited GIT_* variables and without the machine's global and system Git config.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, '.githooks', 'commit-msg');
const FIX = path.join(__dirname, 'fixtures', 'commit-msg-hook');

// Stand-in for the gate: records the message it was given, then exits with STUB_EXIT.
const STUB = `'use strict';
const fs = require('node:fs');
fs.writeFileSync(process.env.STUB_LOG, fs.readFileSync(process.argv[2], 'utf8'));
process.exit(Number(process.env.STUB_EXIT || 0));
`;

// Inherited GIT_* variables (GIT_DIR, GIT_CONFIG_*, ...) would point the sample repositories' git at another
// repository, and the machine's Git config (signing, global hooks) would change what a commit does; every git
// call here runs without them.
function cleanEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(FIX, 'no-global-gitconfig');
  return env;
}

const WARNING = '提交关口这次没能检查';
const count = (text, part) => text.split(part).length - 1;

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv() });
}

let n = 0;
// A repository with one commit that uses this repository's commit-msg hook, a staged code file, and a HOME
// folder. withGate: put the stand-in gate at HOME/.claude/hooks/commit-gate.js.
function setup(name, withGate) {
  const base = path.join(FIX, `${String(++n).padStart(2, '0')}-${name}`);
  fs.rmSync(base, { recursive: true, force: true });
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home dir');
  fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  fs.copyFileSync(HOOK, path.join(repo, '.githooks', 'commit-msg'));
  fs.chmodSync(path.join(repo, '.githooks', 'commit-msg'), 0o755);
  git(repo, 'config', 'core.hooksPath', '.githooks');
  fs.writeFileSync(path.join(repo, 'a.js'), 'console.log(1);\n');
  git(repo, 'add', 'a.js');
  if (withGate) {
    fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'hooks', 'commit-gate.js'), STUB);
  }
  return { repo, home, log: path.join(base, 'gate.log') };
}

// git commit in the sample repository; claude: set CLAUDECODE=1 (otherwise it is removed).
/**
 * @param {{ repo: string, home: string, log: string }} s
 * @param {{ claude: boolean | string, stubExit?: number, env?: NodeJS.ProcessEnv }} opts
 */
function commit(s, opts) {
  const { claude, stubExit } = opts;
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...(opts.env || cleanEnv()), HOME: s.home, USERPROFILE: s.home, STUB_LOG: s.log, STUB_EXIT: String(stubExit ?? 0) };
  if (claude === true) env.CLAUDECODE = '1'; else if (typeof claude === 'string') env.CLAUDECODE = claude; else delete env.CLAUDECODE;
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', s.repo, 'commit', '-q', '-m', 'add a', '-m', 'body line'],
    { encoding: 'utf8', env });
  const count = Number(git(s.repo, 'rev-list', '--count', 'HEAD').trim());
  return { status: r.status, stderr: r.stderr, count, gateRan: fs.existsSync(s.log) };
}

test('H1 the hook is tracked as an executable shell script with LF line endings', () => {
  const entry = git(ROOT, 'ls-files', '-s', '--', '.githooks/commit-msg').trim();
  assert.match(entry, /^100755 /, `index entry: ${entry || '(not tracked)'}`);
  const text = fs.readFileSync(HOOK, 'utf8');
  assert.ok(text.startsWith('#!/bin/sh\n'), 'starts with #!/bin/sh');
  assert.ok(!text.includes('\r'), 'no CR characters');
});

test('H2 Claude Code commit, gate exits 2 → commit refused, gate saw the message', () => {
  const s = setup('refused', true);
  const r = commit(s, { claude: true, stubExit: 2 });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(r.count, 1, 'no new commit');
  assert.ok(r.gateRan, 'gate ran');
  assert.match(fs.readFileSync(s.log, 'utf8'), /^add a\n\nbody line/);
});

test('H3 Claude Code commit, gate exits 0 → commit made', () => {
  const s = setup('passed', true);
  const r = commit(s, { claude: true, stubExit: 0 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.count, 2);
  assert.ok(r.gateRan, 'gate ran');
});

test('H4 not Claude Code → gate not run, commit made even if it would refuse', () => {
  for (const claude of [false, '0']) {
    const s = setup(`not-claude-${claude}`, true);
    const r = commit(s, { claude, stubExit: 2 });
    assert.strictEqual(r.status, 0, `CLAUDECODE=${claude}: ${r.stderr}`);
    assert.strictEqual(r.count, 2, `CLAUDECODE=${claude}`);
    assert.ok(!r.gateRan, `CLAUDECODE=${claude}: gate not run`);
  }
});

test('H5 no gate script → commit made', () => {
  const s = setup('no-gate', false);
  const r = commit(s, { claude: true });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.count, 2);
});

test('H6 gate fails another way (exit 1) → commit made with one warning line', () => {
  const s = setup('gate-broken', true);
  const r = commit(s, { claude: true, stubExit: 1 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.count, 2);
  assert.match(r.stderr, /退出码 1/);
  assert.strictEqual(count(r.stderr, WARNING), 1, r.stderr);
});

test('H7 inherited GIT_DIR leaves another repository alone', () => {
  const decoy = path.join(FIX, `${String(++n).padStart(2, '0')}-decoy`);
  fs.rmSync(decoy, { recursive: true, force: true });
  fs.mkdirSync(decoy, { recursive: true });
  git(decoy, 'init', '-q');
  const config = path.join(decoy, '.git', 'config');
  const before = fs.readFileSync(config, 'utf8');
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(decoy, '.git');
  let r;
  try {
    const s = setup('inherited-git-dir', true);
    r = commit(s, { claude: true, stubExit: 0 });
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
    assert.strictEqual(fs.readFileSync(config, 'utf8'), before, 'decoy .git/config unchanged');
  }
  assert.strictEqual(r.count, 2, r.stderr);
});

test('H8 node not found → commit made with one warning line', (t) => {
  const env = cleanEnv();
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  env[pathKey] = String(env[pathKey] || '').split(path.delimiter)
    .filter((d) => d && !fs.existsSync(path.join(d, nodeName))).join(path.delimiter);
  if (spawnSync('git', ['--version'], { env }).status !== 0) {
    t.skip('git and node share a PATH folder here; cannot hide node alone');
    return;
  }
  const s = setup('no-node', true);
  const r = commit(s, { claude: true, stubExit: 2, env });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.count, 2);
  assert.ok(!r.gateRan, 'gate not run');
  assert.strictEqual(count(r.stderr, WARNING), 1, r.stderr);
});
