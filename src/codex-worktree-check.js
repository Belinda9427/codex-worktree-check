#!/usr/bin/env node
// SessionStart hook: remind about files Codex desktop left in its own worktrees.
//
// Why: when a Codex desktop conversation runs in "worktree" mode, the app checks the
// project out on a new branch under ~/.codex/worktrees/<id>/<repo> (the C drive on
// Windows). Whatever it writes stays there: outside the project, invisible in the
// project's folders, and the Claude app cannot open it. This check lists, at session
// start, every such worktree that still holds files not yet in the project, until they
// are recovered or the worktree is deleted.
//
// Candidates are (a) everything `git status` shows in the worktree, ignored files
// included, and (b) files added or changed by the worktree's commits, counted from the
// commit the worktree was created at and from where it forked off the main checkout's
// HEAD (commits can be reachable from a pushed branch, a tag, Codex's own checkpoint
// refs, or main itself after a merge that was later reverted, so counting commits alone
// would miss them). A candidate counts as recovered only when the main checkout has a
// file with identical bytes at the same relative path, that file is not itself inside
// the worktree (through a junction or link), and neither file changed during the
// comparison. Dependency/cache folders are skipped; folders that cannot be listed are
// reported, not treated as empty.
//
// Two modes, both read-only (GIT_OPTIONAL_LOCKS=0, core.fsmonitor off, nothing written):
//
// Read-only also means: `git status` runs with every configured filter driver turned off
// (their commands can write) and a partial clone does not fetch missing objects.
//
// The scan runs in a child process and the parent owns the time budget, so a file system
// call that hangs (a dead network share) cannot hold the session: when the budget runs out
// the parent stops the child and reports what it got, naming the worktrees it did not finish.
//
// Hook (default): reports, at session start, worktrees that need the user: files not yet
// recovered, commits only on the worktree, worktrees Git cannot open, folders without a
// .git pointer or that cannot be listed. Fully recovered worktrees stay quiet. Never
// blocks a session: always exits 0, prints nothing when there is nothing to report.
//
// --verify [<worktree>] (for "clean up disk space"; the user's call, 2026-12-12: find them,
// verify, then delete): prints, per worktree, whether deleting it would lose anything, why
// not, and its size, plus the exact commands to re-check that one worktree and delete it.
// It deletes nothing; whoever deletes re-runs it for that worktree right before deleting.
// "Can delete" needs positive proof that every file in the folder exists elsewhere:
// byte-identical at the same path in the main checkout (a different file, not a hard link
// or mount of it, outside the worktree and its Git admin folder), or equal to the blob at
// that path in HEAD (raw bytes or a proven LF -> CRLF checkout only), where HEAD
// is reachable from a branch, remote branch or tag outside the worktree and every commit
// in the worktree's HEAD reflog (both sides of each entry) is HEAD. Anything else blocks
// it and is named: a file only here (dependency folders included); a link or unknown
// entry anywhere in the worktree or its admin folder (Git for Windows follows directory
// junctions when it deletes a worktree); a mount point in either (Linux); the worktree,
// the admin folder or their parents being links; a nested repo or submodule; a name that
// cannot be read back; staged changes (submodules included); an unfinished merge, rebase
// or similar; refs of the worktree's own; a lock; a registration that does not match; a
// file in the admin folder other than what Git and Codex keep there; NTFS alternate data
// streams (on files or folders, in the worktree or the admin folder) other than
// Zone.Identifier; Codex activity in the last IDLE_MS (or session logs that cannot be
// fully read).
//
// Usage (hook): node codex-worktree-check.js            (scans <CODEX_HOME or ~/.codex>/worktrees)
//        node codex-worktree-check.js --verify [<worktree>]   (report for deleting; nothing is deleted)
// Tests: --root <dir> (session logs: <dir>/../sessions); CODEX_WT_CHECK_BUDGET_MS=<ms>.
'use strict';
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NOISE = new Set(['node_modules', '__pycache__', '.venv', '.pytest_cache', '.mypy_cache']);
const SHOW = 5;          // paths per worktree in the user's message
const CTX_MAX = 100;     // paths per worktree in Claude's context
const GIT_TIMEOUT = 8000;
const HOOK_BUDGET = 20000;   // whole run; the hook's timeout is 30 s
const HOOK_MAX = 25000;      // cap for CODEX_WT_CHECK_BUDGET_MS in hook mode
const VERIFY_BUDGET = 120000;
const IDLE_MS = 2 * 3600 * 1000; // Codex quiet this long in a worktree before it may be deleted
// What Git and Codex keep in a worktree's admin folder (.git/worktrees/<name>/): state of the
// worktree itself, rebuilt or meaningless once it is gone. Anything else blocks deletion.
const ADMIN_FILES = new Set(['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'COMMIT_EDITMSG', 'commondir', 'gitdir', 'index',
  'logs/HEAD', 'config.worktree', 'codex-thread.json']);
const WIN = process.platform === 'win32';

// Git must locate the repo from -C only, must not take optional locks, and must not fetch
// missing objects of a partial clone (that writes the object store).
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES']) delete GIT_ENV[k];

class OutOfTime extends Error {}

function rootFromArgs(argv) {
  const i = argv.indexOf('--root');
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : path.join(home, 'worktrees');
}

/** @param {'utf8' | 'buffer'} encoding @returns {string | Buffer} */
function runGit(cwd, args, deadline, input, encoding) {
  const left = deadline - Date.now();
  if (left <= 50) throw new OutOfTime();
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
      encoding, input: input === undefined ? undefined : Buffer.from(input, 'utf8'),
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      timeout: Math.min(GIT_TIMEOUT, left), windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV,
    });
  } catch (e) {
    if (e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM')) throw new OutOfTime();
    throw e;
  }
}
/** @returns {string} */
function git(cwd, args, deadline, input) { return /** @type {string} */ (runGit(cwd, args, deadline, input, 'utf8')); }
/** @returns {Buffer} */
function gitRaw(cwd, args, deadline, input) { return /** @type {Buffer} */ (runGit(cwd, args, deadline, input, 'buffer')); }

