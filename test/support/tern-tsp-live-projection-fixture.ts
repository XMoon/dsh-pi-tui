/** Shared mounted surface fixtures for transcript projection and Welcome/status composition. */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  concatBytes,
  connect,
  type Op,
  type SessionInput,
  type TermInput,
  type TermOutput,
} from '@stencil-hq/tern'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { TuiApp } from '../../src/tui-app.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import type { TranscriptMessage } from '../../src/domain/transcript/types.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import {
  createSessionPresentation,
  applyAssistantLiveInput,
  type SessionPresentation,
} from '../../src/app/surface/session-presentation.ts'
import {
  applyStreamingToolPreviewEvent,
  type StreamingToolPreview,
} from '../../src/app/surface/streaming-tool-preparing.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import type { PresentationReadSnapshot } from '../../src/runtime/presentation-read-port.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import {
  createSurfaceRuntime,
  type SurfaceRendererMount,
  type SurfaceRuntime,
} from '../../src/app/surface/runtime.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import type { AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import type { SubmissionPresentationItem } from '../../src/app/submission/presentation.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { installVirtualProcessTerminal } from './runner-harness.ts'
import { VirtualTerminal } from './virtual-terminal.ts'

export const SESSION_ID = 'session-live-pr2'
export const CHILD_ID = 'session-child-pr2'
/** The Remote-branch session id (the bounded-window hydration fixture). */
export const REMOTE_ID = 'remote-session-pr2'
const T0 = 1_700_000_000_000
const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

const SESSION = { id: SESSION_ID }
export const CHILD_SESSION = { id: CHILD_ID }

// ── Fixtures ───────────────────────────────────────────────────────────────

export function ev(type: string, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq: SessionSeq(seq), time: T0 + seq, data } as SessionEvent
}

export function userMessage(seq: number, id: string, text: string): SessionEvent {
  return ev('user/message', {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }, seq)
}

export function toolCall(seq: number, id: string, name: string, args: Record<string, unknown>): SessionEvent {
  return ev('tool/call', { turn: 1, step: 0, callId: ToolCallId(id), name, arguments: JSON.stringify(args) }, seq)
}

export function toolResult(seq: number, id: string, text: string): SessionEvent {
  return ev('tool/result', {
    turn: 1,
    step: 0,
    message: {
      id: MessageId(`result-${id}`),
      role: 'tool',
      toolCallId: ToolCallId(id),
      content: [{ type: 'text', text }],
      source: { kind: 'tool', callId: ToolCallId(id) },
    },
  }, seq)
}

/** One settled assistant message (the hydrated cold-log shape). */
export function assistantMessage(seq: number, id: string, text: string): SessionEvent {
  return ev('assistant/message', {
    turn: 1,
    step: 0,
    message: {
      id: MessageId(id),
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    },
    stream: [],
    usage: { inputTokens: 1, outputTokens: 1 },
  }, seq)
}

/** One live main-session delta of the streaming assistant message. */
export function liveChunk(chunk: unknown, sessionId = SESSION_ID): AssistantLiveInput {
  return {
    kind: 'chunk',
    sessionId,
    attemptId: 'attempt-pr2',
    turn: 1,
    step: 0,
    time: T0 + 100,
    chunk,
  } as AssistantLiveInput
}

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

// ── The real mounted surface over a virtual PiTui terminal ──────────────────

interface ProjectionCommit {
  /** The exact array the production display seam handed to the renderer. */
  readonly messages: readonly TranscriptMessage[]
  /** The opaque production projection-source identity for that commit. */
  readonly sourceIdentity: object | undefined
}

interface Harness {
  readonly surface: SurfaceRuntime<SessionEvent>
  readonly app: TuiApp
  readonly vt: VirtualTerminal
  /** The CURRENT main fold (a session commit/rehydrate replaces it). */
  readonly folder: TranscriptFolder
  /** The ONE retained main window controller (`session-presentation.ts`). */
  readonly window: TranscriptWindowController
  /** Every commit the production display seam received, in order. */
  readonly commits: ProjectionCommit[]
  /** Every message array the mounted app was asked to commit, in order. */
  readonly committed: Array<readonly TranscriptMessage[]>
  viewChild(): TranscriptFolder
  exitChild(): void
  /** Replace the main fold under the SAME session id and re-bind the retained
   *  window controller (the session commit / cold rehydrate shape). */
  replaceMain(): void
  dispose(): void
}

/**
 * Mount the REAL `SurfaceRuntime` + `TuiApp` (over a `VirtualTerminal`) with the
 * production display seam recorded, and route through the real application
 * routing bodies.
 */
