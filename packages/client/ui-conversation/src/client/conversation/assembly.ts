/** Per-Session target-neutral Conversation assembly. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  ISessions, SessionBinding, SessionEventSource, SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import {
  createSnapshotStore, type ObservableSnapshot, type SnapshotStore,
} from '@deepseek-ai/dsh-client-store'
import type {
  ConversationPublication, ConversationViewSnapshotMap,
  ConversationViewSnapshotStore,
} from '../contract/conversation.ts'
import type { ConversationSnapshot } from '../contract/snapshot.ts'
import type {
  ConversationPromptSnapshot, RequestPromptInspection, SystemPromptNode,
} from '../contract/request-inspection.ts'
import { inspectRequestPrompt } from '../contract/request-inspection.ts'
import { inspectSystemPrompt, type SystemPromptState } from '../contract/system-prompt.ts'
import { ConversationNodeAssembler, ConversationUpdateError } from './assembler.ts'
import { ConversationEventRegistry } from './event-registry.ts'
import { HistoricalImageCache } from './historical-images.ts'
import { ConversationViewRegistry } from './view-registry.ts'
import { ConversationGroupRegistry } from './group-registry.ts'
import { ConversationInteractionRegistry } from './interaction-registry.ts'
import { UserTextRegistry } from './user-text-registry.ts'

/** Default number of unretained Session assemblers kept warm in LRU order. */
export const DEFAULT_WARM_CONVERSATION_LIMIT = 8

/** Configuration options for {@link UiConversation}. */
export interface UiConversationOptions {
  /**
   * Maximum number of unretained Session assemblers kept warm in LRU order for fast switch-back.
   * Defaults to {@link DEFAULT_WARM_CONVERSATION_LIMIT}. Set to `0` to disable warm keep-alive.
   */
  readonly maxWarmBindings?: number
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionRetainFacetMap {
    /**
     * Conversation assembly of the Session's event window. While a reference retains it, the binding folds the
     * window and follows its changes; when the last such reference is released, the binding stops following and
     * may keep its folded assembler warm in a bounded LRU cache so retaining it again reuses an unchanged window.
     */
    conversation: unknown
  }
}

/**
 * Observable faces published for one Session's Conversation assembly. Every face follows the
 * Session only while a reference retains the `conversation` facet.
 */
export interface ConversationBinding {
  readonly snapshot: ObservableSnapshot<ConversationSnapshot>
  /**
   * Identity-stable source of the latest turn number, undefined unless its start is loaded and it remains open.
   * Turn changes publish synchronously while the facet is retained, including without an active View.
   */
  readonly openTurn: ObservableSnapshot<number | undefined>
  /**
   * Add one selected target to the Session's monotonic active set; while the facet is not retained,
   * the target's view stays empty until retention folds the window.
   * @param target - registered or subsequently registered Conversation target.
   */
  activate(target: string): void
  /**
   * Resolve one target-owned snapshot source.
   * The first subscriber activates the target unless shell selection already
   * activated it; activation lasts for the remaining Session lifetime.
   * @param target - registered Conversation target.
   * @returns identity-stable source following the target.
   */
  target<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined>
  /**
   * Keep the loaded rows before the Session's latest inherited `session/end-seed` marker out of the
   * assembled window, or let them back in; `snapshot.inheritedHistoryFolded` reports whether rows are withheld.
   * Changing the fold re-assembles the loaded window; pages loaded afterwards are not cut.
   * @param folded - whether inherited history stays out of the window.
   */
  setInheritedHistoryFolded(folded: boolean): void
}

interface WarmCacheHost {
  readonly getRegistryVersion: () => number
  readonly parkWarm: (binding: BoundConversation) => void
  readonly unparkWarm: (binding: BoundConversation) => void
}

class BoundConversation implements ConversationBinding {
  readonly snapshot: SnapshotStore<ConversationSnapshot>
  readonly openTurn: SnapshotStore<number | undefined>
  private readonly viewStore: ConversationViewSnapshotStore
  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()
  private revision = -1
  private frame: number | undefined
  private following = false
  /** Whether the assembler holds the window at `revision`; a failed fold leaves nothing to extend incrementally. */
  private folded = false
  /** Whether the unretained assembler is retained warm in the owner's LRU cache. */
  private warm = false
  private warmRegistryVersion = -1
  private warmFoldInherited = false
  private warmPendingFlush = false
  private foldInherited = false
  /** Whether the last cut withheld rows; the Chat offers no older pages only then. */
  private inheritedHidden = false
  private disposeFeed: () => void = () => {}
  private disposeRetained: () => void = () => {}

