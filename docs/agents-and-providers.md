# Agents 与 Provider

会话内的「运行详情」、后台任务、审批、原生队列、结构化交付和跨运行时只读复核见[原生调度与验收](native-scheduling.md)。运行时按实际进程发布能力，Claude 本机交互模式仍由本机 CLI 接管。

AgentHub 当前只提供 Claude Code 与 Codex 两个运行时入口。入口命令由 `packages/agenthub-cli/src/index.ts` 分发，具体实现位于 `src/claude` 与 `src/codex`。客户端仍可只读解析旧版本写入的通用历史消息，但不会据此创建、认证或配置已移除的 Provider。

## Claude

```bash
agenthub
agenthub claude
```

Claude 是默认路径。AgentHub 会启动独立安装的 Claude Code，把 CLI 参数透传给 Claude，并通过 stream-json transport 与 hook 把消息和状态同步到 AgentHub 会话。

常用 AgentHub 扩展参数：

- `--yolo`：映射到 Claude 的跳过权限参数。
- `--model <model>`：指定模型。
- `--claude-env KEY=VALUE`：给 Claude 进程注入环境变量。
- `--agenthub-starting-mode local|remote`：控制初始模式。
- `--js-runtime node|bun`：选择 JS runtime。

- daemon 会发现同一项目根目录下可接管的官方 Claude 会话候选；接管后由 AgentHub runner 继续写入，避免官方终端与 AgentHub 并行写入同一 transcript。
- Claude 的 plan/goal、权限请求、工具调用和结束状态会映射到共享 session protocol；runner 被停止、归档或异常退出时必须补齐 `turn-end` 并关闭 thinking。

## Codex

```bash
agenthub codex
```

Codex 路径使用官方 app-server 协议，包含权限/沙箱参数处理和 AgentHub 会话同步。`package.json` 中还导出 `./codex/agenthubMcpStdioBridge`，用于 Codex MCP stdio bridge 集成。

```bash
agenthub codex --model <model>
agenthub codex --permission-mode default|acceptEdits|bypassPermissions|plan|read-only|safe-yolo|yolo
agenthub codex --resume <thread-id>
```

当前实现还包括：

- 从 Codex runtime 的分页 `model/list` 动态读取可见模型、默认模型和推理强度，并发布给新建会话与会话内模型选择器。
- 读取官方 Codex 线程作为电脑端候选；接管后补抓缺失消息、同步标题，并在活跃 turn 可用时 steer，否则排队为下一轮。
- 支持从完整线程或指定消息位置 fork；fork 后回填线程内容并记录父会话/消息关系。
- 扫描用户、项目、系统和已安装插件的 `SKILL.md`，去重后作为会话 slash commands 暴露。
- 把 command execution、file change、MCP tool、reasoning、goal 和 turn 生命周期映射到共享 session protocol。

权限模式会映射为 Codex approval policy 与 sandbox mode；`read-only` 不允许写入，`safe-yolo` 保持 workspace sandbox，`yolo`/`bypassPermissions` 使用完全访问。App 显示的权限状态必须以当前 runner 发布的实际策略为准。

## 托管凭据

`agenthub connect claude|codex` 与 App 设置中的凭据页面配合使用。服务端只保存客户端加密后的凭据密文，代理进程启动时可通过受认证接口取得相应环境变量。
