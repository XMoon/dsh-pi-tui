/**
 * The PiTuiExtensionService: the Cordis service third-party plugins inject
 * to register contributions. Direct: provided by the `pi-tui-extension-host`
 * Loader row (src/extensions.ts); Remote: provided by the Client UI
 * subtree's extension-host plugin fiber on the official Client Context
 * (M3-6 PR1). Owned by that provider's fiber, so provider unload
 * disposes every registration made through it.
 *
 * Owner binding (M1, plan §16): every registration is created inside the
 * CALLER's own `ctx.effect()` (the fiber that read the service). Cordis runs
 * that disposer when the caller's fiber unloads (HMR, plugin disable), so
 * owner-scoped cleanup is exact: unload plugin B removes only B's
 * contributions, and provider restart collapses dependents without manual
 * bookkeeping. Load order never decides conflicts — the ledger's rules do.
 *
 * The caller ctx is available through Cordis's Service tracing: a service
 * method's `this.ctx` is bound to the context that READ the service (the
 * getTraceable tracker, `property: 'ctx'`), so `this.ctx.fiber` inside
 * register() IS the calling plugin's fiber — the same mechanism the skill
 * registry's `layers.effect(ctx, ...)` relies on.
 * @module @xmoon76/dsh-pi-tui/extension/service
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { ExtensionLedger } from './internal/ledger.ts'
import { InvalidateBatcher } from './internal/batcher.ts'
import { isSlotName, slotNames, slotSemantic } from './slot-map.ts'
import { API_VERSION } from './public-types.ts'
import type { PiTuiApiInfo, PiTuiCapability, PiTuiSlotName, RegistrationHandle, RegistrationSpec, SurfaceStateValues } from './public-types.ts'
import type {
  AdvancedConfirmOptions,
  AdvancedCompanionPanelContribution,
  AdvancedCompanionPanelHandle,
  AdvancedCompanionPanelOpenResult,
  AdvancedCustomHost,
  AdvancedEditorControls,
  AdvancedHostState,
  AdvancedInputCaptureHandle,
  AdvancedInputCaptureSpec,
  AdvancedInputOptions,
  AdvancedInteractiveComponent,
  AdvancedNotifyOptions,
  AdvancedOverlayLease,
  AdvancedOpenCompanionPanelOptions,
  AdvancedSelectOptions,
} from './advanced-types.ts'
import type {
  UnstableRawInputHandle,
  UnstableRawInputSpec,
  UnstableSurfaceHandle,
} from './unstable-types.ts'
import { AdvancedInputRegistry } from './internal/advanced-input.ts'
import { CompanionPanelRegistry, type CompanionPanelHostSeam } from './internal/companion-panel-registry.ts'
import { UnstableInputRegistry } from './internal/unstable-input.ts'
import { normalizeInputEvent } from './internal/input-events.ts'
import { CommandBridge } from './internal/command-bridge.ts'
import { ThemeRegistry } from './internal/theme-registry.ts'
import { stripControlChars } from '../domain/footer/layout.ts'
import { AutocompleteRegistry } from './internal/autocomplete-registry.ts'
import { SettingsRegistry } from './internal/settings-registry.ts'
import { KeybindingRegistry } from './internal/keybinding-registry.ts'
import { RendererRegistry } from './internal/renderer-registry.ts'
import { EditorRegistry } from './internal/editor-registry.ts'
import type {
  AutocompleteHandle,
  EditorContribution,
  EditorHandle,
  ExtensionView,
  AutocompleteProviderContribution,
  MessagePresentationSnapshot,
  ToolPresentationSnapshot,
  TuiAutocompleteRegistryView,
  TuiCommandBridgeView,
  TuiCommandContribution,
  TuiCommandHandle,
  TuiKeybindingContribution,
  TuiKeybindingHandle,
  TuiKeybindingRegistryView,
  TuiSettingContribution,
  TuiSettingHandle,
  TuiSettingsRegistryView,
  TuiMessageRendererContribution,
  TuiOverlayHandle,
  TuiOverlayOptions,
  TuiRendererHandle,
  TuiRendererRegistryView,
  TuiThemeContribution,
  TuiThemeHandle,
  TuiThemeRegistryView,
  TuiToolRendererContribution,
} from './public-types.ts'

function safeHealthMessage(error: unknown): string {
  let text: string
  try {
    text = error instanceof Error ? error.message : String(error)
  } catch {
    text = 'unknown error'
  }
  return text.replace(/\s+/g, ' ').slice(0, 200)
}

/** An inert overlay lease: no surface is mounted (registration-before-
 * surface, or the seam was detached). Every method is a safe no-op. */
function inertOverlayLease(): import('./public-types.ts').TuiOverlayHandle {
  return { close: () => {}, hide: () => {}, show: () => {} }
}

/** An inert ADVANCED overlay lease (no surface / seam detached / surface
 * disposed). Every method is a safe no-op; `active` and `focused` are
 * false. */
function inertAdvancedOverlayLease(): AdvancedOverlayLease {
  return {
    id: 'inert',
    active: false,
    focused: false,
    focus: () => {},
    blur: () => {},
    invalidate: () => {},
    close: () => {},
    hide: () => {},
    show: () => {},
  }
}

/** An inert ADVANCED editor controls object (no surface attached / seam
 * detached / surface disposed). Every method is a safe no-op; the snapshot
 * is a fixed inert shape. */
function inertAdvancedEditorControls(): AdvancedEditorControls {
  const inertSnapshot: import('./public-types.ts').EditorSnapshot = {
    text: '',
    cursor: 0,
    focused: false,
    composing: false,
  }
  return {
    getEditorState: () => inertSnapshot,
    setEditorText: () => {},
    setEditorCursor: () => {},
    insertEditorText: () => {},
    pasteToEditor: () => {},
    requestEditorFocus: () => {},
  }
}

/** An inert UNSTABLE surface handle (no surface / seam detached / surface
 * disposed). Every method is a safe no-op; geometry is 0. */
function inertUnstableSurfaceHandle(): UnstableSurfaceHandle {
  return {
    surfaceId: 'inert',
    generation: 0,
    width: 0,
    height: 0,
    requestRender: () => {},
    mountComponent: () => ({
      id: 'inert',
      active: false,
      focused: false,
      focus: () => {},
      blur: () => {},
      invalidate: () => {},
      close: () => {},
      hide: () => {},
      show: () => {},
    }),
  }
}

/** An inert Phase-4 host-state facade (no surface / seam detached).
 * Every method is a safe no-op. */
function inertAdvancedHostState(): AdvancedHostState {
  return {
    getTheme: () => 'dark',
    setTheme: () => {},
    setTitle: () => {},
    setWorkingMessage: () => {},
    setTranscriptDetailExpanded: () => {},
    setToolsExpanded: () => {},
  }
}

/**
 * The internal ADVANCED seam the `extensions/advanced` facade consumes
 * (plan §4: `advanced(service)` — the Stable service interface is NOT
 * extended). These `_`-prefixed members are package-internal: the facade
 * entry is the supported boundary, plugins never call them directly.
 * `AdvancedServiceHost` in `advanced-types.ts` is the single authoritative
 * public host contract for the Advanced facade.
 */
export interface AdvancedHostSeam {
  /** Register a normalized input capture (caller-fiber-owned). */
  _advancedCaptureInput(spec: AdvancedInputCaptureSpec): AdvancedInputCaptureHandle
  /** Open an interactive managed overlay (caller-fiber-owned lease). */
  _advancedShowInteractiveOverlay(
    component: AdvancedInteractiveComponent,
    options?: import('./public-types.ts').TuiOverlayOptions,
  ): AdvancedOverlayLease
  /** The CURRENT surface's advanced editor controls (inert when stale). */
  _advancedEditorControls(): AdvancedEditorControls
  /** Consult the advanced captures for one raw input chunk (the Host's
   * input path calls this after its own capturing flows and reserved
   * lifecycle keys). */
  _advancedInputRoute(data: string): 'consumed' | 'passed'
}

/** The service name plugins inject (`piTuiExtensions` in cordis.patch.yml). */
export const PI_TUI_EXTENSIONS_SERVICE = 'piTuiExtensions'