export function mountHarness(options: {
  /** PR3-A F10: a controllable pending subject (the own-input scroll guard). */
  readonly pending?: {
    readonly subjectId: string
    readonly echoes: () => readonly SubmissionPresentationItem[] | undefined
    readonly snapshot?: () => { readonly running: boolean; readonly items: readonly unknown[] } | undefined
  }
}): Harness {
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  let folder = new TranscriptFolder()
  const controller = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const commits: ProjectionCommit[] = []
  const committed: Array<readonly TranscriptMessage[]> = []
  let viewed: { id: string; folder: TranscriptFolder; window: TranscriptWindowController } | undefined
  let attached = true
  let currentAgent: object | undefined
  const agents = new Map<string, object>()
  const previews = new Map()
  const stats = { apply: () => {} }

  // The presentation target stays ONE object whose fold/window are LIVE reads:
  // a session commit or cold rehydrate replaces the folder instance underneath
  // it and re-binds the ONE retained window controller, exactly as
  // `session-presentation.ts` does.
  const mainPresentation = {
    folder: { apply: (events: readonly SessionEvent[]) => folder.apply(events) },
    stats,
    get window() { return controller },
    previews,
    applyToolPreview: () => {},
    refreshRecentPerformanceAvailability: () => {},
  }
  const childPresentation = () => ({
    id: viewed!.id,
    folder: { apply: (events: readonly SessionEvent[]) => viewed!.folder.apply(events) },
    stats,
    window: viewed!.window,
    previews,
    applyToolPreview: () => {},
    beginTurn: () => {},
    endTurn: () => {},
    refreshFooter: () => {},
  })

  const source: SurfaceEventRoutingSource<SessionEvent> = {
    isCleanedUp: () => false,
    isAttachedSession: session => attached
      && (session.id === SESSION_ID || (viewed !== undefined && session.id === viewed.id)),
    currentSessionId: () => SESSION_ID,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => mainPresentation,
    viewedChildId: () => viewed?.id,
    viewedChild: () => childPresentation(),
    mainFolder: () => folder,
    viewedChildFolder: () => viewed!.folder,
    pendingSubjectId: () => options.pending?.subjectId,
    pendingSnapshot: () => options.pending?.snapshot?.() as never,
    submissionEchoes: () => options.pending?.echoes(),
    queueTextOf: () => '',
    exitView: () => { viewed = undefined },
    refreshStatusCheap: () => {},
    refreshStatusAndWelcome: () => {},
    refreshWorkspaceFacts: () => {},
    applyGoalChange: () => {},
    sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false,
    settleLocalSubmitAck: () => {},
    markSubmitLatency: () => {},
    observeDurableSubmission: () => {},
    observeDirectPendingSubmissionEvent: () => false,
    markContextDirty: () => {},
    refreshContextMeasurement: () => {},
    currentWorkingFromLog: () => false,
    flushTurn: () => {},
    registeredAgentIs: (sessionId, agent) => agent === agents.get(sessionId),
    isCurrentOwnerAgent: agent => currentAgent === agent,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: sessionId => agents.get(sessionId),
    applyViewedChildAssistantInput: input => viewed!.folder.applyLiveInput(input),
    applyMainAssistantInput: input => folder.applyLiveInput(input),
  }

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    mainProgressAuthority: 'local-events',
    notificationMethod: undefined,
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  surface.attachEventRouting(source)
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised by this test')) },
    readImage: () => Promise.reject(new Error('not exercised by this test')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: SESSION_ID, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })

  // Instrument the PRODUCTION display seam at its own boundary: this is the
  // opaque source token the renderer is scoped by, captured before the PiTui
  // adapter (which ignores it) forwards the messages to the mounted app.
  const display = surface.display
  const originalSeamSetTranscript = display.setTranscript
  display.setTranscript = (...args: Parameters<typeof originalSeamSetTranscript>) => {
    commits.push({ messages: args[0], sourceIdentity: args[5] })
    return originalSeamSetTranscript.apply(display, args)
  }

  // Instrument the MOUNTED production method (never a reimplementation): the
  // seam's messages must be the exact array this call received.
  const app = surface.app
  const prototype = Object.getPrototypeOf(app) as { setTranscript: TuiApp['setTranscript'] }
  const originalSetTranscript = prototype.setTranscript
  app.setTranscript = (...args: Parameters<TuiApp['setTranscript']>) => {
    committed.push(args[0])
    return originalSetTranscript.call(app, ...args)
  }

  return {
    surface,
    app,
    vt,
    get folder() { return folder },
    get window() { return controller },
    commits,
    committed,
    viewChild() {
      const child = new TranscriptFolder()
      viewed = { id: CHILD_ID, folder: child, window: new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 }) }
      return child
    },
    exitChild() { viewed = undefined },
    replaceMain() {
      // `session-presentation.ts` replaces the FOLD and re-binds the ONE
      // retained window controller (`windowController.setTurns(...)`); the
      // controller instance is never swapped within one subject.
      folder = new TranscriptFolder()
      controller.setTurns(folder.groupedTurns())
    },
    dispose() {
      display.setTranscript = originalSeamSetTranscript
      surface.dispose()
      restoreTerminal()
    },
  }
}

