import { describe, expect, it } from 'vitest'
import { lineDiff, renderLineDiff } from '../src/diff.ts'
import { renderInstructionChanges, type ChangeRenderItem } from '../src/render.ts'

const lines60 = Array.from({ length: 60 }, (_, index) => `- rule ${index + 1}: keep the workspace tidy`)
const V1 = lines60.join('\n')
const V2 = lines60.map(line => line.replace('rule 30:', 'rule 30 changed:')).join('\n')

function item(action: 'set' | 'replace' | 'remove', content: string): ChangeRenderItem {
  return {
    change: { action, scope: 'ws', path: 'AGENTS.md' },
    file: { displayPath: 'AGENTS.md', absolutePath: '/work/AGENTS.md', content },
  }
}

describe('lineDiff', () => {
  it('reports one change run with context anchors', () => {
    const diff = lineDiff(V1, V2)
    expect(diff.kind).toBe('exact')
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]?.removed).toEqual(['- rule 30: keep the workspace tidy'])
    expect(diff.hunks[0]?.added).toEqual(['- rule 30 changed: keep the workspace tidy'])
    expect(diff.hunks[0]?.before).toHaveLength(2)
    expect(diff.hunks[0]?.after).toHaveLength(2)
  })

  it('falls back to a complete replacement past the exact edit limit', () => {
    const wide = Array.from({ length: 700 }, (_, index) => `old ${index}`).join('\n')
    const rewritten = Array.from({ length: 700 }, (_, index) => `new ${index}`).join('\n')
    const diff = lineDiff(wide, rewritten)
    expect(diff.kind).toBe('approx')
    expect(diff.hunks[0]?.removed).toHaveLength(700)
    expect(diff.hunks[0]?.added).toHaveLength(700)
  })
})

describe('renderLineDiff', () => {
  it('renders pure insertions and deletions at file edges', () => {
    const inserted = lineDiff('a\nb', 'a\nb\nc')
    expect(inserted.kind).toBe('exact')
    expect(inserted.hunks).toHaveLength(1)
    expect(inserted.hunks[0]?.added).toEqual(['c'])
    const deleted = lineDiff('a\nb\nc', 'a\nb')
    expect(deleted.kind).toBe('exact')
    expect(deleted.hunks).toHaveLength(1)
    expect(deleted.hunks[0]?.removed).toEqual(['c'])
    const removedHead = lineDiff('a\nb\nc', 'c')
    expect(removedHead.hunks[0]?.removed).toEqual(['a', 'b'])
    const addedHead = lineDiff('c', 'a\nb\nc')
    expect(addedHead.hunks[0]?.added).toEqual(['a', 'b'])
  })

  it('replaces a small file exactly when no lines are shared', () => {
    const diff = lineDiff('a\nb', 'd\nc\nc\nc')
    expect(diff.kind).toBe('exact')
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]?.removed).toEqual(['a', 'b'])
    expect(diff.hunks[0]?.added).toEqual(['d', 'c', 'c', 'c'])
    const replaced = lineDiff('old', 'new')
    expect(replaced.hunks[0]?.removed).toEqual(['old'])
    expect(replaced.hunks[0]?.added).toEqual(['new'])
    expect(renderLineDiff('a\nb', 'd\nc\nc\nc')).toContain('- b\n+ d\n+ c\n+ c\n+ c')
  })

  it('renders multiple hunks with their context anchors', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n')
    const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'J'].join('\n')
    const body = renderLineDiff(before, after)
    expect(body).toContain('# hunk 1')
    expect(body).toContain('# hunk 2')
    expect(body).toContain('- b\n+ B')
    expect(body).toContain('- j\n+ J')
  })

  it('renders the changed lines and is far smaller than the file', () => {
    const body = renderLineDiff(V1, V2)
    expect(body).toContain('- - rule 30: keep the workspace tidy')
    expect(body).toContain('+ - rule 30 changed: keep the workspace tidy')
    expect(Buffer.byteLength(body ?? '', 'utf8')).toBeLessThan(Buffer.byteLength(V1, 'utf8') / 3)
  })

  it('returns nothing when the content is identical', () => {
    expect(renderLineDiff(V1, V1)).toBeUndefined()
  })

  it('renders a complete replacement when the exact edit distance is exceeded', () => {
    const wide = Array.from({ length: 700 }, (_, index) => `line ${index}`)
    const reordered = [...wide].reverse()
    const diff = lineDiff(wide.join('\n'), reordered.join('\n'))
    expect(diff.kind).toBe('approx')
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]?.removed).toEqual(wide)
    expect(diff.hunks[0]?.added).toEqual(reordered)
    const body = renderLineDiff(wide.join('\n'), reordered.join('\n'))
    expect(body).toContain('- line 699')
    expect(body).toContain('+ line 699')
  })
})

