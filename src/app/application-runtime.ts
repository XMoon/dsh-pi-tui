/**
 * The transport-neutral application-composition result (M3-4 PR1): what the
 * application composition root (`app/bootstrap.ts`) needs from whichever
 * backend application runtime the internal selection seam picked — the
 * semantic `Backend` plus the Session owner pair the transport-neutral session
 * runtime consumes, and the LATE transport disposal slot.
 *
 * This is NOT a new Backend SDK: it only groups the already-required
 * application composition ownership. Direct-only helpers (compose/agentFor/
 * queueAgentFor/modelSelections/...) stay on `DirectApplicationRuntime`;
 * later M3-4 PRs replace their individual Direct assumptions through their
 * owning domains, never through a speculative neutral facade here.
 *
 * `disposeTransport()` disposes adapter/transport composition AFTER the
 * application/session owners have completed their own retirement; for Direct
 * it is a no-op (the Direct backend owns no transport graph). It must never
 * retire the currently selected Session — that remains `app/session`
 * ownership.
 *
 * Transport-neutral by contract: this module must not import
 * `@deepseek-ai/dsh-agent`, `app/remote/**` or `runtime/remote/**`.
 * @module @xmoon76/dsh-pi-tui/app/application-runtime
 */

import type { PresentationReader } from '../runtime/presentation-read-port.ts'
import type { SessionReader } from '../runtime/session-reader-port.ts'
import type { ImageAttachmentRefLike } from '../domain/media/types.ts'
import type { TerminalProgressOutcome } from '../domain/terminal-progress/settings.ts'
import type { SubmissionPresentationSource } from './submission/presentation.ts'
import type { Backend, BackendKind } from '../runtime/backend.ts'
import type { SessionOwnerAccess, SessionOwnerRetirement } from './session/owner-access.ts'
import type { PiTuiExtensionService } from '../extensions.ts'
import type { SessionBrowserAnswerEligibility } from './command/session-browser-presentation.ts'
import type { DisplayPreset } from '../domain/display/preset.ts'
import type { ClientHandoffRestoreMode } from '../runtime/session-lifecycle-port.ts'
import type { ClientRecoveryCapture } from './remote-process/client-reload-safety.ts'
import type { CompanionLaunchContext, CompanionLaunchTarget } from './companion/launch-payload.ts'

/**
 * The `syncView` ACK the structural presence capability returns: the typed
 * applied/refused answer of the private Remote method. Declared STRUCTURALLY
 * (the refusal vocabulary is the wire contract's closed set, mirrored here)
 * so this transport-neutral module never imports `runtime/remote/**`. The
 * owning contract module is
 * `runtime/remote/pi-tui-prompt-presence-contract.ts`.
 */
export type RemotePromptPresenceAck =
  | { readonly kind: 'applied'; readonly revision: number }
  | {
      readonly kind: 'refused'
      readonly reason:
        | 'owner-required'
        | 'session-not-live'
        | 'stale-revision'
        | 'scope-unavailable'
        | 'lease-invalid'
    }

/**
 * The ONE narrow Client Remote presence capability (M6 PR-C C3): the mounted
 * `piTuiPromptPresence.syncView` method and nothing else. A Client's own
 * session-view presence is asserted through it and the authoritative Host ACK
 * is awaited; the Client never speaks for another Peer.
 */
export interface RemotePromptPresenceCapability {
  syncView(
    viewedSessionId: string | null,
    displayPreset: DisplayPreset,
    revision: number,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: RemotePromptPresenceAck }
    | { readonly ok: false; readonly error: unknown }
  >
  /** Lease-aware remote view sync (present when the mounted namespace carries
   *  the lease-aware descriptor). */
  syncRemoteView?(
    leaseId: string,
    viewedSessionId: string | null,
    displayPreset: DisplayPreset,
    revision: number,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: RemotePromptPresenceAck }
    | { readonly ok: false; readonly error: unknown }
  >
}

/** One insertQuote request from the private companion-draft relay. */
export interface RemoteCompanionDraftRequest {
  readonly requestId: string
  readonly targetSessionId: string
  readonly sourceSessionId: string
  readonly text: string
}

/** One delivery from the private companion-draft relay. */
export interface RemoteCompanionDraftDelivery extends RemoteCompanionDraftRequest {
  /** Host epoch-ms expiry of the shared 2000ms relay deadline. */
  readonly expiresAt: number
}

/** The main Client's closed acknowledgement vocabulary. */
export type RemoteCompanionDraftAckOutcome =
  | 'inserted'
  | 'refused-not-viewing'
  | 'refused-busy'

