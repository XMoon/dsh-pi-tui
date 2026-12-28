/**
 * Session Workspace lifecycle through the real command registrar, shared
 * read owner, fullscreen lease and borrowed Client-root Workspace follow.
 *
 * These cases own the L6 owner/physical-lease contract: the real `/sessions`
 * dispatch opens a leased screen (never the retired picker), Current is proved
 * only from official Workspace membership, the global search ignores the browse
 * scope, a resume only succeeds on the runtime's `committed`, and every close
 * releases the per-open observation without retiring the Client-root follow. The presentation contract
 * lives in `test/tui/session-workspace-panel.vitest.ts`; the two fail for
 * different reasons on purpose.
 * @module @xmoon76/dsh-pi-tui/session-workspace-lifecycle.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, onTestFinished, test, vi } from 'vitest'
import { CommandId, parseCommand } from '@deepseek-ai/dsh-commands'
import { Context } from '@deepseek-ai/cordis'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createSessionCommands } from '../../src/tui/commands/sessions.ts'
import { createDiag, type Diag } from '../../src/runtime/process/diagnostics.ts'
import { createRemoteHistorySeat } from '../../src/runtime/history-search-seat.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type { RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import { TuiApp, type EditorWorkspaceEntryControl, type SubagentViewerTarget } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import type { Catalog } from '../../src/runtime/catalog-port.ts'
import type { ConfigPort } from '../../src/runtime/config-port.ts'
import type { HostFilePort } from '../../src/runtime/host-file-port.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import type { SessionContentSearchFrame, SessionReader, SessionSummary } from '../../src/runtime/session-reader-port.ts'
import type { SessionMarkdownReadResult } from '../../src/runtime/session-markdown-port.ts'
import type {
  ActivityObservation,
  SessionActivityFact,
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../src/runtime/session-workspace-facts-port.ts'
import type {
  SessionBrowserAnswerEligibility,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
} from '../../src/app/command/session-browser-presentation.ts'
import type { SessionSwitchOutcome } from '../../src/app/session/runtime.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { cancellationError } from '../../src/runtime/process/tasks.ts'
import { EditorRegistry } from '../../src/extension/internal/editor-registry.ts'
import { AdvancedInputRegistry } from '../../src/extension/internal/advanced-input.ts'
import { normalizeInputEvent } from '../../src/extension/internal/input-events.ts'
import type { HistoryOpenScope } from '../../src/tui-app.ts'
import type { SettingsWorkspaceSource } from '../../src/tui/panels/settings-workspace-panel.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import { LifecycleError, WorkspaceSelectionError } from '../../src/runtime/session-lifecycle-port.ts'
import type { HostDirectoryBrowseOutcome } from '../../src/runtime/host-directory-browse-port.ts'
import type { DirectoryListing } from '@deepseek-ai/dsh-host-directory-picker/types'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'

afterEach(() => { vi.restoreAllMocks() })

const CURRENT = 'session-current-session'
const OTHER = 'session-other-session'
const THIRD = 'session-third-session'

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - start > timeoutMs) throw new Error(`${label}: waitUntil timed out after ${timeoutMs}ms`)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
}

/** A caller-held Workspace follow whose frames are delivered explicitly, so a
 *  case can prove WHEN a frame really reaches (or cannot reach) the UI. */
class ControlledFactsHandle implements WorkspaceFactsHandle {
  disposed = 0
  /** The official Connection generation of this controlled handle's last
   *  physical attempt (the real adapter captures it in the official open). */
  attempted: object | undefined
  private readonly queue: WorkspaceFactsFrame[] = []
  private resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
  private rejectNext: ((error: unknown) => void) | undefined
  private done = false
  private readonly signal: AbortSignal | undefined

  constructor(signal: AbortSignal | undefined) {
    this.signal = signal
  }

  push(frame: WorkspaceFactsFrame): void {
    if (this.done || this.signal?.aborted === true) return
    // The producer stamps the PHYSICAL attempt generation at the yield; the
    // scripted handle models that with its current attempt identity (a
    // replacement attempt is set by the case before its fresh baseline).
    const stamped = frame.transportGeneration === undefined && frame.type !== 'invalidated'
      ? { ...frame, transportGeneration: this.attempted }
      : frame
    const resolve = this.resolveNext
    if (resolve !== undefined) {
      this.resolveNext = undefined
      resolve({ done: false, value: stamped })
      return
    }
    this.queue.push(stamped)
  }

  /** The official stream ENDS normally (no error): the membership proof is
   *  gone even though nothing threw. */
  finish(): void {
    if (this.done) return
    this.done = true
    const resolve = this.resolveNext
    this.resolveNext = undefined
    this.rejectNext = undefined
    resolve?.({ done: true, value: undefined })
  }

  /** The official stream fails with a real generation/transport error. */
  fail(error: unknown): void {
    if (this.done) return
    this.done = true
    const reject = this.rejectNext
    this.resolveNext = undefined
    this.rejectNext = undefined
    reject?.(error)
  }

  /** The controlled observation stays current until it finishes, fails,
   *  aborts or is disposed; the UI suites do not drive generation replacement. */
  isCurrent(): boolean {
    return !this.done && this.signal?.aborted !== true
  }

  attemptedGeneration(): unknown {
    return this.attempted
  }

  dispose(): void {
    this.disposed += 1
    this.done = true
    const resolve = this.resolveNext
    this.resolveNext = undefined
    this.rejectNext = undefined
    resolve?.({ done: true, value: undefined })
  }

  async *[Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
    while (!this.done) {
      if (this.signal?.aborted === true) return
      const queued = this.queue.shift()
      if (queued !== undefined) {
        yield queued
        continue
      }
      const next = await new Promise<IteratorResult<WorkspaceFactsFrame>>((resolve, reject) => {
        this.resolveNext = resolve
        this.rejectNext = reject
      })
      if (next.done === true) return
      yield next.value
    }
  }
}

/** One controllable per-open incremental Activity observation: the roster
 *  commit publishes the configured facts and every later measurement is an
 *  explicit test publication, so the suite drives EXACTLY the incremental
 *  contract (no whole-roster sample exists to hold). */
interface ControlledActivityObservation {
  readonly rosters: Array<{
    readonly rows: readonly SessionSummary[]
    readonly rosterRevision: number
    readonly currentSessionId: string | undefined
  }>
  readonly disposeCount: () => number
  /** Publish measured facts for a roster revision (defaults to the current). */
  publish(facts: readonly SessionActivityFact[], rosterRevision?: number): void
  /** Publish ONE whole-observation failure. */
  fail(message: string): void
  /** Replace the live snapshot without delivering the source callback, modeling
   *  the callback-order window between two independent official sources. */
  replaceFactsSilently(facts: readonly SessionActivityFact[]): void
}

interface ControlledInspectorSource {
  readonly sessionId: string
  readonly reads: number
  readonly disposed: number
  readonly pending: () => number
  resolveNext(result: import('../../src/runtime/session-workspace-facts-port.ts').SessionInspectorReadResult): void
}

interface FactsSource {
  readonly port: SessionWorkspaceFactsPort
  readonly handles: ControlledFactsHandle[]
  /** Every per-open Activity observation the workspace opened, in order. */
  readonly observations: ControlledActivityObservation[]
  /** Every per-selection Inspector source the real PiTUI panel opened, in order
   *  (only when the harness opts into the Inspector seam). */
  readonly inspectorSources: ControlledInspectorSource[]
  readonly followCalls: number
  /** Every EXACT whole-roster sample the Browser requested: always 0. */
  readonly readActivityCalls: { count: number }
  /** Replace the facts a NEW roster commit publishes. */
  setFacts(facts: readonly SessionActivityFact[]): void
  /** Fire the official Connection generation change for a terminal rebind. */
  notifyGeneration(): void
  /** The live Connection generation identity (the owner's rebind discriminator). */
  generation(): object
  /** Roll to ONE new generation identity and notify its observers. */
  rollGeneration(): object
  /** Make the next follow require a live Connection generation (a disconnected
   *  open), and let `notifyGeneration` make one available. */
  requireGeneration(): void
}

function factsSource(initial: readonly SessionActivityFact[] = [], withInspector = false): FactsSource {
  const handles: ControlledFactsHandle[] = []
  const observations: ControlledActivityObservation[] = []
  const inspectorSources: ControlledInspectorSource[] = []
  let generationLive = true
  let currentGeneration: object = {}
  const state = {
    followCalls: 0,
    facts: initial,
    readActivityCalls: { count: 0 },
  }
  const generationListeners = new Set<() => void>()
  const port: SessionWorkspaceFactsPort = {
    readActivity: () => {
      state.readActivityCalls.count += 1
      throw new Error('the Session Browser never takes a whole-roster Activity sample')
    },
    observeConnectionGeneration: (listener: () => void) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
    connectionGeneration: () => currentGeneration,
    observeActivity: (signal): ActivityObservation => {
      let rosterRevision = 0
      let revision = 0
      let facts: readonly SessionActivityFact[] = []
      let error: string | undefined
      let disposed = 0
      const listeners = new Set<() => void>()
      const emit = (): void => { for (const listener of [...listeners]) listener() }
      const observation = {
        rosters: [] as ControlledActivityObservation['rosters'],
        disposeCount: () => disposed,
        publish(next: readonly SessionActivityFact[], publishedRosterRevision?: number): void {
          if (disposed > 0) return
          rosterRevision = publishedRosterRevision ?? rosterRevision
          facts = next
          error = undefined
          revision += 1
          emit()
        },
        fail(message: string): void {
          if (disposed > 0) return
          error = message
          facts = []
          revision += 1
          emit()
        },
        replaceFactsSilently(next: readonly SessionActivityFact[]): void {
          if (disposed > 0) return
          facts = next
          error = undefined
          revision += 1
        },
      }
      const handle: ActivityObservation = {
        setRoster(rows, nextRosterRevision, currentSessionId) {
          if (disposed > 0) return
          rosterRevision = nextRosterRevision
          observation.rosters.push({ rows: [...rows], rosterRevision: nextRosterRevision, currentSessionId })
          facts = state.facts
          error = undefined
          revision += 1
          emit()
        },
        getSnapshot: () => ({
          rosterRevision,
          revision,
          facts,
          ...(error === undefined ? {} : { error }),
        }),
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        dispose: () => {
          if (disposed > 0) return
          disposed += 1
          listeners.clear()
        },
      }
      observations.push(observation)
      return handle
    },
    followWorkspaces: (signal) => {
      if (!generationLive) {
        throw new SupersededReadError('the Host Workspace follow requires a current Connection generation')
      }
      state.followCalls += 1
      const handle = new ControlledFactsHandle(signal)
      // The physical attempt belongs to the Connection that owns this open.
      handle.attempted = currentGeneration
      handles.push(handle)
      return handle
    },
    ...(withInspector ? {
      openInspector: (sessionId: string, _onInvalidated: (reason: 'changed' | 'source-replaced') => void) => {
        let reads = 0
        let disposed = 0
        const pendingResolvers: Array<(result: import('../../src/runtime/session-workspace-facts-port.ts').SessionInspectorReadResult) => void> = []
        inspectorSources.push({
          sessionId,
          get reads() { return reads },
          get disposed() { return disposed },
          pending: () => pendingResolvers.length,
          resolveNext: (result) => {
            const resolve = pendingResolvers.shift()
            assert.ok(resolve !== undefined, `the ${sessionId} Inspector source has no pending read`)
            resolve(result)
          },
        })
        return {
          read: (signal: AbortSignal) => {
            if (disposed > 0) return Promise.reject(new Error('the disposed Inspector source was read'))
            if (signal.aborted) return Promise.reject(new Error('the Inspector source was read with an aborted signal'))
            reads += 1
            return new Promise((resolve) => { pendingResolvers.push(resolve) })
          },
          dispose: () => { disposed += 1 },
        }
      },
    } : {}),
  }
  return {
    port,
    handles,
    observations,
    inspectorSources,
    get followCalls() { return state.followCalls },
    readActivityCalls: state.readActivityCalls,
    setFacts: (facts) => { state.facts = facts },
    notifyGeneration: () => {
      // A notified replacement is a NEW Connection identity: an old attempt
      // cannot be retried against it.
      currentGeneration = {}
      generationLive = true
      for (const listener of [...generationListeners]) listener()
    },
    generation: () => currentGeneration,
    rollGeneration: () => {
      currentGeneration = {}
      generationLive = true
      for (const listener of [...generationListeners]) listener()
      return currentGeneration
    },
    requireGeneration: () => { generationLive = false },
  }
}

function row(id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, updatedAt, createdAt: updatedAt, cwd: '/ws', live: false, ...extra }
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly runner: TuiCommandRunner
  readonly facts: FactsSource
  readonly switchCalls: Array<{ readonly id: string; readonly scope: SessionScope | undefined }>
  readonly pickerCalls: number
  /** Every official roster read this open performed (initial + refreshes). */
  readonly listCalls: number
  /** Every explicit Reader Markdown read, with the caller's composed signal. */
  readonly markdownReads: Array<{ readonly sessionId: string; readonly signal: AbortSignal | undefined }>
  readonly notices: Array<{ readonly text: string; readonly kind: string }>
  /** Fire the Client-root eligibility invalidation the delivery owner emits. */
  notifyEligibility(): void
  /** Publish one official roster through the observable face (push mode). */
  pushRoster(next: readonly SessionSummary[]): void
  settleSwitch(outcome: SessionSwitchOutcome): void
  runSessions(rawInput?: string): Promise<{ kind: 'success' } | { kind: 'error'; text: string }>
  /** Run any command registered by this harness (e.g. `/search`). */
  runCommand(name: string, rawInput?: string): Promise<{ kind: 'success' } | { kind: 'error'; text: string }>
  /** The Opened `/sessions` UI body, exactly as the CommandSurface calls it. */
  openSessionBrowser(scope?: 'current' | 'all' | { readonly scope?: 'current' | 'all'; readonly addDirectory?: boolean; readonly initialDirectoryEntry?: boolean }): Promise<{ kind: 'success' } | { kind: 'error'; text: string }>
  /** Install/replace/clear the ONE Host Editor `←←` control, as bootstrap does. */
  installControl(control?: EditorWorkspaceEntryControl): void
  /** ONE raw terminal Left press through the real input listener. */
  pressLeft(): void
  /** Final disposal of THIS harness's TuiApp (the process slot is global). */
  close(): void
  view(): string
  setAgent(id: string | undefined): void
}

