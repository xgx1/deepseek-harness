/** Source-text import/export scanning shared by the package dependency gates. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  addUse,
  collectLocalSourceSpecifiers,
  collectRuntimeLocalSourceSpecifiers,
  collectRuntimeSourcePackageUses,
  collectRuntimeSourceSpecifiers,
  collectSourcePackageUses,
  declaredSections,
  mutableSection,
  packageNameOf,
  readAllSourceUses,
  section,
} from './source-parse-uses.ts'
import type { PackageDependencyManifest, WorkspacePackageManifest } from './verify-package-dependencies.ts'

const lines = (...items: string[]): string => items.join('\n')

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'source-parse-uses-'))
  roots.push(root)
  for (const [relative, content] of Object.entries(files)) {
    const absolute = join(root, relative)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
  return root
}

function workspacePackage(dir: string, manifest: PackageDependencyManifest): WorkspacePackageManifest {
  return { dir, manifestPath: dir + '/package.json', manifest, name: manifest.name ?? '@fixture/app' }
}

const sorted = (values: Iterable<string>): string[] => [...values].sort()

describe('packageNameOf', () => {
  it.each([
    ['lodash', 'lodash'],
    ['lodash/fp', 'lodash'],
    ['@scope/pkg', '@scope/pkg'],
    ['@scope/pkg/sub/path', '@scope/pkg'],
  ])('extracts the package name from %s', (specifier, expected) => {
    expect(packageNameOf(specifier)).toBe(expected)
  })

  it.each([
    '@scope',
    './local',
    '../parent',
    '/root/absolute',
    '#internal',
    'node:fs',
    'fs',
    'pkg/*',
  ])('returns undefined for non-package specifier %s', (specifier) => {
    expect(packageNameOf(specifier)).toBeUndefined()
  })
})

describe('collectSourcePackageUses', () => {
  it('collects bare packages from every static, type-only, call, and augmentation form', () => {
    const source = lines(
      "import { a } from 'pkg-a'",
      "import type { B } from 'pkg-b'",
      "import 'side-effect'",
      "export { c } from 'pkg-c'",
      "export * from 'pkg-d'",
      "const x = require('pkg-e')",
      "async function load() { await import('pkg-f') }",
      "import z = require('pkg-g')",
      "type T = import('pkg-h').T",
      "declare module 'pkg-i' {}",
      "import local from './local.ts'",
      "import nodeFs from 'node:fs'",
      "import {} from 'pkg-j'",
    )
    expect(sorted(collectSourcePackageUses('index.ts', source))).toEqual([
      'node:fs',
      'pkg-a',
      'pkg-b',
      'pkg-c',
      'pkg-d',
      'pkg-e',
      'pkg-f',
      'pkg-g',
      'pkg-h',
      'pkg-i',
      'pkg-j',
      'side-effect',
    ])
  })

  it('treats JSX usage as a react dependency', () => {
    expect([...collectSourcePackageUses('view.tsx', 'export const view = <div />')]).toEqual(['react'])
  })

  it('drops relative, absolute, and hash specifiers', () => {
    const source = lines(
      "import a from './a.ts'",
      "import b from '../b.ts'",
      "import c from '/absolute/c.ts'",
      "import d from '#internal'",
    )
    expect([...collectSourcePackageUses('index.ts', source)]).toEqual([])
  })

  it('ignores require and import calls whose specifier is not a string literal', () => {
    const source = lines(
      "const name = 'pkg-a'",
      'const a = require(name)',
      'const b = () => import(name)',
      'const c = require()',
    )
    expect([...collectSourcePackageUses('index.ts', source)]).toEqual([])
  })
})

describe('runtime source uses', () => {
  it('keeps only runtime imports, exports, calls, and JSX among package uses', () => {
    const source = lines(
      "import { value } from 'runtime-static'",
      "import type { T } from 'type-only-default'",
      "import { type U } from 'type-only-named'",
      "import { type V, other } from 'mixed-named'",
      "import * as ns from 'namespace'",
      "import {} from 'empty-import'",
      "import 'side'",
      "export { type X } from 'type-only-reexport'",
      "export type { Y } from 'type-reexport'",
      "export { type Z, real } from 'mixed-reexport'",
      "export { empty } from 'value-reexport'",
      "export * from 'star-reexport'",
      "import type Q = require('type-equals')",
      "import eq = require('runtime-equals')",
      "type Imported = import('type-import-type').T",
      "export const load = () => import('dynamic-import')",
      "export const legacy = () => require('runtime-require')",
      "declare module 'augmentation'",
      'export const view = <span />',
    )
    expect(sorted(collectRuntimeSourcePackageUses('index.tsx', source))).toEqual([
      'dynamic-import',
      'empty-import',
      'mixed-named',
      'mixed-reexport',
      'namespace',
      'react',
      'runtime-equals',
      'runtime-require',
      'runtime-static',
      'side',
      'star-reexport',
      'value-reexport',
    ])
  })

  it('retains exact subpath specifiers for runtime package requests', () => {
    const source = lines(
      "import x from '@scope/pkg/sub'",
      "export const load = () => import('deep/sub')",
      "import type Y from '@scope/type-only/sub'",
    )
    expect(sorted(collectRuntimeSourceSpecifiers('index.ts', source))).toEqual(['@scope/pkg/sub', 'deep/sub'])
  })

  it('collects relative specifiers including import types for local closure walking', () => {
    const source = lines(
      "import a from './a.ts'",
      "export * from '../b.ts'",
      "import type T from './types.ts'",
      "type X = import('../../types/x.ts').X",
      "const c = require('/abs/root.ts')",
      "import pkg from 'bare-pkg'",
    )
    expect(sorted(collectLocalSourceSpecifiers('index.ts', source))).toEqual([
      '../../types/x.ts',
      '../b.ts',
      './a.ts',
      './types.ts',
    ])
  })

  it('keeps runtime relative specifiers and optionally root-relative ones', () => {
    const source = lines(
      "import a from './runtime.ts'",
      "import type T from './types.ts'",
      "export type { U } from './types-export.ts'",
      "export { v } from './runtime-export.ts'",
      "const d = require('./runtime-require.ts')",
      "const l = () => import('../lazy.ts')",
      "type X = import('./type-import.ts').X",
      "import root from '/app/root.ts'",
    )
    expect(sorted(collectRuntimeLocalSourceSpecifiers('index.ts', source))).toEqual([
      '../lazy.ts',
      './runtime-export.ts',
      './runtime-require.ts',
      './runtime.ts',
    ])
    expect(sorted(collectRuntimeLocalSourceSpecifiers('index.ts', source, true))).toEqual([
      '../lazy.ts',
      './runtime-export.ts',
      './runtime-require.ts',
      './runtime.ts',
      '/app/root.ts',
    ])
  })
})

describe('manifest helpers', () => {
  it('records each use path once per package name', () => {
    const uses = new Map<string, string[]>()
    addUse(uses, 'pkg', 'src/a.ts')
    addUse(uses, 'pkg', 'src/a.ts')
    addUse(uses, 'pkg', 'src/b.ts')
    addUse(uses, 'other', 'src/c.ts')
    expect(uses.get('pkg')).toEqual(['src/a.ts', 'src/b.ts'])
    expect(uses.get('other')).toEqual(['src/c.ts'])
  })

  it('reads missing sections as empty without mutating the manifest', () => {
    const manifest: PackageDependencyManifest = {}
    expect(section(manifest, 'dependencies')).toEqual({})
    expect(manifest.dependencies).toBeUndefined()
  })

  it('creates a section on demand and preserves existing entries', () => {
    const manifest: PackageDependencyManifest = { dependencies: { a: '1' } }
    const dev = mutableSection(manifest, 'devDependencies')
    dev.b = '2'
    expect(manifest.devDependencies).toEqual({ b: '2' })
    expect(mutableSection(manifest, 'devDependencies')).toBe(dev)
  })

  it('reports declared sections in canonical order', () => {
    const manifest: PackageDependencyManifest = {
      peerDependencies: { x: '1' },
      optionalDependencies: { x: '1' },
      dependencies: { x: '1' },
      devDependencies: { x: '1' },
    }
    expect(declaredSections(manifest, 'x')).toEqual([
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ])
    expect(declaredSections(manifest, 'missing')).toEqual([])
    expect(declaredSections({ dependencies: { only: '1' } }, 'only')).toEqual(['dependencies'])
  })
})

describe('readAllSourceUses', () => {
  it('records @types packages for type-only imports when the runtime package is undeclared', () => {
    const root = fixture({
      'packages/group/app/src/index.ts': lines(
        "import type { Foo } from 'foo'",
        "import type { Bar } from '@scope/bar/sub'",
      ),
    })
    const pkg = workspacePackage('packages/group/app', {
      name: '@fixture/app',
      devDependencies: { '@types/foo': '^1.0.0', '@types/scope__bar': '^1.0.0' },
    })
    const uses = readAllSourceUses(root, pkg)
    expect([...uses]).toEqual([
      ['@types/foo', ['packages/group/app/src/index.ts']],
      ['@types/scope__bar', ['packages/group/app/src/index.ts']],
    ])
  })

  it('records the runtime package when a source value-imports a package that only declares @types', () => {
    const root = fixture({
      'packages/group/app/src/index.ts': "import { run } from 'foo'\n",
    })
    const pkg = workspacePackage('packages/group/app', {
      name: '@fixture/app',
      devDependencies: { '@types/foo': '^1.0.0' },
    })
    expect([...readAllSourceUses(root, pkg)]).toEqual([
      ['foo', ['packages/group/app/src/index.ts']],
    ])
  })

  it('keeps the runtime package when the manifest declares it directly', () => {
    const root = fixture({
      'packages/group/app/src/index.ts': "import type { Foo } from 'foo'\n",
    })
    const pkg = workspacePackage('packages/group/app', {
      name: '@fixture/app',
      dependencies: { foo: '^1.0.0' },
      devDependencies: { '@types/foo': '^1.0.0' },
    })
    expect([...readAllSourceUses(root, pkg)]).toEqual([
      ['foo', ['packages/group/app/src/index.ts']],
    ])
  })

  it('records react rather than @types/react for a type-only react import', () => {
    const root = fixture({
      'packages/group/app/src/view.tsx': "import type { ReactNode } from 'react'\n",
    })
    const pkg = workspacePackage('packages/group/app', {
      name: '@fixture/app',
      devDependencies: { '@types/react': '^19.0.0' },
    })
    expect([...readAllSourceUses(root, pkg)]).toEqual([
      ['react', ['packages/group/app/src/view.tsx']],
    ])
  })

  it('scans ts, tsx, mts, and cts sources and normalizes nested paths', () => {
    const root = fixture({
      'packages/group/app/src/index.ts': "import type { A } from 'a'\n",
      'packages/group/app/src/nested/other.tsx': "import type { B } from 'b'\n",
      'packages/group/app/src/extra.mts': "import type { C } from 'c'\n",
      'packages/group/app/src/legacy.cts': "import type { D } from 'd'\n",
      'packages/group/app/src/ignored.js': "import type { E } from 'e'\n",
    })
    const pkg = workspacePackage('packages/group/app', {
      name: '@fixture/app',
      devDependencies: { '@types/a': '^1.0.0', '@types/b': '^1.0.0', '@types/c': '^1.0.0', '@types/d': '^1.0.0' },
    })
    const uses = readAllSourceUses(root, pkg)
    expect(uses.get('@types/a')).toEqual(['packages/group/app/src/index.ts'])
    expect(uses.get('@types/b')).toEqual(['packages/group/app/src/nested/other.tsx'])
    expect(uses.get('@types/c')).toEqual(['packages/group/app/src/extra.mts'])
    expect(uses.get('@types/d')).toEqual(['packages/group/app/src/legacy.cts'])
    expect(uses.has('@types/e')).toBe(false)
  })

  it('ignores builtin modules and records one path once per package', () => {
    const root = fixture({
      'packages/group/app/src/index.ts': lines(
        "import fs from 'node:fs'",
        "import path from 'path'",
        "import type { Foo } from 'foo'",
        "import type { FooAgain } from 'foo/sub'",
      ),
    })
    const pkg = workspacePackage('packages/group/app', {
      name: '@fixture/app',
      devDependencies: { '@types/foo': '^1.0.0' },
    })
    expect([...readAllSourceUses(root, pkg)]).toEqual([
      ['@types/foo', ['packages/group/app/src/index.ts']],
    ])
  })
})
