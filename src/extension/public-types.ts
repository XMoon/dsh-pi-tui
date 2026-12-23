/**
 * Public extension contracts for the dsh-pi-tui extension platform.
 *
 * These types are the ONLY surface a third-party plugin may import (through
 * `@xmoon76/dsh-pi-tui/extensions`). Everything here must stay free of
 * private pi-tui types, `TuiApp`, terminal types, and repository paths — the
 * packed `.d.mts` leak gate enforces that.
 *
 * M1–M4 scope: registry primitives, the chrome slots, the immutable
 * surface/session/activity snapshots, and the structured component kit
 * (`ExtensionView`). Contributions are plain data (rendered by the host);
 * plugins never touch components, terminals, or the TuiApp.
 * @module @xmoon76/dsh-pi-tui/extensions
 */


/** The semantic color palette shape a theme contribution may supply. The
 * host maps it onto its own palette at apply time; a plugin supplies hex
 * colours only (never ANSI, never terminal escapes). */
export interface TuiColorPalette {
  primary: string
  accent: string
  text: string
  textStrong: string
  textDim: string
  textMuted: string
  border: string
  borderFocus: string
  success: string
  warning: string
  error: string
  diffAdded: string
  diffRemoved: string
  diffAddedStrong: string
  diffRemovedStrong: string
  diffGutter: string
  diffMeta: string
  roleUser: string
  /** Optional user-bubble background (dsh-web `--dsw-specific-bubble`
   * parity); absent = no bubble block. */
  roleUserBg?: string
  shellMode: string
}

/** One autocomplete suggestion item (structural — the host maps it onto
 * its editor's item shape). */
export interface TuiAutocompleteItem {
  value: string
  label: string
  description?: string
}

/** One suggestion batch from a plugin provider. */
export interface TuiAutocompleteSuggestions {
  items: readonly TuiAutocompleteItem[]
  prefix: string
}

/** The editor's suggestion query a plugin provider answers. */
export interface TuiAutocompleteQuery {
  lines: readonly string[]
  cursorLine: number
  cursorCol: number
  signal: AbortSignal
  force?: boolean
}

/**
 * A plugin autocomplete provider (structural — NEVER the fork's interface,
 * so the public declarations stay free of private pi-tui types).
 */
export interface TuiAutocompleteProvider {
  getSuggestions(query: TuiAutocompleteQuery): Promise<TuiAutocompleteSuggestions | null>
}

/**
 * API version of the extension surface (bumped only on breaking changes).
 * `2` is the client-command contribution contract: `execution` and the
 * never-wired `argumentProvider` are REMOVED, `handler` is required, and a
 * stale plugin still declaring the removed ownership shape is rejected at
 * registration. `1` was the M0–M3 foundation. A plugin branching on
 * `api().apiVersion` can tell the two schemas apart — the host never reports
 * a version it does not implement.
 */
export const API_VERSION = 2 as const

/** Capability identifiers, feature-detected via {@link PiTuiApiInfo}. */
export type PiTuiCapability =
  | 'slot.chrome.header.badge'
  | 'slot.input.dock.item'
  | 'slot.chrome.footer.status'
  | 'slot.chrome.footer.item'
  | 'slot.input.widget'
  | 'surface.snapshot'
  // Phase 2: the ADVANCED tier's capabilities (plan §13 — the shared
  // capability model carries the tier prefix; feature-detect, never parse
  // the host version). Advertised from service-provide time: the advanced
  // registries/seams are service-lifetime, so a plugin can register
  // before any surface exists.
  | 'advanced.input.capture'
  | 'advanced.ui.interactive'
  | 'advanced.editor.control'
  | 'advanced.companion.panel'
  // Phase 3: the UNSTABLE tier's capabilities. Raw input interception
  // and the low-level surface seam are service-lifetime too; the
  // emergency fail-safe is Host-owned and never advertised as a plugin
  // capability.
  | 'unstable.input.raw'
  | 'unstable.surface.handle'

/** Slot identities this bundle knows; unknown names are rejected at registration. */
export type PiTuiSlotName =
  | 'chrome.header.badge'
  | 'input.dock.item'
  | 'chrome.footer.status'
  | 'chrome.footer.item'
  | 'input.widget.above'
  | 'input.widget.below'

/** Slot semantics: how competing contributions resolve. */
export type PiTuiSlotSemantic = 'list' | 'single'

/** Extension tier metadata shared by every tier entry (plan §4/§5). */
export type ExtensionTier = 'stable' | 'advanced' | 'unstable'

/** Reserved capability namespaces for the future advanced/unstable tiers (plan §11). */
export const ADVANCED_CAPABILITY_NAMESPACE = 'advanced.' as const
export const UNSTABLE_CAPABILITY_NAMESPACE = 'unstable.' as const

/** A capability under the advanced namespace (reserved; none advertised yet). */
export type AdvancedCapability = `advanced.${string}`

/** A capability under the unstable namespace (reserved; none advertised yet). */
export type UnstableCapability = `unstable.${string}`

