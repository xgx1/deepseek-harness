import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  expectedSdkPresetPatches,
  presetPatchFiles,
  publishedFiles,
  renderCopy,
  sdkPresetPatchDrift,
  writeSdkPresetPatches,
} from './gen-sdk-preset-patches.ts'

/** A repository with one Web preset declaration and an SDK preset bundle that lists only its own patch. */
function repository(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sdk-preset-patches-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const web = join(root, 'packages/bundle/web-app')
  const sdk = join(root, 'packages/bundle/sdk-preset')
  mkdirSync(join(web, 'presets'), { recursive: true })
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(web, 'package.json'), JSON.stringify({
    dsh: { bundle: { patch: ['./cordis.patch.toml', './presets/standard.patch.toml'] } },
  }))
  writeFileSync(join(web, 'presets/standard.patch.toml'), '- insert: []\n')
  writeFileSync(join(sdk, 'package.json'), `${JSON.stringify({
    name: '@deepseek-ai/dsh-sdk-preset', files: ['lib/index.js', 'cordis.patch.toml', 'src'],
    dsh: { bundle: { patch: ['./cordis.patch.toml'] } }, license: 'MIT',
  }, null, 2)}\n`)
  return root
}

describe('generated SDK preset patches', () => {
  it('keeps the shipped SDK preset bundle current with the Web declarations', () => {
    const expected = expectedSdkPresetPatches()
    expect(expected.files.size).toBeGreaterThan(0)
    expect(sdkPresetPatchDrift(expected)).toEqual([])
  })

  it('lists only the declarations under presets, in the manifest order', () => {
    expect(presetPatchFiles({ dsh: { bundle: { patch: ['./cordis.patch.toml', './presets/b.patch.toml', './presets/a.patch.toml'] } } }))
      .toEqual(['./presets/b.patch.toml', './presets/a.patch.toml'])
    expect(presetPatchFiles({ dsh: { bundle: { patch: './cordis.patch.toml' } } })).toEqual([])
  })

  it('replaces the published presets entries where they stood and keeps the other entries', () => {
    expect(publishedFiles(['lib/index.js', 'cordis.patch.toml', 'src'], ['presets/a.patch.toml']))
      .toEqual(['lib/index.js', 'cordis.patch.toml', 'presets/a.patch.toml', 'src'])
    expect(publishedFiles(['presets/old.patch.toml', 'cordis.patch.toml', 'presets/older.patch.toml', 'src'], ['presets/a.patch.toml', 'presets/b.patch.toml']))
      .toEqual(['presets/a.patch.toml', 'presets/b.patch.toml', 'cordis.patch.toml', 'src'])
  })

  it('names the source above an unchanged copy', () => {
    expect(renderCopy('./presets/standard.patch.toml', '- insert: []\n')).toBe([
      '# Generated from packages/bundle/web-app/presets/standard.patch.toml by `pnpm run gen-sdk-preset-patches`; edit that file.',
      '- insert: []',
      '',
    ].join('\n'))
  })

  it('reports a missing copy, a changed copy, a leftover file and a stale list, and writes all four away', () => {
    const root = repository()
    const expected = expectedSdkPresetPatches(root)
    expect(sdkPresetPatchDrift(expected, root)).toEqual([
      'packages/bundle/sdk-preset/presets/standard.patch.toml is missing',
      'packages/bundle/sdk-preset/package.json lists a stale dsh.bundle.patch',
      'packages/bundle/sdk-preset/package.json publishes stale presets files',
    ])

    writeSdkPresetPatches(expected, root)
    expect(sdkPresetPatchDrift(expected, root)).toEqual([])
    const manifest = readFileSync(join(root, 'packages/bundle/sdk-preset/package.json'), 'utf8')
    expect(JSON.parse(manifest)).toEqual({
      name: '@deepseek-ai/dsh-sdk-preset',
      files: ['lib/index.js', 'cordis.patch.toml', 'presets/standard.patch.toml', 'src'],
      dsh: { bundle: { patch: ['./cordis.patch.toml', './presets/standard.patch.toml'] } },
      license: 'MIT',
    })
    expect(manifest.endsWith('}\n')).toBe(true)

    const presets = join(root, 'packages/bundle/sdk-preset/presets')
    writeFileSync(join(presets, 'standard.patch.toml'), '- insert: []\n')
    writeFileSync(join(presets, 'retired.patch.toml'), '- insert: []\n')
    expect(sdkPresetPatchDrift(expected, root)).toEqual([
      'packages/bundle/sdk-preset/presets/standard.patch.toml differs from its source',
      'packages/bundle/sdk-preset/presets/retired.patch.toml has no source',
    ])
    writeSdkPresetPatches(expected, root)
    expect(sdkPresetPatchDrift(expected, root)).toEqual([])
  })

  it('refuses a Web bundle that lists no preset declaration', () => {
    const root = repository()
    writeFileSync(join(root, 'packages/bundle/web-app/package.json'), JSON.stringify({ dsh: { bundle: { patch: './cordis.patch.toml' } } }))
    expect(() => expectedSdkPresetPatches(root)).toThrow('lists no file under ./presets/')
  })
})
