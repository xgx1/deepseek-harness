/** Prepare inputs that TypeScript emits without the paths the Host bundle resolves. */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'))

// app-boot imports ../package.json from src/plugin-compatibility.ts. TypeScript
// emits that import into lib/types, where ../package.json would resolve to lib/.
const appBootPackage = join(root, 'packages/boot/app-boot/package.json')
if (existsSync(appBootPackage)) copyFileSync(appBootPackage, join(root, 'packages/boot/app-boot/lib/package.json'))

// The generated builtin registry lives in src/, but TypeScript emits it two
// directories deeper. Keep the source-relative imports valid in lib/types.
const builtin = join(root, 'apps/cli/lib/types/builtin-plugins.generated.js')
if (existsSync(builtin)) {
  const source = readFileSync(builtin, 'utf8')
  const prepared = source.replace(/(['"])(?:\.\.\/){3,}(vendor|packages)\//g, '$1../../../../$2/')
  if (prepared !== source) writeFileSync(builtin, prepared)
}
