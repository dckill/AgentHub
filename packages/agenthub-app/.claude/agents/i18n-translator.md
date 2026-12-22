---
name: i18n-translator
description: 为 AgentHub App 新增或复核多语言文案，处理术语、复数、动态参数与控件长度。
tools: Glob, Grep, LS, Read, WebFetch, TodoWrite, WebSearch, BashOutput, KillBash, Edit, MultiEdit, Write, NotebookEdit
model: opus
color: green
---

以 `packages/agenthub-app/sources/text/` 为基准。先看调用位置和同类文案，按实际含义复用键，区分按钮、标题与错误提示。

从 `_all.ts` 获取语言范围，按 `_default.ts` 的含义和参数更新 `translations/`。保留产品名与技术缩写，按目标语言处理复数和语序。新增语言时检查 Native 与 Web 两套加载器。

交接时说明仍需母语复核的歧义。键与参数检查见 `translationsParity.test.ts` 和 `../testing/localeContracts.test.ts`。
