/** Parsing and completeness checks shared by the JSDoc gates. */

import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  checkParams,
  checkReturns,
  parseJsDoc,
  parseTags,
  pointer,
  rawJsDoc,
  reportViolations,
} from './jsdoc.ts'

const lines = (...items: string[]): string => items.join('\n')

interface FunctionInfo {
  readonly sf: ts.SourceFile
  readonly parameters: readonly ts.ParameterDeclaration[]
  readonly returnType: ts.TypeNode | undefined
}

function functionInfo(code: string): FunctionInfo {
  const sf = ts.createSourceFile('fixture.ts', code, ts.ScriptTarget.Latest, true)
  const declaration = sf.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.body !== undefined)
  if (declaration === undefined || !ts.isFunctionDeclaration(declaration)) throw new Error('fixture source has no function body')
  return { sf, parameters: declaration.parameters, returnType: declaration.type }
}

describe('pointer and rawJsDoc', () => {
  it('reports the one-based source line of a node', () => {
    const sf = ts.createSourceFile('fixture.ts', lines('// header', 'export function f(): void {}'), ts.ScriptTarget.Latest, true)
    const statement = sf.statements[0]
    if (statement === undefined) throw new Error('fixture source has no statement')
    expect(pointer('packages/group/pkg/src/index.ts', sf, statement)).toBe('packages/group/pkg/src/index.ts:2')
  })

  it('returns the last JSDoc block attached to a node', () => {
    const code = lines(
      '/** First. */',
      '/* plain comment */',
      '/** Second. */',
      'function f(): void {}',
    )
    const sf = ts.createSourceFile('fixture.ts', code, ts.ScriptTarget.Latest, true)
    const statement = sf.statements[0]
    if (statement === undefined) throw new Error('fixture source has no statement')
    expect(rawJsDoc(code, statement)).toBe('/** Second. */')
  })

  it('ignores ordinary comments and returns empty when no JSDoc exists', () => {
    const code = lines('// note', '/* block */', 'function f(): void {}')
    const sf = ts.createSourceFile('fixture.ts', code, ts.ScriptTarget.Latest, true)
    const statement = sf.statements[0]
    if (statement === undefined) throw new Error('fixture source has no statement')
    expect(rawJsDoc(code, statement)).toBe('')
    expect(rawJsDoc('function f(): void {}', statement)).toBe('')
  })
})

describe('parseJsDoc', () => {
  it('returns an empty document for an empty block', () => {
    expect(parseJsDoc('')).toEqual({ doc: '', mode: null, hasMode: false })
    expect(parseJsDoc('/** */')).toEqual({ doc: '', mode: null, hasMode: false })
  })

  it('collapses paragraphs and separates them with a blank line', () => {
    const raw = lines('/**', ' * First paragraph', ' * continues here.', ' *', ' * Second paragraph.', ' */')
    expect(parseJsDoc(raw)).toEqual({
      doc: 'First paragraph continues here.\n\nSecond paragraph.',
      mode: null,
      hasMode: false,
    })
  })

  it('keeps bullet items on separate lines and flushes an intro directly above them', () => {
    const raw = lines(
      '/**',
      ' * Intro line',
      ' * - first item',
      ' *   continued',
      ' * - second item',
      ' *',
      ' * After list.',
      ' */',
    )
    expect(parseJsDoc(raw).doc).toBe('Intro line\n\n- first item continued\n- second item\n\nAfter list.')
  })

  it('renders @link references as plain text', () => {
    expect(parseJsDoc('/** See {@link Foo} and {@link Bar.baz}. */').doc).toBe('See Foo and Bar.baz.')
  })

  it.each(['emit', 'waterfall', 'parallel', 'serial', 'bail'] as const)('parses @mode %s', (mode) => {
    const raw = lines('/**', ' * Description.', ' * @mode ' + mode, ' */')
    expect(parseJsDoc(raw)).toEqual({ doc: 'Description.', mode, hasMode: true })
  })

  it.each(['fast', 'emit extra'])('marks malformed @mode %s as present without a mode', (tag) => {
    const raw = lines('/**', ' * Description.', ' * @mode ' + tag, ' */')
    expect(parseJsDoc(raw)).toEqual({ doc: 'Description.', mode: null, hasMode: true })
  })

  it('ignores block-tag continuations and tag-looking list lines after the first tag', () => {
    const raw = lines('/**', ' * Description.', ' * @param x - value', ' * continued tag text', ' * - not a list item', ' */')
    expect(parseJsDoc(raw)).toEqual({ doc: 'Description.', mode: null, hasMode: false })
  })

  it('strips trailing whitespace and accepts CRLF line endings', () => {
    const raw = lines('/**', ' * Description.   ', ' * @returns result', ' */').replaceAll('\n', '\r\n')
    expect(parseJsDoc(raw)).toEqual({ doc: 'Description.', mode: null, hasMode: false })
  })
})