/** Route one durable event of the main session through the REAL routing. */
export function route(harness: Harness, event: SessionEvent): void {
  harness.surface.routeSessionEvent(SESSION, event)
}

/** Whether one projection carries a user row with exactly this text. */
export function hasUserText(messages: readonly TranscriptMessage[], text: string): boolean {
  return messages.some(message => message.kind === 'user' && message.text === text)
}

// ── The real TSP sink: a scripted Tern pane ─────────────────────────────────

class FakeInput extends EventEmitter implements TermInput {
  readonly isTTY: boolean
  isRaw = false
  readonly raw: boolean[] = []
  readonly received: string[] = []

  constructor(isTTY = true) {
    super()
    this.isTTY = isTTY
    this.on('data', (bytes: Uint8Array) => { this.received.push(DECODER.decode(bytes)) })
  }

  setRawMode(mode: boolean): void {
    this.isRaw = mode
    this.raw.push(mode)
  }

  type(text: string): void {
    this.emit('data', ENCODER.encode(text))
  }
}

class FakeOutput implements TermOutput {
  readonly isTTY = true
  readonly columns = 100
  readonly chunks: Uint8Array[] = []
  onWrite: ((bytes: Uint8Array) => void) | undefined

  write(data: Uint8Array | string): boolean {
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    this.chunks.push(bytes)
    this.onWrite?.(bytes)
    return true
  }

  text(): string {
    return DECODER.decode(concatBytes(this.chunks))
  }
}

/** The `hello` reply a supported Tern pane sends (same frame shape PR1 used). */
const HELLO = {
  r: 'hello',
  v: 1,
  term: 'tern',
  ver: '0.6.2',
  kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool'],
  features: ['flow', 'styles'],
  apc: 65536,
  credits: 2,
  cols: 120,
  cell: { w: 8, h: 17 },
  dark: true,
  reduceMotion: false,
  hour12: false,
}

interface WireFrame {
  readonly sf: string
  readonly s: number
  readonly ops: readonly Op[]
}

/** Every frame (`f`) message in one write, in order. */
function decodeFrames(text: string): WireFrame[] {
  const frames: WireFrame[] = []
  for (const match of text.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
    frames.push(JSON.parse(match[1]!) as WireFrame)
  }
  return frames
}

class ScriptedTern {
  readonly input = new FakeInput()
  readonly output = new FakeOutput()
  /** Every frame the SDK wrote, decoded from the wire. */
  readonly frames: WireFrame[] = []
  /** The capability reply this pane answers the SDK's probe with. */
  readonly hello: unknown

  constructor(hello: unknown = HELLO) {
    this.hello = hello
    this.output.onWrite = bytes => {
      const text = DECODER.decode(bytes)
      if (text.includes('\u001b[c')) {
        // The official capability probe: answer as a supported Tern pane.
        setTimeout(() => this.input.type(`\u001b_tsp;r;${JSON.stringify(this.hello)}\u001b\\\u001b[?62;52;c`), 1)
        return
      }
      for (const frame of decodeFrames(text)) {
        this.frames.push(frame)
        // A real pane acks each frame it drew: credit flow control allows at
        // most `credits` unacknowledged frames ahead.
        setTimeout(() => this.input.type(
          `\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`,
        ), 0)
      }
    }
  }
}

/** Open the real SDK surface on the scripted pane (an isolated tty owner). */
async function openTern(tern: ScriptedTern) {
  const session = await connect({ env: {}, input: tern.input, output: tern.output, exitHooks: false, timeout: 500 })
  assert.ok(session !== null, 'the scripted pane is accepted by the shipped SDK')
  return { session, surface: session.open({ mode: 'inline' }) }
}

/** Let queued input (handshake, acks) and the SDK's pumps settle. */
export async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setTimeout(resolve, 2))
}

