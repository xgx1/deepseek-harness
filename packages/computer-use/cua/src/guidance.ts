/** Shared model instructions for native application and window operations. */
import { MOTION_DESCRIPTION } from './protocol.ts'

const hoverSignature = 'mouseMove(target: string | [number, number], options?: { normalized?: boolean, moveBy?: true })'

/** System-prompt section that carries the CUA operation guidance for one Agent. */
export const CUA_PROMPT_SECTION_NAME = 'computer-use:dsh-cua'

/** Dedicated slot for platform-specific simulated-input notes; providers replace it with their own text or an empty string. */
export const PLATFORM_INPUT_NOTES = '{platform-input-notes}'

const systemInputApproval = '系统键盘或鼠标输入是打断程度最高的选项（级别 1）。只有当打断更少的操作无法完成任务时，才传 useSystemInput: true。省略该选项或传 false 会用提供方的默认行为。启用审批时，第一次显式系统输入会请求权限；否则立即执行。审批询问会打断用户；批准或拒绝一直有效，直到本会话关闭或 DSH 重启。批准不会改变之后的调用：每一次系统操作都要传 true。用户关掉询问时，只有他们主动要求时才再问一次。等待未完成的请求结束。子代理不能请求系统输入。'

function disruptionGuidance(systemInput: boolean): string {
  return `Computer Use 操作按打断程度分为四级：

1. **级别 1 — 系统输入。** 操作使用系统鼠标或键盘，可能打断用户自己的输入。${systemInput ? '你可以请求系统输入。' : '用户已在 Computer Use 设置中禁用系统输入，因此你不能请求它。'}
2. **级别 2 — 前台焦点。** 激活目标应用会从用户当前窗口抢走焦点，不会触发审批提示。
3. **级别 3 — 后台窗口恢复。** 恢复最小化窗口会改变桌面布局而不抢占焦点，其它窗口仍可能遮挡它。
4. **级别 4 — 无打断。** 操作在后台执行，不恢复窗口、不抢焦点、也不使用系统鼠标或键盘。

使用能完成任务的最低打断级别操作。从后台开始。当前无障碍树里的控件若已有你需要的默认动作，优先用 invoke(id) 而不是 click(id) 或坐标点击；invoke 通常不需要激活应用，也从不移动指针。若最小化窗口必须可见，用 window.show() 在后台恢复它（级别 3）并检查状态。只在操作确实需要前台时再调用 app.activate()（级别 2），且先向用户说明焦点变化。`
}

const defaultDisruptionGuidance = disruptionGuidance(false)

