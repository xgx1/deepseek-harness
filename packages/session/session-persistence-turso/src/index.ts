/**
 * Turso Session-persistence backend: one database file holds every stored
 * Session header and every stored event as its own uncompressed JSON row.
 * Sessions stay invisible to other processes until their first append or
 * flush, matching the backend-neutral handle contract.
 * @module @deepseek-ai/dsh-session-persistence-turso
 */

import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Database } from '@tursodatabase/database'
import {
  SessionLogOffset,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
  type SessionLogOffset as SessionLogOffsetType,
  type SessionSeedEventState,
} from '@deepseek-ai/dsh-session'
import {
  assertContiguous,
  assertStoredId,
  assertVersion,
  checkForkSource,
  materializeAppendBatch,
  materializeCreateHeader,
  SESSION_FORK_INHERITED_COUNT_MISMATCH,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionPersistence,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  type SessionAccess,
  type SessionHandle,
  type SessionHandleAppendOptions,
  type SessionHandleFlushOptions,
  type SessionHandleReadOptions,
  type SessionHandleReadResult,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceCapabilities,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceReserveDeletionOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
  type SessionStorageMetadata,
  type SessionDeletionReservation,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { LiveBatch, LIVE_BATCH_MAX_DELAY_MS, LIVE_BATCH_MAX_EVENTS } from './live.ts'
import {
  DEFAULT_CACHE_SIZE_KIB,
  DEFAULT_MMAP_SIZE_BYTES,
  openDatabase,
  type JournalMode,
} from './schema.ts'

export type { DatabaseOptions, JournalMode } from './schema.ts'

/** Cordis plugin name. */
export const name = 'session-persistence-turso'

/** Prefix marking a base64-encoded zstd-compressed event JSON payload in the TEXT column. */
export const ZSTD_EVENT_PREFIX = '\u0000zstd:'

/** Default minimum serialized byte length above which an event row is transparently zstd-compressed. */
export const DEFAULT_COMPRESS_THRESHOLD_BYTES = 4096

/** Plugin configuration. */
export interface Config {
  /**
   * Path to the Turso database file, or `:memory:` for an in-process
   * database. Missing directories and files are created owner-only.
   */
  path: string
  /** SQLite `journal_mode` pragma; `wal` (the default) suits local disks. */
  journalMode?: JournalMode
  /** Positive SQLite `cache_size` budget in KiB (default 65536 = 64 MiB). */
  cacheSizeKiB?: number
  /** Non-negative SQLite `mmap_size` budget in bytes (default 268435456 = 256 MiB). */
  mmapSizeBytes?: number
  /**
   * Minimum serialized JSON byte length at which individual event rows are
   * zstd-compressed in the TEXT column; `0` disables compression (default 4096).
   */
  compressThresholdBytes?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: z<Config> = z.object({
  path: z.string().required(),
  journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
  cacheSizeKiB: z.natural().min(1).default(DEFAULT_CACHE_SIZE_KIB),
  mmapSizeBytes: z.natural().default(DEFAULT_MMAP_SIZE_BYTES),
  compressThresholdBytes: z.natural().default(DEFAULT_COMPRESS_THRESHOLD_BYTES),
})

/** One `sessions` row as read back. */
interface SessionRow {
  readonly header: string
  readonly inherited_event_count: number
  readonly revision: number
  readonly event_count: number
}

/** Validate a durable row read back from the session database. */
function storedRow(value: unknown): SessionRow {
  const row = value as Partial<Record<keyof SessionRow, unknown>>
  /* v8 ignore next 3 -- STRICT columns make a shape mismatch unreachable; keep the gate as a backstop. */
  if (typeof row.header !== 'string' || typeof row.inherited_event_count !== 'number'
    || typeof row.revision !== 'number' || typeof row.event_count !== 'number') {
    throw new Error('session database row does not match the session layout')
  }
  return {
    header: row.header,
    inherited_event_count: row.inherited_event_count,
    revision: row.revision,
    event_count: row.event_count,
  }
}

/** Validate one durable event row read back from the session database. */
function storedEventText(value: unknown): string {
  const row = value as Partial<Record<'event', unknown>>
  /* v8 ignore next -- the STRICT TEXT column cannot yield a non-string; keep the gate as a backstop. */
  if (typeof row.event !== 'string') throw new Error('session database event row does not match the session layout')
  return row.event
}

/** Refuse a read cursor that the database cannot bind. */
function requireCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`session read ${label} must be a non-negative safe integer, got ${value}`)
  }
  return value
}

