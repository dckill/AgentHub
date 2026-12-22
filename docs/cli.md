# CLI 架构

`packages/agenthub-cli` 发布为 `@artsum/agenthub`，提供 `agenthub` 和 `agenthub-mcp` 两个 bin。主入口是 `packages/agenthub-cli/src/index.ts`。

## 命令总览

| 命令 | 说明 |
| --- | --- |
| `agenthub` / `agenthub claude` | 默认启动 Claude Code，并接入 AgentHub 会话同步。 |
| `agenthub codex` | 启动 Codex 模式。 |
| `agenthub resume <id>` | 通过 AgentHub 会话 ID 请求远程机器恢复。 |
| `agenthub auth ...` | 登录、登出、查看认证状态。 |
| `agenthub connect ...` | 连接 Claude Code/Codex 相关凭据。 |
| `agenthub sandbox ...` | 配置实验性 OS 沙箱。 |
| `agenthub daemon ...` | 管理后台 daemon。 |
| `agenthub update ...` | 检查、安装或回滚 npm 发布的 CLI。 |
| `agenthub notify` | 向已绑定设备发送推送通知。 |
| `agenthub doctor` / `agenthub doctor clean` | 诊断环境并清理残留进程。 |

## Claude 默认路径

- `agenthub` 会把未知参数透传给 Claude。
- `--yolo` 会转为 Claude 的 `--dangerously-skip-permissions`。
- `--model <name>`、`--claude-env KEY=VALUE`、`--js-runtime node|bun` 是 AgentHub 自己处理的启动参数。
- `--settings` 被 AgentHub 内部 session hook 占用，不会透传；用户应改用 `~/.claude/settings.json` 配置 Claude。
- `--chrome` / `--no-chrome` 控制 Claude Chrome 模式，优先级高于本地 settings。

## Daemon

Daemon 位于 `packages/agenthub-cli/src/daemon`，职责是：

- 作为机器级长驻进程连接服务端。
- 维护本机可远程启动/恢复的工作目录和代理会话。
- 通过本地 control server 接收 CLI 控制命令。
- 对外注册 RPC 方法，让 App 或 `agenthub-agent` 可以 spawn、resume、stop。
- 上报 `machine-alive`、机器 metadata、daemonState 和活跃会话列表。

常用子命令包括 `start`、`stop`、`status`、`list`、`logs`、`stop-session <id>`、`install` 和 `uninstall`。`stop` 只停止 daemon，已经启动的 runner 默认继续运行；停止指定 runner 使用 `stop-session`。

平台安装实现分散在：

- macOS：`src/daemon/mac/install.ts` / `src/daemon/mac/uninstall.ts`，写入 `~/Library/LaunchAgents`。
- Linux：`src/daemon/linux/install.ts` / `src/daemon/linux/uninstall.ts`，写入 `~/.config/systemd/user`。
- Windows：`src/daemon/windows/install.ts` / `src/daemon/windows/uninstall.ts`，使用 `schtasks`。

Linux 常驻机器应优先使用 `agenthub daemon install` 生成用户级 `agenthub-daemon.service`。service 必须包含 `KillMode=process`，并使用 `Restart=on-failure`；CLI bundle 替换时 daemon 会释放 state/lock 后退出，让 systemd 拉起新版。未安装 systemd 自启动时才由 daemon 自己 spawn 新进程。

`agenthub auth login` 成功后会执行平台接入检查：安装或修复自启动入口、启动当前 CLI 版本的 daemon，并在 Linux 上尝试启用 linger。权限不足时登录仍可成功，但会打印需要人工执行的 systemd、LaunchAgent 或 Windows 计划任务命令。

`agenthub doctor` 基于 `ps-list` 识别 daemon、daemon-spawned session、用户直接启动的 session 和 doctor 进程；Linux 下 `ps-list` 可能把 Node 进程名报为 `MainThread`，识别逻辑会回退检查完整命令行。`agenthub doctor clean` 会递归清理残留 AgentHub 进程树。

## 远程 RPC

session-scoped RPC 默认限制在会话工作目录内；machine-scoped RPC 用于机器级操作，当前不做同样的工作目录限制。公共 handler 包括：

| 方法 | 说明 |
| --- | --- |
| `bash` | 在指定 cwd 执行 shell 命令，默认 30 秒超时。 |
| `readFile` | 读取文件并返回 base64；默认最多读取 2MB，超出时截断到换行边界。 |
| `writeFile` | 写入 base64 文件内容，并用 sha256 hash 做并发保护。 |
| `listDirectory` | 列出目录条目，目录优先排序。 |
| `createDirectory` | 创建目录。 |
| `getDirectoryTree` | 按 `maxDepth` 递归获取目录树，跳过符号链接。 |
| `ripgrep` | 调用仓库内 ripgrep launcher。 |
| `difftastic` | 调用仓库内 difftastic launcher。 |

machine-scoped daemon 额外注册 `spawn-agenthub-session`、`resume-agenthub-session`、`stop-session` 和 `stop-daemon`。

机器文件下载使用独立的 `file-transfer-start`、`file-transfer-chunk` 和 `file-transfer-cancel` 通道，不复用通用 `readFile` 承载大文件。详见 [文件传输](./file-transfers.md)。

## 远程恢复

`agenthub resume <session-id>` 的流程：

1. 解析 AgentHub session ID 或前缀。
2. 从服务端读取会话 metadata，找到所属 machineId。
3. 检查机器 daemon 是否在线且支持 resume RPC。
4. 发送 RPC 请求到目标机器。
5. 目标机器在对应目录中恢复上游代理会话。

如果目标机器没有 `agenthub-agent` 本地认证或 daemon 没有 RPC 能力，命令会明确报错。

## CLI 自更新

```bash
agenthub update --check
agenthub update
agenthub update --version 1.2.3
agenthub update --rollback
```

- 更新源默认为 npm registry 上的 `@artsum/agenthub` stable 版本。
- 安装指定版本时要求精确 semver，并核对 registry 返回的版本与 integrity 元数据。
- 更新通过全局 npm 安装完成，状态写入用户数据目录，可回滚到记录的前一版本。
- 仓库开发安装和 `AGENTHUB_VARIANT=dev` 默认禁止自更新，应从源码重新构建。
- `AGENTHUB_DISABLE_SELF_UPDATE=1` 可显式禁用；`AGENTHUB_CLI_REGISTRY_URL` 和 `AGENTHUB_NPM_EXECUTABLE` 供受控环境覆盖。
- systemd 托管环境更新后应由 `Restart=on-failure` 拉起新版 daemon，并重新检查 daemon/runner 状态。

## 离线与异常恢复

- 会话 socket 断线后会重连并补拉持久化消息/状态。
- 终端侧待发送消息和待补发的 `session-end` 保存在权限受限的原子 journal；服务端确认后才从 journal 删除。
- journal 损坏时会隔离为带时间戳的 `.corrupt-*` 文件，再建立空 journal，避免 CLI 因局部状态损坏无法启动。
- daemon 启动时会恢复可确认的持久化 session，并收养符合身份校验的遗留 runner；无法恢复控制权的失联会话应归档退出。

## 本地数据

默认数据目录是 `~/.agenthub`，可用 `AGENTHUB_HOME_DIR` 改写。该目录保存 CLI 凭据、机器 ID、daemon 状态和日志。`agenthub auth logout` 会删除该目录并停止 daemon。
