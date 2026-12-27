/** Complete-log continuation projection, including recovery and publication. */
import { Context } from '@deepseek-ai/cordis'
import { type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { checkpointRowsOf, createLiveSession, MemorySessionDataService, restoreCheckpoint } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session/types'
import { expect, it, onTestFinished, vi } from 'vitest'

import { continuationProjectionDefinition as definition } from '../src/continuation.ts'
import { paginate } from '../src/history.ts'
import { continuationTurn as turn } from '../../../client/ui-conversation/tests/continuation-fixture.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'task-manager': { kind: 'task-manager' }
  }
}

const failed = (code: string): TurnEndReason => ({ kind: 'error', error: { code, message: code } })
function fold(events: readonly SessionEvent[]) {
  return events.reduce((state, event) => definition.apply(state, event), definition.init())
}
const events = (reason: TurnEndReason) => turn(reason).map(entry => entry.event)

it.each(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS',
  'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'UNKNOWN_MODEL',
  'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'TOOL_ACTIVATION_FAILED', 'MALFORMED_RESPONSE', 'PI_AI_ERROR', 'UNKNOWN'])(
  'offers a manual new turn after %s independently of automatic recovery', (code) => {
    expect(definition.wire.view(fold(events(failed(code))))).toBe(5)
  },
)
it.each<[string, TurnEndReason]>([
  ['completed', { kind: 'completed' }], ['max-tokens', { kind: 'max-tokens' }], ['blocked', { kind: 'blocked' }],
  ['interrupted', { kind: 'interrupted' }], ['forked', { kind: 'forked' }],
  ['aborted by user', { kind: 'aborted', reason: { kind: 'user' } }],
  ['aborted by parent', { kind: 'aborted', reason: { kind: 'parent' } }],
  ['aborted by hook', { kind: 'aborted', reason: { kind: 'hook', reason: 'stop' } }],
  ['aborted by disposal', { kind: 'aborted', reason: { kind: 'disposed' } }],
  ['aborted with legacy cause', { kind: 'aborted', reason: { kind: 'legacy' } }],
])('offers a manual new turn after a turn ending %s', (_label, reason) => {
  expect(definition.wire.view(fold(events(reason)))).toBe(5)
})

it('records any appended non-empty message source in the current turn', () => {
  const base = events(failed('TIMEOUT'))
  expect(fold(base.filter(event => event.type !== 'user/message')).ending).toBeNull()
  const user = base.find(event => event.type === 'user/message')!
  const replacement: SessionEvent<'user/message'> = { ...user,
    surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(1) },
  }
  expect(fold(base.map(event => event === user ? replacement : event)).ending).toBeNull()
  const taskManager: SessionEvent<'user/message'> = { ...user, data: createUserMessage({
    content: [{ type: 'text', text: 'task prompt' }], source: { kind: 'task-manager' },
  }) }
  expect(fold(base.map(event => event === user ? taskManager : event)).ending).toBe(5)
  const emptyHuman: SessionEvent<'user/message'> = { ...user, data: createUserMessage({
    content: [], source: { kind: 'user' },
  }) }
  expect(fold(base.map(event => event === user ? emptyHuman : event)).ending).toBeNull()
})

it('keeps unrelated events and new turns reference-stable', () => {
  const base = events(failed('SERVER'))
  const state = fold(base.slice(0, -1))
  expect(definition.apply(state, base[2]!)).toBe(state)
  expect(definition.apply(state, base[3]!)).toBe(state)
  expect(definition.apply(state, base[4]!)).toBe(state)
  expect(definition.apply(definition.init(), base[1]!)).toBe(definition.init())
  const settled = fold(base)
  expect(definition.apply(settled, base[1]!)).toBe(settled)
  const reset = definition.apply(settled, base[0]!)
  expect(reset).toBe(definition.init())
})

it('restores a checkpoint plus suffix identically to full replay and retires on a new turn', () => {
  const base = events(failed('SERVER'))
  const prefix = fold(base.slice(0, 3))
  const restored = definition.stateSchema.parse(JSON.parse(JSON.stringify(prefix)))
  expect(base.slice(3).reduce((state, event) => definition.apply(state, event), restored)).toEqual(fold(base))
  const ended = fold(base)
  expect(definition.apply(ended, { type: 'turn/start', seq: SessionSeq(6), time: 1, data: { turn: 2 } }).ending).toBeNull()
  expect(definition.wire.viewSchema.parse(ended.ending)).toBe(5)
  expect(() => definition.stateSchema.parse({ ...ended, ending: -1 })).toThrow()
  expect(() => definition.wire.viewSchema.parse('5')).toThrow()
})