/**
 * The Turso {@link SessionPersistence} backend. One connection serves every
 * handle; a created Session is process-local state until its first append or
 * flush writes its header row.
 */
export class TursoSessionPersistence extends SessionPersistence {
  /** Backend label for diagnostics and effects. */
  override readonly name = 'session-persistence-turso'

  private readonly ready: Promise<Database>
  /** Created Sessions with no durable row yet, visible to this instance only. */
  private readonly pending = new Map<SessionId, SessionStorageMetadata>()
  /** Ids claimed by a `create` racing another `create` for the same id. */
  private readonly reserved = new Set<SessionId>()
  /** Ids held by an active write handle of this instance. */
  private readonly owned = new Set<SessionId>()
  /** Open handles of this instance, swept closed on teardown. */
  private readonly handles = new Set<TursoSessionHandle>()
  /** Active write handles by session id: the routing target of published live events. */
  private readonly writers = new Map<SessionId, TursoSessionHandle>()
  /** Tail of the write queue: statements of concurrent writers never interleave. */
  private writes: Promise<void> = Promise.resolve()
  private closing: Promise<void> | undefined
  /** Cached prepared statements bound to the active Database handle. */
  private prepared: { readonly db: Database; readonly statements: Promise<TursoStatements> } | undefined

  /**
   * @param ctx - the owning plugin context.
   * @param config - validated plugin configuration.
   */
  private readonly compressThresholdBytes: number

  constructor(ctx: Context, public config: Config) {
    super(ctx)
    this.compressThresholdBytes = config.compressThresholdBytes ?? DEFAULT_COMPRESS_THRESHOLD_BYTES
    this.ready = openDatabase(config.path, config.journalMode ?? 'wal', {
      cacheSizeKiB: config.cacheSizeKiB ?? DEFAULT_CACHE_SIZE_KIB,
      mmapSizeBytes: config.mmapSizeBytes ?? DEFAULT_MMAP_SIZE_BYTES,
    })
    // Mark the rejection handled: every operation re-awaits `ready`, so an open
    // failure still surfaces to each caller instead of crashing the process.
    this.ready.catch(() => {})
  }