function harness(options: {
  readonly backendKind?: 'direct' | 'remote'
  readonly currentSessionId?: string
  readonly rows?: readonly SessionSummary[]
  readonly list?: () => Promise<readonly SessionSummary[]>
  /** Give the reader the push-driven roster face; publish with `pushRoster`. */
  readonly observableList?: boolean
  readonly searchStream?: (
    query: string,
    signal?: AbortSignal,
    archived?: import('@deepseek-ai/dsh-api-session-controller/client').SessionSearchArchived,
    options?: import('../../src/runtime/session-reader-port.ts').SessionContentSearchRequestOptions,
  ) => AsyncIterable<SessionContentSearchFrame>
  readonly nativePresentation?: SessionBrowserPresentation
  /** The Client-root forwarded-answer eligibility read view (G567). Absent on
   *  the Direct/TSP composition. */
  readonly eligibility?: () => readonly SessionBrowserAnswerEligibility[]
  readonly initialFacts?: readonly SessionActivityFact[]
  /** Start the Client-root archive observation while the Connection has no
   *  generation (the rebind cases then notify a real one). */
  readonly disconnectedArchive?: boolean
  /** Replace the one projection batch reader (the default resolves titles). */
  readonly projection?: () => Promise<Map<string, { readonly title?: string; readonly preset?: string }>>
  /** The real `/sessions` registration's own availability fact (E-L9). */
  readonly browserAvailable?: () => boolean
  /** A mounted TuiApp WITHOUT the composition control (the PiTUI window
   *  before the post-registration install, E-L10). */
  readonly installControl?: false
  /** A real extension editor registry, installed BEFORE the surface starts
   *  (the replacement-editor seat, E-L6). */
  readonly editorRegistry?: EditorRegistry
  /** The real History-seat Remote inputs and scope capture (E-L6). */
  readonly historySearchRead?: HistorySearchReadPort
  readonly historySearchDiag?: Diag
  readonly historySeatFactory?: unknown
  readonly captureHistoryScope?: () => HistoryOpenScope
  /** A staged image-only draft fact (the runner's `events.isImageDraft`). */
  readonly isImageDraft?: () => boolean
  /** The Unstable raw interception stage (E-L8 consume/rewrite). */
  readonly unstableInputRoute?: (data: string) => import('../../src/extension/internal/unstable-input.ts').UnstableRawRouteResult
  /** The real Advanced input capture registry route (E-L13). */
  readonly advancedInputRoute?: (data: string) => 'consumed' | 'passed'
  /** The ONE Agents port seam the Folder-New transaction calls. */
  readonly agents?: Partial<TuiCommandRunner['agents']>
  /** The ONE transition seam the Folder-New transaction calls. */
  readonly transitionTo?: TuiCommandRunner['transitionTo']
  readonly transitionToActualId?: TuiCommandRunner['transitionToActualId']
  readonly activateFirstSession?: TuiCommandRunner['activateFirstSession']
  readonly supersedeFirstActivation?: TuiCommandRunner['supersedeFirstActivation']
  /** The runner's lifetime signal (cancellation tests). */
  readonly signal?: AbortSignal
  /** PR3: the ONE Host directory browse seam this harness composes. */
  readonly hostDirectoryBrowse?: TuiCommandRunner['hostDirectoryBrowse']
  /** PR2: the controlled official Markdown read seam the Reader consumes. */
  readonly readMarkdown?: (sessionId: string, signal: AbortSignal) => Promise<SessionMarkdownReadResult>
  /** PR2: opt this harness into the controlled Inspector source seam so the
   *  REAL PiTUI panel selection report reaches the read owner. */
  readonly inspector?: boolean
  /** The physical frame size this mount paints (default 100x30). */
  readonly frameColumns?: number
  readonly frameRows?: number
  /** PR3: the intent owner whose commit ordering the case asserts. */
  readonly workspaceNextIntent?: TuiCommandRunner['workspaceNextIntent']
  /** F5-B: the Host-file port the runner's `@` completion consumes (a spy in
   *  the review-P1 identity-rule case). */
  readonly hostFile?: TuiCommandRunner['hostFile']
  /** F5-B review EXT-P2: the create-side AUTO evidence check (`/new`). */
  readonly validateAutoWorkspace?: () => Promise<boolean>
}): Harness {
  const vt = new VirtualTerminal(options.frameColumns ?? 100, options.frameRows ?? 30)
  const app = new TuiApp(
    vt,
    {
      onSubmit: () => {},
      onExit: () => {},
      ...(options.isImageDraft === undefined ? {} : { isImageDraft: options.isImageDraft }),
    },
    {
      notifyDurationMs: 60_000,
      ...(options.unstableInputRoute === undefined ? {} : {
        unstableInputRoute: (data: string) => options.unstableInputRoute!(data),
        unstableInputsLive: () => true,
      }),
      ...(options.advancedInputRoute === undefined ? {} : { advancedInputRoute: options.advancedInputRoute }),
      ...(options.editorRegistry === undefined ? {} : { editorRegistry: options.editorRegistry }),
      ...(options.historySearchRead === undefined ? {} : { historySearchRead: options.historySearchRead }),
      ...(options.historySearchDiag === undefined ? {} : { historySearchDiag: options.historySearchDiag }),
      ...(options.historySeatFactory === undefined ? {} : { historySeatFactory: options.historySeatFactory }),
      ...(options.captureHistoryScope === undefined ? {} : { captureHistoryScope: options.captureHistoryScope }),
    },
  )
  const life = testLifecycle({ after: onTestFinished })
  const archiveController = new AbortController()
  // The surface unsubscribes before its borrowed Client-root owner is retired.
  let workspaceArchive: WorkspaceArchiveObservation | undefined
  life.defer(() => {
    archiveController.abort()
    workspaceArchive?.dispose()
  })
  life.defer(() => app.dispose())
  app.start()
  const facts = factsSource(options.initialFacts ?? [], options.inspector === true)
  // The Client-root archive/membership observation: the Browser borrows it and
  // never opens a per-open follow (SB-3). It lives for this harness only.
  if (options.disconnectedArchive === true) facts.requireGeneration()
  workspaceArchive = new WorkspaceArchiveObservation({
    facts: facts.port,
    signal: archiveController.signal,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  })
  workspaceArchive.start()
  const eligibilityListeners = new Set<() => void>()
  const notices: Array<{ text: string; kind: string }> = []
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind = 'info') => {
    notices.push({ text, kind })
    originalNotify(text, kind)
  }
  const picker = { calls: 0 }
  const originalOpenPicker = app.openPicker.bind(app)
  app.openPicker = ((...args: never[]) => {
    picker.calls += 1
    return (originalOpenPicker as (...inner: never[]) => unknown)(...args)
  }) as typeof app.openPicker

    const ctx = new Context()
  const state: { agent: Agent | undefined } = {
    agent: options.currentSessionId === undefined
      ? undefined
      : { session: { id: options.currentSessionId } } as unknown as Agent,
  }
  const switchCalls: Array<{ id: string; scope: SessionScope | undefined }> = []
  let pendingSwitch: ((outcome: SessionSwitchOutcome) => void) | undefined
  const rows = options.rows ?? [
    row(CURRENT, 3_000),
    row(OTHER, 2_000),
    row(THIRD, 1_000),
  ]
  const listCalls = { value: 0 }
  const markdownReads: Array<{ readonly sessionId: string; readonly signal: AbortSignal | undefined }> = []
  const rosterListeners = new Set<() => void>()
  let pushedRows: readonly SessionSummary[] | undefined
  const pushRoster = (next: readonly SessionSummary[]): void => {
    pushedRows = next
    for (const listener of [...rosterListeners]) listener()
  }
  const sessionReader: SessionReader = {
    list: options.list === undefined
      ? async () => { listCalls.value += 1; return rows.map(entry => ({ ...entry })) }
      : async () => { listCalls.value += 1; return (await options.list!()).map(entry => ({ ...entry })) },
    ...(options.observableList === true ? {
      observableList: {
        getSnapshot: () => ({
          generation: 1,
          availability: 'ready' as const,
          rows: (pushedRows ?? rows).map(entry => ({ ...entry })),
        }),
        subscribe: (listener: () => void) => {
          rosterListeners.add(listener)
          return () => { rosterListeners.delete(listener) }
        },
      },
    } : {}),
    projectionBatch: options.projection ?? (async () => new Map([
      [CURRENT, { title: 'Current session' }],
      [OTHER, { title: 'Other session' }],
      [THIRD, { title: 'Third session' }],
    ])),
    searchStream: options.searchStream === undefined
      ? async function* () { yield { type: 'done' as const, available: true, hasMore: false, complete: true } }
      : (query, signal, archived, searchOptions) => options.searchStream!(query, signal, archived, searchOptions),
    blank: () => undefined,
    measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }
  const runner: TuiCommandRunner = {
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    beginClientWrite: () => () => {},
    deliveredFilesSnapshot: () => undefined,
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    openScheduleWorkspace: () => ({ kind: 'success' } as const),
    ...sessionScopeFacts(() => state.agent, () => 1),
    backendKind: 'remote' as const,
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: {
      read: (sessionId, signal) => {
        markdownReads.push({ sessionId, signal })
        return options.readMarkdown?.(sessionId, signal as AbortSignal)
          ?? Promise.resolve({ kind: 'ready', markdown: `# Transcript ${sessionId}\n\nRead-only committed body.` })
      },
    },
    policy: unconfiguredPolicyObservation(),
    sessionWorkspaceFacts: facts.port,
    workspaceArchive,
    ...(options.hostDirectoryBrowse === undefined ? {} : { hostDirectoryBrowse: options.hostDirectoryBrowse }),
    ...(options.workspaceNextIntent === undefined ? {} : { workspaceNextIntent: options.workspaceNextIntent }),
    ...(options.validateAutoWorkspace === undefined ? {} : { validateAutoWorkspace: options.validateAutoWorkspace }),
    ...(options.nativePresentation === undefined ? {} : { sessionBrowserPresentation: options.nativePresentation }),
    ...(options.eligibility === undefined ? {} : {
      forwardedAnswerEligibility: options.eligibility,
      subscribeForwardedAnswerEligibility: (listener: () => void) => {
        eligibilityListeners.add(listener)
        return () => { eligibilityListeners.delete(listener) }
      },
    }),
    get currentSessionId() { return state.agent?.session.id },
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    tuiSettings: undefined,
    agents: {
      captureWorkspaceNewConversation: () => ({ generation: { id: 1 } }),
      ...(options.agents ?? {}),
    } as never,
    sessionReader,
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
    interaction: {
      questions: {
        onRequest: () => true,
        subscribe: () => undefined,
        snapshot: () => undefined,
        claimTimedWait: async () => undefined,
        answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
      },
    catalog: {
      models: { readDirectory: async () => ({ default: undefined, providers: [], groups: [], errors: [] }), setSessionModel: async () => ({ kind: 'unavailable', reason: 'test' }), readSessionDefault: () => undefined, readLastUsed: () => undefined },
      presets: { list: async () => ({ default: undefined, presets: [] }), resolve: async () => ({}), selectBlank: async () => ({ kind: 'unavailable', reason: 'test' }) },
      skills: { standing: async () => ({ catalog: { skills: [], complete: true } }), session: async () => ({ catalog: { skills: [], complete: true } }) },
    } as unknown as Catalog,
    config: { configReadiness: () => 'ready' } as unknown as ConfigPort,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: options.hostFile ?? ({ discover: async () => ({ kind: 'unavailable', reason: 'test' }), canonicalizeMentions: async (_scope: unknown, text: string) => text } as unknown as HostFilePort),
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    requestExit: () => {},
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareTransportMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: options.signal ?? new AbortController().signal,
    switchSession: async () => undefined,
    switchSessionOutcome: async (id: string, scope?: SessionScope): Promise<SessionSwitchOutcome> => {
      switchCalls.push({ id, scope })
      return new Promise<SessionSwitchOutcome>((resolve) => { pendingSwitch = resolve })
    },
    transitionTo: options.transitionTo ?? (async <T>(steps: { create: () => Promise<T> }) => ({ ok: true, next: await steps.create() })),
    transitionToActualId: (options.transitionToActualId ?? options.transitionTo ?? (async <T>(steps: { create: () => Promise<T> }) => ({ ok: true, next: await steps.create() }))) as TuiCommandRunner['transitionToActualId'],
    ...(options.activateFirstSession === undefined ? {} : { activateFirstSession: options.activateFirstSession }),
    ...(options.supersedeFirstActivation === undefined ? {} : { supersedeFirstActivation: options.supersedeFirstActivation }),
    currentPreset: () => undefined,
    effectivePresetId: undefined,
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    applyFooterSettings: () => {},
    displayPreset: () => 'full' as const, setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
    setNotificationMode: () => {},
    currentNotificationMode: () => 'unfocused',
    currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {},
    setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {},
    createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    extensions: undefined,
    exit: () => {},
  }
  const installed = registerTuiCommands(runner)
  const def = runner.clientCommands?.get('sessions')
  assert.ok(def?.handler !== undefined, 'the sessions command must register')
  type CommandOutcome = { kind: 'success' } | { kind: 'error'; text: string }
  const invokeDefinition = (target: { handler?: unknown }, rawInput: string): Promise<CommandOutcome> =>
    (target.handler as (inv: { commandId: ReturnType<typeof CommandId>; agent: never; rawInput: string; signal: AbortSignal }) => Promise<CommandOutcome>)({
      commandId: CommandId('cmd-workspace-test'),
      agent: undefined as never,
      rawInput,
      signal: new AbortController().signal,
    })
  const invoke = (rawInput: string): Promise<CommandOutcome> => invokeDefinition(def!, rawInput)
  const openSessionBrowser = (scope?: 'current' | 'all' | { readonly scope?: 'current' | 'all'; readonly addDirectory?: boolean; readonly initialDirectoryEntry?: boolean }): Promise<CommandOutcome> => {
    const opened = installed.openSessionBrowser
    assert.ok(opened !== undefined, 'the registered /sessions UI body must exist')
    const result = opened(scope)
    // The CommandSurface's own observer: a command error is ONE notice and
    // never an unhandled rejection (the production entry does exactly this).
    void result.then((outcome) => {
      if (outcome.kind === 'error' && outcome.text !== '') app.notify(outcome.text, 'error')
    }, (error: unknown) => { app.notify(`session browser UI entry failed: ${String(error)}`, 'error') })
    return result
  }
  const installControl = (control?: EditorWorkspaceEntryControl): void => {
    app.setEditorWorkspaceEntry(control === undefined ? undefined : {
      available: control.available,
      captureIsCurrent: () => {
        const token = runner.captureSessionScope()
        return () => runner.isSessionScopeCurrent(token)
      },
      openAll: control.openAll,
    })
  }
  // The production bootstrap installs this control after the `/sessions`
  // registration settled, on every PiTUI mount (Direct and Split).
  if (options.installControl !== false) {
    installControl({
      available: options.browserAvailable ?? (() => true),
      captureIsCurrent: () => () => true,
      openAll: () => { void openSessionBrowser('all') },
    })
  }
  return {
    vt,
    app,
    runner,
    facts,
    switchCalls,
    get pickerCalls() { return picker.calls },
    get listCalls() { return listCalls.value },
    markdownReads,
    notices,
    notifyEligibility: () => { for (const listener of [...eligibilityListeners]) listener() },
    pushRoster,
    settleSwitch: (outcome) => { assert.ok(pendingSwitch !== undefined, 'no accepted resume is pending'); pendingSwitch(outcome) },
    runSessions: invoke,
    runCommand: (name, rawInput = '') => {
      const command = runner.clientCommands?.get(name)
      assert.ok(command?.handler !== undefined, `the ${name} command must register`)
      return invokeDefinition(command!, rawInput)
    },
    openSessionBrowser,
    installControl,
    pressLeft: () => { vt.sendInput('\x1b[D') },
    close: () => app.dispose(),
    view: () => vt.getViewport().map(stripTerminalSequences).join('\n'),
    setAgent: (id) => { state.agent = id === undefined ? undefined : { session: { id } } as unknown as Agent },
  }
}

const baseline = (...items: readonly SessionWorkspaceFact[]): WorkspaceFactsFrame => ({ type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], items })

test('the real /sessions command, TuiApp lease, same backend Markdown Port and Reader sink stay connected', async () => {
  const h = harness({
    currentSessionId: CURRENT,
    readMarkdown: async (sessionId) => ({
      kind: 'ready',
      markdown: `# Read ${sessionId}\n\nFirst paragraph.\n\n\`\`\`bash\nls\n\`\`\``,
    }),
  })
  await h.runSessions('')
  await waitUntil(() => h.view().includes('Current session'), 'the official roster paints')
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  const listCallsBefore = h.listCalls
  h.vt.sendInput(' ')
  await waitUntil(() => h.view().includes('First paragraph.'), 'the official Markdown body paints through the real Reader')
  const reader = h.view()
  assert.ok(reader.includes('Transcript · other-se'), `the Reader is inside the SAME Sessions lease:\n${reader}`)
  assert.ok(reader.includes(`Read ${OTHER}`), 'the exact backend Port result is painted')
  assert.ok(reader.includes('ls'), 'the Markdown code body survives the complete command→lease→panel path')
  assert.deepEqual(h.markdownReads.map(read => read.sessionId), [OTHER],
    'the command runner forwards the exact selected full Session id to the ONE backend Port')
  assert.equal(h.listCalls, listCallsBefore, 'the Reader never becomes a second roster reader')
  const composedSignal = h.markdownReads[0]!.signal
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.deepEqual(h.switchCalls, [], 'Reader Enter never reaches the Resume sink')
  assert.ok(h.view().includes('First paragraph.'), 'Reader Enter leaves the same document open')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('First paragraph.'), 'Esc returns to the Browse list')
  assert.equal(composedSignal?.aborted, true, 'the command bridge composes the Reader/lease/runner cancellation signal')
  h.close()
})

test('/sessions opens the ONE fullscreen lease and lists sibling official Workspace folders', async () => {
  let resolveList!: (rows: SessionSummary[]) => void
  const h = harness({
    currentSessionId: CURRENT,
    list: () => new Promise<readonly SessionSummary[]>(resolve => { resolveList = resolve }),
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  const opened = h.view()
  assert.ok(opened.includes('Sessions'), `the fullscreen workspace is the physical owner:\n${opened}`)
  assert.ok(opened.includes('Loading sessions…'), 'the input-first loading frame paints before the Host list settles')
  assert.equal(h.pickerCalls, 0, 'the retired PiTUI picker must never open')
  assert.equal(h.facts.followCalls, 1, 'exactly ONE per-open Workspace follow starts after the lease')

  // Two Workspaces share the same cwd text; only official sessionIds prove membership.
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
    { workspaceId: 'ws-b', path: '/ws', title: 'project-b', sessionIds: [OTHER, THIRD] },
  ))
  resolveList([row(CURRENT, 3_000), row(OTHER, 2_000), row(THIRD, 1_000)])
  await waitUntil(() => h.view().includes('project-b · 2'), 'the official baseline resolves the tree')
  const scoped = h.view()
  assert.ok(/^[ >]*[▾▸] project-a · 1 · Current/m.test(scoped), `Current is the captured Session's official Folder:\n${scoped}`)
  assert.ok(scoped.includes('Current session'), 'the current Workspace member paints')
  assert.ok(scoped.includes('project-b · 2'), `a sibling Workspace Folder remains available:\n${scoped}`)
  assert.ok(!scoped.includes('Other session') && !scoped.includes('Third session'), 'non-current ordinary history remains behind its Show more watermark')

  // All restores every listed row; the App current Session and the switch route
  // are untouched by a UI scope change.
  h.vt.sendInput('w')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search: w'), 'w is ordinary global query text, not a Workspace selector')
  assert.deepEqual(h.switchCalls, [], 'typing a query never changes Workspace or Session')
})

test('global search remains a flat union and Host-only hits still paint', async () => {
  const h = harness({
    currentSessionId: CURRENT,
    searchStream: async function* () {
      yield { type: 'matches', items: [{ sessionId: OTHER, snippet: 'host excerpt without the literal term' }] }
      yield { type: 'done', available: true, hasMore: false, complete: true }
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
    { workspaceId: 'ws-b', path: '/other', title: 'project-b', sessionIds: [OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('needle')
  await waitUntil(() => h.view().includes('host excerpt without'), 'the global Host hit paints its bounded excerpt')
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'))
  assert.ok(view.includes('Other session'), 'a Host-only result from another Workspace paints')
  assert.ok(!view.includes('· needle'), 'the query is never appended to the Host result')
})

test('an interactive resume is successful only on the runtime committed outcome and closes the workspace once', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT, OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 2'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.view().includes('Opening session…'), 'the accepted intent is pending, never a success')
  assert.equal(h.switchCalls.length, 1)
  assert.equal(h.switchCalls[0]!.id, OTHER)
  assert.equal(h.switchCalls[0]!.scope?.sessionId, CURRENT, 'the switch carries the captured pre-open SessionScope')

  // The runtime commits: the captured subject is retired BEFORE the settle, so
  // no stale screen may remain and no automatic retry may follow.
  h.setAgent(OTHER)
  h.settleSwitch({ kind: 'committed', sessionId: OTHER })
  await waitUntil(() => !h.view().includes('Opening session…'), 'the committed switch settles')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'the workspace closes exactly once on the real committed outcome')
  assert.equal(h.switchCalls.length, 1, 'a committed switch is never retried')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'closing the Browser never disposes the Client-root archive observation')
})
test('the current Session Return closes the real lease once with zero switch and an untouched draft', async () => {
  const h = harness({ currentSessionId: CURRENT })
  h.app.setDraft('draft stays byte-identical')
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  assert.ok(/^> {3}/m.test(h.view()) && h.view().includes('[current]'), `the current Session is the initial cursor:\n${h.view()}`)
  assert.ok(h.view().includes('Return [Enter]'), `the real screen advertises the Return verb:\n${h.view()}`)

  h.vt.sendInput('\r')
  await waitUntil(() => !h.view().includes('Sessions'), 'Return retires the fullscreen lease')
  await h.vt.waitForRender()
  assert.equal(h.app.isFullscreen(), false, 'the ONE fullscreen lease is gone')
  assert.deepEqual(h.switchCalls, [], 'Return never starts a Session switch')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'the Client-root archive observation outlives the closed Browser')
  assert.equal(h.app.getDraft(), 'draft stays byte-identical', 'the draft is byte-identical after Return')
  assert.equal(h.runner.currentSessionId, CURRENT, 'the current Agent/Session identity is unchanged')
  assert.equal(h.listCalls, 1, 'Return performs no second roster read')

  // A late frame from the closed open can never repaint or reopen a Browser.
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
  ))
  h.facts.handles[0]!.finish()
  await new Promise<void>(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'the retired open cannot paint a late frame')

  // Reopening borrows the SAME Client-root observation: the open adds no second
  // follow. The ended stream is still a lost proof, so a NEW Connection
  // generation reopens the ONE logical handle and its baseline repaints.
  await h.runSessions('')
  await h.vt.waitForRender()
  assert.equal(h.facts.followCalls, 1, 'the reopen borrows the ONE Client-root observation')
  assert.ok(h.view().includes('Workspace membership unavailable'),
    `the ended stream is a truthful unavailable fact:\n${h.view()}`)
  h.facts.notifyGeneration()
  await waitUntil(() => h.facts.handles.length === 2, 'the new generation opens ONE new logical handle')
  h.facts.handles[1]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the fresh baseline paints in the SAME observation')
  assert.equal(h.facts.handles[1]!.disposed, 0, 'the newer follow stays live')
  assert.equal(h.facts.handles[0]!.disposed, 1, 'the ended follow is still released exactly once')
  h.vt.sendInput('\r')
  await waitUntil(() => !h.view().includes('Sessions'), 'the newer Browser has its own Return')
  assert.equal(h.facts.handles[1]!.disposed, 0, 'Return never disposes the Client-root observation')
  assert.deepEqual(h.switchCalls, [], 'neither Return starts a Session switch')
})

test('a failed interactive resume keeps the workspace and never reports success or retries', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT, OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 2'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.view().includes('Opening session…'), 'the intent is pending')
  h.settleSwitch({ kind: 'failed', message: 'switch refused by the Host' })
  await waitUntil(() => h.view().includes('switch refused by the Host'), 'the sanitized refusal is visible on the panel')
  const after = h.view()
  assert.ok(after.includes('Sessions'), 'a failed switch keeps the SAME workspace')
  assert.ok(!after.includes('Opening session…'), 'the pending state is cleared')
  // A failed/intermediate outcome must not schedule a retry: one event-loop
  // turn is enough for any synchronous or microtask continuation to dispatch.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.switchCalls.length, 1, 'a failed switch is never retried automatically')
})

test('an indeterminate interactive resume is visible, stays open and never retries', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT, OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 2'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.view().includes('Opening session…'), 'the intent is pending')
  h.settleSwitch({ kind: 'indeterminate', message: 'outcome unknown — do not retry automatically' })
  await waitUntil(() => h.view().includes('do not retry automatically'), 'the indeterminate result is visible')
  assert.ok(h.view().includes('Sessions'), 'the workspace stays as the authoritative current reading')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.switchCalls.length, 1, 'an indeterminate switch is never retried automatically')
})

