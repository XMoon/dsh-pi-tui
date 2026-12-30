/**
 * The TUI command layer's stable facade and SINGLE registration/catalog
 * coordinator. The built-in slash command definitions live in
 * `src/tui/commands/**` (settings, sessions, models, skills, tasks, artifacts,
 * status, auth, utility); this module owns what must stay singular:
 *
 * - the shared command-layer types (`TuiCommandRunner`, `TuiCommandSpec`,
 *   `RegisterOne`/`RegisterTuiCommand`, `SubmitDelivery`, …) and their stable
 *   re-exports (moved definitions are re-exported here so callers and tests keep
 *   importing `src/commands.ts`);
 * - the Client-owned registration seam, the Host-catalog/claims/collision state
 *   machine and completion synthesis;
 * - the dynamic human-skill wrappers (`replaceSkillCommands`, `loadSkill`, the
 *   skill disposers, snapshot install and transition revalidation) — the
 *   static `/skill` and `/reload` definitions live in
 *   `src/tui/commands/skills.ts`;
 * - the draft-disposition side channel and the submit-resolved delivery
 *   binding shared by the skill paths.
 *
 * `registerTuiCommands()` calls every domain registrar at its frozen position
 * in the built-in registration sequence; the domain modules never register
 * themselves at module load.
 *
 * Every command reads the live runner state through the {@link TuiCommandRunner}
 * interface, whose accessors re-read the current agent/settings on every access
 * (sessions can swap the live agent).
 * @module @xmoon76/dsh-pi-tui/commands
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult, CommandDefinition } from '@deepseek-ai/dsh-commands'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands'
import { TransitionInProgressError } from './app/session/operation-barrier.ts'
import { SessionArchivedAdmissionError, sessionArchivedAdmissionNotice } from './app/session/archive-admission.ts'
import { SessionScopeSupersededError, type LiveSessionScope, type SessionScope } from './app/session/scope.ts'
import type { WorkspaceNextIntentOwner } from './app/session/workspace-next-intent.ts'
import type { SessionSwitchOutcome } from './app/session/runtime.ts'
import type { ClientReloadProcessRefusal, ProfileDaemonAdminPort } from './app/application-runtime.ts'
import type { ClientReloadRefusal } from './app/remote-process/client-reload-safety.ts'
import type { SessionBrowserAnswerEligibility } from './app/command/session-browser-presentation.ts'
import type { SelectionRef } from './app/command/model-selection.ts'
import type { Component } from '@xmoon76/pi-tui'
import type { EmbeddedPluginPage } from './tui/plugin-manager/workspace.ts'
import type { ComposerSubmitGesture } from './tui-app.ts'
import { mergeDraft } from './app/submission/steer.ts'
import type { DisplayPreset, DisplayPresetApplyResult } from './domain/display/preset.ts'
import type { DeliveredFilesSnapshot } from './domain/deliverables/catalog.ts'
import type { ProgressUpdatesState, ResponseStyleState } from './domain/communication/policy.ts'
import type { GitAttributionState } from './domain/communication/git-attribution.ts'
import type { FooterCustomItemSettings } from './domain/footer/custom-items.ts'
import type { TuiApp } from './tui-app.ts'
import type { Diag } from './runtime/process/diagnostics.ts'
import { cancellationError, runDetached } from './runtime/process/tasks.ts'
import { safeErrorMessage } from './runtime/process/errors.ts'
import { consumeDraftAttachments, pinDraftAttachments } from './client/media/draft-attachments.ts'
import { suggestPathArgument } from './tui/file-completion/path-argument.ts'
import { FILE_ARGUMENT_COMMANDS } from './domain/file-completion/path-argument-commands.ts'
import type { OperationOwnership } from './runtime/write-outcome.ts'
import type { SessionStatsFacts } from './domain/status/stats.ts'
import type { SessionReader } from './runtime/session-reader-port.ts'
import type { SessionMarkdownPort } from './runtime/session-markdown-port.ts'
import type { SessionWriter } from './runtime/session-writer-port.ts'
import type { SessionWorkspaceFactsPort } from './runtime/session-workspace-facts-port.ts'
import type { HostDirectoryBrowsePort } from './runtime/host-directory-browse-port.ts'
import type { McpServerPort } from './runtime/mcp-server-port.ts'
import type { CuaAccessPort } from './runtime/cua-access-port.ts'
import type { PluginManagerPort } from './runtime/plugin-manager-port.ts'
import type { InteractionPort } from './runtime/interaction-port.ts'
import type {
  CreateSessionRequest,
  OpenSessionRequest,
  ResolvedWorkspaceSelection,
  SessionHandle,
  WorkspaceSelectionIntent,
} from './runtime/session-lifecycle-port.ts'
import type { Catalog } from './runtime/catalog-port.ts'
import type { ConfigPort } from './runtime/config-port.ts'
import type { CompanionPaneSettingsPort } from './app/companion/panel-registry.ts'
import type { HostFilePort, HostFileScope } from './runtime/host-file-port.ts'
import type { WebAccessPort } from './runtime/web-access-port.ts'
import type { RemoteAccessPort } from './runtime/remote-access-port.ts'
import type { AcpAccessPort } from './runtime/acp-access-port.ts'
import type { HostShellCompletionPort } from './runtime/host-shell-completion-port.ts'
import type { CatalogRefreshOutcome, CatalogRefreshSource } from './app/command/catalog-refresh.ts'
import type { ClientCommandRegistry } from './app/command/client-command-registry.ts'
import {
  tspSelectedTuiBuiltinAvailability,
  type TspBuiltinPickers,
} from './app/command/tsp-capability.ts'
import type {
  TspCommandCompletionExtensionSuggest,
  TspCommandCompletionInstallation,
  TspInlineAttachmentStager,
} from './app/surface/runtime.ts'
import type { SubmissionComposerPort } from './app/submission/composer-port.ts'
import { commandSummaryOf, type SurfaceCatalogSnapshot, type SurfaceCommandSummary } from './domain/catalog/surface.ts'
import type { HumanSkillCatalog, HumanSkillSummary } from './domain/catalog/skill.ts'
import { registerExitCommand, registerReloadClientCommand } from './tui/commands/utility.ts'
import { registerPluginsCommand, registerTasksCommand } from './tui/commands/tasks.ts'
import { registerScheduleCommand } from './tui/commands/schedule.ts'
import { registerQueueCommand } from './tui/commands/queue.ts'
import { registerWorktreeCommand } from './tui/commands/worktree.ts'
import { registerAutoResumeCommand } from './tui/commands/auto-resume.ts'
import { registerTerminalsCommand } from './tui/commands/terminals.ts'
import type { SessionAutoResumePort } from './runtime/session-auto-resume-port.ts'
import type { TerminalPort } from './runtime/terminal-port.ts'
import { createModelCommands } from './tui/commands/models.ts'
import { createSideCommands } from './tui/commands/side.ts'
import type { ModelPresentation } from './app/command/model-presentation.ts'
import type { WebAccessPresentation } from './app/command/web-access-presentation.ts'
import type { AcpAccessPresentation } from './app/command/acp-access-presentation.ts'
import type { PresetPresentation } from './app/command/preset-presentation.ts'
import type { SessionBrowserPresentation } from './app/command/session-browser-presentation.ts'
import type { SessionBrowserWorktreeCleanupPort } from './app/command/session-browser-read.ts'
import { registerReloadCommand, registerSkillCommand, type SkillsCommandDeps } from './tui/commands/skills.ts'
import { createArtifactsCommands } from './tui/commands/artifacts.ts'
import { registerActionCardsCommand } from './tui/commands/action-cards.ts'
import { createAuthCommands } from './tui/commands/auth.ts'
import { createSettingsCommands } from './tui/commands/settings.ts'
import { createWebAccessCommands } from './tui/commands/web-access.ts'
import { createAcpAccessCommands } from './tui/commands/acp-access.ts'
import { createSessionCommands } from './tui/commands/sessions.ts'


/**
 * The `/sessions` category tabs (the 2026-08-22 plan, item 3): the session
 * picker is a HUMAN surface, so subagent children never appear in either
 * scope — /tasks and the subagent viewer own that surface now (kimi's
 * directory-scope direction). `current` scopes to the live session's
 * workspace (the sessionCwd the whole surface follows); `all` lists every
 * main session, grouped by its workspace. Exported so the scope contract
 * is unit-testable without a runner.
 *
 * The `items` factories read the SHARED `rows` array at activation time
 * (not a snapshot taken here): the picker opens input-first on a loading
 * placeholder and `list()` lands AFTER the categories were built — the
 * late rows appear through the same factories on the next refresh. When
 * `rows` is still empty and a `placeholder` is supplied, both categories
 * render it (the loading row); once rows land the placeholder disappears
 * naturally.
 * @param rows - the picker rows, newest first (the FULL row set — a main
 *   session beyond any read-window is still listed here, so the projection
 *   loader must cover every row this function can show). The array is read
 *   lazily and may be filled after the picker opens.
 * @param currentCwd - the live session's workspace.
 * @param header - the picker header prefix (`sessions` / `resume`).
 * @param itemFor - the row → picker item mapper (titles + current marker).
 * @param placeholder - the loading row shown while `rows` is still empty.
 */



/** The TUI settings document surface (theme/footer/footerLayout/
 * fullscreen/busyEnter/localShellSandbox/homeEndKeys/displayPreset/focusMode). The old
 * `history` field moved to $DSH_HOME/user-history/*.jsonl and is
 * deliberately NOT part of the document anymore. The type now lives on
 * the config port (M1.9); the re-export keeps the public commands-surface
 * name stable for tests. The user keybinding overrides (`keybindings`,
 * an unknown-key pass-through in the config port's document schema — see
 * index.ts) ride along. */
export type { TuiSettingsLike, TuiSettingsDoc } from './runtime/config-port.ts'
import type { TuiSettingsLike } from './runtime/config-port.ts'


/** The single registration seam handed to the command-domain modules
 * (`src/tui/commands/*.ts`): the coordinator owns provenance, catalog state and
 * disposal; a domain registrar only supplies definitions. */
export type RegisterOne = (definition: CommandDefinition) => void

/** One TUI command definition plus its aliases: an alias is another NAME of
 * the same logical command, registered through the same seam. */
export interface TuiCommandSpec {
  name: string
  description: string
  aliases?: readonly string[]
  input?: { hint: string }
  handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
  aliasHandlers?: Record<string, (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>>
  aliasDescriptions?: Record<string, string>
}

/** Register one {@link TuiCommandSpec} plus its aliases (coordinator primitive). */
export type RegisterTuiCommand = (spec: TuiCommandSpec) => void

/** Fire-and-forget through the coordinator's diagnostics ownership (see the
 * local `detach`): cancellations debug-only, recoverable failures notify, the
 * rest warn. Domain command modules receive this instead of re-deriving it. */
export type DetachTask = (
  label: string,
  task: () => unknown | Promise<unknown>,
  options?: { notify?: boolean },
) => void
/** The coordinator's skill-execution boundary, handed to the skill command domain
 * (the dynamic wrapper state machine stays here). */
export type LoadSkill = (
  scope: LiveSessionScope,
  name: string,
  args: string,
  signal: AbortSignal,
  delivery: SubmitDelivery | undefined,
  commandId?: string,
) => Promise<{ kind: 'success'; text: string } | { kind: 'error'; text: string }>


/** The /new session-id constructor: the ONE place the dsh-session `SessionId`
 * value import lives (domain modules consume the typed result, never the package). */
export type NewSessionId = () => SessionId

/** The shipped-preset display copy (moved to `src/tui/pickers/preset-display.ts`,
 * re-exported here to keep the stable command-surface import path). */
export { isBuiltInPresetRow, presetDisplayText } from './tui/pickers/preset-display.ts'

/**
 * The effective mode ONE submission resolved at the submit boundary: whether
 * an agent-facing delivery steers into the running turn or queues behind it
 * (web `ComposerSubmissionPolicy` parity — an idle agent queues, plain Enter
 * takes the preference, and the accelerated chord takes its OPPOSITE).
 *
 * It is a property of the GESTURE, not of the persisted settings: a one-shot
 * gesture exists only inside the dispatch that resolved it, so every
 * downstream consumer (the TUI skill delivery) accepts this value instead of
 * re-deriving the mode from `busyEnter`.
 */
export type SubmitDelivery = 'steer' | 'queue'

/**
 * Resolve one submission's delivery mode — the DSH WEB
 * `ComposerSubmissionPolicy.resolve()` contract (baseline established in DSH
 * `0.1.6-alpha.1`, shared by every UI client):
 *
 * ```text
 * !running              -> queue
 * gesture === 'enter'   -> the preferred mode (busyEnter)
 * accelerated           -> the OPPOSITE of the preferred mode
 * ```
 *
 * The accelerated chord is therefore "the other behavior", never a fixed
 * queue: with the default preference ('queue') it steers. A non-steering
 * transport always queues (the TUI's Direct surface always steers).
 * @param running - whether the live agent reports running.
 * @param gesture - the composer gesture that raised the submission.
 * @param busyEnter - the persisted preference (''/undefined = queue).
 */
export function resolveComposerDelivery(
  running: boolean,
  gesture: ComposerSubmitGesture,
  busyEnter: string | undefined,
): SubmitDelivery {
  if (!running) return 'queue'
  const preferred: SubmitDelivery = busyEnter === 'steer' ? 'steer' : 'queue'
  if (gesture === 'enter') return preferred
  return preferred === 'queue' ? 'steer' : 'queue'
}

/** A skill write reached the command boundary without a known settlement. */
class IndeterminateSkillWriteError extends Error {
  constructor() {
    super('skill write result is indeterminate — do not retry automatically')
    this.name = 'IndeterminateSkillWriteError'
  }
}

/** Recognize the internal skill uncertainty marker after commands.execute(). */
export function isIndeterminateSkillWrite(error: unknown): boolean {
  return error instanceof IndeterminateSkillWriteError
}

/** TUI-local disposition for a command submission's cleared draft. This is
 * correlated by the DSH command execution id outside the normalized result. */
type CommandDraftDisposition = 'restored' | 'suppressed'

/** The permission-preset port's own settlement vocabulary. */
export type PermissionPresetOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'unavailable'; readonly cause: 'commands' | 'permission' }
  /** §6.3: dispatched but unobservable (e.g. a post-dispatch transport
   *  cancellation) — never masked as unavailable, never retried. */
  | { readonly kind: 'indeterminate'; readonly reason: string }

/**
 * One permission-preset attempt. The LOCAL ownership axis stays INDEPENDENT from
 * the port settlement (`src/runtime/write-outcome.ts`): `refused` proves nothing
 * ran, while a `superseded` result still carries what the port settled — a
 * dispatched operation may already have applied to the previous owner.
 */
export type PermissionPresetResult =
  /** Nothing was dispatched. `reason` keeps the REAL pre-dispatch refusal:
   *  `stale` is a moved scope; `archived`/`archive-unknown` are the Client's
   *  archive admission (a proven archive is never reported as unknown and
   *  vice versa). */
  | { readonly ownership: 'refused'; readonly reason: 'stale' | 'archived' | 'archive-unknown' }
  | { readonly ownership: OperationOwnership; readonly outcome: PermissionPresetOutcome }

/**
 * M4 PR4: the complete refusal vocabulary of ONE manual Client reload request:
 * the Client-local safety reasons (read from the live owners in the same
 * synchronous stack) plus the process preflight's own reasons.
 */
export type ClientReloadRefusalReason = ClientReloadRefusal | ClientReloadProcessRefusal

/**
 * M4 PR4: the synchronous result of ONE manual Client reload request, as the
 * `/reload-client` handler receives it.
 */
export type ClientReloadCommandResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly reason: ClientReloadRefusalReason }

