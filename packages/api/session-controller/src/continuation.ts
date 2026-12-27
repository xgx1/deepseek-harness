/** Constant-size continuation eligibility over the complete durable Session. */
import type {} from './types.ts'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import { z } from 'zod'

const endingSchema = z.number().int().nonnegative().transform(brandNumber<SessionSeq>).nullable()
const stateSchema = z.object({
  admitted: z.boolean(),
  ending: endingSchema,
})

/** Continuation facts over recorded user messages and empty retry messages. */
export type ContinuationState = z.infer<typeof stateSchema>

const EMPTY: ContinuationState = { admitted: false, ending: null }

/** Eligibility requires an ended turn that recorded a qualifying message in this Session. */
export const continuationProjectionDefinition = {
  key: 'conversationContinuation',
  stateVersion: 6,
  stateSchema,
  init: (): ContinuationState => EMPTY,
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start':
        return EMPTY
      case 'user/message':
        return !state.admitted && event.surfaceOp === 'append'
          && (event.data.source.kind === 'retry'
            ? event.data.content.length === 0
            : event.data.content.length > 0)
          ? { ...state, admitted: true } : state
      case 'turn/end':
        return state.admitted ? { admitted: false, ending: event.seq } : EMPTY
      default:
        return state
    }
  },
  wire: {
    viewSchema: endingSchema,
    view: (state: ContinuationState) => state.ending,
  },
} satisfies ProjectionDefinition<'conversationContinuation', ContinuationState>