  /**
   * @param feed - the Session's contiguous event window.
   * @param assembler - this binding's Node assembler.
   * @param retained - whether any reference retains the `conversation` facet; assembly follows the feed only while true.
   * @param warmHost - owner-scoped warm LRU coordinator and registry version reader.
   */
  constructor(
    private readonly feed: SessionEventSource,
    private readonly assembler: ConversationNodeAssembler,
    private readonly retained: ObservableSnapshot<boolean>,
    private readonly warmHost: WarmCacheHost,
  ) {
    this.viewStore = {
      get: <Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
        target: Target,
      ): ConversationViewSnapshotMap[Target] | undefined => {
        const snapshot = this.following ? this.assembler.snapshot(target) : this.assembler.emptySnapshot(target)
        return snapshot as ConversationViewSnapshotMap[Target] | undefined
      },
      grouped: target => (this.following ? this.assembler.grouped(target) : undefined),
    }
    this.snapshot = createSnapshotStore(this.releasedSnapshot())
    this.openTurn = createSnapshotStore(undefined)
  }

  /**
   * Begin following facet retention; the owner registers this binding's disposal first,
   * so subscriptions acquired before a failed initial fold still have an owner.
   */
  start(): void {
    this.disposeRetained = this.retained.subscribe(() => { this.follow(this.retained.getSnapshot()) })
    this.follow(this.retained.getSnapshot())
  }

  target<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined> {
    let source = this.targetSources.get(target)
    if (source === undefined) {
      const views = this.viewStore as { get(key: string): unknown }
      source = {
        getSnapshot: () => views.get(target),
        subscribe: (listener) => {
          const unsubscribe = this.snapshot.subscribe(listener)
          this.activate(target)
          return unsubscribe
        },
      }
      this.targetSources.set(target, source)
    }
    return source as ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined>
  }

  activate(target: string): void {
    // Activation is monotonic assembler state, so it stays meaningful while parked warm or unfolded.
    this.publishing(() => this.assembler.activateTarget(target))
  }

  setInheritedHistoryFolded(folded: boolean): void {
    if (folded === this.foldInherited) return
    this.foldInherited = folded
    if (!this.following) return
    if (this.folded) this.replace(this.feed.getSnapshot())
    if (this.snapshot.getSnapshot().inheritedHistoryFolded !== this.inheritedHidden) this.snapshot.set(this.currentSnapshot())
  }

  rebuild(): void {
    // A binding that does not follow rebuilds lazily on resume; parked warm folds are evicted by the owner.
    if (!this.following) return
    this.publish(this.assembler.rebuildRegistry())
  }

  /** Drop the parked warm assembler state to bound memory after LRU eviction or registry invalidation. */
  evictWarm(): void {
    if (this.following || !this.warm) return
    this.clearAssembler()
  }

  dispose(): void {
    this.following = false
    this.warmHost.unparkWarm(this)
    this.disposeRetained()
    this.cancelFrame()
    this.disposeFeed()
    if (this.warm || this.folded) this.clearAssembler()
  }

  /**
   * Start or stop following the feed. Stopping parks a valid folded assembler in the owner's bounded
   * LRU cache while publishing an inactive shell snapshot; starting reuses the warm assembler when
   * the window and registries are unchanged, applies a single-step incremental change when possible,
   * or folds the window afresh otherwise.
   */
  private follow(retained: boolean): void {
    if (retained === this.following) return
    this.following = retained
    const hadPendingFrame = this.frame !== undefined
    this.cancelFrame()
    if (!retained) {
      this.disposeFeed()
      this.disposeFeed = () => {}
      if (this.folded) {
        this.warm = true
        this.warmRegistryVersion = this.warmHost.getRegistryVersion()
        this.warmFoldInherited = this.foldInherited
        this.warmPendingFlush = hadPendingFrame
        this.warmHost.parkWarm(this)
      } else {
        this.clearAssembler()
      }
      this.snapshot.set(this.releasedSnapshot())
      this.openTurn.set(undefined)
      return
    }
    this.warmHost.unparkWarm(this)
    // A dispatch already in progress keeps a copy of its listeners, so the callback checks
    // whether the binding still follows rather than relying on unsubscription alone.
    this.disposeFeed = this.feed.subscribe(() => {
      if (this.following) this.accept(this.feed.getSnapshot())
    })
    this.resumeWindow()
  }

  /** Reuse a valid parked assembler when unchanged, incrementally catch up a single step, or fold afresh. */
  private resumeWindow(): void {
    const canReuseWarm = this.warm
      && this.folded
      && this.warmRegistryVersion === this.warmHost.getRegistryVersion()
      && this.warmFoldInherited === this.foldInherited
    if (!canReuseWarm) {
      this.warm = false
      this.warmPendingFlush = false
      this.foldWindow()
      return
    }
    this.warm = false
    const pendingFlush = this.warmPendingFlush
    this.warmPendingFlush = false
    const rawWindow = this.feed.getSnapshot()
    if (rawWindow.revision === this.revision) {
      this.publishing(() => (pendingFlush ? this.assembler.flush() : false))
      return
    }
    if (
      rawWindow.revision === this.revision + 1
      && rawWindow.change.kind !== 'replace'
      && !this.foldInherited
    ) {
      this.resumeIncremental(rawWindow)
      return
    }
    this.foldWindow()
  }

  /** Apply one missed incremental window step synchronously on resume. */
  private resumeIncremental(window: SessionEventWindow): void {
    this.revision = window.revision
    try {
      this.publishing(() => {
        this.applyWindowChange(window)
        this.assembler.flush()
        return true
      })
    } catch (error: unknown) {
      if (!(error instanceof ConversationUpdateError && error.rebuilt)) {
        this.folded = false
      }
      throw error
    }
  }

  /** Fold the whole current window against the current registry and publish it synchronously. */
  private foldWindow(): void {
    const window = this.cut(this.feed.getSnapshot())
    this.folded = false
    this.cancelFrame()
    this.publishing(() => {
      this.assembler.rebuildRegistry(window.entries, window.hasMore)
      this.revision = window.revision
      this.folded = true
      return this.assembler.flush()
    })
  }

  private clearAssembler(): void {
    this.warm = false
    this.folded = false
    this.warmPendingFlush = false
    this.assembler.rebuildRegistry([], false)
    this.assembler.flush()
  }

  private replace(window: SessionEventWindow): void {
    const visible = this.cut(window)
    this.revision = window.revision
    this.publish(this.assembler.replaceWindow(visible.entries, visible.hasMore))
  }

  /** The window the assembler folds: with the fold on, rows before the latest loaded inherited marker leave it as older history. */
  private cut(window: SessionEventWindow): Pick<SessionEventWindow, 'entries' | 'hasMore' | 'revision'> {
    const marker = this.foldInherited
      ? window.entries.findLast(entry => entry.event.type === 'session/end-seed' && entry.event.data.inherited === true)?.event.seq
      : undefined
    const entries = marker === undefined ? window.entries : window.entries.filter(entry => entry.event.seq >= marker)
    this.inheritedHidden = entries.length < window.entries.length
    return { entries, hasMore: window.hasMore || this.inheritedHidden, revision: window.revision }
  }

  private accept(window: SessionEventWindow): void {
    if (!this.folded) {
      this.foldWindow()
      return
    }
    if (window.revision === this.revision) return
    if (window.revision !== this.revision + 1 || window.change.kind === 'replace') {
      this.replace(window)
      return
    }
    this.revision = window.revision
    this.publish(this.applyWindowChange(window))
  }

  private applyWindowChange(window: SessionEventWindow): ConversationPublication {
    switch (window.change.kind) {
      case 'prepend':
        return this.assembler.prepend(window.change.entries, window.hasMore)
      case 'append': {
        let publication: ConversationPublication = 'none'
        for (const event of window.change.entries) {
          const next = this.assembler.append(event)
          if (next === 'immediate' || publication === 'none') publication = next
        }
        return publication
      }
      case 'settle-assistant':
        return this.assembler.settleAssistant(
          window.change.attemptId,
          window.change.entry,
        )
      case 'replace':
        return this.assembler.replaceWindow(window.entries, window.hasMore)
    }
  }

  private publish(publication: ConversationPublication): void {
    if (publication === 'none') return
    if (publication === 'animation-frame' && typeof requestAnimationFrame === 'function') {
      if (this.frame !== undefined) return
      // Cross three paint opportunities before publishing high-frequency stream updates.
      this.frame = requestAnimationFrame(() => {
        this.frame = requestAnimationFrame(() => {
          this.frame = requestAnimationFrame(() => {
            this.frame = undefined
            this.flush()
          })
        })
      })
      return
    }
    this.cancelFrame()
    this.flush()
  }

  private cancelFrame(): void {
    if (this.frame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frame)
    }
    this.frame = undefined
  }

  private flush(): void {
    this.publishing(() => this.assembler.flush())
  }

  /** Publish an assembler result, including a complete rebuild that the assembler finished before it reported a failure. */
  private publishing(operation: () => boolean): void {
    let changed: boolean
    try {
      changed = operation()
    } catch (error: unknown) {
      if (error instanceof ConversationUpdateError && error.rebuilt) this.publishSnapshot(true)
      throw error
    }
    this.publishSnapshot(changed)
  }

  private publishSnapshot(changed: boolean): void {
    if (changed) this.snapshot.set(this.currentSnapshot())
    this.openTurn.set(this.assembler.openTurn())
  }

  private currentSnapshot(): ConversationSnapshot {
    return {
      views: this.viewStore,
      activeTargets: this.assembler.activityTargets(),
      inheritedHistoryFolded: this.inheritedHidden,
    }
  }

  private releasedSnapshot(): ConversationSnapshot {
    return {
      views: this.viewStore,
      activeTargets: this.assembler.activityTargets(),
      inheritedHistoryFolded: false,
    }
  }
}