/** What a plugin may know about the host (M1: version + capabilities only). */
export interface PiTuiApiInfo {
  /** The extension API version: 2 for the client-command contribution
   * contract, 1 for the M0–M3 foundation (see {@link API_VERSION}). */
  readonly apiVersion: typeof API_VERSION
  /** The `@xmoon76/dsh-pi-tui` bundle version (semver string). */
  readonly hostVersion: string
  /** Capabilities the host currently supports; feature-detect, never parse the version. */
  readonly capabilities: ReadonlySet<PiTuiCapability>
  /**
   * M11: the deprecation policy (plan §16). A capability or API marked
   * deprecated stays functional but is REMOVED in the next API version —
   * a plugin should migrate before then. An entry's presence means the
   * deprecated surface is still active; absence means it is gone.
   * Keys: capability ids (or API method names) → the deprecation note.
   */
  readonly deprecations: ReadonlyMap<string, string>
}

/** Common registration metadata every contribution carries. */
export interface RegistrationSpec {
  /** Stable diagnostic identity, unique per (slot, owner). */
  readonly id: string
  /**
   * Deterministic ordering for `list` slots: `order` ASC, then `id` ASC.
   * Load order NEVER decides conflicts.
   */
  readonly order?: number
  /** Winner selection for `single` slots: lowest `priority` wins. */
  readonly priority?: number
  /** Human-readable description for diagnostics output. */
  readonly description?: string
}

/** Live control of one registered contribution. */
export interface RegistrationHandle<T> {
  /** The registration id (stable diagnostic identity). */
  readonly id: string
  /**
   * Request a re-render of this contribution. Batched: N invalidates in one
   * tick produce ONE render request on the active screen.
   */
  invalidate(): void
  /**
   * Replace the contribution value in place. The handle keeps its identity:
   * owner, id and lifetime are unchanged by a replacement.
   */
  replace(next: T): void
  /** Remove the contribution. Idempotent; a disposed handle is inert. */
  dispose(): void
}

/** One contribution registered under a slot, with its owner identity. */
export interface ContributionRecord<T> {
  readonly slot: PiTuiSlotName
  readonly id: string
  readonly order: number
  readonly priority: number
  readonly description: string | undefined
  /** The Cordis fiber identity that owns this registration, UID-QUALIFIED
   * (`<uid>:<name>`) — diagnostics, uniqueness and owner-scoped disposal
   * never conflate two anonymous sibling fibers. */
  readonly owner: string
  /** The HMR-STABLE owner identity for slots whose canonical keys are
   * PERSISTED across reloads (chrome.footer.item). Absent → the key
   * derives from `owner`. */
  readonly stableOwner?: string
  /** The live contribution value. */
  readonly value: T
}

/** Health state of one contribution (Plugin Manager diagnostics). */
export type ContributionState = 'active' | 'shadowed' | 'failed' | 'disposed'

/** Diagnostic health record for one contribution (M1: recorded, surfaced later). */
export interface ContributionHealth {
  readonly id: string
  readonly owner: string
  readonly extensionPoint: string
  readonly state: ContributionState
  /** The error generation this record was produced under (0 = none yet). */
  readonly errorGeneration?: number
  /** The last error message, when the contribution failed (no stack traces). */
  readonly lastError?: string
}

// ── M2: snapshots (immutable, deeply readonly) ─────────────────────────────

/** The live surface's geometry and mode (plan §7.1). */
export interface SurfaceSnapshot {
  readonly surfaceId: string
  /** The surface generation; stable across start/stop/fullscreen/editor
   * round-trips, bumped only by a final dispose (M0 contract). */
  readonly generation: number
  readonly width: number
  readonly height: number
  readonly fullscreen: boolean
  /** Which seat currently owns keyboard focus. */
  readonly focusedSeat: 'editor' | 'overlay' | 'editor-panel' | 'none'
  readonly themeId: string
  readonly themeRevision: number
}

/** The LIVE (main/owner) session's identity and mode (plan §7.2). Its v2
 * semantics are UNCHANGED (M3-5 PR1 contract decision): every field describes
 * the live session owner, whether or not a subagent viewer is mounted. The
 * session the user is currently LOOKING AT is a separate concept, published
 * additively as {@link SessionSnapshot.displaySubject} — a viewer transition
 * never re-points this snapshot. Secrets, credentials, raw Context and live
 * Agent objects are NEVER included. */
export interface SessionSnapshot {
  readonly sessionId?: string
  readonly title?: string
  readonly workspaceRoot: string
  readonly cwd: string
  readonly branch?: string
  readonly model?: string
  readonly permission?: string
  readonly planMode: boolean
  readonly busy: boolean
  readonly viewerMode: boolean
  /** Completed turns and steps (footer t/s counters). */
  readonly turns: number
  readonly steps: number
  /** The current DISPLAY SUBJECT (M3-5 PR1, ADDITIVE — the live-session fields
   *  above keep their v2 meaning): the viewed child session while a child
   *  viewer is mounted (`viewerMode`). Absent = no child viewer is mounted and
   *  the live session above is what the user sees. */
  readonly displaySubject?: DisplaySubjectSnapshot
}

