/**
 * Web boot kernel. It owns only the module system, Cordis loader, and a
 * framework-free boot page; plugin composition and the renderer handoff are
 * `bootClient` and `mountClient`. The dynamic UI renderer receives the mount
 * point after the activation audit accepts the client tree.
 * @module @deepseek-ai/dsh-client-web/src/boot
 */
import { Context } from '@deepseek-ai/cordis'
import type {
  BootManifest, ClientModuleCreateOptions, ClientModuleSystem, DshWindow,
} from '@deepseek-ai/dsh-client-modules/client'
import { bootClient } from './boot-client.ts'
import { BootPage } from './boot-page.ts'
import { mountClient } from './mount.ts'
import { getStaticModules } from './seed.ts'
import { installWindowDragRecall } from './window-drag/recall.ts'
import './base.css'

/** Module transport hook replaced by jsdom tests, plus the document actions the stale-boot recovery performs. */
export type BootSeams = Pick<ClientModuleCreateOptions, 'loadBundle' | 'resolveAsset'> & {
  /** Document reload of the stale-boot recovery; jsdom tests replace it because navigation is unavailable. */
  reload?: () => void
  /** Tab-scoped guard storage of the stale-boot recovery; defaults to `globalThis.sessionStorage`. */
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
}

/** Tab-scoped key naming the boot-graph revision whose stale-document reload this tab already attempted. */
const STALE_BOOT_GUARD = 'dsh-client-web:stale-boot-reload'

/** Default stale-boot recovery: re-fetch the document, whose boot graph names the revisions the Host serves. */
const reloadDocument = (): void => { globalThis.location.reload() }

/** Browser boot entry consumed by `apps/web`. */
export class AppWebEntry {
  private readonly container: HTMLElement
  private readonly seams: BootSeams | undefined
  private readonly page: BootPage
  private ctx: Context | undefined
  private stopDragRecall: (() => void) | undefined
  private modules: ClientModuleSystem | undefined
  private booting = false
  private manifest!: BootManifest

  /**
   * Draw the boot page; {@link run} starts the loader.
   * @param container - Application mount point.
   * @param seams - Optional module transport replacement.
   */
  constructor(container: HTMLElement, seams?: BootSeams) {
    this.container = container
    this.seams = seams
    this.page = new BootPage(container)
  }

  /**
   * Load and activate every client entry, audit activation, then hand the
   * mount point to the UI renderer. A required-entry failure remains visible
   * on the boot page; optional-entry failures are reported to the console and
   * the application mounts without them.
   * @param onFailure - Optional carrier-owned fatal presentation; keeps the boot page visible.
   * @returns Resolves after application mount or failure reporting.
   */
  async run(onFailure?: (reason: unknown) => void): Promise<void> {
    try {
      // Boot-readiness gate: whichever bootstrap applies the injection table
      // settles this deferred once every row has taken effect — the served
      // index resolves it in the rendered tail, so the await returns on the
      // next microtask; an asynchronous bootstrap resolves it after its last
      // row, or rejects it into the failure rendering below. An absent global
      // means no bootstrap owns the document and there is nothing to wait for.
      await (globalThis as { __DSH_BOOT_READY__?: { promise: Promise<void> } }).__DSH_BOOT_READY__?.promise
      const win = globalThis as DshWindow
      const moduleLoader = win.__ModuleLoader__
      if (moduleLoader === undefined) {
        throw new Error('web boot: window.__ModuleLoader__ bootstrap facade is missing')
      }
      // A pre-injected transport (the worker preview page) owns bundle and asset
      // bytes; its loadBundle and resolveAsset are the defaults and explicit seams still win. The global
      // is `ClientTransportHooks`, owned by @deepseek-ai/dsh-client-connection;
      // this structural slice reads two optional members without adding a
      // package edge.
      const transport = (globalThis as {
        __DSH_TRANSPORT__?: Pick<ClientModuleCreateOptions, 'loadBundle' | 'resolveAsset'>
      }).__DSH_TRANSPORT__
      this.booting = true
      const modules = moduleLoader.create({
        boot: win.__DSH_BOOT__,
        staticModules: getStaticModules(),
        ...transport?.loadBundle === undefined ? {} : { loadBundle: transport.loadBundle },
        ...transport?.resolveAsset === undefined ? {} : { resolveAsset: transport.resolveAsset },
        // A script this document cannot fetch is the one trace a boot graph with stale revisions leaves.
        onBundleUnavailable: () => { this.recoverStaleBoot() },
        ...this.seams?.loadBundle === undefined ? {} : { loadBundle: this.seams.loadBundle },
        ...this.seams?.resolveAsset === undefined ? {} : { resolveAsset: this.seams.resolveAsset },
      })
      this.modules = modules
      this.manifest = modules.manifest

      const prefetching = this.prefetchImmediateTier(modules)
      const ctx = new Context()
      this.ctx = ctx
      this.page.setTotal(this.manifest.plugins.length)
      await prefetching
      await bootClient({
        ctx,
        modules,
        manifest: this.manifest,
        // A failed entry may be optional; only the audit decides whether the boot page reports a failure.
        onEntryState: (name, state) => {
          if (state !== 'failed') this.page.setState(name, state)
        },
      })
      // The document's revisions activated the whole tree: its guard no longer describes this tab.
      this.booting = false
      this.clearStaleBootGuard()
      // The shell owns the one watcher that keeps Electron's window drag rects in
      // step with the rows that own them (electron#32341), so no chrome row has to
      // know that trap. It installs before the first mount, so the surface the
      // renderer draws is the one the first frame measures.
      this.stopDragRecall = installWindowDragRecall({ document: this.container.ownerDocument })
      await mountClient(ctx, this.container)
    } catch (reason) {
      console.error(reason)
      if (onFailure !== undefined) onFailure(reason)
      else this.page.fail(reason instanceof Error ? reason.message : String(reason))
    }
  }

