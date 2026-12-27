/** Snapshot detachment for hostile JSON object keys. */

import { describe, expect, it } from 'vitest'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'

describe('snapshotJsonValue', () => {
  it('materializes an own __proto__ key as a data property without changing prototypes', () => {
    const source = JSON.parse('{"__proto__":{"polluted":true},"constructor":"c","value":1}') as Record<string, unknown>
    const snapshot = snapshotJsonValue(source)
    expect(snapshot).toEqual(source)
    if (snapshot === undefined) throw new Error('expected a detached snapshot')
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(snapshot, '__proto__')).toBe(true)
    expect(snapshot['__proto__']).toEqual({ polluted: true })
    expect(Object.hasOwn({}, 'polluted')).toBe(false)
  })
})