/** The session the user is currently looking at while a child viewer is
 *  mounted (M3-5 PR1, ADDITIVE): the viewed child's identity plus the
 *  Session-owned facts resolved from `SessionReader.sessionStatus(childId)`.
 *  It never describes the live/main owner (that is {@link SessionSnapshot}) and
 *  it is only ever present while `viewerMode` is true. */
export interface DisplaySubjectSnapshot {
  readonly sessionId: string
  /** The child session's durable title ('' = none yet). */
  readonly title: string
  readonly workspaceRoot: string
  readonly cwd: string
  readonly branch?: string
  /** The child's own model label (`provider/model [@effort]`). */
  readonly model?: string
  readonly permission?: string
  /** The child's own completed turns/steps. */
  readonly turns: number
  readonly steps: number
  /** The display subject's todo list count and rendered summary line. */
  readonly todoCount: number
  readonly todoSummary?: string
}

/** Background activity counts of the LIVE session (plan §7.3). */
export interface ActivitySnapshot {
  readonly working: boolean
  readonly workingMessage?: string
  readonly queuedCount: number
  readonly taskCount: number
  readonly childAgentCount: number
  /** The live session's active todo count; the display subject's own todo
   *  facts are published on {@link SessionSnapshot.displaySubject}. */
  readonly todoCount: number
  /** The live session's rendered todo summary line (`☑ N active · first`); the
   *  display subject's line is `session.displaySubject.todoSummary` (M3-5 PR1). */
  readonly todoSummary?: string
}

/** The store's three named slices (state subscriptions deliver these). */
export interface SurfaceStateValues {
  readonly surface: SurfaceSnapshot
  readonly session: SessionSnapshot
  readonly activity: ActivitySnapshot
}

// ── M2: the first chrome slots' contribution contracts ─────────────────────

/** A header badge: short text with a semantic tone (plan §8.1). */
export interface HeaderBadge {
  readonly text: string
  readonly tone?: 'info' | 'warning' | 'error' | 'success'
}

/** One dock item: a label with optional detail lines (plan §8.2). */
export interface DockItem {
  readonly label: readonly StyledSpan[]
  readonly detail?: readonly StyledSpan[]
  readonly importance?: number
}

/** One footer segment: styled spans with layout hints (plan §8.3). */
export interface FooterSegment {
  readonly spans: readonly StyledSpan[]
  readonly minWidth?: number
  readonly importance?: number
}

/**
 * M4: one configurable footer item contribution (the `chrome.footer.item`
 * slot). Plain data only — the host compiles and renders; a plugin never
 * touches ANSI, width, layout or the terminal. The item becomes a
 * first-class citizen of the footer configurator: users can show/hide,
 * reorder and zone-place it like any builtin item. Dynamic updates use the
 * standard `handle.replace(...)` / `handle.invalidate()` pattern.
 */
export interface FooterItemContribution {
  /** The picker label (shown in /footer and /settings). */
  readonly label: string
  readonly description?: string
  /** The rendered segment (the LIVE value — replace() swaps it). The
   * segment's OWN `minWidth` is the item's minimum renderable width
   * (never truncated below it) and is the AUTHORITY when both are set. */
  readonly segment: FooterSegment
  /** Where the item lands by default in a fresh layout. */
  readonly defaultZone?: 'left' | 'right'
  /** Layout weight: lower importance items drop first under pressure. */
  readonly importance?: number
  /**
   * @deprecated Use `segment.minWidth` — the segment is the single
   * min-width authority and WINS when both are set. This top-level field
   * is kept (and still honored when the segment carries none) so earlier
   * draft code keeps type-checking; new code must set it on the segment.
   */
  readonly minWidth?: number
}

/** One styled run of text. The host owns ANSI compilation; plugins supply
 * semantic tokens only (no raw escapes, ever). */
export interface StyledSpan {
  readonly text: string
  readonly tone?: 'primary' | 'accent' | 'text' | 'textStrong' | 'textDim' | 'textMuted'
    | 'border' | 'success' | 'warning' | 'error' | 'roleUser' | 'shellMode'
  readonly emphasis?: 'normal' | 'strong' | 'dim' | 'italic'
}

// ── M4: the structured component kit (plan §9) ────────────────────────────

/**
 * A structured view tree a plugin may contribute to widget slots. Plugins
 * describe WHAT to render with semantic tokens; the host compiles it into
 * private components and owns layout, ANSI compilation, wrapping, width
 * measurement and error isolation. Raw ANSI and terminal escapes are never
 * accepted (the host's render contract, plan §19).
 *
 * The tree is immutable and rebuilt on every contribution change; the host
 * keeps the compiled component LIVE across resizes (the fork's per-frame
 * processed-line reuse, AGENTS.md), so a width change re-wraps instead of
 * freezing the baked lines.
 */