/** Async method catalog with consent and observation rules, grouped by observation, mouse, and keyboard. */
export const COMMON_GUIDANCE = `用 cua 观察并操作原生应用。始终先用 cua.getCapabilities() 确认当前平台是否提供某个具体 API；它报告的可用性优先于本说明中的可用性表述。所有方法都是异步的。操作只报告「已派发」的证据，不代表效果已被验证。若 sessionLocked 为 true，或某次操作返回 SESSION_LOCKED，立即停止界面操作并请用户解锁桌面会话；返回 null 或未知时，先确认存在可用且已解锁的桌面会话。cua.getApp 会请求用户同意；若访问被拒绝或撤销，在该用户明确允许新请求之前停止使用这个应用，绝不要绕过拒绝，也不要换用其它工具来规避。没有新的观察就不要重放不确定的输入。

${defaultDisruptionGuidance}

调用 inspect(...values) 展示选定的观察结果。

签名展示的是 await 之后解析出的返回值。ActionResult = { dispatched: boolean, foregroundChanged?: boolean | null }；未采样时省略 foregroundChanged，采样不可用时为 null。JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }；数字必须是有限值。App 是应用对象，含只读的 app.appHandle: string（不透明），以及下面列出的 app 层级方法。Window 是窗口对象，含只读的 window.windowId: string，以及下面列出的 window 层级方法。窗口 ID 是提供方发放的不透明字符串，必须原样保留。

CuaAppInfo = { id: string, displayName: string, identity: string | null, isRunning: boolean, pid?: number }。把 id 原样传给 cua.getApp。对共享同一个 id 的条目，把 identity 原样传入，或在可用时传 String(pid)，以选中预期的那个条目。

支持的修饰键名称取决于平台与操作，见平台指南。

准备与发现：
- cua.getCapabilities() -> { platform: string, permissions: { accessibility: boolean, screenRecording: boolean }, appLevelAccessibility: boolean, systemInput: boolean, keyboard: ('app' | 'window')[], sessionLocked: boolean | null, methods: string[], coordinateSpace: 'screenshot-pixels', browser: false } — 在不请求任何权限的前提下检查它报告的 permissions、sessionLocked、methods 与 keyboard 作用域。
- cua.listApps() -> CuaAppInfo[] — 列出提供方暴露的运行中应用。
- cua.findApps(query: string | null) -> CuaAppInfo[] — query 是对可发现应用（含已停止的应用）做部分匹配的搜索字符串；发现不会启动应用。传空字符串或 null 可列出全部可发现应用，不设匹配数上限。非空 query 匹配过多时会直接拒绝，而不是截断。仅含空白的 query 会被拒绝；字符串不做 trim。响应大小与操作时长限制仍然生效。
- cua.getState() -> { apps: CuaAppInfo[], browsers: [] } — 返回 listApps() 的运行中应用列表，并附带一个空的浏览器列表。
- cua.getApp(selector: string) -> App — 用返回的 id 或非空 identity，或在支持的平台上用精确名称、bundle ID 或绝对路径选择应用，返回时不读取 AX，也不激活窗口。若应用尚未运行，会隐式调用 launch() 在后台启动它。
- app.getWindows() -> { windowId: string, appName: string, title: string, bounds: { x: number, y: number, width: number, height: number }, isOnScreen: boolean, onCurrentSpace: boolean | null }[] — 枚举窗口及其全局原生边界；onCurrentSpace 为 null 表示所属 Space 未知。
- app.getWindow(windowId: string) -> Window — 用 getWindows 返回的 ID 选择窗口，不读取 AX。使用目标应用的 ID；窗口校验遵循平台规则。
- app.launch() -> ActionResult — 仅当任务确实需要新的应用实例时才使用。要操作 cua.getApp() 选中的应用，直接使用返回的 App 对象（例如调用 app.getWindows()）。
- app.activate() -> ActionResult — 请求显式把应用切到前台；只在确实需要前台访问时使用。
- app.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — 显示一个应用窗口，并用返回的 windowId 选择它。
- window.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — 显示指定的这个窗口。

## 无障碍树
按平台不同，在 app 或 window 层级可用。

使用元素 ID 之前必须先显式读取 getAccessibilityTree。选择与截图不会读取或替换当前的无障碍快照。元素 ID 是来自最近一次成功树的不透明字符串；对象门面在重复获取的 app 与 window 对象之间为每个应用维护一份当前快照，新读取会替换它，失败的读取会使前一份失效。相同字符串可能对应不同元素，所以不要盲目复用旧 ID；元素操作也不会回退成指针输入或打字。
- getAccessibilityTree(options?: { includeMenus?: boolean, details?: boolean, showDiff?: boolean, maxElements?: number, maxDepth?: number }) -> string — 为这一次读取设定节点数或深度。省略上限时用提供方设置。includeMenus 展开菜单内容；details 附加标识符、原生边界与完整动作名。
- listActions(elementId: string) -> string[] — 列出元素暴露的可用动作名。
- getActionSchema(action: string) -> JSON Schema — 查询某个动作的参数结构。
- invoke(elementId: string) -> ActionResult — 触发元素的默认动作；没有默认动作时 dispatched 为 false。
- performAction(elementId: string, action: string, argument?: JsonValue) -> ActionResult — 执行观察到的动作，可带一个直接 JSON 参数。
- setValue(elementId: string, value: JsonValue) -> ActionResult — 写入控件值。
- selectText(elementId: string, text: string, options?: { prefix?: string, suffix?: string, selectionType?: 'text' | 'cursor_before' | 'cursor_after' }) -> ActionResult — 选中该字面文本的一次出现，或在它旁边放置光标，用相邻上下文消除歧义。

## 截图
截图要用显式指定的窗口。
- getScreenshot() -> Image — 把选定的窗口截成一张存储图片，含只读的 attachmentId、path、width、height。把选中的截图传给 inspect(...values) 展示；窗口 ID 从 window.windowId 取。

## 模拟鼠标
指针输入要用显式指定的窗口。像素坐标要求先有截图。归一化坐标要求先有覆盖该窗口的 getAccessibilityTree 观察或截图。
- ${hoverSignature} -> { dispatched: boolean, foregroundChanged?: boolean | null, hoverRoute: 'accessibility' | 'system-pointer' | 'window-message', systemPointerMoved: boolean } — 传 moveBy: true 时不需要截图或无障碍树。${MOTION_DESCRIPTION} hoverRoute 标识投递路径。systemPointerMoved 报告请求的指针移动，不是最终位置。后续调用不会复位指针。
- toggleMouse(mouseButton: 'left' | 'right' | 'middle', direction: 'down' | 'up') -> ActionResult — 在当前指针位置按下或松开指定的鼠标键，不移动指针。不接受坐标。发送 'up' 可立即松开按住的键。
- click(target: string | [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', clickCount?: 1 | 2, modifiers?: Modifier[], holdMs?: number, normalized?: boolean }) -> ActionResult — 点击元素 ID 或坐标点，或执行一次左键双击；holdMs 控制每次按压的时长。
- scroll(options: { x: number, y: number, deltaLinesX: number, deltaLinesY: number, normalized?: boolean }) -> ActionResult — 在某点滚动；增量为 -10 到 10 的整数且至少一个非零，正值显示上方或左侧的内容。
- drag(from: [number, number], to: [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', modifiers?: Modifier[], normalized?: boolean }) -> ActionResult — 在同一窗口的两点之间拖动。

字符串目标是元素 ID；坐标目标是 [x, y]，默认是最近一次返回截图上的像素。带 normalized: true 时，它们是 0 到 999 的整数千分数，基准是窗口的宽与高，取值来自当前 AX 观察或截图。左键支持一次或两次按压；右键与中键只支持一次。遇到 FOREGROUND_REQUIRED 时，先检查无障碍动作能否在后台完成任务；若确实需要前台输入，先说明原因，调用 app.activate() 并重新观察。WINDOW_OBSCURED 表示目标点被其它窗口或系统界面遮挡；不要重复同一输入，按错误给出的替代方案处理。操作后读取新状态，并把 WINDOW_CHANGED、STALE_SNAPSHOT、SCREENSHOT_REQUIRED 视为必须先做所要求的新观察或新截图，然后才能重试。

## 模拟键盘
按平台不同，在 app 或 window 层级可用。
- typeText(text: string) -> ActionResult — 在应用当前焦点处输入字面文本；行尾会发送 Return，制表符会发送 Tab。
- paste(text: string, options?: { format?: 'text' | 'html' }) -> ActionResult — 通过应用的「粘贴」命令投递文本或 HTML，并在结束后恢复原先的剪贴板内容（除非另一写入方改动了它）；粘贴失败会直接报出，不会改用 typeText 顶替；PASTE_NOT_CONSUMED 表示重试之前先观察。
- pressKey(key: string, modifiers?: Modifier[]) -> ActionResult — 按下并释放一次完整按键。例如 pressKey('Tab', ['shift']) 或 pressKey('+')。按键名是平台定义的字符串。键与修饰键分开传，不要拼成一个和弦字符串。
- sendKeyEvent(key: string, direction: 'down' | 'up') -> ActionResult — 发送一次按下或抬起事件；key 接受单个按键名，修饰键也算。

${PLATFORM_INPUT_NOTES}click、drag 与 pressKey 是便捷操作；sendKeyEvent、mouseMove 与 toggleMouse 是原语操作。遇到复杂的动作组合时，把便捷操作拆成当前平台支持的原语操作序列。`

