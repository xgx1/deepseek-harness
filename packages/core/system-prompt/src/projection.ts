/** Committed system sections and pending compaction recovery folded from the Session log. */

import { z } from 'zod'
import type { SystemMessage, TextBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Effective instructions contributed by one source. */
export interface CommittedSection {
  readonly name: string
  readonly order: number
  readonly text: string
}

/** Committed system instructions recovered from the Session log. */
export interface SectionAdmissions {
  readonly sections: readonly CommittedSection[]
  readonly complete: boolean
  /** Whether a compaction that shadowed a system message or a legacy system message still requires a full reset. */
  readonly needsRebuild: boolean
  /** Active `system/message` surface seqs currently intact on the session surface. */
  readonly systemSeqs: readonly number[]
}

const stateSchema: z.ZodType<SectionAdmissions> = z.object({
  sections: z.array(z.object({ name: z.string(), order: z.number(), text: z.string() })),
  complete: z.boolean(),
  needsRebuild: z.boolean(),
  systemSeqs: z.array(z.number()),
})

function emptyState(): SectionAdmissions {
  return { sections: [], complete: false, needsRebuild: false, systemSeqs: [] }
}

function textAt(message: SystemMessage, index: number): string {
  // Session validates persisted indices; same-process writers construct text-only records.
  return (message.content[index] as TextBlock).text
}

function sameSeqs(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((seq, index) => seq === b[index])
}

function apply(state: SectionAdmissions, event: SessionEvent): SectionAdmissions {
  // Optional producers extend the event map; this fold only needs their event name.
  const eventType: string = event.type
  if (eventType === 'compaction/summary') {
    const data = event.data as {
      shadowedSeqs?: readonly number[]
      shadowedRange?: { start: number; end: number }
    }
    const shadows = (seq: number): boolean => {
      if (Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.length > 0) {
        return data.shadowedSeqs.includes(seq)
      }
      if (data.shadowedRange !== undefined) {
        return seq >= data.shadowedRange.start && seq <= data.shadowedRange.end
      }
      return true
    }
    // Only trigger a system prompt rebuild when compaction actually shadowed a committed system/message
    // (or when no intact system/message seq is tracked yet).
    const shadowedAny = state.systemSeqs.length === 0 || state.systemSeqs.some(shadows)
    if (!shadowedAny) return state
    const remaining = state.systemSeqs.filter(seq => !shadows(seq))
    if (state.needsRebuild && sameSeqs(remaining, state.systemSeqs)) return state
    return { ...state, needsRebuild: true, systemSeqs: remaining }
  }
  if (event.type !== 'system/message') return state

  const message = event.data.message
  const source = message.source
  const op = event.surfaceOp
  const surviving = op === 'append'
    ? state.systemSeqs
    : state.systemSeqs.filter(seq => seq < op.startSeq || seq > op.endSeq)
  const isClearingReplacement = op !== 'append' && message.content.length === 0 && !source.reset && (source.sections?.length ?? 0) === 0
  const nextSystemSeqs = isClearingReplacement ? surviving : [...surviving, event.seq]
  // Earlier releases, format migrations, and importers write whole prompts or placeholders without sections.
  if (source.sections === undefined) {
    return { sections: [], complete: false, needsRebuild: true, systemSeqs: nextSystemSeqs }
  }
  if (!source.reset && source.sections.length === 0) {
    return sameSeqs(nextSystemSeqs, state.systemSeqs) ? state : { ...state, systemSeqs: nextSystemSeqs }
  }
  const sections = new Map((source.reset ? [] : state.sections).map(section => [section.name, section]))
  for (const section of source.sections) {
    if (section.state === 'retired') sections.delete(section.name)
    else {
      sections.set(section.name, { name: section.name, order: section.order, text: textAt(message, section.contentIndex) })
    }
  }
  return {
    sections: [...sections.values()],
    complete: source.complete === true,
    // Only the reset that ends a rebuild is written while one is pending.
    needsRebuild: source.reset ? false : state.needsRebuild,
    systemSeqs: nextSystemSeqs,
  }
}

/** Host-only effective sections, owned by the system-prompt service. */
export const sectionAdmissionsDefinition: ProjectionDefinition<'systemSections', SectionAdmissions> = {
  key: 'systemSections',
  stateVersion: 5,
  stateSchema,
  init: emptyState,
  apply,
}