/** The closed `insertQuote` result vocabulary. */
export type RemoteCompanionDraftInsertOutcome =
  | RemoteCompanionDraftAckOutcome
  | 'no-watcher'
  | 'timeout'
  | 'invalid'

/** The private watch stream handle the Client consumes. */
export interface RemoteCompanionDraftWatchHandle extends AsyncIterable<RemoteCompanionDraftDelivery> {
  next(): Promise<IteratorResult<RemoteCompanionDraftDelivery>>
  dispose(): void
}

/**
 * The structural private `piTuiCompanionDraft` Client capability. The main
 * Client watches and acknowledges; a companion Side Client only calls
 * `insertQuote`. The Host stores no draft and the main Client remains the
 * sole Composer draft authority.
 */
export interface RemoteCompanionDraftCapability {
  watch(signal?: AbortSignal): RemoteCompanionDraftWatchHandle
  ack(
    requestId: string,
    outcome: RemoteCompanionDraftAckOutcome,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: void }
    | { readonly ok: false; readonly error: unknown }
  >
  /** Lease-aware remote watcher/ack (present when the mounted namespace
   *  carries the lease-aware descriptors). */
  watchRemote?(leaseId: string, signal?: AbortSignal): RemoteCompanionDraftWatchHandle
  ackRemote?(
    leaseId: string,
    requestId: string,
    outcome: RemoteCompanionDraftAckOutcome,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: void }
    | { readonly ok: false; readonly error: unknown }
  >
  insertQuote(
    request: RemoteCompanionDraftRequest,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly outcome: RemoteCompanionDraftInsertOutcome } }
    | { readonly ok: false; readonly error: unknown }
  >
}

/** The wire vocabulary of one companion-panel close reason. */
export type RemoteCompanionPanelCloseReason =
  | 'closed-by-plugin'
  | 'create-failed'
  | 'plugin-unloaded'
  | 'split-rollback'
  | 'attach-timeout'
  | 'owner-disconnected'
  | 'companion-closed'

/** One openChannel request from the main Client. */
export interface RemoteCompanionPanelOpenRequest {
  readonly panelId: string
  readonly title: string
  readonly slotClass: 'readonly-inspector' | 'interactive'
  readonly themeTone: 'dark' | 'light'
}

/** One viewport sent by the companion renderer. */
export interface RemoteCompanionPanelViewport {
  readonly width: number
  readonly height: number
}

/** One normalized input event on the companion-panel wire. */
export type RemoteCompanionPanelWireInputEvent =
  | {
      readonly kind: 'key'
      readonly key: {
        readonly key: string
        readonly ctrl: boolean
        readonly alt: boolean
        readonly shift: boolean
        readonly super: boolean
      }
    }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'paste'; readonly text: string }
  | { readonly kind: 'resize'; readonly width: number; readonly height: number }

export type RemoteCompanionPanelOpenResult =
  | { readonly ok: true; readonly channelId: string }
  | { readonly ok: false; readonly code: 'channel-limit-exceeded' | 'unauthorized' }

export type RemoteCompanionPanelPublishResult =
  | { readonly ok: true; readonly accepted: boolean }
  | { readonly ok: false; readonly code: 'channel-not-found' | 'not-owner' }

export type RemoteCompanionPanelSendInputResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'channel-not-found' | 'not-attached-companion' }

/** A raw downlink stream handle; items are validated frame-by-frame. */
export type RemoteCompanionPanelStream = AsyncIterable<unknown> & {
  dispose(): void
}

/**
 * The structural private `piTuiCompanionPanel` Client capability. The main
 * Client opens channels, publishes sanitized views and watches companion
 * input; the companion process attaches, receives raw downlink frames and
 * sends normalized input. The Host never outlives these channel records.
 */
export interface RemoteCompanionPanelCapability {
  openChannel(
    spec: RemoteCompanionPanelOpenRequest,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: RemoteCompanionPanelOpenResult }
    | { readonly ok: false; readonly error: unknown }
  >
  publishFrame(
    channelId: string,
    seq: number,
    frame: import('../extension/public-types.ts').ExtensionView,
    title: string | undefined,
    themeTone: 'dark' | 'light' | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: RemoteCompanionPanelPublishResult }
    | { readonly ok: false; readonly error: unknown }
  >
  closeChannel(
    channelId: string,
    reason: RemoteCompanionPanelCloseReason,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly ok: true } }
    | { readonly ok: false; readonly error: unknown }
  >
  attachCompanion(
    channelId: string,
    initialViewport: RemoteCompanionPanelViewport,
    signal?: AbortSignal,
  ): RemoteCompanionPanelStream
  sendInput(
    channelId: string,
    event: RemoteCompanionPanelWireInputEvent,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: RemoteCompanionPanelSendInputResult }
    | { readonly ok: false; readonly error: unknown }
  >
  watchEvents(
    channelId: string,
    signal?: AbortSignal,
  ): RemoteCompanionPanelStream
}