interface BindingRecord {
  readonly source: SessionBinding
  readonly binding: BoundConversation
  disposeScope: () => void
}

/** Root service owning Conversation registries and per-Session bindings. */
export class UiConversation extends Service {
  /** Registry of event matchers and target snapshot builders. */
  readonly events: ConversationEventRegistry
  /** Registry of target View definitions. */
  readonly views: ConversationViewRegistry
  /** Business grouping rules over already materialized target Nodes. */
  readonly groups: ConversationGroupRegistry
  /** Pure text rules and parser snapshots, independent of durable Session assembly. */
  readonly userText: UserTextRegistry
  /** Plugin-owned handlers for selection and context-menu gestures. */
  readonly interactions: ConversationInteractionRegistry
  private readonly bindings = new WeakMapWithValues<SessionBinding, BindingRecord>()
  private readonly warmBindings = new Set<BoundConversation>()
  private readonly maxWarmBindings: number
  private readonly images: HistoricalImageCache
  private readonly warmHost: WarmCacheHost
  private registryVersion = 0

  /**
   * @param ctx - owning Client context.
   * @param sessions - Session Controller object layer.
   * @param options - optional warm LRU capacity settings.
   */
  constructor(ctx: Context, private readonly sessions: ISessions, options?: UiConversationOptions) {
    super(ctx, 'uiConversation')
    this.maxWarmBindings = Math.max(0, Math.floor(options?.maxWarmBindings ?? DEFAULT_WARM_CONVERSATION_LIMIT))
    this.events = new ConversationEventRegistry(ctx)
    this.views = new ConversationViewRegistry(ctx)
    this.groups = new ConversationGroupRegistry(ctx, this.views)
    this.userText = new UserTextRegistry(ctx)
    this.interactions = new ConversationInteractionRegistry(ctx)
    this.images = new HistoricalImageCache(ctx, sessions)
    this.warmHost = {
      getRegistryVersion: () => this.registryVersion,
      parkWarm: (binding) => { this.parkWarm(binding) },
      unparkWarm: (binding) => { this.warmBindings.delete(binding) },
    }
    const rebuild = (): void => {
      this.evictAllWarm()
      for (const record of this.bindings.values) record.binding.rebuild()
    }
    let rebuildQueued = false
    const scheduleRebuild = (): void => {
      this.registryVersion++
      if (rebuildQueued) return
      rebuildQueued = true
      queueMicrotask(() => {
        rebuildQueued = false
        rebuild()
      })
    }
    ctx.effect(() => {
      const disposeEvents = this.events.subscribe(scheduleRebuild)
      const disposeViews = this.views.subscribe(scheduleRebuild)
      const disposeGroups = this.groups.subscribe(scheduleRebuild)
      return () => {
        disposeGroups()
        disposeViews()
        disposeEvents()
        this.warmBindings.clear()
        for (const record of [...this.bindings.values]) this.drop(record, true)
      }
    }, 'ui-conversation assembly')
  }

