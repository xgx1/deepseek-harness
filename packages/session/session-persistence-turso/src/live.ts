/** Write-behind batching for one active write handle's routed live events. @module */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Maximum wait before a routed live batch starts writing; matches the JSONL backend. */
export const LIVE_BATCH_MAX_DELAY_MS = 200
/** Routed live events that start a write before the delay elapses, bounding one batch. */
export const LIVE_BATCH_MAX_EVENTS = 256

/** What the batching window needs from the handle that owns it. */
export interface LiveBatchOptions {
  /** Milliseconds the first admitted event may wait before its commit starts. */
  readonly delayMs: number
  /** Admitted event count that starts a commit without waiting for the deadline. */
  readonly maxEvents: number
  /** Commit one admitted batch; a rejection retains it for the next explicit drain. */
  commit(batch: readonly SessionEvent[]): Promise<void>
  /** Whether the automatic path may arm the deadline (false once the handle closes). */
  readonly schedulable: () => boolean
  /** Observes a deadline- or count-driven commit failure. */
  readonly report: (error: unknown) => void
}

/**
 * Events the backend routed into a Session's active write handle, held until
 * the batching deadline or an explicit durability checkpoint commits them.
 * A drain commits until the queue is empty, so an event admitted mid-commit
 * joins the same drain. A failed commit keeps its batch at the head of the
 * queue, halts the automatic path, and lets the next drain retry in order.
 */
export class LiveBatch {
  private admitted: SessionEvent[] = []
  private deadline: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private halted = false

  constructor(private readonly options: LiveBatchOptions) {}

  /** Admitted events awaiting commit. */
  get size(): number { return this.admitted.length }

  /** Whether a drain is in progress. */
  get active(): boolean { return this.running !== undefined }

  /**
   * Admit an exclusively owned batch and arm the deadline for the first one.
   * @param batch - validated live events continuing the log in seq order.
   */
  admit(batch: readonly SessionEvent[]): void {
    this.admitted.push(...batch)
    if (this.halted || !this.options.schedulable()) return
    if (this.admitted.length >= this.options.maxEvents) {
      // The count bound commits now instead of waiting for the deadline.
      void this.drain().catch(this.options.report)
      return
    }
    this.deadline ??= setTimeout(() => {
      this.deadline = undefined
      void this.drain().catch(this.options.report)
    }, this.options.delayMs)
  }

  /**
   * Commit every admitted event in order; concurrent callers join one drain.
   * @returns durability completion, rejecting with the failure that retained its batch.
   */
  drain(): Promise<void> {
    // An explicit checkpoint is what retries a halted automatic path.
    this.halted = false
    this.running ??= this.commitAll().finally(() => { this.running = undefined })
    return this.running
  }

  private clearDeadline(): void {
    if (this.deadline === undefined) return
    clearTimeout(this.deadline)
    this.deadline = undefined
  }

  private async commitAll(): Promise<void> {
    while (this.admitted.length > 0) {
      this.clearDeadline()
      const batch = this.admitted.splice(0, this.options.maxEvents)
      try {
        await this.options.commit(batch)
      } catch (error: unknown) {
        // Retention keeps arrival order: the failed batch precedes later arrivals.
        this.admitted = batch.concat(this.admitted)
        this.halted = true
        throw error
      }
    }
  }
}
