/** Local Markdown destinations accepted by the file-preview callback. */

const FILE_URI_SCHEME = /^file:/i
const LOCALHOST_AUTHORITY = /^localhost\//i
const WINDOWS_DRIVE_DESTINATION = /^[a-z](?::|%3a)[\\/]/i
const WINDOWS_DRIVE_URI_PATH = /^\/[a-z]:[\\/]/i

/**
 * Extract the raw filesystem path from a local `file:` URI before percent-decoding.
 * Supports `file:///path`, `file://localhost/path`, `file:///C:/path`, `file://C:/path`,
 * UNC `file://server/share/path`, and RFC 8089 single-slash `file:/path`.
 * @param destination - Fragment-free Markdown destination starting with `file:`.
 * @returns Raw destination path (still percent-encoded), or undefined for malformed `file:` URIs.
 */
function fileUriDestination(destination: string): string | undefined {
  const rest = destination.slice(5)
  if (rest.startsWith('//')) {
    const afterSlashes = rest.slice(2)
    if (afterSlashes.startsWith('/')) return afterSlashes
    if (LOCALHOST_AUTHORITY.test(afterSlashes)) return afterSlashes.slice(9)
    if (WINDOWS_DRIVE_DESTINATION.test(afterSlashes)) return afterSlashes
    const slash = afterSlashes.indexOf('/')
    if (slash <= 0) return undefined
    const host = afterSlashes.slice(0, slash)
    if (/[\s:@\\]/.test(host)) return undefined
    return `//${afterSlashes}`
  }
  return rest.startsWith('/') ? rest : undefined
}

/**
 * Recognize a relative, rooted, or absolute Windows path before URL parsing.
 * @param value - A decoded or URI-normalized destination.
 * @returns Whether a filesystem prefix makes the destination unambiguous.
 */
export function isExplicitFilePath(value: string): boolean {
  return /^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(value)
}

/**
 * Decode a file destination with a fragment, line range, or line/column suffix.
 * Explicit relative, slash/backslash-rooted, Windows drive paths, and local `file:`
 * URIs take precedence over URLs. Other parseable absolute URLs are not file links.
 * Fragments take precedence over colon suffixes; invalid locations open the
 * file without selecting a line. Columns are consumed but not selected.
 * Percent-encode literal `?`, `#`, and numeric colon suffixes in filenames.
 * @param value - Parsed Markdown link destination.
 * @returns A local path and optional first line, or undefined for URLs,
 * fragment-only links, queries, malformed escapes, or control characters.
 */
export function parseFileLink(value: string): { path: string; line?: number } | undefined {
  const hash = value.indexOf('#')
  const rawDestination = hash < 0 ? value : value.slice(0, hash)
  if (rawDestination.includes('?')) return undefined
  const isFileUri = FILE_URI_SCHEME.test(rawDestination)
  const destination = isFileUri ? fileUriDestination(rawDestination) : rawDestination
  if (destination === undefined) return undefined
  let path: string
  try {
    path = decodeURIComponent(destination)
  } catch (_error) {
    // Malformed percent escapes cannot identify a file unambiguously.
    return undefined
  }
  if (isFileUri && WINDOWS_DRIVE_URI_PATH.test(path)) path = path.slice(1)
  if (path.length === 0 || /[\u0000-\u001f\u007f]/.test(path)) return undefined
  if (!isFileUri && !isExplicitFilePath(path) && URL.canParse(path)) return undefined
  const suffix = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/.exec(destination) : null
  if (suffix !== null) path = path.slice(0, -suffix[0].length)
  if (path.length === 0) return undefined
  const match = suffix ?? (hash < 0 ? null : /^L(\d+)(?:-L(\d+))?$/.exec(value.slice(hash + 1)))
  if (match === null) return { path }
  const line = Number(match[1])
  const end = match[2] === undefined ? line : Number(match[2])
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || line < 1 || end < line) return { path }
  return { path, line }
}