// GIT_NO_LAZY_FETCH works from Git 2.45; older Git would fetch a partial clone's missing
// objects (writing the repo). Returns the version text when it is older, else ''.
function gitTooOld(deadline) {
  const v = git(process.cwd(), ['version'], deadline).trim();
  const m = /(\d+)\.(\d+)/.exec(v);
  return m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 45)) ? '' : v;
}

// File bytes equal buf, and the file did not change while being read.
function fileEquals(abs, buf, deadline) {
  const st = fs.statSync(abs);
  if (!st.isFile() || st.size !== buf.length) return false;
  const fd = fs.openSync(abs, 'r');
  try {
    const chunk = Buffer.alloc(Math.min(1 << 20, Math.max(buf.length, 1)));
    for (let pos = 0; pos < buf.length;) {
      if (Date.now() > deadline) throw new OutOfTime();
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, buf.length - pos), pos);
      if (n === 0 || !chunk.subarray(0, n).equals(buf.subarray(pos, pos + n))) return false;
      pos += n;
    }
  } finally { fs.closeSync(fd); }
  const end = fs.statSync(abs);
  return end.size === st.size && end.mtimeMs === st.mtimeMs;
}

function errText(e) {
  return String((e && (e.stderr || e.message)) || e).trim().split(/\r?\n/)[0].slice(0, 200) || 'git 出错';
}

function norm(p) {
  const x = path.resolve(p);
  return WIN ? x.toLowerCase() : x;
}
function samePath(a, b) { return norm(a) === norm(b); }
function inside(child, parent) {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
function real(p) {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

function sameBytes(a, b, deadline) {
  const sa = fs.statSync(a), sb = fs.statSync(b);
  if (!sb.isFile() || sa.size !== sb.size) return false;
  const fa = fs.openSync(a, 'r'), fb = fs.openSync(b, 'r');
  try {
    const CH = 1 << 20, ba = Buffer.alloc(CH), bb = Buffer.alloc(CH);
    for (let pos = 0; pos < sa.size; pos += CH) {
      if (Date.now() > deadline) throw new OutOfTime();
      const na = fs.readSync(fa, ba, 0, CH, pos), nb = fs.readSync(fb, bb, 0, CH, pos);
      if (na !== nb || !ba.subarray(0, na).equals(bb.subarray(0, nb))) return false;
    }
  } finally {
    fs.closeSync(fa); fs.closeSync(fb);
  }
  // Either file changed while being compared (Codex may still be writing): not proven equal.
  const ea = fs.statSync(a), eb = fs.statSync(b);
  return ea.size === sa.size && eb.size === sb.size && ea.mtimeMs === sa.mtimeMs && eb.mtimeMs === sb.mtimeMs;
}

// Recovered = same bytes at the same relative path in the main checkout, and the main
// checkout's file is a different file that lives outside every folder in `away`
// (the worktree, and for deletion also its Git admin folder) and, when `ids` is given,
// is none of the files listed there (identity = device + inode, so a hard link or a bind
// mount of a file that would be deleted does not count).
function isRecovered(abs, main, rel, away, deadline, ids) {
  const target = path.join(main, rel);
  try {
    if (!sameBytes(abs, target, deadline)) return false;
  } catch (e) {
    if (e instanceof OutOfTime) throw e;
    return false;
  }
  const rt = real(target), ra = real(abs);
  if (!rt || !ra || samePath(rt, ra)) return false;
  // The same file under two paths (hard link, or a folder mounted into both) is one copy.
  try {
    const ia = fs.statSync(abs, { bigint: true }), it = fs.statSync(target, { bigint: true });
    if (ia.dev === it.dev && ia.ino === it.ino) return false;
    if (ids && ids.has(`${it.dev}:${it.ino}`)) return false;
  } catch { return false; }
  return !away.some((d) => d && inside(rt, d));
}

// Codex activity in the last IDLE_MS, from its session logs (<codex home>/sessions/**/*.jsonl,
// first line = session meta with payload.cwd). Returns null — activity unknown, so no
// delete — when the folder is missing, anything in it cannot be read, or time runs out.
// A recent log whose first line is not JSON counts for every worktree its text mentions.
function recentCodexActivity(sessionsDir, deadline) {
  if (!fs.existsSync(sessionsDir)) return null;
  const now = Date.now(), cwds = [], raw = [];
  const stack = [sessionsDir];
  try {
    while (stack.length) {
      if (Date.now() > deadline) return null;
      const d = stack.pop();
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { stack.push(p); continue; }
        if (!e.isFile()) return null; // a link (e.g. a moved log folder) or unknown entry
        if (!e.name.endsWith('.jsonl')) continue;
        const st = fs.statSync(p);
        if (now - st.mtimeMs > IDLE_MS) continue;
        const fd = fs.openSync(p, 'r');
        let head;
        try {
          const b = Buffer.alloc(Math.min(st.size, 4 << 20));
          head = b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)).toString('utf8');
        } finally { fs.closeSync(fd); }
        const first = head.split('\n')[0];
        let cwd = null;
        try { cwd = JSON.parse(first).payload.cwd; } catch { /* not JSON */ }
        if (typeof cwd === 'string' && cwd) cwds.push(cwd);
        else raw.push(slashKey(head));
      }
    }
  } catch {
    return null;
  }
  return { has: (wt) => cwds.some((c) => inside(c, wt)) || raw.some((t) => t.includes(slashKey(norm(wt)))) };
}
// Text form for matching paths written with /, \ or JSON-escaped \\.
function slashKey(t) {
  const x = t.replace(/\\\\/g, '/').replace(/\\/g, '/');
  return WIN ? x.toLowerCase() : x;
}

function isNoise(rel) {
  return rel.split('/').some((seg) => NOISE.has(WIN ? seg.toLowerCase() : seg));
}