  /**
   * Create a new stored Session and take its write ownership.
   * @param header - the immutable header to store.
   * @param options - optional cancellation and the fork-inherited prefix length.
   * @returns the owned write handle.
   * @throws {SessionAlreadyExistsError} when the id is live or already stored.
   */
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const snapshot = materializeCreateHeader(header)
    const inheritedEventCount = requireInheritedCut(snapshot, options?.inheritedEventCount)
    const source = options?.parentSource
    if (source !== undefined) {
      const mismatch = checkForkSource(snapshot.id, snapshot, options?.inheritedEventCount, {
        endSeq: source.endSeq,
        continuation: materializeAppendBatch(source.continuation),
      })
      if (mismatch !== undefined) throw new HarnessError(mismatch, SESSION_FORK_INHERITED_COUNT_MISMATCH)
    }
    if (this.pending.has(snapshot.id) || this.reserved.has(snapshot.id)) {
      throw new SessionAlreadyExistsError(snapshot.id)
    }
    // Reserve synchronously so a concurrent create for the same id loses here
    // rather than after interleaving with the await below.
    this.reserved.add(snapshot.id)
    try {
      const db = await this.ready
      options?.signal?.throwIfAborted()
      if (await this.selectSession(db, snapshot.id) !== undefined) throw new SessionAlreadyExistsError(snapshot.id)
      this.pending.set(snapshot.id, { meta: snapshot, inheritedEventCount })
      this.owned.add(snapshot.id)
    } finally {
      this.reserved.delete(snapshot.id)
    }
    const handle = this.adopt(new TursoSessionHandle(this, snapshot.id, snapshot, inheritedEventCount, 'write', 0, false))
    if (source === undefined) return handle
    // This backend copies rather than shares the parent prefix, so the complete
    // fork history is written here and the cursor continues from its end.
    try {
      const prefix = await this.forkPrefix(source.sessionId, source.endSeq, options?.signal)
      const history = [...prefix, ...materializeAppendBatch(source.continuation)]
      if (history.length === 0) await handle.flush(options)
      else await handle.append(history, options)
      return handle
    } catch (error: unknown) {
      try { await handle.close() }
      catch (closeError: unknown) { throw new AggregateError([error, closeError], 'fork creation and handle cleanup failed') }
      throw error
    }
  }

  /**
   * Read the stored prefix a fork child copies, after an open writer of the
   * parent has stored its accepted events.
   * @param parentId - the stored Session the child inherits from.
   * @param endSeq - number of leading parent events the child copies.
   * @param signal - optional cancellation.
   * @returns the validated inherited prefix.
   * @throws {SessionPersistenceNotFoundError} when the parent has no stored row.
   * @throws {HarnessError} with `SESSION_FORK_PREFIX_NOT_PERSISTED` when the parent stores fewer than `endSeq` events.
   */
  private async forkPrefix(parentId: SessionId, endSeq: SessionLogOffsetType, signal?: AbortSignal): Promise<readonly SessionEvent[]> {
    const writer = this.writers.get(parentId)
    if (writer !== undefined) await writer.drainLive()
    signal?.throwIfAborted()
    const db = await this.ready
    signal?.throwIfAborted()
    const pending = this.pending.get(parentId)
    if (pending !== undefined) await this.materializeSession(db, parentId, pending)
    signal?.throwIfAborted()
    const row = await this.selectSession(db, parentId)
    if (row === undefined) throw new SessionPersistenceNotFoundError(parentId)
    const header = decodeHeader(row.header)
    assertStoredId(parentId, header)
    assertVersion(header)
    if (endSeq > row.event_count) {
      throw new HarnessError('Parent Session "' + parentId + '" is not persisted through ' + endSeq + ' events', 'SESSION_FORK_PREFIX_NOT_PERSISTED')
    }
    if (endSeq === 0) return []
    return await this.readEvents(db, parentId, header, 0, endSeq)
  }

  /**
   * Report that this backend cannot delete a Session.
   * @returns `delete: false`.
   */
  capabilities(): SessionPersistenceCapabilities {
    return { delete: false }
  }

  /**
   * Refuse deletion.
   * @param id - the Session the caller asked to reserve.
   * @returns never; always rejects.
   * @throws {HarnessError} with `SESSION_DELETE_UNSUPPORTED`.
   */
  reserveDeletion(id: SessionId, options?: SessionPersistenceReserveDeletionOptions): Promise<SessionDeletionReservation> {
    options?.signal?.throwIfAborted()
    return Promise.reject(new HarnessError('Session "' + id + '" cannot be deleted: Turso Session persistence does not support deletion', 'SESSION_DELETE_UNSUPPORTED'))
  }

  /**
   * Open an existing stored Session for `read` or single-writer `write`.
   * @param id - the stored Session to open.
   * @param access - `read` (no ownership) or `write` (in-process claim).
   * @param options - optional cancellation.
   * @returns the open handle.
   * @throws {SessionPersistenceNotFoundError} when the id is not stored.
   * @throws {SessionAlreadyOwnedError} for `write` when ownership is taken.
   */
  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const db = await this.ready
    options?.signal?.throwIfAborted()
    const pending = this.pending.get(id)
    if (pending !== undefined) {
      if (access === 'write') this.claim(id)
      return this.adopt(new TursoSessionHandle(this, id, pending.meta, pending.inheritedEventCount, access, 0, false))
    }
    const row = await this.selectSession(db, id)
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    const header = decodeHeader(row.header)
    assertStoredId(id, header)
    assertVersion(header)
    if (access !== 'write') {
      const read = new TursoSessionHandle(this, id, header, SessionLogOffset(row.inherited_event_count), access, row.event_count, true)
      return this.adopt(read)
    }
    this.claim(id)
    let primed: SessionEvent[]
    try {
      // A write open over a log this build cannot interpret refuses and leaves
      // no ownership behind, so a retry sees the same refusal. Keep the validated
      // events to satisfy the immediate resume read(0, undefined) without re-reading.
      primed = await this.readEvents(db, id, header, 0, undefined)
    } catch (error: unknown) {
      this.owned.delete(id)
      throw error
    }
    return this.adopt(new TursoSessionHandle(this, id, header, SessionLogOffset(row.inherited_event_count), 'write', row.event_count, true, primed))
  }

  /**
   * Materialize every Session created on this instance and not yet written.
   * @returns resolution once each pending Session has a durable header row.
   */
  async flush(): Promise<void> {
    const db = await this.ready
    const drained = [...this.writers.values()].map(async (handle) => { await handle.drainLive() })
    // A handle closing right now counts as flushed: its own close drains
    // durably and drops an unappended Session, so the barrier must not create
    // the row it is about to discard.
    const materialized = [...this.pending]
      .filter(([id]) => this.writers.get(id)?.isClosing !== true)
      .map(async ([id, stored]) => { await this.materializeSession(db, id, stored) })
    const failures = (await Promise.allSettled([...drained, ...materialized]))
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason as unknown)
    if (failures.length > 0) throw new AggregateError(failures, `${this.name} flush failed`)
  }

  /**
   * Observe one stored Session without opening it.
   * @param id - the stored Session to observe.
   * @param options - optional cancellation.
   * @returns the snapshot, or `undefined` when the Session is unknown here.
   */
  async stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted()
    const db = await this.ready
    options?.signal?.throwIfAborted()
    const pending = this.pending.get(id)
    if (pending !== undefined) return { header: pending.meta, revision: pendingRevision(id) }
    const row = await this.selectSession(db, id)
    if (row === undefined) return undefined
    return snapshotOf(id, row)
  }

  /**
   * List every Session stored on this instance, in no promised order.
   * @param options - optional cancellation.
   * @returns one snapshot per Session, including Sessions not yet materialized.
   */
  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted()
    const db = await this.ready
    options?.signal?.throwIfAborted()
    const { listSessions } = await this.statementsFor(db)
    const rows = (await listSessions.all()).map(storedRow)
    const snapshots = rows.map(row => snapshotOf(decodeHeader(row.header).id, row))
    for (const [id, stored] of this.pending) {
      snapshots.push({ header: stored.meta, revision: pendingRevision(id) })
    }
    return snapshots
  }

  /**
   * Release the database. Idempotent.
   * @returns resolution after the connection is closed.
   */
  close(): Promise<void> {
    this.closing ??= this.doClose()
    return this.closing
  }

  private async doClose(): Promise<void> {
    const failures: unknown[] = []
    // Every open handle drains before the connection goes away; one failed
    // drain must not strand the others or the database.
    for (const handle of [...this.handles]) {
      try { await handle.close() } catch (error: unknown) { failures.push(error) }
    }
    let db: Database
    try {
      db = await this.ready
    } catch {
      // The database never opened, so no handle above could have failed on a
      // drain: there is nothing left to report.
      return
    }
    await this.writes
    this.prepared = undefined
    await db.close()
    if (failures.length > 0) throw new AggregateError(failures, `${this.name} dispose failed`)
  }

  /**
   * The open connection, awaited by every handle operation.
   * @returns the connection once the open sequence has finished.
   */
  database(): Promise<Database> {
    return this.ready
  }

  /**
   * Register live-event, checkpoint, and teardown listeners for this instance.
   * Published events route by session id into that session's active write
   * handle; a session without one persists nothing.
   * @param ctx - the backend's resource-owning context.
   * @returns the disposer that closes every open handle after consumers unload.
   */
  install(ctx: Context): () => Promise<void> {
    const { writers } = this
    // Root disposal runs the disposer before closing the connection, so the
    // handle sweep still drains each routed buffer.
    const dispose = (): Promise<void> => this.close()
    return ctx.effect(function* () {
      yield dispose
      yield ctx.on('session/event', (session: Session, event) => {
        writers.get(session.id)?.receive(event)
      })
      yield ctx.on('session/flush', (session: Session) => writers.get(session.id)?.drainLive())
      yield ctx.on('session/disposed', (session: Session) => {
        const handle = writers.get(session.id)
        if (handle === undefined) return
        handle.close().catch((error: unknown) => {
          ctx.logger.warn(`session-persistence-turso: final drain for session "${session.id}" failed: ${String(error)}`)
        })
      })
    }, `${this.name} live routing and open handles`)
  }

  /**
   * Track one open handle and publish it as its session's routing target.
   * Registration precedes the caller's first routed event, so no event of an
   * announced session can miss its handle.
   * @param handle - the freshly constructed handle.
   * @returns the same handle.
   */
  private adopt(handle: TursoSessionHandle): TursoSessionHandle {
    this.handles.add(handle)
    if (handle.access === 'write') this.writers.set(handle.id, handle)
    return handle
  }

  /**
   * Stop routing to a handle that closed, and forget it.
   * @param handle - the handle releasing its slot.
   */
  retire(handle: TursoSessionHandle): void {
    this.handles.delete(handle)
    if (this.writers.get(handle.id) === handle) this.writers.delete(handle.id)
  }

  /** Claim write ownership, or refuse because another handle holds it. */
  private claim(id: SessionId): void {
    if (this.owned.has(id)) throw new SessionAlreadyOwnedError(id)
    this.owned.add(id)
  }

  /**
   * Release write ownership taken by a `create` or a write `open`.
   * @param id - the Session whose ownership is released.
   */
  release(id: SessionId): void {
    this.owned.delete(id)
  }

  /**
   * Record that a created Session now has a durable row.
   * @param id - the Session whose pending entry is retired.
   */
  materialized(id: SessionId): void {
    this.pending.delete(id)
  }

  /**
   * Drop a created Session that never wrote anything; the id becomes free.
   * @param id - the created Session to forget.
   */
  discardPending(id: SessionId): void {
    this.pending.delete(id)
  }

  /**
   * Run one write past every other write, so an open transaction never
   * interleaves with another writer's statements on the single connection.
   * @param work - the write to run once the queue reaches it.
   * @returns the write's own result.
   */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    // `writes` is always parked fulfilled, so a failed write never blocks the next.
    const run = this.writes.then(work)
    this.writes = run.then(() => {}, () => {})
    return run
  }

  private statementsFor(db: Database): Promise<TursoStatements> {
    if (this.prepared?.db === db) return this.prepared.statements
    const statements = (async (): Promise<TursoStatements> => ({
      selectSession: await db.prepare(`${SESSION_SELECT} WHERE id = ?`),
      listSessions: await db.prepare(`${SESSION_SELECT} ORDER BY id`),
      readEvents: await db.prepare('SELECT event FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?'),
      insertSession: await db.prepare('INSERT OR IGNORE INTO sessions (id, header, inherited_event_count, revision) VALUES (?, ?, ?, 0)'),
      insertEvent: await db.prepare('INSERT INTO events (session_id, seq, event) VALUES (?, ?, ?)'),
      bumpRevision: await db.prepare('UPDATE sessions SET revision = revision + 1 WHERE id = ?'),
    }))()
    statements.catch(() => { if (this.prepared?.statements === statements) this.prepared = undefined })
    this.prepared = { db, statements }
    return statements
  }

  private async selectSession(db: Database, id: SessionId): Promise<SessionRow | undefined> {
    const { selectSession } = await this.statementsFor(db)
    const row: unknown = await selectSession.get(id)
    return row === undefined ? undefined : storedRow(row)
  }

  /**
   * Durably append one validated contiguous batch for `header` in one
   * transaction: the single write primitive behind both the routed live path
   * and explicit appends, so an injected write failure affects either alike.
   * @param header - the stored header owning the log.
   * @param batch - contiguous events, already snapshot-validated.
   * @param inheritedEventCount - the header's fork-inherited prefix length.
   */
  async persistBatch(header: SessionHeader, batch: readonly SessionEvent[], inheritedEventCount = 0): Promise<void> {
    const db = await this.database()
    await this.appendEvents(db, header.id, { meta: header, inheritedEventCount: SessionLogOffset(inheritedEventCount) }, batch)
  }

  /**
   * Report a background live-write failure; the affected events stay buffered.
   * @param id - the Session whose routed batch failed.
   * @param error - the write failure.
   */
  reportWriteFailure(id: SessionId, error: unknown): void {
    this.ctx.logger.warn(`session-persistence-turso: background write for session "${id}" failed (buffered events retained): ${String(error)}`)
  }

  /**
   * Durability barrier for one handle: write the header row of a created
   * Session that has no events yet.
   * @param db - the open connection.
   * @param id - the Session to materialize.
   * @param stored - the header and inherited cut to store.
   */
  async flushSession(db: Database, id: SessionId, stored: SessionStorageMetadata): Promise<void> {
    await this.materializeSession(db, id, stored)
  }

  /** Write the header row of a created Session and retire its pending entry. */
  private async materializeSession(db: Database, id: SessionId, stored: SessionStorageMetadata): Promise<void> {
    await this.serialize(async () => {
      const { insertSession } = await this.statementsFor(db)
      await insertSession.run(id, JSON.stringify(stored.meta), stored.inheritedEventCount)
    })
    this.pending.delete(id)
    this.notifyFlushed(id)
  }

  /**
   * Read one contiguous slice of a stored log, validating the vocabulary this
   * build understands.
   * @param db - the open connection.
   * @param id - the Session to read.
   * @param header - the stored header owning the log.
   * @param offset - first event seq to include.
   * @param length - maximum number of events, or `undefined` for the rest.
   * @returns validated, frozen events in seq order.
   */
  async readEvents(
    db: Database,
    id: SessionId,
    header: SessionHeader,
    offset: number,
    length: number | undefined,
  ): Promise<SessionEvent[]> {
    const { readEvents } = await this.statementsFor(db)
    const rows = await readEvents.all(id, offset, length ?? -1)
    const events = rows.map(row => decodeEventText(storedEventText(row)))
    return validateStoredEvents(header, events)
  }

  /**
   * Append one validated contiguous batch and its header row in one transaction.
   * @param db - the open connection.
   * @param id - the Session the batch belongs to.
   * @param stored - the header and inherited cut to materialize alongside it.
   * @param batch - contiguous events, already snapshot-validated.
   */
  async appendEvents(db: Database, id: SessionId, stored: SessionStorageMetadata, batch: readonly SessionEvent[]): Promise<void> {
    await this.serialize(async () => {
      const { insertSession, insertEvent, bumpRevision } = await this.statementsFor(db)
      await db.exec('BEGIN IMMEDIATE')
      try {
        await insertSession.run(id, JSON.stringify(stored.meta), stored.inheritedEventCount)
        for (const event of batch) await insertEvent.run(id, event.seq, encodeEventText(event, this.compressThresholdBytes))
        await bumpRevision.run(id)
        await db.exec('COMMIT')
      } catch (error: unknown) {
        await db.exec('ROLLBACK')
        throw error
      }
    })
    this.pending.delete(id)
    this.notifyFlushed(id)
  }
}

