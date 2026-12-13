# Agent Note: A boot document whose revisions are gone recovers by reloading once

Status: implemented

[English](2026-12-12-stale-boot-document-recovery.md) | 中文

## Problem

Host 只在当前图公告的那些带 revision 的 URL 上提供客户端插件代码：[`bundleResource`](../../../../packages/client/modules/src/index.ts) 对其它任何 revision 一律回 404，不会拿更新的字节冒充。于是一份在重建之前组合出来的文档，它所携带的 revision 已经没人提供，它请求的每个 bundle 都会失败。这种失败在启动审计里与「插件本身坏了」无法区分——审计直接以 `web boot: N required entries did not activate` 结束启动——而页面就此死掉，因为只有重新取到的文档才携带当前 revision。

实际观察到的一例：`@deepseek-ai/dsh-client-ui-react` 的单资源 combo 回了 404，该 row 因此从未注册它提供的 `react` 与 `react/jsx-runtime`；接着 [`ui-primitives`](../../../../packages/client/ui-primitives/README.zh.md) 与 [`ui-dockkit`](../../../../packages/client/ui-dockkit/README.zh.md) 以 `require("react/jsx-runtime") missed the module table` 失败，[`ui-renderer`](../../../../packages/client/ui-renderer/README.zh.md) 因该依赖失败，排在 renderer 之后的六个 required row 随之失败。其余上报的 entry 都是这条级联，不是各自独立的故障。该标签页是跨过一次重建一直开着的，而一个已死的启动流程内部无法取到它缺失的图——负责投递新 baseline 的 HMR 流本身也是一个启动 row。

还有一条更窄的竞态能走到同一个 404，而且不需要旧标签页。文档的 row URL 是先组合进页面、之后才被请求的，所以一次恰好在两者之间重组图的重建，会把它即将请求的那些 URL 换掉。Host 原本已经保留了一代，但只保留启动 batch：被替换那一代的单资源 row URL 或 chunk URL 仍然回 404。

## Decision

取不到的 bundle 脚本就是恢复信号，因此模块系统只上报它，由外壳决定怎么做。[`ClientBundleUnavailableListener`](../../../../packages/client/modules/src/client/manifest.ts) 观察每个传输被拒的 URL，且在重试与单资源回退之前就上报；它同时容纳自身的失败：观察者抛错时，导入失败仍是那个传输失败。上报的只是**取不到**；脚本加载了却没注册、重复注册、factory 抛错都不上报，因为它们都不是 revision 问题。

[`AppWebEntry`](../../../../packages/client/web/src/boot.ts) 在启动审计尚未结束期间，按启动图 revision 重载一次文档。这次尝试以文档自身携带的 revision 记录在该标签页的 `sessionStorage` 里，因此确实缺失的 bundle 会在第二次尝试时报告启动失败而不是继续重载；拒绝存储的载体则直接报告失败、不尝试重载。审计成功会清掉这条记录，同一标签页里后来的文档因此仍能尝试自己的恢复。审计结束之后，bundle 失败只属于某一个功能——一个懒加载 chunk 或一次 HMR 替换——代价是该功能，而不是整页。

[`compose`](../../../../packages/client/modules/src/index.ts) 保留它所替换的那一代的已公告响应：其 batch 与单资源 row，这些 body 在组合时已经快照。于是与重组竞态、把自己组合进去的那个请求仍能解析自己图里携带的 URL，无论它指的是哪一份已公告资源；再下一次重组才会丢弃这一代。chunk 响应被排除在外。它们每个都在 body 物化时才读取文件，保留它就等于用某个 revision 的 URL 提供另一个 revision 的字节——正是 404 规则要阻止的那种冒充。

## Alternatives considered

**用当前字节应答旧 revision。** 旧的 URL 直接返回文件现在的字节即可。已否决：页面于是会混合不同代次的代码——两份 `react`，或者一个按自身图并未描述的字节构建出来的 factory——而让 revision 可比较的不可变投递保证正是整个到达协议的基础。

**任何 bundle 失败都无限制重载。** 已否决：真有理由缺失的 bundle 会让标签页无限重载，同时也抹掉了启动页本来要显示的诊断。

**任何启动失败都重载。** 已否决：激活错误、清单违规、缺少 bootstrap facade 都不是 revision 问题，重载修不好它们，只会推迟报告。

**把守卫放在 `localStorage` 里。** 已否决：这条记录描述的是一个标签页的上一次尝试，被所有标签页共享的记录会压掉真正需要恢复的地方。

**chunk 响应与已公告响应一起保留。** 已否决，理由同上：被保留的 chunk 响应之后会用它 URL 所声明的 revision 提供文件当前的字节。

**保留超过一代。** 已否决：被保留的 body 就是这份容忍的内存代价，而一代足以覆盖与一次重组竞态的请求。比这更旧的页面正属于由重载恢复的陈旧文档情形。

**只重新取图来恢复。** 已否决：plugin-events 流重连时客户端确实会收到新的 baseline，但那条流本身是一个启动 row，而一个自身 row URL 已经不存在的文档根本走不到运行它那一步。

## Consequences

跨过一次重建而一直开着的标签页会自行恢复，那条误导性的逐插件报错级联也随之消失。真有理由缺失的 bundle 现在会多付一次文档加载（按启动图 revision 计）才由启动页报出，而拒绝存储的标签页失去的是恢复能力，而不是陷入循环。

竞态容忍现在覆盖 Host 公告的一切，因此被组合进某个页面的请求能挺过一次图重组。代价是内存：上一代的已公告响应计划、以及客户端已经请求过的其中任何 body，会一直保留到下一次重组——正如此前仅启动 batch 时那样。

package-asset 引用是普通的样式表或图片 URL，而不是脚本传输，所以陈旧资源 404 不会走进这条恢复路径；它表现为缺失的图片或样式表。重载还会重跑页面在启动失败之前做过的事，而启动页从不允许用户与它交互。