test('the Folder New row hands the official workspaceId to the real command transaction and retires after commit', async () => {
  const resolutions: unknown[] = []
  const creates: Array<{ sessionId: string; workspaceId: string }> = []
  let resolveCreate!: (agent: unknown) => void
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async (intent: unknown) => {
        resolutions.push(intent)
        return { workspaceId: 'ws-a', path: '/ws' }
      }) as never,
      create: (async (input: { sessionId: string; workspaceId: string }) => {
        creates.push({ sessionId: input.sessionId, workspaceId: input.workspaceId })
        return await new Promise<unknown>((resolve) => { resolveCreate = resolve })
      }) as never,
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  // Root Add -> the current Folder -> its first-child New row.
  h.vt.sendInput('\x1b[H')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => creates.length === 1, 'the Folder New reaches the real create transaction')
  assert.deepEqual(resolutions, [{ kind: 'workspace-id', workspaceId: 'ws-a' }],
    'the panel handed the OFFICIAL Workspace id, never a cwd')
  assert.equal(creates[0]!.workspaceId, 'ws-a', 'the Host receives the official Workspace identity')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Starting session…'), 'the pending state is painted until the real commit')
  resolveCreate({ session: { id: creates[0]!.sessionId } })
  await waitUntil(() => !h.view().includes('Sessions'), 'the committed switch retires the Browser')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'closing the Browser never disposes the Client-root archive observation')
  assert.equal(creates.length, 1, 'a committed Folder New is never retried')
})

test('Remote Folder New uses the captured workspace-new branch and an actual-id target', async () => {
  const capture = { generation: { id: 7 } }
  const resolutions: Array<{ intent: unknown; capture: unknown }> = []
  const creates: Array<{ sessionId?: string; workspaceId: string; capture: unknown }> = []
  let target: { id?: string } | undefined
  const h = harness({
    backendKind: 'remote',
    currentSessionId: CURRENT,
    agents: {
      captureWorkspaceNewConversation: () => capture,
      resolveWorkspace: (async (intent: unknown, _signal: unknown, received: unknown) => {
        resolutions.push({ intent, capture: received })
        return { workspaceId: 'ws-a', path: '/ws' }
      }) as never,
      create: (async (input: { sessionId?: string; workspaceId: string; capture: unknown }) => {
        creates.push(input)
        return { session: { id: 'session-actual' } }
      }) as never,
    },
    transitionToActualId: (async (steps: { target: { id?: string }; create: () => Promise<unknown> }) => {
      target = steps.target
      return { ok: true, next: await steps.create() }
    }) as never,
    transitionTo: (async (steps: { target: { id?: string }; create: () => Promise<unknown> }) => {
      target = steps.target
      return { ok: true, next: await steps.create() }
    }) as never,
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[H')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  try {
    await waitUntil(() => creates.length === 1, 'Remote Folder New reaches the workspace-new create')
  } catch (error) {
    throw new Error(`${String(error)} notices=${JSON.stringify(h.notices)} view=${h.view()}`, { cause: error })
  }
  assert.deepEqual(resolutions, [{ intent: { kind: 'workspace-id', workspaceId: 'ws-a' }, capture }])
  assert.equal(creates.length, 1)
  assert.equal(creates[0]!.workspaceId, 'ws-a')
  assert.equal(creates[0]!.capture, capture)
  assert.equal(creates[0]!.sessionId, undefined)
  assert.deepEqual(target, { header: { cwd: '/ws' } }, 'no candidate-owned opening id is published')
})

test('Remote New fails closed without latching single-flight and retries after capture recovery', async () => {
  let resolutions = 0
  let creates = 0
  let capture: { generation: { id: number } } | undefined
  const h = harness({
    backendKind: 'remote',
    currentSessionId: CURRENT,
    agents: {
      captureWorkspaceNewConversation: () => capture,
      resolveWorkspace: (async () => { resolutions += 1; return { workspaceId: 'ws-a', path: '/ws' } }) as never,
      create: (async () => { creates += 1; return { session: { id: 'session-after-reconnect' } } }) as never,
    },
    transitionToActualId: (async (steps: { create: () => Promise<unknown> }) => ({ ok: true, next: await steps.create() })) as never,
  })
  try {
    const result = await h.runCommand('new')
    assert.equal(result.kind, 'error')
    if (result.kind !== 'error') throw new Error('unreachable')
    assert.match(result.text ?? '', /remote connection is not connected/u)
    assert.equal(resolutions, 0)
    assert.equal(creates, 0)

    capture = { generation: { id: 2 } }
    const retry = await h.runCommand('new')
    assert.deepEqual(retry, { kind: 'success', text: 'Session ready' })
    assert.equal(resolutions, 1)
    assert.equal(creates, 1)
  } finally {
    h.close()
  }
})

test('the real /sessions PiTUI assembly forwards folder probes and updates through ReadOwner and the lease', async () => {
  const h = harness({ currentSessionId: CURRENT })
  const observation = h.runner.workspaceArchive
  assert.ok(observation, 'the harness Client-root observation is the real one')
  const checks: Array<{ readonly resources: readonly import('../../src/runtime/session-workspace-facts-port.ts').WorkspaceEnvironmentResource[]; readonly signal: AbortSignal | undefined }> = []
  const updates: Array<{ readonly environmentId: string; readonly paths: readonly string[] }> = []
  const mutation: import('../../src/runtime/session-archive-mutation-port.ts').SessionArchiveMutationPort = {
    archiveCurrentSupported: true,
    archive: async () => ({ kind: 'archived', stopRequested: false }),
    unarchive: async () => ({ kind: 'unarchived' }),
    pin: async () => ({ kind: 'pinned' }),
    unpin: async () => ({ kind: 'unpinned' }),
    renameWorkspace: async (workspaceId, title) => ({ kind: 'renamed', workspaceId, title }),
    removeWorkspace: async workspaceId => ({ kind: 'removed', workspaceId }),
    moveWorkspace: async () => ({ kind: 'moved', workspaceIds: [] }),
    archiveAllWorkspaceSessions: async workspaceId => ({
      kind: 'archived-all', workspaceId, archivedSessionIds: [], newlyArchivedSessionIds: [],
    }),
    updateWorkspaceEnvironment: async (environmentId, resources) => {
      updates.push({ environmentId, paths: resources.map(resource => resource.path) })
      return { kind: 'environment-updated', environment: { environmentId, resources } }
    },
    checkWorkspaceEnvironmentResources: async (resources, signal) => {
      checks.push({ resources, signal })
      return await new Promise(resolve => {
        const cancel = (): void => resolve({ kind: 'unavailable', message: 'Workspace folder check cancelled' })
        if (signal?.aborted === true) {
          cancel()
          return
        }
        signal?.addEventListener('abort', cancel, { once: true })
      })
    },
  }
  const { SessionArchiveActionOwner } = await import('../../src/app/command/session-archive-action.ts')
  const actionOwner = new SessionArchiveActionOwner({
    mutation,
    observation,
    hasUnresolvedContent: () => false,
    currentSessionId: () => CURRENT,
    beginClientWrite: () => () => {},
    diag: h.runner.diag,
  })
  ;(h.runner as unknown as { sessionArchiveAction?: typeof actionOwner }).sessionArchiveAction = actionOwner
  let captured: Parameters<TuiApp['openSessionWorkspace']>[0] | undefined
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    captured = options
    return originalOpen.call(this, options)
  }
  try {
    await h.runSessions('')
    await h.vt.waitForRender()
    const envFact = {
      environmentId: 'env-assembly',
      resources: [
        { kind: 'dir' as const, path: '/ws/env' },
        { kind: 'dir' as const, path: '/ws/extra' },
      ],
    }
    h.facts.handles[0]!.push({
      type: 'baseline',
      items: [{
        workspaceId: 'ws-assembly',
        path: '/ws/env',
        title: 'Env Workspace',
        sessionIds: [CURRENT],
        defaultEnvironmentId: 'env-assembly',
      }],
      environments: [envFact],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })
    await waitUntil(() => h.view().includes('Env Workspace · 1'), 'the environment baseline paints the Folder')
    let folderSelected = false
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (/^> .*Env Workspace/m.test(h.view())) {
        folderSelected = true
        break
      }
      h.vt.sendInput('\t')
      await h.vt.waitForRender()
    }
    assert.ok(folderSelected, `the Folder is selected:\n${h.view()}`)
    h.vt.sendInput('\x1bOR')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('Workspace Actions'), 'Folder Actions opened from the real lease')
    h.vt.sendInput('e')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('Edit folders · Env Workspace'), 'the folders editor opened')
    await waitUntil(() => checks.length === 1, 'the panel-driven probe reached the mutation port')
    assert.ok(captured?.onUpdateWorkspaceEnvironment !== undefined,
      'the PiTUI presentation forwarded the ReadOwner-wrapped update option')
    assert.ok(captured.onCheckWorkspaceEnvironmentResources !== undefined,
      'the PiTUI presentation forwarded the ReadOwner-wrapped check option')
    assert.ok(checks[0]?.signal !== undefined, 'the probe carries the ReadOwner-composed signal')
    assert.equal(checks[0]?.signal?.aborted, false)

    const external = new AbortController()
    const viaCaptured = captured.onCheckWorkspaceEnvironmentResources!(
      [{ kind: 'dir', path: '/ws/env' }],
      external.signal,
    )
    await waitUntil(() => checks.length === 2, 'the captured option reaches the action owner')
    assert.notEqual(checks[1]?.signal, external.signal,
      'ReadOwner composes AbortSignal.any instead of forwarding a raw caller signal')
    assert.equal(checks[1]?.signal?.aborted, false)
    external.abort()
    await waitUntil(() => checks[1]?.signal?.aborted === true, 'the caller abort reaches the composed signal')
    assert.equal((await viaCaptured).kind, 'unavailable')

    for (let step = 0; step < 5; step += 1) {
      const view = h.view()
      if (!view.includes('Edit folders ·') && !view.includes('Workspace Actions') && !view.includes('Sessions ·')) break
      h.vt.sendInput('\x1b')
      await h.vt.waitForRender()
    }
    await waitUntil(() => {
      const view = h.view()
      return !view.includes('Edit folders ·') && !view.includes('Workspace Actions') && !view.includes('Sessions ·')
    }, 'the leased Session Workspace closes')
    assert.equal(checks[0]?.signal?.aborted, true,
      'closing the panel aborts its in-flight probe through the ReadOwner signal')
    const afterClose = await captured.onUpdateWorkspaceEnvironment!(
      { workspaceId: 'ws-assembly', viewRevision: 1 },
      'env-assembly',
      [{ kind: 'dir', path: '/ws/extra' }],
    )
    assert.equal(afterClose.kind, 'stale', 'the closed ReadOwner panel refuses an environment update')
    assert.deepEqual(updates, [], 'no lease-fenced update reaches the mutation port after close')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
    h.close()
  }
})

test('sessionless Remote New commits the first actual owner without dropping staged drafts', async () => {
  const capture = { generation: { id: 1 } }
  let cleared = 0
  const h = harness({
    backendKind: 'remote',
    workspaceNextIntent: createWorkspaceNextIntentOwner('/ws', 'manual'),
    agents: {
      captureWorkspaceNewConversation: () => capture,
      resolveWorkspace: (async () => ({ workspaceId: 'ws-a', path: '/ws' })) as never,
      create: (async () => ({ session: { id: 'session-first' } })) as never,
    },
    transitionToActualId: (async (steps: { create: () => Promise<unknown> }) => ({ ok: true, next: await steps.create() })) as never,
  })
  h.runner.imageStore.clearUnpinned = () => { cleared += 1 }
  try {
    const result = await h.runCommand('new')
    assert.equal(result.kind, 'success')
    assert.equal(cleared, 0)
  } finally {
    h.close()
  }
})

test('a committed but non-ready actual New reports Session committed', async () => {
  const capture = { generation: { id: 1 } }
  const h = harness({
    backendKind: 'remote',
    workspaceNextIntent: createWorkspaceNextIntentOwner('/ws', 'manual'),
    agents: {
      captureWorkspaceNewConversation: () => capture,
      resolveWorkspace: (async () => ({ workspaceId: 'ws-a', path: '/ws' })) as never,
      create: (async () => ({ session: { id: 'session-not-ready' } })) as never,
    },
    transitionToActualId: (async (steps: { create: () => Promise<unknown> }) => ({
      ok: true,
      next: await steps.create(),
      degraded: true,
    })) as never,
  })
  try {
    const result = await h.runCommand('new')
    assert.deepEqual(result, { kind: 'success', text: 'Session committed' })
  } finally {
    h.close()
  }
})

test('a thrown superseded actual commit is UI-silent and consumes no staged refs', async () => {
  const capture = { generation: { id: 1 } }
  let cleared = 0
  const h = harness({
    backendKind: 'remote',
    workspaceNextIntent: createWorkspaceNextIntentOwner('/ws', 'manual'),
    agents: {
      captureWorkspaceNewConversation: () => capture,
      resolveWorkspace: (async () => ({ workspaceId: 'ws-a', path: '/ws' })) as never,
    },
    transitionToActualId: (async () => {
      throw new LifecycleError('superseded', 'superseded', 'the surface moved', 'session-published')
    }) as never,
  })
  h.runner.imageStore.clearUnpinned = () => { cleared += 1 }
  try {
    const result = await h.runCommand('new')
    assert.deepEqual(result, { kind: 'success' })
    assert.equal(cleared, 0)
  } finally {
    h.close()
  }
})

test('a command-refused Folder New keeps the Browser and releases the pending lock for a retry', async () => {
  let attempts = 0
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => {
        attempts += 1
        throw new Error('workspace refused by the Host')
      }) as never,
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] }))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[H')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.notices.some(notice => notice.text.includes('workspace refused by the Host')),
    'the real command refusal is the ONE visible error')
  const after = h.view()
  assert.ok(after.includes('Sessions'), 'a refused create keeps the Browser open')
  assert.ok(!after.includes('Starting session…'), 'the refusal settles the pending operation')
  assert.ok(after.split('\n').at(-1)!.includes('Enter New session'), 'the failed New is immediately retryable')
  h.vt.sendInput('\r')
  await waitUntil(() => attempts === 2, 'a deliberate retry reaches the command transaction once')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'a refused create never retires the Workspace follow')
})

test('a silent superseded Folder New is not mistaken for a commit', async () => {
  const { LifecycleError } = await import('../../src/runtime/session-lifecycle-port.ts')
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => ({ workspaceId: 'ws-a', path: '/ws' })) as never,
    },
    transitionTo: (async () => ({
      ok: false,
      error: new LifecycleError('superseded', 'superseded', 'the local surface was superseded'),
    })) as never,
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] }))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[H')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => !h.view().includes('Starting session…'), 'the superseded operation is released')
  const after = h.view()
  assert.ok(after.includes('Sessions'), 'a silent superseded result never closes the Browser')
  assert.ok(!after.includes('Starting session…'), 'the superseded operation is released, not left pending')
  assert.equal(h.notices.some(notice => notice.text.includes('superseded')), false,
    'a silent supersession produces no success or fabricated failure notice')
})

test('a cancelled Folder New releases the live pending operation without a guessed outcome', async () => {
  let rejectCreate: ((error: unknown) => void) | undefined
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => ({ workspaceId: 'ws-a', path: '/ws' })) as never,
      create: (async () => await new Promise((_, reject) => { rejectCreate = reject })) as never,
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] }))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[H')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.view().includes('Starting session…'), 'the create is pending')
  rejectCreate!(cancellationError('cancelled by the owner'))
  await waitUntil(() => !h.view().includes('Starting session…'), 'cancellation releases the pending lock')
  assert.ok(h.view().includes('Sessions'), 'the cancelled create never closes the Browser')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'the follow stays alive for the next deliberate operation')
})

test('a cancelled Folder New during Workspace resolution is a cancellation, not a failure', async () => {
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => { throw cancellationError('cancelled during resolution') }) as never,
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] }))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
  h.vt.sendInput('\x1b[H')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => !h.view().includes('Starting session…'), 'the cancelled resolution releases the pending lock')
  assert.ok(h.view().includes('Sessions'), 'a cancelled resolution keeps the Browser open')
  assert.equal(h.notices.some(notice => notice.kind === 'error'), false,
    'a cancelled resolution is never a user-visible failure')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'the follow stays alive after the cancellation')
})

test('a blocking Question pre-empts the workspace, and a refused lease leaves no hidden reader', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Sessions'))

  const questions = h.app.askQuestions([{ id: 'q1', question: 'proceed?', options: [{ label: 'yes' }] }])
  await h.vt.waitForRender()
  assert.ok(h.view().includes('proceed?'), 'the blocking owner mounts on the restored surface')
  assert.ok(!h.view().includes('Sessions'), 'the workspace is closed BEFORE the question claims the seat')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'a refused lease never disposes the Client-root archive observation')

  const refused = await h.runSessions('')
  assert.equal(refused.kind, 'error', 'a new lease while a blocking owner owns the seat is refused')
  assert.match(refused.kind === 'error' ? refused.text : '', /session workspace unavailable/u)
  assert.equal(h.facts.followCalls, 1, 'a refused lease never starts a Workspace follow')
  assert.equal(h.pickerCalls, 0, 'a refused lease never falls back to the retired picker')

  h.vt.sendInput('\x1b')
  await questions.catch(() => {})
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'the refused workspace never resurrects')
})

test('a normally ended official Workspace stream drops the membership annotation', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'a', sessionIds: [CURRENT] },
    { workspaceId: 'ws-b', path: '/other', title: 'b', sessionIds: [OTHER] },
  ))
  await waitUntil(() => h.view().includes('a · 1'), 'the official baseline is proved')
  // The official Remote handle may end iterating after a valid baseline without
  // throwing; the proof is still gone.
  h.facts.handles[0]!.finish()
  await waitUntil(() => h.view().includes('Workspace membership unavailable'), 'the ended stream is visible')
  const after = h.view()
  assert.ok(after.includes('Workspace membership unavailable'), 'an ended stream paints the ONE unavailable membership fact')
  assert.ok(!after.includes('project'), 'the ended stream paints no folder claim')
  assert.ok(after.includes('Other session'), 'All restores every listed row')
})

test('missing Current membership does not filter the Workspace-first browser and stream end replaces its annotation', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-b', path: '/other', title: 'b', sessionIds: [OTHER] }))
  await waitUntil(() => h.view().includes('Current workspace unavailable — showing all workspaces'), 'unproven Current membership is stated once')
  assert.ok(h.view().includes('b · 1'), `the official other Workspace Folder stays in the same browser:\n${h.view()}`)
  h.facts.handles[0]!.finish()
  await waitUntil(() => h.view().includes('Workspace membership unavailable'), 'the ended stream is visible')
  const after = h.view()
  assert.ok(after.includes('Workspace membership unavailable'))
  assert.equal(after.split('\n').filter(line => line.includes('Current workspace unavailable')).length, 0)
  assert.equal(after.split('\n').filter(line => line.includes('Workspace membership unavailable')).length, 1)
})