type PreparedStatement = Awaited<ReturnType<Database['prepare']>>

interface TursoStatements {
  readonly selectSession: PreparedStatement
  readonly listSessions: PreparedStatement
  readonly readEvents: PreparedStatement
  readonly insertSession: PreparedStatement
  readonly insertEvent: PreparedStatement
  readonly bumpRevision: PreparedStatement
}

// seq is contiguous from 0 (enforced by assertContiguous), so MAX(seq)+1
// uses a single covering-index seek instead of scanning every event row.
const SESSION_SELECT = `SELECT header, inherited_event_count, revision,
  COALESCE((SELECT MAX(seq) + 1 FROM events WHERE session_id = sessions.id), 0) AS event_count
  FROM sessions`

/** Refuse a header/cut pair that cannot be stored faithfully. */
function requireInheritedCut(header: SessionHeader, inheritedEventCount: number | undefined): SessionLogOffset {
  if (header.isSeeded && inheritedEventCount === undefined) {
    throw new Error('seeded session header requires an inherited event count')
  }
  const cut = SessionLogOffset(inheritedEventCount ?? 0)
  if (!header.isSeeded && cut !== 0) {
    throw new Error('unseeded session header inherited event count must be 0')
  }
  return cut
}

/** Serialize one event row, transparently zstd-compressing payloads at or above `threshold` bytes. */
function encodeEventText(event: SessionEvent, threshold: number): string {
  const json = JSON.stringify(event)
  if (threshold <= 0 || Buffer.byteLength(json) < threshold) return json
  const compressed = ZSTD_EVENT_PREFIX + zstdCompressSync(json).toString('base64')
  return compressed.length < json.length ? compressed : json
}

