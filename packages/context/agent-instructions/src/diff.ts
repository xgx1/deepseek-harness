/**
 * Line-level diffs for instruction change batches.
 *
 * A change batch normally repeats the whole file. Once a Session has already
 * been given that file's previous content, the batch carries only the changed
 * lines; the model still holds the earlier copy, and the file on disk stays
 * authoritative. Rendering happens here rather than in a request listener
 * because an agent-loop request is deep-frozen and Cordis' `llm/stream`
 * waterfall discards replacement arguments — and because model-visible text
 * must equal logged text, which only the producer can guarantee.
 *
 * Myers (1986) edit script, two context lines per hunk, and no output when the
 * rendering would not be smaller than the file. Ported from `dsh-context-diff`
 * (MIT, Copyright (c) 2026 rwbymoe).
 *
 * @module @deepseek-ai/dsh-agent-instructions/diff
 */

/** Context lines kept before and after each change, as anchors. */
const CONTEXT_LINES = 2

/**
 * Upper bound on the edit distance the exact algorithm attempts (`D` in Myers).
 * A file that changes this much renders larger than itself, so the caller's
 * size guard rejects it anyway; paying for an exact answer there buys nothing.
 */
const MAX_EDIT_DISTANCE = 1000

/** One run of changes with its surrounding context anchors. */
export interface DiffHunk {
  /** Unchanged lines immediately before the change. */
  readonly before: readonly string[]
  /** Lines only the previous version had. */
  readonly removed: readonly string[]
  /** Lines only the current version has. */
  readonly added: readonly string[]
  /** Unchanged lines immediately after the change. */
  readonly after: readonly string[]
}

/** A rendered-level description of the difference between two versions. */
export interface LineDiff {
  /** `exact` is the Myers edit script; `approx` lists lines without positions. */
  readonly kind: 'exact' | 'approx'
  /** Ordered change runs; empty when the versions differ only in whitespace. */
  readonly hunks: readonly DiffHunk[]
}

interface EditOp {
  readonly op: 'equal' | 'delete' | 'insert'
  readonly line: string
}

/** Read a line the walk-back has already proven in range. */
const lineAt = (lines: readonly string[], index: number): string => lines[index] ?? ''

/** Read a diagonal furthest-reaching value the walk-back has already proven in range. */
const farAt = (buffer: Int32Array, index: number): number => buffer[index] ?? 0

/**
 * Shortest edit script between two line arrays, or undefined past the limit.
 * @param a - previous lines.
 * @param b - current lines.
 * @returns ordered edit operations, or undefined when the distance exceeds {@link MAX_EDIT_DISTANCE}.
 */
function myers(a: readonly string[], b: readonly string[]): EditOp[] | undefined {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n === 0) return b.map(line => ({ op: 'insert' as const, line }))
  if (m === 0) return a.map(line => ({ op: 'delete' as const, line }))

  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 2)
  const trace: Int32Array[] = []
  let found = false
  let lastDistance = 0
  for (let d = 0; d <= max; d++) {
    if (d > MAX_EDIT_DISTANCE) break
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && farAt(v, offset + k - 1) < farAt(v, offset + k + 1))
        ? farAt(v, offset + k + 1)
        : farAt(v, offset + k - 1) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) { x++; y++ }
      v[offset + k] = x
      if (x >= n && y >= m) { found = true; lastDistance = d; break }
    }
    if (found) break
  }
  if (!found) return undefined

  const ops: EditOp[] = []
  let x = n
  let y = m
  for (let d = lastDistance; d > 0; d--) {
    const snapshot = trace[d]
    if (snapshot === undefined) return undefined
    const at = (diagonal: number): number => farAt(snapshot, diagonal + d + 1)
    const k = x - y
    const previousK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const previousX = at(previousK)
    const previousY = previousX - previousK
    while (x > previousX && y > previousY) {
      x--; y--
      ops.push({ op: 'equal', line: lineAt(a, x) })
    }
    if (x === previousX) { y--; ops.push({ op: 'insert', line: lineAt(b, y) }) }
    else { x--; ops.push({ op: 'delete', line: lineAt(a, x) }) }
  }
  while (x > 0 && y > 0) { x--; y--; ops.push({ op: 'equal', line: lineAt(a, x) }) }
  while (x > 0) { x--; ops.push({ op: 'delete', line: lineAt(a, x) }) }
  while (y > 0) { y--; ops.push({ op: 'insert', line: lineAt(b, y) }) }
  return ops.reverse()
}

/**
 * Difference between two instruction versions, as change runs with anchors.
 * @param previous - content the model already has.
 * @param next - current file content.
 * @returns the edit runs, approximated when the file changed past the exact limit.
 */
export function lineDiff(previous: string, next: string): LineDiff {
  const a = previous.split('\n')
  const b = next.split('\n')
  const ops = myers(a, b)
  if (ops === undefined) {
    const kept = new Set(a)
    const current = new Set(b)
    const removed = a.filter(line => !current.has(line))
    const added = b.filter(line => !kept.has(line))
    if (removed.length === 0 && added.length === 0) return { kind: 'approx', hunks: [] }
    return { kind: 'approx', hunks: [{ before: [], removed, added, after: [] }] }
  }

  const hunks: DiffHunk[] = []
  let cursor = 0
  let position = 0
  while (cursor < ops.length) {
    const op = ops[cursor]
    if (op === undefined) break
    if (op.op === 'equal') { position++; cursor++; continue }
    const start = position
    const removed: string[] = []
    const added: string[] = []
    while (cursor < ops.length) {
      const current = ops[cursor]
      if (current === undefined || current.op === 'equal') break
      if (current.op === 'delete') { removed.push(current.line); position++ }
      else added.push(current.line)
      cursor++
    }
    hunks.push({
      before: a.slice(Math.max(0, start - CONTEXT_LINES), start),
      removed,
      added,
      after: a.slice(start + removed.length, start + removed.length + CONTEXT_LINES),
    })
    while (cursor < ops.length) {
      const current = ops[cursor]
      if (current === undefined || current.op !== 'equal') break
      position++
      cursor++
    }
  }
  return { kind: 'exact', hunks }
}

/**
 * Render a diff body for one instruction file.
 * @param previous - content the model already has.
 * @param next - current file content.
 * @returns the diff body, or undefined when there is nothing to render.
 */
export function renderLineDiff(previous: string, next: string): string | undefined {
  const diff = lineDiff(previous, next)
  if (diff.hunks.length === 0) return undefined
  const out: string[] = ['```text']
  diff.hunks.forEach((hunk, index) => {
    if (diff.hunks.length > 1) out.push(`# hunk ${index + 1}`)
    for (const line of hunk.before) out.push(`  ${line}`)
    for (const line of hunk.removed) out.push(`- ${line}`)
    for (const line of hunk.added) out.push(`+ ${line}`)
    for (const line of hunk.after) out.push(`  ${line}`)
    if (diff.hunks.length > 1) out.push('')
  })
  out.push('```')
  out.push('`-` removed, `+` added, unprefixed lines are context anchors.')
  return out.join('\n')
}
