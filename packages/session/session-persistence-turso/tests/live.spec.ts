/** Live batch: deadline, event-count short-circuit, retention, and recovery arming. @module */
import { afterEach, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { LiveBatch, type LiveBatchOptions } from '../src/live.ts'

const event = (seq: number): SessionEvent<'turn/start'> => ({
  type: 'turn/start', seq: SessionSeq(seq), time: 0, data: { turn: seq + 1 },
})

function batch(options: Partial<LiveBatchOptions> = {}): LiveBatch {
  return new LiveBatch({
    delayMs: 10,
    maxEvents: 2,
    commit: async () => {},
    schedulable: () => true,
    report: () => {},
    ...options,
  })
}

afterEach(() => { vi.useRealTimers() })

it('commits every admitted event once the deadline expires, in one batch', async () => {
  vi.useFakeTimers()
  const commits: number[][] = []
  const live = batch({ commit: async (events) => { commits.push(events.map(e => e.seq)) } })
  live.admit([event(0)])
  await vi.advanceTimersByTimeAsync(9)
  expect(commits).toEqual([])
  live.admit([event(1)])
  await vi.advanceTimersByTimeAsync(1)
  expect(commits).toEqual([[0, 1]])
  expect(live.size).toBe(0)
})

it('starts a commit immediately when the event-count bound is reached', async () => {
  vi.useFakeTimers()
  const commits: number[][] = []
  const live = batch({ commit: async (events) => { commits.push(events.map(e => e.seq)) } })
  live.admit([event(0), event(1)])
  // The count bound does not wait for the deadline.
  await vi.advanceTimersByTimeAsync(0)
  expect(commits).toEqual([[0, 1]])
})

it('retains a failed batch in order, pauses the automatic path, and recovers at an explicit drain', async () => {
  vi.useFakeTimers()
  const reported: unknown[] = []
  let fail = true
  const commits: number[][] = []
  const live = batch({
    commit: async (events) => {
      if (fail) throw new Error('write refused')
      commits.push(events.map(e => e.seq))
    },
    report: (error) => { reported.push(error) },
  })
  live.admit([event(0)])
  await vi.advanceTimersByTimeAsync(10)
  expect(reported).toHaveLength(1)
  expect(live.size).toBe(1)
  // A later event joins the retained one and arms nothing while halted.
  live.admit([event(1)])
  await vi.advanceTimersByTimeAsync(40)
  expect(reported).toHaveLength(1)
  fail = false
  await live.drain()
  expect(commits).toEqual([[0, 1]])
})

it('commits an event admitted during a drain in the same drain, in order', async () => {
  vi.useFakeTimers()
  const commits: number[][] = []
  const live = batch({
    commit: async (events) => {
      commits.push(events.map(e => e.seq))
      if (events.some(e => e.seq === 1)) return
      // An event arriving mid-commit joins the same drain after the batch.
      live.admit([event(1)])
    },
  })
  live.admit([event(0)])
  await vi.advanceTimersByTimeAsync(10)
  expect(commits).toEqual([[0], [1]])
  expect(live.size).toBe(0)
})

it('admits nothing into the automatic path while the handle is unschedulable', async () => {
  vi.useFakeTimers()
  let schedulable = false
  const commits: number[][] = []
  const live = batch({
    schedulable: () => schedulable,
    commit: async (events) => { commits.push(events.map(e => e.seq)) },
  })
  live.admit([event(0)])
  await vi.advanceTimersByTimeAsync(50)
  expect(commits).toEqual([])
  schedulable = true
  await live.drain()
  expect(commits).toEqual([[0]])
})