/** Everything the TUI-owned commands read from the runner. */
export interface TuiCommandRunner {  ctx: Context
  /** PR3-A: undefined while a non-PiTui renderer owns the terminal; the
   * boot-mandatory completions install skips, executions are input-gated. */
  app: TuiApp | undefined
  /** The native Session Browser presenter, when the mounted renderer supports it. */
  readonly sessionBrowserPresentation?: SessionBrowserPresentation
  /** The Client-root read-only Session Browser status view, when the composition
   *  installed one. Never a second Session owner or a Host fact store. */
  readonly sessionBrowserStatus?: import('./runtime/session-browser-status.ts').SessionBrowserStatusView
  /** PiTUI only: archived worktree cleanup observation for the selected Session. */
  readonly worktreeCleanup?: SessionBrowserWorktreeCleanupPort
  /** The Client-root archive/membership observation (SB-3). The Browser borrows
   *  its snapshot; the writer/answer admission reads it as the ONE local
   *  archive fact. Never a second registry or a Host write. */
  readonly workspaceArchive?: import('./app/session/workspace-archive-observation.ts').WorkspaceArchiveObservation
  /** The CURRENTLY viewed subagent child, read live for `/model` target
   *  resolution. Absent on compositions without a subagent viewer. */
  readonly viewedSubagent?: () => {
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly mode: 'continuable' | 'one-shot' | 'unknown'
    readonly access: import('./domain/task/browser.ts').ViewerAccess
    readonly viewerGeneration: number
  } | undefined
  /** The active fullscreen side conversation target, read live for Side-scoped
   *  commands and writer fences. */
  readonly activeSide?: () => {
    readonly sideSessionId: string
    readonly parentSessionId: string
    readonly viewerGeneration: number
  } | undefined
  /** Side-scoped writer admission (validates the exact mounted generation). */
  withSideWriter?<T>(
    side: { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number },
    task: () => Promise<T> | T,
  ): Promise<T | undefined>
  /** Nth-latest completed side assistant reply (default 1; already folded in memory). */
  lastSideAssistantText?: (
    side: { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number },
    offset?: number,
  ) => string | undefined
  /** Side conversation command/event entrypoints. */
  readonly sidechatControl?: {
    openNewSide(): Promise<CommandResult>
    openNewSideWithPrompt(prompt: string): Promise<CommandResult>
    exitSideToMain(options?: { readonly restoreMainDraft?: boolean }): CommandResult
    quoteSideToMain(): Promise<CommandResult>
    toggleSide(): Promise<CommandResult>
    openSideList(): CommandResult
  }
  /** Whether the optional sidechat plugin is mounted for this profile. */
  readonly sidechatAvailable?: () => boolean
  /** `/terminals` and its `/term` alias entry into the Session Hub. */
  readonly openTerminalsHub?: () => CommandResult
  /** The ONE user-selected child model write (`subagents.selectModelByUser`). */
  selectSubagentModel?(
    request: import('./runtime/subagent-port.ts').SubagentSelectModelRequest,
    signal?: AbortSignal,
  ): Promise<import('./runtime/write-outcome.ts').OperationResult<import('./runtime/catalog-port.ts').ModelSelectionDto>>
  /** The Client-local Session Browser view preference (archive filter). */
  readonly sessionBrowserView?: import('./app/command/session-browser-view-owner.ts').SessionBrowserViewOwner
  /** The ONE archive/unarchive action owner (SB-3). It captures the painted
   *  target, applies the current-Session content pre-check and dispatches the
   *  ONE official mutation; absent = this composition cannot mutate. */
  readonly sessionArchiveAction?: import('./app/command/session-archive-action.ts').SessionArchiveActionOwner
  /** The runner's diagnostics channel (stderr + $DSH_HOME/logs). */
  diag: Diag
  /** The current session id. SYNC display/diagnostics ONLY — never an operation
   *  admission and never a fence (use a captured {@link SessionScope} there). */
  readonly currentSessionId: string | undefined
  /** ONE synchronous capture of `{ owner subject, generation, sessionId }` for
   *  sessionless-ALLOWED paths (a sessionless capture is meaningful: it fails
   *  once any Session appears, including mid-commit). */
  captureSessionScope(): SessionScope
  /** The same atomic capture for a session-backed path, or `undefined` while
   *  sessionless. Never creates a Session. */
  captureLiveSessionScope(): LiveSessionScope | undefined
  /** True only for the same exact owner AND generation — or, for a sessionless
   *  capture, the same sessionless generation. */
  isSessionScopeCurrent(scope: SessionScope): boolean
  /** Ensure the lazy first session exists, then capture an atomic LIVE scope.
   *  Throws when the surface is still sessionless (creation failed). */
  requireLiveSessionScope(): Promise<LiveSessionScope>
  /** Create the first session lazily when none exists (deferred start). */
  ensureSession(): Promise<void>
  /** Remote-only (RBS-2): trigger or join the ONE first-owner workspace activation. */
  activateFirstSession?(trigger: import('./app/session/runtime.ts').FirstSessionActivationTrigger): import('./app/session/runtime.ts').FirstSessionActivationAttempt
  /** Remote-only (RBS-2): TRUE while that ONE first-owner activation is in
   *  flight, including the published-but-not-ready window. It is the exact
   *  synchronous pending fact the shared `/model` admission consumes; Direct
   *  composes none (never fabricate an activation). */
  isFirstActivationPending?(): boolean
  /** Remote-only (RBS-2): synchronously revoke takeover authority of an in-flight
   *  first-owner activation before explicit navigation (`/new`, selected Resume). */
  supersedeFirstActivation?(reason: 'navigation' | 'workspace-changed'): void
  /** Await the sessionless mount's in-flight Host Workspace preflight so a
   *  user create captures its committed intent instead of racing it. */
  awaitWorkspacePreflight?(): Promise<void>
  /** Whether the Client-local AUTO launch-cwd evidence is current RIGHT NOW
   *  (absent on Direct/launch surfaces, whose proposal needs no Client proof). */
  validateAutoWorkspace?(): Promise<boolean>
  /**
   * TUI-facing live selection facade (footer + /model). It follows the
   * current Agent and is never installed into an Agent context.
   */
  readonly selected: SelectionRef<ModelSelection>
  /** Record (or clear) the in-flight Session model selection the footer
   *  reports as `selecting` while the semantic write settles. A newer
   *  surface generation makes a stale record invisible; the display always
   *  follows the authoritative Session selection, never this request. */
  /** Set (or clear) the footer's in-flight model marker. `token` is the
   *  owning `/model` operation: a clear from an older operation is ignored so
   *  it can never wipe a newer operation's marker (v2 §0.2.5). `status`
   *  distinguishes `selecting…` from an explicit `unresolved` state. */
  setModelSelectionPending(selection: ModelSelection | undefined, token?: number, status?: 'pending' | 'unresolved'): void
  /** The TUI settings document, when the settings service is present. */
  readonly tuiSettings: TuiSettingsLike | undefined
  /** The companion pane catalog/probe seam used by the settings page. */
  readonly companionPaneSettings?: CompanionPaneSettingsPort
  /** The Client-local next-create intent and its generation-fenced display projection. */
  readonly workspaceNextIntent?: WorkspaceNextIntentOwner
  /** The session lifecycle port (D2.1): /new and /fork create/open sessions
   * through semantic requests (the Direct adapter resolves the preset
   * composition internally). */
  readonly agents: {
    /** Resolve ONE Host Workspace before a create (WS-2): pre-selection only,
     *  so a bad directory / unknown Workspace / offline Host refuses BEFORE any
     *  owner stop, draft flush or Session dispatch. */
    resolveWorkspace(
      intent: WorkspaceSelectionIntent,
      signal?: AbortSignal,
      capture?: import('./runtime/session-lifecycle-port.ts').WorkspaceNewConversationCapture,
    ): Promise<ResolvedWorkspaceSelection>
    captureWorkspaceNewConversation?(): import('./runtime/session-lifecycle-port.ts').WorkspaceNewConversationCapture | undefined
    create(options: CreateSessionRequest): Promise<SessionHandle>
    open(options: OpenSessionRequest): Promise<SessionHandle>
  }
  /** M2/PR C: apply the persisted footer mode and layout to the app (shared
   * by /settings, /reload and startup; fail-soft on invalid configs). The
   * optional definitions are a validated /footer-save result, not the merged
   * settings value; ordinary calls resolve definitions from the USER layer
   * through the config port. */
  applyFooterSettings(
    doc: { footer: string; footerLayout?: unknown; footerCustomItems?: unknown } | undefined,
    savedCustomItems?: readonly FooterCustomItemSettings[],
  ): void
  /** The session READ port (migration M1.3): /sessions, /resume, /search,
   * the title batches, the context measurement and the export read go
   * through the port, never ctx directly. */
  readonly sessionReader: SessionReader
  /** The optional Host Schedule port used by the Session list's idle-row
   *  schedule mark. Absent keeps the mark empty without a fallback store. */
  readonly schedule?: import('./runtime/schedule-port.ts').SchedulePort
  /**
   * The official committed-Session Markdown READ port (Session Workspace PR2).
   * The PiTUI Session Workspace Reader is its second read-only consumer; the
   * `/transcript` artifact save remains the first. It never writes output,
   * retains a Session or acquires a writer.
   */
  readonly sessionMarkdown: SessionMarkdownPort
  /** The official Host Workspace facts READ port (M5-U-A), internal to the
   *  command runner. The PiTUI Session Workspace is its only consumer: it
   *  follows Workspace membership per open and never writes a Workspace,
   *  never persists a registry and never guesses membership from a cwd. */
  readonly sessionWorkspaceFacts: SessionWorkspaceFactsPort
  /**
   * The official Host directory-browse READ port (Session Workspace PR3). The
   * PiTUI inline Add editor is its only consumer: it lists the Host home and
   * one Host level per typed prefix so the user can complete an absolute Host
   * path. A listing is disposable editor projection, never a Workspace
   * registration and never a Client-filesystem read.
   */
  readonly hostDirectoryBrowse: HostDirectoryBrowsePort
  /**
   * M6-1 F8: the exact-Session policy port — the independent
   * approval/sandbox facts of one live Session and the single official
   * approval-policy write. The Settings approval row (through the
   * {@link TuiCommandRunner.policy} observation owner) and the scope-bound
   * `setSessionApprovalPolicy` are its consumers; it is never a preset
   * table and never a sandbox enforcement claim.
   */
  readonly sessionPolicy: import('./runtime/session-policy-port.ts').SessionPolicyPort
  /**
   * The optional official Host Session auto-resume port: the current
   * Connection generation's whole-view watch snapshot or unavailable. The
   * `/auto-resume` command and its PiTui overlay are its only consumers.
   */
  readonly sessionAutoResume: SessionAutoResumePort
  /**
   * The shared Host terminal controller port: the `/terminals` command and
   * its PiTui overlay manage Session-owned terminals through it.
   */
  readonly terminal: TerminalPort
  /**
   * FR1: the exact-Root Agent Team mode port — the official saved selection,
   * the recorded model-request history and the single official Team mode
   * write. The `/model` picker is its only consumer; it never mirrors an
   * enabled value and never appends a Session event itself. Absent means the
   * mounted composition serves no Team seam (the picker then reports the
   * truthful unavailable row instead of inventing one).
   */
  readonly teamMode?: import('./runtime/team-mode-port.ts').TeamModePort
  /**
   * Split-Client only (G567's Client-root read view, consumed by M5-U-D): the
   * official forwarded Question/Approval invocations THIS Client still holds
   * for an answer. It carries identity only — never a question payload, option,
   * answer or Host pending record — and it is the ONLY positive answerability
   * gate the Session Workspace may use for `Needs attention`. Absent on Direct
   * and on a TSP/native composition: absence means "no official answer
   * composition here", so no row may be classified answerable.
   */
  readonly forwardedAnswerEligibility?: () => readonly SessionBrowserAnswerEligibility[]
  /** Observe eligibility add/remove. A UI invalidation notification, never a
   *  Host event subscription and never an answer. */
  readonly subscribeForwardedAnswerEligibility?: (listener: () => void) => () => void
  /** The session WRITE port (D2.1): ordinary prompts, occurrence-level queue
   * steering/removal, cancel and title ops go through the port. Multi-message
   * gestures use runner-level FIFO orchestration; no batch verb crosses it. */
  readonly sessionWriter: SessionWriter
  /** The interaction port (migration M1.6): approval/question authority. */
  readonly interaction: InteractionPort
  /** The catalog port (migration M1.8): models/providers, presets and
   * skills — commands read Host catalogs through semantic DTOs, never
   * `ctx.llm` / `ctx.agentPresets` / `ctx.tools` service objects. */
  readonly catalog: Catalog
  /** The config port (migration M1.9): settings, provider profiles,
   * credentials, authorization, permissions and the preset default —
   * commands never touch the raw settings/credentials/authorization
   * services. */
  readonly config: ConfigPort
  /** The Host-file port (migration M1.10): `@`-mention discovery and
   * send-time canonicalization against the HOST filesystem — never the
   * client's fs assumption. */
  readonly hostFile: HostFilePort
  /** The Split-Client Web frontend control port (M5-W PR-C): `/web` reads and
   * mutates the Host's official Web frontend through this ONE semantic surface
   * and never reaches a Host service, Connection or Gateway directly. */
  readonly webAccess: WebAccessPort
  /** The optional remote-access network status/login-link port (PR-1A). */
  readonly remoteAccess?: RemoteAccessPort
  /** The Split-Client local ACP listener control port (PO-1B / PR-B): the ONE
   *  `Settings → Host → ACP access` page (and the TSP native `/acp` picker)
   *  reads/mutates the Host's private `piTuiAcpAccess` service through this ONE
   *  semantic surface and never reaches a Host service, Connection or Gateway
   *  directly. */
  readonly acpAccess: AcpAccessPort
  /** The ONE official Host MCP manager's management port (FR3): the Settings
   *  `Tools → MCP servers` page reads/probes/restarts through it and never a
   *  Host service, Connection or Gateway directly. Absent in a composition with
   *  no Host MCP manager (e.g. a native renderer surface), where the row is
   *  omitted rather than shown as an inert control. */
  readonly mcpServers: McpServerPort
  /** The official CUA provider access port (PR-5/MAC-09 v2): the Settings
   *  Tools · Computer Use page reads/mutates permissions and application
   *  decisions through this ONE semantic surface. No TCC access and no second
   *  permission store. */
  readonly cuaAccess?: CuaAccessPort
  /** The official Plugin Manager roster (PR-5 bundle selection/availability);
   *  the Computer Use page reuses it and never infers provider readiness from
   *  the card's presence. */
  readonly pluginManager?: PluginManagerPort
  /** Host-owned/direct/remote shell completion capability, never a Client PATH guess. */
  readonly hostShellCompletion: HostShellCompletionPort
  /** The Client-owned command registry (M3-4 PR4 §D2): every TUI built-in
   *  and dynamic skill-wrapper definition registers here — the sole TUI
   *  command execution surface; the Host service never receives a TUI
   *  callback. */
  readonly clientCommands: ClientCommandRegistry
  /** The ONE exit orchestration (latch → surface cleanup → resume hint →
   * appExit; the Direct owned-session retirement runs inside the appExit
   * disposal) — shared by Ctrl+C/Ctrl+D, /exit and /quit. Command handlers
   * must NEVER stop the app, flush or exit themselves. */
  requestExit(): void
  /**
   * M4 PR4: the split Client's ONE manual `/reload-client` entry. The
   * composition root supplies the implementation, which performs the
   * Client-local safety decision and (when safe) the process-owned reexec
   * request in ONE synchronous stack. Absent outside a real split-Client
   * surface mount: Direct answers the fixed "unavailable" refusal.
   */
  readonly requestClientReload?: () => ClientReloadCommandResult
  /**
   * M4 PR4: begin ONE accepted Client-local semantic-work lifetime — the SAME
   * counter `SubmissionController.hasUnsettledClientWrite()` reads, exposed
   * for owners OUTSIDE the submission FIFO (the coordinator's detached skill
   * delivery and the rewind picker selection). Synchronous registration;
   * the returned release is idempotent and MUST run at the operation's real
   * settlement, never at an intermediate read/handler return.
   */
  beginClientWrite(): () => void
  cwd: string
  /** The per-TUI draft image registry (image pipeline, plan M1). Shared by
   * the /image command, the clipboard intake and the submission path; the
   * runner clears it on submit/session-switch/dispose, never on durable
   * attachments. */
  imageStore: import('./client/media/image/draft-store.ts').DraftImageStore
  /** The per-TUI metadata-only generic file draft registry. */
  readonly fileStore?: import('./client/media/attachment/file-draft.ts').DraftFileStore
  /** The shared user-clipboard WRITE policy (issue #7). Delivers through
   * two independent legs — terminal-client OSC 52 and native/platform
   * helpers — and is the SAME policy the fullscreen drag selection uses. */
  copyToClipboard(text: string): Promise<boolean>
  /** The deployment image policy, re-read dynamically.
   * Direct: the detached live Host deployment preflight
   * (`ctx.attachments.imageLimits`); the Host re-checks at admission.
   * Remote: `undefined` at Client intake — the Client applies only its own
   * safety/resident caps, and the exact Session's official `imageLimits`
   * projection is checked later by the Remote serializer before
   * `session/prompt` (the final admission authority). */
  imageLimits(): import('./domain/media/types.ts').ImageLimitsLike | undefined
  /** Insert text at the editor cursor (the image placeholder path). */
  insertIntoEditor(text: string): void
  /**
   * The TRANSPORT-AWARE prepared-prompt builder: prepares a prompt snapshot
   * through the Remote serializer so a skill gesture is delivered identically
   * to a plain prompt.
   */
  prepareTransportMessage(text: string, requestId: string, sessionId?: string): Promise<unknown>
  /**
   * The live session's workspace (its header cwd), falling back to the
   * process cwd before any session exists. The editor autocomplete, the
   * footer/welcome cwd, and the per-directory input history follow THIS,
   * so switching sessions moves the whole surface with the session.
   */
  sessionCwd(): string
  signal: AbortSignal
  /** M11: callback-health bridge for extension registries. The REF
   * protocol: capture the identity ({slot, id, owner}) at INVOCATION
   * START via {@link TuiCommandRunner.captureExtensionHealthRef} and
   * report settlements against the captured ref — never the live
   * registry (an HMR reload may replace the id with a new owner by
   * settle time; a stale settlement must not land on the reloaded
   * plugin — the review's P2 generation fence). */
  captureExtensionHealthRef?: (slot: string, id: string) => { slot: string; id: string; owner: string } | undefined
  recordExtensionError?: (ref: { slot: string; id: string; owner: string }, error: unknown) => void
  clearExtensionError?: (ref: { slot: string; id: string; owner: string }) => void
  switchSession(sessionId: string, expectedScope?: SessionScope): Promise<string | undefined>
  /** Tracked switch settlement for `/resume`; optional for narrow legacy fakes. */
  switchSessionOutcome?(sessionId: string, expectedScope?: SessionScope): Promise<SessionSwitchOutcome>
  /** Host-owned /fork navigation. The runner dispatches the semantic fork
   * outside the destructive transition FIFO and only commits the visible child
   * while the captured navigation intent is still current. Optional keeps
   * command-only test runners focused on unrelated commands. */
  forkSession?: (sourceSessionId: string) => Promise<CommandResult>
  /**
   * The unified session-transition transaction: caller preflight runs BEFORE
   * the child is created, the commit is a synchronous critical section, and
   * once `create` succeeds the child is published — there is NO failure path
   * afterwards that may be interpreted as "the child never happened" (dsh has
   * no durable rollback; `dispose()` stops an agent but never deletes a
   * persisted session). Callers create their child INSIDE this transaction and
   * must run it inside {@link withSessionTransition}.
   */
  transitionTo<T>(steps: {
    /** The child's pre-generated session identity. */
    target: { id: string; header?: { cwd?: string } }
    prepare?: () => Promise<void> | void
    create: () => Promise<T>
  }): Promise<{ ok: true; next: T } | { ok: false; message: string; error?: unknown }>
  /** Remote explicit New commits only the Host-returned identity, so no
   * candidate-owned opening id is supplied. */
  transitionToActualId?<T>(steps: {
    target: { header?: { cwd?: string } }
    prepare?: () => Promise<void> | void
    /** Revalidate the original explicit-New operation at commit. */
    isCommitCurrent?: () => boolean
    create: () => Promise<T>
  }): Promise<{ ok: true; next: T; ownerReplaced?: boolean; degraded?: boolean } | { ok: false; message: string; error?: unknown }>
  /** The preset the live agent runs on, when the deployment composes one. */
  currentPreset(): string | undefined
  /** The Host turn-boundary authority's blank state for the live Session
   *  (`undefined` when the projection is unavailable — the Host then remains
   *  the final authority). Never derived from the TUI transcript. */
  sessionBlank(): boolean | undefined
  /** The launch-time preset id the first Session composes on; undefined =
   * the saved/default preset applies. */
  readonly effectivePresetId: string | undefined
  /** Read the human skill catalog of the exact owner the scope pins: validated
   *  BEFORE the dispatch and again after the read settles. A stale scope throws
   *  {@link SupersededReadError}. */
  listScopedSkills(scope: LiveSessionScope, signal?: AbortSignal): Promise<HumanSkillCatalog | undefined>
  /** Whether the live Session's owner is running. A stale scope throws
   *  {@link SupersededReadError}. */
  currentSessionActivity(scope: LiveSessionScope): { readonly running: boolean }
  /** The routing facts of the exact owner the scope pins. `provider`/`model`
   *  are OPTIONAL in the DSH AgentOptions contract (the presentation renders
   *  "unconfigured"); a stale scope throws {@link SupersededReadError}. */
  currentSessionRouting(scope: LiveSessionScope): {
    readonly provider: string | undefined
    readonly model: string | undefined
    readonly cwd: string
  }
  /** M6-1 F8: the ONE session-policy observation owner — the Settings
   *  approval row's read source (checking/ready/unavailable/failed) and the
   *  status/footer sandbox+approval projection, on BOTH backends. The SAME
   *  object reference the status runtime consumes; there is no second
   *  synchronous override read anymore. */
  readonly policy: import('./app/command/session-policy-observation.ts').SessionPolicyObservation
  /**
   * M6-1 F8: the opaque CURRENT Connection generation identity (object
   * identity), used by the Settings write chain to bind an `applied` policy
   * ACK and its fresh readback to the SAME Host generation. `undefined` on
   * Direct (no transport generation) and while disconnected; never inferred
   * from a Host value.
   */
  sessionPolicyGeneration?(): unknown
  /**
   * The pinned Session's whole-log stats, or `undefined` when the owner
   * exposes none. Async since M3-4 PR4 §D5: the Remote branch composes the
   * official projections with bounded paging for the recent window. A stale
   * scope throws {@link SupersededReadError}.
   */
  currentSessionStats(scope: LiveSessionScope, signal?: AbortSignal): Promise<SessionStatsFacts | undefined>
  /**
  /**
   * The pinned Session's Nth-latest assistant-message text (default 1; ''
   * when the latest message carries no text block), or `undefined` when there
   * is none. Async since M3-4 PR4 §D5: the Remote branch pages loadOlder
   * until the target durable assistant message is inside the window. A stale
   * scope throws {@link SupersededReadError}.
   */
  lastAssistantText(scope: LiveSessionScope, signal?: AbortSignal, offset?: number): Promise<string | undefined>
  /** Refresh the LIVE Session's scoped catalog through the coordinator. The
   *  scope is validated at the SYNC admission (the exact owner is captured
   *  there) and again after the read settles; a stale scope throws
   *  {@link SupersededReadError}. Accepts a sessionless-capable capture so
   *  /preset's live branch can pass the scope it fences with. */
  refreshSessionCatalog(scope: SessionScope, source: CatalogRefreshSource): Promise<CatalogRefreshOutcome>
  /** Apply one permission preset to the Session the scope pins.
   *
   *  Two INDEPENDENT axes (D2.3 v2 §0.2.1): `ownership` says whether the result
   *  still owns the current surface, and `outcome` carries what the port actually
   *  settled. `refused` means the dispatch never happened (a stale scope), so the
   *  caller may say "not applied". `superseded` means the operation WAS dispatched
   *  and its settlement is PRESERVED — the caller must never report it as
   *  "not applied" and never invite a blind retry (it would target the replacement
   *  owner). */
  applyPermissionPreset(
    scope: LiveSessionScope,
    presetId: string,
    signal?: AbortSignal,
  ): Promise<PermissionPresetResult>
  /** Set the approval-policy override of the owner the scope pins (M6-1 F8:
   *  the transport-neutral `SessionPolicyPort.setApproval`). Two INDEPENDENT
   *  axes: `ownership` says whether the result still owns the current
   *  surface; `outcome` carries what the port settled (`applied` / `refused`
   *  / `unconfirmed`). A stale scope BEFORE the dispatch is `superseded`
   *  with `outcome: undefined` — nothing ran. A dispatched write keeps its
   *  settlement even when the surface moved on; `unconfirmed` is never
   *  retried and never reported as "not applied". */
  setSessionApprovalPolicy(
    scope: LiveSessionScope,
    value: 'ask' | 'never',
    signal?: AbortSignal,
  ): Promise<{ ownership: 'current' | 'superseded'; outcome: import('./runtime/session-policy-port.ts').SessionPolicySetOutcome | undefined }>
  refreshStatus(): void
  /**
   * C3: the explicit About/status context force with its OBSERVATION —
   * measures NOW through the runner's context coordinator (mark dirty +
   * semantic SessionReader), repaints the footer cheaply, and returns the
   * attempt's classification (`fresh` / `last-known` / `unavailable`).
   * REQUIRED: the About projection must never relabel a cached value as a
   * fresh read.
   */
  forceContextMeasurementResult(): import('./domain/status/context-measurement.ts').ContextMeasureResult
  /**
   * C3: the selected backend kind (the composition's `CommandSurfaceDeps
   * .backend.kind`), as a read-only fact of the About/runtime projection.
   * REQUIRED: the backend is the composition's explicit selection, never a
   * guessed one from optional fields.
   */
  readonly backendKind: 'remote'
  /**
   * M6 UX PR2: the ONE process-local daemon administration capability, when
   * this composition can prove the official local Profile identity. It is the
   * ONLY route the Settings follow-up (`Install service`) may use to reach the
   * existing profile-scoped control plane; absent everywhere else, so the
   * follow-up then offers no install action instead of guessing an identity.
   */
  readonly profileDaemonAdmin?: ProfileDaemonAdminPort
  /**
   * M6 UX PR2: the ONE process-lifetime transient user-conversion intent. The
   * Settings command submits it ONLY on a verified `daemon → direct` Profile
   * transition made by THIS Client while it runs the daemon backend, and clears
   * it on a verified reverse save. It is never persisted, never a configuration
   * value and never a Host-running fact: it only grants the exit-intent owner
   * permission to ASK (once, at exit) about stopping the old Profile Host.
   * HMR/dispose clear it; it is never restored across sessions.
   */
  /**
   * C3 (owner ruling on RFL-A-017): the ONE session-scope invalidation
   * trigger — the SessionOwnershipCore's payload-less owner/generation
   * notification, forwarded unchanged. It fires after every successful
   * owner publication AND every generation bump, so a scope-identity change
   * can never be silenced by the StatusStore's content-equality suppression.
   * REQUIRED and narrow: no alternate observer and no polling.
   */
  subscribeSessionScopeInvalidation(listener: () => void): () => void
  /** The canonical display preset (the authoritative runtime state). */
  displayPreset(): DisplayPreset
  /** Apply a canonical display preset through the shared setter. */
  setDisplayPreset(preset: DisplayPreset): DisplayPresetApplyResult
  /** M6 PR-C C3: fired after a display-preset mutation whose local state
   * update bypassed the shared `settings.setDisplayPreset` seam (the Settings
   * workspace commit path applies through the app directly). The Split-Client
   * presence owner re-projects the new view to the Host. */
  onDisplayPresetMutated?(): void
  /** Apply the completion-notification MODE ('unfocused' | 'always' |
   * 'off') to the runtime controller (the /settings panel write; the
   * panel persists the raw string through the config port). */
  setNotificationMode(mode: string): void
  /** Apply the completion-notification METHOD ('auto' | 'osc9' |
   * 'osc777' | 'bell') to the runtime controller (the /settings panel
   * write; the panel persists the raw string through the config port). */
  setNotificationMethod(method: string): void
  /** The completion-notification mode the ONE controller currently applies.
   *  Read-only: the Settings workspace's live fact is a pull of this owner,
   *  never a second copy of the policy. */
  currentNotificationMode(): import('./domain/notification/settings.ts').NotificationMode
  /** The delivery method that controller currently applies. */
  currentNotificationMethod(): import('./domain/notification/settings.ts').NotificationMethod
  /** Apply the terminal-progress protocol selection ('off' | '9;4' | '7501' |
   * the dual '9;4+7501' default) to the mounted surface (the /settings panel
   * write; the panel persists the raw string through the config port).
   * Presentation selection only — it never changes the Agent lifecycle. */
  setTerminalProgressMode(mode: string): void
  /** Repaint the welcome card from the live agent's current facts (e.g. after a preset switch). */
  updateWelcomeCard(): void
  /**
   * Open one job's detail from a task list: bash jobs show the status
   * viewer, subagent jobs the child transcript. Shared by the on-demand
   * Task Quick and `/tasks`.
   */
  openJobView(jobId: string): void
  /**
   * Open the full Task Center (jobs + subagents, searchable, with
   * confirmed row-level Stop on capable rows). This is the command-side
   * entry behind `/tasks` (and its `subagents` alias); the footer ↓ opens
   * the on-demand Task Quick.
   */
  openTasksBrowser(): void
  /**
   * S5-PR4: lease the ONE Schedule workspace over the selected backend. The
   * command-side entry behind `/schedule`; it creates no Session, performs no
   * Host write and returns a REAL error when no PiTui surface is mounted.
   */
  openScheduleWorkspace(): CommandResult
  /**
   * PR-Q: open the Client's ONE per-occurrence queued-message manager. The
   * command creates no Session, sends nothing to the agent and performs no
   * Host write; the application-level controller re-reads the authoritative
   * `queued` projection and the panel's explicit intents perform the official
   * edit/remove. A renderer without the manager returns a real error.
   */
  openQueueManager?(): CommandResult
  /**
   * Open the Client-local Worktree controls for the current Main Session, or
   * return the explicit unavailable error when the capability is not proven.
   */
  openWorktree?(): CommandResult
  /** Whether the Worktree controls are currently advertised/available. */
  worktreeAvailable?(): boolean
  /**
   * Delivered files (PR1 / M2): the on-demand catalog of the CURRENT display
   * subject's delivered Turns, derived from the selected Folder's full grouped
   * projection. `undefined` when no display subject is selected or the
   * projection declares no delivery. `/deliverables` is the only consumer;
   * this is a read capability, never a Folder/Transcript handle.
   */
  deliveredFilesSnapshot(): DeliveredFilesSnapshot | undefined
  /**
   * Build the ONE embedded Plugin Manager page as a lazy `Settings → Plugins`
   * child of the Settings workspace lease. The single surface-owned controller
   * owns operation state; `onYieldNavigation` is the Settings root's navigation
   * yield (the page never closes itself). Opening `/settings` alone never calls
   * this, so it never reads the plugin inventory.
   *
   * The narrow page contract is TUI-only: the application owner keeps seeing a
   * plain `Component`, and this composition-only signature is where the
   * concrete page type is named.
   */
  createPluginManagerPage(
    onYieldNavigation: () => void,
    onManageComputerUse?: () => string | undefined,
  ): EmbeddedPluginPage | undefined
  /**
   * Open the conversation rewind picker (plan: the ONE entry shared by the
   * idle empty-editor double-Esc and `/rewind`). The runner decides what
   * rewind means: it lists the completed user turns, and a selection forks
   * a child session before the chosen turn and restores its prompt into
   * the editor. Sessionless it degrades to a notify — it never creates a
   * session just to be rewound.
   */
  openRewindPicker(): void
  /**
   * The attachment-intake UX fence: true while a session transition is
   * EXECUTING. It is READ-ONLY presentation admission, never a
   * writer-admission mechanism: the attachment-intake owner refuses to start a
   * read. Agent-write entry points admit through the operation barrier
   * (`withWriter`); no semantic writer re-checks this flag.
   */
  sessionTransitionPending(): boolean
  /**
   * The COMPLETE session-navigation pending observation for UX admission:
   * accepted navigation intents still in their pre-gate Workspace preflight,
   * queued/executing transition tasks, and an in-transition operation barrier.
   * The shared `/model` admission uses THIS fact (never `busy` alone): a
   * sessionless `/new` accepted but still resolving its Workspace must already
   * refuse the model UI/apply before any global-default write. UX admission
   * only; no semantic writer consumes it.
   */
  sessionNavigationPending?(): boolean
  /**
   * Run one destructive session-transition workflow exclusively through the
   * process-local single-writer gate. Host-owned fork dispatch is intentionally
   * outside this FIFO; only its current visible adoption and retirement handoff
   * use the gate. Re-entering the gate from inside a task is refused loudly (it
   * would deadlock).
   *
   * `navigationScope` marks a USER NAVIGATION intent (`/new`, a selected-session
   * switch): the caller captures `runner.captureSessionScope()` synchronously
   * before its first await and passes it here. The barrier admission checks that
   * captured scope's currentness BEFORE the admitted writers drain and rejects
   * a stale capture with `SessionScopeSupersededError`; ordinary navigation
   * never stops or waits for the Host Turn. Without `navigationScope` (e.g. the
   * `/preset` swap) the plain transition admission is used.
   */
  withSessionTransition<T>(task: () => Promise<T> | T, navigationScope?: SessionScope): Promise<T>
  /**
   * Run one scope-bound TUI session write (A3 §1.3): the captured scope is
   * validated ONCE, synchronously, before the operation barrier is entered, so
   * a transition started immediately after waits for this writer. A stale
   * scope rejects with `SessionScopeSupersededError` before the task
   * runs; a frozen transition keeps the barrier's `TransitionInProgressError`.
   */
  withWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
  /**
   * Run one prompt admission + commit inside the per-Agent serialization
   * window shared with `/model` selection (rc.2 `serializeImageAdmission`)
   * when `line` references an image draft; a text-only prompt runs directly.
   * This keeps an image capability check + attachment admission + delivery
   * commit atomic against a concurrent model switch. The provider reads the
   * CURRENT Direct attachment at call time — the caller must already hold the
   * writer section for the scope's session.
   */
  withPromptAdmission<T>(scope: LiveSessionScope, line: string, task: () => Promise<T> | T): Promise<T>
  /**
   * Enter the subagent viewer for one child session: the target carries
   * the catalog MODE (continuable = interactive editor, one-shot =
   * read-only) and the exact direct-parent session id the follow-up write
   * path is pinned to.
   */
  enterView(
    childId: SessionId,
    label: string | undefined,
    mode: 'one-shot' | 'continuable',
    parentSessionId: SessionId,
    activity: 'running' | 'inactive',
  ): Promise<void>
  exit(code: number): void
  /**
   * The M5 extension registries (commands/themes/settings/autocomplete/
   * keybindings), when the extension service is mounted. Undefined
   * degrades to the host-only surface.
   */
  readonly extensions: {
    readonly commands: import('./extension/internal/command-bridge.ts').CommandBridge
    readonly themes: import('./extension/internal/theme-registry.ts').ThemeRegistry
    readonly settings: import('./extension/internal/settings-registry.ts').SettingsRegistry
    readonly autocomplete: import('./extension/internal/autocomplete-registry.ts').AutocompleteRegistry
    readonly keybindings: import('./extension/internal/keybinding-registry.ts').KeybindingRegistry
    readonly renderers: import('./extension/internal/renderer-registry.ts').RendererRegistry
    readonly editors: import('./extension/internal/editor-registry.ts').EditorRegistry
    /** The live extension API info (capabilities + deprecations — M11). */
    readonly api: (() => import('./extension/public-types.ts').PiTuiApiInfo) | undefined
    /** P1-08: the live contribution-health snapshot (failed/shadowed
     * states + lastError across EVERY registry incl. renderers/editors).
     * Undefined without the extension service. */
    readonly health: (() => readonly import('./extension/public-types.ts').ContributionHealth[]) | undefined
    /** R8-E PR-4: the live owner→Loader-entry-id projection of THIS Client's
     * extension service (the persisted-setting admission requires the exact
     * fiber owner, never an author-supplied package name). */
    readonly ownerEntryIds?: () => ReadonlyMap<string, string>
    /** R8-E PR-4: the CURRENT Client's real per-package Loader observations.
     *  Read-only; never a Host inventory and never another Client's state. */
    readonly clientObservations?: () => readonly import('./app/client-extensions/mount-owner.ts').ClientExtensionObservation[]
    /** R8-E PR-4: request the existing mount-owner reconcile against ONE
     *  fresh official Host Plugin Manager snapshot (after a verified Host
     *  Config save). Never a second inventory and never a Host write. */
    readonly refreshClientExtensions?: () => void
  } | undefined
}


