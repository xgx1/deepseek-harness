/** Platform setup guidance prefixed to the shared application and window instructions. */
import { COMMON_GUIDANCE, PLATFORM_INPUT_NOTES } from '@deepseek-ai/dsh-cua/guidance'
import { InputGapConfig } from './input-gap.ts'
import type { Config } from './index.ts'

/** macOS operation levels, permissions, selectors, and native measurement units. */
export const PLATFORM_GUIDANCE = 'macOS：无障碍树操作在 app 或 window 层级可用。模拟键盘输入在 app 层级可用。模拟鼠标输入在 window 层级可用。pressKey、click 与 drag 接受 command、control（或 ctrl）、option（或 alt）、shift 与 fn；pressKey 还接受 cmd 表示 command。要操作表单（sheet）上的指针输入，先用 app.getWindow(id) 选择它的窗口 ID。窗口之外的菜单项用 app.invoke(id)。findApps 搜索 /Applications、/System/Applications 与 ~/Applications。用 Computer Use 权限页在系统设置里给辅助应用授予「辅助功能」与「屏幕录制」权限。原生窗口与 AX 边界使用 macOS point，而交付的截图带有自己的像素尺寸。show() 会在窗口原所属 Space 上恢复窗口而不抢占焦点；app.activate() 可能切换 Space。Stage Manager 可能呈现被缩减的窗口几何；在调用 app.activate() 或执行元素声明的 AXRaise 动作之前，先说明需要的前台步骤。'

function operationGuidance(treeAdvice: string, systemInput: boolean): string {
  const mouseGuidance = '对支持的文本范围优先用 selectText，对可拖动控件优先用普通窗口定向 drag。效果不明确时，先检查窗口状态再决定下一步操作。'
  const catalog = COMMON_GUIDANCE.replace(/^CuaAppInfo = .*$/m,
    '$& 在 macOS 上，identity 取自规范的应用包（bundle）路径。共享同一 id 的多个安装版本，请把非空 identity 原样传给 cua.getApp；要选择某个运行中实例，传 String(pid)（同一安装的多个实例可能共享 id 与 identity）。运行中记录含 pid，已停止记录不含 pid。')
    .replace('## 模拟鼠标\n', `## 模拟鼠标\n${systemInput ? '普通操作请留空 useSystemInput，即使已获批准也是如此。' : ''}${mouseGuidance}\n\n`)
    .replace(PLATFORM_INPUT_NOTES, '')
  const methodDetails = new Map<string, string>([
    ['app.activate', '应用已在前台时 dispatched 为 false。'],
    ['app.show', '已有可见窗口时不执行任何动作；否则恢复一个窗口或请求应用重新打开一个，返回的 windowId 可能是新的。'],
    ['window.show', '若所选窗口已关闭，调用 app.show() 并使用返回的 windowId。需要保持应用在前台时使用 app.activate()。'],
    ['cua.listApps', '每一行代表一个运行中的进程。'],
    ['cua.findApps', '每一行代表一个已安装的应用。'],
    ['sendKeyEvent', "例如 W down、D down、D up、W up。对普通按住的键重复发送 'down' 只会发送一次重复输入，不会新增按住状态。"],
    ['getAccessibilityTree', `传 showDiff: true 可获取带编号的树，再按顺序应用编辑：~ 更新一行、+ 插入一行、> 移动子树。位置后缀 ^P 表示 P 的首个子项（^root 表示首个根节点）；>S 表示放在兄弟项 S 之后。未锚定的 + 行按缩进继续插入（首个子女或下一个兄弟）。最后移除列出的 ID。输入时使用当前可操作的 ID；省略 showDiff 或传 false 则返回完整树。macOS 接受 maxElements 最大 100000、maxDepth 最大 512。若树被截断，下次读取时选更窄的窗口或提高所报告的上限。${treeAdvice} 只在该次观察仍然有效时使用文件里的元素 ID。`],
    ['mouseMove', '默认情况下 macOS 走无障碍悬停；若目标不支持悬停，则直接返回 HOVER_UNAVAILABLE 而不移动指针。'],
    ['toggleMouse', '在选定的前台窗口上按下。默认由窗口接收事件，即使释放在窗口之外也一样，操作系统层的按钮仍保持未按下。'],
    ['click', 'click 是 Window 方法：先用 const win = await app.getWindow(windowId) 选择窗口，再调用 win.click(target)。对后台控件的默认动作使用 app.invoke(id)；要对后台应用做鼠标点击，先调用 app.activate() 并重新读取目标。两种目标形式都会发送 mouse-down 与 mouse-up。click(id) 使用元素完整边界的中心；若该中心落在窗口之外，重新取 win.getScreenshot()，用截图像素对控件的可见部分调用 click([x, y])。后台应用即使 dispatched 为 true 也可能忽略这些事件。在输入或重试之前先验证预期效果。'],
  ])
  const systemDetails = systemInput ? new Map([
    ['sendKeyEvent', '系统级按下要求所选应用在前台；显式抬起时使用相同的 useSystemInput 值。'],
    ['mouseMove', '物理移动要求目标在前台且未被遮挡；说明必要的激活步骤，并重新观察目标。'],
    ['toggleMouse', '每次按下传 useSystemInput: true 可在同一窗口内同时按住多个系统按钮。抬起会使用该按钮保存的输入路径与窗口。此后物理移动即可产生拖动，包括你自己的鼠标移动。'],
    ['pressKey', '系统输入要求目标应用在前台，并把修饰键与主键经系统键盘队列发送，然后按相反顺序释放。'],
    ['drag', '省略 useSystemInput 或传 false 时，拖动直接发往窗口，不请求鼠标控制。系统输入要求目标在前台且未被遮挡，会按下要求的键盘修饰键，并在这些修饰键之前释放鼠标键（取消时也如此）。'],
    ['click', '传 useSystemInput: true 时，系统指针会移动到目标处，并在点击前后按下键盘修饰键（取消时同样释放）。'],
  ]) : undefined
  return `${PLATFORM_GUIDANCE}

${catalog.replace(/^- ([\w.]+)\(.*$/gm, (entry, method: string) => {
  const detail = methodDetails.get(method)
  return [entry, detail, systemDetails?.get(method)].filter(Boolean).join(' ')
})}`
}