/**
 * The one selected application runtime core: the common inputs the bootstrap
 * binds into the session runtime (`owners`/`retirement`/`lifecycle` via
 * `backend.sessionLifecycle`) plus the selected-runtime teardown hook.
 */
export interface SelectedApplicationRuntime {
  readonly kind: BackendKind
  readonly backend: Backend
  readonly owners: SessionOwnerAccess
  readonly retirement: SessionOwnerRetirement

  /**
   * Synchronously close the pre-dispatch write admission at the surface-stop
   * boundary: a write parked before dispatch (the serializer window) is then
   * refused instead of being admitted after the surface stopped. Idempotent.
   * Absent on Direct (the Direct owner retires its own in-flight writes).
   */
  stopSurfaceAdmission?: () => void

  /**
   * Dispose adapter/transport composition after application/session owners
   * have completed their own retirement. Idempotent; error-preserving (a
   * step's failure never skips the remaining steps).
   */
  disposeTransport(): Promise<void>
}

/**
 * The detached startup facts the Remote Client-local UI subtree consumes
 * (M3-6 PR1 D2): plain data only. It must never contain
 * `markSurfaceMounted`, `appExit`, a Host Context, a Loader,
 * `profileContext`, Host services or callbacks — the Client Context gets a
 * frozen copy of exactly these two optional fields.
 */
export interface ClientUiStartupFacts {
  readonly sessionId?: string
  readonly presetId?: string
  /**
   * The public CLI Session launch intent (M6-2A). Mutually exclusive with the
   * exact `sessionId` above; the Client-local `tuiStartup` forwards it to the
   * existing `bootstrap.ts` Session resolver. Type-only import: this module
   * stays transport-neutral and never pulls the startup row's runtime deps.
   */
  readonly sessionLaunch?: import('../startup.ts').CliSessionLaunchIntent
  /** The narrow handoff mode for a real Client reexec child restoring a
   *  confirmed exact Session: same-Host transfer or replacement-Host reopen. */
  readonly handoffRestore?: ClientHandoffRestoreMode
}

/**
 * The Remote branch's application presentation sources (M3-4 PR2/PR4),
 * declared STRUCTURALLY here so the composition root (`app/bootstrap.ts`)
 * consumes the bundle without any static `app/remote/**` edge — the real
 * bundle is assembled inside `app/remote/presentation-source.ts` from the
 * ONE aggregate and satisfies these shapes by construction.
 */
/**
 * The Remote branch's branch-specific command authority read (PR4 §D1):
 * Host command metadata and transport identity, declared structurally so
 * the composition root stays transport-clean. Skills use the semantic
 * catalog capability.
 */
export interface RemoteCommandSourceFace {
  /** The commands-only, generation-fenced metadata read (PR4 §2.2). */
  readCommands(sessionId: string, signal?: AbortSignal): Promise<readonly import('../domain/catalog/surface.ts').SurfaceCommandSummary[] | undefined>
  /** The §2.2/§16 admission transport identity (generation + exact
   *  binding), captured ONCE before the provider reads. */
  captureTransportToken(sessionId: string): unknown
  /** Whether the captured transport identity is still live (the COMBINED
   *  multi-provider settle re-checks this after every await). */
  isTransportTokenCurrent(sessionId: string, token: unknown): boolean
  /** Current official Connection generation; undefined while disconnected
   *  (M3-6 PR2). Direct delegation only — the SAME official snapshot
   *  object by identity, never a cached/normalized copy. */
  connectionGeneration(): unknown | undefined
  /** Subscribe the official Connection generation observable (M3-6 PR2):
   *  the invalidation hint the Client-local CommandSurface consumes. The
   *  returned unsubscribe is the official one, unchanged. */
  subscribeConnectionGeneration(listener: () => void): () => void
}

