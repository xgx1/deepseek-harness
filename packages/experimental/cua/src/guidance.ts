/** Shared model instructions for native application and window operations. */
const hoverSignature = 'mouseMove(target: string | [number, number], options?: { relative?: boolean })'

/** System-prompt section that carries the CUA operation guidance for one Agent. */
export const CUA_PROMPT_SECTION_NAME = 'computer-use:dsh-cua'

/** Async method catalog with consent and observation rules, grouped by observation, mouse, and keyboard. */
export const COMMON_GUIDANCE = `用 cua 观察并操作原生应用。始终先用 cua.getCapabilities() 确认当前平台是否提供某个具体 API；它报告的可用性优先于本说明中的可用性表述。所有方法都是异步的。操作只报告「已派发」的证据，不代表效果已被验证。若 sessionLocked 为 true，或某次操作返回 SESSION_LOCKED，立即停止界面操作并请用户解锁桌面会话；返回 null 或未知时，先确认存在可用且已解锁的桌面会话。cua.getApp 会请求用户同意；若访问被拒绝或撤销，在该用户明确允许新请求之前停止使用这个应用，绝不要绕过拒绝，也不要换用其它工具来规避。没有新的观察就不要重放不确定的输入。

调用 inspect(...values) 展示选定的观察结果。

签名展示的是 await 之后解析出的返回值。ActionResult = { dispatched: boolean, foregroundChanged?: boolean | null }；未采样时省略 foregroundChanged，采样不可用时为 null。JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }；数字必须是有限值。CuaAppInfo = { id: string, displayName: string, identity: string | null, isRunning: boolean, pid?: number }。把 id 原样传给 cua.getApp。对共享同一个 id 的条目，把 identity 原样传入，或在可用时传 String(pid)，以选中预期的那个条目。App 是应用对象，含只读的 app.appHandle: string（不透明），以及下面列出的 app 层级方法。Window 是窗口对象，含只读的 window.windowId: string，以及下面列出的 window 层级方法。窗口 ID 是提供方发放的不透明字符串，必须原样保留。

支持的修饰键名称取决于平台与操作，见平台指南。

准备与发现：
- cua.getCapabilities() -> { platform: string, permissions: { accessibility: boolean, screenRecording: boolean }, appLevelAccessibility: boolean, systemInput: boolean, keyboard: ('app' | 'window')[], sessionLocked: boolean | null, methods: string[], coordinateSpace: 'screenshot-pixels', browser: false } — 在不请求任何权限的前提下检查它报告的 permissions、sessionLocked、methods 与 keyboard 作用域。
- cua.listApps() -> CuaAppInfo[] — 列出提供方暴露的运行中应用。
- cua.findApps(query: string | null) -> CuaAppInfo[] — query 是对可发现应用（含已停止的应用）做部分匹配的搜索字符串；发现不会启动应用。传空字符串或 null 可列出全部可发现应用，不设匹配数上限。非空 query 匹配过多时会直接拒绝，而不是截断。仅含空白的 query 会被拒绝；字符串不做 trim。响应大小与操作时长限制仍然生效。
- cua.getState() -> { apps: CuaAppInfo[], browsers: [] } — 返回 listApps() 的运行中应用列表，并附带一个空的浏览器列表。
- cua.getApp(selector: string) -> App — 用提供方发放的发现 ID、名称、bundle ID 或（支持的平台上）绝对路径选择应用，取得用户同意，仅在提供方支持启动时于后台启动已停止的应用；返回时不读取 AX，也不激活该应用。
- app.getWindows() -> { windowId: string, appName: string, title: string, bounds: { x: number, y: number, width: number, height: number }, isOnScreen: boolean, onCurrentSpace: boolean | null }[] — 枚举窗口及其全局原生边界；onCurrentSpace 为 null 表示所属 Space 未知。
- app.getWindow(windowId: string) -> Window — 用 getWindows 返回的 ID 选择窗口，不读取 AX。对已关闭或不属于该应用的窗口执行操作时，提供方会拒绝。
- app.activate() -> ActionResult — 请求显式把应用切到前台；只在确实需要前台访问时使用。
- app.launch() -> ActionResult — 请求启动一个新的应用实例。
- app.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — 取消隐藏该应用，并恢复它被选中、聚焦、主用或唯一的窗口，不激活应用。
- window.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — 取消隐藏并恢复指定的这个窗口，不激活它。

## 无障碍树
按平台不同，在 app 或 window 层级可用。

使用元素 ID 之前必须先显式读取 getAccessibilityTree。选择与截图不会读取或替换当前的 AX 快照。元素 ID 是取自最近一次成功树的不透明字符串；对象门面在同一应用的多次 app 与 window 对象之间只保留一份当前快照，新的读取会替换它，读取失败会让上一份失效。不同元素可能出现重复的字符串，所以不要盲目复用旧 ID；元素操作也不会退化为指针输入或键盘输入。
- getAccessibilityTree(options?: { includeMenus?: boolean, details?: boolean, showDiff?: boolean, maxElements?: number, maxDepth?: number }) -> string — 为这一次读取设定节点数或深度上限。省略时使用提供方设置。includeMenus 展开菜单内容，details 附加标识符、原生边界与完整动作名，showDiff 只返回与上一份快照不同的部分。
- listActions(elementId: string) -> string[] — 列出元素声明的动作。
- getActionSchema(action: string) -> JSON Schema — 查询某个动作的参数 schema。
- invoke(elementId: string) -> ActionResult — 调用元素的默认动作；元素没有默认动作时 dispatched 为 false。
- performAction(elementId: string, action: string, argument?: JsonValue) -> ActionResult — 执行一个观察到的动作，可带一个直接 JSON 参数。
- setValue(elementId: string, value: JsonValue) -> ActionResult — 写控件的值。
- selectText(elementId: string, text: string, options?: { prefix?: string, suffix?: string, selectionType?: 'text' | 'cursor_before' | 'cursor_after' }) -> ActionResult — 选中某一次字面出现，或把光标放到它旁边，用相邻上下文消除歧义。

## 截图
截图要用显式指定的窗口。
- getScreenshot() -> Image — 把选定的窗口截成一张存储图片，含只读的 attachmentId、path、width、height。把选中的截图传给 inspect(...values) 展示；窗口 ID 从 window.windowId 取。

## 模拟鼠标
指针输入要用显式指定的窗口。在做坐标输入（包括相对坐标）之前，先取得覆盖该窗口的一次成功的 getAccessibilityTree 观察，或截取该窗口的截图。绝对像素坐标要求先有返回的截图。
- ${hoverSignature} -> { dispatched: boolean, foregroundChanged?: boolean | null, hoverRoute: 'accessibility' | 'system-pointer', systemPointerMoved: boolean } — 请求把鼠标移到目标处而不按键；检查 hoverRoute 与 systemPointerMoved，并且不要指望指针会自动复位。
- toggleMouse(mouseButton: 'left' | 'right' | 'middle', direction: 'down' | 'up') -> ActionResult — 在当前指针位置按下或松开指定的鼠标键，不移动指针。不接受坐标。按住的键要用 'up' 显式松开；相反的事件不会自动发送。
- click(target: string | [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', clickCount?: 1 | 2, modifiers?: Modifier[], holdMs?: number, relative?: boolean }) -> ActionResult — 点击元素 ID 或坐标点，或做一次左键双击；holdMs 控制每次按压的时长。
- scroll(options: { x: number, y: number, deltaLinesX: number, deltaLinesY: number, relative?: boolean }) -> ActionResult — 在某点滚动；增量为 -10 到 10 的整数且至少一个非零，正值显示上方或左侧的内容。
- drag(from: [number, number], to: [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', modifiers?: Modifier[], relative?: boolean }) -> ActionResult — 在同一窗口的两点之间拖动。

字符串目标是元素 ID；坐标目标是 [x, y]，默认是最近一次返回截图上的像素。带 relative: true 时，它们是 0 到 999 的整数千分数，基准是窗口的宽与高，取值来自当前 AX 观察或截图。左键支持一次或两次按压；右键与中键只支持一次。FOREGROUND_REQUIRED 表示先解释为什么需要前台，再显式激活目标并重新观察；激活永远不会自动发生。操作后读取新状态，并把 WINDOW_CHANGED、STALE_SNAPSHOT、SCREENSHOT_REQUIRED 视为必须先做所要求的新观察或新截图，然后才能重试。

## 模拟键盘
按平台不同，在 app 或 window 层级可用。
- typeText(text: string) -> ActionResult — 在应用当前焦点处输入字面文本；行尾会发送 Return，制表符会发送 Tab。
- paste(text: string, options?: { format?: 'text' | 'html' }) -> ActionResult — 通过应用的「粘贴」命令投递文本或 HTML，并在结束后恢复原先的剪贴板内容（除非另一写入方改动了它）；粘贴失败会直接报出，不会改用 typeText 顶替；PASTE_NOT_CONSUMED 表示重试之前先观察。
- pressKey(key: string, modifiers?: Modifier[]) -> ActionResult — 按下并释放一次完整按键。例如 pressKey('Tab', ['shift']) 或 pressKey('+')。按键名是平台定义的字符串。键与修饰键分开传，不要拼成一个和弦字符串。
- sendKeyEvent(key: string, direction: 'down' | 'up') -> ActionResult — 发送一次按下或抬起事件；key 接受单个按键名，修饰键也算。

click、drag 与 pressKey 是便捷操作；sendKeyEvent、mouseMove 与 toggleMouse 是原语操作。遇到复杂的动作组合时，把便捷操作拆成当前平台支持的原语操作序列。

原生工具使用 { method, params }：app 调用要带 appHandle，window 调用要带 windowId，元素路由要用 snapshotId 配 elementId。getAccessibilityTree 对应 getState；getWindow 没有原生方法；getWindows 对应 listWindows；getScreenshot 对应 screenshot；cua.getState 对应 listApps；其余命名操作使用同名方法。`