/** Decode one stored event row, supporting both legacy plain JSON and zstd-prefixed rows. */
function decodeEventText(text: string): SessionEvent {
  if (!text.startsWith(ZSTD_EVENT_PREFIX)) return JSON.parse(text) as SessionEvent
  const inflated = zstdDecompressSync(Buffer.from(text.slice(ZSTD_EVENT_PREFIX.length), 'base64')).toString('utf8')
  return JSON.parse(inflated) as SessionEvent
}

/** Parse a stored header column. */
function decodeHeader(text: string): SessionHeader {
  return JSON.parse(text) as SessionHeader
}

/** Revision token of a Session with no durable row yet. */
function pendingRevision(id: SessionId): SessionPersistenceRevision {
  return SessionPersistenceRevision(`${id}:pending`)
}

/** Snapshot for one stored row. */
function snapshotOf(id: SessionId, row: SessionRow): SessionPersistenceSnapshot {
  return {
    header: decodeHeader(row.header),
    revision: SessionPersistenceRevision(`${id}:${row.revision}`),
    eventCount: row.event_count,
  }
}

/**
 * One open channel onto a stored Session. An append commits before it resolves,
 * so `flush` only materializes an otherwise empty created Session.
 */
class TursoSessionHandle implements SessionHandle {
  private closed = false
  private materialized: boolean
  private cursor: number
  /** One-shot validated full log captured during write open; consumed by the first read(0, undefined). */
  private primed: SessionEvent[] | undefined
  /** Routed live events awaiting their commit; read handles never admit any. */
  private readonly live: LiveBatch
  /** Serialized mutation order, so a live batch and an explicit append never interleave. */
  private mutations: Promise<void> = Promise.resolve()
  private closing: Promise<void> | undefined