describe('lineDiff past the exact limit', () => {
  it('keeps exact diffs at the edit limit and switches to replacement past it', () => {
    const base = Array.from({ length: 1_000 }, (_, index) => `line ${index}`)
    const atLimit = base.map((line, index) => index < 500 ? `${line} changed` : line)
    expect(lineDiff(base.join('\n'), atLimit.join('\n')).kind).toBe('exact')
    const overLimit = base.map((line, index) => index < 501 ? `${line} changed` : line)
    const diff = lineDiff(base.join('\n'), overLimit.join('\n'))
    expect(diff.kind).toBe('approx')
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]?.removed).toEqual(base)
    expect(diff.hunks[0]?.added).toEqual(overLimit)
  })

  it('keeps a repeated added line and prefers the full file over an incomplete diff', () => {
    const previousLines = Array.from({ length: 2_000 }, (_, index) => `rule ${index}`)
    const nextLines = previousLines.map((line, index) => index < 501 ? `${line} changed` : line)
    const repeated = previousLines[previousLines.length - 1]!
    nextLines.push(repeated)
    const previous = previousLines.join('\n')
    const next = nextLines.join('\n')
    const diff = lineDiff(previous, next)
    expect(diff.kind).toBe('approx')
    expect(diff.hunks[0]?.removed).toEqual(previousLines)
    expect(diff.hunks[0]?.added).toEqual(nextLines)
    expect(diff.hunks[0]?.added).toContain(repeated)
    expect(diff.hunks[0]?.added).toContain('rule 0 changed')
    const rendered = renderInstructionChanges([item('replace', next)], 1_000_000, undefined, () => previous)
    expect(rendered.text).toContain('Use the following content instead of the previously loaded instructions')
    expect(rendered.text).not.toContain('Below is a line diff')
    expect(rendered.text).toContain(`${repeated}\n${repeated}`)
  })
})

describe('renderInstructionChanges with a previous copy', () => {
  it('sends only the difference when the model already has the file', () => {
    const rendered = renderInstructionChanges([item('replace', V2)], 65536, undefined, () => V1)
    expect(rendered.text).toContain('Below is a line diff against the copy of this file you already have')
    expect(rendered.text).toContain('+ - rule 30 changed: keep the workspace tidy')
    expect(rendered.text).not.toContain('- rule 31: keep the workspace tidy\n- rule 32')
    expect(Buffer.byteLength(rendered.text, 'utf8')).toBeLessThan(Buffer.byteLength(V1, 'utf8') / 2)
    expect(rendered.changes.map(change => change.path)).toEqual(['AGENTS.md'])
  })

  it('repeats the whole file when the difference would be larger', () => {
    const small = ['# rules', '- be short', '- ask first'].join('\n')
    const changed = ['# rules', '- be short', '- ask before deleting'].join('\n')
    const rendered = renderInstructionChanges([item('replace', changed)], 65536, undefined, () => small)
    expect(rendered.text).toContain('Use the following content instead of the previously loaded instructions')
    expect(rendered.text).toContain('- ask before deleting')
  })

  it('keeps a first-time section in full even when other content is known', () => {
    const rendered = renderInstructionChanges([item('set', V2)], 65536, undefined, () => V1)
    expect(rendered.text).toContain('Additional instructions from: AGENTS.md')
    expect(rendered.text).toContain('- rule 1: keep the workspace tidy')
  })

  it('repeats the whole file when no previous copy is known', () => {
    const rendered = renderInstructionChanges([item('replace', V2)], 65536)
    expect(rendered.text).toContain('Use the following content instead of the previously loaded instructions')
    expect(rendered.text).toContain('- rule 31: keep the workspace tidy')
  })
})