test('a terminal Workspace failure opens exactly ONE new handle on a NEW Connection generation and its fresh baseline paints', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  assert.equal(h.facts.handles.length, 1, 'one open = one logical follow')
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-old', path: '/ws', title: 'old-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('old-project'), 'the first baseline paints')
  // A real terminal failure ends the handle: the panel states the truthful
  // unavailable fact and does NOT retry the same generation.
  h.facts.handles[0]!.fail(new Error('the Host denied the Workspace follow'))
  await waitUntil(() => h.view().includes('Workspace membership unavailable'),
    'the terminal failure is visible')
  assert.ok(h.view().includes('Current session'), 'the retained flat roster is still usable')
  assert.ok(!h.view().includes('old-project'), 'membership authority is withdrawn')
  assert.equal(h.facts.handles[0]!.disposed, 1, 'the ended handle is disposed exactly once')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.facts.handles.length, 1, 'no same-generation retry opens a second handle')
  // A NEW official Connection generation allows exactly ONE new logical handle.
  h.facts.notifyGeneration()
  await waitUntil(() => h.facts.handles.length === 2, 'a new generation opens ONE new handle')
  h.facts.handles[1]!.push(baseline(
    { workspaceId: 'ws-new', path: '/ws', title: 'new-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('new-project'), 'the fresh baseline restores membership in the SAME panel')
  h.facts.notifyGeneration()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.facts.handles.length, 2, 'a generation change without a new terminal failure opens nothing')
})
test('a terminal failure on the generation this handle already proved never reopens until a NEW generation arrives', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  assert.equal(h.facts.handles.length, 1, 'one open = one logical follow')
  // The handle is opened on A and proves A's baseline.
  h.facts.handles[0]!.attempted = h.facts.generation()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'a-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('a-project'), 'the first baseline paints')
  // A real replacement B arrives INSIDE this same handle, which then proves B.
  const second = h.facts.rollGeneration()
  // The official supervisor's NEW physical attempt on B: the attempt identity
  // is captured by the open, never by the test's baseline push.
  h.facts.handles[0]!.attempted = second
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-b', path: '/ws', title: 'b-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('b-project'), 'the replacement baseline is proved on the same handle')
  // The handle now fails on B. Retrying B is NOT legal: the generation this
  // handle already proved cannot be its own recovery trigger.
  h.facts.handles[0]!.fail(new Error('the Host failed the follow after proving B'))
  await waitUntil(() => h.view().includes('Workspace membership unavailable'), 'the failure is visible')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.facts.handles.length, 1, 'the already-proved generation is never reopened')
  // A genuinely NEW generation opens exactly ONE new handle.
  h.facts.rollGeneration()
  await waitUntil(() => h.facts.handles.length === 2, 'a new generation opens ONE handle')
  h.facts.handles[1]!.push(baseline(
    { workspaceId: 'ws-c', path: '/ws', title: 'c-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('c-project'), 'the new generation restores membership')
})


test('a generation change that landed BEFORE a terminal Workspace failure is still the ONE legal rebind trigger', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-old', path: '/ws', title: 'old-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('old-project'), 'the first baseline paints')
  // A change while the handle is healthy opens nothing.
  h.facts.notifyGeneration()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.facts.handles.length, 1, 'a healthy handle survives a generation change without a rebind')
  // The handle then fails terminally on that NEW generation: the change that
  // already landed is the legal trigger, so ONE new handle opens without
  // waiting for a further change.
  h.facts.handles[0]!.fail(new Error('the Host denied the Workspace follow'))
  await waitUntil(() => h.facts.handles.length === 2,
    'the already-landed generation change rebinds the failed handle once')
  h.facts.handles[1]!.push(baseline(
    { workspaceId: 'ws-after', path: '/ws', title: 'after-project', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('after-project'), 'the rebound handle baseline paints')
  assert.equal(h.facts.handles.length, 2, 'exactly ONE rebind, never a same-generation retry loop')
})

test('an active close owns the stream end and paints no stale scope failure', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'a', sessionIds: [CURRENT] }))
  await waitUntil(() => h.view().includes('a · 1'), 'the official baseline is proved')
  h.vt.sendInput('\x1b') // the user closes the workspace
  await h.vt.waitForRender()
  assert.equal(h.facts.handles[0]!.disposed, 0, 'an active Browser close leaves the Client-root observation live')
  h.facts.handles[0]!.finish() // a late normal end after the close
  await h.vt.waitForRender()
  assert.equal(
    h.notices.some(notice => notice.text.includes('Workspace information unavailable')),
    false,
    'an active close never paints a stale scope failure',
  )
})

test('surface stop releases the Browser and Activity but not the Client-root follow', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Sessions'))
  const activity = h.facts.observations[0]!
  h.app.stop()
  await waitUntil(() => activity.disposeCount() === 1, 'surface teardown releases the per-open Activity observation')
  assert.equal(h.app.isFullscreen(), false)
  assert.equal(h.facts.handles[0]!.disposed, 0, 'surface teardown unsubscribes; the Client root owns the observation')
})

function activityFact(sessionId: string, extra: Partial<SessionActivityFact> = {}): SessionActivityFact {
  return {
    sessionId,
    running: undefined,
    pendingKinds: undefined,
    continuedQuestionCallIds: undefined,
    attention: 'unknown',
    attentionSourceState: 'unknown',
    ...extra,
  }
}

function questionFact(sessionId: string): SessionActivityFact {
  return activityFact(sessionId, {
    running: false,
    pendingKinds: ['question'],
    continuedQuestionCallIds: [],
    attention: 'question',
    attentionSourceState: 'known',
  })
}

test('the workspace observes Activity incrementally on the read owner roster, never as one whole-roster sample', async () => {
  const h = harness({
    currentSessionId: CURRENT,
    initialFacts: [questionFact(CURRENT)],
    eligibility: () => [{ sessionId: CURRENT, kind: 'question', live: true }],
  })
  await h.runSessions('')
  await waitUntil(() => h.view().includes('Needs attention'), 'the proved need paints')
  assert.equal(h.facts.readActivityCalls.count, 0, 'the Browser never calls the exact whole-roster sample')
  assert.equal(h.facts.observations.length, 1, 'one open = exactly ONE Activity observation')
  assert.deepEqual(
    h.facts.observations[0]!.rosters[0]!.rows.map(entry => entry.id),
    [CURRENT, OTHER, THIRD],
    'the observation is committed the accepted main roster, in order',
  )
  assert.deepEqual(h.switchCalls, [], 'observing never switches, opens or answers a Session')
  // The progressive projection batch repaints titles: a repaint must never
  // re-commit or re-read the roster.
  await waitUntil(() => h.view().includes('Current session'), 'the projection titles land')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.facts.observations[0]!.rosters.length, 1, 'a projection repaint never re-commits the roster')
})

test('an eligibility loss drops the Needs row immediately without a roster read', async () => {
  let eligible: readonly SessionBrowserAnswerEligibility[] = [{ sessionId: CURRENT, kind: 'question', live: true }]
  const h = harness({
    currentSessionId: CURRENT,
    initialFacts: [questionFact(CURRENT)],
    eligibility: () => eligible,
  })
  await h.runSessions('')
  await waitUntil(() => h.view().includes('Needs attention'), 'the proved need paints')
  const listCalls = h.listCalls
  // Another Client wins the official request while the user is actively
  // browsing. A revocation is a FACT: the Needs row leaves in the same frame.
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  eligible = []
  h.notifyEligibility()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Needs attention'),
    `a revoked need never survives a busy cursor:\n${h.view()}`)
  assert.equal(h.listCalls, listCalls, 'an eligibility change never reads the roster')
  // The incremental re-measurement of the affected id confirms the new fact.
  h.facts.observations[0]!.publish([activityFact(CURRENT, { attention: 'none', attentionSourceState: 'known' })])
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Needs attention'), 'the re-measured row confirms no proved need')
})

test('the first shared publication after one source invalidation reads both live snapshots', async () => {
  let live = true
  const eligible: readonly SessionBrowserAnswerEligibility[] = [{ sessionId: CURRENT, kind: 'question', live: true }]
  const snapshots: SessionBrowserReadSnapshot[] = []
  const presentation: SessionBrowserPresentation = {
    open: request => ({
      isDisposed: () => false,
      setSnapshot: snapshot => { snapshots.push(snapshot) },
      close: () => { request.onClose() },
    }),
    notify: () => {},
  }
  const h = harness({
    currentSessionId: CURRENT,
    nativePresentation: presentation,
    initialFacts: [activityFact(CURRENT, {
      running: true,
      pendingKinds: ['question'],
      continuedQuestionCallIds: [],
      attention: 'question',
      attentionSourceState: 'known',
    })],
    eligibility: () => live ? eligible : [],
  })
  await h.runSessions('')
  assert.equal(h.facts.followCalls, 1, 'the native presentation borrows one root follow')
  assert.equal(h.facts.observations.length, 1, 'the native presentation owns one Activity observation')
  assert.equal(h.facts.readActivityCalls.count, 0)
  assert.equal(h.pickerCalls, 0)
  await waitUntil(() => snapshots.at(-1)?.rows[0]?.title === 'Current session'
    && snapshots.at(-1)?.workspace?.answerEligibility?.length === 1
    && snapshots.at(-1)?.workspace?.activity?.[0]?.running === true, 'the positive shared frame lands')
  await new Promise<void>(resolve => setImmediate(resolve))

  // Two independent official sources revoke synchronously. Deliver NEITHER
  // callback; a later Workspace publication is the first shared frame.
  live = false
  h.facts.observations[0]!.replaceFactsSilently([activityFact(CURRENT)])
  const before = snapshots.length
  h.facts.handles[0]!.push({
    type: 'upsert',
    workspace: { workspaceId: 'workspace-current', path: '/ws', title: 'Workspace', sessionIds: [CURRENT] },
  })
  await waitUntil(() => snapshots.length > before, 'the independent Workspace source publishes')
  const first = snapshots[before]!
  assert.deepEqual(first.workspace?.answerEligibility, [], 'the first frame cannot reuse the cached root token')
  assert.equal(first.workspace?.activity?.[0]?.running, undefined, 'the first frame cannot reuse the cached Working fact')
  assert.equal(first.workspace?.activity?.[0]?.attention, 'unknown', 'the first frame cannot reuse the cached Need fact')
})

test('an Inspector-first publication upgrades to a full frame when live Activity or eligibility changed', async () => {
  let live = true
  const eligible: readonly SessionBrowserAnswerEligibility[] = [{ sessionId: CURRENT, kind: 'question', live: true }]
  const snapshots: SessionBrowserReadSnapshot[] = []
  const inspectorOnly: Array<boolean | undefined> = []
  let reportSelection: ((selection: { sessionId: string; origin: 'browse' | 'search' } | undefined) => void) | undefined
  const presentation: SessionBrowserPresentation = {
    open: request => {
      reportSelection = request.onInspectorSelection
      return {
        isDisposed: () => false,
        setSnapshot: (snapshot, options) => { snapshots.push(snapshot); inspectorOnly.push(options?.inspectorOnly) },
        close: () => { request.onClose() },
      }
    },
    notify: () => {},
  }
  const h = harness({
    currentSessionId: CURRENT,
    inspector: true,
    nativePresentation: presentation,
    initialFacts: [activityFact(CURRENT, {
      running: true,
      pendingKinds: ['question'],
      continuedQuestionCallIds: [],
      attention: 'question',
      attentionSourceState: 'known',
    })],
    eligibility: () => live ? eligible : [],
  })
  await h.runSessions('')
  await waitUntil(() => snapshots.at(-1)?.workspace?.activity?.[0]?.running === true, 'the positive frame lands')
  reportSelection?.({ sessionId: CURRENT, origin: 'browse' })
  await waitUntil(() => h.facts.inspectorSources[0]?.reads === 1, 'the real Inspector source read starts')

  live = false
  h.facts.observations[0]!.replaceFactsSilently([activityFact(CURRENT)])
  const before = snapshots.length
  h.facts.inspectorSources[0]!.resolveNext(inspectorCut(CURRENT, 1))
  await waitUntil(() => snapshots.length > before, 'the Inspector result publishes')
  assert.notEqual(inspectorOnly[before], true, 'a semantic change cannot be mislabeled inspector-only')
  assert.deepEqual(snapshots[before]?.workspace?.answerEligibility, [])
  assert.equal(snapshots[before]?.workspace?.activity?.[0]?.running, undefined)
  assert.equal(snapshots[before]?.workspace?.activity?.[0]?.attention, 'unknown')

  const beforeClear = snapshots.length
  reportSelection?.(undefined)
  await waitUntil(() => snapshots.length > beforeClear, 'a genuine Inspector-only clear publishes')
  assert.equal(inspectorOnly.at(-1), true, 'the existing Inspector-only optimization survives unchanged semantics')
})

test('closing the workspace disposes the ONE Activity observation and publishes nothing', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  const observation = h.facts.observations[0]!
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(observation.disposeCount(), 1, 'the physical lease close disposes the observation once')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'closing the Browser never disposes the Client-root archive observation')
  observation.publish([questionFact(CURRENT)])
  await new Promise<void>(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'a late observation never resurrects the closed workspace')
})

test('a failed Activity observation is ONE nonfatal line and keeps the roster and a Resume usable', async () => {
  const h = harness({ currentSessionId: CURRENT })
  await h.runSessions('')
  await h.vt.waitForRender()
  // SB-3: Resume requires a PROVEN archive state. Publish the truthful
  // official baseline for this roster; an unpushed observation stays `unknown`
  // and must fail closed.
  h.facts.handles[0]!.push(baseline({
    workspaceId: 'ws-live',
    path: '/ws',
    title: 'Live',
    sessionIds: [CURRENT, OTHER, THIRD],
  }))
  await h.vt.waitForRender()
  h.facts.observations[0]!.fail('activity read exploded')
  await waitUntil(() => h.view().includes('Activity unavailable: activity read exploded'),
    'the observation failure is visible as one nonfatal line')
  assert.ok(h.view().includes('Current session'), 'the roster is never emptied by a failed observation')
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.switchCalls.length === 1, 'a Resume still reaches the runtime after a failed observation')
  h.settleSwitch({ kind: 'failed', message: 'refused by the Host' })
})

test('a stale Activity revision never paints onto a newer accepted roster', async () => {
  const continued = activityFact(CURRENT, {
    running: false,
    continuedQuestionCallIds: ['call-continued'],
    attention: 'question',
    attentionSourceState: 'known',
  })
  const h = harness({
    currentSessionId: CURRENT,
    initialFacts: [continued],
    eligibility: () => [],
  })
  await h.runSessions('')
  await waitUntil(() => /‣ Needs/u.test(h.view()), 'the first revision facts paint')
  const observation = h.facts.observations[0]!
  const acceptedRevision = observation.rosters[0]!.rosterRevision
  // A superseded publication carries the OLDER roster revision and a fact that
  // would revoke the current Needs row. It can never relabel itself as the
  // current roster, so the accepted row keeps its proven need.
  observation.publish([activityFact(CURRENT, { attention: 'none', attentionSourceState: 'known' })], acceptedRevision - 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /‣ Needs/u, `a stale revision revoked a current need:\n${h.view()}`)
  // The CURRENT revision's own publication applies truthfully.
  observation.publish([activityFact(CURRENT, { attention: 'none', attentionSourceState: 'known' })], acceptedRevision)
  await waitUntil(() => !/‣ Needs/u.test(h.view()), 'the current revision facts repaint')
  observation.publish([continued], acceptedRevision)
  await waitUntil(() => /‣ Needs/u.test(h.view()), 'the current revision re-proves the need')
})

test('a ready push arriving before the initial read result settles runs ONE one-shot acceptance', async () => {
  let batchCalls = 0
  const h = harness({
    currentSessionId: CURRENT,
    observableList: true,
    eligibility: () => [],
    projection: async () => {
      batchCalls += 1
      return new Map([
        [CURRENT, { title: 'Current session' }],
        [OTHER, { title: 'Other session' }],
      ])
    },
  })
  // The open subscribes and then yields one real event-loop turn before its
  // initial read result settles. The official roster publishes INSIDE that
  // window: the push is the FIRST ready acceptance and must own the one-shot
  // settlement/match and the ONE projection chain. The later initial read is a
  // re-accept of the same snapshot, never a second chain.
  const opening = h.runSessions('')
  h.pushRoster([row(CURRENT, 3_100), row(OTHER, 2_000)])
  await opening
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Current session'), 'the pushed roster paints')
  assert.equal(batchCalls, 1, 'the push-first open starts exactly ONE projection chain')
  assert.ok(h.view().includes('Other session'), 'the pushed roster is the accepted one')
})

test('a stale projection batch never enriches a newer accepted roster', async () => {
  const pending: Array<(projections: Map<string, { readonly title?: string; readonly preset?: string }>) => void> = []
  const h = harness({
    currentSessionId: CURRENT,
    observableList: true,
    eligibility: () => [],
    projection: () => new Promise(resolve => { pending.push(resolve) }),
  })
  await h.runSessions('')
  await waitUntil(() => pending.length === 1, 'the first projection batch starts')
  // The official Host publishes a real roster change while the first batch is
  // still in flight: the accepted revision must retire that batch.
  h.pushRoster([row(CURRENT, 3_100), row(OTHER, 2_000), row(THIRD, 1_000)])
  await waitUntil(() => pending.length === 2, 'the newer roster starts its own projection batch')
  pending[0]!(new Map([[CURRENT, { title: 'Stale title' }]]))
  await new Promise<void>(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Stale title'),
    `a batch read from the superseded roster never enriched the new one:\n${h.view()}`)
  pending[1]!(new Map([[CURRENT, { title: 'Fresh title' }]]))
  await waitUntil(() => h.view().includes('Fresh title'), 'the current roster batch enriches the rows')
})

