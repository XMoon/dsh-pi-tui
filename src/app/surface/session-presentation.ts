/**
 * SessionPresentation (A5b-1, plan §A5b-1): the ONE application owner of the
 * live-session presentation state and its cold hydration.
 *
 * Ownership:
 *
 * - the main transcript fold, its stats fold and the transcript window
 *   controller (the session's own presentation instances, replaced on every
 *   live-session commit);
 * - the main presentation target the surface event routing mutates, and the
 *   main ephemeral streaming-tool-preview map;
 * - the approval-preview tool-arguments cache fed by the Direct/domain
 *   bookkeeping;
 * - the session-generation reset (the synchronous A2 seam: presentation state,
 *   the viewer teardown and the local submission echoes all drop before the
 *   new owner is published);
 * - `initLiveSession`: the ONE cold-hydration path of a live session (the
 *   transcript/stats folds, the goal/working/plan/title/todo folds, the
 *   resumed compaction projection, the footer/status refresh, the per-session
 *   editor recall and the late-bound command registration).
 *
 * The module is deliberately neutral: it never imports a Host session/agent
 * package and never performs a Host lookup. The official DSH session
 * semantics this owner needs (the Session log, the session-title fold, the
 * session-projection plan read, the in-process model-selection install, the
 * live assistant-stream baseline) arrive through narrow injected capabilities,
 * so the Direct adapter stays the only place that maps official semantics onto
 * the current in-process implementation.
 * @module @xmoon76/dsh-pi-tui/app/surface/session-presentation
 */

import { compactionBracketFromLog, foldLiveMeasureEvent, measureEventKey, workingFromLog } from './compaction-presentation.ts'
import type { ContextMeasureReason } from '../../domain/status/context-measurement.ts'
import { foldGoal, goalTextOf } from '../../domain/status/derive-goal.ts'
import { HISTORY_RECALL_LIMIT, type ParsedHistoryRecord } from '../../client/history/store.ts'
import type { SessionRecallSeed } from '../../client/history/search.ts'
import { hydrateSessionUi } from './session-ui-hydrate.ts'
import { StatsFolder } from '../../domain/status/stats.ts'
import { applyStreamingToolPreviewEvent, applyStreamingToolPreviewInput, clearStreamingToolPreviewsForStep, type StreamingToolPreview, type ToolSummaryKeys } from './streaming-tool-preparing.ts'
import { TranscriptFolder } from '../../domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../domain/transcript/window.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { AssistantLiveInput } from '../../runtime/assistant-stream-port.ts'
import type {
  PresentationReadSnapshot,
  PresentationWindowRefoldProof,
} from '../../runtime/presentation-read-port.ts'
import type { TodoItem } from '../../tui-app.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import type { SurfaceDisplaySeam } from './display-seam.ts'
import type { RoutedSessionEvent, SurfaceMainPresentation, SurfaceRuntime } from './runtime.ts'

/**
 * The official CURRENT-VALUE facts of a session (M3-4 PR2) that a bounded
 * event window cannot own, because their source event may precede the window:
 * the title, the goal, the todo list and the workspace cwd. Each field is
 * present only when its official projection ANSWERED, and this object is
 * supplied on the Remote branch ALWAYS (an empty one means "the projections
 * cannot answer right now"): an absent field is therefore OMITTED — the
 * bounded window NEVER stands in for it (a recent window is not a session's
 * current value). A legal `null` (no goal / no todo write yet) hides the fact
 * the same way. Only the DIRECT branch folds these facts from its COMPLETE log
 * (there the object is absent altogether).
 */
export interface PresentationCurrentFacts {
  readonly cwd?: string
  readonly title?: string
  readonly goal?: { readonly objective: string; readonly phase: 'active' | 'paused' | 'blocked' | 'complete' } | null
  readonly todos?: readonly { readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }[] | null
}

/** Apply the projection-owned current facts to the surface. ONE rule for the
 *  cold hydrate, the window replacement and the projection store's own change
 *  channel: an absent field means the projection cannot answer, so the fact is
 *  OMITTED (never the bounded window's guess); a legal `null` goal / todos
 *  means "no goal" / "no write yet" and hides the fact the same way. */
function applyCurrentFacts(
  facts: PresentationCurrentFacts,
  status: { setGoalText: (text: string | undefined) => void },
  display: Pick<SurfaceDisplaySeam, 'commitStatusFacts'>,
): void {
  status.setGoalText(facts.goal === undefined || facts.goal === null ? undefined : goalTextOf(facts.goal))
  display.commitStatusFacts({ sessionTitle: facts.title, todos: facts.todos ?? [] })
}

/**
 * The committed Remote hydration outcome (M3-4 PR2): the window revision (the
 * live-ingress gap baseline), the proven working fold (the compaction-cache
 * seed) and the TRANSPORT TOKEN the read was fenced under — the token
 * travels with the fold so no consumer can re-stamp it with a newer
 * Connection/binding identity.
 */
export interface RemoteHydrationOutcome {
  readonly revision: number
  readonly working: boolean
  readonly proven: boolean
  readonly transportToken: unknown
  readonly hasMore: boolean
}

export interface RemoteWindowRehydrateOutcome {
  readonly proof: PresentationWindowRefoldProof
  readonly hasMore: boolean
}

/** The presentation event shape: exactly the event the transcript fold accepts,
 *  narrowed to the routing discriminant. The Host `SessionEvent` satisfies it,
 *  so the composition root instantiates the owner with the official type. */
export type SessionPresentationEvent = (Parameters<TranscriptFolder['apply']>[0] extends readonly (infer E)[] ? E : never) & RoutedSessionEvent

/** The structural live-session Agent facts this owner hydrates from. The
 *  object stays opaque: only the session id/header/log are its contract. */
export interface LiveSessionAgent<Event> {
  readonly session: {
    readonly id: string
    readonly header: { readonly cwd?: string }
    snapshotEvents(): readonly Event[]
  }
}

/** The narrow capabilities the presentation owner consumes. Nothing here is a
 *  Host lookup: the composition root maps each one onto the current in-process
 *  owner (Direct, status, history, command, submission, viewer). */