/** Add held-input behavior where the provider supplies native ownership and cleanup.
 * @param guidance - Provider instructions including the shared operation catalog.
 * @returns Instructions for a provider with held-input state support.
 */
export function withHeldInputGuidance(guidance: string): string {
  return guidance.replace('click、drag 与 pressKey 是便捷操作；', `sendKeyEvent 与 toggleMouse 发出的显式按下会跨程序、跨轮次保持按住，直到通过同一个目标显式抬起才释放。一次成功的 run_code 或 cua_run_code 之后，系统提醒会列出仍按住的按键与鼠标键、它们的目标与输入模式；一个都不剩时不加提醒。程序失败、收到取消、连接关闭与释放会按相反的分发顺序一起释放这些归属输入。DSH 停止之后，下一次 CUA 操作会先等待任何未完成的清理。已完成的 MCP 调用之间的客户端暂停是服务器观察不到的，因此输入可能仍处于按下状态。pressKey、typeText、click 与完整执行的 drag 都会在操作内部释放自己发送的输入。

click、drag 与 pressKey 是便捷操作；`)
}

/**
 * Describe the system-input option for a provider whose capabilities declare `systemInput: true`.
 * @param guidance - Provider instructions including the shared operation catalog.
 * @returns Instructions with `useSystemInput` documented on every supported method signature.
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
    const motion = method === 'mouseMove' ? ' 用 moveBy 时，useSystemInput 要与按住的鼠标键保持一致。' : ''
    return extended + entry.slice(end) + motion
  })
  if (catalog.includes(defaultDisruptionGuidance)) {
    return catalog.replace(defaultDisruptionGuidance, `${disruptionGuidance(true)}\n\n${systemInputApproval}`)
  }
  return `${catalog}\n\n${systemInputApproval}`
}
