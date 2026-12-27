/** Generated schema-region detection for frozen historical Session format references. */

import { describe, expect, it } from 'vitest'
import { historicalSchemaRegion } from './historical-schema-region.ts'

const FILE = 'docs/persistence-changes/historical-formats/v1.md'
const START = '<!-- persistence-format-schema:start -->'
const END = '<!-- persistence-format-schema:end -->'

const source = (body: string): string => `# Format v1

${START}
${body}
${END}

Tail prose
`

describe('historicalSchemaRegion', () => {
  it('returns the end-exclusive content range between the markers', () => {
    expect(historicalSchemaRegion(FILE, source('schema'))).toEqual([3, 4])
  })

  it.each([
    'docs/persistence-changes/historical-formats/v0.md',
    'docs/persistence-changes/historical-formats/v2.md',
    'docs/persistence-changes/historical-formats/v10.md',
    'docs/persistence-changes/historical-formats/v1.zh.md',
    'docs/persistence-changes/historical-formats/v0.zh.md',
  ])('accepts canonical path %s', (file) => {
    expect(historicalSchemaRegion(file, source('schema'))).toEqual([3, 4])
  })

  it.each([
    'docs/persistence-changes/historical-formats/v01.md',
    'docs/persistence-changes/historical-formats/v-1.md',
    'docs/persistence-changes/historical-formats/v1.2.md',
    'docs/persistence-changes/historical-formats/v1.txt',
    'docs/persistence-changes/historical-formats/v1.zh.zh.md',
    'docs/persistence-changes/historical-formats/notes-v1.md',
    'docs/persistence-changes/historical-formats/sub/v1.md',
    'packages/x/docs/persistence-changes/historical-formats/v1.md',
    'docs/persistence-changes/historical-formats/v1.md.bak',
  ])('ignores non-canonical path %s', (file) => {
    expect(historicalSchemaRegion(file, source('schema'))).toBeUndefined()
  })

  it('accepts CRLF line endings', () => {
    expect(historicalSchemaRegion(FILE, source('schema').replaceAll('\n', '\r\n'))).toEqual([3, 4])
  })

  it('returns an empty range when the markers are adjacent', () => {
    expect(historicalSchemaRegion(FILE, `# Format v1\n\n${START}\n${END}\n`)).toEqual([3, 3])
  })

  it.each([
    ['no markers', '# Format v1\n\ntext\n'],
    ['only a start marker', `# Format v1\n${START}\nschema\n`],
    ['only an end marker', `# Format v1\nschema\n${END}\n`],
    ['a third schema marker', `# Format v1\n${START}\nschema\n${END}\n${START}\n`],
    ['a marker with leading whitespace', `# Format v1\n ${START}\nschema\n${END}\n`],
    ['an uppercase marker pair', `# Format v1\n${START.toUpperCase()}\nschema\n${END.toUpperCase()}\n`],
    ['reversed markers', `# Format v1\n${END}\nschema\n${START}\n`],
    ['a marker embedded in prose', `# Format v1\ntext ${START}\nschema\n${END}\n`],
  ])('returns undefined for %s', (_name, text) => {
    expect(historicalSchemaRegion(FILE, text)).toBeUndefined()
  })
})
