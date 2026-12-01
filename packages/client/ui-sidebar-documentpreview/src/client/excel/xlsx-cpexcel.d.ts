/**
 * Type shim for SheetJS's codepage table. The 0.18.5 registry build ships
 * `dist/cpexcel.full.mjs` without a declaration file (0.20.x added one), and this
 * repository pins 0.18.5 because the upstream spec points at cdn.sheetjs.com.
 * @module @deepseek-ai/dsh-client-ui-sidebar-documentpreview/excel/xlsx-cpexcel
 */
declare module 'xlsx/dist/cpexcel.full.mjs' {
  /** Codepage table consumed by `set_cptable`. */
  const codepages: Record<string, unknown>
  export = codepages
}