/** The public service surface plugins consume. */
export interface PiTuiExtensionService {
  /** Host identity: version + capability set (feature-detect, never parse versions). */
  readonly api: () => PiTuiApiInfo
  /**
   * Register one contribution under a slot. The registration is owned by the
   * CALLING fiber: it is disposed automatically when that fiber unloads.
   * @param slot - one of the known slot names.
   * @param spec - registration identity + ordering metadata.
   * @param contribution - the contribution value (typed per slot contract).
   */
  register<T>(slot: string, spec: RegistrationSpec, contribution: T): RegistrationHandle<T>
  /** The semantic of one slot ('list' | 'single'), or undefined when unknown. */
  slotSemantics(slot: string): string | undefined
  /**
   * Subscribe to the live surface state snapshots (first-party builtins and
   * state-driven contributions). Fires once synchronously with the current
   * state, then on every change (batched). Returns a disposer.
   * @param listener - receives the immutable snapshot values.
   */
  subscribeState(listener: (state: SurfaceStateValues) => void): () => void
  /**
   * Register a CLIENT-OWNED command contribution (M5): a slash name whose
   * behavior lives entirely on the client (the DSH client command
   * contribution shape). It joins the `/` menu merged with the host catalog
   * and the runner executes its own `handler` locally; a name that is also a
   * host command fails loud at candidate synthesis and never shadows it.
   * Owned by the calling fiber.
   * @param contribution - the command contribution.
   */
  registerCommand(contribution: TuiCommandContribution): TuiCommandHandle
  /**
   * Register a named theme palette (M5): selectable from the host's theme
   * picker; owner unload removes it (a selected plugin theme falls back to
   * the built-in palette). Owned by the calling fiber.
   * @param contribution - the theme contribution.
   */
  registerTheme(contribution: TuiThemeContribution): TuiThemeHandle
  /**
   * Register an autocomplete provider (M5): consulted after the host's own
   * provider returns null, in registration order. Owned by the calling
   * fiber.
   * @param contribution - the provider contribution.
   */
  registerAutocomplete(contribution: AutocompleteProviderContribution): AutocompleteHandle
  /**
   * Register a settings row (M5): appended to the host's /settings panel.
   * Owned by the calling fiber.
   * @param contribution - the row contribution.
   */
  registerSetting(contribution: TuiSettingContribution): TuiSettingHandle
  /**
   * Register a keybinding (M5): normalized key → public semantic action.
   * The registry validates the contribution (public TuiAction whitelist,
   * reserved keys, text-producing keys, editor-owned keys, legacy C0 collisions) and its
   * records feed the LIVE InputRouter lookups + the runner's
   * effective-keymap plugin rules (M6); routing precedence stays
   * Host-owned. Rejections throw loudly; the binding is owned by the
   * calling fiber.
   * @param contribution - the binding contribution.
   */
  registerKeybinding(contribution: TuiKeybindingContribution): TuiKeybindingHandle
  /**
   * Register a transcript MESSAGE renderer (M7, chain slot): receives a
   * semantic snapshot; returns an ExtensionView or undefined (abdicate →
   * next renderer → host fallback). A throwing renderer is isolated.
   * Owned by the calling fiber.
   */
  registerMessageRenderer(contribution: TuiMessageRendererContribution): TuiRendererHandle
  /**
   * Register a TOOL renderer (M7, keyed slot): presents the tool card for
   * ONE tool name; undefined abdicates. Priority ties on the same tool
   * name are an explicit error. Owned by the calling fiber.
   */
  registerToolRenderer(contribution: TuiToolRendererContribution): TuiRendererHandle
  /**
   * Open a MANAGED OVERLAY (M8, plan §13.3): the plugin supplies an
   * ExtensionView + sizing hints; the host mounts it through its overlay
   * broker (modal stacking, focus, fullscreen migration, teardown). The
   * returned lease is generation-scoped (a stale surface's lease closes
   * with the surface) and its close() is idempotent. The overlay content
   * is the M4 component kit — a plugin can never mount a raw component
   * or steal focus.
   * @param view - the ExtensionView to present.
   * @param options - sizing/positioning hints.
   * @returns the overlay lease.
   */
  showOverlay(view: ExtensionView, options?: TuiOverlayOptions): TuiOverlayHandle
  /** M5 registries, exposed for the runner's dispatch/pickers (narrow
   * read-side views — the concrete classes are host-internal, so the
   * public declarations stay free of internal modules). */
  readonly commands: TuiCommandBridgeView
  readonly themes: TuiThemeRegistryView
  readonly autocomplete: TuiAutocompleteRegistryView
  readonly settings: TuiSettingsRegistryView
  readonly keybindings: TuiKeybindingRegistryView
  /** M7: the transcript/tool renderer registry (the runner wires it into
   * the surface's message cache; the narrow read-side view keeps the
   * public declarations free of internal modules). */
  readonly renderers: TuiRendererRegistryView
  /** Runner-only: wire the host's managed-overlay mount seam (M8). The
   * seam is SURFACE-scoped (P1-4): it binds to the CURRENT attachment's
   * surfaceId — a later attach replaces it, and a stale old-generation
   * detach never unbinds a newer surface's seam (the detachSurface lease). */
  setOverlayMount(surfaceId: string, mount: (view: ExtensionView, options?: TuiOverlayOptions) => TuiOverlayHandle): void
  /**
   * Register an EDITOR contribution (M9, plan §14): single-winner by
   * priority; a tie is an explicit error. The winner occupies the editor
   * seat through the host's atomic handoff; the host default editor is
   * the fallback (never a competing registration). Creation is atomic —
   * a throw keeps the current editor working. Owned by the calling fiber.
   */
  registerEditor(contribution: EditorContribution): EditorHandle
}

/** One caller-owned state subscription record (the listener-map value). */
interface StateSubscriptionRecord {
  bridgeUnsubscribe?: () => void
  /** Diagnostic identity: a state subscription is not a ledger contribution,
   * so its health record is created only if the listener actually fails. */
  readonly healthId: string
  readonly healthOwner: string
  healthTracked: boolean
}

/**
 * Concrete implementation bound to one surface host. The SurfaceHost (M2)
 * attaches a render sink; until then invalidations coalesce into a no-op
 * batch (nothing renders yet — M1 has no UI integration).
 */
export class PiTuiExtensionServiceImpl extends Service implements PiTuiExtensionService {
  /** Capabilities advertised from service-provide time (P0-1): the chrome
   * slots + widget slots work before any surface exists (registrations are
   * simply rendered once the surface attaches). Phase 2 adds the ADVANCED
   * capabilities; Phase 3 adds the UNSTABLE capabilities — the advanced/
   * unstable registries and seams are service-lifetime, so they are
   * feature-detectable before any surface exists (their physical mounts
   * attach later). */
  static readonly ADVERTISED_CAPABILITIES: readonly PiTuiCapability[] = [
    'slot.chrome.header.badge',
    'slot.input.dock.item',
    'slot.chrome.footer.status',
    'slot.chrome.footer.item',
    'slot.input.widget',
    'advanced.input.capture',
    'advanced.ui.interactive',
    'advanced.editor.control',
    'advanced.companion.panel',
    'unstable.input.raw',
    'unstable.surface.handle',
  ]

  private readonly ledger: ExtensionLedger
  private readonly batcher: InvalidateBatcher
  private readonly hostVersion: string
  /**
   * INTERNAL owner → owning Loader entry id projection (P1-A1.4): recorded at
   * every contribution registration from the caller fiber's Loader entry. It
   * is read only by the Plugin Manager presentation classification and never
   * exposes a Cordis object.
   */
  private readonly ownerEntryIds = new Map<string, string>()
  /**
   * P1-1: the CURRENT surface's render sink (attached by the runner once
   * per surface generation). Registry invalidations (ledger, commands,
   * themes, autocomplete, settings, keybindings, renderers, editors) all
   * flush through THIS sink — never a no-op captured at construction. A
   * stale old-generation detach cannot tear down a newer surface's sink
   * (the surfaceId lease below).
   */
  private currentRenderSink: { surfaceId: string; requestRender(force?: boolean): void } | undefined
  /** M5 registries (command/themes/autocomplete/settings/keybindings).
   * Provided by the host; the runner wires them into dispatch/pickers. */
  readonly commands: CommandBridge
  readonly themes: ThemeRegistry
  readonly autocomplete: AutocompleteRegistry
  readonly settings: SettingsRegistry
  readonly keybindings: KeybindingRegistry
  /** M7: the transcript/tool renderer registry. */
  readonly renderers: RendererRegistry
  /** M8: the host's overlay mount seam (wired by the runner; the host
   * owns the screen + broker). SURFACE-scoped (P1-4): the seam is bound
   * per attachment through a surfaceId lease — detachSurface unbinds it,
   * and a stale old-generation detach never unbinds a NEWER surface's
   * seam. */
  private overlayMount: {
    surfaceId: string
    mount(view: ExtensionView, options?: TuiOverlayOptions): TuiOverlayHandle
  } | undefined
  /** M9: the editor registry (single-winner). */
  readonly editors: EditorRegistry
  /** Service-lifetime Advanced companion panel registry. */
  readonly companionPanels: CompanionPanelRegistry
  /** Phase 2: the ADVANCED normalized input capture registry. The
   * registrations are caller-fiber-owned (the service binds them); the
   * registry itself is service-lifetime — captures survive surface
   * recreate and are consulted by the CURRENT surface's input path. */
  readonly advancedInputs: AdvancedInputRegistry
  /** Phase 2: the ADVANCED interactive-overlay mount seam (wired by the
   * runner; the host owns the screen + broker). SURFACE-scoped like the
   * stable overlay seam: bound per attachment through a surfaceId lease —
   * a stale old-generation detach never unbinds a newer surface's seam. */
  private advancedOverlayMount: {
    surfaceId: string
    mount(component: AdvancedInteractiveComponent, options?: import('./public-types.ts').TuiOverlayOptions): AdvancedOverlayLease
  } | undefined
  /** Phase 2: the ADVANCED editor-control seam (wired by the runner; the
   * host owns the editor seat). SURFACE-scoped like the overlay seam. */
  private advancedEditorSeam: {
    surfaceId: string
    controls: AdvancedEditorControls
  } | undefined
  /** Phase 4: the ADVANCED imperative UI seam (wired by the runner; the
   * host owns the picker/question/notify infrastructure). SURFACE-scoped
   * like the other seams. */
  private advancedUiSeam: {
    surfaceId: string
    select(options: AdvancedSelectOptions): Promise<string | undefined>
    confirm(options: AdvancedConfirmOptions): Promise<boolean>
    input(options: AdvancedInputOptions): Promise<string | undefined>
    notify(message: string, options?: AdvancedNotifyOptions): void
    custom(factory: (host: AdvancedCustomHost) => AdvancedInteractiveComponent, options?: import('./public-types.ts').TuiOverlayOptions, signal?: AbortSignal): Promise<unknown>
  } | undefined
  /** Phase 4: the ADVANCED host-state seam (wired by the runner; the host
   * owns theme/title/working/tools-expanded state). SURFACE-scoped. */
  private advancedHostSeam: {
    surfaceId: string
    state: AdvancedHostState
  } | undefined
  /** Surface-leased advanced companion panel host seam. */
  private companionPanelHost: {
    surfaceId: string
    seam: CompanionPanelHostSeam
  } | undefined
  /** Phase 3: the UNSTABLE raw input capture registry. Registrations are
   * caller-fiber-owned; the registry is service-lifetime — captures
   * survive surface recreate and are consulted by the CURRENT surface's
   * input path BEFORE Host semantic routing (after terminal
   * reassembly/normalization — see UnstableRawInputEvent). */
  readonly unstableInputs: UnstableInputRegistry
  /** Phase 3: the UNSTABLE low-level surface seam (wired by the runner;
   * the host owns the screens). SURFACE-scoped like the other seams. */
  private unstableSurfaceSeam: {
    surfaceId: string
    handle: UnstableSurfaceHandle
  } | undefined
  /** Phase 3: the still-open UNSTABLE mount close functions (closed by
   * the emergency fail-safe and by owner unload). */
  private readonly unstableMounts = new Set<() => void>()
  /** Track health for one external registry contribution. */
  private trackRegistryHealth(slot: string, id: string, owner: string): void {
    this.ledger.trackHealth(slot, id, owner)
  }