  /** Dispose the client plugin tree and whichever page owns the mount point. */
  async dispose(): Promise<void> {
    this.stopDragRecall?.()
    this.stopDragRecall = undefined
    const ctx = this.ctx
    this.ctx = undefined
    try {
      if (ctx !== undefined) await ctx.fiber.dispose()
    } finally {
      try {
        await this.modules?.dispose()
      } finally {
        this.page.dispose()
      }
    }
  }

  /**
   * Recover a document whose revisions the Host no longer serves. A boot document names the revisions of the graph
   * that composed it, and after a rebuild the Host answers any older revision with 404, so the first script this
   * document cannot fetch means its own revisions are stale — and only a re-fetched document names the current
   * ones. One attempt per boot-graph revision in this tab: a bundle that is genuinely missing reports its boot
   * failure instead of reloading the tab again. A failure after the boot audit settles belongs to one feature (a
   * lazy chunk, an HMR replacement), and that costs the feature, not the page.
   */
  private recoverStaleBoot(): void {
    if (!this.booting) return
    try {
      const guard = this.seams?.sessionStorage ?? globalThis.sessionStorage
      if (guard.getItem(STALE_BOOT_GUARD) === this.manifest.rev) return
      guard.setItem(STALE_BOOT_GUARD, this.manifest.rev)
      const reload = this.seams?.reload ?? reloadDocument
      reload()
    } catch (_unavailableGuard) {
      // Storage a carrier denies cannot bound the attempt, and an unbounded reload loop hides the failure.
    }
  }

  /** The document's revisions activated every entry, so a later boot in this tab may attempt its own recovery. */
  private clearStaleBootGuard(): void {
    try {
      (this.seams?.sessionStorage ?? globalThis.sessionStorage).removeItem(STALE_BOOT_GUARD)
    } catch (_unavailableGuard) {
      // A carrier that denies storage keeps no guard to clear.
    }
  }

  /** Prefetch stage-one bundles and their dynamic requests before concurrent plugin imports. */
  private async prefetchImmediateTier(modules: ClientModuleSystem): Promise<void> {
    await Promise.all(this.manifest.plugins
      .filter(row => row.immediately)
      .map(row => modules.prefetch(row.id).catch((_prefetchError: unknown) => {
        // Prefetch only starts transport early; the Loader import retries and reports this bundle failure.
      })))
  }
}