/** Wait past the surface's ONE 50 ms repaint coalescing window. */
export async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 80))
}

// ── P2-01 / P2-07: the REAL SessionPresentation hydration paths ─────────────

interface PresentationHarness {
  readonly surface: SurfaceRuntime<SessionEvent>
  readonly presentation: SessionPresentation<SessionEvent>
  readonly app: TuiApp
  readonly vt: VirtualTerminal
  readonly commits: ProjectionCommit[]
  readonly committed: Array<readonly TranscriptMessage[]>
  /** Replace the Remote reader's CURRENT window with its real event range. */
  setWindow(events: readonly SessionEvent[], hasMore: boolean): void
  /** Flip the ownership-generation fence the Remote commit is checked against. */
  setCurrent(value: boolean): void
  /** Run `fn` while the NEXT Remote read is pending (fence captured, commit not run). */
  onMidRead(fn: (() => void) | undefined): void
  /** The production Direct cold hydration (`initLiveSession`). */
  initDirect(events: readonly SessionEvent[]): Promise<void>
  /** The production Remote cold hydration (`initLiveRemoteSession`). */
  initRemote(): Promise<void>
  /** The production Remote rehydrate after an older-history page (`rehydrateFromWindow`). */
  rehydrate(): Promise<void>
  mainFolder(): TranscriptFolder
  mainWindow(): TranscriptWindowController
  /** How many times the production fold was asked for a window (the ONE
   *  projection call of each repaint; no second projection may be added). */
  windowCalls(): number
  dispose(): void
}

/**
 * Mount the REAL `SurfaceRuntime` + `TuiApp` over a REAL `SessionPresentation`:
 * the production hydration owns the main transcript fold and its repaint goes
 * through the same `repaintTarget()`/display seam. Only the runners'
 * capabilities (status/history/commands/viewer/diagnostics) and the Remote
 * reader snapshot are stand-ins.
 */
