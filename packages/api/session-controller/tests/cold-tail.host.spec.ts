import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import {
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { paginate, paginateSlice, validateHistoryWindow } from '../src/history.ts'
import { HistoryController } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import { installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'

const roots: Context[] = []
const aborters: AbortController[] = []

afterEach(async () => {
  for (const abort of aborters.splice(0)) abort.abort()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

function makeTurns(turnCount: number, titleText = 'Cold Tail Session'): SessionEvent[] {
  const events: SessionEvent[] = []
  let seq = 0
  for (let turn = 1; turn <= turnCount; turn++) {
    events.push({ type: 'turn/start', seq: SessionSeq(seq++), time: seq * 10, data: { turn } } as SessionEvent)
    events.push({
      type: 'user/message', seq: SessionSeq(seq++), time: seq * 10,
      data: createUserMessage({ content: [{ type: 'text', text: `q-${String(turn)}` }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    } as SessionEvent)
    events.push({
      type: 'assistant/message', seq: SessionSeq(seq++), time: seq * 10,
      data: {
        turn, step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: `a-${String(turn)}` }],
          source: { kind: 'model', provider: 'p', model: 'm' },
        }),
        stream: [],
      },
      surfaceOp: 'append',
    } as SessionEvent)
    events.push({ type: 'turn/end', seq: SessionSeq(seq++), time: seq * 10, data: { turn, reason: { kind: 'completed' } } } as SessionEvent)
    if (turn === 1) {
      events.push({
        type: 'session/title', seq: SessionSeq(seq++), time: seq * 10,
        data: { title: titleText, source: { kind: 'user' as const }, messageSeqs: [] },
      } as SessionEvent)
    }
  }
  return events
}

describe('maxEvents history pagination', () => {
  it('rejects invalid maxEvents values', () => {
    for (const maxEvents of [0, -1, 1.5, Number.NaN]) {
      expect(() => validateHistoryWindow({ maxMessages: 30, maxEvents })).toThrow()
    }
  })

  it('caps returned events at maxEvents while keeping contiguous seq tail and hasMore', () => {
    const events = makeTurns(40)
    const cursor = events.at(-1)!.seq
    const page = paginate(events, undefined, 100, cursor, { minMessages: 10, minTurns: 1 }, 20)
    expect(page.events.length).toBeLessThanOrEqual(20)
    expect(page.events.at(-1)?.seq).toBe(cursor)
    expect(page.hasMore).toBe(true)
    const sliced = paginateSlice(events.slice(100), SessionLogOffset(100), undefined, 100, cursor, { minMessages: 10, minTurns: 1 }, 20)
    expect(sliced.satisfied).toBe(true)
    expect(sliced.events.map(e => e.seq)).toEqual(page.events.map(e => e.seq))
  })
})

describe('cold tail follow, page, and warmup', () => {
  async function coldFixture(turnCount = 120) {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(SessionStore)
    await installSessionReadTestServices(ctx)
    await ctx.sessionProjections.register(titleProjectionDefinition)
    const sessionId = brandString<SessionId>('cold-tail-session')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: 100,
      isSeeded: false,
      cwd: '/cold-tail',
    }
    const stored = makeTurns(turnCount, 'Big Cold Session')
    const seedCut = stored.length - 5
    const seeded = ctx.sessionProjections.restore({}, stored.slice(0, seedCut), SessionLogOffset(0), header, SessionLogOffset(0))
    const checkpointRows = seeded.checkpoint
    const checkpointFloor = ctx.sessionProjections.restoreFloor(checkpointRows)!
    const revision = brandString<SessionPersistenceRevision>('rev-1')
    const readCalls: { offset: number; limit: number | undefined }[] = []
    let openCount = 0
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      stat: vi.fn(async (id: SessionId) => id === sessionId ? { header, revision, eventCount: stored.length } : undefined),
      open: vi.fn(async (id: SessionId): Promise<SessionHandle> => {
        if (id !== sessionId) throw new Error('unexpected id')
        openCount++
        return {
          header,
          access: 'read',
          inheritedEventCount: SessionLogOffset(0),
          read: vi.fn(async (offset = 0, limit?: number) => {
            readCalls.push({ offset, limit })
            const end = limit === undefined ? stored.length : Math.min(stored.length, offset + limit)
            return { events: stored.slice(offset, end), hasMore: end < stored.length }
          }),
          close: vi.fn(async () => {}),
        } as unknown as SessionHandle
      }),
    }) as never)
    ctx.provide('sessionProjectionCache', {
      checkpointFor: vi.fn((h: SessionHeader) => h.id === sessionId
        ? { rows: checkpointRows, floor: checkpointFloor }
        : undefined),
    } as never)
    const history = new HistoryController(ctx)
    const promote = vi.fn((obs: Disposable) => { obs[Symbol.dispose]() })
    const web = new WebController(ctx, history, promote)
    const abort = new AbortController()
    aborters.push(abort)
    return { ctx, history, web, promote, abort, sessionId, stored, readCalls, getOpenCount: () => openCount }
  }

  it('serves cold passive follow from tail-only read and hits tailCache on repeat without activating', async () => {
    const f = await coldFixture(120)
    const observeSpy = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    const address = { kind: 'session' as const, sessionId: f.sessionId }
    const req = { address, maxMessages: 30, maxEvents: 150, turnWindow: { minMessages: 10, minTurns: 1 } }

    const stream1 = f.web.follow(req, f.abort.signal)[Symbol.asyncIterator]()
    const first = await stream1.next()
    expect(first.done).toBe(false)
    expect(first.value).toMatchObject({
      type: 'snapshot',
      cursor: f.stored.at(-1)!.seq,
      hasMore: true,
      projections: { asOfSeq: f.stored.at(-1)!.seq, values: { title: 'Big Cold Session' } },
    })
    if (first.value?.type === 'snapshot') {
      expect(first.value.records.length).toBeLessThanOrEqual(150)
      expect(first.value.records.at(-1)?.event.seq).toBe(f.stored.at(-1)!.seq)
    }
    expect(observeSpy).not.toHaveBeenCalled()
    expect(f.promote).not.toHaveBeenCalled()
    expect(f.readCalls.length).toBeGreaterThan(0)
    expect(f.readCalls.every(call => call.offset > 0)).toBe(true)

    const opensAfterFirst = f.getOpenCount()
    const abort2 = new AbortController()
    aborters.push(abort2)
    const stream2 = f.web.follow(req, abort2.signal)[Symbol.asyncIterator]()
    const second = await stream2.next()
    expect(second.value).toMatchObject({ type: 'snapshot', cursor: f.stored.at(-1)!.seq })
    expect(f.getOpenCount()).toBe(opensAfterFirst)
    abort2.abort()
    await stream2.next()
    f.abort.abort()
    await stream1.next()
  })

  it('serves older cold pages strictly from persisted slice without reading from seq 0', async () => {
    const f = await coldFixture(120)
    const observeSpy = vi.spyOn(f.ctx.sessionQuery, 'observeSession')
    const address = { kind: 'session' as const, sessionId: f.sessionId }
    const cursor = f.stored.at(-1)!.seq
    const page = await f.history.events({
      address,
      throughSeq: cursor,
      beforeSeq: 300,
      maxMessages: 120,
      maxEvents: 80,
      turnWindow: { minMessages: 30, minTurns: 2 },
    }, f.abort.signal)
    expect(observeSpy).not.toHaveBeenCalled()
    expect(page.records.length).toBeLessThanOrEqual(80)
    expect(page.records.at(-1)?.event.seq).toBe(299)
    expect(page.hasMore).toBe(true)
    expect(f.readCalls.every(call => call.offset > 0)).toBe(true)
  })

  it('warmColdTail populates tailCache without activating an Agent', async () => {
    const f = await coldFixture(120)
    await expect(f.history.warmColdTail(f.sessionId, f.abort.signal)).resolves.toBe(true)
    const opensAfterWarm = f.getOpenCount()
    const stream = f.web.follow({
      address: { kind: 'session', sessionId: f.sessionId },
      maxMessages: 30,
      maxEvents: 150,
      turnWindow: { minMessages: 10, minTurns: 1 },
    }, f.abort.signal)[Symbol.asyncIterator]()
    const snap = await stream.next()
    expect(snap.value).toMatchObject({ type: 'snapshot', cursor: f.stored.at(-1)!.seq })
    expect(f.getOpenCount()).toBe(opensAfterWarm)
    expect(f.promote).not.toHaveBeenCalled()
    f.abort.abort()
    await stream.next()
  })
})
