---
name: gitnexus-cli
description: 查询或更新本仓库的 GitNexus 索引，排查索引缺失和过期。
---

仓库根目录运行 `node .gitnexus/run.cjs status`。需刷新时用 `node .gitnexus/run.cjs analyze --index-only`，避免重新注入规则和 Skills。新检出没有本地入口时用 `npx gitnexus analyze --index-only`。

用 `list_repos` 对照仓库路径和提交。索引与工作区不一致时，以当前源码核实受影响的调用。
