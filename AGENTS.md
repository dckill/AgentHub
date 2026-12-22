# AgentHub

- 用中文回答。按任务读取具体 Skill，禁用 `superpowers:using-superpowers`。
- 运行时仅支持 Claude Code 和 Codex。其他来源的历史消息只做通用只读展示，不恢复启动、认证、配置、专用 UI、依赖或测试。
- 会话、机器状态、制品和 KV 的敏感内容由端侧加密。托管 API 凭据由服务端加密保存，仅在授权启动时解密。详见[信任边界](docs/encryption.md)。
- 跨端协议以 `packages/agenthub-wire` 为准。持久化事件在事务提交后广播。runner 退出或归档时须结束活跃轮次并清除思考状态。

- 当前项目的 Web 和 Server 默认在代码所在主机部署，见[本机生产部署](docs/deployment.md#本机生产部署)。

## 按任务读取

- 开发与验证见 [dev](.agents/skills/dev/SKILL.md)。UI 实现或评审先用 `frontend-design`，仅用户明确要求或商店强制时做图形化验收。
- 修改代码符号前按 [GitNexus](.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md) 做上游分析并报告风险，提交前运行 `detect_changes`。
- 改动或构建 CLI、重启或清理进程前读 [daemon 操作说明](docs/daemon-and-machines.md)。打包或发布时读 [release](.agents/skills/release/SKILL.md)。
