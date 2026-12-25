/** Independent Session snapshots and passive event subscriptions. */

import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq, interruptedTurnClosers, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionId, SessionEvent, SessionHeader, SessionLogOffset as SessionLogOffsetType, SessionSeqCursor } from '@deepseek-ai/dsh-session'
import type { SessionPersistence, SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  DEFAULT_MAX_MESSAGES, paginate, paginateSlice, pageRecords, entryFor, addressId,
  validateHistoryWindow, validateAddress, rejectNotFound,
} from '../history.ts'
import { EventListener, ProjectionListener } from './listener.ts'
import { SessionAssistantStreamsListener } from './assistant-stream.ts'
import type {
  SessionEventFrame, SessionEventsPage, SessionPageRequest,
  SessionObserveEventRequest, SessionProjectionsRequest, SessionProjectionFrame,
  SessionAddress, SessionProjectionBaseline, SessionProjectionValues, SessionProjectionsValue, SessionWaitOutput, SessionHistoryRecord,
} from '../types.ts'


/** Minimum stored event count before tail-only cold reads bypass full-log restoration. */
const COLD_TAIL_MIN_EVENTS = 400
/** Initial tail slice size read from persistence on a cold tail open or page read. */
const INITIAL_TAIL_READ_EVENTS = 256
/** Maximum projection-cache lag (in events) served via tail-only restore before falling back to full load. */
const MAX_TAIL_PROJECTION_GAP = 2000
/** Bounded LRU capacity of cold tail snapshots retained across passive follow/warmup reads. */
const COLD_TAIL_CACHE_CAPACITY = 64

interface ColdTailEntry {
  readonly persistenceIdentity: symbol
  readonly revision: SessionPersistenceRevision
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly baseSeq: SessionLogOffsetType
  readonly events: readonly SessionEvent[]
  readonly cursor: SessionSeqCursor
  projections?: ProjectionSnapshot
}

/** Fast-path opening snapshot produced without restoring seq 0..baseSeq-1. */
export interface ColdFollowSnapshot {
  readonly header: SessionHeader
  readonly projections: SessionProjectionBaseline
  readonly page: SessionEventsPage
}

type TailTurnStatus =
  | { readonly balanced: true }
  | { readonly balanced: false; readonly openTurnStartIndex: number }
  | { readonly balanced: 'unknown' }

function tailTurnStatus(events: readonly SessionEvent[]): TailTurnStatus {
  for (let index = events.length - 1; index >= 0; index--) {
    const type = events[index]?.type
    if (type === 'turn/end') return { balanced: true }
    if (type === 'turn/start') return { balanced: false, openTurnStartIndex: index }
  }
  return { balanced: 'unknown' }
}

/** Session snapshots do not share lifetime with passive subscriptions. */
export class HistoryController {

  /** Reconnect state for this controller's assistant subscriptions. */
  readonly streamsListener: SessionAssistantStreamsListener
  /** Bounded LRU of cold tail reads keyed by SessionId and validated by persistence revision. */
  private readonly tailCache = new Map<SessionId, ColdTailEntry>()

  /** @param ctx - Host context carrying Session reads and projections. */
  constructor(private readonly ctx: Context) {
    this.streamsListener = new SessionAssistantStreamsListener(this.ctx)
  }