  /** Whether a close has started on this handle. */
  get isClosing(): boolean { return this.closing !== undefined }

  /**
   * @param backend - the owning backend.
   * @param id - the stored Session this handle addresses.
   * @param header - the immutable stored header.
   * @param inheritedEventCount - the fork-inherited prefix length stored with the log.
   * @param access - whether this handle may mutate the log.
   * @param cursor - next logical seq to be appended.
   * @param materialized - whether the header row exists on the medium.
   * @param primed - optional validated full log from write-open verification.
   */
  constructor(
    private readonly backend: TursoSessionPersistence,
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    readonly access: SessionAccess,
    cursor: number,
    materialized: boolean,
    primed?: SessionEvent[],
  ) {
    this.cursor = cursor
    this.materialized = materialized
    this.primed = primed
    this.live = new LiveBatch({
      delayMs: LIVE_BATCH_MAX_DELAY_MS,
      maxEvents: LIVE_BATCH_MAX_EVENTS,
      commit: batch => this.commitBatch(batch),
      schedulable: () => access === 'write' && !this.closed && this.closing === undefined,
      report: (error) => { backend.reportWriteFailure(id, error) },
    })
  }

  /**
   * Read a slice of the stored log.
   * @param offset - first logical seq to include; defaults to `0`.
   * @param length - maximum events to return; defaults to the rest of the log.
   * @param options - optional cancellation.
   * @returns the slice plus the ownership state of its event values.
   */
  async read(offset = 0, length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    this.assertOpen('read')
    const from = requireCount(offset, 'offset')
    const take = length === undefined ? undefined : requireCount(length, 'length')
    options?.signal?.throwIfAborted()
    if (this.primed !== undefined) {
      const events = this.primed
      this.primed = undefined
      if (from === 0 && take === undefined) return { eventState: 'detached', events }
    }
    const db = await this.backend.database()
    options?.signal?.throwIfAborted()
    // Every read parses its own rows, so the returned values are caller-owned.
    const eventState: SessionSeedEventState = 'detached'
    return { eventState, events: await this.backend.readEvents(db, this.id, this.header, from, take) }
  }

