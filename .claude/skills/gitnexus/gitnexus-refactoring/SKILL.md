---
name: gitnexus-refactoring
description: 用 GitNexus 重命名、移动或拆分代码符号。
---

完成[上游影响分析](../gitnexus-impact-analysis/SKILL.md)后，用 `context` 区分内部调用与外部契约。拆分时按职责迁移实现和调用者，覆盖受影响流程。

重命名用 `rename({symbol_name: "旧名", new_name: "新名", dry_run: true})`，核对图引用、文本候选和动态注册后再设 `dry_run: false`。禁止全局字符串替换。