test('a roster refresh drops search results for removed Sessions before the next Host search', async () => {
  let listed: readonly SessionSummary[] = [row(CURRENT, 3_000), row(OTHER, 2_000)]
  let searchCalls = 0
  const heldSearches: Array<() => void> = []
  const h = harness({
    currentSessionId: CURRENT,
    observableList: true,
    eligibility: () => [],
    list: async () => listed,
    // The projection batch is held FOREVER: no later enrichment may filter the
    // search results for us, so only the accepted roster can close them.
    projection: () => new Promise(() => {}),
    searchStream: async function* () {
      searchCalls += 1
      if (searchCalls === 1) {
        yield { type: 'matches', items: [{ sessionId: OTHER, snippet: 'needle in other' }] }
        yield { type: 'done', available: true, hasMore: false, complete: true }
        return
      }
      // The refreshed Host search is HELD: only the accepted roster can close
      // the stale result in this window.
      await new Promise<void>(resolve => heldSearches.push(resolve))
      yield { type: 'done', available: true, hasMore: false, complete: true }
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT, OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 2'), 'the official baseline is proved')
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('needle')
  await waitUntil(() => h.view().includes('needle in other'), 'the real Host content hit paints')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  h.vt.sendInput(' ')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Transcript · other-se'), `the search Reader is open:\n${h.view()}`)
  assert.deepEqual(h.markdownReads.map(read => read.sessionId), [OTHER], 'Space performs exactly ONE explicit Markdown read')

  // Another Client removes that Session: the next accepted roster no longer
  // lists it, while the refreshed Host search is still pending.
  listed = [row(CURRENT, 3_000)]
  h.pushRoster(listed)
  await waitUntil(() => h.view().includes('Sessions · 1'), 'the removed Session left the accepted roster')
  await h.vt.waitForRender()
  const view = h.view()
  assert.ok(!view.includes('Transcript · other-se'),
    `a removed Session never stays readable through the search refresh window:\n${view}`)
  assert.equal(h.markdownReads[0]?.signal?.aborted, true, 'the removed target aborts the one in-flight Reader read')
  assert.ok(!view.includes('needle in other'),
    `the stale Host hit disappears with its roster row, before the next search:\n${view}`)
  assert.ok(view.includes('needle'), 'the user query is preserved')
  assert.equal(heldSearches.length <= 1, true, 'the refreshed Host search is still pending')
})

// ── M5-U-E: the Host Editor `←←` Session Workspace gesture ───────────────────

/** The complete Kitty arrow-event forms (flag 2): press / repeat / release. */
const KITTY_LEFT_PRESS = '\x1b[1;1D'
const KITTY_LEFT_REPEAT = '\x1b[1;1:2D'
const KITTY_LEFT_RELEASE = '\x1b[1;1:3D'

function viewerTarget(mode: 'one-shot' | 'continuable'): SubagentViewerTarget {
  return {
    parentSessionId: CURRENT,
    childSessionId: 'child-1',
    label: 'research',
    mode,
    activity: 'inactive',
  }
}

/** The minimal read-only Settings projection the Settings-workspace lease
 *  needs; the real `/settings` builder is exercised by its own suite. */
function settingsWorkspaceSource(): SettingsWorkspaceSource {
  return {
    readSnapshot: () => ({
      configReadiness: 'ready',
      capturedAt: Date.now(),
      rows: [
        { id: 'theme', category: 'appearance', label: 'Configured theme', summary: 'auto', value: 'auto', scope: 'TUI settings document', freshness: 'ready', description: 'palette' },
      ],
    }),
  }
}

/** The minimal Save-Location deps: the prompt only has to MOUNT and own the
 *  seat; Esc cancels it (no filesystem fixture is needed for the seat gate). */
function saveLocationDeps(): import('../../src/tui/interaction/save-location.ts').SaveLocationDeps {
  return {
    resolveDirectory: () => '/ws',
    isDirectory: () => false,
    targetExists: () => false,
    complete: async () => null,
  }
}

test('the second Left within the window opens the ONE All-scope workspace; Esc restores the same editor', async () => {
  const h = harness({ currentSessionId: CURRENT })
  h.pressLeft()
  await h.vt.waitForRender()
  assert.equal(h.listCalls, 0, 'the first Left starts no roster read')
  assert.equal(h.facts.followCalls, 1, 'the first Left starts no additional follow')
  assert.ok(!h.app.isFullscreen())
  assert.equal(h.pickerCalls, 0)
  assert.equal(h.app.getDraft(), '')
  h.pressLeft()
  await waitUntil(() => h.view().includes('Sessions'), 'the second Left opens the ONE physical workspace')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Sessions'), `the fullscreen workspace owns the screen:\n${h.view()}`)
  assert.equal(h.listCalls, 1, 'exactly ONE roster read owner')
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT, OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 2'), 'the gesture opens the full Workspace tree')
  const all = h.view()
  assert.ok(all.includes('project-a · 2'), `the official current Workspace folder remains first:\n${all}`)
  assert.ok(all.includes('Other session'), `the same Browse keeps the sibling Session row available in All scope:\n${all}`)
  assert.ok(!all.includes('Workspace information unavailable'), 'the official baseline remains usable')
  assert.deepEqual(h.switchCalls, [], 'the gesture itself never switches a Session')

  // Esc: the SAME main screen, draft, Session and editor focus — no stop/submit.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Workspace:'), 'Esc closes the workspace')
  assert.equal(h.app.getDraft(), '', 'the draft is byte-identical')
  assert.equal(h.app.focusSeatForTest(), 'editor', 'the editor owns the seat again')
  assert.equal(h.app.isFullscreen(), false)
  assert.deepEqual(h.switchCalls, [], 'closing never switches, stops or submits')
  assert.equal(h.facts.handles[0]!.disposed, 0, 'Esc leaves the Client-root observation live')
  assert.equal(h.listCalls, 1)
})

test('an expired first press never opens; the late press restarts the window', async () => {
  const h = harness({ currentSessionId: CURRENT })
  h.pressLeft()
  // Advance the monotonic admission clock past the 600ms contract.
  const clock = vi.spyOn(performance, 'now')
  const expired = performance.now() + 700
  clock.mockReturnValue(expired)
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), `the expired gesture never opens:\n${h.view()}`)
  assert.equal(h.listCalls, 0)
  // The expired second press became a NEW first press: the very next press
  // inside its own window completes the gesture.
  h.pressLeft()
  await waitUntil(() => h.view().includes('Sessions'), 'the new pair opens')
  assert.equal(h.listCalls, 1)
})

test('text, whitespace, multiline or image-only drafts never open; edits invalidate an armed press', async () => {
  const h = harness({ currentSessionId: CURRENT })
  for (const draft of ['x', '   ', 'a\nb']) {
    h.app.setEditorText(draft)
    await h.vt.waitForRender()
    h.pressLeft()
    h.pressLeft()
    await h.vt.waitForRender()
    assert.ok(!h.view().includes('Sessions'), `draft ${JSON.stringify(draft)} must not open:\n${h.view()}`)
    assert.equal(h.app.getDraft(), draft, 'the draft is untouched')
  }
  assert.equal(h.listCalls, 0)
  h.close()

  // A staged image-only draft is a payload even when the text is empty.
  const hi = harness({ currentSessionId: CURRENT, isImageDraft: () => true })
  hi.pressLeft()
  hi.pressLeft()
  await hi.vt.waitForRender()
  assert.ok(!hi.view().includes('Sessions'), 'an image-only draft must not open')
  assert.equal(hi.listCalls, 0)
  hi.close()

  // A document mutation between the presses (the programmatic restore below
  // fires onChange) invalidates the latch even when the text returns to empty.
  const hm = harness({ currentSessionId: CURRENT })
  hm.pressLeft()
  hm.app.setEditorText('')
  await hm.vt.waitForRender()
  hm.pressLeft()
  await hm.vt.waitForRender()
  assert.ok(!hm.view().includes('Sessions'), 'an editor mutation invalidates the armed first press')
  assert.equal(hm.listCalls, 0)
  hm.close()
})

test('an intervening key/seat/focus/keymap/Session change restarts the gesture; resize alone does not', async () => {
  const h = harness({ currentSessionId: CURRENT })
  // Right is a real intervening key AND the reset between the sub-cases: a
  // single verification press below stays a FIRST press.
  const reset = (): void => { h.vt.sendInput('\x1b[C') }
  // An ordinary intervening key.
  h.pressLeft()
  h.vt.sendInput('\x1b[C')
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'a key between the presses invalidates the gesture')
  assert.equal(h.listCalls, 0)
  // The press after the intervening key became the new first press.
  h.pressLeft()
  await waitUntil(() => h.view().includes('Sessions'), 'the next pair opens')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  reset()

  // A focus change (the transcript-search overlay owns the keyboard).
  h.pressLeft()
  h.app.startTranscriptSearch()
  await h.vt.waitForRender()
  h.app.closeTranscriptSearch()
  await h.vt.waitForRender()
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'a focus change invalidates the gesture')
  reset()

  // A keymap rebuild.
  h.pressLeft()
  h.app.applyUserKeybindings({}, () => {})
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'a keymap rebuild invalidates the gesture')
  reset()

  // The captured Session scope is no longer current (owner swap between the
  // presses): the stale arm is never accepted, and the press restarts the
  // window on the NEW owner.
  h.pressLeft()
  h.setAgent(OTHER)
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'a stale captured Session scope never opens')
  h.pressLeft()
  await waitUntil(() => h.view().includes('Sessions'), 'two fresh presses open on the new owner')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.setAgent(CURRENT)
  await h.vt.waitForRender()
  reset()

  // Resize alone is NOT an owner change: the same real physical editor stays
  // the keyboard owner, so the pair still opens (no invented Session fact).
  h.pressLeft()
  h.vt.resize(120, 40)
  h.pressLeft()
  await waitUntil(() => h.view().includes('Sessions'), 'resize alone keeps the pair valid')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.close()
})

test('every higher seat keeps its own input; two Lefts never open the workspace', async () => {
  // Question.
  const hq = harness({ currentSessionId: CURRENT })
  const question = hq.app.askQuestions([{ id: 'q1', question: 'proceed?', options: [{ label: 'yes' }] }])
  await hq.vt.waitForRender()
  hq.pressLeft()
  hq.pressLeft()
  await hq.vt.waitForRender()
  assert.ok(hq.view().includes('proceed?'), 'the Question still owns the seat')
  assert.ok(!hq.view().includes('Sessions'))
  assert.equal(hq.listCalls, 0)
  hq.vt.sendInput('\x1b')
  await question.catch(() => {})
  hq.close()

  // Approval.
  const ha = harness({ currentSessionId: CURRENT })
  const approval = ha.app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command?' })
  await ha.vt.waitForRender()
  ha.pressLeft()
  ha.pressLeft()
  await ha.vt.waitForRender()
  assert.ok(ha.view().includes('run a command?'), 'the Approval still owns the seat')
  assert.ok(!ha.view().includes('Sessions'))
  assert.equal(ha.listCalls, 0)
  ha.vt.sendInput('y')
  assert.equal(await approval, 'allowed-once')
  ha.close()

  // Save Location.
  const hs = harness({ currentSessionId: CURRENT })
  const save = hs.app.askSaveLocation(
    { title: 'Save session archive', filename: 'dsh-session-session-abc.zip', initialDirectory: './' },
    saveLocationDeps(),
  )
  await hs.vt.waitForRender()
  hs.pressLeft()
  hs.pressLeft()
  await hs.vt.waitForRender()
  assert.ok(hs.view().includes('Save session archive'), 'the Save Location prompt still owns the seat')
  assert.ok(!hs.view().includes('Sessions'))
  hs.vt.sendInput('\x1b')
  assert.deepEqual(await save, { kind: 'cancelled' })
  hs.close()

  // Task Quick.
  const ht = harness({ currentSessionId: CURRENT })
  ht.app.setQuickTaskItems([{ value: 'job:bash-1', label: 'pnpm build', status: 'running', source: 'job' }])
  ht.app.setTasks([{ id: 'bash-1', label: 'pnpm build', status: 'running', kind: 'bash' }])
  await ht.vt.waitForRender()
  ht.vt.sendInput('\x1b[B') // Down enters Quick
  await ht.vt.waitForRender()
  assert.equal(ht.app.taskQuickFocusedForTest(), true, 'the Quick owns the focused seat')
  ht.pressLeft()
  ht.pressLeft()
  await ht.vt.waitForRender()
  assert.ok(!ht.view().includes('Sessions'))
  assert.equal(ht.listCalls, 0)
  ht.close()

  // Read-only and continuable subagent viewers.
  const hv = harness({ currentSessionId: CURRENT })
  hv.app.setViewerMode(viewerTarget('one-shot'))
  await hv.vt.waitForRender()
  hv.pressLeft()
  hv.pressLeft()
  await hv.vt.waitForRender()
  assert.ok(!hv.view().includes('Sessions'), 'the read-only viewer consumes both Lefts')
  hv.vt.sendInput('\x1b')
  hv.app.setViewerMode(viewerTarget('continuable'))
  await hv.vt.waitForRender()
  hv.pressLeft()
  hv.pressLeft()
  await hv.vt.waitForRender()
  assert.ok(!hv.view().includes('Sessions'), 'the continuable viewer routes the child editor')
  assert.equal(hv.listCalls, 0)
  hv.close()

  // Shell editor mode.
  const hh = harness({ currentSessionId: CURRENT })
  hh.vt.sendInput('!')
  await hh.vt.waitForRender()
  assert.equal(hh.app.inputModeForTest(), 'shell-context')
  hh.pressLeft()
  hh.pressLeft()
  await hh.vt.waitForRender()
  assert.ok(!hh.view().includes('Sessions'))
  assert.equal(hh.listCalls, 0)
  hh.close()

  // Autocomplete dropdown.
  const hc = harness({ currentSessionId: CURRENT })
  hc.app.setCommandCompletions([{ name: 'help', description: 'Show help' }], '/ws', null)
  hc.vt.sendInput('/')
  await hc.vt.waitForRender()
  assert.equal(hc.app.isShowingAutocompleteForTest(), true, 'the completion dropdown is open')
  hc.pressLeft()
  hc.pressLeft()
  await hc.vt.waitForRender()
  assert.ok(!hc.view().includes('Sessions'))
  assert.equal(hc.listCalls, 0)
  hc.close()

  // Transcript search overlay.
  const hsearch = harness({ currentSessionId: CURRENT })
  hsearch.app.startTranscriptSearch()
  await hsearch.vt.waitForRender()
  assert.equal(hsearch.app.isSearching(), true)
  hsearch.pressLeft()
  hsearch.pressLeft()
  await hsearch.vt.waitForRender()
  assert.ok(!hsearch.view().includes('Sessions'))
  assert.equal(hsearch.listCalls, 0)
  hsearch.close()

  // Settings fullscreen (its workspace lease owns the physical screen).
  const hset = harness({ currentSessionId: CURRENT })
  const settingsHandle = hset.app.openSettingsWorkspace(settingsWorkspaceSource(), {
    aboutVersionFacts: { tui: '0.0.0-test', dsh: undefined },
  })
  await hset.vt.waitForRender()
  assert.ok(hset.view().includes('Settings ·'), `the Settings workspace owns the screen:\n${hset.view()}`)
  hset.pressLeft()
  hset.pressLeft()
  await hset.vt.waitForRender()
  assert.ok(!hset.view().includes('Sessions'))
  assert.ok(hset.view().includes('Settings ·'), 'the Settings workspace still owns the screen')
  assert.equal(hset.listCalls, 0)
  settingsHandle.close()
  hset.close()

  // History optional seat (the Ctrl+R tenant replaces the editor seat).
  const historyRead: HistorySearchReadPort = {
    search: async () => ({ kind: 'ready', generation: 'gen-1', items: [], nextCursor: null }),
    readText: async () => ({ kind: 'unavailable', reason: 'not-found' }),
    readSessionRecall: async (request) => ({ kind: 'ready', sessionId: request.sessionId, items: [] }),
  }
  const hhist = harness({
    currentSessionId: CURRENT,
    historySearchRead: historyRead,
    historySearchDiag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    historySeatFactory: createRemoteHistorySeat,
    captureHistoryScope: () => {
      const isCurrent = (): boolean => true
      const remote: RemoteHistoryOpenScope = {
        initialScope: 'session',
        directory: () => ({ available: false, reason: 'directory-unavailable' }),
        isCurrent,
        subscribe: () => () => {},
        dispose: () => {},
      }
      return { sessionId: CURRENT, isCurrent, remote }
    },
  })
  hhist.app.openHistorySearch()
  await hhist.vt.waitForRender()
  assert.ok(hhist.view().includes('Input History'), `the History seat owns the editor seat:\n${hhist.view()}`)
  hhist.pressLeft()
  hhist.pressLeft()
  await hhist.vt.waitForRender()
  assert.ok(!hhist.view().includes('Sessions'))
  assert.ok(hhist.view().includes('Input History'), 'the History seat still owns the editor seat')
  assert.equal(hhist.listCalls, 0)
  hhist.close()

  // A replacement (plugin) editor owns the seat: the HOST editor is not the
  // physical owner, so the gesture cannot run — the editor keeps both Lefts.
  const registry = new EditorRegistry()
  const hplug = harness({ currentSessionId: CURRENT, editorRegistry: registry })
  let pluginLefts = 0
  const pluginHandle = registry.register({
    id: 'ue-replacement-editor',
    priority: 0,
    create: () => ({
      component: { kind: 'text', spans: [{ text: '' }] },
      getText: () => '',
      setText: () => {},
      getCursor: () => 0,
      setCursor: () => {},
      get focused() { return false },
      borderColor: (text: string) => text,
      handleInput: (event) => {
        if (event.kind === 'key' && event.key.key === 'left'
          && !event.key.ctrl && !event.key.alt && !event.key.shift && !event.key.super) {
          pluginLefts += 1
        }
        return true
      },
      dispose: () => {},
    }),
  }, 'plugin')
  hplug.app.reconcileEditorNow()
  await hplug.vt.waitForRender()
  assert.equal(hplug.app.seatEditorForTest().id, 'ue-replacement-editor', 'the replacement editor owns the seat')
  hplug.pressLeft()
  hplug.pressLeft()
  await hplug.vt.waitForRender()
  assert.equal(pluginLefts, 2, 'the replacement editor receives both Left presses')
  assert.ok(!hplug.view().includes('Sessions'))
  assert.equal(hplug.listCalls, 0)
  pluginHandle.dispose()
  hplug.close()
})

test('Kitty repeat/release never complete the gesture; a second independent Press does', async () => {
  const h = harness({ currentSessionId: CURRENT })
  h.vt.sendInput(KITTY_LEFT_PRESS)
  h.vt.sendInput(KITTY_LEFT_REPEAT)
  h.vt.sendInput(KITTY_LEFT_RELEASE)
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'one physical press cannot open through its repeat/release')
  assert.equal(h.listCalls, 0)
  // Only a SEPARATE press inside the same window completes the gesture.
  h.vt.sendInput(KITTY_LEFT_PRESS)
  await waitUntil(() => h.view().includes('Sessions'), 'a second independent Press opens')
  assert.equal(h.listCalls, 1)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // The same artifact stream, then an EXPIRED press: the repeat/release were
  // never counted as the second press.
  h.vt.sendInput(KITTY_LEFT_PRESS)
  h.vt.sendInput(KITTY_LEFT_REPEAT)
  h.vt.sendInput(KITTY_LEFT_RELEASE)
  // Advance the monotonic admission clock past the 600ms contract.
  const clock = vi.spyOn(performance, 'now')
  const expired = performance.now() + 700
  clock.mockReturnValue(expired)
  h.vt.sendInput(KITTY_LEFT_PRESS)
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'the expired press is a new first press, not a completion')
})

test('bracketed paste and Unstable consume/rewrite never synthesize the gesture', async () => {
  // A paste whose CONTENT carries a literal Left sequence byte stays content.
  const hp = harness({ currentSessionId: CURRENT })
  hp.vt.sendInput('\x1b[200~left bytes \x1b[D inside the paste\x1b[201~')
  await hp.vt.waitForRender()
  hp.pressLeft()
  hp.pressLeft()
  await hp.vt.waitForRender()
  assert.ok(!hp.view().includes('Sessions'), 'a paste body never drives the gesture')
  assert.notEqual(hp.app.getDraft(), '', 'the pasted content is owned by the editor')
  assert.equal(hp.listCalls, 0)
  hp.close()

  // A paste marker split across chunks is still the paste owner.
  const hs = harness({ currentSessionId: CURRENT })
  hs.vt.sendInput('\x1b[200~')
  hs.vt.sendInput('abc')
  hs.vt.sendInput('\x1b[201~')
  await hs.vt.waitForRender()
  hs.pressLeft()
  hs.pressLeft()
  await hs.vt.waitForRender()
  assert.ok(!hs.view().includes('Sessions'))
  assert.equal(hs.listCalls, 0)
  hs.close()

  // The Unstable raw stage CONSUMES both Lefts: they never become a press.
  const hc = harness({
    currentSessionId: CURRENT,
    unstableInputRoute: (data) => data === '\x1b[D' ? { action: 'consume' } : { action: 'pass' },
  })
  hc.pressLeft()
  hc.pressLeft()
  await hc.vt.waitForRender()
  assert.ok(!hc.view().includes('Sessions'), 'a consumed raw Left is not a physical press')
  assert.equal(hc.listCalls, 0)
  hc.close()

  // The Unstable raw stage REWRITES a Right into a Left: synthesized chunks
  // never enter the gesture.
  const hr = harness({
    currentSessionId: CURRENT,
    unstableInputRoute: (data) => data === '\x1b[C' ? { action: 'rewrite', data: '\x1b[D' } : { action: 'pass' },
  })
  hr.vt.sendInput('\x1b[C')
  hr.vt.sendInput('\x1b[C')
  await hr.vt.waitForRender()
  assert.ok(!hr.view().includes('Sessions'), 'a rewritten Left is not a real physical Left')
  assert.equal(hr.listCalls, 0)
  hr.close()
})

