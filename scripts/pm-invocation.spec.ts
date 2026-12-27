import { describe, expect, it } from 'vitest'
import { pmInvocation } from './pm-invocation.ts'

describe('package-manager invocation', () => {
  it.each([
    '/tools/bun.js',
    '/tools/bun.cjs',
    '/tools/bun.mjs',
    '/tools/BUN.CJS',
    '/tools/with spaces/工具/$pnpm;.mjs',
  ])('runs the JavaScript entrypoint %j through Node', (entrypoint) => {
    expect(pmInvocation(['run', 'build'], { npm_execpath: entrypoint })).toEqual({
      command: process.execPath,
      args: [entrypoint, 'run', 'build'],
    })
  })

  it.each([
    '/tools/bun',
    '/tools/with spaces/$pnpm;',
    String.raw`C:\Program Files\工具\$bun;bun.exe`,
  ])('runs the executable entrypoint %j directly', (entrypoint) => {
    expect(pmInvocation(['run', 'build'], { npm_execpath: entrypoint })).toEqual({
      command: entrypoint,
      args: ['run', 'build'],
    })
  })

  it.each([undefined, ''])('falls back to bun when the lifecycle entrypoint is unavailable', (entrypoint) => {
    expect(pmInvocation(['run', 'build'], { npm_execpath: entrypoint })).toEqual({ command: 'bun', args: ['run', 'build'] })
    expect(pmInvocation(['run', 'build'], { npm_execpath: entrypoint, BUN_BIN: '/opt/bun' }))
      .toEqual({ command: '/opt/bun', args: ['run', 'build'] })
  })
})