  /**
   * Read a passive page of Session events at an exact cut.
   * @param request - Session identity and optional cut and page window.
   * @param signal - read cancellation.
   * @returns a page at the supplied cut, or the observed log end when omitted.
   */
  async events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const spec = resolveHistoryRequest(request)
    try {
      const coldPage = await this.readColdPage(spec, signal)
      if (coldPage !== undefined) return coldPage
      return await this.usingObservation({ sessionId: addressId(request.address), projection: request.address.kind === 'subagent' }, signal, (observation) => {
        validateObservationAddress(request.address, observation)
        return history(observation, spec)
      })
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
      throw error
    }
  }

  /**
   * Attempt a tail-only cold opening snapshot (header + exact projections + tail page)
   * without loading seq 0..baseSeq-1. Returns undefined when live, small, uncached, or
   * migration-required so callers fall back to full observation.
   * @param spec - resolved page request with the tail message budget.
   * @param signal - cancellation signal for the read.
   * @returns the tail-only snapshot, or undefined when the caller must observe fully.
   */
  async readColdFollow(
    spec: SessionPageRequest & { readonly maxMessages: number },
    signal: AbortSignal,
  ): Promise<ColdFollowSnapshot | undefined> {
    const sessionId = addressId(spec.address)
    if (this.ctx.sessions.get(sessionId) !== undefined) {
      this.tailCache.delete(sessionId)
      return undefined
    }
    const persistence = this.ctx.get('sessionPersistence')
    const registry = this.ctx.get('sessionProjections')
    const projCache = this.ctx.get('sessionProjectionCache')
    if (persistence === undefined || registry === undefined || projCache === undefined) return undefined
    const snapshot = await this.statCold(persistence, sessionId, spec.address, signal)
    if (snapshot === undefined) return undefined
    const cached = this.getCachedTail(sessionId, persistence.identity, snapshot.revision)
    if (cached !== undefined && cached.projections !== undefined) {
      const sliced = paginateSlice(
        cached.events, cached.baseSeq, undefined, spec.maxMessages, cached.cursor, spec.turnWindow, spec.maxEvents,
      )
      if (sliced.satisfied) {
        if (cached.header.cwd === undefined) rejectNotFound(spec.address)
        validateAddress(spec.address, cached.header, cached.inheritedEventCount, cached.projections)
        return {
          header: cached.header,
          projections: { asOfSeq: cached.projections.asOfSeq, values: cached.projections.values as SessionProjectionValues },
          page: { cursor: cached.cursor, records: pageRecords(sliced.events), hasMore: sliced.hasMore },
        }
      }
    }
    const total = snapshot.eventCount
    let handle: Awaited<ReturnType<typeof persistence.open>>
    try {
      handle = await persistence.open(sessionId, 'read', { signal })
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'Session read was cancelled', {}, { cause: error })
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') rejectNotFound(spec.address)
      return undefined
    }
    try {
      if (this.ctx.sessions.get(sessionId) !== undefined || handle.header.id !== sessionId) return undefined
      const cpRows = projCache.checkpointRowsForIdentity(handle.header, handle.inheritedEventCount)
      const cpFloor = cpRows === undefined ? undefined : registry.restoreFloor(cpRows)
      if (
        cpRows === undefined
        || cpFloor === undefined
        || cpFloor === 0
        || cpFloor >= total
        || (total - cpFloor) > MAX_TAIL_PROJECTION_GAP
      ) return undefined
      let chunk = INITIAL_TAIL_READ_EVENTS
      let loaded: SessionEvent[] = []
      let loadedStart = total
      let start = Math.max(0, Math.min(total - chunk, cpFloor))
      for (;;) {
        const expected = loadedStart - start
        const part = (await handle.read(start, loaded.length === 0 ? undefined : expected, { signal })).events
        if (signal.aborted) throw new RemoteError('gateway/cancelled', 'Session read was cancelled', {})
        if (part.length !== expected || (part.length > 0 && part[0]?.seq !== start)) return undefined
        loaded = loaded.length === 0 ? [...part] : [...part, ...loaded]
        loadedStart = start
        const status = tailTurnStatus(loaded)
        if (status.balanced === 'unknown' && loadedStart > 0) {
          start = Math.max(0, loadedStart - chunk)
          chunk *= 2
          continue
        }
        const logical = status.balanced === false
          ? [...loaded, ...interruptedTurnClosers(loaded.slice(status.openTurnStartIndex))]
          : loaded
        const logicalCursor: SessionSeqCursor = logical.at(-1)?.seq ?? -1
        const sliced = paginateSlice(
          logical, SessionLogOffset(loadedStart), undefined, spec.maxMessages, logicalCursor, spec.turnWindow, spec.maxEvents,
        )
        if (!sliced.satisfied && loadedStart > 0) {
          start = Math.max(0, loadedStart - chunk)
          chunk *= 2
          continue
        }
        const projStart = cpFloor - loadedStart
        if (projStart < 0) return undefined
        let restored: ReturnType<typeof registry.restore>
        try {
          restored = registry.restore(cpRows, logical.slice(projStart), cpFloor, handle.header, handle.inheritedEventCount)
        } catch {
          return undefined
        }
        if (this.ctx.sessions.get(sessionId) !== undefined) return undefined
        const projSnapshot = restored.snapshot
        const projBaseline: SessionProjectionBaseline = {
          asOfSeq: projSnapshot.asOfSeq,
          values: projSnapshot.values as SessionProjectionValues,
        }
        if (handle.header.cwd === undefined) rejectNotFound(spec.address)
        validateAddress(spec.address, handle.header, handle.inheritedEventCount, projSnapshot)
        this.storeCachedTail(sessionId, {
          persistenceIdentity: persistence.identity,
          revision: snapshot.revision,
          header: handle.header,
          inheritedEventCount: handle.inheritedEventCount,
          baseSeq: SessionLogOffset(loadedStart),
          events: Object.freeze(logical),
          cursor: logicalCursor,
          projections: projSnapshot,
        })
        return {
          header: handle.header,
          projections: projBaseline,
          page: { cursor: logicalCursor, records: pageRecords(sliced.events), hasMore: sliced.hasMore },
        }
      }
    } catch (error: unknown) {
      if (remoteErrorOf(error) !== undefined) throw error
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'Session read was cancelled', {}, { cause: error })
      return undefined
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /**
   * Warm a cold Session's tail snapshot in the controller cache without activating an Agent.
   * @param sessionId - Session whose tail is warmed.
   * @param signal - cancellation signal for the read.
   * @returns true when the Session is live or warmed in the tail cache.
   */
  async warmColdTail(sessionId: SessionId, signal: AbortSignal): Promise<boolean> {
    if (this.ctx.sessions.get(sessionId) !== undefined) return true
    const spec = resolveHistoryRequest({
      address: { kind: 'session', sessionId },
      maxMessages: 30,
      maxEvents: 150,
      turnWindow: { minMessages: 10, minTurns: 1 },
    })
    const fast = await this.readColdFollow(spec, signal).catch(() => undefined)
    if (fast !== undefined) return true
    try {
      await this.usingObservation({ sessionId, projection: true }, signal, () => true)
      return true
    } catch {
      return false
    }
  }

  private async readColdPage(
    spec: SessionPageRequest & { readonly maxMessages: number },
    signal: AbortSignal,
  ): Promise<SessionEventsPage | undefined> {
    if (spec.address.kind === 'subagent') return undefined
    const sessionId = addressId(spec.address)
    if (this.ctx.sessions.get(sessionId) !== undefined) {
      this.tailCache.delete(sessionId)
      return undefined
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    const snapshot = await this.statCold(persistence, sessionId, spec.address, signal)
    if (snapshot === undefined) return undefined
    const cached = this.getCachedTail(sessionId, persistence.identity, snapshot.revision)
    if (cached !== undefined) {
      const cursor = spec.throughSeq === undefined ? cached.cursor
        : spec.throughSeq === -1 ? -1 : SessionSeq(spec.throughSeq)
      if (cursor > cached.cursor) {
        throw new RemoteError('gateway/bad-request', `session history cut ${String(cursor)} exceeds ${String(cached.cursor)}`, {})
      }
      if (cursor === -1 || spec.beforeSeq === undefined || spec.beforeSeq > cached.baseSeq) {
        const sliced = paginateSlice(
          cached.events, cached.baseSeq,
          spec.beforeSeq === undefined ? undefined : SessionLogOffset(spec.beforeSeq),
          spec.maxMessages, cursor, spec.turnWindow, spec.maxEvents,
        )
        if (sliced.satisfied) {
          if (cached.header.cwd === undefined) rejectNotFound(spec.address)
          validateAddress(spec.address, cached.header, cached.inheritedEventCount, cached.projections)
          return { cursor, records: pageRecords(sliced.events), hasMore: sliced.hasMore }
        }
      }
    }
    // Only slice historical pages strictly inside stored persisted events; synthetic closers fall back.
    if (spec.beforeSeq === undefined || spec.throughSeq === undefined || spec.throughSeq < 0 || spec.throughSeq >= snapshot.eventCount) {
      return undefined
    }
    let handle: Awaited<ReturnType<typeof persistence.open>>
    try {
      handle = await persistence.open(sessionId, 'read', { signal })
    } catch {
      return undefined
    }
    try {
      if (this.ctx.sessions.get(sessionId) !== undefined || handle.header.id !== sessionId) return undefined
      if (handle.header.cwd === undefined) rejectNotFound(spec.address)
      validateAddress(spec.address, handle.header, handle.inheritedEventCount, undefined)
      const endOffset = Math.min(spec.throughSeq + 1, spec.beforeSeq)
      if (endOffset <= 0) return { cursor: SessionSeq(spec.throughSeq), records: [], hasMore: false }
      let chunk = INITIAL_TAIL_READ_EVENTS
      let loaded: SessionEvent[] = []
      let loadedStart = endOffset
      let start = Math.max(0, endOffset - chunk)
      for (;;) {
        const part = (await handle.read(start, loadedStart - start, { signal })).events
        if (signal.aborted) throw new RemoteError('gateway/cancelled', 'Session read was cancelled', {})
        if (part.length === 0 && loadedStart > start) return undefined
        loaded = loaded.length === 0 ? [...part] : [...part, ...loaded]
        loadedStart = start
        const sliced = paginateSlice(
          loaded, SessionLogOffset(loadedStart), SessionLogOffset(spec.beforeSeq),
          spec.maxMessages, SessionSeq(spec.throughSeq), spec.turnWindow, spec.maxEvents,
        )
        if (sliced.satisfied || loadedStart === 0) {
          return { cursor: SessionSeq(spec.throughSeq), records: pageRecords(sliced.events), hasMore: sliced.hasMore }
        }
        start = Math.max(0, loadedStart - chunk)
        chunk *= 2
      }
    } catch (error: unknown) {
      if (remoteErrorOf(error) !== undefined) throw error
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'Session read was cancelled', {}, { cause: error })
      return undefined
    } finally {
      await handle.close().catch(() => {})
    }
  }

  private async statCold(
    persistence: SessionPersistence,
    sessionId: SessionId,
    address: SessionAddress,
    signal: AbortSignal,
  ): Promise<{ readonly revision: SessionPersistenceRevision; readonly eventCount: number } | undefined> {
    let snapshot: Awaited<ReturnType<typeof persistence.stat>>
    try {
      snapshot = await persistence.stat(sessionId, { signal })
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'Session read was cancelled', {}, { cause: error })
      return undefined
    }
    if (snapshot === undefined) rejectNotFound(address)
    if (this.ctx.sessions.get(sessionId) !== undefined) {
      this.tailCache.delete(sessionId)
      return undefined
    }
    if (snapshot.formatStatus === 'migration-required' || snapshot.eventCount === undefined || snapshot.eventCount <= COLD_TAIL_MIN_EVENTS) {
      return undefined
    }
    return { revision: snapshot.revision, eventCount: snapshot.eventCount }
  }

  private getCachedTail(
    sessionId: SessionId,
    persistenceIdentity: symbol,
    revision: SessionPersistenceRevision,
  ): ColdTailEntry | undefined {
    const cached = this.tailCache.get(sessionId)
    if (cached === undefined || cached.persistenceIdentity !== persistenceIdentity || cached.revision !== revision) {
      return undefined
    }
    this.tailCache.delete(sessionId)
    this.tailCache.set(sessionId, cached)
    return cached
  }

  private storeCachedTail(sessionId: SessionId, entry: ColdTailEntry): void {
    this.tailCache.delete(sessionId)
    this.tailCache.set(sessionId, entry)
    while (this.tailCache.size > COLD_TAIL_CACHE_CAPACITY) {
      const oldest = this.tailCache.keys().next().value
      if (oldest === undefined) break
      this.tailCache.delete(oldest)
    }
  }

  /**
   * Subscribe to Session events without reading or activating the Session.
   * @param request - Session address to subscribe.
   * @param signal - stream cancellation.
   * @returns subscription readiness followed by event frames; readiness does not establish existence.
   */
  async *observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    using listener = new EventListener(this.ctx, addressId(request.address), signal)
    yield { type: 'ready' }
    yield* listener.events()
  }

  /**
   * Read exact projections or migration cache hints without activating the Session.
   * @param request - Session identity whose exact projection baseline is required.
   * @param signal - read cancellation.
   * @returns exact sequenced values, migration cache hints, or null when absent.
   */
  async projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    const { sessionId } = request
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    try {
      signal.throwIfAborted()
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        const snapshot = this.ctx.sessionProjections.getProjections(live)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if ('error' in snapshot) throw snapshot.error
        return { kind: 'sequenced', asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
      } else {
        const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
        signal.throwIfAborted()
        if (stored?.formatStatus === 'migration-required') {
          const cached = this.ctx.sessionProjections.getProjectionsFromCache(stored.header)
          return { kind: 'migration-required', values: { ...cached?.values } as SessionProjectionValues }
        }
        return await this.usingObservation({ sessionId: request.sessionId, projection: true }, signal, observation => ({
          kind: 'sequenced' as const,
          ...projections(observation),
        }))
      }
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
        return null
      }
      if (signal.aborted || code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'Session projection read was cancelled', {}, { cause: error })
      }
      if (remoteErrorOf(error) !== undefined) throw error
      throw new RemoteError('gateway/internal', 'Session projection read failed', {}, { cause: error })
    }
  }

  /**
   * Subscribe to projection changes without reading a baseline.
   * @param request - Session identity to subscribe without reading a baseline.
   * @param signal - stream cancellation.
   * @returns readiness followed by one change frame per driven event, listing every key it published.
   */
  async *observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    using listener = new ProjectionListener(this.ctx, request.sessionId, signal)
    yield { type: 'ready' }
    yield* listener.changes()
  }

  /**
   * Read bounded committed assistant messages through a stopping cursor.
   * @param sessionId - Session whose committed assistant messages are requested.
   * @param afterSeq - exclusive lower bound.
   * @param throughSeq - inclusive stopping-state cursor.
   * @param maxMessages - positive assistant record limit.
   * @param signal - caller cancellation, independent of a completed wait deadline.
   * @returns newest-first assistant messages and whether further matching records were omitted.
   */
  async assistantOutput(
    sessionId: SessionId, afterSeq: number, throughSeq: number, maxMessages: number, signal: AbortSignal,
  ): Promise<SessionWaitOutput> {
    return this.usingObservation({ sessionId, projection: false }, signal, (observation) => {
      if (throughSeq > observation.cursor) {
        throw new RemoteError('gateway/internal', 'Session history no longer covers the wait cursor', {})
      }
      const records: SessionHistoryRecord[] = []
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = observation.events
      for (let index = throughSeq; index > afterSeq; index--) {
        const event = events[index] as SessionEvent
        if (event.type !== 'assistant/message' || !isAppendSurfaceEvent(event)) continue
        if (records.length === maxMessages) return { records, truncated: true }
        records.push(entryFor(event))
      }
      return { records, truncated: false }
    })
  }

  /**
   * Acquire a read without activating a Session; projections are opt-in.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - omitted to transfer lease ownership to the caller.
   * @returns a lease the caller must dispose.
   */
  usingObservation(
    request: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal, callback?: undefined,
  ): Promise<SessionObservation>
  /**
   * Keep the borrowed lease alive until the callback settles, then dispose it.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - synchronous or asynchronous computation; retain a separate lease if it must escape.
   * @returns the callback result; read and callback failures propagate.
   */
  usingObservation<T>(
    request: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal,
    callback: (observation: SessionObservation) => T,
  ): Promise<Awaited<T>>
  async usingObservation<T>(
    { sessionId, projection }: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal,
    callback?: (observation: SessionObservation) => T,
  ): Promise<SessionObservation | Awaited<T>> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: projection ? 'all' : 'none' })
    } catch (error: unknown) {
      const code = (error as { readonly code?: unknown } | null | undefined)?.code
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      if (code === 'SESSION_QUERY_ABORTED') {
        // Keep the query's own message: cancellation detail was visible before this mapping.
        throw new RemoteError('gateway/cancelled',
          error instanceof Error ? error.message : 'Session read was cancelled', {}, { cause: error })
      }
      throw error
    }
    try {
      signal.throwIfAborted()
    } catch (error: unknown) {
      observation[Symbol.dispose]()
      throw error
    }
    if (callback === undefined) return observation
    using ownedObservation = observation
    return await callback(ownedObservation)
  }
}

