// Tests for codex-worktree-check.js (SessionStart hook).
// Run: node --test codex-worktree-check.test.js
// Rule under test: files that Codex desktop left in its own worktrees under
// ~/.codex/worktrees (C drive, outside the project) must be reported at session
// start until they are recovered into the project; a worktree whose files are all
// recovered is reported once as "can be deleted"; nothing to report → no output.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = process.env.CHECK_SCRIPT || path.join(__dirname, '..', 'src', 'codex-worktree-check.js');
const FIX = path.join(__dirname, 'fixtures');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
let n = 0;
// A main repo with one commit, plus a root folder laid out like ~/.codex/worktrees/<id>/<repo>.
function setup(name) {
  const base = path.join(FIX, `${String(++n).padStart(2, '0')}-${name}`);
  fs.rmSync(base, { recursive: true, force: true });
  const main = path.join(base, 'projects', '项目 A');
  const root = path.join(base, 'worktrees');
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  write(path.join(main, 'README.md'), 'hello\n');
  write(path.join(main, '.gitignore'), '评测/\nnode_modules/\n__pycache__/\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  return { base, main, root };
}
function addWorktree(main, root, id, branch) {
  const wt = path.join(root, id, '项目 A');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  if (branch) git(main, 'worktree', 'add', '-q', '-b', branch, wt);
  else git(main, 'worktree', 'add', '-q', '--detach', wt);
  return wt;
}
// Everything under dir as text (folders, links with their targets, files with size, change
// time and content hash), links not followed: the check must leave it exactly as it was.
function snap(dir) {
  if (!fs.existsSync(dir)) return '';
  const out = [];
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { out.push(`x ${rel}`); return; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push(`d ${r}`); walk(p, r); }
      else if (e.isFile()) {
        try {
          const st = fs.statSync(p);
          const h = require('node:crypto').createHash('sha1').update(fs.readFileSync(p)).digest('hex');
          out.push(`f ${r} ${st.size} ${st.mtimeMs} ${h}`);
        } catch { out.push(`x ${r}`); }
      } else {
        let to = '';
        try { to = fs.readlinkSync(p); } catch { /* not a link */ }
        out.push(`l ${r} ${to}`);
      }
    }
  };
  walk(dir, '');
  return out.join('\n');
}
function unchanged(root, fn) {
  const base = path.dirname(root), before = snap(base);
  const r = fn();
  assert.strictEqual(snap(base), before, '检查改动了文件');
  return r;
}

function run(root, extraEnv) {
  const env = { ...process.env, ...(extraEnv || {}) };
  const r = unchanged(root, () => spawnSync(process.execPath, [SCRIPT, '--root', root], { input: '{}', encoding: 'utf8', timeout: 60000, env }));
  /** @type {any} */
  let json = null;
  if (r.stdout.trim()) json = JSON.parse(r.stdout);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}
function msg(r) { return r.json ? r.json.systemMessage : ''; }