it('publishes a complete-log result independently of the visible page and releases registration', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  const fiber = await ctx.sessionProjections.register(definition)
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('continued') })
  expect(ctx.sessionProjections.getProjections(session).values.conversationContinuation).toBeNull()
  const history: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => { history.push(event) })
  const changed = vi.fn<Parameters<typeof ctx.sessionProjections.onChanged>[0]>()
  ctx.sessionProjections.onChanged(changed)
  const started = session.append('turn/start', { turn: 1 }).seq
  // The first driven event publishes the initial view once.
  expect(changed.mock.calls.map(([, key, value, seq]) => [key, value, seq]))
    .toEqual([['conversationContinuation', null, started]])
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'task' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  // A long failed turn exceeds the browser's 500-message page budget.
  for (let index = 0; index < 600; index++) {
    session.append('assistant/message', { turn: 1, step: index + 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: 'progress' }], source: { provider: 'test', model: 'test' } }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: index + 1 })
    session.append('step/start', { turn: 1, step: index + 2 })
  }
  session.append('assistant/attempt', { turn: 1, step: 601, stream: [] })
  const ending = session.append('turn/end', { turn: 1, reason: failed('SERVER') }).seq
  const page = paginate(history, undefined, 500, ending, { minMessages: 50, minTurns: 2 })
  expect(page.hasMore).toBe(true)
  expect(page.events.some(event => event.type === 'turn/start')).toBe(false)
  expect(ctx.sessionProjections.getProjections(session).values.conversationContinuation).toBe(ending)
  expect(changed.mock.calls.map(([, key, value]) => [key, value])).toEqual([['conversationContinuation', null], ['conversationContinuation', ending]])
  expect(checkpointRowsOf(ctx, session).conversationContinuation)
    .toEqual({ ver: 6, seq: ending, val: { admitted: false, ending } })
  session.append('turn/start', { turn: 2 })
  expect(ctx.sessionProjections.getProjections(session).values.conversationContinuation).toBeNull()
  expect(changed).toHaveBeenCalledTimes(3)
  await fiber.dispose()
  expect(ctx.sessionProjections.getProjections(session).values).not.toHaveProperty('conversationContinuation')
})

it('restores valid, absent and outdated checkpoints through the registry', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.sessionProjections.register(definition)
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('restored') })
  const log = events(failed('SERVER'))
  const checkpoint = { conversationContinuation: { ver: 6, seq: SessionSeq(2), val: fold(log.slice(0, 3)) } }
  const apply = vi.spyOn(definition, 'apply')
  const restore = (rows: typeof checkpoint | Record<string, never>) => restoreCheckpoint(ctx, rows, {
    header: session.header, events: log, inheritedEventCount: session.inheritedEventCount, eventState: 'shared-frozen',
  })
  // A usable row seeds the fold: only the events past its seq apply.
  apply.mockClear()
  expect(restore(checkpoint).snapshot.values.conversationContinuation).toBe(5)
  expect(apply.mock.calls.map(([, event]) => event.seq)).toEqual(log.slice(3).map(event => event.seq))
  expect(restore({}).snapshot.values.conversationContinuation).toBe(5)
  // An outdated row is discarded and the key refolds from init over the whole log.
  const outdated = { conversationContinuation: { ...checkpoint.conversationContinuation, ver: 5 } }
  apply.mockClear()
  expect(restore(outdated).snapshot.values.conversationContinuation).toBe(5)
  expect(apply.mock.calls.map(([, event]) => event.seq)).toEqual(log.map(event => event.seq))
})

it('admits empty retry messages while ignoring empty ordinary and non-empty retry messages', () => {
  const base = events(failed('SERVER'))
  const input = base.find(event => event.type === 'user/message')!
  const empty: SessionEvent<'user/message'> = { ...input, type: 'user/message', data: createUserMessage({
    content: [], source: { kind: 'user' },
  }) }
  expect(fold(base.map(event => event === input ? empty : event)).ending).toBeNull()
  const retry: SessionEvent<'user/message'> = { ...empty, data: createUserMessage({
    content: [], source: { kind: 'retry', rpcId: 'retry' as import('../src/types.ts').SessionRequestId },
  }) }
  const nonEmpty: SessionEvent<'user/message'> = { ...retry, data: { ...retry.data,
    content: [{ type: 'text', text: 'not an empty retry' }],
  } }
  expect(fold(base.map(event => event === input ? nonEmpty : event)).ending).toBeNull()
  const replacement: SessionEvent<'user/message'> = { ...retry,
    surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(1) },
  }
  expect(fold(base.map(event => event === input ? replacement : event)).ending).toBeNull()
  expect(fold(base.map(event => event === input ? retry : event)).ending).toBe(5)
  const admitted = definition.apply(definition.init(), retry)
  expect(definition.apply(admitted, retry)).toBe(admitted)
})