export interface SessionPresentationDeps<Event extends SessionPresentationEvent> {
  /** The mounted surface owner (its `app` is the live TuiApp once mounted). */
  readonly surface: SurfaceRuntime<Event>
  /** Process diagnostics for the cold-scan timings. */
  readonly diag: Diag
  /** The injected canonical tool summary-key policy the Preparing projection
   *  extracts argument summaries with (`toolSummaryKeys`). Required: the
   *  application owner must not import the TUI transcript presentation module,
   *  and a silent `[]` fallback would change Preparing summary semantics. */
  readonly summaryKeys: ToolSummaryKeys
  /** True once the runner is disposing: no hydration may start. */
  readonly isCleanedUp: () => boolean
  /** The runner lifecycle signal: teardown aborts any in-flight cold history
   *  scan (the per-hydration controller covers session replacement). */
  readonly lifecycleSignal?: AbortSignal
  /** F10 (round 4): re-derive the footer status from the CURRENT folds —
   *  the composition root's `refreshStatusCheap` (it owns the semantic
   *  derivation and the commit). The re-hydrate path calls it after
   *  replacing the stats fold, so the footer never keeps rendering the
   *  pre-page figures. */
  readonly refreshStatusCheap: () => void
  /** Official DSH log folds the composition root owns. */
  readonly folds: {
    readonly title: (events: readonly Event[]) => string | undefined
  }
  /** The in-process Direct facts (never a Direct import in this owner). */
  readonly direct: {
    /** Install the live session's model-selection projection. */
    readonly installModelSelection: (agent: LiveSessionAgent<Event>) => void
    /** The exact Agent's live assistant-stream baseline. */
    readonly assistantStreamBaselineFor: (agent: LiveSessionAgent<Event>) => readonly AssistantLiveInput[]
    /** Whether the live session is in plan mode (official session projection). */
    readonly planActive: (agent: LiveSessionAgent<Event>) => boolean
    /** The Session's EFFECTIVE working directory (official `workingDirectory`
     *  projection read of the exact Session), or `undefined` when the
     *  composition mounts no directory owner — never a Client-side guess. */
    readonly effectiveCwd: (agent: LiveSessionAgent<Event>) => string | undefined
  }
  /** The footer/status projections owned by the surface status owner (A5b-2). */
  readonly status: {
    readonly setGoalText: (text: string | undefined) => void
    readonly refresh: () => void
    readonly refreshTerminalTitle: () => void
    /** The terminal-local cwd projection (OSC 7): the same identity lifecycle
     *  as the title, but a title-only rename must call the title alone. */
    readonly refreshTerminalCwd: () => void
    readonly updateWelcomeCard: () => void
    readonly scheduleInitialMeasurement: (sessionId: string) => void
    /** The live `compaction/end` measurement contract: mark the cached context
     *  measurement dirty, then measure it through the semantic reader. */
    readonly markContextDirty: () => void
    readonly refreshContextMeasurement: (reason: ContextMeasureReason) => void
  }
  /** The per-session client-local input history (A5b-2 owns it; Direct only). */
  readonly history?: {
    readonly rememberCwd: (cwd: string) => void
    readonly currentCwd: () => string
    readonly records: (cwd: string) => readonly ParsedHistoryRecord[]
    readonly setLastContent: (content: string | undefined) => void
    /** The SAME Client-local history source's cold cross-cwd session recall
     * reader (no content dedupe, all client history files). Feature History
     * PR2-A: DIRECT only — the Split Client recalls from its process memory,
     * so it injects no cold reader and the hydration tail never schedules one. */
    readonly readSessionRecall?: (sessionId: string, signal?: AbortSignal) => Promise<SessionRecallSeed>
  }
  /**
   * The exact ownership currentness fence for the asynchronous history read:
   * the generation is captured BEFORE the await and re-checked after it.
   */
  readonly currentness: {
    readonly captureGeneration: () => number
    readonly isStillCurrent: (sessionId: string, generation: number) => boolean
  }
  /** Late-bound command catalog registration (A5b-3 owns it). */
  readonly commands: {
    readonly register: () => void
  }
  /** The submission owner: the generation reset drops local echoes (A5b-4). */
  readonly submission: {
    readonly clearPending: () => void
  }
  /** The viewer owner: the generation reset tears the viewer down (A5b-1). */
  readonly viewer: {
    readonly resetAutoPop: () => void
    readonly teardownForSessionSwap: () => void
  }
  /**
   * The Remote-branch presentation reads (M3-4 PR2): absent on Direct. When
   * present, `initLiveSession` hydrates through the semantic reader (the
   * bounded official window + the live baseline) instead of a Direct Agent
   * full-log snapshot, and the working/busy fallback reads the official
   * `running` bit when the bounded window cannot prove a turn boundary.
   */
  readonly remote?: {
    /** Read the current official window snapshot for the session. */
    readonly read: (sessionId: string) => Promise<PresentationReadSnapshot | undefined>
    /** The official `running` bit of the exact retained binding. */
    readonly running: (sessionId: string) => boolean | undefined
    /** The official `plan` projection wire view (`{active, pending}`) of the
     *  exact retained binding (absent capability reads inactive). */
    readonly plan?: (sessionId: string) => { readonly active: boolean; readonly pending: boolean } | undefined
    /** The official CURRENT-VALUE facts (title/goal/todos/cwd) of the exact
     *  retained session: their source events may precede the bounded window,
     *  so the projection — never the window — owns them. On the Remote branch
     *  this ALWAYS answers: an empty object means "the projections cannot
     *  answer right now", and the fact is then OMITTED rather than folded from
     *  a bounded window (a recent window is not a session's current value). */
    readonly facts: (sessionId: string) => PresentationCurrentFacts
    /** The ownership generation captured BEFORE the reader await (the
     *  §6.5 fence token; absent when the caller provides no generation). */
    readonly captureGeneration?: () => number
    /**
     * The §6.5 REMOTE TRANSPORT token capture (Connection generation +
     * exact binding object), taken before the reader await. Absent on a
     * Direct-shaped remote group.
     */
    readonly captureTransportToken?: (sessionId: string) => unknown
    /** Whether the captured transport token still matches the live identity
     *  (a Connection/binding rollover WITHOUT a TUI owner commit still
     *  invalidates the pending visible commit — plan §6.5). */
    readonly isTransportTokenCurrent?: (sessionId: string, token: unknown) => boolean
    /**
     * S3-R0 read→commit fence + acknowledge proof. Answers the official
     * identity (Connection generation + exact retained binding) plus the given
     * revision ONLY while that binding's eventSource still reports the SAME
     * revision; `undefined` means a newer window (or a replaced identity) made
     * this read superseded, so the fold must NOT be replaced with it.
     */
    readonly windowRefoldProof?: (sessionId: string, revision: number) => PresentationWindowRefoldProof | undefined
    /** Seed the working-fold cache from the SAME committed window (the cold
     *  hydrate publishes the identical value; a reconcile must not leave the
     *  cache invalidated behind an official-`running` fallback). */
    readonly seedWindowWorkingFold?: (input: {
      readonly sessionId: string
      readonly transportToken: { readonly generation: unknown; readonly binding: unknown }
      readonly fold: boolean
      readonly proven: boolean
    }) => void
    /**
     * The VISIBLE-COMMIT fence token (plan §6.5/§7.5): the caller captures
     * the ownership GENERATION before starting the hydration; after the
     * reader await, the commit may run only while the CURRENT owner reads
     * the SAME session id AND the captured generation is still current.
     * The generation bumps on EVERY owner commit (ordinary/fork/first-
     * session/resume — including a same-id binding rollover), so this is
     * exact-generation currentness, never sessionId alone.
     */
    readonly isStillCurrent?: (sessionId: string, generation: number) => boolean
  }
}