export interface RemoteApplicationSources {
  /** The ONE shared presentation reader (the M3-3A Remote adapter). */
  readonly presentationReader: PresentationReader
  /** The official pending-submissions optimistic echo source. */
  readonly submissionPresentation: SubmissionPresentationSource
  /** The eventSource live-ingress subscription factory. */
  readonly liveIngress: RemoteLiveIngressFactory
  /** The official Session-scoped facts (sessionStatus/plan/running). */
  readonly sessionFacts: RemoteSessionFactsSource
  /** The narrow private Host accepted-history read over this connection. */
  readonly historySearch: unknown
  /** The branch-specific command authority read (PR4). */
  readonly commandSource: RemoteCommandSourceFace
  /** The M3-5 PR2 Task Center read source (descendant catalog + Job roster). */
  readonly task: RemoteTaskApplicationSource
  /** The M3-5 PR2 child-view source (retained child reference + read/ingress). */
  readonly childView: import('./surface/viewer-runtime.ts').ViewerChildSource<import('./surface/session-presentation.ts').SessionPresentationEvent>
  /** The PR2 side-conversation view source (companion reference + read/ingress). */
  readonly sideView: import('./surface/side-surface-runtime.ts').SideViewSource<import('./surface/session-presentation.ts').SessionPresentationEvent>
  /** The M3-5 PR2 durable image read of the OWNING presentation's retained
   *  Session (exact scoped lifetime, never an ambient "currently displayed"
   *  subject). */
  readonly attachments: RemoteAttachmentSource
  /** The R2 Remote terminal-progress Host evidence stream (the ONLY main
   *  terminal-outcome authority on this branch). */
  readonly terminalProgress: RemoteTerminalProgressSource
  /** Official Action Cards user actions and plugin catalog reads. */
  readonly actionCards?: import('../runtime/action-cards-port.ts').ActionCardsPort
}

/**
 * The exact display-subject lifetime a durable attachment read is authorized
 * under: the Connection generation at capture time plus the EXACT SessionBinding
 * object the owning presentation was created with. A same-binding Connection
 * generation rollover is the official ADOPTION (the retained binding survives),
 * while a DIFFERENT binding retires the presentation.
 */
export interface RemoteTransportLifetime {
  readonly generation: unknown
  readonly binding: unknown
}

/**
 * One authorized Remote main-Agent progress fact (R2 §7.1/§7.2): the Host
 * already classified the outcome with the shared interval fold, so the Client
 * only carries the proven `(running, outcome)` pair. `kind` distinguishes the
 * opening authoritative SNAPSHOT (display truth only, NEVER completion
 * evidence) from a real Host `update` edge.
 */
export interface RemoteMainProgressFact {
  readonly kind: 'snapshot' | 'update'
  /**
   * Whether this frame opens a NEW interval lineage (a fresh watch with no
   * provable continuity, a Host remount, or an Agent replacement) instead of
   * continuing one this Client already observed. The display adopts both, but a
   * restart MUST re-baseline the completion controller: a previous running edge
   * may never pair with this frame's `idle` into a false completion.
   */
  readonly restart: boolean
  readonly running: boolean
  /** The SAME settled-outcome vocabulary the Direct adapter uses (declared
   *  once in `domain/terminal-progress/settings.ts`). */
  readonly outcome: TerminalProgressOutcome
}

/**
 * The neutral Remote terminal-progress source (R2 §7.1): the ONE Host evidence
 * stream of the current main session, fenced by the exact transport identity.
 * The CALLER owns the iteration, so cancellation and failure ownership stay
 * with the bootstrap (the same shape as the live-ingress subscription).
 */
export interface RemoteTerminalProgressSource {
  /**
   * Open the Host evidence stream of one session.
   * @throws when the session has no retained binding, when a frame violates the
   * private contract, or when the transport identity moved mid-stream.
   */
  open(sessionId: string, signal: AbortSignal): AsyncIterable<RemoteMainProgressFact>
}

/**
 * The neutral Remote durable-image read face (M3-5 PR2 Step 9): resolve one
 * attachment through the EXACT retained binding the OWNING presentation was
 * authorized under. There is no Host attachment shortcut and no cold retain on
 * this path. `expectedLifetime` is REQUIRED — the seam itself expresses the
 * owning-presentation invariant, so there is no "read through whatever binding
 * the Session has now" path: a missing/malformed lifetime, a different binding,
 * or a missing binding fails closed BEFORE the Session is touched.
 */
export interface RemoteAttachmentSource {
  readDurableImage(
    sessionId: string,
    attachment: ImageAttachmentRefLike,
    expectedLifetime: RemoteTransportLifetime,
  ): Promise<{ ref: unknown; data: Uint8Array }>
}

/**
 * The neutral Remote Task Center source face (M3-5 PR2): the semantic Task
 * descendant read plus the official Client model's roster/activity reads and
 * invalidation subscriptions. Declared structurally here so the composition
 * root consumes it without any static `app/remote/**` edge.
 */
