/**
 * One-way Session-store migration: copy every Session stored by the JSONL
 * provider into a Turso database without changing logical events.
 *
 * ```sh
 * nubx tsx scripts/migrate-session-store.ts <jsonl-root> <database-path> [zstd|none] [digest-path]
 * ```
 *
 * The third argument names the source store's physical file encoding and
 * defaults to `zstd`, the encoding shipped profiles write. The optional
 * fourth argument names a file that receives one `sha256  session-id` line per
 * copied Session: the digest covers the decoded event stream exactly as it
 * stood before the copy, so a later reader can prove the target holds the same
 * events by recomputing it from the database.
 *
 * The source store is only read. A Session already present in the target keeps
 * its stored copy untouched, so re-running the command resumes rather than
 * duplicating, and each copied Session is verified against its source event
 * count before the command reports success.
 * @module scripts/migrate-session-store
 */

import { Context } from '@deepseek-ai/cordis'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as TursoSessionPersistence from '@deepseek-ai/dsh-session-persistence-turso'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

/** Events copied per append batch, bounding peak memory on long Sessions. */
const COPY_BATCH = 200

/** One mounted persistence backend plus its teardown. */
interface Mounted {
  readonly persistence: SessionPersistence
  readonly dispose: () => Promise<void>
}

/**
 * Mount one persistence plugin on a private context.
 * @param plugin - the plugin namespace to load.
 * @param config - its validated configuration.
 * @returns the registered service and a disposer.
 */
async function mount(
  plugin: typeof JsonlSessionPersistence | typeof TursoSessionPersistence,
  config: { root: string; compression: 'zstd' | 'none' } | { path: string },
): Promise<Mounted> {
  const ctx = new Context()
  const fiber = await ctx.plugin(plugin, config)
  return { persistence: ctx.sessionPersistence, dispose: async () => { await fiber.dispose() } }
}

/** SHA-256 over a decoded event stream, in stored order. */
function digestEvents(events: readonly SessionEvent[]): string {
  const hash = createHash('sha256')
  for (const event of events) hash.update(`${JSON.stringify(event)}\n`)
  return hash.digest('hex')
}

/** What one migration run did. */
export interface MigrationReport {
  /** Sessions stored in the source. */
  readonly found: number
  /** Sessions copied during this run. */
  readonly imported: readonly string[]
  /** Sessions already present in the target. */
  readonly skipped: readonly string[]
  /** One `sha256  id` entry per copied Session, over its decoded source stream. */
  readonly digests: readonly string[]
  /** Sessions whose source log could not be decoded; nothing was copied for them. */
  readonly unreadable: readonly string[]
}

/**
 * Copy every source Session that the target does not store yet.
 * @param root - JSONL storage root.
 * @param databasePath - Turso database file to write, created when absent.
 * @param compression - the source store's physical file encoding.
 * @param digestPath - optional file receiving one `sha256  id` line per copied Session.
 * @returns the ids copied, skipped, undecodable, and the source digests of the copied ones.
 * @throws {Error} when a copied Session does not match its source event count or digest.
 */
export async function migrateSessionStore(
  root: string,
  databasePath: string,
  compression: 'zstd' | 'none' = 'zstd',
  digestPath?: string,
): Promise<MigrationReport> {
  const from = await mount(JsonlSessionPersistence, { root, compression })
  const to = await mount(TursoSessionPersistence, { path: databasePath })
  const imported: string[] = []
  const skipped: string[] = []
  const digests: string[] = []
  const unreadable: string[] = []
  let found = 0
  try {
    const snapshots = await from.persistence.list()
    found = snapshots.length
    for (const snapshot of snapshots) {
      const id = snapshot.header.id
      if ((await to.persistence.stat(id)) !== undefined) {
        skipped.push(id)
        continue
      }
      let reader: SessionHandle
      try {
        reader = await from.persistence.open(id, 'read')
      } catch (error) {
        // A source log the shipped reader refuses is not copied: the copy would
        // silently hold fewer events than the Session emitted, and a re-run
        // would skip it as already stored.
        unreadable.push(id)
        process.stderr.write(`unreadable source log: ${id}: ${String(error)}\n`)
        continue
      }
      let copied = 0
      // The digest covers the whole source stream, not the copy, so a later
      // reader recomputes it from the target and compares the two.
      const sourceEvents: SessionEvent[] = []
      try {
        const writer = await to.persistence.create(reader.header, { inheritedEventCount: reader.inheritedEventCount })
        try {
          for (let offset = 0; ; offset += COPY_BATCH) {
            const slice = await reader.read(offset, COPY_BATCH)
            if (slice.events.length === 0) break
            sourceEvents.push(...slice.events)
            await writer.append(slice.events)
            copied += slice.events.length
          }
          await writer.flush()
        } finally {
          await writer.close()
        }
      } finally {
        await reader.close()
      }
      const stored = await to.persistence.stat(id)
      if (stored?.eventCount !== copied) {
        throw new Error(`session "${id}" stored ${stored?.eventCount ?? 0} of ${copied} copied events`)
      }
      const digest = digestEvents(sourceEvents)
      const targetReader = await to.persistence.open(id, 'read')
      let targetEvents: readonly SessionEvent[]
      try { targetEvents = (await targetReader.read()).events }
      finally { await targetReader.close() }
      if (digestEvents(targetEvents) !== digest) {
        throw new Error(`session "${id}" copied events differ from its source stream`)
      }
      digests.push(`${digest}  ${id}`)
      imported.push(id)
    }
  } finally {
    await to.dispose()
    await from.dispose()
  }
  if (digestPath !== undefined) await writeFile(digestPath, `${digests.join('\n')}\n`)
  return { found, imported, skipped, digests, unreadable }
}

/**
 * Run the migration from two positional arguments and report the outcome.
 * @param argv - process arguments after the script path.
 * @returns process exit code.
 */
export async function main(argv: readonly string[]): Promise<number> {
  const [root, databasePath, compression = 'zstd', digestPath] = argv
  if (root === undefined || databasePath === undefined || (compression !== 'zstd' && compression !== 'none')) {
    process.stderr.write('usage: tsx scripts/migrate-session-store.ts <jsonl-root> <database-path> [zstd|none] [digest-path]\n')
    return 2
  }
  const report = await migrateSessionStore(
    resolve(root),
    resolve(databasePath),
    compression,
    digestPath === undefined ? undefined : resolve(digestPath),
  )
  process.stdout.write(`sessions found: ${report.found}; imported: ${report.imported.length}; already stored: ${report.skipped.length}; unreadable: ${report.unreadable.length}\n`)
  return 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