/**
 * The initial catalog a startup hands the command surface:
 * - `snapshot` — the RESUME prefetch (commands + skills + scoped
 *   overrides, from `readSurfaceCatalog`);
 * - `skills` — the cold STANDING-SCOPE skill catalog (deferred start,
 *   skill-only, from the standing-scope adapter).
 * Both install synchronously during registration (the first-input ready
 * barrier); `snapshot` wins when both are somehow present.
 */
export interface InitialCommandCatalog {
  readonly snapshot?: SurfaceCatalogSnapshot
  readonly skills?: HumanSkillCatalog
}



/**
 * The CURRENT host catalog's view of ONE parsed line (the DSH client
 * `CommandUiRuntime.matchEnter` decision table): whether the host CLAIMS the
 * line, and — for a claimed line — the claiming descriptor's attachment
 * declaration, so the dispatch can never consult two different catalog views
 * for the claim and the declaration.
 */
export type HostCommandClaim =
  | {
    readonly claimed: true
    /** The claiming descriptor's `input.attachments`
     * (DSH `CommandInputDescriptor.attachments`): only a declaring command
     * may be invoked with composer attachments. */
    readonly attachments: boolean
  }
  // The catalog RESOLVES the name but this LINE is not an invocation (an
  // argued line of an execute-kind command): the line is never handed to the
  // command plane, and it is an ordinary submission.
  | { readonly claimed: false }