test('根目录不存在：不输出、退出码 0', () => {
  const r = run(path.join(FIX, 'no-such-dir'));
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('没有工作树、根目录里有杂文件：不输出', () => {
  const { root } = setup('empty');
  write(path.join(root, 'stray.txt'), 'x');
  fs.mkdirSync(path.join(root, 'abcd', 'not-a-repo'), { recursive: true });
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('干净的工作树、没有自己的提交：不输出', () => {
  const { main, root } = setup('clean');
  addWorktree(main, root, 'aa11', 'codex/clean');
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('只在工作树里的新文件（中文、带空格路径）：报还没收回，给用户和给 Claude 的都有', () => {
  const { main, root } = setup('untracked');
  const wt = addWorktree(main, root, 'bb22', 'codex/new-doc');
  write(path.join(wt, '文档', '调研 草稿', '要点.md'), '新文档\n');
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.ok(r.json, 'should print JSON');
  assert.match(msg(r), /还没收回/);
  assert.match(msg(r), /文档\/调研 草稿\/要点\.md/);
  assert.match(msg(r), /bb22/);
  assert.match(msg(r), /codex\/new-doc/);
  assert.strictEqual(r.json.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(r.json.hookSpecificOutput.additionalContext, /要点\.md/);
});

test('主目录同一位置有一模一样的文件：算已收回，不报还没收回', () => {
  const { main, root } = setup('recovered');
  const wt = addWorktree(main, root, 'cc33', 'codex/recovered');
  write(path.join(wt, 'docs', 'a.md'), 'same\n');
  write(path.join(main, 'docs', 'a.md'), 'same\n');
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), '', '都已收回的工作树开会话时不出声');
  assert.ok(fs.existsSync(wt));
});

test('主目录同一位置内容不同：算还没收回', () => {
  const { main, root } = setup('differs');
  const wt = addWorktree(main, root, 'dd44', 'codex/differs');
  write(path.join(wt, 'docs', 'a.md'), 'worktree version\n');
  write(path.join(main, 'docs', 'a.md'), 'main version\n');
  const r = run(root);
  assert.match(msg(r), /还没收回/);
  assert.match(msg(r), /docs\/a\.md/);
});

test('工作树里改了已收录的文件、主目录没改：算还没收回', () => {
  const { main, root } = setup('modified');
  const wt = addWorktree(main, root, 'ee55', 'codex/modified');
  write(path.join(wt, 'README.md'), 'changed in worktree\n');
  const r = run(root);
  assert.match(msg(r), /还没收回/);
  assert.match(msg(r), /README\.md/);
});

test('只删了文件、没有新内容：没有要收回的，不输出', () => {
  const { main, root } = setup('deleted-only');
  const wt = addWorktree(main, root, 'ff66', 'codex/deleted');
  fs.rmSync(path.join(wt, 'README.md'));
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('被 Git 忽略的资料目录里的新文件要报；node_modules、__pycache__ 不报', () => {
  const { main, root } = setup('ignored');
  const wt = addWorktree(main, root, 'gg77', 'codex/ignored');
  write(path.join(wt, '评测', 'VN', '样本.xlsx'), 'data');
  write(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'x');
  write(path.join(wt, 'tools', '__pycache__', 'a.pyc'), 'x');
  const r = run(root);
  assert.match(msg(r), /评测\/VN\/样本\.xlsx/);
  assert.doesNotMatch(msg(r), /node_modules/);
  assert.doesNotMatch(msg(r), /__pycache__/);
});

test('只装了依赖（node_modules）：不输出', () => {
  const { main, root } = setup('noise-only');
  const wt = addWorktree(main, root, 'hh88', 'codex/noise');
  write(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'x');
  const r = run(root);
  assert.strictEqual(r.stdout.trim(), '');
});

test('工作树分支上有别处没有的提交：报提交数；合进 main 以后不再报', () => {
  const { main, root } = setup('commits');
  const wt = addWorktree(main, root, 'ii99', 'codex/committed');
  write(path.join(wt, 'docs', 'b.md'), 'b\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'doc b');
  write(path.join(wt, 'docs', 'c.md'), 'c\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'doc c');
  let r = run(root);
  assert.match(msg(r), /2 个提交/);
  git(main, 'merge', '-q', '--ff-only', 'codex/committed');
  r = run(root);
  assert.doesNotMatch(msg(r), /提交/);
});

test('分离 HEAD 的工作树上有提交：也报', () => {
  const { main, root } = setup('detached');
  const wt = addWorktree(main, root, 'jj00', null);
  write(path.join(wt, 'x.md'), 'x\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'x');
  const r = run(root);
  assert.match(msg(r), /1 个提交/);
});

test('还没收回的文件很多：屏幕只列 5 个，写明总数', () => {
  const { main, root } = setup('many');
  const wt = addWorktree(main, root, 'kk11', 'codex/many');
  for (let i = 1; i <= 8; i++) write(path.join(wt, 'many', `f${i}.md`), `${i}\n`);
  const r = run(root);
  assert.match(msg(r), /8 个文件还没收回/);
  const listed = (msg(r).match(/many\/f\d\.md/g) || []).length;
  assert.strictEqual(listed, 5);
  assert.match(msg(r), /等 8 个/);
  // Claude gets the full list
  for (let i = 1; i <= 8; i++) assert.match(r.json.hookSpecificOutput.additionalContext, new RegExp(`many/f${i}\\.md`));
});

test('主仓库没了、工作树打不开：报出来，不崩，退出码 0', () => {
  const { main, root } = setup('broken');
  const wt = addWorktree(main, root, 'll22', 'codex/broken');
  write(path.join(wt, 'orphan.md'), 'o\n');
  fs.rmSync(main, { recursive: true, force: true });
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.match(msg(r), /ll22/);
  assert.match(msg(r), /打不开/);
});

test('两个工作树一个干净一个有文件：只报有文件的那个', () => {
  const { main, root } = setup('two');
  addWorktree(main, root, 'mm33', 'codex/clean2');
  const wt = addWorktree(main, root, 'nn44', 'codex/dirty2');
  write(path.join(wt, 'd.md'), 'd\n');
  const r = run(root);
  assert.match(msg(r), /nn44/);
  assert.doesNotMatch(msg(r), /mm33/);
});

test('输出是合法 JSON，且只有一行', () => {
  const { main, root } = setup('json');
  const wt = addWorktree(main, root, 'oo55', 'codex/json');
  write(path.join(wt, "引号'和&号 {x}.md"), 'q\n');
  const r = run(root);
  assert.ok(r.json);
  assert.strictEqual(typeof r.json.systemMessage, 'string');
  assert.strictEqual(r.stdout.trim().split('\n').length, 1);
});

// ---- 第一轮审查（2026-12-12，GPT-6.2 Sol）之后补的回归用例 ----

test('提交过、又被标签或推送的分支引用到的文件，主目录没有：照样报还没收回（审查 #5）', () => {
  const { main, root } = setup('tagged');
  const wt = addWorktree(main, root, 'pp66', 'codex/tagged');
  write(path.join(wt, '资料', '调研.md'), 'v\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'doc');
  git(wt, 'tag', 'keep-it');
  git(main, 'update-ref', 'refs/remotes/origin/codex/tagged', 'codex/tagged');
  const r = run(root);
  assert.match(msg(r), /资料\/调研\.md/);
  assert.match(msg(r), /还没收回/);
});

test('Codex 的检查点引用（refs/codex/...）不把工作树上的提交算成 0', () => {
  const { main, root } = setup('checkpoint');
  const wt = addWorktree(main, root, 'qq77', 'codex/cp');
  write(path.join(wt, 'cp.md'), 'c\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'cp');
  git(main, 'update-ref', 'refs/codex/turn-diffs/checkpoints/x/1', 'codex/cp');
  const r = run(root);
  assert.match(msg(r), /1 个提交/);
  assert.match(msg(r), /cp\.md/);
});

test('主目录里的目录联接指回工作树：同一份文件不算已收回（审查 #3）', () => {
  const { main, root } = setup('junction');
  const wt = addWorktree(main, root, 'rr88', 'codex/junction');
  write(path.join(wt, '评测', 'x.md'), 'only copy\n');
  fs.symlinkSync(path.join(wt, '评测'), path.join(main, '评测'), 'junction');
  const r = run(root);
  assert.match(msg(r), /还没收回/);
  assert.match(msg(r), /评测\/x\.md/);
  assert.doesNotMatch(msg(r), /都已收回|这个工作树可以删|已收回项目、内容一致/);
});

test('工作树位置上的文件夹丢了 .git 指针、里面还有文件：报出来（审查 #9）', () => {
  const { root } = setup('orphan');
  write(path.join(root, 'ss99', '项目 A', '资料', '调研.md'), 'o\n');
  fs.mkdirSync(path.join(root, 'tt00', 'empty'), { recursive: true });
  const r = run(root);
  assert.match(msg(r), /ss99/);
  assert.match(msg(r), /没有 Git 指针/);
  assert.doesNotMatch(msg(r), /tt00/);
});

test('时限用完：先报已经知道的，写明没查完，退出码 0（审查 #2）', () => {
  const { main, root } = setup('budget');
  const wt = addWorktree(main, root, 'uu11', 'codex/budget');
  write(path.join(wt, 'b.md'), 'b\n');
  const r = run(root, { CODEX_WT_CHECK_BUDGET_MS: '2001' }); // the worker gets 1 ms
  assert.strictEqual(r.code, 0);
  assert.ok(r.json, 'should still print JSON');
  assert.match(msg(r), /没来得及查/);
});

test('继承了指向主目录的 GIT_DIR、GIT_WORK_TREE：照样查工作树本身（审查 #10）', () => {
  const { main, root } = setup('gitdir-env');
  const wt = addWorktree(main, root, 'vv22', 'codex/env');
  write(path.join(wt, 'env.md'), 'e\n');
  const r = run(root, { GIT_DIR: path.join(main, '.git'), GIT_WORK_TREE: main });
  assert.match(msg(r), /env\.md/);
});

test('分支名末尾是不换行空格：提交照样算在这个分支上（审查 #6）', () => {
  const { main, root } = setup('nbsp');
  const wt = addWorktree(main, root, 'ww33', 'codex/vn\u00A0');
  write(path.join(wt, 'n.md'), 'n\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'n');
  const r = run(root);
  assert.match(msg(r), /1 个提交/);
});

test('主目录路径里有 Unicode 行分隔符：按完整路径比对，不拿相邻目录当主目录（审查 #7）', () => {
  const base = path.join(FIX, `${String(++n).padStart(2, '0')}-u2028`);
  fs.rmSync(base, { recursive: true, force: true });
  const main = path.join(base, '调研\u2028资料');
  const decoy = path.join(base, '调研');
  const root = path.join(base, 'worktrees');
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  write(path.join(main, 'README.md'), 'r\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  const wt = path.join(root, 'xx44', 'repo');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(main, 'worktree', 'add', '-q', '-b', 'codex/u', wt);
  write(path.join(wt, 'doc.md'), 'same\n');
  write(path.join(decoy, 'doc.md'), 'same\n');
  const r = run(root);
  assert.match(msg(r), /还没收回/);
  assert.match(msg(r), /doc\.md/);
});

test('Windows 上 Node_Modules 这种大小写的依赖目录也不报', { skip: process.platform !== 'win32' }, () => {
  const { main, root } = setup('case-noise');
  const wt = addWorktree(main, root, 'yy55', 'codex/case');
  write(path.join(wt, 'Node_Modules', 'p', 'i.js'), 'x');
  const r = run(root);
  assert.strictEqual(r.stdout.trim(), '');
});

test('工作树提交的文件合进 main 又被撤回：照样报还没收回（第二轮审查 #1）', () => {
  const { main, root } = setup('merge-revert');
  const wt = addWorktree(main, root, 'ab12', 'codex/revert');
  write(path.join(wt, '资料', '调研.md'), 'vn\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'vn doc');
  git(main, 'merge', '-q', '--ff-only', 'codex/revert');
  git(main, 'revert', '--no-edit', 'HEAD');
  assert.ok(!fs.existsSync(path.join(main, '资料', '调研.md')));
  const r = run(root);
  assert.match(msg(r), /1 个文件还没收回/);
  assert.match(msg(r), /资料\/调研\.md/);
});

test('工作树没有 HEAD 记录（找不到起点）：写明只和主目录比了', () => {
  const { main, root } = setup('no-reflog');
  const wt = addWorktree(main, root, 'cd34', 'codex/noreflog');
  const gitdir = git(wt, 'rev-parse', '--git-dir').trim();
  fs.rmSync(path.join(path.resolve(wt, gitdir), 'logs', 'HEAD'), { force: true });
  const r = run(root);
  assert.match(msg(r), /找不到工作树是从哪个提交开的/);
});

test('目录名以 .. 开头的联接指回工作树：同一份文件不算已收回（第二轮审查 #2）', { skip: process.platform !== 'win32' }, () => {
  const { main, root } = setup('dotdot-junction');
  const wt = addWorktree(main, root, 'ef56', 'codex/dotdot');
  write(path.join(wt, '评测', '调研.md'), 'same\n');
  write(path.join(wt, '..留存', 'node_modules', '调研.md'), 'same\n');
  fs.symlinkSync(path.join(wt, '..留存', 'node_modules'), path.join(main, '评测'), 'junction');
  const r = run(root);
  assert.match(msg(r), /评测\/调研\.md/);
  assert.doesNotMatch(msg(r), /都已收回|这个工作树可以删|已收回项目、内容一致/);
});

test('工作树位置上的文件夹读不了：报读不了，不当成空文件夹（第二轮审查 #5）', { skip: process.platform !== 'win32' }, () => {
  const { root } = setup('unreadable');
  const dir = path.join(root, 'gh78', '项目 A');
  write(path.join(dir, '资料', '调研.md'), 'o\n');
  const who = require('node:os').userInfo().username;
  execFileSync('icacls', [dir, '/deny', `${who}:(RD)`], { stdio: 'ignore' });
  try {
    const r = run(root);
    assert.match(msg(r), /gh78/);
    assert.match(msg(r), /读不了/);
  } finally {
    execFileSync('icacls', [dir, '/remove:d', who], { stdio: 'ignore' });
  }
});

test('仓库配置了 core.fsmonitor：检查时不运行它', () => {
  const { main, root } = setup('fsmonitor');
  const wt = addWorktree(main, root, 'ij90', 'codex/fsm');
  write(path.join(wt, 'x.md'), 'x\n');
  const marker = path.join(path.dirname(root), 'fsmonitor-ran.txt').replace(/\\/g, '/');
  git(main, 'config', 'core.fsmonitor', `echo ran > "${marker}"; false`);
  // Prove the setting is live: a plain git status in the worktree runs it.
  try { git(wt, 'status', '--porcelain'); } catch { /* the hook exits non-zero on purpose */ }
  assert.ok(fs.existsSync(marker), 'fsmonitor 设置没生效，测试本身不成立');
  fs.rmSync(marker);
  const r = run(root);
  assert.match(msg(r), /x\.md/);
  assert.ok(!fs.existsSync(marker), '检查运行了 fsmonitor');
});

test('仓库配置了 Git 过滤器：开会话检查不运行它（过滤器命令可能写文件）', () => {
  const { main, root } = setup('filter-cmd');
  const wt = addWorktree(main, root, 'ij91', 'codex/filter');
  const marker = path.join(path.dirname(root), 'filter-ran.txt').replace(/\\/g, '/');
  write(path.join(main, '.git', 'info', 'attributes'), 'README.md filter=w\n');
  git(main, 'config', 'filter.w.clean', `sh -c 'echo ran >> "${marker}"; cat'`);
  git(main, 'config', 'filter.w.required', 'true');
  // Same size as the committed 'hello\n', so Git has to read the content (through the filter).
  write(path.join(wt, 'README.md'), 'HELLO\n');
  // Prove the setting is live: a plain git status in the worktree runs it.
  git(wt, 'status', '--porcelain');
  assert.ok(fs.existsSync(marker), '过滤器设置没生效，测试本身不成立');
  fs.rmSync(marker);
  write(path.join(wt, 'README.md'), 'hellO\n');
  age(path.join(wt, 'README.md'), 1);
  const r = run(root);
  assert.match(msg(r), /README\.md/);
  assert.ok(!fs.existsSync(marker), '检查运行了过滤器');
});

test('部分克隆缺对象：开会话检查不去远端补对象，写明没查完', () => {
  const base = path.join(FIX, 'lazy-fetch');
  fs.rmSync(base, { recursive: true, force: true });
  const origin = path.join(base, 'origin'), clone = path.join(base, 'clone'), root = path.join(base, 'worktrees');
  fs.mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  write(path.join(origin, 'd', 'a.txt'), 'a\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', 'A');
  git(origin, 'branch', 'side');
  write(path.join(origin, 'd', 'b.txt'), 'b\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', 'C');
  git(origin, 'checkout', '-q', 'side');
  write(path.join(origin, 'd', 'a.txt'), 'a2\n');
  git(origin, 'commit', '-q', '-am', 'B');
  git(origin, 'checkout', '-q', 'main');
  git(base, 'clone', '-q', '--filter=tree:0', `file://${origin.replace(/\\/g, '/')}`, clone);
  const wt = path.join(root, 'lz01', 'clone');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(clone, 'worktree', 'add', '-q', '-b', 'codex/lazy', wt, 'origin/side');
  // The tree of A (where side forked from main) was never fetched; reading it needs the remote.
  const a = git(clone, 'rev-parse', 'main~1').trim();
  const missing = spawnSync('git', ['-C', clone, 'cat-file', '-e', `${a}^{tree}`], { env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
  assert.notStrictEqual(missing.status, 0, 'A 的目录树已经在本地，测试本身不成立');
  const r = run(root);
  assert.strictEqual(r.code, 0);
  assert.match(msg(r), /没查/);
});

test('时间到了子进程还卡着：按时报出没查完的工作树，不等它（Linux）', { skip: process.platform !== 'linux' }, () => {
  const { main, root } = setup('stuck');
  addWorktree(main, root, 'st01', 'codex/stuck');
  const bin = path.join(path.dirname(root), 'bin');
  write(path.join(bin, 'git'), "#!/bin/sh\ntrap '' TERM\nexec sleep 20\n"); // ignores the timeout's SIGTERM
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const t0 = Date.now();
  const r = run(root, { PATH: `${bin}:${process.env.PATH}`, CODEX_WT_CHECK_BUDGET_MS: '4000' });
  assert.ok(Date.now() - t0 < 8000, `用了 ${Date.now() - t0} 毫秒`);
  assert.strictEqual(r.code, 0);
  assert.match(msg(r), /没来得及查：.*st01/);
});

test('子模块里配了 Git 过滤器：开会话检查也不运行它', () => {
  const { base, main, root } = setup('sub-filter');
  const subsrc = path.join(base, 'subsrc');
  fs.mkdirSync(subsrc);
  git(subsrc, 'init', '-q', '-b', 'main');
  write(path.join(subsrc, 's.txt'), 'hello\n');
  git(subsrc, 'add', '-A');
  git(subsrc, 'commit', '-q', '-m', 's');
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subsrc.replace(/\\/g, '/'), 'sub');
  git(main, 'commit', '-q', '-m', 'add sub');
  const wt = addWorktree(main, root, 'sf01', 'codex/subf');
  git(wt, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  const sub = path.join(wt, 'sub');
  const marker = path.join(base, 'sub-filter-ran.txt').replace(/\\/g, '/');
  write(path.join(path.resolve(sub, git(sub, 'rev-parse', '--git-dir').trim()), 'info', 'attributes'), 's.txt filter=w\n');
  git(sub, 'config', 'filter.w.clean', `sh -c 'echo ran >> "${marker}"; cat'`);
  write(path.join(sub, 's.txt'), 'HELLO\n'); // same size: Git has to read it through the filter
  git(wt, 'status', '--porcelain');
  assert.ok(fs.existsSync(marker), '子模块的过滤器没生效，测试本身不成立');
  fs.rmSync(marker);
  write(path.join(sub, 's.txt'), 'hellO\n');
  age(path.join(sub, 's.txt'), 1);
  run(root);
  assert.ok(!fs.existsSync(marker), '检查运行了子模块的过滤器');
});

test('编号文件夹里除了工作树还有别的文件（Thumbs.db）：照样查到这个工作树', () => {
  const { main, root } = setup('desktop-ini');
  const wt = addWorktree(main, root, 'di01', 'codex/ini');
  write(path.join(root, 'di01', 'Thumbs.db'), 'x');
  write(path.join(wt, '草稿.md'), 'x\n');
  const r = run(root);
  assert.match(msg(r), /草稿\.md/);
  assert.doesNotMatch(msg(r), /没有 Git 指针/);
});

test('开会话检查的时限设得太长：照样在 30 秒的钩子超时前报出来（Linux）', { skip: process.platform !== 'linux' }, () => {
  const { main, root } = setup('stuck-cap');
  addWorktree(main, root, 'st02', 'codex/stuck2');
  const bin = path.join(path.dirname(root), 'bin');
  write(path.join(bin, 'git'), "#!/bin/sh\ntrap '' TERM\nexec sleep 40\n");
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const t0 = Date.now();
  const r = run(root, { PATH: `${bin}:${process.env.PATH}`, CODEX_WT_CHECK_BUDGET_MS: '60000' });
  assert.ok(Date.now() - t0 < 28000, `用了 ${Date.now() - t0} 毫秒`);
  assert.match(msg(r), /没来得及查/);
});

test('扁平布局（根目录下直接是仓库）丢了 .git、里面直接有文件：报出来', () => {
  const { root } = setup('flat-orphan');
  write(path.join(root, '项目 B', '笔记.md'), 'x\n');
  write(path.join(root, 'ab12', '.codex-worktree-name'), '');
  const r = run(root);
  assert.match(msg(r), /项目 B：没有 Git 指针/);
  assert.doesNotMatch(msg(r), /ab12/);
});

// ---- --verify: the report used when the user cleans up disk space (deletes nothing) ----
const HOUR = 3600 * 1000;
function age(file, hours) {
  const t = new Date(Date.now() - hours * HOUR);
  fs.utimesSync(file, t, t);
}
function sessions(base) {
  const d = path.join(base, 'sessions', '2026', '12', '12');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function rollout(base, cwd, hoursAgo, firstLine) {
  const f = path.join(sessions(base), `rollout-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(f, (firstLine || JSON.stringify({ type: 'session_meta', payload: { cwd, originator: 'Codex Desktop' } })) + '\n{"type":"event"}\n');
  age(f, hoursAgo);
  return f;
}
// Every file under dir (the worktree's .git pointer included) made `hours` old.
function ageAll(dir, hours) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) ageAll(p, hours);
    else if (e.isFile()) age(p, hours);
  }
}
// A worktree whose one new file is already recovered into main; everything 3 hours old.
function recoveredWorktree(name, id) {
  const s = setup(name);
  const wt = addWorktree(s.main, s.root, id, `codex/${name}`);
  for (const dir of [wt, s.main]) write(path.join(dir, '资料', '调研.md'), 'same\n');
  ageAll(wt, 3);
  return { ...s, wt };
}
function listed(main, wt) {
  return git(main, 'worktree', 'list', '--porcelain').split('\n').some((l) => l.startsWith('worktree ') && path.resolve(l.slice(9)) === path.resolve(wt));
}

function verify(root, extraEnv, target) {
  const args = [SCRIPT, '--root', root, '--verify', ...(target ? [target] : [])];
  const r = unchanged(root, () => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, env: { ...process.env, ...(extraEnv || {}) } }));
  assert.strictEqual(r.status, 0);
  return r.stdout;
}
// Verify must never delete: the worktree, its registration and main's copy are all still there.
function untouched(main, wt) {
  assert.ok(fs.existsSync(wt), '核验把工作树删了');
  assert.ok(listed(main, wt), '核验把登记删了');
}

test('核验：已收回、Codex 两小时没动它，结论可以删，并写明大小和删除步骤；什么都没删', () => {
  const { base, main, wt } = recoveredWorktree('v-ok', 'ad01');
  sessions(base);
  const out = verify(path.join(base, 'worktrees'));
  assert.match(out, /可以删：每个文件在主目录或提交里都有一样的一份/);
  assert.match(out, /约 \d+\.\d MB/);
  assert.match(out, /删除步骤/);
  untouched(main, wt);
  assert.ok(fs.existsSync(path.join(main, '资料', '调研.md')));
});

test('开会话检查：都已收回的工作树不出声（清磁盘时再核验）', () => {
  const { base, wt } = recoveredWorktree('hook-quiet', 'ad02');
  sessions(base);
  const r = run(path.join(base, 'worktrees'));
  assert.strictEqual(r.stdout.trim(), '');
  assert.ok(fs.existsSync(wt));
});

test('核验：Codex 的会话记录 1 小时前还在这个工作树里，不能删', () => {
  const { base, main, wt } = recoveredWorktree('busy', 'ad03');
  rollout(base, wt, 1);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：Codex 最近 2 小时还在用它/);
  untouched(main, wt);
});

test('核验：Codex 的会话记录是 3 小时前的，可以删', () => {
  const { base, wt } = recoveredWorktree('stale-log', 'ad04');
  rollout(base, wt, 3);
  assert.match(verify(path.join(base, 'worktrees')), /可以删：/);
});

test('核验：别的工作树的会话记录很新，不影响这个', () => {
  const { base } = recoveredWorktree('other-busy', 'ad05');
  rollout(base, path.join(base, 'worktrees', 'zz99', '项目 A'), 0.1);
  assert.match(verify(path.join(base, 'worktrees')), /可以删：/);
});

test('核验：会话记录第一行读不成 JSON、但写着这个工作树的路径，当作还在用', () => {
  const { base, wt } = recoveredWorktree('raw-log', 'ad06');
  rollout(base, wt, 0.5, `{"broken": ${JSON.stringify(wt)}`);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：Codex 最近 2 小时还在用它/);
});

test('核验：读不成 JSON 的会话记录用正斜杠写着这个工作树，当作还在用', () => {
  const { base, wt } = recoveredWorktree('slash-log', 'ad07');
  const slashed = wt.replace(/\\/g, '/');
  rollout(base, wt, 0.5, `{"broken": "${process.platform === 'win32' ? slashed.toUpperCase() : slashed}`);
  assert.match(verify(path.join(base, 'worktrees')), /还在用它/);
});

test('核验：会话记录的 cwd 是工作树里的子文件夹，当作还在用', () => {
  const { base, wt } = recoveredWorktree('sub-cwd', 'ad08');
  rollout(base, path.join(wt, '资料'), 0.5);
  assert.match(verify(path.join(base, 'worktrees')), /还在用它/);
});

test('核验：工作树里的文件刚改过，不能删', () => {
  const { base, wt } = recoveredWorktree('fresh-file', 'ad09');
  sessions(base);
  age(path.join(wt, '资料', '调研.md'), 0.1);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：里面有 2 小时内改过的文件/);
});

test('核验：找不到 Codex 的会话记录文件夹，不能删', () => {
  const { base } = recoveredWorktree('no-sessions', 'ad10');
  assert.match(verify(path.join(base, 'worktrees')), /不能删：Codex 的会话记录找不到或读不全/);
});

test('核验：会话记录里有读不了的文件夹，不能删', { skip: process.platform !== 'win32' }, () => {
  const { base } = recoveredWorktree('sessions-denied', 'ad11');
  const day = sessions(base);
  const who = require('node:os').userInfo().username;
  execFileSync('icacls', [day, '/deny', `${who}:(RD)`], { stdio: 'ignore' });
  try {
    assert.match(verify(path.join(base, 'worktrees')), /会话记录找不到或读不全/);
  } finally {
    execFileSync('icacls', [day, '/remove:d', who], { stdio: 'ignore' });
  }
});

test('核验：会话记录文件夹里有联接（日志搬走了），不能删', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('sessions-link', 'ad12');
  const moved = path.join(base, 'moved-logs');
  fs.mkdirSync(moved, { recursive: true });
  fs.writeFileSync(path.join(moved, 'rollout-x.jsonl'), JSON.stringify({ payload: { cwd: wt } }) + '\n');
  fs.mkdirSync(path.join(base, 'sessions'), { recursive: true });
  fs.symlinkSync(moved, path.join(base, 'sessions', '2026'), 'junction');
  assert.match(verify(path.join(base, 'worktrees')), /会话记录找不到或读不全/);
});

test('核验：还有没收回的文件，先收回', () => {
  const { base, main, wt } = recoveredWorktree('pending', 'ad13');
  write(path.join(wt, '资料', '笔记.md'), 'only here\n');
  ageAll(wt, 3);
  sessions(base);
  const out = verify(path.join(base, 'worktrees'));
  assert.match(out, /先收回：1 个文件还没收回：资料\/笔记\.md/);
  assert.doesNotMatch(out, /可以删：/);
  untouched(main, wt);
});

test('核验：有只在这个分支上的提交，先处理', () => {
  const { base, wt } = recoveredWorktree('commits', 'ad14');
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'only here');
  sessions(base);
  const out = verify(path.join(base, 'worktrees'));
  assert.match(out, /先处理：1 个提交只在这个分支上/);
  assert.doesNotMatch(out, /可以删：/);
});

test('核验：干净的工作树、Codex 不在用，可以删', () => {
  const { base, main, root } = setup('clean-del');
  const wt = addWorktree(main, root, 'ad15', 'codex/clean-del');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(root), /可以删：/);
  untouched(main, wt);
});

test('核验：被锁住的工作树，不能删', () => {
  const { base, main, wt } = recoveredWorktree('locked', 'ad16');
  git(main, 'worktree', 'lock', wt);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：被锁住了/);
  git(main, 'worktree', 'unlock', wt);
});

test('核验：有没查完的步骤（找不到工作树起点），不给结论', () => {
  const { base, main, root } = setup('unfinished');
  const wt = addWorktree(main, root, 'ad17', 'codex/unfinished');
  const gitdir = git(wt, 'rev-parse', '--git-dir').trim();
  fs.rmSync(path.join(path.resolve(wt, gitdir), 'logs', 'HEAD'), { force: true });
  sessions(base);
  const out = verify(root);
  assert.match(out, /没查完：找不到工作树是从哪个提交开的/);
  assert.doesNotMatch(out, /可以删：/);
});

test('核验：工作树里有目录联接指向外面，不能删，外面的文件不动', { skip: process.platform !== 'win32' }, () => {
  const { base, main, wt } = recoveredWorktree('link-inside', 'ad18');
  const outside = path.join(base, 'outside');
  write(path.join(outside, 'precious.txt'), 'keep\n');
  fs.mkdirSync(path.join(wt, 'node_modules', 'a', 'b'), { recursive: true });
  fs.symlinkSync(outside, path.join(wt, 'node_modules', 'a', 'b', 'pkg'), 'junction');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：里面有指向别处的链接（node_modules\/a\/b\/pkg）/);
  untouched(main, wt);
  assert.strictEqual(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep\n');
});

test('核验：依赖目录名下有只在工作树里的文件，不能删，点名这个文件', () => {
  const { base, wt } = recoveredWorktree('venv-file', 'ad19');
  write(path.join(wt, '.venv', '实验结果.csv'), 'a,b\n');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：\.venv\/实验结果\.csv 只在这个工作树里/);
});

test('核验：已收录的文件标了「假定未改」又改了内容，不能删', () => {
  const { base, wt } = recoveredWorktree('assume', 'ad20');
  git(wt, 'update-index', '--assume-unchanged', 'README.md');
  write(path.join(wt, 'README.md'), 'only edited here\n');
  ageAll(wt, 3);
  sessions(base);
  assert.doesNotMatch(git(wt, 'status', '--porcelain'), /README/, '标记没生效，测试本身不成立');
  assert.match(verify(path.join(base, 'worktrees')), /README\.md 和提交里的版本不一样/);
});

test('核验：依赖目录里有嵌套的仓库，不能删', () => {
  const { base, wt } = recoveredWorktree('nested', 'ad21');
  fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true });
  git(path.join(wt, 'node_modules', 'pkg'), 'init', '-q');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /嵌套的仓库或子模块（node_modules\/pkg\/\.git）/);
});

test('核验：暂存了新版本、磁盘又改回和主目录一样，不能删', () => {
  const { base, wt } = recoveredWorktree('staged', 'ad22');
  write(path.join(wt, 'README.md'), 'staged version\n');
  git(wt, 'add', 'README.md');
  write(path.join(wt, 'README.md'), 'hello\n');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /有暂存了还没提交的改动/);
});

test('核验：工作树里提交过、又退回原来的提交，不能删', () => {
  const { base, wt } = recoveredWorktree('moved-head', 'ad23');
  write(path.join(wt, 'doc.md'), 'only in a commit\n');
  git(wt, 'add', 'doc.md');
  git(wt, 'commit', '-q', '-m', 'doc');
  git(wt, 'reset', '-q', '--hard', 'HEAD~1');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /换过提交/);
});

test('核验：操作记录里只有「旧」那一侧是别的提交，也不能删', () => {
  const { base, wt } = recoveredWorktree('old-side', 'ad24');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  const head = git(wt, 'rev-parse', 'HEAD').trim();
  fs.appendFileSync(path.join(gitdir, 'logs', 'HEAD'), `${'1'.repeat(40)} ${head} t <t@t> 0 +0000\tcheckout: back\n`);
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /换过提交/);
});

test('核验：Git 登记文件夹里有联接指向外面，不能删', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('admin-link', 'ad25');
  const outside = path.join(base, 'outside');
  write(path.join(outside, 'precious.txt'), 'keep\n');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  fs.symlinkSync(outside, path.join(gitdir, 'extra'), 'junction');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /Git 登记文件夹里：里面有指向别处的链接（extra）/);
  assert.strictEqual(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep\n');
});

test('核验：Git 登记文件夹本身是联接，不能删', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('admin-is-link', 'ad26');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  const moved = path.join(base, 'admin-elsewhere');
  // Keep Git working through the junction: point commondir at the main .git by absolute path.
  fs.writeFileSync(path.join(gitdir, 'commondir'), path.resolve(gitdir, '..', '..').replace(/\\/g, '/') + '\n');
  fs.renameSync(gitdir, moved);
  fs.symlinkSync(moved, gitdir, 'junction');
  assert.strictEqual(git(wt, 'rev-parse', 'HEAD').trim().length, 40, 'Git 通过联接用不了，测试本身不成立');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /是链接或不是普通文件夹/);
});

test('核验：Git 登记文件夹里有 Git 和 Codex 以外的文件，不能删，点名', () => {
  const { base, wt } = recoveredWorktree('admin-extra', 'ad35');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  write(path.join(gitdir, '备份', '调研.md'), 'only copy\n');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：Git 登记文件夹里有不认识的文件（备份\/调研\.md）/);
});

test('核验：Git 和 Codex 自己的登记文件（config.worktree、codex-thread.json）不挡', () => {
  const { base, wt } = recoveredWorktree('admin-known', 'ad39');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  write(path.join(gitdir, 'config.worktree'), '[core]\n\tsparseCheckout = false\n');
  write(path.join(gitdir, 'codex-thread.json'), '{}\n');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /可以删：/);
});

test('核验：主目录那份是工作树里另一个文件的硬链接，不算收回', () => {
  const { base, main, wt } = recoveredWorktree('link-other', 'ad40');
  write(path.join(wt, '备份', '调研.md'), 'same\n');
  write(path.join(main, '备份', '调研.md'), 'same\n');
  fs.rmSync(path.join(main, '资料', '调研.md'));
  fs.linkSync(path.join(wt, '备份', '调研.md'), path.join(main, '资料', '调研.md'));
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：资料\/调研\.md 只在这个工作树里/);
});

test('核验：主目录那份和工作树那份是同一个文件（硬链接），不算两份', () => {
  const { base, main, wt } = recoveredWorktree('hardlink', 'ad36');
  fs.rmSync(path.join(main, '资料', '调研.md'));
  fs.linkSync(path.join(wt, '资料', '调研.md'), path.join(main, '资料', '调研.md'));
  ageAll(wt, 3);
  sessions(base);
  const out = verify(path.join(base, 'worktrees'));
  assert.match(out, /先收回：1 个文件还没收回：资料\/调研\.md/);
  assert.doesNotMatch(out, /可以删：/);
});

test('核验：工作树里有挂载点（Linux 绑定挂载），不能删，挂载那头的文件不动', { skip: process.platform !== 'linux' }, (t) => {
  const { base, main, wt } = recoveredWorktree('bind-mount', 'ad37');
  const outside = path.join(base, 'outside');
  write(path.join(outside, 'precious.txt'), 'keep\n');
  write(path.join(main, 'data', 'precious.txt'), 'keep\n'); // main has a copy, so only the mount can block
  ageAll(outside, 3);
  const mp = path.join(wt, 'data');
  fs.mkdirSync(mp);
  if (spawnSync('sudo', ['-n', 'mount', '--bind', outside, mp]).status !== 0) { t.skip('没有免密 sudo，建不了绑定挂载'); return; }
  try {
    sessions(base);
    assert.match(verify(path.join(base, 'worktrees')), /不能删：里面有挂载点/);
    untouched(main, wt);
  } finally {
    spawnSync('sudo', ['-n', 'umount', mp]);
  }
  assert.strictEqual(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep\n');
});

test('核验：Git 登记文件夹里有挂载点（Linux），不能删，挂载那头的文件不动', { skip: process.platform !== 'linux' }, (t) => {
  const { base, main, wt } = recoveredWorktree('admin-mount', 'ad42');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  const outside = path.join(base, 'outside');
  write(path.join(outside, 'HEAD'), fs.readFileSync(path.join(gitdir, 'logs', 'HEAD'), 'utf8')); // looks like the real reflog
  ageAll(outside, 3);
  if (spawnSync('sudo', ['-n', 'mount', '--bind', outside, path.join(gitdir, 'logs')]).status !== 0) { t.skip('没有免密 sudo，建不了绑定挂载'); return; }
  try {
    sessions(base);
    assert.match(verify(path.join(base, 'worktrees')), /不能删：里面有挂载点/);
    untouched(main, wt);
  } finally {
    spawnSync('sudo', ['-n', 'umount', path.join(gitdir, 'logs')]);
  }
  assert.ok(fs.existsSync(path.join(outside, 'HEAD')));
});

test('核验：有没做完的合并（MERGE_AUTOSTASH），不能删', () => {
  const { base, wt } = recoveredWorktree('autostash', 'ad27');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  fs.writeFileSync(path.join(gitdir, 'MERGE_AUTOSTASH'), git(wt, 'rev-parse', 'HEAD'));
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /有没做完的 Git 操作（MERGE_AUTOSTASH）/);
});

test('核验：主目录后来改了已收录的文件、工作树没动，可以删（工作树那份和提交里一样）', () => {
  const { base, main } = recoveredWorktree('main-moved', 'ad28');
  write(path.join(main, 'README.md'), 'main moved on\n');
  git(main, 'commit', '-q', '-am', 'main moved');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /可以删：/);
});

// The main checkout has moved on. Only the old commit can prove the file is recoverable.
const lfText = '第一行\n\nlast line';
const crlfText = '第一行\r\n\r\nlast line';
function eolWorktree(name, explicit = false, original = lfText) {
  const s = setup(name);
  const attrs = path.join(s.main, '.git', 'info', 'attributes');
  write(path.join(s.main, 'README.md'), original);
  git(s.main, 'commit', '-q', '-am', 'old text');
  const auto = explicit ? 'false' : 'true';
  git(s.main, 'config', 'core.autocrlf', auto);
  write(attrs, '.gitignore -text\n' + (explicit ? 'README.md text eol=crlf\n' : ''));
  const wt = path.join(s.root, 'eol', '项目 A');
  git(s.main, '-c', 'core.autocrlf=' + auto, 'worktree', 'add', '-q', '--detach', wt);
  write(path.join(s.main, 'README.md'), 'new text\n');
  git(s.main, 'commit', '-q', '-am', 'main moved');
  ageAll(wt, 3);
  sessions(s.base);
  return { ...s, wt, attrs, file: path.join(wt, 'README.md') };
}

for (const explicit of [false, true]) {
  test('核验换行：' + (explicit ? 'text eol=crlf' : 'core.autocrlf=true') + ' 检出的 CRLF 可由旧提交还原', () => {
    const { main, root, wt, file } = eolWorktree('crlf-' + explicit, explicit);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), crlfText);
    assert.strictEqual(git(wt, 'show', 'HEAD:README.md'), lfText);
    const report = verify(root);
    assert.match(report, /可以删：/);
    assert.match(report, /1 个文件.*LF.*CRLF/);
    untouched(main, wt);
  });
}

