# AgentHub CLI

在电脑上运行 Claude Code 或 Codex，并通过 AgentHub App、Web 或远程控制 CLI 安全地继续会话。

## 安装

```bash
npm install -g @artsum/agenthub
```

包名是 `@artsum/agenthub`，安装后的命令是 `agenthub` 和 `agenthub-mcp`。需要 Node.js 20 或更高版本。

## 启动会话

先安装并登录对应的官方 CLI：

```bash
claude --version
codex --version
```

然后启动 AgentHub 会话：

```bash
agenthub claude
agenthub codex
```

`agenthub` 不带子命令时默认启动 Claude Code。当前产品运行时只支持 Claude Code 与 Codex。

## 登录与 daemon

```bash
agenthub auth login
agenthub auth status
agenthub daemon status
agenthub daemon list
```

daemon 让 App 或 Web 在电脑在线时远程创建、恢复和停止会话。Linux 长驻机器应使用 `agenthub daemon install` 创建的 systemd user service；该 service 使用 `KillMode=process`，daemon 更新时不会直接杀死仍需完成终态收敛的 runner。

### 自动维护

普通用户运行 `npm install -g @artsum/agenthub@latest` 时，安装脚本会检查启动入口和本机服务。未登录时请先执行 `agenthub auth login`，登录流程会配置自启动。npm 可能隐藏安装脚本输出，安装后可用 `agenthub doctor --json` 复查。检查发现问题时，JSON 模式返回非零退出码。

| 命令 | 用途 |
| --- | --- |
| `agenthub doctor` | 查看 Node、Git、Claude Code、Codex、数据目录可写性、自启动、进程归属、心跳和本地控制接口 |
| `agenthub doctor --fix` 或 `agenthub daemon repair` | 登录后补齐缺失的用户服务、修复受管路径，尝试启用和启动服务 |
| `agenthub daemon repair --restart` | 明确同意重启已确认归属的服务。请先检查活跃会话，等待任务结束 |
| `agenthub update --check` | 查看可用的稳定版本 |
| `agenthub update` | 更新并验证启动版本。验证失败时尝试一次重新安装原版本，需要能访问 npm |
| `agenthub update --rollback` | 恢复上一次内置更新记录的版本。直接用 npm 安装不会写该记录 |

Linux 使用 systemd 用户服务。可用时会配置 180 秒看门狗，只在本机控制接口通过身份和响应校验后发送健康信号。网络离线时由连接层重连，机器 RPC 注册未确认时会退避重试。旧守护进程未上报连接状态时显示 `unknown`。服务运行时改动的启动配置可能要到下次启动才生效。启用 linger 需要用户权限，若自动启用失败，按照检查结果操作。

守护进程通常每 60 秒检查一次程序文件变化。具备启动保护的 systemd 守护进程交接新版时记录新旧程序指纹。30 分钟内连续两次未完成本地启动检查时，下一次启动尝试恢复指纹一致的备份。仅恢复 CLI 的 dist 目录，不恢复依赖、用户数据或系统服务。若连 Node 或入口都无法执行，请手动安装已知可用版本。

Windows 登录任务允许电池供电，不设运行时限。错过启动后会补启，异常退出后每分钟重试一次，最多三次。升级和 `agenthub doctor --fix` 会检查受管任务的电源、运行时限和重试设置。自动升级保留主动禁用的任务。诊断中的 `windowsTask` 显示任务状态与上次结果，`Queued` 表示仍在排队。

登录完成后分别检查本地控制接口和服务器 RPC 注册。用 `agenthub doctor --json` 确认 `healthy` 为 `true` 且 `transport` 为 `ready`。网络断开或电脑从长时间睡眠中唤醒后，连接会自动重建。电脑睡眠或用户注销期间无法保证在线。

macOS 使用 LaunchAgent，新生成的配置仅在异常退出时重启。无法确认归属、需要额外权限、正在运行的自定义服务等情况会保留配置并提示人工处理。自动维护不会执行 `doctor clean`。遇到安装后无法工作，可先运行 `agenthub doctor`，再决定是否执行显式修复。

设置 `AGENTHUB_SKIP_MAINTENANCE=1` 可跳过本次自动巡检。项目依赖安装、CI、root、开发工作区、自定义数据目录和显式设置服务地址的环境不会执行 npm 自动服务修复。使用 `--ignore-scripts` 也会跳过 npm 安装钩子。`agenthub daemon uninstall` 会记录关闭自启的选择，显式安装或修复可重新开启。

常用管理命令

```bash
agenthub daemon start
agenthub daemon stop
agenthub daemon uninstall
agenthub doctor
agenthub doctor clean
```

`doctor clean` 会处理失联或陈旧的本机会话进程，执行前请先检查诊断输出。

## 恢复会话

```bash
agenthub resume <agenthub-session-id>
```

会话恢复请求会发送给原机器上的 daemon。目标机器必须在线，且对应 Claude Code 或 Codex CLI 仍可用。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `AGENTHUB_SERVER_URL` | 服务端地址；默认 `https://agenthub.yzsd.asia:8443`。 |
| `AGENTHUB_WEBAPP_URL` | Web App 地址。 |
| `AGENTHUB_HOME_DIR` | 本地数据目录；默认 `~/.agenthub`。 |
| `AGENTHUB_CLAUDE_EXECUTABLE` | Claude Code 可执行文件路径或名称。 |
| `AGENTHUB_DISABLE_CAFFEINATE` | 禁用 macOS 防休眠。 |
| `AGENTHUB_EXPERIMENTAL` | 启用实验功能。 |

## 从源码构建

在 monorepo 根目录执行：

```bash
npx -y pnpm@10.11.0 install
npx -y pnpm@10.11.0 --filter @artsum/agenthub build
npx -y pnpm@10.11.0 --filter @artsum/agenthub cli -- --help
```

发布前使用：

```bash
npx -y pnpm@10.11.0 --filter @artsum/agenthub test
```

## 许可证

Apache-2.0。Happy 上游代码的 MIT 许可证与归属保留在仓库根目录
`LICENSE-MIT` 和 `NOTICE` 中；CLI 内置工具的第三方许可证位于
`tools/licenses/`。
