/** Literal source-group and attribution-policy checks over persistence schema graphs. */

import { describe, expect, it } from 'vitest'
import {
  matchingSourceCompatibility,
  sourceKindGroups,
  validSourceCompatibility,
} from './persistence-source-policy.ts'
import type { SchemaNode, SchemaProperty, SourceCompatibility } from './persistence-schema-model.ts'

const literal = (value: string | number | boolean): SchemaNode => ({ kind: 'literal', value })
const primitive = (type: 'string' | 'number'): SchemaNode => ({ kind: 'primitive', type })
const object = (properties: readonly SchemaProperty[]): SchemaNode => ({ kind: 'object', properties, indices: [] })
const kindProperty = (type: number, optional = false): SchemaProperty => ({ name: 'kind', type, optional })

interface PolicyFixture {
  readonly nodes: readonly SchemaNode[]
  readonly owner: SchemaNode
  readonly property: SchemaProperty
}

interface PolicyFixtureOptions {
  readonly role?: 'user' | 'developer' | 'upload'
  readonly sourceKinds?: readonly string[]
  readonly binding?: SourceCompatibility['binding']
  readonly attributionKinds?: readonly string[]
  readonly omitPolicy?: boolean
  readonly propertyName?: string
  readonly propertyOptional?: boolean
  readonly roleOptional?: boolean
  readonly omitRole?: boolean
  readonly ownerKind?: 'string'
}

/** Build a source union of the given kind literals and an owner record carrying role and source. */
function fixture(options: PolicyFixtureOptions = {}): PolicyFixture {
  const role = options.role ?? 'user'
  const binding = options.binding ?? (role === 'developer' ? 'session.developer-message.source' : 'session.user-message.source')
  const sourceKinds = options.sourceKinds ?? ['upload', 'assistant']
  const nodes: SchemaNode[] = [literal('user'), literal('developer'), literal('upload')]
  const roleIndex = role === 'developer' ? 1 : role === 'upload' ? 2 : 0
  const alternatives = sourceKinds.map((kind) => {
    const kindIndex = nodes.push(literal(kind)) - 1
    return nodes.push(object([kindProperty(kindIndex)])) - 1
  })
  const sourceType = nodes.push({ kind: 'union', types: alternatives }) - 1
  const compatibility: SourceCompatibility = {
    version: 1,
    policy: 'session-source-attribution',
    binding,
    discriminator: 'kind',
    unknownKinds: 'preserve',
    attributionKinds: [...(options.attributionKinds ?? ['upload'])],
  }
  const property: SchemaProperty = {
    name: options.propertyName ?? 'source',
    type: sourceType,
    optional: options.propertyOptional ?? false,
    ...(options.omitPolicy === true ? {} : { compatibility }),
  }
  const roleProperty: SchemaProperty = { name: 'role', type: roleIndex, optional: options.roleOptional ?? false }
  const properties = options.omitRole === true ? [property] : [roleProperty, property]
  const owner: SchemaNode = options.ownerKind === 'string' ? primitive('string') : object(properties)
  return { nodes, owner, property }
}

describe('sourceKindGroups', () => {
  it('groups union alternatives by their required literal kind', () => {
    const nodes: readonly SchemaNode[] = [
      { kind: 'union', types: [1, 2, 3] },
      object([kindProperty(4)]),
      object([kindProperty(5)]),
      object([kindProperty(6)]),
      literal('upload'),
      literal('assistant'),
      literal('upload'),
    ]
    const groups = sourceKindGroups(nodes, 0)
    expect([...(groups ?? [])]).toEqual([['upload', [1, 3]], ['assistant', [2]]])
  })

  it('accepts a single closed source record without a union wrapper', () => {
    const nodes: readonly SchemaNode[] = [object([kindProperty(1)]), literal('upload')]
    expect([...(sourceKindGroups(nodes, 0) ?? [])]).toEqual([['upload', [0]]])
  })

  it.each([
    ['a union alternative that is not an object', [{ kind: 'union', types: [1] }, primitive('string')]],
    ['a missing kind property', [object([])]],
    ['an optional kind property', [object([kindProperty(1, true)]), literal('upload')]],
    ['a kind property that is not a literal', [object([kindProperty(1)]), primitive('string')]],
    ['a numeric kind literal', [object([kindProperty(1)]), literal(7)]],
    ['an empty kind literal', [object([kindProperty(1)]), literal('')]],
    ['an out-of-range source index', []],
  ] as const)('returns undefined for %s', (_name, nodes) => {
    expect(sourceKindGroups(nodes as readonly SchemaNode[], 0)).toBeUndefined()
  })
})