/** Add held-input behavior where the provider supplies native ownership and cleanup.
 * @param guidance - Provider instructions including the shared operation catalog.
 * @returns Instructions for a provider with held-input state support.
 */
export function withHeldInputGuidance(guidance: string): string {
  return guidance.replace('click、drag 与 pressKey 是便捷操作；', `sendKeyEvent 与 toggleMouse 发出的显式按下会跨程序、跨轮次保持按住，直到通过同一个目标显式抬起才释放。一次成功的 run_code 或 cua_run_code 之后，系统提醒会列出仍按住的按键与鼠标键、它们的目标与输入模式；一个都不剩时不加提醒。程序失败、收到取消、连接关闭与释放会按相反的分发顺序一起释放这些归属输入。DSH 停止之后，下一次 CUA 操作会先等待任何未完成的清理。已完成的 MCP 调用之间的客户端暂停是服务器观察不到的，因此输入可能仍处于按下状态。pressKey、typeText、click 与完整执行的 drag 都会在操作内部释放自己发送的输入。

click、drag 与 pressKey 是便捷操作；`)
}

/**
 * Describe the system-input option for a provider that declares the capability.
 * @param guidance Provider instructions including the shared operation catalog.
 * @returns The capability-specific signature and permission instructions.
 */
export function withSystemInputGuidance(guidance: string): string {
  const methods = new Set(['mouseMove', 'toggleMouse', 'click', 'drag', 'pressKey', 'sendKeyEvent'])
  const catalog = guidance.replace(/^- ([\w.]+)\(.*$/gm, (entry, method: string) => {
    if (!methods.has(method)) return entry
    const end = entry.indexOf(') -> ')
    if (end < 0) throw new Error(`System input guidance is missing the result separator for ${method}`)
    const signature = entry.slice(0, end)
    const extended = signature.includes('options:') || signature.includes('options?:')
      ? signature.replace(' }', ', useSystemInput?: boolean }')
      : `${signature}, options?: { useSystemInput?: boolean }`
    return extended + entry.slice(end)
  })
  return `${catalog}

只有当任务需要系统键盘或鼠标输入时，才传 useSystemInput: true。省略该选项或传 false 会用提供方的默认行为。启用审批时，第一次显式系统输入会请求权限；否则立即执行。有受支持的非系统操作能满足任务时，优先用它。审批询问会打断用户；批准或拒绝一直有效，直到本会话关闭或 DSH 重启。批准不会改变之后的调用：每一次系统操作都要传 true。用户关掉询问时，只有他们主动要求时才再问一次。等待未完成的请求结束。子代理不能请求系统输入。`
}