export type ExtensionView =
  | TextView
  | MarkdownView
  | SpacerView
  | StackView
  | FrameView
  | RowsView

/** One line of text: styled spans, optionally wrapped at the view width. */
export interface TextView {
  readonly kind: 'text'
  readonly spans: readonly StyledSpan[]
  /** Whether long content wraps onto further rows (default true). */
  readonly wrap?: boolean
}

/** One block of Markdown, rendered with the host's markdown palette. */
export interface MarkdownView {
  readonly kind: 'markdown'
  readonly markdown: string
}

/** A run of empty rows (vertical spacing). */
export interface SpacerView {
  readonly kind: 'spacer'
  readonly rows: number
}

/**
 * A vertical or horizontal stack of views. Vertical stacks distribute the
 * available height between children (basis/grow/shrink semantics like the
 * fork's VStack); horizontal stacks place children side by side. Empty
 * children render nothing.
 */
export interface StackView {
  readonly kind: 'stack'
  readonly direction: 'vertical' | 'horizontal'
  readonly children: readonly ExtensionView[]
  readonly gap?: number
  /** Stack-layout hints (vertical direction): basis/grow/shrink. */
  readonly basis?: number
  readonly grow?: number
  readonly shrink?: number
}

/**
 * A bordered frame around one child view (padding 1, the host's border
 * token). An absent child renders nothing (abdication).
 */
export interface FrameView {
  readonly kind: 'frame'
  readonly child?: ExtensionView
  /** The child's content width budget (cells); defaults to the host budget. */
  readonly width?: number
}

/** A fixed set of rows, each rendered at the current view width. */
export interface RowsView {
  readonly kind: 'rows'
  readonly rows: readonly ExtensionView[]
  /** Max rows to render (budget); excess rows are dropped. */
  readonly maxRows?: number
}

/**
 * A widget contribution for the `input.widget.above` / `input.widget.below`
 * slots: one structured view with layout hints. The host owns the row
 * budget (plan §19 — minimum editor usability always wins) and truncates or
 * collapses low-importance widgets first; a widget can never push the
 * editor off-screen.
 */
export interface InputWidget {
  /** The view tree to render. */
  readonly view: ExtensionView
  /** Layout weight: lower importance widgets collapse first under pressure. */
  readonly importance?: number
  /** Preferred max rows (budget); the host may grant fewer. */
  readonly maxHeight?: number
}

// ── M5: commands / themes / autocomplete / settings / keybindings ──────────

/** One CLIENT-OWNED command contribution (plan §10) — the DSH client
 * command contribution shape: a slash name whose behavior lives entirely on
 * the client (no host descriptor). It appears in the `/` menu merged with
 * the host catalog and executes through its own `handler`, never steered.
 * A contribution whose name is a host command FAILS LOUD at candidate
 * synthesis and never shadows it (the host command keeps its claim).
 * A contribution is a slash-MENU entry, so it claims the BARE `/name` token
 * only (DSH `matchEnter`): `/name args...` is NOT an invocation — it is an
 * ordinary submission that reaches the model, and `handler` never runs for
 * it. */
export interface TuiCommandContribution {
  readonly id: string
  /** The slash-command name WITHOUT the leading slash. */
  readonly name: string
  readonly description: string
  /** Whether the command may run BEFORE a live session exists (default
   * false). A sessionless contribution executes immediately; every other
   * contribution resolves/creates the session first, then executes — the
   * host command surface is session-keyed upstream, so this is an explicit
   * TUI extension for pure client commands (an overlay toggle, a picker). */
  readonly sessionless?: boolean

  // REMOVED (Unreleased): `argumentProvider` was never wired to the
  // completion path (a dead public surface). Use the AutocompleteRegistry
  // (`registerAutocomplete`) for plugin suggestions.
  /** The command's client behavior (required): the TUI runs it locally for the
   * BARE `/name` line, passing `invocation.rawInput` verbatim (it carries no
   * non-whitespace input, since an argued line is never an invocation, though
   * trailing whitespace may be preserved), with or without a live session
   * according to {@link sessionless}. */
  readonly handler: TuiLocalCommandHandler
}

/** The local command handler signature (invocation carries the VERBATIM
 * raw input — never re-parsed or rewritten). A client command CONTRIBUTION is
 * invoked by its bare token alone, so its `rawInput` never carries
 * non-whitespace input (trailing whitespace is preserved verbatim); TUI-owned
 * local commands (`/export json`) still receive their arguments here. Returns the
 * commands service's result shape (`{ kind: 'success' }` / `{ kind: 'error',
 * text }`) so the runner's notify path is shared. */
export interface TuiLocalCommandHandler {
  (invocation: { commandId: string; rawInput: string; signal: AbortSignal }):
    | { readonly kind: 'success'; readonly text?: string; readonly sourceEventSeq?: number }
    | { readonly kind: 'error'; readonly text: string }
    | Promise<{ readonly kind: 'success'; readonly text?: string; readonly sourceEventSeq?: number } | { readonly kind: 'error'; readonly text: string }>
}

