# codex-worktree-check 项目规则

Claude、Codex、Gemini 共用这一份，Claude 通过 `CLAUDE.md` 引入。

## 这是什么

一个脚本两种用法：Claude Code 的开会话钩子，扫 Codex 桌面版放在 `~/.codex/worktrees/` 的工作树，报出还没收回项目的文件；`--verify` 在清磁盘时逐个核验工作树删了会不会丢东西。两种都只读，什么都不删。用法和行为见 `README.md`。

## 目录

| 位置 | 放什么 |
|---|---|
| `src/codex-worktree-check.js` | 脚本本体，单文件、没有依赖，用户直接复制到 `~/.claude/hooks/` |
| `tests/codex-worktree-check.test.js` | 用 `node:test` 写的测试，在 `tests/fixtures/` 下建真实仓库（不进 Git） |
| `.github/workflows/ci.yml` | 推送和合并请求时，在 Windows、Linux 上跑类型检查和测试 |
| `.githooks/commit-msg` | 提交说明钩子：Claude Code 提交时调用户层装好的提交关口，改了代码的提交说明里要有 Red／Green 或 No-Test。每个克隆设一次 `git config core.hooksPath .githooks`；测试在 `tests/commit-msg-hook.test.js` |

## 规则

- 改完先跑 `npm run typecheck` 和 `npm test`，CI 会在 Windows 和 Linux 上再跑一遍。
- 钩子绝不能挡住会话：退出码永远是 0；扫描在子进程里跑，父进程掌握时限，到点按已收到的结果输出，不等子进程。
- 「可以删」只认逐个文件的证明（`proveDisposable` 和 `verifyOne`）。新增任何「可以删」的路径，或者放宽任何一条核对，都要带测试；再把这条核对撤掉跑一遍测试，确认那条测试会失败。
- 脚本只读：不删、不写仓库（Git 不拿可选锁，不跑 fsmonitor 和过滤器命令，不补部分克隆缺的对象）。测试每次运行脚本前后都核对整个测试目录没被改动。删除由人或 Claude 照 `--verify` 给的命令做。
- 给用户看的提示写中文。钩子的放在 `systemMessage`，给 Claude 的下一步放在 `additionalContext`，要写清楚该做什么、什么要先问用户；`--verify` 直接打印给读的人。
- 仓库会公开：代码、测试、提交说明里不出现个人路径、用户名、公司或项目名。
