# CLI 发布到 npm

核对工作区、目标提交、`npm view @artsum/agenthub dist-tags` 和本地版本。版本写入 bundle，先更新 `packages/agenthub-cli/package.json` 再构建。整个构建与发布期间遵循 [daemon 操作说明](../../../../docs/daemon-and-machines.md)。

按已授权的渠道二选一。

- **latest** 在仓库根目录运行 `./publish-cli-npm.sh`。即使加 `--dry-run`，新版本也会检查 npm 身份、构建并可能重启服务。
- **beta** 使用预发布版本。在 CLI 包目录运行 `pnpm test:unit`。仅准备版本时到此为止。发布时在仓库根目录使用 `./publish-cli-npm.sh --tag=beta`。

核对目标 dist-tag 和隔离安装后的 `agenthub --version`。结果不明时先查 registry，避免重复发布。打标签时使用 `cli-<版本>`，同名标签若已存在则核对提交，禁止覆盖。
