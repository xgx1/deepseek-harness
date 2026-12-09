#!/usr/bin/env node
/**
 * Offline cold-session archiver and zstd event compactor for Turso `sessions.db`.
 *
 * Usage:
 *   node compact-and-archive.mjs --db <path> [--archive-days <N>] [--archive-out <path>]
 *                                [--compress-threshold <bytes>] [--dry-run] [--force]
 *
 * Writes kept sessions into a fresh compacted staging DB (reclaiming all free pages without
 * relying on Turso's experimental VACUUM) and atomically renames it over `--db`.
 */

import { statSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import { connect } from '@tursodatabase/database'

const ZSTD_EVENT_PREFIX = '\u0000zstd:'

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    'archive-days': { type: 'string', default: '0' },
    'archive-out': { type: 'string' },
    'compress-threshold': { type: 'string', default: '4096' },
    'dry-run': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
})

if (!values.db) {
  console.error('Missing required --db <path>')
  process.exit(2)
}

const dbPath = resolve(values.db)
const archiveDays = Number(values['archive-days'])
const compressThreshold = Number(values['compress-threshold'])
const dryRun = values['dry-run'] === true
const archiveOut = values['archive-out'] ? resolve(values['archive-out']) : undefined

if (!Number.isFinite(archiveDays) || archiveDays < 0) {
  throw new Error(`Invalid --archive-days: ${values['archive-days']}`)
}
if (!Number.isSafeInteger(compressThreshold) || compressThreshold < 0) {
  throw new Error(`Invalid --compress-threshold: ${values['compress-threshold']}`)
}
if (archiveDays > 0 && !archiveOut && !dryRun) {
  throw new Error('--archive-out is required when --archive-days > 0 without --dry-run')
}

function fileSize(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

async function ensureSchema(targetDb) {
  await targetDb.exec('PRAGMA foreign_keys = ON')
  await targetDb.exec('PRAGMA journal_mode = WAL')
  await targetDb.exec('PRAGMA synchronous = NORMAL')
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id                    TEXT PRIMARY KEY,
      header                TEXT NOT NULL,
      inherited_event_count INTEGER NOT NULL,
      revision              INTEGER NOT NULL
    ) STRICT
  `)
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq        INTEGER NOT NULL,
      event      TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    ) STRICT
  `)
  await targetDb.exec('PRAGMA user_version = 1')
}

function maybeCompress(text) {
  if (compressThreshold <= 0 || text.startsWith(ZSTD_EVENT_PREFIX)) return { payload: text, compressed: false }
  if (Buffer.byteLength(text) < compressThreshold) return { payload: text, compressed: false }
  const out = ZSTD_EVENT_PREFIX + zstdCompressSync(text).toString('base64')
  return out.length < text.length ? { payload: out, compressed: true } : { payload: text, compressed: false }
}

const walBytes = fileSize(`${dbPath}-wal`)
if (!dryRun && !values.force && walBytes > 0) {
  throw new Error(`Refusing to compact while non-empty WAL exists (${walBytes} bytes). Stop dsh or pass --force on an offline copy.`)
}

const sizeBefore = fileSize(dbPath) + walBytes
const srcDb = await connect(dbPath)

