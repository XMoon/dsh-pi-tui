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
 * - the Client-first registration seam + Direct compatibility-mirror
 *   provenance, the catalog/claims/collision state machine, completion
 *   synthesis and the single `commands/change` listener;
 * - the dynamic human-skill wrappers (`replaceSkillCommands`, `loadSkill`, the
 *   skill disposers, snapshot install and transition revalidation) — the
 *   static `/skill` and `/reload` definitions live in
 *   `src/tui/commands/skills.ts`;
 * - the draft-disposition side channel and the submit-resolved delivery
 *   binding shared by the skill paths.
 *
 * `registerTuiCommands()` calls every domain registrar at its frozen position
 * in the built-in registration sequence (changing that interleaving changes the
 * synchronous `commands/change` behavior); the domain modules never register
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
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { renderSkillContent } from '@deepseek-ai/dsh-skill'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult, CommandDescriptor, CommandDefinition } from '@deepseek-ai/dsh-commands'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands'
import { TransitionInProgressError } from './app/session/operation-barrier.ts'
import { SessionArchivedAdmissionError, sessionArchivedAdmissionNotice } from './app/session/archive-admission.ts'
import { SessionScopeSupersededError, type LiveSessionScope, type SessionScope } from './app/session/scope.ts'
import type { WorkspaceNextIntentOwner } from './app/session/workspace-next-intent.ts'
import type { SessionSwitchOutcome } from './app/session/runtime.ts'
import type { NavigationIntent } from './app/session/transition.ts'
import type { ClientReloadProcessRefusal, ProfileDaemonAdminPort } from './app/application-runtime.ts'
import type { ClientReloadRefusal } from './app/remote-process/client-reload-safety.ts'
import type { DefaultIntentRecord } from './app/command/model-default-intent.ts'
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
import { SupersededReadError } from './runtime/read-error.ts'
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
import type { SkillDefinitionResult } from './runtime/catalog-port.ts'
import type { ConfigPort } from './runtime/config-port.ts'
import type { HostFilePort, HostFileScope } from './runtime/host-file-port.ts'
import type { WebAccessPort } from './runtime/web-access-port.ts'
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
import { isUserInvocableSkill, type HumanSkillCatalog, type HumanSkillSummary } from './domain/catalog/skill.ts'
import { registerExitCommand, registerReloadClientCommand } from './tui/commands/utility.ts'
import { registerPluginsCommand, registerTasksCommand } from './tui/commands/tasks.ts'
import { registerScheduleCommand } from './tui/commands/schedule.ts'
import { registerQueueCommand } from './tui/commands/queue.ts'
import { createModelCommands } from './tui/commands/models.ts'
import type { ModelPresentation } from './app/command/model-presentation.ts'
import type { WebAccessPresentation } from './app/command/web-access-presentation.ts'
import type { AcpAccessPresentation } from './app/command/acp-access-presentation.ts'
import type { PresetPresentation } from './app/command/preset-presentation.ts'
import type { SessionBrowserPresentation } from './app/command/session-browser-presentation.ts'
import { registerReloadCommand, registerSkillCommand, type SkillsCommandDeps } from './tui/commands/skills.ts'
import { createArtifactsCommands } from './tui/commands/artifacts.ts'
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


/** The minimal commands-registry surface the TUI command surface needs
 * (migration M1.11): registration + listing. This is a runner ASSEMBLY
 * dependency for the TUI's own registrations — never a Host backend
 * capability (the /yolo permission switch no longer reaches a commands
 * service; it goes through the config port). */
export interface CommandRegistryLike {
  register(definition: CommandDefinition): () => void
  list(agent?: unknown): readonly CommandDescriptor[]
}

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


/** One default-intent operation's ownership record: the id is the settle
 *  authority (an older operation settling must never clear or restore a
 *  newer operation's pending intent), the selection is the intent value. */
