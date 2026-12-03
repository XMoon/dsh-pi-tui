/**
 * CommandSurface (A5b-3, plan §A5b-3): the ONE owner of the command authority
 * and its registration/catalog state machine, and of the TuiCommandRunner
 * facade it registers.
 *
 * Ownership:
 *
 * - the claim tests installed by TUI command registration (the advertised
 *   completion claim, the effective Host command-line claim + attachment
 *   declaration, the live skill-wrapper test, the delivery binding and the
 *   command draft disposition);
 * - the catalog refresh coordinator + the late completion re-synthesis, the
 *   `skills/change` coalescing gate and its one-shot subscription;
 * - the exact-Agent admission helpers for a fenced live scope;
 * - `registerCommands` (the one registration entry) and the live-session
 *   catalog refresh;
 * - the TuiCommandRunner facade (`buildRunner`), assembled from the bound
 *   CommandRuntime plus the injected presentation/port capabilities.
 *
 * The module is deliberately neutral: the exact Agent, model-selection and
 * session-id types are generic parameters, and the Cordis context, the semantic
 * backend slices, the command registry lookup and the model/viewer/preset
 * capabilities all arrive as narrow injected capabilities.
 * @module @xmoon76/dsh-pi-tui/app/command/surface
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { BackendKind } from '../../runtime/backend.ts'
import { SupersededReadError } from '../../runtime/read-error.ts'
import { runSyncDisposalSteps } from '../../runtime/process/disposal.ts'
import { runDetached, runOwned } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { normalizeSkillInvocation } from '../../domain/command/policy.ts'
import type { SurfaceCatalogSnapshot, SurfaceCommandSummary } from '../../domain/catalog/surface.ts'
import type { SkillCatalogCapability, StandingSkillLocation, StandingSkillRead } from '../../runtime/catalog-port.ts'
import type { SessionScopeAuthority } from '../session/scope.ts'
import type { SessionRuntime as ApplicationSessionRuntime } from '../session/runtime.ts'
import { CatalogRefreshCoordinator, CoalescingRefreshGate, type CatalogRefreshOutcome, type CatalogRefreshRequest, type CatalogRefreshSource } from './catalog-refresh.ts'
import { registerTuiCommands, type ClientReloadCommandResult, type CommandRegistryLike, type HostCommandClaim, type InitialCommandCatalog, type SubmitDelivery, type TuiCommandRunner } from '../../commands.ts'
import type { ClientCommandRegistry } from './client-command-registry.ts'
import type { SubmissionComposerPort } from '../submission/composer-port.ts'
import type { RemoteCommandSourceFace } from '../application-runtime.ts'
import { bindCommandRuntime, type CommandRuntimeSurface, type CommandSessionRuntime } from './runtime.ts'
import type { SessionPolicyObservation } from './session-policy-observation.ts'
import { titleRefusalNoticeOwner, titleSuccessNoticeVisible, type TspBuiltinPickers } from './tsp-capability.ts'
import type { TspCommandCompletionInstallation, TspInlineAttachmentStager } from '../surface/runtime.ts'
import type { DeliveredFilesSnapshot } from '../../domain/deliverables/catalog.ts'
import { copyToClipboard } from '../../client/clipboard/copy.ts'
import { isFocusDisplayPreset, type DisplayState } from '../../domain/display/preset.ts'
import { draftHasImages } from '../../client/media/draft-attachments.ts'
import { prepareUserMessage } from '../submission/direct-message-preparation.ts'
import type { ModelSelectionValue } from '../../domain/session/model-selection.ts'
import type { SessionScope } from '../session/scope.ts'
import type { NavigationIntent } from '../session/transition.ts'
import type { TuiApp } from '../../tui-app.ts'
import type { CommandRuntime } from './runtime.ts'
import type { ModelSelectionOwner, SelectionRef } from './model-selection.ts'
import type { ModelPresentation } from './model-presentation.ts'
import type { WebAccessPresentation } from './web-access-presentation.ts'
import type { AcpAccessPresentation } from './acp-access-presentation.ts'
import type { PresetPresentation } from './preset-presentation.ts'
import type { SessionBrowserPresentation } from './session-browser-presentation.ts'
import type { NotificationMethod, NotificationMode } from '../../domain/notification/settings.ts'

/** The catalog capability slice the command surface subscribes to. */
export interface CommandCatalogCapability {
  readonly skills: SkillCatalogCapability
}

/** One catalog refresh target (the semantic target, no Host type). */
export type CommandCatalogTarget =
  | { readonly kind: 'preset'; readonly presetId: string | undefined; readonly workspaceId?: string }
  | { readonly kind: 'agent'; readonly key: number }

/** One catalog refresh request as this owner builds it. The composition root
 *  adapts it onto the port's request shape. */
export interface CommandCatalogRequest<ExactAgent> {
  readonly source: 'invalidation' | 'live-session'
  readonly target: CommandCatalogTarget
  readonly agent?: ExactAgent
}

/** One extension-registry settlement ref (the frozen runner shape). */
type ExtensionHealthRef = Parameters<NonNullable<TuiCommandRunner['recordExtensionError']>>[0]

/**
 * The frozen TuiCommandRunner with the Host-typed model-selection / session-id
 * members rebound to this owner's generic parameters. The composition
 * instantiates the generics with the Host types; this module never names them,
 * and `buildRunner` bridges the facade back onto the frozen contract.
 */
type RunnerFacade<Selection extends ModelSelectionValue, Id extends string> =
  Omit<TuiCommandRunner, 'selected' | 'defaultSelection' | 'defaultIntent' | 'setDefaultIntent' | 'setModelSelectionPending' | 'enterView'> & {
    readonly selected: SelectionRef<Selection>
    defaultSelection(): Selection | undefined
    readonly defaultIntent: Selection | undefined
    setDefaultIntent(selection: Selection | undefined): void
    setModelSelectionPending(selection: Selection | undefined, token?: number, status?: 'pending' | 'unresolved'): void
    enterView(
      childId: Id,
      label: string | undefined,
      mode: 'one-shot' | 'continuable',
      parentSessionId: Id,
      activity: 'running' | 'inactive',
    ): Promise<void>
  }

/** The structural minimum of the exact live Agent this owner reads (the
 *  session identity/header, the launch routing and the live status). */
export interface CommandAgentShape {
  readonly session: {
    readonly id: string
    readonly header: { readonly cwd?: string }
  }
  readonly options: { readonly provider?: string; readonly model?: string }
  readonly status: string
}

