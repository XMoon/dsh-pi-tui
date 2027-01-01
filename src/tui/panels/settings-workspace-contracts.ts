/**
 * Contract types for the fullscreen Settings workspace panel: the category,
 * row, edit, snapshot, direct-page, and layout vocabulary shared by the panel
 * and its layout helpers.
 *
 * This module contains type declarations only and imports types only; the
 * stateful `SettingsWorkspacePanel` and its composition stay in
 * `settings-workspace-panel.ts`.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/settings-workspace-contracts
 */

import type { Component, TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import type {
  DaemonSetupAction,
  DaemonSetupActionOutcome,
  DaemonSetupCapability,
  DaemonSetupChoice,
  DaemonSetupConfirm,
  DaemonSetupReadStatus,
  DaemonSetupView,
} from '../presentation/daemon-setup.ts'
import type { EmbeddedPluginPage } from '../plugin-manager/workspace.ts'
import type { ModelsInitialView } from './models-workspace-page.ts'
import type { AccountInitialView } from './account-workspace-page.ts'

/** The Settings categories. `About` is the default home of the workspace;
 * `Models`, `Account` and `Plugins` are direct content pages; the
 * configuration categories keep their three-level browse. `extensions` is the
 * ONE CONDITIONAL category: it is selectable only while the extension settings
 * registry has live rows (see {@link SettingsWorkspacePanel.currentCategoryOrder}). */
export type SettingsWorkspaceCategoryId =
  | 'about' | 'general' | 'models' | 'account' | 'agent' | 'appearance' | 'conversation'
  | 'input-terminal' | 'tools' | 'plugins' | 'extensions'

/** The navigation level of the LEGACY configuration categories: `categories`
 *  (L0) → `rows` (L1) → `detail` (L2).
 *  This is the SAME state in every width — the layout only decides which
 *  panes of the current level are visible. */
export type SettingsWorkspacePage = 'categories' | 'rows' | 'detail'

/** The ONE navigation focus state of the workspace. The three legacy levels
 * plus `content`: the direct page (About/Models/Account/Plugins) that the category
 * rail previews and hands the keyboard to. */
export type SettingsWorkspaceFocus = SettingsWorkspacePage | 'content'

/** The categories whose RIGHT column is a real page instead of the legacy
 *  L0/L1/L2 configuration panes. `plugins` is the embedded Plugin Manager page:
 *  it paints inside this SAME workspace lease and shares its ONE chrome. */
export type SettingsWorkspaceDirectCategoryId = 'about' | 'models' | 'account' | 'plugins'

/** The stable identity of one row. C2-R6 adds the dynamic
 *  `ext-setting:<registry id>` identity of ONE live extension registration:
 *  the prefix is the only dynamic shape the panel activates, and activation
 *  additionally requires membership in the CURRENT snapshot. */
export type SettingsWorkspaceRowId =
  | 'theme'
  | 'icon-style'
  | 'display-preset'
  | 'expand'
  | 'thinking'
  | 'progress-updates'
  | 'response-style'
  | 'busy-enter'
  | 'git-attribution'
  | 'home-end-keys'
  | 'fullscreen'
  | 'wheel-scroll-lines'
  | 'notification-mode'
  | 'notification-method'
  | 'terminal-progress'
  | 'visual-tools'
  | 'web-ui'
  | 'startup-backend'
  | 'acp-access'
  | 'remote-access'
  | 'web-settings'
  | 'approval'
  | 'default-permission'
  | 'subagent-settings'
  | 'auxiliary-models'
  | 'agent-loop'
  | 'shell-execution'
  | 'session-log-upload'
  | 'action-cards'
  | 'agent-team-default'
  | 'local-shell-sandbox'
  | 'footer-mode'
  | 'footer-configurator'
  | 'keyboard-shortcuts'
  | 'companion-pane'
  | 'mcp-servers'
  | 'computer-use'
  | `ext-setting:${string}`

/** How current one row's value is, as the reader proved it. */
export type SettingsWorkspaceFreshness = 'runtime' | 'ready' | 'last-known' | 'unavailable' | 'read-error'

/**
 * The rows the workspace can edit. Each one has exactly ONE writer, and the
 * writers are of three kinds (they never merge):
 *  - a HOST-authority switch (`visual-tools`, the profile-wide built-in tool
 *    registration, revision-checked through its own Config section);
 *  - a TUI-settings-document preference applied live first and then persisted
 *    (`theme`, `display-preset`, `icon-style`, `progress-updates`,
 *    `response-style`);
 *  - a Client-local RUNTIME-ONLY disclosure state with NO document field and no
 *    persistence claim (`expand`, `thinking`).
 * Everything else in the workspace stays a readable row; a not-yet-migrated
 * setting stays behind its category's `existing settings editor` launcher.
 */
export type SettingsWorkspaceWritableField =
  | 'theme' | 'display-preset' | 'visual-tools' | 'web-autostart'
  | 'acp-autostart'
  | 'icon-style' | 'expand' | 'thinking'
  | 'progress-updates' | 'response-style'
  | 'busy-enter' | 'git-attribution'
  | 'home-end-keys' | 'fullscreen' | 'wheel-scroll-lines'
  | 'notification-mode' | 'notification-method' | 'terminal-progress'
  | 'approval' | 'default-permission' | 'local-shell-sandbox'
  | 'session-log-upload'
  | 'action-cards'
  | 'agent-team-default'
  | 'footer-mode'
  // C2-R6: a live extension registration's own field identity. The command
  // layer routes it to the extension settings registry; it never reaches a
  // TUI-document or Host-section writer.
  | `ext-setting:${string}`

/** One selectable candidate of a writable row. `value` is the EXACT identity
 *  that gets applied and persisted (a source-qualified theme id, a display
 *  preset); `label` is presentation only and is never round-tripped back. */
export interface SettingsWorkspaceEditOption {
  readonly value: string
  readonly label: string
  /** Whether the candidate's source is live RIGHT NOW: a gone plugin or file is
   *  still listed (the row must not lie about the stored value) but can never be
   *  confirmed into a commit. */
  readonly available: boolean
  /** Whether this value is the one the authoritative read just returned. */
  readonly current: boolean
}

/**
 * The write channel of ONE writable row: the candidate source plus the two
 * facts the Detail must keep distinguishable — the live RUNTIME fact and the
 * PERSISTED document fact. Both are detached display strings; the authority
 * behind them stays the ConfigPort / the runtime state owner.
 */
export interface SettingsWorkspaceEdit {
  readonly field: SettingsWorkspaceWritableField
  readonly options: readonly SettingsWorkspaceEditOption[]
  /** Which fact the row's primary `Value`/`summary` expresses; the Detail names
   *  the OTHER one explicitly so runtime and persistence are never conflated. */
  readonly primary: 'runtime' | 'persisted'
  /** The live runtime fact (the applied palette name / the live preset). */
  readonly runtime: string
  /** The persisted document fact AS THE READ PROVED IT: the stored value, `not
   *  set` when the readable document carries no value, or an explicit
   *  `unknown — …` when there was no document to read. The panel never guesses
   *  which of those it is. */
  readonly persisted: string
  /** R8-E PR-4: the complete Host-profile fact block of a persisted extension
   *  setting, one exact line each (effective / inherited / USER field /
   *  difference / this Client's runtime). Rendered verbatim below the primary
   *  fact so Host persistence and Client runtime never merge into one claim. */
  readonly persistedFacts?: readonly string[]
  /** A SECOND live effect fact that is NOT the primary `Value`, painted as its
   *  own `Runtime` line. Only the session approval row needs it today: its
   *  `Value` already is a runtime fact (the captured session's override), while
   *  what the NEXT approval really consumes is the consumer's fallback when no
   *  override exists. Absent on every other row. */
  readonly runtimeEffect?: string
  /** The authority revision this candidate source was read at, when the row's
   *  write is revision-checked (the Host visual-tools switch). The commit
   *  request carries it back as the conflict fence, so an external edit between
   *  the read and the Confirm can never be silently overwritten. Rows whose
   *  writer is not revision-addressed omit it. */
  readonly revision?: number
  /** The opaque Host generation this candidate source was read at, for writers
   *  that must also refuse a REPLACED Host authority (Visual tools, the startup
   *  backend, the Web startup preference, Session log upload). A generationless
   *  projection of a last-known value is readable but never writable. */
  readonly generation?: object
  /** A risk statement that must be FULLY painted in the L2 confirmation frame
   *  before a Confirm may dispatch (keyboard and pointer alike). */
  readonly confirmationWarning?: string
  /** Whether a non-verified settlement offers `Retry save` (default true).
   *  A dispatched-unknown write that requires a fresh current read sets false. */
  readonly retryable?: boolean
  /** Restrict manual Retry to a definite `Not saved` settlement (unknown or
   *  unverified outcomes remain read-only until an explicit re-read). */
  readonly retryOnlyWhenDefinite?: boolean
}

/**
 * ONE row of the detached read projection. `summary` is the human-facing
 * display value, `value` the exact source value the authority answered (a
 * source-qualified theme id, a raw configured icon style, a runtime preset) —
 * never a re-derived display string. It is a read/presentation fact: a
 * configuration row has no copy verb, so `value` is never a clipboard payload.
 */
export interface SettingsWorkspaceRow {
  readonly id: SettingsWorkspaceRowId
  readonly category: SettingsWorkspaceCategoryId
  readonly label: string
  readonly summary: string
  readonly value?: string
  readonly scope: string
  readonly freshness: SettingsWorkspaceFreshness
  readonly description: string
  /** Present ONLY on the writable pilot rows (B2-B). A row without it is never
   *  editable. */
  readonly edit?: SettingsWorkspaceEdit
  /** C2-R3/C2-R4: the ONE row that opens an embedded SPECIALIST page inside
   *  this same workspace body (the existing subagent allowlist picker, the Web
   *  Search / Fetch settings page). It is a presentation seam only — no
   *  document field, no writer, no second lease. A row without it never has a
   *  specialist page. */
  readonly specialist?:
    | 'subagent-settings' | 'auxiliary-models' | 'web-settings' | 'footer-configurator' | 'keybindings' | 'mcp-servers'
    | 'computer-use' | 'agent-loop-settings' | 'shell-execution-settings' | 'web-ui' | 'acp-access' | 'remote-access'
    | 'companion-pane'
  /** Whether the row's specialist page may be opened RIGHT NOW. Absent = yes.
   *  A non-current authority (a stale/unavailable backend) paints the row and
   *  its last-known facts but offers no Manage action, because the page could
   *  only refuse every write. */
  readonly specialistAvailable?: boolean
  /**
   * C2-R6: the raw owning-fiber identity of ONE live extension-setting
   * registration (`<fiber uid>:<fiber name>`). Present on EVERY extension row,
   * readonly ones included: it is the GROUP identity the Extensions page
   * projects and the Owner fact the Detail states — never a display name, and
   * never a lookup key for a write.
   */
  readonly extensionOwner?: string
  /**
   * C2-R6: the registration identity of that SAME contribution. It changes on
   * every registration, including a same-id/same-owner HMR reload, and is the
   * ONE fence that keeps an old confirmation/scroll/settlement from reaching a
   * replacement. Stored once, on the row: `SettingsWorkspaceEdit` carries no
   * second copy.
   */
  readonly extensionRegistrationToken?: number
}

/** The facts an authority OTHER than the settings document can change for one
 *  row between two snapshot reads (the Web launcher row's Host facts). */
export interface SettingsWorkspaceRowFacts {
  readonly summary: string
  readonly freshness: SettingsWorkspaceFreshness
  readonly description: string
}

/** One commit the user explicitly confirmed in the L2 choice. */
export interface SettingsWorkspaceCommitRequest {
  readonly field: SettingsWorkspaceWritableField
  readonly value: string
  /** The revision the confirmed candidate was read at (revision-checked rows
   *  only): the writer submits it as its expected revision. */
  readonly revision?: number
  /** The opaque Host generation the candidate was read at, when the writer
   *  must refuse a replaced Host authority. */
  readonly generation?: object
  /** C2-R6: the extension registration the confirmed candidate belongs to.
   *  Present ONLY for `ext-setting:` fields: the command layer forwards it to
   *  `SettingsRegistry.applyDetailed`, which refuses a stale registration
   *  BEFORE calling its callback. It is a runtime identity, never a stored
   *  settings value. */
  readonly registrationToken?: number
}

/**
 * The REAL outcome of one commit, as the authority proved it. `verified` is
 * earned only by a completed mutation plus an authoritative re-read that agrees;
 * `not-saved` is a write the authority REFUTED (it is current and does not carry
 * the value); `unverified` is a write that returned success while the
 * authoritative readback could not complete; `indeterminate` is a rejected write
 * whose outcome the backend cannot attribute — the authority already carries the
 * requested value, or could not be read — so neither acceptance nor refusal may be
 * claimed about THIS commit. The runtime fact may have been applied in every
 * non-`verified` case and is reported separately.
 */
export interface SettingsWorkspaceCommitOutcome {
  readonly outcome: 'verified' | 'not-saved' | 'unverified' | 'indeterminate'
  readonly reason?: string
  /** The value the verified readback proved, for the Host-configuration
   *  scalars. A receipt must not bind to a different current value even on
   *  the same authority revision. */
  readonly verifiedValue?: string
}

export type DaemonSetupPhase =
  | { readonly kind: 'loading'; readonly readToken: number }
  | { readonly kind: 'choosing'; readonly view: DaemonSetupView; selected: DaemonSetupChoice }
  | { readonly kind: 'read-error'; readonly view: DaemonSetupView; selected: 'retry-status' | 'later' }
  | { readonly kind: 'pending'; readonly action: DaemonSetupAction }
  | { readonly kind: 'settled'; readonly outcome: DaemonSetupActionOutcome }
  | { readonly kind: 'unavailable' }

export interface DaemonSetupVisit {
  readonly origin: 'rows' | 'detail'
  phase: DaemonSetupPhase
}

/** The row's commit status as the Detail pane paints it: the status WORD, its
 *  semantic tone and the explanation kept separate, so only the word takes the
 *  token (design language §3.2 / role 9). */
export interface SettingsCommitStatus {
  readonly word: string
  readonly reason?: string
  readonly tone: 'success' | 'error' | 'warning' | 'muted'
  /** The Host-config scalars paint the short user feedback without the generic
   *  `Status` label instead of the workspace's internal settlement words. */
  readonly plain?: true
  /** An accepted-but-unattributable settlement: the user must know the change
   *  MAY be saved and refresh before deciding anything else. */
  readonly unknown?: true
}

/** The snapshot one open/refresh reads from the live authorities. */
export interface SettingsWorkspaceSnapshot {
  readonly configReadiness: 'ready' | 'stale' | 'unavailable'
  readonly rows: readonly SettingsWorkspaceRow[]
  readonly capturedAt: number
  readonly readIssue?: string
  /** The extension settings registry revision this snapshot was assembled at.
   *  It is a DERIVED presentation fact (the registry stays the authority), and
   *  it is what makes an `Extension` category member of the directory: a
   *  same-id replacement keeps the count while the revision moves, so the
   *  count alone can never prove a painted row is still current. */
  readonly extensionRevision?: number
  /** How many live extension settings rows existed at this revision. */
  readonly extensionCount?: number
}

/** The live extension settings DIRECTORY projection: the registry revision and
 *  the live row count, read synchronously and without any write. */
export interface SettingsWorkspaceExtensionDirectory {
  readonly revision: number
  readonly count: number
}

/** The read-only projection the app supplies (no shadow store, no watch). */
export interface SettingsWorkspaceSource {
  readSnapshot(): SettingsWorkspaceSnapshot
  /**
   * The LIVE extension settings directory (`SettingsRegistry.snapshot()`), read
   * synchronously before every input/mouse/render decision. It only reports the
   * in-process registry's own `{revision,count}`; it never re-reads the TUI
   * document, never writes and never becomes a second registry. Absent in
   * compositions that carry no extension settings at all.
   */
  readonly extensionDirectory?: () => SettingsWorkspaceExtensionDirectory
  /** Invoked when the user asks for a refresh (`r`): the OWNER starts the
   *  asynchronous authority read and refreshes this generation when it
   *  settles (S2/PR-B §B3.4). The panel itself never reads Host facts. */
  onRefresh?(): void
}

/** The client-local capabilities the panel consumes. */
export interface SettingsWorkspacePanelIntents {
  /**
   * The two version facts the `About` page shows. They are read ONCE per
   * workspace open on the Client side: `tui` is the bundle's own version and
   * `dsh` the installed Harness version (undefined = unreadable). Neither is
   * a Host fact and neither is derived from the other.
   */
  readonly aboutVersionFacts: {
    readonly tui: string
    readonly dsh: string | undefined
  }

  /**
   * C3: the lazily built per-open About status owner. Present = the About
   * page renders its snapshot (`aboutFactRows`) with the full fact
   * navigation/copy keyboard; absent = the legacy two-version About. The
   * controller is constructed by the command layer per workspace open; the
   * panel only reads and subscribes.
   */
  readonly aboutStatusSource?: () => import('../../app/command/about-status.ts').AboutStatusController
  /** C3: one semantic About entry (exactly one scoped snapshot refresh). */
  readonly onAboutEnter?: () => void
  /** C3: the About page left (pending About updates become no-ops). */
  readonly onAboutLeave?: () => void
  /**
   * The Plugins category is a DIRECT page entry, not an empty Rows level: the
   * app owner builds the ONE embedded Plugin Manager page lazily and returns
   * it. `onYieldNavigation` is THIS root's navigation yield: the page reports
   * the intent (Esc/Left/Shift+Tab at its list root) and the root commits the
   * focus change; it never closes the page by itself.
   */
  readonly onOpenPlugins?: (
    onYieldNavigation: () => void,
    onManageComputerUse: () => string | undefined,
  ) => EmbeddedPluginPage | undefined
  /** The lazily built Models direct page (the Settings category keeps the
   * same screen lease). `openAccount` switches this workspace to the Account
   * page when the Models list's account entry is activated. */
  readonly createModelsPage?: (
    initial: ModelsInitialView,
    openAccount: () => void,
  ) => SettingsAuthPage | undefined
  /** The lazily built Account direct page. */
  readonly createAccountPage?: (initial: AccountInitialView) => SettingsAuthPage | undefined
  /** FR5-A: one staged page for both official subagent Settings sections,
   * mounted in this workspace body under the SAME screen lease. */
  readonly createSubagentSettingsPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => EmbeddedSpecialistPage | undefined
  /** The auxiliary-model shared default and task override Detail tenant. */
  readonly createAuxiliaryModelsPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => EmbeddedSpecialistPage | undefined
  /** FR5-B: the ONE numeric page shared by the Agent-loop and Shell-execution
   *  rows, mounted in this workspace body under the SAME screen lease. SUX-01:
   *  the Agent-loop route is the inline single-value Detail tenant and takes the
   *  Root's explicit `change`/`details` entry intent. SUX-02: the Shell route is
   *  the grouped Detail tenant (two fields, one Save) entered by its explicit
   *  open. */
  readonly createHostNumericSettingsPage?: (
    kind: 'agent-loop' | 'shell-execution',
    done: () => void,
    onAuthoritativeChange: () => void,
    entry?: 'change' | 'details',
  ) => EmbeddedSpecialistPage | undefined
  /**
   * C2-R4: the ONE Web Search / Fetch settings page factory. `done` returns to
   * the Tools row that opened it; `navigateToModels` is the root's narrow
   * page-switch intent the page's credential row uses (the root retires this
   * page and mounts the EXISTING Models page with the typed initial view in the
   * SAME lease — the page never runs `/login` or touches a secret).
   */
  readonly createWebSettingsPage?: (
    done: () => void,
    navigateToModels: (initial: ModelsInitialView) => void,
  ) => EmbeddedSpecialistPage | undefined
  /**
   * C2-R5: the ONE full-screen Footer layout page factory. It returns the
   * EXISTING `FooterConfiguratorPanel` (same model/composer/save transaction)
   * mounted in this workspace's body under the SAME screen lease. `done`
   * returns to the Appearance row that opened it; `onAuthoritativeChange` asks
   * the root for a fresh row read after the page's own write really completed.
   */
  readonly createFooterConfiguratorPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => EmbeddedSpecialistPage | undefined
  /**
   * C2-R5: the ONE full-screen Keyboard shortcuts page factory. It returns the
   * EXISTING `KeybindingEditorPanel` over the ONE `KeybindingEditorController`;
   * the controller stays the write/conflict authority. `done` returns to the
   * Input & Terminal row; `onAuthoritativeChange` asks for a fresh summary.
   */
  readonly createKeybindingsPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => EmbeddedSpecialistPage | undefined
  /**
   * FR3: the ONE MCP servers page factory. It returns the per-open page over
   * the existing Settings lease; `done` returns to the Tools row that opened
   * it. There is no writable document field and no second Observation owner.
   */
  readonly createMcpServersPage?: (done: () => void) => EmbeddedSpecialistPage | undefined
  /**
   * PR-5 / MAC-09 v2: the ONE per-open Computer Use specialist page. It
   * forwards only the official CUA access port, the existing Plugin Manager
   * roster and the existing preset-default writer; `done` returns to the Tools
   * row that opened it. No second Settings lease or permission store.
   */
  readonly createComputerUsePage?: (
    done: () => void,
    openPlugins: () => void,
  ) => EmbeddedSpecialistPage | undefined
  /**
   * PR-A: the ONE `Host → Web UI` page factory. It returns the per-open page
   * over the EXISTING Web/runtime and Config writers; `done` returns to the row
   * that opened it. The page reads the current Host status itself (only on the
   * first frame that can really paint it), so the workspace snapshot starts no
   * Host RPC.
   */
  readonly createWebUiPage?: (done: () => void) => EmbeddedSpecialistPage | undefined
  /**
   * PR-B: the ONE `Host → ACP access` page factory. It returns the per-open
   * page over the EXISTING ACP runtime port and the existing
   * `acp-autostart` Config writer; `done` returns to the row that opened it.
   * The page reads the current Host status itself (only on the first frame
   * that can really paint it), so the workspace snapshot starts no Host RPC.
   */
  readonly createAcpAccessPage?: (done: () => void) => EmbeddedSpecialistPage | undefined
  /**
   * PR-3A: the ONE `General → Remote access` page factory. It returns the
   * per-open page over the EXISTING remote-access port and the existing
   * revision/generation-checked `setNetwork` Config writer; `done` returns to
   * the row that opened it. The page reads the current Host status itself
   * (only on the first frame that can really paint it), so the workspace
   * snapshot starts no Host RPC.
   */
  readonly createRemoteAccessPage?: (done: () => void) => EmbeddedSpecialistPage | undefined
  /** The companion pane detail tenant factory (same Settings lease). */
  readonly createCompanionPanePage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => EmbeddedSpecialistPage | undefined
  /** The live terminal row budget (the panel never reads the terminal itself). */
  readonly rows: () => number
  /** The live terminal column budget (the projection's width). */
  readonly columns: () => number
  readonly requestRender: () => void
  /** The ONE app-owned transient notice (never a second notice store). */
  readonly notice: () => { readonly text: string; readonly kind: 'info' | 'error' } | undefined
  /** Esc/Backspace from the outermost level (`categories`); every layout
   *  steps one level back before it can close. */
  readonly onClose: () => void
  /** Copy the exact captured source value through the app's clipboard owner. */
  readonly onCopy: (text: string) => void
  /**
   * The ONE owned write channel of a writable row. The app dispatches it
   * through its `runOwned` task entry and calls `settle` exactly once with the
   * REAL outcome (possibly synchronously — the panel commits the pending phase
   * before it hands the request over); the panel only presents it.
   */
  readonly onCommit?: (
    request: SettingsWorkspaceCommitRequest,
    settle: (outcome: SettingsWorkspaceCommitOutcome) => void,
  ) => void
  readonly daemonSetup?: DaemonSetupCapability
  readonly onDaemonSetupStatus?: DaemonSetupReadStatus
  readonly onDaemonSetupConfirm?: DaemonSetupConfirm
}

/**
 * The transient per-open editing phase. This is PRESENTATION state only: the
 * durable authority stays the ConfigPort, and no phase ever outlives the panel.
 * C2-R6: a phase of an `ext-setting:` field carries the registration token it
 * was opened for; every confirm/retry settlement is proven against it so an
 * old phase can never speak for a same-id replacement.
 */
export type SettingsWorkspaceEditPhase =
  | { readonly kind: 'browsing' }
  | {
      readonly kind: 'choosing'
      readonly field: SettingsWorkspaceWritableField
      readonly candidate: string
      readonly index: number
      /** The exact Host revision/generation captured when L2 opened. Candidate
       *  movement never changes it; Confirm dispatches only while the current
       *  row still carries the same fence. */
      readonly fence: { readonly revision?: number; readonly generation?: object }
      readonly registrationToken?: number
    }
  | {
      readonly kind: 'pending'
      readonly field: SettingsWorkspaceWritableField
      readonly requestId: number
      readonly attempted: string
      readonly registrationToken?: number
      /** The Host-config authority identity the write was admitted against.
       *  A replacement that lands before the post-write refresh must not let
       *  the old verified outcome bind to the new authority. */
      readonly authorityGeneration?: object
    }
  | {
      readonly kind: 'settled'
      readonly field: SettingsWorkspaceWritableField
      readonly requestId: number
      readonly attempted: string
      readonly outcome: SettingsWorkspaceCommitOutcome['outcome']
      readonly reason?: string
      readonly registrationToken?: number
      /** The post-write Host-config observation, captured only while the
       *  authority still matches the one the write was admitted against and
       *  the current value is the one the readback proved. */
      readonly observation?: { readonly generation: object; readonly revision?: number }
      readonly verifiedValue?: string
    }

export type SettingsLayout = 'wide' | 'medium' | 'narrow'

/** The typed deeplink pages mounted inside the ONE Settings screen lease
 *  instead of a second overlay: the two professional editors (C2-R5), the
 *  `Host → Web UI` page (PR-A) and the `Host → ACP access` page (PR-B). */
export type SettingsWorkspaceSpecialistRoute = 'footer-configurator' | 'keybindings' | 'web-ui' | 'acp-access' | 'remote-access'

/** The settlement of ONE typed deeplink page: `ok` only after the page was
 *  really created on the leased screen; a failure is the command owner's real
 *  error (never a silent row fallback). */
export type SettingsInitialSpecialistSettlement =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/** The ONE per-frame row allocation the root paints (header, metadata, rule,
 *  notice, pane header, body, action bar). Child pages receive the real
 *  content rows plus the action row and own nothing outside that grant. */
export interface SettingsChromePlan {
  readonly width: number
  readonly rows: number
  readonly layout: SettingsLayout
  readonly headerRows: number
  readonly metaRows: number
  readonly ruleRows: number
  readonly noticeRows: number
  /** The pane header is reserved INSIDE `bodyRows` (0/1), never as a second
   *  physical grant: it exists only on a multi-column frame that can still
   *  leave one real content row. */
  readonly paneHeaderRows: 0 | 1
  readonly actionRows: number
  readonly bodyRows: number
}

export interface PaintedRegion {
  /** Absolute panel row of the region's first painted line. */
  readonly top: number
  readonly rows: number
  readonly maxOffset: number
}

export interface PaneBox {
  /** Absolute panel column of the pane. */
  readonly x: number
  readonly width: number
  /** Absolute panel row of the pane's first CONTENT line. */
  readonly contentTop: number
  readonly contentRows: number
  /** The scrollable extent measured at paint. */
  readonly maxOffset: number
  /** The two independent scroll regions of an inline choice, when present. */
  readonly factRegion?: PaintedRegion
  readonly optionRegion?: PaintedRegion
}

export interface PaneBoxes {
  categories?: PaneBox
  rows?: PaneBox
  detail?: PaneBox
}

/** The absolute panel cells of ONE painted direct-page content column. */
export interface ContentBox {
  readonly x: number
  readonly top: number
  readonly width: number
  readonly rows: number
}

/** The common page surface the Models and Account direct pages expose to this
 * workspace root. The root owns the screen/lease and the category rail; the
 * page owns its body, its action bar and its last-painted hit map. */
export interface SettingsAuthPage extends Component {
  setBodyHeight(rows: number): void
  handleInput(data: string): 'handled' | 'exit' | 'open-account'
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined
  onCellPress?(x: number, y: number): void
  onCellClick?(x: number, y: number): 'handled' | 'exit' | 'open-account' | void
  /** Revoke one in-flight press when another owner claims the gesture. */
  cancelPointer?(): void
  /** The complete visible Esc affordance span of the LAST rendered frame, in
   *  this page's own content columns (undefined when it painted none). The
   *  Settings root owns the ONE physical last row and registers the pointer
   *  target from THIS span; the page never registers a second last-row owner. */
  paintedEscapeSpan?(): { readonly startCol: number; readonly endCol: number } | undefined
  /** The page's own SEMANTIC identity for a pointer gesture: the current view
   *  plus every transient phase that decides what its Esc really does. The root
   *  stores it at press and requires the same value at release, so a child
   *  repaint that leaves the bar cells unchanged can never hand a press to a
   *  different Esc outcome. */
  gestureIdentity?(): string
  /** True while a Host mutation must settle on this page: the workspace root
   *  must not dispose it from USER navigation (category rail / Back / deep
   *  link). Blocking-owner teardown still bypasses this guard. */
  pendingMutation?(): boolean
  /** Whether a bare Left may yield from the page ROOT to the Settings
   *  categories. It never admits an exit during a child modal, an auth flow
   *  or a pending mutation, and it never reads the Host or changes business
   *  state: it only answers "may the root claim this Left?". */
  canYieldFocusToNavigation?(): boolean
  invalidate(): void
  dispose(): void
}

/**
 * SUX-06B: the REAL Web-workbench grant the Root composes from ONE frame. The
 * child paints its own local List/Detail regions inside these cells; the ONE
 * physical Action Bar is a separate row that always starts at column 0 with the
 * FULL frame width (`barWidth`), never the child body width.
 */
export interface WebWorkbenchGrant {
  /** The child body columns (its own local List/Detail region). */
  readonly width: number
  /** The child body rows; the ONE physical Action Bar is NOT included. */
  readonly rows: number
  /** The complete physical last row's width. */
  readonly barWidth: number
  /** Whether the child may paint List and Detail side by side in `width`. */
  readonly allowDual: boolean
}

/** The ONE embedded specialist page surface (C2-R3/C2-R4). It is an EXISTING
 *  interactive component (the subagent allowlist picker, the Web Search / Fetch
 *  settings page): the workspace root owns the screen/lease and gives it the
 *  body grant, exactly like the Models/Account pages, but it has no exit verb
 *  of its own — its `Esc` is the page's own close, which returns to the rows
 *  through the factory's `done` callback. */
export interface EmbeddedSpecialistPage extends Component {
  handleInput(data: string): void
  /** The bounded row budget the body grant really gives it (the page's own
   *  semantic hint is the LAST of those lines). */
  setMaxRows(rows: number): void
  focused: boolean
  dispose(): void
  /** The sub-view's own name, painted in the pane header (and, with
   *  {@link breadcrumbSuffix}, in the breadcrumb trail). */
  readonly title: string
  /** The breadcrumb segment this page adds after the owning row
   *  (`Settings · <Category> · <Row> · <suffix>`). Absent = the page IS the row
   *  identity, so the row label already names it. */
  readonly breadcrumbSuffix?: string
  /** The pane-header line the root paints inside the shared body grant. The
   *  page supplies it because it owns its own column projection (the Web page
   *  names BOTH columns); absent = the root paints the single active-pane label
   *  from {@link title}. */
  paneHeader?(width: number): string
  /** C2-R5: whether a USER navigation gesture may leave this page right now
   *  (a dirty Footer draft, a Footer save in flight, a Keybinding query/detail/
   *  recorder/mutation). A refusal never blocks a forced workspace teardown. */
  blocksParentNavigation?(): boolean
  /** C2-R5: whether the page holds a grant that has not been painted yet (a
   *  resize or a sub-view transition). The root forwards only the real Esc
   *  until that frame paints; pointer gestures are refused outright. */
  grantAwaitingPaint?(): boolean
  /** The complete visible Esc affordance span of the LAST rendered frame, in
   *  this page's own content columns (undefined when it painted none). The
   *  Settings root owns the ONE physical last row and registers the pointer
   *  target from THIS span. */
  paintedEscapeSpan?(): { readonly startCol: number; readonly endCol: number } | undefined
  /** The page's own SEMANTIC identity for a pointer gesture (view + the
   *  transient phases its Esc really acts on), re-proved at the release. */
  gestureIdentity?(): string
  /** PR-D: whether a pointer press may arm against the CURRENT painted frame.
   *  A Host/configuration observation change that has landed without repainting
   *  makes the previous frame's bar cells stale even though no paint is
   *  pending; such a press must not be recorded. Pages without this admission
   *  keep their previous behavior. */
  pointerFrameCurrent?(): boolean
  /**
   * The NON-Esc last-row spans the page's own Action Bar really painted, with
   * an opaque page-owned intent id. The Root owns the physical row (it paints
   * it, and Esc stays the Root's single target): these spans DELEGATE to the
   * page through {@link activateBarSpan} at release. The spans are in the
   * page's own content columns of the LAST rendered frame; a span the layout
   * dropped is absent, so a pointer target is never invented.
   */
  paintedBarSpans?(): readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[]
  /** Invoke one delegated last-row intent (the id came from
   *  {@link paintedBarSpans} of the same frame). */
  activateBarSpan?(id: string): void
  /**
   * SUX-01/02: the ONE guarded parent-navigation seam of a numeric Detail
   * TENANT hosted inside the real Detail pane. It answers `allow`
   * when nothing local would be lost, or `refuse` when the page keeps the keys
   * (a raw input, a disclosure, a pending write) or opened its OWN question —
   * in which case it invokes the captured continuation only after the user
   * explicitly leaves. It never navigates or writes by itself.
   */
  requestParentLeave?(target: SpecialistParentLeaveTarget, leave: () => void): 'allow' | 'refuse'
  /**
   * SUX-06B/SUX-07: the shared Adaptive Workbench's ONE real body/bar grant for
   * THIS frame (the Web Search / Fetch page and the MCP servers page). Every
   * other specialist keeps its existing `setMaxRows` budget.
   */
  setWebWorkbenchGrant?(grant: WebWorkbenchGrant): void
  /** SUX-06B/SUX-07: the mounted workbench's current LOCAL region. The Root
   *  routes Tab and pointer focus between the rail and this region. */
  webWorkbenchRegion?(): 'list' | 'detail'
  /**
   * SUX-08: whether THIS page's current sub-view is the Adaptive Workbench
   * projection (the Computer Use Applications view or its ONE dangerous
   * confirmation). The Root reads it live from the mounted page and keeps no
   * second local view state; absent = the row-id projection.
   */
  embeddedWorkbenchActive?(): boolean
  /**
   * SUX-08: a workbench's LOCAL rail Back. `true` means the page returned to
   * its own parent view inside the SAME instance (no dispose, remount or extra
   * read); `false`/absent keeps the existing workbench close path.
   */
  leaveEmbeddedWorkbench?(): boolean
  /**
   * SUX-06B/SUX-07: whether a USER parent navigation may retire the workbench
   * right now. The page owns this answer from its local region and phases: a
   * saving write, an active choice/action, or a visible unknown outcome refuses;
   * a clean browse or a truly read-only Detail allows the normal parent path.
   */
  webWorkbenchBlocksParentNavigation?(): boolean
  /** SUX-06B/SUX-07: whether the Root may move the keyboard from the workbench
   *  LIST to the visible Categories rail without retiring the mounted page.
   *  Only the untouched list root may yield; a saving row or the active Detail
   *  keeps it. */
  webWorkbenchCanYieldToRail?(): boolean
  /**
   * SUX-07: whether the workbench's CURRENT sub-view must occupy the whole body
   * (the MCP configuration form and every risk confirmation). The Root then
   * paints no rail/list/detail background and publishes no target outside the
   * child. The shared Web page never requires it.
   */
  workbenchRequiresFullWidth?(): boolean
  /** Revoke one in-flight body press when another owner claims the gesture. */
  cancelPointer?(): void
}

/** The exact destination one USER parent navigation asks for: typed captured
 *  identity (category + row + focus level), never a row index or old cell. */
export interface SpecialistParentLeaveTarget {
  readonly categoryId: SettingsWorkspaceCategoryId
  readonly rowId: SettingsWorkspaceRowId | undefined
  readonly focus: SettingsWorkspaceFocus
}

/** One pane the current frame actually paints: its level and absolute geometry.
 *  Hidden panes of the two-pane medium projection simply have no entry. */
export interface PaneLayout {
  readonly page: SettingsWorkspacePage
  readonly x: number
  readonly width: number
}

export interface HitTarget {
  readonly kind: 'category' | 'row' | 'pane' | 'change' | 'details' | 'retry' | 'manage' | 'option' | 'confirm' | 'cancel' | 'about-action' | 'bar-escape' | 'bar-open' | 'bar-details' | 'bar-span' | 'daemon-setup' | 'bar-setup'
  /** The stable identity: a category id, a row id, the pane name, a candidate
   *  value or the button verb. */
  readonly id: string
  /** Absolute panel row of the painted cell. */
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

/** The ONE physical last-row Action Bar a render produced: its painted line and,
 *  when the Esc affordance was FULLY visible, its unpainted cell span (the ONE
 *  pointer geometry — never re-derived from the painted ANSI string). */
export interface PaintedBarLine {
  readonly line: string
  readonly span?: { readonly startCol: number; readonly endCol: number }
  /** The painted OPEN hint's cell span (rail state): the pointer analogue of
   *  Enter/Right. Present only when every hint of that verb painted in full. */
  readonly openSpan?: { readonly startCol: number; readonly endCol: number }
  /** The painted `Details [?]` hint's cell span (the scoped secondary
   *  disclosure of the selected single-value row). Only a caller that really
   *  admits that segment gets it. */
  readonly detailsSpan?: { readonly startCol: number; readonly endCol: number }
  readonly setupSpans?: readonly { readonly id: 'open' | 'confirm' | 'done'; readonly startCol: number; readonly endCol: number }[]
}

/** One painted Detail action. A button publishes a hit target ONLY when the
 *  frame really painted it inside the pane width. */
export interface DetailButton {
  readonly verb: 'change' | 'details' | 'retry' | 'manage' | 'confirm' | 'cancel' | 'daemon-setup'
  readonly text: string
  /** The identity the painted button acts on: the candidate it commits, or the
   *  selected row it belongs to. It is the painted hit target's id. */
  readonly id: string
}

export interface DetailRegionProjection {
  readonly lineStart: number
  readonly rows: number
  readonly maxOffset: number
}

export interface DetailProjection {
  readonly lines: readonly string[]
  readonly content: readonly string[]
  readonly viewport: number
  readonly buttons: readonly { readonly button: DetailButton; readonly startCol: number; readonly row: number }[]
  /** The candidate rows the choice projection really painted, as offsets inside
   *  the granted viewport: only these may publish an `option` hit target. */
  readonly optionRows: readonly { readonly value: string; readonly line: number; readonly endCol: number }[]
  readonly factRegion?: DetailRegionProjection
  readonly optionRegion?: DetailRegionProjection
  /** Whether this frame paints the selected candidate's identity-bearing head. */
  readonly confirmCandidateVisible: boolean
}
