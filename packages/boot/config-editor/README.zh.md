---
description: "保存当前 profile 配置，并通过 Loader 应用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-config-editor

[English](README.md) | 中文

## 概述

将插件配置保存到当前 profile 的 patch 并立即应用。写入在改动磁盘前验证完整候选值，并与 profile 更改及 HMR 串行执行。无效值和更高层覆盖不会改动文件。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

在具有 Loader 和 `profileContext` 的 profile 应用中挂载此服务。它没有配置字段。

```yaml
- id: config-editor
  name: '@deepseek-ai/dsh-config-editor'
```

使用 [settings](../../settings/settings/README.zh.md) 提供只编辑即时字段的表单。编辑完整配置的调用方可使用 `ctx.configEditor.edit()`；普通字段保留 Loader 的正常生命周期。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

[编辑器](src/index.ts) 在派生候选配置前应用外部更改，与其他 profile 操作共同锁定 profile manifest，并原子替换配置覆盖项。配置编辑替换该行的配置覆盖项。插入追加到文件末尾：文件最后一个 patch 项插入顶层行时追加进该项，否则新建一个 insert 项，使新行不落入任何既有 patch 项的适用范围。两种方言都保留被替换值以外的注释与表达式——YAML 的 `!!js` 与 TOML 的 `js:`，TOML 层经由 [TOML 重写器](src/toml-edit.ts)。被删除的顶层 YAML patch 项上方的注释（对首项即文件头）仍留在文件中。应用失败时恢复之前的文档并重新加载之前的 patch，调用方收到自身写入被拒的结果。

读取配置时，没有 profile config 覆盖项的条目共用一次组合结果。有覆盖项的条目分别组合，仅移除自身的覆盖项；profile 插入的条目和其他条目的覆盖项仍然生效。返回的配置为独立副本，组合结果不跨读取缓存。

</details>

<a id="further-exploration"></a>
## 进一步探索

- [Profile 加载](../app-boot/README.zh.md)——patch 组合。
- [HMR](../hmr/README.zh.md)——重载协调。
- [设置](../../settings/settings/README.zh.md)——schema 派生表单。

<a id="model-experience"></a>
## 模型体验

通过面向模型的插件读取的配置值间接影响模型。

#### KV Cache 影响

改变请求前缀的消费者决定缓存影响。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 编辑写入当前 profile patch。Home patch 和命令行 overlay 参与优先级解析，但不作为写入目标。
- 完整配置覆盖保留普通字段，但会在 profile 层固定其当前原始值。
- 仅可编辑 profile 根 Include 拥有且可唯一定位的条目。
- `remove()` 只接受 profile patch 的 `insert` 项直接列出的行。inserted group 内的行、以及由 bundle 或更高层添加的行都无法删除。删除 inserted group 会留下针对其嵌套行、或向其中插入行的 profile patch 项；这些项不再生效。
- `insert()` 与 `editRow()` 无法为等待服务的行保存配置，因为写入的、处于开启状态的行在写入后必须处于 active 状态。
- `insert()` 与 `remove()` 只编辑 YAML patch 层；TOML 层会拒绝这两者，而 `edit()`/`editRow()` 原地重写该层。
- 写入被拒后，编辑器会以之前的 patch 重新协调。当这次协调也被拒时，编辑器把它的拒绝记为警告，其中点名的行保持 inactive，调用方只收到自身写入被拒的结果。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