describe('parseTags', () => {
  it('parses @param and @returns descriptions with optional separators and continuations', () => {
    const raw = lines(
      '/**',
      ' * Description.',
      ' * @param a - first value',
      ' *   continued here',
      ' * @param b second value',
      ' * @param [c] - optional value',
      ' * @param d — em dash description',
      ' * @returns the result',
      ' *   across lines',
      ' */',
    )
    const parsed = parseTags(raw)
    expect([...parsed.params]).toEqual([
      ['a', 'first value continued here'],
      ['b', 'second value'],
      ['c', 'optional value'],
      ['d', 'em dash description'],
    ])
    expect(parsed.returns).toBe('the result across lines')
  })

  it('parses @return aliases, empty descriptions, and absent returns', () => {
    const alias = parseTags(lines('/**', ' * @return the answer', ' */'))
    expect(alias.returns).toBe('the answer')
    const empty = parseTags(lines('/**', ' * @param a', ' * @param b -', ' * @returns', ' */'))
    expect([...empty.params]).toEqual([['a', ''], ['b', '']])
    expect(empty.returns).toBe('')
    expect(parseTags('/** Description only. */').returns).toBeNull()
  })

  it('stops a description at blank lines and other block tags', () => {
    const raw = lines('/**', ' * @param a - value', ' *', ' * not a continuation', ' * @returns result', ' */')
    const parsed = parseTags(raw)
    expect([...parsed.params]).toEqual([['a', 'value']])
    expect(parsed.returns).toBe('result')
  })

  it('stops description parsing on other block tags without losing earlier values', () => {
    const parsed = parseTags(lines('/**', ' * @param a - value', ' * @deprecated', ' * @returns result', ' */'))
    expect([...parsed.params]).toEqual([['a', 'value']])
    expect(parsed.returns).toBe('result')
  })

  it('joins a continuation line onto an empty @param or @returns description', () => {
    const parsed = parseTags(lines('/**', ' * @param a', ' *   first line', ' * @returns', ' *   result line', ' */'))
    expect([...parsed.params]).toEqual([['a', 'first line']])
    expect(parsed.returns).toBe('result line')
  })
})

describe('checkParams', () => {
  it('reports missing, empty, stale, and binding-pattern parameters in order', () => {
    const { sf, parameters } = functionInfo('function f(a: string, { b }: { b: string }): void {}')
    const violations: string[] = []
    checkParams(
      'where',
      'exported',
      parameters,
      new Map([['b', 'named.'], ['a', ''], ['ghost', 'stale.']]),
      sf,
      () => false,
      violations,
    )
    expect(violations).toEqual([
      'where: @param a has an empty description.',
      "where: parameter '{ b }' is a binding pattern; the exported API needs simple identifier parameters so @param can name them.",
      'where: @param b does not match any parameter (stale tag?).',
      'where: @param ghost does not match any parameter (stale tag?).',
    ])
  })

  it('skips exempt parameters but still rejects unrelated stale tags', () => {
    const { sf, parameters } = functionInfo('function f(this: object, x: string, next: () => void): void {}')
    const exempt = (parameter: ts.ParameterDeclaration): boolean =>
      ts.isIdentifier(parameter.name) && (parameter.name.text === 'this' || parameter.name.text === 'next')
    const violations: string[] = []
    checkParams('where', 'event', parameters, new Map([['x', 'value']]), sf, exempt, violations)
    expect(violations).toEqual([])
    const documentedExempt: string[] = []
    checkParams('where', 'event', parameters, new Map([['x', 'value'], ['next', 'delegate']]), sf, exempt, documentedExempt)
    expect(documentedExempt).toEqual([])
    const stale: string[] = []
    checkParams('where', 'event', parameters, new Map([['x', 'value'], ['ghost', 'stale']]), sf, exempt, stale)
    expect(stale).toEqual(['where: @param ghost does not match any parameter (stale tag?).'])
  })

  it('reports each missing parameter once in declaration order', () => {
    const { sf, parameters } = functionInfo('function f(a: string, b: number): void {}')
    const violations: string[] = []
    checkParams('where', 'exported', parameters, new Map(), sf, () => false, violations)
    expect(violations).toEqual(['where is missing @param a.', 'where is missing @param b.'])
  })
})

describe('checkReturns', () => {
  it('requires an explicit return annotation even when @returns is present', () => {
    const { sf, returnType } = functionInfo('function f() { return 1 }')
    const violations: string[] = []
    checkReturns('where', returnType, 'value', sf, violations)
    expect(violations).toEqual([
      'where has no return type annotation; annotate it explicitly so the gate can classify the result.',
    ])
  })

  it.each(['void', 'Promise<void>'])('exempts a %s return from @returns', (annotation) => {
    const { sf, returnType } = functionInfo('function f(): ' + annotation + ' {}')
    const violations: string[] = []
    checkReturns('where', returnType, null, sf, violations)
    expect(violations).toEqual([])
  })

  it('reports a missing or empty @returns for a concrete return type', () => {
    const { sf, returnType } = functionInfo('function f(): string { return "" }')
    const missing: string[] = []
    checkReturns('where', returnType, null, sf, missing)
    expect(missing).toEqual(['where is missing @returns (return type: string).'])
    const empty: string[] = []
    checkReturns('where', returnType, '', sf, empty)
    expect(empty).toEqual(['where: @returns has an empty description.'])
    const documented: string[] = []
    checkReturns('where', returnType, 'the string', sf, documented)
    expect(documented).toEqual([])
  })
})

describe('reportViolations', () => {
  it('is silent when no violations were collected', () => {
    expect(() => { reportViolations('gate', []) }).not.toThrow()
  })

  it('throws one aggregate error naming every violation', () => {
    let message = ''
    try {
      reportViolations('verify-example', ['line one', 'line two'])
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toBe('verify-example: 2 JSDoc completeness violation(s) (see AGENTS.md):\n  line one\n  line two')
  })
})