let stagePath
try {
  await srcDb.exec('PRAGMA foreign_keys = ON')
  await srcDb.exec('PRAGMA busy_timeout = 5000')

  const sessions = await (await srcDb.prepare('SELECT id, header, inherited_event_count, revision FROM sessions ORDER BY id')).all()
  const cutoffMs = archiveDays > 0 ? Date.now() - archiveDays * 86_400_000 : -1
  const archivedIds = new Set()

  if (cutoffMs > 0) {
    const maxSeqStmt = await srcDb.prepare('SELECT MAX(seq) AS max_seq FROM events WHERE session_id = ?')
    const evAtStmt = await srcDb.prepare('SELECT event FROM events WHERE session_id = ? AND seq = ?')
    for (const s of sessions) {
      let lastMs = 0
      try {
        const parsed = JSON.parse(s.header)
        if (typeof parsed.createdAt === 'number') lastMs = Math.max(lastMs, parsed.createdAt)
      } catch {
        // Keep 0 on malformed header.
      }
      const maxRow = await maxSeqStmt.get(s.id)
      if (maxRow && typeof maxRow.max_seq === 'number') {
        const evRow = await evAtStmt.get(s.id, maxRow.max_seq)
        if (evRow && typeof evRow.event === 'string' && !evRow.event.startsWith(ZSTD_EVENT_PREFIX)) {
          try {
            const ev = JSON.parse(evRow.event)
            if (typeof ev.time === 'number') lastMs = Math.max(lastMs, ev.time)
          } catch {
            // Keep createdAt.
          }
        }
      }
      if (lastMs > 0 && lastMs < cutoffMs) archivedIds.add(s.id)
    }
  }

  let archivedEvents = 0
  let keptEvents = 0
  let compressedRows = 0
  let payloadBefore = 0
  let payloadAfter = 0

  const selEv = await srcDb.prepare('SELECT seq, event FROM events WHERE session_id = ? ORDER BY seq')

  if (dryRun) {
    for (const s of sessions) {
      const rows = await selEv.all(s.id)
      const isArchived = archivedIds.has(s.id)
      for (const r of rows) {
        const rawLen = Buffer.byteLength(r.event)
        payloadBefore += rawLen
        const { payload, compressed } = maybeCompress(r.event)
        if (compressed) compressedRows++
        if (isArchived) {
          archivedEvents++
        } else {
          keptEvents++
          payloadAfter += Buffer.byteLength(payload)
        }
      }
    }
    await srcDb.close()
    console.log(JSON.stringify({
      dbPath,
      dryRun: true,
      sessionsTotal: sessions.length,
      sessionsArchived: archivedIds.size,
      archivedEvents,
      keptEvents,
      eventsCompressed: compressedRows,
      payloadBytesBefore: payloadBefore,
      payloadBytesAfter: payloadAfter,
      fileBytesBefore: sizeBefore,
    }, null, 2))
    process.exit(0)
  }

  // Write archived sessions first if requested.
  if (archivedIds.size > 0 && archiveOut) {
    await mkdir(dirname(archiveOut), { recursive: true, mode: 0o700 })
    const archDb = await connect(archiveOut)
    try {
      await ensureSchema(archDb)
      const insS = await archDb.prepare('INSERT OR REPLACE INTO sessions (id, header, inherited_event_count, revision) VALUES (?, ?, ?, ?)')
      const insE = await archDb.prepare('INSERT OR REPLACE INTO events (session_id, seq, event) VALUES (?, ?, ?)')
      for (const s of sessions) {
        if (!archivedIds.has(s.id)) continue
        const rows = await selEv.all(s.id)
        await archDb.exec('BEGIN IMMEDIATE')
        try {
          await insS.run(s.id, s.header, s.inherited_event_count, s.revision)
          for (const r of rows) {
            const { payload } = maybeCompress(r.event)
            await insE.run(s.id, r.seq, payload)
            archivedEvents++
          }
          await archDb.exec('COMMIT')
        } catch (err) {
          await archDb.exec('ROLLBACK')
          throw err
        }
      }
      await archDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      await archDb.close()
    }
  }

  // Rebuild live DB into fresh staging file to eliminate free pages + apply zstd compression.
  stagePath = `${dbPath}.compact.${process.pid}.tmp`
  await rm(stagePath, { force: true })
  await rm(`${stagePath}-wal`, { force: true })
  await rm(`${stagePath}-shm`, { force: true })

  const dstDb = await connect(stagePath)
  try {
    await ensureSchema(dstDb)
    const insS = await dstDb.prepare('INSERT INTO sessions (id, header, inherited_event_count, revision) VALUES (?, ?, ?, ?)')
    const insE = await dstDb.prepare('INSERT INTO events (session_id, seq, event) VALUES (?, ?, ?)')
    for (const s of sessions) {
      if (archivedIds.has(s.id)) continue
      const rows = await selEv.all(s.id)
      await dstDb.exec('BEGIN IMMEDIATE')
      try {
        await insS.run(s.id, s.header, s.inherited_event_count, s.revision)
        for (const r of rows) {
          const rawLen = Buffer.byteLength(r.event)
          payloadBefore += rawLen
          const { payload, compressed } = maybeCompress(r.event)
          if (compressed) compressedRows++
          payloadAfter += Buffer.byteLength(payload)
          await insE.run(s.id, r.seq, payload)
          keptEvents++
        }
        await dstDb.exec('COMMIT')
      } catch (err) {
        await dstDb.exec('ROLLBACK')
        throw err
      }
    }
    await dstDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    await dstDb.exec('PRAGMA journal_mode = DELETE')
  } finally {
    await dstDb.close()
  }

  await srcDb.close()
  await rm(`${dbPath}-wal`, { force: true })
  await rm(`${dbPath}-shm`, { force: true })
  await rename(stagePath, dbPath)
  await rm(`${stagePath}-wal`, { force: true })
  await rm(`${stagePath}-shm`, { force: true })

  const sizeAfter = fileSize(dbPath)
  console.log(JSON.stringify({
    dbPath,
    dryRun: false,
    sessionsTotal: sessions.length,
    sessionsArchived: archivedIds.size,
    archivedEvents,
    keptEvents,
    eventsCompressed: compressedRows,
    payloadBytesBefore: payloadBefore,
    payloadBytesAfter: payloadAfter,
    fileBytesBefore: sizeBefore,
    fileBytesAfter: sizeAfter,
    savedPct: sizeBefore > 0 ? Number((((sizeBefore - sizeAfter) / sizeBefore) * 100).toFixed(1)) : 0,
  }, null, 2))
} catch (err) {
  try { await srcDb.close() } catch { /* ignore */ }
  if (stagePath) {
    await rm(stagePath, { force: true }).catch(() => {})
    await rm(`${stagePath}-wal`, { force: true }).catch(() => {})
    await rm(`${stagePath}-shm`, { force: true }).catch(() => {})
  }
  throw err
}