export interface RemoteTaskApplicationSource {
  /** The full descendant catalog + root Job roster read. */
  readDescendants(
    parentSessionId: string,
    signal?: AbortSignal,
  ): Promise<import('../runtime/task-read-port.ts').TaskReadSnapshot | undefined>
  /** The CURRENT official Job roster of one root session. */
  jobs(sessionId: string): readonly import('../runtime/task-read-port.ts').TaskJobEntry[]
  /**
   * The CURRENT official activity of one descendant, read from the Session-list
   * fact (`byId.running`) WITHOUT borrowing or retaining a binding — the Task
   * listing deliberately retains no descendant. `undefined` = the Client does
   * not know the Session.
   */
  activityOf(childSessionId: string): 'running' | 'inactive' | undefined
  /** Subscribe the official Job state changes (roster/status invalidation). */
  subscribeJobs(listener: () => void): () => void
  /** Subscribe the official Session-list changes (catalog/activity
   * availability invalidation). */
  subscribeSessions(listener: () => void): () => void
  /** Release the retained roster watch and invalidate every in-flight read.
   *  Idempotent; must run before the Client Context is disposed. */
  dispose(): void
}

/** The neutral live-ingress factory face (see `app/remote/live-ingress.ts`
 *  for the official-contract documentation; this structural mirror keeps
 *  the bootstrap transport-clean). */
export interface RemoteLiveIngressFactory {
  subscribe(
    sessionId: string,
    sinks: {
      onDurableEvent: (sessionId: string, event: { readonly type: string; readonly seq: number; readonly time: number }) => void
      onLiveInput: (input: import('../runtime/assistant-stream-port.ts').AssistantLiveInput) => void
      /** S3-R0: the incremental sequence is no longer trustworthy (generation
       *  rollover, revision discontinuity, window replace/prepend, missing
       *  change, hydrate gap). Intent only — the fold owner re-folds the
       *  CURRENT official window and then acknowledges the committed revision
       *  through the handle. */
      onWindowRefoldRequired: (sessionId: string, reason?: 'paging' | 'recovery') => void
      onSessionSnapshotChanged: (sessionId: string) => void
      /** The official PROJECTION store changed: the only channel carrying
       *  projection-owned current values (the Session snapshot never does).
       *  `changedKeys` is the real key set of this coalesced batch. */
      onProjectionsChanged: (sessionId: string, changedKeys: readonly string[]) => void
    },
    /** The caller's hydrate/read baseline: the committed revision plus the
     *  EXACT transport identity it was fenced under. A rollover/replacement or
     *  a revision change between the read and this subscription makes the
     *  baseline unusable, so the ingress recovers through
     *  `onWindowRefoldRequired` (never a lost event). */
    hydrate?: {
      readonly revision: number
      readonly transportToken?: unknown
    },
  ): {
    dispose(): void
    /** S3-R0: acknowledge one committed window re-fold (exact generation +
     *  binding + revision, Session open). `true` resumes incremental delivery. */
    acknowledgeWindowRefold(proof: {
      readonly generation: unknown
      readonly binding: unknown
      readonly revision: number
    }): boolean
    /** Whether a window read at `revision` may REPLACE the fold (the retained
     *  window of a rolled-over generation may not; checked before the commit,
     *  not after it). */
    refoldEligible(revision: number): boolean
  }
}

/**
 * Split-Client only: the narrow root-delivery capability the runner binds and
 * the modal-safe navigation entry uses. Declared structurally HERE because this
 * transport-neutral module must not import the Remote runtime; the concrete
 * owner (`app/remote-process/client-interaction-delivery`) satisfies it by
 * structure, and the full seam lives in `runtime/remote/interaction-remote`.
 */
