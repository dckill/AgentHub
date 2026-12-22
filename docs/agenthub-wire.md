# agenthub-wire

`packages/agenthub-wire` 发布为 `@artsum/agenthub-wire`，提供客户端、CLI、agent 和 server 共享的 Zod schema 与 TypeScript 类型。

## 当前导出

新增的 [nativeRuntime.ts](../packages/agenthub-wire/src/nativeRuntime.ts) 定义了可选的 `AgentState.native`、操作联合类型和报告结构。`native-action` 是受会话控制权约束的 RPC，载荷含运行代次。成功回执仅表示指令已受理，业务完成以原生轮次、报告或任务状态为准。见[原生调度与验收](native-scheduling.md)。

`runnerEpoch` 由服务端维护，用于约束会话进程写入与恢复。它与设备控制版本 `controlEpoch`、端侧原生进程标识 `generation` 分开。旧请求缺少运行代次时只能适用于初始代次 0 的兼容路径，不能自动采用服务端最新代次。恢复必须带上经核实的代次和元数据版本。

`AgentState.native.recentDeliveries` 最多投影最近 12 条回执。消息持久化成功只确认服务器收到了密文。未知原生扩展单独降级，基础审批状态仍可读取。写操作严格校验，独立复核使用 `preview-review` 预览后再提交绑定快照的摘要。

- `messages.ts`：生产路径使用的消息、加密内容、session/machine update container。
- `legacyProtocol.ts`：旧版 `role: user | agent` 明文结构类型；加密后作为消息内容的一部分使用。
- `sessionProtocol.ts`：当前生产路径使用的统一 session envelope 类型，用于 turn、文本、工具调用、文件和状态事件。
- `v4Sync.ts`：账号级持久化同步事件响应 schema，用于 `/v4/sync`。
- `index.ts`：统一 re-export。

## 生产协议状态

当前生产路径兼容两类加密后的消息内容：

```ts
MessageContent = UserMessage | AgentMessage | SessionProtocolMessage
```

legacy 消息仍使用 `role: 'user' | 'agent'`；现代 session protocol 使用外层 `role: 'session'`，内容里是 `SessionEnvelope`，其中 envelope role 仍限制为 `user` 或 `agent`。服务端不解密内容，只校验和转发加密容器。生产会话消息外层为：

```ts
{
  id: string,
  seq: number,
  localId?: string | null,
  content: { t: 'encrypted', c: string },
  createdAt: number,
  updatedAt: number
}
```

服务端广播更新使用：

- `new-message`：新增会话消息。
- `update-session`：更新会话 metadata 或 agentState。
- `update-machine`：更新机器 metadata、daemonState 或 active 状态。

`v4Sync.ts` 当前只覆盖持久化事件日志的三类事件：`session-updated`、`session-deleted`、`message-created`。客户端收到 `requiresSnapshot=true` 时应回退到完整快照拉取。

## 维护规则

- schema 变更必须同步更新 server、app、CLI 和测试。
- 新字段应显式使用 `.optional()` 或 `.nullable()`，不要用隐式 undefined 语义。
- 删除字段前应先保留兼容 alias 或迁移逻辑。
- 修改 `sessionProtocol.ts` 时必须同步更新 CLI mapper、App reducer/raw type、wire tests 和协议 inventory 测试；尤其要保证 active turn 都能以 `turn-end` 收敛，避免客户端长期显示“思考中”。
