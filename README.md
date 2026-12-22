# codex-worktree-check

给同时用 [Claude Code](https://claude.com/claude-code) 和 [Codex 桌面版](https://openai.com/codex/) 的人：找出 Codex「工作树」模式留在项目外面的文件，提醒你收回；清磁盘时核验哪些工作树删了不会丢东西。

*English summary at the end.*

## 解决什么问题

Codex 桌面版的对话选「工作树」模式时，会把项目另外签出一份到 `~/.codex/worktrees/<编号>/<仓库名>/`，放在一条新分支上。Codex 在这个对话里写的文件，全部落在那个文件夹里：

- 项目文件夹里看不到；
- 编辑器和 Claude 的 App 都是按项目文件夹打开文件的，所以也打不开；
- Codex 用完以后不清理，工作树会一直留在磁盘上，每个都是项目的一整份副本。在 Windows 上，这个位置就是 C 盘。

## 两种用法

一个脚本，两种用法，都只读，什么都不删。

**1. 开会话提醒（钩子，默认）**

每次开 Claude Code 会话时扫一遍这些工作树：

| 情况 | 它怎么做 |
|---|---|
| 有文件还没放回项目 | 列出来提醒你，同时告诉 Claude 怎么收回：按相同路径复制回主目录，内容不同的不覆盖 |
| 有只在工作树分支上的提交 | 报出提交数 |
| 工作树打不开、`.git` 指针丢了、文件夹读不了 | 报出来，请你检查 |
| 文件都已经收回，或者根本没有工作树 | 不出声 |

收回以后不用马上删工作树，等清磁盘的时候再说。

**2. 清磁盘时核验（`--verify`）**

```sh
node ~/.claude/hooks/codex-worktree-check.js --verify
```

逐个工作树给出结论、原因和大小：「可以删」「不能删」「先收回」「先处理」「没查完」，后面附删除步骤。结论是「可以删」的，还会给出两条照抄就能用的命令（路径已经用单引号括好；路径里本身有单引号或弯引号的，不给命令）：

- 「重跑」：`--verify '<这个工作树>'`，只核这一个；
- 「删除」：`git -C '<主目录>' worktree remove --force '<这个工作树>'`。

删除由你或 Claude 一个一个做：先跑「重跑」，结论还是「可以删」，紧接着跑「删除」，再看文件夹和 Git 的登记是不是都没了。不删的：工作树的分支（几乎不占空间，留着还能找回提交），以及 Codex 的编号文件夹和里面的空标记（不占空间，也不在核验范围里）。

想让 Claude 在你说「清一下磁盘」时自己想起来，可以在 `~/.claude/CLAUDE.md` 里写一句：清磁盘空间时，先跑上面这条命令，只删结论是「可以删」的工作树，照它给的步骤删，其余的列给我看。

## 「可以删」要证明什么

要逐个证明工作树里的**每一个文件**都能从主目录或 Git 提交中原样还原。只要有一个证明不了，结论就是「不能删」，并写出是哪个文件。

- 主目录同一路径下有字节完全相同的文件。这份文件必须是真文件，不在工作树里，也不在工作树的 Git 登记文件夹里（不能是链接过去的）；
- 用 `git cat-file --batch` 读出当前提交中同一路径的原文，和磁盘文件逐字节比较。原文读不出来就不认。原文与磁盘文件不同时，只允许下述可验证的换行转换。

**Git 自动换行**。仅当 Git 识别出提交为 LF、磁盘为 CRLF，且 `core.autocrlf=true` 或文件的 `eol=crlf` 规则要求这样检出时，检查器才尝试在提交原文的每个 LF 前加一个 CR。还原结果必须和磁盘文件逐字节一致，报告会列明这样核对的文件数。混合换行、二进制文件、原文含空字节或回车的文件都不走这条规则。Git 报告过滤器、`ident` 或编码属性时，也只认原始字节相同，因为属性值 `unset` 和明确关闭属性在查询结果中无法区分。主目录的比对仍要求原始字节完全一致。

这个提交还必须能从工作树以外的分支、远端分支或标签到达，并且工作树的 HEAD 操作记录里只出现过这一个提交；登记文件夹里的 `FETCH_HEAD`、`ORIG_HEAD` 记着的提交，也都要能从分支、远端分支或标签到达。

主目录那份必须是另一个文件：按文件身份（设备号加文件编号）比，它不能是工作树或 Git 登记文件夹里任何一个文件的链接、联接、硬链接或挂载。

下面这些情况一律「不能删」：

- 工作树里或它的 Git 登记文件夹里有链接、目录联接、挂载点（Linux），或者认不出类型的条目；工作树、登记文件夹或它们的上一级本身是链接；
- 登记文件夹里有 Git 和 Codex 自己的文件（`HEAD`、`ORIG_HEAD`、`FETCH_HEAD`、`commondir`、`gitdir`、`index`、`logs/HEAD`、`config.worktree`、`codex-thread.json`）以外的东西；
- 有嵌套的仓库或子模块；
- 有读不了的文件夹，或文件名里有读回来会变样的字符；
- 有暂存了还没提交的改动（子模块也算）；
- 有没做完的合并、变基、挑拣、回退、二分查找；
- 工作树被锁住，或者有它自己独有的引用（`refs/worktree` 等，存在登记文件夹里）；
- 主仓库的登记和工作树对不上；
- Windows 上工作树或登记文件夹里的文件、文件夹带附加数据流（下载标记 `Zone.Identifier` 除外，用 `dir /r` 查）；在网络路径（`\\server\share`）上查不了，也不认；
- 最近两小时里，Codex 的会话记录提到过它，或者它里面有文件改过；
- Codex 的会话记录找不到或读不全；
- 时间不够，没核完。

**为什么连链接都不放过**：在 Windows 上实测（Git 2.45.2.windows.1），工作树里只要有一个指向别处的目录联接，`git worktree remove --force` 就会顺着联接，把联接那头文件夹里的文件删掉。手动删 Codex 工作树之前，也请先查一下有没有联接。

## 安装

需要 Node.js 22 以上和 Git 2.45 以上（旧版 Git 没法禁止部分克隆去远端补对象，检查会直接说明不查）。

1. 把 `src/codex-worktree-check.js` 复制到 `~/.claude/hooks/`。
2. 在 `~/.claude/settings.json` 的 `hooks.SessionStart` 数组里**追加**下面这一项，不要覆盖已有的钩子：

```json
{
  "hooks": [
    { "type": "command", "command": "node \"$HOME/.claude/hooks/codex-worktree-check.js\"", "timeout": 30 }
  ]
}
```

Windows 上把路径写成带引号的完整路径：`"command": "node \"C:/Users/<你>/.claude/hooks/codex-worktree-check.js\""`。

3. 新开一个 Claude Code 会话，就会生效。

可选的环境变量：

- `CODEX_HOME`：Codex 的数据目录，默认 `~/.codex`；
- `CODEX_WT_CHECK_BUDGET_MS`：整次运行的总时限，默认钩子 20000 毫秒、`--verify` 120000 毫秒。钩子模式最多按 25000 毫秒算，设得再大也会在钩子的 30 秒超时之前报出来。

## 它保证的事

- 不会挡住会话：退出码永远是 0。扫描在子进程里跑，时限由父进程掌握：子进程在总时限前 2 秒停止开始新的检查，总时限一到，父进程不再等它（比如卡在一个连不上的网络盘上），先报已经查到的，再写明哪些没查完。
- 只读：不写仓库。Git 不拿可选锁，不运行仓库配置的 fsmonitor 和过滤器命令（`git status` 时把所有过滤器关掉，也不进子模块里查），部分克隆缺对象时也不去远端补（`GIT_NO_LAZY_FETCH=1`，缺了就写明没查完）。
- 提示是中文的。钩子显示给你看的放在 `systemMessage`，写给 Claude 的下一步放在 `additionalContext`。

## 已知限制

- 核验本身要花时间，「重跑」和「删除」之间也还有几秒。Codex 桌面版没有能共用的锁，这段时间里它新写的文件不在核验范围里。所以只删 Codex 两小时没碰过、里面也没有两小时内改过的文件的工作树。
- Linux 上子进程如果卡在不可中断的读写里（比如硬挂载的 NFS），父进程照样按时报告，但子进程要等那次读写返回才会退出。
- 主目录里的符号链接用例只在能建符号链接的系统上跑（Windows 需要开发者模式或管理员权限）。

## 开发

```sh
npm ci
npm run typecheck
npm test
```

测试会在 `tests/fixtures/` 下建真实的 Git 仓库和工作树，每次运行前后都核对整个测试目录没被改动。目录联接、权限和附加数据流的用例只在 Windows 上跑；挂载点（要免密 `sudo`）、特殊文件名和子进程卡住的用例只在 Linux 上跑。

## English summary

For people who use both Claude Code and the Codex desktop app. In "worktree" mode, Codex checks the project out under `~/.codex/worktrees/<id>/<repo>`, so anything it writes there stays outside your project (on Windows, on the C drive). The script has two read-only modes:

- **SessionStart hook (default)**: lists files not yet copied back to the main checkout, branch-only commits, and broken or orphaned worktrees. Silent when there is nothing to recover.
- **`--verify [<worktree>]`**: for disk cleanup. Per worktree, says whether deleting it would lose anything, why, and its size; for deletable ones it prints ready-to-run commands to re-check that one worktree and to delete it. It never deletes. "Can delete" requires proof that every file exists elsewhere: byte-identical in the main checkout as a different file (by device and inode, so not a link, hard link or mount of anything about to be deleted), or byte-identical to the blob Git reads back for that path in HEAD (`cat-file --batch`) either as stored or with only a verified Git LF-to-CRLF checkout conversion, where HEAD is reachable from outside the worktree and is the only commit in the worktree's HEAD reflog, and any commit in its FETCH_HEAD or ORIG_HEAD is reachable from a branch or tag. Links or mount points anywhere in the worktree or its admin folder, unknown files in the admin folder, nested repos, staged changes, unfinished merges or rebases, locks, alternate data streams on files or folders, or Codex activity in the last two hours all block it.

Read-only throughout: Git runs without optional locks, fsmonitor, filter commands (submodules not entered) or lazy fetching (needs Git 2.45+), and the scan runs in a child process so the hook reports on time even if a file system call hangs.

Note: on Windows, `git worktree remove --force` follows directory junctions inside the worktree and deletes their targets' contents (tested with Git 2.45.2.windows.1). Messages are in Chinese.

## 许可证

MIT
