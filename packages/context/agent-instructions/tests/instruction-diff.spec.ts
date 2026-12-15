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

  it('falls back to an unordered approximation past the exact edit limit', () => {
    const wide = Array.from({ length: 700 }, (_, index) => `old ${index}`).join('\n')
    const rewritten = Array.from({ length: 700 }, (_, index) => `new ${index}`).join('\n')
    const diff = lineDiff(wide, rewritten)
    expect(diff.kind).toBe('approx')
    expect(diff.hunks[0]?.removed).toHaveLength(700)
    expect(diff.hunks[0]?.added).toHaveLength(700)
  })
})

describe('renderLineDiff', () => {
  it('renders the changed lines and is far smaller than the file', () => {
    const body = renderLineDiff(V1, V2)
    expect(body).toContain('- - rule 30: keep the workspace tidy')
    expect(body).toContain('+ - rule 30 changed: keep the workspace tidy')
    expect(Buffer.byteLength(body ?? '', 'utf8')).toBeLessThan(Buffer.byteLength(V1, 'utf8') / 3)
  })

  it('returns nothing when the content is identical', () => {
    expect(renderLineDiff(V1, V1)).toBeUndefined()
  })

  it('returns nothing when an approximated change has no differing lines', () => {
    const wide = Array.from({ length: 700 }, (_, index) => `line ${index}`)
    const reordered = [...wide].reverse()
    const diff = lineDiff(wide.join('\n'), reordered.join('\n'))
    expect(diff.kind).toBe('approx')
    expect(diff.hunks).toHaveLength(0)
    expect(renderLineDiff(wide.join('\n'), reordered.join('\n'))).toBeUndefined()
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