test('核验换行：Git 将 on 视为开启自动转换', () => {
  const { main, root, wt, file } = eolWorktree('crlf-on');
  git(main, 'config', 'core.autocrlf', 'on');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), crlfText);
  assert.match(verify(root), /可以删：.*1 个文件.*LF.*CRLF/);
  untouched(main, wt);
});

// Hide changes from status so the per-file proof, not Git's "clean" flag, must reject them.
for (const [name, text, rule] of [
  ['正文变化', '另一行\r\n\r\nlast line', ''],
  ['混合换行', '第一行\n\r\nlast line', ''],
  ['末尾多换行', crlfText + '\r\n', ''],
  ['关闭自动转换', crlfText, 'off'],
  ['仅提交时转换', crlfText, 'input'],
  ['指定 LF', crlfText, 'text eol=lf'],
  ['按二进制处理', crlfText, '-text'],
  ['带 ident', crlfText, 'ident'],
  ['带编码转换', crlfText, 'working-tree-encoding=UTF-8'],
  ['带过滤器', crlfText, 'filter=custom'],
  ['过滤器名与关闭标记相同', crlfText, 'filter=unset'],
  ['含空字节', crlfText + '\0', 'text eol=crlf'],
]) {
  test('核验换行：' + name + '，不能删', () => {
    const { main, root, wt, attrs, file } = eolWorktree('unsafe-eol', false, lfText + (name === '含空字节' ? '\0' : ''));
    git(wt, 'update-index', '--assume-unchanged', 'README.md');
    if (rule === 'off' || rule === 'input') git(main, 'config', 'core.autocrlf', rule);
    else if (rule) write(attrs, '.gitignore -text\nREADME.md ' + rule + '\n');
    write(file, text);
    ageAll(wt, 3);
    const report = verify(root);
    assert.match(report, /不能删：README\.md 和提交里的版本不一样/);
    assert.doesNotMatch(report, /可以删：/);
    untouched(main, wt);
  });
}