export function mountPresentationHarness(options: {
  readonly sessionId: string
}): PresentationHarness {
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  const commits: ProjectionCommit[] = []
  const committed: Array<readonly TranscriptMessage[]> = []
  let window: PresentationReadSnapshot | undefined
  let current = true
  let midRead: (() => void) | undefined
  const liveTransportToken: unknown = { generation: 1 }
  // Count the production fold's projection calls: every repaint projects ONCE
  // through `folder.window()`, and no second projection may be added.
  const folderPrototype = TranscriptFolder.prototype as unknown as {
    window: (...args: never[]) => unknown
  }
  const originalFolderWindow = folderPrototype.window
  let windowCalls = 0
  folderPrototype.window = function (this: unknown, ...args: never[]): unknown {
    windowCalls += 1
    return originalFolderWindow.apply(this, args)
  }

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    mainProgressAuthority: 'local-events',
    notificationMethod: undefined,
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })

  const noop = (): void => {}
  const diag = { info: noop, warn: noop, error: noop, debug: noop, dispose: noop } as unknown as Diag
  const presentation = createSessionPresentation<SessionEvent>({
    surface,
    diag,
    summaryKeys: toolSummaryKeys,
    isCleanedUp: () => false,
    refreshStatusCheap: noop,
    folds: { title: () => undefined },
    direct: {
      installModelSelection: noop,
      assistantStreamBaselineFor: () => [],
      planActive: () => false,
      effectiveCwd: (agent) => agent.session.header.cwd,
    },
    status: {
      setGoalText: noop,
      refresh: noop,
      refreshTerminalTitle: noop,
      refreshTerminalCwd: noop,
      updateWelcomeCard: noop,
      scheduleInitialMeasurement: noop, markContextDirty: noop, refreshContextMeasurement: noop,
    },
    history: {
      rememberCwd: noop, currentCwd: () => '/tmp', records: () => [], setLastContent: noop,
      readSessionRecall: async () => ({ entries: [], writeIds: [] }),
    },
    currentness: { captureGeneration: () => 0, isStillCurrent: () => true },
    commands: { register: noop },
    submission: { clearPending: noop },
    viewer: { resetAutoPop: noop, teardownForSessionSwap: noop },
    remote: {
      read: async () => {
        // Resolve on a later microtask so a mid-read hook can move the ownership
        // generation between the fence capture (before the await) and the commit.
        if (midRead !== undefined) {
          const hook = midRead
          midRead = undefined
          await Promise.resolve()
          hook()
        }
        return window
      },
      running: () => false,
      plan: () => ({ active: false, pending: false }),
      facts: () => ({}),
      captureTransportToken: () => liveTransportToken,
      isTransportTokenCurrent: (_sessionId, token) => Object.is(token, liveTransportToken),
      isStillCurrent: () => current,
      // S3-R0: the widened-window commit is valid only while the official window
      // still IS the revision the reader returned (this harness models a
      // current window; the staleness cases are driven by the fences above).
      windowRefoldProof: (_sessionId: string, revision: number) => ({
        generation: 1,
        binding: liveTransportToken,
        revision,
      }),
    },
  })

  const source: SurfaceEventRoutingSource<SessionEvent> = {
    isCleanedUp: () => false,
    isAttachedSession: session => session.id === options.sessionId,
    currentSessionId: () => options.sessionId,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => presentation.main,
    viewedChildId: () => undefined,
    viewedChild: () => { throw new Error('the presentation fixture has no child viewer') },
    mainFolder: () => presentation.mainFolder(),
    viewedChildFolder: () => { throw new Error('the presentation fixture has no child viewer') },
    pendingSubjectId: () => undefined,
    pendingSnapshot: () => undefined,
    submissionEchoes: () => undefined,
    queueTextOf: () => '',
    exitView: noop,
    refreshStatusCheap: noop,
    refreshStatusAndWelcome: noop,
    refreshWorkspaceFacts: noop,
    applyGoalChange: noop,
    sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false,
    settleLocalSubmitAck: noop,
    markSubmitLatency: noop,
    observeDurableSubmission: noop,
    observeDirectPendingSubmissionEvent: () => false,
    markContextDirty: noop,
    refreshContextMeasurement: noop,
    currentWorkingFromLog: () => false,
    flushTurn: noop,
    registeredAgentIs: () => false,
    isCurrentOwnerAgent: () => false,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: noop,
    setViewedQueueAgent: noop,
    agentForSession: () => undefined,
    applyViewedChildAssistantInput: noop,
    applyMainAssistantInput: noop,
  }
  surface.attachEventRouting(source)
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised by this test')) },
    readImage: () => Promise.reject(new Error('not exercised by this test')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: options.sessionId, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })

  // The PRODUCTION display seam boundary: the source token the renderer is
  // scoped by, captured before the PiTui adapter forwards the messages.
  const display = surface.display
  const originalSeamSetTranscript = display.setTranscript
  display.setTranscript = (...args: Parameters<typeof originalSeamSetTranscript>) => {
    commits.push({ messages: args[0], sourceIdentity: args[5] })
    return originalSeamSetTranscript.apply(display, args)
  }

  const app = surface.app
  const prototype = Object.getPrototypeOf(app) as { setTranscript: TuiApp['setTranscript'] }
  const originalSetTranscript = prototype.setTranscript
  app.setTranscript = (...args: Parameters<TuiApp['setTranscript']>) => {
    committed.push(args[0])
    return originalSetTranscript.call(app, ...args)
  }

  return {
    surface,
    presentation,
    app,
    vt,
    commits,
    committed,
    setWindow(events, hasMore) {
      window = Object.freeze({
        sessionId: options.sessionId,
        durableEvents: Object.freeze([...events]),
        liveInputs: Object.freeze([] as readonly AssistantLiveInput[]),
        revision: 1,
        coverage: 'bounded',
        hasMore,
        loadingOlder: false,
        openState: 'open',
      })
    },
    setCurrent(value) { current = value },
    onMidRead(fn) { midRead = fn },
    async initDirect(events) {
      await presentation.initLiveSession({
        session: { id: options.sessionId, header: { cwd: '/tmp' }, snapshotEvents: () => events },
      })
    },
    async initRemote() { await presentation.initLiveRemoteSession(options.sessionId) },
    async rehydrate() { await presentation.rehydrateFromWindow(options.sessionId) },
    mainFolder: () => presentation.mainFolder(),
    mainWindow: () => presentation.mainWindow(),
    windowCalls: () => windowCalls,
    dispose() {
      display.setTranscript = originalSeamSetTranscript
      folderPrototype.window = originalFolderWindow
      surface.dispose()
      restoreTerminal()
    },
  }
}

// ── PR-B3: the live Preparing projection reaches the MOUNTED TSP renderer ─────
//
// This is the application-level chain of the Preparing rows: an official-shaped
// `tool-call-delta` arrives on the live assistant-stream seam, the PRODUCTION
// preview owner extracts the name/summary/bytes, the surface's ONE repaint
// hands the snapshot to the display seam, and the MOUNTED TSP renderer emits
// the native row on the real wire. Nothing here injects a pre-decided
// "attached" flag or a pre-rendered node.

