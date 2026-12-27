---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-25-session-manager-and-scoped-filter

English | [中文](2026-12-25-session-manager-and-scoped-filter.zh.md)

## Summary

Restores acknowledgement of the attribution-only `session-manager` source kind on message and inbox records, and records the optional `includeScoped` flag on subagent tool restrictions.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The `session-manager` variant is attribution and duplicate-suppression metadata only; it adds no validation, replay, or authority requirement. `includeScoped` is an optional additive boolean on a stored tool restriction; records that omit it keep their existing meaning. The Session header version is unchanged, so the affected records remain readable under the existing same-version policy.

<a id="verification"></a>
## Verification

`nub run build:check` passed both checks, and `nub scripts/persistence-changes.ts --check` reports no unacknowledged changes after this record. `nub run verify-persistence-catalog` and `nub run verify-persistence-formats` passed.

<a id="dev-note"></a>
## Dev Note

None.