  private untrackRegistryHealth(slot: string, id: string, owner: string): void {
    this.ledger.untrackHealth(slot, id, owner)
  }

  private recordRegistryError(slot: string, id: string, owner: string, error: unknown): void {
    this.ledger.recordExternalError(slot, id, owner, safeHealthMessage(error))
  }

  private clearRegistryError(slot: string, id: string, owner: string): void {
    this.ledger.clearExternalError(slot, id, owner)
  }

  /** The attached SurfaceHost's state bridge, wired by the runner (M3). */
  private stateBridge: {
    subscribe(listener: (state: SurfaceStateValues) => void): () => void
  } | undefined
  /** The CURRENT attachment's surface id (P1: generation-scoped isolation).
   * A stale detachSurface from an OLD generation (different id) is a
   * no-op — it must never tear down a NEWER surface's bridge. */
  private attachedSurfaceId: string | undefined
  /** The capability set reported while a surface is attached (F-10). */
  private liveCapabilities = new Set<PiTuiCapability>()
  /**
   * P1-3: state subscription RECORDS, keyed by the listener function
   * identity. A record's LIFETIME is caller-fiber-owned: it survives
   * surface detach/recreate and is deleted only by the caller fiber's
   * unload or an explicit release. The record's CURRENT BINDING is
   * surface-owned: `bridgeUnsubscribe` is present while the listener is
   * live on the attached bridge, and absent (pending) while no surface is
   * attached — attachSurface re-binds pending records, detachSurface
   * unbinds live ones without deleting the record.
   */
  private readonly stateSubscriptions = new Map<
    (state: SurfaceStateValues) => void,
    StateSubscriptionRecord
  >()
  /** Monotonic id for lazily-tracked state-listener health records. */
  private stateListenerSequence = 0

  constructor(ctx: Context, hostVersion: string, requestRender: () => void, staticCommandCatalog?: ReadonlySet<string>) {
    super(ctx, PI_TUI_EXTENSIONS_SERVICE)
    this.hostVersion = hostVersion
    // P1-1: the batcher never captures a construction-time no-op — the
    // sink is INDIRECT (this.currentRenderSink), so a registry invalidation
    // always reaches the CURRENT surface's render path (or the no-op
    // fallback while no surface is attached). `attachSurface`/`detachSurface`
    // swap the sink; the batcher itself stays a pure coalescer.
    this.batcher = new InvalidateBatcher({
      requestRender: (force) => {
        const sink = this.currentRenderSink
        if (sink === undefined) return
        sink.requestRender(force)
      },
    })
    this.ledger = new ExtensionLedger(() => this.batcher.invalidate())
    // P1-04: the authoritative host command catalog (TUI commands +
    // LOCAL/SESSIONLESS ownership sets) rides into the bridge — a plugin
    // command can never shadow a built-in. Optional so tests can
    // construct a catalog-free bridge for dynamic-vs-dynamic rules only.
    this.commands = new CommandBridge(() => this.batcher.invalidate(), staticCommandCatalog)
    this.themes = new ThemeRegistry(() => this.batcher.invalidate())
    this.autocomplete = new AutocompleteRegistry(() => this.batcher.invalidate())
    this.settings = new SettingsRegistry(() => this.batcher.invalidate())
    this.keybindings = new KeybindingRegistry(() => this.batcher.invalidate())
    this.renderers = new RendererRegistry(() => this.batcher.invalidate())
    this.editors = new EditorRegistry(() => this.batcher.invalidate())
    // Phase 2: the advanced input capture registry. Health rides the
    // ledger (the plan's "no new Advanced health system" rule): a
    // throwing capture handler/gate is recorded under
    // 'advanced.input.capture' and cleared on the next successful consume.
    this.advancedInputs = new AdvancedInputRegistry(
      () => this.batcher.invalidate(),
      {
        track: (id, owner) => this.ledger.trackHealth('advanced.input.capture', id, owner),
        untrack: (id, owner) => this.ledger.untrackHealth('advanced.input.capture', id, owner),
        recordError: (id, owner, message) => this.ledger.recordExternalError('advanced.input.capture', id, owner, message),
        clearError: (id, owner) => this.ledger.clearExternalError('advanced.input.capture', id, owner),
      },
    )
    // Phase 3: the unstable raw capture registry. Health rides the ledger
    // ('unstable.input.raw' slot) — a throwing raw handler is recorded and
    // cleared on the next successful decision.
    this.unstableInputs = new UnstableInputRegistry(
      () => this.batcher.invalidate(),
      {
        track: (id, owner) => this.ledger.trackHealth('unstable.input.raw', id, owner),
        untrack: (id, owner) => this.ledger.untrackHealth('unstable.input.raw', id, owner),
        recordError: (id, owner, message) => this.ledger.recordExternalError('unstable.input.raw', id, owner, message),
        clearError: (id, owner) => this.ledger.clearExternalError('unstable.input.raw', id, owner),
      },
    )
    this.companionPanels = new CompanionPanelRegistry(() => this.batcher.invalidate())
  }

  api(): PiTuiApiInfo {
    // ADVERTISED vs LIVE capabilities (P0-1): the three slot capabilities
    // are advertised as soon as the service is provided, so a plugin can
    // feature-detect and register BEFORE any surface exists (the plan's
    // registration-before-surface contract — the README example checks the
    // slot capability before register()). `surface.snapshot` stays
    // attachment-gated: the snapshot contract only holds while a surface
    // is attached. The runner's attachSurface() adds the live set.
    return {
      // The ONE source of truth for the reported version (`public-types`):
      // never a literal, so a bump cannot leave the runtime behind.
      apiVersion: API_VERSION,
      hostVersion: this.hostVersion,
      capabilities: new Set([...PiTuiExtensionServiceImpl.ADVERTISED_CAPABILITIES, ...this.liveCapabilities]),
      // M11 deprecation policy (plan §16): currently nothing is
      // deprecated — the map stays empty. When a surface is deprecated,
      // its note lands here AND the capability/API is removed in the NEXT
      // API version.
      deprecations: new Map(),
    }
  }