/** The live-session presentation owner as the composition root consumes it. */
export interface SessionPresentation<Event extends SessionPresentationEvent> {
  /** The main presentation target for the surface event routing. */
  readonly main: SurfaceMainPresentation<Event>
  /** The concrete main transcript fold (routing/status glue reads it directly). */
  mainFolder(): TranscriptFolder
  /** The main stats fold (the status projection snapshots it). */
  mainStats(): StatsFolder
  /** The main transcript window controller (the anchor decision reads it). */
  mainWindow(): TranscriptWindowController
  /** Apply one transient assistant input to the main presentation. */
  applyAssistantInput(input: AssistantLiveInput): void
  /** Cache one tool call's arguments for the approval preview. */
  setToolArgs(callId: string, args: string): void
  /** Drop one settled tool call's cached arguments. */
  deleteToolArgs(callId: string): void
  /** The cached arguments of one tool call, if any. */
  toolArgs(callId: string): string | undefined
  /** Restore the main transcript's semantic latest/history anchor. */
  restoreMainTranscriptAnchor(): void
  /** Rebuild every live-session surface after resume, create or swap. */
  initLiveSession(agent: LiveSessionAgent<Event>): Promise<void>
  /**
   * The Remote-branch cold hydration (M3-4 PR2): the same ONE cold-hydration
   * path over the semantic `PresentationReader` window (bounded coverage,
   * official hasMore/loadingOlder), the opening-journal merge, the live
   * baseline replay and the same presentation-only folds. Absent remote
   * deps make this a no-op (the Direct branch owns `initLiveSession`).
   */
  initLiveRemoteSession(sessionId: string): Promise<RemoteHydrationOutcome | undefined>
  /** Re-apply the OFFICIAL current-value facts (title/goal/todos) of one
   *  session — the projection store's own change channel. The cold hydrate,
   *  the window replacement and a live projection update therefore share ONE
   *  projection-authority rule (and never a bounded-window fold). */
  applySessionCurrentFacts(sessionId: string): void
  /**
   * Re-hydrate the main transcript from the CURRENT reader window after an
   * older-history extension (Remote `loadOlder`): the append-only fold cannot
   * take a front-joined page incrementally, so the bounded window re-folds
   * (the honest model for a bounded window; the fold stays cheap).
   */
  /** S3-R0: re-fold the transcript/stats from the CURRENT official window and
   *  return the committed identity/revision proof the caller acknowledges the
   *  ingress with (undefined = the read was superseded; nothing was committed). */
  rehydrateFromWindow(
    sessionId: string,
    options?: { readonly measure?: boolean },
  ): Promise<RemoteWindowRehydrateOutcome | undefined>
  /** Record a measure boundary the LIVE routing handled, so a later window
   *  reconcile keeps an already-measured boundary measurement-free. */
  noteLiveMeasureEvent(sessionId: string, event: { readonly type: unknown; readonly data?: unknown }): void
  /** The synchronous surface reset that follows a generation bump (A2 seam). */
  resetForGeneration(): void
  /** Commit the ONE committed sessionless (no owner) presentation: an empty
   *  transcript/stats/window with a new projection source, the Welcome idle
   *  state and the refreshed status/title/cwd. Used only after a committed
   *  Remote live->none publication; never as a speculative reset. */
  commitSessionlessPresentation(): void
}

/** Create the live-session presentation owner (plan §A5b-1). */
/** The transcript window policy (turns kept live, turns per step). */
export const TRANSCRIPT_WINDOW_TURNS = 20
export const TRANSCRIPT_WINDOW_STEP = 10

/** Apply one transient input to a presentation owner and its independent stats. */
export function applyAssistantLiveInput(
  owner: TranscriptFolder,
  stats: StatsFolder,
  previews: Map<string, StreamingToolPreview>,
  input: AssistantLiveInput,
  summaryKeys: ToolSummaryKeys,
): void {
  if (input.kind === 'end' && (input.status === 'abandoned' || input.settlement === 'attempt')) {
    clearStreamingToolPreviewsForStep(previews, input.turn, input.step)
  } else if (!(input.kind === 'chunk' && owner.turnActivity(input.turn)?.completed === true)) {
    applyStreamingToolPreviewInput(previews, input, summaryKeys)
  }
  owner.applyLiveInput(input)
  stats.applyLiveInput(input)
}

/** Join a durable observation with the opening journal after its snapshot cut. */
export function mergeSessionEventCut<Event extends { readonly seq: number | string }>(
  snapshot: readonly Event[],
  opening: readonly Event[],
): Event[] {
  const cut = snapshot.length === 0 ? -1 : Number(snapshot[snapshot.length - 1]!.seq)
  return [...snapshot, ...opening.filter((event) => Number(event.seq) > cut)]
}

/** Time one cold-bootstrap fold without changing its authoritative semantics. */
function timedBootstrapScan<T>(diag: Diag, name: string, eventCount: number, scan: () => T): T {
  const started = performance.now()
  const result = scan()
  diag.debug('session bootstrap scan', {
    scan: name,
    eventCount,
    elapsedMs: Number((performance.now() - started).toFixed(3)),
  })
  return result
}

