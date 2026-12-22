# CLI Provider 验收

真实验收使用 [Claude Code](src/claude/claude.integration.test.ts) 和 [Codex](src/codex/codex.integration.test.ts) 的实际 CLI 与认证。Mock 仅用于单元测试，缺少凭据时标记未验收。

覆盖多轮上下文、权限与沙箱、模型切换、中断、停止和失败恢复。对上游不支持的能力断言其实际限制。