describe('validSourceCompatibility', () => {
  it.each([
    ['a user-message source', { role: 'user' as const, binding: 'session.user-message.source' as const }],
    ['a developer-message source', { role: 'developer' as const, binding: 'session.developer-message.source' as const }],
    ['every attributed group kind', { attributionKinds: ['upload', 'assistant'] as const }],
  ])('accepts %s', (_name, overrides) => {
    const { nodes, owner, property } = fixture(overrides)
    expect(validSourceCompatibility(nodes, owner, property)).toBe(true)
  })

  const rejected: readonly (readonly [string, PolicyFixtureOptions])[] = [
    ['a user role with a developer binding', { role: 'user', binding: 'session.developer-message.source' }],
    ['a developer role with a user binding', { role: 'developer', binding: 'session.user-message.source' }],
    ['an unclassified role', { role: 'upload' }],
    ['a missing policy', { omitPolicy: true }],
    ['another source property name', { propertyName: 'toolSource' }],
    ['an optional source property', { propertyOptional: true }],
    ['a missing role property', { omitRole: true }],
    ['an optional role property', { roleOptional: true }],
    ['a non-object owner record', { ownerKind: 'string' }],
    ['an unattributed source kind', { sourceKinds: ['upload'], attributionKinds: ['assistant'] }],
    ['an unknown attributed kind', { attributionKinds: ['ghost'] }],
    ['a reserved attributed kind', { sourceKinds: ['tool'], attributionKinds: ['tool'] }],
  ]
  it.each(rejected)('rejects %s', (_name, overrides) => {
    const { nodes, owner, property } = fixture(overrides)
    expect(validSourceCompatibility(nodes, owner, property)).toBe(false)
  })

  it('rejects a source record whose alternatives lack a closed discriminator', () => {
    const nodes: readonly SchemaNode[] = [literal('user'), object([])]
    const property: SchemaProperty = {
      name: 'source',
      type: 1,
      optional: false,
      compatibility: {
        version: 1,
        policy: 'session-source-attribution',
        binding: 'session.user-message.source',
        discriminator: 'kind',
        unknownKinds: 'preserve',
        attributionKinds: ['upload'],
      },
    }
    const owner = object([{ name: 'role', type: 0, optional: false }, property])
    expect(validSourceCompatibility(nodes, owner, property)).toBe(false)
  })
})

const policy = (overrides: Partial<SourceCompatibility> = {}): SourceCompatibility => ({
  version: 1,
  policy: 'session-source-attribution',
  binding: 'session.user-message.source',
  discriminator: 'kind',
  unknownKinds: 'preserve',
  attributionKinds: ['upload'],
  ...overrides,
})

describe('matchingSourceCompatibility', () => {
  it('accepts the same binding when existing kinds keep their qualification', () => {
    expect(matchingSourceCompatibility(
      policy(),
      policy({ attributionKinds: ['upload'] }),
      ['upload'],
    )).toBe(true)
  })

  it('accepts an additive kind that was not an existing wire kind', () => {
    expect(matchingSourceCompatibility(
      policy(),
      policy({ attributionKinds: ['upload', 'assistant'] }),
      ['upload'],
    )).toBe(true)
  })

  it('rejects a changed binding', () => {
    expect(matchingSourceCompatibility(
      policy(),
      policy({ binding: 'session.developer-message.source' }),
      ['upload'],
    )).toBe(false)
  })

  it('rejects losing an existing qualified kind', () => {
    expect(matchingSourceCompatibility(policy(), policy({ attributionKinds: [] }), ['upload'])).toBe(false)
  })

  it('rejects retroactively qualifying an existing unqualified kind', () => {
    expect(matchingSourceCompatibility(
      policy({ attributionKinds: [] }),
      policy({ attributionKinds: ['upload'] }),
      ['upload'],
    )).toBe(false)
  })

  it('accepts an iterable of existing kinds when none changed', () => {
    expect(matchingSourceCompatibility(
      policy({ attributionKinds: ['upload', 'assistant'] }),
      policy({ attributionKinds: ['upload', 'assistant'] }),
      new Set(['upload', 'assistant']),
    )).toBe(true)
  })
})