test('核验：Git 转换后才和提交一样（ident 收起了只在这里的内容），不能删', () => {
  const s = setup('ident');
  write(path.join(s.main, '.git', 'info', 'attributes'), 'id.txt ident\n');
  write(path.join(s.main, 'id.txt'), '$Id$\n');
  git(s.main, 'add', 'id.txt');
  git(s.main, 'commit', '-q', '-m', 'id');
  const wt = addWorktree(s.main, s.root, 'ad29', 'codex/ident');
  // ident folds any $Id: ... $ back to $Id$; same size as the checked-out one, so Git sees no change.
  write(path.join(wt, 'id.txt'), `$Id: ${'only-here-note-'.padEnd(40, 'x')} $\n`);
  write(path.join(s.main, 'id.txt'), 'main moved on\n');
  git(s.main, 'commit', '-q', '-am', 'main moved');
  ageAll(wt, 3);
  sessions(s.base);
  assert.match(git(wt, 'status', '--porcelain'), /^$/);
  assert.match(verify(path.join(s.base, 'worktrees')), /不能删：id\.txt 和提交里的版本不一样/);
});

test('核验：文件名带回车（Linux），不能删', { skip: process.platform !== 'linux' }, () => {
  const { base, wt } = recoveredWorktree('cr-name', 'ad45');
  write(path.join(wt, 'node_modules', 'note\r'), 'x');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /文件名带无法原样读回的字符/);
});

