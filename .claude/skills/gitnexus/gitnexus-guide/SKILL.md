---
name: gitnexus-guide
description: 查阅 GitNexus MCP 的仓库选择、资源路径和图查询方式。
---

本仓库使用 `repo: "Happy-AgentRemote"`。多工作树先用 `list_repos` 核对绝对路径，避免查错检出。

资源以 `gitnexus://repo/Happy-AgentRemote/` 开头。索引状态看 `context`，模块看 `clusters`，调用链看 `processes` 与 `process/<名称>`。写 Cypher 前读取 `schema` 核对节点和关系。刷新方式见[索引维护](../gitnexus-cli/SKILL.md)。