  /**
   * Resolve the Conversation binding for one Controller binding or Session id.
   * @param source - Session binding or identity.
   * @returns stable Conversation binding.
   * @throws if the Session is unknown or its binding is no longer current.
   */
  binding(source: SessionBinding | SessionId): ConversationBinding {
    const sessionId = typeof source === 'string' ? source : source.sessionId
    const owner = typeof source === 'string' ? this.sessions.binding(source) : source
    if (owner === undefined) throw new Error(`uiConversation.binding: unknown session "${sessionId}"`)
    if (this.sessions.binding(sessionId) !== owner) {
      throw new Error(`uiConversation.binding: inactive session "${sessionId}"`)
    }
    const current = this.bindings.get(owner)
    if (current !== undefined) return current.binding
    const binding = new BoundConversation(
      owner.eventSource,
      new ConversationNodeAssembler(this.events, this.views, this.groups),
      this.retainedConversation(owner),
      this.warmHost,
    )
    const record: BindingRecord = { source: owner, binding, disposeScope: () => {} }
    this.bindings.set(owner, record)
    const disposeScope = owner.ctx.effect(
      () => () => { this.drop(record, false) },
      'ui-conversation binding',
    )
    record.disposeScope = () => { void disposeScope() }
    try {
      binding.start()
    } catch (error: unknown) {
      // A failed initial fold leaves no binding behind, so the next resolution starts afresh.
      this.drop(record, true)
      throw error
    }
    return binding
  }