test('核验：文件名不是合法 UTF-8（Linux），不能删', { skip: process.platform !== 'linux' }, () => {
  const { base, wt } = recoveredWorktree('bad-utf8', 'ad46');
  fs.mkdirSync(path.join(wt, 'node_modules'), { recursive: true });
  const raw = Buffer.concat([Buffer.from(path.join(wt, 'node_modules') + '/'), Buffer.from([0x61, 0xff])]);
  fs.writeFileSync(raw, 'x');
  try {
    sessions(base);
    assert.match(verify(path.join(base, 'worktrees')), /文件名带无法原样读回的字符/);
  } finally {
    fs.unlinkSync(raw);
  }
});

test('核验：文件名带无法原样读回的字符，不能删', () => {
  const { base, wt } = recoveredWorktree('bad-name', 'ad30');
  write(path.join(wt, 'node_modules', 'x\uFFFDy.js'), 'x');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /文件名带无法原样读回的字符/);
});

test('核验：有附加数据流（NTFS），不能删', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('ads', 'ad31');
  fs.writeFileSync(path.join(wt, '资料', '调研.md:review'), 'only note\n');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /有附加数据流（调研\.md:review）/);
});

test('核验：文件夹上有附加数据流，不能删', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('ads-dir', 'ad43');
  fs.writeFileSync(path.join(wt, '资料') + ':批注', 'only note\n');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /有附加数据流（(资料|\.):批注）/);
});

