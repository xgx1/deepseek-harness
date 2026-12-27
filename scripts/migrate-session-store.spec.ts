/** Session-store migration copies logical logs without touching the source. */

import { describe, expect, it, onTestFinished } from 'vitest'
import { appendFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as TursoSessionPersistence from '@deepseek-ai/dsh-session-persistence-turso'
import { meta, oneTurnLog } from '../packages/session/session-persistence/tests/contract.ts'
import { migrateSessionStore } from './migrate-session-store.ts'

/** Fresh scratch directory removed when the test ends. */
async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

/** Mount one persistence plugin over `config`. */
async function mount(
  plugin: typeof JsonlSessionPersistence | typeof TursoSessionPersistence,
  config: { root: string; compression: 'zstd' | 'none' } | { path: string },
): Promise<{ persistence: SessionPersistence; dispose: () => Promise<void> }> {
  const ctx = new Context()
  const fiber = await ctx.plugin(plugin, config)
  return { persistence: ctx.sessionPersistence, dispose: async () => { await fiber.dispose() } }
}

/** Path of the one stored v4 log below a JSONL root. */
async function storedLog(root: string): Promise<string> {
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith('session.v4.jsonl')) {
      return join(entry.parentPath, entry.name)
    }
  }
  throw new Error('no stored log below ' + root)
}

describe('migrate-session-store', () => {
  it('copies every stored session once and verifies each log', async () => {
    const root = await scratch('dsh-migrate-jsonl-')
    const databasePath = join(await scratch('dsh-migrate-sqlite-'), 'sessions.db')

    const source = await mount(JsonlSessionPersistence, { root, compression: 'none' })
    const writer = await source.persistence.create(meta('copied', '/work'))
    await writer.append(oneTurnLog())
    await writer.flush()
    await writer.close()
    await source.dispose()

    const first = await migrateSessionStore(root, databasePath, 'none')
    expect(first.found).toBe(1)
    expect(first.imported).toEqual(['copied'])
    expect(first.skipped).toEqual([])

    const target = await mount(TursoSessionPersistence, { path: databasePath })
    try {
      const reader = await target.persistence.open(meta('copied').id, 'read')
      expect((await reader.read()).events).toEqual(oneTurnLog())
      await reader.close()
    } finally {
      await target.dispose()
    }

    const second = await migrateSessionStore(root, databasePath, 'none')
    expect(second.imported).toEqual([])
    expect(second.skipped).toEqual(['copied'])
  })

  it('writes a digest per copied session that the target reproduces', async () => {
    const root = await scratch('dsh-migrate-digest-root-')
    const databasePath = join(await scratch('dsh-migrate-digest-db-'), 'sessions.db')
    const digestPath = join(await scratch('dsh-migrate-digest-file-'), 'digests.txt')

    const source = await mount(JsonlSessionPersistence, { root, compression: 'none' })
    const writer = await source.persistence.create(meta('digest', '/work'))
    await writer.append(oneTurnLog())
    await writer.close()
    await source.dispose()

    const report = await migrateSessionStore(root, databasePath, 'none', digestPath)
    expect(report.digests).toHaveLength(1)
    expect(report.digests[0]).toMatch(/^[0-9a-f]{64}  digest$/)
    const written = await readFile(digestPath, 'utf8')
    expect(written.trim()).toBe(report.digests[0])

    // A re-run skips the stored session and records no digest for it.
    const again = await migrateSessionStore(root, databasePath, 'none')
    expect(again.digests).toEqual([])
  })

  it('reports a source log the reader refuses instead of copying a partial stream', async () => {
    const root = await scratch('dsh-migrate-torn-root-')
    const databasePath = join(await scratch('dsh-migrate-torn-db-'), 'sessions.db')

    const source = await mount(JsonlSessionPersistence, { root, compression: 'zstd' })
    const writer = await source.persistence.create(meta('torn', '/work'))
    await writer.append(oneTurnLog())
    await writer.close()
    await source.dispose()
    // A complete frame holding a record without its terminating newline: the
    // reader refuses this log, so nothing may be copied from it.
    await appendFile(await storedLog(root), zstdCompressSync(Buffer.from('{"type":"turn/end","seq":9')))

    const report = await migrateSessionStore(root, databasePath, 'zstd')
    expect(report.unreadable).toEqual(['torn'])
    expect(report.imported).toEqual([])
    const target = await mount(TursoSessionPersistence, { path: databasePath })
    try {
      expect(await target.persistence.stat(meta('torn').id)).toBeUndefined()
    } finally {
      await target.dispose()
    }
  })
})