/** A live handle on ONE command contribution REGISTRATION. */
export interface TuiCommandHandle {
  readonly id: string
  /** Dispose THIS registration (idempotent). A repeated or late call — e.g.
   * a fiber disposer running after an HMR reload re-registered the same id —
   * never removes a NEWER registration: the handle names one generation, not
   * the id. */
  dispose(): void
}

/** The command bridge's observable snapshot. */
export interface TuiCommandBridgeSnapshot {
  readonly entries: readonly {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly sessionless: boolean
    readonly owner: string
    /** Monotonic per-registration generation (diagnostics + the notice
     * identity): a dispose + re-register under the same id/owner is a NEW
     * generation, even when both happen inside one coalesced flush. */
    readonly generation: number
  }[]
  readonly revision: number
}

/** One registered theme contribution (M5). */
export interface TuiThemeContribution {
  readonly id: string
  /** The DISPLAY name (shown in the theme picker). The selection IDENTITY
   * is the source-qualified value `plugin:<owner>/<id>` — a display name
   * is a label only and never round-trips back to an identity (the
   * review's P2). */
  readonly name: string
  /** The semantic palette (hex colours; the host maps it at apply time). */
  readonly palette: TuiColorPalette
  readonly description?: string
}

/** A live handle on one theme contribution. */
export interface TuiThemeHandle {
  readonly id: string
  dispose(): void
}

/** The theme registry's observable snapshot. */
export interface TuiThemeRegistrySnapshot {
  readonly themes: readonly {
    readonly id: string
    readonly name: string
    readonly description: string | undefined
    readonly owner: string
  }[]
  readonly revision: number
}

/** One registered autocomplete provider (M5). `owner` is stamped by the
 * service (the calling fiber) — a plugin never supplies it. */
export interface AutocompleteProviderContribution {
  readonly id: string
  /** The provider (the structural {@link TuiAutocompleteProvider} — never
   * the fork's interface, so the public declarations stay free of private
   * types). */
  readonly provider: TuiAutocompleteProvider
  readonly description?: string
  readonly owner?: string
}

/** A live handle on one autocomplete provider. */
export interface AutocompleteHandle {
  readonly id: string
  dispose(): void
}

/** One JSON scalar an author-declared persisted setting choice may write. */
export type TuiPersistedScalar = string | number | boolean | null

/** One author-declared mutation of a persisted extension setting. `set`
 *  writes the scalar at `persisted.path`; `unset` restores the inherited
 *  effective value at that path. The official Host may materialize and keep
 *  the USER field when a sibling override remains; USER-field presence is a
 *  displayed fact, never the success predicate. */
export type TuiPersistedChoice =
  | { readonly id: string; readonly label?: string; readonly op: 'set'; readonly value: TuiPersistedScalar }
  | { readonly id: string; readonly label?: string; readonly op: 'unset' }

/** One runtime-only settings row (M5): the live value lives in this Client
 *  and the plugin's `onChange` is the only writer. */
export interface TuiRuntimeSettingContribution {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly currentValue: string
  readonly values?: readonly string[]
  /** Return false to keep the old value (rejection). */
  readonly onChange?: (value: string) => boolean | void | Promise<boolean | void>
  readonly order?: number
  /** Persisted settings are a separate, explicit opt-in mode. */
  readonly persisted?: never
}

/**
 * One persisted settings row (R8-E PR-4): the author declares a JSON scalar
 * path relative to the package's official Config `data` plus a closed choice
 * list. The Host Profile Config remains the sole persistence authority; the
 * Client never stores a second copy. `currentValue` is this Client's live
 * runtime fact and is never read back from the Host value.
 */
export interface TuiPersistedSettingContribution {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly currentValue: string
  readonly persisted: {
    readonly path: readonly string[]
    readonly choices: readonly TuiPersistedChoice[]
  }
  readonly values?: never
  readonly onChange?: never
  readonly order?: number
}

/** One registered settings row (M5). Runtime-only rows keep their original
 *  shape; a persisted row is an explicit discriminated branch (PR-4). */
export type TuiSettingContribution = TuiRuntimeSettingContribution | TuiPersistedSettingContribution

/** A live handle on one settings row. */
export interface TuiSettingHandle {
  readonly id: string
  setValue(value: string): void
  dispose(): void
}

/** The settings registry's observable snapshot. */
export interface TuiSettingsRegistrySnapshot {
  readonly rows: readonly {
    readonly id: string
    readonly label: string
    readonly description: string | undefined
    readonly currentValue: string
    readonly values: readonly string[]
    readonly order: number
    readonly owner: string
    /** `runtime` for the original mode, `persisted` for the PR-4 opt-in. */
    readonly mode?: 'runtime' | 'persisted'
    /** The frozen author-declared descriptor of a persisted row. */
    readonly persisted?: {
      readonly path: readonly string[]
      readonly choices: readonly TuiPersistedChoice[]
    }
  }[]
  readonly revision: number
}