export interface SplitClientInteractionDeliveryControl {
  /**
   * The official forwarded requests this root currently holds and has not
   * settled — the ONLY positive answerability fact the Session Workspace
   * classifier may use. An empty array is "composition present, nothing live";
   * a Direct/TSP composition never supplies this capability at all.
   */
  currentEligibleRequests(): readonly SessionBrowserAnswerEligibility[]
  /** Observe eligibility add/remove. A UI invalidation notification, never a
   *  Host event subscription: it never answers and never creates a request. */
  subscribeEligibility(listener: () => void): () => void
  /** SB-3: bind the Client-root archive fact; the root delivery refuses to
   *  PRESENT a forwarded request for an archived/unknown Session. Rebinding
   *  wakes every held admission. */
  bindArchiveEligibility(
    eligibility: (sessionId: string) => import('../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility,
  ): void
  /**
   * Bind the ONE committed-Session authority of the application hosting the
   * current surface revision. A replacement revision replaces the binding; the
   * returned disposer is inert once replaced.
   */
  bindCommittedSession(
    currentSessionId: () => string | undefined,
    subscribeCommittedSession: (listener: () => void) => () => void,
  ): () => void
  /**
   * Mark a presentation-only navigation hold BEFORE a local modal seat is
   * withdrawn. The returned release is one-shot; Host request lifetimes and
   * Session ownership are untouched.
   */
  beginNavigationHold(): { release(): void }
}

/** The pre-composed Remote application input for the internal L6
 *  composition entry (M3-4 PR2): the aggregate the caller already built
 *  through `createRemoteApplicationRuntime` (ONE Host/Client/Backend/owner
 *  graph), its presentation source bundle, and the SELECTED Client-local
 *  extension service from that same aggregate (M3-6 PR1: the Remote branch's
 *  UI extension authority — the Client Context's `piTuiExtensions`, never a
 *  Host-context lookup). The selection seam re-uses the aggregate's selected
 *  core instead of constructing a second Remote graph; internal/test paths
 *  only. The override carries the narrow service object, NOT the Client
 *  Context or plugin fibers; only the selected PiTuiExtensionService
 *  capability crosses the in-process composition seam. */
export interface RemoteApplicationOverride {
  readonly selected: SelectedApplicationRuntime
  readonly presentation: RemoteApplicationSources
  readonly extensionService: PiTuiExtensionService
  /**
   * Feature History PR2-A: the ONE process-lifetime input-recall memory of the
   * Split Client root (`startSurfaceLocalClient`). The SAME object is borrowed
   * by every surface revision and injected into the selected renderer (PiTui
   * editor mirror or TSP composer snapshot); a replacement revision re-borrows
   * it instead of creating a mount-local one. It is a plain process-local
   * capability — never a Host service, a wire object or a public declaration —
   * and the Direct composition never supplies it (Direct keeps its scoped
   * kernel).
   */
  readonly inputRecall: import('../client/history/memory-recall.ts').InputMemoryRecall
  /**
   * Split-Client only (SB-2): the ONE process-lifetime, read-only Session Browser
   * status view. Each surface revision borrows it; the root owns its lifetime and
   * disposal. The runner binds its committed current Session through this seam.
   */
  readonly sessionBrowserStatus?: import('../runtime/session-browser-status.ts').SessionBrowserStatusView
  /**
   * Split-Client only (SB-3): the ONE Client-root archive/membership
   * observation. Every surface revision borrows it; the Client root owns its
   * lifetime and disposal, and it starts before the first guarded open.
   */
  readonly workspaceArchive?: import('./session/workspace-archive-observation.ts').WorkspaceArchiveObservation
  /**
   * Split-Client only (SB-3): the ONE Client-local Session Browser view
   * preference (archive filter). Every surface revision borrows it; it holds
   * no Host fact and is never persisted.
   */
  readonly sessionBrowserView?: import('./command/session-browser-view-owner.ts').SessionBrowserViewOwner
  /** Split-Client only: the Client-root interaction delivery owner. */
  readonly interactionDelivery?: SplitClientInteractionDeliveryControl
  /**
   * Split-Client only: reconcile external PiTui `./tui` entries against ONE
   * committed official Plugin Manager inventory snapshot. This is a
   * process-local method pointing at the CURRENT surface revision's own mount
   * owner; it is never a Gateway/RPC or a cross-process callback.
   */
  readonly reconcilePluginInventory?: (snapshot: import('../runtime/plugin-manager-port.ts').PluginManagerInventory) => void | Promise<void>
  /**
   * Split-Client only: the CURRENT surface revision's read-only Client Loader
   * observation source (read + revision + subscribe). Process-local; never
   * serialized across the Host wire and never another Client's state.
   */
  readonly clientExtensionObservationSource?: () => import('./client-extensions/mount-owner.ts').ClientExtensionObservationSource | undefined
  /** Split-Client only: the mounted private session-view presence capability
   *  (M6 PR-C C3). Direct leaves it absent — the local fold needs no wire ACK. */
  readonly promptPresence?: RemotePromptPresenceCapability
  /** Split-Client only: the mounted private companion draft relay capability. */
  readonly companionDraft?: RemoteCompanionDraftCapability
  /** Split-Client only: the mounted private companion panel relay capability. */
  readonly companionPanel?: RemoteCompanionPanelCapability
  /**
   * Remote-only: the Client-root exact lease source. Present only for a remote
   * composition; local/Direct leave it absent so their behavior is unchanged.
   */
  readonly remoteLeaseSource?: import('../runtime/remote/remote-lease-source.ts').RemoteLeaseSource
  /**
   * Split-Client only (M6 UX PR2): the ONE process-local daemon administration
   * capability the real Client entry built from its officially verified Profile
   * facts. A value borrowed through the in-process composition — never a Host
   * service, never a Remote wire object, never a public declaration. Absent on
   * Direct and on every composition without the official local Profile identity.
   */
  readonly profileDaemonAdmin?: ProfileDaemonAdminPort
  /**
   * Split-Client only (M6 UX PR2 F3): release the ONE installed B1 Client
   * transport. Used ONLY on the explicit whole-Host Stop exit path, after the
   * TTY restore and before the control plane runs, so the Host's graceful
   * shutdown is not held by this Client's still-open connection. The
   * transport's own latched dispose is idempotent, so the Client root's later
   * teardown reuses the SAME owner — never a second exit controller.
   */
  readonly releaseTransport?: () => Promise<void>
}

/** The process-private OSC 7577 owner shared by the Client entry and bootstrap. */
export interface ProgramResumeClientHandle {
  readonly capability?: import('../client/program-resume/target.ts').ProgramResumeCapability
  readonly withdrawal?: import('../client/program-resume/target.ts').ProgramResumeWithdrawal
  attach(reporter: import('../client/program-resume/reporter.ts').ProgramResumeReporter): void
  /** An accepted reload targets a build without the v1 Client handoff. */
  unsupportedReloadAccepted(): void
  /** The exact capability a compatible replacement Client may receive. */
  forReexec(): import('../client/program-resume/target.ts').ProgramResumeCapability | undefined
}

/** The explicitly authorized local Profile management operations. */
export type ProfileDaemonAdminIntent =
  | { readonly verb: 'status' }
  | { readonly verb: 'install'; readonly autostart?: true }
  | { readonly verb: 'enable' }
  | { readonly verb: 'disable' }
  | { readonly verb: 'uninstall' }
  | { readonly verb: 'stop' }

/** Process-local capability; the native controller owns all management effects. */
export interface ProfileDaemonAdminPort {
  readonly profile: string
  readonly platform: NodeJS.Platform
  run(intent: ProfileDaemonAdminIntent): Promise<{
    readonly code: number
    readonly stdout: string
    readonly stderr: string
  }>
}

/**
 * The process-owned refusal vocabulary of ONE manual Client reload request
 * (M4 PR4). It is separate from the Client-local safety refusals
 * (`app/remote-process/client-reload-safety`): these are decided by the
 * process entry's OWN preflight, which owns the live transport/Host status
 * and the installed-package resolution.
 *
 * - `already-current`: the installed replacement build IS the running build;
 * - `not-ready`: the process preflight (transport/surface/authenticated Host)
 *   is not currently satisfied;
 * - `target-invalid`: the installed replacement package is missing or
 *   incompatible with this Host/DSH runtime;
 * - `stopping`: this Client already owns ONE stop/reexec request.
 */
export type ClientReloadProcessRefusal =
  | 'already-current'
  | 'not-ready'
  | 'target-invalid'
  | 'stopping'

/** The synchronous result of ONE process-owned Client reload request. */
export type ClientReloadRequestResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly reason: ClientReloadProcessRefusal }