test('an unavailable entry or a Host user remap never gets pre-empted', async () => {
  const h = harness({ currentSessionId: CURRENT, browserAvailable: () => false })
  h.pressLeft()
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'an unavailable entry opens nothing')
  assert.equal(h.listCalls, 0)
  assert.equal(h.facts.followCalls, 1, 'only the Client-root observation opened a follow')
  assert.equal(h.pickerCalls, 0)
  assert.equal(h.notices.length, 0, 'no fake availability prompt')
  h.close()

  // A Host user remap of Left keeps its OWN route: the host action consumes
  // both presses before the editor gesture is ever consulted.
  const hr = harness({ currentSessionId: CURRENT })
  hr.app.applyUserKeybindings({ bindings: { 'app.transcript.search': 'left' } }, () => {})
  hr.pressLeft()
  await hr.vt.waitForRender()
  assert.equal(hr.app.isSearching(), true, 'the user remap keeps its meaningful route')
  hr.pressLeft()
  await hr.vt.waitForRender()
  assert.ok(!hr.view().includes('Sessions'), 'a remapped Left never opens the workspace')
  assert.equal(hr.listCalls, 0)
  hr.app.closeTranscriptSearch()
  hr.close()
})

test('a PiTUI mount without the installed control keeps both Lefts native; the argument-free entry stays Current', async () => {
  // The window between `TuiApp.start()` and the post-registration control
  // install (bootstrap). The TSP mount has NO TuiApp at all; its production
  // proof lives in `test/app/tern-tsp-live-mount.vitest.ts` (the runtime bridge
  // is inert there).
  const h = harness({ currentSessionId: CURRENT, installControl: false })
  h.pressLeft()
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'no control means no gesture')
  assert.equal(h.listCalls, 0)

  // The registered UI body with no scope still browses the ONE global tree.
  h.openSessionBrowser()
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Sessions'), 'the registered UI entry still opens the ONE workspace')
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
    { workspaceId: 'ws-b', path: '/other', title: 'project-b', sessionIds: [OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the argument-free entry states the global tree')
  assert.ok(!h.view().includes('Other session'), 'Current never lists an unproved Workspace row')
  h.close()
})

test('every entry browses the full Workspace tree; typed entries keep the Current intent, only the gesture asks All', async () => {
  const h = harness({ currentSessionId: CURRENT })
  const typed = h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles.at(-1)!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
    { workspaceId: 'ws-b', path: '/other', title: 'project-b', sessionIds: [OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the global tree is stated')
  assert.ok(h.view().includes('project-a') && h.view().includes('project-b'),
    `the typed command lists the complete official tree, not one scope:\n${h.view()}`)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  await typed

  // The argument-free UI entry is the SAME Browser body.
  const welcome = h.openSessionBrowser()
  await h.vt.waitForRender()
  h.facts.handles.at(-1)!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
    { workspaceId: 'ws-b', path: '/other', title: 'project-b', sessionIds: [OTHER] },
  ))
  await waitUntil(() => h.view().includes('project-b'), 'the argument-free entry lists the same tree')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  await welcome

  // ONLY the Host Editor gesture carries the All browse intent: with a baseline
  // that does not prove the current Session's membership it never announces a
  // Current fallback (that is the typed/Current entry's one-time notice).
  h.pressLeft()
  h.pressLeft()
  await h.vt.waitForRender()
  h.facts.handles.at(-1)!.push(baseline({ workspaceId: 'ws-b', path: '/other', title: 'project-b', sessionIds: [OTHER] }))
  await waitUntil(() => h.view().includes('project-b'), 'All opens the official sibling folder')
  assert.ok(!h.view().includes('Current workspace unavailable'), 'an All open never announces a Current fallback')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  const typedMissing = h.runSessions('')
  await h.vt.waitForRender()
  h.facts.handles.at(-1)!.push(baseline({ workspaceId: 'ws-b', path: '/other', title: 'project-b', sessionIds: [OTHER] }))
  await waitUntil(() => h.view().includes('Current workspace unavailable — showing all workspaces'),
    'the typed Current intent states the one fallback notice')
  assert.ok(h.view().includes('project-b'), 'the typed entry still lists every official folder')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  await typedMissing

  // `/sessions <query>` / `/search <query>` keep the GLOBAL content search.
  const query = h.runSessions('needle')
  await waitUntil(() => h.view().includes('Search all workspaces'), 'a query keeps the global content search')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  await query
  const search = h.runCommand('search', 'needle')
  await waitUntil(() => h.view().includes('Search all workspaces'), '/search keeps the global content search')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  await search

  // `/resume <id>` keeps its direct match and its committed switch settlement.
  const resumed = h.runCommand('resume', OTHER)
  await waitUntil(() => h.switchCalls.length === 1, 'the direct match reaches the runtime')
  assert.equal(h.switchCalls[0]!.id, OTHER)
  h.setAgent(OTHER)
  h.settleSwitch({ kind: 'committed', sessionId: OTHER })
  const outcome = await resumed
  assert.equal(outcome.kind, 'success')
  h.setAgent(CURRENT)
  h.close()
})

test('a refused open leaves no hidden reader and consumes only that second press', async () => {
  const h = harness({ currentSessionId: CURRENT })
  // A synchronous lease refusal from the real command body: the opener's own
  // error notice is the ONE report, and no read/follow/screen survives it.
  const original = h.app.openSessionWorkspace.bind(h.app)
  h.app.openSessionWorkspace = (() => { throw new Error('another workspace screen is already leased') }) as typeof h.app.openSessionWorkspace
  h.pressLeft()
  h.pressLeft()
  await waitUntil(() => h.notices.some(notice => notice.text.includes('session workspace unavailable')),
    'the refusal reaches the existing notice sink')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'a refused lease paints no workspace')
  assert.equal(h.facts.followCalls, 1, 'a refused lease starts no new Workspace follow')
  assert.equal(h.listCalls, 0, 'a refused lease starts no roster read')
  assert.equal(h.notices.filter(notice => notice.text.includes('session workspace unavailable')).length, 1,
    'the refusal is reported exactly once')
  h.app.openSessionWorkspace = original

  // A throwing control is reported once too, and never leaves an implicit
  // second Browser behind.
  h.installControl({
    available: () => true,
    captureIsCurrent: () => () => true,
    openAll: () => { throw new Error('control refused') },
  })
  h.pressLeft()
  h.pressLeft()
  await waitUntil(() => h.notices.some(notice => notice.text.includes('Could not open sessions')),
    'a synchronous control failure is reported once')
  assert.ok(!h.view().includes('Sessions'))
  assert.equal(h.facts.followCalls, 1, 'only the Client-root observation opened a follow')

  // The refused second press was CONSUMED (never typed into the draft), and
  // the NEXT pair starts from a clean latch and opens the real workspace.
  assert.equal(h.app.getDraft(), '')
  h.installControl(undefined)
  h.installControl({
    available: () => true,
    captureIsCurrent: () => () => true,
    openAll: () => { void h.openSessionBrowser('all') },
  })
  h.pressLeft()
  h.pressLeft()
  await waitUntil(() => h.view().includes('Sessions'), 'the next clean pair opens normally')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // After an Esc close, the stale latch is gone: a single Left does not reopen.
  h.pressLeft()
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Sessions'), 'an Esc close leaves no armed latch')
})

test('a Left consumed by an Advanced capture invalidates the pair; only a fresh pair opens', async () => {
  const registry = new AdvancedInputRegistry()
  let captureLeft = false
  const capture = registry.register({
    id: 'ue-consume-left',
    priority: 0,
    mode: 'capture',
    handle: (event) => captureLeft && event.kind === 'key'
      && event.key.key === 'left'
      && !event.key.ctrl && !event.key.alt && !event.key.shift && !event.key.super,
  }, 'ue-owner')
  const h = harness({
    currentSessionId: CURRENT,
    advancedInputRoute: (data) => registry.route(data, normalizeInputEvent),
  })
  try {
    // The first eligible Left reaches the Host editor and arms the window.
    h.pressLeft()
    // The Advanced capture now owns the NEXT Left: it never reaches the editor.
    captureLeft = true
    h.pressLeft()
    await h.vt.waitForRender()
    assert.ok(!h.view().includes('Sessions'), 'a captured second Left never opens')
    assert.equal(h.listCalls, 0)
    // The capture releases the key. The first editor Left and THIS editor Left
    // are not a consecutive pair — the captured Left is an intervening input.
    captureLeft = false
    h.pressLeft()
    await h.vt.waitForRender()
    assert.ok(!h.view().includes('Sessions'), 'a captured Left between the pair must not be stitched over')
    assert.equal(h.listCalls, 0)
    // This third editor Left became the NEW first press: the next one opens.
    h.pressLeft()
    await waitUntil(() => h.view().includes('Sessions'), 'a fresh consecutive pair opens')
    assert.equal(h.listCalls, 1)
  } finally {
    capture.dispose()
    h.close()
  }
})

// ── PR3: the ONE Host browse seam through the real command chain ────────────

const PR3_HOME = '/host/home'

function pr3Listing(path: string, names: readonly string[], truncated = false): DirectoryListing {
  return {
    path,
    home: PR3_HOME,
    crumbs: [],
    entries: names.map(name => ({ name, path: `${path.endsWith('/') ? path : `${path}/`}${name}`, hidden: false })),
    truncated,
  }
}

function pr3Ready(listing: DirectoryListing): HostDirectoryBrowseOutcome {
  return { kind: 'ready', listing }
}

test('the real /sessions Add browses the Host, commits only on Enter and never creates a Session', async () => {
  const nextIntent = createWorkspaceNextIntentOwner('/ws', 'manual')
  const listCalls: Array<string | undefined> = []
  const resolveCalls: unknown[] = []
  let releaseResolve!: (value: { workspaceId: string; path: string }) => void
  let resolveGate: Promise<{ workspaceId: string; path: string }> | undefined
  const h = harness({
    workspaceNextIntent: nextIntent,
    hostDirectoryBrowse: {
      list: async (path) => {
        listCalls.push(path)
        if (path === undefined) return pr3Ready(pr3Listing(PR3_HOME, ['project-a', 'project-b']))
        if (path === '/host/home/project-b/') return pr3Ready(pr3Listing(path, ['child']))
        return pr3Ready(pr3Listing(path, []))
      },
    },
    agents: {
      resolveWorkspace: ((intent: unknown) => {
        resolveCalls.push(intent)
        resolveGate = new Promise(resolve => { releaseResolve = resolve })
        return resolveGate
      }) as never,
    },
  })
  try {
    await h.runSessions('')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('project-a/'), 'the Home read reaches the PiTUI editor')
    assert.deepEqual(listCalls, [undefined], 'the ONE Host home read feeds the first level')
    const revisionBefore = nextIntent.snapshot().revision

    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\t')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('Host directory: /host/home/project-b/'), 'Tab writes the official path')
    assert.deepEqual(resolveCalls, [], 'Tab never reaches the Workspace resolver')
    assert.equal(nextIntent.snapshot().revision, revisionBefore, 'completion does not commit the next-create intent')

    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    await waitUntil(() => resolveCalls.length === 1, 'Enter dispatches exactly ONE Host resolve')
    assert.equal(nextIntent.snapshot().status, 'verifying', 'the intent is verifying before the Host answer')
    assert.equal(nextIntent.snapshot().revision, revisionBefore, 'beginPathVerification alone never commits the intent')
    assert.deepEqual(listCalls, [undefined, '/host/home/project-b/'], 'only read-only Host browse requests were issued')
    releaseResolve({ workspaceId: 'ws-new', path: '/host/home/project-b' })
    await waitUntil(() => nextIntent.snapshot().status === 'confirmed', 'the committed Workspace becomes the next-create intent')
    assert.notEqual(nextIntent.snapshot().revision, revisionBefore, 'the commit advances the intent revision')
    assert.equal(resolveCalls.length, 1, 'the Host resolve was issued exactly once')
    assert.deepEqual(h.switchCalls, [], 'Add never switches a Session')
    await waitUntil(() => h.view().includes('Directory added: /host/home/project-b'),
      'the registered canonical path is the painted outcome')
    assert.ok(h.view().includes('Sessions'), 'ordinary Add returns to the same Browser')
  } finally {
    h.close()
  }
})

test('the Sessionless chooser verifies a Host path and returns to Welcome without creating a Session', async () => {
  const nextIntent = createWorkspaceNextIntentOwner('/ws', 'manual')
  let resolveCalls = 0
  const h = harness({
    workspaceNextIntent: nextIntent,
    hostDirectoryBrowse: {
      list: async (path) => path === undefined
        ? pr3Ready(pr3Listing(PR3_HOME, ['chosen']))
        : pr3Ready(pr3Listing(path, [])),
    },
    agents: {
      resolveWorkspace: (async () => {
        resolveCalls += 1
        return { workspaceId: 'ws-choose', path: `${PR3_HOME}/chosen` }
      }) as never,
    },
  })
  try {
    await h.openSessionBrowser({ scope: 'all', addDirectory: true })
    await h.vt.waitForRender()
    assert.ok(h.view().includes('Choose workspace'), 'the Welcome chooser owns its own title')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('Host directory: /host/home/'), 'the Add editor prefills the Host home')
    h.vt.sendInput('\r')
    await waitUntil(() => nextIntent.snapshot().status === 'confirmed', 'the Host resolve commits the next-create intent')
    await waitUntil(() => h.app.isFullscreen() === false, 'a successful chooser returns to the Welcome')
    assert.equal(resolveCalls, 1)
    assert.deepEqual(h.switchCalls, [], 'choosing a directory never creates or switches a Session')
  } finally {
    h.close()
  }
})

test('the native presentation never receives the Host browse seam and issues no Host list', async () => {
  const listCalls: Array<string | undefined> = []
  const requests: Array<Parameters<SessionBrowserPresentation['open']>[0]> = []
  const nativePresentation: SessionBrowserPresentation = {
    open: (request) => {
      requests.push(request)
      return {
        isDisposed: () => false,
        setSnapshot: () => {},
        close: () => {},
      }
    },
    notify: () => {},
  }
  const h = harness({
    nativePresentation,
    hostDirectoryBrowse: {
      list: async (path) => { listCalls.push(path); return pr3Ready(pr3Listing(PR3_HOME, ['host-only'])) },
    },
  })
  try {
    await h.runSessions('')
    await h.vt.waitForRender()
    assert.equal(requests.length, 1, 'the native presentation owns the one open')
    assert.equal(requests[0]!.onListDirectory, undefined,
      'the PiTUI-only Host browse callback must not cross into the native presentation')
    assert.deepEqual(listCalls, [], 'no Host directory read is issued for the native picker')
    assert.ok(!h.view().includes('Host directory:'), 'no PiTUI suggestion layer is mounted')
    assert.equal(h.app.isFullscreen(), false, 'the native picker keeps its own screen and no second layer')
  } finally {
    h.close()
  }
})

test('a refused /new Host pre-selection opens the full Workspace tree without creating or stopping anything', async () => {
  const resolutions: unknown[] = []
  const creates: unknown[] = []
  let transitions = 0
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async (intent: unknown) => {
        resolutions.push(intent)
        throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
      }) as never,
      create: (async (input: unknown) => {
        creates.push(input)
        return { session: { id: 'recovered-new' } }
      }) as never,
    },
    transitionTo: (async (steps: { create: () => Promise<unknown> }) => {
      transitions += 1
      return { ok: true, next: await steps.create() }
    }) as never,
  })
  try {
    h.app.setDraft('draft kept across the refusal')
    const result = await h.runCommand('new')
    assert.equal(result.kind, 'success', 'the recovery navigation is the command outcome, not a second error card')
    assert.deepEqual(resolutions, [{ kind: 'source-session', sessionId: CURRENT }],
      'the live /new asks for the captured Session membership, never a cwd')
    assert.equal(transitions, 0, 'the refused pre-selection never enters the transition')
    assert.deepEqual(creates, [], 'the refusal dispatches no Session create and no old-owner stop')
    assert.equal(h.app.getDraft(), 'draft kept across the refusal', 'the old editor draft is untouched')
    await h.vt.waitForRender()
    const frame = h.view()
    assert.ok(frame.includes('Sessions ·'), 'the ONE full Workspace Browser owns the screen')
    assert.ok(frame.includes('Sessions'), 'the shared Session Browser opened')
    assert.ok(frame.includes('Add directory'), 'the recovery is the full tree, not the inline Add editor')
    assert.ok(!frame.includes('Host directory:'), 'a /new recovery never starts in the path editor')
    assert.equal(h.notices.filter(notice => notice.text.includes('fresh session creation failed')).length, 1,
      'the originating refusal is stated exactly once')
  } finally {
    h.close()
  }
})

test('Esc on a /new recovery Browser leaves the old Session, draft and next-create intent unchanged', async () => {
  const owner = createWorkspaceNextIntentOwner('/launch', 'manual')
  const creates: unknown[] = []
  const h = harness({
    workspaceNextIntent: owner,
    agents: {
      resolveWorkspace: (async () => {
        throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/not-found')
      }) as never,
      create: (async (input: unknown) => {
        creates.push(input)
        return { session: { id: 'unused' } }
      }) as never,
    },
  })
  try {
    const before = owner.snapshot()
    await h.runCommand('new')
    await h.vt.waitForRender()
    assert.ok(h.view().includes('Sessions ·'), 'the refused /new opened the recovery Browser')
    h.vt.sendInput('\x1b')
    await waitUntil(() => !h.view().includes('Sessions ·'), 'Esc closes only the Browser')
    assert.deepEqual(owner.snapshot().intent, before.intent, 'the next-create intent is unchanged')
    assert.equal(owner.snapshot().revision, before.revision, 'a cancelled recovery invents no revision')
    assert.deepEqual(creates, [], 'no Session was created')
    assert.deepEqual(h.switchCalls, [], 'no Session was switched')
  } finally {
    h.close()
  }
})

test('a Sessionless /new refusal lets Add register the Host directory before an explicit Folder New creates', async () => {
  const owner = createWorkspaceNextIntentOwner('/launch', 'manual')
  const resolutions: unknown[] = []
  const creates: Array<{ workspaceId: string }> = []
  const h = harness({
    workspaceNextIntent: owner,
    agents: {
      resolveWorkspace: (async (intent: { kind: string; path?: string }) => {
        resolutions.push(intent)
        if (intent.kind === 'host-path' && intent.path === '/launch') {
          throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
        }
        return { workspaceId: 'ws-recovered', path: intent.path ?? '/host/recovered' }
      }) as never,
      create: (async (input: { workspaceId: string }) => {
        creates.push(input)
        return { session: { id: 'session-recovered' } }
      }) as never,
    },
  })
  try {
    await h.runCommand('new')
    await h.vt.waitForRender()
    assert.ok(h.view().includes('Add directory'), 'the Sessionless recovery tree carries the root Add row')
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-other', path: '/ws/other', title: 'other', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('other'), 'the official baseline is proved')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    h.vt.sendInput('/host/recovered')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => owner.snapshot().status === 'confirmed', 'the Host resolve commits the next-create intent')
    assert.equal(creates.length, 0, 'Add only registers the Host Workspace and never creates a Session')
    await waitUntil(() => h.view().includes('Directory added: /host/recovered'),
      'the registered directory fact returns to the same Browser')
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-recovered', path: '/host/recovered', title: 'recovered', sessionIds: [] },
      { workspaceId: 'ws-other', path: '/ws/other', title: 'other', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('New session'),
      'the official Workspace follow lists the new Folder as the expanded next-create group')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[C')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => creates.length === 1, 'only the explicit Folder New dispatches the create')
    assert.equal(creates[0]!.workspaceId, 'ws-recovered', 'the create names the verified official Workspace')
    await waitUntil(() => !h.view().includes('Sessions ·'), 'the committed Folder New retires the Browser')
  } finally {
    h.close()
  }
})

test('a Browse full-tree /new recovery creates exactly one Session on the chosen Folder New and closes once', async () => {
  const resolutions: unknown[] = []
  const creates: Array<{ workspaceId: string }> = []
  let transitions = 0
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async (intent: { kind: string; workspaceId?: string }) => {
        resolutions.push(intent)
        if (intent.kind === 'source-session') {
          throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
        }
        return { workspaceId: intent.workspaceId ?? 'ws-a', path: '/ws' }
      }) as never,
      create: (async (input: { workspaceId: string }) => {
        creates.push(input)
        return { session: { id: 'session-b' } }
      }) as never,
    },
    transitionTo: (async (steps: { create: () => Promise<unknown> }) => {
      transitions += 1
      return { ok: true, next: await steps.create() }
    }) as never,
  })
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  try {
    await h.runCommand('new')
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
      { workspaceId: 'ws-b', path: '/ws/b', title: 'project-b', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('project-b'), 'the official sibling Workspace is listed')
    // Home selects the root Add row; Down selects the current Folder; Right
    // enters its first visible child (`+ New session`); Enter is the explicit
    // create.
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[C')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => creates.length === 1, 'the explicit Folder New dispatches the ONE create')
    assert.deepEqual(resolutions, [
      { kind: 'source-session', sessionId: CURRENT },
      { kind: 'workspace-id', workspaceId: 'ws-a' },
    ], 'the recovery re-resolves the chosen official Workspace id, never a cwd')
    assert.equal(transitions, 1, 'the create enters the ONE existing transition')
    assert.equal(creates[0]!.workspaceId, 'ws-a', 'the Host receives the official Workspace id')
    await waitUntil(() => !h.view().includes('Sessions ·'), 'the committed create retires the Browser')
    assert.equal(opens, 1, 'the refusal opened the Browser exactly once; Folder New does not open a second one')
    assert.equal(h.facts.handles[0]!.disposed, 0, 'the Client-root archive observation survives the Browser transaction')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
    h.close()
  }
})