/** The read-side of the command bridge a plugin may consult (M5). The
 * concrete bridge is host-internal; this narrow surface keeps the public
 * declarations free of internal modules. */
export interface TuiCommandBridgeView {
  isLocal(name: string, staticLocal: ReadonlySet<string>): boolean
  snapshot(): TuiCommandBridgeSnapshot
}

/** The read-side of the theme registry (M5). Selections are addressed by
 * SOURCE-QUALIFIED selectable values (`plugin:<owner>/<id>`), never by
 * the bare display name — the picker/apply/persist protocol (the review's
 * P2: a bare name shared the custom-FILE namespace, so a persisted value's
 * meaning depended on which source existed). */
export interface TuiThemeRegistryView {
  /** The display names (diagnostics counts only). */
  names(): string[]
  /** DEPRECATED (still functional for the current API version — removal
   * requires the next breaking API version): the palette behind a bare
   * display NAME. The bare name is ambiguous now that plugin themes and
   * custom files can share one (the source-qualified
   * {@link paletteForSelectable} is the identity-addressed read). Kept as
   * a source-compatibility shim: the concrete registry never dropped it,
   * so removing it from this view would break existing Stable plugins'
   * typecheck without a runtime need (the review's P1/P2). */
  paletteFor(name: string): TuiColorPalette | undefined
  /** The source-qualified selectable values (the /settings picker's
   * plugin section; sorted). */
  selectableValues(): string[]
  /** The palette for one source-qualified selectable value. */
  paletteForSelectable(value: string): TuiColorPalette | undefined
  /** The display name behind one source-qualified selectable value. */
  displayNameForSelectable(value: string): string | undefined
  /** Whether one source-qualified selectable value is live. */
  hasSelectable(value: string): boolean
  snapshot(): TuiThemeRegistrySnapshot
}

/** The read-side of the settings registry (M5). */
export interface TuiSettingsRegistryView {
  rows(): readonly {
    readonly id: string
    readonly label: string
    readonly description: string | undefined
    readonly currentValue: string
    readonly values: readonly string[]
    readonly order: number
    readonly owner: string
    readonly mode?: 'runtime' | 'persisted'
    readonly persisted?: {
      readonly path: readonly string[]
      readonly choices: readonly TuiPersistedChoice[]
    }
  }[]
  apply(id: string, value: string): Promise<boolean>
  snapshot(): TuiSettingsRegistrySnapshot
}

/** The read-side of the autocomplete registry (M5). */
export interface TuiAutocompleteRegistryView {
  suggest(
    query: TuiAutocompleteQuery,
    onError?: (id: string, error: unknown) => void,
    onSuccess?: (id: string) => void,
  ): Promise<TuiAutocompleteSuggestions | null>
  snapshot(): { providers: readonly AutocompleteProviderContribution[]; revision: number }
}

/** The read-side of the keybinding registry (M5). */
export interface TuiKeybindingRegistryView {
  actionFor(key: NormalizedKey): TuiAction | undefined
  snapshot(): TuiKeybindingRegistrySnapshot
}

/** A normalized key identity (the host's normalization, plan §11.2). */
export interface NormalizedKey {
  readonly key: string
  readonly ctrl: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly super: boolean
}

/** The semantic actions a plugin may bind (plan §2.2 / §11). */
export type TuiAction =
  | 'submit-draft'
  | 'queue-draft'
  | 'steer-draft'
  | 'cancel-activity'
  | 'open-search'
  | 'toggle-fullscreen'
  | 'cycle-permission'

/** One keybinding contribution (M5): a normalized key + one of the
 * PUBLIC semantic actions. The registry validates and canonicalizes it
 * (action whitelist, reserved keys, text-producing keys, editor-owned keys, legacy C0
 * collisions); the records feed the LIVE InputRouter lookups and the
 * runner's effective-keymap plugin rules (M6). */
export interface TuiKeybindingContribution {
  readonly id: string
  readonly key: NormalizedKey
  readonly action: TuiAction
  readonly description?: string
}

/** A live handle on one keybinding. */
export interface TuiKeybindingHandle {
  readonly id: string
  dispose(): void
}

/** Human-readable key description (diagnostics). */
export function describeKey(key: NormalizedKey): string {
  const parts: string[] = []
  if (key.ctrl) parts.push('Ctrl')
  if (key.alt) parts.push('Alt')
  if (key.shift) parts.push('Shift')
  if (key.super) parts.push('Super')
  parts.push(key.key.length === 1 ? key.key.toUpperCase() : key.key)
  return parts.join('+')
}

/** The keybinding registry's observable snapshot. */
export interface TuiKeybindingRegistrySnapshot {
  readonly bindings: readonly {
    readonly id: string
    readonly key: NormalizedKey
    readonly action: TuiAction
    readonly description: string | undefined
    readonly owner: string
  }[]
  readonly revision: number
}

// ── M7: transcript / tool renderers (plan §12) ─────────────────────────────