  /**
   * Append a contiguous batch continuing this log.
   * @param events - the batch, in seq order.
   * @param options - optional cancellation.
   */
  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.assertWritable('append')
    options?.signal?.throwIfAborted()
    if (events.length === 0) return
    this.primed = undefined
    const batch = materializeAppendBatch(events)
    // Routed live events and explicit appends share one order: drain first so
    // an aborted append never takes admitted live events with it.
    await this.drainLive()
    return this.serialize(async () => {
      options?.signal?.throwIfAborted()
      await this.write(batch)
    })
  }

  /**
   * Admit one published live event into the batching window.
   * @param event - the announced event; it must continue the stored log.
   */
  receive(event: SessionEvent): void {
    this.primed = undefined
    // Unserializable data refuses here; the session store contains and logs it.
    this.live.admit(materializeAppendBatch([event]))
  }

  /**
   * Commit admitted live events; an explicit checkpoint retries a failed batch.
   * @returns durability completion, rejecting with the retained batch's failure.
   */
  drainLive(): Promise<void> {
    if (this.live.size === 0 && !this.live.active) return Promise.resolve()
    return this.live.drain()
  }

  /** Commit one admitted live batch through the same serialized write path. */
  private commitBatch(batch: readonly SessionEvent[]): Promise<void> {
    // close() awaits this chain, so a commit queued before it always lands.
    return this.serialize(() => this.write(batch))
  }

  /** Append one prepared batch and advance the cursor; the caller serializes. */
  private async write(batch: readonly SessionEvent[]): Promise<void> {
    assertContiguous(this.id, batch, this.cursor)
    await this.backend.persistBatch(this.header, batch, this.inheritedEventCount)
    this.materialized = true
    this.cursor += batch.length
    this.backend.materialized(this.id)
  }

  /** Run one mutation after every earlier one, whatever their outcome. */
  private serialize(work: () => Promise<void>): Promise<void> {
    // `mutations` is always parked fulfilled, so a failed write never blocks the next.
    const run = this.mutations.then(work)
    this.mutations = run.then(() => {}, () => {})
    return run
  }

  /**
   * Durability barrier: materialize this Session's header row. Appends are
   * already durable when they resolve, so this only writes an empty Session.
   * @param options - optional cancellation.
   */
  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.assertWritable('flush')
    options?.signal?.throwIfAborted()
    // One drain commits until its queue is empty, so nothing admitted before
    // this checkpoint is left behind; later events get their own deadline.
    await this.drainLive()
    const db = await this.backend.database()
    options?.signal?.throwIfAborted()
    await this.backend.flushSession(db, this.id, { meta: this.header, inheritedEventCount: this.inheritedEventCount })
    this.materialized = true
    this.backend.materialized(this.id)
  }

  /**
   * Release this handle: a write handle that never appended discards its
   * created Session; every write handle releases ownership. Idempotent.
   * @returns resolution after release.
   */
  close(): Promise<void> {
    return this.closing ??= this.doClose()
  }

  private async doClose(): Promise<void> {
    const failures: unknown[] = []
    try {
      // A last routed event can arrive while this drain runs; repeat until quiet.
      for (;;) {
        await this.drainLive()
        await this.mutations
        if (this.live.size === 0) break
      }
    } catch (error: unknown) {
      failures.push(error)
    }
    await this.mutations
    this.primed = undefined
    this.closed = true
    if (this.access === 'write') {
      if (!this.materialized) this.backend.discardPending(this.id)
      this.backend.release(this.id)
    }
    this.backend.retire(this)
    if (failures.length > 0) {
      throw failures[0] instanceof Error ? failures[0] : new Error(String(failures[0]))
    }
  }

  /** Delegate to {@link close}. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  private assertOpen(operation: string): void {
    if (this.closed || this.closing !== undefined) throw new SessionHandleClosedError(this.id, operation)
  }

  private assertWritable(operation: string): void {
    this.assertOpen(operation)
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
  }
}

/**
 * Mount the Turso Session-persistence backend as `ctx.sessionPersistence`.
 * @param ctx - the owning plugin context.
 * @param config - the database path and journal mode.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const backend = new TursoSessionPersistence(ctx, config)
  // Consumers unload first, so the handle sweep and its routed drains run
  // before the connection closes.
  backend.install(ctx)
  // An unusable database (foreign schema version, unwritable path) fails the
  // mount rather than every later session operation.
  await backend.database()
}
