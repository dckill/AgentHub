---
name: release
description: 为 AgentHub 打包 APK、发布 OTA 或 CLI、部署 Web 或 Server 时使用。
---

只执行已授权的目标和渠道。缺少影响发布的关键信息时再询问。构建授权不含上传、商店提交或部署。检查失败时停止发布。

## 移动端

需要打标签时，原生包用 `native-<版本>`，OTA 用 `ota-<版本>`。

- Android OTA 默认 production。按[部署说明](../../../docs/deployment.md#android-ota-标准流程)在 `packages/agenthub-app` 执行 `OTA_MESSAGE="本次说明" pnpm ota:production`，本地导出后直传。原生能力变更需先更新安装包。
- 本机正式包用 `pnpm --filter agenthub-app android:apk:arm64`，从仓库根目录 `artifacts/` 交付。仅明确要求预览包时用 `android:preview:apk:arm64`。
- 商店构建先核对可用的 EAS profile 和外部签名凭据。
- 应用内更新日志维护 App 目录的 `CHANGELOG.md` 与 `CHANGELOG.en.md`，运行 `pnpm --filter agenthub-app changelog:generate`。

## CLI、Web 和 Server

- CLI 按 [npm 发布](references/cli.md) 执行。发布 `latest` 前核对目标提交与远端 `master` 一致，无需保护分支、合并请求或 GitLab API 令牌。
- 当前项目默认在代码所在的 Linux 主机部署 Web 和 Server，按[本机部署说明](../../../docs/deployment.md#本机生产部署)执行，无需注册 GitLab Runner 或配置 GitLab API 令牌。部署到 Kubernetes 时才使用受保护的手动任务和签名镜像。

## 可选审计

仅在明确要求审计 GitLab 配置和流水线时运行 `pnpm gitlab:evidence`。各渠道发布均无需此报告。
