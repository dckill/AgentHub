---
name: dev
description: 在 AgentHub 工作区安装依赖、启动本地服务、开发或验证改动时使用。
---

在仓库根目录使用 `package.json` 锁定的 pnpm。没有全局命令时用 `npx -y pnpm@10.11.0`。首次安装运行 `pnpm install --frozen-lockfile`。

| 场景 | 入口 |
| --- | --- |
| 本地 PGlite 服务 | `pnpm --filter agenthub-server standalone:dev`，默认端口 13017 |
| Expo 开发服务 | `pnpm --filter agenthub-app start` |
| 隔离账号与服务 | [开发环境](../../../docs/dev-environments.md)，结束后只清理本次创建的环境 |
| CLI 开发、构建或安装 | 先读 [daemon 操作说明](../../../docs/daemon-and-machines.md)。`test:unit` 会重新构建，`cli:install` 还会替换全局链接并手动启动 daemon |
| 真实 Provider 验收 | [CLI 验收范围](../../../packages/agenthub-cli/agents.md)，Vitest 项目为 `integration-empty` |

## 本地验证

`pnpm check` 检查规则入口、变更的 App 源文件、类型和基础契约。`pnpm contracts:test` 运行跨包专项回归。

- 按批次先复现失败，再实现并运行 `pnpm --filter <包名> exec vitest run <测试路径>`、包级 `typecheck` 和必要构建。阶段结束时统一做该阶段完整回归。
- UI 先明确用户场景、信息密度、层级与交互状态。用组件、无障碍、状态机、布局边界、`pnpm web:contract:test` 和生产构建验证。例外验收后清理本次启动的浏览器和模拟器。
- 受限的真机、跨平台或生产验证记入人工验收表，注明未验原因。保持现有 CI 一致，不扩建流水线。