/** Create the live-session presentation owner (plan §A5b-1). */
export function createSessionPresentation<Event extends SessionPresentationEvent>(
  deps: SessionPresentationDeps<Event>,
): SessionPresentation<Event> {
  // Incremental fold state for the live session's log; reset on switch. A
  // resumed session is hydrated only by initLiveSession below, so startup
  // wiring never pre-folds the same event log a second time.
  
  let folder = new TranscriptFolder()

  let windowController = new TranscriptWindowController({
    windowTurns: TRANSCRIPT_WINDOW_TURNS,
    stepTurns: TRANSCRIPT_WINDOW_STEP,
    turns: folder.groupedTurns(),
  })

  let statsFolder = new StatsFolder()

  // Coalesced repaint is surface-owned (A4-8): the runner no longer owns
  // the flush timer; the surface routing schedules its own repaint.
  // Ephemeral previews are isolated per presentation owner: the main live
  // session and a mounted child viewer never share call ids or rows.
  
  const mainStreamingToolPreviews = new Map<string, StreamingToolPreview>()

  // The TUI-owned slash commands are registered by registerCommands()
  // inside initLiveSession, exactly once after the first session exists.
  // The initial status projection is committed after session hydration (or
  // in the deferred branch below), so a resumed session never paints a
  // temporary empty stats projection.
  // A4-7 (plan §16): the presentation event routing is SURFACE-owned. The
  // runner keeps only the Cordis registrations (thin delegations) plus the
  // Direct assistant-stream INSTALL and the Direct/domain bookkeeping
  // supplied through this narrow capability bundle. A4-4/A4-8: the same
  // bundle also carries the pending-input capabilities, the presentation
  // targets (folder/window/previews) and the repaint/search refresh
  // coordination, so it is attached BEFORE the startup calls into
  // `surface.refreshPendingInput()`.
  
  const mainPresentation = {
    get folder() { return folder },
    get stats() { return statsFolder },
    get window() { return windowController },
    get previews() { return mainStreamingToolPreviews },
    applyToolPreview: (event: Event) => applyStreamingToolPreviewEvent(mainStreamingToolPreviews, event),
  }

  // Tool-call arguments by callId, for the approval-preview dialog.
  
  const callArgs = new Map<string, string>()

  /** The ONE in-flight cold history scan of the current hydration. A session
   *  replacement, a generation bump or teardown aborts it; its stale seed can
   *  never reach the newer owner's recall kernel. */
  let historyRecallController: AbortController | undefined

  /** The newest compaction boundary each session's LAST COMMITTED window showed.
   *  A reconcile compares against it to notice a lifecycle event the outage
   *  swallowed (including a bracket whose start AND end both landed off-window),
   *  and the generation reset drops it so a reused owner never compares against
   *  a retired session's state. */
  const lastCommittedMeasureEvent = new Map<string, string>()
  /** The live compaction bracket each session's routing sink has folded so far
   *  (the same `foldCompactionEvent`, so a stale end is recognised as stale). */
  const liveMeasureBracket = new Map<string, { id: string | undefined }>()

  /**
   * The synchronous surface reset that follows a generation bump (A2 seam).
   * MUST stay synchronous — no await, no microtask — and MUST run while the
   * OLD owner is still current: the session runtime publishes the new owner
   * only AFTER this returns (see the four commit shapes in the A2 plan §4).
   */
  
  /** Record a measure boundary the LIVE routing handled (so a later window
   *  reconcile never re-measures one the live path already did). */
  const noteLiveMeasureEvent = (sessionId: string, event: { readonly type: unknown; readonly data?: unknown }): void => {
    // The live routing measures on a MATCHED compaction settle (and on
    // step/start, turn/end); a stale `compaction/end` measures nothing, so it
    // must not advance the baseline either. The bracket is folded with the SAME
    // shared fold the routing uses.
    const folded = foldLiveMeasureEvent(liveMeasureBracket.get(sessionId) ?? { id: undefined }, event)
    liveMeasureBracket.set(sessionId, folded.state)
    if (folded.key !== 'none') lastCommittedMeasureEvent.set(sessionId, folded.key)
  }

  const resetForGeneration = (): void => {
    historyRecallController?.abort()
    historyRecallController = undefined
    callArgs.clear()
    lastCommittedMeasureEvent.clear()
    liveMeasureBracket.clear()
    mainStreamingToolPreviews.clear()
    // The new session's subagent delegations are a fresh namespace: stale
    // pending calls from the old session would consume viewer match slots,
    // and dead callId→child maps would silently disable the auto-pop.
    deps.viewer.resetAutoPop()
    // Remote current coverage is subject-owned: never carry another Session's
    // `hasMore` fact across a generation while the new Reader hydrates.
    if (deps.remote !== undefined) deps.surface.setTranscriptSearchCoverage('loaded-history')
    // A4-8: the search presentation state is surface-owned.
    deps.surface.resetSearchPresentation()
    windowController.latest()
    windowController.setTurns(folder.groupedTurns())
    deps.surface.display.setSearchResult(0, 0)
    // PR3-A: the generation bump is the ONE hydration-window signal. The new
    // owner has been published but its fold has not committed yet, so the
    // renderer raises its explicit Loading state and FENCES the retired
    // projection source: a late repaint still reading the OLD fold can never
    // lift Loading nor relabel old rows as the new subject.
    // (PR3-B §7.3: the draft DROP is deliberately NOT here — the generation
    // reset is an invalidation signal, not a confirmed owner switch. The
    // first-session creation bumps too, and a pre-publication failure bumps
    // while the OLD owner still stands; dropping the draft at every bump
    // loses the user's in-flight text in exactly those shapes. The drop
    // lives at the COMMITTED cross-owner publication in the session runtime,
    // which knows both the outgoing and the incoming owner.)
    deps.surface.display.beginSessionHydration()
    // A new session owns the surface: the whole Task Center (the Job child
    // overlay FIRST, then the browser, then the cached catalog + the
    // synchronous badge/summary/row mirrors) is reset by the surface owner
    // (A4-6). Its rows would otherwise go stale — the runtime refresh is
    // fenced to the old root — and the new session's first listing is async,
    // so the old session's running badge must not hang on the footer until
    // it lands (a failed listing must never leave a stale badge either).
    deps.surface.resetTasks()
    // The pending-input presentation is session-scoped too: clear old
    // semantic rows AND local submission echoes at the synchronous
    // generation boundary before the new subject is published. The
    // own-input memory is surface-owned (A4-4).
    deps.submission.clearPending()
    deps.surface.resetPendingPresentation()
    // A new session owns the surface: tear down the subagent viewer. The
    // old viewer's parent session is gone (the continuation contract
    // requires the EXACT live parent), so the child transcript, the
    // viewer editor and the per-child drafts must not leak into the new
    // session. The teardown is UNCONDITIONAL — an open may still be
    // loading when nothing is mounted, and the swap must still cancel
    // it — and closes the mounted viewer when there is one. The MAIN
    // draft (the user's unsent text) restores into the new session's
    // editor — cross-session draft retention is the existing behavior.
    deps.viewer.teardownForSessionSwap()
  }

  /** Commit the ONE sessionless presentation after a committed live->none
   *  publication. The old fold/stat/window source is replaced by fresh empty
   *  owners; the SAME surface repaint commits the new projection source and
   *  its empty transcript, then the Welcome/status projections settle. */
  const commitSessionlessPresentation = (): void => {
    historyRecallController?.abort()
    historyRecallController = undefined
    callArgs.clear()
    lastCommittedMeasureEvent.clear()
    liveMeasureBracket.clear()
    mainStreamingToolPreviews.clear()
    deps.viewer.resetAutoPop()
    deps.surface.setTranscriptSearchCoverage('loaded-history')
    deps.surface.resetSearchPresentation()
    folder = new TranscriptFolder()
    windowController.setTurns(folder.groupedTurns())
    windowController.latest()
    statsFolder = new StatsFolder()
    deps.surface.display.setSearchResult(0, 0)
    deps.surface.resetTasks()
    deps.submission.clearPending()
    deps.surface.resetPendingPresentation()
    deps.viewer.teardownForSessionSwap()
    deps.surface.repaint()
    deps.surface.display.setWelcomeIdle(true)
    deps.status.refresh()
    deps.status.refreshTerminalTitle()
    deps.status.refreshTerminalCwd()
    deps.status.updateWelcomeCard()
  }

  // The TUI-owned slash commands are registered as soon as the runner
  // surface exists — the commands service's GLOBAL layer needs no agent,
  // so the whole command surface (and the editor's tab completion) is
  // available before the first session (deferred start). Session-backed
  // handlers call runner.ensureSession() themselves (the facade delegates to
  // the session runtime); the runner surface re-reads the live agent on every
  // access, so a session swap mid-flight is always reflected.
  /**
   * Rebuild every live-session surface after resume, create, or swap.
   * The surface catalog is NOT touched here: the initial owner's catalog
   * came from the pre-mount prefetch/probe, and the first deferred create
   * plus every switch await the coordinator refresh themselves.
   */
  
  /** The exact identity a cold history read was started under. */
  interface HydrationRecallFence {
    readonly generation: number
  }

  /** A cold history seed paired with the identity it was read under. */
  interface FencedSessionRecallSeed {
    readonly seed: SessionRecallSeed
    readonly fence: HydrationRecallFence
    /** A global reader failure was replaced by the current-cwd fallback. */
    readonly degraded?: boolean
  }

  /**
   * Read the cold cross-cwd session recall seed under ONE exact ownership
   * fence (DIRECT only; Feature History PR2-A). The generation is captured
   * BEFORE the read; the caller re-validates the returned fence in the SAME
   * synchronous stack as the recall commit. A global read failure is
   * diagnosed and falls back to the SAME session's current-cwd records (still
   * passed through the kernel's writeId normalization) — never to an empty
   * history and never to an unfiltered cwd pool.
   */
  const readSessionRecallForHydration = async (
    sessionId: string,
    signal: AbortSignal,
  ): Promise<FencedSessionRecallSeed | undefined> => {
    const readSessionRecall = deps.history?.readSessionRecall
    if (readSessionRecall === undefined) return undefined
    const fence: HydrationRecallFence = {
      generation: deps.currentness.captureGeneration(),
    }
    try {
      return { seed: await readSessionRecall(sessionId, signal), fence }
    } catch (error) {
      if (isAbortError(error)) return undefined
      deps.diag.warn('session recall read failed; falling back to the current cwd file', {
        sessionId,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      })
      return { seed: currentCwdSessionRecallSeed(sessionId), fence, degraded: true }
    }
  }

  /** Whether the captured cold-read identity is still the exact current owner.
   *  MUST be called synchronously just before the recall commit — never before
   *  an await. */
  const isHistoryRecallFenceCurrent = (sessionId: string, fence: HydrationRecallFence): boolean => {
    if (deps.isCleanedUp()) return false
    return deps.currentness.isStillCurrent(sessionId, fence.generation)
  }

  /** The current cwd file's session rows in the seed shape (the documented
   *  fallback when the cross-cwd reader fails globally). */
  const currentCwdSessionRecallSeed = (sessionId: string): SessionRecallSeed => {
    const history = deps.history
    if (history === undefined) return { entries: [], writeIds: [] }
    const records = history.records(history.currentCwd())
    const scoped = records.filter(record => record.sessionId === sessionId).slice(-HISTORY_RECALL_LIMIT)
    const newestFirst = [...scoped].reverse()
    return {
      entries: newestFirst.map(record => record.content),
      writeIds: newestFirst.map(record => record.writeId),
    }
  }

  /**
   * The shared cold-hydrate body both branches converge on (M3-4 PR2): fold
   * the events into the transcript/stats folders, replay the live baseline,
   * derive the presentation-only folds (goal/working/plan/title/todo/
   * compaction) and commit/repaint. The CALLER owns the event-source
   * resolution (Direct: the full Agent log + its live baseline; Remote: the
   * bounded reader window + its live inputs) and the working/plan values.
   *
   * `onLiveFoldInstalled` is the ONE internal Fold-ready handoff seam: it runs
   * SYNCHRONOUSLY, within this body, at the exact statement where the hydrated
   * folder/window/stats become the live routing targets (before the first
   * `await` — this body has none). The Direct caller closes the opening journal
   * there; see `initLiveSession` for the lost-event window that placement
   * closes. Remote passes nothing: its live ingress owns delivery and the
   * composition root closes the journal after the subscription installs.
   */
  const hydratePresentation = async (input: {
    readonly sessionId: string
    readonly cwd: string | undefined
    readonly events: readonly Event[]
    readonly liveBaseline: readonly AssistantLiveInput[]
    /** The official plan fact. Direct folds the logged state (boolean); the
     * Remote branch carries the projection's pending state too when the
     * official source reports it. */
    readonly planActive: boolean | { readonly effective: boolean; readonly pending?: boolean }
    readonly working: boolean
    /**
     * The official CURRENT-VALUE facts (M3-4 PR2). Present on the Remote
     * branch, where `events` is only a BOUNDED window: the title/goal/todos of
     * a long session may have been written before the window and must come
     * from the projection, not from a fold that would read them as absent.
     * Absent on Direct, whose `events` is the complete log.
     */
    readonly facts?: PresentationCurrentFacts
  }, onLiveFoldInstalled?: () => void): Promise<void> => {
    const events = input.events
    // This is the single cold-hydration path for a live session. Do not
    // pre-apply the same event log during runner wiring: a resumed session
    // otherwise pays for two full transcript and stats replays before its
    // first usable frame.
    const hydrated = hydrateSessionUi(events)
    folder = hydrated.folder
    windowController.setTurns(folder.groupedTurns())
    statsFolder = hydrated.statsFolder
    for (const liveInput of input.liveBaseline) {
      applyAssistantLiveInput(folder, statsFolder, mainStreamingToolPreviews, liveInput, deps.summaryKeys)
    }
    // THE HANDOFF BOUNDARY (Direct): `folder`/`windowController`/`statsFolder`
    // above are now the live routing targets, so a `session/event` delivered
    // from this point on is applied incrementally by `routeSessionEvent`.
    // Closing the opening journal HERE — still inside this synchronous body,
    // never after `await hydratePresentation()` and never at the end of the
    // `/new` transaction — makes cut → fold-install → close atomic: an event
    // that arrives while the transition still settles its catalog/presentation
    // tail is delivered once, in seq order, instead of being recorded into a
    // journal whose cut was already consumed (and then discarded by
    // `clearOpening`).
    onLiveFoldInstalled?.()
    deps.diag.debug('session bootstrap scan', {
      scan: 'transcript',
      eventCount: events.length,
      elapsedMs: Number(hydrated.scanTimings.transcriptMs.toFixed(3)),
    })
    deps.diag.debug('session bootstrap scan', {
      scan: 'stats',
      eventCount: events.length,
      elapsedMs: Number(hydrated.scanTimings.statsMs.toFixed(3)),
    })
    deps.surface.display.commitStatusFacts(planFacts(input.planActive))
    if (input.facts !== undefined) {
      // REMOTE: the official projections ARE the current-value authority. An
      // unavailable one is OMITTED — the bounded window never stands in for a
      // session-global fact (a recent window is not a session's current title,
      // goal or standing todo list).
      applyCurrentFacts(input.facts, deps.status, deps.surface.display)
    } else {
      // DIRECT: the COMPLETE log is the fold authority for the same facts.
      deps.status.setGoalText(timedBootstrapScan(deps.diag, 'goal', events.length, () => foldGoal(events)))
      deps.surface.display.commitStatusFacts({
        sessionTitle: timedBootstrapScan(deps.diag, 'title', events.length, () => deps.folds.title(events)),
        todos: timedBootstrapScan(deps.diag, 'todo', events.length, () => {
          for (let index = events.length - 1; index >= 0; index -= 1) {
            const event = events[index]
            if (event?.type === 'todo/write') return (event.data as { readonly todos: readonly TodoItem[] }).todos
          }
          return []
        }),
      })
    }
    // A resumed session may be mid-compaction. Reset the old phase first;
    // then re-arm only the newest live bracket, matching the log fold.
    const resumedCompaction = timedBootstrapScan(deps.diag, 'compaction', events.length, () => compactionBracketFromLog(events))
    // A4-7: the `compactingId` routing state and the phase/busy/working
    // presentation are surface-owned (plan §16). The baseline working fact is
    // published in the SAME atomic commit as the resumed phase.
    deps.surface.applyResumedCompaction(resumedCompaction.id, resumedCompaction.active, resumedCompaction.phase, input.working)
    // The routing's bracket is now this window's: the LIVE tracker must agree,
    // or a later live `compaction/end` for that restored bracket would be folded
    // as stale and fail to advance the baseline (making the next reconcile
    // measure a boundary the live path already measured).
    liveMeasureBracket.set(input.sessionId, { id: resumedCompaction.id })
    // The hydrate's window IS the baseline for the next reconcile: an outage
    // that swallowed a compaction boundary (its live handler never ran) must be
    // detected against it.
    lastCommittedMeasureEvent.set(input.sessionId, measureEventKey(events))
    // A notice / keyboard exit confirmation from the previous session is
    // stale here; this HYDRATE-TAIL clear touches only those transients — the
    // status facts committed just above (title/todo/working/plan/compaction)
    // and the transcript stay.
    deps.surface.display.resetSessionFacts()
    deps.surface.repaint()
    // PR D2: the first usable frame paints with the cached measurement
    // (or none); the context measure is deferred one event-loop turn so
    // cold resume never blocks first paint on a long-session scan.
    deps.status.refresh()
    deps.surface.refreshPendingInput()
    deps.status.scheduleInitialMeasurement(input.sessionId)
    // Repaint both task channels (the JobRegistry roster + the subagent
    // catalog): the dock/badge are owner-fenced,
    // and a session switch must not leave the previous session's tasks
    // or subagents on screen until the next registry event.
    deps.surface.refreshTasks()
    deps.surface.refreshAgents()
    // The session's own workspace joins the known-cwd set (Rule 2 for
    // the all-directory search): a legacy-only history file in this cwd
    // becomes recoverable immediately, even if it predates this process.
    // The file-backed recall/dedupe anchor exists only on Direct (Feature
    // History PR2-B); the Split Client has no JSONL capability at all.
    const history = deps.history
    if (history !== undefined) {
      if (input.cwd !== undefined && input.cwd !== '') history.rememberCwd(input.cwd)
      // The current cwd file's ACTUAL last row remains the persistence dedupe
      // anchor (the write policy stays cwd-scoped). It is deliberately NOT used
      // as the cross-cwd recall seed: the session's rows may live in several
      // cwd files, and its true newest rows are the async reader's job below.
      const historyCwd = history.currentCwd()
      const historyRecords = history.records(historyCwd)
      history.setLastContent(historyRecords.at(-1)?.content)
    }
    // Session identity commit (create/resume/switch): the title AND the
    // terminal-local cwd follow the NEW session.
    deps.status.refreshTerminalTitle()
    deps.status.refreshTerminalCwd()
    deps.status.updateWelcomeCard()
    deps.commands.register()
    // Cold cross-cwd session recall (Direct): ONE detached read per hydration.
    // The synchronous hydration (first frame, command registration, input
    // acceptance) is never blocked on the history scan; the scope stays open
    // and keeps its accepted inputs provisional until this read commits. A
    // superseded read is dropped before it can touch the kernel.
    historyRecallController?.abort()
    historyRecallController = undefined
    // Feature History PR2-A: the cold cross-cwd recall scan is the DIRECT
    // contract. The Split Client's ↑/↓ projection is its process memory, so
    // it schedules no read, opens no abort controller and commits no reset —
    // the anchor read above is the only file touch of this hydration.
    if (deps.remote === undefined && deps.history?.readSessionRecall !== undefined && input.sessionId !== undefined) {
      const sessionId = input.sessionId
      const controller = new AbortController()
      historyRecallController = controller
      // Teardown (lifecycle abort) and owner replacement (controller.abort())
      // both cancel the scan; the fence below rejects a result that survived
      // an abort race.
      const signal = deps.lifecycleSignal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, deps.lifecycleSignal])
      runDetached('session history recall', async () => {
        const result = await readSessionRecallForHydration(sessionId, signal)
        if (result === undefined || historyRecallController !== controller) return
        // SAME synchronous stack as the commit: no await between this exact
        // generation re-check and the kernel reset.
        if (!isHistoryRecallFenceCurrent(sessionId, result.fence)) return
        if (result.degraded === true) {
          deps.surface.display.notify(
            'Input history recall could not read every directory; using the current directory.',
            'error',
          )
        }
        deps.surface.display.resetInputHistory(result.seed.entries, sessionId, result.seed.writeIds)
      }, { diag: deps.diag, sessionId: () => sessionId })
    }
  }

  const initLiveSession = async (agent: LiveSessionAgent<Event>): Promise<void> => {
    if (deps.isCleanedUp()) return
    // Session transitions invalidate transient keyboard confirmation before
    // any asynchronous hydration or bootstrap work begins, and open the
    // hydration window (PR3-A: Loading + retired-source fence until the new
    // fold's first commit).
    deps.surface.display.beginSessionHydration()
    // Setup installs this before publication; the idempotent call also
    // covers test/direct adapters that hand an already-live Agent back to
    // the runner. Its fold is the resume source of truth.
    deps.direct.installModelSelection(agent)
    const opening = deps.surface.openingJournal.cut(agent.session.id)
    const events = opening === undefined
      ? agent.session.snapshotEvents()
      : mergeSessionEventCut(agent.session.snapshotEvents(), opening.events)
    await hydratePresentation({
      sessionId: agent.session.id,
      cwd: deps.direct.effectiveCwd(agent),
      events,
      liveBaseline: deps.direct.assistantStreamBaselineFor(agent),
      planActive: deps.direct.planActive(agent),
      working: workingFromLog(events),
      // The Direct opening journal stops RECORDING at the exact Fold-install
      // boundary of this hydration: the rest of the transition (the awaited
      // catalog refresh, the switch report) may legitimately produce Session
      // events, and those must route into the freshly installed live folds
      // instead of an already-consumed cut. `clearOpening(token)` keeps its
      // final cleanup job (it drops the entry itself).
    }, () => deps.surface.openingJournal.close(agent.session.id))
  }

  /**
   * The Remote-branch cold hydration (M3-4 PR2): capture-free by design —
   * the CALLER (the bootstrap seam) proves the owner current before and
   * after this call; this body only reads the semantic reader snapshot and
   * folds. The bounded window is honest: `hasMore` older history stays
   * unpaged until the user asks, and the working/busy fold falls back to
   * the official `running` bit when the window starts mid-turn and cannot
   * prove a boundary (an official fact, never a guess).
   */
  const initLiveRemoteSession = async (sessionId: string): Promise<RemoteHydrationOutcome | undefined> => {
    if (deps.isCleanedUp()) return undefined
    if (deps.remote === undefined) return undefined
    // PR3-A: the same hydration-window signal on the Remote branch.
    deps.surface.display.beginSessionHydration()
    // The fence tokens are captured BEFORE the await (plan §7.5 order:
    // capture subject/generation/transport identity → read → verify →
    // hydrate): the TUI ownership generation AND the Remote transport
    // identity (Connection generation + exact binding object).
    const fenceGeneration = deps.remote.captureGeneration?.()
    const fenceTransport = deps.remote.captureTransportToken?.(sessionId)
    const snapshot = await deps.remote.read(sessionId)
    if (deps.isCleanedUp() || snapshot === undefined) return undefined
    // §6.5 visible-commit fence: an await elapsed; the owner may have been
    // replaced (switch/new/fork or a same-id generation rollover — the
    // generation bumps on every commit), or the Remote transport may have
    // rolled over (Connection/binding replacement WITHOUT a TUI owner
    // commit). Same id alone proves nothing; each token must still match.
    if (deps.remote.isStillCurrent?.(sessionId, fenceGeneration ?? 0) === false) return undefined
    if (fenceTransport !== undefined
      && deps.remote.isTransportTokenCurrent?.(sessionId, fenceTransport) === false) return undefined
    const opening = deps.surface.openingJournal.cut(sessionId)
    const events: Event[] = opening === undefined
      ? [...snapshot.durableEvents as readonly Event[]]
      : mergeSessionEventCut(snapshot.durableEvents as readonly Event[], opening.events as readonly Event[])
    // The working-fold proof hierarchy (M3-4 PR2 equivalence contract, see
    // test/remote-working-fold-equivalence.test.ts):
    // 1. A COMPLETE window (hasMore=false) proves the fold — the last visible
    //    boundary IS the global latest.
    // 2. A window with hasMore=true proves nothing about the LATEST boundary:
    //    its last visible boundary may be an old one (the running turn's
    //    turn/start may be beyond the window front or not yet durable), so
    //    the official `running` bit is the authoritative presentation fact.
    //    (running=false ⇒ every turn ended ⇒ fold-false agrees; running=true
    //    covers the wake window before turn/start lands — both directions
    //    are the UI working fact.)
    // A COMPLETE window (hasMore=false) ALWAYS proves the fold - including
    // the empty window (the fold is false by definition: no turn is open).
    // Only a TRUNCATED window (hasMore) defers to the official running bit.
    const foldProven = !snapshot.hasMore
    const working = foldProven ? workingFromLog(events) : (deps.remote.running(sessionId) ?? false)
    // The measured performance values are NOT this fold's business (TPS plan
    // PR-2): they come from the Session's own Host `piTuiPerformance`
    // projection, so a truncated window can no longer make the footer's
    // recent figures unknown.
    // The official CURRENT-VALUE facts (title/goal/todos/cwd) — their source
    // events may precede this bounded window, so the projection owns them.
    const facts = deps.remote.facts?.(sessionId)
    await hydratePresentation({
      sessionId,
      // The session's OWN workspace fact: the bounded window cannot carry it.
      cwd: facts?.cwd,
      events,
      liveBaseline: snapshot.liveInputs,
      ...(facts === undefined ? {} : { facts }),
      // The `plan` projection is the plan authority on the Remote branch;
      // its absence reads inactive (the projection capability is absent),
      // which hydratePresentation expresses through the injected value.
      planActive: planActiveRemote(sessionId),
      working,
    })
    // The reader fence above is the visible-fold commit boundary. A transport
    // rollover after that point does not relabel or erase this committed
    // snapshot: the returned token stays the captured (possibly now stale)
    // identity, so the working-fold cache correctly misses on its next read.
    // The official Reader coverage describes the rows just committed to the
    // display and follows the same owner-generation fence as the caller.
    // The committed window revision: the caller feeds it to the live ingress
    // so the hydrate→subscribe gap is detected and recovered (never lost).
    // The proven fold rides along so the caller seeds its compaction cache on
    // the FIRST hydrate (no first-use running window) — stamped with the
    // SAME transport token this read was fenced under, so a later caller can
    // never label an old window's fold with a newer transport identity.
    return { revision: snapshot.revision, working, proven: foldProven, transportToken: fenceTransport, hasMore: snapshot.hasMore }
  }

  /** The Remote-branch plan fact: the official `plan` projection read is
   *  injected by the bootstrap (status facts bundle); absent deps read
   *  inactive. Kept as a late-bound read so the projection updates between
   *  hydration and commit are honored. */
  const planActiveRemote = (
    sessionId: string,
  ): { readonly effective: boolean; readonly pending?: boolean } => {
    const plan = deps.remote?.plan?.(sessionId)
    if (plan === undefined) return { effective: false }
    return plan.pending ? { effective: plan.active, pending: true } : { effective: plan.active }
  }

  /** Split one official plan fact into the two committed status facts: the
   * boolean mode and (only when the official view reports it) the pending
   * selection. */
  const planFacts = (
    plan: boolean | { readonly effective: boolean; readonly pending?: boolean },
  ): { planMode: boolean; planPending?: boolean } =>
    typeof plan === 'boolean'
      ? { planMode: plan }
      : { planMode: plan.effective, ...(plan.pending === undefined ? {} : { planPending: plan.pending }) }

  /**
   * Re-hydrate the main transcript from the CURRENT reader window after an
   * older-history extension (Remote `loadOlder`): the append-only fold
   * cannot take a front-joined page incrementally, so the bounded window
   * re-folds. Status/pending/goal folds keep their live state (the window
   * grew at the FRONT; the live tail is unchanged), so this path only
   * rebuilds the transcript/stats presentation and repaints.
   */
  const applySessionCurrentFacts = (sessionId: string): void => {
    if (deps.remote === undefined) return
    applyCurrentFacts(deps.remote.facts(sessionId), deps.status, deps.surface.display)
  }

  const rehydrateFromWindow = async (
    sessionId: string,
    options?: { readonly measure?: boolean },
  ): Promise<RemoteWindowRehydrateOutcome | undefined> => {
    if (deps.isCleanedUp()) return undefined
    if (deps.remote === undefined) return undefined
    const fenceGeneration = deps.remote.captureGeneration?.()
    const fenceTransport = deps.remote.captureTransportToken?.(sessionId)
    const snapshot = await deps.remote.read(sessionId)
    if (deps.isCleanedUp() || snapshot === undefined) return undefined
    // §6.5 visible-commit fence (same double rule as the cold hydrate).
    if (deps.remote.isStillCurrent?.(sessionId, fenceGeneration ?? 0) === false) return undefined
    if (fenceTransport !== undefined
      && deps.remote.isTransportTokenCurrent?.(sessionId, fenceTransport) === false) return undefined
    // S3-R0 read→commit fence: the async read above may have been overtaken by
    // a newer official revision (or a replaced generation/binding). Replacing
    // the fold with the older window would both lose the newer events and
    // acknowledge a superseded recovery, so the commit is valid ONLY while the
    // official window still IS the revision that was read. The same step builds
    // the identity proof the fold owner returns to the ingress.
    const proof = deps.remote.windowRefoldProof?.(sessionId, snapshot.revision)
    if (proof === undefined) return undefined
    // A window reconcile replaces the transcript/stats from the authoritative
    // window, so the COMPACTION routing state must be re-derived from the SAME
    // committed window: a compaction that started (or finished) during the
    // outage is otherwise invisible (`compactingId`/phase/busy/working stay
    // stale). This is a derive-from-the-window, not a live-state reset: the
    // window's newest bracket IS the live state, and the revision fence above
    // proves nothing newer exists.
    const resumedCompaction = compactionBracketFromLog(snapshot.durableEvents as readonly { type: unknown }[])
    // The plan projection is a CURRENT-VALUE fact: a `plan/mode` increment the
    // replace swallowed is invisible in the window, so the reconcile commits the
    // SAME projection read the cold hydrate used (the projected `plan` authority,
    // absent reads inactive) — never a fold of the bounded window.
    const planActive = planActiveRemote(sessionId)
    // The working/busy fold obeys the SAME rule as the cold hydrate: a COMPLETE
    // window proves the log fold, a TRUNCATED one defers to the official
    // `running` bit (an official fact, never a guess).
    const foldProven = !snapshot.hasMore
    const working = foldProven
      ? workingFromLog(snapshot.durableEvents as readonly Event[])
      : (deps.remote.running(sessionId) ?? false)
    const hydrated = hydrateSessionUi(snapshot.durableEvents as readonly Event[])
    folder = hydrated.folder
    windowController.setTurns(folder.groupedTurns())
    statsFolder = hydrated.statsFolder
    for (const liveInput of snapshot.liveInputs) {
      applyAssistantLiveInput(folder, statsFolder, mainStreamingToolPreviews, liveInput, deps.summaryKeys)
    }
    // F10 (round 4): the stats fold was just REPLACED by the wider window —
    // the lifetime turns/steps/llmMs the status derives from it are otherwise
    // stale, so a repaint alone would keep rendering the pre-hydrate figures.
    // Re-derive the status from the NEW fold in the same step; the cheap
    // refresh's own fences own the session/binding rules. (The measured
    // performance values are the Host projection's and are unaffected.)
    // The plan projection is a SEPARATE fact; the working/busy baseline and
    // the resumed bracket are committed together by the ONE
    // `applyResumedCompaction` call below. Inactive still publishes the
    // baseline (with the idle phase), so a stale working/busy can never stay
    // on screen after an outage-spanning compaction/turn end.
    deps.surface.display.commitStatusFacts(planFacts(planActive))
    deps.surface.applyResumedCompaction(resumedCompaction.id, resumedCompaction.active, resumedCompaction.phase, working)
    // Same parity as the cold hydrate: the routing's bracket is this window's
    // now, so the LIVE tracker must agree — otherwise a later matched live end
    // would fold as stale and the next reconcile would measure it again.
    liveMeasureBracket.set(sessionId, { id: resumedCompaction.id })
    // A compaction that ENDED during the outage changed the context occupancy,
    // and its `compaction/end` event (whose live handler marks the context dirty
    // and re-measures) never reached the surface. Re-run the hydrate tail's own
    // deferred measurement for that transition — the reconcile is otherwise
    // measurement-free by design (history paging must not measure).
    const boundary = measureEventKey(snapshot.durableEvents as readonly { type: unknown }[])
    // The map holds the boundary the LIVE routing already measured (recorded by
    // the routing sink) or the last committed window's. A boundary the live path
    // measured keeps an ordinary history prepend measurement-free.
    const previousBoundary = lastCommittedMeasureEvent.get(sessionId)
    // A PAGING reconcile (`loadOlder` widened the bounded window) can show a
    // boundary the previous window could not prove simply because older history
    // became visible — no new model-visible event arrived, so it must not
    // measure. The ingress owns that distinction and passes it here.
    if (options?.measure !== false && previousBoundary !== undefined && previousBoundary !== boundary) {
      // The window shows a compaction boundary the previous committed window did
      // not: the outage swallowed the lifecycle event whose live handler would
      // have marked the context dirty and re-measured it (including a bracket
      // whose start AND end both landed off-window). `scheduleInitialMeasurement`
      // cannot do this — its deferred callback no-ops for an already-measured
      // same session — so the reconcile runs the SAME dirty -> measure pair the
      // live `compaction/end` path runs. Ordinary paging reconciles keep the
      // same boundary and stay measurement-free.
      deps.status.markContextDirty()
      deps.status.refreshContextMeasurement('compaction-end')
    }
    lastCommittedMeasureEvent.set(sessionId, boundary)
    // Seed the working-fold cache with THIS window's fold under the SAME
    // transport identity the commit was fenced under, so the status refresh
    // below (and every later read) sees the proven fold instead of the
    // invalidated cache's official-`running` fallback.
    deps.remote.seedWindowWorkingFold?.({
      sessionId,
      transportToken: { generation: proof.generation, binding: proof.binding },
      fold: working,
      proven: foldProven,
    })
    const outcome = { proof, hasMore: snapshot.hasMore }
    deps.refreshStatusCheap()
    deps.surface.repaint()
    // The committed proof: the caller acknowledges the ingress with it, so
    // incremental delivery resumes exactly at the revision the fold now holds.
    return outcome
  }

  const mainFolder = (): TranscriptFolder => folder
  const mainStats = (): StatsFolder => statsFolder
  const mainWindow = (): TranscriptWindowController => windowController
  const restoreMainTranscriptAnchor = (): void => {
    windowController.isLatest()
      ? deps.surface.app.scrollToBottom()
      : deps.surface.app.scrollToTop({ disableFollow: true })
  }
  const applyAssistantInput = (input: AssistantLiveInput): void => {
    applyAssistantLiveInput(folder, statsFolder, mainStreamingToolPreviews, input, deps.summaryKeys)
  }
  const setToolArgs = (callId: string, args: string): void => { callArgs.set(callId, args) }
  const deleteToolArgs = (callId: string): void => { callArgs.delete(callId) }
  const toolArgs = (callId: string): string | undefined => callArgs.get(callId)

  return {
    main: mainPresentation,
    mainFolder,
    mainStats,
    mainWindow,
    applyAssistantInput,
    setToolArgs,
    deleteToolArgs,
    toolArgs,
    restoreMainTranscriptAnchor,
    initLiveSession,
    initLiveRemoteSession,
    applySessionCurrentFacts,
    rehydrateFromWindow,
    noteLiveMeasureEvent,
    resetForGeneration,
    commitSessionlessPresentation,
  }
}

/** An aborted async read is a discarded read, never a failure to report. */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