  /** Subscribe to the live surface state (first-party builtins). Like
   * register(), the subscription is owned by the CALLING fiber: it is torn
   * down automatically when that fiber unloads (F1 — no listener leak on
   * HMR/unload).
   *
   * P1-3 lifetime model: the RECORD (this map entry) is caller-owned and
   * survives surface detach/recreate — a detach only UNBINDS the bridge,
   * a later attach re-binds. The record is deleted only by the caller
   * fiber's unload or an explicit release.
   *
   * Follow-up gates kept from the previous implementation:
   * - ROLLBACK: the subscription is installed BEFORE the caller-fiber
   *   effect. When `fiber.effect()` throws INACTIVE_EFFECT (a stale service
   *   handle — the calling fiber already died), the just-installed
   *   subscription is released again, so a stale call can never leave a
   *   live listener or a map entry behind.
   * - IDEMPOTENT RELEASE: the public disposer AND the fiber disposer share
   *   ONE `teardown` guarded by a `released` flag. The first release
   *   resolves the CURRENT binding (attach/detach rebinding replaces the
   *   record's binding, so the map — not a captured closure — is the
   *   source of truth) and drops the record; every later release is a
   *   no-op and can never re-enter bindStateListener (which would
   *   transiently re-subscribe and synchronously re-invoke the listener).
   * - DUPLICATE REJECTION (round-4 finding): the listener map is keyed by
   *   the listener FUNCTION identity, so a second subscribeState() with the
   *   SAME listener would overwrite the first subscription's record and
   *   make the first one unreleasable. A duplicate listener is rejected
   *   loudly — a plugin must use distinct listener functions (or one
   *   subscription that fans out). */
  subscribeState(listener: (state: SurfaceStateValues) => void): () => void {
    const caller = this.ctx
    if (this.stateSubscriptions.has(listener)) {
      throw new Error(
        'piTuiExtensions.subscribeState(): this listener function is already subscribed — ' +
        'use a distinct listener per subscription (the listener map is keyed by function identity)',
      )
    }
    // The initial record: bound to the live bridge when one exists, else
    // pending (re-bound by the next attachSurface).
    const record: StateSubscriptionRecord = {
      healthId: `state-listener-${++this.stateListenerSequence}`,
      healthOwner: `${caller.fiber.uid}:${caller.fiber.name}`,
      healthTracked: false,
    }
    this.stateSubscriptions.set(listener, record)
    try {
      this.bindStateListener(listener)
    } catch (error) {
      // A throwing initial delivery rolled the store subscription back; the
      // service record and any lazily-created diagnostic must not outlive it.
      this.stateSubscriptions.delete(listener)
      this.releaseStateListenerHealth(record)
      throw error
    }
    let released = false
    const teardown = (): void => {
      if (released) return
      released = true
      // Resolve the CURRENT binding at release time: attach/detach may
      // have rebound the record, so the map entry — not a closure captured
      // at subscribe time — is the source of truth. The record is DELETED
      // (caller-owned lifetime ends with the owner fiber / explicit
      // release; P1-3).
      this.unbindStateListener(listener)
      this.stateSubscriptions.delete(listener)
      this.releaseStateListenerHealth(record)
    }
    // Fiber-bound teardown (same pattern as register()): unload runs the
    // disposer, so a stale listener never survives its owner. A failed
    // effect creation (inactive caller) ROLLS BACK the subscription.
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => teardown, 'piTuiExtensions.subscribeState()')
    } catch (error) {
      teardown()
      throw error
    }
    return () => {
      teardown()
      dispose()
    }
  }

  /** Bind one listener to the current bridge (or leave it pending).
   * Idempotent: an already-bound listener keeps its binding. */
  private bindStateListener(listener: (state: SurfaceStateValues) => void): void {
    const record = this.stateSubscriptions.get(listener)
    if (record === undefined || record.bridgeUnsubscribe !== undefined) return
    const bridge = this.stateBridge
    if (bridge === undefined) return
    // The listener is the plugin callback: a throw is recorded against this
    // subscription's health record, then rethrown so the store can roll back
    // the initial subscription or isolate one subscriber in a batched loop.
    const guarded = (state: SurfaceStateValues): void => {
      try {
        listener(state)
      } catch (error) {
        if (!record.healthTracked) {
          this.ledger.trackHealth('state.subscription', record.healthId, record.healthOwner)
          record.healthTracked = true
        }
        this.ledger.recordExternalError('state.subscription', record.healthId, record.healthOwner, safeHealthMessage(error))
        throw error
      }
      if (record.healthTracked) {
        this.ledger.clearExternalError('state.subscription', record.healthId, record.healthOwner)
      }
    }
    const unsubscribe = bridge.subscribe(guarded)
    // The binding is the ONLY way the bridge subscription is released.
    // Callers (unbindStateListener / migrateStateListener / teardown)
    // detach the record's reference FIRST, so this runs at most once per
    // binding; the bridge unsubscribe itself is idempotent. No guard here
    // — a guard comparing `current.bridgeUnsubscribe !== binding` would
    // skip the unsubscribe after a caller cleared the reference, leaking
    // the live subscription (the P1-3 rebind leak).
    const binding = (): void => {
      unsubscribe()
    }
    record.bridgeUnsubscribe = binding
  }

  /** Drop the lazily-created health record of a released state listener. */
  private releaseStateListenerHealth(record: StateSubscriptionRecord): void {
    if (!record.healthTracked) return
    record.healthTracked = false
    this.ledger.untrackHealth('state.subscription', record.healthId, record.healthOwner)
  }

  /** Migrate one listener to the CURRENT bridge — used by attachSurface to
   * move a listener bound on a PREVIOUS generation's bridge to the NEW
   * bridge (attach-A/attach-B must leave B's listeners on B's bridge, P1).
   * Per-listener isolation: a throwing OLD-bridge unsubscribe must not
   * abort the migration AND must not leave the old subscription live —
   * the record's binding is dropped FIRST, the old teardown runs
   * best-effort, and the listener subscribes to the new bridge
   * regardless. A throwing NEW-bridge initial delivery is also isolated:
   * the store rolls its subscription back, the guarded listener records the
   * failure in health, and the record stays pending (the remaining
   * listeners still migrate). */
  private migrateStateListener(listener: (state: SurfaceStateValues) => void): void {
    const record = this.stateSubscriptions.get(listener)
    if (record === undefined) return
    const oldBinding = record.bridgeUnsubscribe
    record.bridgeUnsubscribe = undefined
    if (oldBinding !== undefined) {
      try {
        oldBinding()
      } catch {
        // Best effort: the old teardown failed; the record is already
        // unbound so a later release is a no-op; the listener still
        // subscribes to the new bridge below.
      }
    }
    try {
      this.bindStateListener(listener)
    } catch {
      // The guarded listener already recorded the failure in the health
      // ledger and the store rolled back its subscription. Keep this record
      // pending (unbound) and keep migrating the remaining listeners.
    }
  }

  /** Unbind one listener from the bridge WITHOUT deleting the record: the
   * record stays pending and is re-bound by the next attachSurface (P1-3).
   * When the record was already deleted (explicit release / owner unload),
   * this is a no-op. */
  private unbindStateListener(listener: (state: SurfaceStateValues) => void): void {
    const record = this.stateSubscriptions.get(listener)
    if (record === undefined) return
    const binding = record.bridgeUnsubscribe
    record.bridgeUnsubscribe = undefined
    if (binding !== undefined) {
      try {
        binding()
      } catch {
        // Best effort: the old teardown failed; the record is already
        // unbound so a later release is a no-op.
      }
    }
  }

  /** Runner-only: attach the live surface host's state bridge and capability
   * set (called once per surface generation). `surfaceId` is the attachment
   * lease (P1): a later attach replaces the lease, and a stale
   * detachSurface from an OLD generation is a no-op for the NEW one.
   * Every EXISTING subscription record re-binds to the new bridge (P1-3:
   * records survive surface recreation — detach only unbound them). */
  attachSurface(bridge: {
    subscribe(listener: (state: SurfaceStateValues) => void): () => void
  }, capabilities: ReadonlySet<PiTuiCapability>, surfaceId: string, requestRender?: (force?: boolean) => void): void {
    this.attachedSurfaceId = surfaceId
    this.stateBridge = bridge
    this.liveCapabilities = new Set(capabilities)
    // P1-1: bind the surface's render sink. Registry invalidations now
    // reach THIS surface's render path (the batcher flushes through the
    // indirect sink). A later attach replaces the sink; a stale
    // detachSurface from an OLD generation must not unbind the NEWER
    // surface's sink (the surfaceId lease below).
    this.currentRenderSink = requestRender === undefined
      ? undefined
      : { surfaceId, requestRender }
    // P1-3: re-bind every subscription record to the NEW bridge. Records
    // bound on a PREVIOUS generation's bridge MIGRATE (attach-A/attach-B
    // must leave B's listeners on B's bridge); pending records (subscribed
    // before any surface, or unbound by a detach) go live.
    for (const listener of [...this.stateSubscriptions.keys()]) {
      this.migrateStateListener(listener)
    }
  }

  /** Runner-only: detach the surface (final dispose). With no argument,
   * `detachSurface()` means the CURRENT attachment; an explicit `surfaceId`
   * is the detaching generation's lease. A STALE detach (a different id than
   * the current attachment) is a no-op, so an old generation's cleanup can
   * never tear down a newer surface's bridge (P1). */
  detachSurface(surfaceId?: string): void {
    // The unified detaching identity (P1): a no-arg detach means detach the
    // CURRENT generation — same lease as detach(currentSurfaceId), while a
    // stale-generation detach keeps its no-op for the NEWER surface.
    const detachingId = surfaceId ?? this.attachedSurfaceId

    // The generation-scoped lease (P1): a stale detach from an OLD surface
    // generation must not tear down the NEWER generation's bridge — the
    // runner's cleanup only detaches the generation it owns.
    if (detachingId !== undefined && this.attachedSurfaceId !== undefined
      && detachingId !== this.attachedSurfaceId) {
      return
    }
    this.attachedSurfaceId = undefined
    this.stateBridge = undefined
    this.liveCapabilities.clear()
    // P1-1: unbind the surface's render sink. The surfaceId lease makes a
    // stale old-generation detach a no-op (it never unbinds a NEWER
    // surface's sink).
    if (this.currentRenderSink !== undefined && this.currentRenderSink.surfaceId === detachingId) {
      this.currentRenderSink = undefined
    }
    // P1-4: unbind the overlay mount seam with the same lease — a stale
    // old-generation detach never unbinds a NEWER surface's seam, and the
    // service never mounts on a dead surface.
    if (this.overlayMount !== undefined && this.overlayMount.surfaceId === detachingId) {
      this.overlayMount = undefined
    }
    // Phase 2: unbind the ADVANCED seams with the same lease — a stale
    // old-generation detach never unbinds a newer surface's advanced
    // overlay mount or editor controls.
    if (this.advancedOverlayMount !== undefined && this.advancedOverlayMount.surfaceId === detachingId) {
      this.advancedOverlayMount = undefined
    }
    if (this.advancedEditorSeam !== undefined && this.advancedEditorSeam.surfaceId === detachingId) {
      this.advancedEditorSeam = undefined
    }
    // Phase 4: unbind the ADVANCED imperative-UI and host-state seams with
    // the same lease.
    if (this.advancedUiSeam !== undefined && this.advancedUiSeam.surfaceId === detachingId) {
      this.advancedUiSeam = undefined
    }
    if (this.advancedHostSeam !== undefined && this.advancedHostSeam.surfaceId === detachingId) {
      this.advancedHostSeam = undefined
    }
    if (this.companionPanelHost !== undefined && this.companionPanelHost.surfaceId === detachingId) {
      this.companionPanelHost = undefined
    }
    // Phase 3: unbind the UNSTABLE surface seam with the same lease.
    if (this.unstableSurfaceSeam !== undefined && this.unstableSurfaceSeam.surfaceId === detachingId) {
      this.unstableSurfaceSeam = undefined
    }
    // P1-3: unbind every live bridge subscription — the RECORDS stay
    // (caller-fiber-owned); a later attachSurface re-binds them. A
    // throwing bridge unsubscribe must not abort the loop; the record is
    // unbound FIRST so no listener stays registered on the dead bridge.
    for (const listener of [...this.stateSubscriptions.keys()]) {
      this.unbindStateListener(listener)
    }
  }

  register<T>(slot: string, spec: RegistrationSpec, contribution: T): RegistrationHandle<T> {
    if (!isSlotName(slot)) {
      throw new Error(`unknown extension slot "${slot}" (known: ${slotNames().join(', ')})`)
    }
    // P1-2 lifetime model: a registration is bound to the CALLER's fiber,
    // NEVER to the current surface attachment. A stale service handle's
    // register() is rejected by the fiber check below (INACTIVE_EFFECT);
    // a live fiber's registration survives surface dispose/recreate — the
    // ledger is the service-lifetime registry and the SurfaceHost merely
    // consumes it (a dispose stops consuming, never removes).
    // `this.ctx` is the CALLER's context (Cordis Service tracing); its fiber
    // owns this registration's lifetime. The OWNER is UID-QUALIFIED
    // (`<uid>:<name>`) like every other slot: two anonymous sibling fibers
    // are DISTINCT owners (the (slot, owner, id) uniqueness never conflates
    // two live plugins, and owner-scoped disposal stays exact). The
    // fiber-bound effect disposer performs the cleanup on unload.
    // `this.ctx.fiber.effect()` throws INACTIVE_EFFECT when the caller fiber
    // is already disposed — the registration must then be rolled back so
    // the (slot, owner, id) triple is not blocked by a ghost.
    //
    // chrome.footer.item additionally carries a SEPARATE HMR-STABLE owner
    // (`stableOwner`, the nearest named ancestor's display name): its
    // canonical config key `ext:<owner>/<id>` is PERSISTED in user layouts,
    // so the key must survive a reload (a new uid, the SAME name). The
    // lifecycle owner above keeps the uid; only the PERSISTED KEY uses the
    // stable identity (the review's P1: a name-based OWNER for all slots
    // would conflate two anonymous plugins into one owner).
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const stableOwner = slot === 'chrome.footer.item' ? caller.fiber.name : undefined
    // The chrome.footer.item canonical key is ext:<owner>/<id> — the
    // owner's `/` (an npm scoped plugin name) is percent-ENCODED in the
    // key (encodeURIComponent — injective, so a literal `~` owner can
    // never collide with an encoded slash owner), so only the ID must be
    // `/`-free (the key is used whole, never parsed). An id with control
    // characters is the same injection class
    // as a malicious layout (the configurator renders raw ids as labels
    // for unknown items — and this id gets PERSISTED into user layouts):
    // reject both at registration.
    if (slot === 'chrome.footer.item' && (spec.id.includes('/') || /[\u0000-\u001f\u007f-\u009f]/.test(spec.id))) {
      // The error message strips the id's control characters: the
      // rejection is often surfaced in host logs/diagnostics, and the raw
      // id must never smuggle ESC/OSC/C0 into them (round-3 review).
      throw new Error(`chrome.footer.item registration id must not contain "/" or control characters (owner "${owner}", id "${stripControlChars(spec.id)}")`)
    }
    if (slot === 'chrome.footer.item') {
      // The PERSISTED key namespace must stay injective among LIVE
      // registrations (the same class as the theme registry's
      // duplicate-name rejection): two plugins sharing a stable owner (two
      // anonymous fibers both resolve to 'root') with the same id would
      // produce the SAME canonical key — one user layout entry would drive
      // both items. An id is unique per STABLE owner among live
      // contributions; the same (stableOwner, id) is free again once the
      // owner unloads (HMR reload = dispose-then-register, so a reload
      // never hits this).
      for (const record of this.ledger.snapshot<never>('chrome.footer.item').records) {
        if (record.id !== spec.id) continue
        if ((record.stableOwner ?? record.owner) !== caller.fiber.name) continue
        throw new Error(`duplicate chrome.footer.item canonical key (stable owner "${caller.fiber.name}" already holds id "${spec.id}" among live contributions — ids are unique per stable owner; a reload must dispose the old registration first)`)
      }
    }
    const handle = this.ledger.register<T>(slot, spec, contribution, owner, stableOwner)
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => () => {
        handle.dispose()
      }, 'piTuiExtensions.register()')
    } catch (error) {
      handle.dispose()
      throw error
    }
    return {
      id: handle.id,
      invalidate: () => handle.invalidate(),
      replace: (next: T) => handle.replace(next),
      // Idempotent AND fiber-bound: an explicit dispose() disposes the
      // contribution immediately; the fiber disposer then no-ops.
      dispose: () => {
        handle.dispose()
        dispose()
      },
    }
  }

  slotSemantics(slot: string): string | undefined {
    if (!isSlotName(slot)) return undefined
    return slotSemantic(slot)
  }

  /**
   * Register a command contribution (M5). Fiber-bound: the calling
   * fiber's unload disposes the contribution. A name conflict returns an
   * outcome (never a silent override); a stale fiber (INACTIVE_EFFECT)
   * rolls the registration back.
   */
  registerCommand(contribution: TuiCommandContribution): TuiCommandHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const outcome = this.commands.register(contribution, owner)
    if (outcome.kind === 'conflict') {
      const detail = outcome.nearSynonym === undefined
        ? `owner "${outcome.existingOwner}" already holds it`
        : `a near-synonym of "${contribution.name}" (${outcome.nearSynonym}, owned by "${outcome.existingOwner}") — the AGENTS near-synonym rule forbids the ambiguity`
      throw new Error(`command contribution "${contribution.name}" conflicts: ${detail} — resolve the conflict before registering`)
    }
    this.trackRegistryHealth('command', contribution.id, owner)
    // The health record is keyed (slot, owner, id) — it cannot tell two
    // registrations of the same id apart, so every cleanup asks the bridge
    // whether THIS handle is still the live registration before untracking:
    // a stale cleanup (a repeated explicit dispose, or a late fiber effect
    // after an HMR re-registration) must never drop a newer generation's
    // record.
    const disposeOwn = (): void => {
      const current = this.commands.isCurrent(outcome.handle)
      outcome.handle.dispose()
      if (current) this.untrackRegistryHealth('command', contribution.id, owner)
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => disposeOwn, 'piTuiExtensions.registerCommand()')
    } catch (error) {
      disposeOwn()
      throw error
    }
    return {
      id: outcome.handle.id,
      dispose: () => {
        disposeOwn()
        dispose()
      },
    }
  }

  /**
   * Register a theme (M5). Fiber-bound; owner unload removes the theme
   * (a selected plugin theme falls back to the built-in palette).
   */
  registerTheme(contribution: TuiThemeContribution): TuiThemeHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    // The plugin's STABLE owner name (the nearest named ancestor's display
    // name — 'root' for anonymous plugins): the source-qualified
    // SELECTABLE value `plugin:<stableOwner>/<id>` is what the runner
    // persists, so it must survive HMR — a reloaded plugin gets a NEW
    // fiber (new uid) but the SAME name, and the persisted theme identity
    // recovers (the review's P2: the old bare-name value named both the
    // plugin AND any custom file of the same name, so the meaning of a
    // persisted value depended on which source existed).
    const stableOwner = caller.fiber.name
    const selectableValue = ThemeRegistry.selectableValue(stableOwner, contribution.id)
    const handle = this.themes.register(contribution, owner, stableOwner)
    this.trackRegistryHealth('theme', contribution.id, owner)
    // ONE release per registration (the same one-shot cleanup contract as
    // registerSetting): the explicit handle release, the fiber effect
    // cleanup and the failed-effect rollback all share this function, so a
    // repeated or LATE release of an OLD handle can never remove a
    // same-id replacement's registry record, its health entry or fire an
    // extra unload notification.
    //
    // ORDER: `released` is committed FIRST (a registry dispose may notify
    // listeners synchronously), then the health record is dropped BEFORE
    // the registry record — the registry's disposal callbacks may
    // synchronously re-register the same id, and that replacement's health
    // must be tracked AFTER the old untrack (never deleted by it).
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      this.untrackRegistryHealth('theme', contribution.id, owner)
      handle.dispose()
      // The selected-theme fallback contract: when the unloaded theme is
      // the one currently applied, the HOST must restore the builtin
      // palette — the service does not know the selection, so the
      // runner's hook (setThemeUnloadedHook) is asked with the
      // SOURCE-QUALIFIED selectable value (the same identity the runner
      // records when it applies the palette) (the review's P2: the old
      // code only removed the record and repainted, leaving the dead
      // plugin's palette on screen until the user switched). The hook
      // rides the ONE cleanup: a repeated old release notifies nobody.
      this.themeUnloadedHook?.({ selectableValue, name: contribution.name })
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerTheme()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /** The runner's theme-unload notification target (see the setter). */
  private themeUnloadedHook:
    | ((unloaded: { selectableValue: string; name: string }) => void)
    | undefined
  /** The theme-unload hook LEASE (the review's P2): `{hook, token}` of the
   * CURRENT generation. OBJECT-VALUED deliberately — the Cordis Service
   * proxy wraps FUNCTION-valued property reads with a fresh wrapper per
   * access, so identity comparisons against a function field can never
   * work through the proxy; a plain object field is read as-is, so the
   * token comparison is reliable. A stale release (an old runner
   * generation's cleanup) carries a different token and is a no-op. */
  private themeHookLease:
    | { readonly hook: (unloaded: { selectableValue: string; name: string }) => void; readonly token: number }
    | undefined

  /**
   * Runner-only seam: notified with the SOURCE-QUALIFIED selectable value
   * (and display name) of every theme that unloads (fiber unload or
   * explicit dispose). The runner restores the builtin fallback when the
   * unloaded theme is the live selection.
   *
   * GENERATION LEASE (the review's P2): the returned disposer is the only
   * way to clear the hook, and it clears only while THIS call's token is
   * still the CURRENT registration — an old runner generation's cleanup
   * can never clear a NEWER generation's hook. Without the lease, an HMR
   * unload left the old generation's callback (capturing the disposed
   * app) installed until the next runner installed its own — and if a
   * theme fiber unloaded in the window, the callback would reach into the
   * disposed app (the same stale-detach class every other surface seam
   * guards against).
   *
   * LEASE IDENTITY: the Cordis Service proxy wraps function-valued
   * PROPERTY reads (a fresh wrapper per access), so no identity
   * comparison against `this.themeUnloadedHook` can ever work through the
   * proxy. The lease token is therefore a PRIVATE closure marker held in
   * a module-level WeakMap keyed by the service instance (stable object
   * identity): the CURRENT token is the one the CURRENT hook call set,
   * and a stale release (a different token) is a no-op — it can never
   * clear a newer generation's hook.
   */
  setThemeUnloadedHook(
    hook: (unloaded: { selectableValue: string; name: string }) => void,
  ): () => void {
    const current = this.themeHookLease
    const token = current === undefined ? 1 : current.token + 1
    this.themeUnloadedHook = hook
    this.themeHookLease = { hook, token }
    let released = false
    return () => {
      // Only the CURRENT token's disposer clears the callback: a stale
      // old-generation release is a no-op for a NEWER generation's hook.
      const live = this.themeHookLease
      if (released || live === undefined || live.token !== token || live.hook !== hook) return
      released = true
      this.themeUnloadedHook = undefined
      this.themeHookLease = undefined
    }
  }

  /**
   * Register an autocomplete provider (M5). Fiber-bound; owner unload
   * removes the provider from the suggestion chain.
   */
  registerAutocomplete(contribution: AutocompleteProviderContribution): AutocompleteHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.autocomplete.register(contribution, owner)
    this.trackRegistryHealth('autocomplete', contribution.id, owner)
    // ONE release per registration (see registerTheme for the ordering
    // derivation: `released` first, then the health untrack BEFORE the
    // registry record's disposal).
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      this.untrackRegistryHealth('autocomplete', contribution.id, owner)
      handle.dispose()
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerAutocomplete()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /**
   * Register a settings row (M5). Fiber-bound; owner unload removes the
   * row from the /settings panel.
   */
  registerSetting(contribution: TuiSettingContribution): TuiSettingHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.settings.register(contribution, owner)
    this.trackRegistryHealth('setting', contribution.id, owner)
    // ONE release per registration. The explicit handle release and the fiber
    // effect cleanup share this function, so a repeated old-handle release
    // cannot run the (slot, owner, id)-keyed health untrack a SECOND time: a
    // same-fiber, same-id re-registration owns a NEW record and a NEW health
    // entry, and the old record's release must never remove it.
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      handle.dispose()
      this.untrackRegistryHealth('setting', contribution.id, owner)
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerSetting()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      setValue: (value: string) => handle.setValue(value),
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /**
   * Register a keybinding (M5): normalized key → public semantic action.
   * Fiber-bound; owner unload removes the binding. The registry rejects
   * loudly: non-public actions, reserved host keys, text-producing keys, editor-owned keys and
   * legacy C0 collisions. The records feed the live InputRouter lookups
   * and the runner's effective-keymap plugin rules (M6).
   */
  registerKeybinding(contribution: TuiKeybindingContribution): TuiKeybindingHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.keybindings.register(contribution, owner)
    this.trackRegistryHealth('keybinding', contribution.id, owner)
    // ONE release per registration. The ORDER is load-bearing here:
    // KeybindingRegistry.dispose() synchronously notifies its listeners, and
    // a listener may re-register the same id inside that notification — so
    // the health untrack MUST run before the registry disposal, and
    // `released` MUST be committed before either (a repeated old release is
    // then a no-op for the replacement).
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      this.untrackRegistryHealth('keybinding', contribution.id, owner)
      handle.dispose()
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerKeybinding()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /**
   * Register a message renderer (M7). Fiber-bound; owner unload removes
   * it and bumps the registry revision (the host's message cache
   * rebuilds the affected components — plan §12.1).
   */
  registerMessageRenderer(contribution: TuiMessageRendererContribution): TuiRendererHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.renderers.registerMessageRenderer(contribution, owner)
    // P1-08: the renderer registry is NOT the ledger — track its health
    // slot explicitly so the Plugin Manager diagnostics can observe failed/recovered states.
    this.trackRegistryHealth('transcript.message.renderer', contribution.id, owner)
    // ONE release per registration (see registerTheme for the ordering
    // derivation).
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      this.untrackRegistryHealth('transcript.message.renderer', contribution.id, owner)
      handle.dispose()
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerMessageRenderer()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /**
   * Register a tool renderer (M7). Fiber-bound; owner unload removes it
   * and bumps the registry revision.
   */
  registerToolRenderer(contribution: TuiToolRendererContribution): TuiRendererHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.renderers.registerToolRenderer(contribution, owner)
    // P1-08: track the renderer's health slot (see registerMessageRenderer).
    this.trackRegistryHealth('transcript.tool.renderer', contribution.id, owner)
    // ONE release per registration (see registerMessageRenderer).
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      this.untrackRegistryHealth('transcript.tool.renderer', contribution.id, owner)
      handle.dispose()
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerToolRenderer()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /** Runner-only: wire the host's overlay mount seam (M8). The seam is
   * SURFACE-scoped (P1-4): it binds to the CURRENT attachment's surfaceId
   * — a later attach replaces it, and a stale old-generation detach never
   * unbinds a newer surface's seam (the detachSurface lease). */
  setOverlayMount(surfaceId: string, mount: (view: ExtensionView, options?: TuiOverlayOptions) => TuiOverlayHandle): void {
    this.overlayMount = { surfaceId, mount }
  }

  /**
   * Open a managed overlay through the host seam (M8). The returned lease
   * is CALLER-FIBER-OWNED (P1-4): its physical mount is surface-owned, but
   * its LIFETIME is bound to the calling fiber — the fiber's unload/HMR/
   * disable closes the overlay automatically (never left hanging on the
   * TUI until the surface dies). A lease without a mounted host surface is
   * inert (close is a no-op) — the surface may not exist yet
   * (registration-before-surface).
   *
   * Three paths close the lease, all idempotent and never double-closing
   * or touching a dead surface:
   * - explicit `close()`;
   * - the caller fiber's unload (the fiber-bound effect disposer);
   * - the surface's own dispose (the host closes every still-owned lease).
   */
  showOverlay(view: ExtensionView, options?: TuiOverlayOptions): TuiOverlayHandle {
    const caller = this.ctx
    const seam = this.overlayMount
    if (seam === undefined) return inertOverlayLease()
    const mounted = seam.mount(view, options)
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      try {
        mounted.close()
      } catch {
        // The host's lease close is idempotent; a throwing close must
        // never escape into the fiber disposer or the public close path.
      }
    }
    let effectDispose: () => void
    try {
      // The fiber-bound disposer closes the overlay on unload (HMR,
      // disable). A failed effect creation (inactive caller — a stale
      // service handle) rolls the mount back.
      effectDispose = caller.fiber.effect(() => close, 'piTuiExtensions.showOverlay()')
    } catch (error) {
      close()
      throw error
    }
    return {
      close: () => {
        close()
        effectDispose()
      },
      hide: () => {
        if (closed) return
        try {
          mounted.hide()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
      show: () => {
        if (closed) return
        try {
          mounted.show()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
    }
  }

  /** Register an editor contribution (M9). Fiber-bound; owner unload
   * removes it (the host restores the next winner / the host default,
   * preserving the draft). */
  registerEditor(contribution: EditorContribution): EditorHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.editors.register(contribution, owner)
    this.trackRegistryHealth('editor', contribution.id, owner)
    // ONE release per registration (see registerTheme for the ordering
    // derivation). The editor registry's handle already carries a
    // record-identity guard; this cleanup additionally guarantees the
    // (slot, owner, id)-keyed health untrack runs at most once.
    let released = false
    const cleanup = (): void => {
      if (released) return
      released = true
      this.untrackRegistryHealth('editor', contribution.id, owner)
      handle.dispose()
    }
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => cleanup, 'piTuiExtensions.registerEditor()')
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        cleanup()
        dispose()
      },
    }
  }

  /** The ledger behind the service (SurfaceHost access in M2). */
  _ledger(): ExtensionLedger {
    return this.ledger
  }

  /**
   * INTERNAL read-only projection (P1-A1.4): owner → owning Loader entry id.
   * The Plugin Manager surface uses it to associate a live TUI extension
   * contribution with the official PluginManager entry that loaded it,
   * exactly and without name guessing. It is NOT a second inventory, NOT an
   * authority, and NEVER part of the public Extension API.
   */
  _ownerEntryIds(): ReadonlyMap<string, string> {
    return this.ownerEntryIds
  }

  /**
   * Record the owning Loader entry id of one contribution owner. The Loader
   * stamps `fiber.entry = fiber.parent[Entry.key]` at import time, so a
   * plugin loaded from a composition row carries the exact id the official
   * plugin inventory reports as `entryId`. A fiber with no Loader entry
   * (a programmatically created context) records nothing and falls back.
   */
  private recordOwnerEntry(owner: string, fiber: { readonly entry?: { readonly id?: unknown } }): void {
    const id = fiber.entry?.id
    if (typeof id === 'string' && id !== '') this.ownerEntryIds.set(owner, id)
  }

  // ── Phase 2: the ADVANCED seam (consumed by `extensions/advanced`) ──────

  /**
   * Register a normalized input capture (plan §5). Caller-fiber-owned:
   * owner unload removes the capture. A duplicate id or a second live
   * exclusive capture is an explicit error (the registry's rules — never
   * a load-order winner). A stale service handle's call is rejected by
   * the fiber check (INACTIVE_EFFECT) and rolled back.
   */
  _advancedCaptureInput(spec: AdvancedInputCaptureSpec): AdvancedInputCaptureHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.advancedInputs.register(spec, owner)
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => () => {
        handle.dispose()
      }, 'piTuiExtensions.advanced.input.capture()')
    } catch (error) {
      handle.dispose()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        handle.dispose()
        dispose()
      },
    }
  }

  /**
   * Open an interactive managed overlay (plan §8). The returned lease is
   * CALLER-FIBER-OWNED: its physical mount is surface-owned, but its
   * LIFETIME is bound to the calling fiber — the fiber's unload/HMR/
   * disable closes the overlay automatically. A lease without a mounted
   * host surface is inert (registration-before-surface). Three paths
   * close the lease, all idempotent: explicit close(), the caller fiber's
   * unload, and the surface's own dispose.
   */
  _advancedShowInteractiveOverlay(
    component: AdvancedInteractiveComponent,
    options?: import('./public-types.ts').TuiOverlayOptions,
  ): AdvancedOverlayLease {
    const caller = this.ctx
    const seam = this.advancedOverlayMount
    if (seam === undefined) return inertAdvancedOverlayLease()
    const mounted = seam.mount(component, options)
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      try {
        mounted.close()
      } catch {
        // The host's lease close is idempotent; a throwing close must
        // never escape into the fiber disposer or the public close path.
      }
    }
    let effectDispose: () => void
    try {
      effectDispose = caller.fiber.effect(() => close, 'piTuiExtensions.advanced.ui.showInteractiveOverlay()')
    } catch (error) {
      close()
      throw error
    }
    return {
      id: mounted.id,
      get active() {
        return !closed && mounted.active
      },
      get focused() {
        return !closed && mounted.focused
      },
      focus: () => {
        if (closed) return
        try {
          mounted.focus()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
      blur: () => {
        if (closed) return
        try {
          mounted.blur()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
      invalidate: () => {
        if (closed) return
        try {
          mounted.invalidate()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
      close: () => {
        close()
        effectDispose()
      },
      hide: () => {
        if (closed) return
        try {
          mounted.hide()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
      show: () => {
        if (closed) return
        try {
          mounted.show()
        } catch {
          // Best effort: a dead surface's lease is inert.
        }
      },
    }
  }

  /** The CURRENT surface's advanced editor controls (plan §9), or an
   * inert object when no surface is attached / the seam is detached. The
   * controls follow the live attachment: a stale old-generation detach
   * never unbinds a newer surface's seam (the surfaceId lease). */
  _advancedEditorControls(): AdvancedEditorControls {
    return this.advancedEditorSeam?.controls ?? inertAdvancedEditorControls()
  }

  /** Consult the advanced captures for one raw input chunk. The Host's
   * input path calls this AFTER its own capturing flows (questions,
   * approvals, overlays) and reserved lifecycle keys, and BEFORE the
   * editor and the Stable keybindings (plan §5/§11 — the Phase-2
   * contract: advanced plugins preempt ordinary editor/panel input, never
   * Host questions/approvals/overlays or fatal-recovery shortcuts). */
  _advancedInputRoute(data: string): 'consumed' | 'passed' {
    return this.advancedInputs.route(data, normalizeInputEvent)
  }

  /** Runner-only: wire the ADVANCED interactive-overlay mount seam
   * (Phase 2). SURFACE-scoped like the stable overlay seam: bound to the
   * CURRENT attachment's surfaceId — a later attach replaces it, and a
   * stale old-generation detach never unbinds a newer surface's seam. */
  setAdvancedOverlayMount(
    surfaceId: string,
    mount: (component: AdvancedInteractiveComponent, options?: import('./public-types.ts').TuiOverlayOptions) => AdvancedOverlayLease,
  ): void {
    this.advancedOverlayMount = { surfaceId, mount }
  }

  /** Runner-only: wire the ADVANCED editor-control seam (Phase 2).
   * SURFACE-scoped like the overlay seam. */
  setAdvancedEditorSeam(surfaceId: string, controls: AdvancedEditorControls): void {
    this.advancedEditorSeam = { surfaceId, controls }
  }

  // ── Phase 4: the ADVANCED imperative UI + host-state seams ───────────────

  /**
   * Imperative selection (plan §4A). Caller-fiber-owned: owner unload
   * aborts the prompt (the promise resolves undefined). The caller's own
   * signal (if any) is combined with the fiber signal. Without a mounted
   * surface the prompt resolves undefined immediately.
   */
  _advancedUiSelect(options: AdvancedSelectOptions): Promise<string | undefined> {
    const seam = this.advancedUiSeam
    if (seam === undefined) return Promise.resolve(undefined)
    const caller = this.ctx
    const controller = new AbortController()
    let effectDispose: () => void
    try {
      effectDispose = caller.fiber.effect(() => () => controller.abort(), 'piTuiExtensions.advanced.ui.select()')
    } catch (error) {
      controller.abort()
      throw error
    }
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal])
    return seam.select({ ...options, signal }).finally(() => effectDispose())
  }

  /** Imperative confirmation (plan §4A). Same ownership as select;
   * cancel/abort resolves false. */
  _advancedUiConfirm(options: AdvancedConfirmOptions): Promise<boolean> {
    const seam = this.advancedUiSeam
    if (seam === undefined) return Promise.resolve(false)
    const caller = this.ctx
    const controller = new AbortController()
    let effectDispose: () => void
    try {
      effectDispose = caller.fiber.effect(() => () => controller.abort(), 'piTuiExtensions.advanced.ui.confirm()')
    } catch (error) {
      controller.abort()
      throw error
    }
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal])
    return seam.confirm({ ...options, signal }).finally(() => effectDispose())
  }

  /** Imperative free-text input (plan §4A). Same ownership as select;
   * cancel/abort resolves undefined. */
  _advancedUiInput(options: AdvancedInputOptions): Promise<string | undefined> {
    const seam = this.advancedUiSeam
    if (seam === undefined) return Promise.resolve(undefined)
    const caller = this.ctx
    const controller = new AbortController()
    let effectDispose: () => void
    try {
      effectDispose = caller.fiber.effect(() => () => controller.abort(), 'piTuiExtensions.advanced.ui.input()')
    } catch (error) {
      controller.abort()
      throw error
    }
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal])
    return seam.input({ ...options, signal }).finally(() => effectDispose())
  }

  /** Imperative notification (plan §4A). Bounded, no raw ANSI, surface-
   * detach safe. */
  _advancedUiNotify(message: string, options?: AdvancedNotifyOptions): void {
    const seam = this.advancedUiSeam
    if (seam === undefined) return
    try {
      seam.notify(message, options)
    } catch {
      // Best effort: a dead surface's notify is inert.
    }
  }

  /**
   * Custom interactive UI (plan §4B). The factory receives ONLY the public
   * host facade; the promise resolves with the result reported through
   * done(), or undefined on close/cancel. Caller-fiber-owned: owner
   * unload aborts the prompt (the promise settles undefined and the
   * surface closes) — the fiber signal rides into the seam.
   */
  _advancedUiCustom(
    factory: (host: AdvancedCustomHost) => AdvancedInteractiveComponent,
    options?: import('./public-types.ts').TuiOverlayOptions,
  ): Promise<unknown> {
    const seam = this.advancedUiSeam
    if (seam === undefined) return Promise.resolve(undefined)
    const caller = this.ctx
    const controller = new AbortController()
    let effectDispose: () => void
    try {
      effectDispose = caller.fiber.effect(() => () => controller.abort(), 'piTuiExtensions.advanced.ui.custom()')
    } catch (error) {
      controller.abort()
      throw error
    }
    return seam.custom(factory, options, controller.signal).finally(() => effectDispose())
  }

  /** The Phase-4 host-state facade (plan §4D), or an inert object when no
   * surface is attached / the seam is detached. */
  _advancedHostState(): AdvancedHostState {
    return this.advancedHostSeam?.state ?? inertAdvancedHostState()
  }

  /** Runner-only: wire the ADVANCED imperative UI seam (Phase 4).
   * SURFACE-scoped like the other seams. */
  setAdvancedUiSeam(
    surfaceId: string,
    ui: {
      select(options: AdvancedSelectOptions): Promise<string | undefined>
      confirm(options: AdvancedConfirmOptions): Promise<boolean>
      input(options: AdvancedInputOptions): Promise<string | undefined>
      notify(message: string, options?: AdvancedNotifyOptions): void
      custom(factory: (host: AdvancedCustomHost) => AdvancedInteractiveComponent, options?: import('./public-types.ts').TuiOverlayOptions, signal?: AbortSignal): Promise<unknown>
    },
  ): void {
    this.advancedUiSeam = { surfaceId, ...ui }
  }

  /** Runner-only: wire the ADVANCED host-state seam (Phase 4).
   * SURFACE-scoped like the other seams. */
  setAdvancedHostSeam(surfaceId: string, state: AdvancedHostState): void {
    this.advancedHostSeam = { surfaceId, state }
  }

  /** Runner-only: wire the Advanced companion panel host seam.
   * SURFACE-scoped like the other Advanced seams. */
  setCompanionPanelHost(surfaceId: string, seam: CompanionPanelHostSeam): void {
    this.companionPanelHost = { surfaceId, seam }
  }

  /** Register an Advanced companion panel (caller-fiber-owned). */
  _advancedRegisterCompanionPanel(spec: AdvancedCompanionPanelContribution): AdvancedCompanionPanelHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    const stableOwner = caller.fiber.name
    this.recordOwnerEntry(owner, caller.fiber)
    const record = this.companionPanels.register({
      id: spec.id,
      label: spec.label,
      description: spec.description,
      slotClass: spec.slotClass,
      order: spec.order,
      create: spec.create,
      owner,
      stableOwner,
    })
    const panelId = record.descriptor.panelId
    this.trackRegistryHealth('advanced.companion.panel', panelId, owner)
    let cleanedUp = false
    const cleanup = (reason: 'plugin-unloaded' | 'disposed'): void => {
      if (cleanedUp) return
      cleanedUp = true
      this.untrackRegistryHealth('advanced.companion.panel', panelId, owner)
      this.companionPanels.unregister(panelId, record.registrationGeneration)
      this.companionPanelHost?.seam.closePanel(panelId, record.registrationGeneration, reason)
    }
    let effectDispose: (() => void) | undefined
    try {
      effectDispose = caller.fiber.effect(
        () => () => cleanup('plugin-unloaded'),
        'piTuiExtensions.advanced.companion.registerPanel()',
      )
    } catch (error) {
      cleanup('disposed')
      throw error
    }
    return {
      id: record.id,
      panelId,
      dispose: () => {
        cleanup('disposed')
        effectDispose?.()
      },
    }
  }

  /** Open a companion panel owned by the calling plugin's stable namespace. */
  _advancedOpenCompanionPanel(
    id: string,
    options?: AdvancedOpenCompanionPanelOptions,
  ): Promise<AdvancedCompanionPanelOpenResult> {
    const stableOwner = this.ctx.fiber.name
    if (stableOwner.trim().length === 0 || id.trim().length === 0) {
      return Promise.resolve({ kind: 'failed', reason: 'not-registered' })
    }
    const panelId = `ext:${encodeURIComponent(stableOwner)}/${encodeURIComponent(id)}`
    const record = this.companionPanels.getRecord(panelId)
    if (record === undefined) {
      return Promise.resolve({ kind: 'failed', reason: 'not-registered' })
    }
    const host = this.companionPanelHost
    if (host === undefined) {
      return Promise.resolve({ kind: 'failed', reason: 'surface-unavailable' })
    }
    return host.seam.openPanel({
      record,
      options,
      healthRef: { slot: 'advanced.companion.panel', id: panelId, owner: record.owner },
    })
  }

  // ── Phase 3: the UNSTABLE seam (consumed by `extensions/unstable`) ──────

  /**
   * Register a raw input capture (plan §5). Caller-fiber-owned: owner
   * unload removes the capture. A duplicate id or a second live exclusive
   * capture is an explicit error (the registry's rules — never a
   * load-order winner). A stale service handle's call is rejected by the
   * fiber check (INACTIVE_EFFECT) and rolled back.
   */
  _unstableCaptureRaw(spec: UnstableRawInputSpec): UnstableRawInputHandle {
    const caller = this.ctx
    const owner = `${caller.fiber.uid}:${caller.fiber.name}`
    this.recordOwnerEntry(owner, caller.fiber)
    const handle = this.unstableInputs.register(spec, owner)
    let dispose: () => void
    try {
      dispose = caller.fiber.effect(() => () => {
        handle.dispose()
      }, 'piTuiExtensions.unstable.input.captureRaw()')
    } catch (error) {
      handle.dispose()
      throw error
    }
    return {
      id: handle.id,
      dispose: () => {
        handle.dispose()
        dispose()
      },
    }
  }

  /** The CURRENT surface's low-level handle (plan §10), or an inert
   * handle when no surface is attached / the seam is detached. The
   * handle follows the live attachment (the surfaceId lease). Mounts
   * created through it are caller-fiber-owned AND tracked for the
   * emergency fail-safe. */
  _unstableSurfaceHandle(): UnstableSurfaceHandle {
    const seam = this.unstableSurfaceSeam
    if (seam === undefined) return inertUnstableSurfaceHandle()
    const caller = this.ctx
    const service = this
    return {
      surfaceId: seam.handle.surfaceId,
      generation: seam.handle.generation,
      get width() {
        return seam.handle.width
      },
      get height() {
        return seam.handle.height
      },
      requestRender: () => {
        try {
          seam.handle.requestRender()
        } catch {
          // Best effort: a dead surface's handle is inert.
        }
      },
      mountComponent: (component, options) => {
        const mounted = seam.handle.mountComponent(component, options)
        let closed = false
        const close = (): void => {
          if (closed) return
          closed = true
          service.unstableMounts.delete(close)
          try {
            mounted.close()
          } catch {
            // The host's lease close is idempotent; a throwing close must
            // never escape into the fiber disposer or the public close
            // path.
          }
        }
        let effectDispose: () => void
        try {
          effectDispose = caller.fiber.effect(() => close, 'piTuiExtensions.unstable.surface.mountComponent()')
        } catch (error) {
          close()
          throw error
        }
        service.unstableMounts.add(close)
        return {
          id: mounted.id,
          get active() {
            return !closed && mounted.active
          },
          get focused() {
            return !closed && mounted.focused
          },
          focus: () => {
            if (closed) return
            try {
              mounted.focus()
            } catch {
              // Best effort: a dead surface's lease is inert.
            }
          },
          blur: () => {
            if (closed) return
            try {
              mounted.blur()
            } catch {
              // Best effort: a dead surface's lease is inert.
            }
          },
          invalidate: () => {
            if (closed) return
            try {
              mounted.invalidate()
            } catch {
              // Best effort: a dead surface's lease is inert.
            }
          },
          close: () => {
            close()
            effectDispose()
          },
          hide: () => {
            if (closed) return
            try {
              mounted.hide()
            } catch {
              // Best effort: a dead surface's lease is inert.
            }
          },
          show: () => {
            if (closed) return
            try {
              mounted.show()
            } catch {
              // Best effort: a dead surface's lease is inert.
            }
          },
        }
      },
    }
  }

  /** Consult the raw captures for one normalized input sequence. The
   * Host's input path calls this BEFORE Host semantic routing (plan §4) —
   * after the terminal pipeline has reassembled and normalized the input
   * (see UnstableRawInputEvent), a capture can see, consume or rewrite
   * any sequence that would otherwise reach the Host router. The
   * returned outcome is applied exactly once (a rewrite goes straight to
   * the Host decoder). */
  _unstableInputRoute(data: string, surfaceId: string): import('./internal/unstable-input.ts').UnstableRawRouteResult {
    return this.unstableInputs.route({ data, surfaceId })
  }

  /** Whether any raw capture is live (the app arms the emergency
   * fail-safe only while captures exist). */
  _unstableInputsLive(): boolean {
    return this.unstableInputs.hasAny()
  }

  /** The raw capture registry revision (the app's fail-safe tracker
   * stamps each Esc press with it — presses from a previous capture
   * session never count toward a new session's triple-Esc). */
  _unstableInputsRevision(): number {
    return this.unstableInputs.revisionOf()
  }

  /**
   * The Host emergency fail-safe (plan §7): release every unstable raw
   * capture and close every unstable mount, restoring Host input. This is
   * Host recovery — it is NOT part of the Unstable plugin API and cannot
   * be rewritten or consumed by a capture (the Host detects the fail-safe
   * pattern before consulting the captures). Idempotent.
   */
  _unstableEmergencyRelease(): void {
    this.unstableInputs.disposeAll()
    for (const close of [...this.unstableMounts]) close()
    this.unstableMounts.clear()
  }

  /** Runner-only: wire the UNSTABLE low-level surface seam (Phase 3).
   * SURFACE-scoped like the other seams. */
  setUnstableSurfaceSeam(surfaceId: string, handle: UnstableSurfaceHandle): void {
    this.unstableSurfaceSeam = { surfaceId, handle }
  }

  /**
   * Runner-only callback health bridges. The protocol is a CAPTURED REF:
   * the runner captures the identity ({slot, id, owner}) at INVOCATION
   * START via {@link _recordRegistryHealthRef} and reports the settlement
   * against that ref — NEVER against the live registry (an HMR reload may
   * have replaced the same id with a NEW owner by settle time, and a
   * stale error/success would land on the reloaded plugin; the review's
   * P2 generation fence). A ref whose owner has since unloaded is a
   * natural no-op: the owner-scoped health record was untracked on
   * dispose, so the report finds nothing — stale settlements can never
   * mint records nor clear the NEW owner's real failures.
   */
  _recordRegistryHealthRef(slot: string, id: string): { slot: string; id: string; owner: string } | undefined {
    const identity = this.registryIdentity(slot, id)
    if (identity === undefined) return undefined
    return { slot, id: identity.id, owner: identity.owner }
  }

  _recordRegistryError(ref: { slot: string; id: string; owner: string }, error: unknown): void {
    this.recordRegistryError(ref.slot, ref.id, ref.owner, error)
  }

  _clearRegistryError(ref: { slot: string; id: string; owner: string }): void {
    this.clearRegistryError(ref.slot, ref.id, ref.owner)
  }

  /** The identity ({id, owner}) of one external-registry contribution.
   * Non-theme slots resolve by the contribution ID; the THEME slot
   * resolves by the SOURCE-QUALIFIED SELECTABLE VALUE ONLY (`plugin:…` —
   * the unified theme protocol; a mixed name/id lookup is inherently
   * ambiguous because one theme's name may equal another's id, and a bare
   * name also collides with a custom FILE of the same name — the review's
   * P2). The resolved id is the contribution id health records key by. */
  private registryIdentity(slot: string, idOrSelectable: string): { id: string; owner: string } | undefined {
    switch (slot) {
      case 'command': {
        const owner = this.commands.ownerOf(idOrSelectable)
        return owner === undefined ? undefined : { id: idOrSelectable, owner }
      }
      case 'theme': {
        const identity = this.themes.identityOfSelectable(idOrSelectable)
        return identity === undefined ? undefined : { id: identity.id, owner: identity.owner }
      }
      case 'autocomplete': {
        const owner = this.autocomplete.ownerOf(idOrSelectable)
        return owner === undefined ? undefined : { id: idOrSelectable, owner }
      }
      case 'setting': {
        const owner = this.settings.ownerOf(idOrSelectable)
        return owner === undefined ? undefined : { id: idOrSelectable, owner }
      }
      case 'keybinding': {
        const owner = this.keybindings.ownerOf(idOrSelectable)
        return owner === undefined ? undefined : { id: idOrSelectable, owner }
      }
      case 'editor': {
        const owner = this.editors.ownerOf(idOrSelectable)
        return owner === undefined ? undefined : { id: idOrSelectable, owner }
      }
      case 'advanced.companion.panel': {
        const owner = this.companionPanels.ownerOf(idOrSelectable)
        return owner === undefined ? undefined : { id: idOrSelectable, owner }
      }
      default: return undefined
    }
  }

  /** Test hook: the number of live subscription RECORDS (F1/F5 — an owner
   * unload or explicit release must leave this at 0; a surface detach
   * keeps the records pending, so this counts pending records too —
   * P1-3). */
  _listenerUnsubscribersSize(): number {
    return this.stateSubscriptions.size
  }
}