/**
 * Register the TUI-owned slash commands on the commands service. The
 * completion list is refreshed after every registration so TUI-owned
 * commands appear in the editor's tab list. Registration is sessionless:
 * the commands service's global layer needs no agent, so the whole surface
 * is available before the first session exists (deferred start).
 *
 * When an `initial` catalog was prefetched (resume snapshot or cold
 * standing-scope skills), it installs SYNCHRONOUSLY at the end of
 * registration — direct skill wrappers plus the completion merge — so the
 * first input is served by the complete catalog with zero async I/O in
 * between.
 * @param runner - the live runner surface.
 * @param initial - optional prefetched catalogs installed synchronously.
 * @param modelPresentation - the mounted native Model presenter, if any.
 * @param presetPresentation - the mounted native Preset presenter, if any.
 * @param presentation - PR4-B2-A: the internal presentation seams for the B2-A
 *   registrars — the renderer-neutral notice sink (`CommandSurfaceDeps.notify`;
 *   the PiTui route and the TSP Dock are the same seam) plus the one narrow
 *   suppression fact the title handler needs (whether the official
 *   command-result card already carries a title result's text on this mount).
 *   No public `TuiCommandRunner` member and no second notice owner is
 *   introduced. Absent (tests/legacy calls) the sink degrades to the PiTui
 *   `app.notify` route and nothing is suppressed.
 */
/** PR4-B2-A: the internal presentation seams `registerTuiCommands` consumes. */
export interface TuiCommandPresentation {
  /** The renderer-neutral notice sink (see the parameter documentation). */
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  /** WHO owns a `/title`/`/rename` refusal's visible text on this mount (see
   *  `titleRefusalNoticeOwner`): exactly one of the handler, the official
   *  command-result card, or the submission settlement. */
  readonly titleRefusalNoticeOwner: 'handler' | 'result-card' | 'submission-settlement'
  /** Whether a CONFIRMED `/title`/`/rename` write publishes its own notice on
   *  this mount (only the card-less TSP path — see
   *  `titleSuccessNoticeVisible`). */
  readonly titleSuccessNoticeVisible: boolean
  /**
   * Image UX PR3-B: the LIVE mounted composer (the renderer's draft seat).
   * The `/attach` `/image` intake reads the current draft and commits its
   * token through it, so a non-PiTui renderer's own composer — never a PiTui
   * app masquerading as the TSP one — receives the result. Optional for the
   * historical direct-test call sites; every production assembly supplies it.
   */
  readonly composer?: () => SubmissionComposerPort | undefined
  /**
   * TSP I-C: publish ONE effective slash-command catalog commit onto the
   * mounted TSP renderer, at the SAME single commit point where PiTui receives
   * `setCommandCompletions`. Optional because a headless assembly mounts no
   * renderer: the command layer then records the skipped install and keeps the
   * catalog, claims and collision health exactly as before.
   */
  readonly installTspCommandCompletions?: (installation: TspCommandCompletionInstallation) => void
  /**
   * TSP I-D: install the SAME inline-attachment stager the mounted PiTui app
   * receives through `setInlineAttachmentStager`, on the mounted TSP renderer
   * that has no PiTui editor. Optional because a headless/test assembly mounts
   * no renderer; the production TSP composition supplies it, and the real TSP
   * Direct path proves the install reached the current mount.
   */
  readonly installTspInlineAttachmentStager?: (stager: TspInlineAttachmentStager) => void
  /**
   * TSP I-C: which native TUI-builtin presenters the mounted renderer really
   * installed, read LIVE at each catalog commit (never a version/kind guess).
   * The candidate screen consults it for rows whose winner is this surface's
   * OWN TUI registration only; a genuine Host winner or a live Skill wrapper
   * never consults it.
   */
  readonly tspCommandPickerCapabilities?: () => TspBuiltinPickers
}

/**
 * Install only the `/model` command surface for a locked companion viewer.
 * The companion deliberately keeps main-session commands unregistered; this
 * reuses the same model registrar/picker body without exposing that catalog.
 */
export function createCompanionModelPicker(input: {
  readonly runner: TuiCommandRunner
  readonly app: TuiApp
  readonly notifyOutcome: (text: string, kind?: 'info' | 'error') => void
  readonly modelPresentation?: ModelPresentation
  readonly presetPresentation?: PresetPresentation
}): {
  openModel(entry: 'models' | 'effort'): Promise<CommandResult>
  openModelQuick(): Promise<CommandResult>
} {
  const modelCommands = createModelCommands({
    runner: input.runner,
    app: input.app,
    registerOne: definition => input.runner.clientCommands.register(definition),
    recordCommandDraftDisposition: () => {},
    notifyOutcome: input.notifyOutcome,
    ...(input.modelPresentation === undefined ? {} : { modelPresentation: input.modelPresentation }),
    ...(input.presetPresentation === undefined ? {} : { presetPresentation: input.presetPresentation }),
  })
  modelCommands.registerModel()
  return {
    openModel: entry => modelCommands.openModel(entry),
    openModelQuick: () => modelCommands.openModelQuick(),
  }
}

function registerTuiCommandWithAliases(
  registerOne: (definition: CommandDefinition) => unknown,
  spec: TuiCommandSpec,
): void {
  registerOne({
    name: spec.name,
    description: spec.description,
    ...(spec.input === undefined ? {} : { input: spec.input }),
    handler: spec.handler,
  })
  for (const alias of spec.aliases ?? []) {
    const handler = spec.aliasHandlers?.[alias] ?? spec.handler
    registerOne({
      name: alias,
      description: spec.aliasDescriptions?.[alias] ?? `${spec.description} (alias of /${spec.name})`,
      ...(spec.input === undefined ? {} : { input: spec.input }),
      handler,
    })
  }
}

/** Register the narrow locked Side companion command surface. */
export function createCompanionSideCommands(input: {
  readonly runner: TuiCommandRunner
  readonly app: TuiApp
  readonly notifyOutcome: (text: string, kind?: 'info' | 'error') => void
  readonly modelPresentation?: ModelPresentation
  readonly presetPresentation?: PresetPresentation
}): {
  openModel(entry: 'models' | 'effort'): Promise<CommandResult>
  openModelQuick(): Promise<CommandResult>
} {
  const registerOne: RegisterOne = definition => { input.runner.clientCommands.register(definition) }
  const registerTuiCommand: RegisterTuiCommand = spec => {
    registerTuiCommandWithAliases(registerOne, spec)
  }
  const picker = createCompanionModelPicker(input)
  const sideCommands = createSideCommands({
    runner: input.runner,
    registerTuiCommand,
    lockedCompanion: true,
    notifyOutcome: input.notifyOutcome,
  })
  sideCommands.registerSide()
  sideCommands.registerBack()
  const artifactCommands = createArtifactsCommands({
    runner: input.runner,
    app: input.app,
    composer: () => input.app,
    registerOne,
    registerTuiCommand,
    detach: (label, task, options = {}) => {
      runDetached(label, task, {
        diag: input.runner.diag,
        sessionId: () => input.runner.currentSessionId,
        ...(options.notify === true
          ? { notify: (message: string) => { input.app.notify(message, 'error') }, recoverable: () => true }
          : {}),
      })
    },
    notifyOutcome: input.notifyOutcome,
  })
  artifactCommands.registerCopy()
  registerExitCommand({ runner: input.runner, registerTuiCommand })
  return {
    openModel: entry => picker.openModel(entry),
    openModelQuick: () => picker.openModelQuick(),
  }
}

