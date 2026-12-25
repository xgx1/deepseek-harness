---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-25-session-manager-and-scoped-filter

[English](2026-12-25-session-manager-and-scoped-filter.md) | 中文

## 概述

重新确认消息与收件箱记录上仅用于归属的 `session-manager` 来源类型，并为子 Agent 工具限制记录可选的 `includeScoped` 标记。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-25-session-manager-and-scoped-filter
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "5b321154d0fba149cfc5ff53f88ca9b2e914bfda49c0cf7254e27d23656d800c"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "19046b6c0795881fff1249f46ed1941c77abefd76b8df005bed52611eea373cd"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "30532453bdc66250fc82e6216761c722d25a01454ad2461a0b9074131331b1f3"
    decision: same-version
  - root: "event:subagent/descriptor"
    previous: "2026-09-11-initial"
    after: "f384ccdc0688442f993d680f58d4d82df3b550cbdadff461bc75869bae785b32"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "1c445d4526814e12e60ae4be15433392449d07cda0c100b857f83db209177165"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

`session-manager` 变体仅携带归属与重复抑制元数据，不增加校验、重放或授权要求。`includeScoped` 是存储在工具限制上的可选附加布尔字段；省略它的记录保持原有含义。Session header 版本未变化，因此受影响的记录仍按现有同版本策略可读。

<a id="verification"></a>
## 验证

`nub run build:check` 的两项检查通过；写入本记录后 `nub scripts/persistence-changes.ts --check` 不再报告未确认的变更。`nub run verify-persistence-catalog` 与 `nub run verify-persistence-formats` 通过。

<a id="dev-note"></a>
## 开发备注

无。
