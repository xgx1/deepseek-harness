/** Plugin configuration and allow-list filtering of the native tool registry root. */

import { Context } from '@deepseek-ai/cordis'
import ToolRuntime, { ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import * as NativeToolRegistry from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** A tool definition exercising only the fields the runtime requires. */
function tool(name: string): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value as string }] },
    execute: () => Promise.resolve(`ran:${name}`),
  }
}

/** Mount the tools runtime with a minimal system prompt service and the configured root plugin. */
async function mount(config?: { allow?: string[] }): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('systemPrompt', {
    tools: () => () => {},
    section: () => () => {},
    getSectionOrder: () => 0,
  } as never)
  await ctx.plugin(ToolRuntime)
  if (config === undefined) await ctx.plugin(NativeToolRegistry)
  else await ctx.plugin(NativeToolRegistry, config)
  return ctx
}

const visibleNames = (ctx: Context): string[] => ctx.tools.getAll().map(definition => definition.name)

describe('native tool registry plugin', () => {
  it('offers every visible tool when configuration omits the allow list', async () => {
    const ctx = await mount()
    ctx.tools.register(tool('echo'))
    ctx.tools.register(tool('read'))
    expect(visibleNames(ctx).sort()).toEqual(['echo', 'read'])
    expect(ctx.tools.get('echo')?.name).toBe('echo')
  })

  it('offers no tools when the allow list is empty', async () => {
    const ctx = await mount({ allow: [] })
    ctx.tools.register(tool('echo'))
    expect(visibleNames(ctx)).toEqual([])
    expect(ctx.tools.get('echo')).toBeUndefined()
  })

  it('offers and resolves only tools named by the allow list', async () => {
    const ctx = await mount({ allow: ['read'] })
    ctx.tools.register(tool('echo'))
    const read = tool('read')
    ctx.tools.register(read)
    expect(visibleNames(ctx)).toEqual(['read'])
    expect(ctx.tools.get('read')).toBe(read)
    expect(ctx.tools.get('echo')).toBeUndefined()
  })

  it('applies the allow list to tools registered after the plugin mounts', async () => {
    const ctx = await mount({ allow: ['read'] })
    ctx.tools.register(tool('read'))
    ctx.tools.register(tool('write'))
    expect(visibleNames(ctx)).toEqual(['read'])
    expect(ctx.tools.get('write')).toBeUndefined()
  })

  it('removes a tool from the filtered list when its registration disposer runs', async () => {
    const ctx = await mount({ allow: ['read'] })
    const disposeRead = ctx.tools.register(tool('read'))
    const disposeEcho = ctx.tools.register(tool('echo'))
    expect(visibleNames(ctx)).toEqual(['read'])
    disposeRead()
    disposeEcho()
    expect(visibleNames(ctx)).toEqual([])
  })

  it('leaves the selected root unavailable after the plugin unloads and admits a replacement root', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      getSectionOrder: () => 0,
    } as never)
    await ctx.plugin(ToolRuntime)
    const firstRoot = ctx.plugin(NativeToolRegistry, { allow: ['echo'] })
    await firstRoot
    ctx.tools.register(tool('echo'))
    ctx.tools.register(tool('read'))
    expect(visibleNames(ctx)).toEqual(['echo'])
    await firstRoot.dispose()
    expect(() => visibleNames(ctx)).toThrow(ToolRegistryUnavailableError)
    await ctx.plugin(NativeToolRegistry, { allow: ['read'] })
    expect(visibleNames(ctx)).toEqual(['read'])
  })

  it('keeps configuration distinct between an omitted allow list and an empty one', () => {
    expect(NativeToolRegistry.Config({}).allow).toBeUndefined()
    expect(NativeToolRegistry.Config({ allow: [] }).allow).toEqual([])
    expect(NativeToolRegistry.Config({ allow: ['echo', 'read'] }).allow).toEqual(['echo', 'read'])
  })

  it.each([
    ['an empty tool name', { allow: [''] }],
    ['a non-string tool name', { allow: ['echo', 1] }],
    ['a non-array allow list', { allow: 'echo' }],
  ])('rejects %s in configuration', (_name, config) => {
    // @ts-expect-error Configuration files can carry arbitrary JSON values.
    expect(() => NativeToolRegistry.Config(config)).toThrow()
  })
})
