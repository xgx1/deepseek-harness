/**
 * Layer 0 / Layer 1 protected prefix detection and LRU-bounded pinned-skills persistence.
 *
 * Layer 0 (cross-session static/baseline prefix, never compacted):
 * - leading `system/message`
 * - leading baseline `agent-instructions` (`source.baseline === true`)
 * - leading baseline `runtime-context`
 * - leading baseline `skill-catalog`
 *
 * Layer 1 (session-persistent loaded skills, placed strictly after Layer 0 and before summaries):
 * - `user/message` with `source.kind === 'pinned-skills'`
 * - soft token cap (default 120,000 tokens) with gentle LRU eviction.
 *
 * @module @deepseek-ai/dsh-compaction-basic/pinned-skills
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'

/** Default soft token cap for Layer 1 pinned skills prefix node. */
export const DEFAULT_PINNED_SKILLS_MAX_TOKENS = 120_000

/** Durable message source for the Layer 1 session-persistent pinned skills node. */
export interface PinnedSkillsSource {
  readonly kind: 'pinned-skills'
  readonly form: 'instructions'
  /** Pinned skill names in LRU order (oldest first, most recently loaded last). */
  readonly skills: readonly string[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'pinned-skills': PinnedSkillsSource
  }
}

/** One extracted `<skill_content>` block keyed by its unescaped skill name. */
export interface PinnedSkillEntry {
  readonly name: string
  readonly block: string
}

/** Result of merging newly loaded skills into the Layer 1 pinned-skills node. */
export interface PinnedSkillsMergeResult {
  readonly changed: boolean
  readonly entries: readonly PinnedSkillEntry[]
  readonly evicted: readonly string[]
  readonly sourceSeqs: readonly SessionSeq[]
  readonly message: UserMessage | undefined
}

const SKILL_CONTENT_RE = /<skill_content\s+name="([^"]+)">[\s\S]*?<\/skill_content>/g

function unescapeAttr(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/** Whether an event belongs to the contiguous Layer 0 baseline prefix. */
export function isLayer0PrefixEvent(event: SessionEvent): boolean {
  if (event.type === 'system/message') return true
  if (event.type !== 'user/message') return false
  const source = event.data.source as { kind: string; baseline?: boolean }
  if (source.kind === 'agent-instructions') return source.baseline === true
  if (source.kind === 'runtime-context') return true
  if (source.kind === 'skill-catalog') return true
  return false
}

/** Whether an event is a Layer 1 pinned-skills persistent prefix node. */
export function isPinnedSkillsEvent(event: SessionEvent): event is SessionEvent<'user/message'> {
  return event.type === 'user/message' && (event.data.source as { kind: string }).kind === 'pinned-skills'
}

/**
 * Return the first surface index eligible for compaction: skips contiguous Layer 0
 * baseline prefix nodes and any immediately following Layer 1 `pinned-skills` node.
 */
export function protectedPrefixEndIndex(
  session: Session,
  surfaceNodes: readonly SessionSeq[],
): number {
  let index = 0
  while (index < surfaceNodes.length) {
    // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
    const event = session.eventAt(surfaceNodes[index]!)
    if (event === undefined || !isLayer0PrefixEvent(event)) break
    index += 1
  }
  while (index < surfaceNodes.length) {
    // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
    const event = session.eventAt(surfaceNodes[index]!)
    if (event === undefined || !isPinnedSkillsEvent(event)) break
    index += 1
  }
  return index
}

/**
 * Locate an existing Layer 1 `pinned-skills` surface node immediately preceding `startSeq`,
 * or `undefined` when no Layer 1 node exists yet.
 */
export function findExistingPinnedSkillsSeq(
  session: Session,
  startSeq: SessionSeq,
): SessionSeq | undefined {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(startSeq)
  if (startIdx <= 0) return undefined
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const prevSeq = nodes[startIdx - 1]!
  // oxlint-disable-next-line typescript/no-deprecated
  const prevEvent = session.eventAt(prevSeq)
  return prevEvent !== undefined && isPinnedSkillsEvent(prevEvent) ? prevSeq : undefined
}

/** Extract `<skill_content name="...">...</skill_content>` blocks from text content blocks. */
export function extractSkillBlocksFromContent(content: readonly ContentBlock[]): PinnedSkillEntry[] {
  const entries: PinnedSkillEntry[] = []
  for (const block of content) {
    if (block.type !== 'text' || !block.text.includes('<skill_content')) continue
    SKILL_CONTENT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SKILL_CONTENT_RE.exec(block.text)) !== null) {
      const rawName = match[1]
      if (rawName === undefined || rawName.length === 0) continue
      entries.push({ name: unescapeAttr(rawName), block: match[0] })
    }
  }
  return entries
}

