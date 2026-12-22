# 端到端加密

AgentHub 将敏感数据分为两个信任域。会话、机器状态、制品和用户 KV 的敏感内容在客户端或 CLI/daemon 侧加密后上传，服务端负责认证、排序、存储和转发，不能读取这些内容明文。托管 API 凭据是独立的服务端托管模式：服务端使用自身密钥加密保存，并会在已认证的代理启动流程中解密为环境变量；因此它不应被表述为服务端不可见的端到端加密数据。

使用托管凭据意味着部署运营者及可访问 Server 密钥材料的主体位于该凭据的信任边界内。需要避免该边界时，应在本机或端侧配置凭据，不上传到 AgentHub。日志、错误响应和审计事件不得包含 API key、完整环境变量或 bearer token。

## 账号与认证

- 账号以公钥为身份基础。
- CLI 登录通过二维码请求完成，App 批准后给 CLI 派发机器侧所需材料。
- CLI 不展示账号主密钥，也不能恢复移动端备份码。
- REST 和 Socket.IO 都使用 bearer token；服务端用 privacy-kit 验证并缓存 token 结果。

## 加密域

[原生调度](native-scheduling.md)的任务、队列、草稿和报告随会话状态在端侧加密。新增控制操作走加密 RPC。runner 不向客户端转发完整初始化回执、环境或 MCP 密钥。用户确认同机只读复核后，本机 Codex 账号会收到当前目录下已跟踪文件的差异和交付摘要。请先排除含秘密与无关改动的差异。复核进程不继承 Claude 和 AgentHub 令牌。会话加密不能阻止被用户授权的模型服务处理输入。

| 数据 | 服务端模型 | 加密字段 | 说明 |
| --- | --- | --- | --- |
| 会话 metadata | `Session` | `metadata` | 包含项目路径、标题、agent 信息等。 |
| 会话 agentState | `Session` | `agentState` | 代理运行状态、权限状态等。 |
| 会话消息 | `SessionMessage` | `content.c` | `content.t` 固定为 `encrypted`。 |
| 机器 metadata | `Machine` | `metadata` | 机器名称、路径能力、平台信息等。 |
| 机器 daemonState | `Machine` | `daemonState` | daemon 动态状态。 |
| 托管凭据 | `ManagedCredential` | `apiKey`、`baseUrl` | 按账号保存，agent/base label 可用于索引。 |
| Artifacts | `Artifact` | `header`、`body` | 每个 artifact 有自己的 data encryption key。 |
| KV | `UserKVStore` | `value` | key 明文用于索引，value 加密。 |
| Access Key | `AccessKey` | `data` | 连接 session 与 machine 的访问材料。 |

## Wire 编码

会话消息外层结构来自 `@artsum/agenthub-wire`：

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

`c` 是加密后的字符串编码。服务端只校验外层 schema，不解析明文内容。

解密后的消息 payload 目前兼容 legacy `role: user | agent` 内容和 session protocol envelope。后者用于 turn 生命周期、工具调用、文件、文本和停止事件；服务端不感知两者差异。

## 版本控制

加密值通常带 `version`。更新时客户端提交新版本；接收方根据版本号判断是否覆盖本地缓存。这样可以支持并发设备、重连补拉和 socket 重复事件。

## 服务端仍能看到什么

服务端需要明文保存或推断部分元数据：

- accountId、sessionId、machineId、artifactId 等对象 ID。
- 创建/更新时间、seq、active 状态。
- KV key、credential label/agent 等索引字段。
- push token、usage report 外层 key。

因此文档和产品描述应使用“敏感内容端到端加密”，而不是宣称所有元数据完全不可见。
