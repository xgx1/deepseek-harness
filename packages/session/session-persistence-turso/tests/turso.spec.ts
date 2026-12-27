import { describe, expect, it, vi } from 'vitest'
import { connect } from '@tursodatabase/database'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { meta, oneTurnLog, runPersistenceContract } from '../../session-persistence/tests/contract.ts'
import { runLiveWritePathContract } from '../../session-persistence/tests/live-write-contract.ts'
import * as TursoSessionPersistence from '../src/index.ts'
import { LIVE_BATCH_MAX_DELAY_MS } from '../src/live.ts'
import { SESSION_TURSO_SCHEMA_VERSION } from '../src/schema.ts'

/** One backend instance over `path`, plus its teardown. */
async function instance(path: string): Promise<{ context: Context; persistence: SessionPersistence; dispose: () => Promise<void> }> {
  const ctx = new Context()
  const fiber = await ctx.plugin(TursoSessionPersistence, { path })
  return {
    context: ctx,
    persistence: ctx.sessionPersistence,
    dispose: async () => { await fiber.dispose() },
  }
}

/** Validate the two physical columns this spec reads back. */
function eventRows(rows: unknown[]): Array<{ seq: number; event: string }> {
  return rows.map((row) => {
    const value = row as { seq?: unknown; event?: unknown }
    if (typeof value.seq !== 'number' || typeof value.event !== 'string') throw new Error('unexpected event row')
    return { seq: value.seq, event: value.event }
  })
}

runPersistenceContract('turso', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-persistence-'))
  const dbPath = join(dir, 'sessions.db')
  const primary = await instance(dbPath)
  return {
    context: primary.context,
    persistence: primary.persistence,
    dispose: async () => {
      await primary.dispose()
      await rm(dir, { recursive: true, force: true })
    },
    reopen: async () => instance(dbPath),
  }
})

const liveDirs: string[] = []
const liveContexts: Context[] = []

runLiveWritePathContract('turso', LIVE_BATCH_MAX_DELAY_MS, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-live-'))
  liveDirs.push(dir)
  const mount = async (): Promise<Context> => {
    const ctx = new Context()
    liveContexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(TursoSessionPersistence, { path: join(dir, 'sessions.db') })
    return ctx
  }
  return { ctx: await mount(), remount: mount }
})