test('an unavailable selection or an unknown refusal code keeps the original /new error and opens nothing', async () => {
  for (const failure of [
    new WorkspaceSelectionError('unavailable', 'the Host Workspace registry is unavailable'),
    new WorkspaceSelectionError('refused', 'the Host refused for an unknown reason', 'workspace/quota'),
  ]) {
    const h = harness({
      currentSessionId: CURRENT,
      agents: {
        resolveWorkspace: (async () => { throw failure }) as never,
      },
    })
    try {
      const result = await h.runCommand('new')
      assert.equal(result.kind, 'error', `${failure.message}: the command keeps its own error result`)
      await h.vt.waitForRender()
      assert.ok(!h.view().includes('Sessions ·'), `${failure.message}: no recovery Browser opens`)
      assert.equal(h.notices.some(notice => notice.text.includes('fresh session creation failed')), false,
        `${failure.message}: the command result is the ONE visible owner`)
    } finally {
      h.close()
    }
  }
})

test('a /new preselection whose sessionless next intent changed settles silently and opens nothing', async () => {
  const owner = createWorkspaceNextIntentOwner('/launch', 'manual')
  let rejectResolve!: (error: unknown) => void
  let resolveCalls = 0
  const h = harness({
    workspaceNextIntent: owner,
    agents: {
      resolveWorkspace: (async () => {
        resolveCalls += 1
        return await new Promise<never>((_, reject) => { rejectResolve = reject })
      }) as never,
    },
  })
  try {
    const running = h.runCommand('new')
    await waitUntil(() => resolveCalls === 1, 'the /new pre-selection is dispatched')
    owner.proposeHostPath('/chosen/during/selection')
    rejectResolve(new WorkspaceSelectionError('refused', 'the Host refused the stale proposal', 'workspace/not-found'))
    const result = await running
    assert.equal(result.kind, 'success', 'the stale refusal owns no visible outcome')
    await h.vt.waitForRender()
    assert.ok(!h.view().includes('Sessions ·'), 'the stale refusal opens no Browser')
    assert.deepEqual(owner.snapshot().intent, { kind: 'host-path', path: '/chosen/during/selection' },
      'the newer next-create choice is unchanged')
  } finally {
    h.close()
  }
})

test('a second synchronous /new is refused while the first pre-selection is pending and the settled create releases it', async () => {
  let resolveFirst!: (value: { workspaceId: string; path: string }) => void
  const resolutions: unknown[] = []
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: ((intent: unknown) => {
        resolutions.push(intent)
        return new Promise<{ workspaceId: string; path: string }>((resolve) => { resolveFirst = resolve })
      }) as never,
      create: (async () => ({ session: { id: 'single-flight-' + String(resolutions.length) } })) as never,
    },
  })
  try {
    const first = h.runCommand('new')
    await waitUntil(() => resolutions.length === 1, 'the first /new reaches its preselection')
    const second = await h.runCommand('new')
    assert.equal(second.kind, 'error', 'the second synchronous /new is refused before any Host dispatch')
    assert.match(second.kind === 'error' ? second.text : '', /a fresh session is already starting/u)
    assert.equal(resolutions.length, 1, 'the second /new dispatches no second Host resolve')
    resolveFirst({ workspaceId: 'ws-a', path: '/ws' })
    await first
    // The refused pre-selection released the single-flight: a later /new can
    // dispatch its own Host resolve.
    const third = h.runCommand('new')
    await waitUntil(() => resolutions.length === 2, 'the released single-flight accepts the next /new')
    resolveFirst({ workspaceId: 'ws-a', path: '/ws' })
    await third
  } finally {
    h.close()
  }
})

test('a refused Folder New inside the /new recovery Browser settles there and opens no second Browser', async () => {
  let attempts = 0
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async (intent: { kind: string }) => {
        if (intent.kind === 'source-session') {
          throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
        }
        return { workspaceId: 'ws-a', path: '/ws' }
      }) as never,
      create: (async () => {
        attempts += 1
        throw new Error('the Host create was refused')
      }) as never,
    },
  })
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  try {
    await h.runCommand('new')
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] }))
    await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[C')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => attempts === 1 && h.notices.some(notice => notice.text.includes('the Host create was refused')),
      'the Folder New refusal is reported inside the same Browser')
    await h.vt.waitForRender()
    assert.ok(h.view().includes('Sessions ·'), 'a refused create keeps the recovery Browser open')
    assert.equal(opens, 1, 'no second Browser is opened from inside the first one')
    assert.equal(h.facts.handles[0]!.disposed, 0, 'a refused create never retires the Workspace follow')
    h.vt.sendInput('\r')
    await waitUntil(() => attempts === 2, 'the failed Folder New is immediately retryable')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
    h.close()
  }
})

test('a post-selection create failure reports the existing error and never opens recovery navigation', async () => {
  const creates: unknown[] = []
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => ({ workspaceId: 'ws-a', path: '/ws' })) as never,
      create: (async (input: unknown) => { creates.push(input); return { session: { id: 'unused' } } }) as never,
    },
    transitionTo: (async () => ({
      ok: false,
      error: new LifecycleError('published-with-error', 'current', 'the Session was published but the Workspace attach failed'),
    })) as never,
  })
  try {
    const result = await h.runCommand('new')
    assert.equal(result.kind, 'error', 'the post-create failure keeps its error result')
    await h.vt.waitForRender()
    assert.ok(!h.view().includes('Sessions ·'), 'an uncertain post-create failure never opens recovery navigation')
    assert.deepEqual(creates, [], 'the transition owns the create; the command never dispatches a second one')
    assert.equal(h.notices.some(notice => notice.text.includes('fresh session creation failed')), false,
      'the command result remains the ONE visible owner')
  } finally {
    h.close()
  }
})

test('a blocking owner refuses the /new recovery Browser without starting a hidden Workspace reader', async () => {
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => {
        throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
      }) as never,
    },
  })
  try {
    const questions = h.app.askQuestions([{ id: 'q-recovery', question: 'proceed?', options: [{ label: 'yes' }] }])
    await h.vt.waitForRender()
    const result = await h.runCommand('new')
    assert.equal(result.kind, 'error', 'the refused Browser lease is a real command error')
    assert.match(result.kind === 'error' ? result.text : '', /session workspace unavailable/u)
    await h.vt.waitForRender()
    assert.ok(!h.view().includes('Sessions ·'), 'the blocking owner keeps the seat')
    assert.equal(h.facts.followCalls, 1, 'a refused lease starts no new Workspace follow')
    h.vt.sendInput('\x1b')
    await questions.catch(() => {})
  } finally {
    h.close()
  }
})

test('a Folder New pre-selection refusal inside the /new recovery Browser stays there and remains retryable', async () => {
  let folderResolutions = 0
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async (intent: { kind: string }) => {
        if (intent.kind === 'source-session') {
          throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
        }
        folderResolutions += 1
        throw new WorkspaceSelectionError('refused', 'the Host refused the chosen Workspace', 'workspace/not-found')
      }) as never,
      create: (async () => { throw new Error('a refused pre-selection must never create') }) as never,
    },
  })
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  try {
    await h.runCommand('new')
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline({ workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] }))
    await waitUntil(() => h.view().includes('project-a · 1'), 'the official baseline is proved')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[C')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => folderResolutions === 1
      && h.notices.some(notice => notice.text.includes('fresh session creation failed')),
    'the Folder New preselection refusal is reported inside the same Browser')
    await h.vt.waitForRender()
    assert.ok(h.view().includes('Sessions ·'), 'a typed pre-selection refusal keeps the recovery Browser open')
    assert.equal(opens, 1, 'no second Browser is opened from inside the recovery Browser')
    assert.equal(h.facts.handles[0]!.disposed, 0, 'the refusal never retires the Workspace follow')
    h.vt.sendInput('\r')
    await waitUntil(() => folderResolutions === 2, 'the refused Folder New is immediately retryable')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
    h.close()
  }
})

test('a /new refusal on a renderer without a Browser presenter keeps the command error and opens nothing', async () => {
  const h = harness({
    currentSessionId: CURRENT,
    agents: {
      resolveWorkspace: (async () => {
        throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
      }) as never,
    },
  })
  const definitions: Array<{ name: string; handler?: (...args: never[]) => unknown }> = []
  try {
    const registrars = createSessionCommands({
      runner: h.runner,
      // The native renderer has no PiTUI app: the recovery must NOT fall back
      // to the PiTUI presentation.
      app: undefined as never,
      registerOne: ((definition: { name: string; handler?: (...args: never[]) => unknown }) => {
        definitions.push(definition)
      }) as never,
      registerTuiCommand: (() => {}) as never,
      recordCommandDraftDisposition: () => {},
      newSessionId: (() => 'session-native') as never,
      notify: (text, kind) => h.notices.push({ text, kind: kind ?? 'info' }),
      notifyTitleRefusal: () => {},
      notifyTitleSuccess: () => {},
    })
    registrars.registerNew()
    const definition = definitions.find(entry => entry.name === 'new')
    assert.ok(definition?.handler !== undefined, 'the /new handler must register')
    const result = await (definition.handler as () => Promise<{ kind: string; text?: string }>)()
    assert.equal(result.kind, 'error', 'the original refusal stays the command result')
    assert.match(result.text ?? '', /fresh session creation failed/u)
    assert.equal(h.notices.length, 0, 'the command result is the ONE visible owner; no PiTUI fallback notice')
  } finally {
    h.close()
  }
})

test('the /new recovery entry keeps the full tree at 120x40 and 80x24 and only executable verbs at 80x3/2', async () => {
  for (const [columns, rows] of [[120, 40], [80, 24], [80, 3], [80, 2]] as const) {
    const h = harness({
      currentSessionId: CURRENT,
      frameColumns: columns,
      frameRows: rows,
      agents: {
        resolveWorkspace: (async () => {
          throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', 'workspace/invalid-path')
        }) as never,
      },
    })
    try {
      const result = await h.runCommand('new')
      assert.equal(result.kind, 'success', `${columns}x${rows}: the recovery entry still navigates`)
      await h.vt.waitForRender()
      const lines = h.view().split('\n')
      const frame = lines.join('\n')
      assert.ok(frame.includes('Sessions'), `${columns}x${rows}: the shared Browser header is painted`)
      assert.ok(!frame.includes('Host directory:'), `${columns}x${rows}: the recovery never starts in the inline editor`)
      if (rows >= 24) {
        assert.ok(frame.includes('Add directory'), `${columns}x${rows}: the full tree offers the registration row`)
        assert.ok(lines.at(-1)!.includes('Close [Esc]'), `${columns}x${rows}: the ONE action bar closes the Browser`)
      } else {
        assert.ok(!frame.includes('Add directory'), `${columns}x${rows}: a clipped row is not advertised`)
        assert.ok(lines.at(-1)!.includes('Close [Esc]'), `${columns}x${rows}: Esc remains the one executable verb`)
        h.vt.sendInput('\x1b')
        await h.vt.waitForRender()
        assert.ok(!h.view().includes('Sessions'), `${columns}x${rows}: Esc really closes the Browser`)
      }
    } finally {
      h.close()
    }
  }
})

// ── M6-1/F5-B review P1: a refused Add must not disable the still-confirmed
//    Workspace's `@file` discovery (the real /sessions Add entry → the real
//    completion scope consumer) ─────────────────────────────────────────────

test('after a REFUSED Add of another directory, sessionless @file carries no Workspace target and keeps the confirmed one', async () => {
  const nextIntent = createWorkspaceNextIntentOwner(undefined)
  nextIntent.setResolvedWorkspace('workspace-a', '/host/a')
  assert.equal(nextIntent.snapshot().status, 'confirmed')
  const revisionBefore = nextIntent.snapshot().revision

  // The Host-file port the runner's `@` completion consumes: a spy recording
  // the scopes the REAL completionScope closure resolves.
  const scopes: import('../../src/runtime/host-file-port.ts').HostFileScope[] = []
  const hostFile: TuiCommandRunner['hostFile'] = {
    listReferences: async (scope) => {
      scopes.push(scope)
      return { kind: 'ok', items: [{ path: 'alpha.ts', kind: 'file' }] }
    },
    canonicalizeMentions: async (_scope, text) => text,
  }
  const h = harness({
    workspaceNextIntent: nextIntent,
    hostFile,
    hostDirectoryBrowse: {
      list: async (path) => path === undefined
        ? pr3Ready(pr3Listing(PR3_HOME, ['project-b']))
        : pr3Ready(pr3Listing(path, [])),
    },
    agents: {
      resolveWorkspace: (async () => {
        throw new Error('the Host refused the proposed workspace directory')
      }) as never,
    },
  })
  const opens: Array<string | undefined> = []
  const original = h.app.openSessionWorkspace.bind(h.app)
  h.app.openSessionWorkspace = options => {
    opens.push((options as { readonly currentWorkspaceId?: string }).currentWorkspaceId)
    return original(options)
  }
  try {
    // The REAL Add entry: /sessions → Add → type B → Enter → Host REFUSES.
    await h.runSessions('')
    await h.vt.waitForRender()
    assert.deepEqual(opens, ['workspace-a'])
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('project-b/'), 'the Add editor lists the Host level')
    h.vt.sendInput('\r')
    await waitUntil(() => nextIntent.snapshot().status === 'rejected',
      'the refused verification marks the status rejected')
    assert.equal(nextIntent.snapshot().revision, revisionBefore, 'a refusal commits nothing')
    // THE IDENTITY RULE under review: the create target is still Workspace A.
    assert.deepEqual(nextIntent.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' },
      'the refused Add must not replace or disable the confirmed target')

    // Back to the editor: the refused Add leaves the Browser's inline editor
    // open (the two-layer Esc ladder: suggestions → editor → Browser). Walk
    // the ladder until the editor surface is really back, then the REAL
    // completion consumer types an `@` mention.
    for (let escapes = 0; escapes < 5; escapes += 1) {
      const view = h.view()
      if (!view.includes('Sessions ·') && !view.includes('Add directory')) break
      h.vt.sendInput('\x1b')
      await h.vt.waitForRender()
    }
    h.vt.sendInput('@alpha')
    await h.vt.waitForRender()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(scopes, [{ kind: 'workspace', selectionRevision: 0 }],
      'the sessionless empty state carries no Workspace id, so the Remote Host-file port dispatches nothing')
    await h.runSessions('')
    await h.vt.waitForRender()
    assert.deepEqual(opens, ['workspace-a', 'workspace-a'], 'reopen uses confirmed identity despite rejection')
  } finally {
    h.close()
  }
})

test('a SUCCESSFUL Add replaces the target; sessionless @ carries no Workspace target', async () => {
  const nextIntent = createWorkspaceNextIntentOwner(undefined)
  nextIntent.setResolvedWorkspace('workspace-a', '/host/a')
  const revisionBefore = nextIntent.snapshot().revision
  const scopes: import('../../src/runtime/host-file-port.ts').HostFileScope[] = []
  const hostFile: TuiCommandRunner['hostFile'] = {
    listReferences: async (scope) => {
      scopes.push(scope)
      return { kind: 'ok', items: [{ path: 'beta.ts', kind: 'file' }] }
    },
    canonicalizeMentions: async (_scope, text) => text,
  }
  const h = harness({
    workspaceNextIntent: nextIntent,
    hostFile,
    hostDirectoryBrowse: {
      list: async (path) => path === undefined
        ? pr3Ready(pr3Listing(PR3_HOME, ['project-b']))
        : pr3Ready(pr3Listing(path, [])),
    },
    agents: {
      resolveWorkspace: (async () => ({ workspaceId: 'workspace-b', path: '/host/b' })) as never,
    },
  })
  try {
    await h.runSessions('')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    await waitUntil(() => h.view().includes('project-b/'), 'the Add editor lists the Host level')
    h.vt.sendInput('\r')
    await waitUntil(() => nextIntent.snapshot().status === 'confirmed'
      && nextIntent.snapshot().revision > revisionBefore, 'the verified Add commits Workspace B')
    assert.deepEqual(nextIntent.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-b' })

    // Ordinary Add returns to the same Browser: close it back to the editor.
    for (let escapes = 0; escapes < 5; escapes += 1) {
      const view = h.view()
      if (!view.includes('Sessions ·') && !view.includes('Add directory')) break
      h.vt.sendInput('\x1b')
      await h.vt.waitForRender()
    }
    h.vt.sendInput('@beta')
    await h.vt.waitForRender()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(scopes, [{ kind: 'workspace', selectionRevision: 0 }],
      'the sessionless empty state carries no Workspace id for either target, so the Remote port dispatches nothing')
  } finally {
    h.close()
  }
})

test('the final AUTO evidence gate cancels a sessionless /new when the proof expires before create', async () => {
  const owner = createWorkspaceNextIntentOwner('/client/cwd', 'auto')
  // Model the mount preflight's confirmed auto candidate.
  const preflight = owner.beginPathVerification()
  owner.commitVerifiedPath(preflight, 'workspace-auto', '/host/cwd')
  assert.equal(owner.snapshot().status, 'confirmed')
  assert.equal(owner.snapshot().provenance, 'auto')

  let current = true
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const enteredGate = new Promise<void>(resolve => { entered = resolve })
  const creates: unknown[] = []
  let checks = 0
  const h = harness({
    workspaceNextIntent: owner,
    validateAutoWorkspace: async () => {
      checks += 1
      if (checks >= 2) {
        entered()
        await hold
      }
      return current
    },
    agents: {
      resolveWorkspace: (async () => ({ workspaceId: 'workspace-auto', path: '/host/cwd' })) as never,
      create: (async (input: unknown) => {
        creates.push(input)
        return { session: { id: 'must-not-exist' } }
      }) as never,
    },
    transitionTo: (async (steps: { create: () => Promise<unknown> }) => ({ ok: true, next: await steps.create() })) as never,
  })
  try {
    const pending = h.runCommand('new')
    await enteredGate
    // The launch directory proof expires during the final pre-create check.
    current = false
    release()
    const result = await pending
    assert.equal(result.kind, 'error')
    assert.match(result.kind === 'error' ? result.text : '', /verified local workspace changed/u)
    assert.deepEqual(creates, [],
      'the final gate must cancel the Session create when the auto proof expires during the last wait')
    assert.equal(owner.snapshot().status, 'unselected')
  } finally {
    h.close()
  }
})

test('a Folder New into a VALID Workspace succeeds while the leftover auto proof is stale', async () => {
  const owner = createWorkspaceNextIntentOwner('/client/cwd', 'auto')
  const preflight = owner.beginPathVerification()
  owner.commitVerifiedPath(preflight, 'workspace-a', '/host/a')
  assert.equal(owner.snapshot().provenance, 'auto')

  const resolutions: unknown[] = []
  const creates: unknown[] = []
  const h = harness({
    workspaceNextIntent: owner,
    // The AUTO candidate's local proof has expired; an explicit manual choice
    // must NOT inherit this veto.
    validateAutoWorkspace: async () => false,
    agents: {
      resolveWorkspace: (async (intent: unknown) => {
        resolutions.push(intent)
        return { workspaceId: 'workspace-b', path: '/host/b' }
      }) as never,
      create: (async (input: unknown) => {
        creates.push(input)
        return { session: { id: 'session-from-b' } }
      }) as never,
    },
    transitionTo: (async (steps: { create: () => Promise<unknown> }) => ({ ok: true, next: await steps.create() })) as never,
  })
  try {
    await h.openSessionBrowser({ scope: 'all' })
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'workspace-b', path: '/host/b', title: 'Manual project', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('Manual project'), 'the real manual Folder is listed')
    assert.equal(h.runner.currentSessionId, undefined, 'the manual-precedence case is sessionless')
    assert.equal(owner.snapshot().provenance, 'auto', 'the stale auto proposal still owns the prior selection')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    // Enter the visible Folder's New row via the normal tree route.
    if (!h.view().includes('New session')) {
      h.vt.sendInput('\x1b[C')
      await h.vt.waitForRender()
    }
    h.vt.sendInput('\x1b[C')
    await h.vt.waitForRender()
    assert.match(h.view(), /^>.*New session/m, 'the actual New row is selected')
    h.vt.sendInput('\r')
    await waitUntil(() => creates.length === 1, 'the explicit Folder New dispatches the ONE create', 10_000)
    assert.deepEqual(resolutions, [{ kind: 'workspace-id', workspaceId: 'workspace-b' }],
      'the Folder New target is the chosen WorkspaceId, never the stale auto candidate')
    assert.equal((creates[0] as { workspaceId: string }).workspaceId, 'workspace-b',
      'a stale AUTO proof must not veto an explicit manual choice')
  } finally {
    h.close()
  }
})

