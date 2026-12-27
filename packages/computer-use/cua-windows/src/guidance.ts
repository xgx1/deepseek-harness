/** Platform setup guidance prefixed to the shared application and window instructions. */
import { COMMON_GUIDANCE, PLATFORM_INPUT_NOTES } from '@deepseek-ai/dsh-cua/guidance'
import { InputGapConfig } from './input-gap.ts'
import type { Config } from './index.ts'

/** Windows operation levels, application selectors, and input availability. */
export const PLATFORM_GUIDANCE = 'Windows：无障碍树操作只在 window 层级可用。模拟鼠标与模拟键盘输入都在 window 层级可用。支持的修饰键：ctrl、alt、shift、win。control 是 ctrl 的别名。'

const methodDetails = new Map<string, string>([
  ['mouseMove', '在 Windows 上，窗口定向的 moveBy 使用物理像素并自动计入目标窗口的 DPI。每次移动都从客户区中心开始，并限制在客户区边缘之内。'],
  ['cua.listApps', 'Windows 汇总当前 Windows 会话中符合条件的可见顶层窗口所对应的应用。'],
  ['cua.getApp', '接受 listApps 或 findApps 返回的精确 id，或一个已存在的绝对 .exe 路径。取得同意后，isRunning: false 的应用会被启动。应用窗口可能在启动后几秒才出现，也可能属于另一个应用 ID。稍等后刷新 getWindows；必要时用 listApps 或 findApps 定位并选择所属应用，再选它的窗口。'],
  ['cua.findApps', 'Windows 在 StartApps 列出的已安装应用中搜索。该列表可能不完整；若找不到某个应用，请用户提供它的位置。绝对 .exe 路径也可直接查询。'],
  ['app.launch', '单实例应用只可能激活它已有的实例。启动的实例可能关联到另一个应用 ID。'],
  ['getAccessibilityTree', '为这一次读取设定节点数或深度。Windows 接受 maxElements 从 1 到 10000、maxDepth 从 1 到 100。省略时使用提供方设置；maxDepth=1 只包含窗口根。若树被截断，选更窄的窗口或提高相应的上限。includeMenus 展开菜单内容。元素 ID 是 UI Automation 的 RuntimeId，格式为以斜杠分隔的整数字符串，例如 "12/345/6"。把完整字符串原样作为 elementId 传入。每个元素列出它支持的全部模式，而不是动作名。Disabled 是观察到的状态，不是禁止尝试操作的依据。'],
  ['listActions', '动作名是区分大小写的 Pattern.Action 形式，例如 "Invoke.Invoke"、"Toggle.Toggle"、"ExpandCollapse.Expand"。每个模式有一组已知的原生 UI Automation 操作，一个模式可以暴露多个动作。已知模式的操作可以直接用；需要确认暴露了哪些操作时再调用 listActions。查询类方法不会通过 performAction 暴露。'],
  ['invoke', '提供方会为已知模式选择默认动作。操作失败不会改用其它模式或模拟输入重试。'],
  ['typeText', '在应用当前焦点处输入字面文本。按 UTF-16 代码单元逐个发送文本；代理对与多码点字符或序列可能不受支持，目标程序也可能不会响应换行符或其它控制字符。'],
  ['paste', '把文本或 HTML 写入系统剪贴板，覆盖原有内容且不恢复，然后按粘贴约定把 Ctrl+V 发往目标窗口。'],
  ['performAction', '使用精确的 Pattern.Action 名称。无参数操作省略 argument 或传 null。单个参数按其直接 JSON 值传入；多个参数用它们的原生名字作为对象的键传入。枚举值用其精确名称字符串。例如：await win.performAction(id, "Value.SetValue", "hello"); await win.performAction(id, "Window.SetWindowVisualState", "Normal"); await win.performAction(id, "Transform.Resize", { width: 800, height: 600 })。'],
])