/** The scripted pane's capability reply, with the native kinds this lane uses. */
const PREPARING_HELLO = {
  ...HELLO,
  kinds: [...HELLO.kinds, 'row', 'text'],
}

export interface PreparingHarness {
  readonly surface: SurfaceRuntime<SessionEvent>
  readonly tern: ScriptedTern
  /** The PRODUCTION preview map the surface reads. */
  readonly previews: Map<string, StreamingToolPreview>
  /**
   * The eligibility argument each commit carried, in commit order. Recorded by
   * wrapping the PRODUCTION consumer's own `setTranscript` (the mounted
   * renderer's seam) and calling the saved unbound original through the
   * instance, so the witness is the argument the surface really committed —
   * not a guess from the painted sink, which the renderer's own content veto
   * can also explain.
   */
  readonly committedEligibilities: Array<'sessionless' | 'blank-session' | 'hidden' | undefined>
  /** The ONE bounded display-window controller of the main subject. Exposed so
   *  a case can re-select the window and prove the Welcome eligibility does not
   *  read it (the eligibility reads the fold's OWN turn facts). */
  readonly window: TranscriptWindowController
  /** Mount a viewed child as the display subject (the Welcome D W07 switch). */
  viewChild(): TranscriptFolder
  /** Leave the viewed child and return to the main subject. */
  exitChild(): void
  route(event: SessionEvent): void
  /** The live Agent object of the main session (the identity the stream carries). */
  agent(): object
  /** Register a NEW live Agent for the main session (the owner's replacement). */
  replaceAgent(): object
  /** Retire the live Agent (the registry no longer knows it). */
  retireAgent(): void
  dispose(): Promise<void>
}

/**
 * Mount the REAL `SurfaceRuntime` over the REAL TSP renderer (the shipped SDK
 * connect on a scripted pane) with the PRODUCTION preview owner wired in: the
 * live assistant input folds through `applyAssistantLiveInput` and the durable
 * events clear the map through `applyStreamingToolPreviewEvent`.
 *
 * TSP-7 Welcome D: `sessionBlank` injects the SAME read-only port the
 * production composition binds (`backend.sessionReader.blank`) into the real
 * `createSurfaceRuntime`; the fold, the window, the subject selection, the
 * repaint and the mounted renderer stay the production ones. Absent, the
 * composition has no Welcome consumer at all — the PiTui/older shape, where a
 * repaint carries no eligibility argument.
 */