/**
 * The internal startup-settlement seam for the split Client's ONE real
 * Surface composition (M4-B2-S §7.1). `applyRunnerWithRuntime` is synchronous
 * and starts an asynchronous runner root, so the caller cannot learn from its
 * return value whether a physical surface was actually mounted:
 *
 * - `surfaceReady()` fires exactly once, after `surface.start(...)` returned
 *   successfully and the renderer/terminal ownership transfer settled — i.e.
 *   the real tty is owned by the mounted TUI;
 * - `surfaceFailed(error)` fires instead when the runner's startup root (or
 *   the surface acquisition) fails before `surfaceReady`, with the ORIGINAL
 *   error so the caller can unwind its whole Client graph in reverse order.
 *
 * Omitted by the Direct package entry (`applyRunner`) and every test that does
 * not observe real mount readiness; internal split-Client composition is the
 * only caller.
 */
export interface RunnerStartupSettlement {
  surfaceReady(): void
  surfaceFailed(error: unknown): void
  /**
   * M6 compatible-cross-build UX: the two AUTHENTICATED build identities this
   * Client process connected under, plus which physical Surface mount this
   * runner is. `clientBuildId` is the running Client's own `scope.buildId`
   * (never the installed Profile package) and `hostBuildId` is the Host
   * identity the existing protocol/DSH/Cookie/kernel authentication chain
   * verified. Present only on the real split-Client composition; Direct and
   * every composition without the pair stay silent.
   */
  readonly authenticatedBuilds?: {
    readonly clientBuildId: string
    readonly hostBuildId: string
    readonly initialSurface: boolean
  }
  /**
   * M6 PR-C C3: the presence revision scope identity owned by the Client
   * CONNECTION root (the client Context). The Host stores one strictly
   * increasing revision per authenticated Peer, so the counter must SURVIVE
   * the qualification-only Surface replacement — a fresh plugin fiber per
   * revision is a fresh WeakMap key and would reset the counter into a
   * `stale-revision` refusal. Absent on Direct (no presence owner exists).
   */
  presencePeerScope?: object
  /**
   * Split-Client only: the process-local OSC 7577 owner the Client entry
   * captured from its private supervisor handoff. Direct proves its own
   * capability from the official profile/launch snapshot and leaves this
   * absent. It is never a Host service, wire object or public declaration.
   */
  programResume?: ProgramResumeClientHandle
  /**
   * M4 PR4: the split Client's ONE process-owned manual-reload request. It
   * returns the process preflight's synchronous decision; the caller
   * (the `/reload-client` command handler) has already made the Client-local
   * safety decision in the SAME synchronous stack. Absent on Direct and on
   * every composition without a Client OS entry.
   */
  requestClientReload?(): ClientReloadRequestResult
  /**
   * Split-Client process entry supplies this registration slot; the current
   * runner loans its synchronous committed-owner/safety getter before
   * `surfaceReady`. The disposer is identity-scoped to this registration.
   */
  registerRecoveryFacts?(read: () => ClientRecoveryCapture): () => void
  /**
   * Split-Client only (RBS-2): whether THIS surface mount is an eligible normal
   * public daemon launch (decoded public launch envelope, not an expected-Host
   * reexec/replacement, initial physical surface mount). Explicit CLI session
   * launch intents (`--session`, `-c`) and exact session ids are still excluded
   * inside `bootstrap.ts`. Absent on Direct, qualification/peer surfaces,
   * reexecs and same-process surface replacements.
   */
  readonly normalPublicLaunch?: boolean
  /**
   * Split-Client only: the narrow launch facts the mounted PiTui surface needs
   * to build companion Client argv. Never carries the Host handle, Cookie or
   * transport; absent on Direct, TSP and fixture surfaces.
   */
  readonly companionLaunch?: CompanionLaunchContext
  /**
   * Companion Subagent only: the locked child viewer target. Absent on the
   * ordinary main Client and every other companion tier.
   */
  readonly companionSubagent?: Extract<CompanionLaunchTarget, { readonly kind: 'subagent' }>
  /** Companion Side only: the locked side-draft target. */
  readonly companionSide?: Extract<CompanionLaunchTarget, { readonly kind: 'side' }>
}