const backgroundInputNotes = `Windows 通过 PostMessage 发送后台键盘与鼠标输入。已知限制：
- 由于无法使用 AttachThreadInput，模拟键盘不支持 UWP 应用。
- 受 PostMessage 限制，修饰键与组合键可能不可靠。
- 模拟鼠标不支持启用了 EnableMouseInPointer 的 UI 框架（包括 UWP、WPF 与 WinUI）；基于 Chromium 的应用已知可用。`
const systemInputNotes = `传 useSystemInput: true 时，moveBy 会把 [dx, dy] 直接传给 SendInput。鼠标速度与加速设置可能影响实际距离。目标窗口必须位于前台。即使光标被锁定，非零输入也会报告 systemPointerMoved。已知限制：
- 操作中途用户切换焦点时，目标可能收不到输入。
- 启用了原始输入（Raw Input）的游戏不会处理 SendInput。`

const catalog = `${COMMON_GUIDANCE.replace(/^CuaAppInfo = .*$/m,
  '$& Windows 的应用 ID 是不透明选择符。把返回的 id 原样复制；不要用应用名或可执行文件名构造 ID。一个可执行文件承载多个应用时，必须使用返回的具体 id。Windows 记录中 identity 为 null。')
  .replace(/^- ([\w.]+)\(.*$/gm, (entry, method: string) => {
    const detail = methodDetails.get(method)
    if (!detail) return entry
    if (method === 'getAccessibilityTree' || method === 'typeText' || method === 'paste') return `${entry.replace(/ — .*$/, '')} — ${detail}`
    return `${entry} ${detail}`
  })}

## Platform rules

${PLATFORM_GUIDANCE}`

/**
 * Describes the Windows input routes available to the model.
 * @param systemInput Whether the profile allows explicit system input.
 * @param inputGap Per-action quiet interval, wait budget and input events for this connection.
 * @param activityEnabled Whether this connection reports activity on observed windows.
 * @returns Windows operation instructions for the available input routes.
 */
export function windowsGuidance(systemInput: boolean, inputGap: Config['inputGap'] = InputGapConfig({}), activityEnabled = true): string {
  const notes = systemInput ? `${backgroundInputNotes}\n${systemInputNotes}` : backgroundInputNotes
  function requirement(action: string, gap: Config['inputGap']['activate']): string {
    const input = gap.events === 'keyboard' ? 'keyboard' : 'desktop'
    return `- ${action} requires ${gap.quietForMs} ms without ${input} input and waits up to ${gap.maxWaitMs} ms.`
  }
  const waiting = [
    'Before dispatch, Windows checks for a quiet interval. If input is recent, it checks again at the interval shown below and once at the deadline.',
    '',
  ]
  if (inputGap.show === 'off') waiting.push('- `show()` does not wait for an input gap.')
  else waiting.push(requirement('`show()`', inputGap.show))
  waiting.push(requirement('`activate()`', inputGap.activate),
    requirement('A Windows `typeText()`, `paste()` or `scroll()` call', inputGap.useSystemInput))
  if (systemInput) waiting.push(`${requirement('An action using `useSystemInput: true`', inputGap.useSystemInput)} Explicit releases skip this check.`)
  waiting.push('', 'Application launch uses the activate() policy because Windows may bring the application to the foreground.',
    'USER_ACTIVE means the helper exhausted the wait budget and the action was not dispatched. Continue with background work if possible, or wait for the user before retrying.')
  const paragraphs = [catalog.replace(PLATFORM_INPUT_NOTES, `${notes}\n\n`), waiting.join('\n')]
  if (activityEnabled) paragraphs.push('After you read or act on a window, a notice identifies the first subsequent interaction by another agent or external input during its watch interval. Check the window before using an earlier observation.')
  return paragraphs.join('\n\n')
}

/** Windows instructions with system input requests blocked. */
export const GUIDANCE = windowsGuidance(false)
