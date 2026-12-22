---
name: gitnexus-impact-analysis
description: 修改函数、类或方法前评估影响，提交前核对变更范围，或审查相对默认分支的回归。
---

- 编辑前运行 `impact({target: "符号名", direction: "upstream"})`，向用户报告直接调用者、受影响流程和风险级别。HIGH 或 CRITICAL 必须先警告。直接依赖表示需要核查，不代表一定会出错。
- 提交前用 `detect_changes({scope: "staged"})` 核对实际提交范围。回归评审用 `detect_changes({scope: "compare", base_ref: "master"})`。
- 重命名按[重构流程](../gitnexus-refactoring/SKILL.md)操作。索引失效见[索引维护](../gitnexus-cli/SKILL.md)。