  /**
   * Whether a reference retains the `conversation` facet of this exact binding; a same-id
   * replacement generation's counts do not apply to a binding that is no longer current.
   */
  private retainedConversation(owner: SessionBinding): ObservableSnapshot<boolean> {
    const info = this.sessions.retainInfo(owner.sessionId)
    return {
      getSnapshot: () => this.sessions.binding(owner.sessionId) === owner
        && (info.getSnapshot().retainedFacets?.conversation ?? 0) > 0,
      subscribe: listener => info.subscribe(listener),
    }
  }

  /**
   * Resolve one Gateway-authorized durable image URL, cached per Session so
   * every Conversation target shares one read and one browser URL.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference from a session event.
   * @returns browser URL valid until the Session binding is released.
   */
  imageUrl(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    return this.images.resolve(sessionId, attachment)
  }

  /**
   * Read a cached durable image URL synchronously when one is available.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference from a session event.
   * @returns current preview or canonical URL, if cached.
   */
  peekImageUrl(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    return this.images.peek(sessionId, attachment)
  }

  /**
   * Adopt an already-displayable URL for one durable reference (see
   * HistoricalImageCache.seed): the transcript node then renders it without a
   * byte round-trip.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference the URL displays.
   * @param url - browser URL to adopt.
   * @returns whether the cache took URL ownership.
   */
  seedImageUrl(sessionId: SessionId, attachment: ImageAttachmentRef, url: string): boolean {
    return this.images.seed(sessionId, attachment, url)
  }

  /**
   * Interpret a system message or surface replacement for target-owned prompt Definitions.
   * @param previous - System facts at the preceding relevant loaded event.
   * @param event - Durable system message or positional replacement.
   * @returns Immutable prompt interpretation at this event.
   */
  inspectSystemPrompt(previous: SystemPromptState | undefined, event: SessionEvent): SystemPromptState {
    return inspectSystemPrompt(previous, event)
  }

  /**
   * Canonicalize one `request/header` event against the previous prompt state
   * and the `system/message` node in force.
   *
   * A pure interpretation shared by the Chat and Trajectory Definitions, exposed
   * as a service method because cross-plugin value imports are forbidden in
   * client bundles.
   * @param previous - prompt recorded by the preceding loaded header, if any.
   * @param event - the `request/header` session event to interpret.
   * @param system - effective prompt after loaded surface replacements, if any.
   * @returns the canonical prompt snapshot and any model-visible change.
   */
  inspectRequestPrompt(
    previous: ConversationPromptSnapshot | undefined,
    event: SessionEvent<'request/header'>,
    system: SystemPromptNode | undefined,
  ): RequestPromptInspection {
    return inspectRequestPrompt(previous, event, system)
  }

  private parkWarm(binding: BoundConversation): void {
    if (this.maxWarmBindings === 0) {
      binding.evictWarm()
      return
    }
    this.warmBindings.delete(binding)
    this.warmBindings.add(binding)
    while (this.warmBindings.size > this.maxWarmBindings) {
      const oldest = this.warmBindings.values().next().value
      if (oldest === undefined) break
      this.warmBindings.delete(oldest)
      oldest.evictWarm()
    }
  }

  private evictAllWarm(): void {
    for (const binding of [...this.warmBindings]) {
      this.warmBindings.delete(binding)
      binding.evictWarm()
    }
  }

  private drop(record: BindingRecord, releaseScope: boolean): void {
    if (this.bindings.get(record.source) !== record) return
    this.bindings.delete(record.source)
    this.warmBindings.delete(record.binding)
    record.binding.dispose()
    if (releaseScope) record.disposeScope()
  }
}