/**
 * Validate an Address against the exact read used by a Controller.
 * @param address - caller-supplied Session address.
 * @param observation - borrowed read; subagent addresses require projections.
 */
export function validateObservationAddress(address: SessionAddress, observation: SessionObservation): void {
  if (observation.header.cwd === undefined) rejectNotFound(address)
  validateAddress(address, observation.header, observation.inheritedEventCount, observation.projections)
}

/**
 * Convert a borrowed observation to one page without acquiring or retaining it.
 * @param observation - exact read cut owned by the caller.
 * @param request - validated page window and optional inclusive cut.
 * @returns a chronological page at the requested cut.
 */
export function history(observation: SessionObservation, request: Omit<SessionPageRequest, 'address'> & { readonly maxMessages: number }): SessionEventsPage {
  const cursor = request.throughSeq === undefined ? observation.cursor
    : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
  if (cursor > observation.cursor) {
    throw new RemoteError('gateway/bad-request', `session history cut ${String(cursor)} exceeds ${String(observation.cursor)}`, {})
  }
  const page = paginate(
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    observation.events,
    request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
    request.maxMessages,
    cursor,
    request.turnWindow,
    request.maxEvents,
  )
  return { cursor, records: pageRecords(page.events), hasMore: page.hasMore }
}

/**
 * Convert the projection baseline without acquiring or retaining its observation.
 * @param observation - projected read cut owned by the caller.
 * @returns the exact baseline; missing projection support fails explicitly.
 */
export function projections(observation: SessionObservation): SessionProjectionBaseline {
  const snapshot = observation.projections
  if (snapshot === undefined) throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
  return { asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
}

/**
 * Validate and resolve the history page window.
 * @param request - external history window.
 * @returns the validated request with an explicit message budget.
 */
export function resolveHistoryRequest(request: SessionPageRequest): SessionPageRequest & { readonly maxMessages: number } {
  if (request.throughSeq !== undefined
    && (!Number.isSafeInteger(request.throughSeq) || request.throughSeq < -1 || Object.is(request.throughSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'throughSeq must be an integer greater than or equal to -1', {})
  }
  if (request.beforeSeq !== undefined
    && (!Number.isSafeInteger(request.beforeSeq) || request.beforeSeq < 0 || Object.is(request.beforeSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'beforeSeq must be a non-negative safe integer', {})
  }
  validateHistoryWindow(request)
  return { ...request, maxMessages: request.maxMessages ?? DEFAULT_MAX_MESSAGES }
}