export function registerTuiCommands(
  runner: TuiCommandRunner,
  initial?: InitialCommandCatalog,
  modelPresentation?: ModelPresentation,
  presetPresentation?: PresetPresentation,
  presentation?: TuiCommandPresentation,
  /** M5-W PR-C: the mounted native `/web` presenter, if any (the SAME optional
   *  parameter shape as the Model/Preset ones). */
  webPresentation?: WebAccessPresentation,
  /** PO-5E: the mounted native `/acp` presenter, if any (same optional shape). */
  acpPresentation?: AcpAccessPresentation,
): {
  wasAdvertised(name: string): boolean
  /** The CURRENT host catalog's view of ONE parsed line (see
   * {@link HostCommandClaim}): `undefined` when the catalog does not RESOLVE
   * the name, `claimed: false` when it resolves the name without claiming
   * this line. This is the ADVERTISED union view (completion/advertised-miss
   * semantics); routing authority is {@link hostOriginClaimOf}. */
  hostClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** PR5 v2 §1C-4: the GENUINE Host-origin line authority — the Host
   *  descriptor view, never overwritten by Client synthesis. Routing
   *  (delivery/echo/attachments/command-plane/collision) consumes THIS,
   *  never the advertised union or raw registry membership. */
  hostOriginClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** §D3 precedence: whether the AUTHORITATIVE HOST catalog (never the
   *  claim-set union, which also carries this surface's own Client
   *  registrations) resolves one slash name. */
  hostCatalogResolves(name: string): boolean
  /** Whether one slash name is a LIVE TUI-owned skill wrapper (an
   * agent-facing invocation whose `/name` line the host may resolve into an
   * injected skill body). */
  isSkillWrapper(name: string): boolean
  /** One synchronous catalog commit (the coordinator's install hook). */
  installSnapshot(snapshot: SurfaceCatalogSnapshot): void
  /** Consume a TUI-local draft disposition correlated by DSH command id.
   * When the command handler throws, no execution result returns the id; in
   * that serialized path the oldest pending disposition is consumed instead. */
  takeCommandDraftDisposition(commandId?: string): CommandDraftDisposition | undefined
  /** Re-synthesize the slash completions from the CURRENT host catalog plus
   * the live client contributions (the extension-invalidate hook: a late
   * contribution joins the menu without waiting for a session refresh). */
  refreshCommandCompletions(): void
  /** The revalidating transition (the coordinator's target-change hook). */
  enterTransition(): void
  /** Clear the retired live Session's installed catalog locally when the
   *  surface returns to the sessionless empty state (no Host read). */
  clearCatalogForSessionless(): void
  /** Bind one submission's resolved delivery mode for the synchronous window
   * that launches a command execution (see the TUI skill handlers). */
  withDelivery<T>(delivery: SubmitDelivery, run: () => T): T
  /**
   * PR-C (TSP-7): the command-only UI entry into the SAME registered `/model`
   * handler the typed command runs — the composer's high-frequency Model and
   * Effort controls call this, never a fabricated submission. `entry` changes
   * only the panel's initial presentation focus; the read/scope/writer owners
   * stay the registered command's own. UNDEFINED when the `/model`
   * registration itself degraded (a Host-owned same-name command): the UI
   * opener then does not exist and the composer control is refused by the
   * command surface's own notice path.
   */
  openModelPicker?(entry: 'models' | 'effort'): Promise<CommandResult>
  /**
   * TSP-7 PR-G: the command-only QUICK entry over the SAME registered `/model`
   * handler — the composer's combined Model/Effort control calls this. It
   * forwards to `openModel('models','quick')`: one scope capture, one directory
   * reader, one writer and one presentation token, and the handler itself
   * decides the presentation from the Session subject it captured. Undefined
   * under exactly the same degradation as `openModelPicker`.
   */
  openModelQuick?(): Promise<CommandResult>
  /**
   * TSP-7 Welcome D: the argument-free UI entry into the SAME registered
   * `/sessions` Session Browser lifecycle the typed command runs — the Welcome
   * screen's single Resume action calls this, never a renderer-owned listing,
   * session id or switch. Undefined when the `/sessions` registration itself
   * degraded (a Host-owned same-name command): the UI opener then does not
   * exist and the Welcome paints its disabled form through the command
   * surface's own availability fact.
   *
   * The optional scope is the PiTUI Host Editor gesture's initial browse
   * scope (`'all'`); the Welcome calls it without one and keeps Current.
   */
  openSessionBrowser?(scope?: 'current' | 'all' | {
    readonly scope?: 'current' | 'all'
    readonly addDirectory?: boolean
    /** A CLI startup query: the Browser opens on this global search value
     *  instead of Browse All, and the startup entry skips the sessionless
     *  Workspace-preflight wait (the first input frame must not be blocked). */
    readonly initialQuery?: string
    /** CLI startup lookup: exact/unique-prefix only, through the existing
     *  guarded Resume after the roster lands; word queries never auto-resume. */
    readonly directMatch?: boolean
  }): Promise<CommandResult>
  /**
   * Mouse PR4: the command-only UI entry into the SAME registered `/tasks`
   * (`/subagents`) handler the typed line runs — the TSP native Tasks status
   * segment calls this and never a fabricated `/tasks` submission. Undefined
   * when THAT registration degraded (a genuine Host-owned `/tasks` or
   * `/subagents` name): the surface entry then refuses through its own notice
   * path instead of bypassing the Host route, exactly as `/model` above. The
   * handler keeps every admission (`requireLiveSessionScope`) and the ONE
   * `TaskRuntime` opener; this entry adds no state of its own.
   */
  openTasksBrowserUi?(): Promise<CommandResult>
} {
  const { ctx, app } = runner
  // PR3-A: `app` is undefined while a non-PiTui renderer owns the terminal
  // (the read-only TSP mount). The boot-mandatory completions install skips
  // with a diagnostic; every command EXECUTION path is input-gated (no editor
  // input exists on that renderer) and keeps its typed access.
  const cwd = runner.cwd
  const signal = runner.signal
  const clientCommands = runner.clientCommands
  const recordExtensionError = runner.recordExtensionError
  const clearExtensionError = runner.clearExtensionError
  const captureExtensionHealthRef = runner.captureExtensionHealthRef
  // Every TUI-owned definition registers into the Client registry: the Host
  // commands service never receives a TUI callback. The client registry is a
  // runner assembly dependency; its absence is a composition error.
  if (clientCommands === undefined) throw new Error('client command registry unavailable')

  const registerOne = (definition: Parameters<typeof clientCommands.register>[0]): (() => void) =>
    clientCommands.register(definition)

  // `commands.execute()` normalizes handler results to the official
  // CommandResult shape. Draft restoration therefore travels through this
  // TUI-local side channel, correlated by the execution's command id, rather
  // than through private fields that the Host normalizer discards.
  const commandDraftDispositions = new Map<string, CommandDraftDisposition>()
  const recordCommandDraftDisposition = (commandId: string | undefined, disposition: CommandDraftDisposition): void => {
    if (commandId !== undefined) commandDraftDispositions.set(commandId, disposition)
  }

  // ── submit-resolved delivery binding ────────────────────────────────────
  /**
   * The delivery mode bound to the command execution launched in the CURRENT
   * synchronous window (`withDelivery`). `commands.execute` invokes a
   * resolved handler in the SAME call stack as the dispatch (the TUI submits
   * no attachments), so a TUI-owned skill handler captures its invocation's
   * mode before any await and passes it to the delivery — never re-deriving
   * the mode from the persisted preference, which cannot reconstruct a
   * one-shot gesture (the accelerated chord's opposite mode).
   */
  let boundDelivery: SubmitDelivery | undefined
  /**
   * Bind `delivery` for one synchronous window and run the launch. Commands
   * that own their own busy semantics (Host commands, dispatched without a
   * binding) simply never consume it.
   *
   * The binding belongs to the dispatch that armed it: it is consumed by the
   * TUI-owned handler launched in the SAME synchronous window (a handler
   * that awaits still captures it, because capture is its first statement).
   * KNOWN LIMITATION: a command handler that SYNCHRONOUSLY re-enters the
   * command service (`ctx.commands.execute`) for a TUI skill wrapper would
   * inherit this delivery instead of resolving as "no submission" (queued) —
   * no in-tree caller does that, and the public `CommandRuntime.execute`
   * contract has no channel for a per-invocation mode, so such a caller must
   * pass its own explicit mode rather than rely on the ambient one.
   * @param delivery - the mode the submit boundary resolved for this gesture.
   * @param run - the launch (the command execution) to run inside the window.
   */
  const withDelivery = <T>(delivery: SubmitDelivery, run: () => T): T => {
    const previous = boundDelivery
    boundDelivery = delivery
    try {
      return run()
    } finally {
      // Restore the enclosing window (undefined at the top level).
      boundDelivery = previous
    }
  }
  /**
   * Consume the delivery mode bound for the execution launching in this call
   * stack. `undefined` means no TUI submission launched it (the command
   * plane driven from outside the submit boundary): there is no chord to
   * honor, so the skill delivery falls back to the safe queue mode.
   */
  const takeDelivery = (): SubmitDelivery | undefined => {
    const delivery = boundDelivery
    boundDelivery = undefined
    return delivery
  }


  // Fire-and-forget with the runner's diag: cancellations debug-only,
  // recoverable (persistence) failures notify + warn, everything else
  // warns — never a bare `void somePromise()` (AGENTS.md hard rule). The
  // task is a FACTORY (runDetached runs it), so a synchronous throw from
  // the service call is classified like a rejection, not an escape.
  /** Construct the /new session id (the coordinator owns the dsh-session value
   * import; `src/tui/commands/sessions.ts` consumes the typed result). */
  const newSessionId: NewSessionId = () => SessionId(`session-${randomUUID()}`)

  const detach: DetachTask = (label, task, options = {}) => {
    runDetached(label, task, {
      diag: runner.diag,
      // Diagnostics name the live session at settle time, never the payload.
      sessionId: () => runner.currentSessionId,
      notify: options.notify === true ? (message) => (app as TuiApp).notify(message, 'error') : undefined,
      recoverable: options.notify === true ? () => true : undefined,
    })
  }


  // ── completion surface + advertised command claims ─────────────────────
  // The completion list doubles as the ADVERTISED set: every name shown to
  // the user is a claim that submitting `/name` will resolve to a real
  // command. The dispatch captures the claim BEFORE any session creation
  // (wasAdvertised below); a probed command that the real session then
  // lacks must be consumed with an explicit error, never sent to the model.
  /** The advertised HOST commands of the currently installed completion
   * list, by name — the host's AUTHORITY record. A contribution never enters
   * it, and the descriptor's INPUT KIND is kept with it (see
   * {@link hostClaimOf}): the DSH command UI distinguishes a `leadingInput`
   * command (`/goal <objective>`) from an execute-kind one (`/compact`) by
   * `CommandDescriptor.input`, and only the former claims an argued line. */
  let claims = new Map<string, { leadingInput: boolean; attachments: boolean }>()
  /**
   * The detached human skill catalog for INLINE skill reference completion
   * (the plain-text `/name` lexicon). A Client presentation cache: it owns
   * no skill body, no registry, and is NOT an authorization — the Host
   * pre-step decides invocation. Deliberately NOT part of the command
   * `claims`: a skill reference is not a command advertisement (the
   * per-skill command wrappers keep their own completion/claim path, so
   * the command plane can retire them independently later).
   */
  let currentSkillReferences: readonly HumanSkillSummary[] = []
  /** Slash commands whose single argument is a path: the fork's
   * `getArgumentCompletions` extension point completes it against the
   * Client-local cwd (natural typing shows candidates, Tab accepts them).
   * Host session cwd remains reserved for `@` via HostFilePort. */
  const PATH_ARGUMENT_COMMANDS = FILE_ARGUMENT_COMMANDS
  /**
   * Candidate synthesis (the DSH `CommandUiRuntime.candidates` parity): the
   * host catalog merged with the live CLIENT command contributions by name.
   * A contribution whose name is already a host command (or a TUI-owned
   * name) is a COLLISION: this pass FAILS — no merged list is installed, the
   * command source is marked failed downstream (`source-failed` parity
   * withdraws its rows), and EVERY collision of the pass is recorded against
   * its contribution and reported. Never a silent shadow, never a partial
   * list.
   * @param host - the host catalog rows for the current scope.
   * @param reservedHostNames - genuine Host names retained as the last-good
   *   reservation during a Remote target transition, even though their rows
   *   are no longer displayed.
   * @throws when a contribution collides with a host name.
   */
  const mergeContributions = (
    host: readonly SurfaceCommandSummary[],
    reservedHostNames?: ReadonlySet<string>,
  ): readonly SurfaceCommandSummary[] => {
    const bridge = runner.extensions?.commands
    if (bridge === undefined) return host
    const contributions = bridge.snapshot().entries
    // PURGE the bookkeeping of contributions that are GONE. A disposed
    // contribution leaves the snapshot entirely — the recovery loop below
    // only visits LIVE entries — while its notice key would survive and
    // silence a RE-registration under the same id/owner (a plugin
    // reload/HMR): that is a NEW failure generation, and its health record
    // fails again. The registration's ledger record was untracked with it,
    // so only these local records remain to drop.
    const live = new Set(contributions.map(contribution => contributionIdentity(contribution)))
    for (const identity of [...collisionHealth.keys()]) {
      if (live.has(identity)) continue
      collisionHealth.delete(identity)
      notifiedCollisions.delete(identity)
    }
    if (contributions.length === 0) return host
    const byName = new Map(host.map(entry => [entry.name, entry] as const))
    // Record EVERY collision of this pass before failing it: the health
    // surface must list all offenders, not only the first one scanned.
    const colliding = new Set<string>()
    const collisions: { identity: string; message: string }[] = []
    let firstCollision: Error | undefined
    for (const contribution of contributions) {
      // A target-changing transition hides the previous target's Host rows but
      // retains `hostOriginDescriptors` as its name reservation until the new
      // snapshot installs. Extension rows are synthesized in this sibling
      // pass, so the reservation must participate here too — otherwise an
      // extension row is advertised for a name the live classifier still
      // routes to Host, and the old collision health is falsely recovered.
      if (!byName.has(contribution.name) && reservedHostNames?.has(contribution.name) !== true) continue
      const identity = contributionIdentity(contribution)
      colliding.add(identity)
      const collision = new Error(`command contribution /${contribution.name} collides with a host command`)
      collisions.push({ identity, message: collision.message })
      const ref = { slot: 'command', id: contribution.id, owner: contribution.owner }
      collisionHealth.set(identity, { ref, message: collision.message })
      recordExtensionError?.(ref, collision)
      firstCollision ??= collision
    }
    // HEALTH RECOVERY, scoped to the COLLISION records this synthesis wrote: a
    // contribution that merges cleanly again is no longer failed — even while
    // another contribution keeps this pass failing. A handler failure that
    // OPENED the record is protected by the message guard below (the ledger
    // deduplicates into it, keeping the handler message); one deduplicated
    // INTO a live collision record is not — the documented diagnostic
    // limitation (docs/extensions/stable.md § Command ownership).
    for (const contribution of contributions) {
      const identity = contributionIdentity(contribution)
      if (colliding.has(identity)) continue
      const recorded = collisionHealth.get(identity)
      if (recorded === undefined) continue
      collisionHealth.delete(identity)
      // A recovered collision may notify again in a later generation.
      notifiedCollisions.delete(identity)
      // Clear ONLY when the health record currently shows OUR collision: the
      // same slot also carries handler runtime failures, and the ledger
      // DEDUPLICATES a later failure into an already-failed record (keeping
      // the first message) — clearing blindly would erase a handler failure
      // that this synthesis never wrote (and that has not recovered). A
      // failure deduplicated into OUR live collision record is
      // indistinguishable here (documented limitation). The record identity
      // is (slot, owner, id): one plugin may legally reuse an id in another
      // slot (a theme and a command), so the extension point MUST match too.
      const current = runner.extensions?.health?.().find(
        entry => entry.extensionPoint === recorded.ref.slot
          && entry.id === recorded.ref.id
          && entry.owner === recorded.ref.owner,
      )
      if (current === undefined || current.state !== 'failed' || current.lastError !== recorded.message) continue
      clearExtensionError?.(recorded.ref)
    }
    if (firstCollision !== undefined) throw Object.assign(firstCollision, { collisions })
    for (const contribution of contributions) {
      byName.set(contribution.name, { name: contribution.name, description: contribution.description })
    }
    return [...byName.values()]
  }
  /**
  /**
   * One collision notice per contribution IDENTITY and failure GENERATION
   * (the key is dropped when the collision recovers): a new owner reusing a
   * released name, or the same contribution colliding again after the host
   * descriptor went away and came back, is surfaced again. A pass that finds
   * a fresh collision anywhere re-states the WHOLE current collision set.
   */
  const notifiedCollisions = new Set<string>()
  /** The identity of one contribution GENERATION (id + owner + registration
   * generation): the owner keeps a reused id honest, and the generation keeps
   * a dispose + re-register under the same id/owner apart — an HMR reload may
   * coalesce both into ONE invalidate flush, so a purge that only observes
   * absent identities can never see the gap. */
  const contributionIdentity = (entry: { id: string; owner: string; generation: number }): string =>
    `${entry.id}\u0000${entry.owner}\u0000${entry.generation}`
  /** The COLLISION records THIS synthesis wrote, by identity — the only
   * health entries a successful merge may clear, and only while the record
   * still shows that collision message (see the recovery loop). */
  const collisionHealth = new Map<string, { ref: { slot: string; id: string; owner: string }; message: string }>()
  /**
   * Per-skill slash commands (/glab, /find-skills, ...), pi-style: each
   * human-invocable catalog skill is directly selectable from the editor
   * autocomplete and delivers its loaded body on Enter (through loadSkill,
   * which steers the original line and injects the body alongside it). The
   * description carries a [skill] tag so skill rows stand apart from
   * built-in commands.
   *
   * TSP I-C: declared BEFORE the completion install because the install is
   * the one place that decides which source a display row really came from —
   * a live wrapper is a dynamic Skill row, never a TUI builtin to gate. It is
   * a plain empty-map assignment, so moving it up changes no behavior.
   */
  const skillDisposers = new Map<string, () => void>()
  const installCompletions = (
    entries: readonly SurfaceCommandSummary[],
    options: {
      display?: 'merged' | 'none'
      claimsFrom?: readonly SurfaceCommandSummary[]
      reservedHostNames?: ReadonlySet<string>
    } = {},
  ): void => {
    const sorted = [...entries].sort((left, right) => left.name < right.name ? -1 : 1)
    // PR4 §D3: the CLAIM set is the Host authority record. On the Remote
    // branch the display list is the installed Host catalog plus Client rows
    // (an ad-hoc re-synthesis), so the claims are built from the LAST
    // AUTHORITATIVE Host catalog instead — a Client-only refresh must never
    // erase a Host claim.
    // The union of (a) the Host-authoritative catalog and (b) THIS surface's
    // own registrations (TUI built-ins + live skill wrappers in the Client
    // registry). A Client-only refresh can never ERASE a Host claim.
    const ownRegistrations = clientCommands.list().map(definition => commandSummaryOf(definition))
    const claimsSource = [...(options.claimsFrom ?? entries), ...ownRegistrations]
      .sort((left, right) => left.name < right.name ? -1 : 1)
    // HOST CLAIMS first: the claim set is the host's AUTHORITY record (the
    // dispatch consults it), so it must never depend on the client merge — a
    // failed synthesis must not cost a host command its claim. The INPUT KIND
    // and the attachment DECLARATION (`CommandInputDescriptor`) ride in the
    // same record: which line the command claims and whether that line may
    // carry attachments are both descriptor facts, so they can never describe
    // two different catalogs.
    claims = new Map(claimsSource.map(command => [command.name, {
      leadingInput: command.input !== undefined,
      attachments: command.input?.attachments === true,
    }]))
    // The display list carries the client contributions too; the CLAIM set
    // never does (see the parameter doc). 'none' is the FAILED-SOURCE state
    // (upstream `source-failed` removes the source's group): no command rows
    // are offered until a synthesis succeeds again, while the claims above
    // stay live.
    const display = options.display === 'none'
      ? []
      : [...mergeContributions(sorted, options.reservedHostNames)]
          .sort((left, right) => left.name < right.name ? -1 : 1)
    // M5: the plugin autocomplete chain (AutocompleteRegistry) is consulted
    // after the host's own provider returns null. The registry's suggest()
    // handles cancellation (latest-only commit) and per-provider isolation.
    const extensionAutocomplete = runner.extensions?.autocomplete
    const extensionSuggest: TspCommandCompletionExtensionSuggest | undefined = extensionAutocomplete === undefined
      ? undefined
      : async (query) => {
          const result = await extensionAutocomplete.suggestOwned(query, (id, owner, error) => {
            recordExtensionError?.({ slot: 'autocomplete', id, owner }, error)
            try {
              ctx.logger.warn(`tui-runner: autocomplete provider ${id} failed: ${safeErrorMessage(error)}`)
            } catch {
              // The cordis logger must not block completion.
            }
          }, (id, owner) => clearExtensionError?.({ slot: 'autocomplete', id, owner }))
          if (result === null) return null
          return { items: [...result.items], prefix: result.prefix }
        }
    // Completion is bound to the LIVE session identity: the sessionless empty
    // state has no Host file or shell completion, so it yields the unselected
    // workspace sentinel without a workspace id (no Host dispatch).
    const completionScope: () => HostFileScope = () => {
      const sessionId = runner.currentSessionId
      if (sessionId !== undefined) return { kind: 'session', sessionId }
      return { kind: 'workspace', selectionRevision: 0 }
    }
    // `/attach` and `/image` are Client-local. Direct mode uses the process cwd; a remote
    // adapter can keep this independent from the Host session scope.
    const completionLocalCwd = (): string => runner.cwd
    // The inline skill reference lexicon rides the same install: the
    // provider completes plain-text `/name` tokens from this detached
    // list, never from the command registry.
    const skillReferences = currentSkillReferences
    // Shell amendment (M3-4 PR3): Host shell completion facts exist only
    // on Direct; Remote must show no shell-specific suggestions at any
    // position (command or path).
    const hostShellCompletion = runner.hostShellCompletion
    if (app !== undefined) {
      const sidechatAvailable = runner.sidechatAvailable?.() !== false
      const autoResumeAvailable = runner.sessionAutoResume.getSnapshot().availability === 'available'
      const worktreeAvailable = runner.worktreeAvailable?.() === true
      const pituiVisible = display.filter(command => {
        // Provenance screen (same precedence as the TSP screen below): never hide
        // a genuine Host command, live Skill wrapper or extension contribution.
        if (hostOriginDescriptors.has(command.name)) return true
        if (skillDisposers.has(command.name)) return true
        if (clientCommands.get(command.name) === undefined) return true
        if (command.name === 'side') return sidechatAvailable
        if (command.name === 'auto-resume') return autoResumeAvailable
        if (command.name === 'worktree') return worktreeAvailable
        return true
      })
      app.setCommandCompletions(
        pituiVisible.map(command => ({
          name: command.name,
          description: command.description,
          argumentHint: command.input?.hint,
          ...(PATH_ARGUMENT_COMMANDS.has(command.name)
            ? { getArgumentCompletions: (argument: string) => suggestPathArgument(argument, runner.cwd) }
            : {}),
        })),
        runner.sessionCwd(),
        // The Host-file port owns the `@`-mention discovery (migration
        // M1.10) — the command surface never resolves fd itself.
        runner.hostFile,
        extensionSuggest,
        completionScope,
        completionLocalCwd,
        skillReferences,
        hostShellCompletion,
      )
      return
    }
    // TSP I-C: the SAME catalog, the SAME synchronous commit point, the mounted
    // renderer that has no PiTui editor. Nothing here re-reads the Host,
    // re-synthesizes a catalog or touches `claims` — the only thing computed is
    // which already-admitted rows this renderer may SHOW.
    if (presentation === undefined || presentation.installTspCommandCompletions === undefined) {
      runner.diag.info('command completions install skipped: no editor surface is mounted', {})
      return
    }
    // The provenance screen. A row is withdrawn ONLY when it is PROVEN to be
    // this surface's own TUI Client registration whose command family the
    // mounted renderer cannot run; the order is the existing classifier's
    // precedence, never a name guess:
    //   1. a GENUINE Host-origin winner keeps its row and is never screened
    //      by the TUI-builtin gate;
    //   2. a live dynamic Skill wrapper keeps its row (execution stays with the
    //      existing skill revalidation);
    //   3. any other TUI Client registration is offered only while the mount
    //      can run it — and it never falls through to a same-name extension;
    //   4. every other admitted row (an extension contribution the merger
    //      really included, or a row whose source this screen cannot name)
    //      stays visible exactly as on PiTui, so an unprovenanced row can never
    //      hide a real command.
    // Bare `/logout` is not offered because a candidate carries no argument.
    const pickers = presentation.tspCommandPickerCapabilities?.() ?? {}
    presentation.installTspCommandCompletions({
      commands: display.filter(command => {
        if (hostOriginDescriptors.has(command.name)) return true
        if (skillDisposers.has(command.name)) return true
        if (clientCommands.get(command.name) === undefined) return true
        return tspSelectedTuiBuiltinAvailability(command.name, pickers, '').kind === 'available'
      }).map(command => ({
        name: command.name,
        description: command.description,
        argumentHint: command.input?.hint,
      })),
      cwd: runner.sessionCwd(),
      fileReferences: runner.hostFile,
      extensionSuggest,
      scope: completionScope,
      localCwd: completionLocalCwd,
      skillReferences,
      hostShellCompletion: undefined,
      // The ONE signal that distinguishes "this source failed" from "this
      // catalog is legitimately empty", so the renderer can refuse a plugin
      // fallback instead of painting a menu for a command source that was
      // withdrawn. Claims and health accounting above are unaffected.
      sourceFailed: options.display === 'none',
    })
  }
  /**
   * The LAST AUTHORITATIVE Host command catalog (PR4 §D3): every Host claim
   * the dispatch consults comes from here, never from a client display list.
   * Written by the snapshot install; completion re-synthesis never touches it.
   */
  let authoritativeHostCatalog: readonly SurfaceCommandSummary[] = []
  /**
   * The GENUINE HOST-ORIGIN descriptor map (PR5 v2 §1C-3): the winning Host
   * descriptor facts (`leadingInput`, `attachments`) per name, built from the
   * authoritative Host catalog. This map is the ONLY Host-name-authority
   * source: Client descriptor synthesis can never overwrite it, and a
   * same-name Client definition never masquerades as Host origin.
   */
  let hostOriginDescriptors = new Map<string, { leadingInput: boolean; attachments: boolean }>()
  /**
   * Presentation eligibility of the installed Host catalog for the CURRENT
   * target. Never an authority for routing or dispatch: it only answers
   * whether `authoritativeHostCatalog` describes the target the surface is
   * displaying right now. A target-changing transition clears it (the retained
   * Host claims are NOT display proof for the new target); a successful target
   * snapshot restores it. Disconnect and same-target failures keep it, so the
   * last-good display does not flash empty.
   */
  let remoteHostDisplayActive = false
  /** Derive the Host-origin descriptor map from a Host catalog view. */
  const deriveHostOriginDescriptors = (hostCatalog: readonly SurfaceCommandSummary[]): void => {
    const derived = new Map<string, { leadingInput: boolean; attachments: boolean }>()
    for (const command of hostCatalog) {
      derived.set(command.name, {
        leadingInput: command.input !== undefined,
        attachments: command.input?.attachments === true,
      })
    }
    hostOriginDescriptors = derived
  }
  /** The Client registry's current rows (display + Client claims). */
  const clientCommandRows = (): readonly SurfaceCommandSummary[] =>
    clientCommands.list().map(definition => commandSummaryOf(definition))
  /**
   * Display synthesis: the installed authoritative Host catalog FIRST, then the
   * Client rows whose names the Host does not own.
   *
   * This answers DISPLAY only — never routing or dispatch. During a
   * target-changing transition the retained Host catalog is still the last
   * target's claim record, not proof that the new target offers it, so the
   * Host rows are hidden and a same-named Client registration is withheld
   * from the gap too (a bare Client twin must not look executable while the
   * retained Host-origin gate still owns the name).
   * @param clientRows - the Client registry rows.
   */
  const mergeRemoteVisibleHostCommands = (
    clientRows: readonly SurfaceCommandSummary[],
  ): readonly SurfaceCommandSummary[] => {
    const byName = new Map<string, SurfaceCommandSummary>()
    if (remoteHostDisplayActive) {
      for (const command of authoritativeHostCatalog) byName.set(command.name, command)
    }
    for (const command of clientRows) {
      if (byName.has(command.name)) continue // genuine Host wins name + display metadata
      if (!remoteHostDisplayActive && hostOriginDescriptors.has(command.name)) continue
      byName.set(command.name, command)
    }
    return [...byName.values()]
  }
  /**
   * The transition's retained Host-name reservation while the installed Host
   * catalog is not display-active. The extension-contribution pass consumes
   * this set so its sibling synthesis cannot advertise a row the Host still
   * owns.
   */
  const remoteReservedHostNames = (): ReadonlySet<string> | undefined =>
    !remoteHostDisplayActive ? new Set(hostOriginDescriptors.keys()) : undefined
  /** Completion options for one install: last-good claims (when the caller
   *  owns them) plus the retained transition reservation. */
  const remoteDisplayOptions = (
    claimsFrom?: readonly SurfaceCommandSummary[],
  ): { claimsFrom?: readonly SurfaceCommandSummary[]; reservedHostNames?: ReadonlySet<string> } => {
    const reserved = remoteReservedHostNames()
    return {
      ...(claimsFrom === undefined ? {} : { claimsFrom }),
      ...(reserved === undefined ? {} : { reservedHostNames: reserved }),
    }
  }
  /**
   * Refresh completions from the Client registry: display the installed Host
   * catalog plus the Client rows the Host does not own, while claims keep
   * coming from the last authoritative Host catalog the coordinator installed.
   */
  /**
   * The CONTAINING seam every catalog commit funnels through: a failed
   * candidate synthesis (a contribution/host name collision) installs no
   * merged list — the source's rows are withdrawn downstream — while every
   * collision is already recorded on its contribution's health and reported
   * to the user. The HOST CLAIMS were refreshed before the merge, so a
   * collision never costs a host command its claim.
   * @param entries - the host catalog rows for the current scope.
   */
  const installCompletionsContained = (
    entries: readonly SurfaceCommandSummary[],
    options: {
      claimsFrom?: readonly SurfaceCommandSummary[]
      reservedHostNames?: ReadonlySet<string>
    } = {},
  ): void => {
    try {
      installCompletions(entries, options)
    } catch (error) {
      // The failed pass marks the command SOURCE failed (upstream
      // `source-failed` parity: the source's whole group is removed): no
      // command row — client OR host — is offered until a synthesis succeeds
      // again, so no displayed row can ever execute a different command than
      // it shows. The HOST CLAIMS were refreshed before the merge, so the
      // input authority of a host command is never lost while the menu is
      // empty.
      const message = safeErrorMessage(error)
      // A failed pass surfaces EVERY collision it found, not only the first:
      // with one notice slot, the aggregated text names all offenders. It
      // notifies only while at least one identity is FRESH (per identity and
      // failure generation), so a refresh re-failing on the same collisions
      // stays silent instead of re-raising the notice. A throw carrying no
      // collision list (a core bug, not a contribution) falls back to its own
      // message as the notice identity.
      const reported = (error as { collisions?: readonly { identity: string; message: string }[] })
        .collisions ?? [{ identity: message, message }]
      const fresh = reported.filter(entry => !notifiedCollisions.has(entry.identity))
      if (fresh.length > 0) {
        for (const entry of fresh) notifiedCollisions.add(entry.identity)
        if (app === undefined) runner.diag.warn('command completions collisions', { collisions: reported.map(entry => entry.message).join(' · ') })
        else app.notify(reported.map(entry => entry.message).join(' · '), 'error')
      }
      try {
        ctx.logger.error(`tui-runner: ${message}`)
      } catch {
        // The cordis logger must not block the submission path.
      }
      try {
        installCompletions(entries, { display: 'none', ...options })
      } catch {
        // Clearing the display is plain work: a failure here is a core bug,
        // not a contribution problem — leave the previous list in place.
      }
    }
  }
  const refreshCompletions = (): void => {
    installCompletionsContained(
      mergeRemoteVisibleHostCommands(clientCommandRows()),
      remoteDisplayOptions(authoritativeHostCatalog),
    )
  }
  refreshCompletions()

  /**
   * Register one TUI command plus its aliases (kimi parity: an alias is
   * another NAME of the same logical command). Every alias registers with
   * the host commands service — the shared handler by default, or its own
   * handler when the alias keeps a fast path (e.g. /resume's direct-resume
   * lookup) — so host dispatch, the completion catalog (aliases are
   * searchable: typing `resume` completes `/resume`) and the busy-Enter
   * gate all see it, while the command surface lists one logical command
   * and the docs mark the alias.
   * @param spec - the primary command; `aliases` register with the shared
   *   handler unless `aliasHandlers` overrides one.
   */
  const registerTuiCommand: RegisterTuiCommand = (spec): void => {
    registerTuiCommandWithAliases(registerOne, spec)
  }

  // ── Built-in command registration order (FROZEN) ─────────────────────────
  // Domain definitions live in `src/tui/commands/*.ts`; this coordinator owns the
  // single registration/catalog state machine and calls each registrar at its
  // exact historical position. Do not reorder by module grouping: aliases and
  // the frozen registration sequence depend on it.
  /**
   * PR4-B2-A: the renderer-neutral notice entries the B2-A command handlers
   * use.
   *
   * `notify` IS the existing surface notice sink (`CommandSurfaceDeps.notify`
   * threaded in by the composition root): on PiTui it is the long-standing
   * `app.notify` route, on the TSP renderer the current surface's own Dock. It
   * REPLACES those handlers' direct `app.notify` calls, which would dereference
   * a `TuiApp` that does not exist on a non-PiTui renderer.
   *
   * `notifyOutcome` adds the ONE missing feedback for the other B2-A commands:
   * a TSP renderer presents no PiTui command card, and the Remote Client-command
   * registry appends no `command/run` row either, so a CONFIRMED SUCCESS would
   * otherwise leave no visible line. Refusal/cancellation/indeterminate outcomes
   * are deliberately NOT re-notified for those commands — they already have an
   * owner (the Direct command card, the controller's local-command error notice,
   * or the handler's own inline `notify`). Only a Direct PiTui command card
   * suppresses this existing success notice.
   *
   * The `/title`/`/rename` entries are split by the outcome they carry, because
   * their base behavior differs, and each mount has exactly ONE visible owner
   * (see `titleRefusalNoticeOwner`):
   *
   * - `notifyTitleRefusal` publishes only where the HANDLER is the refusal's
   *   owner — the PiTui surface beside the Direct command-result card. On the
   *   TSP Direct mount the card carries the text; on the card-less Client route
   *   the submission settlement publishes the returned error instead.
   * - `notifyTitleSuccess` is a NEW line (the base handler reported a successful
   *   title write only through the card). It publishes only where no card exists
   *   AND no PiTui presentation is mounted (the TSP client-command path), so
   *   PiTui keeps its previous silence and the TSP Direct mount stays
   *   card-owned.
   */
  const notify: (text: string, kind?: 'info' | 'error') => void =
    presentation?.notify ?? ((text, kind) => { app?.notify(text, kind) })
  const notifyOutcome = (text: string, kind: 'info' | 'error' = 'info'): void => {
    notify(text, kind)
  }
  const notifyTitleRefusal = (text: string): void => {
    // Without the internal presentation seam (legacy/test compositions) the
    // handler keeps its pre-B2-A notice behavior.
    if ((presentation?.titleRefusalNoticeOwner ?? 'handler') !== 'handler') return
    notify(text, 'error')
  }
  const notifyTitleSuccess = (text: string): void => {
    if (presentation?.titleSuccessNoticeVisible !== true) return
    notify(text, 'info')
  }
  registerExitCommand({ runner, registerTuiCommand })
  // M4 PR4: the manual split-Client reload, registered immediately after the
  // exit pair at its frozen position. It is a bare Client-local command: no
  // alias, no `input` schema, no keybinding and no Host RPC. The draft
  // disposition is always `suppressed` — the refusals are reported by the
  // handler's own notice and the command line must never be restored into the
  // editor (that would also turn the next reload attempt into a draft-text
  // refusal).
  registerReloadClientCommand({ runner, registerTuiCommand, recordCommandDraftDisposition })

  const settingsCommands = createSettingsCommands({
    runner,
    app: app as TuiApp,
    registerOne,
    registerTuiCommand,
    detach,
    recordExtensionError,
    clearExtensionError,
    captureExtensionHealthRef,
  })
  settingsCommands.registerSettings()

  // M5-W PR-C / PR-A: the ONE Split-Client Web frontend control entry,
  // immediately after Settings. It is sessionless/local (see
  // domain/command/policy.ts) and takes ONE optional native TSP presenter;
  // every read/write stays here. On the PiTui renderer `/web` is a typed deep
  // link into the ONE `Settings · Host · Web UI` page (same lease, no second
  // overlay), so the Settings registrar supplies that entry.
  createWebAccessCommands({
    runner,
    app: app as TuiApp | undefined,
    notify,
    registerOne,
    openSettings: () => settingsCommands.openWebUiWorkspace(),
    ...(webPresentation === undefined ? {} : { webPresentation }),
  }).registerWeb()

  // PO-5E / PR-B: the ONE Split-Client ACP listener control entry, immediately
  // after `/web`. It is sessionless/local (see domain/command/policy.ts) and
  // takes ONE optional native TSP presenter, which keeps its read/action
  // request in this command. On the PiTui renderer `/acp` is a typed deep link
  // into the ONE `Settings · Host · ACP access` page (same lease, no second
  // overlay), so the Settings registrar supplies that entry and the page's own
  // port/writer factories own the Host reads and writes.
  createAcpAccessCommands({
    runner,
    app: app as TuiApp | undefined,
    notify,
    registerOne,
    openSettings: () => settingsCommands.openAcpAccessWorkspace(),
    ...(acpPresentation === undefined ? {} : { acpPresentation }),
  }).registerAcp()

  settingsCommands.registerFooter()
  settingsCommands.registerDisplay()
  settingsCommands.registerFocus()

  const sessionCommands = createSessionCommands({
    runner,
    app: app as TuiApp,
    registerOne,
    registerTuiCommand,
    recordCommandDraftDisposition,
    newSessionId,
    notify,
    notifyTitleRefusal,
    notifyTitleSuccess,
  })
  sessionCommands.registerSessions()

  /**
   * Split a skill invocation's trailing input into the skill name and its
   * arguments: the first whitespace-bounded token is the name (the public
   * skill-name grammar), everything after it the arguments. Used by the
   * per-skill wrappers and `/skill`, so `/name args` never looks up a name
   * containing the whole rest of the line.
   * @param raw - the invocation's rawInput ('' for a bare command).
   * @returns the name token ('' when the input is blank) plus the args.
   */
  const splitSkillLine = (raw: string): [string, ...string[]] => {
    const trimmed = raw.trimStart()
    const space = trimmed.search(/\s/)
    if (space === -1) return [trimmed.trim(), ...[]]
    return [trimmed.slice(0, space).trim(), trimmed.slice(space).trimStart()]
  }

  /**
   * The execution boundary for loading one skill into the live session;
   * shared by /skill and the per-skill slash commands. The Host owns skill
   * body resolution and the invocation-policy check through its pre-step
   * loader; the Client sends the literal `/name` line (with arguments
   * verbatim) through the semantic writer and shared prepared-input pipeline.
   * @param scope - the captured owner identity at the caller's resolution
   *   boundary; every await below re-fences against it.
   * @param delivery - the delivery mode the caller's boundary resolved for
   *   this gesture, or undefined when no TUI submission launched it.
   */
  const loadSkill = async (
    scope: LiveSessionScope,
    name: string,
    args = '',
    signal: AbortSignal = runner.signal,
    delivery: SubmitDelivery | undefined,
    commandId?: string,
  ): Promise<{ kind: 'success'; text: string } | { kind: 'error'; text: string }> => {
    // M4 PR4 (RFL-006): an accepted skill invocation holds the ONE
    // accepted-write lifetime from its synchronous entry through the actual
    // writer settlement, so a manual Client reload cannot cancel the
    // picker-detached preparation window. The same finally covers every
    // refusal/error/cancellation/stale exit; the typed/wrapper FIFO turn
    // remains the second (overlapping) layer.
    const endClientWrite = runner.beginClientWrite()
    try {
      const skillSignal = signal === runner.signal ? runner.signal : AbortSignal.any([runner.signal, signal])
      skillSignal.throwIfAborted()
      // A user-explicit skill invocation is a PLAIN user message whose leading
      // `/name` line the Host recognizes — the user's own words (including any
      // `/name args` the wrapper was invoked with) always travel as the
      // original text, and the Host's pre-step loads and injects the body.
      const line = args.trim() === '' ? '/' + name : '/' + name + ' ' + args.trimStart()
      // A Side-scoped skill failure restores into that Side's own parked draft
      // slot even if the Side was archived/switched away meanwhile; it must
      // never write the invocation into the replacement Main editor.
      const sideAtStart = runner.activeSide?.()
      const sideTarget = sideAtStart !== undefined && sideAtStart.sideSessionId === scope.sessionId
        ? sideAtStart
        : undefined
      const restoreSkillLine = (): string => {
        if (sideTarget !== undefined) {
          const liveApp = runner.app
          if (liveApp === undefined) return line
          const merged = mergeDraft(liveApp.getSideDraft(sideTarget.sideSessionId), line)
          liveApp.setSideDraft(sideTarget.sideSessionId, merged)
          return merged
        }
        const liveApp = app as TuiApp
        const merged = mergeDraft(liveApp.getDraft(), line)
        liveApp.setEditorText(merged)
        return merged
      }
      // The skill invocation is an AGENT-FACING prompt: build its message
      // through the shared prepared-input pipeline so an image-bearing
      // `/skill [image #1 ...]` line is a real multimodal prompt, exactly
      // like a plain prompt (review finding 4). The referenced drafts are
      // pinned across the WHOLE invocation — the async prepare, the write
      // and the draft consumption — so a concurrent /image prune can never
      // delete images this invocation is still admitting (review finding 1).
      // Acquire the pin HERE, immediately before the `try` that owns its release:
      // every earlier step is synchronous, so a throw above can no longer strand
      // the pin and permanently block pruning of the referenced drafts.
      const releasePin = pinDraftAttachments(line, runner.imageStore, runner.fileStore)
      // The delivery payload the session writer receives: the writer's
      // serializer requires the PreparedPrompt built by the SAME transport-aware
      // preparation the ordinary submission uses.
      let deliveryMessage: unknown
      try {
        // A transition ALREADY pending when this invocation is about to enter the
        // writer is refused by the admission itself (draft restored by the catch
        // below). Once the writer owns the barrier, a transition that starts LATER
        // MUST wait for this writer to drain — `SessionOperationBarrier`'s
        // writer-first contract — so there is deliberately NO transition re-check
        // inside the section (a re-check would let a later transition cancel a
        // writer that started first).
        // The whole image admission + commit runs inside the operation barrier
        // (transition drain) and, when the invocation references an image draft,
        // inside the SAME per-Agent serialization window as a `/model` selection
        // (rc.2 `serializeImageAdmission`): a concurrent model switch can never
        // change the model between the image capability check and the commit.
        const admission = await runner.withWriter(scope, () =>
          runner.withPromptAdmission(scope, line, async (): Promise<
            | { readonly kind: 'stale' }
            | { readonly kind: 'written'; readonly outcome: Awaited<ReturnType<typeof runner.sessionWriter.prompt>> | undefined }
          > => {
            skillSignal.throwIfAborted()
            if (!runner.isSessionScopeCurrent(scope)) return { kind: 'stale' }
            deliveryMessage = await runner.prepareTransportMessage(line, commandId ?? `skill-${name}`, scope.sessionId)
            skillSignal.throwIfAborted()
            if (!runner.isSessionScopeCurrent(scope)) return { kind: 'stale' }
            // Web parity (busyEnter): a skill invocation is an agent-facing
            // prompt — under the queue mode it QUEUES like a plain prompt
            // (web: session.prompt with the policy-resolved mode). The mode
            // was resolved ONCE at the gesture's own boundary and handed in;
            // re-deriving it here from the persisted preference would lose the
            // accelerated chord's opposite mode, which exists only in the
            // dispatch that resolved it.
            const mode = delivery === 'steer' ? 'steer' : 'queue'
            return { kind: 'written', outcome: await runner.sessionWriter.prompt(scope.sessionId, deliveryMessage, mode) }
          }))
        if (admission.kind === 'stale') return { kind: 'error', text: 'the session changed while loading the skill — try again' }
        const outcome = admission.outcome
        if (outcome === undefined) return { kind: 'error', text: 'the session changed while loading the skill — try again' }
        if (outcome.kind !== 'committed') {
          if (outcome.kind === 'indeterminate') { throw new IndeterminateSkillWriteError() }
          if (outcome.kind === 'cancelled') throw cancellationError('skill write cancelled')
          const message = outcome.kind === 'rejected' ? outcome.error.message : outcome.reason
          return { kind: 'error', text: message }
        }
      } catch (error) {
        if (error instanceof SessionArchivedAdmissionError) {
          // SB-3: nothing was written. Restore the exact invocation line and
          // state the archive fact; no retry is scheduled.
          restoreSkillLine()
          recordCommandDraftDisposition(commandId, 'restored')
          return { kind: 'error', text: sessionArchivedAdmissionNotice(error) }
        }
        if (error instanceof TransitionInProgressError) {
          const merged = restoreSkillLine()
          recordCommandDraftDisposition(commandId, 'restored')
          return { kind: 'error', text: merged === line
            ? 'a session transition is in progress — try again in a moment'
            : 'the draft changed while transitioning — review it before submitting again' }
        }
        // A stale capture is refused at the writer admission (BEFORE the task
        // body) with its OWN signal — never the frozen-transition refusal. It
        // takes the same user-visible stale path as the in-task scope checks.
        if (error instanceof SessionScopeSupersededError) {
          return { kind: 'error', text: 'the session changed while loading the skill — try again' }
        }
        throw error
      } finally {
        // The pin releases on EVERY exit — including a synchronous steer
        // throw (review finding: a leaked pin would block pruning and eat
        // draft capacity forever).
        releasePin()
      }
      // The invocation COMMITTED: consume the image drafts it referenced (the
      // prepared message holds the durable refs now; a concurrent intake's newer
      // draft survives — review finding).
      consumeDraftAttachments(line, runner.imageStore, runner.fileStore)
      return { kind: 'success', text: 'skill ' + name + ' loaded' }
    } finally {
      endClientWrite()
    }
  }

  /**
   * Synchronously replace every direct skill wrapper from a snapshot. Pure
   * install: no catalog fetch, no await — the callers (the initial snapshot
   * commit, the live refresh, the coordinator) provide the data. The target
   * set is computed FIRST (Client registry minus the wrappers this surface
   * owns), then the old wrappers are disposed and the new ones registered in
   * one synchronous commit.
   * @param skills - the human-invocable summaries to install.
   * @returns the number of wrappers installed.
   */
  const replaceSkillCommands = (skills: readonly HumanSkillSummary[]): number => {
    // Own wrapper names are excluded from the collision baseline: they are
    // about to be replaced, not external collisions.
    const owned = new Set(skillDisposers.keys())
    const taken = new Set<string>()
    for (const definition of clientCommands.list()) {
      if (!owned.has(definition.name)) taken.add(definition.name)
    }
    // §D3: the GENUINE HOST-ORIGIN names participate in the collision
    // baseline — a skill wrapper must never register over a live Host
    // command name.
    for (const name of hostOriginDescriptors.keys()) taken.add(name)
    for (const dispose of skillDisposers.values()) dispose()
    skillDisposers.clear()
    let count = 0
    for (const skill of skills) {
      // A colliding name (a built-in, a Host command or another plugin's
      // command) skips the slash command; the catalog picker still lists it.
      if (taken.has(skill.name)) continue
      try {
        const dispose = registerOne({
          name: skill.name,
          description: '[skill] ' + skill.description,
          // §1C-6 (whole-PR F4 sink): a per-skill wrapper CLAIMS its argued
          // line (`/name args` — everything after the name is the skill's
          // args), exactly like a Host skill command's leading input. Without
          // the descriptor the Client registry's exact-line admission rejects
          // the argued gesture at `execute()`, and the wrapper's own handler
          // never runs on the Remote branch (the line is swallowed instead of
          // delivered).
          input: { hint: '<args>' },
          // The handler captures ONLY the skill name; execution loads the
          // live scope and sends the literal `/name` line to the Host
          // pre-step. Trailing input (`/name args`) travels VERBATIM as the
          // invocation's arguments (web parity: the user's words stay on the
          // original line, never carved out or dropped — the wrapper's own
          // name is the skill name, everything after it is args).
          handler: async (invocation) => {
            // The FIRST synchronous statement: the submit boundary bound this
            // invocation's delivery mode for exactly this call stack (see
            // withDelivery). Everything below may await.
            const delivery = takeDelivery()
            const scope = await runner.requireLiveSessionScope()
            return loadSkill(scope, skill.name, invocation?.rawInput ?? '', invocation?.signal ?? runner.signal, delivery, invocation?.commandId)
          },
        })
        skillDisposers.set(skill.name, dispose)
        count += 1
      } catch {
        // Registration raced with another plugin; the picker still works.
      }
    }
    return count
  }
  /**
   * Install one whole snapshot on the surface in ONE synchronous commit:
   * replace the direct skill wrappers and merge the completions. No await
   * between the pieces, so a first input can never observe a half-installed
   * catalog. A FAILED skills provider keeps the current wrappers (transitions
   * or the previous catalog): a submitted skill name can never fall through to
   * a plain model message while the catalog is unavailable.
   */
  const installSurfaceSnapshot = (snapshot: SurfaceCatalogSnapshot): void => {
    // The snapshot's command rows ARE the Host authority (PR4 §D3).
    authoritativeHostCatalog = snapshot.commands
    deriveHostOriginDescriptors(snapshot.commands)
    // The display-admission gate moves BEFORE wrapper registration: a
    // synchronous reentrancy triggered by registration must already see this
    // target's Host rows as displayable.
    remoteHostDisplayActive = true
    const skillsFailed = snapshot.issues.some(issue => issue.provider === 'skills')
    if (!skillsFailed) replaceSkillCommands(snapshot.skills)
    // The inline skill lexicon follows the same success rule as the wrappers:
    // a FAILED or incomplete skills observation never replaces the current
    // lexicon (a target change already cleared it; a same-target refresh keeps
    // the last-good list — the coordinator's mergePartial already retained it
    // in `snapshot.skills`).
    if (!skillsFailed) currentSkillReferences = snapshot.skills
    // The display is the installed Host catalog plus the Client rows the Host
    // does not own, while the claims come from THIS snapshot's command rows —
    // a Client-only re-synthesis must never erase a Host claim.
    installCompletionsContained(
      mergeRemoteVisibleHostCommands(clientCommandRows()),
      { claimsFrom: snapshot.commands },
    )
  }
  /**
   * The revalidating transition (target/owner change): the previous target's
   * Host display rows are withdrawn (its claims stay as last-good dispatch
   * authority), and every old skill wrapper becomes a revalidating transition
   * command whose handler loads the literal `/name` line against the CURRENT
   * live scope. The names survive so an already-submitted skill command can
   * never become a plain model message mid-switch.
   */
  const enterCatalogTransition = (): void => {
    const names = [...skillDisposers.keys()]
    // The old target's Host rows are NOT display authority for the new one.
    // The authoritative catalog/claims stay (last-good dispatch authority),
    // but the eligibility gate closes until the new target's snapshot installs.
    remoteHostDisplayActive = false
    for (const dispose of skillDisposers.values()) dispose()
    skillDisposers.clear()
    // The inline skill lexicon clears with the target change: the new owner's
    // suggestions must never come from the old owner's catalog.
    currentSkillReferences = []
    for (const name of names) {
      try {
        const dispose = registerOne({
          name,
          description: `[skill: revalidating] ${name}`,
          // §1C-6 (whole-PR F4 sink): the revalidating transition claims its
          // argued line exactly like the direct wrapper — it accepts
          // `/name args` and forwards them to loadSkill, so the Client
          // registry's exact-line admission must accept it too.
          input: { hint: '<args>' },
          handler: async (invocation) => {
            // Captured before any await, exactly like the direct wrapper.
            const delivery = takeDelivery()
            const scope = await runner.requireLiveSessionScope()
            return loadSkill(scope, name, invocation?.rawInput ?? '', invocation?.signal ?? runner.signal, delivery, invocation?.commandId)
          },
        })
        skillDisposers.set(name, dispose)
      } catch {
        // Registration raced with another plugin; the picker still works.
      }
    }
    installCompletionsContained(
      mergeRemoteVisibleHostCommands(clientCommandRows()),
      remoteDisplayOptions(),
    )
  }
  /** The live→none archive clear: remove every installed skill wrapper and
   *  inline skill reference, withdraw the retired Host catalog/claims, and
   *  re-synthesize the completions from the remaining Client registrations.
   *  Pure local work — no Host read is issued. */
  const clearCatalogForSessionless = (): void => {
    for (const dispose of skillDisposers.values()) dispose()
    skillDisposers.clear()
    currentSkillReferences = []
    authoritativeHostCatalog = []
    deriveHostOriginDescriptors([])
    remoteHostDisplayActive = false
    installCompletionsContained(clientCommandRows(), { claimsFrom: [] })
  }
  /** Whether one command name is advertised by the CURRENT completion list
   * (the claim captured at submit time, before any session creation). */
  const wasAdvertised = (name: string): boolean => claims.has(name)
  /** The CURRENT host catalog's view of ONE parsed line (see
   * {@link HostCommandClaim}): `undefined` when the catalog does not RESOLVE
   * the name at all (a session-scoped command the standing view cannot see —
   * the command plane decides), `claimed: false` when it resolves the name
   * but this line is not an invocation (an argued line of an execute-kind
   * command: a bare token is claimed by every host command, an argued line
   * only by a `leadingInput` descriptor).
   * HOST AUTHORITY: a client command contribution never removes a name from
   * this catalog — upstream's candidate synthesis merges contributions with
   * the host catalog and FAILS LOUD on a collision instead of shadowing, so
   * a resolved host command always keeps its execution. A skill wrapper is a
   * thin agent-facing invocation (loadSkill builds the prompt), never a host
   * claim. */
  const hostClaimOf = (parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined => {
    // A TUI-owned skill wrapper is an agent-facing invocation — never a
    // Host-command claim (its `/name args` line still belongs to the command
    // PLANE through the LOCAL/skill ownership checks). §D3 Host-vs-wrapper
    // PRECEDENCE is decided separately by `hostOriginClaimOf` against the
    // GENUINE Host-origin descriptors, so a wrapper sharing a REAL Host name
    // can never shadow it (the registration side also refuses taken Host
    // names).
    if (skillDisposers.has(parsed.name)) return undefined
    const descriptor = claims.get(parsed.name)
    if (descriptor === undefined) return undefined
    if (!descriptor.leadingInput && (parsed.rawInput?.trim() ?? '') !== '') return { claimed: false }
    return { claimed: true, attachments: descriptor.attachments }
  }

  /**
   * The ONE Host-origin line authority (PR5 v2 §1C-4): the GENUINE
   * Host-origin descriptor view of ONE parsed line, never influenced by
   * Client descriptor synthesis (§1C-3).
   *
   *   `undefined`          — no genuine Host-origin command owns the name.
   *   `{ claimed: false }` — a genuine Host command owns the NAME but does
   *                          not claim THIS exact line (an execute-kind
   *                          descriptor with trailing input): the line is an
   *                          ordinary submission whose name is Host-reserved.
   *   `{ claimed: true, attachments }` — a genuine Host command owns the
   *                          name AND claims this exact line; `attachments`
   *                          is the HOST descriptor's own declaration.
   *
   * Routing (delivery, echo, attachments, the command plane, collisions)
   * must consume THIS primitive — never `hostClaimOf` (the advertised
   * union view) or `hostCatalogResolves` (raw registry membership).
   */
  const hostOriginClaimOf = (parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined => {
    // §1C-4 (review R7-3): the GENUINE Host-origin descriptor is consulted
    // FIRST. A live TUI skill wrapper must not erase a Host winner that was
    // installed LATER: the registration side refuses to mirror a name the
    // Host already owns, but the reverse order (wrapper first, then a plugin's
    // genuine Agent-scoped Host command) leaves the wrapper disposer live, so a
    // name-based wrapper shortcut would hide that Host winner forever. When no
    // genuine Host descriptor owns the name the lookup below is `undefined`
    // anyway, so the wrapper term is not needed here at all.
    const descriptor = hostOriginDescriptors.get(parsed.name)
    if (descriptor === undefined) return undefined
    if (!descriptor.leadingInput && (parsed.rawInput?.trim() ?? '') !== '') return { claimed: false }
    return { claimed: true, attachments: descriptor.attachments }
  }

  const skillsCommandDeps: SkillsCommandDeps = {
    runner,
    app: app as TuiApp,
    registerOne,
    detach,
    recordExtensionError,
    clearExtensionError,
    captureExtensionHealthRef,
    loadSkill,
    takeDelivery,
    splitSkillLine,
  }
  registerSkillCommand(skillsCommandDeps)



  registerReloadCommand(skillsCommandDeps)
  const modelCommands = createModelCommands({
    runner, app: app as TuiApp, registerOne, recordCommandDraftDisposition,
    notifyOutcome,
    ...(modelPresentation === undefined ? {} : { modelPresentation }),
    ...(presetPresentation === undefined ? {} : { presetPresentation }),
  })
  modelCommands.registerModel()

  sessionCommands.registerNew()

  // Mouse PR4: the registration RETURNS its own handler, so the TSP Tasks
  // status segment's UI entry below is the SAME function body the typed line
  // and the `/subagents` alias run — one Session admission, one Task Runtime.
  const openTasksBrowserUi = registerTasksCommand({ runner, registerTuiCommand })
  // `/queue` (PR-Q): the ONE per-occurrence pending-input manager. It sits
  // beside the other sessionless panel entries and is NOT a second queue
  // surface: the panel reads the existing pending-input projection and writes
  // through the existing `SessionWriter.updateQueue` port.
  registerQueueCommand({ runner, registerTuiCommand })
  registerWorktreeCommand({ runner, registerTuiCommand })

  // `/schedule` (S5-PR4): the ONE Host Schedule management entry. It sits
  // beside the other sessionless workspace entries and is NOT an alias of
  // `/tasks` (the Job/Subagent Task Center keeps its own semantics).
  registerScheduleCommand({
    openScheduleWorkspace: () => runner.openScheduleWorkspace(),
    registerTuiCommand,
  })

  // `/plugins` (P1-A / PR2): the canonical sessionless deep link into
  // `Settings → Plugins` (see `src/tui/commands/tasks.ts`). It takes the SAME
  // Settings workspace lease; no second Plugin screen exists.
  registerPluginsCommand({ openPluginsWorkspace: settingsCommands.openPluginsWorkspace, registerTuiCommand })

  // `/permission` is NOT registered here: dsh-permission-presets in the
  // base layer already registers it (text form: `/permission` shows the
  // current preset, `/permission <name>` switches). Registering it again
  // would throw "command already registered" and kill the TUI.
  // `/yolo` IS a TUI-owned alias: it delegates to the official command line,
  // so the switch takes the exact official path (sandbox + live approval
  // writer + the injected policy-change model message + the preset log).
  modelCommands.registerYolo()

  modelCommands.registerPreset()

  const sideCommands = createSideCommands({ runner, registerTuiCommand })
  sideCommands.registerSide()
  sideCommands.registerBack()

  sessionCommands.registerSearch()


  sessionCommands.registerTitle()

  const artifactCommands = createArtifactsCommands({
    runner,
    app,
    // Image UX PR3-B: the renderer-neutral live composer seam. The historical
    // PiTui/headless call sites (no presentation object) keep the mounted app
    // as their composer; a production TSP assembly must supply the real one.
    composer: presentation?.composer ?? (() => app),
    registerOne,
    registerTuiCommand,
    detach,
    notifyOutcome,
  })
  artifactCommands.registerCopy()


  artifactCommands.registerAttach()

  // The INLINE completion route stages through the SAME intake. The stager is
  // installed on the surface that owns the editor: the mounted PiTui app (its
  // undoable in-place edit and seat fence), or — TSP I-D — the mounted TSP
  // renderer through its one narrow install seam. One stager, one intake, one
  // installation site; an assembly with neither surface installs nothing.
  const inlineAttachmentStager = artifactCommands.inlineAttachmentStager()
  if (app !== undefined) app.setInlineAttachmentStager(inlineAttachmentStager)
  else presentation?.installTspInlineAttachmentStager?.(inlineAttachmentStager)

  // Image UX PR2: `/view-image` is a PiTui-local product surface (it lists the
  // CURRENTLY MOUNTED transcript window and opens the PiTui Viewer), so it is
  // registered ONLY where a PiTui `TuiApp` is mounted — the TSP read-only mount
  // exposes no fake command gallery. Its sessionless/local policy entries make
  // the static classification agree with this live registration.
  if (app !== undefined) artifactCommands.registerViewImage()

  artifactCommands.registerExport()

  artifactCommands.registerTranscript()

  // Delivered files (PR1): a PiTui-local product surface (the mounted app's ONE
  // managed overlay over the CURRENT display subject's catalog), so it is
  // registered ONLY where a PiTui `TuiApp` is mounted. Its sessionless/local
  // policy entries make the static classification agree with this live
  // registration.
  if (app !== undefined) artifactCommands.registerDeliverables()

  // Action Cards (Phase 2 PR1): PiTui-local `/card` entry and overlay over
  // the official Action Cards projection / Remote port. Registered only with
  // a mounted PiTui app; TSP keeps no fake Action Cards UI.
  if (app !== undefined) {
    registerActionCardsCommand({
      app: app as TuiApp,
      openPluginsWorkspace: settingsCommands.openPluginsWorkspace,
      registerTuiCommand,
    })
  }

  // Session auto-resume (Phase 3B PR2): the optional official Host namespace
  // projected through the semantic port into the ONE PiTui decision overlay.
  // Registered only with a mounted PiTui app; TSP keeps no fake overlay UI.
  if (app !== undefined) {
    registerAutoResumeCommand({
      app: app as TuiApp,
      runner,
      notify,
      registerTuiCommand,
    })
  }

  // Session terminals (Phase 3B PR3): the PiTui-only `/terminals` overlay over
  // the shared Host terminal controller semantic port.
  if (app !== undefined) {
    registerTerminalsCommand({
      openTerminals: () => runner.openTerminalsHub?.() ?? { kind: 'error', text: 'Session Hub is unavailable.' },
      registerTuiCommand,
    })
  }

  sessionCommands.registerFork()

  sessionCommands.registerRewind()

  const authCommands = createAuthCommands({
    runner,
    registerOne,
    openAuthWorkspace: settingsCommands.openAuthWorkspace,
  })
  authCommands.registerLogin()

  authCommands.registerLogout()

  // M4: the keybinding command. Bare /keybindings opens the action-first
  // Keyboard Shortcuts Editor; conflicts/reload/reset remain read-only or
  // explicit diagnostics seams and persist only through the settings port.
  settingsCommands.registerKeybindings()

  // All TUI commands are registered now. The initial snapshot (when one was
  // prefetched before the TUI mounted) installs SYNCHRONOUSLY here: no
  // detached refresh, no await — the first input can never beat it. Without
  // a snapshot the plain completion refresh runs as before, and the per-skill
  // commands wait for the first live session's coordinator refresh or /reload.
  if (initial?.snapshot !== undefined) {
    installSurfaceSnapshot(initial.snapshot)
  } else if (initial?.skills !== undefined) {
    // Cold standing-scope skills (deferred start): wrappers + completion merge
    // in one synchronous commit.
    replaceSkillCommands(initial.skills.skills)
    currentSkillReferences = initial.skills.skills
    installCompletionsContained(clientCommandRows())
  } else {
    refreshCompletions()
  }
  return {
    /** The claim test for the dispatch: is /name advertised right now? */
    wasAdvertised,
    /** The host catalog's view of ONE parsed line (see
     * {@link HostCommandClaim}): the name is advertised by the completion list
     * and owned by neither the TUI as a skill wrapper nor an extension
     * contribution (the dispatch caller excludes TUI-local commands itself via
     * LOCAL_COMMANDS). */
    hostClaimOf,
    hostOriginClaimOf,
    /** §D3 precedence discriminator: whether a GENUINE HOST-ORIGIN command
     *  (the authoritative Host catalog — never raw registry membership, never
     *  the claim-set union) resolves one slash name. A same-named TUI built-in
     *  or skill wrapper must never shadow a resolved Host command. */
    hostCatalogResolves: (name: string): boolean =>
      hostOriginDescriptors.has(name),
    /** Whether one slash name is a LIVE TUI-owned skill wrapper (the
     * revalidating transition wrappers included). */
    isSkillWrapper: (name: string): boolean => skillDisposers.has(name),
    /** One synchronous catalog commit (the coordinator's install hook). */
    installSnapshot: (snapshot: SurfaceCatalogSnapshot): void => installSurfaceSnapshot(snapshot),
    refreshCommandCompletions: (): void => refreshCompletions(),
    /** The revalidating transition (the coordinator's target-change hook). */
    enterTransition: (): void => enterCatalogTransition(),
    clearCatalogForSessionless,
    withDelivery,
    // PR-C (TSP-7): the narrow UI entry over the SAME registered `/model`
    // handler. The registrars object is captured ONCE here — the closure owns
    // the command identity — and the caller receives only this method, never
    // the whole registrar surface.
    openModelPicker: (entry: 'models' | 'effort'): Promise<CommandResult> => modelCommands.openModel(entry),
    // TSP-7 PR-G: the quick presentation of the SAME registered handler,
    // minted from the SAME registrar instance — no second command, no second
    // catalog owner.
    openModelQuick: (): Promise<CommandResult> => modelCommands.openModelQuick(),
    // TSP-7 Welcome D: the narrow argument-free UI entry over the SAME
    // registered `/sessions` body — the Welcome screen's only action.
    openSessionBrowser: (scope): Promise<CommandResult> => sessionCommands.openSessions(scope),
    // Mouse PR4: the TSP native Tasks status segment's ONLY business entry —
    // the `/tasks` registration's own handler.
    openTasksBrowserUi,
    takeCommandDraftDisposition: (commandId?: string): CommandDraftDisposition | undefined => {
      if (commandId !== undefined) {
        const disposition = commandDraftDispositions.get(commandId)
        commandDraftDispositions.delete(commandId)
        return disposition
      }
      const pending = commandDraftDispositions.entries().next()
      if (pending.done) return undefined
      commandDraftDispositions.delete(pending.value[0])
      return pending.value[1]
    },
  }
}