/** The semantic snapshot of one TOOL call a renderer may present (plan
 * §12). Immutable, readonly; secrets/credentials/raw Context/live Agent
 * are NEVER included. */
export interface ToolPresentationSnapshot {
  readonly callId: string
  readonly toolName: string
  readonly status: 'ok' | 'error' | 'running'
  readonly arguments?: unknown
  readonly result?: unknown
  /** Whether the card is currently expanded (fold boundary + click
   * override). A renderer may present differently per expansion. */
  readonly expanded: boolean
}

/** The semantic snapshot of one TRANSCRIPT message a renderer may present
 * (plan §12). Kind-specific fields are present only for their kind. */
export interface MessagePresentationSnapshot {
  readonly kind: 'user' | 'assistant' | 'thinking' | 'system' | 'tool' | 'summary'
  readonly turn: number
  /** Present for text-bearing kinds. */
  readonly text?: string
  /** Present for thinking (still streaming). */
  readonly running?: boolean
  /** Present for system (producer label/summary). */
  readonly label?: string
  readonly summary?: string
  /** Present for tool. */
  readonly tool?: ToolPresentationSnapshot
}

/** One registered message renderer (chain slot): may present ANY message;
 * returning undefined abdicates (the chain continues to the next renderer,
 * then the host fallback). */
export interface TuiMessageRendererContribution {
  readonly id: string
  /** Optional scope: only render this message kind (undefined = all). */
  readonly kind?: MessagePresentationSnapshot['kind']
  readonly render: (snapshot: MessagePresentationSnapshot) => ExtensionView | undefined
  readonly description?: string
  /** Chain ordering (ASC); ties break by id ASC. */
  readonly order?: number
}

/** One registered tool renderer (keyed slot): presents the tool card for
 * ONE tool name; undefined abdicates to the next renderer / host fallback.
 * Registered via `transcript.tool.renderer.<toolName>` keys. */
export interface TuiToolRendererContribution {
  readonly id: string
  /** The tool name this renderer presents (the keyed slot's domain key). */
  readonly toolName: string
  readonly render: (snapshot: ToolPresentationSnapshot) => ExtensionView | undefined
  readonly description?: string
  /** Winner selection for the tool name: lowest priority wins (a tie is
   * an error). */
  readonly priority?: number
}

/** A live handle on one renderer contribution. */
export interface TuiRendererHandle {
  readonly id: string
  /** Remove the renderer (idempotent; owner unload also disposes). */
  dispose(): void
}

/** The read-side of the renderer registry (M7): the host's message cache
 * asks it to present a message/tool through the plugin chain. The
 * concrete registry is host-internal. The ABI is owner-LESS (the Stable
 * v1 contract — an existing plugin's `(id, error)` callback must never
 * receive the host's owner in the error slot); the host's OWNER-scoped
 * health path uses the concrete registry's *Owned variants. */
export interface TuiRendererRegistryView {
  renderMessage(
    snapshot: MessagePresentationSnapshot,
    onError: (id: string, error: unknown) => void,
    canUse?: (id: string, view: ExtensionView) => boolean,
  ): { view: ExtensionView; rendererId: string } | undefined
  renderTool(
    snapshot: ToolPresentationSnapshot,
    onError: (id: string, error: unknown) => void,
    canUse?: (id: string, view: ExtensionView) => boolean,
  ): { view: ExtensionView; rendererId: string } | undefined
  snapshot(): TuiRendererRegistrySnapshot
}

/** The renderer registry's observable snapshot. */
export interface TuiRendererRegistrySnapshot {
  readonly messageRenderers: readonly {
    readonly id: string
    readonly kind: MessagePresentationSnapshot['kind'] | undefined
    readonly description: string | undefined
    readonly owner: string
  }[]
  readonly toolRenderers: readonly {
    readonly id: string
    readonly toolName: string
    readonly description: string | undefined
    readonly owner: string
  }[]
  readonly revision: number
}

// ── M8: managed overlay leases (plan §13.3) ────────────────────────────────

/** A size hint: an absolute column/row count or a percentage string. */
export type TuiSizeValue = number | `${number}%`

/** The sizing/positioning hints for a managed overlay (structural — the
 * host maps them onto its overlay options at mount time). */
export interface TuiOverlayOptions {
  readonly width?: TuiSizeValue
  readonly minWidth?: number
  readonly maxHeight?: TuiSizeValue
  readonly anchor?: 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'top-center' | 'bottom-center'
  readonly offsetX?: number
  readonly offsetY?: number
  readonly row?: TuiSizeValue
  readonly col?: TuiSizeValue
  readonly margin?: number | { top?: number; right?: number; bottom?: number; left?: number }
  /** Non-capturing overlays never steal keyboard focus. */
  readonly nonCapturing?: boolean
}

/** A managed overlay lease: the plugin controls the overlay through this
 * handle; the host owns mounting, stacking, focus and teardown. */
