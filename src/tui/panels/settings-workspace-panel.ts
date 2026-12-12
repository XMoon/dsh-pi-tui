/**
 * Phase 3B / B2-A — the fullscreen Settings workspace panel.
 *
 * ONE client-local component owns the whole read-only Settings surface: the
 * three-level `categories → rows → detail` navigation shared by EVERY width,
 * the responsive projection that only decides how many panes of the current
 * level are visible (wide three columns, medium two, narrow one), the per-open
 * selection and scroll state, and the last-painted mouse hit map.
 * It is the layout ROOT of the temporary Settings alt screen
 * (`TuiApp.openSettingsWorkspace`), so every key arrives on its own
 * {@link SettingsWorkspacePanel.handleInput} and every click on the alt
 * screen's `onCellPress`/`onCellClick` is re-proved against the cells this
 * component actually painted.
 *
 * The panel owns NO configuration authority: its rows are a detached read
 * projection assembled by the `/settings` command from the existing ConfigPort /
 * DisplayState / presentation-preference readers. Every editable row (see
 * {@link SettingsWorkspaceWritableField}) is a request through the existing
 * `onCommit` intent; the writer behind that intent stays the ONE existing
 * authority of its field, so the panel never applies, persists or re-reads a
 * value itself. Every other setting stays a read projection of its own
 * authority. Configuration rows expose no copy verb at all:
 * their `value` is read-only presentation, and there is no replacement copy
 * entry for a configuration field. About's `c`/`C` copy About's OWN facts
 * (runtime, Session identity, statistics, performance, Context) — never a
 * configuration row's value. Plugin Manager Diagnostics and the Models/Account
 * pages keep their own business copy.
 * @module @xmoon76/dsh-pi-tui/tui/panels/settings-workspace-panel
 */

import {
  Key,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import { formatKeyId } from '../keybindings/hints.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow, renderActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import { paintActionSpan } from '../presentation/action-ink.ts'
import { sanitizeDisplayText } from '../presentation/terminal-text.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'
import { pickWelcomeWhaleVariant, renderWelcomeWhaleLines, WELCOME_WHALE_WIDTH } from '../components/welcome-whale.ts'
import { aboutFactRows, serializeAboutStatus as serializeAboutStatusOf, type AboutFact, type AboutStatusView } from '../../domain/status/about.ts'
import type { ModelsInitialView, ModelsPageExit, ModelsWorkspacePage } from './models-workspace-page.ts'
import type { AccountInitialView, AccountWorkspacePage } from './account-workspace-page.ts'
import type { EmbeddedPluginPage, PluginWorkspaceView } from '../plugin-manager/workspace.ts'
import type { OnboardingIntent } from '../../runtime/config-port.ts'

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
  | 'web-settings'
  | 'approval'
  | 'default-permission'
  | 'subagent-settings'
  | 'agent-loop'
  | 'shell-execution'
  | 'session-log-upload'
  | 'local-shell-sandbox'
  | 'footer-mode'
  | 'footer-configurator'
  | 'keyboard-shortcuts'
  | 'mcp-servers'
  | 'computer-use'
  | `ext-setting:${string}`

/** The prefix that separates a dynamic extension-setting row from the static
 *  workspace ids: the ONE dynamic row shape the panel activates. */
const EXTENSION_SETTING_ROW_PREFIX = 'ext-setting:'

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
  | 'theme' | 'display-preset' | 'visual-tools' | 'web-autostart' | 'startup-backend'
  | 'acp-autostart'
  | 'icon-style' | 'expand' | 'thinking'
  | 'progress-updates' | 'response-style'
  | 'busy-enter' | 'git-attribution'
  | 'home-end-keys' | 'fullscreen' | 'wheel-scroll-lines'
  | 'notification-mode' | 'notification-method' | 'terminal-progress'
  | 'approval' | 'default-permission' | 'local-shell-sandbox'
  | 'session-log-upload'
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
  readonly onboarding?: BackendOnboardingStage
  /** C2-R3/C2-R4: the ONE row that opens an embedded SPECIALIST page inside
   *  this same workspace body (the existing subagent allowlist picker, the Web
   *  Search / Fetch settings page). It is a presentation seam only — no
   *  document field, no writer, no second lease. A row without it never has a
   *  specialist page. */
  readonly specialist?:
    | 'subagent-settings' | 'web-settings' | 'footer-configurator' | 'keybindings' | 'mcp-servers'
    | 'computer-use' | 'agent-loop-settings' | 'shell-execution-settings' | 'web-ui' | 'acp-access'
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
  readonly onboarding?: OnboardingIntent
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
  readonly followUp?: { readonly kind: 'daemon-setup' }
    | { readonly kind: 'onboarding-service'; readonly stage: BackendOnboardingStage }
    | { readonly kind: 'onboarding-exit'; readonly backend: 'direct' | 'daemon'; readonly revision: number; readonly generation: object }
}

export interface BackendOnboardingStage {
  readonly kind: 'runtime-direct' | 'runtime-daemon' | 'service'
  readonly revision: number
  readonly generation: object
}
export type DaemonSetupAction = 'install-enable' | 'install-only' | 'autostart'
export type DaemonSetupChoice = DaemonSetupAction | 'keep' | 'later'
type SetupChoice = DaemonSetupChoice | 'choose-daemon' | 'choose-direct' | 'keep-direct'
export type DaemonSetupCapability =
  | { readonly profile: string; readonly choices: readonly { readonly id: DaemonSetupChoice; readonly label: string }[]; readonly risk: readonly string[] }
  | { readonly reason: string }
export type DaemonSetupStep =
  | { readonly verb: 'install' | 'enable'; readonly outcome: 'reported'; readonly result: {
    readonly code: number
    readonly stdout: string
    readonly stderr: string
  } }
  | { readonly verb: 'install' | 'enable'; readonly outcome: 'unknown' }
  | { readonly verb: 'install' | 'enable'; readonly outcome: 'not-attempted'; readonly reason: string }
export type DaemonSetupConfirm = (choice: DaemonSetupAction, settle: (steps: readonly DaemonSetupStep[], reason?: string) => void, onboarding?: BackendOnboardingStage) => void

type DaemonSetupPhase =
  | { kind: 'choosing'; selected: SetupChoice; riskSeen: Set<number>; riskWidth?: number }
  | { kind: 'pending'; saving?: true; steps?: readonly DaemonSetupStep[] }
  | { kind: 'settled'; steps: readonly DaemonSetupStep[]; failure?: string }
  | { kind: 'unavailable' }

interface DaemonSetupVisit {
  readonly origin: 'rows' | 'detail' | 'startup'
  readonly onboarding?: BackendOnboardingStage
  phase: DaemonSetupPhase
}

/** The row's commit status as the Detail pane paints it: the status WORD, its
 *  semantic tone and the explanation kept separate, so only the word takes the
 *  token (design language §3.2 / role 9). */
interface SettingsCommitStatus {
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
  /** The live terminal row budget (the panel never reads the terminal itself). */
  readonly rows: () => number
  /** The live terminal column budget (the projection's width). */
  readonly columns: () => number
  readonly requestRender: () => void
  /** The ONE app-owned transient notice (never a second notice store). */
  readonly notice: () => { readonly text: string; readonly kind: 'info' | 'error' } | undefined
  /** Esc/Backspace from the outermost level (`categories`); every layout
   *  steps one level back before it can close. */
  readonly onClose: (reason?: 'onboarding-exit') => void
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
  readonly onDaemonSetupConfirm?: DaemonSetupConfirm
}

/**
 * The transient per-open editing phase. This is PRESENTATION state only: the
 * durable authority stays the ConfigPort, and no phase ever outlives the panel.
 * C2-R6: a phase of an `ext-setting:` field carries the registration token it
 * was opened for; every confirm/retry settlement is proven against it so an
 * old phase can never speak for a same-id replacement.
 */
type SettingsWorkspaceEditPhase =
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

type SettingsLayout = 'wide' | 'medium' | 'narrow'

/** The typed deeplink pages mounted inside the ONE Settings screen lease
 *  instead of a second overlay: the two professional editors (C2-R5), the
 *  `Host → Web UI` page (PR-A) and the `Host → ACP access` page (PR-B). */
export type SettingsWorkspaceSpecialistRoute = 'footer-configurator' | 'keybindings' | 'web-ui' | 'acp-access'

/** The settlement of ONE typed deeplink page: `ok` only after the page was
 *  really created on the leased screen; a failure is the command owner's real
 *  error (never a silent row fallback). */
export type SettingsInitialSpecialistSettlement =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/** The strict row each typed deeplink page belongs to. The command layer
 *  validates the pair before it leases the screen; the panel never guesses. */
export const SETTINGS_SPECIALIST_ROUTE_ROW: Readonly<Record<SettingsWorkspaceSpecialistRoute, SettingsWorkspaceRowId>> = {
  'footer-configurator': 'footer-configurator',
  keybindings: 'keyboard-shortcuts',
  'web-ui': 'web-ui',
  'acp-access': 'acp-access',
}

/** The ONE per-frame row allocation the root paints (header, metadata, rule,
 *  notice, pane header, body, action bar). Child pages receive the real
 *  content rows plus the action row and own nothing outside that grant. */
interface SettingsChromePlan {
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

interface PaintedRegion {
  /** Absolute panel row of the region's first painted line. */
  readonly top: number
  readonly rows: number
  readonly maxOffset: number
}

interface PaneBox {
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

interface PaneBoxes {
  categories?: PaneBox
  rows?: PaneBox
  detail?: PaneBox
}

/** The absolute panel cells of ONE painted direct-page content column. */
interface ContentBox {
  readonly x: number
  readonly top: number
  readonly width: number
  readonly rows: number
}

/** Whether two content boxes describe the SAME painted cells. */
function sameContentBox(left: ContentBox | undefined, right: ContentBox | undefined): boolean {
  return left !== undefined && right !== undefined
    && left.x === right.x
    && left.top === right.top
    && left.width === right.width
    && left.rows === right.rows
}

/** Whether one terminal cell belongs to the painted content column. */
function contentBoxContains(box: ContentBox, x: number, y: number): boolean {
  return x >= box.x && x < box.x + box.width && y >= box.top && y < box.top + box.rows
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
interface PaneLayout {
  readonly page: SettingsWorkspacePage
  readonly x: number
  readonly width: number
}

interface HitTarget {
  readonly kind: 'category' | 'row' | 'pane' | 'change' | 'details' | 'retry' | 'manage' | 'option' | 'confirm' | 'cancel' | 'about-action' | 'bar-escape' | 'bar-open' | 'bar-details' | 'bar-span' | 'daemon-setup' | 'onboarding' | 'bar-setup'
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
interface PaintedBarLine {
  readonly line: string
  readonly span?: { readonly startCol: number; readonly endCol: number }
  /** The painted OPEN hint's cell span (rail state): the pointer analogue of
   *  Enter/Right. Present only when every hint of that verb painted in full. */
  readonly openSpan?: { readonly startCol: number; readonly endCol: number }
  /** The painted `Details [?]` hint's cell span (the scoped secondary
   *  disclosure of the selected single-value row). Only a caller that really
   *  admits that segment gets it. */
  readonly detailsSpan?: { readonly startCol: number; readonly endCol: number }
  readonly setupSpans?: readonly { readonly id: 'open' | 'onboarding' | 'confirm' | 'done'; readonly startCol: number; readonly endCol: number }[]
}

/** The id every painted Esc affordance carries: it names the ONE semantic this
 *  root accepts (replay the current Esc ladder). */
const BAR_ESCAPE_ID = 'escape'
/** The id the painted rail OPEN hint carries: it replays the Enter ladder. */
const BAR_OPEN_ID = 'open'
/** The id the painted `Details [?]` hint carries: it replays the scoped `?`
 *  disclosure of the selected single-value row (never a forward Enter). */
const BAR_DETAILS_ID = 'details'
/** The ActionBar's OWN target kinds. EVERY gate that treats the physical last
 *  row as one bar gesture must use this predicate: the wheel-cancel rule and
 *  the root-owned release branch previously listed the kinds by hand, so a new
 *  bar kind could be half-wired (press armed, wheel cancel and release blind). */
const isActionBarTargetKind = (kind: HitTarget['kind']): boolean =>
  kind === 'bar-escape' || kind === 'bar-open' || kind === 'bar-details' || kind === 'bar-span' || kind === 'bar-setup'
/** The painted forward hints that replay the Enter ladder: the category rail's
 *  open/focus entry and the Rows level's truthful row action. Only a hint that
 *  the LAST frame really painted whole becomes a pointer target; a dropped one
 *  publishes no geometry. */
const BAR_OPEN_HINTS: readonly string[] = [
  'Right open', 'Enter open', 'Enter/Right focus',
  'Right choose', 'Enter choose', 'Right change', 'Enter change',
  'Right details', 'Enter details',
]
/** The painted scoped-disclosure hint of the selected single-value row. It is
 *  the pointer analogue of the page-local `?` key, never of Enter. */
const BAR_DETAILS_HINTS: readonly string[] = ['Details [?]']

/** One painted Detail action. A button publishes a hit target ONLY when the
 *  frame really painted it inside the pane width. */
interface DetailButton {
  readonly verb: 'change' | 'details' | 'retry' | 'manage' | 'confirm' | 'cancel' | 'daemon-setup' | 'onboarding'
  readonly text: string
  /** The identity the painted button acts on: the candidate it commits, or the
   *  selected row it belongs to. It is the painted hit target's id. */
  readonly id: string
}

interface DetailRegionProjection {
  readonly lineStart: number
  readonly rows: number
  readonly maxOffset: number
}

interface DetailProjection {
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

/** The TEN category ids that always exist, in their visible order. `extensions`
 *  is deliberately NOT a member: it is the ONE conditional category, appended
 *  by {@link SettingsWorkspacePanel.currentCategoryOrder} only while the
 *  extension settings registry has live rows. This is the ONE fixed order
 *  every projection, keyboard path and hit map reads. */
const FIXED_CATEGORY_ORDER = [
  'about', 'general', 'models', 'account', 'agent', 'appearance',
  'conversation', 'input-terminal', 'tools', 'plugins',
] as const satisfies readonly SettingsWorkspaceCategoryId[]

const CATEGORY_LABELS: Record<SettingsWorkspaceCategoryId, string> = {
  about: 'About',
  // PR-A: the USER-visible title is `Host`; the internal category id stays
  // `general` (serialization, ordering and every route keep speaking it).
  general: 'Host',
  models: 'Models',
  account: 'Account',
  agent: 'Agent',
  appearance: 'Appearance',
  conversation: 'Conversation',
  'input-terminal': 'Input & Terminal',
  tools: 'Tools',
  plugins: 'Plugins',
  extensions: 'Extensions',
}

/** Whether one category is a direct content page. */
function isDirectCategory(category: SettingsWorkspaceCategoryId): category is SettingsWorkspaceDirectCategoryId {
  return category === 'about' || category === 'models' || category === 'account' || category === 'plugins'
}

/** The typed guard for a painted category id. It answers only "is this a
 *  category id at all"; whether the id is SELECTABLE right now is decided by
 *  {@link SettingsWorkspacePanel.isSelectableCategory} against the LIVE
 *  directory, because `extensions` is conditional. */
function isCategoryId(id: string): id is SettingsWorkspaceCategoryId {
  return id === 'extensions' || (FIXED_CATEGORY_ORDER as readonly string[]).includes(id)
}

/** The typed guard for a painted legacy pane id (a hit target never casts). */
function isWorkspacePage(id: string): id is SettingsWorkspacePage {
  return id === 'categories' || id === 'rows' || id === 'detail'
}

/** The typed guard for a painted row id (a hit target never casts). The ONE
 *  dynamic shape is the `ext-setting:` prefix; whether such a row is really
 *  ACTIVATABLE is decided separately, against the current snapshot. */
function isWorkspaceRowId(id: string): id is SettingsWorkspaceRowId {
  return id === 'theme'
    || id === 'icon-style'
    || id === 'display-preset'
    || id === 'expand'
    || id === 'thinking'
    || id === 'progress-updates'
    || id === 'response-style'
    || id === 'busy-enter'
    || id === 'git-attribution'
    || id === 'home-end-keys'
    || id === 'fullscreen'
    || id === 'wheel-scroll-lines'
    || id === 'notification-mode'
    || id === 'notification-method'
    || id === 'terminal-progress'
    || id === 'visual-tools'
    || id === 'web-ui'
    || id === 'startup-backend'
    || id === 'web-settings'
    || id === 'approval'
    || id === 'default-permission'
    || id === 'subagent-settings'
    || id === 'agent-loop'
    || id === 'shell-execution'
    || id === 'session-log-upload'
    || id === 'acp-access'
    || id === 'local-shell-sandbox'
    || id === 'footer-mode'
    || id === 'footer-configurator'
    || id === 'keyboard-shortcuts'
    || id === 'mcp-servers'
    || id === 'computer-use'
    || id.startsWith(EXTENSION_SETTING_ROW_PREFIX)
}

/** The registry id behind one dynamic extension row (`ext-setting:<id>`). */
function extensionSettingIdOf(rowId: SettingsWorkspaceRowId): string {
  return rowId.slice(EXTENSION_SETTING_ROW_PREFIX.length)
}

const WIDE_CATEGORY_WIDTH = 22
const WIDE_ROWS_WIDTH = 42
/** The medium projection's leading categories column (L0 only). */
const MEDIUM_CATEGORY_WIDTH = 22
/** The medium projection's leading rows column (L1/L2). */
const MEDIUM_ROWS_WIDTH = 40
const COLUMN_GAP = 2

/**
 * The Settings workspace's own FIXED keys. They are surface-local, own no
 * keymap action and are therefore NOT rebindable (design language §7.1): the
 * handler and the Action Bar hint read the SAME constant, so the advertised key
 * can never drift from the accepted one. Making them rebindable would land with
 * the keybinding contract, and the hint would then switch to `componentKeymap`.
 */
const SETTINGS_LOCAL_KEYS = { refresh: 'r', copy: 'c', setup: 's' } as const
/** The Settings workspace's fixed region-key labels: this leased screen owns
 *  them (they are not remappable Host actions), so the labels come from the
 *  key-label authority instead of a hand-written chord spelling. */
const SETTINGS_REGION_LABELS = {
  forward: formatKeyId(Key.tab),
  backward: formatKeyId(Key.shift(Key.tab)),
} as const
const CHOICE_CONFIRM_HINT: ActionBarSegment = { text: 'Enter confirm', priority: 7 }
const CHOICE_BACK_HINT: ActionBarSegment = { text: 'Back [Esc]', short: 'Back', priority: 8 }

/** The minimum column count of the two-column (medium) projection. */
export const SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS = 76
/** The minimum column count of the three-column (wide) projection. */
const WIDE_MIN_COLUMNS = 108

/** The frozen responsive breakpoints of THIS component (not a project rule). */
function layoutForWidth(width: number): SettingsLayout {
  if (width >= WIDE_MIN_COLUMNS) return 'wide'
  if (width >= SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS) return 'medium'
  return 'narrow'
}

/**
 * The elastic Categories rail width of a WIDE frame: the frame's real integer
 * cell grant buys at most 8 extra cells, one per completed 10-column step past
 * the 120-column wide base. This is RAIL WIDTH ONLY — a pure projection of the
 * live width. It never classifies a frame, reads focus/Host/current content or
 * decides whether a child may split: medium/narrow/full-width layouts express
 * their own real allocation through their existing branches.
 */
function wideCategoryWidth(width: number): number {
  return WIDE_CATEGORY_WIDTH + Math.min(8, Math.floor(Math.max(0, width - 120) / 10))
}

/**
 * The ONE per-frame row allocation, in the frozen §4.4 priority order: the
 * Action Bar and the Header are granted first, then the BODY keeps at least one
 * real row (from three terminal rows on), then the optional notice (rows>=6,
 * body>=2 after it) and freshness/scope metadata (rows>=8, body>=3 after it).
 * The decorative rule is LAST: it is granted only when the body would still
 * keep three real rows, so decoration never crowds out readable content.
 *
 * Every projection paints at most ONE rule, above its body. The pane header is
 * not an extra grant: `paneHeaderRows` is reserved INSIDE `bodyRows`, so a
 * multi-column frame spends its first body row on the header and leaves
 * `bodyRows - paneHeaderRows` real content rows.
 *
 * The inline-choice phase is NOT an input: the same width/height/notice grant
 * applies while browsing and while choosing, so entering or leaving a choice
 * never moves the root chrome. The choice body consumes the SAME real grant.
 */
function planSettingsChrome(
  width: number,
  rows: number,
  noticeLive: boolean,
): SettingsChromePlan {
  const safeRows = Math.max(1, Math.floor(rows))
  const layout = layoutForWidth(width)
  const headerRows = safeRows >= 2 ? 1 : 0
  const actionRows = 1
  // Rows the body could use once the mandatory chrome is granted.
  const base = Math.max(0, safeRows - headerRows - actionRows)
  // §4.4: the notice keeps the body at two rows; the metadata keeps it at three.
  const noticeRows = safeRows >= 6 && noticeLive && base - 1 >= 2 ? 1 : 0
  const metaRows = safeRows >= 8 && base - noticeRows - 1 >= 3 ? 1 : 0
  const bodyWithoutRules = base - noticeRows - metaRows
  const ruleRows = bodyWithoutRules >= 5 ? 1 : 0
  const bodyRows = Math.max(0, bodyWithoutRules - ruleRows)
  const paneHeaderRows: 0 | 1 = layout !== 'narrow' && bodyRows >= 2 ? 1 : 0
  return {
    width,
    rows: safeRows,
    layout,
    headerRows,
    metaRows,
    ruleRows,
    noticeRows,
    paneHeaderRows,
    actionRows,
    bodyRows,
  }
}

/** Whether two chrome plans allocate the SAME rows. The pointer hit maps of
 *  every projection derive from this allocation alone, so a repaint that keeps
 *  it is benign for a pending press while ANY change is a gesture boundary. */
function sameChromeRows(left: SettingsChromePlan | undefined, right: SettingsChromePlan): boolean {
  return left !== undefined
    && left.width === right.width
    && left.rows === right.rows
    && left.headerRows === right.headerRows
    && left.metaRows === right.metaRows
    && left.ruleRows === right.ruleRows
    && left.noticeRows === right.noticeRows
    && left.paneHeaderRows === right.paneHeaderRows
    && left.actionRows === right.actionRows
    && left.bodyRows === right.bodyRows
}

/** The physical projection of ONE chrome plan: `bodyTop` is the first granted
 *  body row, a granted pane header occupies it, and `contentRows` are the real
 *  content rows left below. Every root-level paint and hit decision derives
 *  from these values, so the direct and legacy projections cannot drift. */
function chromeGeometry(plan: SettingsChromePlan): {
  readonly bodyTop: number
  readonly contentTop: number
  readonly contentRows: number
} {
  const bodyTop = plan.headerRows + plan.metaRows + plan.ruleRows + plan.noticeRows
  return {
    bodyTop,
    contentTop: bodyTop + plan.paneHeaderRows,
    contentRows: Math.max(0, plan.bodyRows - plan.paneHeaderRows),
  }
}

/** Truncate one rendered line to the pane width and pad it with plain spaces. */
function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clamped = truncateToWidth(text, width, '…', false)
  const padding = width - visibleWidth(clamped)
  return padding > 0 ? clamped + ' '.repeat(padding) : clamped
}

/** Pad a body projection to its granted viewport so the frame never under-paints. */
function padBody(lines: string[], viewport: number, width: number): string[] {
  while (lines.length < viewport) lines.push(fit('', width))
  return lines.slice(0, viewport)
}

/** Keep the selected index inside its viewport with the smallest rebase. */
function rebaseOffset(offset: number, selected: number, count: number, viewport: number): number {
  if (viewport <= 0) return 0
  let next = offset
  if (selected < next) next = selected
  if (selected >= next + viewport) next = selected - viewport + 1
  const max = Math.max(0, count - viewport)
  return Math.min(Math.max(0, next), max)
}

/** Clamp a user-authored scroll offset without pulling the selection back. */
function clampOffset(offset: number, count: number, viewport: number): number {
  if (viewport <= 0) return 0
  return Math.min(Math.max(0, offset), Math.max(0, count - viewport))
}

/**
 * The Detail display projection of arbitrary source text: complete terminal
 * sequences and unknown control bytes are stripped (the display boundary), but
 * the MEANINGFUL whitespace controls are made visible as `\n` / `\r` / `\t`,
 * other controls as `\xNN`, and a literal backslash as `\\`. The projection is
 * therefore AMBIGUITY-FREE — a raw newline and a literal `\n` can never render
 * identically — while the raw copy source stays the untouched DTO value.
 */
function escapedPhysicalLine(text: string): string {
  const stripped = stripTerminalSequences(text)
  let out = ''
  for (const character of stripped) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return out
}

function freshnessText(
  row: SettingsWorkspaceRow,
  readiness: SettingsWorkspaceSnapshot['configReadiness'],
): string {
  switch (row.freshness) {
    case 'runtime':
      return 'Runtime now · live Client state'
    case 'ready':
      return 'Ready · on-open snapshot'
    case 'last-known':
      return readiness === 'unavailable'
        ? 'Last-known value · backend unavailable'
        : 'Last-known value · reconnecting'
    case 'unavailable':
      return 'Unavailable — no authoritative config document'
    case 'read-error':
      return 'Read error — the configuration document could not be read'
  }
}

/**
 * The Settings workspace component. Constructed per open with the live read
 * source; `dispose()` only retires local interaction state (there are no
 * timers or listeners to release).
 */
export class SettingsWorkspacePanel implements Component {
  private snapshot: SettingsWorkspaceSnapshot
  /** The ONE selected category. `About` is the default home of the workspace. */
  private categoryId: SettingsWorkspaceCategoryId = 'about'
  /** The selected row of the LEGACY configuration categories; a direct page
   *  (About/Models/Account/Plugins) has no row at all. */
  private rowId: SettingsWorkspaceRowId | undefined
  /** The extension settings registry revision/count the LIVE directory was last
   *  observed at. It is the currentness fence of the conditional `Extensions`
   *  category: a same-id re-registration keeps the COUNT and moves only the
   *  revision, so a count comparison alone can never prove the painted row is
   *  still current. */
  private directoryRevision = 0
  private directoryCount = 0
  /** The category order of the CURRENT directory (the fixed nine, plus
   *  `extensions` while the registry has live rows). Rebuilt only when the
   *  directory really changes. */
  private effectiveCategoryOrder: readonly SettingsWorkspaceCategoryId[] = FIXED_CATEGORY_ORDER
  /** Set by a directory change and cleared only by a COMPLETED frame that was
   *  composed against the still-current directory. While set, no key other
   *  than Esc and no pointer/wheel gesture may dispatch. */
  private directoryAwaitingPaint = false
  /** The ONE navigation focus state: the three legacy levels plus the direct
   *  page content. A new open starts on the category rail (or on the About
   *  content in a narrow terminal, which has no room for a rail). */
  private focus: SettingsWorkspaceFocus = 'categories'
  private categoryOffset = 0
  private rowOffset = 0
  private detailOffset = 0
  /** The About page's own scroll offset (presentation only: it never carries
   *  business state and it survives a switch away from About). */
  private aboutOffset = 0
  /** The About page's scrollable extent at the last paint. */
  private aboutScrollExtent = 0
  /**
   * C3: the About page's SELECTED SEMANTIC FACT (the row the `↑/↓`/`c`
   * keyboard operates on), skipped past section headers and the whale. It is
   * an id, never a physical row: a resize rewraps rows but keeps the fact.
   */
  private aboutSelectedFactId: string | undefined
  /** Whether the keyboard selection is on the About `Refresh context` action
   *  instead of a fact. Enter only fires the action while this is true AND the
   *  action is in the painted viewport; an ordinary fact is inert. */
  private aboutActionSelected = false
  /** The fact rows painted by the LAST About frame (the selection and copy
   *  operate on THIS captured revision's ids). */
  private paintedAboutFacts: readonly AboutFact[] = []
  /** The whale+header physical rows painted above the first fact row in the
   *  last frame (selection reveal subtracts them). */
  private paintedAboutHeaderRows = 0
  /** The C3 About controller subscription of THIS open (acquired lazily on
   *  the first About paint; released in dispose). */
  private aboutUnsubscribe: (() => void) | undefined
  /** The About ACTION targets collected by the LAST content render, in
   *  COLUMN rows (translated to panel rows by the direct-page painter):
   *  `copy-all` and `refresh`. Ordinary fact rows publish no target. */
  private paintedAboutTargets: readonly { readonly columnRow: number; readonly id: string; readonly startCol: number; readonly endCol: number }[] = []
  /** The exact IMMUTABLE About view the last frame painted. A copy gesture is
   *  refused unless this is still the controller's current snapshot: every
   *  publication allocates a new view, so OBJECT IDENTITY (not the epoch)
   *  distinguishes Loading from Ready inside one read — the epoch is shared by
   *  both publications, and an epoch check would copy an unpainted Ready
   *  snapshot from a frame that still shows Loading. */
  private paintedAboutView: AboutStatusView | undefined
  /** The ids the LAST completed About frame really painted in-view (the
   *  NON-consuming keyboard-activation record — `takePaintedAboutTargets`
   *  empties the click-target list, never this). */
  private paintedAboutActionIds: ReadonlySet<string> = new Set()
  /** The facts whose physical row span INTERSECTED the last painted viewport.
   *  This is the ONLY grant for the keyboard `c`: a fact that scrolled out of
   *  the frame has no value the user is reading, so `c` is inert for it. */
  private paintedAboutVisibleFactIds: ReadonlySet<string> = new Set()
  /** The whale variant of THIS open's About page: picked once per open, like
   *  the Welcome card picks one per process. */
  private readonly aboutWhaleVariant = pickWelcomeWhaleVariant()
  private paintedTargets: readonly HitTarget[] = []
  private paintedPanes: PaneBoxes = {}
  private paintedViewport = 1
  /** The state version a press must still match at release: every navigation,
   *  refresh or focus change bumps it, so a gesture that spans a data or page
   *  change is refused instead of acting on the newer snapshot. */
  private revision = 0
  private pressedGesture: {
    readonly target: HitTarget
    readonly revision: number
    readonly focus: SettingsWorkspaceFocus
    readonly categoryId: SettingsWorkspaceCategoryId
    /** The LIVE terminal geometry at press time. A resize is a gesture boundary
     *  by itself: the repaint that bumps {@link revision} is only SCHEDULED by
     *  the resize, so a release arriving before it must still be refused. */
    readonly columns: number
    readonly rows: number
    /** The hosted child page's own state identity at press time. The page can
     *  change its view/target set from a KEY the root forwards without moving
     *  the root's projection or content box (Details -> List at a wide width),
     *  so the root revision alone cannot fence that gesture. */
    readonly childIdentity: string
  } | undefined
  /** The last selection index AND viewport height each list was rebased
   *  against: the wheel may scroll a list so its selection leaves the viewport,
   *  so only a SELECTION or VIEWPORT change (never a plain repaint) may pull it
   *  back — while a real shrink must reveal the selection again. */
  private lastCategoryIndex = -1
  private lastRowIndex = -1
  private lastCategoryViewport = -1
  private lastRowViewport = -1
  /** The last painted geometry: a terminal resize between a press and its
   *  release must refuse the gesture even when the target's own geometry is
   *  unchanged (the plan's "sizes changed ⇒ reject"). */
  private lastRenderWidth = -1
  private lastRenderRows = -1
  /** Facts from the current painted projection, used to grant choice actions. */
  private paintedChoiceCandidateVisible = false
  private paintedEnterConfirm = false
  private confirmationWarningRead = false
  private paintedChoiceNavigation = false
  private paintedChoiceFactScroll = false
  private paintedRevision = -1
  private chrome: SettingsChromePlan | undefined
  private disposed = false
  /** The ONE transient editing phase of THIS open workspace (presentation
   *  only; the durable authority stays the ConfigPort). */
  private editPhase: SettingsWorkspaceEditPhase = { kind: 'browsing' }
  /** The per-open commit identity: a settlement that does not match the live
   *  request is refused (a superseded or post-close result can never repaint). */
  private editRequestId = 0
  private daemonSetup: DaemonSetupVisit | undefined
  private paintedSetupCandidate = false
  private setupRanges: { choice: SetupChoice; start: number; end: number }[] = []
  /** The lazily built embedded Plugin Manager page (ONE instance per open,
   *  kept across Categories/content focus changes until the category really
   *  changes or this workspace is disposed). */
  private pluginPage: EmbeddedPluginPage | undefined
  /** The candidate viewport offset of the choice projection. */
  private choiceOffset = 0
  /** The candidate index/viewport/WIDTH the choice list was last rebased against. */
  private lastChoiceIndex = -1
  private lastChoiceViewport = -1
  private lastChoiceWidth = -1
  private readonly source: SettingsWorkspaceSource
  private readonly intents: SettingsWorkspacePanelIntents
  /** C2-R3: the ONE transient embedded specialist page (the existing subagent
   *  allowlist picker). It exists only between an explicit Manage/Enter on its
   *  row and the picker's own `done`/this workspace's teardown; it never
   *  survives a category change, and it owns no settings authority. */
  private specialistPage: EmbeddedSpecialistPage | undefined
  private specialistRow: SettingsWorkspaceRowId | undefined
  /** SUX-06B: the ONE real initiating level of the mounted Web workbench. It is
   *  captured BEFORE `enterDetail` moves the focus to the Detail seat, so the
   *  child's own Esc and the rail Back return to the level the user came from. */
  private webReturnLevel: 'rows' | 'detail' | undefined
  /** SUX-08: the REAL initiating level of the Computer Use Overview tenant. The
   *  page's own Back retires the instance and returns HERE (Tools Rows for a
   *  Plugin-origin entry; the pre-existing Detail preview otherwise). */
  private cuaReturnLevel: 'rows' | 'detail' | undefined
  /** C2-R5: the typed deeplink page the FIRST real body grant consumes. The
   *  factory is invoked only after the workspace screen lease exists, never in
   *  this constructor. It is cleared before the factory call, so a synchronous
   *  callback cannot mount the page twice. */
  private pendingInitialSpecialist: {
    readonly rowId: SettingsWorkspaceRowId
    readonly specialist: SettingsWorkspaceSpecialistRoute
  } | undefined
  /** PR-5: an in-lease Plugin Manager → Tools · Computer Use navigation,
   *  consumed at the START of the next frame (before the direct projection is
   *  chosen) so the retired Plugin page cannot be painted by the old frame. */
  private pendingComputerUseNavigation: {
    readonly pluginPage: EmbeddedPluginPage
    readonly categoryId: SettingsWorkspaceCategoryId
    readonly view: import('../plugin-manager/workspace.ts').PluginWorkspaceView
    readonly width: number
    readonly rows: number
    readonly notice: string | undefined
    readonly cardValue: string | undefined
    readonly focus: SettingsWorkspaceFocus
  } | undefined
  /** The ONE command-facing settlement of the typed deeplink: it resolves on
   *  the frame that really mounts the page (or on a failure/teardown), so the
   *  command can return a REAL error instead of a silent row fallback. */
  private readonly initialSpecialistSettlement: Promise<SettingsInitialSpecialistSettlement>
  private resolveInitialSpecialist: ((result: SettingsInitialSpecialistSettlement) => void) | undefined
  /** The panel cells the LAST specialist frame granted the picker, and the
   *  press identity a release must still match. */
  private paintedSpecialistBox: ContentBox | undefined
  /** SUX-01/02: the mounted numeric Detail tenant's local last line (its own
   *  Action Bar). It becomes this frame's ONE physical last row at x=0, exactly
   *  like a full-width hosted page's own bar. */
  private tenantBarLine: string | undefined
  private specialistPressed: {
    readonly x: number
    readonly y: number
    readonly columns: number
    readonly rows: number
    readonly revision: number
    readonly box: ContentBox
  } | undefined
  /** SUX-07: the last painted workbench's full-width requirement. A live change
   *  (form/risk enter or leave) alters the whole frame projection; until that
   *  frame paints, only the real Esc may act. */
  private paintedWorkbenchFullWidth: boolean | undefined
  /** The active Models/Account direct page (at most one). */
  private authPage: SettingsAuthPage | undefined
  private authPageCategory: 'models' | 'account' | undefined
  /** The last painted content area (panel coordinates) for mouse translation.
   *  It covers the About page and the direct pages alike: the root owns ONE
   *  content box and ONE press map for the whole right column. */
  private paintedContentBox: ContentBox | undefined
  /** The root-level identity of one press inside the content area: a resize, a
   *  root state change OR a chrome change that moves the content box (an App
   *  notice) between press and release refuses the gesture even when the page
   *  has not repainted yet. */
  private contentPressed: {
    readonly x: number
    readonly y: number
    readonly columns: number
    readonly rows: number
    readonly revision: number
    /** The content box the press was admitted against. */
    readonly box: ContentBox
  } | undefined

  constructor(
    source: SettingsWorkspaceSource,
    intents: SettingsWorkspacePanelIntents,
    /** The re-entry selection (S2/PR-B §B3.4): the Web Settings launch restores
     *  this Workspace with its own row focused, never the default category. */
    options?: {
      readonly initialRowId?: SettingsWorkspaceRowId
      readonly initialOnboarding?: true
      readonly initialCategory?: SettingsWorkspaceCategoryId
      readonly initialModelsView?: ModelsInitialView
      readonly initialAccountView?: AccountInitialView
      /** C2-R5: a typed deeplink page, valid ONLY together with the exact
       *  `initialRowId` {@link SETTINGS_SPECIALIST_ROUTE_ROW} names. */
      readonly initialSpecialist?: SettingsWorkspaceSpecialistRoute
    },
  ) {
    let settleInitialSpecialist!: (result: SettingsInitialSpecialistSettlement) => void
    this.initialSpecialistSettlement = new Promise(resolve => { settleInitialSpecialist = resolve })
    this.resolveInitialSpecialist = settleInitialSpecialist
    this.source = source
    this.intents = intents
    this.snapshot = source.readSnapshot()
    this.initializeDirectory(this.snapshot)
    this.rowId = this.firstRowOf(this.categoryId)
    if (options?.initialRowId !== undefined) {
      const target = this.snapshot.rows.find(row => row.id === options.initialRowId)
      if (target !== undefined) {
        this.categoryId = target.category
        this.rowId = target.id
        this.focus = 'rows'
      }
    } else if (options?.initialCategory !== undefined) {
      if (this.isSelectableCategory(options.initialCategory)) {
        this.categoryId = options.initialCategory
        // The `/plugins` deep link lands with the keyboard on the Plugin List
        // (not on the rail): its ONE Settings lease paints the page on the first
        // real frame and starts on the list, never on a resumed install.
        this.focus = options.initialCategory === 'plugins' ? 'content' : 'categories'
      } else {
        // A stale internal request for the CONDITIONAL category (the registry
        // lost its rows before this open) never paints an empty Extensions
        // page: it falls back to the stable first-party neighbour.
        this.categoryId = 'plugins'
        this.focus = 'categories'
      }
    } else if (options?.initialModelsView !== undefined) {
      // A Models deeplink IS the Models category.
      this.categoryId = 'models'
      this.focus = 'categories'
    } else if (options?.initialAccountView !== undefined) {
      // An Account deeplink IS the Account category.
      this.categoryId = 'account'
      this.focus = 'categories'
    }
    if (options?.initialModelsView !== undefined) this.mountModelsPage(options.initialModelsView)
    else if (options?.initialAccountView !== undefined) this.mountAccountPage(options.initialAccountView)
    else if (options?.initialRowId === undefined && options?.initialCategory === undefined) {
      // The About default: a narrow terminal has no room for a rail AND a
      // content column, so the About content owns the first frame there.
      if (layoutForWidth(this.intents.columns()) === 'narrow') this.focus = 'content'
    }
    // A deeplink owns the CONTENT focus: its page is the whole answer.
    if (options?.initialModelsView !== undefined || options?.initialAccountView !== undefined) {
      this.focus = 'content'
    }
    // C2-R5: the typed deeplink is consumed by the FIRST real body grant in
    // render(), never here — this constructor runs BEFORE the screen lease, and a
    // page may start Host/controller IO only inside the leased frame.
    if (options?.initialSpecialist !== undefined
      && options.initialRowId === SETTINGS_SPECIALIST_ROUTE_ROW[options.initialSpecialist]) {
      this.pendingInitialSpecialist = {
        rowId: options.initialRowId,
        specialist: options.initialSpecialist,
      }
    }
    if (this.pendingInitialSpecialist === undefined) this.settleInitialSpecialist({ ok: true })
    if (options?.initialOnboarding === true && this.selectedRow()?.onboarding !== undefined) {
      this.openDaemonSetup(this.selectedRow()!.onboarding, true)
    }
    // C3: subscribe THIS panel to the per-open About owner. The subscription
    // only schedules a repaint (the panel never reads during it); the
    // semantic `enter()` is the command layer's explicit post-mount hook.
    if (this.intents.aboutStatusSource !== undefined) {
      const controller = this.intents.aboutStatusSource()
      this.aboutUnsubscribe = controller.subscribe(() => {
        if (this.disposed) return
        this.bumpRevision()
        this.intents.requestRender()
      })
    }
  }

  // ── the conditional extension-settings directory ─────────────────────────

  /**
   * Seed the directory from the CONSTRUCTOR snapshot. A source without
   * `extensionDirectory` (unit tests, historical compositions) contributes
   * only what its snapshot really stated, so no Extensions category is invented.
   */
  private initializeDirectory(snapshot: SettingsWorkspaceSnapshot): void {
    this.directoryRevision = snapshot.extensionRevision ?? 0
    this.directoryCount = snapshot.extensionCount ?? 0
    this.effectiveCategoryOrder = this.directoryCount > 0
      ? [...FIXED_CATEGORY_ORDER, 'extensions']
      : FIXED_CATEGORY_ORDER
  }

  /** The LIVE directory the source reports right now. Without a directory
   *  source the constructor snapshot stays the (static) answer. */
  private liveDirectory(): SettingsWorkspaceExtensionDirectory {
    const directory = this.source.extensionDirectory
    if (directory === undefined) {
      return { revision: this.directoryRevision, count: this.directoryCount }
    }
    return directory()
  }

  /** The category order of the CURRENT directory: the nine fixed ids, plus
   *  `extensions` while the extension settings registry has live rows. */
  private currentCategoryOrder(): readonly SettingsWorkspaceCategoryId[] {
    return this.effectiveCategoryOrder
  }

  /** Whether one category is SELECTABLE in the CURRENT directory. `extensions`
   *  is a type member but only a directory member while the registry has live
   *  rows; a painted id of a spent frame is never selectable. */
  private isSelectableCategory(category: SettingsWorkspaceCategoryId): boolean {
    return this.currentCategoryOrder().includes(category)
  }

  /**
   * Reconcile the conditional `Extensions` directory with the live registry
   * BEFORE any input/mouse/render decision dispatches. It is a synchronous
   * in-process projection (the registry is the authority), so an equal
   * `{revision,count}` costs one comparison and changes nothing.
   *
   * A real change is a pointer/keyboard boundary: the pressed gesture and the
   * last-painted hit map are revoked, the snapshot is re-read, the selected row
   * is re-anchored on a live row of its category, and the frame is fenced until
   * a paint composed against the CURRENT directory completes.
   */
  private syncExtensionDirectory(): boolean {
    const live = this.liveDirectory()
    if (live.revision === this.directoryRevision && live.count === this.directoryCount) return false
    // The repair basis is captured BEFORE the re-read: the selected row's
    // owner/token are LOCAL values of this transition (never a stored group
    // cursor), so `applyDirectory` can tell a surviving setting from a
    // re-registered id and a surviving owner group from an unloaded one.
    const previous = this.selectedRow()
    const next = this.source.readSnapshot()
    this.snapshot = next
    // The frame is planned from the SNAPSHOT (its rows and its directory are
    // one read): adopting the live count here would paint a directory whose
    // rows the re-read did not describe.
    this.applyDirectory(next.extensionRevision ?? 0, next.extensionCount ?? 0, previous)
    this.bumpRevision()
    this.intents.requestRender()
    return true
  }

  /** Commit one directory generation: the order, the revoked grants and the
   *  selection repair of the CURRENT snapshot.
   *
   *  A registry change invalidates the PAINTED FRAME — never a business state
   *  the change did not touch. The frame fence is unconditional; the selection
   *  and the transient edit are repaired only where they really stopped being
   *  valid. An unrelated `setValue()`/register/unload therefore keeps an open
   *  candidate choice and the user's scroll position. A VANISHED selection is
   *  different: it retires the open choice AND the pending/settled
   *  presentation that belonged to it (the app-owned write keeps settling, but
   *  it must not keep the new selection's keys locked or paint its late result
   *  on it). */
  private applyDirectory(
    revision: number,
    count: number,
    previous: SettingsWorkspaceRow | undefined,
  ): void {
    this.directoryRevision = revision
    this.directoryCount = count
    this.effectiveCategoryOrder = count > 0
      ? [...FIXED_CATEGORY_ORDER, 'extensions']
      : FIXED_CATEGORY_ORDER
    // The old frame's grants die with the directory change: a press recorded
    // against the previous registry generation can never complete against a
    // same-shaped target of the new one.
    this.cancelPointerOwners()
    this.paintedTargets = []
    this.directoryAwaitingPaint = true
    // The rail's rebase caches are LAYOUT sentinels, not cursors: a changed
    // directory length must re-reveal the selection on the next paint.
    this.lastCategoryIndex = -1
    this.lastCategoryViewport = -1
    let selectionInvalid = false
    if (!this.isSelectableCategory(this.categoryId)) {
      // The registry emptied under the selected Extensions category: the ONE
      // stable first-party neighbour takes the selection, the rail takes the
      // keyboard, and NOTHING is installed/enabled/removed by this recovery.
      this.categoryId = 'plugins'
      this.focus = 'categories'
      selectionInvalid = true
    }
    // The selected row must still exist in the CURRENT snapshot. A row that a
    // re-registered owner dropped is never kept by id alone.
    const selected = this.snapshot.rows.find(row => row.id === this.rowId && row.category === this.categoryId)
    if (selected === undefined) {
      // The selected row vanished. When its OWNER still contributes rows, the
      // SAME plugin group keeps the page and lands on its new first row; when
      // the whole group is gone the first live group takes over (its own first
      // row), and the page returns to that group's Rows level.
      const previousOwner = this.categoryId === 'extensions' ? previous?.extensionOwner : undefined
      const ownerRow = previousOwner === undefined
        ? undefined
        : this.snapshot.rows.find(row => row.category === 'extensions' && row.extensionOwner === previousOwner)
      if (ownerRow !== undefined) {
        this.rowId = ownerRow.id
        if (this.focus === 'detail') this.focus = 'rows'
      } else {
        this.rowId = this.firstRowOf(this.categoryId)
        if (this.categoryId === 'extensions' && this.rowId !== undefined) this.focus = 'rows'
      }
      selectionInvalid = true
    } else if (previous !== undefined
      && selected.extensionRegistrationToken !== previous.extensionRegistrationToken) {
      // The same row id was RE-REGISTERED (HMR). The id is not a setting
      // identity: keep the row selected (it exists) but retire every transient
      // presentation and UI acknowledgement that belonged to the old record.
      this.rowId = selected.id
      selectionInvalid = true
    }
    if (selectionInvalid) {
      // The selected row/registration is GONE: its transient choice, its
      // pending/settled presentation and both list offsets belonged to it. A
      // pending/settled WRITE is app-owned and keeps settling through the
      // command/Registry owner, but the UI must not keep the old task's lock or
      // acknowledgement: the current selection may already be another owner's
      // row, and a late settlement must never paint on it. Dropping the phase
      // also bumps the request identity, so `settlePending` refuses the late
      // result while the writer still reports its real outcome (health/diag).
      this.discardTransientEdit()
      this.rowOffset = 0
      this.detailOffset = 0
      return
    }
    // The selection survived: only the candidate IDENTITIES may have moved (a
    // contribution list can grow or shrink under an open choice). Re-anchor the
    // choice on its VALUE and leave the scroll positions alone.
    this.reanchorChoice()
  }

  /** Retire the transient edit PRESENTATION of the current selection. A pending
   *  write is NOT cancelled: its owner keeps settling it, it simply has no row
   *  left to paint on, and its late settlement finds no matching request id. */
  private discardTransientEdit(): void {
    this.clearDaemonSetup()
    if (this.editPhase.kind === 'browsing') return
    this.editPhase = { kind: 'browsing' }
    this.choiceOffset = 0
    this.editRequestId += 1
  }

  /** Keep the open candidate choice on the SAME candidate identity after a
   *  source re-read: a candidate whose source is gone drops the choice instead
   *  of painting a confirm that can no longer dispatch it; a moved candidate
   *  keeps its highlight. A non-choosing phase is untouched. */
  private reanchorChoice(): void {
    const phase = this.editPhase
    if (phase.kind !== 'choosing') return
    const options = this.snapshot.rows.find(row => row.edit?.field === phase.field)?.edit?.options ?? []
    const index = options.findIndex(option => option.value === phase.candidate)
    if (index < 0) this.editPhase = { kind: 'browsing' }
    else if (index !== phase.index) {
      this.editPhase = {
        kind: 'choosing',
        field: phase.field,
        candidate: phase.candidate,
        index,
        fence: phase.fence,
        ...phase.registrationToken === undefined ? {} : { registrationToken: phase.registrationToken },
      }
    }
  }

  /** Adopt a freshly read snapshot WITHOUT re-reading it. A snapshot source
   *  without a live directory keeps the constructor's directory (a historical
   *  composition has no registry to observe). */
  private adoptSnapshot(next: SettingsWorkspaceSnapshot): void {
    if (this.source.extensionDirectory === undefined) {
      this.snapshot = next
      return
    }
    const revision = next.extensionRevision ?? this.directoryRevision
    const count = next.extensionCount ?? this.directoryCount
    if (revision === this.directoryRevision && count === this.directoryCount) {
      this.snapshot = next
      return
    }
    const previous = this.selectedRow()
    this.snapshot = next
    this.applyDirectory(revision, count, previous)
    this.bumpRevision()
  }

  /** Publish (or keep withholding) the directory grant of the frame just
   *  painted. The frame counts as composed against the CURRENT registry only if
   *  the directory did not move while it was being rendered — a registration
   *  that lands inside a render callback makes THIS frame stale, so it keeps the
   *  fence and schedules the next one. */
  private settleDirectoryFence(painted: SettingsWorkspaceExtensionDirectory): void {
    if (!this.directoryAwaitingPaint) return
    const live = this.liveDirectory()
    if (live.revision !== painted.revision || live.count !== painted.count) {
      this.intents.requestRender()
      return
    }
    this.directoryAwaitingPaint = false
  }

  /**
   * Mount the Models direct page. The page instance is the OWNER of its view,
   * draft and watch; the root only mounts it once and disposes it when the
   * category really changes.
   */
  private mountModelsPage(initial: ModelsInitialView): void {
    if (this.authPageCategory === 'models') return
    if (this.authPageCategory !== undefined) this.closeAuthPage()
    const page = this.intents.createModelsPage?.(initial, () => this.switchToAccountContent())
    if (page === undefined) return
    // The factory may run a synchronous callback that already changed the
    // selection: a page built for a superseded selection must never be
    // mounted (it would start a second Host watch for a page nobody sees).
    if (this.disposed || this.categoryId !== 'models') {
      page.dispose()
      return
    }
    this.authPage = page
    this.authPageCategory = 'models'
  }

  /** Mount the Account direct page. */
  private mountAccountPage(initial: AccountInitialView): void {
    if (this.authPageCategory === 'account') return
    if (this.authPageCategory !== undefined) this.closeAuthPage()
    const page = this.intents.createAccountPage?.(initial)
    if (page === undefined) return
    if (this.disposed || this.categoryId !== 'account') {
      page.dispose()
      return
    }
    this.authPage = page
    this.authPageCategory = 'account'
  }

  /**
   * The Models page's account row asks the root to switch to the Account
   * content. The switch is IDEMPOTENT: a second request for the same category
   * never builds a second page and never starts a second Host watch.
   */
  private switchToAccountContent(): void {
    if (this.authPageHasPendingMutation()) return
    if (this.categoryId === 'account' && this.authPageCategory === 'account') {
      this.focus = 'content'
      this.bumpRevision()
      this.intents.requestRender()
      return
    }
    this.selectCategory('account', 'content')
  }

  /**
   * C2-R4: the ONE narrow page-switch intent the Web settings page's credential
   * row uses. The Web page never runs `/login` and never touches a secret: it
   * asks the ROOT to mount the EXISTING Models page on the typed initial view
   * (the `DEEPSEEK_API_KEY` reference, or its exact clear target) in the SAME
   * workspace lease.
   *
   * Order is load-bearing:
   *  1. retire the Web page FIRST — its input/hit grants and its instance die
   *     before any other page can exist;
   *  2. commit the navigation state synchronously (category, content focus,
   *     row/detail/choice/pointer);
   *  3. mount the Models page with the CALLER'S initial view. Never call
   *     `selectCategory('models', 'content')` first: on a wide frame that
   *     mounts `{view:'list'}` and the real deeplink would then be ignored by
   *     the already-mounted guard, opening the wrong page.
   */
  private navigateWebCredentialToModels(initial: ModelsInitialView): void {
    if (this.disposed) return
    // The intent belongs to the LIVE Web page: a callback captured by a retired
    // page (an Esc, a category change, the teardown) can never switch the
    // workspace after the fact.
    if (this.specialistRow !== 'web-settings') return
    if (!this.isSelectableCategory('models')) return
    // Never drop a Host credential mutation another page still owns.
    if (this.authPageHasPendingMutation()) return
    if (this.categoryId === 'about') this.intents.onAboutLeave?.()
    this.closeSpecialist()
    this.categoryId = 'models'
    this.focus = 'content'
    this.rowId = undefined
    this.rowOffset = 0
    this.detailOffset = 0
    this.resetChoice()
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.specialistPressed = undefined
    if (this.authPageCategory !== undefined && this.authPageCategory !== 'models') this.closeAuthPage()
    this.mountModelsPage(initial)
    this.bumpRevision()
    this.intents.requestRender()
  }

  private syncAuthPageBody(): void {
    const page = this.authPage
    if (page === undefined) return
    const plan = planSettingsChrome(
      this.intents.columns(),
      this.intents.rows(),
      this.intents.notice() !== undefined,
    )
    // The child is rendered into the body grant + the ONE physical action row:
    // its own pinned bar is the semantic source of the root bar, and its body
    // must match what renderContentColumn really paints.
    page.setBodyHeight(Math.max(1, chromeGeometry(plan).contentRows + plan.actionRows))
  }

  private authPageHasPendingMutation(): boolean {
    return this.authPage?.pendingMutation?.() === true
  }

  /** Close the direct page for USER navigation only when no Host mutation is
   *  still owned by it. */
  private closeAuthPageForNavigation(): boolean {
    if (this.authPageHasPendingMutation()) return false
    this.closeAuthPage()
    return true
  }

  private closeAuthPage(): void {
    const page = this.authPage
    this.authPage = undefined
    this.authPageCategory = undefined
    this.paintedContentBox = undefined
    this.contentPressed = undefined
    page?.dispose()
  }

  /** Repaint ONE row with facts an authority changed BETWEEN snapshot reads
   *  (S2/PR-B §B3.4): the Web read cycle changed only its OWN row, so the TUI
   *  settings document is NOT read again — a workspace surface keeps its ONE
   *  guarded document read (B2-A). The CALLER owns the facts; the panel stores
   *  no authority of its own. */
  refreshRow(rowId: SettingsWorkspaceRowId, facts: SettingsWorkspaceRowFacts): void {
    if (this.disposed) return
    const index = this.snapshot.rows.findIndex(row => row.id === rowId)
    if (index < 0) return
    this.snapshot = {
      ...this.snapshot,
      rows: this.snapshot.rows.map((row, at) => at === index ? { ...row, ...facts } : row),
    }
    this.bumpRevision()
    this.intents.requestRender()
  }

  // ── rendering ────────────────────────────────────────────────────────────

  /**
   * Revoke the ENTIRE transient ACP edit intent for ONE writable field after
   * that row's Host authority changed (a Connection generation change). This
   * covers EVERY transient phase — `choosing`, `pending` and `settled`
   * (including a stale `Retry save`) — so no old-Host selection, pending ack or
   * retry can ever be confirmed into a write against another Host. It reuses the
   * ONE existing lifecycle primitive (`discardTransientEdit`, which bumps the
   * request identity so a late settlement/confirm is inert) instead of inventing
   * a second state. A `pending` write is NOT cancelled: its app-owned writer
   * keeps settling and reporting health/diagnostics; only its UI presentation is
   * retired. The user re-enters the edit against the new authority.
   */
  invalidateChoice(field: SettingsWorkspaceWritableField): void {
    if (this.disposed) return
    const phase = this.editPhase
    if (phase.kind === 'browsing' || phase.field !== field) return
    this.discardTransientEdit()
    this.bumpRevision()
    this.intents.requestRender()
  }

  render(width: number): string[] {
    // The conditional `Extensions` directory is reconciled BEFORE the chrome is
    // planned: a frame must never be composed against a membership the input
    // and pointer fences already consider stale.
    this.syncExtensionDirectory()
    const paintedDirectory: SettingsWorkspaceExtensionDirectory = {
      revision: this.directoryRevision,
      count: this.directoryCount,
    }
    const lines = this.paintFrame(width)
    this.settleDirectoryFence(paintedDirectory)
    return lines
  }

  /** The hosted page's projection this frame really painted. The Root compares
   *  it with the page's LIVE projection before admitting any new key/pointer
   *  gesture: a Computer Use Overview↔Applications switch, a risk full-width
   *  transition or an MCP full-width form changes the painted surface even when
   *  the focus/width/row allocation stay identical. */
  private paintedEmbeddedProjection: 'tenant' | 'workbench' | 'workbench-fullwidth' | 'body' | undefined
  /** The projection the current paintFrameCore actually CHOSE, recorded at the
   *  post-mount/pre-compose seam (not before deferred consumes, not after the
   *  child render). */
  private composedEmbeddedProjection: 'tenant' | 'workbench' | 'workbench-fullwidth' | 'body' | undefined

  /** SUX-08: the live projection discriminator of the mounted page. The page
   *  owns the sub-mode; the Root derives only the projection. */
  private liveEmbeddedProjection(): 'tenant' | 'workbench' | 'workbench-fullwidth' | 'body' | undefined {
    if (this.specialistPage === undefined) return undefined
    if (this.webWorkbenchActive()) return this.workbenchLiveFullWidth() ? 'workbench-fullwidth' : 'workbench'
    return this.detailTenantActive() ? 'tenant' : 'body'
  }

  /** Compose ONE complete frame (the caller owns the directory sync/fence). */
  private paintFrame(width: number): string[] {
    // The stamp is the projection paintFrameCore really chose at its post-mount/
    // pre-compose seam. A mismatch with the live projection after the child
    // render means this frame was composed for the previous projection; it is
    // fenced for input and ONE coherent repaint is requested.
    this.composedEmbeddedProjection = undefined
    const lines = this.paintFrameCore(width)
    this.paintedEmbeddedProjection = this.composedEmbeddedProjection
    if (this.specialistPage !== undefined && this.paintedEmbeddedProjection !== undefined
      && this.paintedEmbeddedProjection !== this.liveEmbeddedProjection()) {
      this.intents.requestRender()
    }
    return lines
  }

  private paintFrameCore(width: number): string[] {
    const liveRows = this.intents.rows()
    // A terminal resize is a gesture boundary: a press recorded against the old
    // geometry must not resolve against the new one, even when the target's own
    // cells did not move (the plan's "sizes changed ⇒ reject").
    if (this.lastRenderWidth >= 0 && (this.lastRenderWidth !== width || this.lastRenderRows !== liveRows)) {
      this.bumpRevision()
    }
    this.lastRenderWidth = width
    this.lastRenderRows = liveRows
    // PR-5: a Plugin Manager → Computer Use switch is a same-lease navigation.
    // It must be committed BEFORE `direct` is chosen: `direct` would otherwise
    // still describe the retired Plugins category and paint the closed page.
    this.consumeComputerUseNavigation()
    const direct = this.paintsDirectPage(width)
    const plan = planSettingsChrome(
      width,
      liveRows,
      this.intents.notice() !== undefined,
    )
    // A paint whose ROW ALLOCATION really changed is the same gesture boundary
    // as an unrepainted chrome change: the previous frame's press identity no
    // longer describes this frame, even when the pressed target's own cells
    // happen to be identical (an App notice can take the rule row while leaving
    // contentTop/contentRows untouched). A benign repaint with the same
    // allocation keeps the pending press.
    if (!sameChromeRows(this.chrome, plan)) {
      this.bumpRevision()
      this.cancelPointerOwners()
    }
    this.chrome = plan
    // Snapshot what THIS frame really shows, so the root can tell whether a later
    // focus/layout change has painted yet (narrow paints one region at a time).
    this.paintedLayout = plan.layout
    this.paintedFocus = this.focus
    this.paintedChoiceCandidateVisible = false
    this.paintedEnterConfirm = false
    this.paintedChoiceNavigation = false
    this.paintedChoiceFactScroll = false
    this.paintedSetupCandidate = false
    // C2-R5: the typed deeplink is consumed on THIS first real frame, BEFORE the
    // direct/legacy projection is chosen. A stale/degraded snapshot that no
    // longer carries the row (or selects a direct category) therefore fails and
    // settles the command's promise instead of waiting forever.
    this.consumeInitialSpecialist()
    // The projection THIS frame composes is fixed AFTER every deferred mount
    // consume and BEFORE the projection branch: the child render must not change
    // it again.
    this.composedEmbeddedProjection = this.liveEmbeddedProjection()
    // A child's painted body box/bar belongs to ONE frame: a frame that does not
    // really host a page body must not keep the previous frame's grant.
    this.paintedSpecialistBox = undefined
    this.tenantBarLine = undefined
    if (direct) {
      // The content column is on screen: the SELECTED page must exist. A page
      // the rail selected without creating it is created now — once, and only
      // on a frame that really paints at least one content row (an invisible
      // column never starts a Host page/read).
      const contentVisible = chromeGeometry(plan).contentRows > 0
      if (contentVisible && !this.directContentPainted) this.ensureDirectPageMounted()
      this.directContentPainted = contentVisible
      // The Plugin Manager projects its OWN responsive column set inside this
      // workspace; every other direct category keeps the shared rail + content
      // projection.
      return this.categoryId === 'plugins' ? this.renderPluginDirectPage(plan) : this.renderDirectPage(plan)
    }
    // The legacy projection paints no content column: the content box and its
    // press map belong to the direct layout alone.
    this.directContentPainted = false
    this.paintedContentBox = undefined
    // C2-R3: the embedded specialist page (the existing subagent allowlist
    // picker) owns the WHOLE body of this same workspace: it is not a direct
    // category, so it must be decided before the legacy panes project. While
    // it is mounted its hit map is the picker's own last-painted geometry and
    // the rows/detail panes publish nothing.
    // SUX-01/02/04 EXCEPTION: a Detail TENANT (numeric/Subagent/Web UI) is
    // hosted INSIDE the real Detail pane of the normal projection, so it keeps
    // painting the parent rail and Rows. It never takes this full-width route.
    // SUX-06B: the mounted Web Search / Fetch page is the ONE Adaptive
    // Workbench: it keeps the REAL Categories rail beside its own local
    // List/Detail projection under the SAME lease, header and physical bar.
    if (this.webWorkbenchActive()) return this.renderWebWorkbench(plan)
    if (this.specialistPage !== undefined && !this.detailTenantActive()) return this.renderSpecialistPage(plan)
    const lines: string[] = []
    const targets: HitTarget[] = []
    const panes: PaneBoxes = {}
    if (plan.headerRows === 1) lines.push(...this.renderHeader(plan))
    if (plan.metaRows === 1) lines.push(this.renderMetadata(plan))
    if (plan.ruleRows === 1) lines.push(color.border('─'.repeat(Math.max(1, plan.width))))
    if (plan.noticeRows === 1) lines.push(this.renderNotice(plan))
    if (plan.bodyRows > 0) lines.push(...this.renderBody(plan, chromeGeometry(plan).bodyTop, targets, panes))
    if (this.detailTenantActive() && this.tenantBarLine === undefined) this.paintTenantBarOnly(plan.width)
    this.paintedPanes = panes
    if (plan.actionRows === 1) {
      if (this.detailTenantActive()) {
        // The tenant's OWN bar is the ONE physical last row of this frame: it is
        // installed from column 0 (never offset by the Detail pane), padded to
        // the full width, and its own painted spans are the only bar geometry.
        lines.push(fit(this.tenantBarLine ?? '', plan.width))
        const page = this.specialistPage
        const escape = page?.paintedEscapeSpan?.()
        if (escape !== undefined) targets.push(this.barEscapeTarget(lines.length - 1, escape))
        for (const span of page?.paintedBarSpans?.() ?? []) {
          targets.push({ kind: 'bar-span', id: span.id, row: lines.length - 1, startCol: span.startCol, endCol: span.endCol })
        }
      } else {
        const bar = this.renderActionBar(plan)
        lines.push(bar.line)
        if (bar.span !== undefined) targets.push(this.barEscapeTarget(lines.length - 1, bar.span))
        // The PAINTED open hint is a real pointer route on the single-pane frames:
        // it replays the Enter ladder, so a pointer-only journey can leave the
        // category rail without a keyboard step.
        if (bar.openSpan !== undefined) {
          targets.push({ kind: 'bar-open', id: BAR_OPEN_ID, row: lines.length - 1, startCol: bar.openSpan.startCol, endCol: bar.openSpan.endCol })
        }
        // The scoped secondary disclosure of the selected single-value row: it
        // replays the page-local `?`, never the forward Enter ladder.
        for (const span of bar.setupSpans ?? []) {
          targets.push({ kind: 'bar-setup', id: span.id, row: lines.length - 1, startCol: span.startCol, endCol: span.endCol })
        }
        if (bar.detailsSpan !== undefined) {
          targets.push({ kind: 'bar-details', id: BAR_DETAILS_ID, row: lines.length - 1, startCol: bar.detailsSpan.startCol, endCol: bar.detailsSpan.endCol })
        }
      }
    }
    this.paintedTargets = targets
    this.paintedPanes = panes
    this.paintedRevision = this.revision
    return lines.slice(0, plan.rows)
  }

  /**
   * Whether the current category/level paints the DIRECT layout (the category
   * rail plus one real content page) instead of the legacy L0/L1/L2 panes.
   * A narrow terminal keeps the single-column category list: it has no room
   * for a rail AND a content column, so the list stays the only projection
   * until the user enters a page.
   */
  private paintsDirectPage(width: number): boolean {
    if (!isDirectCategory(this.categoryId)) return false
    return !(layoutForWidth(width) === 'narrow' && this.focus === 'categories')
  }

  /**
   * Whether the last painted frame showed the direct content column. The
   * column's APPEARANCE is the moment the selected page must exist: a narrow
   * rail that selected a category without creating the (then invisible) page
   * needs it created as soon as the column is really on screen.
   */
  private directContentPainted = false

  /**
   * Create the selected direct page when its content column is about to be
   * painted and the page does not exist yet. It runs on the layout TRANSITION
   * only: a mounted page is never rebuilt, and a category the user merely
   * browsed in a narrow rail never starts a Host watch before its column is
   * on screen.
   */
  private ensureDirectPageMounted(): void {
    if (this.categoryId === 'plugins') {
      this.ensurePluginPageMounted()
      return
    }
    if (this.authPageCategory === this.categoryId) return
    if (this.categoryId === 'models') this.mountModelsPage({ view: 'list' })
    else if (this.categoryId === 'account') this.mountAccountPage({ view: 'page' })
  }

  /**
   * Render the direct content page (About, Models, Account, Plugins) inside the
   * workspace chrome: the category rail stays visible on wide/medium, the
   * pane header states who owns the keyboard, and the content owns the rest of
   * the body. The ONE physical action bar is always the last row, starting at
   * X=0 exactly like the legacy bar.
   */
  private renderDirectPage(plan: SettingsChromePlan): string[] {
    const lines: string[] = []
    const targets: HitTarget[] = []
    if (plan.headerRows === 1) lines.push(...this.renderHeader(plan))
    if (plan.metaRows === 1) lines.push(this.renderMetadata(plan))
    if (plan.ruleRows === 1) lines.push(color.border('─'.repeat(Math.max(1, plan.width))))
    if (plan.noticeRows === 1) lines.push(this.renderNotice(plan))
    const narrow = plan.layout === 'narrow'
    const categoryWidth = narrow ? 0 : plan.layout === 'wide' ? wideCategoryWidth(plan.width) : MEDIUM_CATEGORY_WIDTH
    const contentX = narrow ? 0 : categoryWidth + COLUMN_GAP
    const contentWidth = Math.max(1, plan.width - contentX)
    const geometry = chromeGeometry(plan)
    if (plan.paneHeaderRows === 1) {
      lines.push(this.renderDirectPaneHeader(categoryWidth, contentWidth))
    }
    const contentTop = geometry.contentTop
    const contentRows = geometry.contentRows
    // The child is laid out for its body PLUS its own pinned last-row bar. The
    // root then keeps the body rows and moves that already-generated hint to
    // the frame's physical last row instead of letting the child own it.
    const childHeight = contentRows + plan.actionRows
    const contentColumn = this.renderContentColumn(contentWidth, childHeight)
    const semanticBar = contentColumn.lines[childHeight - 1] ?? ''
    // C3: the About page's own painted targets (field Copy / Copy All /
    // Refresh rows), collected during the content render in COLUMN coordinates.
    const aboutTargets = this.takePaintedAboutTargets()
    const visible = narrow ? [] : this.visibleCategories(contentRows)
    for (let index = 0; index < contentRows; index += 1) {
      const content = fit(contentColumn.lines[index] ?? '', contentWidth)
      if (narrow) {
        lines.push(content)
      } else {
        const id = visible[index]
        const rail = fit(id === undefined ? '' : this.categoryLine(id), categoryWidth)
        lines.push(`${rail}${' '.repeat(COLUMN_GAP)}${content}`)
        if (id !== undefined) {
          targets.push({ kind: 'category', id, row: contentTop + index, startCol: 0, endCol: categoryWidth })
        }
      }
      // The About targets translate from COLUMN rows to panel rows. A PAINTED
      // About button is clickable regardless of which pane owns the keyboard
      // (plan §2.1: mouse targets are the last-painted cells, keyboard focus
      // is a separate axis — the rail keeps its keys while the visible
      // Copy All/Refresh stay clickable). EVERY target on the row registers
      // (the action row paints Refresh AND Copy All side by side).
      for (const columnTarget of aboutTargets.filter(target => target.columnRow === index)) {
        targets.push({
          kind: 'about-action',
          id: columnTarget.id,
          row: contentTop + index,
          startCol: contentX + columnTarget.startCol,
          endCol: contentX + columnTarget.endCol,
        })
      }
    }
    // The ONE physical last-row bar: the rail's own semantics while the rail
    // owns the keyboard, else the semantic hint the child page generated. It
    // starts at X=0 and spans the whole frame; the child chose its segments
    // against the content width it really paints.
    const navigation = this.focus === 'categories' ? this.renderNavigationActionBar(plan.width) : undefined
    lines.push(fit(navigation?.line ?? semanticBar, plan.width))
    // The ONE physical last-row Esc target: the rail's own Esc while the rail
    // owns the keyboard, otherwise the span the content page itself painted (a
    // child that painted none leaves NO target — never a full-row guess).
    const barSpan = navigation?.span
      ?? this.authPage?.paintedEscapeSpan?.()
      ?? contentColumn.aboutBarSpan
    if (barSpan !== undefined) {
      // The physical bar starts at X=0 and spans the whole frame (the child
      // chose its segments against the content width, but the root paints the
      // row from column 0), so the page-local span is already in panel columns.
      targets.push(this.barEscapeTarget(lines.length - 1, barSpan))
    }
    const openSpan = navigation?.openSpan
    if (openSpan !== undefined) {
      targets.push({ kind: 'bar-open', id: BAR_OPEN_ID, row: lines.length - 1, startCol: openSpan.startCol, endCol: openSpan.endCol })
    }
    this.paintedContentBox = { x: contentX, top: contentTop, width: contentWidth, rows: contentRows }
    const categories = this.currentCategoryOrder()
    this.paintedPanes = {
      categories: narrow ? undefined : {
        x: 0,
        width: categoryWidth,
        contentTop,
        contentRows: Math.min(categories.length, contentRows),
        maxOffset: Math.max(0, categories.length - contentRows),
      },
    }
    this.paintedTargets = targets
    this.paintedRevision = this.revision
    return lines.slice(0, plan.rows)
  }

  /** The direct layout's pane header: the category rail on the left and the
   *  selected content page on the right, using the SAME `[Label]` active device
   *  as the legacy pane headers. Display-only: it publishes no hit target and
   *  owns no focus. */
  private renderDirectPaneHeader(categoryWidth: number, contentWidth: number): string {
    const left = fit(this.paneHeader(`Categories (${this.currentCategoryOrder().length})`, this.focus === 'categories'), categoryWidth)
    const right = fit(this.paneHeader(CATEGORY_LABELS[this.categoryId], this.focus !== 'categories'), contentWidth)
    return `${left}${' '.repeat(COLUMN_GAP)}${right}`
  }

  /**
   * The content column of the direct layout. The real page owns its own lines
   * (its last line is its semantic action hint); the About page is a root-owned
   * read-only projection with the root's own semantic bar. The root moves that
   * last line to the physical last row and paints only the body here.
   */
  private renderContentColumn(width: number, rows: number): { readonly lines: string[]; readonly aboutBarSpan?: { readonly startCol: number; readonly endCol: number } } {
    const page = this.authPage
    if (page !== undefined) {
      page.setBodyHeight(rows)
      const column = page.render(width).slice(0, rows)
      while (column.length < rows) column.push(fit('', width))
      if (this.focus === 'categories') {
        column[rows - 1] = fit(this.renderNavigationActionBar(width).line, width)
      }
      return { lines: column }
    }
    const aboutRows = Math.max(0, rows - 1)
    // The About projection belongs to the About category alone: a direct page
    // that is not mounted paints no content of its own.
    const about = this.categoryId === 'about' && aboutRows > 0
      ? this.renderAboutContent(width, aboutRows)
      : []
    const bar = this.focus === 'categories'
      ? this.renderNavigationActionBar(width)
      : this.renderAboutActionBar(width)
    const padded = [...about]
    while (padded.length < aboutRows) padded.push(fit('', width))
    return {
      lines: [...padded.slice(0, aboutRows), fit(bar.line, width)],
      ...(this.focus === 'categories' ? {} : { aboutBarSpan: bar.span }),
    }
  }

  /**
   * The category rail's visible window. The rail scrolls with the selection
   * (and with the wheel), so a SHORT terminal can still reach the last
   * category and hit the RIGHT id. The rail and the legacy categories pane
   * share ONE offset and ONE rebase rule.
   */
  private visibleCategories(viewport: number): readonly SettingsWorkspaceCategoryId[] {
    const order = this.currentCategoryOrder()
    const selected = order.indexOf(this.categoryId)
    if (selected !== this.lastCategoryIndex || viewport !== this.lastCategoryViewport) {
      this.categoryOffset = rebaseOffset(this.categoryOffset, selected, order.length, viewport)
      this.lastCategoryIndex = selected
      this.lastCategoryViewport = viewport
    } else {
      this.categoryOffset = clampOffset(this.categoryOffset, order.length, viewport)
    }
    return order.slice(this.categoryOffset, this.categoryOffset + viewport)
  }

  /**
   * The About projection: the SHARED whale (the Welcome card's own pattern
   * and brand gradient) plus the C3 semantic fact rows when a per-open
   * controller exists — otherwise the legacy two-version rows. The render is
   * PURE: it reads the controller's CURRENT immutable snapshot and paints it;
   * it never calls enter(), refresh(), a stats reader or the coordinator.
   */
  private renderAboutContent(width: number, rows: number): string[] {
    const facts = this.intents.aboutVersionFacts
    const lines: string[] = []
    let headerRows: number
    if (rows >= 9 && width >= WELCOME_WHALE_WIDTH) {
      lines.push(...renderWelcomeWhaleLines(this.aboutWhaleVariant))
      lines.push('')
      lines.push(color.textStrong('dsh-pi-tui'))
      headerRows = lines.length
    } else {
      lines.push(color.textStrong('🐋 dsh-pi-tui'))
      headerRows = lines.length
    }
    const controller = this.intents.aboutStatusSource?.()
    if (controller === undefined) {
      // Legacy two-version About (no per-open controller composed).
      lines.push(...this.aboutFactRows('TUI  ', facts.tui, width))
      lines.push(...this.aboutFactRows('DSH  ', facts.dsh ?? 'Unknown', width))
      this.paintedAboutFacts = []
      this.paintedAboutView = undefined
      this.paintedAboutVisibleFactIds = new Set()
      this.aboutActionSelected = false
      this.paintedAboutHeaderRows = 0
      this.aboutScrollExtent = Math.max(0, lines.length - rows)
      const offset = clampOffset(this.aboutOffset, lines.length, rows)
      this.aboutOffset = offset
      return lines.slice(offset, offset + rows)
    }
    // C3: the semantic fact rows of the CURRENT captured view. One captured
    // revision supplies every displayed string; copy reads THE SAME captured
    // view (bound below), never a re-read at copy time.
    const capturedView = controller.snapshotView()
    const aboutFacts = aboutFactRows(capturedView)
    const selectedId = this.rebaseAboutSelection(aboutFacts)
    const live = capturedView.session.kind !== 'none'
    // A sessionless view hides the Session-only Refresh action: the action
    // cannot stay selected without a painted action to select.
    if (!live) this.aboutActionSelected = false
    // A selected Refresh action costs the 2-cell cursor; the action row drops
    // whole segments from the END (Copy All first), so the selected action is
    // valid only while the cursor + its whole label fit. Clear an invalid
    // selection BEFORE the fact rows paint, so a boundary width never frames
    // "no selection at all".
    const refreshText = `Refresh context [${SETTINGS_LOCAL_KEYS.refresh.toUpperCase()}]`
    if (this.aboutActionSelected && visibleWidth(refreshText) > Math.max(1, width - 2)) {
      this.aboutActionSelected = false
    }
    const bodyWidth = Math.max(1, width - 2)
    const rowCounts = new Map<string, number>()
    const body: string[] = []
    // The physical first row of every fact group in COLUMN coordinates (the
    // header rows scroll with the facts). The viewport slice below turns these
    // spans into the keyboard copy grant.
    const factStarts = new Map<string, number>()
    for (const fact of aboutFacts) {
      // One semantic fact = one wrapped physical row group. The label owns its
      // column; the value wraps below it and is never truncated. A fact paints
      // NO per-row affordance: `c` copies the selected visible fact and the bar
      // advertises that key (Settings About copy contract).
      const head = color.textDim(`${fact.label}  `)
      const selected = !this.aboutActionSelected && fact.id === selectedId
      // Cursor glyph = role 6 (`primary`), the selected row's text = role 8
      // (bold textStrong) — the same anchors the category rail uses.
      const marker = selected ? color.primary('> ') : '  '
      const bodyText = selected
        ? color.textStrong(sanitizedPhysicalLine(fact.displayValue))
        : color.text(sanitizedPhysicalLine(fact.displayValue))
      const parts = wrapTextWithAnsi(bodyText, Math.max(1, bodyWidth - visibleWidth(marker) - visibleWidth(head)))
      const wrapped = parts.length === 0 ? [''] : parts
      rowCounts.set(fact.id, wrapped.length)
      factStarts.set(fact.id, headerRows + body.length)
      wrapped.forEach((part, index) => {
        body.push(index === 0 ? `${marker}${head}${part}` : `${' '.repeat(visibleWidth(marker) + visibleWidth(head))}${part}`)
      })
    }
    this.paintedAboutFacts = aboutFacts
    this.paintedAboutFactRows = rowCounts
    this.paintedAboutHeaderRows = headerRows
    // The ACTION row: the fixed logical `Refresh context` + `Copy All`
    // affordances, painted as REAL targets (clicks run the same intents as
    // the keyboard). Per plan §2.1: the Session-only Refresh is HIDDEN while
    // sessionless, and the row degrades as WHOLE SEGMENTS (the action-bar
    // rule) — a target exists only for a segment that survived the width.
    // The target's `columnRow` is the ABSOLUTE column row; the painter only
    // registers it when that row landed inside the painted viewport.
    const actionSegments: { readonly id: string; readonly text: string }[] = [
      ...(live ? [{ id: 'about:refresh', text: refreshText }] : []),
      { id: 'about:copy-all', text: `Copy All [${SETTINGS_LOCAL_KEYS.copy.toUpperCase()}]` },
    ]
    const actions: { readonly columnRow: number; readonly id: string; readonly startCol: number; readonly endCol: number }[] = []
    const placeActions = (available: number, shift: number): string =>
      this.aboutActionBarSegments(actionSegments, available, (id: string, startCol: number, endCol: number) => {
        actions.push({ columnRow: headerRows + body.length, id, startCol: startCol + shift, endCol: endCol + shift })
      })
    const actionSelected = this.aboutActionSelected && live
    let actionRow = placeActions(actionSelected ? Math.max(1, width - 2) : width, actionSelected ? 2 : 0)
    if (actionSelected && !actions.some(target => target.id === 'about:refresh')) {
      // The selected Refresh segment did not survive the width: it cannot be
      // the selected action. Fall back to the fact selection and rebuild the
      // row WITHOUT a dangling cursor.
      this.aboutActionSelected = false
      actions.length = 0
      actionRow = placeActions(width, 0)
    }
    if (this.aboutActionSelected) actionRow = color.primary('> ') + actionRow
    body.push(actionRow)
    // ONE physical column: the whale/header rows + the fact rows (+ actions).
    // The offset scrolls THIS list; the header scrolls away with the facts.
    const column = [...lines, ...body]
    this.paintedAboutFacts = aboutFacts
    this.aboutScrollExtent = Math.max(0, column.length - rows)
    const offset = clampOffset(this.aboutOffset, column.length, rows)
    this.aboutOffset = offset
    // Drop targets whose absolute row the viewport slice cut off (they are
    // NOT painted; a click there is blank space and must never copy). The
    // consumed targets are VIEWPORT-relative and bound to THE VIEW OBJECT the
    // paint came from: a publication that supersedes this view invalidates
    // the whole target set at once (revoked by the painted-view identity
    // check). The epoch alone cannot prove the paint is current: Loading and
    // Ready share one epoch.
    this.paintedAboutView = capturedView
    // The NON-consuming record of what the frame painted (the Enter/keyboard
    // activation reads this AFTER the painter consumed the target list).
    this.paintedAboutActionIds = new Set(actions
      .filter(target => target.columnRow >= offset && target.columnRow < offset + rows)
      .map(target => target.id))
    this.paintedAboutTargets = actions
      .filter(target => target.columnRow >= offset && target.columnRow < offset + rows)
      .map(target => ({ ...target, columnRow: target.columnRow - offset }))
    // The ONE keyboard copy grant of THIS paint: a fact whose physical row span
    // INTERSECTS the viewport (a partially visible fact is visible). A fact that
    // scrolled out of the frame is not copyable — `c` never emits a value the
    // frame does not show.
    const visibleFactIds = new Set<string>()
    for (const fact of aboutFacts) {
      const start = factStarts.get(fact.id)
      if (start === undefined) continue
      const end = start + (rowCounts.get(fact.id) ?? 1)
      if (end > offset && start < offset + rows) visibleFactIds.add(fact.id)
    }
    this.paintedAboutVisibleFactIds = visibleFactIds
    return column.slice(offset, offset + rows)
  }

  /**
   * Lay out the About ACTION row with WHOLE-SEGMENT degradation (the shared
   * action-bar rule): segments are dropped from the END until the row fits;
   * a surviving segment's painted cells are reported through `onPlaced` so
   * its hit target covers exactly the painted cells. A single remaining
   * segment that still cannot fit paints nothing clickable (the keyboard
   * shortcuts stay reachable — the plan's narrow rule).
   */
  private aboutActionBarSegments(
    segments: readonly { readonly id: string; readonly text: string }[],
    width: number,
    onPlaced: (id: string, startCol: number, endCol: number) => void,
  ): string {
    // PURE placement first (no side effects): drop whole segments from the
    // END until the row fits; only the FINAL placement list is painted and
    // reported — a dropped segment never leaves a ghost hitbox.
    let kept = [...segments]
    const measure = (list: readonly { readonly id: string; readonly text: string }[]): number =>
      list.reduce((total, segment) => total + visibleWidth(segment.text) + 2, 0) - (list.length > 0 ? 2 : 0)
    while (kept.length > 1 && measure(kept) > width) kept.pop()
    if (measure(kept) > width) {
      // One segment left and it cannot fit: paint it truncated WITHOUT any
      // clickable identity (keyboard remains the affordance).
      const single = kept[0]!
      return truncateToWidth(color.textMuted(single.text), width, '…', true)
    }
    const parts: string[] = []
    let col = 0
    for (const segment of kept) {
      const start = col
      // The affordance token (design language §7.1 role 14): the painted
      // actionable segments are `primary`, matching the legacy Detail
      // buttons.
      parts.push(color.primary(segment.text))
      col += visibleWidth(segment.text)
      onPlaced(segment.id, start, col)
      parts.push('  ')
      col += 2
    }
    return parts.join('').trimEnd()
  }

  /** The About targets the LAST content render painted (consumed by the
   *  direct-page painter exactly once per frame). */
  private takePaintedAboutTargets(): readonly { readonly columnRow: number; readonly id: string; readonly startCol: number; readonly endCol: number }[] {
    const targets = this.paintedAboutTargets
    this.paintedAboutTargets = []
    return targets
  }

  /**
   * One version fact as PHYSICAL rows. A version value is never truncated: it
   * wraps onto the next row (the label keeps its column) so the whole fact
   * stays readable by scrolling the About page.
   */
  private aboutFactRows(label: string, value: string, width: number): string[] {
    const head = color.textDim(label)
    const body = color.text(sanitizedPhysicalLine(value))
    const bodyWidth = Math.max(1, width - visibleWidth(head))
    const parts = wrapTextWithAnsi(body, bodyWidth)
    const rows = parts.length === 0 ? [''] : parts
    return rows.map((part, index) =>
      index === 0 ? head + part : ' '.repeat(visibleWidth(head)) + part)
  }

  // ── C3: the About semantic-fact keyboard/copy group ──────────────────────

  /** Whether the C3 About fact model is active (a controller + painted rows). */
  private aboutSelected(): boolean {
    return this.intents.aboutStatusSource !== undefined
  }

  /** The controller, or `undefined` (no About fact model composed). */
  private aboutController(): import('../../app/command/about-status.ts').AboutStatusController | undefined {
    return this.intents.aboutStatusSource?.()
  }

  /** Rebase the selected fact id onto the CURRENT painted rows: keep the id
   *  while its row survives, otherwise select the first fact. Returns the
   *  effective id (or `undefined` when no facts exist). */
  private rebaseAboutSelection(facts: readonly AboutFact[]): string | undefined {
    if (facts.length === 0) {
      this.aboutSelectedFactId = undefined
      this.aboutActionSelected = false
      return undefined
    }
    if (this.aboutSelectedFactId === undefined || !facts.some(fact => fact.id === this.aboutSelectedFactId)) {
      this.aboutSelectedFactId = facts[0]!.id
      this.aboutActionSelected = false
    }
    return this.aboutSelectedFactId
  }

  /** Move the About selection by one row. The ends clamp like every other
   *  Settings list; ↓ past the LAST fact enters the painted `Refresh context`
   *  action (only while it is really in the viewport), and ↑ returns to the
   *  last fact. Enter is only accepted on that explicitly selected action. */
  private moveAboutSelection(delta: number): void {
    const facts = this.paintedAboutFacts
    if (facts.length === 0) return
    if (this.aboutActionSelected) {
      if (delta < 0) {
        this.aboutActionSelected = false
        this.bumpRevision()
        this.intents.requestRender()
      }
      return
    }
    const index = facts.findIndex(fact => fact.id === this.aboutSelectedFactId)
    const current = index === -1 ? 0 : index
    if (delta > 0 && current === facts.length - 1 && this.aboutRefreshActionInView()) {
      this.aboutActionSelected = true
      this.bumpRevision()
      this.intents.requestRender()
      return
    }
    const next = Math.min(Math.max(0, current + delta), facts.length - 1)
    this.selectAboutFact(facts[next]!.id)
  }

  /** PgUp/PgDn: scroll a screen AND move the selection by the same step. */
  private pageAboutSelection(step: number): void {
    const facts = this.paintedAboutFacts
    if (facts.length === 0) return
    // Paging always lands on a FACT: drop an action selection before the
    // nearest-fact computation.
    this.aboutActionSelected = false
    const rows = Math.max(1, Math.floor(Math.abs(step)))
    const direction = Math.sign(step)
    // Scroll the PHYSICAL painted rows one screen, then select the NEAREST
    // fact in the new viewport (plan §2.1): the fact whose first painted row
    // is fully/partially inside the post-scroll viewport.
    const nextOffset = Math.min(
      Math.max(0, this.aboutOffset + direction * rows),
      this.aboutScrollExtent,
    )
    if (nextOffset !== this.aboutOffset) {
      this.aboutOffset = nextOffset
    }
    // The painted rows of the fact groups (absolute column rows) after the
    // scroll: header + the wrapped spans BEFORE each fact.
    let row = this.paintedAboutHeaderRows
    let bestIndex = -1
    let bestDistance = Number.MAX_SAFE_INTEGER
    for (let index = 0; index < facts.length; index += 1) {
      const span = this.lastAboutFactRowCount(facts[index]!.id)
      const start = row
      const end = row + span
      row = end
      const inViewport = end > this.aboutOffset && start < this.aboutOffset + this.aboutPageStep()
      if (!inViewport) continue
      const anchor = start >= this.aboutOffset ? start : this.aboutOffset
      const distance = Math.abs(anchor - this.aboutOffset)
      if (distance < bestDistance) {
        bestDistance = distance
        bestIndex = index
      }
    }
    // THE RENDER GUARANTEE: the physical offset may have moved even when the
    // nearest fact is still the selected one (a long wrapped fact spans the
    // viewport) — the input dispatch never schedules a repaint itself, so a
    // same-id selection must still bump + render whenever the offset moved.
    const targetId = facts[bestIndex === -1 ? 0 : bestIndex]!.id
    if (targetId === this.aboutSelectedFactId) {
      this.bumpRevision()
      this.intents.requestRender()
      return
    }
    this.selectAboutFact(targetId)
  }
  private selectAboutFactByIndex(index: number): void {
    const facts = this.paintedAboutFacts
    if (facts.length === 0) return
    const clamped = Math.min(Math.max(0, index), facts.length - 1)
    this.selectAboutFact(facts[clamped]!.id)
  }

  /** Commit one fact selection: reveal its physical row group. */
  private selectAboutFact(id: string): void {
    if (this.aboutSelectedFactId === id && !this.aboutActionSelected) return
    this.aboutActionSelected = false
    this.aboutSelectedFactId = id
    this.revealAboutFact(id)
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Scroll the painted offset so the selected fact's FIRST row is visible. */
  private revealAboutFact(id: string): void {
    const facts = this.paintedAboutFacts
    const index = facts.findIndex(fact => fact.id === id)
    if (index === -1) return
    // The painted row of the fact's first physical line: header rows + the
    // wrapped groups before it. The wrap counts come from the LAST paint.
    let row = this.paintedAboutHeaderRows
    for (let at = 0; at < index; at += 1) row += this.lastAboutFactRowCount(facts[at]!.id)
    if (row < this.aboutOffset) this.aboutOffset = row
    else if (row >= this.aboutOffset + this.aboutPageStep()) this.aboutOffset = row - this.aboutPageStep() + 1
  }

  /** The wrapped physical row count of one fact at the last paint (best
   *  effort from the painted width: reveal only needs an approximation that
   *  stays inside the same viewport). */
  private lastAboutFactRowCount(id: string): number {
    return this.paintedAboutFactRows.get(id) ?? 1
  }

  /** The per-fact physical row counts painted by the LAST frame. */
  private paintedAboutFactRows = new Map<string, number>()

  /** The controller ONLY when its current snapshot is still the exact view
   *  this panel painted: a publication between the paint and the gesture
   *  revokes the painted facts/targets (the gesture is refused, never
   *  retargeted). Object identity, not the epoch: one read publishes Loading
   *  and then Ready under the SAME epoch, so an epoch check would hand a
   *  gesture a view the terminal never painted. */
  private paintedAboutController(): import('../../app/command/about-status.ts').AboutStatusController | undefined {
    const controller = this.aboutController()
    if (controller === undefined || this.paintedAboutView === undefined) return undefined
    if (controller.snapshotView() !== this.paintedAboutView) return undefined
    return controller
  }

  /** Whether the frame the About copy grant came from is still the live frame:
   *  the terminal geometry and the root chrome must not have moved since the
   *  paint (an unrepainted resize/notice means the cells on screen are not the
   *  frame the grant was derived from). */
  private aboutFrameIsCurrent(): boolean {
    return !this.terminalGeometryStale() && !this.chromeGeometryStale()
  }

  /** `c`: copy the SELECTED fact's RAW copy value from THE VIEW THIS PANEL
   *  PAINTED (never the painted ANSI string, never a re-read, never a newer
   *  revision that has not been painted yet). Inert unless the selection is a
   *  fact (the Refresh action is not one), that fact was really painted inside
   *  the last viewport, and no state change has superseded that frame. */
  private copyAboutFact(): void {
    if (this.aboutActionSelected) return
    if (this.paintedRevision !== this.revision) return
    if (!this.aboutFrameIsCurrent()) return
    const id = this.aboutSelectedFactId
    if (id === undefined || !this.paintedAboutVisibleFactIds.has(id)) return
    if (this.paintedAboutController() === undefined) return
    const fact = this.paintedAboutFacts.find(row => row.id === id)
    if (fact === undefined) return
    this.intents.onCopy(fact.copyValue)
  }
  /** `C` / Copy All: serialize THE VIEW THIS PANEL PAINTED (the stable Copy
   *  All contract, all defined facts even when offscreen; a publication
   *  between paint and gesture refuses the copy). It is deliberately NOT gated
   *  on the painted `Copy All` badge or on the fact selection: a narrow frame
   *  may drop that segment while `C` stays the reachable shortcut for the whole
   *  report that IS on screen. */
  private copyAboutAll(): void {
    const painted = this.paintedAboutView
    if (painted === undefined || this.paintedAboutController() === undefined) return
    this.intents.onCopy(serializeAboutStatusOf(painted))
  }

  /** `r` / the Refresh action: ONE About-scoped refresh (never the Web
   *  settings async read, never the coordinator directly). */
  private aboutRefresh(): void {
    this.aboutController()?.refresh()
  }

  /** Whether the painted `Refresh context` action is in the CURRENT viewport.
   *  Both the ↓-past-the-last-fact selection and the Enter activation require
   *  this; a painted-id record is NON-consuming (the click-target list is
   *  consumed per frame). */
  private aboutRefreshActionInView(): boolean {
    return this.paintedAboutActionIds.has('about:refresh')
  }


  /**
   * The navigation action bar: the category rail owns the keyboard, so the
   * bar advertises the rail's own keys — never the content page's. Below the
   * body floor every navigation target is invisible, so only the Esc
   * semantics survive.
   */
  private renderNavigationActionBar(width: number): PaintedBarLine {
    if (this.bodyFloor() < 1) return this.paintBar([{ text: 'Close [Esc]', priority: 8 }], width)
    return this.paintBar(this.navigationActionBarSegments(), width, BAR_OPEN_HINTS)
  }

  /** Paint the shared Settings row: the LAST (Esc) segment carries the scoped
   *  Fullscreen secondary-verb ink while every other hint and the separator stay
   *  `textMuted` (design language §7.1). The unpainted complete span of the Esc
   *  segment is the ONE pointer geometry this frame may publish; a truncated or
   *  dropped segment publishes none. `openHints` admits which painted segments
   *  are the caller's forward/Enter affordances (never every `Enter *` hint on
   *  every level). */
  private paintBar(
    segments: readonly ActionBarSegment[],
    width: number,
    openHints: readonly string[] = [],
    detailsHints: readonly string[] = [],
    setupActions: readonly { readonly index: number; readonly id: 'open' | 'onboarding' | 'confirm' | 'done' }[] = [],
  ): PaintedBarLine {
    const layout = layoutActionBarRow(segments, width)
    if (layout.truncated || layout.spans.length === 0) return { line: color.textMuted(layout.text) }
    const escapeIndex = segments.length - 1
    let span: { startCol: number; endCol: number } | undefined
    // A pointer OPEN affordance exists only for a hint this call admits AND
    // that painted in full: a truncated or dropped hint publishes no geometry,
    // exactly like the Esc affordance.
    let openSpan: { startCol: number; endCol: number } | undefined
    let detailsSpan: { startCol: number; endCol: number } | undefined
    const setupSpans: NonNullable<PaintedBarLine['setupSpans']>[number][] = []
    const openSpans: Array<{ startCol: number, endCol: number }> = []
    const painted = layout.spans.map(candidate => {
      if (openHints.includes(candidate.text)) {
        openSpans.push({ startCol: candidate.startCol, endCol: candidate.endCol })
      }
      if (detailsHints.includes(candidate.text)) {
        detailsSpan = { startCol: candidate.startCol, endCol: candidate.endCol }
      }
      const setupAction = setupActions.find(action => candidate.inputIndex === action.index)
      if (setupAction !== undefined) {
        setupSpans.push({ id: setupAction.id, startCol: candidate.startCol, endCol: candidate.endCol })
        return paintActionSpan(candidate.text, setupAction.id === 'confirm' ? 'primary' : 'secondary')
      }
      if (candidate.inputIndex !== escapeIndex) return color.textMuted(candidate.text)
      span = { startCol: candidate.startCol, endCol: candidate.endCol }
      return paintActionSpan(candidate.text, 'secondary')
    })
    if (openSpans.length > 0) {
      openSpan = {
        startCol: Math.min(...openSpans.map(part => part.startCol)),
        endCol: Math.max(...openSpans.map(part => part.endCol)),
      }
    }
    const segmentWidth = layout.spans.reduce((sum, candidate) => sum + visibleWidth(candidate.text), 0)
      + Math.max(0, layout.spans.length - 1) * visibleWidth(ACTION_BAR_SEPARATOR)
    const padding = Math.max(0, visibleWidth(layout.text) - segmentWidth)
    return {
      line: painted.join(color.textMuted(ACTION_BAR_SEPARATOR)) + ' '.repeat(padding),
      span,
      ...(openSpan === undefined ? {} : { openSpan }),
      ...(detailsSpan === undefined ? {} : { detailsSpan }),
      ...(setupSpans.length === 0 ? {} : { setupSpans }),
    }
  }

  /** The painted Esc target of the ONE physical last row: the row, the cells and
   *  the stable action id. The caller pushes it into the frame's hit map. */
  private barEscapeTarget(row: number, span: { readonly startCol: number; readonly endCol: number }): HitTarget {
    return { kind: 'bar-escape', id: BAR_ESCAPE_ID, row, startCol: span.startCol, endCol: span.endCol }
  }

  /** The About page's own action bar: it scrolls and it returns to the
   *  category rail — it never closes the workspace. With the C3 fact model the
   *  bar advertises the keys the CURRENT frame really honours: `c copy fact`
   *  only for a selected fact that is on screen, `C copy all` only while the
   *  painted About view is still the controller's current snapshot. Below the
   *  body floor every navigation target is invisible, so only Esc survives. */
  private renderAboutActionBar(width: number): PaintedBarLine {
    if (this.bodyFloor() < 1) return this.paintBar([{ text: 'Back [Esc]', priority: 8 }], width)
    const about = this.categoryId === 'about' && this.paintedAboutController() !== undefined
    const factCopyable = about
      && !this.aboutActionSelected
      && this.aboutSelectedFactId !== undefined
      && this.paintedAboutVisibleFactIds.has(this.aboutSelectedFactId)
    return this.paintBar([
      ...(this.aboutScrollExtent > 0 ? [{ text: 'Up/Down scroll', priority: 4 }] : []),
      ...(factCopyable ? [{ text: `${SETTINGS_LOCAL_KEYS.copy} copy fact`, priority: 3 }] : []),
      ...(about ? [{ text: `${SETTINGS_LOCAL_KEYS.copy.toUpperCase()} copy all`, priority: 2 }] : []),
      ...(this.aboutSelected() ? [{ text: `${SETTINGS_LOCAL_KEYS.refresh} refresh`, priority: 5 }] : []),
      ...this.regionActionBarHints('focus', true),
      { text: 'Back [Esc]', priority: 8 },
    ], width)
  }

  /**
   * The region-navigation hints of the root bars (plan §4.1.5). They are
   * low-priority, whole-segment-droppable advertisements of the keys that
   * really work in THIS focus and layout: a narrow frame has no second region,
   * a Plugin category is owned by the Plugin Manager, and a choice/pending
   * phase does not advertise a key it ignores.
   */
  private regionActionBarHints(forward: 'focus' | 'panes', backward: boolean): ActionBarSegment[] {
    if (layoutForWidth(this.intents.columns()) === 'narrow') return []
    // Priority 0 is the LOWEST drop priority in the workspace: on a tight
    // bar the region keys always yield first, so they can never crowd out an
    // existing semantic action hint (`c copy fact`, `C copy all`, `r refresh`)
    // or a navigation hint.
    return [
      { text: `${SETTINGS_REGION_LABELS.forward} ${forward === 'focus' ? 'focus' : 'panes'}`, priority: 0 },
      ...(backward ? [{ text: `${SETTINGS_REGION_LABELS.backward} back`, priority: 0 }] : []),
    ]
  }

  /** C2-R6: the group-switch hints of the Extensions Rows level, ONLY when it
   *  really has 2+ groups. Priority 6.5 places them ABOVE every browsing hint
   *  (Up/Down 4, Enter 5, Right 6, refresh 2) and BELOW the back key (7): a
   *  tight bar drops the browsing hints first, keeps `Left back`/`Esc`, and the
   *  narrow projection compacts the pair into the one sanctioned `Tab group`
   *  segment the 44-column bar can afford. */
  private extensionGroupActionBarSegments(): ActionBarSegment[] {
    if (this.categoryId !== 'extensions' || this.focus !== 'rows') return []
    if (this.extensionOwnerGroups().length < 2) return []
    if (layoutForWidth(this.intents.columns()) === 'narrow') {
      return [{ text: `${SETTINGS_REGION_LABELS.forward} group`, priority: 6.5 }]
    }
    return [
      { text: `${SETTINGS_REGION_LABELS.forward} next group`, priority: 6.5 },
      { text: `${SETTINGS_REGION_LABELS.backward} previous`, priority: 6.5 },
    ]
  }

  /** The category rail's own hints. A direct category hands the keyboard to
   *  its content page; a legacy category steps one level deeper. */
  private navigationActionBarSegments(): ActionBarSegment[] {
    // The rail can be re-focused while a legacy write is still pending (the
    // workspace deliberately allows browsing during a pending write), and the
    // root's region key is a no-op in that phase. An active choice owns the
    // keys too: neither may be advertised as usable.
    const regionKeyUsable = this.choiceField() === undefined && this.editPhase.kind !== 'pending'
    if (isDirectCategory(this.categoryId)) {
      return [
        { text: 'Up/Down navigate', priority: 4 },
        { text: 'Enter/Right focus', priority: 6 },
        ...(regionKeyUsable ? this.regionActionBarHints('focus', false) : []),
        { text: 'Close [Esc]', priority: 8 },
      ]
    }
    return [
      { text: 'Up/Down select', priority: 4 },
      { text: 'Right open', priority: 6 },
      { text: 'Enter open', priority: 5 },
      ...(regionKeyUsable && this.currentRows().length > 0 ? this.regionActionBarHints('panes', false) : []),
      { text: 'Close [Esc]', priority: 8 },
    ]
  }

  invalidate(): void {
    this.pluginPage?.invalidate?.()
    this.specialistPage?.invalidate?.()
    this.authPage?.invalidate()
  }

  /** The ONE level breadcrumb, identical in every layout: `Categories` →
   *  `<Category> · Rows` → `<Category> · <Row label>` (one ` · ` join for every
   *  trail segment, design language §4.2). It names the owner that currently
   *  receives the keyboard: the rail, the direct content page or a legacy
   *  level. It paints no hit target: the header is no longer a category focus
   *  owner or switch. */
  private renderHeader(plan: SettingsChromePlan): string[] {
    const row = this.selectedRow()
    const specialist = this.specialistPage
    const breadcrumb = specialist !== undefined
      // C2-R3/C2-R4: the embedded specialist page is a SUB-VIEW of the row that
      // opened it, never a category and never a second screen owner. A page that
      // IS the row identity adds no redundant tail segment.
      ? `${CATEGORY_LABELS[this.categoryId]} · ${row?.label ?? '—'}${specialist.breadcrumbSuffix === undefined ? '' : ` · ${specialist.breadcrumbSuffix}`}`
      : this.focus === 'categories'
        ? 'Categories'
        : this.focus === 'content'
          ? (this.categoryId === 'plugins' && this.pluginPage !== undefined
              ? this.pluginBreadcrumb(this.pluginPage.currentView())
              : CATEGORY_LABELS[this.categoryId])
          : this.focus === 'rows'
            ? this.rowsBreadcrumb()
            : `${CATEGORY_LABELS[this.categoryId]} · ${sanitizedPhysicalLine(row?.label ?? '—')}`
    // Identity is BOLD textStrong and the trail is textDim (roles 1 + 2): the
    // brand word is not `primary`, because primary means active/actionable and
    // already paints the cursor, the focused label and every affordance.
    const title = `Settings · ${breadcrumb}${this.daemonSetup === undefined ? '' : this.runtimeOnboarding() ? ' · Choose your runtime' : ' · Daemon setup'}`
    const lead = `${color.textStrong('Settings')}${color.textDim(title.slice('Settings'.length))}`
    // The header states which rows the workspace can really change. The narrow
    // projection is width-starved: the breadcrumb keeps the whole line there
    // instead of ceding cells to a badge it can still show at 76+ columns.
    const editable = this.snapshot.rows.reduce((count, row) => count + (row.edit === undefined ? 0 : 1), 0)
    const right = editable === 0 || plan.layout === 'narrow'
      ? ''
      : `${editable} editable ${editable === 1 ? 'row' : 'rows'}`
    return [composeEdge(lead, right === '' ? '' : color.textMuted(right), plan.width)]
  }

  /** The Rows-level breadcrumb. The extension page puts the group POSITION
   *  before its display label so a narrow frame truncates the name, never the
   *  `[i/N]` identity. */
  private rowsBreadcrumb(): string {
    const category = CATEGORY_LABELS[this.categoryId]
    if (this.categoryId !== 'extensions') return `${category} · Rows`
    const groups = this.extensionOwnerGroups()
    if (groups.length === 0) return `${category} · Rows`
    const index = this.extensionGroupIndex(groups)
    const owner = groups[index]
    const label = owner === undefined ? undefined : this.extensionDisplayNames(groups).get(owner)
    return `${category} [${index + 1}/${groups.length}]${label === undefined ? '' : ` · ${label}`} · Rows`
  }

  /** The diagnostic line (roles 11 + 12). Trailing facts drop WHOLE before any
   *  truncation (a half fact is a lie), and the readiness word carries its own
   *  ink: the calm default is `textMuted`, a stale document is `warning` and an
   *  unavailable one is `error` (design language §3.2 corrections). */
  private renderMetadata(plan: SettingsChromePlan): string {
    const row = this.authPage !== undefined || this.pluginPage !== undefined ? undefined : this.selectedRow()
    const scope = this.categoryId === 'about'
      ? 'About'
      : this.categoryId === 'plugins'
        ? 'Host plugins & TUI extensions'
        : this.authPageCategory === 'models'
          ? 'Host provider & credential configuration'
          : this.authPageCategory === 'account'
            ? 'DeepSeek Account · Host'
            : row?.scope ?? 'TUI preferences'
    const captured = new Date(this.snapshot.capturedAt)
    const hh = String(captured.getHours()).padStart(2, '0')
    const mm = String(captured.getMinutes()).padStart(2, '0')
    const readiness = this.snapshot.configReadiness
    const word = readiness === 'ready' ? 'Ready' : readiness === 'stale' ? 'Stale' : 'Unavailable'
    const paint = readiness === 'ready' ? color.textMuted : readiness === 'stale' ? color.warning : color.error
    const facts = [
      `Scope: ${sanitizedPhysicalLine(scope)}`,
      `Refreshed ${hh}:${mm}`,
      `Config ${word}`,
    ]
    const kept: string[] = []
    for (const fact of facts) {
      if (kept.length > 0 && visibleWidth([...kept, fact].join(' · ')) > plan.width) break
      kept.push(fact)
    }
    const separator = color.textMuted(' · ')
    const painted = kept.map((fact, index) => {
      if (index !== kept.length - 1 || kept.length !== facts.length) return color.textMuted(fact)
      // The FIELD NAME stays `textMuted`; only the status word takes the tone,
      // so a stale or unavailable backend does not paint `Config` in warning red.
      const name = 'Config '
      return `${color.textMuted(name)}${paint(fact.slice(name.length))}`
    }).join(separator)
    return fit(painted, plan.width)
  }

  private renderNotice(plan: SettingsChromePlan): string {
    const notice = this.intents.notice()
    if (notice === undefined) return fit('', plan.width)
    const text = sanitizedPhysicalLine(notice.text)
    return fit(notice.kind === 'error' ? color.error(text) : color.textDim(text), plan.width)
  }

  private renderBody(
    plan: SettingsChromePlan,
    bodyTop: number,
    targets: HitTarget[],
    panes: PaneBoxes,
  ): string[] {
    if (plan.layout === 'narrow') return this.renderNarrowBody(plan, bodyTop, targets, panes)
    return this.renderColumnBody(plan, bodyTop, targets, panes)
  }

  /** The panes the CURRENT navigation level projects at this width: wide paints
   *  all three, medium paints the current level's list plus its adjacent pane,
   *  narrow paints the current level alone. Hidden panes are neither painted nor
   *  addressable, and no second "visible window" state is stored. */
  private visiblePaneLayout(plan: SettingsChromePlan): readonly PaneLayout[] {
    if (plan.layout === 'wide') {
      // The elastic wide allocation: Categories takes one bounded extra cell
      // per 10 columns past 120 (max +8); Rows takes one bounded extra cell per
      // 20/7 columns (max +28); the rest belongs to Details. The two 2-cell
      // gutters are not owned by any pane.
      const categoryWidth = wideCategoryWidth(plan.width)
      const rowsWidth = WIDE_ROWS_WIDTH + Math.min(28, Math.floor(7 * Math.max(0, plan.width - 120) / 20))
      const rowsX = categoryWidth + COLUMN_GAP
      const detailX = rowsX + rowsWidth + COLUMN_GAP
      return [
        { page: 'categories', x: 0, width: categoryWidth },
        { page: 'rows', x: rowsX, width: rowsWidth },
        { page: 'detail', x: detailX, width: Math.max(1, plan.width - detailX) },
      ]
    }
    // Medium L0 is `categories | rows`; L1/L2 are `rows | detail`. The leading
    // pane therefore has a different width per level, and every row line is laid
    // out against the pane it is REALLY painted in.
    const lead: PaneLayout = this.focus === 'categories'
      ? { page: 'categories', x: 0, width: MEDIUM_CATEGORY_WIDTH }
      : { page: 'rows', x: 0, width: MEDIUM_ROWS_WIDTH }
    const trailX = lead.width + COLUMN_GAP
    const trail: PaneLayout = this.focus === 'categories'
      ? { page: 'rows', x: trailX, width: Math.max(1, plan.width - trailX) }
      : { page: 'detail', x: trailX, width: Math.max(1, plan.width - trailX) }
    return [lead, trail]
  }

  private renderColumnBody(
    plan: SettingsChromePlan,
    bodyTop: number,
    targets: HitTarget[],
    panes: PaneBoxes,
  ): string[] {
    // The shared pane-header line is the planner's own grant INSIDE the body:
    // it exists only while one real content row remains, including during
    // choice editing. With a single body row it would replace the
    // candidate/content line, so the planner withholds it.
    const showPaneHeader = plan.paneHeaderRows === 1
    const contentTop = bodyTop + plan.paneHeaderRows
    const contentRows = chromeGeometry(plan).contentRows
    this.paintedViewport = Math.max(1, contentRows)
    const layout = this.visiblePaneLayout(plan)

    // ONLY the visible panes are projected: a hidden pane can never publish a
    // hit target, own the wheel or rebase a scroll it is not showing.
    const paneLines = new Map<SettingsWorkspacePage, readonly string[]>()
    const itemHits: HitTarget[] = []
    let detailProjection: DetailProjection | undefined
    for (const pane of layout) {
      if (pane.page === 'categories') {
        const visible = this.visibleCategories(contentRows)
        for (let i = 0; i < visible.length; i += 1) {
          itemHits.push({ kind: 'category', id: visible[i]!, row: contentTop + i, startCol: pane.x, endCol: pane.x + pane.width })
        }
        paneLines.set('categories', visible.map(id => this.categoryLine(id)))
        continue
      }
      if (pane.page === 'rows') {
        const rows = this.currentRows()
        const selected = this.indexOfRow(rows)
        if (selected !== this.lastRowIndex || contentRows !== this.lastRowViewport) {
          this.rowOffset = rebaseOffset(this.rowOffset, selected, rows.length, contentRows)
          this.lastRowIndex = selected
          this.lastRowViewport = contentRows
        } else {
          this.rowOffset = clampOffset(this.rowOffset, rows.length, contentRows)
        }
        const visible = rows.slice(this.rowOffset, this.rowOffset + contentRows)
        for (let i = 0; i < visible.length; i += 1) {
          const row = visible[i]!
          itemHits.push({ kind: 'row', id: row.id, row: contentTop + i, startCol: pane.x, endCol: pane.x + pane.width })
        }
        // The summary truncates against the pane width this list is ACTUALLY
        // painted in; medium L0 and L1 give the same list different widths.
        // A category whose rows are ALL unavailable states that instead of
        // painting an unexplained blank list (the category itself is fixed).
        paneLines.set('rows', rows.length === 0
          ? [this.emptyRowsLine(pane.width)]
          : visible.map(row => this.rowLine(row, pane.width)))
        continue
      }
      if (this.detailTenantActive()) {
        // SUX-01/02: the mounted numeric tenant IS the Detail projection: its
        // body is painted here and its own bar becomes the physical last row.
        // The legacy Detail (facts/buttons/options) is never composed for this
        // frame, so no old choice/fact/manage target can be published.
        paneLines.set('detail', this.detailTenantLines(pane.width, contentRows, pane.x, contentTop))
        continue
      }
      const detail = this.detailLines(pane.width, contentRows)
      detailProjection = detail
      this.paintedChoiceCandidateVisible = detail.confirmCandidateVisible
      for (const painted of detail.buttons) {
        itemHits.push({
          kind: painted.button.verb,
          id: painted.button.id,
          row: contentTop + painted.row,
          startCol: pane.x + painted.startCol,
          endCol: pane.x + painted.startCol + visibleWidth(painted.button.text),
        })
      }
      // The candidate rows publish LAST so a click on a candidate resolves to the
      // candidate, not to the pane fallback the loop below adds.
      for (const option of detail.optionRows) {
        itemHits.push({ kind: 'option', id: option.value, row: contentTop + option.line, startCol: pane.x, endCol: pane.x + option.endCol })
      }
      paneLines.set('detail', detail.lines)
    }

    const categoryCount = this.currentCategoryOrder().length
    for (const pane of layout) {
      let maxOffset = Math.max(0, categoryCount - contentRows)
      if (pane.page === 'rows') maxOffset = Math.max(0, this.rowsPaneCount() - contentRows)
      else if (pane.page === 'detail') {
        maxOffset = detailProjection === undefined ? 0 : Math.max(0, detailProjection.content.length - detailProjection.viewport)
      }
      const projection = pane.page === 'detail' ? detailProjection : undefined
      panes[pane.page] = {
        x: pane.x,
        width: pane.width,
        contentTop,
        contentRows,
        maxOffset,
        ...(projection?.factRegion === undefined ? {} : {
          factRegion: {
            top: contentTop + projection.factRegion.lineStart,
            rows: projection.factRegion.rows,
            maxOffset: projection.factRegion.maxOffset,
          },
        }),
        ...(projection?.optionRegion === undefined ? {} : {
          optionRegion: {
            top: contentTop + projection.optionRegion.lineStart,
            rows: projection.optionRegion.rows,
            maxOffset: projection.optionRegion.maxOffset,
          },
        }),
      }
    }
    // Real item targets precede the pane fallback so a click resolves to the row.
    targets.push(...itemHits)
    // The pane fallback must cover the pane's WHOLE painted area (every content
    // row), so a click anywhere in a visible column can take that column's focus.
    // The tenant's Detail cells are the CHILD's body, never a Root pane target.
    for (const pane of layout) {
      if (pane.page === 'detail' && this.detailTenantActive()) continue
      for (let i = 0; i < contentRows; i += 1) {
        targets.push({ kind: 'pane', id: pane.page, row: contentTop + i, startCol: pane.x, endCol: pane.x + pane.width })
      }
    }

    const out: string[] = []
    if (showPaneHeader) {
      const head = layout.map((pane) => {
        const title = pane.page === 'categories'
          ? `Categories (${categoryCount})`
          : pane.page === 'rows'
            ? this.rowsPaneTitle(pane.width)
            : 'Details'
        return fit(this.paneHeader(title, this.focus === pane.page), pane.width)
      })
      out.push(head.join(' '.repeat(COLUMN_GAP)))
    }
    for (let i = 0; i < contentRows; i += 1) {
      out.push(layout.map(pane => fit((paneLines.get(pane.page) ?? [])[i] ?? '', pane.width)).join(' '.repeat(COLUMN_GAP)))
    }
    return out
  }

  private renderNarrowBody(
    plan: SettingsChromePlan,
    bodyTop: number,
    targets: HitTarget[],
    panes: PaneBoxes,
  ): string[] {
    const width = plan.width
    const viewport = plan.bodyRows
    this.paintedViewport = Math.max(1, viewport)
    const out: string[] = []
    if (this.focus === 'categories') {
      const visible = this.visibleCategories(viewport)
      panes.categories = { x: 0, width, contentTop: bodyTop, contentRows: viewport, maxOffset: Math.max(0, this.currentCategoryOrder().length - viewport) }
      for (let i = 0; i < visible.length; i += 1) {
        const id = visible[i]!
        targets.push({ kind: 'category', id, row: bodyTop + i, startCol: 0, endCol: width })
        out.push(fit(this.categoryLine(id), width))
      }
      return padBody(out, viewport, width)
    }
    if (this.focus === 'rows') {
      const rows = this.currentRows()
      const selectedIndex = this.indexOfRow(rows)
      if (selectedIndex !== this.lastRowIndex || viewport !== this.lastRowViewport) {
        this.rowOffset = rebaseOffset(this.rowOffset, selectedIndex, rows.length, viewport)
        this.lastRowIndex = selectedIndex
        this.lastRowViewport = viewport
      } else {
        this.rowOffset = clampOffset(this.rowOffset, rows.length, viewport)
      }
      const visible = rows.slice(this.rowOffset, this.rowOffset + viewport)
      panes.rows = { x: 0, width, contentTop: bodyTop, contentRows: viewport, maxOffset: Math.max(0, rows.length - viewport) }
      // A category whose rows are ALL unavailable states that instead of
      // painting an unexplained blank list (the category itself is fixed).
      if (rows.length === 0) out.push(fit(this.emptyRowsLine(width), width))
      for (let i = 0; i < visible.length; i += 1) {
        const row = visible[i]!
        targets.push({ kind: 'row', id: row.id, row: bodyTop + i, startCol: 0, endCol: width })
        out.push(fit(this.rowLine(row, width), width))
      }
      return padBody(out, viewport, width)
    }
    if (this.detailTenantActive()) {
      // A narrow frame paints ONE region: with the tenant mounted that region is
      // the Detail itself, so the parent rail/Rows publish no target at all.
      panes.detail = { x: 0, width, contentTop: bodyTop, contentRows: viewport, maxOffset: 0 }
      return padBody(this.detailTenantLines(width, viewport, 0, bodyTop), viewport, width)
    }
    const detail = this.detailLines(width, viewport)
    this.paintedChoiceCandidateVisible = detail.confirmCandidateVisible
    panes.detail = {
      x: 0,
      width,
      contentTop: bodyTop,
      contentRows: viewport,
      maxOffset: Math.max(0, detail.content.length - detail.viewport),
      ...(detail.factRegion === undefined ? {} : {
        factRegion: {
          top: bodyTop + detail.factRegion.lineStart,
          rows: detail.factRegion.rows,
          maxOffset: detail.factRegion.maxOffset,
        },
      }),
      ...(detail.optionRegion === undefined ? {} : {
        optionRegion: {
          top: bodyTop + detail.optionRegion.lineStart,
          rows: detail.optionRegion.rows,
          maxOffset: detail.optionRegion.maxOffset,
        },
      }),
    }
    for (const painted of detail.buttons) {
      targets.push({
        kind: painted.button.verb,
        id: painted.button.id,
        row: bodyTop + painted.row,
        startCol: painted.startCol,
        endCol: painted.startCol + visibleWidth(painted.button.text),
      })
    }
    for (const option of detail.optionRows) {
      targets.push({ kind: 'option', id: option.value, row: bodyTop + option.line, startCol: 0, endCol: option.endCol })
    }
    for (let i = 0; i < viewport; i += 1) out.push(fit(detail.lines[i] ?? '', width))
    return out
  }

  /** The active device (role 7): the focused pane's label is bracketed and bold
   *  `primary` — the SAME device the Job workspace's active tab paints. An
   *  unfocused pane label is plain `textDim` (role 5). `borderFocus` is NOT an
   *  ordinary-focus colour; it belongs to approvals. */
  private paneHeader(text: string, focused: boolean): string {
    return focused ? color.textStrong(`[${text}]`, 'primary') : color.textDim(text)
  }

  private categoryLine(id: SettingsWorkspaceCategoryId | undefined): string {
    if (id === undefined) return ''
    const selected = id === this.categoryId
    // SUX-01/02/06B: while the Detail tenant or the Web child owns the active
    // device, the parent rail is passive CONTEXT: the selected label stays bold
    // textStrong but the primary navigation cursor is not painted on a pane the
    // user is not driving.
    const passive = this.detailTenantActive() || (this.webWorkbenchActive() && this.focus !== 'categories')
    const marker = selected && !passive ? color.primary('> ') : '  '
    const label = CATEGORY_LABELS[id]
    // Cursor glyph = role 6 (`primary`), the selected row's own text = role 8
    // (bold textStrong): two anchors, one meaning each.
    return `${marker}${selected ? color.textStrong(label) : color.text(label)}`
  }

  /** The LONGEST of `wordings` that fits `width` WHOLE, or '' when none does.
   *  A sentence is never truncated into a different claim. */
  private fittedLine(preferred: string, width: number, shorter: readonly string[]): string {
    return [preferred, ...shorter].find(text => visibleWidth(text) <= width) ?? ''
  }

  /**
   * The statement of an all-unavailable category (the Rows level), in the
   * LONGEST wording that fits WHOLE.
   */
  private emptyRowsLine(width: number): string {
    const text = this.fittedLine(
      'No setting is available in this category right now.',
      width,
      ['No setting is available.', 'None available.'],
    )
    return text === '' ? '' : color.textDim(text)
  }

  private rowLine(row: SettingsWorkspaceRow | undefined, width: number): string {
    if (row === undefined) return ''
    const selected = row.id === this.rowId
    // SUX-01: with the Detail tenant active the Rows list is passive context —
    // the 2-cell gutter stays (layout) and the selected label keeps its bold
    // textStrong, but the primary cursor belongs to the active Detail device.
    const cursor = selected && !this.detailTenantActive() ? '> ' : '  '
    // The configured NAME is measured UNPADDED and owns its cells first (the
    // frozen hierarchy: the name stays identifiable, the list SUMMARY is what
    // truncates). Only a name that alone fills the pane drops the summary; the
    // remainder is then handed to the (truncatable) value, right-aligned.
    const lead = truncateToWidth(`${cursor}${sanitizedPhysicalLine(row.label)}`, width, '…', false)
    const leadCells = visibleWidth(lead)
    const summaryCellRoom = Math.max(0, width - leadCells - 2)
    const value = summaryCellRoom >= 1
      ? truncateToWidth(sanitizedPhysicalLine(row.summary), summaryCellRoom, '…', false)
      : ''
    const gap = Math.max(2, width - leadCells - visibleWidth(value))
    const pad = ' '.repeat(gap)
    // The cursor is the row's FIRST two cells whenever they survive truncation.
    const cursorText = leadCells >= 2 ? lead.slice(0, 2) : ''
    const rest = lead.slice(cursorText.length)
    if (selected) {
      // Role 8: the selected row is ONE emphasised run (label + value).
      const marker = this.detailTenantActive() ? cursorText : color.primary(cursorText)
      return `${marker}${color.textStrong(`${rest}${pad}${value}`)}`
    }
    // Role 3/4: content in `text`, the secondary summary column in `textDim`.
    return `${cursorText}${color.text(`${rest}${pad}`)}${color.textDim(value)}`
  }

  /**
   * The Detail projection: browse keeps its original single scroll region; an
   * open choice composes the same facts above the candidate list with independent
   * scroll extents for each region.
   */
  private detailLines(width: number, viewport: number): DetailProjection {
    const row = this.selectedRow()
    if (this.daemonSetup !== undefined && row?.id === 'startup-backend') return this.daemonSetupLines(width, viewport)
    if (this.choiceField() !== undefined && row?.edit !== undefined) {
      return this.choiceLines(row, width, viewport)
    }
    const includeTitle = this.currentLayout() !== 'narrow'
    const buttons = row === undefined ? [] : this.detailButtons(row)
    // A row without a write channel says so instead of looking editable. The
    // note is NOT a button and grants nothing: it follows the primary facts in
    // the same scroll region. The decoration is dropped WHOLE when it does not
    // fit — a half-cut note would read as a different statement.
    const note =
      // SUX-01/02: a hosted numeric row's own explicit entries already state
      // what is possible; a generic "read-only here" note would contradict them.
      this.detailTenantRow(row) ? ''
        // A specialist row whose page is refused right now (a non-current
        // authority) must state WHAT is refused.
        : row?.specialist !== undefined && row.specialistAvailable === false
          ? 'not editable while the backend is not current'
          : row !== undefined && row.edit === undefined
            // A read-only field has no writable owner: the note must not imply
            // that a candidate exists when none does.
            ? 'read-only here · no candidate is available right now'
            : ''
    const noteLine = buttons.length === 0 && note !== '' && visibleWidth(note) <= width
      ? color.textMuted(note)
      : undefined
    const directPage = this.categoryId === 'models'
      ? 'Models'
      : this.categoryId === 'account'
        ? 'Account'
        : 'this page'
    const projection = row === undefined
      // Two DIFFERENT absences: a direct category has no Rows level at all, while
      // a configuration category whose rows are all unavailable has no
      // SELECTABLE row (never "press Enter to open a page" — it has none).
      // BOTH go through the width-fitted wording so a narrow frame never paints
      // a truncated sentence.
      ? {
          lines: [isDirectCategory(this.categoryId)
            ? color.textDim(this.fittedLine(`This category is a direct page entry. Press Enter or Right to open ${directPage}.`, width, [
              'Direct page. Press Enter to open.',
              'Direct page.',
            ]))
            : color.textDim(this.fittedLine(
              'No setting is available in this category right now.',
              width,
              ['No setting is available.', 'None available.'],
            ))],
          primaryCount: 1,
        }
      : this.detailContent(row, width, includeTitle)
    const projectionLines = [...projection.lines]
    if (noteLine !== undefined) projectionLines.splice(Math.min(projection.primaryCount, projectionLines.length), 0, noteLine)
    const content = projectionLines
    // Normal browse: when the real content AND the existing action row fit the
    // grant, the actions follow the primary facts directly (secondary prose
    // follows, padding last). A long projection keeps the original bounded
    // reserved action row and its scroll extent.
    const flowActions = buttons.length > 0
      && viewport >= 2
      && content.length + 1 <= viewport
    if (flowActions) {
      const actionRow = Math.min(projection.primaryCount, content.length)
      const painted = this.layoutButtons(width, buttons)
      const noteInk = note === '' ? '' : color.textMuted(note)
      const decorated = painted.text === '' ? noteInk : noteInk === '' ? painted.text : `${painted.text}  ${noteInk}`
      const actionLine = fit(visibleWidth(decorated) <= width ? decorated : painted.text, width)
      const lines = [
        ...content.slice(0, actionRow),
        actionLine,
        ...content.slice(actionRow),
      ]
      while (lines.length < viewport) lines.push('')
      // A fit grant has no scroll extent. Do not carry a previous short
      // grant's offset back into the next shrinking frame.
      this.detailOffset = 0
      return {
        lines,
        content,
        viewport,
        buttons: painted.painted.map(entry => ({ ...entry, row: actionRow })),
        optionRows: [],
        confirmCandidateVisible: false,
      }
    }
    const pinned = buttons.length > 0 && viewport >= 2 ? 1 : 0
    const scrollViewport = Math.max(0, viewport - pinned)
    const offset = Math.min(Math.max(0, this.detailOffset), Math.max(0, content.length - scrollViewport))
    this.detailOffset = offset
    const lines: string[] = []
    for (let i = 0; i < scrollViewport; i += 1) lines.push(content[offset + i] ?? '')
    const painted = pinned === 1 ? this.layoutButtons(width, buttons) : { text: '', painted: [] }
    if (pinned === 1) {
      // The note rides beside the painted buttons when it fits WHOLE, and keeps
      // the row alone when the row has no action left. A half-cut note would
      // read as a different statement, so the whole decoration is dropped then.
      const noteInk = note === '' ? '' : color.textMuted(note)
      const decorated = painted.text === '' ? noteInk : noteInk === '' ? painted.text : `${painted.text}  ${noteInk}`
      lines.push(fit(visibleWidth(decorated) <= width ? decorated : painted.text, width))
    }
    return {
      lines,
      content,
      viewport: scrollViewport,
      buttons: painted.painted.map(entry => ({ ...entry, row: scrollViewport })),
      optionRows: [],
      confirmCandidateVisible: false,
    }
  }

  /** Compose facts, optional heading, candidate viewport and pinned buttons.
   *  Long identities may reclaim only the approved optional rows. */
  private choiceLines(row: SettingsWorkspaceRow, width: number, viewport: number): DetailProjection {
    const actionRows = viewport >= 2 ? 1 : 0
    const scrollableRows = Math.max(0, viewport - actionRows)
    const options = row.edit?.options ?? []
    // The row's own risk statement is a scrollable confirmation fact. It need
    // not share one frame with the candidate/Confirm on a short terminal, but
    // it must have been fully painted before Confirm settles.
    const warning = row.edit?.confirmationWarning
    const warningLines = warning === undefined
      ? []
      : wrapTextWithAnsi(color.warning(escapedPhysicalLine(warning)), Math.max(1, width))
    const contentRows = scrollableRows
    const blocks = this.choiceBlocks(row, width)
    const flattened = blocks.flat()
    const phase = this.editPhase
    const selectedOption = phase.kind === 'choosing' ? options[phase.index] : undefined
    const identityRows = selectedOption === undefined
      ? 0
      : wrapTextWithAnsi(escapedPhysicalLine(selectedOption.value), Math.max(1, width - 2)).length
    let factRows = contentRows >= 6 ? 3 : contentRows >= 4 ? 2 : contentRows >= 2 ? 1 : 0
    let headingRows = contentRows - factRows >= 2 ? 1 : 0
    let optionViewport = Math.max(0, contentRows - factRows - headingRows)
    if (identityRows > optionViewport) {
      // Keep the original split by default. A long selected identity first
      // reclaims the optional heading, then facts only down to the old Value row;
      // confirmation still requires the entire raw identity to fit in the result.
      const previousFactRows = this.paintedPanes.detail?.factRegion?.rows ?? 0
      const previousOptionRows = this.paintedPanes.detail?.optionRegion?.rows ?? 0
      headingRows = 0
      optionViewport = Math.max(0, contentRows - factRows)
      if (identityRows > optionViewport && factRows > 1) {
        factRows = Math.max(1, contentRows - identityRows)
        optionViewport = Math.max(0, contentRows - factRows)
      }
      if (previousFactRows !== factRows || previousOptionRows !== optionViewport) this.detailOffset = 0
    }
    const factContent = [...warningLines, ...this.detailContent(row, width, false, true).lines]
    const factMaxOffset = Math.max(0, factContent.length - factRows)
    this.detailOffset = Math.min(Math.max(0, this.detailOffset), factMaxOffset)
    if (warning === undefined || this.detailOffset + factRows >= warningLines.length) {
      this.confirmationWarningRead = true
    }
    const visibleFacts: string[] = []
    for (let i = 0; i < factRows; i += 1) visibleFacts.push(factContent[this.detailOffset + i] ?? '')

    const optionOffset = this.rebaseChoice(blocks, optionViewport, width)
    const lines = [...visibleFacts]
    if (headingRows === 1) lines.push(color.textStrong('Choose value'))
    for (let i = 0; i < optionViewport; i += 1) lines.push(flattened[optionOffset + i] ?? '')

    let selectedStart = -1
    let cursor = 0
    for (const [index, block] of blocks.entries()) {
      if (phase.kind === 'choosing' && index === phase.index) selectedStart = cursor
      cursor += block.length
    }
    const confirmCandidateVisible = optionViewport > 0
      && selectedStart >= optionOffset
      && selectedStart + identityRows <= optionOffset + optionViewport
    const confirmActionVisible = confirmCandidateVisible
      && this.paintedViewport >= 3
      && renderActionBarRow(
        [CHOICE_CONFIRM_HINT, CHOICE_BACK_HINT],
        this.chrome?.width ?? width,
      ).includes(CHOICE_CONFIRM_HINT.text)
    const actionButtons = actionRows === 1 && factRows > 0 && optionViewport > 0
      ? this.detailButtons(row).filter(button => button.verb !== 'confirm' || confirmActionVisible)
      : []
    const painted = actionRows === 1 ? this.layoutButtons(width, actionButtons) : { text: '', painted: [] }
    if (actionRows === 1) lines.push(painted.text)

    const optionRows: { value: string; line: number; endCol: number }[] = []
    let start = 0
    for (const [index, block] of blocks.entries()) {
      const end = start + block.length
      const option = options[index]
      if (option !== undefined) {
        for (let line = Math.max(start, optionOffset); line < Math.min(end, optionOffset + optionViewport); line += 1) {
          optionRows.push({ value: option.value, line: factRows + headingRows + line - optionOffset, endCol: width })
        }
      }
      start = end
    }
    return {
      lines,
      content: factContent,
      viewport: factRows,
      buttons: painted.painted.map(entry => ({ ...entry, row: lines.length - 1 })),
      optionRows,
      ...(factRows === 0 ? {} : {
        factRegion: { lineStart: 0, rows: factRows, maxOffset: factMaxOffset },
      }),
      ...(optionViewport === 0 ? {} : {
        optionRegion: {
          lineStart: factRows + headingRows,
          rows: optionViewport,
          maxOffset: Math.max(0, flattened.length - optionViewport),
        },
      }),
      confirmCandidateVisible,
    }
  }

  /** One painted candidate, wrapped to the pane width: the first line carries the
   *  highlight marker, continuation lines the same two-cell indent. The VALUE is
   *  the identity; the source state is stated rather than implied. */
  private choiceBlocks(row: SettingsWorkspaceRow, width: number): string[][] {
    const phase = this.editPhase
    const options = row.edit?.options ?? []
    if (options.length === 0) {
      // No candidate source at all: the choice states it instead of painting an
      // empty list with a confirm button.
      return [[color.error('No candidate is available for this setting right now.')]]
    }
    return options.map((option, index) => {
      const selected = phase.kind === 'choosing' && index === phase.index
      // State chips (design language §4.5): ONE lowercase chip per boolean
      // state — `[current]` is the neutral `textMuted` chip, `[unavailable]` is
      // a problem state and takes `warning`. The chips keep their OWN ink, which
      // is why the row is composed as spans instead of one painted string.
      const chips: string[] = []
      if (option.current) chips.push(color.textMuted('[current]'))
      if (!option.available) chips.push(color.warning('[unavailable]'))
      const identity = escapedPhysicalLine(option.value)
      const label = sanitizedPhysicalLine(option.label)
      const body = `${identity}${label === identity ? '' : ` (${label})`}${chips.length === 0 ? '' : `  ${chips.join(' ')}`}`
      const chunks = wrapTextWithAnsi(body, Math.max(1, width - 2))
      const rows = chunks.length === 0 ? [''] : chunks
      return rows.map((chunk, line) => {
        const cursor = line === 0 && selected ? color.primary('> ') : '  '
        return `${cursor}${selected ? color.textStrong(chunk) : color.text(chunk)}`
      })
    })
  }

  private saveOnboarding(visit: DaemonSetupVisit, intent: OnboardingIntent): void {
    const stage = visit.onboarding
    if (stage === undefined || this.intents.onCommit === undefined) return
    const steps = visit.phase.kind === 'settled' ? visit.phase.steps : undefined
    visit.phase = { kind: 'pending', saving: true, ...(steps === undefined ? {} : { steps }) }
    this.bumpRevision()
    this.intents.requestRender()
    this.intents.onCommit({
      field: 'startup-backend', value: intent.kind === 'backend' ? intent.backend : intent.kind,
      onboarding: intent, revision: stage.revision, generation: stage.generation,
    }, outcome => {
      if (this.disposed || this.daemonSetup !== visit || visit.phase.kind !== 'pending') return
      if (outcome.outcome !== 'verified') {
        const failure = outcome.outcome === 'not-saved'
          ? 'Could not save'
          : 'Could not confirm save. The choice may have been saved.'
        visit.phase = { kind: 'settled', steps: steps ?? [], failure: `${failure} ${outcome.reason ?? 'Refresh and check.'}` }
        this.bumpRevision()
        this.intents.requestRender()
        return
      }
      if (outcome.followUp?.kind === 'onboarding-exit') { this.intents.onClose('onboarding-exit'); return }
      this.refresh()
      if (outcome.followUp?.kind === 'onboarding-service') {
        this.daemonSetup = { origin: visit.origin, onboarding: outcome.followUp.stage, phase: { kind: 'choosing', selected: 'later', riskSeen: new Set() } }
        this.detailOffset = 0
        this.bumpRevision()
        this.intents.requestRender()
      } else this.dismissDaemonSetup()
    })
  }

  private finishDaemonSetup(): void {
    const visit = this.daemonSetup
    if (visit?.phase.kind !== 'settled' || visit.phase.failure !== undefined || !this.setupFrameCurrent()
      || !this.paintedTargets.some(target => target.kind === 'bar-setup' && target.id === 'done')) return
    if (visit.onboarding === undefined) this.dismissDaemonSetup()
    else this.saveOnboarding(visit, { kind: 'daemon-choice-complete' })
  }

  /** The writable field the panel is CHOOSING for, or undefined in every other
   *  phase. While choosing, facts and candidates share the selected row's Detail
   *  pane; leaving that level cancels the transient choice. */
  private choiceField(): SettingsWorkspaceWritableField | undefined {
    return this.editPhase.kind === 'choosing' ? this.editPhase.field : undefined
  }

  /** Keep the highlighted candidate REVEALED: only a CANDIDATE, VIEWPORT or LAYOUT WIDTH
   *  change may pull the list back (a wheel may scroll it so the highlight leaves the
   *  viewport — a plain repaint must never fight that, while a real shrink or a narrower
   *  pane that re-flows the wrapped candidates must reveal the highlight again). A multi-line candidate reveals as a whole when it
   *  fits; when it is TALLER than the viewport its HEAD is revealed, never a
   *  marker-less continuation tail. Confirm stays unavailable until every wrapped
   *  line of the raw value identity is inside the painted option viewport. */
  private rebaseChoice(blocks: readonly (readonly string[])[], viewport: number, width: number): number {
    const phase = this.editPhase
    if (phase.kind !== 'choosing') return 0
    let total = 0
    const starts: number[] = []
    for (const block of blocks) {
      starts.push(total)
      total += block.length
    }
    const index = Math.min(Math.max(0, phase.index), Math.max(0, blocks.length - 1))
    const start = starts[index] ?? 0
    const end = start + (blocks[index]?.length ?? 1)
    if (index !== this.lastChoiceIndex || viewport !== this.lastChoiceViewport || width !== this.lastChoiceWidth) {
      let next = this.choiceOffset
      if (end - start > viewport) {
        // Taller than the granted list rows: the HEAD (marker + label prefix) is
        // what identifies the candidate, so the tail must never be what is shown.
        next = start
      } else {
        if (start < next) next = start
        if (end > next + viewport) next = Math.max(start, end - viewport)
      }
      this.choiceOffset = clampOffset(next, total, viewport)
      this.lastChoiceIndex = index
      this.lastChoiceViewport = viewport
      this.lastChoiceWidth = width
    } else {
      this.choiceOffset = clampOffset(this.choiceOffset, total, viewport)
    }
    return this.choiceOffset
  }

  /**
   * The actions the pinned row may paint for this row in the CURRENT phase.
   *  A pending commit disables the edit verbs (ONE commit at a time) and a
   *  non-writable row offers only its specialist page, if it has one.
   *
   *  A verb label never wears brackets (design language §4.5): `Verb [Key]` when
   *  the affordance has a key, `Verb` for a click-only action, `Verb…` when it
   *  opens a further step. */
  private detailButtons(row: SettingsWorkspaceRow): readonly DetailButton[] {
    const phase = this.editPhase
    if (phase.kind === 'choosing') {
      return [
        { verb: 'confirm', text: 'Confirm', id: phase.candidate },
        { verb: 'cancel', text: 'Cancel', id: row.id },
      ]
    }
    const buttons: DetailButton[] = []
    const edit = row.edit
    if (edit !== undefined && edit.options.length > 0 && phase.kind !== 'pending') {
      buttons.push({ verb: 'change', text: 'Change…', id: row.id })
      const retryAllowed = edit.retryOnlyWhenDefinite === true
        ? phase.kind === 'settled' && phase.outcome === 'not-saved'
        : true
      if (phase.kind === 'settled' && phase.field === edit.field && phase.outcome !== 'verified'
        && edit.retryable !== false && retryAllowed) {
        buttons.push({ verb: 'retry', text: 'Retry save', id: phase.attempted })
      }
    }
    // C2-R3/C2-R4: the ONE explicit specialist entry per row. It is an alias
    // for the row's own Enter/Right, and it exists only while the row really
    // carries the specialist page, the composition supplies its factory AND the
    // row has not been refused availability.
    // SUX-01: the single-value Agent row has TWO explicit entries into the SAME
    // Detail tenant — the writable `Change [Enter]` and the scoped read-only/
    // Advanced `Details…`. Neither is a second page or a separate lease.
    if (this.singleAgentRow(row)) {
      if (row.freshness === 'ready') buttons.push({ verb: 'change', text: 'Change [Enter]', id: row.id })
      buttons.push({ verb: 'details', text: 'Details…', id: row.id })
    } else if (row.specialist !== undefined && row.specialistAvailable !== false) {
      const special = this.specialistEntryFor(row.specialist)
      if (special !== undefined) {
        buttons.push({ verb: 'manage', text: special.label, id: row.id })
      }
    }
    if (row.id === 'startup-backend' && this.canOpenDaemonSetup()) {
      buttons.push({ verb: 'daemon-setup', text: 'Daemon setup…', id: row.id })
      if (row.onboarding !== undefined) buttons.push({ verb: 'onboarding', text: 'Continue setup… [O]', id: row.id })
    }
    return buttons
  }

  /**
   * The ONE explicit Manage entry of a specialist row: its factory (present
   * only when the composition supplied it) and its exact label. Each route has
   * its own wording — an MCP row must never inherit the Web page's
   * `Configure Web…`.
   */
  private specialistEntryFor(
    specialist: NonNullable<SettingsWorkspaceRow['specialist']>,
  ): { readonly label: string } | undefined {
    switch (specialist) {
      case 'subagent-settings':
        return this.intents.createSubagentSettingsPage === undefined ? undefined : { label: 'Open…' }
      case 'web-settings':
        return this.intents.createWebSettingsPage === undefined ? undefined : { label: 'Configure Web…' }
      case 'footer-configurator':
        return this.intents.createFooterConfiguratorPage === undefined ? undefined : { label: 'Configure footer…' }
      case 'keybindings':
        return this.intents.createKeybindingsPage === undefined ? undefined : { label: 'Configure shortcuts…' }
      case 'mcp-servers':
        return this.intents.createMcpServersPage === undefined ? undefined : { label: 'Manage MCP servers…' }
      case 'computer-use':
        return this.intents.createComputerUsePage === undefined ? undefined : { label: 'Manage Computer Use…' }
      case 'agent-loop-settings':
        // SUX-01: the single-value row paints NO `Manage…` button any more; its
        // preview owns the explicit `Change [Enter]` / `Details…` actions.
        return undefined
      case 'shell-execution-settings':
        return this.intents.createHostNumericSettingsPage === undefined ? undefined : { label: 'Open…' }
      case 'web-ui':
        // SUX-04: the Web UI page is a real Detail TENANT, so its ONE explicit
        // entry uses the SAME `Open…` wording as the other hosted pages.
        return this.intents.createWebUiPage === undefined ? undefined : { label: 'Open…' }
      case 'acp-access':
        // SUX-05: the ACP access page is a real Detail TENANT, so its ONE
        // explicit entry uses the SAME `Open…` wording as the other hosted
        // pages.
        return this.intents.createAcpAccessPage === undefined ? undefined : { label: 'Open…' }
    }
  }

  /** Paint the pinned action row, dropping every button that cannot fit WHOLE:
   *  the returned column ranges are the hit targets of what is really painted.
   *  The result is UNPADDED — the caller composes it with its decoration and
   *  fits the row exactly once. */
  private layoutButtons(
    width: number,
    buttons: readonly DetailButton[],
  ): { readonly text: string; readonly painted: readonly { readonly button: DetailButton; readonly startCol: number }[] } {
    let paint = ''
    let cells = 0
    const painted: { button: DetailButton; startCol: number }[] = []
    for (const button of buttons) {
      const gap = paint === '' ? 0 : 2
      const buttonCells = visibleWidth(button.text)
      if (cells + gap + buttonCells > width) break
      paint += ' '.repeat(gap) + color.primary(button.text)
      painted.push({ button, startCol: cells + gap })
      cells += gap + buttonCells
    }
    return { text: paint, painted }
  }

  /** The three Host-config scalars share one short, user-facing feedback
   *  vocabulary with the hosted pages. Every other row keeps the workspace's
   *  established settlement words. */
  private hostConfigFeedbackField(field: SettingsWorkspaceWritableField): boolean {
    return field === 'startup-backend' || field === 'visual-tools' || field === 'session-log-upload'
  }

  /** The commit status of the row's own field, as the last settlement reported
   *  it. Only the row that owns the phase shows it — never a global banner.
   *  The WORD and its tone are separate from the explanation so the pane can
   *  paint only the word with the semantic token (design language §3.2): a
   *  refused write must not look like a verified one. */
  private editStatus(row: SettingsWorkspaceRow, field: SettingsWorkspaceWritableField): SettingsCommitStatus | undefined {
    const phase = this.editPhase
    // A phase describes ONE registration: a same-id replacement never inherits
    // the previous record's pending/settled acknowledgement.
    const sameRegistration = phase.kind === 'browsing' || phase.registrationToken === row.extensionRegistrationToken
    if (!sameRegistration) return undefined
    const hostConfig = this.hostConfigFeedbackField(field)
    if (phase.kind === 'pending' && phase.field === field) {
      return hostConfig
        ? { word: 'Saving…', tone: 'muted', plain: true }
        : { word: 'Saving…', reason: 'the Host has not confirmed yet', tone: 'muted' }
    }
    if (phase.kind !== 'settled' || phase.field !== field) return undefined
    if (phase.outcome === 'verified') {
      const currentValue = row.edit?.options.find(option => option.current)?.value
      const observationMatches = hostConfig
        && phase.observation !== undefined
        && phase.verifiedValue !== undefined
        && currentValue === phase.verifiedValue
        && row.edit?.generation !== undefined
        && Object.is(phase.observation.generation, row.edit.generation)
        && phase.observation.revision === row.edit.revision
      if (hostConfig && row.freshness !== 'ready') {
        // The source is genuinely stale: keep the historical acknowledgement.
        return {
          word: 'Last-known · read-only',
          reason: 'Previous save completed; refresh to review.',
          tone: 'warning',
          plain: true,
        }
      }
      if (hostConfig && !observationMatches) {
        // The source is READY but a different observation: the old receipt is
        // obsolete, not read-only. Retire it and let the fresh row speak.
        return undefined
      }
      return hostConfig
        ? { word: 'Saved', tone: 'success', plain: true }
        : { word: 'Verified', reason: 'the authoritative read agrees', tone: 'success' }
    }
    if (phase.outcome === 'not-saved') {
      return {
        word: hostConfig ? 'Could not save' : 'Not saved',
        reason: phase.reason ?? 'the write was refused',
        tone: 'error',
        ...(hostConfig ? { plain: true as const } : {}),
      }
    }
    if (phase.outcome === 'indeterminate') {
      return {
        word: hostConfig ? 'Could not confirm save' : 'Outcome unknown',
        reason: phase.reason ?? 'the write could not be attributed',
        tone: 'warning',
        ...(hostConfig ? { plain: true as const, unknown: true as const } : {}),
      }
    }
    return {
      word: hostConfig ? 'Could not confirm save' : 'Commit accepted',
      reason: hostConfig
        ? phase.reason ?? 'the Host accepted the write, but its value could not be checked'
        : `verification unavailable${phase.reason === undefined ? '' : ` · ${phase.reason}`}`,
      tone: 'warning',
      ...(hostConfig ? { plain: true as const, unknown: true as const } : {}),
    }
  }

  private detailContent(
    row: SettingsWorkspaceRow,
    width: number,
    includeTitle: boolean,
    inlineChoice = false,
  ): { lines: string[]; primaryCount: number } {
    const labelWidth = width >= 26 ? 12 : 8
    const bodyWidth = Math.max(1, width - labelWidth)
    const fieldWidth = Math.min(bodyWidth, 64)
    const proseWidth = Math.min(bodyWidth, 72)
    const lines: string[] = []
    const fullFacts: string[] = []
    if (includeTitle) lines.push(color.textStrong(sanitizedPhysicalLine(row.label)))
    // Roles 3/4/5: labels are textDim, the PRIMARY field's value is `text` and
    // every secondary fact's value is one step weaker (`textDim`).
    const field = (
      label: string,
      value: string,
      ink: (text: string) => string = color.textDim,
      compact = false,
      room = fieldWidth,
    ): void => {
      const head = fit(color.textDim(label), labelWidth)
      const escaped = escapedPhysicalLine(value)
      if (compact) {
        const clipped = truncateToWidth(escaped, room, '…', false)
        lines.push(head + ink(clipped))
        if (visibleWidth(escaped) > room) {
          const fullLabel = `Full ${label.toLowerCase()}`
          const fullHead = fit(color.textDim(fullLabel), labelWidth)
          const wrapped = wrapTextWithAnsi(escaped, room)
          const parts = wrapped.length === 0 ? [''] : wrapped
          fullFacts.push(fullHead + ink(parts[0]!))
          for (const extra of parts.slice(1)) fullFacts.push(' '.repeat(labelWidth) + ink(extra))
        }
        return
      }
      const wrapped = wrapTextWithAnsi(escaped, room)
      const parts = wrapped.length === 0 ? [''] : wrapped
      lines.push(head + ink(parts[0]!))
      for (const extra of parts.slice(1)) lines.push(' '.repeat(labelWidth) + ink(extra))
    }
    /** Role 9: the status WORD carries the semantic token and the explanation
     *  stays one step weaker. The two are painted as SEPARATE SPANS before
     *  wrapping — `wrapTextWithAnsi` closes a span at a line end and re-opens it
     *  on the next line, so a status word that wraps on a very narrow pane keeps
     *  its tone on EVERY character. */
    const statusField = (label: string, word: string, reason: string | undefined, paint: (text: string) => string): void => {
      const head = fit(color.textDim(label), labelWidth)
      const body = reason === undefined
        ? paint(word)
        : `${paint(escapedPhysicalLine(word))}${color.textDim(` · ${escapedPhysicalLine(reason)}`)}`
      // A settlement reason is primary exception information: it keeps the
      // full pane width instead of the ordinary field cap.
      const wrapped = wrapTextWithAnsi(body, bodyWidth)
      const parts = wrapped.length === 0 ? [''] : wrapped
      lines.push(head + parts[0]!)
      for (const extra of parts.slice(1)) lines.push(' '.repeat(labelWidth) + extra)
    }
    const edit = row.edit
    if (inlineChoice) {
      // Keep the first two authoritative facts in the initial viewport; full
      // source text is appended to this same scrollable projection only when the
      // compact line actually had to truncate it.
      field('Value', row.summary, color.text, true)
      if (edit !== undefined) {
        if (edit.runtimeEffect !== undefined) field('Runtime', edit.runtimeEffect, color.textDim, true)
        if (edit.primary === 'persisted') {
          if (edit.persistedFacts === undefined) field('Runtime', edit.runtime, color.textDim, true)
          // The first fact is the row's primary Value; never paint it twice.
          else for (const fact of edit.persistedFacts.slice(1)) field('', fact, color.textDim, true)
        } else field('Persisted', edit.persisted, color.textDim, true)
      }
      lines.push(...fullFacts)
    } else {
      field('Value', row.summary, color.text)
    }
    if (row.value !== undefined && row.value !== row.summary) field('Source', row.value, color.textDim, false, bodyWidth)
    if (row.extensionOwner !== undefined) {
      // C2-R6: the registration's own facts. The Owner is the raw FULL owner
      // identity and the ID the raw registry id — never a display-name guess.
      // A registration with no selectable values is READ-ONLY and states it; a
      // current value outside the registered choices is reported instead of
      // being silently replaced or auto-selected.
      field('Owner', row.extensionOwner, color.textDim, false, bodyWidth)
      field('ID', extensionSettingIdOf(row.id), color.textDim, false, bodyWidth)
      if (edit === undefined) field('Choices', 'No selectable values registered')
      else if (!edit.options.some(option => option.current)) field('Choices', 'Current value is not in selectable choices')
    }
    if (edit !== undefined) {
      if (!inlineChoice) {
        if (edit.runtimeEffect !== undefined) field('Runtime', edit.runtimeEffect)
        if (edit.primary === 'persisted') {
          if (edit.persistedFacts === undefined) field('Runtime', edit.runtime)
          // The first fact is the row's primary Value; never paint it twice.
          else for (const fact of edit.persistedFacts.slice(1)) field('', fact)
        } else field('Persisted', edit.persisted)
      }
      const status = this.editStatus(row, edit.field)
      if (status !== undefined) {
        const paint = status.tone === 'success' ? color.success
          : status.tone === 'error' ? color.error
            : status.tone === 'warning' ? color.warning
              : color.textDim
        if (status.plain === true) {
          // The Host-config scalars paint the settlement as their own short
          // line: no generic `Status` label and no internal outcome word.
          for (const line of wrapTextWithAnsi(paint(escapedPhysicalLine(status.word)), Math.max(1, width))) {
            lines.push(line)
          }
          if (status.reason !== undefined) {
            const reason = escapedPhysicalLine(status.reason).trim()
            const sentence = /[.!?]$/u.test(reason) ? reason : `${reason}.`
            const detail = status.unknown === true
              ? `The change may have been saved. Refresh and check. ${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`
              : reason
            for (const line of wrapTextWithAnsi(color.textDim(detail), Math.max(1, width))) lines.push(line)
          }
        } else {
          statusField('Status', status.word, status.reason, paint)
        }
      }
      if (edit.options.length === 0) field('Choice', 'No candidate is available for this setting right now.')
    }
    // Abnormal currentness and its necessary reason are PRIMARY facts: a fit
    // grant must not put a read-only Open/Details action before the fact that
    // explains why this row is stale/unavailable. Normal scope/description
    // stay secondary and follow the actions.
    const abnormalFreshness = row.freshness === 'last-known'
      || row.freshness === 'unavailable'
      || row.freshness === 'read-error'
    if (abnormalFreshness) {
      field('Freshness', freshnessText(row, this.snapshot.configReadiness))
      if (row.freshness === 'read-error' && this.snapshot.readIssue !== undefined) {
        field('Issue', this.snapshot.readIssue, color.textDim, false, bodyWidth)
      }
    }
    const primaryCount = lines.length
    field('Scope', row.scope)
    if (!abnormalFreshness) field('Freshness', freshnessText(row, this.snapshot.configReadiness))
    field('Description', row.description, color.textDim, false, proseWidth)
    return { lines, primaryCount }
  }

  /**
   * The forward action a Rows-level Enter/Right really performs for the
   * selected row: mount its embedded specialist page, start its transient
   * choice, or enter the read-only Detail. It mirrors `enterDetail()` — a row
   * whose page cannot be composed or opened keeps `details` (never a false
   * `open`), and a pending commit cannot start a second choice so a writable
   * row falls back to `details`. The Rows bar word and its pointer target use
   * THIS one answer, so the painted action is the action.
   */
  private rowForwardAction(row: SettingsWorkspaceRow | undefined): 'open' | 'choose' | 'change' | 'details' {
    if (row?.specialist !== undefined) {
      // SUX-01: the single-value Agent row's forward verb is `change`: only a
      // CURRENT authoritative value advertises a writable entry, while an
      // unreadable/last-known row offers its truthful read-only `details`.
      if (this.singleAgentRow(row)) {
        return row.freshness === 'ready' ? 'change' : 'details'
      }
      return row.specialistAvailable === false || this.specialistEntryFor(row.specialist) === undefined
        ? 'details'
        : 'open'
    }
    if (row?.edit === undefined || row.edit.options.length === 0) return 'details'
    return this.editPhase.kind === 'pending' ? 'details' : 'choose'
  }

  /** The pinned Action Bar (design language §7): the surface's own actions
   *  first and `Esc` LAST, while `Esc` keeps the highest drop priority. Whole
   *  segments are dropped by priority through the shared row layout, so a hint
   *  is never cut mid-word. */
  private renderActionBar(plan: SettingsChromePlan): PaintedBarLine {
    const row = this.selectedRow()
    const rowAction = this.rowForwardAction(row)
    const back = this.focus === 'categories' ? 'Close [Esc]' : 'Back [Esc]'
    if (this.bodyFloor() < 1) return this.paintBar([{ text: back, priority: 8 }], plan.width)
    const setup = this.daemonSetup
    if (setup !== undefined) {
      const phase = setup.phase
      const confirm = phase.kind === 'choosing' && this.paintedSetupCandidate
      const done = phase.kind === 'settled' && phase.failure === undefined
      const action = confirm ? 'confirm' : done ? 'done' : undefined
      const segments: ActionBarSegment[] = [
        ...(confirm ? [{ text: this.runtimeOnboarding() && ((setup.onboarding?.kind === 'runtime-direct' && phase.selected === 'choose-daemon') || (setup.onboarding?.kind === 'runtime-daemon' && phase.selected === 'choose-direct')) ? 'Save and exit [Enter]' : 'Confirm [Enter]', priority: 7 }] : done ? [{ text: 'Done [Enter]', priority: 7 }] : []),
        ...(phase.kind === 'choosing' ? [{ text: 'Up/Down choose', priority: 4 }] : []),
        { text: 'PgUp/PgDn scroll', priority: 3 },
        { text: back, priority: 8 },
      ]
      return this.paintBar(segments, plan.width, [], [], action === undefined ? [] : [{ index: 0, id: action }])
    }
    let segments: ActionBarSegment[]
    let choiceFactScrollAvailable = false
    if (this.choiceField() !== undefined) {
      const detail = this.paintedPanes.detail
      const canNavigate = (detail?.optionRegion?.rows ?? 0) > 0 && this.paintedViewport >= 3
      const canReadFacts = (detail?.factRegion?.maxOffset ?? 0) > 0 && this.paintedViewport >= 3
      choiceFactScrollAvailable = canReadFacts
      segments = [
        ...canNavigate ? [{ text: 'Up/Down choose', short: 'Up/Down', priority: 5 }] : [],
        ...canReadFacts ? [{ text: 'PgUp/PgDn details', priority: 4 }] : [],
        ...this.paintedChoiceCandidateVisible && this.paintedViewport >= 3
          ? [CHOICE_CONFIRM_HINT]
          : [],
        CHOICE_BACK_HINT,
      ]
    } else if (this.editPhase.kind === 'pending') {
      const detailScroll = (this.paintedPanes.detail?.maxOffset ?? 0) > 0
      segments = [
        { text: 'Saving… · one write at a time', priority: 3 },
        ...(this.focus === 'categories' ? [
          { text: 'Up/Down select', priority: 4 },
          { text: 'Right open', priority: 6 },
          { text: 'Enter open', priority: 5 },
        ] : []),
        ...(this.focus === 'rows' ? [
          { text: 'Up/Down select', priority: 4 },
          { text: 'Left back', priority: 7 },
          { text: `Right ${rowAction}`, priority: 6 },
          { text: `Enter ${rowAction}`, priority: 5 },
        ] : []),
        ...(this.focus === 'detail' && detailScroll ? [
          { text: 'Up/Down scroll', priority: 4 },
          { text: 'PgUp/PgDn details', priority: 3 },
          { text: 'Left back', priority: 7 },
        ] : this.focus === 'detail' ? [{ text: 'Left back', priority: 7 }] : []),
        { text: back, priority: 8 },
      ]
    } else if (this.focus === 'categories') {
      segments = this.navigationActionBarSegments()
    } else if (this.focus === 'rows') {
      const singleRow = this.singleAgentRow(row)
      // C2-R6: on the Extensions Rows level Tab/Shift+Tab cycle the PLUGIN
      // GROUPS, so the bar advertises that instead of the root's `Tab panes`
      // region hint (which would be a false hint there). One group keeps the
      // root's own region hint: its Tab really is the focus key.
      const groupHints = singleRow ? [] : this.extensionGroupActionBarSegments()
      segments = [
        { text: 'Up/Down select', priority: 4 },
        { text: 'Left back', priority: 7 },
        // SUX-01: the single-value row's forward verb and its scoped secondary
        // disclosure are the TWO highest content hints after Back, and the two
        // halves of the SAME forward verb stay adjacent.
        ...singleRow
          ? [
            { text: `Enter ${rowAction}`, priority: 7.7 },
            ...(rowAction === 'change' ? [{ text: 'Right change', priority: 7.5 }] : []),
            { text: 'Details [?]', priority: 7.4 },
          ]
          : [
            // Backend has two independent actions. Prefer both over the
            // redundant Left back hint (Back [Esc] remains reachable).
            { text: `Right ${rowAction}`, priority: this.canOpenDaemonSetup() ? 7.5 : 6 },
            { text: `Enter ${rowAction}`, priority: 5 },
          ],
        { text: `${SETTINGS_LOCAL_KEYS.refresh} refresh`, priority: 2 },
        ...(singleRow
          ? []
          : groupHints.length > 0
            ? groupHints
            : this.currentRows().length > 0 ? this.regionActionBarHints('panes', true) : []),
        { text: back, priority: 8 },
      ]
    } else {
      const editable = row?.edit !== undefined && row.edit.options.length > 0
      const detailScroll = (this.paintedPanes.detail?.maxOffset ?? 0) > 0
      segments = [
        ...(editable ? [{ text: 'Enter choose', priority: 6 }] : []),
        // SUX-01: the Detail preview of the single-value row publishes the SAME
        // scoped disclosure; the body `Details…` action is its second route.
        ...(this.singleAgentRow(row) ? [{ text: 'Details [?]', priority: 7.3 }] : []),
        ...(detailScroll ? [{ text: 'Up/Down scroll', priority: 4 }] : []),
        ...(detailScroll ? [{ text: 'PgUp/PgDn details', priority: 3 }] : []),
        { text: `${SETTINGS_LOCAL_KEYS.refresh} refresh`, priority: 2 },
        { text: 'Left back', priority: 7 },
        ...(this.currentRows().length > 0 ? this.regionActionBarHints('panes', true) : []),
        { text: back, priority: 8 },
      ]
    }
    // Role 13: hints are the WEAKEST readable ink (`textMuted`), one step below
    // the diagnostic line, so the bar never competes with content. The shared
    // row layout already padded/truncated to the pane width.
    // Only the TWO BROWSE levels publish a painted forward target: the rail's
    // open/focus entry and the Rows level's truthful row action. A Detail-level
    // `Enter choose` is not a second pointer button (the Detail already paints
    // its own Change…/Manage… affordance).
    const openHints = this.focus === 'categories' || this.focus === 'rows' ? BAR_OPEN_HINTS : []
    // The scoped disclosure is admitted ONLY for the selected single-value row's
    // Rows/Detail browse levels; every other caller paints no such segment.
    const detailsHints = this.singleAgentRow(row) && (this.focus === 'rows' || this.focus === 'detail')
      ? BAR_DETAILS_HINTS
      : []
    const setupIndex = this.canOpenDaemonSetup() ? segments.length - 1 : -1
    if (setupIndex >= 0) segments.splice(setupIndex, 0, { text: 'Setup [S]', priority: 7.6 })
    const onboardingIndex = setupIndex >= 0 && row?.onboarding !== undefined ? segments.length - 1 : -1
    if (onboardingIndex >= 0) segments.splice(onboardingIndex, 0, { text: 'Onboarding [O]', priority: 7.7 })
    const rendered = this.paintBar(segments, plan.width, openHints, detailsHints,
      [...setupIndex < 0 ? [] : [{ index: setupIndex, id: 'open' as const }],
        ...onboardingIndex < 0 ? [] : [{ index: onboardingIndex, id: 'onboarding' as const }]])
    const choosing = this.choiceField() !== undefined
    this.paintedChoiceNavigation = choosing && rendered.line.includes('Up/Down')
    this.paintedChoiceFactScroll = choosing && choiceFactScrollAvailable
    this.paintedEnterConfirm = choosing && rendered.line.includes(CHOICE_CONFIRM_HINT.text)
    return rendered
  }

  // ── state helpers ────────────────────────────────────────────────────────

  private currentRows(): readonly SettingsWorkspaceRow[] {
    if (this.categoryId !== 'extensions') {
      return this.snapshot.rows.filter(row => row.category === this.categoryId)
    }
    // C2-R6: the Extensions Rows level pages ONE plugin group — the group of
    // the CURRENTLY SELECTED row. There is no second cursor: every movement,
    // count, scroll offset and hit map below reads THIS projection, and a row
    // id that no longer resolves is repaired by the directory/refresh path
    // (never by inventing a placeholder row or caching a group).
    const owner = this.selectedRow()?.extensionOwner
    if (owner === undefined) return []
    return this.snapshot.rows.filter(row => row.category === 'extensions' && row.extensionOwner === owner)
  }

  /** The owner groups of the CURRENT snapshot, in their FIRST-APPEARANCE order.
   *  This is a pure projection of the rows the snapshot already carries: no
   *  sort, no registry read, no cache, no second group cursor. */
  private extensionOwnerGroups(): readonly string[] {
    const groups: string[] = []
    const seen = new Set<string>()
    for (const row of this.snapshot.rows) {
      if (row.category !== 'extensions') continue
      const owner = row.extensionOwner
      if (owner === undefined || seen.has(owner)) continue
      seen.add(owner)
      groups.push(owner)
    }
    return groups
  }

  /** The index of the selected row's owner in `groups` (0 when the directory
   *  repair has not landed yet — the selected row always belongs to a group
   *  otherwise). */
  private extensionGroupIndex(groups: readonly string[]): number {
    const owner = this.selectedRow()?.extensionOwner
    const index = owner === undefined ? -1 : groups.indexOf(owner)
    return index < 0 ? 0 : index
  }

  /** Display-only labels for the owner groups. The FULL owner string stays the
   *  grouping identity; this projection only takes the fiber name after the
   *  first `:` and appends the owning fiber's uid when two groups would render
   *  the same name (`logger · 123`). `(anonymous)` covers an empty name, and
   *  every label crosses the existing terminal-safety projection. */
  private extensionDisplayNames(groups: readonly string[]): ReadonlyMap<string, string> {
    const parsed = groups.map(owner => {
      const separator = owner.indexOf(':')
      const uid = separator < 0 ? '' : owner.slice(0, separator)
      const name = separator < 0 ? owner : owner.slice(separator + 1)
      return { owner, uid, name: name === '' ? '(anonymous)' : name }
    })
    const counts = new Map<string, number>()
    for (const entry of parsed) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1)
    const labels = new Map<string, string>()
    for (const entry of parsed) {
      const duplicated = (counts.get(entry.name) ?? 0) > 1
      const label = duplicated && entry.uid !== '' ? `${entry.name} · ${entry.uid}` : entry.name
      labels.set(entry.owner, sanitizedPhysicalLine(label))
    }
    return labels
  }

  /** The Rows pane title of the current page. The Extensions page states its
   *  plugin group here (`Rows (m) · <label>`, degrading to `Rows (m) · i/N`
   *  and then `Rows (m)`), never on an extra physical row. */
  private rowsPaneTitle(width: number): string {
    const base = `Rows (${this.rowsPaneCount()})`
    if (this.categoryId !== 'extensions') return base
    const groups = this.extensionOwnerGroups()
    if (groups.length === 0) return base
    const position = `${this.extensionGroupIndex(groups) + 1}/${groups.length}`
    const owner = groups[this.extensionGroupIndex(groups)]
    const label = owner === undefined ? undefined : this.extensionDisplayNames(groups).get(owner)
    // `paneHeader` adds the active-device brackets around the title.
    const room = Math.max(1, width - 2)
    const full = label === undefined ? `${base} · ${position}` : `${base} · ${label}`
    return [full, `${base} · ${position}`, base].find(text => visibleWidth(text) <= room) ?? base
  }

  /** The count the Rows pane header states: the real snapshot rows of the
   *  selected legacy configuration category. */
  private rowsPaneCount(): number {
    return this.currentRows().length
  }

  /** The first row of ONE legacy configuration category. A direct page
   *  (About/Models/Account/Plugins) has NO row: the panel never borrows another
   *  category's row for it. */
  private firstRowOf(category: SettingsWorkspaceCategoryId): SettingsWorkspaceRowId | undefined {
    return this.snapshot.rows.find(row => row.category === category)?.id
  }

  private indexOfRow(rows: readonly SettingsWorkspaceRow[]): number {
    const index = rows.findIndex(row => row.id === this.rowId)
    return index < 0 ? 0 : index
  }

  private selectedRow(): SettingsWorkspaceRow | undefined {
    const row = this.snapshot.rows.find(candidate => candidate.id === this.rowId)
    // The Plugins category is a DIRECT page entry (no Rows level): a row of a
    // different category must never leak into its Detail preview.
    return row !== undefined && row.category === this.categoryId ? row : undefined
  }

  /**
   * Re-read the live facts WITHOUT touching the navigation, the commit phase or the
   * scroll. The runtime owner calls this whenever the runtime fact changes (an applied
   * palette, a cleared plugin-theme record, a new display preset): the projection is a
   * PULL snapshot, so a runtime value the writer applied before its write settled must
   * still reach the Detail — otherwise a pending (or slow, or failed) commit would keep
   * claiming the previous runtime value as the live one.
   */
  rereadFacts(): void {
    if (this.disposed) return
    this.adoptSnapshot(this.source.readSnapshot())
    // A live candidate source can change UNDER an open choice (a contribution
    // unloading re-numbers the rows). The chosen candidate is an IDENTITY, so the
    // phase is re-anchored on its VALUE: the highlight and the confirm keep naming the
    // same candidate, and a candidate whose source is gone drops the choice instead of
    // painting a confirm that can no longer dispatch it.
    this.reanchorChoice()
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Re-read the same authorities; keep the stable selection when it survives. */
  private refresh(requestRender = true): void {
    const next = this.source.readSnapshot()
    this.adoptSnapshot(next)
    if (!next.rows.some(row => row.id === this.rowId && row.category === this.categoryId)) {
      this.rowId = this.firstRowOf(this.categoryId)
      this.clearDaemonSetup()
    }
    this.detailOffset = 0
    this.bumpRevision()
    if (requestRender) this.intents.requestRender()
  }

  /** Every navigation/focus/refresh change bumps the state version a pending
   *  press must still match at release. */
  private bumpRevision(): void {
    this.revision += 1
  }

  /** The per-frame body floor at the LIVE terminal height: below it every
   *  navigation/clipboard action is hidden and therefore inert. Only the row
   *  allocation matters here, and that is a pure function of the height (the
   *  width only chooses the projection). The grant includes the pane header
   *  when present; the planner withholds that header unless a real content row
   *  remains, so a floor below 1 is also exactly "no real content row". */
  private bodyFloor(): number {
    const width = this.projectionWidth()
    return planSettingsChrome(
      width,
      this.intents.rows(),
      this.intents.notice() !== undefined,
    ).bodyRows
  }

  /** The projection width: the last painted frame's, else the LIVE terminal
   *  width — a key may arrive before the first paint, and the layout it belongs
   *  to must never be guessed from a missing frame. */
  private projectionWidth(): number {
    return this.chrome?.width ?? this.intents.columns()
  }

  /** The layout the last painted frame used (recorded beside `chrome`). */
  private paintedLayout: SettingsLayout | undefined
  /** The focus the last painted frame was produced under. A narrow frame paints
   *  ONE region, so a focus transfer changes what it shows even when the row plan
   *  is identical. */
  private paintedFocus: SettingsWorkspaceFocus | undefined

  /** Whether the ROOT's own destination frame has not painted yet. This covers
   *  the case the page-owned query cannot: at narrow widths a yield leaves no
   *  page grant to arm, yet the Categories frame has not been painted either. */
  private rootProjectionAwaitingPaint(): boolean {
    // SUX-08: a hosted page's projection can change without touching the root
    // focus/width (the Computer Use Overview↔Applications switch and its ONE
    // full-width risk view). Until a frame composed against the NEW projection
    // paints, no new key/pointer may act on the previous frame's surface.
    if (this.specialistPage !== undefined && this.paintedEmbeddedProjection !== undefined) {
      if (this.paintedEmbeddedProjection !== this.liveEmbeddedProjection()) return true
      const live = this.paintedEmbeddedProjection
      if ((live === 'tenant' || live === 'workbench' || live === 'workbench-fullwidth')
        && this.paintedFocus !== this.focus) return true
    }
    // SUX-06B: a workbench rail<->child focus transfer repaints a DIFFERENT
    // active device, bar wording and hit map. Until the destination frame
    // paints, only the real Esc may act (never a key that would navigate or
    // activate against the previous seat).
    if (this.webWorkbenchActive()) {
      if (this.paintedLayout === undefined) return false
      if (this.paintedFocus !== this.focus) return true
      // SUX-07: entering/leaving the MCP full-width form or a risk question
      // repaints the whole body projection (rail/list/detail disappear) without
      // a focus change. Until that frame paints, no new body target or business
      // key may act against the previous geometry.
      return this.paintedWorkbenchFullWidth !== undefined
        && this.paintedWorkbenchFullWidth !== this.workbenchLiveFullWidth()
    }
    // Scope: ONLY the embedded plugin page. It is the one direct page whose keys
    // the ROOT also intercepts (Shift+Tab) and whose yield swaps the narrow
    // projection; About/Models/Account own their gates and re-render synchronously,
    // and fencing them broke legitimate drill-down paths.
    if (this.categoryId !== 'plugins') return false
    if (this.paintedLayout === undefined) return false
    // BOTH directions of the narrow focus swap leave the painted frame behind:
    // content -> rail (the Categories frame has not painted) and rail -> content
    // (the page's grant may be unchanged, but the painted frame still shows the
    // rail). Until the destination frame paints, the root refuses the keys it
    // would otherwise dispatch into the new focus.
    return this.paintedFocus !== this.focus
  }


  /** Whether the live terminal geometry has outrun the last painted frame. The
   *  child grant value can stay identical across two heights (8→7 rows keeps
   *  the same body budget), so the root owns this per-terminal-frame fence. */
  private terminalGeometryStale(): boolean {
    return this.lastRenderWidth >= 0
      && (this.lastRenderWidth !== this.intents.columns() || this.lastRenderRows !== this.intents.rows())
  }

  /**
   * Whether the LIVE root chrome would paint a different row allocation than the
   * last painted frame. The App notice is a chrome input that moves/shrinks the
   * rail, the legacy panes, the direct content box AND the child grant without
   * changing the terminal size, so no pointer gesture may resolve against the
   * previous frame's hit maps until that frame repaints.
   */
  private chromeGeometryStale(): boolean {
    const painted = this.chrome
    if (painted === undefined) return true
    const live = planSettingsChrome(
      this.intents.columns(),
      this.intents.rows(),
      this.intents.notice() !== undefined,
    )
    return !sameChromeRows(painted, live)
  }

  /** Whether the ROOT-owned legacy hit map/panes belong to a state version that
   *  has already moved. The inline-choice phase no longer participates in the
   *  row allocation, so `chromeGeometryStale` cannot catch a phase transition by
   *  itself any more; the existing `paintedRevision` is the map identity a fresh
   *  press/release must still match. Auth/Plugin/tenant/Workbench pages keep
   *  their own grant/currentness owners, and DIRECT pages (About/Models/Account/
   *  Plugins) are excluded: they have no inline choice and their async fact
   *  publication may bump the revision between a valid paint and the user's
   *  click, which is not a stale hit map. */
  private rootMapAwaitingPaint(): boolean {
    return this.specialistPage === undefined
      && this.authPage === undefined
      && !isDirectCategory(this.categoryId)
      && this.paintedRevision !== this.revision
  }

  /** Whether a wheel over the LEGACY projection would be interpreted against a
   *  different phase or visible-pane set than the one the frame painted. A
   *  candidate scroll bumps `revision` on every step, so `paintedRevision`
   *  cannot gate a wheel burst; the painted option region (present exactly for a
   *  content-row choice) and the narrow/medium focus projection are the
   *  observable proofs instead. */
  private legacyWheelProjectionStale(): boolean {
    if (this.specialistPage !== undefined || this.authPage !== undefined || this.categoryId === 'plugins') return false
    if (layoutForWidth(this.intents.columns()) !== 'wide'
      && this.paintedFocus !== undefined && this.paintedFocus !== this.focus) return true
    return (this.choiceField() !== undefined) !== (this.paintedPanes.detail?.optionRegion !== undefined)
  }

  /** The current projection (see {@link projectionWidth}). */
  private currentLayout(): SettingsLayout {
    return layoutForWidth(this.projectionWidth())
  }

  // ── the embedded specialist page (C2-R3) ──────────────────────────────────

  /**
   * SUX-06B/SUX-07: the ONE Adaptive Workbench authority. It is the mounted
   * specialist SLOT plus its row route — never the selected row, the category
   * name, a painted label or the factory's mere presence. The Web Search /
   * Fetch page and the MCP servers page are the TWO real consumers.
   */
  private webWorkbenchActive(): boolean {
    if (this.specialistPage === undefined) return false
    // SUX-08: the Computer Use page switches between the Standard Detail tenant
    // (Overview) and this SAME workbench (Applications / its ONE dangerous
    // confirmation). The page owns that discriminator; the Root keeps no second
    // local view state.
    return this.specialistRow === 'web-settings'
      || this.specialistRow === 'mcp-servers'
      || this.specialistPage.embeddedWorkbenchActive?.() === true
  }

  /** SUX-07: whether the mounted workbench's CURRENT sub-view needs the whole
   *  body (the MCP form and its confirmations). */
  private workbenchLiveFullWidth(): boolean {
    return this.webWorkbenchActive()
      && this.specialistPage?.workbenchRequiresFullWidth?.() === true
  }

  /** Whether the workbench really paints a SECOND region beside the current
   *  seat (the 76+ / 6+ pair). A full-width sub-view or a one-region grant
   *  makes Tab/Shift+Tab inert. */
  private webWorkbenchPairAvailable(): boolean {
    return !this.workbenchLiveFullWidth()
      && this.intents.columns() >= SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS
      && this.webWorkbenchLiveContentRows() >= 6
  }

  /** The REAL content rows the LIVE chrome grants the Web workbench. A zero
   *  answer makes the frame a truthful Back row: no hidden body key is admitted. */
  private webWorkbenchLiveContentRows(): number {
    const plan = planSettingsChrome(
      this.intents.columns(),
      this.intents.rows(),
      this.intents.notice() !== undefined,
    )
    return chromeGeometry(plan).contentRows
  }

  /** Retire the mounted Web workbench and restore the REAL initiating level. */
  private closeWebWorkbench(): void {
    const origin = this.webReturnLevel
    this.closeSpecialist()
    if (origin !== undefined) this.focus = origin
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Hand the keyboard from the visible Categories rail to the mounted Web
   *  page WITHOUT re-mounting, re-reading or activating anything. */
  private focusWebWorkbench(): void {
    if (!this.webWorkbenchActive()) return
    this.commitWebSeat('detail')
    this.pressedGesture = undefined
    this.specialistPressed = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Commit the mounted Web page's keyboard seat synchronously. The logical
   *  owner changes NOW; the next frame merely publishes it. Used by every
   *  transition where that instance survives: rail Open/Tab, an admitted
   *  list-row pointer handoff, a same-category yield and the initial mount. */
  private commitWebSeat(focus: SettingsWorkspaceFocus): void {
    if (!this.webWorkbenchActive()) return
    this.focus = focus
    if (this.specialistPage !== undefined) this.specialistPage.focused = focus === 'detail'
  }

  /** Hand the keyboard from the untouched Web list back to the visible rail.
   *  The page keeps its instance, list cursor, Detail draft and scroll. */
  private yieldWebWorkbenchToRail(): void {
    const page = this.specialistPage
    if (page === undefined || !this.webWorkbenchActive()) return
    if (page.webWorkbenchCanYieldToRail?.() !== true) return
    page.cancelPointer?.()
    this.commitWebSeat('categories')
    this.pressedGesture = undefined
    this.specialistPressed = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * Mount the ONE embedded specialist page for a row that carries
   * `specialist` (the existing subagent allowlist picker, the Web Search /
   * Fetch settings page). The factory runs only on an explicit Manage/Enter; a
   * category change, the page's own `done` (Esc) or this workspace's teardown
   * retires the instance exactly once. The panel never reads or writes the
   * settings section itself.
   */
  private openSpecialist(
    row: SettingsWorkspaceRow,
    entry?: 'change' | 'details',
    /** SUX-06B: the REAL level the explicit entry started from, captured before
     *  `enterDetail` moved the focus to the Detail seat. Only the Web workbench
     *  consumes it; every other embedded page keeps its existing return. */
    webOrigin?: 'rows' | 'detail',
  ): void {
    if (row.specialist === undefined) return
    // A row whose page is refused right now never starts Host or catalog IO.
    if (row.specialistAvailable === false) return
    if (this.specialistPage !== undefined) return
    // SUX-01/02/03/04/05: a Detail tenant is hosted inside the REAL Detail
    // pane, so it must be entered only when that pane really grants a content
    // row — a body row that the pane header would consume is not enough. The
    // ACP page's typed `/acp` deeplink goes through this SAME floor, so it can
    // never mount on the old full-width body grant.
    if (row.specialist === 'agent-loop-settings' || row.specialist === 'shell-execution-settings'
      || row.specialist === 'subagent-settings' || row.specialist === 'web-ui'
      || row.specialist === 'acp-access' || row.specialist === 'computer-use') {
      const plan = planSettingsChrome(
        this.projectionWidth(),
        this.intents.rows(),
        this.intents.notice() !== undefined,
      )
      if (chromeGeometry(plan).contentRows < 1) return
    }
    // A grant that cannot paint the page's real content never starts it: the
    // allowlist picker needs a candidate row and the Web Search / Fetch page
    // needs one real row (its list or its detail) above the single Action Bar.
    // The two C2-R5 pages may be mounted with ZERO content rows (bar-only)
    // because a command deeplink must still land on them and their own bar keeps
    // Esc reachable. The Detail tenants (Agent/Shell/Subagent/Web UI) already
    // required a REAL content row above.
    const floor = row.specialist === 'subagent-settings'
      || row.specialist === 'agent-loop-settings'
      || row.specialist === 'shell-execution-settings'
      ? 1
      : row.specialist === 'web-settings' || row.specialist === 'mcp-servers' || row.specialist === 'computer-use'
        || row.specialist === 'web-ui' || row.specialist === 'acp-access'
        ? 1
        : 0
    if (this.bodyFloor() < floor) return
    // SUX-04: a Detail TENANT is mounted into the Detail pane, so the keyboard
    // focus must actually BE that pane. The row/Enter entry already transferred
    // it via enterDetail; a typed `/web` deeplink opens the SAME tenant from the
    // Rows level, so it lands here and must own the active device from its first
    // frame instead of leaving the passive Rows header focused.
    if (this.detailTenantRow(row)) this.focus = 'detail'
    let page: EmbeddedSpecialistPage | undefined
    // The page's own `done` closes THIS instance only: a stale late callback of a
    // retired page can never close a newer one (instance-identity fence).
    const done = (): void => {
      if (this.specialistPage !== page) return
      // SUX-06B/SUX-07: the mounted workbench returns to the REAL level it was
      // opened from (Rows or Detail), never to a guessed intermediate pane.
      if (row.specialist === 'web-settings' || row.specialist === 'mcp-servers') {
        this.closeWebWorkbench()
        return
      }
      // SUX-08: the Overview tenant returns to the level the explicit entry
      // started from (Tools Rows, or the pre-existing Detail preview). It never
      // lands on an intermediary level the user never asked for.
      const cuaReturn = row.specialist === 'computer-use' ? this.cuaReturnLevel : undefined
      this.closeSpecialist()
      if (cuaReturn === 'detail') {
        this.intents.requestRender()
        return
      }
      if (cuaReturn === 'rows') {
        if (this.focus === 'detail') this.leaveDetailTo('rows')
        return
      }
      // C2-R5: the two professional editors are opened FROM the row list and
      // closing one returns there — a second back key (Esc or `←`) steps to the
      // category rail like every other Settings level, instead of first landing
      // on a Detail summary the user never asked for. The other embedded pages
      // keep their documented `Detail → row` ladder.
      if ((row.specialist === 'footer-configurator' || row.specialist === 'keybindings' || row.specialist === 'subagent-settings'
        || row.specialist === 'agent-loop-settings' || row.specialist === 'shell-execution-settings' || row.specialist === 'web-ui'
        || row.specialist === 'acp-access')
        && this.focus === 'detail') {
        this.leaveDetailTo('rows')
      }
    }
    const changed = (): void => { this.refreshSpecialistSummary() }
    switch (row.specialist) {
      case 'subagent-settings':
        page = this.intents.createSubagentSettingsPage?.(done, changed)
        break
      case 'web-settings':
        page = this.intents.createWebSettingsPage?.(done, (initial) => {
          this.navigateWebCredentialToModels(initial)
        })
        break
      case 'footer-configurator':
        page = this.intents.createFooterConfiguratorPage?.(done, changed)
        break
      case 'keybindings':
        page = this.intents.createKeybindingsPage?.(done, changed)
        break
      case 'mcp-servers':
        page = this.intents.createMcpServersPage?.(done)
        break
      case 'computer-use':
        page = this.intents.createComputerUsePage?.(done, () => this.navigateComputerUseToPlugins())
        break
      case 'web-ui':
        page = this.intents.createWebUiPage?.(done)
        break
      case 'acp-access':
        page = this.intents.createAcpAccessPage?.(done)
        break
      case 'agent-loop-settings':
        page = this.intents.createHostNumericSettingsPage?.(
          'agent-loop',
          done,
          changed,
          entry === 'details' ? 'details' : 'change',
        )
        break
      case 'shell-execution-settings':
        page = this.intents.createHostNumericSettingsPage?.('shell-execution', done, changed)
        break
    }
    if (page === undefined) return
    // The factory may run a synchronous callback that already changed the
    // workspace (a stale request): a page built for a superseded state must not
    // be mounted, and it may never replace an instance another owner mounted
    // during that same callback.
    if (this.disposed || this.specialistPage !== undefined
      || this.categoryId !== row.category || this.rowId !== row.id) {
      page.dispose()
      return
    }
    this.specialistPage = page
    this.specialistRow = row.id
    this.webReturnLevel = row.specialist === 'web-settings' || row.specialist === 'mcp-servers' ? (webOrigin ?? 'detail') : undefined
    this.cuaReturnLevel = row.specialist === 'computer-use' ? (webOrigin ?? 'rows') : undefined
    if (row.specialist === 'web-settings' || row.specialist === 'mcp-servers') this.commitWebSeat(this.focus)
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * C2-R5: consume the ONE typed deeplink page on the first real frame that can
   * paint it. The pending intent is cleared BEFORE the factory runs, so a
   * synchronous callback can never mount it twice; a page whose row/frame is no
   * longer the selected one is simply not mounted (the command layer already
   * validated the pair before it took the lease).
   */
  private consumeInitialSpecialist(): void {
    const pending = this.pendingInitialSpecialist
    if (pending === undefined) return
    this.pendingInitialSpecialist = undefined
    this.settleInitialSpecialist(this.mountInitialSpecialist(pending))
  }

  /** The command-facing settlement: resolved on the first frame that consumes
   *  the intent, or on a real failure/teardown. */
  whenInitialSpecialistSettled(): Promise<SettingsInitialSpecialistSettlement> {
    return this.initialSpecialistSettlement
  }

  private settleInitialSpecialist(result: SettingsInitialSpecialistSettlement): void {
    const settle = this.resolveInitialSpecialist
    if (settle === undefined) return
    this.resolveInitialSpecialist = undefined
    settle(result)
  }

  /** Create the pending typed page on the LEASED first frame. No page is built
   *  before this call, and a refusal is reported to the command as a real error. */
  private mountInitialSpecialist(pending: {
    readonly rowId: SettingsWorkspaceRowId
    readonly specialist: SettingsWorkspaceSpecialistRoute
  }): SettingsInitialSpecialistSettlement {
    if (this.disposed) return { ok: false, reason: 'the Settings workspace was disposed before the page opened' }
    if (this.specialistPage !== undefined) return { ok: true }
    if (this.rowId !== pending.rowId) {
      return { ok: false, reason: `the ${pending.specialist} deeplink row is no longer selected` }
    }
    const row = this.snapshot.rows.find(candidate => candidate.id === pending.rowId)
    if (row?.specialist !== pending.specialist) {
      return { ok: false, reason: `the ${pending.specialist} row is not available in this snapshot` }
    }
    this.openSpecialist(row)
    if (this.specialistPage === undefined) {
      return { ok: false, reason: `the ${pending.specialist} page could not be created` }
    }
    return { ok: true }
  }

  /** Retire the embedded specialist page. A write it already dispatched keeps
   *  settling in its own owner; nothing here can revive the page. */
  private closeSpecialist(): void {
    const page = this.specialistPage
    if (page === undefined) return
    this.specialistPage = undefined
    this.specialistRow = undefined
    this.webReturnLevel = undefined
    this.cuaReturnLevel = undefined
    this.paintedSpecialistBox = undefined
    this.paintedWorkbenchFullWidth = undefined
    this.tenantBarLine = undefined
    page.focused = false
    page.dispose()
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.specialistPressed = undefined
    // The row summary is re-read from the OFFICIAL section on the way back: the
    // frame the user returns to never shows the pre-write summary.
    this.snapshot = this.source.readSnapshot()
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * The picker settled ONE of its writes: re-read the snapshot the rows project
   * from, so the Agent row summary follows the official section.
   *
   * A write that settles AFTER the user closed the picker still refreshes the
   * facts of the workspace the user is now looking at — the page instance is
   * spent, but the workspace is not. This refreshes the ROW FACTS only: it
   * never re-mounts a picker, never moves the row/focus selection and never
   * touches a closed screen.
   */
  private refreshSpecialistSummary(): void {
    if (this.disposed) return
    this.snapshot = this.source.readSnapshot()
    this.bumpRevision()
    this.intents.requestRender()
  }

  // ── the Detail tenants (Agent single / Shell group / Subagent group / Web / ACP) ─

  /**
   * Whether the ONE mounted specialist is one of the real Detail TENANTS (the
   * Agent single value, the Shell grouped fields, the Subagent grouped fields,
   * the Web UI page or the ACP access page). The authority is the real mounted
   * slot plus its row id — never the selected-but-not-entered row, the
   * category, the terminal width or the mere presence of a factory.
   */
  private detailTenantActive(): boolean {
    if (this.specialistPage === undefined) return false
    if (this.specialistRow === 'computer-use') return this.specialistPage.embeddedWorkbenchActive?.() !== true
    return this.specialistRow === 'agent-loop' || this.specialistRow === 'shell-execution'
      || this.specialistRow === 'subagent-settings' || this.specialistRow === 'web-ui'
      || this.specialistRow === 'acp-access'
  }

  /** Whether this ROW's visible route is a hosted Detail tenant. It is the
   *  ENTRY-side question, while `singleAgentRow` below stays the Agent-only
   *  presentation fact. Each tenant's own factory is its presence proof: the
   *  Subagent tenant never depends on the numeric factory, the Web tenant
   *  never depends on the Web Search / Fetch page's factory, and the ACP
   *  tenant never depends on the Web factory. */
  private detailTenantRow(row: SettingsWorkspaceRow | undefined): boolean {
    if (row?.specialist === 'computer-use') return this.intents.createComputerUsePage !== undefined
    if (row?.specialist === 'subagent-settings') return this.intents.createSubagentSettingsPage !== undefined
    if (row?.specialist === 'web-ui') return this.intents.createWebUiPage !== undefined
    if (row?.specialist === 'acp-access') return this.intents.createAcpAccessPage !== undefined
    if (this.intents.createHostNumericSettingsPage === undefined) return false
    return row?.specialist === 'agent-loop-settings' || row?.specialist === 'shell-execution-settings'
  }

  /** The ONE row whose visible route is the inline single-value Detail. */
  private singleAgentRow(row: SettingsWorkspaceRow | undefined): boolean {
    return row?.specialist === 'agent-loop-settings' && this.intents.createHostNumericSettingsPage !== undefined
  }

  /**
   * Compose the tenant body inside the REAL Detail grant: the page receives the
   * content rows PLUS this frame's ONE physical bar row, its own last line is
   * captured as that bar, and its body is fitted/padded to the EXACT content
   * rows. The painted box is the child's real body cells, so a press outside it
   * can never reach the child.
   */
  private detailTenantLines(width: number, rows: number, x: number, top: number): string[] {
    const page = this.specialistPage
    if (page === undefined) return []
    page.focused = true
    page.setMaxRows(rows + 1)
    const child = page.render(width).slice(0, rows + 1)
    this.tenantBarLine = child[child.length - 1] ?? ''
    this.paintedSpecialistBox = { x, top, width, rows }
    const body: string[] = []
    for (let index = 0; index < rows; index += 1) body.push(fit(child[index] ?? '', width))
    return body
  }

  /** A frame with NO body row still grants the tenant its OWN bar: the real
   *  Esc/wait of the current state stays reachable at the shortest terminals. */
  private paintTenantBarOnly(width: number): void {
    const page = this.specialistPage
    if (page === undefined) return
    page.focused = true
    page.setMaxRows(1)
    this.tenantBarLine = page.render(width)[0] ?? ''
  }

  /**
   * The ONE user parent-leave gate of the mounted tenant. A clean page releases
   * immediately; a page that holds a draft or an unknown outcome opens its own
   * question and calls the captured continuation only after the user really
   * confirms. The continuation re-proves the SAME mounted instance, the source
   * selection and a still-legal destination before it retires anything.
   */
  private guardTenantLeave(target: SpecialistParentLeaveTarget, apply: () => void): boolean {
    const page = this.specialistPage
    if (page === undefined || !this.detailTenantActive()) { apply(); return true }
    const instance = page
    const sourceCategory = this.categoryId
    const sourceRow = this.rowId
    const continuation = (): void => {
      if (this.disposed) return
      if (this.specialistPage !== instance || this.specialistRow !== sourceRow) return
      if (this.categoryId !== sourceCategory || this.rowId !== sourceRow) return
      if (!this.legalLeaveTarget(target)) {
        // The destination vanished while the question was open. The user already
        // discarded, so the ONE safe disposition is the source level itself: the
        // vanished target is refused (never applied, never requeued, never
        // redirected to a same-named owner).
        this.closeSpecialist()
        this.leaveDetailTo('rows')
        return
      }
      // The child already committed its question state and revoked its grants:
      // this is the ONE retirement of the SAME instance before the transaction.
      this.closeSpecialist()
      apply()
    }
    if (page.requestParentLeave?.(target, continuation) === 'allow') {
      this.closeSpecialist()
      apply()
      return true
    }
    return false
  }

  /** A destination is legal only if it is a member of the CURRENT directory and
   *  one of the real focus levels (never a stale captured coordinate). */
  private legalLeaveTarget(target: SpecialistParentLeaveTarget): boolean {
    if (target.focus !== 'categories' && target.focus !== 'rows' && target.focus !== 'detail') return false
    if (!this.isSelectableCategory(target.categoryId)) return false
    if (isDirectCategory(target.categoryId)) return target.rowId === undefined
    if (target.rowId === undefined) return false
    return this.snapshot.rows.some(row => row.id === target.rowId && row.category === target.categoryId)
  }

  /** Whether the LAST frame really painted the scoped `Details` affordance of
   *  the selected single-value row (the Rows bar span or its body action). */
  private paintedDetailsAffordance(): boolean {
    return this.paintedTargets.some(target => target.kind === 'bar-details' || target.kind === 'details')
  }

  /**
   * Paint the embedded specialist page inside the SHARED Settings chrome: the
   * root keeps the ONE Header/Metadata/rule/notice and the ONE physical
   * last-row Action Bar; the picker contributes its business body and its own
   * semantic hint line, which becomes that last row exactly like a direct
   * page's bar. Its hit map is exclusively the picker's own last-painted
   * geometry — the rows/detail panes behind it publish nothing.
   */
  private renderSpecialistPage(plan: SettingsChromePlan): string[] {
    const lines: string[] = []
    const page = this.specialistPage
    if (plan.headerRows === 1) lines.push(...this.renderHeader(plan))
    if (plan.metaRows === 1) lines.push(this.renderMetadata(plan))
    if (plan.ruleRows === 1) lines.push(color.border('─'.repeat(Math.max(1, plan.width))))
    if (plan.noticeRows === 1) lines.push(this.renderNotice(plan))
    const geometry = chromeGeometry(plan)
    if (plan.paneHeaderRows === 1) {
      // The page owns its own column projection: the Web page names BOTH of its
      // columns, the allowlist picker is a single list.
      lines.push(fit(
        page?.paneHeader?.(plan.width) ?? this.paneHeader(page?.title ?? '—', true),
        plan.width,
      ))
    }
    const contentRows = geometry.contentRows
    // The picker is granted the body rows PLUS the one physical action row: its
    // own row-budgeted render already carries its semantic hint as the LAST
    // line, which becomes this frame's bar exactly like a direct page's.
    const childRows = Math.max(1, contentRows + plan.actionRows)
    let child: readonly string[] = []
    if (page !== undefined) {
      page.focused = true
      page.setMaxRows(childRows)
      child = page.render(plan.width).slice(0, childRows)
    }
    // The picker's LOCAL last line is its semantic hint: it becomes this
    // frame's ONE physical last-row Action Bar, exactly like a direct page's.
    const body = child.slice(0, Math.max(0, child.length - 1))
    for (let index = 0; index < contentRows; index += 1) lines.push(fit(body[index] ?? '', plan.width))
    lines.push(fit(child[child.length - 1] ?? '', plan.width))
    // The page's OWN painted cells are the only pointer grant of this frame: the
    // rows/detail panes behind it publish nothing, so a click can never leak
    // through to a hidden column.
    // The picker is granted the full frame width and its own rows start at the
    // first body line, so a page-local cell is `event - {0, contentTop}`.
    this.paintedSpecialistBox = page === undefined
      ? undefined
      : { x: 0, top: geometry.contentTop, width: plan.width, rows: contentRows }
    // The last row's Esc target stays the ROOT's single owner. The child's
    // own NON-Esc Action-Bar spans are registered as DELEGATED targets: the
    // root owns the physical row and forwards the release to the child's
    // `activateBarSpan` (never a second mouse handler over the same cells).
    const barSpan = page?.paintedEscapeSpan?.()
    const delegated = (page?.paintedBarSpans?.() ?? []).map(span => ({
      kind: 'bar-span' as const,
      id: span.id,
      row: lines.length - 1,
      startCol: span.startCol,
      endCol: span.endCol,
    }))
    this.paintedTargets = [
      ...barSpan === undefined ? [] : [this.barEscapeTarget(lines.length - 1, barSpan)],
      ...delegated,
    ]
    this.paintedPanes = {}
    this.paintedContentBox = undefined
    this.paintedRevision = this.revision
    return lines.slice(0, plan.rows)
  }

  // ── SUX-06B: the Adaptive Web Search / Fetch Workbench ────────────────────

  /**
   * The frozen REAL projection of the Web workbench for THIS frame. Every cell
   * derives from the live chrome grant, the root focus and the frozen §4.2
   * thresholds — never from the terminal alone, the category name or the page's
   * content. `paintChild` is false ONLY when the rail is the one current region
   * (a narrow or short grant that cannot show a second pane).
   */
  private webWorkbenchProjection(plan: SettingsChromePlan): {
    readonly railWidth: number
    readonly childX: number
    readonly childWidth: number
    readonly childRows: number
    readonly allowDual: boolean
    readonly paintChild: boolean
  } {
    const width = plan.width
    const rows = chromeGeometry(plan).contentRows
    const railFocus = this.focus === 'categories'
    if (rows < 1) {
      return { railWidth: 0, childX: 0, childWidth: 0, childRows: 0, allowDual: false, paintChild: false }
    }
    // SUX-07: the MCP configuration form and every risk question own the whole
    // body at every width. No rail/list/detail background is published, so a
    // hidden parent cell can never be clicked behind the full-width view.
    if (this.workbenchLiveFullWidth()) {
      return { railWidth: 0, childX: 0, childWidth: width, childRows: rows, allowDual: false, paintChild: true }
    }
    // A short grant has one current logical region only: the rail, or the
    // child's current local region. It never invents a second visible pane.
    if (rows < 6) {
      return railFocus
        ? { railWidth: width, childX: 0, childWidth: 0, childRows: 0, allowDual: false, paintChild: false }
        : { railWidth: 0, childX: 0, childWidth: width, childRows: rows, allowDual: false, paintChild: true }
    }
    // W >= 120: the rail stays beside the Web List and the Detail column. The
    // child width is the full remaining grant, so its own 34-cell List split
    // always leaves the 40-cell Detail floor.
    if (width >= 120) {
      const railWidth = wideCategoryWidth(width)
      const childX = railWidth + COLUMN_GAP
      return {
        railWidth,
        childX,
        childWidth: Math.max(1, width - childX),
        childRows: rows,
        allowDual: true,
        paintChild: true,
      }
    }
    // 76..119: the adjacent pair moves with the keyboard. Rail focus shows
    // `Categories | Web List`; child focus gives the whole frame to
    // `Web List | Details`.
    if (width >= SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS) {
      if (railFocus) {
        const railWidth = MEDIUM_CATEGORY_WIDTH
        const childX = railWidth + COLUMN_GAP
        return {
          railWidth,
          childX,
          childWidth: Math.max(1, width - childX),
          childRows: rows,
          allowDual: false,
          paintChild: true,
        }
      }
      return { railWidth: 0, childX: 0, childWidth: width, childRows: rows, allowDual: true, paintChild: true }
    }
    // Below 76 columns exactly ONE column is painted.
    return railFocus
      ? { railWidth: width, childX: 0, childWidth: 0, childRows: 0, allowDual: false, paintChild: false }
      : { railWidth: 0, childX: 0, childWidth: width, childRows: rows, allowDual: false, paintChild: true }
  }

  /** The Web workbench's ONE physical bar while the Categories rail owns the
   *  keyboard: the Root's painted Open is the pointer analogue of Enter/Right,
   *  and Back leaves the workbench for the REAL initiating level. */
  private renderWebWorkbenchRailBar(width: number): PaintedBarLine {
    return this.paintBar([
      { text: 'Up/Down select', priority: 4 },
      { text: 'Enter open', priority: 5 },
      { text: 'Right open', priority: 6 },
      ...(this.webWorkbenchPairAvailable() ? this.regionActionBarHints('focus', false) : []),
      { text: 'Back [Esc]', priority: 8 },
    ], width, BAR_OPEN_HINTS)
  }

  /**
   * Paint the Adaptive Web workbench inside the SHARED Settings chrome: the
   * Root keeps the ONE Header/Metadata/rule/notice, the ONE real Categories rail
   * projected by the existing elastic rules, the ONE physical last-row Action
   * Bar and the ONE pointer gesture authority. The child page paints only its
   * own List/Detail body and its semantic bar wording — it never registers a
   * second physical row, focus owner or hit map outside its real grant.
   */
  private renderWebWorkbench(plan: SettingsChromePlan): string[] {
    const page = this.specialistPage
    const lines: string[] = []
    const targets: HitTarget[] = []
    if (plan.headerRows === 1) lines.push(...this.renderHeader(plan))
    if (plan.metaRows === 1) lines.push(this.renderMetadata(plan))
    if (plan.ruleRows === 1) lines.push(color.border('─'.repeat(Math.max(1, plan.width))))
    if (plan.noticeRows === 1) lines.push(this.renderNotice(plan))
    const geometry = chromeGeometry(plan)
    const contentTop = geometry.contentTop
    const contentRows = geometry.contentRows
    const projection = this.webWorkbenchProjection(plan)
    this.paintedViewport = Math.max(1, contentRows)
    const childVisible = projection.paintChild && projection.childRows > 0 && page !== undefined
    let child: readonly string[] = []
    let childBar = ''
    if (page !== undefined) {
      // The child keeps the keyboard seat even on a zero-body frame: its own
      // Esc ladder must still run through the real Back row. Every other body
      // key is refused by the Root while the grant has no content row.
      page.focused = this.focus === 'detail'
      if (childVisible) {
        page.setWebWorkbenchGrant?.({
          width: projection.childWidth,
          rows: projection.childRows,
          barWidth: plan.width,
          allowDual: projection.allowDual,
        })
        const rendered = page.render(projection.childWidth).slice(0, projection.childRows + 1)
        child = rendered.slice(0, projection.childRows)
        childBar = rendered[projection.childRows] ?? ''
      }
    }
    if (plan.paneHeaderRows === 1) {
      const railTitle = `Categories (${this.currentCategoryOrder().length})`
      if (projection.railWidth > 0 && !projection.paintChild) {
        // ONE current region: the rail's own header spans the frame; no empty
        // second pane header is invented beside it.
        lines.push(fit(this.paneHeader(railTitle, this.focus === 'categories'), plan.width))
      } else {
        const railHeader = projection.railWidth > 0
          ? fit(this.paneHeader(railTitle, this.focus === 'categories'), projection.railWidth)
          : ''
        const childHeader = childVisible && page !== undefined
          ? fit(page.paneHeader?.(projection.childWidth) ?? this.paneHeader(page.title, this.focus === 'detail'), projection.childWidth)
          : ''
        lines.push(projection.railWidth > 0
          ? `${railHeader}${' '.repeat(COLUMN_GAP)}${childHeader}`
          : fit(childHeader, plan.width))
      }
    }
    const visible = projection.railWidth > 0 ? this.visibleCategories(contentRows) : []
    for (let index = 0; index < contentRows; index += 1) {
      const body = childVisible ? fit(child[index] ?? '', projection.childWidth) : ''
      if (projection.railWidth === 0) {
        lines.push(childVisible ? body : fit('', plan.width))
        continue
      }
      const id = visible[index]
      if (!projection.paintChild) {
        // The rail is the ONE current region: it spans the whole frame width.
        lines.push(fit(id === undefined ? '' : this.categoryLine(id), plan.width))
        if (id !== undefined) {
          targets.push({ kind: 'category', id, row: contentTop + index, startCol: 0, endCol: plan.width })
        }
        continue
      }
      const rail = fit(id === undefined ? '' : this.categoryLine(id), projection.railWidth)
      lines.push(`${rail}${' '.repeat(COLUMN_GAP)}${body}`)
      if (id !== undefined) {
        targets.push({ kind: 'category', id, row: contentTop + index, startCol: 0, endCol: projection.railWidth })
      }
    }
    // The ONE physical last row: the Root's rail bar while the rail owns the
    // keyboard, otherwise the child's OWN semantic wording painted from column
    // 0 at the FULL frame width. A child that painted no bar line leaves the
    // truthful Back-only fallback (never an invented action).
    if (plan.actionRows === 1 && contentRows < 1) {
      // SUX-07: the MCP page owns a truthful zero-body bar for its CURRENT
      // sub-view (Back/Cancel/Keep/Waiting). The Web page keeps the original
      // Back-only Root fallback unchanged.
      if (this.webWorkbenchActive()
        && (this.specialistRow === 'mcp-servers' || this.specialistRow === 'computer-use')
        && this.focus !== 'categories' && page !== undefined) {
        page.focused = true
        page.setWebWorkbenchGrant?.({ width: plan.width, rows: 0, barWidth: plan.width, allowDual: false })
        const zeroBody = page.render(plan.width).slice(0, 1)
        lines.push(fit(zeroBody[0] ?? '', plan.width))
        const escape = page.paintedEscapeSpan?.()
        if (escape !== undefined) targets.push(this.barEscapeTarget(lines.length - 1, escape))
        for (const span of page.paintedBarSpans?.() ?? []) {
          targets.push({ kind: 'bar-span', id: span.id, row: lines.length - 1, startCol: span.startCol, endCol: span.endCol })
        }
      } else {
        const bar = this.paintBar([{ text: 'Back [Esc]', priority: 8 }], plan.width)
        lines.push(bar.line)
        if (bar.span !== undefined) targets.push(this.barEscapeTarget(lines.length - 1, bar.span))
      }
    } else if (plan.actionRows === 1) {
      if (this.focus === 'categories') {
        const bar = this.renderWebWorkbenchRailBar(plan.width)
        lines.push(bar.line)
        if (bar.span !== undefined) targets.push(this.barEscapeTarget(lines.length - 1, bar.span))
        if (bar.openSpan !== undefined) {
          targets.push({ kind: 'bar-open', id: BAR_OPEN_ID, row: lines.length - 1, startCol: bar.openSpan.startCol, endCol: bar.openSpan.endCol })
        }
      } else {
        let barLine = childBar
        let escape = childVisible ? page?.paintedEscapeSpan?.() : undefined
        const delegated = childVisible ? (page?.paintedBarSpans?.() ?? []) : []
        if (barLine === '') {
          const fallback = this.paintBar([{ text: 'Back [Esc]', priority: 8 }], plan.width)
          barLine = fallback.line
          escape = fallback.span
        }
        lines.push(fit(barLine, plan.width))
        if (escape !== undefined) targets.push(this.barEscapeTarget(lines.length - 1, escape))
        for (const span of delegated) {
          targets.push({ kind: 'bar-span', id: span.id, row: lines.length - 1, startCol: span.startCol, endCol: span.endCol })
        }
      }
    }
    // The child's REAL body cells are its only pointer grant; the rail cells
    // above are the Root's own category targets. A hidden child publishes no box.
    this.paintedSpecialistBox = childVisible
      ? { x: projection.childX, top: contentTop, width: projection.childWidth, rows: projection.childRows }
      : undefined
    const categories = this.currentCategoryOrder()
    this.paintedPanes = projection.railWidth > 0
      ? {
          categories: {
            x: 0,
            width: projection.paintChild ? projection.railWidth : plan.width,
            contentTop,
            contentRows: Math.min(categories.length, contentRows),
            maxOffset: Math.max(0, categories.length - contentRows),
          },
        }
      : {}
    this.paintedContentBox = undefined
    this.paintedTargets = targets
    this.paintedWorkbenchFullWidth = this.workbenchLiveFullWidth()
    this.paintedRevision = this.revision
    return lines.slice(0, plan.rows)
  }

  // ── the embedded Plugin Manager page (PR2) ────────────────────────────────

  /**
   * §3.1: the FIXED projection of the plugin page inside this workspace. Pure
   * layout: it reads the real width, the root focus and the page's current
   * view only — never Controller/business state.
   */
  private pluginProjection(
    plan: SettingsChromePlan,
    view: PluginWorkspaceView,
    focus: SettingsWorkspaceFocus,
  ): {
    readonly railWidth: number
    readonly contentX: number
    readonly contentWidth: number
    readonly allowDual: boolean
  } {
    const width = plan.width
    // A business page (install/update/confirm/diagnostics) owns the FULL width:
    // its risk text and actions are never squeezed beside the Categories rail.
    if (view === 'install' || view === 'update' || view === 'confirm' || view === 'diagnostics') {
      return { railWidth: 0, contentX: 0, contentWidth: Math.max(1, width), allowDual: false }
    }
    if (width >= 120) {
      // `Categories · List · Details preview`: the rail always stays and uses
      // the SAME elastic Categories sizing rule as the Standard projection.
      const railWidth = wideCategoryWidth(width)
      const contentX = railWidth + COLUMN_GAP
      return { railWidth, contentX, contentWidth: Math.max(1, width - contentX), allowDual: true }
    }
    if (width >= SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS) {
      // 76..119: the adjacent pair moves with the owning focus.
      if (focus === 'categories') {
        const railWidth = MEDIUM_CATEGORY_WIDTH
        const contentX = railWidth + COLUMN_GAP
        return { railWidth, contentX, contentWidth: Math.max(1, width - contentX), allowDual: false }
      }
      return { railWidth: 0, contentX: 0, contentWidth: Math.max(1, width), allowDual: true }
    }
    // Narrow: ONE column. The root paints the Categories list alone until the
    // content takes the keyboard, so the page is never mounted there.
    return { railWidth: 0, contentX: 0, contentWidth: Math.max(1, width), allowDual: false }
  }

  /** The local viewport the plugin page is granted for THIS frame. */
  private pluginViewport(plan: SettingsChromePlan, view: PluginWorkspaceView): import('../plugin-manager/workspace.ts').PluginContentViewport {
    const projection = this.pluginProjection(plan, view, this.focus)
    const rows = Math.max(1, chromeGeometry(plan).contentRows + plan.actionRows)
    return { width: projection.contentWidth, rows, allowDual: projection.allowDual }
  }

  /**
   * Create the ONE plugin page when its content column is about to be painted
   * (the lazy policy Models/Account share). A narrow rail that merely SELECTED
   * the category mounts nothing and reads no inventory.
   */
  private ensurePluginPageMounted(): void {
    if (this.pluginPage !== undefined || this.disposed) return
    const page = this.intents.onOpenPlugins?.(
      () => this.yieldPluginNavigation(),
      () => this.requestComputerUseNavigation(),
    )
    if (page === undefined) return
    this.pluginPage = page
    this.bumpRevision()
  }

  /**
   * Drop the page and release its Host claim exactly once. Only a REAL category
   * change or a Settings teardown reaches here; a focus yield never does.
   */
  private closePluginPage(): void {
    const page = this.pluginPage
    if (page === undefined) return
    this.pluginPage = undefined
    page.focused = false
    page.cancelPointer()
    this.paintedContentBox = undefined
    this.contentPressed = undefined
    this.pressedGesture = undefined
    page.dispose()
  }

  private pluginPageHasPendingMutation(): boolean {
    return this.pluginPage?.pendingMutation() === true
  }

  /**
   * Whether a category change / close may abandon the plugin page right now.
   * The Controller's mutation guard is authoritative; Details/Confirm/Install
   * own their own Esc gradient and are never discarded from a rail click.
   */
  private pluginBlocksLeave(): boolean {
    const page = this.pluginPage
    if (page === undefined) return false
    if (page.pendingMutation()) return true
    return page.currentView() !== 'list'
  }

  /**
   * Hand the keyboard back to the Categories rail WITHOUT closing the page:
   * the page keeps its instance, query/selection/scroll and the Controller
   * keeps its install request id. Only the untouched List root may yield.
   */
  private yieldPluginNavigation(): void {
    const page = this.pluginPage
    if (page === undefined) return
    if (!page.canYieldFocusToNavigation()) return
    page.focused = false
    page.cancelPointer()
    this.focus = 'categories'
    // §4.2: the yield changes the direct page's projection at 76..119 columns.
    // Install the new grant NOW so the page's own pending-grant query reports the
    // unpainted window instead of waiting for the next forwarded key.
    this.syncPluginFrame()
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * PR-5: the Plugin Manager's explicit `Manage Computer Use…` intent. It
   * validates the SAME lease destination before anything is retired, so a
   * missing row/factory returns the exact reason to the plugin page instead of
   * closing it into a dead end. The actual switch is consumed on the next frame
   * (a synchronous close inside the plugin's own input/dispatch stack would
   * dispose the caller under itself).
   */
  private requestComputerUseNavigation(): string | undefined {
    if (this.disposed) return 'The Settings workspace is closing.'
    if (this.pendingComputerUseNavigation !== undefined) return undefined
    if (this.categoryId !== 'plugins') return 'The Plugin Manager page is not current.'
    const pluginPage = this.pluginPage
    if (pluginPage === undefined) return 'The Plugin Manager page is not open.'
    if (this.specialistPage !== undefined) return 'Another Settings page is already open.'
    if (this.pluginPageHasPendingMutation()) return 'The Plugin Manager is still saving a change; wait for it to settle.'
    if (this.intents.createComputerUsePage === undefined) return 'The Computer Use settings page is not available in this build.'
    const row = this.snapshot.rows.find(candidate => candidate.id === 'computer-use')
    if (row === undefined || row.category !== 'tools' || row.specialist !== 'computer-use' || row.specialistAvailable === false) {
      return 'The Computer Use settings row is not available right now.'
    }
    if (this.bodyFloor() < 1) return 'The window is too small to show the Computer Use page.'
    this.pendingComputerUseNavigation = {
      pluginPage,
      categoryId: this.categoryId,
      view: pluginPage.currentView(),
      width: this.lastRenderWidth,
      rows: this.lastRenderRows,
      notice: this.noticeKey(),
      cardValue: typeof pluginPage.selectedCardValue === 'function' ? pluginPage.selectedCardValue() : undefined,
      focus: this.focus,
    }
    this.intents.requestRender()
    return undefined
  }

  /**
   * PR-5: consume the one deferred Plugin → Computer Use navigation. Order is
   * load-bearing: retire the Plugin child and release its Host claim FIRST,
   * commit the Tools row/focus SECOND, and mount the specialist THIRD.
   */
  /** A stable identity for the shared App notice (the object is rebuilt). */
  private noticeKey(): string | undefined {
    const notice = this.intents.notice()
    return notice === undefined ? undefined : `${notice.kind}\u0000${notice.text}`
  }

  private consumeComputerUseNavigation(): void {
    const pending = this.pendingComputerUseNavigation
    if (pending === undefined) return
    this.pendingComputerUseNavigation = undefined
    if (this.disposed) return
    // The SAME child/view/category the user requested from must still be live:
    // a newer input, a category change, a resize/notice or a replacement page
    // makes this deferred navigation stale.
    if (this.categoryId !== pending.categoryId) return
    if (this.pluginPage !== pending.pluginPage) return
    if (pending.pluginPage.currentView() !== pending.view) return
    if (this.lastRenderWidth !== pending.width || this.lastRenderRows !== pending.rows) return
    if (this.noticeKey() !== pending.notice) return
    if (this.focus !== pending.focus) return
    if (typeof pending.pluginPage.selectedCardValue === 'function'
      && pending.pluginPage.selectedCardValue() !== pending.cardValue) return
    if (this.pluginPageHasPendingMutation()) return
    const destination = this.snapshot.rows.find(candidate => candidate.id === 'computer-use')
    if (destination === undefined || destination.specialist !== 'computer-use'
      || destination.specialistAvailable === false || this.intents.createComputerUsePage === undefined) return
    if (this.bodyFloor() < 1) return
    this.closePluginPage()
    this.categoryId = 'tools'
    this.rowId = 'computer-use'
    this.focus = 'rows'
    this.rowOffset = 0
    this.detailOffset = 0
    this.resetChoice()
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.specialistPressed = undefined
    this.bumpRevision()
    const row = this.snapshot.rows.find(candidate => candidate.id === 'computer-use')
    if (row !== undefined) this.openSpecialist(row)
  }

  /**
   * PR-5: the Computer Use page's explicit `Open Settings → Plugins` navigation.
   * It retires THIS specialist first and switches the SAME Settings lease to
   * the Plugins direct page; the lazy Plugin Manager mount then starts its one
   * inventory read. Never a second settings surface.
   */
  private navigateComputerUseToPlugins(): void {
    if (this.disposed || this.specialistRow !== 'computer-use') return
    this.closeSpecialist()
    this.categoryId = 'plugins'
    this.focus = 'content'
    this.rowId = undefined
    this.rowOffset = 0
    this.detailOffset = 0
    this.resetChoice()
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.specialistPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * Recompute the plugin page's grant from the LIVE chrome (width, height, App
   * notice) and return the content box the CURRENT chrome paints. Mouse input
   * calls this BEFORE translating a cell: a grant installed by the keyboard path
   * (or a chrome change) may have moved the box while the painted frame is still
   * the old one, and a press recorded against it could release on a different
   * action.
   */
  private syncPluginFrame(): ContentBox | undefined {
    const page = this.pluginPage
    if (page === undefined) return undefined
    const columns = this.intents.columns()
    // A narrow rail that does not paint the content column has no content box
    // (and no grant to refresh): its page is not on screen at all.
    if (!this.paintsDirectPage(columns)) return undefined
    const view = page.currentView()
    const plan = planSettingsChrome(columns, this.intents.rows(), this.intents.notice() !== undefined)
    page.setViewport(this.pluginViewport(plan, view))
    page.focused = this.focus === 'content'
    const projection = this.pluginProjection(plan, view, this.focus)
    const geometry = chromeGeometry(plan)
    return { x: projection.contentX, top: geometry.contentTop, width: projection.contentWidth, rows: geometry.contentRows }
  }

  /**
   * Paint the plugin category inside the SHARED Settings chrome: the root draws
   * the one Header/Metadata/Rule/Notice, the ONE shared pane header and the ONE
   * physical last-row bar; the page contributes only its business body.
   */
  private renderPluginDirectPage(plan: SettingsChromePlan): string[] {
    const lines: string[] = []
    const targets: HitTarget[] = []
    if (plan.headerRows === 1) lines.push(...this.renderHeader(plan))
    if (plan.metaRows === 1) lines.push(this.renderMetadata(plan))
    if (plan.ruleRows === 1) lines.push(color.border('─'.repeat(Math.max(1, plan.width))))
    if (plan.noticeRows === 1) lines.push(this.renderNotice(plan))
    const geometry = chromeGeometry(plan)
    const page = this.pluginPage
    if (page === undefined) {
      // No composition seam supplied the page: paint an honest empty content
      // column instead of a fabricated plugin list.
      for (let index = 0; index < geometry.contentRows; index += 1) {
        lines.push(fit(index === 0 ? color.textDim('The Plugin Manager is unavailable in this composition.') : '', plan.width))
      }
      const navigation = this.focus === 'categories' ? this.renderNavigationActionBar(plan.width) : undefined
      const fallback = navigation ?? this.paintBar([{ text: 'Back [Esc]', priority: 8 }], plan.width)
      lines.push(fit(fallback.line, plan.width))
      const fallbackTargets: HitTarget[] = fallback.span === undefined
        ? []
        : [this.barEscapeTarget(lines.length - 1, navigation === undefined
          ? fallback.span
          : { startCol: fallback.span.startCol, endCol: fallback.span.endCol })]
      // The rail's OWN forward hint is the pointer analogue of Enter/Right on
      // every projection, including this unavailable-composition fallback: only
      // the span the frame really painted is published, and activating it
      // replays the existing Enter ladder (never a second focus transfer).
      const fallbackOpen = navigation?.openSpan
      if (fallbackOpen !== undefined) {
        fallbackTargets.push({ kind: 'bar-open', id: BAR_OPEN_ID, row: lines.length - 1, startCol: fallbackOpen.startCol, endCol: fallbackOpen.endCol })
      }
      this.paintedTargets = fallbackTargets
      this.paintedPanes = {}
      this.paintedContentBox = undefined
      this.paintedRevision = this.revision
      return lines.slice(0, plan.rows)
    }
    const view = page.currentView()
    const projection = this.pluginProjection(plan, view, this.focus)
    const childRows = Math.max(1, geometry.contentRows + plan.actionRows)
    page.setViewport({ width: projection.contentWidth, rows: childRows, allowDual: projection.allowDual })
    page.focused = this.focus === 'content'
    const child = page.render(projection.contentWidth)
    const layout = page.contentLayout()
    const contentTop = geometry.contentTop
    const contentRows = geometry.contentRows
    if (plan.paneHeaderRows === 1) lines.push(this.renderPluginPaneHeader(plan, projection, layout, view))
    const visible = projection.railWidth > 0 ? this.visibleCategories(contentRows) : []
    for (let index = 0; index < contentRows; index += 1) {
      const content = fit(child[index] ?? '', projection.contentWidth)
      if (projection.railWidth === 0) {
        lines.push(content)
        continue
      }
      const id = visible[index]
      const rail = fit(id === undefined ? '' : this.categoryLine(id), projection.railWidth)
      lines.push(`${rail}${' '.repeat(COLUMN_GAP)}${content}`)
      if (id !== undefined) {
        targets.push({ kind: 'category', id, row: contentTop + index, startCol: 0, endCol: projection.railWidth })
      }
    }
    // The page's semantic bar is its LOCAL last row; while the rail owns the
    // keyboard the root's navigation bar takes the physical last row instead.
    const navigation = this.focus === 'categories' ? this.renderNavigationActionBar(plan.width) : undefined
    lines.push(fit(navigation?.line ?? (child[childRows - 1] ?? ''), plan.width))
    const barSpan = navigation?.span ?? page.paintedEscapeSpan?.()
    if (barSpan !== undefined) {
      // Same ONE physical row: painted from column 0, so the page-local span is
      // already in panel columns (never shifted by the content-column origin).
      targets.push(this.barEscapeTarget(lines.length - 1, barSpan))
    }
    // The rail's painted forward hint is the pointer analogue of Enter/Right on
    // THIS direct page too: the root replays its existing Enter ladder, never a
    // second focus owner. A hint the frame dropped or truncated publishes none.
    const openSpan = navigation?.openSpan
    if (openSpan !== undefined) {
      targets.push({ kind: 'bar-open', id: BAR_OPEN_ID, row: lines.length - 1, startCol: openSpan.startCol, endCol: openSpan.endCol })
    }
    this.paintedContentBox = { x: projection.contentX, top: contentTop, width: projection.contentWidth, rows: contentRows }
    const categories = this.currentCategoryOrder()
    this.paintedPanes = projection.railWidth > 0
      ? {
          categories: {
            x: 0,
            width: projection.railWidth,
            contentTop,
            contentRows: Math.min(categories.length, contentRows),
            maxOffset: Math.max(0, categories.length - contentRows),
          },
        }
      : {}
    this.paintedTargets = targets
    this.paintedRevision = this.revision
    return lines.slice(0, plan.rows)
  }

  /**
   * The ONE shared pane header of a plugin frame: the Categories label plus,
   * with the EXACT split the page just painted, the `Plugins` / `Details`
   * identity labels. Display-only (no hit target, no focus of its own) and the
   * same height as every other direct page.
   */
  /** The plugin page's own trail inside the shared Header breadcrumb. */
  private pluginBreadcrumb(view: PluginWorkspaceView): string {
    switch (view) {
      case 'details': return 'Plugins · Details'
      case 'install': return 'Plugins · Install'
      case 'update': return 'Plugins · Update'
      case 'confirm': return 'Plugins · Confirm'
      case 'diagnostics': return 'Plugins · Diagnostics'
      default: return 'Plugins'
    }
  }

  private renderPluginPaneHeader(
    plan: SettingsChromePlan,
    projection: { readonly railWidth: number; readonly contentWidth: number },
    layout: { readonly dual: boolean; readonly leftWidth: number; readonly rightWidth: number },
    view: PluginWorkspaceView,
  ): string {
    const parts: string[] = []
    if (projection.railWidth > 0) {
      parts.push(fit(this.paneHeader(`Categories (${this.currentCategoryOrder().length})`, this.focus === 'categories'), projection.railWidth))
      parts.push(' '.repeat(COLUMN_GAP))
    }
    if (layout.dual) {
      const contentOwnsKeys = this.focus === 'content'
      parts.push(fit(this.paneHeader('Plugins', contentOwnsKeys && view === 'list'), layout.leftWidth))
      parts.push(' '.repeat(COLUMN_GAP))
      parts.push(fit(this.paneHeader('Details', contentOwnsKeys && view === 'details'), layout.rightWidth))
    } else {
      parts.push(fit(this.paneHeader(this.pluginPaneLabel(view), this.focus === 'content'), projection.contentWidth))
    }
    return parts.join('')
  }

  /** The one label of a non-dual plugin content column. */
  private pluginPaneLabel(view: PluginWorkspaceView): string {
    switch (view) {
      case 'details': return 'Details'
      case 'install': return 'Plugins · Install'
      case 'update': return 'Plugins · Update'
      case 'confirm': return 'Plugins · Confirm'
      case 'diagnostics': return 'Plugins · Diagnostics'
      default: return 'Plugins'
    }
  }

  /**
   * The plugin content focus. The embedded page owns its local keys; the root
   * only intercepts the ONE cross-region key (Shift+Tab from the untouched List
   * root) and never answers for a page that is not mounted.
   */
  private handlePluginContentInput(data: string): void {
    const page = this.pluginPage
    if (page === undefined) {
      if (matchesKey(data, 'escape') || matchesKey(data, 'backspace') || matchesKey(data, 'left')) this.returnToNavigation()
      return
    }
    if (layoutForWidth(this.intents.columns()) !== 'narrow'
      && matchesKey(data, 'shift+tab')
      && page.canYieldFocusToNavigation()) {
      // §4.2: the root intercepts this key itself, so it must apply the SAME rule
      // the page applies to the keys it forwards — while a changed grant awaits
      // its paint, only the real Esc may act.
      if (page.grantAwaitingPaint()) return
      this.yieldPluginNavigation()
      return
    }
    this.syncPluginFrame()
    page.handleInput(data)
  }

  // ── keyboard ─────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    if (this.disposed) return
    // PR-5: a newer keyboard input supersedes a deferred Plugin → Computer Use
    // navigation. Without this, a buffered Enter+Esc (or a resize/notice before
    // the next frame) would still teleport after the user backed out.
    this.pendingComputerUseNavigation = undefined
    // A keyboard interaction SUPERSEDES any in-flight pointer gesture: the
    // press-time painted target may repaint into a different action, and a
    // hosted page may switch its own Question/Picker sub-view, before the
    // release. Revoking here means a release after a keypress is always inert.
    this.cancelPointerOwners()
    // The conditional directory is a fail-closed boundary of its own: a changed
    // registry membership revokes the painted grants BEFORE any dispatch, and
    // the event that DISCOVERED the change never navigates with it. Until a
    // frame composed against the CURRENT registry paints, only the real Esc
    // acts (a navigation back, never an activation of a spent row).
    this.syncExtensionDirectory()
    // The only action admitted in this window is the real Esc: it runs the
    // CURRENT state's legitimate return (the page's own back, one level back or
    // the close) through the SAME dispatch a painted frame uses, and can never
    // activate a row or category of the spent frame.
    if (this.directoryAwaitingPaint && !matchesKey(data, 'escape')) return
    // A terminal resize is a fail-closed boundary for EVERY Settings pane even
    // when the effective child grant value is unchanged (8→7 rows keeps the
    // same body budget): the previous frame's physical last row can already be
    // outside the new viewport while its action/copy/navigation authorization is
    // still live. Only the back keys may pass until the resize frame paints.
    if (this.terminalGeometryStale() && !matchesKey(data, 'escape')) return
    // C2-R3/C2-R5: the embedded specialist page owns the keyboard while it is
    // mounted. Its own Esc closes IT (never the workspace, never a category)
    // through the factory's `done`; the root intercepts nothing else. While the
    // page holds a grant that has not painted yet (a resize or a sub-view
    // transition) only the real Esc is admitted — a key must never act on a
    // body the user cannot see.
    if (this.specialistPage !== undefined) {
      // RFL-016: the root chrome (an App notice / live chrome change) can
      // shrink the hosted grant without changing the terminal size. The pointer
      // path already refuses a stale hit map; the keyboard path must revoke the
      // specialist's old action grant too. Only the real Esc passes.
      if (this.chromeGeometryStale() && !matchesKey(data, 'escape')) {
        this.cancelPointerOwners()
        this.intents.requestRender()
        return
      }
      // SUX-06B/RF01: the seat handoff is synchronous, but its destination
      // frame is not. Until that frame paints, ONLY the real Esc may run — and
      // it runs against the CURRENT logical seat, never a stale passive paint
      // flag. This gate precedes the rail Tab fast path and the child forward.
      // BOTH directions of a hosted-page projection change are fenced: the
      // workbench transition AND the reverse back to a tenant (a confirmation
      // invalidated during render). A live-mode test would skip the reverse case.
      if ((this.webWorkbenchActive() || this.specialistRow === 'computer-use') && this.rootProjectionAwaitingPaint()) {
        if (!matchesKey(data, 'escape')) return
        if (this.focus === 'categories') {
          // SUX-08: while a hosted page's projection change is still awaiting
          // its paint, the rail Esc runs the SAME local return the painted rail
          // would (never a dispose of the mounted instance).
          if (this.specialistPage.leaveEmbeddedWorkbench?.() === true) {
            this.focus = 'detail'
            this.pressedGesture = undefined
            this.specialistPressed = undefined
            this.contentPressed = undefined
            this.bumpRevision()
            this.intents.requestRender()
            return
          }
          // A page that keeps the seat (its dangerous confirmation owns the
          // pending projection) must not be disposed by this window.
          if (this.specialistRow === 'computer-use') {
            this.intents.requestRender()
            return
          }
          this.closeWebWorkbench()
        } else {
          this.specialistPage.handleInput('\x1b')
          this.intents.requestRender()
        }
        return
      }
      if (this.webWorkbenchActive() && this.focus === 'categories') {
        // The visible Categories rail owns the keyboard: its normal root keys
        // (Up/Down/Enter/Right/Esc) keep running below. Either Tab hands the
        // keyboard back to the SAME mounted child region — never a remount, a
        // Host read or an activation — but ONLY when a second region is really
        // painted. A one-region/zero-body grant makes both keys inert.
        if (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab')) {
          if (this.webWorkbenchPairAvailable()) this.focusWebWorkbench()
          return
        }
      } else {
        // A zero-body workbench frame has no visible action: only the real Esc
        // may run the page's own Back ladder (never a hidden refresh/Tab/Open).
        if (this.webWorkbenchActive() && !matchesKey(data, 'escape')
          && this.webWorkbenchLiveContentRows() < 1) return
        if (!matchesKey(data, 'escape')
          && this.specialistPage.grantAwaitingPaint?.() === true) return
        // SUX-06B: the untouched Web list yields the keyboard to the visible
        // rail; the Detail keeps Tab as its own local List/Detail toggle, and
        // a saving/active choice refuses the yield inside the page.
        if (this.webWorkbenchActive()
          && matchesKey(data, 'shift+tab')
          && this.webWorkbenchPairAvailable()
          && this.specialistPage.webWorkbenchRegion?.() === 'list') {
          if (this.specialistPage.webWorkbenchCanYieldToRail?.() === true) this.yieldWebWorkbenchToRail()
          return
        }
        // SUX-01/04/05: a pure region-focus Tab exit of the clean Agent single
        // value, the clean Web UI page or the clean ACP access page is the ROOT's
        // own focus transaction, so it runs through the tenant's ONE leave gate
        // first. A page that keeps the keys (raw input, disclosure, saving, dirty,
        // an open choice or a pending write) refuses and then consumes the key as
        // its own local input.
        // SUX-02: the Shell group's Tab is a LOCAL field move and is never taken
        // by the Root — the child receives it (and refuses it at zero body rows).
        if (this.detailTenantActive()
          && (this.specialistRow === 'agent-loop' || this.specialistRow === 'web-ui'
            || this.specialistRow === 'acp-access' || this.specialistRow === 'computer-use')
          && (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab'))) {
          const tabForward = matchesKey(data, 'tab')
          // A narrow frame paints ONE region: there is no second region to focus.
          if (this.currentLayout() === 'narrow') return
          const next: SettingsWorkspaceFocus = this.focus === 'categories'
            ? (tabForward ? 'rows' : 'detail')
            : this.focus === 'rows'
              ? (tabForward ? 'detail' : 'categories')
              : (tabForward ? 'categories' : 'rows')
          // A frame that grants NO real content row at all (a wide OR medium
          // zero-body grant) paints no parent pane and no body, so Tab could only
          // focus an invisible region: refuse it. A frame that DOES grant content
          // keeps the ordinary Tab path — a medium detail frame paints the sibling
          // Rows pane even though the Categories destination belongs to the NEXT
          // layout, so the check must be "does this frame grant any content row",
          // never "is the destination pane painted in the CURRENT layout".
          const granted = Object.values(this.paintedPanes)
            .some(box => box !== undefined && box.contentRows >= 1)
          if (!granted) { this.intents.requestRender(); return }
          if (this.guardTenantLeave({ categoryId: this.categoryId, rowId: this.rowId, focus: next },
            () => this.leaveDetailTo(next))) return
        }
        this.specialistPage.handleInput(data)
        // The child's own model changed THIS frame's business content; the root
        // owns the physical paint, so it schedules the frame the next key reads.
        this.intents.requestRender()
        return
      }
    }
    // The CONTENT focus belongs to the direct page: the root never forwards a
    // navigation key to it, and the page never receives a key the root owns.
    if (this.focus === 'content') {
      // §4.2: a narrow focus transfer into the content may leave the painted frame
      // showing the rail. Until the content frame paints, only the real Esc may act.
      if (this.rootProjectionAwaitingPaint() && !matchesKey(data, 'escape')) return
      this.handleContentInput(data)
      return
    }
    if (this.daemonSetup !== undefined && this.focus === 'detail') {
      this.handleDaemonSetupInput(data)
      return
    }
    if (matchesKey(data, 'escape')) return this.goBack()
    // §4.2 admits only the REAL Esc while the destination frame is stale (Backspace
    // is not a portable back key), so it must not act in that window.
    if (matchesKey(data, 'backspace')) {
      if (this.rootProjectionAwaitingPaint() || this.pluginPage?.grantAwaitingPaint() === true) return
      return this.goBack()
    }
    // Below the body floor every navigation/action target is invisible; only the
    // lifecycle/back key remains available. Read the live geometry because input
    // may arrive before a resize-triggered frame has painted.
    if (this.bodyFloor() < 1) return
    // §4.2 covers the ROOT's own destination frame too: at narrow widths a yield
    // leaves no page grant to arm, yet the Categories frame has not painted.
    if (this.rootProjectionAwaitingPaint()) return
    // §4.2: while the plugin page still awaits the paint for a grant the ROOT
    // installed (a yield out of the content changes the projection at 76..119),
    // a rail key must not move or activate a category the new frame does not show
    // yet. Only the back keys above are admitted. The page is the ONE owner of
    // that state, so the root asks it instead of duplicating the rule.
    if (this.categoryId === 'plugins' && this.pluginPage?.grantAwaitingPaint() === true) return
    if (data.toLowerCase() === SETTINGS_LOCAL_KEYS.setup) {
      if (this.canOpenDaemonSetup() && this.setupFrameCurrent()
        && this.paintedTargets.some(target => target.kind === 'bar-setup' && target.id === 'open'
          || target.kind === 'daemon-setup')) this.openDaemonSetup()
      return
    }
    if (data.toLowerCase() === 'o') {
      if (this.canOpenDaemonSetup() && this.setupFrameCurrent()
        && this.paintedTargets.some(target => target.kind === 'onboarding'
          || target.kind === 'bar-setup' && target.id === 'onboarding')) this.openOnboarding()
      return
    }
    // SUX-01: the selected single-value row's scoped secondary disclosure. It is
    // a page-local key, admitted ONLY from the Rows/Detail browse of the ACTUAL
    // current row with a really painted affordance; it never intercepts another
    // category, an open choice, a pending write or the extension Tab contract.
    if (data === '?') {
      const row = this.selectedRow()
      if ((this.focus === 'rows' || this.focus === 'detail')
        && this.singleAgentRow(row)
        && this.choiceField() === undefined
        && this.editPhase.kind !== 'pending'
        && this.paintedDetailsAffordance()) {
        this.enterDetail('details')
      }
      return
    }
    // Tab / Shift+Tab re-focus the ONE navigation owner (plan §2.2). The key is
    // matched semantically, so legacy `\t` and every protocol's Tab byte agree.
    const tabForward = matchesKey(data, 'tab')
    const tabBackward = matchesKey(data, 'shift+tab')
    if (tabForward || tabBackward) {
      // C2-R6: at the Extensions Rows level with 2+ plugin groups the SAME keys
      // cycle the groups (wrapping) and keep the Rows focus. Every other state
      // keeps the root's region-focus semantics: one group, an open choice or
      // an in-flight write (both own their keys), another category, or another
      // focus — and a narrow terminal may switch groups too, because the group
      // that changes is the Rows level already on screen (not a hidden pane).
      if (this.categoryId === 'extensions'
        && this.focus === 'rows'
        && this.extensionOwnerGroups().length >= 2
        && this.editPhase.kind !== 'choosing'
        && this.editPhase.kind !== 'pending') {
        this.switchExtensionGroup(tabForward ? 1 : -1)
        return
      }
      this.jumpRegion(tabForward)
      return
    }
    const shiftCopyPressed = matchesKey(data, Key.shift(SETTINGS_LOCAL_KEYS.copy))
    if (matchesKey(data, 'left')) {
      if (this.focus !== 'categories') this.goBack()
      return
    }
    if (matchesKey(data, 'right')) {
      if (this.choiceField() === undefined && this.focus !== 'detail') this.confirm()
      return
    }
    // Choosing remains a transient phase of L2: candidate navigation requires
    // its complete Action Bar hint. Fact paging follows the painted fact region's
    // scroll extent, even when its optional hint is dropped for width.
    if (this.choiceField() !== undefined) {
      // The candidate/fact/confirm grants all describe the LAST painted choice
      // frame. The App notice can change the real row allocation without a
      // terminal resize (chromeGeometryStale), so navigation, paging and Enter
      // wait for a frame composed against the CURRENT grant. Esc/Left/Backspace
      // were already handled above and keep their cancel path.
      const paintedGeometryIsCurrent = this.lastRenderWidth === this.intents.columns()
        && this.lastRenderRows === this.intents.rows()
        && !this.chromeGeometryStale()
      if (matchesKey(data, 'up')) {
        if (paintedGeometryIsCurrent && this.paintedChoiceNavigation) this.moveChoice(-1)
        return
      }
      if (matchesKey(data, 'down')) {
        if (paintedGeometryIsCurrent && this.paintedChoiceNavigation) this.moveChoice(1)
        return
      }
      if (matchesKey(data, 'pageUp')) {
        if (paintedGeometryIsCurrent && this.paintedChoiceFactScroll) this.page(-1)
        return
      }
      if (matchesKey(data, 'pageDown')) {
        if (paintedGeometryIsCurrent && this.paintedChoiceFactScroll) this.page(1)
        return
      }
      if (matchesKey(data, 'home')) {
        if (paintedGeometryIsCurrent && this.paintedChoiceNavigation) this.setChoice(0)
        return
      }
      if (matchesKey(data, 'end')) {
        if (paintedGeometryIsCurrent && this.paintedChoiceNavigation) this.setChoice(this.choiceCount() - 1)
        return
      }
      if (matchesKey(data, 'enter')) {
        if (paintedGeometryIsCurrent) this.confirmChoice('keyboard')
        else this.intents.requestRender()
        return
      }
      return
    }
    if (matchesKey(data, 'up')) return this.move(-1)
    if (matchesKey(data, 'down')) return this.move(1)
    if (matchesKey(data, 'pageUp')) return this.page(-1)
    if (matchesKey(data, 'pageDown')) return this.page(1)
    if (matchesKey(data, 'home')) return this.jump(-1)
    if (matchesKey(data, 'end')) return this.jump(1)
    if (matchesKey(data, 'enter')) return this.confirm()
    if (data === SETTINGS_LOCAL_KEYS.refresh || data === SETTINGS_LOCAL_KEYS.refresh.toUpperCase()) {
      // `r` on the rail refreshes the ROW SOURCES of the selected category:
      // while the About page is the selected content, `r` refreshes ABOUT
      // (its own semantic refresh — never the legacy Web settings read).
      if (this.categoryId === 'about' && this.intents.aboutStatusSource !== undefined) {
        this.aboutRefresh()
        return
      }
      this.refresh()
      this.source.onRefresh?.()
      return
    }
    if (shiftCopyPressed) {
      // Shift+C with About selected on the rail = the About Copy All (plan
      // §2.1); lowercase `c` stays inert (no Legacy row copy exists).
      if (this.categoryId === 'about'
        && this.intents.aboutStatusSource !== undefined) {
        this.copyAboutAll()
      }
      return
    }
    // Everything else is inert inside the workspace: no key leaks to the hidden
    // editor, transcript or a host composer action.
  }

  /**
   * Tab / Shift+Tab re-focus ONE region without activating anything (frozen
   * plan §2.2): a direct category only hands the keyboard to its already
   * mounted content page, and a legacy category re-focuses one of its three
   * panes. The workspace's ONE `focus` state remains the only owner; no page,
   * row, action, writer or Host read is started here.
   */
  private jumpRegion(forward: boolean): void {
    // A narrow terminal paints one region at a time: cross-region Tab would
    // move the keyboard to an invisible pane, so the existing Enter/Right (in)
    // and Esc/Left (back) navigation stays the only way in and out.
    if (layoutForWidth(this.intents.columns()) === 'narrow') return
    // A transient choice or an in-flight write owns the keys it can complete:
    // Tab must never become a way around either guard.
    if (this.choiceField() !== undefined || this.editPhase.kind === 'pending') return
    if (isDirectCategory(this.categoryId)) {
      // A direct page has no second region to cycle to: forward Tab enters the
      // content (the page is reused, never rebuilt) and the reverse key stays
      // inert. The page then owns Tab locally.
      if (forward) this.enterContent()
      return
    }
    if (this.currentRows().length === 0) return
    const next: SettingsWorkspaceFocus = this.focus === 'categories'
      ? (forward ? 'rows' : 'detail')
      : this.focus === 'rows'
        ? (forward ? 'detail' : 'categories')
        : (forward ? 'categories' : 'rows')
    // The existing focus transaction bumps the press revision (a pointer press
    // recorded under the previous focus can never activate a target under the
    // new one). It never calls `enterDetail()`/`confirm()`: focusing the Detail
    // pane must not open a choice.
    this.leaveDetailTo(next)
  }

  /**
   * C2-R6: cycle the ONE visible plugin group. The transaction commits the new
   * row/focus/scroll state synchronously, revokes every grant of the previous
   * frame and schedules ONE repaint — it never calls a plugin callback, a
   * writer or the legacy editor. Wrap-around is modulo N, and the target is
   * always the first setting of the target group (no per-group cursor).
   */
  private switchExtensionGroup(direction: 1 | -1): void {
    const groups = this.extensionOwnerGroups()
    if (groups.length < 2) return
    const owner = groups[(this.extensionGroupIndex(groups) + direction + groups.length) % groups.length]
    const target = owner === undefined
      ? undefined
      : this.snapshot.rows.find(row => row.category === 'extensions' && row.extensionOwner === owner)
    if (target === undefined) return
    this.cancelPointerOwners()
    this.paintedTargets = []
    this.rowId = target.id
    this.focus = 'rows'
    this.rowOffset = 0
    this.detailOffset = 0
    // A group is a NEW visible range: both row-viewport sentinels force the
    // next paint to rebase it instead of revealing an offset of the old group.
    this.lastRowIndex = -1
    this.lastRowViewport = -1
    // A settled outcome belongs to the row that was settled: it can never be
    // repainted on another group's Detail.
    if (this.editPhase.kind === 'settled') {
      this.editPhase = { kind: 'browsing' }
      this.choiceOffset = 0
      this.editRequestId += 1
    }
    this.clearDaemonSetup()
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * The CONTENT focus: the direct page owns the keyboard. The About page is
   * read-only (it scrolls and it goes back); a real page owns every other key
   * and reports its own exit.
   */
  private handleContentInput(data: string): void {
    const page = this.authPage
    // Below the body floor NO body action is visible: the frame paints only the
    // truthful Esc bar. Only Esc may reach a page, because a page can bind
    // other back-looking keys to a HIDDEN edit (the Models catalog filter binds
    // Backspace to its query) or to a hidden body action (the embedded Plugin
    // page's `/`, `i`, `r`, filter and diagnostics keys). Dropping them here
    // prevents an invisible body from changing page state, reading the Host or
    // running an action, while Esc keeps its real modal cancel/back meaning.
    // The child repeats this floor against its OWN grant (a page notice row can
    // lower it below the root's): the root gate is the first one, not the only.
    if (this.bodyFloor() < 1 && !matchesKey(data, 'escape')) return
    // The plugin page owns its own body-floor policy: every frame it paints
    // advertises only the actions it really admits, so the root forwards its
    // keys unchanged (it never makes a painted hint a no-op).
    if (this.categoryId === 'plugins') {
      this.handlePluginContentInput(data)
      return
    }
    // Tab / Shift+Tab leave a READ-ONLY direct region on a wide/medium frame:
    // About has no page key of its own, and a real page may only yield when its
    // own confirmation/pending state allows it. A narrow terminal has no second
    // region, so the existing Esc/Left path stays in charge there. Models is
    // NOT intercepted: the page owns both region keys and switches its body and
    // action sections itself.
    if (layoutForWidth(this.intents.columns()) !== 'narrow'
      && this.bodyFloor() >= 1
      && (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab'))) {
      if (this.categoryId === 'about') return this.returnToNavigation()
      if (this.categoryId === 'account') {
        if (page?.canYieldFocusToNavigation?.() === true) this.returnToNavigation()
        return
      }
    }
    if (page === undefined) {
      if (matchesKey(data, 'escape') || matchesKey(data, 'backspace') || matchesKey(data, 'left')) {
        this.returnToNavigation()
        return
      }
      if (matchesKey(data, 'up')) return this.aboutSelected() ? this.moveAboutSelection(-1) : this.scrollAbout(-1)
      if (matchesKey(data, 'down')) return this.aboutSelected() ? this.moveAboutSelection(1) : this.scrollAbout(1)
      if (matchesKey(data, 'pageUp')) {
        return this.aboutSelected() ? this.pageAboutSelection(-this.aboutPageStep()) : this.scrollAbout(-this.aboutPageStep())
      }
      if (matchesKey(data, 'pageDown')) {
        return this.aboutSelected() ? this.pageAboutSelection(this.aboutPageStep()) : this.scrollAbout(this.aboutPageStep())
      }
      if (matchesKey(data, 'home')) return this.aboutSelected() ? this.selectAboutFactByIndex(0) : this.setAboutOffset(0)
      if (matchesKey(data, 'end')) return this.aboutSelected() ? this.selectAboutFactByIndex(Number.MAX_SAFE_INTEGER) : this.setAboutOffset(Number.MAX_SAFE_INTEGER)
      if (matchesKey(data, SETTINGS_LOCAL_KEYS.copy)) {
        // Lowercase `c` acts ONLY when a fact is selected (content focus):
        // with the keyboard on the rail it is inert (the plan's rail rule).
        if (this.aboutSelected()) this.copyAboutFact()
        return
      }
      if (matchesKey(data, Key.shift(SETTINGS_LOCAL_KEYS.copy))) {
        this.copyAboutAll()
        return
      }
      if (matchesKey(data, SETTINGS_LOCAL_KEYS.refresh)) {
        this.aboutRefresh()
        return
      }
      // Enter is the ACTION key of the SELECTED `Refresh context` action only
      // — an ordinary fact is inert (the plan's frozen keymap). Selection is
      // explicit (↓ past the last fact while the action is in view); mere
      // viewport presence never authorizes a refresh.
      if (matchesKey(data, 'enter')) {
        if (this.aboutActionSelected && this.aboutRefreshActionInView()) this.aboutRefresh()
        return
      }
      // Everything else is inert: the About page is a read-only projection.
      return
    }
    // A bare Left may be claimed by the root ONLY when the page can safely
    // yield the focus. It is never turned into an Esc and never bypasses a
    // child modal, an auth flow or a pending mutation.
    if (matchesKey(data, 'left') && page.canYieldFocusToNavigation?.() === true) {
      this.returnToNavigation()
      return
    }
    // Recompute the live page budget BEFORE forwarding input: a resize can
    // arrive before its repaint frame, and Enter must not submit a form whose
    // confirm rows are no longer visible.
    this.syncAuthPageBody()
    const result = page.handleInput(data)
    if (result === 'exit') {
      this.returnToNavigation()
      return
    }
    if (result === 'open-account') {
      // The child already asked the root to switch (through the idempotent
      // `switchToAccountContent`); the root only confirms the target and never
      // builds a second page.
      if (this.categoryId === 'account' && this.authPageCategory === 'account') this.focus = 'content'
    }
  }

  /** The About page's own scroll step (presentation only). */
  private aboutPageStep(): number {
    return Math.max(1, this.paintedContentBox?.rows ?? 1)
  }

  private scrollAbout(delta: number): void {
    const next = Math.min(Math.max(0, this.aboutOffset + delta), this.aboutScrollExtent)
    if (next === this.aboutOffset) return
    this.aboutOffset = next
    this.bumpRevision()
    this.intents.requestRender()
  }

  private setAboutOffset(offset: number): void {
    const next = Math.min(Math.max(0, offset), this.aboutScrollExtent)
    if (next === this.aboutOffset) return
    this.aboutOffset = next
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * Return the keyboard to the category rail. The direct page KEEPS its
   * instance, its view, its draft and its watch: only a real category change
   * or a real close disposes it. A page that owns an in-flight Host operation
   * keeps the keyboard: the rail may not become a way around the page's own
   * refusal (its Back action reports the same exit the keyboard does).
   */
  private returnToNavigation(): void {
    if (this.focus === 'categories') return
    if (this.authPageHasPendingMutation()) return
    if (this.pluginPageHasPendingMutation()) return
    // The plugin page KEEPS its instance and state: only its input focus and
    // any in-flight pointer gesture are released here.
    if (this.pluginPage !== undefined) {
      this.pluginPage.focused = false
      this.pluginPage.cancelPointer()
    }
    this.focus = 'categories'
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * Select ONE category. The category is the ONLY selection state: the right
   * column follows it immediately (a direct page is mounted at once, the About
   * projection is painted by the root), and the keyboard stays on the rail.
   */
  private selectCategory(category: SettingsWorkspaceCategoryId, focus: SettingsWorkspaceFocus = 'categories'): void {
    // A category id that is not a member of the CURRENT directory can never be
    // selected — a painted id of a spent frame or a stale deep link included.
    if (!this.isSelectableCategory(category)) return
    // SUX-01: while the Detail tenant is mounted, a user category/focus change
    // is ONE guarded leave request (a pure same-target re-selection is not).
    if (this.detailTenantActive()) {
      if (category === this.categoryId && focus === this.focus) return
      this.guardTenantLeave(
        { categoryId: category, rowId: isDirectCategory(category) ? undefined : this.firstRowOf(category), focus },
        () => this.applyCategorySelection(category, focus),
      )
      return
    }
    this.applyCategorySelection(category, focus)
  }

  private applyCategorySelection(category: SettingsWorkspaceCategoryId, focus: SettingsWorkspaceFocus): void {
    // C2-R5: a professional editor owns its own exit gradient. While it blocks
    // USER navigation (dirty Footer draft, in-flight save, Keybinding query/
    // detail/recorder/mutation) the rail — keyboard OR pointer — may not leave
    // the page behind its business confirmation. A forced teardown bypasses this.
    if (this.specialistPage?.blocksParentNavigation?.() === true) return
    // SUX-07: the mounted MCP workbench owns its own leave guard (form, risk
    // question, pending operation or an unconfirmed outcome). A parent category
    // change must go through its explicit Back path, never silently retire it.
    if (this.webWorkbenchActive() && this.specialistPage?.webWorkbenchBlocksParentNavigation?.() === true) return
    const changed = category !== this.categoryId
    // A Host mutation owns the page: user navigation may not abandon it. The
    // gate covers the MOUSE switch too: the keyboard may never leave a page
    // whose Host operation is still in flight, so the rail can never become a
    // way around the page's own refusal (and around the workspace close).
    if (this.authPageHasPendingMutation() && (changed || focus !== 'content')) return
    // A category change abandons the plugin page; it is refused while the page
    // owns a mutation or a Details/Confirm/Install sub-state (the page's own Esc
    // gradient must run first). Re-selecting the ALREADY selected Plugins entry
    // is a focus transfer to the rail: it is admitted only when the page really
    // yields (never during an edit, a hidden sub-view or a mutation), or the
    // next Esc would skip the page's own gradient and close Settings.
    if (this.pluginPage !== undefined) {
      if (changed) {
        if (this.pluginBlocksLeave()) return
      } else if (focus !== 'content' && !this.pluginPage.canYieldFocusToNavigation()) {
        return
      }
    }
    if (changed) {
      if (this.specialistPage !== undefined) this.closeSpecialist()
      if (this.authPageCategory !== undefined && this.authPageCategory !== category) this.closeAuthPage()
      if (this.categoryId === 'plugins' && category !== 'plugins') this.closePluginPage()
      // C3: an About→other-category change is one semantic About leave.
      if (this.categoryId === 'about' && category !== 'about') this.intents.onAboutLeave?.()
      this.categoryId = category
      this.rowId = isDirectCategory(category) ? undefined : this.firstRowOf(category)
      this.rowOffset = 0
      this.detailOffset = 0
      this.resetChoice()
    }
    // C3: selecting About on the rail (keyboard OR mouse) is a semantic About
    // entry ONLY when the About content is actually painted NOW: on a wide/
    // medium layout the right column starts painting About facts and its copy
    // affordances at once, so the scoped snapshot refresh is admitted on the
    // category change. On a NARROW terminal the category list is the only
    // projection (paintsDirectContent() is false) — nothing About is visible,
    // so the entry waits for the content to take the focus (enterContent /
    // the content-focus click), whose own hook admits exactly one read.
    if (category === 'about' && changed && this.paintsDirectContent()) this.intents.onAboutEnter?.()
    // A same-category rail click is a YIELD request only while the mounted
    // workbench really may yield (a clean List); an active Detail/form keeps
    // the child seat, so it must be refused BEFORE the logical focus moves.
    if (!changed && (this.specialistRow === 'mcp-servers' || this.specialistRow === 'computer-use') && focus === 'categories'
      && this.specialistPage?.webWorkbenchCanYieldToRail?.() !== true) return
    if (focus !== 'detail') this.clearDaemonSetup()
    this.focus = focus
    // A same-category reselect keeps the mounted workbench: project the logical
    // seat onto it synchronously, exactly like the explicit handoff helper.
    if (!changed && this.webWorkbenchActive()) this.commitWebSeat(focus)
    // The direct page is mounted only when its content column is PAINTED: a
    // narrow terminal that still shows the category list has no right column,
    // and browsing an invisible category must not start a Host watch.
    if (this.paintsDirectContent()) {
      if (category === 'models') this.mountModelsPage({ view: 'list' })
      else if (category === 'account') this.mountAccountPage({ view: 'page' })
      else if (category === 'plugins') this.ensurePluginPageMounted()
    }
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /**
   * Whether the direct content column is painted right now. Wide and medium
   * always paint it beside the category rail; a narrow terminal paints it only
   * while the content owns the focus.
   */
  private paintsDirectContent(): boolean {
    if (layoutForWidth(this.intents.columns()) !== 'narrow') return true
    return this.focus === 'content'
  }

  /**
   * Hand the keyboard to the direct page. The page is REUSED: an already
   * mounted page is never rebuilt and never re-reads the Host.
   */
  private enterContent(): void {
    const category = this.categoryId
    if (category === 'models') this.mountModelsPage({ view: 'list' })
    else if (category === 'account') this.mountAccountPage({ view: 'page' })
    else if (category === 'plugins') this.ensurePluginPageMounted()
    // C3: re-entering About from another category (Enter/Right on the rail,
    // or a click) is one semantic About entry — exactly one scoped refresh.
    if (category === 'about') this.intents.onAboutEnter?.()
    this.focus = 'content'
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Esc/Backspace: choosing cancels straight back to L1; otherwise step one
   *  level back in every layout. Only L0 Esc/Backspace closes the workspace.
   *  A Host mutation owns the page: the workspace must not close (and the page
   *  must not be disposed) under an operation that is still in flight. */
  private goBack(): void {
    // SUX-06B: from the visible workbench rail, Esc/Back leaves the WORKBENCH
    // and restores the REAL initiating level — it is never the whole Settings
    // close. The child's own Esc (Detail -> List -> origin) never reaches here.
    if (this.webWorkbenchActive() && this.focus === 'categories') {
      // SUX-08: the Computer Use Applications rail Back is a LOCAL return to
      // the SAME mounted Overview instance (one controller/lease, no dispose or
      // remount); every other workbench keeps its close-to-origin path.
      if (this.specialistPage?.leaveEmbeddedWorkbench?.() === true) {
        this.focus = 'detail'
        this.pressedGesture = undefined
        this.specialistPressed = undefined
        this.contentPressed = undefined
        this.bumpRevision()
        this.intents.requestRender()
        return
      }
      this.closeWebWorkbench()
      return
    }
    if (this.focus === 'detail') {
      // The tenant's own Esc never reaches here (the mounted page owns it), but
      // the ONE shared leave gate still applies if it ever does.
      if (this.detailTenantActive()) {
        this.guardTenantLeave({ categoryId: this.categoryId, rowId: this.rowId, focus: 'rows' },
          () => this.leaveDetailTo('rows'))
        return
      }
      this.leaveDetailTo('rows')
      return
    }
    if (this.focus === 'rows') {
      this.leaveDetailTo('categories')
      return
    }
    if (this.authPageHasPendingMutation()) return
    if (this.pluginPageHasPendingMutation()) return
    this.intents.onClose()
  }

  private move(delta: number): void {
    if (this.focus === 'detail') return this.scroll(delta)
    if (this.focus === 'categories') return this.moveCategory(delta)
    this.moveRow(delta)
  }

  private page(delta: number): void {
    const factRows = this.paintedPanes.detail?.factRegion?.rows
    const step = this.focus === 'detail' && this.choiceField() !== undefined
      ? Math.max(1, factRows ?? 1)
      : this.paintedViewport
    if (this.focus === 'detail') return this.scroll(delta * step)
    if (this.focus === 'categories') return this.moveCategory(delta * step)
    this.moveRow(delta * step)
  }

  private jump(direction: 1 | -1): void {
    if (this.focus === 'detail') {
      this.detailOffset = direction < 0 ? 0 : Number.MAX_SAFE_INTEGER
      this.bumpRevision()
      this.intents.requestRender()
      return
    }
    if (this.focus === 'categories') {
      const order = this.currentCategoryOrder()
      this.selectCategory(order[direction < 0 ? 0 : order.length - 1]!)
      return
    }
    const rows = this.currentRows()
    if (rows.length === 0) return
    this.selectRow(rows[direction < 0 ? 0 : rows.length - 1]!.id)
  }

  private moveCategory(delta: number): void {
    const order = this.currentCategoryOrder()
    const index = order.indexOf(this.categoryId)
    const next = Math.min(Math.max(0, index + delta), order.length - 1)
    this.selectCategory(order[next]!)
  }

  private moveRow(delta: number): void {
    const rows = this.currentRows()
    if (rows.length === 0) return
    const index = this.indexOfRow(rows)
    const next = Math.min(Math.max(0, index + delta), rows.length - 1)
    this.selectRow(rows[next]!.id)
  }

  private selectRow(id: SettingsWorkspaceRowId, focus?: SettingsWorkspaceFocus): void {
    const changedRow = id !== this.rowId
    const targetFocus = focus ?? (this.choiceField() === undefined ? this.focus : 'rows')
    // SUX-01: any row/category/focus change while the Detail tenant is mounted is
    // ONE guarded user leave (the same row re-clicked to return to Rows is one
    // too: it is a real level change, never an implicit edit).
    if (this.detailTenantActive() && (changedRow || targetFocus !== 'detail')) {
      this.guardTenantLeave({ categoryId: this.categoryId, rowId: id, focus: targetFocus },
        () => this.applyRowSelection(id, changedRow, targetFocus))
      return
    }
    this.applyRowSelection(id, changedRow, targetFocus)
  }

  private applyRowSelection(id: SettingsWorkspaceRowId, changedRow: boolean, targetFocus: SettingsWorkspaceFocus): void {
    if (changedRow && this.specialistPage !== undefined) this.closeSpecialist()
    if (changedRow || targetFocus !== this.focus || (this.choiceField() !== undefined && targetFocus !== 'detail')) {
      this.leaveDetailTo(targetFocus, () => {
        if (!changedRow) return
        this.rowId = id
        this.detailOffset = 0
      })
      return
    }
    this.intents.requestRender()
  }

  private scroll(delta: number): void {
    const max = this.paintedPanes.detail?.maxOffset ?? 0
    const next = Math.min(Math.max(0, this.detailOffset + delta), max)
    if (next !== this.detailOffset) {
      this.detailOffset = next
      this.bumpRevision()
    }
    this.intents.requestRender()
  }

  private confirm(): void {
    // SUX-06B: the workbench rail's Open returns the keyboard to the SAME
    // mounted child region; it never re-enters the row or starts a second page.
    if (this.webWorkbenchActive() && this.focus === 'categories') {
      this.focusWebWorkbench()
      return
    }
    if (this.focus === 'detail') {
      if (this.choiceField() !== undefined) return this.confirmChoice('keyboard')
      // C2-R3: the specialist row's ONLY action is its embedded page. It is
      // reachable from the Detail's painted Manage button/Enter too, never only
      // from the Rows level.
      const row = this.selectedRow()
      if (row?.specialist !== undefined) {
        this.openSpecialist(row, this.singleAgentRow(row) ? 'change' : undefined, 'detail')
        return
      }
      return this.beginChoice()
    }
    if (this.focus === 'categories') {
      if (isDirectCategory(this.categoryId)) {
        this.enterContent()
        return
      }
      this.leaveDetailTo('rows')
      return
    }
    this.enterDetail(this.singleAgentRow(this.selectedRow()) && this.rowForwardAction(this.selectedRow()) === 'details'
      ? 'details'
      : 'change')
  }

  /** Enter the one Detail level. Writable rows start choosing in the same
   *  transition; focus is committed before the candidate source is re-read. */
  private enterDetail(entry: 'change' | 'details' = 'change'): void {
    const row = this.selectedRow()
    // C2-R3: the specialist row has no L2 choice of its own — its ONE action
    // mounts the embedded page in this same lease. The tenant's typed entry
    // intent is captured here and the Root level/revision is committed BEFORE
    // the factory runs, so a synchronous callback never sees a stale state.
    if (row?.specialist !== undefined) {
      // SUX-06B: capture the REAL initiating level BEFORE the focus moves to
      // the Detail seat, so the workbench can return to the level the user
      // came from (a Rows Enter vs an existing Detail Manage).
      const origin = this.focus === 'detail' ? 'detail' : 'rows'
      this.focus = 'detail'
      this.bumpRevision()
      this.openSpecialist(row, this.singleAgentRow(row) ? entry : undefined, origin)
      return
    }
    if (this.focus === 'detail') return
    this.focus = 'detail'
    this.bumpRevision()
    if (row?.edit !== undefined && this.editPhase.kind !== 'pending') {
      this.beginChoice()
      return
    }
    this.intents.requestRender()
  }

  // ── the L2 edit phase (transient presentation; the write stays owned by the
  //    command through `onCommit`) ───────────────────────────────────────────

  /** Drop the choice phase without any write (Esc, a row/category change or a
   *  resize-driven replacement). Pending/settled phases survive: their write is
   *  already owned by the app. */
  private resetChoice(): void {
    this.clearDaemonSetup()
    if (this.editPhase.kind !== 'choosing') return
    this.editPhase = { kind: 'browsing' }
    this.choiceOffset = 0
  }

  private choiceCount(): number {
    return this.selectedRow()?.edit?.options.length ?? 0
  }

  private moveChoice(delta: number): void {
    const phase = this.editPhase
    if (phase.kind !== 'choosing') return
    this.setChoice(phase.index + delta)
  }

  /** Move the highlighted candidate. The candidate is PRESENTATION only until
   *  an explicit confirm: nothing is applied or written here. */
  private setChoice(index: number): void {
    const phase = this.editPhase
    const edit = this.selectedRow()?.edit
    if (phase.kind !== 'choosing' || edit === undefined) return
    const next = Math.min(Math.max(0, index), Math.max(0, edit.options.length - 1))
    const option = edit.options[next]
    if (option === undefined || next === phase.index) return
    this.editPhase = {
      kind: 'choosing',
      field: phase.field,
      candidate: option.value,
      index: next,
      fence: phase.fence,
      ...phase.registrationToken === undefined ? {} : { registrationToken: phase.registrationToken },
    }
    // The candidate change is a state version: a press recorded against the
    // previous candidate (or its confirm button) is refused at release.
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Enter the choice phase after re-reading the source so a contribution that
   *  unloaded since the last frame is no longer offered. */
  private beginChoice(): void {
    const row = this.selectedRow()
    if (row?.edit === undefined || this.editPhase.kind === 'pending') return
    if (this.focus !== 'detail') return
    const before = row.edit
    this.refresh(false)
    const fresh = this.selectedRow()
    const options = fresh?.id === row.id ? fresh.edit?.options ?? [] : []
    if (fresh?.id !== row.id || fresh.edit === undefined || options.length === 0) {
      this.intents.requestRender()
      return
    }
    // F4: a generation-addressed editor must still address the SAME Host
    // authority after the refresh. The captured row's gesture can never be
    // re-bound to a replacement Host (silent same-revision/same-value
    // rollover included): the fresh frame stays a browse frame and the user
    // must issue a NEW explicit Change against it.
    if (before.generation !== undefined || fresh.edit.generation !== undefined) {
      if (before.generation === undefined || fresh.edit.generation === undefined
        || !Object.is(before.generation, fresh.edit.generation)
        || before.revision === undefined || fresh.edit.revision === undefined
        || before.revision !== fresh.edit.revision) {
        this.intents.requestRender()
        return
      }
    }
    const current = options.findIndex(option => option.current)
    const index = current >= 0 ? current : 0
    this.resetChoice()
    this.editPhase = {
      kind: 'choosing',
      field: fresh.edit.field,
      candidate: options[index]!.value,
      index,
      // Capture the exact Host fence ONCE. Candidate movement and any later
      // snapshot refresh never rebase it; Confirm compares it with the row it
      // is about to dispatch for.
      fence: { revision: fresh.edit.revision, generation: fresh.edit.generation },
      // The registration the choice was opened for: an HMR replacement keeps
      // the same field string, so this token is its write identity.
      ...fresh.extensionRegistrationToken === undefined ? {} : { registrationToken: fresh.extensionRegistrationToken },
    }
    this.choiceOffset = 0
    // These are layout sentinels, not authority: a new choice must reveal its
    // selected candidate on the first painted option frame.
    this.lastChoiceIndex = -1
    this.lastChoiceViewport = -1
    this.lastChoiceWidth = -1
    this.confirmationWarningRead = false
    // A new choice withdraws the follow-up (a row change): the verified save
    // stays, only the transient follow-up block goes.
    this.clearDaemonSetup()
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Enter / a click on `[Confirm]`: dispatch only when the complete candidate
   *  and both painted confirmation affordances are present in the current frame.
   *  A scrolled-away identity is revealed on the first keyboard press. */
  private confirmChoice(source: 'keyboard' | 'button'): void {
    const phase = this.editPhase
    const row = this.selectedRow()
    const edit = row?.edit
    if (phase.kind !== 'choosing' || row === undefined || edit === undefined || edit.field !== phase.field) return
    // C2-R6: a confirmation speaks for ONE registration. A same-id replacement
    // (or a row whose token moved under the painted frame) refuses it before
    // any request is dispatched.
    if (row.extensionRegistrationToken !== phase.registrationToken) return
    if (
      this.paintedRevision !== this.revision ||
      this.lastRenderWidth !== this.intents.columns() ||
      this.lastRenderRows !== this.intents.rows()
    ) return
    if (!this.paintedChoiceCandidateVisible) {
      if (source === 'keyboard') {
        this.lastChoiceIndex = -1
        this.bumpRevision()
        this.intents.requestRender()
      }
      return
    }
    if (!this.paintedEnterConfirm) return
    if (edit.confirmationWarning !== undefined && !this.confirmationWarningRead) {
      // Keep the current fact offset so PgUp/PgDn can reveal the warning; a
      // Confirm before it was read never settles a write.
      this.bumpRevision()
      this.intents.requestRender()
      return
    }
    // The L2 capture is the decision fence. A refresh that changed the row while
    // the SAME painted choice stays open must not silently rebase the CAS.
    if (phase.fence.revision !== undefined || phase.fence.generation !== undefined) {
      if (edit.revision !== phase.fence.revision || !Object.is(edit.generation, phase.fence.generation)) {
        this.settle(phase.field, phase.candidate, {
          outcome: 'not-saved',
          reason: 'Host settings changed since this choice was opened; refresh to review',
        }, phase.registrationToken)
        return
      }
    }
    const option = edit.options.find(candidate => candidate.value === phase.candidate)
    if (option === undefined) {
      // The source vanished between the paint and the confirm: report it instead of
      // returning silently (a painted button that does nothing is a false affordance).
      this.settle(phase.field, phase.candidate, {
        outcome: 'not-saved',
        reason: 'the selected source is no longer available',
      }, phase.registrationToken)
      return
    }
    if (!option.available) {
      this.settle(phase.field, phase.candidate, {
        outcome: 'not-saved',
        reason: 'the selected source is no longer available',
      }, phase.registrationToken)
      return
    }
    this.dispatch(phase.field, phase.candidate, phase.fence.revision, phase.fence.generation, phase.registrationToken)
  }

  /** `[Retry save]`: re-dispatch the FAILED attempt's value, re-proving that its
   *  source is still live. The retry is a NEW commit identity, so a late
   *  settlement of the first attempt can never overwrite its result. */
  private retryCommit(value: string): void {
    const phase = this.editPhase
    const row = this.selectedRow()
    const edit = row?.edit
    if (phase.kind !== 'settled' || row === undefined || edit === undefined || edit.field !== phase.field) return
    // The painted Retry availability rule is re-proven at THIS real entry: a
    // stale release or a hidden action can never dispatch a retry the row no
    // longer offers (a non-verified Host decision requires a fresh
    // Change -> Confirm instead).
    const retryAllowed = edit.options.length > 0
      && edit.retryable !== false
      && (edit.retryOnlyWhenDefinite !== true || phase.outcome === 'not-saved')
    if (!retryAllowed || phase.outcome === 'verified') return
    // A retry is still the SAME registration's attempt: a replaced record must
    // not receive it (the registry would answer `gone`, but the panel must not
    // even dispatch it against the new owner's row).
    if (row.extensionRegistrationToken !== phase.registrationToken) return
    const option = edit.options.find(candidate => candidate.value === value)
    if (option === undefined || !option.available) {
      this.settle(phase.field, value, {
        outcome: 'not-saved',
        reason: 'the selected source is no longer available',
      }, phase.registrationToken)
      return
    }
    this.dispatch(phase.field, value, edit.revision, edit.generation, phase.registrationToken)
  }

  /** The ONE dispatch: commit the pending phase, then hand the request to the
   *  app-owned write channel with THIS open's request identity. `revision` is
   *  the revision-checked row's decision fence (absent for the TUI-document
   *  writers, whose own serialization/diff path owns its concurrency rule);
   *  `registrationToken` is the extension registration fence (absent for every
   *  static field). */
  private dispatch(
    field: SettingsWorkspaceWritableField,
    value: string,
    revision?: number,
    generation?: object,
    registrationToken?: number,
  ): void {
    const onCommit = this.intents.onCommit
    const requestId = this.editRequestId + 1
    this.editRequestId = requestId
    if (onCommit === undefined) {
      this.settle(field, value, {
        outcome: 'not-saved',
        reason: 'the settings writer is unavailable',
      }, registrationToken)
      return
    }
    this.editPhase = {
      kind: 'pending',
      field,
      requestId,
      attempted: value,
      ...registrationToken === undefined ? {} : { registrationToken },
      ...generation === undefined ? {} : { authorityGeneration: generation },
    }
    this.choiceOffset = 0
    this.bumpRevision()
    this.intents.requestRender()
    onCommit(
      {
        field,
        value,
        ...revision === undefined ? {} : { revision },
        ...generation === undefined ? {} : { generation },
        ...registrationToken === undefined ? {} : { registrationToken },
      },
      outcome => this.settlePending(requestId, outcome),
    )
  }

  /** The settlement of the LIVE pending commit. A settlement that does not
   *  match the live request (a superseded retry, a closed workspace) is dropped:
   *  a late result can never repaint a surface the user already left. */
  private settlePending(requestId: number, outcome: SettingsWorkspaceCommitOutcome): void {
    if (this.disposed) return
    const phase = this.editPhase
    if (phase.kind !== 'pending' || phase.requestId !== requestId) return
    this.settle(phase.field, phase.attempted, outcome, phase.registrationToken, phase.authorityGeneration)

  }

  /** Record a settled outcome and re-read the authorities: the Detail then shows
   *  the values the write REALLY produced, never the attempted ones. */
  private settle(
    field: SettingsWorkspaceWritableField,
    attempted: string,
    outcome: SettingsWorkspaceCommitOutcome,
    registrationToken?: number,
    authorityGeneration?: object,
  ): void {
    this.editPhase = {
      kind: 'settled',
      field,
      requestId: this.editRequestId + 1,
      attempted,
      outcome: outcome.outcome,
      ...outcome.reason === undefined ? {} : { reason: outcome.reason },
      ...registrationToken === undefined ? {} : { registrationToken },
      ...authorityGeneration === undefined ? {} : { authorityGeneration },
      ...(outcome.verifiedValue === undefined ? {} : { verifiedValue: outcome.verifiedValue }),
    }
    this.editRequestId += 1
    this.choiceOffset = 0
    const offerSetup = outcome.outcome === 'verified' && field === 'startup-backend'
      && outcome.followUp?.kind === 'daemon-setup'
      && this.focus === 'detail' && this.selectedRow()?.id === 'startup-backend'
    this.refresh()
    const settled = this.editPhase
    if (settled.kind === 'settled' && settled.field === field) {
      const row = this.snapshot.rows.find(candidate => candidate.edit?.field === field)
      const generation = row?.edit?.generation
      const currentValue = row?.edit?.options.find(option => option.current)?.value
      // Capture the post-write observation ONLY while the authority is still
      // the one the write was admitted against AND the current value is the
      // one the readback proved. A replacement or a concurrent value change
      // that landed before this refresh must not inherit the receipt.
      if (row !== undefined && generation !== undefined
        && authorityGeneration !== undefined && Object.is(generation, authorityGeneration)
        && outcome.verifiedValue !== undefined && currentValue === outcome.verifiedValue) {
        this.editPhase = {
          ...settled,
          observation: {
            generation,
            ...(row.edit?.revision === undefined ? {} : { revision: row.edit.revision }),
          },
        }
      }
    }
    if (offerSetup && this.selectedRow()?.id === 'startup-backend') this.openDaemonSetup()
  }

  private canOpenDaemonSetup(): boolean {
    return this.daemonSetup === undefined && this.selectedRow()?.id === 'startup-backend'
      && (this.focus === 'rows' || this.focus === 'detail')
      && this.choiceField() === undefined && this.editPhase.kind !== 'pending'
  }

  private runtimeOnboarding(): boolean {
    const kind = this.daemonSetup?.onboarding?.kind
    return kind === 'runtime-direct' || kind === 'runtime-daemon'
  }

  private setupChoices(): readonly { readonly id: SetupChoice; readonly label: string }[] {
    if (this.daemonSetup?.onboarding?.kind === 'runtime-direct') return [
      { id: 'choose-daemon', label: 'Switch to Daemon (Recommended)' },
      { id: 'keep-direct', label: 'Keep Direct for now' },
      { id: 'later', label: 'Later' },
    ]
    if (this.daemonSetup?.onboarding?.kind === 'runtime-daemon') return [
      { id: 'choose-daemon', label: 'Daemon (Recommended)' },
      { id: 'choose-direct', label: 'Direct' },
      { id: 'later', label: 'Later' },
    ]
    const setup = this.intents.daemonSetup
    return setup !== undefined && 'choices' in setup ? setup.choices : []
  }

  private openOnboarding(): void {
    const stage = this.selectedRow()?.onboarding
    if (stage !== undefined) this.openDaemonSetup(stage)
  }

  private openDaemonSetup(onboarding?: BackendOnboardingStage, initial = false): void {
    if (!this.canOpenDaemonSetup()) return
    this.daemonSetup = {
      origin: initial ? 'startup' : this.focus === 'rows' ? 'rows' : 'detail',
      ...(onboarding === undefined ? {} : { onboarding }),
      phase: onboarding?.kind === 'runtime-direct' || onboarding?.kind === 'runtime-daemon' || this.setupChoices().length > 0
        ? { kind: 'choosing', selected: 'later', riskSeen: new Set() }
        : { kind: 'unavailable' },
    }
    this.focus = 'detail'
    this.detailOffset = 0
    this.bumpRevision()
    if (!initial) this.intents.requestRender()
  }

  private setupFrameCurrent(): boolean {
    return this.paintedRevision === this.revision
      && !this.terminalGeometryStale() && !this.chromeGeometryStale()
  }

  private daemonSetupLines(width: number, viewport: number): DetailProjection {
    const visit = this.daemonSetup!
    const phase = visit.phase
    const content: string[] = []
    const line = (text: string, paint = color.text): void => {
      for (const record of sanitizeDisplayText(text).split('\n')) {
        for (const part of wrapTextWithAnsi(record, width)) content.push(paint(part))
      }
    }
    const setup = this.intents.daemonSetup
    const title = this.runtimeOnboarding() ? 'Choose your runtime' : 'Daemon setup'
    line(phase.kind === 'settled' ? `${title} · Result` : title, color.textStrong)
    if (phase.kind === 'choosing') {
      if (setup === undefined || !('choices' in setup)) return { lines: [], content, viewport, buttons: [], optionRows: [], confirmCandidateVisible: false }
      line(`Profile: ${setup.profile}`, color.textDim)
      const riskStart = content.length
      const risk = this.runtimeOnboarding()
        ? [`Current runtime and next launch: ${visit.onboarding?.kind === 'runtime-direct' ? 'Direct' : 'Daemon'}.`,
          'Daemon is recommended; Direct runs the TUI in-process.', 'Direct is planned for retirement and may be removed in the next release.',
          'Changing the runtime saves the next-launch preference and exits; relaunch to apply. Daemon works without installing a service.']
        : setup.risk
      for (const text of risk) line(text)
      const riskEnd = content.length
      content.push('')
      this.setupRanges = []
      for (const { id: choice, label } of this.setupChoices()) {
        const start = content.length
        const parts = wrapTextWithAnsi(label, Math.max(1, width - 2))
        for (const [i, part] of parts.entries()) {
          content.push((i === 0 && phase.selected === choice ? color.primary('> ') : '  ')
            + (phase.selected === choice ? color.textStrong(part) : color.text(part)))
        }
        this.setupRanges.push({ choice, start, end: content.length })
      }
      const offset = Math.min(Math.max(0, this.detailOffset), Math.max(0, content.length - viewport))
      this.detailOffset = offset
      if (phase.riskWidth !== width) {
        phase.riskWidth = width
        phase.riskSeen.clear()
      }
      for (let i = Math.max(offset, riskStart); i < Math.min(offset + viewport, riskEnd); i++) phase.riskSeen.add(i)
      const optionRows: { value: string; line: number; endCol: number }[] = []
      for (const range of this.setupRanges) {
        if (range.start < offset || range.end > offset + viewport || width < 3) continue
        for (let i = range.start; i < range.end; i++) {
          optionRows.push({ value: range.choice, line: i - offset, endCol: visibleWidth(content[i]!) })
        }
        if (range.choice === phase.selected) {
          this.paintedSetupCandidate = (phase.selected === 'keep' && visit.onboarding === undefined) || phase.selected === 'later'
            || phase.riskSeen.size === riskEnd - riskStart
        }
      }
      return { lines: content.slice(offset, offset + viewport), content, viewport, buttons: [], optionRows, confirmCandidateVisible: false }
    }
    if (phase.kind === 'pending' && phase.steps === undefined) {
      line(phase.saving === true ? 'Saving your choice…' : 'Applying daemon setup…', color.textDim)
    } else if (phase.kind === 'unavailable') {
      line(setup !== undefined && 'reason' in setup ? setup.reason : 'Local Profile administration is unavailable.')
      line('See dsh daemon --help for available management commands.', color.textDim)
    } else {
      for (const step of phase.steps ?? []) {
        const verb = step.verb === 'install' ? 'Install' : 'Enable'
        if (step.outcome === 'reported') {
          line(`${verb}: ${step.result.code === 0 ? 'completed' : 'not confirmed'} (code ${step.result.code})`, step.result.code === 0 ? color.textStrong : color.error)
          if (step.result.stdout.trim() !== '') line(step.result.stdout.trim())
          if (step.result.stderr.trim() !== '') line(step.result.stderr.trim(), color.textDim)
        } else {
          line(`${verb}: ${step.outcome === 'unknown' ? 'outcome not confirmed' : 'not attempted · ' + step.reason}`, color.warning)
        }
      }
      if (!this.runtimeOnboarding()) line('The current Host is unchanged.', color.textDim)
      if (phase.kind === 'pending') line('Saving your choice…', color.textDim)
      if (phase.kind === 'settled' && phase.failure !== undefined) line(phase.failure, color.warning)
    }
    const offset = Math.min(Math.max(0, this.detailOffset), Math.max(0, content.length - viewport))
    this.detailOffset = offset
    return { lines: content.slice(offset, offset + viewport), content, viewport, buttons: [], optionRows: [], confirmCandidateVisible: false }
  }

  private selectDaemonSetup(choice: SetupChoice): void {
    const phase = this.daemonSetup?.phase
    if (phase?.kind !== 'choosing') return
    phase.selected = choice
    const range = this.setupRanges.find(item => item.choice === choice)
    const rows = this.paintedPanes.detail?.contentRows ?? 0
    if (range !== undefined && rows > 0) {
      if (range.start < this.detailOffset) this.detailOffset = range.start
      else if (range.end > this.detailOffset + rows) this.detailOffset = Math.max(range.start, range.end - rows)
    }
    this.bumpRevision()
    this.intents.requestRender()
  }

  private confirmDaemonSetup(): void {
    const visit = this.daemonSetup
    if (visit?.phase.kind !== 'choosing' || !this.setupFrameCurrent() || !this.paintedSetupCandidate
      || !this.paintedTargets.some(target => target.kind === 'bar-setup' && target.id === 'confirm')) return
    const choice = visit.phase.selected
    if (choice === 'later') { this.dismissDaemonSetup(); return }
    if (choice === 'choose-daemon' || choice === 'choose-direct' || choice === 'keep-direct') {
      this.saveOnboarding(visit, choice === 'keep-direct' ? { kind: 'keep-direct' } : { kind: 'backend', backend: choice === 'choose-daemon' ? 'daemon' : 'direct' })
      return
    }
    if (choice === 'keep') {
      if (visit.onboarding === undefined) this.dismissDaemonSetup()
      else this.saveOnboarding(visit, { kind: 'daemon-choice-complete' })
      return
    }
    visit.phase = { kind: 'pending' }
    this.detailOffset = 0
    this.bumpRevision()
    this.intents.requestRender()
    this.intents.onDaemonSetupConfirm!(choice, (steps, reason) => {
      if (this.disposed || this.daemonSetup !== visit || visit.phase.kind !== 'pending') return
      visit.phase = { kind: 'settled', steps, ...(reason === undefined ? {} : { failure: reason }) }
      this.detailOffset = 0
      this.bumpRevision()
      this.intents.requestRender()
    }, visit.onboarding)
  }

  private handleDaemonSetupInput(data: string): void {
    const visit = this.daemonSetup!
    if (matchesKey(data, 'escape') || matchesKey(data, 'left') || matchesKey(data, 'backspace')) {
      this.dismissDaemonSetup()
      return
    }
    if (!this.setupFrameCurrent() || this.bodyFloor() < 1) return
    if (matchesKey(data, 'pageUp')) return this.page(-1)
    if (matchesKey(data, 'pageDown')) return this.page(1)
    if (matchesKey(data, 'home')) return this.jump(-1)
    if (matchesKey(data, 'end')) return this.jump(1)
    if (matchesKey(data, 'enter')) {
      if (visit.phase.kind === 'settled') this.finishDaemonSetup()
      else this.confirmDaemonSetup()
      return
    }
    const delta = matchesKey(data, 'up') || matchesKey(data, 'shift+tab') ? -1
      : matchesKey(data, 'down') || matchesKey(data, 'tab') ? 1 : 0
    if (delta === 0) return
    if (visit.phase.kind !== 'choosing') return this.scroll(delta)
    const choices = this.setupChoices()
    const selected = visit.phase.selected
    const index = choices.findIndex(choice => choice.id === selected)
    this.selectDaemonSetup(choices[Math.max(0, Math.min(choices.length - 1, index + delta))]!.id)
  }

  private dismissDaemonSetup(): void {
    const visit = this.daemonSetup
    if (visit === undefined) return
    this.clearDaemonSetup()
    if (visit.origin === 'startup') { this.intents.onClose(); return }
    this.focus = visit.origin
    this.detailOffset = 0
    this.bumpRevision()
    this.intents.requestRender()
  }

  private clearDaemonSetup(): void {
    this.daemonSetup = undefined
    this.paintedSetupCandidate = false
    this.setupRanges = []
  }

  // ── mouse ────────────────────────────────────────────────────────────────

  /**
   * Revoke EVERY pending pointer owner of this workspace: the root's category
   * and content presses plus both direct pages' own presses. A gesture that may
   * no longer resolve against the current frame is dropped whole — a stale
   * wheel must not leave a press alive that its own release could complete
   * against the NEXT frame's identical-looking geometry.
   */
  private cancelPointerOwners(): void {
    this.pressedGesture = undefined
    this.contentPressed = undefined
    this.specialistPressed = undefined
    this.authPage?.cancelPointer?.()
    this.pluginPage?.cancelPointer()
    this.specialistPage?.cancelPointer?.()
  }

  /** Wheel only: the pane under the pointer scrolls; everything else falls
   *  through to the alt screen's `onCellPress`/`onCellClick` identity path. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    // PR-5: a newer pointer input also supersedes a deferred navigation.
    this.pendingComputerUseNavigation = undefined
    // PR-D (Owner-approved scope amendment): a pending press recorded on the
    // physical Action Bar is retired by ANY effective wheel. That row is
    // outside the hosted body box, so the child never sees this wheel and could
    // not revoke its own delegated target; an immaterial wheel therefore used
    // to leave a bar press (search Done, Remove, a dangerous Y) alive to
    // complete on release. Rail/content presses keep their own RFL-012 rule
    // (an immaterial wheel does not cancel them).
    if (event.type === 'wheel' && (event.wheelDelta ?? 0) !== 0) {
      if (this.pressedGesture !== undefined && isActionBarTargetKind(this.pressedGesture.target.kind)) {
        this.pressedGesture = undefined
      }
      // A hosted page's BODY press is revoked too: the child only receives
      // wheels inside its own body box, so a wheel on the shared last row (or
      // anywhere outside the box) would otherwise leave the press alive and its
      // release would complete against the newer frame.
      this.specialistPressed = undefined
    }
    // The extension-settings DIRECTORY is re-proved before a wheel may resolve
    // against any painted box: a registry membership change revokes every grant
    // of the previous frame (independently of whether a cell happens to match).
    this.syncExtensionDirectory()
    if (this.directoryAwaitingPaint) {
      this.cancelPointerOwners()
      return undefined
    }
    // A resize that has not repainted makes every painted pane box stale: a
    // wheel over the old geometry could scroll a pane the new frame does not
    // paint at that cell.
    if (this.terminalGeometryStale()) {
      this.cancelPointerOwners()
      return undefined
    }
    // A focus transfer that changes the Plugins projection leaves the previous
    // frame on screen: a wheel over the old rail must not scroll a pane the next
    // frame does not paint there (§4.2, same boundary as the keyboard gate).
    if (this.rootProjectionAwaitingPaint()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return undefined
    }
    // An App notice (or any chrome change) moves/shrinks EVERY painted hit
    // region — rail, legacy panes, direct content box and child grant — not only
    // the plugin child. Until the frame repaints, no wheel may resolve against
    // the previous geometry. The refused wheel also revokes any pending press:
    // a repaint can restore an identical-looking target whose later release
    // would otherwise complete a gesture from the previous frame.
    if (this.chromeGeometryStale()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return undefined
    }
    // A legacy wheel may only use the facts/option regions and visible panes
    // the last frame really painted. A phase/focus transition refuses the stale
    // wheel and asks for the fresh frame instead of scrolling the wrong box.
    // `paintedRevision` must NOT gate this path: every real scroll bumps the
    // revision, and a wheel burst is a windowed viewport capability, not a new
    // press identity.
    if (this.legacyWheelProjectionStale()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return { handled: true }
    }
    if (this.specialistPage !== undefined) {
      const box = this.paintedSpecialistBox
      const inside = box !== undefined && contentBoxContains(box, event.x, event.y)
      if (this.detailTenantActive()) {
        // SUX-01: the tenant's BODY gestures are delivered through the cell
        // press/click handlers with the BOX-sized event its painted grant uses.
        // This screen-level handler owes it only the wheel INSIDE its painted
        // body: re-delivering the terminal-sized press/click here would retire
        // the child's admitted body press between its press and its release.
        if (box !== undefined && inside) {
          if (event.type !== 'wheel') return undefined
          if (this.specialistPage.grantAwaitingPaint?.() === true) return { handled: true }
          const result = this.specialistPage.handleMouse?.({
            ...event,
            x: event.x - box.x,
            y: event.y - box.top,
            screenX: event.screenX - box.x,
            screenY: event.screenY - box.top,
            width: box.width,
            height: box.rows,
          })
          this.intents.requestRender()
          return result
        }
        // Outside the tenant body the visible parent Categories/Rows keep their
        // OWN wheel owner below (a hidden pane still owns nothing).
      } else if (box !== undefined && inside) {
        // SUX-06B: the workbench body's PRESS/CLICK are proved by the cell
        // dispatcher (`onCellPress`/`onCellClick`), which alone owns the Root
        // seat handoff. Forwarding the same click here would consume it before
        // that admission and duplicate the press. Only the wheel is this
        // handler's.
        if (this.webWorkbenchActive() && event.type !== 'wheel') return undefined
        // A wheel may only scroll a body whose current grant really painted.
        if (this.specialistPage.grantAwaitingPaint?.() === true) {
          return event.type === 'wheel' ? { handled: true } : undefined
        }
        const result = this.specialistPage.handleMouse?.({
          ...event,
          x: event.x - box.x,
          y: event.y - box.top,
          screenX: event.screenX - box.x,
          screenY: event.screenY - box.top,
          // SUX-07: the workbench receives ITS painted body grant, never the
          // terminal frame size. The MCP wheel path checks this width.
          ...(this.webWorkbenchActive() ? { width: box.width, height: box.rows } : {}),
        })
        this.intents.requestRender()
        return result
      } else if (this.webWorkbenchActive()) {
        // SUX-06B: the workbench owns its whole frame for wheel input. The
        // visible rail scrolls itself; the 2-cell gutter, the header and the
        // blank bar row are inert (never a Detail scroll through the gutter).
        if (event.type !== 'wheel') return undefined
        const delta = event.wheelDelta ?? 0
        if (delta === 0) return undefined
        if (this.paneAt(event.x, event.y) === 'categories') {
          this.scrollCategories(delta)
          return { handled: true }
        }
        return { handled: true }
      } else {
        return undefined
      }
    }
    if (this.categoryId === 'plugins') {
      const page = this.pluginPage
      const live = page === undefined ? undefined : this.syncPluginFrame()
      const painted = this.paintedContentBox
      // The LIVE chrome must still paint the box the last frame painted: an
      // App notice or a focus transfer can move/shrink the content column
      // WITHOUT a terminal resize, and the wheel must never scroll a pane at a
      // cell the next frame paints differently. When they disagree, fail closed
      // and repaint.
      const current = sameContentBox(live, painted)
      if (live !== undefined && !current) this.intents.requestRender()
      if (page !== undefined && live !== undefined && current && contentBoxContains(live, event.x, event.y)) {
        return page.handleMouse(this.translateMouseEvent(event))
      }
      // A wheel over the content of a stale frame is consumed: nothing may
      // scroll an unmapped row, and the pending repaint restores the mapping.
      if (painted !== undefined && contentBoxContains(painted, event.x, event.y)) return { handled: true }
      if (event.type !== 'wheel') return undefined
      const delta = event.wheelDelta ?? 0
      if (delta === 0) return undefined
      // Only the Categories rail is a scroll owner outside the plugin content.
      if (this.paneAt(event.x, event.y) !== 'categories') return undefined
      this.scrollCategories(delta)
      return { handled: true }
    }
    const inContent = this.contentAt(event.x, event.y)
    if (this.authPage !== undefined && inContent) {
      return this.authPage.handleMouse?.(this.translateMouseEvent(event))
    }
    if (event.type !== 'wheel') return undefined
    const delta = event.wheelDelta ?? 0
    if (delta === 0) return undefined
    // The About page is the root's own read-only projection: its wheel scrolls
    // the projection, never a hidden pane.
    if (inContent && this.authPage === undefined) {
      this.scrollAbout(delta)
      return { handled: true }
    }
    const pane = this.paneAt(event.x, event.y)
    if (pane === undefined) return undefined
    if (pane === 'detail') {
      if (this.choiceField() === undefined) this.scroll(delta)
      else {
        const region = this.detailRegionAt(event.x, event.y)
        if (region === 'facts') this.scroll(delta)
        else if (region === 'options') this.scrollChoice(delta)
      }
    }
    else if (pane === 'rows') this.scrollRows(delta)
    else this.scrollCategories(delta)
    return { handled: true }
  }

  /**
   * The hosted child page's own state identity: which sub-view it shows and
   * whether it owns a pending pointer/mutation. A key the root forwards can
   * change it without touching the root's projection, so every recorded root
   * gesture carries it and a release must still match.
   */
  private childGestureIdentity(): string {
    const page = this.pluginPage
    if (page !== undefined) {
      // `liveIdentity()` is the child-side authority: it carries the page's
      // monotonic semantic generation (a change that REVERTS inside the gesture),
      // the Controller's monotonic transition count (an asynchronous phase round
      // trip), the install editor's field values, and the semantic state/grant/
      // Controller facts. Because it is a VALUE, a repaint that only catches up with
      // facts already live before the press stays comparable. The view/mutation/
      // yield triple is appended for readable failures; it is already implied.
      return `${page.liveIdentity()}:${page.currentView()}:${page.pendingMutation() ? 'pending' : 'idle'}:${page.canYieldFocusToNavigation() ? 'yield' : 'hold'}`
    }
    // The hosted specialist and auth pages own their own sub-view machinery and
    // can repaint the SAME bar cells with a DIFFERENT Esc outcome without
    // touching the root revision; their own semantic identity is part of the
    // gesture for exactly the same reason.
    const specialist = this.specialistPage
    if (specialist !== undefined) {
      return `specialist:${specialist.title}:${specialist.gestureIdentity?.() ?? ''}`
    }
    const auth = this.authPage
    if (auth !== undefined) {
      return `auth:${this.categoryId}:${auth.gestureIdentity?.() ?? ''}`
    }
    return 'none'
  }

  /** Whether one panel cell belongs to the painted content column. */
  private contentAt(x: number, y: number): boolean {
    const box = this.paintedContentBox
    return box !== undefined && contentBoxContains(box, x, y)
  }

  onCellPress(x: number, y: number): void {
    if (this.disposed) return
    this.pendingComputerUseNavigation = undefined
    // A directory change invalidates the WHOLE painted hit map, not just the
    // cells that happen to move: the press is refused and the release may never
    // resurrect a target of the previous registry generation.
    this.syncExtensionDirectory()
    if (this.directoryAwaitingPaint) {
      this.cancelPointerOwners()
      return
    }
    // The pointer boxes still describe the previous terminal frame. Refuse the
    // press entirely and revoke every pending pointer owner; the release must
    // not resurrect an old hit at a cell the new layout paints differently.
    if (this.terminalGeometryStale()) {
      this.cancelPointerOwners()
      return
    }
    // The live chrome can move EVERY painted hit region (rail, panes, direct box)
    // between the App notice and its repaint. Refuse the whole gesture instead of
    // resolving it against the previous frame's maps.
    if (this.chromeGeometryStale()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return
    }
    // Same boundary for the focus transfer: the rail cells still on screen belong
    // to the previous frame and must not receive a NEW gesture.
    if (this.rootProjectionAwaitingPaint()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return
    }
    // A ROOT-owned legacy map must belong to the LIVE state version: entering or
    // leaving a choice (or any other navigation/refresh) no longer changes the
    // row allocation, so the map identity itself is the proof. Child pages keep
    // their own grant/currentness owners and never take this gate.
    if (this.rootMapAwaitingPaint()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return
    }
    // A new press always supersedes the other owner's press state.
    this.pressedGesture = undefined
    this.contentPressed = undefined
    // The last row belongs to the ROOT's gesture path — BOTH of its target
    // kinds: the Esc affordance and the child's DELEGATED Action-Bar spans.
    // Both are recorded with the same owning identity and never reach a child
    // content/body owner (no second owner for one release).
    const barTarget = this.barTargetAt(x, y)
    if (barTarget !== undefined) {
      // A bar press may only arm against a body whose CURRENT frame painted —
      // exactly like the body press below. Refuse both windows: a grant that
      // awaits its paint (a keyboard field move that has not repainted) AND a
      // painted frame whose semantic identity is already stale (a Host or
      // configuration observation change that landed without repainting). The
      // release may never carry such a press onto the newer frame.
      if (this.specialistPage?.grantAwaitingPaint?.() === true) return
      // A child-derived bar span belongs to the child frame that painted it.
      // The Root-owned rail and zero-body Back are proved by the Root's own
      // painted map instead (an invisible child paints no body stamp).
      if (this.specialistPage?.pointerFrameCurrent?.() === false) {
        if (!this.webWorkbenchActive()) return
        if (this.focus === 'detail' && this.webWorkbenchLiveContentRows() >= 1) return
      }
      this.recordGesture(barTarget)
      return
    }
    if (this.specialistPage !== undefined) {
      const box = this.paintedSpecialistBox
      this.specialistPressed = undefined
      // SUX-01: the tenant's parent panes stay addressable. A press OUTSIDE its
      // painted body is simply not the child's (it falls through to the root's
      // own category/row/pane map below); the gutters/header/blank bar publish
      // no target there, so they stay inert.
      if (box !== undefined && contentBoxContains(box, x, y)) {
        // A press may only arm against a body whose CURRENT grant AND CURRENT
        // painted frame still exist. A key/region change after paint retires
        // the old hit map even though the grant geometry is unchanged.
        if (this.specialistPage.grantAwaitingPaint?.() === true) return
        if (this.webWorkbenchActive() && this.specialistPage.pointerFrameCurrent?.() === false) return
        this.specialistPressed = {
          x,
          y,
          columns: this.intents.columns(),
          rows: this.intents.rows(),
          revision: this.revision,
          box,
        }
        this.specialistPage.handleMouse?.({
          type: 'press',
          button: 'left',
          x: x - box.x,
          y: y - box.top,
          screenX: x,
          screenY: y,
          width: box.width,
          height: box.rows,
          shift: false,
          alt: false,
          ctrl: false,
        })
        this.intents.requestRender()
        return
      }
      if (!this.detailTenantActive() && !this.webWorkbenchActive()) return
    }
    if (this.categoryId === 'plugins') {
      const page = this.pluginPage
      const live = page === undefined ? undefined : this.syncPluginFrame()
      const painted = this.paintedContentBox
      // Admit the press ONLY while the LIVE chrome paints the same box the last
      // frame painted: a notice/focus change that moved the column after the
      // paint must not record a press the page would release on a different
      // action.
      const current = sameContentBox(live, painted)
      if (live !== undefined && !current) this.intents.requestRender()
      if (page !== undefined && live !== undefined && current && contentBoxContains(live, x, y)) {
        this.contentPressed = {
          x,
          y,
          columns: this.intents.columns(),
          rows: this.intents.rows(),
          revision: this.revision,
          box: live,
        }
        page.onCellPress(x - live.x, y - live.top)
        return
      }
      // A press inside the content of a stale frame is refused outright (it is
      // never recorded as a category gesture either): its release must not
      // dispatch anything.
      if (painted !== undefined && contentBoxContains(painted, x, y)) {
        page?.cancelPointer()
        return
      }
      page?.cancelPointer()
      const target = this.targetAt(x, y)
      this.pressedGesture = target === undefined
        ? undefined
        : {
            target,
            revision: this.revision,
            focus: this.focus,
            categoryId: this.categoryId,
            columns: this.intents.columns(),
            rows: this.intents.rows(),
            childIdentity: this.childGestureIdentity(),
          }
      return
    }
    if (this.authPage !== undefined) {
      this.syncAuthPageBody()
      this.contentPressed = undefined
      const box = this.paintedContentBox
      if (box !== undefined && contentBoxContains(box, x, y)) {
        this.contentPressed = {
          x,
          y,
          columns: this.intents.columns(),
          rows: this.intents.rows(),
          revision: this.revision,
          box,
        }
        this.authPage.onCellPress?.(x - box.x, y - box.top)
        return
      }
      // A click on the category rail falls through to the root's own hit map;
      // the page's own press must not survive that ownership change.
      this.authPage.cancelPointer?.()
    }
    const target = this.targetAt(x, y)
    this.pressedGesture = target === undefined
      ? undefined
      : {
          target,
          revision: this.revision,
          focus: this.focus,
          categoryId: this.categoryId,
          columns: this.intents.columns(),
          rows: this.intents.rows(),
          childIdentity: this.childGestureIdentity(),
        }
  }

  onCellClick(x: number, y: number): void {
    if (this.disposed) return
    this.pendingComputerUseNavigation = undefined
    // The same directory fence on release: a gesture that began before a
    // registration/unload/dispose can never complete against the new directory.
    this.syncExtensionDirectory()
    if (this.directoryAwaitingPaint) {
      this.cancelPointerOwners()
      return
    }
    if (this.terminalGeometryStale()) {
      this.cancelPointerOwners()
      return
    }
    // A release in the unrepainted chrome window must resolve against neither
    // the old content box nor the old rail/pane hit map.
    if (this.chromeGeometryStale()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return
    }
    // A release in an unrepainted focus-transfer window is the same: the rail
    // cells on screen belong to the previous frame.
    if (this.rootProjectionAwaitingPaint()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return
    }
    // The release resolves against the ROOT-owned map under the SAME admission
    // as the new press above; child pages keep their own grant/currentness
    // owners.
    if (this.rootMapAwaitingPaint()) {
      this.cancelPointerOwners()
      this.intents.requestRender()
      return
    }
    // A recorded last-row Esc gesture resolves against the ROOT's painted hit
    // map only (the child content owner is never consulted for it).
    if (this.pressedGesture !== undefined && isActionBarTargetKind(this.pressedGesture.target.kind)) {
      const target = this.takeGesture(x, y)
      if (target !== undefined) this.activate(target)
      return
    }
    if (this.specialistPage !== undefined) {
      const pressed = this.specialistPressed
      this.specialistPressed = undefined
      const box = this.paintedSpecialistBox
      // SUX-01: a release of a press that the tenant's body really admitted is
      // resolved against that SAME body only; a release outside it is refused,
      // never handed to a parent target.
      if (pressed !== undefined) {
        if (box === undefined) return
        // A release must resolve against the SAME painted cells under the SAME
        // root state: a resize, a scroll, a snapshot refresh or a picker-driven
        // repaint between press and release refuses the gesture.
        if (pressed.columns !== this.intents.columns()
          || pressed.rows !== this.intents.rows()
          || pressed.revision !== this.revision
          || !sameContentBox(pressed.box, box)
          || !contentBoxContains(box, x, y)) return
        if (this.specialistPage.grantAwaitingPaint?.() === true) return
        const click = {
          type: 'click' as const,
          button: 'left' as const,
          x: x - box.x,
          y: y - box.top,
          screenX: x,
          screenY: y,
          width: box.width,
          height: box.rows,
          shift: false,
          alt: false,
          ctrl: false,
        }
        if (!this.webWorkbenchActive()) {
          this.specialistPage.handleMouse?.(click)
          this.intents.requestRender()
          return
        }
        // SUX-06B/RF02: the child's own click admission decides whether this
        // gesture really selected a painted target. A gutter/blank/passive
        // Detail miss, a stale revision or a row-to-row mismatch has NO Root
        // focus or render side effect. A click that changed the LIVE owner
        // (the credential Models deeplink) is never overwritten here.
        const owner = this.specialistPage
        const seat = this.focus
        const accepted = owner?.handleMouse?.(click)
        if (accepted?.handled === true && this.specialistPage === owner && this.focus === seat) {
          if (seat === 'categories') {
            // WP2 ordering: the child's admission moved the list selection;
            // only now does the Root commit the child keyboard seat.
            this.focusWebWorkbench()
          } else {
            this.bumpRevision()
            this.intents.requestRender()
          }
        }
        return
      }
      if (!this.detailTenantActive() && !this.webWorkbenchActive()) return
    }
    if (this.categoryId === 'plugins') {
      const page = this.pluginPage
      const live = page === undefined ? undefined : this.syncPluginFrame()
      const painted = this.paintedContentBox
      const current = sameContentBox(live, painted)
      if (live !== undefined && !current) this.intents.requestRender()
      if (page !== undefined && live !== undefined && current && contentBoxContains(live, x, y)) {
        // A release inside the content consumes the gesture: any root press from
        // before it is stale and must never fire the category rail.
        this.pressedGesture = undefined
        const pressed = this.contentPressed
        this.contentPressed = undefined
        // The release must resolve against the SAME box the press was admitted
        // against: a chrome change (App notice) that moved the column refuses the
        // old gesture instead of running another row's action.
        if (pressed === undefined
          || pressed.columns !== this.intents.columns()
          || pressed.rows !== this.intents.rows()
          || pressed.revision !== this.revision
          || !sameContentBox(pressed.box, live)) return
        // The press is proven and the content owns the keyboard from now on;
        // the page runs its OWN painted action against the grant it really
        // painted. The new projection is installed by the NEXT paint, so a
        // preview click that moves the rail out of the way is never refused by
        // a viewport the page did not paint. Its painted action set was created
        // while only the preview was on screen, so a preview click can
        // select/focus but never dispatch a Detail-only mutation.
        this.focus = 'content'
        page.onCellClick(x - live.x, y - live.top)
        this.bumpRevision()
        this.intents.requestRender()
        return
      }
      // A release over the content of a frame whose LIVE box moved is consumed
      // and refused (the press was refused too, or the chrome moved in between).
      if (painted !== undefined && contentBoxContains(painted, x, y)) {
        this.contentPressed = undefined
        this.pressedGesture = undefined
        page?.cancelPointer()
        return
      }
      this.contentPressed = undefined
      page?.cancelPointer()
      const target = this.takeGesture(x, y)
      if (target !== undefined) this.activate(target)
      return
    }
    if (this.authPage !== undefined) {
      this.syncAuthPageBody()
      const box = this.paintedContentBox
      if (box !== undefined && x >= box.x && x < box.x + box.width && y >= box.top && y < box.top + box.rows) {
        // A release inside the content consumes the gesture: any root press from
        // before it is stale and must never fire the category rail.
        this.pressedGesture = undefined
        const pressed = this.contentPressed
        this.contentPressed = undefined
        if (pressed === undefined
          || pressed.columns !== this.intents.columns()
          || pressed.rows !== this.intents.rows()
          || pressed.revision !== this.revision) return
        // The press is proven: the content owns the keyboard from now on, and
        // the page runs its OWN action. The root's revision only moves after
        // the page has run, so the consumed press is not refused.
        this.focus = 'content'
        const result = this.authPage.onCellClick?.(x - box.x, y - box.top)
        if (result === 'exit') {
          this.returnToNavigation()
          return
        }
        if (result === 'open-account') {
          // The child already asked the root to switch (through the idempotent
          // `switchToAccountContent`); the root never builds a second page.
          if (this.categoryId === 'account' && this.authPageCategory === 'account') this.focus = 'content'
        }
        this.bumpRevision()
        this.intents.requestRender()
        return
      }
      // A wheel/click on the category rail keeps the root's identity path; the
      // pressed gesture below was recorded by the root's own onCellPress.
      this.contentPressed = undefined
      this.authPage.cancelPointer?.()
    }
    const target = this.takeGesture(x, y)
    if (target !== undefined) this.activate(target)
  }

  private activate(target: HitTarget): void {
    switch (target.kind) {
      case 'bar-escape': {
        // The ONE painted Esc affordance replays the CURRENT state's legitimate
        // return through the EXISTING keyboard priority ladder: an embedded
        // specialist page's own Esc, a direct page's return handling, or the
        // root's goBack/close (which still records the user exit and honours
        // every pending/dirty refusal). It is never a second visible-layer
        // `if (focus === ...)` navigation ladder.
        this.handleInput('\x1b')
        return
      }
      case 'bar-open': {
        // The painted OPEN hint is the pointer analogue of Enter/Right on the
        // rail: it replays the SAME keyboard ladder, so the rail's selection,
        // focus transfer and page mounting stay single-owner.
        this.handleInput('\r')
        return
      }
      case 'bar-span': {
        // A DELEGATED last-row intent: the child's own Action Bar painted this
        // span and owns the semantics; the root only owns the physical row.
        this.specialistPage?.activateBarSpan?.(target.id)
        return
      }
      case 'category': {
        if (!isCategoryId(target.id)) return
        // `isCategoryId` only proves the id is a category at all; the painted
        // target must still be a member of the directory this frame drew.
        this.selectCategory(target.id, 'categories')
        return
      }
      case 'row': {
        if (!isWorkspaceRowId(target.id)) return
        // The painted row IS the target: selecting it is the whole gesture.
        // Enter/Right, the painted Rows forward hint or the Detail's explicit
        // Manage/Open affordance are the ONLY ways into a row's page — a row
        // click never mounts one (SUX-08; the Computer Use row click included).
        this.selectRow(target.id, 'rows')
        return
      }
      case 'about-action': {
        // The painted About affordance IS the action, exactly like the
        // keyboard: a stale release never reaches here (the revision/geometry
        // gate above already refused it), and the copy verbs bind to THE
        // VIEW THIS PANEL PAINTED (fenced by the painted-view identity inside
        // the copy methods: a newer same-epoch publication is refused). An
        // ordinary fact row publishes no target, so a click on the value text
        // falls through to its pane and copies nothing.
        if (target.id === 'about:copy-all') this.copyAboutAll()
        else if (target.id === 'about:refresh') this.aboutRefresh()
        return
      }
      case 'change':
        // SUX-01: the painted `Change [Enter]` of the single-value row IS the
        // explicit writable entry into the SAME Detail tenant.
        if (this.singleAgentRow(this.selectedRow())) { this.enterDetail('change'); return }
        if (this.focus === 'detail') this.beginChoice()
        else this.enterDetail()
        return
      case 'details':
        // The scoped secondary disclosure: read-only/Advanced entry of the SAME
        // Detail tenant, never a second page and never the forward Enter route.
        if (this.focus === 'detail') {
          const row = this.selectedRow()
          if (row?.id === target.id) this.openSpecialist(row, this.singleAgentRow(row) ? 'details' : undefined, 'detail')
          return
        }
        this.enterDetail('details')
        return
      case 'bar-details': {
        // The painted `Details [?]` is the pointer analogue of the page-local
        // `?`; it replays the SAME scoped command, never the forward ladder.
        this.handleInput('?')
        return
      }
      case 'retry':
        this.takeColumnFocus('detail')
        this.retryCommit(target.id)
        return
      case 'manage': {
        this.takeColumnFocus('detail')
        const row = this.selectedRow()
        if (row?.id === target.id) this.openSpecialist(row, undefined, 'detail')
        return
      }
      case 'option': {
        if (this.daemonSetup !== undefined) {
          const choice = this.setupChoices().find(candidate => candidate.id === target.id)
          if (choice !== undefined) this.selectDaemonSetup(choice.id)
          return
        }
        const edit = this.selectedRow()?.edit
        const index = edit?.options.findIndex(option => option.value === target.id) ?? -1
        if (index < 0) return
        this.takeColumnFocus('detail')
        this.setChoice(index)
        return
      }
      case 'confirm':
        // The painted Confirm belonged to the candidate in its ID: a newer
        // candidate has already bumped the revision and refused this click, and
        // the id check is the second, independent proof.
        if (this.editPhase.kind === 'choosing' && this.editPhase.candidate !== target.id) return
        this.confirmChoice('button')
        return
      case 'cancel':
        this.leaveDetailTo('rows')
        return
      case 'daemon-setup':
        this.openDaemonSetup()
        return
      case 'onboarding':
        this.openOnboarding()
        return
      case 'bar-setup':
        if (target.id === 'open') this.openDaemonSetup()
        else if (target.id === 'onboarding') this.openOnboarding()
        else if (target.id === 'confirm') this.confirmDaemonSetup()
        else if (target.id === 'done') this.finishDaemonSetup()
        return
      case 'pane': {
        if (!isWorkspacePage(target.id)) return
        const page = target.id
        // The Plugins category has NO L1/L2 of its own: its Rows and Details
        // columns are the direct-page description only, so the pane fallback
        // must never fabricate a level the keyboard cannot return from. Other
        // categories keep their normal column focus.
        if (this.categoryId === 'plugins' && page !== 'categories') return
        // SUX-01: a parent-pane switch while the tenant is mounted is the same
        // guarded leave as the keyboard Tab/Left.
        if (this.detailTenantActive() && page !== 'detail') {
          this.guardTenantLeave({ categoryId: this.categoryId, rowId: this.rowId, focus: page },
            () => this.leaveDetailTo(page))
          return
        }
        if (page === 'detail' && this.focus !== 'detail') {
          // SUX-01/02: an ordinary Detail cell of a hosted numeric PREVIEW is a
          // PURE focus transfer. Only the explicit Change/Edit/Enter/Right/`?`
          // gestures mount the tenant (and with it the page's own editor), so a
          // passive click never starts the refresh or the raw Input.
          if (this.detailTenantRow(this.selectedRow())) { this.leaveDetailTo('detail'); return }
          this.enterDetail()
        } else this.takeColumnFocus(page)
        return
      }
    }
  }

  /** Commit a leave-L2 transition, its atomic selection change, and choice
   *  cancellation at one revision boundary. */
  private leaveDetailTo(page: SettingsWorkspaceFocus, update?: () => void): void {
    const cancelChoice = this.choiceField() !== undefined && page !== 'detail'
    if (this.focus === page && !cancelChoice && update === undefined) return
    if (cancelChoice) this.resetChoice()
    if (page !== 'detail' || update !== undefined) this.clearDaemonSetup()
    update?.()
    this.focus = page
    this.bumpRevision()
    this.intents.requestRender()
  }

  /** Make one column the keyboard owner (no-op when it already is). */
  private takeColumnFocus(page: SettingsWorkspaceFocus): void {
    this.leaveDetailTo(page)
  }

  private scrollRows(delta: number): void {
    const pane = this.paintedPanes.rows
    if (pane === undefined) return
    this.rowOffset = Math.min(Math.max(0, this.rowOffset + delta), pane.maxOffset)
    this.intents.requestRender()
  }

  /** The wheel over the candidate region scrolls only its painted extent. */
  private scrollChoice(delta: number): void {
    const region = this.paintedPanes.detail?.optionRegion
    if (region === undefined) return
    const next = Math.min(Math.max(0, this.choiceOffset + delta), region.maxOffset)
    if (next !== this.choiceOffset) {
      this.choiceOffset = next
      this.bumpRevision()
    }
    this.intents.requestRender()
  }

  private scrollCategories(delta: number): void {
    const pane = this.paintedPanes.categories
    if (pane === undefined) return
    this.categoryOffset = Math.min(Math.max(0, this.categoryOffset + delta), pane.maxOffset)
    this.intents.requestRender()
  }

  private paneAt(x: number, y: number): SettingsWorkspacePage | undefined {
    const panes = this.paintedPanes
    const hit = (pane: PaneBox | undefined): boolean =>
      pane !== undefined && y >= pane.contentTop && y < pane.contentTop + pane.contentRows && x >= pane.x && x < pane.x + pane.width
    if (hit(panes.detail)) return 'detail'
    if (hit(panes.rows)) return 'rows'
    if (hit(panes.categories)) return 'categories'
    return undefined
  }

  private detailRegionAt(x: number, y: number): 'facts' | 'options' | undefined {
    const pane = this.paintedPanes.detail
    if (pane === undefined || x < pane.x || x >= pane.x + pane.width) return undefined
    const inRegion = (region: PaintedRegion | undefined): boolean =>
      region !== undefined && y >= region.top && y < region.top + region.rows
    if (inRegion(pane.factRegion)) return 'facts'
    if (inRegion(pane.optionRegion)) return 'options'
    return undefined
  }

  private targetAt(x: number, y: number): HitTarget | undefined {
    return this.paintedTargets.find(target => target.row === y && x >= target.startCol && x < target.endCol)
  }

  /** The ONE physical last-row Esc affordance at a cell, or undefined. */
  private barEscapeTargetAt(x: number, y: number): HitTarget | undefined {
    return this.paintedTargets.find(target =>
      target.kind === 'bar-escape' && target.row === y && x >= target.startCol && x < target.endCol)
  }

  /** The last-row target at a cell — the Root-owned Esc affordance OR a child's
   *  DELEGATED Action-Bar span (both live on the Root's physical row). */
  private barTargetAt(x: number, y: number): HitTarget | undefined {
    return this.paintedTargets.find(target =>
      isActionBarTargetKind(target.kind)
      && target.row === y && x >= target.startCol && x < target.endCol)
  }

  /** Record the ONE press-time target with the complete owning identity the
   *  release must still match (revision, focus, category, terminal geometry and
   *  the hosted child's own currentness). */
  private recordGesture(target: HitTarget): void {
    this.pressedGesture = {
      target,
      revision: this.revision,
      focus: this.focus,
      categoryId: this.categoryId,
      columns: this.intents.columns(),
      rows: this.intents.rows(),
      childIdentity: this.childGestureIdentity(),
    }
  }

  /** Resolve the recorded gesture against the CURRENT painted hit map: the same
   *  target AND the same owning state/geometry must still hold. A refresh, a
   *  selection change, a page switch, a category change or a resize — including
   *  one whose repaint has not run yet — refuses the click. */
  private takeGesture(x: number, y: number): HitTarget | undefined {
    const pressed = this.pressedGesture
    this.pressedGesture = undefined
    const target = this.targetAt(x, y)
    if (pressed === undefined || target === undefined) return undefined
    if (this.revision !== pressed.revision
      || this.focus !== pressed.focus
      || this.categoryId !== pressed.categoryId
      || this.intents.columns() !== pressed.columns
      || this.intents.rows() !== pressed.rows
      || this.childGestureIdentity() !== pressed.childIdentity
      || target.kind !== pressed.target.kind
      || target.id !== pressed.target.id
      || target.row !== pressed.target.row
      || target.startCol !== pressed.target.startCol
      || target.endCol !== pressed.target.endCol) return undefined
    return target
  }

  /** Translate one panel-global mouse event into the page-local coordinates its
   * last-painted hit map uses. */
  private translateMouseEvent(event: TuiMouseEvent): TuiMouseEvent {
    const box = this.paintedContentBox
    if (box === undefined) return event
    return {
      ...event,
      x: event.x - box.x,
      y: event.y - box.top,
      screenX: event.screenX - box.x,
      screenY: event.screenY - box.top,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.settleInitialSpecialist({ ok: false, reason: 'the Settings workspace closed before the page opened' })
    // The C3 About subscription dies with the panel: a publication that
    // arrives after the teardown can never repaint a newer surface.
    this.aboutUnsubscribe?.()
    this.aboutUnsubscribe = undefined
    this.closeAuthPage()
    // C2-R3: the embedded specialist page dies with the workspace; a write it
    // already dispatched settles in its own owner and can never revive it.
    this.specialistPage?.dispose()
    this.specialistPage = undefined
    this.specialistRow = undefined
    this.paintedSpecialistBox = undefined
    this.paintedWorkbenchFullWidth = undefined
    this.tenantBarLine = undefined
    this.specialistPressed = undefined
    // An external Settings teardown releases the hosted Plugin page's owner
    // exactly once; a focus yield never reaches this path.
    this.closePluginPage()
    // The edit phase dies with the panel: a settlement that arrives after the
    // teardown finds no live request and can never repaint a newer surface.
    this.editPhase = { kind: 'browsing' }
    this.editRequestId += 1
    // The follow-up and its install task settlement die with the panel: a
    // late result can never repaint a newer surface, and the already-dispatched
    // install keeps its own process owner.
    this.clearDaemonSetup()
    this.pressedGesture = undefined
    this.paintedTargets = []
    this.paintedPanes = {}
  }
}

/** Compose a themed left region and a themed right region on one row. */
function composeEdge(left: string, right: string, width: number): string {
  if (width <= 0) return ''
  const rightWidth = visibleWidth(right)
  if (rightWidth === 0) return fit(left, width)
  if (rightWidth + 2 > width) return fit(left, width)
  const room = width - rightWidth - 1
  const lead = truncateToWidth(left, room, '…', false)
  const gap = width - visibleWidth(lead) - rightWidth
  return lead + ' '.repeat(Math.max(1, gap)) + right
}
