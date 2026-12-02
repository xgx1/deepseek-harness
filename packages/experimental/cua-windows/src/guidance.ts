/** Platform setup guidance prefixed to the shared application and window instructions. */
import { COMMON_GUIDANCE } from '@deepseek-ai/dsh-cua/guidance'

/** Windows operation levels, application selectors, and input availability. */
export const PLATFORM_GUIDANCE = 'Windows：无障碍树操作只在 window 层级可用。模拟鼠标与模拟键盘输入都在 window 层级可用。支持的修饰键：ctrl、alt、shift、win。control 是 ctrl 的别名。按键与鼠标的按住都用桌面输入；按住期间让目标保持在前台，并通过同一个窗口释放。焦点变化之后，一次抬起会释放桌面输入而不会恢复焦点；原来的窗口可能收不到这个事件。'

const methodDetails = new Map<string, string>([
  ['cua.listApps', 'Windows 汇总当前 Windows 会话中符合条件的可见顶层窗口所对应的应用。'],
  ['cua.getApp', '接受 listApps 或 findApps 返回的精确 id，或一个已存在的绝对 .exe 路径。取得同意后，isRunning: false 的应用会被启动。应用窗口可能在启动后几秒才出现，也可能属于另一个应用 ID。稍等后刷新 getWindows；必要时用 listApps 或 findApps 定位并选择所属应用，再选它的窗口。'],
  ['cua.findApps', 'Windows 在 StartApps 列出的已安装应用中搜索。该列表可能不完整；若找不到某个应用，请用户提供它的位置。绝对 .exe 路径也可直接查询。'],
  ['app.launch', '单实例应用只可能激活它已有的实例。启动的实例可能关联到另一个应用 ID。'],
  ['getAccessibilityTree', '为这一次读取设定节点数或深度。Windows 接受 maxElements 从 1 到 10000、maxDepth 从 1 到 100。省略时使用提供方设置；maxDepth=1 只包含窗口根。若树被截断，选更窄的窗口或提高相应的上限。includeMenus 展开菜单内容。元素 ID 是 UI Automation 的 RuntimeId，格式为以斜杠分隔的整数字符串，例如 "12/345/6"。把完整字符串原样作为 elementId 传入。每个元素列出它支持的全部模式，而不是动作名。Disabled 是观察到的状态，不是禁止尝试操作的依据。'],
  ['listActions', '动作名是区分大小写的 Pattern.Action 形式，例如 "Invoke.Invoke"、"Toggle.Toggle"、"ExpandCollapse.Expand"。每个模式有一组已知的原生 UI Automation 操作，一个模式可以暴露多个动作。已知模式的操作可以直接用；需要确认暴露了哪些操作时再调用 listActions。查询类方法不会通过 performAction 暴露。'],
  ['invoke', '提供方会为已知模式选择默认动作。操作失败不会改用其它模式或模拟输入重试。'],
  ['paste', '把文本或 HTML 写入系统剪贴板，并向目标窗口发送 Ctrl+V。新的剪贴板内容会保留在原处。返回的是派发证据，而非目标已应用该内容的确认；继续之前先观察目标。失败会直接报出，不会改用 typeText 顶替。'],
  ['performAction', '使用精确的 Pattern.Action 名称。无参数操作省略 argument 或传 null。单个参数按其直接 JSON 值传入；多个参数用它们的原生名字作为对象的键传入。枚举值用其精确名称字符串。例如：await win.performAction(id, "Value.SetValue", "hello"); await win.performAction(id, "Window.SetWindowVisualState", "Normal"); await win.performAction(id, "Transform.Resize", { width: 800, height: 600 })。'],
])

/** Native operation instructions; the shared Host adds guidance for declared capabilities. */
export const GUIDANCE = `${PLATFORM_GUIDANCE}

${COMMON_GUIDANCE.replace(/^CuaAppInfo = .*$/m,
  '$& Windows 的应用 ID 是不透明选择符。把返回的 id 原样复制；不要用应用名或可执行文件名构造 ID。一个可执行文件承载多个应用时，必须使用返回的具体 id。Windows 记录中 identity 为 null。')
  .replace(/^- ([\w.]+)\(.*$/gm, (entry, method: string) => {
  const detail = methodDetails.get(method)
  if (!detail) return entry
  if (method === 'getAccessibilityTree' || method === 'paste') return `${entry.replace(/ — .*$/, '')} — ${detail}`
  return `${entry} ${detail}`
})}`