export interface TuiOverlayHandle {
  /** Close the overlay (idempotent; the surface's final dispose also
   * closes every still-owned lease). */
  close(): void
  /** Temporarily hide (the plugin keeps the lease). */
  hide(): void
  /** Show again after hide(). */
  show(): void
}

// ── M9: the Editor SDK (plan §14) ──────────────────────────────────────────

/** The editor's runtime state a plugin editor may read (immutable
 * snapshot — never the live component, never the terminal). */
export interface EditorSnapshot {
  readonly text: string
  readonly cursor: number
  readonly focused: boolean
  /** The active replacement id, when a plugin editor occupies the seat. */
  readonly replacementId?: string
  /** Whether an editor-seat flow (question) currently covers the editor. */
  readonly composing: boolean
}

/** A semantic action a plugin editor may dispatch through the host (the
 * host executes — submission/session safety is never bypassed). */
export type EditorHostAction =
  | 'submit'
  | 'queue-submit'
  | 'steer'
  | 'open-external-editor'

/** The result of a host-action dispatch. */
export type EditorHostActionResult =
  | { kind: 'accepted' }
  | { kind: 'ignored' }

/** The editor host a plugin editor receives at creation (plan §14.1). */
export interface EditorHost {
  readonly surfaceId: string
  readonly generation: number
  /** The current immutable editor snapshot. */
  getSnapshot(): EditorSnapshot
  /** Replace the draft (and optionally move the cursor). */
  replaceText(text: string, cursor?: number): void
  /** Dispatch a semantic action through the host's own paths. */
  dispatch(action: EditorHostAction): EditorHostActionResult
  /** Subscribe to snapshot changes; returns a disposer. */
  subscribe(listener: (snapshot: EditorSnapshot) => void): () => void
  /** Request a repaint of the active screen. */
  invalidate(): void
}

/** A live handle on one editor contribution. */
export interface EditorHandle {
  readonly id: string
  dispose(): void
}

/** One editor contribution (single-winner: lowest priority wins; a tie is
 * an error — plan §14.1). */
export interface EditorContribution {
  readonly id: string
  /** Winner selection: lowest priority wins; a tie is an explicit error. */
  readonly priority?: number
  readonly description?: string
  /** Create the plugin editor component. A throw here keeps the CURRENT
   * editor working (plan §14.2 — creation failure falls back). */
  create(host: EditorHost): ExtensionEditor
}

/** A semantic editor input event (P1-5). Third-party editors NEVER receive
 * raw terminal bytes: the Host normalizes terminal protocol decoding
 * (legacy + Kitty CSI-u + modifyOtherKeys encodings, paste protocols, key
 * release/repeat filtering) into one of these shapes, so a plugin editor
 * behaves identically on every terminal. */
export type EditorInputEvent =
  /** One key press, normalized to the semantic identity (same shape as
   * the keybinding {@link NormalizedKey}). */
  | {
      readonly kind: 'key'
      readonly key: NormalizedKey
    }
  /** One plain printable character run (ordinary typing). */
  | {
      readonly kind: 'text'
      readonly text: string
    }
  /** A bracket-paste burst (`CSI 200~` … `CSI 201~`). */
  | {
      readonly kind: 'paste'
      readonly text: string
    }

/** The plugin editor surface (plan §14.1): the component to mount in the
 * seat + the state hooks the host reads/writes. */
export interface ExtensionEditor {
  /** The component mounted in the editor seat (the M4 component kit or a
   * host-compiled view — NEVER a raw pi-tui component). */
  readonly component: ExtensionView
  /** Read the current draft. */
  getText(): string
  /** Replace the draft (the host's transfer/fallback path). */
  setText(text: string): void
  /** Read the cursor offset. */
  getCursor?(): number
  /** Move the cursor. */
  setCursor?(offset: number): void
  /** Whether this editor owns focus. */
  readonly focused?: boolean
  /** The editor's own border color hook (optional; the host theme
   * default applies otherwise). */
  borderColor?: (text: string) => string
  /**
   * P1-5: the plugin editor's INPUT channel. While the plugin editor
   * occupies the seat, every key the host's precedence ladder routes to
   * the editor is delivered here as a SEMANTIC event ({@link
   * EditorInputEvent}) — the host has already decoded the terminal
   * protocol (legacy/CSI-u/modifyOtherKeys encodings, paste bursts, key
   * release/repeat filtering), so a plugin editor NEVER parses raw
   * terminal escape bytes. Return true to CONSUME the event (the host
   * does nothing further); return false/undefined to hand the event back
   * to the HOST editing semantics. The host synchronizes the replacement's
   * current text/cursor into its hidden Editor, forwards the event once,
   * and copies the resulting text/cursor back into the visible
   * replacement. Enter remains host-owned and submits through the normal
   * host path.
   * Without this hook the seat is display-only: ordinary typing is not
   * silently routed into the hidden host editor.
   */
  handleInput?(event: EditorInputEvent): boolean
  /** Dispose the editor (the host calls it after the handoff). */
  dispose(): void
}