export async function mountPreparingHarness(welcome: {
  readonly sessionBlank?: (sessionId: string) => boolean | undefined
  /** Advertise `el` so the mounted renderer takes the styled Welcome path. */
  readonly nativeEl?: boolean
  /**
   * The bounded display window's turn count. The Welcome eligibility NEVER
   * reads it (it reads the fold's OWN turn facts — the grouped index and the
   * activity map), so a case can shrink the window under a longer history and
   * prove the two are not the same fact.
   */
  readonly windowTurns?: number
} = {}): Promise<PreparingHarness> {
  const tern = new ScriptedTern(welcome.nativeEl === true
    ? { ...PREPARING_HELLO, kinds: [...PREPARING_HELLO.kinds, 'el'] }
    : PREPARING_HELLO)
  const { session } = await openTern(tern)
  const folder = new TranscriptFolder()
  const stats = new StatsFolder()
  const controller = new TranscriptWindowController({ windowTurns: welcome.windowTurns ?? 20, stepTurns: 10 })
  const previews = new Map<string, StreamingToolPreview>()
  /** The live Agent registry: the identity the assistant stream carries. */
  const agents = new Map<string, object>()
  let currentAgent: object | undefined
  const registerAgent = (agent: object): object => {
    agents.set(SESSION_ID, agent)
    currentAgent = agent
    return agent
  }
  // A MOUNTABLE viewed child, in the exact shape the production routing source
  // exposes (the same pattern as this file's first harness).
  let viewed: { id: string; folder: TranscriptFolder; window: TranscriptWindowController } | undefined
  const childPresentation = () => ({
    id: viewed!.id,
    folder: { apply: (events: readonly SessionEvent[]) => viewed!.folder.apply(events) },
    stats: { apply: () => {} },
    window: viewed!.window,
    previews,
    applyToolPreview: () => {},
    beginTurn: () => {},
    endTurn: () => {},
    refreshFooter: () => {},
  })

  const source: SurfaceEventRoutingSource<SessionEvent> = {
    isCleanedUp: () => false,
    isAttachedSession: session => session.id === SESSION_ID,
    currentSessionId: () => SESSION_ID,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({
      folder: { apply: (events: readonly SessionEvent[]) => folder.apply(events) },
      stats: { apply: (events: readonly SessionEvent[]) => stats.apply(events) },
      get window() { return controller },
      previews,
      // The PRODUCTION clear path: a formal tool/call, a retry, an attempt and
      // the step/turn boundaries all clear the map here.
      applyToolPreview: event => applyStreamingToolPreviewEvent(previews, event),
      refreshRecentPerformanceAvailability: () => {},
    }),
    viewedChildId: () => viewed?.id,
    viewedChild: () => childPresentation(),
    mainFolder: () => folder,
    viewedChildFolder: () => viewed!.folder,
    pendingSubjectId: () => undefined,
    pendingSnapshot: () => undefined,
    submissionEchoes: () => undefined,
    queueTextOf: () => '',
    exitView: () => {},
    refreshStatusCheap: () => {},
    refreshStatusAndWelcome: () => {},
    refreshWorkspaceFacts: () => {},
    applyGoalChange: () => {},
    sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false,
    settleLocalSubmitAck: () => {},
    markSubmitLatency: () => {},
    observeDurableSubmission: () => {},
    observeDirectPendingSubmissionEvent: () => false,
    markContextDirty: () => {},
    refreshContextMeasurement: () => {},
    currentWorkingFromLog: () => false,
    flushTurn: () => {},
    // The PRODUCTION identity facts: the registry knows the live Agent object
    // and the surface knows which object owns the main session.
    registeredAgentIs: (sessionId, agent) => agent === agents.get(sessionId),
    isCurrentOwnerAgent: agent => currentAgent === agent,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: sessionId => agents.get(sessionId),
    applyViewedChildAssistantInput: input => {
      if (viewed === undefined) throw new Error('no viewer in this harness')
      viewed.folder.applyLiveInput(input)
    },
    // The PRODUCTION live path: the preview owner sees the SAME official
    // chunk the transcript fold sees.
    applyMainAssistantInput: input => applyAssistantLiveInput(folder, stats, previews, input, toolSummaryKeys),
  }

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
    ...(welcome.sessionBlank === undefined ? {} : { welcomeSessionBlank: welcome.sessionBlank }),
  })
  surface.attachEventRouting(source)

  let mountedRenderer: TspRenderer | undefined
  const renderer: SurfaceRendererMount = {
    mount: (binding, statusReader) => {
      mountedRenderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit: () => {} })
      // TSP-7 PR-A: the status reader is bound BEFORE the image binding, like
      // the production mount — a renderer that fails its image bind still
      // releases through the existing path.
      mountedRenderer.bindStatusReader(statusReader)
      // PR-C: the mount hands the renderer the ONE image binding of this
      // surface — the fake mount installs it, it never fakes success.
      mountedRenderer.bindImages(binding)
      return mountedRenderer
    },
    releaseUnmounted: async () => { await mountedRenderer?.dispose() },
  }
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    renderer,
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised by this test')) },
    readImage: () => Promise.reject(new Error('not exercised by this test')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: SESSION_ID, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })

  const agent = registerAgent({ session: { id: SESSION_ID } })
  // The eligibility witness: patch the consumer instance the mount created and
  // keep passing every argument through unchanged.
  const committedEligibilities: Array<'sessionless' | 'blank-session' | 'hidden' | undefined> = []
  const consumer = mountedRenderer!
  const originalSetTranscript = consumer.display.setTranscript
  consumer.display.setTranscript = ((...args: Parameters<typeof originalSetTranscript>) => {
    committedEligibilities.push(args[6])
    return originalSetTranscript.apply(consumer.display, args)
  }) as typeof originalSetTranscript

  return {
    surface,
    tern,
    previews,
    window: controller,
    committedEligibilities,
    viewChild() {
      const child = new TranscriptFolder()
      viewed = { id: CHILD_ID, folder: child, window: new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 }) }
      return child
    },
    exitChild() { viewed = undefined },
    route(event) { surface.routeSessionEvent({ id: SESSION_ID }, event) },
    agent: () => agent,
    replaceAgent: () => registerAgent({ session: { id: SESSION_ID } }),
    retireAgent() {
      agents.delete(SESSION_ID)
      currentAgent = undefined
    },
    async dispose() {
      surface.dispose()
      await surface.whenRendererReleased()
      await session.close()
    },
  }
}