// ── Review-driven roster enrichment and disconnected-open regressions ───────

test('a status-only roster push never erases the accepted title/preset enrichment', async () => {
  const snapshots: SessionBrowserReadSnapshot[] = []
  const presentation: SessionBrowserPresentation = {
    open: (request) => ({
      isDisposed: () => false,
      setSnapshot: (snapshot) => { snapshots.push(snapshot) },
      close: () => { request.onClose() },
    }),
    notify: () => {},
  }
  const titles: Record<string, string | undefined> = { [CURRENT]: 'Current title' }
  let batches = 0
  const h = harness({
    currentSessionId: CURRENT,
    observableList: true,
    nativePresentation: presentation,
    rows: [row(CURRENT, 3_000)],
    projection: async () => {
      batches += 1
      return new Map([[CURRENT, { ...(titles[CURRENT] === undefined ? {} : { title: titles[CURRENT] }), preset: 'reviewer' }]])
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  await waitUntil(() => snapshots.at(-1)?.rows[0]?.title === 'Current title', 'the projection batch enriches the row')
  const batchesAfterEnrichment = batches
  const revisionAfterEnrichment = snapshots.at(-1)!.listRevision
  // A status-only push repeats the SAME raw identity: the official Remote row
  // carries no title/preset, so the accepted enrichment must survive it.
  h.pushRoster([row(CURRENT, 3_000)])
  await h.vt.waitForRender()
  const pushed = snapshots.at(-1)!
  assert.equal(pushed.rows[0]?.title, 'Current title', 'the accepted title survives a status-only push')
  assert.equal(pushed.rows[0]?.preset, 'reviewer', 'the accepted preset survives a status-only push')
  assert.equal(batches, batchesAfterEnrichment, 'a semantic no-op push never re-runs the projection batch')
  assert.equal(pushed.listRevision, revisionAfterEnrichment, 'a semantic no-op push never bumps the roster revision')
  // A genuine official title change reaches the same owner without a list read.
  const listCallsBefore = h.listCalls
  titles[CURRENT] = 'Renamed title'
  h.pushRoster([row(CURRENT, 3_000, { title: 'Renamed title' })])
  await waitUntil(() => snapshots.at(-1)?.rows[0]?.title === 'Renamed title', 'the official title change paints')
  assert.equal(h.listCalls, listCallsBefore, 'a pushed title update never triggers a Host list read')
  h.close()
})

test('an open with no Connection generation installs the ONE generation observation and rebinds when it arrives', async () => {
  const h = harness({ currentSessionId: CURRENT, disconnectedArchive: true })
  await h.runSessions('')
  await h.vt.waitForRender()
  assert.equal(h.facts.followCalls, 0, 'no Workspace handle can be opened while disconnected')
  assert.ok(h.view().includes('Workspace membership unavailable'), `the truthful unavailable fact paints:\n${h.view()}`)
  h.facts.notifyGeneration()
  await waitUntil(() => h.facts.handles.length === 1, 'the arriving generation opens the ONE follow for the SAME panel')
  h.facts.handles[0]!.push(baseline(
    { workspaceId: 'ws-a', path: '/ws', title: 'project-a', sessionIds: [CURRENT] },
  ))
  await waitUntil(() => h.view().includes('project-a · 1'), 'the fresh baseline paints in the same panel')
  h.close()
})

test('a preset-only official push updates the accepted preset and a known-absent preset clears it', async () => {
  const snapshots: SessionBrowserReadSnapshot[] = []
  const presentation: SessionBrowserPresentation = {
    open: (request) => ({
      isDisposed: () => false,
      setSnapshot: (snapshot) => { snapshots.push(snapshot) },
      close: () => { request.onClose() },
    }),
    notify: () => {},
  }
  const presets: Record<string, string | undefined> = { [CURRENT]: 'reviewer' }
  const h = harness({
    currentSessionId: CURRENT,
    observableList: true,
    nativePresentation: presentation,
    rows: [row(CURRENT, 3_000)],
    projection: async () => new Map(presets[CURRENT] === undefined ? [] : [[CURRENT, { preset: presets[CURRENT] }]]),
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  await waitUntil(() => snapshots.at(-1)?.rows[0]?.preset === 'reviewer', 'the projection enrichment lands')
  const listCallsBefore = h.listCalls
  const revisionBefore = snapshots.at(-1)!.listRevision
  // Another Client selects a preset on this blank Session: the official list
  // push carries the projection value with the same id/title/updatedAt.
  presets[CURRENT] = 'writer'
  h.pushRoster([row(CURRENT, 3_000, { preset: 'writer', presetKnown: true })])
  await waitUntil(() => snapshots.at(-1)?.rows[0]?.preset === 'writer', 'the official preset change reaches the same owner')
  assert.equal(h.listCalls, listCallsBefore, 'a preset-only update never triggers a Host list read')
  assert.ok(snapshots.at(-1)!.listRevision > revisionBefore, 'a genuine metadata delta is a real roster revision')
  // A readable projection that says "no preset" is a known absence, never a
  // reason to keep the previous enrichment.
  delete presets[CURRENT]
  h.pushRoster([row(CURRENT, 3_000, { presetKnown: true })])
  await waitUntil(() => snapshots.at(-1)?.rows[0]?.preset === undefined, 'a known-absent preset clears the accepted value')
  h.close()
})

// ── Session Workspace PR2: real PiTUI presenter → Inspector read owner ──────

function inspectorCut(sessionId: string, turns: number): import('../../src/runtime/session-workspace-facts-port.ts').SessionInspectorReadResult {
  return {
    kind: 'ready',
    data: {
      sessionId,
      asOfSeq: turns,
      stats: {
        turns,
        steps: turns,
        llmMs: 10,
        toolMs: 0,
      },
    },
  }
}

test('the REAL PiTUI panel reports its painted typed selection into the ONE Inspector owner', async () => {
  const h = harness({ currentSessionId: CURRENT, inspector: true })
  await h.runSessions('')
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Current session'), 'the roster titles paint')

  await waitUntil(() => h.facts.inspectorSources.length === 1,
    'the initial painted Session reaches the Inspector owner')
  const first = h.facts.inspectorSources[0]!
  assert.equal(first.sessionId, CURRENT, 'the current Session is the panel\'s initial typed selection')
  await waitUntil(() => first.reads === 1, 'ONE settled selection performs exactly ONE exact read')
  first.resolveNext(inspectorCut(CURRENT, 1))
  await h.vt.waitForRender()

  // Two rapid painted moves: only the FINAL selection may reach an exact read.
  h.vt.sendInput('\x1b[B')
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  await waitUntil(() => h.facts.inspectorSources.at(-1)?.sessionId === THIRD,
    'the final painted target reaches the owner')
  const finalSource = h.facts.inspectorSources.at(-1)!
  assert.equal(first.disposed, 1, 'the superseded initial source is released')
  for (const superseded of h.facts.inspectorSources.slice(1, -1)) {
    assert.equal(superseded.reads, 0, 'a superseded rapid target never reads')
    assert.equal(superseded.disposed, 1, 'a superseded rapid target source is released')
  }
  await waitUntil(() => finalSource.reads === 1, 'only the latest target reads after the debounce')
  finalSource.resolveNext(inspectorCut(THIRD, 2))
  await h.vt.waitForRender()

  // An unrelated accepted publication repaints the SAME id: no second read.
  const reads = finalSource.reads
  h.notifyEligibility()
  await h.vt.waitForRender()
  assert.equal(h.facts.inspectorSources.at(-1), finalSource, 'same-id repaint retains its admitted source')

  h.vt.sendInput('\x1b')
  await waitUntil(() => finalSource.disposed === 1, 'closing the workspace releases the selected source')
  assert.equal(h.facts.inspectorSources.at(-1), finalSource, 'closing starts no replacement source')
  assert.equal(finalSource.reads, reads)
  assert.equal(h.facts.readActivityCalls.count, 0, 'the Browser never takes a whole-roster Activity sample')
})

test('the full Inspector page reuses the SAME admitted source and a held cut never paints on a newer target', async () => {
  const h = harness({ currentSessionId: CURRENT, inspector: true })
  await h.runSessions('')
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Current session'), 'the roster titles paint')

  await waitUntil(() => h.facts.inspectorSources.length === 1, 'the initial typed row reaches the owner')
  const first = h.facts.inspectorSources[0]!
  await waitUntil(() => first.reads === 1, 'the initial source performs its one read')
  first.resolveNext(inspectorCut(CURRENT, 1))
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  await waitUntil(() => h.facts.inspectorSources.at(-1)?.sessionId === OTHER, 'OTHER reaches the owner')
  const other = h.facts.inspectorSources.at(-1)!
  await waitUntil(() => other.reads === 1, 'OTHER performs its one read')
  // Move on WHILE OTHER's read is held: THIRD becomes the latest intent but the
  // owner's ONE physical slot still belongs to OTHER.
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  await waitUntil(() => h.facts.inspectorSources.at(-1)?.sessionId === THIRD, 'THIRD reaches the owner')
  const third = h.facts.inspectorSources.at(-1)!
  // Resolve the superseded OTHER cut AFTER THIRD became current: its promise is
  // still held but its identity is stale, so it must never repaint THIRD.
  other.resolveNext(inspectorCut(OTHER, 99))
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Turns 99'),
    'the held superseded cut paints nowhere while the newer target is still held')
  await waitUntil(() => third.reads === 1, 'the latest intent starts the one trailing read')
  third.resolveNext(inspectorCut(THIRD, 2))
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Turns 2'), 'the latest cut paints its visible facts')
  assert.ok(!h.view().includes('Turns 99'), 'a held earlier cut never paints on the newer target')

  // F2 opens the SAME id's read-only page without a second source or read.
  const sources = h.facts.inspectorSources.length
  const reads = third.reads
  h.vt.sendInput('\x1bOQ')
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Session Inspector'), 'F2 opens the full Inspector page')
  assert.equal(h.facts.inspectorSources.length, sources, 'the page reuses the SAME admitted source')
  assert.equal(third.reads, reads, 'opening the page starts no second read')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  await waitUntil(() => /^> .*Third session/m.test(h.view()), 'Back restores the same typed list selection')
  assert.equal(h.facts.inspectorSources.length, sources, 'returning to the list reopens no source either')
})

test('chooser explicit Use and Verify activate once on no-owner Remote, while ordinary Browser Add and Close create zero Sessions', async () => {
  const activations: Array<{ trigger: string; intent: unknown }> = []
  const owner = createWorkspaceNextIntentOwner('/launch', 'manual')
  const h = harness({
    backendKind: 'remote',
    workspaceNextIntent: owner,
    activateFirstSession: (trigger) => {
      activations.push({ trigger, intent: owner.snapshot().intent })
      return {
        promise: Promise.resolve({ kind: 'ready' as const, scope: {} as never }),
        trigger,
        targetRevision: owner.snapshot().revision,
      }
    },
    agents: {
      resolveWorkspace: (async (intent: { kind: string; path?: string; workspaceId?: string }) => ({
        workspaceId: intent.workspaceId ?? 'ws-verified',
        path: intent.path ?? '/host/verified',
      })) as never,
    },
  })
  try {
    // 1. Chooser mode (`addDirectory: true`): Enter on a confirmed Folder row activates once and closes chooser.
    await h.openSessionBrowser({ scope: 'all', addDirectory: true })
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-a', path: '/ws/a', title: 'alpha', sessionIds: [] },
      { workspaceId: 'ws-b', path: '/ws/b', title: 'beta', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('alpha'), 'chooser lists the official Workspaces')
    // Home -> root Add row; Down -> alpha; Enter -> explicit Use.
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => activations.length === 1, 'chooser Enter activates once')
    assert.equal(activations[0]!.trigger, 'use')
    assert.deepEqual(activations[0]!.intent, { kind: 'workspace-id', workspaceId: 'ws-a' })
    await waitUntil(() => !h.view().includes('Choose workspace'), 'chooser closes after explicit Use')

    // 2. Chooser mode (`addDirectory: true`): Add & Verify succeeds -> activates once and closes chooser.
    await h.openSessionBrowser({ scope: 'all', addDirectory: true })
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-a', path: '/ws/a', title: 'alpha', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('Add directory'), 'chooser renders Add directory')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    h.vt.sendInput('/host/verified')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => activations.length === 2, 'chooser Verify activates once')
    assert.equal(activations[1]!.trigger, 'use')
    assert.deepEqual(activations[1]!.intent, { kind: 'workspace-id', workspaceId: 'ws-verified' })
    await waitUntil(() => !h.view().includes('Choose workspace'), 'chooser closes after successful Verify')

    // 3. Ordinary Browser mode: Add & Verify and Close trigger zero activations.
    await h.openSessionBrowser({ scope: 'all' })
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-a', path: '/ws/a', title: 'alpha', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('Add directory'), 'ordinary Browser renders Add directory')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    h.vt.sendInput('/host/ordinary')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => h.view().includes('Directory added: /host/ordinary'), 'ordinary Add commits next-intent only')
    h.vt.sendInput('\x1b')
    await waitUntil(() => !h.view().includes('Sessions ·'), 'Esc closes ordinary Browser')
    assert.equal(activations.length, 2, 'ordinary Browser Add and Close never trigger activation')
  } finally {
    h.close()
  }
})

test('live-session Add/Use only updates next-intent without triggering first-session activation', async () => {
  const activations: string[] = []
  const owner = createWorkspaceNextIntentOwner('/launch', 'manual')
  const h = harness({
    backendKind: 'remote',
    currentSessionId: CURRENT,
    workspaceNextIntent: owner,
    agents: {
      resolveWorkspace: (async (intent: { kind: string; path?: string; workspaceId?: string }) => ({
        workspaceId: intent.workspaceId ?? 'ws-added-live',
        path: intent.path ?? '/host/added-live',
      })) as never,
    },
    activateFirstSession: (trigger) => {
      activations.push(trigger)
      return {
        promise: Promise.resolve({ kind: 'ready' as const, scope: {} as never }),
        trigger,
        targetRevision: owner.snapshot().revision,
      }
    },
  })
  try {
    await h.openSessionBrowser({ scope: 'all', initialDirectoryEntry: true })
    await h.vt.waitForRender()
    h.facts.handles[0]!.push(baseline(
      { workspaceId: 'ws-other', path: '/ws/other', title: 'other', sessionIds: [] },
    ))
    await waitUntil(() => h.view().includes('Add directory'), 'live Browser renders Add directory')
    h.vt.sendInput('\x1b[H')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await h.vt.waitForRender()
    h.vt.sendInput('/host/added-live')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitUntil(() => {
      const intent = owner.snapshot().intent
      return intent?.kind === 'workspace-id' && intent.workspaceId === 'ws-added-live'
    }, 'live Add updates next-intent')
    assert.deepEqual(activations, [], 'live-session Add never triggers first-session activation')
  } finally {
    h.close()
  }
})

test('the real /sessions assembly forwards onLoadMoreSearch through the lease and stops after close', async () => {
  const searchCalls: Array<{
    readonly query: string
    readonly archived?: import('@deepseek-ai/dsh-api-session-controller/client').SessionSearchArchived
    readonly options?: import('../../src/runtime/session-reader-port.ts').SessionContentSearchRequestOptions
  }> = []
  let page = 0
  const h = harness({
    currentSessionId: CURRENT,
    rows: [row(CURRENT, 3_000), row(OTHER, 2_000), row(THIRD, 1_000), row('session-fourth', 500)],
    searchStream: async function* (query, _signal, archived, options) {
      searchCalls.push({
        query,
        ...(archived === undefined ? {} : { archived }),
        ...(options === undefined ? {} : { options }),
      })
      page += 1
      if (page === 1) {
        yield {
          type: 'matches',
          items: [
            { sessionId: OTHER, snippet: 'first page needle' },
            { sessionId: THIRD, snippet: 'second page needle' },
          ],
        }
        yield { type: 'done', available: true, hasMore: true, complete: true }
        return
      }
      yield {
        type: 'matches',
        items: [{ sessionId: 'session-fourth', snippet: 'third page needle' }],
      }
      yield { type: 'done', available: true, hasMore: false, complete: true }
    },
  })
  let captured: Parameters<TuiApp['openSessionWorkspace']>[0] | undefined
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    captured = options
    return originalOpen.call(this, options)
  }
  try {
    const result = await h.runSessions('needle')
    assert.equal(result.kind, 'success')
    await waitUntil(() => h.view().includes('first page needle') && h.view().includes('Refine for more'),
      'the accepted first search page paints from the real /sessions assembly')
    assert.ok(captured?.onLoadMoreSearch !== undefined,
      'the real PiTUI presentation forwards the ReadOwner onLoadMoreSearch option')
    assert.equal(searchCalls.length, 1)
    captured.onLoadMoreSearch()
    await waitUntil(() => searchCalls.length === 2 && h.view().includes('third page needle'),
      'the forwarded option reaches ReadOwner load-more and the second page paints')
    assert.deepEqual(searchCalls[1]?.options, {
      expanded: true,
      seen: [OTHER, THIRD],
      continuation: true,
    })
    assert.equal(h.view().includes('Refine for more'), false)

    for (let step = 0; step < 4; step += 1) {
      if (!h.view().includes('Sessions') && !h.view().includes('Search all workspaces')) break
      h.vt.sendInput('\x1b')
      await h.vt.waitForRender()
    }
    await waitUntil(() => !h.view().includes('Sessions') && !h.view().includes('Search all workspaces'),
      'the Session Workspace lease closes')
    const callsAfterClose = searchCalls.length
    captured.onLoadMoreSearch()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(searchCalls.length, callsAfterClose, 'the closed workspace handle issues no Load more RPC')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
    h.close()
  }
})