test('核验：Git 登记文件夹里的文件有附加数据流，不能删', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('ads-admin', 'ad44');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  fs.writeFileSync(path.join(gitdir, 'HEAD') + ':批注', 'only note\n');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /有附加数据流（HEAD:批注）/);
});

test('核验：只有下载标记 Zone.Identifier 这种附加数据流，不挡', { skip: process.platform !== 'win32' }, () => {
  const { base, wt } = recoveredWorktree('zone', 'ad32');
  fs.writeFileSync(path.join(wt, '资料', '调研.md:Zone.Identifier'), '[ZoneTransfer]\r\nZoneId=3\r\n');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /可以删：/);
});

test('核验：有这个工作树独有的引用（refs/worktree/...），不能删', () => {
  const { base, wt } = recoveredWorktree('own-ref', 'ad33');
  git(wt, 'update-ref', 'refs/worktree/keep', 'HEAD');
  ageAll(wt, 3);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不认识的文件（refs\/worktree\/keep）/);
});

test('核验：主仓库的登记指向别的文件夹（登记对不上），不能删', () => {
  const { base, main, wt } = recoveredWorktree('bad-registration', 'ad34');
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  fs.writeFileSync(path.join(gitdir, 'gitdir'), path.join(base, 'elsewhere', '.git').replace(/\\/g, '/') + '\n');
  assert.ok(!listed(main, wt), '登记没改成功，测试本身不成立');
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /没有这个工作树的登记/);
});