describe('turso physical layout', () => {
  it('stores one uncompressed JSON row per event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-layout-'))
    try {
      const dbPath = join(dir, 'sessions.db')
      const backend = await instance(dbPath)
      const handle = await backend.persistence.create(meta('layout'))
      await handle.append(oneTurnLog())
      await handle.close()
      await backend.dispose()

      const db = await connect(dbPath)
      try {
        const statement = await db.prepare('SELECT seq, event FROM events ORDER BY seq')
        const rows = eventRows(await statement.all())
        expect(rows).toHaveLength(oneTurnLog().length)
        // No compression layer: the stored text is the event itself.
        expect(JSON.parse(rows.at(0)?.event ?? 'null')).toEqual(oneTurnLog().at(0))
      } finally {
        await db.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('stores the complete fork history and continues from its end', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-fork-'))
    try {
      const backend = await instance(join(dir, 'sessions.db'))
      try {
        const parent = await backend.persistence.create(meta('parent'))
        await parent.append(oneTurnLog())
        await parent.close()
        // The fork seed carries the parent prefix plus an inherited end-seed marker.
        const last = oneTurnLog().length - 1
        const seed = buildForkSeed(oneTurnLog(), SessionSeq(last))
        const child = await backend.persistence.create({ ...meta('child'), isSeeded: true }, {
          inheritedEventCount: SessionLogOffset(last + 1),
          parentSource: {
            sessionId: meta('parent').id,
            endSeq: SessionLogOffset(last + 1),
            continuation: seed.slice(last + 1),
          },
        })
        const own = [
          { type: 'turn/start', seq: SessionSeq(seed.length), time: 9, data: { turn: 2 } },
          { type: 'turn/end', seq: SessionSeq(seed.length + 1), time: 10, data: { turn: 2, reason: { kind: 'completed' } } },
        ]
        // The copied prefix advances the write cursor, so the child continues after it.
        await child.append(own as never)
        await child.close()
        const reader = await backend.persistence.open(SessionId('child'), 'read')
        try { expect((await reader.read()).events).toEqual([...seed, ...own]) }
        finally { await reader.close() }
      } finally {
        await backend.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('materializes a fork whose seed is empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-empty-fork-'))
    try {
      const backend = await instance(join(dir, 'sessions.db'))
      try {
        const parent = await backend.persistence.create(meta('parent'))
        await parent.flush()
        await parent.close()
        const child = await backend.persistence.create({ ...meta('empty-child'), isSeeded: true }, {
          inheritedEventCount: SessionLogOffset(0),
          parentSource: { sessionId: meta('parent').id, endSeq: SessionLogOffset(0), continuation: [] },
        })
        await child.close()
        const reader = await backend.persistence.open(SessionId('empty-child'), 'read')
        try { expect((await reader.read()).events).toEqual([]) }
        finally { await reader.close() }
      } finally {
        await backend.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses an inherited cut that cannot be stored faithfully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-cut-'))
    try {
      const backend = await instance(join(dir, 'sessions.db'))
      try {
        // A seeded header must declare its prefix...
        await expect(backend.persistence.create({ ...meta('cut-seeded'), isSeeded: true }))
          .rejects.toThrow(/seeded session header requires an inherited event count/)
        // ...and an unseeded one must not claim any.
        await expect(backend.persistence.create(meta('cut-unseeded'), { inheritedEventCount: SessionLogOffset(1) }))
          .rejects.toThrow(/unseeded session header inherited event count must be 0/)
      } finally {
        await backend.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('abandons the whole fork when its copied prefix cannot be written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-fork-failure-'))
    try {
      const backend = await instance(join(dir, 'sessions.db'))
      try {
        const seed = oneTurnLog()
        const parent = await backend.persistence.create(meta('parent'))
        await parent.append(seed)
        await parent.close()
        const continuation = buildForkSeed(seed, SessionSeq(seed.length - 1)).slice(seed.length)
        // A seed that does not start at seq 0 refuses in the handle, and the
        // half-created fork must leave neither ownership nor a pending row.
        const broken = [{ ...seed[0], seq: SessionSeq(5) }, ...seed.slice(1)]
        await expect(backend.persistence.create({ ...meta('broken-child'), isSeeded: true }, {
          inheritedEventCount: SessionLogOffset(seed.length),
          parentSource: { sessionId: meta('parent').id, endSeq: SessionLogOffset(seed.length), continuation: broken as never },
        })).rejects.toThrow(/append seq mismatch/)
        await expect(backend.persistence.stat(SessionId('broken-child'))).resolves.toBeUndefined()
        // The id is free again, so a clean retry succeeds.
        const retried = await backend.persistence.create({ ...meta('broken-child'), isSeeded: true }, {
          inheritedEventCount: SessionLogOffset(seed.length),
          parentSource: { sessionId: meta('parent').id, endSeq: SessionLogOffset(seed.length), continuation },
        })
        await retried.close()
      } finally {
        await backend.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rolls a batch back when one of its rows cannot be written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-rollback-'))
    try {
      const backend = await instance(join(dir, 'sessions.db'))
      try {
        const handle = await backend.persistence.create(meta('rollback'))
        await handle.append(oneTurnLog())
        await handle.close()
        type AppendEvents = (...args: [unknown, SessionId, unknown, readonly unknown[]]) => Promise<void>
        type OpenDatabase = () => Promise<unknown>
        const service = backend.persistence as unknown as {
          appendEvents: AppendEvents
          database: OpenDatabase
        }
        const stored = { meta: meta('rollback'), inheritedEventCount: SessionLogOffset(0) }
        // The second row repeats seq 0, so the primary key refuses it after the
        // first row of the same transaction was already inserted.
        const duplicate = [oneTurnLog()[0], oneTurnLog()[0]]
        await expect(service.appendEvents(await service.database(), meta('rollback').id, stored, duplicate))
          .rejects.toThrow()
        // Nothing of the rejected batch survives, and the log still reads back whole.
        const reader = await backend.persistence.open(SessionId('rollback'), 'read')
        try { expect((await reader.read()).events).toEqual(oneTurnLog()) }
        finally { await reader.close() }
      } finally {
        await backend.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a database stamped by another schema version', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-version-'))
    try {
      const dbPath = join(dir, 'sessions.db')
      const db = await connect(dbPath)
      await db.exec(`PRAGMA user_version = ${SESSION_TURSO_SCHEMA_VERSION + 1}`)
      await db.close()
      await expect(instance(dbPath)).rejects.toThrow(/incompatible with this build/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('primes the write handle on open so immediate read(0) avoids a second DB scan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-prime-'))
    try {
      const backend = await instance(join(dir, 'sessions.db'))
      try {
        const writer1 = await backend.persistence.create(meta('primed'))
        await writer1.append(oneTurnLog())
        await writer1.close()
        const spy = vi.spyOn(backend.persistence as unknown as { readEvents: (...a: unknown[]) => Promise<unknown> }, 'readEvents')
        const writer2 = await backend.persistence.open(SessionId('primed'), 'write')
        try {
          expect(spy).toHaveBeenCalledTimes(1)
          const first = await writer2.read(0, undefined)
          expect(first.events).toEqual(oneTurnLog())
          expect(spy).toHaveBeenCalledTimes(1)
          const second = await writer2.read(0, undefined)
          expect(second.events).toEqual(oneTurnLog())
          expect(spy).toHaveBeenCalledTimes(2)
        } finally {
          await writer2.close()
          spy.mockRestore()
        }
      } finally {
        await backend.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('compresses large event rows with zstd transparently while keeping small & legacy plain JSON rows readable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turso-zstd-'))
    try {
      const dbPath = join(dir, 'sessions.db')
      const ctx = new Context()
      const fiber = await ctx.plugin(TursoSessionPersistence, {
        path: dbPath,
        cacheSizeKiB: 131072,
        mmapSizeBytes: 536870912,
        compressThresholdBytes: 512,
      })
      const bigText = 'repeated payload chunk for zstd compression verification '.repeat(120)
      const largeEvent = {
        type: 'user/message',
        seq: SessionSeq(0),
        time: 100,
        surfaceOp: 'append',
        data: { id: 'zstd-msg-1', role: 'user', content: [{ type: 'text', text: bigText }], source: { kind: 'user' } },
      }
      const smallEvent = {
        type: 'turn/start',
        seq: SessionSeq(1),
        time: 101,
        data: { turn: 1 },
      }
      const handle = await ctx.sessionPersistence.create(meta('zstd-session'))
      await handle.append([largeEvent as never, smallEvent as never])
      await handle.close()
      await fiber.dispose()

      const rawDb = await connect(dbPath)
      try {
        const rows = eventRows(await (await rawDb.prepare('SELECT seq, event FROM events ORDER BY seq')).all())
        expect(rows).toHaveLength(2)
        expect(rows[0]!.event.startsWith(TursoSessionPersistence.ZSTD_EVENT_PREFIX)).toBe(true)
        expect(rows[0]!.event.length).toBeLessThan(JSON.stringify(largeEvent).length * 0.25)
        expect(rows[1]!.event.startsWith('{')).toBe(true)
      } finally {
        await rawDb.close()
      }

      // Reopen with default config and verify transparent decompression + legacy plain JSON read.
      const reopened = await instance(dbPath)
      try {
        const reader = await reopened.persistence.open(SessionId('zstd-session'), 'read')
        const { events } = await reader.read(0, undefined)
        expect(events).toHaveLength(2)
        expect((events[0] as { data?: { content?: Array<{ text?: string }> } }).data?.content?.[0]?.text).toBe(bigText)
        expect(events[1]).toEqual(smallEvent)
        await reader.close()
      } finally {
        await reopened.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
