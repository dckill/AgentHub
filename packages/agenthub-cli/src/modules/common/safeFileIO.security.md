# 文件 RPC 安全保证与支持边界（S2，2026-09-05）

权威发现引用：[项目全面审查 F08/F09/F10](../../../../../docs/audits/2026-09-05-comprehensive-security-architecture-review.md)。本实现保护 `readFile/writeFile/deleteFile/createDirectory/listDirectory/getDirectoryTree`。它不是 OS 沙箱；`bash/exec/ripgrep/difftastic` 的命令参数和执行能力不在此句柄边界内。

## 平台与文件系统

| 环境 | 路径保护 | 写入协调 |
|---|---|---|
| Linux，挂载 `/proc`，支持目录 flock 和同目录 hardlink/rename/fsync 的本地文件系统 | 每个父目录逐级 `O_DIRECTORY | O_NOFOLLOW` 打开，操作使用 `/proc/self/fd/<parent>/<leaf>`；regular read 末级也拒绝 symlink | 父目录 fd 继承给 `flock -x -w 10 3`，锁归属于共享 open file description；子 flock 退出后父 fd 仍持锁，关闭 fd/进程退出释放。hash→临时文件→发布全部处于同一锁内，跨 runner 协作有效 |
| macOS / Windows | 保留文件功能，逐组件 lstat 拒绝 symlink，realpath 校验父路径；普通文件通过同一 handle 检查和读取 | 进程内同路径串行、原子发布；不宣称跨 runner 的完整 CAS |
| 缺 `/proc`、缺 `flock`、文件系统不支持相应原语 | Linux 对不具备的操作明确失败，不静默以弱保证报告成功 | 需平台验收；不声称通过本机 Linux 测试证明其他文件系统 |

Linux 父目录被 rename 后，已打开 fd 仍指向原授权目录。替换同名 symlink 不会将读写重定向到新的外部目标。原目录随后被同 UID 程序移出授权根、hardlink、挂载变化、直接修改文件或改变进程环境不属于严格隔离保证。同 UID 攻击者仍有 OS 权限，文件 RPC 不能替代进程沙箱。

macOS/Windows 的 fallback 只覆盖静态路径边界，不保证恶意本地程序在检查与操作之间并发更换父目录。Linux `flock` 是协作锁，外部 IDE、shell 和不遵守锁的程序仍可能在 hash 验证后改写目标；**rename 只保证发布原子性，不等于对所有外部写入者提供 CAS**。使用相同 hash 写回相同内容也不构成独立修订号。

Session restricted 文件入口不跟随 symlink；列表把其显示为 `other`，tree 省略 symlink 和特殊文件，避免对外部目标做 stat/递归。Machine unrestricted 仍可读取本机用户可读路径和目标普通文件；更新 symlink 解析实际目标后原子替换目标，删除 symlink 仅移除链接本身，列表保留目标分类，tree 不递归 symlink。同样执行资源上限与特殊文件拒绝。

## 字节、并发与失败语义

- 每次读取/写入及已有文件 hash 最多 2 MiB。Wire 拒绝过大 maxSize/length、非安全整数 offset、非法 hash 和过大的编码文本；目标端再次验证范围、编码和实际字节数。
- 读取使用单一 regular file handle，`O_NONBLOCK` 避免 FIFO open 等待写者；单次分配不超过 2 MiB，短读循环只返回真实 bytesRead。文件增长不绕过预算；内容与最后 stat 不是外部并发修改下的快照。
- 全进程最多 4 个在途文件操作，32 个等待项，队列满立即失败。该限制不声称能取消卡在内核或网络文件系统中的 I/O。
- list 用 opendir 流式读取，最多 10,000 项；tree 总节点最多 10,000、最大深度 32。达到限额明确失败，不伪装为完整空目录。
- 新文件先写 0600 随机排他临时文件，fsync 后 hardlink 排他发布，已有目标永不被 create 覆盖。更新先 bounded hash，再同目录临时文件 + fsync + rename；已有普通权限位保留，不保留 suid/sgid。
- Linux 完成发布后 fsync 父目录。Windows/macOS 不宣称相同目录掉电持久性。rename/link 已成功但后续 fsync 失败时可能返回失败且文件已发布，属于结果不确定，调用端应重新读取确认。
- 正常异常路径关闭文件与目录句柄、清理临时文件。进程在临时文件创建后崩溃可能留下 `.agenthub-*.tmp`，不影响旧目标完整性；不自动删除未知文件，不将其误报为已具备持久清理任务。

## 本地验证

新增真实文件系统测试覆盖：父级/末级 symlink、读写父目录替换、路径/字节范围、FIFO、稀疏文件、short read、读取期间增长、队列满、同进程同 hash CAS、独立 Node/tsx 进程同 hash CAS、并发 create、base64/大小边界、hash 失败与注入写失败保旧、临时文件清理与新文件权限、10,001 项宽目录预算。另通过平台分支模拟确认 fallback 的读写/list/tree 基本功能；此测试不替代真实 macOS/Windows 验收。

执行时只构建 Wire，没有构建 CLI dist 或变更本机 daemon。阶段完整 CLI unit、Wire 全量、定向测试和类型检查的确切结果由整改台账记录。
