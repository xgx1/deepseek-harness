/** npm os/cpu manifest matching used by build and release gates. */

import { describe, expect, it } from 'vitest'
import { acceptsNpmPlatform } from './npm-platform.ts'

describe('acceptsNpmPlatform', () => {
  it('admits every target when the field is omitted', () => {
    expect(acceptsNpmPlatform(undefined, 'linux')).toBe(true)
    expect(acceptsNpmPlatform(undefined, 'win32')).toBe(true)
  })

  it('matches any listed positive platform or architecture', () => {
    expect(acceptsNpmPlatform(['linux', 'darwin'], 'linux')).toBe(true)
    expect(acceptsNpmPlatform(['linux', 'darwin'], 'darwin')).toBe(true)
    expect(acceptsNpmPlatform(['linux', 'darwin'], 'win32')).toBe(false)
    expect(acceptsNpmPlatform(['x64'], 'x64')).toBe(true)
  })

  it('excludes an exact negated target regardless of entry order', () => {
    expect(acceptsNpmPlatform(['!win32'], 'win32')).toBe(false)
    expect(acceptsNpmPlatform(['!win32'], 'linux')).toBe(true)
    expect(acceptsNpmPlatform(['linux', '!linux'], 'linux')).toBe(false)
    expect(acceptsNpmPlatform(['!linux', 'linux'], 'linux')).toBe(false)
  })

  it('admits unlisted targets when every entry is a negation', () => {
    expect(acceptsNpmPlatform(['!win32', '!darwin'], 'linux')).toBe(true)
  })

  it('treats a lone any as matching every target', () => {
    expect(acceptsNpmPlatform(['any'], 'linux')).toBe(true)
    expect(acceptsNpmPlatform(['any'], 'win32')).toBe(true)
  })

  it('does not treat any as a wildcard beside other entries', () => {
    expect(acceptsNpmPlatform(['any', 'linux'], 'linux')).toBe(true)
    expect(acceptsNpmPlatform(['any', 'linux'], 'win32')).toBe(false)
  })

  it('admits every target for an empty list', () => {
    expect(acceptsNpmPlatform([], 'linux')).toBe(true)
  })

  it.each([
    ['a string', 'linux'],
    ['null', null],
    ['a numeric item', [1]],
    ['mixed items', ['linux', 2]],
  ])('rejects %s instead of guessing', (_name, value) => {
    expect(() => acceptsNpmPlatform(value, 'linux')).toThrow('npm platform constraints must be arrays of strings')
  })
})