// Codex lays worktrees out as <root>/<id>/<repo>; also accept <root>/<repo>.
// A folder in the <id>/<repo> slot without a .git pointer but with contents is an orphan.
// A folder that cannot be listed is reported as unreadable, never treated as empty.
function findWorktrees(root) {
  const worktrees = [], orphans = [];
  const list = (p) => {
    try { return fs.readdirSync(p, { withFileTypes: true }); }
    catch (e) { orphans.push({ dir: p, why: (e && e.code) || 'error' }); return []; }
  };
  const subdirs = (p, ents) => ents.filter((d) => d.isDirectory()).map((d) => path.join(p, d.name));
  for (const p1 of subdirs(root, list(root))) {
    if (fs.existsSync(path.join(p1, '.git'))) { worktrees.push(p1); continue; }
    const ents = list(p1), subs = subdirs(p1, ents);
    const below = subs.filter((p2) => fs.existsSync(path.join(p2, '.git')));
    worktrees.push(...below);
    // <root>/<repo> that lost its .git: files right inside it (Codex's marker and Windows'
    // desktop.ini aside) and no worktree below.
    if (!below.length && ents.some((d) => !d.isDirectory() && d.name !== '.codex-worktree-name' && d.name.toLowerCase() !== 'desktop.ini')) {
      orphans.push({ dir: p1, why: null });
      continue;
    }
    for (const p2 of subs) if (!below.includes(p2) && list(p2).length) orphans.push({ dir: p2, why: null });
  }
  return { worktrees, orphans };
}

// `git status` runs a repository's filter commands (filter.<driver>.clean or .process) on
// changed tracked files, and those commands can write. Returns -c arguments that turn every
// configured driver off for one Git call, or null when a driver name cannot be passed that way.
function noFilters(wt, deadline) {
  let out = '';
  try { out = git(wt, ['config', '-z', '--get-regexp', '^filter\\.'], deadline); } catch (e) {
    if (e instanceof OutOfTime || !(e && e.status === 1)) throw e; // 1 = no filter configured
  }
  const names = new Set();
  for (const ent of out.split('\0')) {
    const key = ent.split('\n')[0];
    const dot = key.lastIndexOf('.');
    if (dot > 'filter.'.length) names.add(key.slice('filter.'.length, dot));
  }
  const args = [];
  for (const n of names) {
    if (n.includes('=')) return null;
    for (const v of ['clean=', 'smudge=', 'process=', 'required=false']) args.push('-c', `filter.${n}.${v}`);
  }
  return args;
}

/**
 * @typedef {{ wt: string, main: string | null, branch: string | null | undefined, pending: string[],
 *   recovered: number, commits: number, error: string | null, unfinished: string[],
 *   verdict: { ok: boolean, why: string } | null, size: number | null }} Report
 */

/** @returns {Report} */
function newReport(wt) {
  return { wt, main: null, branch: null, pending: [], recovered: 0, commits: 0, error: null, unfinished: [], verdict: null, size: null };
}