test('核验：只核一个工作树（删之前重跑用），给出原样可用的重跑和删除命令', () => {
  const { base, main, wt } = recoveredWorktree('one', 'ad47');
  const other = addWorktree(main, path.join(base, 'worktrees'), 'ad48', 'codex/other');
  write(path.join(other, '草稿.md'), 'not recovered\n');
  sessions(base);
  const out = verify(path.join(base, 'worktrees'), undefined, wt);
  assert.match(out, /可以删：/);
  assert.doesNotMatch(out, /ad48/);
  assert.ok(out.includes(`  重跑：node '`) && out.includes(`--verify '${wt}' --root '${path.join(base, 'worktrees')}'`), out);
  assert.ok(out.includes(`  删除：git -C '${main}' worktree remove --force '${wt}'`), out);
  assert.doesNotMatch(out, /git branch -d/);
  assert.match(verify(path.join(base, 'worktrees'), undefined, path.join(base, 'nope')), /没找到这个工作树/);
});

test('核验：路径里有 PowerShell 当成单引号的弯引号，不给命令', () => {
  const s = setup('curly');
  const wt = addWorktree(s.main, s.root, 'ad’49', 'codex/curly');
  for (const dir of [wt, s.main]) write(path.join(dir, '资料', '调研.md'), 'same\n');
  ageAll(wt, 3);
  sessions(s.base);
  const out = verify(path.join(s.base, 'worktrees'));
  assert.match(out, /可以删：/);
  assert.match(out, /路径里有引号，不给命令/);
  assert.doesNotMatch(out, /删除：git/);
});