/** The narrow capabilities the command surface consumes. */
export interface CommandSurfaceDeps<Selection extends ModelSelectionValue, ExactAgent extends CommandAgentShape> {
  /** The Cordis context: carried ONLY as the frozen `TuiCommandRunner.ctx`
   *  member (the composition root also uses it for service lookups on its own
   *  side of the seam). */
  readonly ctx: TuiCommandRunner['ctx']
  /** The diagnostic sink for command registration failures. */
  readonly logError: (message: string) => void
  readonly diag: Diag
  /** The runner lifetime signal (the catalog coordinator). */
  readonly signal: AbortSignal
  /**
   * The mounted PiTui app, read live. OPTIONAL: on the experimental TSP
   * renderer branch no `TuiApp` exists, so this reads `undefined` — never a
   * synthesized placeholder (PR3-B B2-3). The PiTui-only editor/panel sinks
   * below are unreachable there: the post-classification builtin admission
   * refuses PiTui-only builtins. The exit pair and a supported native Model
   * presenter use their own seams, so no handler that dereferences this runs.
   */
  readonly app: () => TuiApp | undefined
  /** Only the Model presenter; never an alternate command executor. */
  readonly modelPresentation?: () => ModelPresentation | undefined
  /** Only the Preset presenter; never an alternate command executor. */
  readonly presetPresentation?: () => PresetPresentation | undefined
  /** M5-W PR-C: only the native `/web` presenter; never an alternate executor. */
  readonly webPresentation?: () => WebAccessPresentation | undefined
  /** PO-5E: only the native `/acp` presenter; never an alternate executor. */
  readonly acpPresentation?: () => AcpAccessPresentation | undefined
  /** Native Session Browser presenter, read live; absent on unsupported renderers. */
  readonly sessionBrowserPresentation?: () => SessionBrowserPresentation | undefined
  /** The Client-root status view, read live; absent in fixtures/compositions
   *  that never installed one. Never disposed or written by this surface. */
  readonly sessionBrowserStatus?: () => import('../../runtime/session-browser-status.ts').SessionBrowserStatusView | undefined
  /** SB-3: the Client-root archive/membership observation, read live. It is
   *  the ONE local archive fact the Session Browser borrows and every guarded
   *  admission reads; the surface never writes or disposes it. */
  readonly workspaceArchive?: () => import('../session/workspace-archive-observation.ts').WorkspaceArchiveObservation | undefined
  /** SB-3: the Client-local Session Browser view preference, read live. */
  readonly sessionBrowserView?: () => import('./session-browser-view-owner.ts').SessionBrowserViewOwner | undefined
  /** SB-3: the ONE archive/unarchive action owner, read live. */
  readonly sessionArchiveAction?: () => import('./session-archive-action.ts').SessionArchiveActionOwner | undefined
  /** SB-3: the Client-root archive fact for the write bypasses that do not run
   *  through the session writer barrier (approval policy / permission preset). */
  readonly archiveEligibility?: (sessionId: string) => import('../../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility
  /** PR3-A: the renderer-neutral notice sink (registration/refresh failures
   *  are background-reachable under a read-only TSP renderer). */
  readonly notify: (text: string, kind?: 'error' | 'info') => void
  /** The exact live Agent of the current owner, or undefined. */
  readonly liveAgent: () => ExactAgent | undefined
  /** The session scope authority (the ONLY currentness source). */
  readonly sessionScope: SessionScopeAuthority
  /** The ownership core (generation fence + session id). */
  readonly ownership: {
    readonly generation: () => number
    currentSessionId(): string | undefined
  }
  /** The single-writer session-transition gate (the runner's withSessionTransition
   *  and sessionTransitionPending seams). */
  readonly transition: {
    pending(): boolean
    /**
     * Run one gated session transition. `navigation` marks a USER NAVIGATION
     * (`/new`, a selected-session switch): the runtime captures that scope
     * before its first await, and its transition admission applies the
     * backend's navigation ownership BEFORE the admitted writers drain — a
     * `stop-and-quiesce` backend sends ONE exact-owner stop of the captured old
     * generation, a `detach-client` backend sends no Host stop at all.
     * `undefined` (e.g. the `/preset` swap) keeps the plain transition
     * admission and never cancels. The intent's `admission.oldStopAccepted`
     * records whether the one-shot stop was accepted (always false without a
     * navigation, and false for a `detach-client` navigation).
     */
    run<T>(task: () => Promise<T> | T, navigation?: NavigationIntent): Promise<T>
  }
  /** The command registry lookup (the Host commands service), or undefined. */
  readonly commandsRegistry: () => CommandRegistryLike | undefined
  /** The Client-owned command registry (M3-4 PR4 §D2): the TUI's OWN
   *  definitions register here on BOTH branches; on Remote this is their
   *  ONLY registration surface (the Host commands service never receives a
   *  TUI callback). */
  readonly clientCommands: ClientCommandRegistry
  /** The Remote branch's command authority read (PR4 §2.1/§2.2): Host
   *  command + human-skill metadata behind one generation-fenced snapshot.
   *  Absent on Direct (the Direct seams below own that branch's reads). */
  readonly remoteCommandSource?: RemoteCommandSourceFace
  /** The Remote branch's official Session facts (PR4 §2.2/§3): running,
   *  routing (modelSelection projection + session cwd) and the session
   *  status projection. Absent on Direct. */
  readonly remoteFacts?: {
    running(sessionId: string): boolean | undefined
    sessionStatus(sessionId: string): import('../../runtime/session-reader-port.ts').SessionStatusProjection | undefined
  }
  /** The narrow Direct seams the command runtime binding needs. These stay in
   *  the composition root: they read the in-process Host session log and the
   *  Host command registry. */
  readonly direct: {
    listScopedCommands: CommandRuntimeSurface['listScopedCommands']
    sessionStats: CommandRuntimeSurface['sessionStats']
    lastAssistantText: CommandRuntimeSurface['lastAssistantText']
    promptAdmission<T>(agent: ExactAgent, hasImages: boolean, task: () => Promise<T> | T): Promise<T>
  }
  /**
   * The narrow Direct CATALOG capability (TS8-E): the composition root captures
   * the Direct catalog context and the in-process `commands.list(undefined)`
   * convention and injects both as neutral-DTO operations, so this application
   * owner never imports a `runtime/direct/**` path. Absent on the Remote branch
   * (the Remote read goes through the generation-fenced command source).
   */
  readonly directCatalog?: {
    /** The Direct effective catalog read for one exact Agent. */
    readSurfaceCatalog(agent: ExactAgent, signal: AbortSignal): Promise<SurfaceCatalogSnapshot>
    /** The Direct Host global-layer command summaries (already detached). */
    listGlobalCommands(): readonly SurfaceCommandSummary[]
  }
  /** The TRANSPORT-AWARE prepared-prompt builder (PR4 review round): on Remote
   *  the session writer's serializer requires the PreparedPrompt the ordinary
   *  submission path builds — a raw UserMessage fails its preflight. Wired to
   *  the SAME builder; absent on Direct (the UserMessage stays authoritative). */
  readonly prepareTransportMessage?: (text: string, requestId: string) => Promise<unknown>
  /** The semantic catalog capability (skills/change + standing read). */
  readonly catalog: CommandCatalogCapability
  /** Map one exact Agent onto the semantic catalog port's agent field. The
   *  composition root owns the mapping (the port type stays out of this
   *  module's contract). */
  readonly toCatalogAgent: (agent: ExactAgent) => CatalogRefreshRequest['agent']
  /** The preset facts (launch/pending/effective/blank), read live. */
  readonly presets: {
    readonly launch: string | undefined
    pending(): string | undefined
    setPending(id: string | undefined): void
    current(): string | undefined
    blank(): boolean | undefined
  }
  /** The resolved CLIENT working directory (the standing read scope). */
  readonly clientCwd: string
  /** The mounted-surface seams the runner facade delegates to. */
  readonly surface: {
    setNotificationMode(mode: string): void
    setNotificationMethod(method: string): void
    /** The mode the ONE completion controller really applies (read-only). */
    currentNotificationMode(): NotificationMode
    /** The delivery method that controller really applies (read-only). */
    currentNotificationMethod(): NotificationMethod
    setTerminalProgressMode(mode: string): void
    openJobView(jobId: string): void
    /** B4-B: the Full Task Center only — the quick modal is retired. */
    openTasksBrowser(viewMode: 'full'): void
    /** S5-PR4: lease the ONE Schedule workspace over the selected backend. */
    openScheduleWorkspace(): import('@deepseek-ai/dsh-commands').CommandResult
    /** PR-Q: open the ONE per-occurrence queued-message manager. Optional for
     *  legacy/headless assemblies with no mounted surface. */
    openQueueManager?(): import('@deepseek-ai/dsh-commands').CommandResult
    /**
     * Image UX PR3-B: the LIVE mounted composer of the current renderer (the
     * draft seat the `/attach` `/image` intake commits into). Read at call
     * time — the mount happens after registration, so this is a getter. On the
     * PiTui branch it is the mounted `TuiApp`; a non-PiTui renderer supplies
     * its own port.
     */
    composer(): SubmissionComposerPort
    /**
     * Delivered files (PR1 / M2): the on-demand catalog of the CURRENT display
     * subject's delivered Turns. A functional read capability — the command
     * layer never receives the `TranscriptFolder`/runtime object, so no command
     * can re-project, mutate or window the transcript through it.
     */
    deliveredFilesSnapshot(): DeliveredFilesSnapshot | undefined
    /**
     * TSP I-C: publish ONE effective slash-command catalog commit onto the
     * CURRENTLY mounted TSP renderer. The command layer calls it at its single
     * completion commit point; this owner forwards to the mount and stores
     * nothing, so the PiTui branch (which keeps `app.setCommandCompletions`)
     * and the catalog authority stay exactly as they were.
     */
    installTspCommandCompletions(installation: TspCommandCompletionInstallation): void
    /**
     * TSP I-D: install the ONE inline-attachment stager onto the CURRENTLY
     * mounted TSP renderer. The command layer calls it at the SAME site where
     * PiTui receives `app.setInlineAttachmentStager`; this owner forwards to the
     * mount and stores nothing. The mount may lack the capability (a renderer
     * with no attachment plane), but the COMPOSITION must supply the seam: a
     * surface that wires the catalog forward and forgets the stager would ship a
     * renderer whose inline attachment silently never stages.
     */
    installTspInlineAttachmentStager(stager: TspInlineAttachmentStager): void
    /**
     * TSP I-C: which native TUI-builtin presenters the mounted renderer
     * actually installed — a READ of the existing mount capabilities, sampled
     * live at each catalog commit and never a version/kind guess.
     */
    tspCommandPickerCapabilities(): TspBuiltinPickers
  }
  /** The semantic backend port slices the runner exposes unchanged. */
  readonly backend: {
    readonly kind: BackendKind
    readonly sessionReader: TuiCommandRunner['sessionReader']
    /** Session Workspace PR2: the SAME official committed-Markdown read port
     *  `/transcript` uses, forwarded unchanged for the read-only Reader. */
    readonly sessionMarkdown: TuiCommandRunner['sessionMarkdown']
    /** M5-U-C: the official Host Workspace facts port, forwarded unchanged to
     *  the internal command runner. This facade never caches, wraps or
     *  re-derives it; the PiTUI Session Workspace is its only consumer. */
    readonly sessionWorkspaceFacts: TuiCommandRunner['sessionWorkspaceFacts']
    /** The Client-root read-only Session Browser status view, forwarded unchanged. */
    readonly sessionBrowserStatus?: TuiCommandRunner['sessionBrowserStatus']
    /** Session Workspace PR3: the official read-only Host directory-browse
     *  port, forwarded unchanged. The PiTUI inline Add editor lists the Host
     *  home/levels through it; this facade never scans a Client directory. */
    readonly hostDirectoryBrowse: TuiCommandRunner['hostDirectoryBrowse']
    /** M6-1 F8: the exact-Session policy port (independent approval/sandbox
     *  facts + the single approval write), forwarded unchanged to the
     *  runner's scope-bound write and the policy observation owner. */
    readonly sessionPolicy: TuiCommandRunner['sessionPolicy']
    /** FR1: the exact-Root Agent Team mode port, forwarded unchanged to the
     *  `/model` picker's one Team write. Absent = no Team seam here. */
    readonly teamMode?: TuiCommandRunner['teamMode']
    /** Split-Client only (G567 capability): the Client-root forwarded-answer
     *  eligibility read view, forwarded unchanged. Direct/TSP supply nothing. */
    readonly forwardedAnswerEligibility?: TuiCommandRunner['forwardedAnswerEligibility']
    readonly subscribeForwardedAnswerEligibility?: TuiCommandRunner['subscribeForwardedAnswerEligibility']
    readonly sessionWriter: TuiCommandRunner['sessionWriter']
    readonly interaction: TuiCommandRunner['interaction']
    readonly catalog: TuiCommandRunner['catalog']
    readonly config: TuiCommandRunner['config']
    readonly hostFile: TuiCommandRunner['hostFile']
    /** M5-W PR-C: the Split-Client Web frontend control (`/web`). */
    readonly webAccess: TuiCommandRunner['webAccess']
    /** PO-1B: the Split-Client local ACP listener control (`/settings → Tools`). */
    readonly acpAccess: TuiCommandRunner['acpAccess']
    /** FR3: the ONE official Host MCP manager port (Settings MCP page). */
    readonly mcpServers: TuiCommandRunner['mcpServers']
    /** PR-5/MAC-09 v2: the official CUA access port and the official Plugin
     *  Manager roster the Settings Computer Use page reuses. */
    readonly cuaAccess: TuiCommandRunner['cuaAccess']
    readonly pluginManager: TuiCommandRunner['pluginManager']
    /** Shell amendment (M3-4 PR3): whether Host-shell completion facts are
     * reachable on the selected backend. */
    readonly hostShellCompletion: import('../../runtime/host-shell-completion-port.ts').HostShellCompletionPort
    /** M6 UX PR2: the process-local daemon administration capability, when
     *  provable; forwarded unchanged to the Settings follow-up. */
    readonly profileDaemonAdmin?: TuiCommandRunner['profileDaemonAdmin']
    /** M6 UX PR2: the transient daemon→direct user-conversion intent. */
    readonly recordBackendExitTransition?: TuiCommandRunner['recordBackendExitTransition']
  }
  /** The bound session runtime entries the runner drives. */
  readonly session: {
    readonly workspaceNextIntent?: TuiCommandRunner['workspaceNextIntent']
    readonly cwd?: string
    ensureSession(): Promise<void>
    activateFirstSession?: TuiCommandRunner['activateFirstSession']
    supersedeFirstActivation?: TuiCommandRunner['supersedeFirstActivation']
    /** Remote-only (read-only): the ONE first-owner activation is in flight
     *  (including the published-but-not-ready window). Direct composes none. */
    isFirstActivationPending?: TuiCommandRunner['isFirstActivationPending']
    /** The COMPLETE navigation-pending UX observation (accepted intents,
     *  queued/executing transitions and the in-transition barrier). Forwarded
     *  unchanged from the ownership core; never a writer admission. */
    navigationPending?: TuiCommandRunner['sessionNavigationPending']
    onLiveCatalogApplied?(generation: number, connectionGeneration?: unknown): void
    awaitWorkspacePreflight?(): Promise<void>
    validateAutoWorkspace?(): Promise<boolean>
    withWriter: CommandSessionRuntime['withWriter']
    switchSession(sessionId: string, expectedScope?: SessionScope): Promise<string | undefined>
    switchSessionOutcome?(sessionId: string, expectedScope?: SessionScope): Promise<import('../session/runtime.ts').SessionSwitchOutcome>
    /** The application Session runtime's `/fork` entry. Its `SessionForkOutcome`
     *  carries the POST-ADOPTION navigation identity, so the facade can tell a
     *  real adoption from a superseded/parked child that also reports success. */
    forkSession: ApplicationSessionRuntime['forkSession']
    /** Whether a captured navigation identity still owns the visible surface. */
    isNavigationCurrent: ApplicationSessionRuntime['isNavigationCurrent']
    transitionTo: TuiCommandRunner['transitionTo']
    transitionToActualId?: TuiCommandRunner['transitionToActualId']
  }
  /** The status owner seams the runner delegates to. */
  readonly status: {
    forceContextMeasurement(): number | undefined
    forceContextMeasurementResult(): import('../../domain/status/context-measurement.ts').ContextMeasureResult
    sessionCwd(): string
    refresh(): void
    updateWelcomeCard(): void
    /**
     * C3 (owner ruling on RFL-A-017): the ONE session-scope invalidation
     * trigger — the SessionOwnershipCore's payload-less owner/generation
     * notification forwarded unchanged (no alternate observer, no polling).
     */
    subscribeSessionScopeInvalidation(listener: () => void): () => void
  }
  /** M6-1 F8: the ONE application-level session-policy observation owner.
   *  The SAME object reference the composition hands the status runtime —
   *  Settings and Status/footer consume one snapshot source, never two. */
  readonly policy: SessionPolicyObservation
  /** M6-1 F8: the opaque current Connection generation identity (absent on
   *  Direct); the Settings write chain binds an applied ACK and its readback
   *  to this exact generation. */
  readonly policyGeneration?: () => unknown
  /** The settings owner seams the runner delegates to. */
  readonly settings: {
    applyFooterSettings: TuiCommandRunner['applyFooterSettings']
    setDisplayPreset: NonNullable<TuiCommandRunner['setDisplayPreset']>
    /** M6 PR-C C3: fired after a display-preset mutation whose local state
     *  update bypassed the shared `settings.setDisplayPreset` seam (the
     *  Settings workspace commit path applies through the app directly). */
    onDisplayPresetMutated?(): void
  }
  /** The model-selection owner (the generic selection type). */
  readonly model: ModelSelectionOwner<Selection>
  /** The viewer owner's enter seam (session ids stay strings). */
  readonly viewer: {
    enterView(
      childId: string,
      label: string | undefined,
      mode: 'one-shot' | 'continuable',
      parentSessionId: string,
      activity: 'running' | 'inactive',
    ): Promise<void>
  }
  /** The per-TUI draft stores. */
  readonly drafts: {
    readonly images: TuiCommandRunner['imageStore']
    readonly files: NonNullable<TuiCommandRunner['fileStore']>
  }
  /** The extension registries (the runner's narrow read surface). */
  readonly extensions: {
    current(): TuiCommandRunner['extensions']
    recordError(ref: ExtensionHealthRef, error: unknown): void
    clearError(ref: ExtensionHealthRef): void
  }
  /** The profile-wide Plugin Manager controller (never session-owned): its ONE
   *  embedded page belongs to the Settings workspace lease. */
  readonly pluginManager: {
    page(
      onYieldNavigation: () => void,
      onManageComputerUse?: () => string | undefined,
    ): ReturnType<TuiCommandRunner['createPluginManagerPage']>
  }
  /** The shared client clipboard delivery policy. */
  readonly client: {
    readonly runCopyCommand: Parameters<typeof copyToClipboard>[1]
    readonly copyEnv: Parameters<typeof copyToClipboard>[2]
  }
  /** The late-bound submission seams (A5b-4 owns the controller): both are read
   *  at call time, so neither can go stale. */
  readonly submission: {
    prepareDeps: () => Parameters<typeof prepareUserMessage>[2]
    settleQueueRecalls(committed: boolean): void
    /** M4 PR4: the controller-owned accepted-write lifetime (the SAME
     *  `beginUnsettledClientWrite`, never a second counter). */
    beginClientWrite(): () => void
  }
  /** The shared prompt-assembly state objects. */
  readonly promptState: {
    readonly progressUpdates: TuiCommandRunner['progressUpdatesState']
    readonly responseStyle: TuiCommandRunner['responseStyleState']
    readonly gitAttribution: TuiCommandRunner['gitAttributionState']
  }
  /** The Direct TUI-settings facade (a Host value forwarded opaquely). */
  readonly tuiSettings: TuiCommandRunner['tuiSettings']
  /** The shared display state (read live by /display and the focus facade). */
  readonly displayState: DisplayState
  /** The session lifecycle port (/new and /fork). */
  readonly agents: TuiCommandRunner['agents']
  /** The deployment image policy, re-read dynamically. */
  readonly imageLimits: TuiCommandRunner['imageLimits']
  /** The rewind-picker entry (the runner's /rewind + double-Esc seam). */
  readonly openRewindPicker: () => void
  /** The ONE exit orchestration. */
  readonly requestExit: () => void
  /**
   * M4 PR4: the split Client's ONE manual reload entry. Supplied by the
   * composition root only where a real Client process capability is mounted;
   * absent on Direct, whose `/reload-client` answers its fixed unavailable
   * refusal. Purely synchronous — the caller must not `await` between the
   * safety decision and the process request.
   */
  readonly requestClientReload?: () => ClientReloadCommandResult
  /** The launcher's appExit. */
  readonly exit: TuiCommandRunner['exit']
}

/** The command authority as the rest of the application consumes it. */
export interface CommandSurface<Selection extends ModelSelectionValue, ExactAgent extends CommandAgentShape> {
  /** Register the TUI command surface once. */
  register(initial?: InitialCommandCatalog): void
  /** Refresh the live owner's scoped catalog through the coordinator. */
  refreshLiveCatalog(agent: ExactAgent): Promise<void>
  /** Refresh the live owner's catalog by SESSION id (the Remote branch:
   *  the coordinator target wraps the id; no Direct Agent is resolved). */
  refreshLiveCatalogById(sessionId: string): Promise<CatalogRefreshOutcome | undefined>
  /** Is a slash name advertised by the CURRENT completion list? */
  wasAdvertisedClaim(name: string): boolean
  /** Does the CURRENT effective host catalog claim this line? (The
   *  advertised union view — completion/advertised-miss semantics.) */
  hostClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** PR5 v2 §1C-4: the GENUINE Host-origin line authority (this TUI's own
   *  Direct compatibility mirrors excluded; Client synthesis can never
   *  overwrite it) — the ROUTING primitive. */
  hostOriginClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** §D3 precedence: does a GENUINE HOST-ORIGIN command resolve the name?
   *  (The claim-set union cannot answer this — it also carries this
   *  surface's own Client registrations.) */
  hostCatalogResolves(name: string): boolean
  /** Is a slash name a LIVE TUI-owned skill wrapper? */
  isSkillWrapperName(name: string): boolean
  /** Consume one TUI-local command draft disposition. */
  takeCommandDraftDisposition(commandId?: string): 'restored' | 'suppressed' | undefined
  /** Re-synthesize the completion list (a late client contribution). */
  refreshCompletions(): void
  /** Bind one submission's resolved delivery for its launch window. */
  withCommandDelivery<T>(delivery: SubmitDelivery, run: () => T): T
  /**
   * PR-C (TSP-7): open the SAME registered `/model` picker the typed command
   * runs, from a high-frequency composer control. It is admitted only while
   * the `/model` registration actually succeeded (`commandsRegistered` with a
   * live `modelPickerOpener`); an unregistered surface notifies the existing
   * error and returns without reading any catalog. `entry` changes only the
   * panel's initial presentation focus.
   */
  openModelPicker(entry: 'models' | 'effort'): void
  /** Whether the native `/model` picker UI entry is actually installed
   *  (registered, not Host-owned). The footer affordance uses this real
   *  business-entry fact, never the painted button alone. */
  modelPickerAvailable(): boolean
  /**
   * TSP-7 PR-G: open the composer's anchored QUICK Model/Effort selector. It is
   * the same registered `/model` command body as `openModelPicker`, presented
   * by the mounted renderer's quick presenter; it is admitted only while that
   * registration is live AND the mounted presenter really offers `openQuick`.
   * A sessionless subject is NOT a refusal here: the command itself routes it
   * to the full panel with its explicit `Save default`.
   */
  openModelQuick(): void
  /**
   * TSP-7 Welcome D: open the SAME registered `/sessions` Session Browser the
   * typed command runs, from the Welcome screen's single Resume action. It is
   * admitted only while the `/sessions` registration is live AND the mounted
   * renderer really offers a Session Browser presentation; a refusal states
   * itself through the existing notice path. The command owns every listing,
   * switch, cancel and outcome — this entry opens it and nothing else.
   *
   * The optional scope is the PiTUI Host Editor gesture's frozen initial
   * browse scope (`'all'`); the Welcome and every pre-existing caller omit it
   * and keep the Current default.
   */
  openSessionBrowser(scope?: 'current' | 'all' | {
    readonly scope?: 'current' | 'all'
    readonly addDirectory?: boolean
    readonly initialDirectoryEntry?: boolean
    readonly initialDirectoryPath?: string
  }): void
  /**
   * The CLI startup entry into the SAME registered `/sessions` Browser
   * lifecycle. Unlike {@link openSessionBrowser} it RESOLVES with the opener's
   * admission settlement, so the startup root can await the Browser admission
   * (presenter/lease) before the first bound input — never the list/search
   * content, which settles inside the read owner. Only the composition root
   * calls it; a refusal states itself through the returned result.
   */
  openStartupSessionBrowser(request: {
    readonly scope?: 'current' | 'all'
    readonly initialQuery: string
    /** Run the strict CLI exact/unique-prefix match through the existing
     *  guarded Resume; the Browser itself is admitted before the roster read. */
    readonly directMatch?: boolean
  }): Promise<import('@deepseek-ai/dsh-commands').CommandResult>
  /** Whether that `/sessions` UI entry is actually installed (registered AND
   *  presentable on this mount) — the business-entry fact the Welcome button
   *  paints, never the presence of a painted button. */
  sessionBrowserAvailable(): boolean
  /**
   * Mouse PR4: open the SAME registered `/tasks` (`/subagents`) browser the
   * typed command runs, from the TSP native Tasks status segment. It is
   * admitted only while the `/tasks` registration actually succeeded
   * (`commandsRegistered` with a live `tasksBrowserOpener`) AND this mount's
   * live `supportsTaskCenter` capability holds; a refusal states itself once
   * through the existing notice path and runs no handler. It opens no Screen
   * of its own and reads no Task/Job/Question fact: every admission
   * (`requireLiveSessionScope`), scope read and Task Runtime call stays with
   * the registered `/tasks` command.
   */
  openTasksBrowserUi(): void
  /** Whether that `/tasks` UI entry is really usable right now — the
   *  registration fact AND the live structural capability. The TSP status
   *  segment paints its action from this, so a badge no entry could open is
   *  never claimed to be clickable. */
  tasksBrowserUiAvailable(): boolean
  /** Request one catalog refresh through the coordinator. */
  requestCatalogRefresh(request: CatalogRefreshRequest): Promise<CatalogRefreshOutcome>
  /** Whether the catalog coordinator is registered yet. */
  catalogRefreshAvailable(): boolean
  /** Whether one submission is a TUI-owned skill invocation. */
  isSkillInvocation(parsed: { name: string } | undefined, text: string): boolean
  /** The Client-owned command registry (PR4 §1.3): the submission route's
   *  TUI_BUILTIN execution owner on the Remote branch. */
  readonly clientCommands: ClientCommandRegistry
  /** §1C-6: the LIVE Client registry's exact-line claim — the ONLY source the
   *  line classification may read for TUI ownership. Never a static name
   *  list: a name in `LOCAL_COMMANDS` without a live registration owns no
   *  production line. */
  clientClaimsLine(parsed: { name: string; rawInput?: string } | undefined): boolean
  /** The exact Direct attachment of a fenced live scope. */
  agentForLiveScope(scope: SessionScope): ExactAgent
  /** The exact Direct attachment of an already-fenced live session id. */
  attachmentForSession(sessionId: string): ExactAgent
  /** Release the catalog coordinator (disposal orchestration). */
  disposeCatalog(): void
  /** Bind the semantic command runtime AND build the facade: the composition
   *  root's single command-wiring step (plan §A5b-3, "Move together"). */
  attachRuntime(): void
  /** Build + store the TuiCommandRunner facade from a bound runtime. */
  buildRunner(runtime: CommandRuntime): TuiCommandRunner
  /** The stored TuiCommandRunner facade. */
  runner(): TuiCommandRunner
}

/** Create the command authority owner (plan §A5b-3). */
export function createCommandSurface<Selection extends ModelSelectionValue, Id extends string, ExactAgent extends CommandAgentShape>(
  deps: CommandSurfaceDeps<Selection, ExactAgent>,
): CommandSurface<Selection, ExactAgent> {
  let runnerFacade: TuiCommandRunner | undefined
  /** The stored facade accessor; the delivery binding and `registerCommands`
   *  read it at call time, never as a construction-time capture. */
  const runner = (): TuiCommandRunner => {
    if (runnerFacade === undefined) throw new Error('the command runner is not built')
    return runnerFacade
  }
  // M2: the plugin keybinding-sync unsubscribe slot is A4-5 surface-owned
  // (`surface.bindPluginKeybinds` / `surface.dispose`); the runner no longer
  // holds it.
  // The catalog refresh coordinator: the ONE post-mount refresh owner
  // (first session, switches, /preset, /reload). Declared here (before
  // cleanup) for the same TDZ guard — cleanup disposes it, and a
  // mid-startup HMR unload must never reference it while it is still in
  // the temporal dead zone; it is assigned during command registration.
  
  let catalogCoordinator: CatalogRefreshCoordinator | undefined

  /**
   * Whether one submission is a TUI-owned skill invocation: a LIVE skill
   * wrapper, or the explicit `/skill <name>` form. Skill delivery belongs
   * to loadSkill in BOTH modes — it builds the normalized `/name` line,
   * steers or queues it with the resolved mode, and injects the body
   * whenever the host's dsh-tool-skill pre-step does not (a composition
   * without that loader). A bare steered line would silently skip the
   * skill body, and a missing skill registry is reported there too.
   * @param parsed - the parsed slash command, undefined for a plain prompt.
   * @param text - the submitted line.
   */
  
  const isSkillInvocation = (parsed: { name: string } | undefined, text: string): boolean =>
    parsed !== undefined && (parsed.name === 'skill'
      ? normalizeSkillInvocation(text) !== undefined
      : isSkillWrapperName?.(parsed.name) === true)

  // The TUI-owned slash commands live on the commands service's global
  // layer, which needs no agent — register them up front so the whole
  // surface (including Tab completion) works before the first session
  // exists. Session-backed handlers call runner.ensureSession() first;
  // `refreshSkills` rebuilds the agent-scoped per-skill commands once a
  // session becomes live.
  
  let commandsRegistered = false

  /** The claim test installed by registerTuiCommands: is a slash name
   * advertised by the CURRENT completion list? The dispatch captures it
   * BEFORE any session creation (see dispatchViaSession). */
  
  let wasAdvertisedClaim: ((name: string) => boolean) | undefined

  /** The claim test installed by registerTuiCommands: does the CURRENT
   * effective host catalog claim THIS LINE (and does the claiming
   * descriptor declare `input.attachments`)? The dispatch consults it
   * BEFORE the busy queue/steer policy and for every attachment decision
   * (PR115-fix problem 1). */
  
  let hostClaimOf: ((parsed: { name: string; rawInput?: string }) => HostCommandClaim | undefined) | undefined

  /** PR5 v2 §1C-4: the installed GENUINE Host-origin line authority. */
  let hostOriginClaimOf: ((parsed: { name: string; rawInput?: string }) => HostCommandClaim | undefined) | undefined

  /** The §D3 precedence discriminator installed by registerTuiCommands: does
   *  the AUTHORITATIVE HOST catalog resolve the name (never the union claim
   *  set, which also carries this surface's own Client registrations)? */
  let hostCatalogResolves: ((name: string) => boolean) | undefined

  /** The skill-wrapper test installed by registerTuiCommands: is a slash
   * name a LIVE TUI-owned skill wrapper? The steer path consults it to
   * decide whether a composition without the host skill-body loader must
   * deliver through loadSkill instead of steering a bare line. */
  
  let isSkillWrapperName: ((name: string) => boolean) | undefined

  /** The completion re-synthesis installed by registerTuiCommands: a late
   * CLIENT command contribution must join the `/` menu without waiting for
   * a session refresh (the extension-invalidate hook calls it). */
  
  let refreshCommandCompletions: (() => void) | undefined

  /** The delivery binding installed by registerTuiCommands: bind one
   * submission's resolved queue/steer mode for the synchronous window that
   * launches a command execution (the TUI skill handlers consume it).
   * Before the command surface is wired nothing can consume a binding, so
   * the unwired default simply runs the launch. */
  
  let withCommandDelivery = <T>(_delivery: SubmitDelivery, run: () => T): T => run()

  /**
   * PR-C (TSP-7): the installed `/model` UI entry — the `openModelPicker`
   * member `registerTuiCommands` returns, captured only when the `/model`
   * registration itself succeeded. `undefined` means "not registered (yet)":
   * the public entry then refuses with the existing notice path instead of
   * constructing a request of its own.
   */
  let modelPickerOpener: ((entry: 'models' | 'effort') => Promise<import('@deepseek-ai/dsh-commands').CommandResult>) | undefined

  /**
   * TSP-7 PR-G: the installed QUICK `/model` UI entry, captured with the same
   * registration success as {@link modelPickerOpener}. `undefined` means the
   * `/model` registration degraded, so no quick read or write may run.
   */
  let modelQuickOpener: (() => Promise<import('@deepseek-ai/dsh-commands').CommandResult>) | undefined

  /**
   * TSP-7 Welcome D: the installed `/sessions` UI entry — the
   * `openSessionBrowser` member `registerTuiCommands` returns, captured only
   * when the `/sessions` registration itself succeeded. `undefined` means
   * "not registered (yet)": the Welcome then paints its disabled form and the
   * public entry refuses through the existing notice path instead of opening a
   * Browser of its own.
   */
  let sessionBrowserOpener:
    ((scope?: 'current' | 'all' | {
      readonly scope?: 'current' | 'all'
      readonly addDirectory?: boolean
      readonly initialDirectoryEntry?: boolean
      readonly initialDirectoryPath?: string
      readonly initialQuery?: string
    }) => Promise<import('@deepseek-ai/dsh-commands').CommandResult>) | undefined

  /**
   * Mouse PR4: the installed `/tasks` UI entry — the `openTasksBrowserUi`
   * member `registerTuiCommands` returns, captured only when the `/tasks`
   * (and its `/subagents` alias) registration itself succeeded. `undefined`
   * means "not registered / Host-owned": the TSP status segment then paints
   * an inert badge and the public entry refuses through the existing notice
   * path instead of opening a browser of its own.
   */
  let tasksBrowserOpener: (() => Promise<import('@deepseek-ai/dsh-commands').CommandResult>) | undefined

  /** Consume TUI-local command draft dispositions after DSH normalizes the
   * public CommandResult. A missing id is used only for a thrown command
   * execution, which cannot return its generated id to this sink. */
  
  let takeCommandDraftDisposition: ((commandId?: string) => 'restored' | 'suppressed' | undefined) | undefined

  /** The catalog refresh coordinator: the ONE post-mount refresh owner
   * (first session, switches, /preset, /reload). Built inside
   * registerCommands once the surface hooks exist. (Declared before
   * cleanup — see the hoisted slot above.) */
  
  let catalogRefreshRequest: ((request: CatalogRefreshRequest) => Promise<CatalogRefreshOutcome>) | undefined

  let skillsChangeSubscribed = false
  let disposeSkillsChange: (() => void) | undefined

  // M3-6 PR2 §13.3.1: the Remote-only Connection-generation invalidation
  // lifetime, released by `disposeCatalog()` BEFORE the coordinator goes away.
  let observedRemoteConnectionGeneration: unknown | undefined
  let disposeRemoteConnectionGeneration: (() => void) | undefined

  const skillsChangeGate = new CoalescingRefreshGate(() => {
    runOwned('skills/change refresh', async () => {
      const remote = deps.backend.kind !== 'direct'
      // The Host invalidation stream emits its subscribe→reread startup frame
      // as soon as it is attached, which can precede the launch Workspace
      // preflight. Wait for that EXISTING single-flight barrier and re-read
      // every owner fact below — never a target captured before the wait.
      if (remote && deps.ownership.currentSessionId() === undefined) {
        if (catalogRefreshRequest === undefined) return undefined
        await deps.session.awaitWorkspacePreflight?.()
      }
      // Re-read the refresh slot AFTER the wait. `disposeCatalog()` retires the
      // coordinator and this slot while a continuation is still pending; a
      // retired surface owns nothing to refresh, so the continuation is a
      // no-op (never a call through the disposed coordinator, never a false
      // `catalog refresh failed` notice on exit).
      const refresh = catalogRefreshRequest
      if (refresh === undefined) return undefined
      const sessionId = remote ? deps.ownership.currentSessionId() : undefined
      const liveAgent = remote ? undefined : deps.liveAgent()
      if (sessionId !== undefined) {
        return refresh({
          source: 'invalidation',
          target: { kind: 'agent', key: deps.ownership.generation() },
          agent: remoteCatalogTargetOf(sessionId),
        })
      }
      if (liveAgent !== undefined) {
        return refresh({
          source: 'invalidation',
          target: { kind: 'agent', key: deps.ownership.generation() },
          agent: deps.toCatalogAgent(liveAgent),
        })
      }
      // An automatic sessionless invalidation is admitted only for a CONFIRMED
      // Host workspace. Without one there is no legal Host read, so publish
      // nothing: the Welcome/Workspace UX owns the prompt and an explicit
      // `/reload` still reports its selection notice.
      if (remote && confirmedHostWorkspaceId() === undefined) return undefined
      return refresh({
        source: 'invalidation',
        target: standingTargetOf(deps.presets.pending() ?? deps.presets.launch),
      })
    }, {
      diag: deps.diag,
      sessionId: () => deps.ownership.currentSessionId(),
      onResult: (outcome) => {
        if (outcome !== undefined && outcome.kind === 'applied' && outcome.notice !== undefined) {
          deps.notify(outcome.notice, 'error')
        }
        skillsChangeGate.settled()
      },
      onCancel: () => { skillsChangeGate.settled() },
      onError: (error) => {
        skillsChangeGate.settled()
        deps.notify(`skill catalog refresh failed: ${safeErrorMessage(error)}`, 'error')
      },
    })
  })

  /** The Host event carries no scope or data; the current owner is reread. */
  const subscribeSkillsChangeEvents = (): void => {
    if (skillsChangeSubscribed) return
    try {
      disposeSkillsChange = deps.catalog.skills.onSkillsChange(
        () => skillsChangeGate.notify(),
        error => runDetached('Skills invalidation stream', () => { throw error }, {
          diag: deps.diag,
          sessionId: () => deps.ownership.currentSessionId(),
          recoverable: () => true,
          notify: message => deps.notify(message, 'error'),
        }),
      )
      skillsChangeSubscribed = true
    } catch (error) {
      deps.diag.warn('skills/change subscription unavailable', { error: safeErrorMessage(error) })
    }
  }

  /**
   * PR4 §2.2: the Remote coordinator target — an opaque wrapper carrying the
   * session id (never an Agent). The coordinator's readAgent unwraps it and
   * reads through the generation-fenced command source.
   */
  const REMOTE_CATALOG_TARGET = Symbol('remote-catalog-target')
  const remoteCatalogTargetOf = (sessionId: string): object => ({
    [REMOTE_CATALOG_TARGET]: sessionId,
  })
  const remoteSessionIdOfCatalogTarget = (target: object): string | undefined => {
    const record = target as { [REMOTE_CATALOG_TARGET]?: string }
    return typeof record[REMOTE_CATALOG_TARGET] === 'string' ? record[REMOTE_CATALOG_TARGET] : undefined
  }
  /**
   * The confirmed Host Workspace identity of this Remote surface, or undefined
   * when the create intent is not a Host-issued `workspace-id`. `intent` is the
   * identity authority (never `status` or `displayPath`): the standing read must
   * not fabricate a Workspace from the Client cwd or a display label.
   */
  const confirmedHostWorkspaceId = (): string | undefined => {
    if (deps.backend.kind === 'direct') return undefined
    const intent = deps.session.workspaceNextIntent?.snapshot().intent
    // The create intent is the owner: `intent` is the IDENTITY authority, so
    // the still-confirmed target stays usable while a DIFFERENT Add verifies
    // or is refused (`status` is transient, review P1). An UNSELECTED surface
    // has no Host workspace: the standing read must not fabricate one.
    return intent?.kind === 'workspace-id' ? intent.workspaceId : undefined
  }
  const standingTargetOf = (presetId: string | undefined): CatalogRefreshRequest['target'] => {
    const workspaceId = confirmedHostWorkspaceId()
    return {
      kind: 'preset',
      presetId,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    }
  }
  /**
   * The Remote live-catalog read: the command source's generation-fenced
   * snapshot mapped onto the coordinator's snapshot shape (scoped overrides
   * do not exist on the Remote branch — the whole catalog is the effective
   * view; scopedCommands is empty). The composition itself lives in
   * {@link composeRemoteSurfaceCatalog} so the production read is directly
   * regression-testable.
   */
  const readRemoteSurfaceCatalog = async (
    sessionId: string,
    signal: AbortSignal,
  ): Promise<import('../../domain/catalog/surface.ts').SurfaceCatalogSnapshot> => {
    const source = deps.remoteCommandSource
    if (source === undefined) throw new Error('the Remote command source is unavailable')
    return composeRemoteSurfaceCatalog({
      source,
      listHumanSkills: (id, readSignal) => deps.catalog.skills.listHumanSkills(id, readSignal),
      sessionId,
      signal,
    })
  }
  /**
   * The Remote scoped-commands view (the command runtime's display/collision
   * baseline): the Client registry's OWN descriptors are the only
   * synchronously-readable authority (the Host catalog arrives through
   * async snapshots; its claim precedence is enforced separately by
   * hostClaimOf against the installed claims). Name-only summaries keep the
   * collision baseline honest without inventing Host metadata.
   */
  const remoteListScopedCommands = (): readonly import('../../domain/catalog/surface.ts').SurfaceCommandSummary[] =>
    deps.clientCommands.list().map(definition => ({
      name: definition.name,
      description: definition.description,
      ...definition.input === undefined ? {} : {
        input: {
          hint: definition.input.hint,
          ...definition.input.attachments === true ? { attachments: true } : {},
        },
      },
    }))

  /**
   * The exact Direct attachment of a scope, validated in ONE synchronous
   * admission step: a stale scope throws `SupersededReadError` (never
   * retargets to the current owner), a sessionless scope has no live read,
   * and a current live scope that cannot resolve its matching Direct
   * attachment breaks an internal invariant loudly.
   */
  
  const agentForLiveScope = (scope: SessionScope): ExactAgent => {
    if (!deps.sessionScope.isCurrent(scope)) {
      throw new SupersededReadError('the session changed before the read')
    }
    const sessionId = scope.sessionId
    if (sessionId === undefined) throw new Error('a live read requires a Session scope')
    const agent = deps.liveAgent()
    if (agent === undefined || agent.session.id !== sessionId) {
      throw new Error('a current live scope must resolve its exact Direct owner')
    }
    return agent
  }

  /**
   * The exact Direct attachment of an already-fenced live session id: the
   * command runtime's synchronous `liveSessionId` fence proved the scope
   * current in the SAME stack, so this only resolves the attachment and
   * asserts the exact-owner invariant loudly.
   */
  
  const attachmentForSession = (sessionId: string): ExactAgent => {
    const agent = deps.liveAgent()
    if (agent === undefined || agent.session.id !== sessionId) {
      throw new Error('a current live scope must resolve its exact Direct owner')
    }
    return agent
  }

  /** Await one live-owner catalog refresh through the coordinator (the
   * first deferred create and every session switch): the refresh attempt
   * settles before the caller continues, and its outcome is an outcome —
   * provider issues degrade fields, failures warn, the submission or the
   * switch proceeds either way. */
  
  const refreshLiveCatalog = async (agent: ExactAgent): Promise<void> => {
    const refresh = catalogRefreshRequest
    if (refresh === undefined) return
    await refresh({
      source: 'live-session',
      target: { kind: 'agent', key: deps.ownership.generation() },
      agent: deps.toCatalogAgent(agent),
    })
  }

  /** PR4 §2.2: the Remote live refresh — the coordinator target wraps the
   *  session id (the command source reads the Host metadata generation-fenced).
   *  M3-6 PR2 §13.3.2: `source` names the refresh trigger for diagnostics
   *  ('invalidation' for the reconnect callback); existing callers keep the
   *  default 'live-session' behavior. */
  const refreshLiveCatalogById = async (
    sessionId: string,
    source: CatalogRefreshSource = 'live-session',
  ): Promise<CatalogRefreshOutcome | undefined> => {
    const refresh = catalogRefreshRequest
    if (refresh === undefined) return undefined
    // The by-id owner refresh is the Live Session START/SWITCH/STARTUP entry;
    // it is explicitly owner-initiated, so a failed private invalidation stream
    // is re-established here as well. Passive `skills/change` invalidations go
    // through the coalescing gate below and never re-arm.
    deps.catalog.skills.rearmSkillsChange?.()
    return await refresh({
      source,
      target: { kind: 'agent', key: deps.ownership.generation() },
      agent: remoteCatalogTargetOf(sessionId),
    })
  }

  /** PR-C (TSP-7): the ONE `/model` UI entry — the registered handler's own
   *  body, admitted only while its registration is live. A refusal states
   *  itself through the existing notice path; it never constructs a
   *  `ModelPickerRequest` of its own. */
  const openModelPicker = (entry: 'models' | 'effort'): void => {
    if (!commandsRegistered || modelPickerOpener === undefined) {
      deps.notify('model selection is unavailable in this session (the /model command is not registered)', 'error')
      return
    }
    // The UI entry obeys the SAME capability admission the typed `/model`
    // route already enforces (tsp-capability): a mounted renderer whose pane
    // cannot present the native picker must not run the handler, because its
    // PiTui fallback presenter has no `TuiApp` on the TSP branch. The mounted
    // presenter getter is the existing availability fact — no new state. On
    // the PiTui branch the typed presenter IS the fallback, so the entry
    // simply runs (it has no composer consumer there anyway).
    if (deps.app() === undefined && deps.modelPresentation?.() === undefined) {
      deps.notify("This command's UI is not available in TSP yet", 'error')
      return
    }
    // The registered handler's own runOwned/diag/sessionId wiring owns this
    // promise (see createModelCommands); the surface adds no second owner. A
    // resolved ERROR result is surfaced through the existing notice path (the
    // typed `/model` route shows the same text through the command card);
    // a rejection is diagnostics only — never a bare floating promise.
    const opened = modelPickerOpener(entry)
    void opened.then((result) => { // allowlist: result observer — the command owns the task
      if (result.kind === 'error' && typeof result.text === 'string' && result.text !== '') {
        deps.notify(result.text, 'error')
      }
    }, (error: unknown) => { // allowlist: diagnostics observer, the command owns the task
      deps.logError(`tui-runner: model picker UI entry failed: ${safeErrorMessage(error)}`)
    })
  }

  const modelPickerAvailable = (): boolean => commandsRegistered && modelPickerOpener !== undefined

  /**
   * TSP-7 PR-G: the ONE quick `/model` UI entry. It admits through exactly the
   * same registration fact as `openModelPicker` plus the mounted presenter's
   * own `openQuick` availability, then forwards to the registered command's
   * quick presentation. It never constructs a `ModelPickerRequest`, never
   * touches a catalog and never decides full-vs-quick — the command makes that
   * call on the Session subject it captured.
   */
  const openModelQuick = (): void => {
    if (!commandsRegistered || modelQuickOpener === undefined) {
      deps.notify('model selection is unavailable in this session (the /model command is not registered)', 'error')
      return
    }
    // The TSP branch has no PiTui fallback presenter, so a mounted renderer that
    // offers no quick presentation must be refused BEFORE the handler runs (the
    // same fail-closed admission `openModelPicker` applies). A PiTui mount keeps
    // its typed-presenter route; there the command itself states the refusal.
    const presentation = deps.modelPresentation?.()
    if (deps.app() === undefined && presentation?.openQuick === undefined) {
      deps.notify("This command's UI is not available in TSP yet", 'error')
      return
    }
    const opened = modelQuickOpener()
    void opened.then((result) => { // allowlist: result observer — the command owns the task
      if (result.kind === 'error' && typeof result.text === 'string' && result.text !== '') {
        deps.notify(result.text, 'error')
      }
    }, (error: unknown) => { // allowlist: diagnostics observer, the command owns the task
      deps.logError(`tui-runner: model quick UI entry failed: ${safeErrorMessage(error)}`)
    })
  }

  /**
   * TSP-7 Welcome D: the ONE `/sessions` UI entry — the registered handler's
   * own body, admitted only while its registration is live AND the mounted
   * renderer can present the Browser. It opens no Screen itself, reads no
   * session list and switches nothing: every settlement, notice, cancel and
   * stale check stays with the `/sessions` command and its Browser owner.
   */
  type SessionBrowserRequest = 'current' | 'all' | {
    readonly scope?: 'current' | 'all'
    readonly addDirectory?: boolean
    readonly initialDirectoryEntry?: boolean
    readonly initialDirectoryPath?: string
    readonly initialQuery?: string
    readonly directMatch?: boolean
  }
  /** The ONE admission both the void UI entry and the awaitable CLI startup
   *  entry share. A string is the exact refusal text. */
  const sessionBrowserRefusal = (): string | undefined => {
    if (!commandsRegistered || sessionBrowserOpener === undefined) {
      return 'session resume is unavailable in this session (the /sessions command is not registered)'
    }
    // The TSP branch has no PiTui fallback presenter, so a mounted renderer
    // that offers no Session Browser presentation is refused BEFORE the
    // handler runs — the same fail-closed admission the model entries apply.
    if (deps.app() === undefined && deps.sessionBrowserPresentation?.() === undefined) {
      return "This command's UI is not available in TSP yet"
    }
    return undefined
  }
  const openSessionBrowserCommand = (request: SessionBrowserRequest): Promise<import('@deepseek-ai/dsh-commands').CommandResult> => {
    const refusal = sessionBrowserRefusal()
    if (refusal !== undefined) return Promise.resolve({ kind: 'error', text: refusal })
    return sessionBrowserOpener!(request)
  }
  const openSessionBrowser = (scope?: SessionBrowserRequest): void => {
    const refusal = sessionBrowserRefusal()
    if (refusal !== undefined) {
      deps.notify(refusal, 'error')
      return
    }
    const opened = sessionBrowserOpener!(scope)
    void opened.then((result) => { // allowlist: result observer — the command owns the task
      if (result.kind === 'error' && typeof result.text === 'string' && result.text !== '') {
        deps.notify(result.text, 'error')
      }
    }, (error: unknown) => { // allowlist: diagnostics observer, the command owns the task
      deps.logError(`tui-runner: session browser UI entry failed: ${safeErrorMessage(error)}`)
    })
  }
  /** The CLI startup admission: resolves with the opener's own initialization
   *  settlement (presenter/lease), never with the list/search content. */
  const openStartupSessionBrowser = (request: {
    readonly scope?: 'current' | 'all'
    readonly initialQuery: string
    readonly directMatch?: boolean
  }): Promise<import('@deepseek-ai/dsh-commands').CommandResult> => openSessionBrowserCommand(request)

  const sessionBrowserAvailable = (): boolean => commandsRegistered
    && sessionBrowserOpener !== undefined
    && (deps.sessionBrowserPresentation?.() !== undefined || deps.app() !== undefined)

  /**
   * The mounted renderer's ONE Task Center reachability truth, read LIVE
   * through the SAME seam the typed `/tasks` admission already consumes
   * (`tsp-capability`). It is the structural negotiated capability only; the
   * transient seat/hydration admission stays with the renderer's own
   * predicate.
   */
  const taskCenterCapable = (): boolean => deps.surface.tspCommandPickerCapabilities().taskCenter === true

  /**
   * Mouse PR4: whether the LIVE command authority would route an
   * argument-free `/name` line to a GENUINE Host command.
   *
   * It is the SAME §D3 routing primitive the typed submission classifies
   * with (`hostOriginClaimOf`, whose Direct compatibility mirrors are already
   * subtracted upstream), so this surface's own registration never answers
   * `true` here. A name can change hands AFTER startup: an Agent-scoped Host
   * command installed later becomes the winner for `/name`, and the typed
   * line then executes the Host handler. The mouse entry must follow that
   * authority instead of the startup registration fact.
   */
  const hostOwnsCommandName = (name: string): boolean =>
    hostOriginClaimOf?.({ name })?.claimed === true

  /**
   * Mouse PR4: the ONE admission fact of the `/tasks` UI entry. It answers
   * "is this entry still the same business route the typed command uses?" —
   * never "was the badge painted":
   *
   * - its registration really installed an opener;
   * - no genuine Host command currently owns `/tasks` or `/subagents` (the
   *   typed line would route there instead);
   * - the mounted pane can present the Work Hub (`supportsTaskCenter`).
   *
   * Every term is read at CALL time, so a later Host override or a lost
   * capability flips the answer without re-registration.
   */
  const tasksBrowserUiAdmitted = (): boolean => commandsRegistered
    && tasksBrowserOpener !== undefined
    && !hostOwnsCommandName('tasks')
    && !hostOwnsCommandName('subagents')
    && taskCenterCapable()

  /**
   * Mouse PR4: the ONE `/tasks` UI entry — the registered handler's own body,
   * admitted only while {@link tasksBrowserUiAdmitted} holds. A refusal
   * states itself once through the existing notice path; it never constructs
   * a roster read, a Session admission or a Task Browser request of its own.
   */
  const openTasksBrowserUi = (): void => {
    if (!commandsRegistered || tasksBrowserOpener === undefined) {
      deps.notify('the task browser is unavailable in this session (the /tasks command is not registered)', 'error')
      return
    }
    if (hostOwnsCommandName('tasks') || hostOwnsCommandName('subagents')) {
      // The typed `/tasks` (or `/subagents`) line belongs to the Host now.
      // Running the TUI handler here would be a mouse-only second route.
      deps.notify('the status-line task entry is disabled: /tasks is currently served by the Host', 'error')
      return
    }
    if (!taskCenterCapable()) {
      deps.notify("This command's UI is not available in TSP yet", 'error')
      return
    }
    const opened = tasksBrowserOpener()
    void opened.then((result) => { // allowlist: result observer — the command owns the task
      if (result.kind === 'error' && typeof result.text === 'string' && result.text !== '') {
        deps.notify(result.text, 'error')
      }
    }, (error: unknown) => { // allowlist: diagnostics observer, the command owns the task
      deps.logError(`tui-runner: tasks browser UI entry failed: ${safeErrorMessage(error)}`)
    })
  }

  const tasksBrowserUiAvailable = (): boolean => tasksBrowserUiAdmitted()

  const registerCommands = (initial?: InitialCommandCatalog): void => {
    if (commandsRegistered) return
    commandsRegistered = true
    try {
      const installed = registerTuiCommands(
        runner(), initial,
        { ...(deps.directCatalog === undefined ? {} : { listGlobalCommands: deps.directCatalog.listGlobalCommands }) },
        deps.modelPresentation?.(),
        deps.presetPresentation?.(),
        // PR4-B2-A: the internal presentation seams the B2-A registrars consume.
        // The notice sink is the renderer-neutral one (the PiTui route and the
        // TSP Dock are the same seam); the ownership facts are read HERE because
        // the composition root owns both of their inputs — whether a PiTui
        // presentation is mounted (`deps.app`, the same live read every other
        // seam uses) and which command plane executes the invocation
        // (`deps.backend.kind`). Registration runs after the surface mount, so
        // the app fact is the real mounted state.
        {
          notify: deps.notify,
          titleRefusalNoticeOwner: titleRefusalNoticeOwner({
            pituiPresentation: deps.app() !== undefined,
            backendKind: deps.backend.kind,
          }),
          titleSuccessNoticeVisible: titleSuccessNoticeVisible({
            pituiPresentation: deps.app() !== undefined,
            backendKind: deps.backend.kind,
          }),
          // Image UX PR3-B: the LIVE composer getter of the mounted renderer.
          // Deliberately not cached — the mount (and any seat replacement) is
          // read at command time, exactly like `deps.app`.
          composer: () => deps.surface.composer(),
          // TSP I-C: the catalog commit reaches the mounted renderer through
          // the SAME live-read pattern — never a cached mount, never a second
          // catalog. The capability read is sampled per commit, so a presenter
          // that appears or goes away later changes the candidate set with it.
          installTspCommandCompletions: installation => {
            deps.surface.installTspCommandCompletions(installation)
          },
          // TSP I-D: the SAME live-read forwarding for the ONE inline-attachment
          // stager. No runner, no draft stores and no `TuiApp` cross this seam;
          // the mount owns the acceptance lifecycle, this owner owns nothing.
          installTspInlineAttachmentStager: stager => {
            deps.surface.installTspInlineAttachmentStager(stager)
          },
          tspCommandPickerCapabilities: () => deps.surface.tspCommandPickerCapabilities(),
        },
        // M5-W PR-C: the native `/web` presenter, read LIVE like the Model and
        // Preset ones (never a cached mount).
        deps.webPresentation?.(),
        // PO-5E: the same live read for the native `/acp` presenter.
        deps.acpPresentation?.(),
      )
      // Per-name degradation notice (M3-4 PR2): a Host-claimed name (the
      // Remote Host composition mounts `/export` itself) fails only ITS own
      // registration — later commands still installed. The user sees the
      // exact names, never a generic whole-pass failure.
      if (installed.registrationFailures.length > 0) {
        const names = installed.registrationFailures.join('; ')
        deps.logError(`tui-runner: commands not registered (claimed by the Host composition): ${names}`)
        deps.diag.warn('command name collisions', { failures: [...installed.registrationFailures] })
        deps.notify(`not registered (claimed elsewhere): ${names}`, 'error')
      }
      wasAdvertisedClaim = installed.wasAdvertised
      hostClaimOf = installed.hostClaimOf
      hostOriginClaimOf = installed.hostOriginClaimOf
      hostCatalogResolves = installed.hostCatalogResolves
      isSkillWrapperName = installed.isSkillWrapper
      refreshCommandCompletions = installed.refreshCommandCompletions
      withCommandDelivery = installed.withDelivery
      // PR-C (TSP-7): the `/model` UI entry exists only where the registration
      // really installed one. `registerTuiCommands` registers `/model` at its
      // frozen position before returning, so a missing member here can only
      // mean the registration degraded (a Host-claimed name): the surface then
      // refuses the composer control truthfully instead of guessing a route.
      modelPickerOpener = installed.openModelPicker
      // TSP-7 PR-G: the QUICK entry rides the SAME registration fact —
      // `registerTuiCommands` supplies both or neither.
      modelQuickOpener = installed.openModelQuick
      // TSP-7 Welcome D: the `/sessions` UI entry rides the SAME registration
      // fact — `registerTuiCommands` supplies it only when the `/sessions`
      // registration really installed one.
      sessionBrowserOpener = installed.openSessionBrowser
      // Mouse PR4: the `/tasks` UI entry rides its own registration fact. An
      // absent member means THAT registration degraded (a genuine Host-owned
      // `/tasks`/`/subagents`), so the status segment's action is refused.
      tasksBrowserOpener = installed.openTasksBrowserUi
      takeCommandDraftDisposition = installed.takeCommandDraftDisposition
      // The coordinator's surface hooks point INTO the command surface;
      // the command runtime's refresh facades (and the switch/first-session
      // path) route every post-mount refresh through `catalogRefreshRequest`.
      catalogCoordinator = new CatalogRefreshCoordinator({
        // PR4 §2.2: the coordinator target is branch-opaque. Direct feeds the
        // exact Agent to readSurfaceCatalog; Remote wraps its session id in a
        // target object and reads through the generation-fenced command
        // source (Host command + human-skill metadata, no Agent, no
        // Client-side fold).
        readAgent: (agent, readSignal) => {
          const remoteSessionId = remoteSessionIdOfCatalogTarget(agent)
          if (remoteSessionId !== undefined) {
            return readRemoteSurfaceCatalog(remoteSessionId, readSignal)
          }
          const directCatalog = deps.directCatalog
          if (directCatalog === undefined) {
            throw new Error('BUG: the Direct catalog read capability is unavailable')
          }
          return directCatalog.readSurfaceCatalog(agent as unknown as ExactAgent, readSignal)
        },
        // The sessionless (preset) target reads the STANDING skill catalog
        // through the catalog capability (migration M1.8). The location
        // identity is decided by the backend: Remote requires the confirmed
        // Host WorkspaceId captured at refresh admission; Direct is co-located
        // with the Host and reads its own client cwd. A Remote target without
        // a confirmed Workspace is a LOCAL unavailable/incomplete projection
        // (never an RPC with the Client cwd, never a fabricated complete []).
        readStanding: (presetId, workspaceId, readSignal): Promise<StandingSkillRead> => {
          if (deps.backend.kind === 'direct') {
            const location: StandingSkillLocation = { kind: 'co-located-directory', cwd: deps.clientCwd }
            return deps.catalog.skills.standing(presetId, location, readSignal)
          }
          if (workspaceId === undefined) {
            return Promise.resolve({
              catalog: { skills: [], complete: false },
              notice: 'Select a Host workspace to load skills.',
            })
          }
          const location: StandingSkillLocation = { kind: 'host-workspace', workspaceId }
          return deps.catalog.skills.standing(presetId, location, readSignal)
        },
        // §2.2/§16 final-install fence: the target's admission identity is
        // captured ONCE at refresh admission and only ever COMPARED before
        // installSnapshot. A live Session target is fenced by its transport
        // token; a sessionless (standing) target is fenced by the exact none
        // scope + generation, so a late standing read can never install under
        // a Session published while it was in flight. The Direct agent-scoped
        // target has no transport identity here — its reader owns the checks.
        ...(deps.remoteCommandSource === undefined ? {} : {
          captureTargetIdentity: () => {
            const sessionId = deps.ownership.currentSessionId()
            if (sessionId === undefined) {
              return { kind: 'sessionless', generation: deps.ownership.generation() }
            }
            const connectionGeneration = deps.remoteCommandSource!.connectionGeneration()
            if (connectionGeneration === undefined) return undefined
            return {
              kind: 'session',
              transportToken: deps.remoteCommandSource!.captureTransportToken(sessionId),
              connectionGeneration,
            }
          },
          isTargetCurrent: (identity: unknown) => {
            const captured = identity as {
              readonly kind?: 'session' | 'sessionless'
              readonly generation?: number
              readonly transportToken?: unknown
              readonly connectionGeneration?: unknown
            } | undefined
            if (captured?.kind === 'sessionless') {
              return deps.ownership.currentSessionId() === undefined
                && deps.ownership.generation() === captured.generation
            }
            const sessionId = deps.ownership.currentSessionId()
            if (sessionId === undefined || captured?.connectionGeneration === undefined) return false
            return Object.is(deps.remoteCommandSource!.connectionGeneration(), captured.connectionGeneration)
              && deps.remoteCommandSource!.isTransportTokenCurrent(sessionId, captured.transportToken)
          },
          onCommitted: (target, identity) => {
            if (target.kind !== 'agent') return
            const captured = identity as { readonly connectionGeneration?: unknown } | undefined
            if (captured?.connectionGeneration === undefined) return
            deps.session.onLiveCatalogApplied?.(target.key, captured.connectionGeneration)
          },
        }),
        installSnapshot: (next) => installed.installSnapshot(next),
        enterCatalogTransition: () => installed.enterTransition(),
      }, deps.signal, deps.diag)
      // Single authoritative exit for ALL catalog refreshes (startup, switch,
      // /reload, reconnect, and passive skills/change invalidations).
      catalogRefreshRequest = (request) => catalogCoordinator!.refresh(request)
      subscribeSkillsChangeEvents()
      // M3-6 PR2 §13.3.3: the Remote-only Connection-generation
      // invalidation subscription, installed AFTER the coordinator and the
      // refresh request slot exist. Capture-before-subscribe is mandatory
      // (§13.3.4): the official observable may notify SYNCHRONOUSLY at
      // subscription time, and the token identity (never a `firstEvent`
      // boolean) makes that immediate callback a no-op — no duplicate
      // startup refresh. The callback reads the CURRENT session id at
      // execution time (§6 Must 4), never a startup-captured id.
      if (deps.remoteCommandSource !== undefined) {
        observedRemoteConnectionGeneration = deps.remoteCommandSource.connectionGeneration()
        disposeRemoteConnectionGeneration =
          deps.remoteCommandSource.subscribeConnectionGeneration(() => {
            const source = deps.remoteCommandSource
            if (source === undefined) return
            const next = source.connectionGeneration()
            if (Object.is(next, observedRemoteConnectionGeneration)) return
            observedRemoteConnectionGeneration = next
            // M6-1 F8: the exact-Session policy facts belong to the OLD Host
            // generation. Revoke them and repaint NOW (the next display
            // refresh starts the new generation's controlled read) — this
            // rides the discriminant's ONE existing generation subscription,
            // never a second source subscription.
            deps.policy.invalidate()
            // The status refresh both repaints the revoked facts and starts
            // the new generation's controlled read (the observation's
            // read-admission fence is open on this transport edge).
            deps.status.refresh()
            // Disconnected / connecting (§6 Must 2): keep the last-good
            // Host claims; NO catalog RPC, no Session retain, no UI clear.
            if (next === undefined) return
            const sessionId = deps.ownership.currentSessionId()
            if (sessionId === undefined) {
              runOwned(
                'remote reconnect standing refresh',
                async () => {
                  // The reconnect subscription does not replace the launch
                  // Workspace preflight. Wait for that EXISTING single-flight
                  // completion, then re-read the owner and the confirmed
                  // Host WorkspaceId at execution time.
                  if (catalogRefreshRequest === undefined) return undefined
                  await deps.session.awaitWorkspacePreflight?.()
                  // The surface may have retired while waiting: the retired
                  // refresh slot owns no continuation and must not error.
                  if (catalogRefreshRequest === undefined) return undefined
                  const currentSessionId = deps.ownership.currentSessionId()
                  if (currentSessionId !== undefined) {
                    return refreshLiveCatalogById(currentSessionId, 'invalidation')
                  }
                  if (confirmedHostWorkspaceId() === undefined) return undefined
                  return requestCatalogRefresh({
                    source: 'invalidation',
                    target: standingTargetOf(deps.presets.pending() ?? deps.presets.launch),
                  })
                },
                { diag: deps.diag, sessionId: () => deps.ownership.currentSessionId() },
              )
              return
            }
            runOwned(
              'remote reconnect catalog refresh',
              () => refreshLiveCatalogById(sessionId, 'invalidation'),
              {
                diag: deps.diag,
                sessionId: () => deps.ownership.currentSessionId(),
              },
            )
          })
      }
    } catch (error) {
      // A failed registration must not lock the surface forever (a locked
      // flag would leave every later command resolving to a plain message
      // silently): reset the flag for a later retry and surface the
      // failure visibly instead of swallowing it.
      commandsRegistered = false
      const message = safeErrorMessage(error)
      deps.logError(`tui-runner: command registration failed: ${message}`)
      deps.diag.error('command registration failed', { error: message, ...(error instanceof Error && error.stack ? { stack: error.stack } : {}) })
      deps.notify(`command registration failed: ${message}`, 'error')
    }
  }


  /**
   * Build + store the TuiCommandRunner facade. Late-built on purpose: the
   * facade consumes the submission deps (A5b-4) and, through them, the whole
   * presentation surface. The composition calls this right after binding the
   * semantic command runtime, before any registration. Every moved `let` slot
   * that registration rebinds (`withCommandDelivery`) is read through the
   * local accessor at call time, never captured by value.
   */
  /** The BOUND semantic command runtime (A3-5): it owns the scope/currentness
   *  fence and the facade shapes; every Direct fact is injected here as a
   *  narrow surface hook, and the Host skill catalog reads go through the
   *  semantic capability. The binding is command-owned; only the Host-session
   *  reads it needs stay in the composition root (`deps.direct`). */
  const attachRuntime = (): void => {
    const runtime = bindCommandRuntime({
      scope: deps.sessionScope,
      session: {
        ensureSession: () => deps.session.ensureSession(),
        withWriter: (scope, task) => deps.session.withWriter(scope, task),
      },
      skills: deps.catalog.skills,
      policy: deps.policy,
      surface: {
        // PR4 §2.2: the Direct seams above (scoped commands, running, routing,
        // stats, last assistant text) are Direct-only; the Remote branch
        // supplies its own projection-backed equivalents below through the
        // injected remote facts. The DISCRIMINATOR is the backend kind.
        listScopedCommands: () => deps.backend.kind === 'direct'
          ? deps.direct.listScopedCommands()
          : remoteListScopedCommands(),
        sessionRunning: (sessionId) => deps.backend.kind === 'direct'
          ? attachmentForSession(sessionId).status === 'running'
          : (deps.remoteFacts?.running(sessionId) ?? false),
        sessionRouting: (sessionId) => {
          if (deps.backend.kind !== 'direct') {
            // Provider/model use the SAME effective-selection port as the
            // picker/status: a legal empty Session follows the current Host
            // default, while an absent/malformed/pre-hydration projection stays
            // unknown. Cwd remains the exact Session's own status fact.
            const selection = deps.backend.catalog.models.sessionSelection(sessionId)
            const facts = deps.remoteFacts?.sessionStatus(sessionId)
            return {
              provider: selection?.provider,
              model: selection?.model,
              cwd: facts?.cwd ?? '',
            }
          }
          const agent = attachmentForSession(sessionId)
          // `provider`/`model` are OPTIONAL in the DSH AgentOptions contract and
          // the Direct composition may leave them unset: their absence is real
          // semantic optionality, never an invariant break.
          // `cwd` is the Session's EFFECTIVE directory (the same-session status
          // projection), NOT the immutable header project: a committed
          // `working-directory/change` moves every following command's directory,
          // and an UNAVAILABLE read falls back to the documented Direct
          // Client-local execution cwd — never to the old header project.
          return {
            provider: agent.options.provider,
            model: agent.options.model,
            cwd: deps.backend.sessionReader.sessionStatus(sessionId)?.cwd ?? deps.clientCwd,
          }
        },
        sessionStats: (sessionId) => deps.direct.sessionStats(sessionId),
        lastAssistantText: (sessionId) => deps.direct.lastAssistantText(sessionId),
        refreshLiveCatalog: async (sessionId, source) => {
          if (!catalogRefreshAvailable()) return { kind: 'failed', error: 'catalog refresh unavailable' }
          // PR4 §2.2: the Remote live refresh reads the command source
          // (generation-fenced metadata) with the session id as the target —
          // never a Direct Agent resolution.
          if (deps.backend.kind !== 'direct') {
            return requestCatalogRefresh({
              source,
              target: { kind: 'agent', key: deps.ownership.generation() },
              agent: remoteCatalogTargetOf(sessionId),
            })
          }
          // SYNC admission: the exact Direct owner is captured HERE, before the
          // read awaits (§10.2).
          const agent = attachmentForSession(sessionId)
          return requestCatalogRefresh({
            source,
            target: { kind: 'agent', key: deps.ownership.generation() },
            agent: deps.toCatalogAgent(agent),
          })
        },
        refreshStandingCatalog: (presetId, source) => {
          if (!catalogRefreshAvailable()) {
            return Promise.resolve({ kind: 'failed', error: 'catalog refresh unavailable' })
          }
          return requestCatalogRefresh({ source, target: standingTargetOf(presetId) })
        },
        promptAdmission: (sessionId, line, task) =>
          // M3-4 PR3 (§10.2): the Remote branch RETIRES the Direct-Agent
          // admission hook — the exact-owner resolution must not even run
          // (argument evaluation would throw); Host business admission lives
          // in the official Session write path. The DISCRIMINATOR is the
          // explicit backend kind, never a capability flag (a future Remote
          // shell-completion carrier must not silently re-open Direct
          // attachment admission).
          deps.backend.kind === 'direct'
            ? deps.direct.promptAdmission(attachmentForSession(sessionId), draftHasImages(line, deps.drafts.images), async () => task())
            : Promise.resolve(task()) as never,
      },
    })
    buildRunner(runtime)
  }

  const buildRunner = (runtime: CommandRuntime): TuiCommandRunner => {
    const facade: RunnerFacade<Selection, Id> = {
      ctx: deps.ctx,
      app: deps.app(),
      get sessionBrowserPresentation() { return deps.sessionBrowserPresentation?.() },
      get sessionBrowserStatus() { return deps.sessionBrowserStatus?.() },
      get workspaceArchive() { return deps.workspaceArchive?.() },
      get sessionBrowserView() { return deps.sessionBrowserView?.() },
      get sessionArchiveAction() { return deps.sessionArchiveAction?.() },
      diag: deps.diag,
      get currentSessionId() { return deps.ownership.currentSessionId() },
      // The A3-5 semantic command runtime (scope/currentness, scoped catalog,
      // skill execution, stats/read, catalog refresh, prompt admission and the
      // writer exposure) — the runner delegates these members to it.
      ...runtime,
      // Completion-notification preference setters (the /settings panel
      // writes): the controller applies the parsed value immediately and
      // the panel persists the raw string through the config port.
      setNotificationMode: (mode) => deps.surface.setNotificationMode(mode),
      setNotificationMethod: (method) => deps.surface.setNotificationMethod(method),
      currentNotificationMode: () => deps.surface.currentNotificationMode(),
      currentNotificationMethod: () => deps.surface.currentNotificationMethod(),
      setTerminalProgressMode: (mode) => deps.surface.setTerminalProgressMode(mode),
      workspaceNextIntent: deps.session.workspaceNextIntent,
      ensureSession: () => deps.session.ensureSession(),
      ...(deps.session.activateFirstSession === undefined ? {} : { activateFirstSession: deps.session.activateFirstSession }),
      ...(deps.session.supersedeFirstActivation === undefined ? {} : { supersedeFirstActivation: deps.session.supersedeFirstActivation }),
      ...(deps.session.isFirstActivationPending === undefined ? {} : { isFirstActivationPending: deps.session.isFirstActivationPending }),
      ...(deps.session.navigationPending === undefined ? {} : { sessionNavigationPending: deps.session.navigationPending }),
      awaitWorkspacePreflight: deps.session.awaitWorkspacePreflight === undefined
        ? undefined
        : () => deps.session.awaitWorkspacePreflight!(),
      // The create-boundary AUTO Workspace re-proof (`/new`). The session owner
      // is the only holder of the Client-local equivalence evidence, so the
      // facade must forward its validator: a dropped member makes every Remote
      // sessionless `/new` treat a preflight-confirmed candidate as stale and
      // refuse the create.
      validateAutoWorkspace: deps.session.validateAutoWorkspace === undefined
        ? undefined
        : () => deps.session.validateAutoWorkspace!(),
      get selected() { return deps.model.selected },
      // Legacy/display facade: the newest SESSIONLESS `/model` intent (pending
      // or unresolved) falling back to the persisted global default. A fresh
      // create never seeds from it — the Direct adapter captures the persisted
      // Host default at admission.
      defaultSelection: () => deps.model.defaultIntent.intent ?? deps.model.currentDefault(),
      get defaultIntent() { return deps.model.defaultIntent.intent },
      get defaultIntentRecord() { return deps.model.defaultIntent.record },
      get defaultIntentOutcome() { return deps.model.defaultIntent.outcome },
      awaitPendingDefaultWrite: (signal) => deps.model.awaitPendingDefaultWrite(signal),
      modelDefaultWritePending: () => deps.model.defaultWritePending(),
      trackDefaultWrite: (write) => deps.model.trackDefaultWrite(write),
      setModelSelectionPending: (selection, token, status) => deps.model.setPending(selection, token, status),
      reconcileDefaultIntent: (persisted) => deps.model.reconcileDefaultIntent(persisted),
      setDefaultIntent: (next) => deps.model.setDefaultIntent(next),
      settleIntent: (id, outcome) => deps.model.settleIntent(id, outcome),
      get tuiSettings() { return deps.tuiSettings },
      // /new and /fork create through the session lifecycle port (semantic
      // requests — the Direct adapter resolves the preset composition).
      agents: deps.agents,
// M2: apply the persisted footer mode + layout (shared by /settings,
      // /reload and the startup path).
      applyFooterSettings: (doc, saved) => deps.settings.applyFooterSettings(doc, saved),
      // The session READ port (migration M1.3): /sessions, /resume, /search,
      // the title batches, the context measurement and the export read go
      // through the port, never ctx directly.
      sessionReader: deps.backend.sessionReader,
      sessionMarkdown: deps.backend.sessionMarkdown,
      sessionWorkspaceFacts: deps.backend.sessionWorkspaceFacts,
      ...(deps.backend.sessionBrowserStatus === undefined
        ? {}
        : { sessionBrowserStatus: deps.backend.sessionBrowserStatus }),
      hostDirectoryBrowse: deps.backend.hostDirectoryBrowse,
      // M6-1 F8: the exact-Session policy port (read + write), forwarded
      // unchanged — the observation owner above is its read consumer.
      sessionPolicy: deps.backend.sessionPolicy,
      // FR1: the exact-Root Team mode port, forwarded unchanged. The `/model`
      // command owns its scope admission and writer; the picker only presents.
      ...(deps.backend.teamMode === undefined ? {} : { teamMode: deps.backend.teamMode }),
      // The opaque Host-generation identity the write chain binds its ACK and
      // readback to (undefined on Direct).
      sessionPolicyGeneration: () => deps.policyGeneration?.(),
      ...(deps.backend.forwardedAnswerEligibility === undefined
        ? {}
        : { forwardedAnswerEligibility: deps.backend.forwardedAnswerEligibility }),
      ...(deps.backend.subscribeForwardedAnswerEligibility === undefined
        ? {}
        : { subscribeForwardedAnswerEligibility: deps.backend.subscribeForwardedAnswerEligibility }),
      // PR D2: the explicit About/status force — measure NOW through the
      // coordinator (mark dirty + semantic reader), repaint the footer
      // cheaply, and return the fresh (or last-good) value for the panel.
      // Panel and footer share ONE cached measurement: no duplicate reads
      // against the coordinator's cache, no stale footer after an explicit
      // status (round-8 finding).
      forceContextMeasurement: () => deps.status.forceContextMeasurement(),
      // C3: the SAME force with its observation (one coordinator measurement,
      // no duplicated force) and the narrow status-invalidation trigger (the
      // composition's StatusStore subscription, forwarded unchanged).
      forceContextMeasurementResult: () => deps.status.forceContextMeasurementResult(),
      backendKind: deps.backend.kind,
      // M6 UX PR2: the process-local daemon administration capability, when
      // this composition can prove the official local Profile identity.
      ...(deps.backend.profileDaemonAdmin === undefined
        ? {}
        : { profileDaemonAdmin: deps.backend.profileDaemonAdmin }),
      // M6 UX PR2: the transient daemon→direct user-conversion intent,
      // forwarded unchanged to the Settings command layer.
      ...(deps.backend.recordBackendExitTransition === undefined
        ? {}
        : { recordBackendExitTransition: deps.backend.recordBackendExitTransition }),
      subscribeSessionScopeInvalidation: (listener) => deps.status.subscribeSessionScopeInvalidation(listener),
      // The session WRITE port (D2.1): ordinary prompts, Ctrl+S batch
      // delivery, exact queue removal, cancel and title ops go through the port.
      sessionWriter: deps.backend.sessionWriter,
      // The interaction port (migration M1.6): approval/question authority.
      interaction: deps.backend.interaction,
      // The catalog port (migration M1.8): models/providers, presets and
      // skills — commands read Host catalogs through semantic DTOs.
      catalog: deps.backend.catalog,
      // The config port (migration M1.9): settings, provider profiles,
      // credentials, authorization, permissions and the preset default.
      config: deps.backend.config,
      // The Host-file port (migration M1.10): `@`-mention discovery and
      // send-time canonicalization against the Host filesystem.
      hostFile: deps.backend.hostFile,
      // M5-W PR-C: the Split-Client Web frontend control (`/web`). The command
      // layer owns every read/write through this ONE port; the presenters never
      // reach the Host.
      webAccess: deps.backend.webAccess,
      // PO-1B / PR-B: the Split-Client local ACP listener control for the
      // `Settings → Host → ACP access` page (and the TSP native picker).
      acpAccess: deps.backend.acpAccess,
      // FR3: the ONE official Host MCP manager port for the Settings page.
      mcpServers: deps.backend.mcpServers,
      cuaAccess: deps.backend.cuaAccess,
      pluginManager: deps.backend.pluginManager,
      hostShellCompletion: deps.backend.hostShellCompletion,
      // The readable-transcript business capability is NOT a pre-read flag:
      // the command only acknowledges, and the post-success save owner reads
      // the official Session Markdown port at save time (`none`/`unavailable`
      // are reported then). The Client-local save dialog is the mounted-app
      // capability the handler checks.
      // The minimal commands registry for the TUI's OWN registrations
      // (migration M1.11) — the runner assembly dependency, never a Host
      // capability exposed to command handlers. Direct-only on PR4: the
      // Remote branch registers nothing into the Host service.
      commandRegistry: deps.commandsRegistry(),
      // The Client-owned registry (PR4 §D2): the TUI's OWN execution surface
      // on Remote; the shared definition owner on both branches.
      clientCommands: deps.clientCommands,
      cwd: deps.clientCwd,
      imageStore: deps.drafts.images,
      fileStore: deps.drafts.files,
      // Issue #7: `/copy` uses the SAME shared user-clipboard delivery
      // policy as the fullscreen selection (see copySelection above).
      copyToClipboard: (text) => copyToClipboard(text, deps.client.runCopyCommand, deps.client.copyEnv),
      // The deployment image policy, re-read dynamically so a runtime
      // reconfiguration is picked up (plan §10.1: never a cached copy).
      imageLimits: () => deps.imageLimits(),
      // Post-admission only (an image placeholder insert): the TSP renderer
      // never runs this path, so an absent PiTui app is a committed no-op.
      insertIntoEditor: (text) => deps.app()?.insertIntoEditor(text),
      // The shared prepared-input pipeline (skills build their message
      // through this — review finding 4).
      prepareDraftMessage: (text) => prepareUserMessage(text, deps.drafts.images, deps.submission.prepareDeps()),
      // PR4 review round: the Remote branch's skill-gesture delivery must use
      // the transport-aware preparation (PreparedPrompt), exactly like an
      // ordinary prompt; absent on Direct.
      ...(deps.prepareTransportMessage === undefined ? {} : {
        prepareTransportMessage: (text: string, requestId: string) => deps.prepareTransportMessage!(text, requestId),
      }),
      // M5: the extension registries (commands/themes/settings/autocomplete/
      // keybindings), when the extension service is mounted. The /settings
      // and /theme pickers read them; undefined degrades to the host-only
      // panel.
      get extensions() { return deps.extensions.current() },
      recordExtensionError: (ref, error) => deps.extensions.recordError(ref, error),
      clearExtensionError: (ref) => deps.extensions.clearError(ref),
      /** The live session's workspace cwd (header), falling back to the
       * process cwd before any session exists; the footer/welcome/
       * completions/history follow it so a session switch updates the
       * whole surface. */
      sessionCwd: () => deps.status.sessionCwd(),
      signal: deps.signal,
      progressUpdatesState: deps.promptState.progressUpdates,
      responseStyleState: deps.promptState.responseStyle,
      gitAttributionState: deps.promptState.gitAttribution,
      /** Canonical display surface: /display and /focus compatibility both
       * read and mutate the shared DisplayState through one setter. */
      displayPreset: () => deps.displayState.preset,
      setDisplayPreset: (preset) => deps.settings.setDisplayPreset(preset),
      onDisplayPresetMutated: () => deps.settings.onDisplayPresetMutated?.(),
      /** @deprecated Focus compatibility facade. */
      focusEnabled: () => isFocusDisplayPreset(deps.displayState.preset),
      setFocusMode: (enabled) => { deps.settings.setDisplayPreset(enabled ? 'focus' : 'full') },
      get pendingPreset() { return deps.presets.pending() },
      set pendingPreset(id: string | undefined) { deps.presets.setPending(id) },
      /** The effective preset id for COLD (sessionless) reads: the run-local
       * pending override ahead of the launch-time --preset (the SAME
       * precedence ensureSession uses); undefined = the saved/default
       * preset applies. */
      get effectivePresetId() { return deps.presets.pending() ?? deps.presets.launch },
      applyPermissionPreset: async (scope, presetId, presetSignal) => {
        // A stale scope BEFORE the dispatch proves nothing ran: report `refused`
        // with the REAL stale reason.
        if (!deps.sessionScope.isCurrent(scope)) return { ownership: 'refused' as const, reason: 'stale' as const }
        // SB-3: an archived/unprovable Session admits NO targeted Host write,
        // even though this bypasses the ordinary writer barrier. Preserve the
        // real archive view: a proven archive and an unprovable state are
        // distinct refusals, never one generic "session changed" claim.
        const archive = deps.archiveEligibility?.(scope.sessionId) ?? 'current'
        if (archive !== 'current') {
          return {
            ownership: 'refused' as const,
            reason: archive === 'archived' ? 'archived' as const : 'archive-unknown' as const,
          }
        }
        // PR5 v2 §1D: NO Direct-Agent prerequisite — the permission preset
        // apply is transport-neutral (ConfigPort → the official
        // /permission path); a Remote session must reach it without any
        // in-process Agent resolution.
        // The official `/permission` command requires a live signal: an
        // explicit per-operation one is preferred, otherwise this command
        // surface's own lifetime signal applies (never an orphan controller).
        const outcome = await deps.backend.config.permissions.applyPermissionPreset(
          scope.sessionId,
          presetId,
          presetSignal ?? deps.signal,
        )
        // The operation WAS dispatched. Losing the surface after the fact must NOT
        // erase what the port settled (`src/runtime/write-outcome.ts`: ownership and
        // settlement are independent axes) — the caller may not claim "not applied".
        if (!deps.sessionScope.isCurrent(scope)) return { ownership: 'superseded' as const, outcome }
        return { ownership: 'current' as const, outcome }
      },
      setSessionApprovalPolicy: async (scope, value, signal) => {
        // M6-1 F8: the transport-neutral exact-Session approval write. A stale
        // scope BEFORE the dispatch proves nothing ran (`superseded`); a
        // dispatched write keeps whatever the port settled even when the
        // surface moved on — the two independent axes of
        // `src/runtime/write-outcome.ts`. No Direct-Agent prerequisite: the
        // Remote session reaches the SAME semantic through
        // `piTuiSessionPolicy/setApproval`.
        if (!deps.sessionScope.isCurrent(scope)) return { ownership: 'superseded' as const, outcome: undefined }
        // SB-3: the same bypass admission as the permission preset, AFTER the
        // original scope check. The real archive view is preserved: a proven
        // archive and an unprovable state are distinct refusals.
        const archive = deps.archiveEligibility?.(scope.sessionId) ?? 'current'
        if (archive !== 'current') {
          return {
            ownership: 'current' as const,
            outcome: {
              kind: 'refused' as const,
              reason: archive === 'archived' ? 'archived' as const : 'archive-unknown' as const,
            },
          }
        }
        const outcome = await deps.backend.sessionPolicy.setApproval(
          scope.sessionId,
          value,
          signal ?? deps.signal,
        )
        if (!deps.sessionScope.isCurrent(scope)) return { ownership: 'superseded' as const, outcome }
        return { ownership: 'current' as const, outcome }
      },
      switchSession: (sessionId, expectedScope) => deps.session.switchSession(sessionId, expectedScope),
      ...(deps.session.switchSessionOutcome === undefined ? {} : { switchSessionOutcome: (sessionId, expectedScope) => deps.session.switchSessionOutcome!(sessionId, expectedScope) }),
      forkSession: async (sourceSessionId) => {
        const result = await deps.session.forkSession(sourceSessionId)
        // The ONE `/fork` success notice. `kind: 'success'` alone also covers a
        // superseded/parked child, so the adopted navigation identity — and its
        // currentness — is the only admissible proof that the user is now IN the
        // forked session. Emitted AFTER the await: the child's hydration (whose
        // tail clears the notice area) is awaited inside the fork, so this
        // notice survives on the new session's surface. `/rewind` has its own
        // adoption path and its own notice.
        if (result.kind === 'success'
          && result.adoptedNavigation !== undefined
          && deps.session.isNavigationCurrent(result.adoptedNavigation)) {
          deps.notify('Forked to a new session', 'info')
        }
        return result
      },
      transitionTo: (steps) => deps.session.transitionTo(steps),
      ...(deps.session.transitionToActualId === undefined ? {} : { transitionToActualId: deps.session.transitionToActualId }),
      currentPreset: deps.presets.current,
      sessionBlank: deps.presets.blank,
      // PR D2: the command surface's generic refresh is UI-only (a
      // measurement-triggering command uses refreshContextMeasurement or
      // the context-force port call directly).
      refreshStatus: () => deps.status.refresh(),
      updateWelcomeCard: () => deps.status.updateWelcomeCard(),
      openJobView: (jobId) => deps.surface.openJobView(jobId),
      // The zero-arg runner callback (commands.ts) is the `/tasks` surface:
      // it opens the FULL browser explicitly.
      openTasksBrowser: () => deps.surface.openTasksBrowser('full'),
      openScheduleWorkspace: () => deps.surface.openScheduleWorkspace(),
      // PR-Q: `/queue` forwards to the application-level manager; the command
      // surface owns no queue state and performs no Host write.
      openQueueManager: () => deps.surface.openQueueManager?.() ?? {
        kind: 'error',
        text: 'Queue management is unavailable',
      },
      // Delivered files (PR1 / M2): the functional read capability the
      // `/deliverables` handler forwards to the mounted surface; no Folder or
      // runtime object crosses this seam.
      deliveredFilesSnapshot: () => deps.surface.deliveredFilesSnapshot(),
      openRewindPicker: deps.openRewindPicker,
      // `/plugins` opens the profile-wide Plugin Manager panel (P1-A). It is
      // NOT session-owned: it never creates or switches a Session.
      createPluginManagerPage: (onYieldNavigation, onManageComputerUse) => deps.pluginManager.page(onYieldNavigation, onManageComputerUse),
      // The attachment-intake UX fence: the ONE production reader of the
      // transition gate. Staging an attachment while a transition is in flight
      // (quiesce → commit) would inject a draft into a session about to be
      // retired. Semantic session writes never read this flag — they admit
      // through the operation barrier (SessionRuntime.withWriter).
      sessionTransitionPending: () => deps.transition.pending(),
      // The single-writer session-transition gate: ordinary /new and
      // command-side switches run create AND commit inside one exclusive
      // section via this seam. Host fork dispatch is outside this FIFO;
      // forked-child adoption and rewind navigation use their own gated
      // adoption path. `navigation` opts a USER NAVIGATION into the runtime's
      // backend-owned admission: a `stop-and-quiesce` backend stops the
      // captured owner before the admitted-writer drain, a `detach-client`
      // backend only re-checks the captured scope; `/preset` and every other
      // transition keep the plain admission.
      withSessionTransition: <T>(task: () => Promise<T> | T, navigation?: NavigationIntent) =>
        deps.transition.run(async () => {
          try {
            return await task()
          } finally {
            // A command may fail during preflight before it calls
            // transitionTo; do not leave a deferred recall unresolved.
            deps.submission.settleQueueRecalls(false)
          }
        }, navigation),
      enterView: (childId: Id, label: string | undefined, mode: 'one-shot' | 'continuable', parentSessionId: Id, activity: 'running' | 'inactive') =>
        deps.viewer.enterView(childId, label, mode, parentSessionId, activity),
      requestExit: deps.requestExit,
      ...(deps.requestClientReload === undefined ? {} : {
        requestClientReload: () => deps.requestClientReload!(),
      }),
      beginClientWrite: () => deps.submission.beginClientWrite(),
      exit: deps.exit,
    }
    // The ONE generic→concrete bridge of this owner: the frozen
    // `TuiCommandRunner` contract names the Host selection/session-id types,
    // which cannot be imported here (boundary rule). The composition root
    // instantiates the generics with exactly those Host types, so this cast is
    // an identity at every instantiation; the facade itself is fully
    // type-checked against `RunnerFacade<Selection, Id>` above.
    runnerFacade = facade as unknown as TuiCommandRunner
    return runnerFacade
  }

  const catalogRefreshAvailable = (): boolean => catalogRefreshRequest !== undefined
  const requestCatalogRefresh = (request: CatalogRefreshRequest): Promise<CatalogRefreshOutcome> => {
    if (catalogRefreshRequest === undefined) return Promise.reject(new Error('the command catalog is not registered'))
    // OWNER ADMISSION: a live Session owns the official catalog
    // (`skills.list` + commands). A sessionless standing refresh is admitted
    // only while the surface owns no Session — `Add directory` stays reachable
    // from a live Session Workspace and a startup preflight may race the first
    // Session commit, so EVERY preset/workspace request passes this fence.
    if (request.target.kind === 'preset' && deps.ownership.currentSessionId() !== undefined) {
      return Promise.resolve({ kind: 'superseded' })
    }
    // An explicit owner refresh is the ONLY place a failed private
    // invalidation stream is re-established (never a hidden retry loop).
    deps.catalog.skills.rearmSkillsChange?.()
    return catalogRefreshRequest(request)
  }
  const disposeCatalog = (): void => {
    // M3-6 PR2 §13.3.6: release the Remote generation listener FIRST (a
    // late generation callback after disposal must not start a read), then
    // dispose the coordinator. M3-6 PR3: both one-shot slots and the refresh
    // request are retired BEFORE either callback runs, so a throwing official
    // unsubscribe can neither skip the coordinator disposal nor leave a live
    // refresh path behind this surface; the collected failure is surfaced
    // after both attempts.
    const generationUnsubscribe = disposeRemoteConnectionGeneration
    const skillsUnsubscribe = disposeSkillsChange
    const coordinator = catalogCoordinator
    disposeRemoteConnectionGeneration = undefined
    disposeSkillsChange = undefined
    skillsChangeSubscribed = false
    catalogCoordinator = undefined
    // A late event can still reach the coalescing gate after teardown. Clearing
    // the request slot makes both refresh paths no-ops (they guard on undefined)
    // instead of touching the disposed coordinator.
    catalogRefreshRequest = undefined
    // ORDER: the Host/Direct invalidation subscription is released FIRST (no
    // late frame can start a read), then the Remote generation listener, then
    // the coordinator. One throwing disposer never skips the remaining steps.
    runSyncDisposalSteps('command catalog disposal', [
      () => skillsUnsubscribe?.(),
      () => generationUnsubscribe?.(),
      () => coordinator?.dispose(),
    ])
  }

  return {
    attachRuntime,
    register: registerCommands,
    refreshLiveCatalog,
    refreshLiveCatalogById,
    wasAdvertisedClaim: (name) => wasAdvertisedClaim?.(name) === true,
    hostClaimOf: (parsed) => hostClaimOf?.(parsed),
    hostOriginClaimOf: (parsed) => hostOriginClaimOf?.(parsed),
    hostCatalogResolves: (name) => hostCatalogResolves?.(name) === true,
    isSkillWrapperName: (name) => isSkillWrapperName?.(name) === true,
    takeCommandDraftDisposition: (commandId) => takeCommandDraftDisposition?.(commandId),
    refreshCompletions: () => refreshCommandCompletions?.(),
    // The delivery binding is a LATE-REBOUND slot: read it on every call, or the
    // owner would hand out the pre-registration default forever.
    withCommandDelivery: (delivery, run) => withCommandDelivery(delivery, run),
    openModelPicker,
    modelPickerAvailable,
    openModelQuick,
    // TSP-7 Welcome D: the `/sessions` UI entry and its real availability.
    openSessionBrowser,
    openStartupSessionBrowser,
    sessionBrowserAvailable,
    // Mouse PR4: the `/tasks` UI entry and its real availability (the
    // registration fact AND the live mounted Task Center capability).
    openTasksBrowserUi,
    tasksBrowserUiAvailable,
    requestCatalogRefresh,
    catalogRefreshAvailable,
    isSkillInvocation,
    clientCommands: deps.clientCommands,
    clientClaimsLine: (parsed) => deps.clientCommands.claimsLine(parsed),
    agentForLiveScope,
    attachmentForSession,
    disposeCatalog,
    buildRunner,
    runner,
  }
}

/**
 * The Remote live-catalog composition (PR4 §2.2/§16), extracted so the
 * PRODUCTION read is directly regression-testable (review round 3: a
 * hand-made snapshot cannot prove the reader's provider isolation).
 *
 * Provider isolation is symmetric: a rejected commands provider degrades to
 * an `issues` entry — the coordinator's `mergePartial` then keeps the
 * last-good Host claims — while a FULFILLED skills provider still updates its
 * own field. A transport supersession (the admission token no longer live
 * after BOTH settles, or an authoritative `undefined` from the commands read)
 * invalidates the whole snapshot instead: it may mix two bindings' facts.
 * @param input - the production seams and the session/signal.
 * @returns the composed snapshot for the coordinator.
 */
export async function composeRemoteSurfaceCatalog(input: {
  readonly source: {
    readCommands(sessionId: string, signal?: AbortSignal): Promise<readonly import('../../domain/catalog/surface.ts').SurfaceCommandSummary[] | undefined>
    captureTransportToken(sessionId: string): unknown
    isTransportTokenCurrent(sessionId: string, token: unknown): boolean
  }
  readonly listHumanSkills: (sessionId: string, signal?: AbortSignal) => Promise<import('../../domain/catalog/skill.ts').HumanSkillCatalog | undefined>
  readonly sessionId: string
  readonly signal: AbortSignal
}): Promise<import('../../domain/catalog/surface.ts').SurfaceCatalogSnapshot> {
  const { source, listHumanSkills, sessionId, signal } = input
  // §2.2 admission capture: the transport identity (Connection generation +
  // exact binding) is taken BEFORE any provider read; every settle is
  // re-checked against THIS frozen token (§16: a same-id binding rollover or a
  // Connection replacement must invalidate the refresh — the reader's own
  // fences cover each provider's round-trip, this covers the COMBINED settle:
  // one provider may settle before the rollover and the other after).
  const admissionToken = source.captureTransportToken(sessionId)
  const [commandsResult, skillsResult] = await Promise.allSettled([
    source.readCommands(sessionId, signal),
    listHumanSkills(sessionId, signal),
  ])
  signal.throwIfAborted()
  // Combined-settle fence: after BOTH providers settled, the admission
  // transport must still be live.
  if (!source.isTransportTokenCurrent(sessionId, admissionToken)) {
    throw new SupersededReadError('the connection changed during the catalog refresh')
  }
  const issues: Array<import('../../domain/catalog/surface.ts').SurfaceCatalogIssue> = []
  let commands: readonly import('../../domain/catalog/surface.ts').SurfaceCommandSummary[] = []
  if (commandsResult.status === 'rejected') {
    const reason = commandsResult.reason
    if (reason instanceof SupersededReadError) throw reason
    // A FAILED commands provider degrades to an issue (never an empty
    // success): mergePartial keeps the last-good Host claims for this field.
    issues.push({ provider: 'commands', message: safeErrorMessage(reason) })
  } else if (commandsResult.value === undefined) {
    throw new SupersededReadError('the connection changed during the catalog refresh')
  } else {
    commands = [...commandsResult.value].sort((left, right) => left.name < right.name ? -1 : 1)
  }
  // The skills provider is handled INDEPENDENTLY: its fulfilled result is
  // always used (a commands failure never discards it), and its own failure
  // / incompleteness / unavailability degrades only its field. An
  // `undefined` fulfillment is the port's declared "no skill registry
  // reachable for this session" (catalog-port §listHumanSkills) — a
  // truthful-unavailable OBSERVATION, never an empty success: it degrades
  // to a skills issue so the coordinator's merge keeps the last-good
  // skills (a same-target transient registry loss must not erase the
  // installed set; a genuinely empty-but-complete catalog still clears it).
  let skills: readonly import('../../domain/catalog/skill.ts').HumanSkillSummary[] = []
  if (skillsResult.status === 'fulfilled') {
    if (skillsResult.value === undefined) {
      issues.push({ provider: 'skills', message: 'the skill registry is unreachable for this session' })
    } else {
      skills = skillsResult.value.skills
      if (skillsResult.value.complete !== true) {
        issues.push({ provider: 'skills', message: 'incomplete skill observation' })
      }
    }
  } else {
    issues.push({ provider: 'skills', message: safeErrorMessage(skillsResult.reason) })
  }
  return Object.freeze({
    commands: Object.freeze(commands),
    scopedCommands: Object.freeze([]),
    skills: Object.freeze([...skills]),
    issues: Object.freeze(issues.map(issue => Object.freeze({ ...issue }))),
  })
}