/** @returns {Report} */
function inspect(wt, deadline) {
  const r = newReport(wt);
  const g = (args, input) => git(wt, args, deadline, input);
  try {
    const top = g(['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
    if (!samePath(top, wt)) { r.error = `Git 打开的是 ${top}，不是这个文件夹`; return r; }
    const first = g(['worktree', 'list', '--porcelain', '-z']).split('\0').find((l) => l.startsWith('worktree '));
    if (first && !samePath(first.slice('worktree '.length), wt)) r.main = path.resolve(first.slice('worktree '.length));
  } catch (e) {
    if (e instanceof OutOfTime) { r.unfinished.push('没来得及查'); return r; }
    r.error = errText(e);
    return r;
  }

  // symbolic-ref -q exits 1 with no output when HEAD is detached; anything else is an error.
  let sym = '';
  try {
    sym = g(['symbolic-ref', '-q', 'HEAD']).replace(/\r?\n$/, '');
    r.branch = sym.startsWith('refs/heads/') ? sym.slice('refs/heads/'.length) : null;
  } catch (e) {
    if (e instanceof OutOfTime) { r.branch = undefined; r.unfinished.push('分支名没来得及查'); }
    else if (e && e.status === 1) r.branch = null;
    else { r.branch = undefined; r.unfinished.push(`分支名没查成：${errText(e)}`); }
  }

  const candidates = new Set();
  try {
    const nf = noFilters(wt, deadline);
    if (!nf) r.unfinished.push('仓库配了名字里带「=」的 Git 过滤器，关不掉，未提交的改动没查');
    else {
      // --ignore-submodules=dirty: do not run status inside submodules (their own filters would run).
      const status = g([...nf, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=traditional', '--no-renames', '--ignore-submodules=dirty']);
      for (const entry of status.split('\0')) if (entry.length >= 4) candidates.add(entry.slice(3));
    }
  } catch (e) {
    r.unfinished.push(e instanceof OutOfTime ? '未提交的改动没来得及查' : `未提交的改动没查成：${errText(e)}`);
  }
  // Files the worktree's commits added or changed, counted from two starting points:
  // the commit the worktree was created at (oldest entry of its own HEAD reflog; still
  // right after main merged and then reverted them) and where it forked from main's HEAD.
  const ranges = [];
  try {
    // Without a reflog, `reflog show HEAD` prints HEAD itself, so check that one exists first.
    let has = true;
    try { g(['reflog', 'exists', 'HEAD']); } catch (e) { if (e instanceof OutOfTime) throw e; has = false; }
    const log = has ? g(['reflog', 'show', '--format=%H', 'HEAD']).split('\n').map((s) => s.trim()).filter(Boolean) : [];
    if (log.length) ranges.push([log[log.length - 1], 'HEAD']);
    else r.unfinished.push('找不到工作树是从哪个提交开的，分支上提交的文件只和主目录的 HEAD 比了');
  } catch (e) {
    r.unfinished.push(e instanceof OutOfTime ? '工作树起点没来得及查' : `工作树起点没查成：${errText(e)}`);
  }
  if (r.main) {
    try {
      const mainHead = git(r.main, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], deadline).trim();
      if (mainHead) ranges.push([`${mainHead}...HEAD`]);
    } catch (e) {
      r.unfinished.push(e instanceof OutOfTime ? '主目录 HEAD 没来得及查' : `主目录 HEAD 没查成：${errText(e)}`);
    }
  }
  for (const range of ranges) {
    try {
      const names = g(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT', ...range]);
      for (const n of names.split('\0')) if (n) candidates.add(n);
    } catch (e) {
      r.unfinished.push(e instanceof OutOfTime ? '分支上提交的文件没来得及查' : `分支上提交的文件没查成：${errText(e)}`);
    }
  }

  const wtReal = real(wt);
  try {
    for (const rel of candidates) {
      if (isNoise(rel)) continue;
      if (rel.endsWith('/')) { r.pending.push(rel); continue; } // nested repo or similar: cannot compare
      const abs = path.join(wt, rel);
      try { fs.lstatSync(abs); } catch { continue; } // gone from the worktree: nothing to recover
      let st;
      try { st = fs.statSync(abs); } catch { r.pending.push(rel); continue; } // broken link
      if (!st.isFile()) { r.pending.push(rel); continue; }
      if (r.main && isRecovered(abs, r.main, rel, [wtReal], deadline)) r.recovered++;
      else r.pending.push(rel);
    }
  } catch (e) {
    if (!(e instanceof OutOfTime)) throw e;
    r.unfinished.push('文件比对没来得及做完');
  }

  // Commits only on this worktree's HEAD: not reachable from any branch, remote branch or tag
  // other than its own branch. Codex's checkpoint refs (refs/codex/...) are not counted.
  try {
    const refs = g(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
      .split('\n').map((s) => s.replace(/\r$/, '')).filter((s) => s && s !== sym);
    const count = g(['rev-list', '--count', '--stdin', 'HEAD'], refs.map((s) => `^${s}\n`).join(''));
    r.commits = parseInt(count.trim(), 10) || 0;
  } catch (e) {
    r.unfinished.push(e instanceof OutOfTime ? '提交数没来得及查' : `提交数没查成：${errText(e)}`);
  }
  return r;
}

// Lists every file under dir. Stops at the first entry it cannot vouch for: a link or an
// entry of unknown type (Git for Windows follows directory junctions when it deletes a
// worktree: tested 2026-12-12, `git worktree remove --force` emptied a junction's target),
// a folder or file it cannot read, or (worktree only) any .git other than its own pointer.
function walkTree(dir, deadline, isWorktree) {
  const files = [];
  let newest = 0, size = 0;
  const stack = [''];
  while (stack.length) {
    if (Date.now() > deadline) throw new OutOfTime();
    const rel = stack.pop();
    const abs = rel ? path.join(dir, ...rel.split('/')) : dir;
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { return { problem: { at: rel || '.', why: 'unreadable', code: e.code } }; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (/[\uFFFD\r\n]/.test(e.name)) return { problem: { at: r, why: 'name' } };
      if (isWorktree && e.name.toLowerCase() === '.git') {
        if (!rel && e.isFile()) continue; // the worktree's own pointer
        return { problem: { at: r, why: 'nested' } };
      }
      if (e.isDirectory()) { stack.push(r); continue; }
      if (!e.isFile()) return { problem: { at: r, why: 'link' } };
      const p = path.join(abs, e.name);
      let st;
      try { st = fs.statSync(p, { bigint: true }); } catch (er) { return { problem: { at: r, why: 'unreadable', code: er.code } }; }
      newest = Math.max(newest, Number(st.mtimeMs));
      size += Number(st.size);
      files.push({ rel: r, abs: p, id: `${st.dev}:${st.ino}` });
    }
  }
  return { files, newest, size, problem: null };
}

function problemText(pr) {
  if (pr.why === 'link') return `里面有指向别处的链接（${pr.at}），直接删会连带删掉链接那头的文件`;
  if (pr.why === 'nested') return `里面有嵌套的仓库或子模块（${pr.at}）`;
  if (pr.why === 'name') return `${pr.at} 的文件名带无法原样读回的字符`;
  return `${pr.at} 读不了（${pr.code || '出错'}）`;
}

// Linux: the first mount point at or inside dir ('' when none). Bind mounts look like plain
// folders, and deleting the worktree would delete through them. null = cannot tell.
function mountInside(dir) {
  if (process.platform !== 'linux') return '';
  let text;
  try { text = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return null; }
  const unescape = (x) => x.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  for (const l of text.split('\n')) {
    const mp = l.split(' ')[4];
    if (mp && inside(unescape(mp), dir)) return unescape(mp);
  }
  return '';
}

// Only a Git-recognized LF -> CRLF checkout can use the second comparison. Query
// metadata once, only on a raw mismatch. Neither command runs conversion drivers.
function crlfCheckouts(g) {
  const auto = g(['config', '--type=bool-or-str', '--default', 'false', '--get', 'core.autocrlf']).trim() === 'true';
  const paths = new Set();
  for (const row of g(['ls-files', '--eol', '-z']).split('\0')) {
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const m = /^i\/lf +w\/crlf +attr\/(.*)$/.exec(row.slice(0, tab));
    if (!m) continue;
    const attr = m[1].trimEnd();
    if (/^text(=auto)? eol=crlf$/.test(attr) || (auto && /^(text(=auto)?)?$/.test(attr))) {
      paths.add(row.slice(tab + 1));
    }
  }
  if (paths.size) {
    // --eol omits other transforms. Even "unset" can mean a driver literally named unset.
    const attrs = g(['check-attr', '-z', '--stdin', '--all'], [...paths].join('\0') + '\0').split('\0');
    for (let i = 0; i < attrs.length - 1; i += 3) {
      if (['filter', 'ident', 'working-tree-encoding'].includes(attrs[i + 1])) paths.delete(attrs[i]);
    }
  }
  return paths;
}

// Reconstruct from HEAD, never normalize the disk file or decode its bytes as text.
function matchesCrlf(abs, blob, deadline) {
  if (blob.includes(0) || blob.includes(13) || !blob.includes(10)) return false;
  const checkout = Buffer.allocUnsafe(blob.length * 2);
  let n = 0;
  for (const byte of blob) {
    if (byte === 10) checkout[n++] = 13;
    checkout[n++] = byte;
  }
  return fileEquals(abs, checkout.subarray(0, n), deadline);
}

// Proof that deleting the worktree loses nothing. Returns { reason } when not proven,
// else the latest file change, total bytes and count of proven CRLF checkouts. Throws OutOfTime.
/** @returns {{ reason: string, newest?: undefined, size?: undefined } | { reason?: undefined, newest: number, size: number, crlfCount: number }} */
function proveDisposable(r, deadline) {
  const g = (args, input) => git(r.wt, args, deadline, input);
  const line = (x) => x.replace(/\r?\n$/, '');
  // Registration: listed by the main repo, and its admin folder sits in <common>/worktrees.
  const listed = git(r.main, ['worktree', 'list', '--porcelain', '-z'], deadline).split('\0')
    .filter((l) => l.startsWith('worktree ')).some((l) => samePath(l.slice('worktree '.length), r.wt));
  if (!listed) return { reason: '主仓库里没有这个工作树的登记' };
  // The admin folder as the worktree's .git pointer names it (Git deletes this path), checked
  // for links before anything resolves it.
  let pointer;
  try { pointer = /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(path.join(r.wt, '.git'), 'utf8'))?.[1]; } catch { /* below */ }
  if (!pointer) return { reason: '工作树的 .git 指针读不了' };
  pointer = path.resolve(r.wt, pointer);
  for (const d of [r.wt, path.dirname(r.wt), pointer, path.dirname(pointer)]) {
    let st;
    try { st = fs.lstatSync(d); } catch (e) { return { reason: `${d} 读不了（${e.code || '出错'}）` }; }
    if (st.isSymbolicLink() || !st.isDirectory()) return { reason: `${d} 是链接或不是普通文件夹` };
  }
  const gitdir = line(g(['rev-parse', '--absolute-git-dir']));
  if (!samePath(gitdir, pointer)) return { reason: 'Git 登记对不上' };
  const common = path.resolve(r.wt, line(g(['rev-parse', '--git-common-dir'])));
  const mainGit = line(git(r.main, ['rev-parse', '--absolute-git-dir'], deadline));
  if (!samePath(common, mainGit) || !inside(gitdir, path.join(common, 'worktrees')) || samePath(gitdir, path.join(common, 'worktrees'))) {
    return { reason: 'Git 登记对不上' };
  }
  const admin = walkTree(gitdir, deadline, false);
  if (admin.problem) return { reason: `Git 登记文件夹里：${problemText(admin.problem)}` };
  const adminNames = fs.readdirSync(gitdir);
  if (adminNames.includes('locked')) return { reason: '被锁住了（git worktree lock）' };
  const busy = adminNames.find((n) => /MERGE|REBASE|CHERRY|REVERT|BISECT|AUTOSTASH|sequencer|rebase-/i.test(n));
  if (busy) return { reason: `有没做完的 Git 操作（${busy}）` };
  // Only files Git or Codex keep for the worktree itself; anything else may be the only copy.
  const extra = admin.files.find((f) => !ADMIN_FILES.has(f.rel));
  if (extra) return { reason: `Git 登记文件夹里有不认识的文件（${extra.rel}），可能是只在这里的一份` };
  // Every commit HEAD's reflog mentions, old and new side, is HEAD (the reflog dies with
  // the worktree). Refs of its own (refs/worktree, refs/bisect...) live in the admin folder
  // and are caught by the check above.
  const head = g(['rev-parse', '--verify', '-q', 'HEAD^{commit}']).trim();
  let log;
  try { log = fs.readFileSync(path.join(gitdir, 'logs', 'HEAD'), 'utf8'); } catch { return { reason: '找不到 HEAD 的操作记录文件' }; }
  const seen = log.split('\n').filter(Boolean).flatMap((l) => l.split(' ').slice(0, 2)).filter((h) => !/^0+$/.test(h));
  if (!head || !seen.length || seen.some((h) => h !== head)) return { reason: '这个工作树里换过提交（HEAD 的记录里有别的提交）' };
  // Commits FETCH_HEAD or ORIG_HEAD name go with the admin folder too: each must be reachable
  // from a branch, remote branch or tag (branches stay when a worktree is deleted).
  const named = [];
  for (const n of ['FETCH_HEAD', 'ORIG_HEAD']) {
    let text = '';
    try { text = fs.readFileSync(path.join(gitdir, n), 'utf8'); } catch { continue; }
    for (const l of text.split('\n')) { const m = /^([0-9a-f]{40,64})(\s|$)/.exec(l); if (m) named.push(m[1]); }
  }
  if (named.length) {
    const refs = g(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
      .split('\n').map((x) => x.replace(/\r$/, '')).filter(Boolean);
    const only = g(['rev-list', '--count', '--stdin'], [...named, ...refs.map((x) => `^${x}`)].join('\n') + '\n');
    if (parseInt(only.trim(), 10)) return { reason: 'FETCH_HEAD 或 ORIG_HEAD 记着分支和标签都到不了的提交' };
  }
  try { g(['diff', '--cached', '--quiet', '--ignore-submodules=none']); } catch (e) {
    if (e instanceof OutOfTime) throw e;
    return { reason: e && e.status === 1 ? '有暂存了还没提交的改动' : `暂存区没查成：${errText(e)}` };
  }
  // Every file: identical in the main checkout, or reproducible from HEAD at that path.
  const tree = new Map();
  for (const ent of g(['ls-tree', '-r', '-z', '--full-tree', 'HEAD']).split('\0')) {
    const tab = ent.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , oid] = ent.slice(0, tab).split(' ');
    tree.set(ent.slice(tab + 1), { mode, oid });
  }
  const walk = walkTree(r.wt, deadline, true);
  if (walk.problem) return { reason: problemText(walk.problem) };
  for (const d of [r.wt, gitdir]) {
    const mount = mountInside(real(d) || d);
    if (mount === null) return { reason: '读不了挂载表（/proc/self/mountinfo），判断不了里面有没有挂载' };
    if (mount) return { reason: `里面有挂载点（${mount}），直接删会连带删掉挂载那头的文件` };
  }
  // A main-checkout copy must be none of the files about to be deleted (by identity, which
  // also covers junctions, links, hard links and mounts that lead back into them).
  /** @type {{ rel: string, abs: string, id: string, oid: string }[]} */
  const toHash = [];
  const ids = new Set([...walk.files, ...admin.files].map((f) => f.id));
  for (const f of walk.files) {
    if (isRecovered(f.abs, r.main, f.rel, [], deadline, ids)) continue;
    const t = tree.get(f.rel);
    if (t && (t.mode === '100644' || t.mode === '100755')) { toHash.push({ ...f, oid: t.oid }); continue; }
    return { reason: `${f.rel} 只在这个工作树里，主目录和提交里都没有一样的` };
  }
  let crlfCount = 0;
  if (toHash.length) {
    // Always read raw blobs by object id. No filters, ident expansion or lazy fetch.
    let crlfPaths;
    const out = gitRaw(r.wt, ['cat-file', '--batch'], deadline, toHash.map((f) => f.oid).join('\n') + '\n');
    let pos = 0;
    for (const f of toHash) {
      const nl = out.indexOf(0x0a, pos);
      const head = nl < 0 ? '' : out.subarray(pos, nl).toString('latin1');
      const m = /^[0-9a-f]+ blob (\d+)$/.exec(head);
      if (!m) return { reason: `${f.rel} 在提交里的内容 Git 读不出来（${head || '没有输出'}）` };
      const size = Number(m[1]), blob = out.subarray(nl + 1, nl + 1 + size);
      pos = nl + 1 + size + 1;
      if (blob.length !== size) return { reason: `${f.rel} 在提交里的内容不完整` };
      if (fileEquals(f.abs, blob, deadline)) continue;
      crlfPaths ??= crlfCheckouts(g);
      if (!crlfPaths.has(f.rel) || !matchesCrlf(f.abs, blob, deadline)) {
        return { reason: `${f.rel} 和提交里的版本不一样，主目录也没有一样的` };
      }
      crlfCount++;
    }
  }
  if (WIN) {
    for (const d of [r.wt, gitdir]) {
      const ads = alternateStreams(d, deadline);
      if (ads.found) return { reason: `有附加数据流（${ads.found}）` };
      if (ads.failed) return { reason: `附加数据流没查成：${ads.failed}` };
    }
  }
  return { newest: walk.newest, size: walk.size, crlfCount };
}

// NTFS alternate data streams other than the download mark, on files and on folders
// (Windows only; `dir /r` lists both, PowerShell 5.1 misses folders). Returns { found } with
// the first one, { failed } when listing failed, or {} when there are none.
/** @returns {{ found?: string, failed?: string }} */
function alternateStreams(dir, deadline) {
  const left = deadline - Date.now();
  if (left <= 50) throw new OutOfTime();
  // cmd.exe cannot run in a UNC folder (it falls back to the Windows folder).
  if (dir.startsWith('\\\\')) return { failed: '在网络路径上，cmd 查不了' };
  const r = spawnSync('cmd.exe', ['/d', '/u', '/c', 'dir /r /s /a'], {
    cwd: dir, encoding: 'utf16le', timeout: left, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error && /** @type {NodeJS.ErrnoException} */ (r.error).code === 'ETIMEDOUT') throw new OutOfTime();
  if (r.error || r.status !== 0) return { failed: errText(r.error || r.stderr) };
  // The listing names the folder it ran in; anything else means dir looked somewhere else.
  if (!r.stdout.toLowerCase().includes(path.resolve(dir).toLowerCase())) return { failed: 'dir 没有在要查的文件夹里运行' };
  for (const l of r.stdout.split(/\r?\n/)) {
    const m = /^\s*\S+\s+(.*):([^:]*):\$DATA\s*$/.exec(l);
    if (m && m[2] !== 'Zone.Identifier') return { found: `${m[1]}:${m[2]}` };
  }
  return {};
}

function folderSize(dir, deadline) {
  let size = 0;
  const stack = [dir];
  while (stack.length) {
    if (Date.now() > deadline) return null;
    const d = /** @type {string} */ (stack.pop());
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { size += fs.statSync(p).size; } catch { /* skip */ } }
    }
  }
  return size;
}

/** Fills r.verdict for --verify: { ok, why }. Deletes nothing. */
function verifyOne(r, scanActivity, deadline) {
  r.size = folderSize(r.wt, deadline);
  if (r.error || r.pending.length || r.commits || r.unfinished.length || !r.main) return; // listed as is
  const a = scanActivity();
  if (!a) { r.verdict = { ok: false, why: 'Codex 的会话记录找不到或读不全，判断不了它是不是还在用' }; return; }
  if (a.has(r.wt)) { r.verdict = { ok: false, why: `Codex 最近 ${IDLE_MS / 3600000} 小时还在用它` }; return; }
  try {
    const proof = proveDisposable(r, deadline);
    if (proof.reason !== undefined) { r.verdict = { ok: false, why: proof.reason }; return; }
    if (Date.now() - proof.newest < IDLE_MS) { r.verdict = { ok: false, why: `里面有 ${IDLE_MS / 3600000} 小时内改过的文件` }; return; }
    const files = proof.crlfCount
      ? `每个文件都能从主目录或提交还原，其中 ${proof.crlfCount} 个文件按 Git 设置从 LF 换成了 CRLF`
      : '每个文件在主目录或提交里都有一样的一份';
    r.verdict = { ok: true, why: files + '，Codex 最近没碰过它' };
  } catch (e) {
    r.verdict = { ok: false, why: e instanceof OutOfTime ? '时间到了，没核完' : `核对出错：${errText(e)}` };
  }
}

function where(r) {
  const branch = r.branch ? `分支 ${r.branch}` : r.branch === null ? '分离 HEAD' : '分支不明';
  return `${path.basename(r.wt)}（${r.wt}，${branch}）`;
}

function buildMessages(reports, orphans, skipped) {
  const user = ['⚠ Codex 桌面版在 C 盘工作树里留了还没收回项目的文件（项目里看不到，Claude App 也打不开）：'];
  const ctx = ['开会话检查 ~/.claude/hooks/codex-worktree-check.js 的结果：Codex 桌面版在 ~/.codex/worktrees（C 盘）的工作树里有下面这些情况。'
    + '用户界面不一定显示这条提示，第一条回复里用一句话告诉用户。'
    + '用户要收回时：按相同的相对路径复制进主目录，先看内容；主目录同一路径已有不同内容的不覆盖，列给用户定；复制后不提交，提交照项目规则先验收。'
    + '只在工作树分支上的提交，先看 git log，再按项目规则合并。收回以后不用马上删工作树：用户要清磁盘空间时，跑 node \'' + __filename + '\' --verify，按它的结论和删除步骤删。'
    + `每个工作树最多列 ${CTX_MAX} 个路径；更多的到工作树里用 git status --ignored -uall、git diff --name-only <工作树最早的 reflog 提交> HEAD 和 git diff --name-only <主目录 HEAD>...HEAD 查。`];
  for (const r of reports) {
    user.push(`· ${where(r)}`);
    ctx.push(`- 工作树 ${r.wt}；主目录 ${r.main || '（找不到）'}；${r.branch ? `分支 ${r.branch}` : r.branch === null ? '分离 HEAD' : '分支不明'}`);
    if (r.error) {
      user.push(`  打不开：${r.error}。文件可能还在这个文件夹里。`);
      ctx.push(`  git 打不开：${r.error}`);
    }
    if (r.pending.length) {
      const shown = r.pending.slice(0, SHOW).join('、');
      const more = r.pending.length > SHOW ? ` 等 ${r.pending.length} 个` : '';
      user.push(`  ${r.pending.length} 个文件还没收回：${shown}${more}`);
      ctx.push(`  还没收回（${r.pending.length} 个）：`);
      for (const p of r.pending.slice(0, CTX_MAX)) ctx.push(`    ${p}`);
      if (r.pending.length > CTX_MAX) ctx.push(`    ……其余 ${r.pending.length - CTX_MAX} 个没列`);
    }
    if (r.commits) {
      user.push(`  ${r.commits} 个提交只在这个分支上，还没合进项目`);
      ctx.push(`  只在这个工作树 HEAD 上的提交：${r.commits} 个`);
    }
    if (r.unfinished.length) {
      user.push(`  没查完：${r.unfinished.join('；')}`);
      ctx.push(`  没查完：${r.unfinished.join('；')}`);
    }
    if (r.recovered) {
      user.push(`  另有 ${r.recovered} 个已收回项目、内容一致`);
      ctx.push(`  已收回、内容一致：${r.recovered} 个`);
    }
  }
  for (const o of orphans) {
    if (o.why) {
      user.push(`· ${o.dir}：读不了（${o.why}），没法确认里面有没有没收回的文件，请检查`);
      ctx.push(`- ${o.dir}：列不出内容（${o.why}），没核对`);
    } else {
      user.push(`· ${o.dir}：没有 Git 指针（.git），没法确认里面的文件有没有收回，请检查`);
      ctx.push(`- ${o.dir}：工作树位置上的文件夹没有 .git，里面有文件，没核对`);
    }
  }
  if (skipped.length) {
    user.push(`· 时间到了，这些工作树没来得及查：${skipped.join('、')}`);
    ctx.push(`- 超出时限没查的工作树：${skipped.join('、')}`);
  }
  user.push('跟 Claude 说「把 C 盘 Codex 工作树里的文件收回项目」就行。');
  return { user: user.join('\n'), ctx: ctx.join('\n') };
}

// Shell-safe single-quoted path for the printed commands (bash and PowerShell take it
// literally); null when the path has a quote PowerShell treats as a single quote.
function quoted(p) { return /['\u2018\u2019\u201A\u201B]/.test(p) ? null : `'${p}'`; }

function verifyText(root, reports, orphans, skipped, rootGiven) {
  const out = [`C 盘 Codex 工作树核验（${root}）：只读，没有删任何东西。`];
  if (!reports.length && !orphans.length && !skipped.length) { out.push('没有 Codex 工作树。'); return out.join('\n'); }
  out.push('删除步骤：只删结论是「可以删」的，一个一个删，命令照下面每个工作树给的原样用：',
    '  1. 先对这一个工作树单独重跑核验（「重跑」那条）。结论还是「可以删」，紧接着跑「删除」那条；结论变了就不删。',
    '  2. 删完看工作树文件夹和 git worktree list 里的登记是不是都没了。文件夹被占用时（Codex 桌面版还开着它），Git 删不掉文件夹也会先删登记：确认文件夹里没剩文件，告诉用户关掉 Codex 里那个对话以后再删空文件夹。',
    '  不删的：分支（几乎不占空间，留着还能找回提交）；<编号> 文件夹和里面 Codex 的 .codex-worktree-name 标记（不占空间，也没核验过）。');
  for (const r of reports) {
    const mb = r.size == null ? '大小没算完' : `约 ${(r.size / 1048576).toFixed(1)} MB`;
    out.push(`· ${r.wt}（${r.branch ? `分支 ${r.branch}` : r.branch === null ? '分离 HEAD' : '分支不明'}，${mb}）；主目录 ${r.main || '（找不到）'}`);
    if (r.verdict) out.push(`  ${r.verdict.ok ? '可以删' : '不能删'}：${r.verdict.why}`);
    if (r.verdict && r.verdict.ok && r.main) {
      const s = quoted(__filename), w = quoted(r.wt), m = quoted(r.main), rt = quoted(root);
      if (s && w && m && rt) out.push(`  重跑：node ${s} --verify ${w}${rootGiven ? ` --root ${rt}` : ''}`, `  删除：git -C ${m} worktree remove --force ${w}`);
      else out.push('  路径里有引号，不给命令，交给用户删');
    }
    if (r.error) out.push(`  不能删：Git 打不开（${r.error}），文件可能还在里面`);
    if (r.pending.length) out.push(`  先收回：${r.pending.length} 个文件还没收回：${r.pending.slice(0, CTX_MAX).join('、')}${r.pending.length > CTX_MAX ? ' 等' : ''}`);
    if (r.commits) out.push(`  先处理：${r.commits} 个提交只在这个分支上`);
    if (r.unfinished.length) out.push(`  没查完：${r.unfinished.join('；')}`);
  }
  for (const o of orphans) out.push(`· ${o.dir}：${o.why ? `读不了（${o.why}）` : '没有 Git 指针（.git），里面还有文件'}，不能删，请用户看`);
  if (skipped.length) out.push(`· 时间到了没查完的：${skipped.join('、')}`);
  return out.join('\n');
}

function parseArgs(argv) {
  const i = argv.indexOf('--verify');
  const next = i >= 0 ? argv[i + 1] : undefined;
  return {
    verify: i >= 0,
    target: next && !next.startsWith('--') ? path.resolve(next) : null, // --verify <worktree>: just that one
    root: rootFromArgs(argv),
    rootGiven: argv.includes('--root'),
    worker: argv.includes('--worker'),
  };
}

// The scan runs in a child process, one JSON line per result, because a file system call can
// block (a dead network share) where no deadline check runs. The parent owns the deadline:
// it stops the child when the budget runs out and reports what it has. The child stops
// starting new work GRACE before that.
const GRACE = 2000;

function worker(opts, deadline) {
  // Synchronous: a line is in the pipe before the next worktree is touched (which may hang).
  const emit = (o) => { const b = Buffer.from(JSON.stringify(o) + '\n'); for (let k = 0; k < b.length;) k += fs.writeSync(1, b, k); };
  if (!fs.existsSync(opts.root)) { emit({ kind: 'found', missing: true, worktrees: [], orphans: [] }); return; }
  // Listing needs no Git, so it goes out first: if Git then hangs, the parent can still name what was not checked.
  let { worktrees, orphans } = findWorktrees(opts.root);
  if (opts.target) { worktrees = worktrees.filter((w) => samePath(w, /** @type {string} */ (opts.target))); orphans = []; }
  emit({ kind: 'found', worktrees, orphans });
  const old = gitTooOld(Date.now() + GIT_TIMEOUT); // own limit: the parent still ends the run on time
  if (old) { emit({ kind: 'found', gitTooOld: old, worktrees, orphans }); return; } // the parent keeps the last 'found'
  const sessionsDir = path.join(path.dirname(opts.root), 'sessions');
  const scanActivity = () => recentCodexActivity(sessionsDir, deadline);
  for (const wt of worktrees) {
    if (Date.now() > deadline - 50) break; // the parent lists the rest as not checked
    let r;
    try {
      r = inspect(wt, deadline);
      if (opts.verify) verifyOne(r, scanActivity, deadline);
    } catch (e) {
      r = newReport(wt);
      r.error = `检查出错：${errText(e)}`;
    }
    emit({ kind: 'report', r });
  }
}

function render(opts, found, reports, killed, err) {
  if (!found) {
    const why = killed ? '时间到了，连工作树都没列出来' : `出错了：${errText(err || '没有输出')}`;
    return opts.verify ? `C 盘 Codex 工作树核验没做成：${why}。\n` : JSON.stringify({ systemMessage: `C 盘 Codex 工作树检查没做成：${why}。` });
  }
  if (found.missing) return opts.verify ? `没有 Codex 工作树（${opts.root} 不存在）。\n` : '';
  if (found.gitTooOld) {
    const why = `Git 版本太旧（${found.gitTooOld}），要 2.45 以上：旧版可能让检查从远端补对象、写进仓库，所以这次没查。升级 Git 后再用`;
    return opts.verify ? `C 盘 Codex 工作树核验没做：${why}。\n` : JSON.stringify({ systemMessage: `C 盘 Codex 工作树检查没做：${why}。` });
  }
  const got = new Set(reports.map((r) => norm(r.wt)));
  const skipped = found.worktrees.filter((w) => !got.has(norm(w)));
  if (opts.verify) {
    if (opts.target && !found.worktrees.length) return `没找到这个工作树：${opts.target}（只认 ${opts.root} 下面的）。\n`;
    return verifyText(opts.root, reports, found.orphans, skipped, opts.rootGiven) + '\n';
  }
  const shown = reports.filter((r) => r.error || r.pending.length || r.commits || r.unfinished.length);
  if (!shown.length && !found.orphans.length && !skipped.length) return '';
  const { user, ctx } = buildMessages(shown, found.orphans, skipped);
  return JSON.stringify({ systemMessage: user, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } });
}

function parent(opts) {
  // The budget is the whole run: the worker stops starting new work GRACE before it ends,
  // and the parent reports at the end. The hook's is capped below Claude's 30 s timeout.
  const budget = Number(process.env.CODEX_WT_CHECK_BUDGET_MS) || (opts.verify ? VERIFY_BUDGET : HOOK_BUDGET);
  const end = Date.now() + (opts.verify ? budget : Math.min(budget, HOOK_MAX));
  const deadline = end - GRACE;
  const child = spawn(process.execPath, [__filename, '--worker', ...process.argv.slice(2)], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, CODEX_WT_CHECK_DEADLINE: String(deadline) },
  });
  let buf = '', err = '', found = null, done = false;
  const reports = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    for (let k = buf.indexOf('\n'); k >= 0; k = buf.indexOf('\n')) {
      const l = buf.slice(0, k);
      buf = buf.slice(k + 1);
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (o.kind === 'found') found = o;
      else if (o.kind === 'report') reports.push(o.r);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
  const finish = (killed) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (killed) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    const out = render(opts, found, reports, killed, err.trim());
    if (out) process.stdout.write(out, () => process.exit(0));
    else process.exit(0);
  };
  const timer = setTimeout(() => finish(true), Math.max(0, end - Date.now()));
  child.on('error', (e) => { err = err || String(e.message); finish(false); });
  child.on('close', () => finish(false));
}

const OPTS = parseArgs(process.argv.slice(2));
if (OPTS.worker) {
  try {
    worker(OPTS, Number(process.env.CODEX_WT_CHECK_DEADLINE) || Date.now() + HOOK_BUDGET);
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
  }
  process.exitCode = 0;
} else {
  try {
    parent(OPTS);
  } catch (e) {
    process.stdout.write(JSON.stringify({ systemMessage: `C 盘 Codex 工作树检查出错：${String((e && e.message) || e).slice(0, 200)}` }));
    process.exitCode = 0;
  }
}