test('核验：提交里那份内容在 Git 对象库里没有了，不能靠提交证明', () => {
  const s = setup('lost-blob');
  write(path.join(s.main, 'only.txt'), 'only copy of this text\n');
  git(s.main, 'add', 'only.txt');
  git(s.main, 'commit', '-q', '-m', 'only');
  const oid = git(s.main, 'rev-parse', 'HEAD:only.txt').trim();
  const wt = addWorktree(s.main, s.root, 'ad50', 'codex/lost');
  write(path.join(s.main, 'only.txt'), 'main moved on\n');
  git(s.main, 'commit', '-q', '-am', 'main moved');
  fs.rmSync(path.join(s.main, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), { force: true });
  ageAll(wt, 3);
  sessions(s.base);
  assert.match(verify(path.join(s.base, 'worktrees')), /不能删：only\.txt 在提交里的内容 Git 读不出来/);
});

test('核验：FETCH_HEAD 记着分支和标签都到不了的提交，不能删', () => {
  const { base, wt } = recoveredWorktree('fetch-head', 'ad51');
  const lone = git(wt, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'fetched from a repo that is gone').trim();
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  write(path.join(gitdir, 'FETCH_HEAD'), `${lone}\t\tbranch 'x' of /gone\n`);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /不能删：FETCH_HEAD 或 ORIG_HEAD 记着/);
});

test('核验：FETCH_HEAD 记的提交在分支上，不挡', () => {
  const { base, wt } = recoveredWorktree('fetch-head-ok', 'ad52');
  const head = git(wt, 'rev-parse', 'HEAD').trim();
  const gitdir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
  write(path.join(gitdir, 'FETCH_HEAD'), `${head}\t\tbranch 'main' of /somewhere\n`);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees')), /可以删：/);
});

test('核验：Git 版本低于 2.45，不查，说明原因（Linux）', { skip: process.platform !== 'linux' }, () => {
  const { base } = recoveredWorktree('old-git', 'ad53');
  const bin = path.join(base, 'bin');
  write(path.join(bin, 'git'), '#!/bin/sh\necho "git version 2.44.0"\n');
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  sessions(base);
  assert.match(verify(path.join(base, 'worktrees'), { PATH: `${bin}:${process.env.PATH}` }), /Git 版本太旧（git version 2\.44\.0）/);
});

test('核验：根目录不存在，说没有工作树', () => {
  assert.match(verify(path.join(FIX, 'no-such-root')), /没有 Codex 工作树/);
});