const treeAdvice = {
  raw: '在常驻 PTC 中，用 const tree = await win.getAccessibilityTree() 抓取一棵大树。在内存里过滤它的行，或用 await tools.write({ file_path: path, content: tree }) 存成新的工作区文件。用 tools.grep({ path, pattern }) 搜索内容，并用 tools.read 读取匹配行附近。用 inspect 展示你需要的匹配。',
  standalone: '用 const tree = await win.getAccessibilityTree() 抓取一棵大树。在内存里过滤它的行，并用 inspect 展示你需要的匹配。必要时用 node:fs/promises 把它存成新的工作区文件，再用会话的文件工具搜索。',
}
const activityGuidance = '近期活动提示会标出另一个 agent 或外部输入最后一次出现在你观察过的窗口上的时间。你可以继续使用那个窗口；若下一步动作取决于你此前看到的内容，请重新检查它的状态。'

/**
 * Select operation guidance for the current macOS configuration.
 * @param kind - Program environment receiving the instructions.
 * @param activityEnabled - Whether this connection reports recent activity.
 * @param systemInput - Whether the profile exposes explicit system input.
 * @param inputGap - Per-action input scope, required quiet time and wait budget for this connection.
 * @returns Model-facing instructions for the configured operations.
 */
export function macosGuidance(kind: 'raw' | 'standalone', activityEnabled: boolean, systemInput = false,
  inputGap: Config['inputGap'] = InputGapConfig({})): string {
  function requirement(action: string, gap: Config['inputGap']['show']): string {
    const input = gap.events === 'keyboard' ? '键盘' : '桌面'
    return `- ${action} 要求连续 ${gap.quietForMs} ms 无${input}输入，最长等待 ${gap.maxWaitMs} ms。`
  }
  const waiting = [
    '派发之前，macOS 会检查一段静默期。若近期有输入，会按下述间隔再次检查并在截止时刻再检一次。',
    '',
    requirement('`show()`', inputGap.show),
    requirement('`activate()`', inputGap.activate),
  ]
  if (systemInput) waiting.push(`${requirement('带 `useSystemInput: true` 的操作', inputGap.useSystemInput)} 显式释放会跳过此检查。`)
  waiting.push('', 'USER_ACTIVE 表示辅助程序耗尽了等待预算且动作未派发。尽可能继续后台工作，或等用户停手后再重试。')
  const paragraphs = [operationGuidance(treeAdvice[kind], systemInput), waiting.join('\n')]
  if (activityEnabled) paragraphs.push(activityGuidance)
  return paragraphs.join('\n\n')
}

/** Native PTC operation instructions for the default configuration. */
export const GUIDANCE = macosGuidance('raw', true)

/** Standalone program instructions for the default configuration. */
export const PROGRAM_GUIDANCE = macosGuidance('standalone', true)
