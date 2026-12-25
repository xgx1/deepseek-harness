/** Comment-preserving profile plugin enablement edits and the entry flattening they compare against. */
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { isMap, isNode, isScalar, isSeq, parseDocument } from 'yaml'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { composeEntries, loadOptionalPatches, readBundlePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** Flatten only the groups addressable by the profile's patch composer.
 * @param rows Composed top-level entries.
 * @returns Entries in depth-first order.
 */
export function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...(row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : [])])
}


/** Matches one patch row's `[[root]]` array-of-tables header (never a dotted sub-table such as `[[entry.insert]]`). */
const TOML_ROW_HEADER = /^\s*\[\[([^[\].\s]+)\]\]\s*(?:#.*)?$/
/** Matches any TOML table header (`[x]`, `[[x]]`), with an optional trailing comment. */
const TOML_HEADER = /^\s*\[+[^[\]]+\]+\s*(?:#.*)?$/
/** Matches a row-level `disabled = …` key line. */
const TOML_DISABLED_KEY = /^\s*disabled\s*=/

interface TomlRowBlock { readonly start: number; readonly end: number }

/**
 * Align the file's `[[root]]` row headers with its parsed patch rows.
 * @param lines File lines without the trailing newline.
 * @returns The detected root key and one block per row, comments/blank tail included.
 */
function tomlRowBlocks(lines: readonly string[]): { root: string | undefined; blocks: TomlRowBlock[] } {
  const starts: number[] = []
  let root: string | undefined
  for (const [at, line] of lines.entries()) {
    const header = TOML_ROW_HEADER.exec(line)
    if (header === null) continue
    root ??= header[1]
    if (header[1] !== root) throw new Error(`patch layer mixes [[${header[1]}]] and [[${root}]] rows`)
    starts.push(at)
  }
  const blocks = starts.map((start, index) => ({ start, end: (starts[index + 1] ?? lines.length) - 1 }))
  return { root, blocks }
}

/** Render one TOML string literal for an id or module name. */
function tomlString(value: string): string {
  return JSON.stringify(value)
}

/**
 * Index of a row's own key region end: the first sub-table header after the row header, or the block end.
 * @param lines File lines.
 * @param block Row block.
 * @returns exclusive end index of the row-level key lines (header excluded).
 */
function tomlKeyEnd(lines: readonly string[], block: TomlRowBlock): number {
  for (let at = block.start + 1; at <= block.end; at++) {
    if (TOML_HEADER.test(lines[at] ?? '')) return at
  }
  return block.end + 1
}

/**
 * Comment-preserving enablement edit for a TOML profile patch layer (`cordis.patch.toml`).
 * Mirrors the YAML path's semantics: replace the last matching override, drop an identity-only
 * override the bundle layers already imply, or append a fresh override row.
 * @param profile Profile whose patch file is edited.
 * @param filename Absolute path of the TOML patch layer.
 * @param text Current file contents (empty when absent).
 * @param id Unique composition entry id.
 * @param name Module name used to match name-qualified overrides.
 * @param enabled Desired entry enablement.
 * @returns Whether the file changed.
 */
async function writeTomlPluginEnabled(
  profile: ProfileContext, filename: string, text: string, id: string, name: string, enabled: boolean,
): Promise<boolean> {
  const terminated = text.endsWith('\n')
  const lines = text === '' ? [] : (terminated ? text.slice(0, -1) : text).split('\n')
  const { root, blocks } = tomlRowBlocks(lines)
  const patches = (loadOptionalPatches('dsh', filename) ?? []) as ReadonlyArray<Record<string, unknown>>
  if (patches.length !== blocks.length) {
    throw new Error(`patch layer has ${patches.length} rows but ${blocks.length} [[${root ?? 'entry'}]] tables to edit`)
  }
  const bundlePatches = readBundlePatches('dsh', profile)
  const matches = patches.flatMap((row, index) => row.id === id && row.insert === undefined
    && (row.name === undefined || row.name === name) ? [index] : [])
  // Compares the entry's own literal `disabled`; a `!!js` value never matches, so its override is kept.
  const implied = (index: number): boolean => {
    const row = flatten(composeEntries([[...bundlePatches, ...patches.toSpliced(index, 1)]])).findLast(entry => entry.id === id)
    return row !== undefined && (row.disabled ?? false) === !enabled
  }
  const out: string[] = []
  let cursor = 0
  let changed = false
  if (matches.length === 0) {
    if (implied(patches.length)) return false
    if (lines.length > 0) {
      out.push(...lines)
      if (out.at(-1)?.trim() !== '') out.push('')
    }
    out.push(`[[${root ?? 'entry'}]]`, `id = ${tomlString(id)}`, `disabled = ${String(!enabled)}`)
    cursor = lines.length
    changed = true
  } else {
    const target = matches.at(-1) as number
    const row = patches[target] as Record<string, unknown>
    const identityOnly = Object.keys(row).every(key => key === 'id' || key === 'name' || key === 'disabled')
    const block = blocks[target] as TomlRowBlock
    if (identityOnly && implied(target)) {
      const blockLines = lines.slice(block.start, block.end + 1)
      // Trailing blank/comment lines document what follows, not the removed row.
      let tail = blockLines.length
      while (tail > 1) {
        const line = (blockLines[tail - 1] ?? '').trim()
        if (line !== '' && !line.startsWith('#')) break
        tail--
      }
      const next = lines.slice(0, block.start)
      // The comment block above the row documents nothing once the row is gone.
      while (next.at(-1)?.trim().startsWith('#') === true) next.pop()
      out.push(...next, ...blockLines.slice(tail))
      cursor = block.end + 1
      changed = true
    } else if (row.disabled === !enabled) {
      return false
    } else {
      out.push(...lines.slice(0, block.start))
      const keyEnd = tomlKeyEnd(lines, block)
      let wrote = false
      for (let at = block.start + 1; at < keyEnd; at++) {
        if (TOML_DISABLED_KEY.test(lines[at] ?? '')) {
          out.push(`disabled = ${String(!enabled)}`)
          wrote = true
        } else {
          out.push(lines[at] as string)
        }
      }
      if (!wrote) out.push(`disabled = ${String(!enabled)}`)
      out.push(...lines.slice(keyEnd))
      cursor = lines.length
      changed = true
    }
  }
  if (!changed) return false
  out.push(...lines.slice(cursor))
  const rewritten = out.join('\n')
  await writeFileAtomic(filename, rewritten === '' || rewritten.endsWith('\n') ? rewritten : `${rewritten}\n`, { mode: 0o600 })
  return true
}

/** Replace the last matching override or append one after existing insertions. An override that holds only `id` and
 * `disabled`, without anchors, is removed, or not appended, when the bundle layers and the remaining profile patches
 * already give the entry the requested literal `disabled` value; home patches and launch overlays are not consulted.
 * @param profile Profile whose patch file is edited and whose selected bundles supply the compared composition.
 * @param id Unique composition entry id.
 * @param name Module name used to match name-qualified overrides.
 * @param enabled Desired entry enablement.
 * @returns Whether the file changed.
 */
export async function writePluginEnabled(profile: ProfileContext, id: string, name: string, enabled: boolean): Promise<boolean> {
  const filename = profile.patchPath
  const toml = extname(filename) === '.toml'
  let text: string
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    text = toml ? '' : '[]\n'
  }
  if (toml) return writeTomlPluginEnabled(profile, filename, text, id, name, enabled)
  const document = parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const error = document.errors[0]
  if (error !== undefined) throw error
  if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
  const patches = loadOptionalPatches('dsh', filename) ?? []
  const bundlePatches = readBundlePatches('dsh', profile)
  const items = document.contents.items
  const target = items.findLast((item, index) => {
    if (!isMap(item) || document.getIn([index, 'id']) !== id || item.has('insert')) return false
    const expectedName = document.getIn([index, 'name'])
    return !expectedName || expectedName === name
  })
  // Compares the entry's own literal `disabled`; a `!!js` value never matches, so its override is kept.
  const implied = (index: number): boolean => {
    const row = flatten(composeEntries([[...bundlePatches, ...patches.toSpliced(index, 1)]])).findLast(entry => entry.id === id)
    return row !== undefined && (row.disabled ?? false) === !enabled
  }
  if (isMap(target)) {
    const index = items.indexOf(target)
    // A removed anchor would leave later aliases unresolved.
    const onlySwitch = target.anchor === undefined && target.items.every(pair => isScalar(pair.key) && isScalar(pair.value)
      && pair.key.anchor === undefined && pair.value.anchor === undefined && (pair.key.value === 'id' || pair.key.value === 'disabled'))
    if (onlySwitch && implied(index)) {
      document.deleteIn([index])
      // The comment above the removed override can be the file header, so it moves to the following item, above an
      // emptied sequence, or after the remaining items.
      const comment = target.commentBefore
      const next = items[index]
      if (comment && isNode(next)) next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment
      else if (comment && items.length === 0) document.contents.commentBefore = comment
      else if (comment) document.comment = document.comment ? `${comment}\n${document.comment}` : comment
    } else if (document.getIn([index, 'disabled']) === !enabled) {
      return false
    } else {
      document.setIn([index, 'disabled'], !enabled)
    }
  } else {
    if (implied(items.length)) return false
    document.add({ id, disabled: !enabled })
  }
  await writeFileAtomic(filename, String(document), { mode: 0o600 })
  return true
}