export type { DefaultIntentRecord } from './app/command/model-default-intent.ts'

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
  /** The Client-root archive/membership observation (SB-3). The Browser borrows
   *  its snapshot; the writer/answer admission reads it as the ONE local
   *  archive fact. Never a second registry or a Host write. */
  readonly workspaceArchive?: import('./app/session/workspace-archive-observation.ts').WorkspaceArchiveObservation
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
   * current Agent; with deferred start it holds only the sessionless
   * optimistic choice and never gets installed into an Agent context.
   */
  readonly selected: SelectionRef<ModelSelection>
  /** Legacy/display facade: the newest SESSIONLESS `/model` intent (pending or
   * unresolved) falling back to the persisted global default. A fresh create
   * NEVER seeds from it — the Direct adapter captures the persisted Host default
   * at admission, and a failed/ambiguous intent is never seeded (v2 §0.8.4).
   * Distinct from {@link selected}: it never exposes a live Session's local
   * choice. Retained for the footer/legacy facade and tests. */
  defaultSelection(): ModelSelection | undefined
  /** The newest SESSIONLESS `/model` intent (pending or unresolved), or
   * undefined when no sessionless commit happened this run. A fresh create
   * never seeds from it (it reads the persisted Host default). */
  readonly defaultIntent: ModelSelection | undefined
  /** The current default-intent OWNERSHIP record (id + selection), or
   * undefined when no intent is active. The id is the operation's settle
   * authority: an older /model operation settling must never clear or
   * restore a NEWER operation's pending intent. */
  readonly defaultIntentRecord: DefaultIntentRecord | undefined
  /** Record a NEW default-intent operation (allocates a fresh ownership id
   * and links the previous operation as ancestry). The Session selection is
   * NEVER written through this seam: the catalog port commits it after the
   * durable append succeeds. */
  setDefaultIntent(selection: ModelSelection | undefined): void
  /** Report one operation's save outcome to the intent state machine. The
   * machine decides whether the intent clears (committed), walks the
   * ancestry back to the nearest still-PENDING ancestor, retains the nearest
   * UNRESOLVED ancestor (an ambiguous write still needs a Host read), or
   * clears on committed — the caller never restores or settles the intent
   * itself. */
  settleIntent(id: number, outcome: 'committed' | 'failed' | 'unresolved'): void
  /** Reconcile an UNRESOLVED sessionless default intent against an
   *  authoritative Host read (v2 §0.3.2): the persisted default either carries
   *  the choice (committed) or proves it did not land (clear). Never guesses. */
  reconcileDefaultIntent(persisted: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined): void
  /** Await EVERY in-flight sessionless `/model` global-default write (each
   * includes its own fenced correction) so a fresh create observes the settled
   * newest Host default instead of racing it. Aborts as soon as the lifetime
   * signal aborts, so a hung Host save can never block first creation past
   * shutdown. */
  awaitPendingDefaultWrite(signal?: AbortSignal): Promise<void>
  /** TRUE while the SAME barrier holds any real in-flight sessionless default
   *  write. The Remote sessionless `/model` apply reads only this narrow
   *  pending fact to refuse a second write; Direct keeps its overlapping-write
   *  contract and never consults it. Optional only for narrow command fixtures;
   *  the production surface facade always forwards it. */
  modelDefaultWritePending?(): boolean
  /** Register one sessionless `/model` global-default write. The barrier
   * tracks ALL of them: an older write can still be settling (and re-asserting
   * the newest committed value) after a newer one resolved. */
  trackDefaultWrite(write: Promise<unknown>): void
  /** The newest default-write settle: 'committed' (the persisted default
   * carries the choice), 'failed' (the UI walks back; a failed choice is NEVER
   * seeded into a create, v2 §0.8.4), 'unresolved' (dispatched but unprovable —
   * keep the explicit unresolved state until a Host read, v2 §0.3.2), or
   * undefined while pending. */
  readonly defaultIntentOutcome: 'committed' | 'failed' | 'unresolved' | undefined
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
  /** The minimal commands registry for the TUI's OWN registrations
   * (migration M1.11) — a runner assembly dependency, not a Host
   * capability. On the Remote branch (PR4 §D2) this is `undefined` and the
   * TUI's OWN definitions register into {@link clientCommands} instead;
   * Direct keeps the Host registration so the in-process dispatch surface
   * (busy-Enter, sessionless execution) is unchanged. */
  readonly commandRegistry: CommandRegistryLike | undefined
  /** The Client-owned command registry (M3-4 PR4 §D2): every TUI built-in
   *  and dynamic skill-wrapper definition registers here FIRST. On Direct
   *  the same definitions additionally register into the Host commands
   *  service (compatibility: the in-process dispatch stays identical); on
   *  Remote ONLY this registry holds them — the Host service never receives
   *  a TUI callback. */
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
   * Prepare one draft text as an immutable UserMessage — the SAME pipeline
   * the submit/steer paths use (placeholder expansion, capability gate,
   * batched admission). Skill invocations build their message through this
   * so an image-bearing `/skill ...` line is a real multimodal prompt
   * (review finding 4).
   */
  prepareDraftMessage(text: string): Promise<import('@deepseek-ai/dsh-llm').UserMessage>
  /**
   * The TRANSPORT-AWARE prepared-prompt builder (PR4 review round: the Remote
   * branch's session writer requires the serializer's PreparedPrompt — a raw
   * UserMessage fails its preflight with "no prepared prompt snapshot"). Wired
   * on Remote to the SAME builder the ordinary submission path uses
   * (`prepareRemotePrompt`), so a skill gesture is delivered exactly like a
   * plain prompt; absent on Direct, where `prepareDraftMessage` stays
   * authoritative.
   */
  prepareTransportMessage?(text: string, requestId: string): Promise<unknown>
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
   * The unified session-transition transaction: the old session is flushed
   * BEFORE the child is created, the commit is a synchronous critical
   * section, and once `create` succeeds the child is published — there is
   * NO failure path afterwards that may be interpreted as "the child never
   * happened" (dsh has no durable rollback; `dispose()` stops an agent but
   * never deletes a persisted session). Callers create their child INSIDE
   * this transaction and must run it inside {@link withSessionTransition}.
   */
  transitionTo<T>(steps: {
    /** The child's pre-generated session identity. */
    target: { id: string; header?: { cwd?: string } }
    prepare?: () => Promise<void> | void
    /** See `TransitionSteps.onOldOwnerQuiesced`. */
    onOldOwnerQuiesced?: () => void
    create: () => Promise<T>
  }): Promise<{ ok: true; next: T } | { ok: false; message: string; error?: unknown }>
  /** Remote explicit New commits only the Host-returned identity, so no
   * candidate-owned opening id is supplied. */
  transitionToActualId?<T>(steps: {
    target: { header?: { cwd?: string } }
    prepare?: () => Promise<void> | void
    onOldOwnerQuiesced?: () => void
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
  /** The preset chosen with /preset while no session exists yet; the next
   * session composes on it (run-local, ahead of launchPreset/default). */
  pendingPreset: string | undefined
  /** The effective preset id for COLD (sessionless) reads: the run-local
   * pending override ahead of the launch-time --preset (the SAME precedence
   * the runner's ensureSession uses); undefined = the saved/default preset
   * applies. */
  readonly effectivePresetId: string | undefined
  /**
   * The scoped command view of the CURRENT surface: the live Session's
   * effective view (global + its scoped shadows) when one exists, else the
   * global layer. A synchronous current read (display/collision baseline),
   * never a fence.
   */
  listScopedCommands(): readonly SurfaceCommandSummary[]
  /** Resolve ONE skill definition of the exact owner the scope pins: validated
   *  BEFORE the dispatch and again after the read settles. A stale scope throws
   *  {@link SupersededReadError}. */
  resolveScopedSkill(scope: LiveSessionScope, name: string): Promise<SkillDefinitionResult>
  /** Whether the Host's skill pre-step loads the body for the exact owner the
   *  scope pins: validated BEFORE the synchronous read. A stale scope throws
   *  {@link SupersededReadError}. */
  hostLoadsSkillBody(scope: LiveSessionScope): boolean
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
   * The pinned Session's last assistant-message text ('' when the message
   * carries no text block), or `undefined` when there is none. Async since
   * M3-4 PR4 §D5: the Remote branch pages loadOlder until the newest
   * durable assistant message is inside the window. A stale scope throws
   * {@link SupersededReadError}.
   */
  lastAssistantText(scope: LiveSessionScope, signal?: AbortSignal): Promise<string | undefined>
  /** Refresh the LIVE Session's scoped catalog through the coordinator. The
   *  scope is validated at the SYNC admission (the exact owner is captured
   *  there) and again after the read settles; a stale scope throws
   *  {@link SupersededReadError}. Accepts a sessionless-capable capture so
   *  /preset's live branch can pass the scope it fences with. */
  refreshSessionCatalog(scope: SessionScope, source: CatalogRefreshSource): Promise<CatalogRefreshOutcome>
  /** Refresh the sessionless STANDING catalog of `presetId` (undefined = the
   *  deployment default) through the coordinator. */
  refreshStandingCatalog(presetId: string | undefined, source: CatalogRefreshSource): Promise<CatalogRefreshOutcome>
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
  /** PR D2: the explicit About/status context force — measures NOW through
   * the runner's context coordinator (mark dirty + semantic SessionReader),
   * repaints the footer cheaply, and returns the fresh (or last-good)
   * value for the panel. Panel and footer share ONE cached measurement —
   * a caller SHOULD prefer this over a direct sessionReader read (which
   * would bypass the cache and could duplicate an in-flight measurement).
   * Optional: stubs without the coordinator fall back to a direct
   * sessionReader read. */
  forceContextMeasurement?(): number | undefined
  /**
   * C3: the explicit force with its OBSERVATION — the SAME coordinator
   * measurement as {@link forceContextMeasurement}, plus the attempt's own
   * classification (`fresh` / `last-known` / `unavailable`). REQUIRED: the
   * About projection must never relabel a cached value as a fresh read.
   */
  forceContextMeasurementResult(): import('./domain/status/context-measurement.ts').ContextMeasureResult
  /**
   * C3: the selected backend kind (the composition's `CommandSurfaceDeps
   * .backend.kind`), as a read-only fact of the About/runtime projection.
   * REQUIRED: the backend is the composition's explicit selection, never a
   * guessed one from optional fields.
   */
  readonly backendKind: 'direct' | 'remote'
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
  recordBackendExitTransition?(transition: 'daemon-to-direct' | undefined): void
  /**
   * C3 (owner ruling on RFL-A-017): the ONE session-scope invalidation
   * trigger — the SessionOwnershipCore's payload-less owner/generation
   * notification, forwarded unchanged. It fires after every successful
   * owner publication AND every generation bump, so a scope-identity change
   * can never be silenced by the StatusStore's content-equality suppression.
   * REQUIRED and narrow: no alternate observer and no polling.
   */
  subscribeSessionScopeInvalidation(listener: () => void): () => void
  /** Shared with prompt assembly; settings changes take effect on the next step. */
  readonly progressUpdatesState: ProgressUpdatesState
  /** Shared with prompt assembly; settings changes take effect on the next step. */
  readonly responseStyleState: ResponseStyleState
  /** Shared with prompt assembly; settings changes take effect on the next step. */
  readonly gitAttributionState: GitAttributionState
  /** The canonical display preset (the authoritative runtime state). */
  displayPreset?(): DisplayPreset
  /** Apply a canonical display preset through the shared setter. */
  setDisplayPreset?(preset: DisplayPreset): DisplayPresetApplyResult
  /** M6 PR-C C3: fired after a display-preset mutation whose local state
   * update bypassed the shared `settings.setDisplayPreset` seam (the Settings
   * workspace commit path applies through the app directly). The Split-Client
   * presence owner re-projects the new view to the Host. */
  onDisplayPresetMutated?(): void
  /** @deprecated Compatibility facade for existing command-only callers. */
  focusEnabled(): boolean
  /** @deprecated Compatibility facade; production commands use setDisplayPreset. */
  setFocusMode(enabled: boolean): void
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
   * outside this FIFO; only its current visible adoption and Direct retirement
   * handoff use the gate. Re-entering the gate from inside a task is refused
   * loudly (it would deadlock).
   *
   * `navigation` marks a USER NAVIGATION intent (`/new`, a selected-session
   * switch): the caller captures `runner.captureSessionScope()` synchronously
   * before its first await and passes the intent here. The transition admission
   * applies the BACKEND's navigation ownership BEFORE the admitted writers
   * drain: a `stop-and-quiesce` backend sends ONE exact-owner stop of that
   * captured generation (the intent records whether it was accepted, so a
   * later failure can state that the old Turn is already stopped), while a
   * `detach-client` backend dispatches no Host stop and waits for no Host
   * idle. Without `navigation` (e.g. the `/preset` swap) the plain admission
   * is used and nothing is cancelled.
   */
  withSessionTransition<T>(task: () => Promise<T> | T, navigation?: NavigationIntent): Promise<T>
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
 * @param catalogSeams - the narrow Direct catalog seams (the composition root
 *   adapts the Direct Host global-layer read into detached summaries); absent
 *   on the Remote branch, whose `commandRegistry` is undefined.
 * @param modelPresentation - the mounted native Model presenter, if any.
 * @param presetPresentation - the mounted native Preset presenter, if any.
 * @param presentation - PR4-B2-A: the internal presentation seams for the B2-A
 *   registrars — the renderer-neutral notice sink (`CommandSurfaceDeps.notify`;
 *   the PiTui route and the TSP Dock are the same seam) plus the one narrow
 *   suppression fact the title handler needs (whether the official Direct
 *   command-result card already carries a title result's text on this mount).
 *   No public `TuiCommandRunner` member and no second notice owner is
 *   introduced. Absent (tests/legacy calls) the sink degrades to the PiTui
 *   `app.notify` route and nothing is suppressed.
 */
export interface CommandCatalogSeams {
  /** The Direct Host global-layer command summaries (already detached). Absent
   *  on Remote. */
  readonly listGlobalCommands?: () => readonly SurfaceCommandSummary[]
}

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

export function registerTuiCommands(
  runner: TuiCommandRunner,
  initial?: InitialCommandCatalog,
  catalogSeams: CommandCatalogSeams = {},
  modelPresentation?: ModelPresentation,
  presetPresentation?: PresetPresentation,
  presentation?: TuiCommandPresentation,
  /** M5-W PR-C: the mounted native `/web` presenter, if any (the SAME optional
   *  parameter shape as the Model/Preset ones). */
  webPresentation?: WebAccessPresentation,
  /** PO-5E: the mounted native `/acp` presenter, if any (same optional shape). */
  acpPresentation?: AcpAccessPresentation,
): {
  /** Per-name registration failures (a Host-claimed name degraded loudly;
   *  later registrations still installed). */
  registrationFailures: readonly string[]
  wasAdvertised(name: string): boolean
  /** The CURRENT host catalog's view of ONE parsed line (see
   * {@link HostCommandClaim}): `undefined` when the catalog does not RESOLVE
   * the name, `claimed: false` when it resolves the name without claiming
   * this line. This is the ADVERTISED union view (completion/advertised-miss
   * semantics); routing authority is {@link hostOriginClaimOf}. */
  hostClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** PR5 v2 §1C-4: the GENUINE Host-origin line authority — the Host
   *  descriptor view with this TUI's own Direct compatibility mirrors
   *  excluded and Client synthesis never able to overwrite it. Routing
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
  const commands = runner.commandRegistry
  const clientCommands = runner.clientCommands
  /**
   * The Direct Host global-layer summaries (TS8-E): the Direct
   * `commands.list(undefined)` interpretation stays in
   * `runtime/direct/surface-catalog.ts`; the composition root adapts it into
   * detached summaries and injects the seam. A Direct registry WITHOUT the
   * seam is a composition bug — resolving a catalog fact from a missing
   * capability would silently change Host claims/collision/completion, so it
   * fails loudly rather than degrading to an empty catalog.
   */
  const directGlobalCommands = (): readonly SurfaceCommandSummary[] => {
    if (commands === undefined) return []
    const read = catalogSeams.listGlobalCommands
    if (read === undefined) {
      throw new Error('BUG: the Direct command registry requires the global catalog read seam')
    }
    return read()
  }
  const recordExtensionError = runner.recordExtensionError
  const clearExtensionError = runner.clearExtensionError
  const captureExtensionHealthRef = runner.captureExtensionHealthRef
  // M3-4 PR4 (§D2): every TUI-owned definition registers into the CLIENT
  // registry unconditionally — that is the Remote branch's ONLY registration
  // (the Host commands service must never receive a TUI callback there). On
  // Direct the Host registration additionally happens below (the compatibility
  // adapter: the in-process dispatch surface — busy-Enter, sessionless
  // execution, `commands/change` refresh — is unchanged). The client registry
  // is a runner assembly dependency; its absence is a composition error.
  if (clientCommands === undefined) throw new Error('client command registry unavailable')

  // Per-name registration isolation (M3-4 PR2), NARROW BY CONSTRUCTION: only
  // the official registry's duplicate-name refusal is tolerated (a Host-owned
  // name such as the Remote Host composition's `/export`), so the remaining
  // built-ins still install. Every OTHER throw from the official registry —
  // an invalid name/description/handler/input, or a Cordis lifecycle failure —
  // is a programming error and fails fast exactly as before (a best-effort
  // whole pass would silently leave a partial command surface).
  const registrationFailures: string[] = []
  // ── Direct compatibility-mirror provenance (PR5 v2 §1C-2) ────────────────
  // A SUCCESSFUL Direct `commands.register` of a TUI-owned definition is a
  // COMPATIBILITY MIRROR: it exists so the in-process dispatch surface
  // (busy-Enter, sessionless execution) keeps working — it is NOT evidence
  // of genuine Host-origin ownership. This set records exactly those
  // successful mirrors so the Host-origin view (§1C-3) can subtract them.
  //   • Only a SUCCESSFUL Host registration marks the name (a duplicate-name
  //     refusal means the pre-existing Host name IS genuine Host authority).
  //   • The marker is removed BEFORE `disposeHost()` runs: disposal fires
  //     `commands/change` SYNCHRONOUSLY, and that refresh must not see the
  //     dying mirror as genuine Host origin.
  //   • `registerOne` is the SINGLE registration seam (built-ins, aliases,
  //     skill wrappers and the revalidating transitions all pass through),
  //     so provenance cannot drift for any registration kind.
  // Remote never populates this set (no Host registration happens there).
  // PR5 v2 §1C-2/§1C-3 (review R6-1): the provenance is the EXACT
  // official `definitionId` this surface stamped onto its own Direct Host
  // registration (created with the official `CommandDefinitionId`
  // constructor — never a string-prefix convention; identity, not
  // authorization). The origin derivation compares the EFFECTIVE WINNER's
  // definitionId against this set: a genuine Agent-scoped Host shadow that
  // overrides our global mirror has its own (or no) definitionId and is
  // therefore genuine Host authority — a name alone never subtracts it.
  const mirrorDefinitionIds = new Set<string>()
  const registerOne = (definition: Parameters<typeof clientCommands.register>[0]): (() => void) => {
    // The CLIENT registration is unconditional (PR4 §D2): the definition is
    // owned here on BOTH branches. A same-name overwrite inside the Client
    // registry is this surface's OWN replace semantics (skill wrappers
    // dispose before re-registering), so it is never a "collision". The
    // Client registration keeps the ORIGINAL identity — only the Direct
    // Host compatibility mirror carries the provenance id.
    const disposeClient = clientCommands.register(definition)
    if (commands === undefined) return disposeClient
    const mirrorName = String((definition as { name?: unknown }).name)
    const mirrorId = CommandDefinitionId(`@xmoon76/dsh-pi-tui/mirror/${mirrorName}`)
    try {
      const disposeHost = commands.register({
        ...definition,
        definitionId: mirrorId,
      })
      mirrorDefinitionIds.add(mirrorId)
      return () => {
        mirrorDefinitionIds.delete(mirrorId)
        disposeHost()
        disposeClient()
      }
    } catch (error) {
      // A Host-side duplicate-name refusal degrades ONLY the Host
      // registration (a Host-owned name such as the Remote Host composition's
      // `/export`): the Client registration stays live — on Remote that IS
      // the execution surface — and the name is reported. Every OTHER throw
      // from the official registry is a programming error and fails fast
      // exactly as before.
      const message = error instanceof Error ? error.message : String(error)
      if (!/^command "[^"]+" is already registered/.test(message)) throw error
      registrationFailures.push(`/${mirrorName}: ${message}`)
      return disposeClient
    }
  }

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
    // own registrations (TUI built-ins + live skill wrappers). On Direct the
    // Host registry already carries (b), so the union is idempotent; on
    // Remote (b) lives only in the Client registry and must still be
    // advertised. A Client-only refresh can never ERASE a Host claim.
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
    // The completion scope is resolved at SUGGESTION time from the LIVE
    // session id (session identity when one exists — even mid-transition) or,
    // sessionless, from the SAME Workspace selection snapshot the create path
    // uses. The snapshot's `intent` is the create target's IDENTITY authority:
    // its confirmed `workspaceId` stays usable while a DIFFERENT Add is
    // verifying or was refused (`status` is transient, review P1). No intent,
    // no Host discovery — and the Client launch cwd is never sent. The
    // revision makes A→B→A stale results distinguishable.
    const completionScope: () => HostFileScope = () => {
      const sessionId = runner.currentSessionId
      if (sessionId !== undefined) return { kind: 'session', sessionId }
      const snapshot = runner.workspaceNextIntent?.snapshot()
      return {
        kind: 'workspace',
        ...(snapshot?.intent?.kind === 'workspace-id'
          ? { workspaceId: snapshot.intent.workspaceId }
          : {}),
        selectionRevision: snapshot?.revision ?? 0,
      }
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
      app.setCommandCompletions(
        display.map(command => ({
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
    //   1. a GENUINE Host-origin winner (mirrors already subtracted) keeps its
    //      row and is never screened by the TUI-builtin gate;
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
  /** The saved probed scoped overrides (see installSurfaceSnapshot). */
  let savedScopedCommands: readonly SurfaceCommandSummary[] = []
  /**
   * The LAST AUTHORITATIVE Host command catalog (PR4 §D3): every claim the
   * dispatch consults comes from here, never from a client-merged display
   * list. Written by the snapshot install and by the Direct live read; the
   * Remote branch's ad-hoc completion re-synthesis never touches it.
   */
  let authoritativeHostCatalog: readonly SurfaceCommandSummary[] = []
  /**
   * The GENUINE HOST-ORIGIN descriptor map (PR5 v2 §1C-3): the winning Host
   * descriptor facts (`leadingInput`, `attachments`) per name, built from the
   * authoritative Host catalog with this TUI's own successful Direct
   * compatibility MIRRORS subtracted on Direct (a mirror is execution
   * compatibility, never Host-origin ownership — §1C-2). On Remote the
   * generation-fenced Host snapshot is already mirror-free (the TUI never
   * registers into the Host there). This map is the ONLY Host-name-authority
   * source: Client descriptor synthesis can never overwrite it, and a
   * same-name Client definition never masquerades as Host origin.
   */
  let hostOriginDescriptors = new Map<string, { leadingInput: boolean; attachments: boolean }>()
  /**
   * Presentation eligibility of the installed Remote Host catalog for the
   * CURRENT target. Never an authority for routing or dispatch: it only
   * answers whether `authoritativeHostCatalog` describes the target the
   * surface is displaying right now. A target-changing transition clears it
   * (the retained Host claims are NOT display proof for the new target); a
   * successful target snapshot restores it. Disconnect and same-target
   * failures keep it, so the last-good display does not flash empty.
   */
  let remoteHostDisplayActive = false
  /** Derive the Host-origin map from a Host catalog view (§1C-3): the
   *  entries whose EFFECTIVE WINNER is one of THIS surface's own Direct
   *  compatibility mirrors (exact `definitionId` membership — the winner
   *  IS our registered mirror definition) are excluded; every other
   *  winner — including a genuine Agent-scoped Host shadow that overrides
   *  our global mirror — is genuine Host authority and keeps its WINNING
   *  descriptor facts. Remote never sees a mirror id (its Host snapshot
   *  is mirror-free by construction), so the set stays empty there. */
  const deriveHostOriginDescriptors = (hostCatalog: readonly SurfaceCommandSummary[]): void => {
    const derived = new Map<string, { leadingInput: boolean; attachments: boolean }>()
    for (const command of hostCatalog) {
      if (command.definitionId !== undefined && mirrorDefinitionIds.has(command.definitionId)) continue
      derived.set(command.name, {
        leadingInput: command.input !== undefined,
        attachments: command.input?.attachments === true,
      })
    }
    hostOriginDescriptors = derived
  }
  /**
   * The sessionless completion view: the CURRENT global layer (fresh read —
   * TUI built-ins, global plugins and installed skill wrappers all flow in)
   * overlaid with the saved scoped overrides from the latest snapshot.
   */
  const mergeGlobalAndSavedScoped = (): readonly SurfaceCommandSummary[] => {
    const byName = new Map<string, SurfaceCommandSummary>()
    // The global baseline is branch-aware (PR4 §D2): Direct reads the Host
    // registry's global layer (TUI built-ins flow in through the compatibility
    // registration); Remote builds it from the CLIENT registry's own
    // descriptors — the Host commands service is metadata-only there and its
    // in-process `list` must never be consulted for the TUI's registrations.
    for (const command of directGlobalCommands()) {
      byName.set(command.name, command)
    }
    for (const definition of clientCommands.list()) {
      byName.set(definition.name, commandSummaryOf(definition))
    }
    for (const scoped of savedScopedCommands) byName.set(scoped.name, scoped)
    return [...byName.values()]
  }
  /**
   * The Remote display synthesis: the installed authoritative Host catalog
   * FIRST, then the Client rows whose names the Host does not own. Called ONLY
   * on the Remote branch (`commands === undefined`); the Direct branch keeps
   * its existing Host registration/compatibility-mirror composition.
   *
   * This answers DISPLAY only — never routing or dispatch. During a
   * target-changing transition the retained Host catalog is still the last
   * target's claim record, not proof that the new target offers it, so the
   * Host rows are hidden and a same-named Client registration is withheld
   * from the gap too (a bare Client twin must not look executable while the
   * retained Host-origin gate still owns the name).
   * @param clientRows - the Client registry/standing projection rows.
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
   * The Remote transition's retained Host-name reservation, or undefined on
   * Direct and while the installed Host catalog is display-active. The
   * extension-contribution pass consumes this set so its sibling synthesis
   * cannot advertise a row the Host still owns.
   */
  const remoteReservedHostNames = (): ReadonlySet<string> | undefined =>
    commands === undefined && !remoteHostDisplayActive
      ? new Set(hostOriginDescriptors.keys())
      : undefined
  /** The Remote-only completion options for one install: last-good claims
   *  (when the caller owns them) plus the retained transition reservation. */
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
   * Refresh completions from the registry: the LIVE agent's effective view
   * when one exists (global + its scoped shadows), else the global layer
   * overlaid with the saved scoped overrides (sessionless merge). The agent
   * may be undefined before the first session exists: in-process
   * `commands.list(undefined)` safely returns the global layer only (the
   * remote RPC path's lookup guard does not apply in-process).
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
    // The sessionless view keeps the saved scoped overrides (the standing
    // snapshot's scoped commands); a live session reads its own scoped view
    // — MERGED with the Client registry's own descriptors on every branch
    // (PR4 §D2): the Client registrations are visible even where the scoped
    // view's Host source does not carry them (Remote).
    //
    // PR4 §D3: the DISPLAY list and the CLAIM source are separate inputs.
    // The Direct live read IS the Host authority (refresh it); the Remote
    // branch's DISPLAY is the installed Host catalog plus the Client rows the
    // Host does not own, while its claims keep coming from the last
    // authoritative Host catalog the coordinator installed.
    if (runner.currentSessionId === undefined) {
      const entries = mergeGlobalAndSavedScoped()
      if (commands !== undefined) {
        // PR5 v2 §1C-3 (review R6-2): the SESSIONLESS Host authority is the
        // pure Host view — the global layer plus the SAVED SCOPED overrides
        // (both Host-sourced) — NEVER the Client-synthesized display merge
        // (whose by-name Client definitions would overwrite a genuine Host
        // descriptor such as the rc.2 Host `/export`). The display list and
        // the advertised claims keep the merged `entries`.
        const hostView = [...directGlobalCommands().reduce(
          (byName, descriptor) => { byName.set(descriptor.name, descriptor); return byName },
          new Map<string, SurfaceCommandSummary>(),
        ).values()]
        for (const scoped of savedScopedCommands) {
          const idx = hostView.findIndex(row => row.name === scoped.name)
          if (idx >= 0) hostView[idx] = scoped
          else hostView.push(scoped)
        }
        authoritativeHostCatalog = entries
        deriveHostOriginDescriptors(hostView)
      }
      installCompletionsContained(
        commands === undefined ? mergeRemoteVisibleHostCommands(entries) : entries,
        commands === undefined ? remoteDisplayOptions(authoritativeHostCatalog) : {},
      )
      return
    }
    const scoped = runner.listScopedCommands()
    if (commands !== undefined) {
      authoritativeHostCatalog = scoped
      deriveHostOriginDescriptors(scoped)
    }
    const byName = new Map<string, SurfaceCommandSummary>()
    for (const entry of scoped) byName.set(entry.name, entry)
    for (const definition of clientCommands.list()) {
      byName.set(definition.name, commandSummaryOf(definition))
    }
    const clientRows = [...byName.values()]
    installCompletionsContained(
      commands === undefined ? mergeRemoteVisibleHostCommands(clientRows) : clientRows,
      commands === undefined ? remoteDisplayOptions(authoritativeHostCatalog) : {},
    )
  }
  // ── registry-change coalescing ─────────────────────────────────────────
  // `commands.register/dispose` fire `commands/change` SYNCHRONOUSLY per
  // command; a bulk commit (the skill wrappers, the transitions) would
  // otherwise repaint the completions once per wrapper. The commit depth
  // wraps a whole bulk phase: listeners only mark dirty, and the outermost
  // commit recomputes ONCE.
  let commandCommitDepth = 0
  let commandCommitDirty = false
  /** Run one bulk command commit; registry changes inside are coalesced. */
  const withCommandCommit = (phase: () => void): void => {
    commandCommitDepth += 1
    try {
      phase()
    } finally {
      commandCommitDepth -= 1
      if (commandCommitDepth === 0 && commandCommitDirty) {
        commandCommitDirty = false
        refreshCompletions()
      }
    }
  }
  // The commands/change listener is registered at the END of registration
  // (see below): the TUI's built-in registrations need no coalescing, and
  // the snapshot/wrapper bulk commits use withCommandCommit instead.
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

  // ── Built-in command registration order (FROZEN) ─────────────────────────
  // Domain definitions live in `src/tui/commands/*.ts`; this coordinator owns the
  // single registration/catalog state machine and calls each registrar at its
  // exact historical position. Do not reorder by module grouping: the
  // synchronous `commands/change` effects and the Direct compatibility mirror
  // depend on the sequence.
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
   * or the handler's own inline `notify`). `runner.app === undefined` is the
   * mounted-fact discriminator ("no PiTui presentation is installed") — never a
   * Host/Remote backend decision.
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
    if (app !== undefined) return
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
   * Structurally validate a skill's optional resource base, so a malformed
   * provider-supplied value degrades to no hint instead of throwing inside
   * the fallback rendering (the adapter's conservative rule — hostile
   * entries are refused, never coerced or thrown on).
   * @param value - the loaded skill's `resourceBase` (opaque from the adapter).
   * @returns the validated resource base, or undefined when unreadable.
   */
  const readResourceBase = (value: unknown): { kind: 'directory'; path: string } | { kind: 'url'; url: string } | { kind: 'opaque'; description: string } | undefined => {
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    switch (record.kind) {
      case 'directory':
        return typeof record.path === 'string' && record.path !== '' ? { kind: 'directory', path: record.path } : undefined
      case 'url':
        return typeof record.url === 'string' && record.url !== '' ? { kind: 'url', url: record.url } : undefined
      case 'opaque':
        return typeof record.description === 'string' && record.description !== '' ? { kind: 'opaque', description: record.description } : undefined
      default:
        return undefined
    }
  }

  /**
   * The execution boundary for loading one skill into the live session;
   * shared by /skill and the per-skill slash commands. The skill is fetched
   * from the CURRENT agent's registry and its invocation policy is RE-CHECKED
   * here — a summary that passed the cold/live filter is never execution
   * authorization. A model-only skill is refused with an explicit error and
   * never injected.
   * @param scope - the captured owner identity at the caller's resolution
   *   boundary; every await below re-fences against it. Capturing it here
   *   instead would lose the check that the PASSED owner is still the current
   *   one on the async picker path.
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
      // PR4 §1.6 (D4) — the REMOTE literal-gesture path: the Client NEVER loads
      // a skill body there (no `skills/read` exists on the wire), so the whole
      // definition resolution is skipped. The wrapper's OWN live presence in
      // the human catalog (isSkillWrapperName) is the claim the caller already
      // validated; the Host's dsh-tool-skill pre-step owns body resolution,
      // isUserInvocable re-check and injection at gesture time.
      const remoteLiteralGesture = runner.commandRegistry === undefined
      let resolved: SkillDefinitionResult | undefined
      if (!remoteLiteralGesture) {
        // The scope-bound catalog facade validates the captured owner BEFORE the
        // dispatch and again after the read settles — the scope is never downgraded
        // to a bare session id handed to a current-owner resolver.
        try {
          resolved = await runner.resolveScopedSkill(scope, name)
        } catch (error) {
          if (error instanceof SupersededReadError) {
            return { kind: 'error', text: 'the session changed while loading the skill — try again' }
          }
          throw error
        }
        skillSignal.throwIfAborted()
        if (!runner.isSessionScopeCurrent(scope)) {
          return { kind: 'error', text: 'the session changed while loading the skill — try again' }
        }
        if (resolved!.kind === 'unavailable') return { kind: 'error', text: 'skill service unavailable' }
        if (resolved!.kind === 'unknown') return { kind: 'error', text: 'unknown skill "' + name + '"' }
        if (resolved!.kind === 'malformed') return { kind: 'error', text: `skill "${name}" returned a malformed definition` }
        const skill = resolved!.skill
        if (!isUserInvocableSkill(skill)) return { kind: 'error', text: `skill "${name}" is not invocable by the user` }
      }
      // Web parity (the dsh-tool-skill pre-step boundary): a user-explicit
      // skill invocation is a PLAIN user message whose leading `/name` line
      // the host recognizes — the user's own words (including any `/name args`
      // the wrapper was invoked with) always travel as the original text, and
      // the rendered skill body follows as injected instructions context.
      // Arguments are never carved out and never dropped: the bug this fixes
      // was the wrapper discarding `rawInput` and injecting a hand-rolled body
      // card that swallowed the user's request.
      const line = remoteLiteralGesture || resolved === undefined || resolved.kind !== 'found'
        ? (args.trim() === '' ? '/' + name : '/' + name + ' ' + args.trimStart())
        : (() => {
          const skill = resolved.skill
          return args.trim() === '' ? '/' + skill.name : '/' + skill.name + ' ' + args.trimStart()
        })()
      // The skill invocation is an AGENT-FACING prompt: build its message
      // through the shared prepared-input pipeline so an image-bearing
      // `/skill [image #1 ...]` line is a real multimodal prompt, exactly
      // like a plain prompt (review finding 4). The referenced drafts are
      // pinned across the WHOLE invocation — the async prepare, the steer
      // and the draft consumption — so a concurrent /image prune can never
      // delete images this invocation is still admitting (review finding 1).
      // The host's pre-step listener (dsh-tool-skill) injects the rendered
      // body only when its tool registration is visible to this agent. Probe
      // that semantic catalog fact before choosing the delivery path.
      let hostLoadsSkillBody = false
      try {
        hostLoadsSkillBody = runner.hostLoadsSkillBody(scope)
      } catch (error) {
        if (error instanceof SupersededReadError) {
          return { kind: 'error', text: 'the session changed while loading the skill — try again' }
        }
        throw error
      }
      // When the Host skill pre-step is absent, deliver the original invocation
      // and its rendered body as two ordered single prompts. This preserves the
      // original-line-before-body ordering without bypassing the semantic writer.
      // Remote (the literal-gesture branch) never builds a fallback body: there
      // is no Client-side definition to render, and its composition invariant
      // already answers hostLoadsSkillBody=true.
      const fallbackBody = !hostLoadsSkillBody && !remoteLiteralGesture && resolved !== undefined && resolved.kind === 'found'
        ? (() => {
          const skill = resolved.skill
          const body = typeof skill.content === 'string' && skill.content !== '' ? skill.content : skill.description
          const resourceBase = readResourceBase(skill.resourceBase)
          return createUserMessage({
            content: [{ type: 'text', text: renderSkillContent({
              name: skill.name,
              provider: typeof skill.provider === 'string' && skill.provider !== '' ? skill.provider : 'tui',
              ...resourceBase === undefined ? {} : { resourceBase },
              content: body,
            }) }],
            source: { kind: 'skill-invocation', name: skill.name, form: 'instructions' },
          })
        })()
        : undefined
      // Acquire the pin HERE, immediately before the `try` that owns its release:
      // every earlier step is synchronous, so a throw above can no longer strand
      // the pin and permanently block pruning of the referenced drafts.
      const releasePin = pinDraftAttachments(line, runner.imageStore, runner.fileStore)
      let userMessage: import('@deepseek-ai/dsh-llm').UserMessage | undefined
      // The delivery payload the session writer receives: on Remote the writer's
      // serializer requires the PreparedPrompt built by the SAME transport-aware
      // preparation the ordinary submission uses; on Direct the immutable
      // UserMessage stays the contract.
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
            deliveryMessage = runner.prepareTransportMessage !== undefined
              ? await runner.prepareTransportMessage(line, commandId ?? `skill-${name}`)
              : (userMessage = await runner.prepareDraftMessage(line))
            skillSignal.throwIfAborted()
            if (!runner.isSessionScopeCurrent(scope)) return { kind: 'stale' }
            // Web parity (busyEnter): a skill invocation is an agent-facing
            // prompt — under the queue mode it QUEUES like a plain prompt
            // (web: session.prompt with the policy-resolved mode). The mode
            // was resolved ONCE at the gesture's own boundary and handed in;
            // re-deriving it here from the persisted preference would lose the
            // accelerated chord's opposite mode, which exists only in the
            // dispatch that resolved it.
            // The no-loader fallback follows the dsh-web style: the original line
            // and the rendered body are two ordered steer prompts. This is
            // intentionally best-effort rather than a same-step batch; if the
            // first prompt does not commit, the body is never sent.
            if (delivery !== 'steer' && hostLoadsSkillBody) {
              return { kind: 'written', outcome: await runner.sessionWriter.prompt(scope.sessionId, deliveryMessage, 'queue') }
            }
            if (fallbackBody !== undefined) {
              const first = await runner.sessionWriter.prompt(scope.sessionId, deliveryMessage, 'steer')
              if (first.kind !== 'committed') return { kind: 'written', outcome: first }
              // The original invocation is durable once the first prompt
              // commits. Consume its attachments before the body prompt so a
              // later body failure cannot make a retry duplicate the line or
              // re-admit its images.
              try {
                consumeDraftAttachments(line, runner.imageStore, runner.fileStore)
                const body = await runner.sessionWriter.prompt(scope.sessionId, fallbackBody, 'steer')
                if (body.kind !== 'committed') recordCommandDraftDisposition(commandId, 'suppressed')
                return { kind: 'written', outcome: body }
              } catch (error) {
                // The first prompt already committed; the outer command sink
                // must not restore/replay its invocation after a body failure.
                recordCommandDraftDisposition(commandId, 'suppressed')
                throw error
              }
            }
            return { kind: 'written', outcome: await runner.sessionWriter.prompt(scope.sessionId, deliveryMessage, 'steer') }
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
          const liveApp = app as TuiApp
          const merged = mergeDraft(liveApp.getDraft(), line)
          liveApp.setEditorText(merged)
          recordCommandDraftDisposition(commandId, 'restored')
          return { kind: 'error', text: sessionArchivedAdmissionNotice(error) }
        }
        if (error instanceof TransitionInProgressError) {
          const liveApp = app as TuiApp
          const merged = mergeDraft(liveApp.getDraft(), line)
          liveApp.setEditorText(merged)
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
   * set is computed FIRST (current global/effective view minus the wrappers
   * this surface owns, plus the snapshot's scoped overrides), then the old
   * wrappers are disposed and the new ones registered in one synchronous
   * commit.
   * @param skills - the human-invocable summaries to install.
   * @param scopedNames - the snapshot's scoped command names: a preset-scoped
   *   command must block a same-name wrapper even though the global view
   *   cannot see it yet (sessionless install).
   * @returns the number of wrappers installed.
   */
  const replaceSkillCommands = (skills: readonly HumanSkillSummary[], scopedNames: ReadonlySet<string>): number => {
    // Own wrapper names are excluded from the collision baseline: they are
    // about to be replaced, not external collisions.
    const owned = new Set(skillDisposers.keys())
    const taken = new Set<string>()
    const view = runner.listScopedCommands()
    for (const command of view) if (!owned.has(command.name)) taken.add(command.name)
    for (const name of scopedNames) taken.add(name)
    // §D3: the GENUINE HOST-ORIGIN names participate in the collision
    // baseline — a skill wrapper must never register over a live Host
    // command name (on Remote, `listScopedCommands()` is the Client
    // registry's view, which does NOT carry the Host descriptors).
    // The raw catalog is NOT the authority here (§1C-3): on Direct it carries
    // this surface's OWN global compatibility mirrors, so a wrapper would
    // collide with the mirror of ITSELF and disappear on the next refresh.
    // `hostOriginDescriptors` already answers the exact question — the
    // EFFECTIVE winner per name, excluding this surface's mirrors by exact
    // `definitionId` provenance — so a genuine same-name Host command (global
    // or Agent-scoped, before or after the mirror) keeps blocking the wrapper.
    for (const name of hostOriginDescriptors.keys()) taken.add(name)
    for (const dispose of skillDisposers.values()) dispose()
    skillDisposers.clear()
    let count = 0
    for (const skill of skills) {
      // A colliding name (a built-in, a scoped command or another plugin's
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
          // The handler captures ONLY the skill name; execution re-fetches
          // from the current live agent and re-checks the policy. Trailing
          // input (`/name args`) travels VERBATIM as the invocation's
          // arguments (web parity: the user's words stay on the original
          // line, never carved out or dropped — the wrapper's own name is
          // the skill name, everything after it is args).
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
   * replace the direct skill wrappers, save the scoped overrides, and merge
   * the completions (fresh global view + saved overrides). No await between
   * the pieces, so a first input can never observe a half-installed catalog.
   * A FAILED skills provider keeps the current wrappers (transitions or the
   * previous catalog): they re-validate against the current agent at
   * execution time, so a submitted skill name can never fall through to a
   * plain model message while the catalog is unavailable.
   */
  const installSurfaceSnapshot = (snapshot: SurfaceCatalogSnapshot): void => {
    // The snapshot's command rows ARE the Host authority (PR4 §D3); the
    // Host-origin map derives with the same mirror subtraction (§1C-3).
    authoritativeHostCatalog = snapshot.commands
    deriveHostOriginDescriptors(snapshot.commands)
    // The display-admission gate moves BEFORE the bulk commit: a synchronous
    // reentrancy triggered by wrapper registration must already see this
    // target's Host rows as displayable. Remote only — Direct never reads it.
    if (commands === undefined) remoteHostDisplayActive = true
    const scopedNames = new Set(snapshot.scopedCommands.map(command => command.name))
    const skillsFailed = snapshot.issues.some(issue => issue.provider === 'skills')
    withCommandCommit(() => {
      if (!skillsFailed) replaceSkillCommands(snapshot.skills, scopedNames)
      // The inline skill lexicon follows the same success rule as the
      // wrappers: a FAILED or incomplete skills observation never replaces
      // the current lexicon (a target change already cleared it; a
      // same-target refresh keeps the last-good list — the coordinator's
      // mergePartial already retained it in `snapshot.skills`).
      if (!skillsFailed) currentSkillReferences = snapshot.skills
      savedScopedCommands = snapshot.scopedCommands
      // PR4 §D3: the claim source is branch-dependent. On DIRECT the merge
      // below reads the LIVE Host global layer (TUI registrations + every
      // in-process Host command), which IS the authority. On REMOTE the
      // DISPLAY is the installed Host catalog plus the Client rows the Host
      // does not own (one helper), while the claims come from THIS snapshot's
      // command rows — a Client-only re-synthesis must never erase a Host
      // claim.
      const clientRows = mergeGlobalAndSavedScoped()
      installCompletionsContained(
        commands === undefined ? mergeRemoteVisibleHostCommands(clientRows) : clientRows,
        commands === undefined ? { claimsFrom: snapshot.commands } : {},
      )
    })
  }
  /**
   * The revalidating transition (target/owner change): scoped previews clear,
   * the previous target's Remote Host display rows are withdrawn (its claims
   * stay as last-good dispatch authority), and every old skill wrapper becomes
   * a revalidating transition command whose handler re-fetches from the
   * CURRENT live agent and re-checks the policy at execution time. The names
   * survive so an already-submitted skill command can never become a plain
   * model message mid-switch.
   */
  const enterCatalogTransition = (): void => {
    const names = [...skillDisposers.keys()]
    // The old target's Host rows are NOT display authority for the new one.
    // The authoritative catalog/claims stay (last-good dispatch authority),
    // but the eligibility gate closes until the new target's snapshot
    // installs. Remote only — Direct never reads this flag.
    if (commands === undefined) remoteHostDisplayActive = false
    withCommandCommit(() => {
      for (const dispose of skillDisposers.values()) dispose()
      skillDisposers.clear()
      savedScopedCommands = []
      // The inline skill lexicon clears with the target change: the new
      // owner's suggestions must never come from the old owner's catalog.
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
      const clientRows = mergeGlobalAndSavedScoped()
      installCompletionsContained(
        commands === undefined ? mergeRemoteVisibleHostCommands(clientRows) : clientRows,
        commands === undefined ? remoteDisplayOptions() : {},
      )
    })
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
   * Host-origin descriptor view of ONE parsed line, excluding this TUI's own
   * successful Direct compatibility mirrors (§1C-2) and never influenced by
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
  // a snapshot the plain global completion refresh runs as before, and the
  // per-skill commands wait for the first live session's coordinator refresh
  // or /reload.
  if (initial?.snapshot !== undefined) {
    installSurfaceSnapshot(initial.snapshot)
  } else if (initial?.skills !== undefined) {
    // Cold standing-scope skills (deferred start): wrappers + the global
    // completion merge in one synchronous commit — no scoped overrides
    // exist before a session, so the merge base is the current global view.
    withCommandCommit(() => {
      replaceSkillCommands(initial.skills!.skills, new Set())
      currentSkillReferences = initial.skills!.skills
      savedScopedCommands = []
      installCompletionsContained(mergeGlobalAndSavedScoped())
    })
  } else {
    refreshCompletions()
  }
  // Registry changes from OUTSIDE this surface (global plugins, agent
  // mounts/unmounts) refresh the completions immediately: sessionless →
  // fresh global view + saved scoped overrides (never a re-probe); live →
  // the live agent's effective view. The probe's own scoped registrations
  // fire the same event; the merge rules keep them from recursing. The
  // listener is registered AFTER the TUI's built-in commands (whose
  // registrations need no coalescing — the snapshot/wrapper bulk commits
  // use withCommandCommit instead). Direct-only: the Host event exists only
  // where the in-process commands service does (Remote has no such event
  // seam; its catalog refresh boundaries own freshness instead).
  if (commands !== undefined) {
    ctx.on('commands/change', () => {
      if (commandCommitDepth > 0) {
        commandCommitDirty = true
        return
      }
      refreshCompletions()
    })
  }
  return {
    /** Per-name registration failures (a Host-claimed name degraded loudly;
     *  later registrations still installed). */
    registrationFailures,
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
     *  (§1C-3: the authoritative Host catalog minus this TUI's own Direct
     *  compatibility mirrors — never raw registry membership, never the
     *  claim-set union) resolves one slash name. A same-named TUI built-in
     *  or skill wrapper must never shadow a resolved Host command. */
    hostCatalogResolves: (name: string): boolean =>
      // PR5 v2 §1C-4: NAME authority is the GENUINE Host-origin view — the
      // authoritative catalog with this TUI's own Direct compatibility
      // mirrors subtracted. Raw registry membership is NOT Host origin (a
      // successfully mirrored TUI built-in must still answer false here).
      hostOriginDescriptors.has(name),
    /** Whether one slash name is a LIVE TUI-owned skill wrapper (the
     * revalidating transition wrappers included). */
    isSkillWrapper: (name: string): boolean => skillDisposers.has(name),
    /** One synchronous catalog commit (the coordinator's install hook). */
    installSnapshot: (snapshot: SurfaceCatalogSnapshot): void => installSurfaceSnapshot(snapshot),
    refreshCommandCompletions: (): void => refreshCompletions(),
    /** The revalidating transition (the coordinator's target-change hook). */
    enterTransition: (): void => enterCatalogTransition(),
    withDelivery,
    // PR-C (TSP-7): the narrow UI entry over the SAME registered `/model`
    // handler. The registrars object is captured ONCE here — the closure owns
    // the command identity — and the caller receives only this method, never
    // the whole registrar surface. It exists ONLY where the `/model`
    // registration itself succeeded: a Host-owned duplicate name leaves the
    // entry undefined, so the composer control is told the truth instead of
    // bypassing the Host route.
    ...(registrationFailures.some(failure => failure.startsWith('/model:'))
      ? {}
      : {
          openModelPicker: (entry: 'models' | 'effort'): Promise<CommandResult> => modelCommands.openModel(entry),
          // TSP-7 PR-G: the quick presentation of the SAME registered handler,
          // minted from the SAME registrar instance — no second command, no
          // second catalog owner.
          openModelQuick: (): Promise<CommandResult> => modelCommands.openModelQuick(),
        }),
    // TSP-7 Welcome D: the narrow argument-free UI entry over the SAME
    // registered `/sessions` body — the Welcome screen's only action. The
    // identical rule as `/model` above: a Host-owned duplicate name leaves the
    // entry undefined, so the Welcome paints its disabled form instead of
    // bypassing the Host route with a second listing of its own.
    ...(registrationFailures.some(failure => failure.startsWith('/sessions:'))
      ? {}
      : {
          openSessionBrowser: (scope): Promise<CommandResult> => sessionCommands.openSessions(scope),
        }),
    // Mouse PR4: the TSP native Tasks status segment's ONLY business entry —
    // the `/tasks` registration's own handler. The identical degradation rule
    // as `/model` and `/sessions`: a genuine Host-owned `/tasks` (or its
    // `/subagents` alias) leaves this entry undefined, so the renderer paints
    // an inert badge instead of routing around the Host command.
    ...(registrationFailures.some(failure => failure.startsWith('/tasks:') || failure.startsWith('/subagents:'))
      ? {}
      : { openTasksBrowserUi }),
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