/** The neutral Session-scoped facts face. */
export interface RemoteSessionFactsSource {
  sessionStatus: SessionReader['sessionStatus']
  plan(sessionId: string): { readonly active: boolean; readonly pending: boolean } | undefined
  /** Official root-Session Action Cards projection view, or undefined when
   * the projection is not current/unavailable. */
  actionCards?(sessionId: string): import('@deepseek-ai/dsh-action-cards/types').ActionCardView | undefined
  running(sessionId: string): boolean | undefined
  /** The §6.5 transport identity capture/compare pair (Connection
   *  generation + exact binding object; see the owning module). */
  captureTransportToken(sessionId: string): unknown
  isTransportTokenCurrent(sessionId: string, token: unknown): boolean
  /** The exact current official main-view retain fact of one Session: its
   *  already-retained binding is held by the `tuiMainView` owner. A generic
   *  binding kept alive by another source (operation/child) is NOT a view. */
  mainViewRetained(sessionId: string): boolean
  /** Whether the live Main binding is retained by `tuiMainView` and its
   *  official history is open. */
  isMainBindingOpen(sessionId: string): boolean
  /** Observe the official Main binding lifecycle without retaining a Session. */
  observeMainBinding(sessionId: string, listener: () => void): () => void
  /** S3-R0: the read→commit revision/identity proof of one window re-fold
   *  (undefined when a newer window or a replaced identity made the read
   *  superseded; see the owning module). */
  windowRefoldProof(
    sessionId: string,
    revision: number,
  ): { readonly generation: unknown; readonly binding: unknown; readonly revision: number } | undefined
  /** The official whole-log `sessionStats` projection value off the exact
   *  retained binding (PR4 §3.3; unknown-shaped — the composer narrows it;
   * an absent capability reads undefined, never a window-fold substitute). */
  sessionStatsProjection(sessionId: string): unknown
  /** Subscribe the exact retained binding's `workingDirectory` face (the
   *  per-open History scope uses it for synchronous invalidation). Undefined
   *  when the Session has no retained binding. */
  subscribeWorkingDirectory(sessionId: string, listener: () => void): (() => void) | undefined
  /** The exact retained binding's current `workingDirectory` face value. */
  workingDirectory(sessionId: string): string | undefined
}