/** The live node map the pane's frames fold to right now (`add`/`del`/`set`/`text`). */
function foldLiveNodes(wire: string): Map<string, { k: string; p: Record<string, unknown>; childIds: string[] }> {
  interface WireNode { id: string; k: string; p?: Record<string, unknown>; c?: WireNode[] }
  const nodes = new Map<string, { k: string; p: Record<string, unknown>; childIds: string[] }>()
  const visit = (node: WireNode): void => {
    nodes.set(node.id, { k: node.k, p: node.p ?? {}, childIds: (node.c ?? []).map(child => child.id) })
    for (const child of node.c ?? []) visit(child)
  }
  for (const match of wire.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
    const frame = JSON.parse(match[1]!) as { ops: unknown[][] }
    for (const op of frame.ops) {
      if (op[0] === 'add') {
        const node = op[4] as WireNode | null | undefined
        if (node === undefined || node === null) continue
        visit(node)
        // A child added UNDER an already-live parent joins that parent's child
        // list, or a later subtree `del` would leave it behind as a phantom.
        const parentId = String(op[2])
        const parent = nodes.get(parentId)
        if (parent !== undefined && !parent.childIds.includes(node.id)) parent.childIds.push(node.id)
      } else if (op[0] === 'del') {
        const doomed = new Set<string>()
        const collect = (id: string): void => {
          if (doomed.has(id)) return
          doomed.add(id)
          for (const child of nodes.get(id)?.childIds ?? []) collect(child)
        }
        collect(op[1] as string)
        for (const id of doomed) nodes.delete(id)
      } else if (op[0] === 'set') {
        const id = op[1] as string
        const existing = nodes.get(id)
        if (existing !== undefined) nodes.set(id, { ...existing, p: { ...existing.p, ...(op[2] as object) } })
      } else if (op[0] === 'text') {
        const id = op[1] as string
        const existing = nodes.get(id)
        if (existing === undefined) continue
        const before = typeof existing.p['text'] === 'string' ? existing.p['text'] : ''
        const value = op[3] as string
        nodes.set(id, { ...existing, p: { ...existing.p, text: op[2] === 'append' ? before + value : value } })
      }
    }
  }
  return nodes
}

/** The native row nodes the wire currently shows, with their visible text. */
export function wirePreparingRows(wire: string): { id: string; text: string }[] {
  const nodes = foldLiveNodes(wire)
  const rows: { id: string; text: string }[] = []
  for (const [id, node] of nodes) {
    if (node.k !== 'row') continue
    rows.push({ id, text: node.childIds.map(child => String(nodes.get(child)?.p['text'] ?? '')).join('') })
  }
  return rows
}

/** Every node id the wire currently shows (the LIVE set, never the history). */
export function liveWireIds(wire: string): string[] {
  return [...foldLiveNodes(wire).keys()]
}

/** The official-shaped live tool-call delta of one streaming tool call. */
export function toolCallDelta(id: string, index: number, name: string | undefined, argumentsDelta: string): AssistantLiveInput {
  return liveChunk({
    type: 'tool-call-delta',
    id,
    index,
    ...(name === undefined ? {} : { name }),
    argumentsDelta,
  })
}

/**
 * Wait for a real fact ON THE WIRE, with the deadline the observation is
 * worth. The fact is the renderer's CURRENT state (a row is on the wire, a
 * row has left it), so a wait that never sees it FAILS the test instead of
 * passing on a blind window.
 */
export async function awaitWire(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

/** The Preparing rows the wire currently shows. */
export function wireRowCount(harness: PreparingHarness): number {
  return wirePreparingRows(harness.tern.output.text()).length
}

/**
 * The PRODUCTION Direct install's admission, in the shape the bootstrap wires
 * it (`src/app/bootstrap.ts`: `installAssistantStream({ isCurrentAgent, onInput })`):
 * the identity fence decides whether the input is forwarded AT ALL. The fence
 * is the production `surface.isCurrentAssistantAgent(agent)` — the very
 * predicate the install consults (`src/runtime/direct/assistant-stream-direct.ts`:
 * `if (deps.isCurrentAgent(agent)) deps.onInput(input)`) — so a retired
 * Agent's delta never reaches the preview owner.
 *
 * The install itself is not mounted here: it needs the Host event surface
 * (`ctx`), and this lane must not add a Host service or a fixture-only hook.
 * @returns whether the input was forwarded to the surface.
 */
export function deliverAssistantInput(
  harness: PreparingHarness,
  agent: object,
  input: AssistantLiveInput,
): boolean {
  if (!harness.surface.isCurrentAssistantAgent(agent)) return false
  harness.surface.applyAssistantInput(input)
  return true
}