/** Scan a compacted range for newly loaded `<skill_content>` blocks in `tool/result` and `user/message` events. */
export function extractSkillsFromSpan(
  session: Session,
  seqs: readonly SessionSeq[],
): { entries: PinnedSkillEntry[]; sourceSeqs: SessionSeq[] } {
  const entries: PinnedSkillEntry[] = []
  const sourceSeqs: SessionSeq[] = []
  for (const seq of seqs) {
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    if (event === undefined) continue
    if (event.type !== 'tool/result' && event.type !== 'user/message') continue
    const derived = session.deriveEventMessage(event)
    if (derived === null || !('content' in derived) || !Array.isArray(derived.content)) continue
    const found = extractSkillBlocksFromContent(derived.content)
    if (found.length === 0) continue
    sourceSeqs.push(seq)
    entries.push(...found)
  }
  return { entries, sourceSeqs }
}

function estimatePinnedEntriesTokens(entries: readonly PinnedSkillEntry[]): number {
  if (entries.length === 0) return 0
  const text = entries.map(entry => entry.block).join('\n\n')
  return ROLE_OVERHEAD + estimateContent([{ type: 'text', text }])
}

/** Build the immutable Layer 1 `pinned-skills` user message for the given entries. */
export function buildPinnedSkillsMessage(entries: readonly PinnedSkillEntry[]): UserMessage {
  const text = entries.length > 0
    ? entries.map(entry => entry.block).join('\n\n')
    : '<!-- pinned-skills: empty -->'
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'pinned-skills',
      form: 'instructions',
      skills: entries.map(entry => entry.name),
    },
  })
}

/** Format the 1-line eviction notice attached near the compaction summary when old skills are evicted. */
export function formatPinnedSkillEvictionNotice(evicted: readonly string[]): string {
  return `已从持久前缀区卸载旧技能 ${evicted.join('、')}，如需再用可重新调用 skill 工具加载。`
}

/**
 * Merge newly loaded skills from the compacted span into any existing Layer 1 pinned-skills
 * node, deduplicating by skill name (refreshing recency) and applying gentle LRU eviction
 * only when total pinned tokens exceed `maxTokens`.
 */
export function mergePinnedSkills(
  session: Session,
  existingPinnedSeq: SessionSeq | undefined,
  shadowedSeqs: readonly SessionSeq[],
  maxTokens: number,
): PinnedSkillsMergeResult {
  const existingEntries: PinnedSkillEntry[] = []
  if (existingPinnedSeq !== undefined) {
    // oxlint-disable-next-line typescript/no-deprecated
    const existingEvent = session.eventAt(existingPinnedSeq)
    const existingMessage = existingEvent !== undefined ? session.deriveEventMessage(existingEvent) : null
    if (existingMessage !== null && 'content' in existingMessage && Array.isArray(existingMessage.content)) {
      existingEntries.push(...extractSkillBlocksFromContent(existingMessage.content))
    }
  }

  const { entries: newlyLoaded, sourceSeqs } = extractSkillsFromSpan(session, shadowedSeqs)
  if (newlyLoaded.length === 0 && estimatePinnedEntriesTokens(existingEntries) <= maxTokens) {
    return { changed: false, entries: existingEntries, evicted: [], sourceSeqs: [], message: undefined }
  }

  // LRU order: oldest first, most recently loaded/referenced at tail.
  const ordered: PinnedSkillEntry[] = [...existingEntries]
  for (const incoming of newlyLoaded) {
    const existingIndex = ordered.findIndex(entry => entry.name === incoming.name)
    if (existingIndex >= 0) ordered.splice(existingIndex, 1)
    ordered.push(incoming)
  }

  const evicted: string[] = []
  while (ordered.length > 0 && estimatePinnedEntriesTokens(ordered) > maxTokens) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const oldest = ordered.shift()!
    evicted.push(oldest.name)
  }

  const same = ordered.length === existingEntries.length
    && ordered.every((entry, idx) => {
      const prev = existingEntries[idx]
      return prev !== undefined && entry.name === prev.name && entry.block === prev.block
    })
  if (same && evicted.length === 0) {
    return { changed: false, entries: ordered, evicted: [], sourceSeqs: [], message: undefined }
  }

  return {
    changed: true,
    entries: ordered,
    evicted,
    sourceSeqs,
    message: ordered.length > 0 || existingPinnedSeq !== undefined ? buildPinnedSkillsMessage(ordered) : undefined,
  }
}
