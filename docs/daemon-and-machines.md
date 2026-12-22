# Daemon 与机器

机器是 AgentHub 远程控制的基本执行单元。每台登录过的电脑会注册为 `Machine`，daemon 作为该机器的在线控制进程。

## 机器模型

`Machine` 记录：

- `id`：机器 ID。
- `accountId`：所属账号。
- `metadata`：加密静态信息，例如主机名、平台、可用目录和能力。
- `daemonState`：加密动态状态，例如当前会话、RPC 能力和启动状态。
- `active` / `lastActiveAt`：服务端可见的在线/活跃状态。
- `dataEncryptionKey`、`seq`、版本字段：加密和同步辅助信息。

## Linux systemd 标准方案

本机由用户级 `agenthub-daemon.service` 托管，Linux 常规服务端用 `agenthub-server.service`。首次安装 daemon 用 `agenthub daemon install`。临时调试使用独立的 `AGENTHUB_HOME_DIR`，结束后停止调试实例并清理其残留 state。不要与同一目录的手动 daemon 混跑。

用 `systemctl --user cat agenthub-daemon.service` 核查部署。因 runner 必须跨 daemon 重启存活，单元使用 `KillMode=process`。bundle 替换后 daemon 释放 state 和锁，由 `Restart=on-failure` 拉起新版。只有非 systemd 实例自行重启。

## CLI 更新与 daemon 重启

改动或构建 CLI、重启或清理进程前，记录以下现场。操作后再执行一遍，与原记录对照。

```bash
agenthub daemon status
agenthub daemon list
systemctl --user status agenthub-daemon.service --no-pager
ps -eo pid,ppid,stat,etime,rss,cmd | rg 'agenthub|codex --agenthub|codex app-server --listen stdio|daemon start-sync'
ss -ntp | rg '(:8443|agenthub|codex)'
```

构建会替换 `dist/index.mjs`，包括隐式构建的测试命令。先核对 `command -v agenthub` 与服务的 `ExecStart`，确认服务使用本检出，优先等待活跃轮次结束。托管实例的常规更新流程如下。

```bash
systemctl --user stop agenthub-daemon.service &&
  npx -y pnpm@10.11.0 --filter @artsum/agenthub build &&
  systemctl --user start agenthub-daemon.service
```

构建失败时先恢复可用的 bundle 再启动服务。若服务 inactive 但有手动 daemon，核实归属并用 `agenthub daemon stop` 停止该实例，再交回 systemd。

核对只有一个受托管的主进程，daemon 所列 runner PID 与实际受管进程一一对应。需要 App RPC 的 runner 应与配置的服务器保持连接（默认 `agenthub.yzsd.asia:8443`）。按 PID 核对 ESTAB，并结合 RPC 或日志判断在线状态。

## Stuck Thinking 恢复

1. 查看 `$AGENTHUB_HOME_DIR/logs/`（默认 `~/.agenthub/logs/`）和 `agenthub doctor`。Codex app-server 已退出或出现 `stdin not writable` 时，确认对应失联 runner 已归档退出。
2. 对脱管 runner 先恢复 daemon 收养，再对确需停止的会话运行 `agenthub daemon stop-session <sessionId>`，检查返回状态和实际退出结果。仅在此命令不可用时，记录现场并对核实过的 PID 发 SIGTERM。
3. 仅在 SIGTERM 后仍确认卡死且已保存日志、进程和连接信息时升级到 SIGKILL。复查并修复会话状态，避免使用批量清理误伤其他会话。
4. 检查 SIGTERM、SIGINT、归档或异常退出后活跃轮次均有 `turn-end`，thinking 已关闭。失联镜像不能继续显示活跃，列表兜底只展示官方未归档的 Codex 或 Claude 会话。

## 在线状态

daemon 使用 `machine-scoped` Socket.IO 连接。连接建立时服务端向用户级客户端广播机器在线；断开时广播离线。daemon 还会主动发送 `machine-alive` 和机器 state 更新。

## 远程启动

App 或 `agenthub-agent` 可以选择在线机器和工作目录，调用机器 RPC 创建会话。目标机器决定目录是否存在、是否允许创建目录、启动哪个 agent，并返回 session 信息或错误。

## 远程恢复

恢复需要同时满足：

- 目标机器在线。
- 会话 metadata 中有 machineId。
- daemon 上报 `resumeSupport.rpcAvailable=true`。
- 目标机器环境已完成本地认证。

否则 `agenthub resume` 或 `agenthub-agent resume` 会给出不可恢复原因。
