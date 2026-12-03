/**
 * Live transcript projection contract tests (Tern Surface Protocol).
 *
 * The chain under test is the PRODUCTION one:
 *
 *     realistic SessionEvent / AssistantLiveInput
 *       -> the REAL `routeSessionEvent` / `applyAssistantInput` routing bodies
 *       -> ONE real `TranscriptFolder` + `TranscriptWindowController`
 *       -> the REAL `SurfaceRuntime.repaintTarget()` projection glue
 *       -> the real mounted `TuiApp` (VirtualTerminal) committed the SAME array
 *       -> the production display seam's opaque projection-source identity
 *
 * STANDS-IN (never claimed as production): the runner-owned routing source
 * (the fold/window instances, the session facts and the status/preview sinks)
 * is a test fixture, exactly like `transcript-history-extension.test.ts`; the
 * TSP panes are scripted ttys that answer the official handshake and ack
 * frames under credit flow control. Nothing here is L5 (real Host wire) or L6
 * (a real pane running the app); see `docs/tsp/overview.md`.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-live-projection.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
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
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SESSION_ID = 'session-live-pr2'
const CHILD_ID = 'session-child-pr2'
/** The Remote-branch session id (the bounded-window hydration fixture). */
const REMOTE_ID = 'remote-session-pr2'
const T0 = 1_700_000_000_000
const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

const SESSION = { id: SESSION_ID }
const CHILD_SESSION = { id: CHILD_ID }

// ── Fixtures ───────────────────────────────────────────────────────────────

function ev(type: string, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq: SessionSeq(seq), time: T0 + seq, data } as SessionEvent
}

function userMessage(seq: number, id: string, text: string): SessionEvent {
  return ev('user/message', {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }, seq)
}

function toolCall(seq: number, id: string, name: string, args: Record<string, unknown>): SessionEvent {
  return ev('tool/call', { turn: 1, step: 0, callId: ToolCallId(id), name, arguments: JSON.stringify(args) }, seq)
}

function toolResult(seq: number, id: string, text: string): SessionEvent {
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
function assistantMessage(seq: number, id: string, text: string): SessionEvent {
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
function liveChunk(chunk: unknown, sessionId = SESSION_ID): AssistantLiveInput {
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
  readonly welcomeEligibility: unknown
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
  /** Hand the session over to another id WITHOUT touching the fold/window —
   *  the pre-hydration window of a session switch inside a commit. */
  handoverOwner(sessionId: string): void
  /** Install/replace the hook that runs inside the patched `setTranscript()`. */
  armCommitHook(fn: (() => void) | undefined): void
  dispose(): void
}

/**
 * Mount the REAL `SurfaceRuntime` + `TuiApp` (over a `VirtualTerminal`) with the
 * production display seam recorded, and route through the real application routing bodies.
 * `duringCommit` runs inside the patched `setTranscript()`, so a test can make
 * the commit itself switch the active subject (the re-entrancy case).
 */
function mountHarness(options: {
  readonly duringCommit?: () => void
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
  let ownerSessionId = SESSION_ID
  let commitHook = options.duringCommit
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
      && (session.id === ownerSessionId || (viewed !== undefined && session.id === viewed.id)),
    currentSessionId: () => ownerSessionId,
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
    commits.push({ messages: args[0], sourceIdentity: args[5], welcomeEligibility: args[6] })
    return originalSeamSetTranscript.apply(display, args)
  }

  // Instrument the MOUNTED production method (never a reimplementation): the
  // seam's messages must be the exact array this call received.
  const app = surface.app
  const prototype = Object.getPrototypeOf(app) as { setTranscript: TuiApp['setTranscript'] }
  const originalSetTranscript = prototype.setTranscript
  app.setTranscript = (...args: Parameters<TuiApp['setTranscript']>) => {
    committed.push(args[0])
    const result = originalSetTranscript.call(app, ...args)
    commitHook?.()
    return result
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
    handoverOwner(sessionId) { ownerSessionId = sessionId },
    armCommitHook(fn) { commitHook = fn },
    dispose() {
      display.setTranscript = originalSeamSetTranscript
      surface.dispose()
      restoreTerminal()
    },
  }
}

/** Route one durable event of the main session through the REAL routing. */
function route(harness: Harness, event: SessionEvent): void {
  harness.surface.routeSessionEvent(SESSION, event)
}

/** Whether one projection carries a user row with exactly this text. */
function hasUserText(messages: readonly TranscriptMessage[], text: string): boolean {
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
async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setTimeout(resolve, 2))
}

/** Wait past the surface's ONE 50 ms repaint coalescing window. */
async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 80))
}

// ── P2-04: the existing fences still decide ─────────────────────────────────

test('an event from a session the surface is not attached to commits nothing', async () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    harness.surface.paintNow()
    const baseline = harness.commits.length
    assert.equal(baseline, 1)

    // A stale/late event for another Session never reaches the fold AND never
    // schedules a repaint (asserted through the coalescing window, not a flag).
    const other = { id: 'session-other' }
    harness.surface.routeSessionEvent(other, userMessage(9, 'user-9', 'stale'))
    // A live delta for another Session is dropped by the neutral routing too.
    harness.surface.applyAssistantInput(liveChunk({ type: 'text-delta', index: 0, text: 'stale' }, 'session-other'))
    await flush()
    assert.equal(harness.commits.length, baseline, 'neither the foreign durable event nor its stream commits a projection')
    assert.equal(hasUserText(harness.folder.messages(), 'stale'), false, 'the foreign content never entered the fold')
  } finally {
    harness.dispose()
  }
})

// ── P2-05: main <-> viewed child ────────────────────────────────────────────

test('the viewed child and the main session each commit their own projection scope', () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    route(harness, userMessage(1, 'user-1', 'main prompt'))
    harness.surface.paintNow()
    assert.equal(harness.commits.length, 1)
    const mainIdentity = harness.commits[0]!.sourceIdentity
    assert.ok(mainIdentity !== undefined, 'the production seam carries an opaque source token')

    const child = harness.viewChild()
    harness.surface.routeSessionEvent(CHILD_SESSION, ev('turn/start', { turn: 1 }, 0))
    harness.surface.routeSessionEvent(CHILD_SESSION, userMessage(1, 'child-1', 'child prompt'))
    harness.surface.routeSessionEvent(CHILD_SESSION, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))

    const childCommits = harness.commits.slice(1)
    assert.ok(childCommits.length > 0, 'the viewed child committed while mounted')
    for (const commit of childCommits) {
      assert.equal(commit.sourceIdentity, childCommits[0]!.sourceIdentity, 'the child keeps one identity')
      assert.notEqual(commit.sourceIdentity, mainIdentity, 'the child scope is not the main scope')
      assert.notEqual(commit.sourceIdentity, child, 'the child fold itself is never the source token')
    }
    assert.ok(childCommits.some(commit => hasUserText(commit.messages, 'child prompt')))

    // A main-session event still folds into the MAIN transcript while the child
    // is displayed; the ACTIVE projection stays the child's (the displayed
    // subject owns the pane), exactly as the production selection does.
    route(harness, userMessage(4, 'user-4', 'main continues'))
    harness.surface.paintNow()
    assert.ok(hasUserText(harness.folder.messages(), 'main continues'),
      'the main fold kept updating behind the viewer')
    assert.equal(harness.commits.at(-1)!.sourceIdentity, childCommits[0]!.sourceIdentity,
      'the displayed subject still owns the pane')

    harness.exitChild()
    harness.surface.paintNow()
    const back = harness.commits.at(-1)!
    assert.equal(back.sourceIdentity, mainIdentity, 'the main fold keeps its identity across the viewer round trip')
    assert.ok(hasUserText(back.messages, 'main continues'), 'the main projection carries the hidden update')
  } finally {
    harness.dispose()
  }
})

// ── P2-06 / P2-07: a replaced fold under the SAME session id ────────────────

test('a replaced fold under the SAME session id is a new projection scope', () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    route(harness, userMessage(1, 'user-1', 'before the replacement'))
    harness.surface.paintNow()
    const before = harness.commits.at(-1)!
    const stale = harness.folder

    // A session commit / cold rehydrate replaces the fold while the Session id
    // stays the same (the ONE window controller is re-bound to the new fold).
    harness.replaceMain()
    assert.notEqual(harness.folder, stale, 'the fold instance really was replaced')

    route(harness, userMessage(1, 'user-1', 'after the replacement'))
    harness.surface.paintNow()
    const after = harness.commits.at(-1)!
    assert.notEqual(after.sourceIdentity, before.sourceIdentity,
      'the replaced source is a NEW scope: the same Session id is never the same view')
    assert.ok(hasUserText(after.messages, 'after the replacement'), 'the new fold commits its own window')
    assert.ok(!hasUserText(after.messages, 'before the replacement'), 'the new fold does not inherit the old window')

    // The replacement is stable and the stale fold receives nothing afterwards.
    route(harness, userMessage(2, 'user-2', 'later'))
    harness.surface.paintNow()
    assert.equal(harness.commits.at(-1)!.sourceIdentity, after.sourceIdentity, 'the new source keeps one identity')
    assert.equal(hasUserText(stale.messages(), 'later'), false, 'the replaced fold is no longer the projection source')
  } finally {
    harness.dispose()
  }
})

// ── P2-09: coalescing and the unchanged projection ──────────────────────────

test('coalesced repaints keep one commit per flush', async () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    route(harness, userMessage(1, 'user-1', 'one'))
    harness.surface.paintNow()
    assert.equal(harness.committed.length, 1)

    // Three durable events inside one flush window: the surface still commits
    // ONCE (the production 50 ms coalescing owns the schedule).
    route(harness, userMessage(4, 'user-4', 'two'))
    route(harness, toolCall(5, 'call-bash-1', 'bash', { command: 'true' }))
    route(harness, toolResult(6, 'call-bash-1', 'ok'))
    await flush()
    assert.equal(harness.committed.length, 2, 'the three events coalesced into one commit')
    assert.equal(harness.commits.length, 2, 'the production seam received exactly that one commit')

    // An explicit repaint of the unchanged projection is still ONE commit to
    // the mounted app (no second fold/window or hidden projection).
    harness.surface.paintNow()
    await flush()
    assert.equal(harness.committed.length, 3, 'the repaint committed again')
    assert.equal(harness.commits.length, 3, 'the repaint reached the production seam exactly once')
  } finally {
    harness.dispose()
  }
})

// ── P2-14: the product module boundary ──────────────────────────────────────

test('no product source outside the TSP renderer imports the TSP SDK', () => {
  const sources: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(?:ts|tsx|mts|cts)$/u.test(entry.name)) sources.push(path)
    }
  }
  walk(join(ROOT, 'src'))
  assert.ok(sources.length > 0)
  for (const path of sources) {
    if (relative(ROOT, path).replaceAll('\\', '/').startsWith('src/tui/tsp/')) continue
    assert.doesNotMatch(readFileSync(path, 'utf8'), /@stencil-hq\/tern/u,
      `${relative(ROOT, path)} must not import the TSP SDK`)
  }
})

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
function mountPresentationHarness(options: {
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
    commits.push({ messages: args[0], sourceIdentity: args[5], welcomeEligibility: args[6] })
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

test('the production Direct cold hydration commits the first projection', async () => {
  const harness = mountPresentationHarness({ sessionId: SESSION_ID })
  try {
    const hydrated = [
      ev('turn/start', { turn: 1 }, 0),
      userMessage(1, 'user-1', 'cold hydrated prompt'),
      assistantMessage(2, 'assistant-1', 'cold hydrated answer'),
    ]
    await harness.initDirect(hydrated)
    await settle()

    assert.equal(harness.committed.length, 1, 'the hydration commit is the ONLY commit')
    assert.equal(harness.commits.length, 1, 'the production display seam received exactly one projection')
    const commit = harness.commits[0]!
    assert.ok(commit.sourceIdentity !== undefined, 'the projection carries the production source token')
    assert.equal(commit.messages, harness.committed[0], 'the seam carries the committed array itself')
    assert.ok(hasUserText(commit.messages, 'cold hydrated prompt'), 'the hydrated prompt is in the first projection')
    assert.ok(commit.messages.some(message => message.kind === 'assistant'), 'the hydrated answer is in the first projection')
    assert.equal(harness.windowCalls(), 1,
      'the first projection asked the fold for a window exactly once: no second projection was added')
    assert.equal(harness.mainFolder().messages().length, commit.messages.length,
      'the committed projection is the fold the production hydration installed')
  } finally {
    harness.dispose()
  }
})

test('the production Remote rehydrate commits the widened window as a new scope', async () => {
  const harness = mountPresentationHarness({ sessionId: REMOTE_ID })
  try {
    const tail = [
      ev('turn/start', { turn: 2 }, 8),
      userMessage(9, 'u-tail', 'tail prompt'),
      assistantMessage(10, 'a-tail', 'tail answer'),
    ]
    const older = [
      ev('turn/start', { turn: 1 }, 0),
      userMessage(1, 'u-older', 'older prompt'),
      assistantMessage(2, 'a-older', 'older answer'),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3),
    ]

    // The FIRST bounded window: the newer tail only, older history unpaged.
    harness.setWindow(tail, true)
    await harness.initRemote()
    await settle()
    assert.equal(harness.commits.length, 1)
    const first = harness.commits[0]!
    assert.ok(first.sourceIdentity !== undefined, 'the first window carries a production source token')
    assert.ok(hasUserText(first.messages, 'tail prompt'), 'the window tail is projected')
    assert.equal(hasUserText(first.messages, 'older prompt'), false, 'the unpaged history is not projected')
    const controllerBefore = harness.mainWindow()
    const staleFolder = harness.mainFolder()
    const projectionsBefore = harness.windowCalls()

    // The older page joins the reader window: the production rehydrate replaces
    // the fold itself.
    harness.setWindow([...older, ...tail], false)
    await harness.rehydrate()
    await settle()
    assert.equal(harness.commits.length, 2, 'the widened window committed')
    assert.equal(harness.windowCalls(), projectionsBefore + 1,
      'the widened window projected exactly once: no extra re-fold from the seam')
    const second = harness.commits[1]!
    assert.notEqual(second.sourceIdentity, first.sourceIdentity, 'the widened window is a NEW fold scope')
    assert.notEqual(harness.mainFolder(), staleFolder, 'the production rehydrate installed a new fold')
    assert.equal(harness.mainWindow(), controllerBefore, 'the ONE window controller is retained and re-bound')
    assert.ok(hasUserText(second.messages, 'older prompt'), 'the widened window projects the earlier history')
    assert.ok(hasUserText(second.messages, 'tail prompt'), 'the newer tail is preserved')
    assert.equal(second.messages, harness.committed[1], 'the seam carries the committed array itself')

    // A later ordinary repaint stays on the new scope.
    harness.surface.paintNow()
    assert.equal(harness.commits[2]!.sourceIdentity, second.sourceIdentity, 'the new source keeps one identity')
    assert.ok(hasUserText(harness.commits[2]!.messages, 'older prompt'))
  } finally {
    harness.dispose()
  }
})

test('a stale Remote read installs no fold and commits nothing', async () => {
  const harness = mountPresentationHarness({ sessionId: REMOTE_ID })
  try {
    const tail = [
      ev('turn/start', { turn: 2 }, 8),
      userMessage(9, 'u-tail', 'tail prompt'),
    ]
    const older = [
      ev('turn/start', { turn: 1 }, 0),
      userMessage(1, 'u-older', 'older prompt'),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3),
    ]
    harness.setWindow(tail, true)
    await harness.initRemote()
    assert.equal(harness.commits.length, 1)
    const installed = harness.mainFolder()

    // The ownership generation moves (a session switch/rollover) while the
    // widening read is in flight: the commit must be dropped by the §6.5 fence.
    harness.setWindow([...older, ...tail], false)
    harness.onMidRead(() => harness.setCurrent(false))
    await harness.rehydrate()
    assert.equal(harness.commits.length, 1, 'the stale widening committed nothing')
    assert.equal(harness.mainFolder(), installed, 'the stale read installed no new fold')

    // A current read still commits.
    harness.setCurrent(true)
    await harness.rehydrate()
    assert.equal(harness.commits.length, 2, 'the current widening commits')
    assert.ok(hasUserText(harness.commits[1]!.messages, 'older prompt'))
  } finally {
    harness.dispose()
  }
})

// ── F10: the pending refresh only scrolls for NEW OWN input (PiTui default) ──

test('a background pending refresh never yanks the reader; a new own echo does', async () => {
  const ownEcho = (requestId: string, text: string): SubmissionPresentationItem => ({
    requestId,
    placement: 'transcript',
    text,
    createdAt: 1,
    attachments: [],
    foldableText: true,
  })
  let echoes: readonly SubmissionPresentationItem[] | undefined
  let snapshot: { readonly running: boolean; readonly items: readonly unknown[] } | undefined
  const harness = mountHarness({
    pending: {
      subjectId: SESSION_ID,
      echoes: () => echoes,
      snapshot: () => snapshot,
    },
  })
  try {
    const app = harness.app
    const prototype = Object.getPrototypeOf(app) as { scrollToBottom: TuiApp['scrollToBottom'] }
    const original = prototype.scrollToBottom
    let scrolls = 0
    app.scrollToBottom = (...args: Parameters<TuiApp['scrollToBottom']>) => {
      scrolls += 1
      return original.call(app, ...args)
    }
    try {
      // An empty refresh (another client's activity) never moves the viewport.
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 0, 'an empty refresh never scrolls')

      // An authoritative BACKGROUND `context` occurrence is not own input.
      snapshot = {
        running: true,
        items: [{ id: 'bg-1', placement: 'context', content: [{ type: 'text', text: 'background context' }] }],
      }
      harness.surface.refreshPendingInput()
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 0, 'a background Context occurrence never scrolls (even repeated)')

      // A NEW client-local own echo takes the viewport exactly once.
      echoes = [ownEcho('local-1', 'my own input')]
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 1, 'a NEW own echo scrolls exactly once')
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 1, 'an unchanged own echo does not scroll again')
    } finally {
      app.scrollToBottom = original
    }
  } finally {
    harness.dispose()
  }
})

// ── R2-2: ONE atomic display-subject commit on the PiTui branch ─────────────

test('surface.commitStatus publishes ONE atomic store transaction on PiTui', async () => {
  const harness = mountHarness({})
  try {
    // A MAIN commit first, so the store starts from a known subject.
    harness.surface.commitStatus({ workspace: { cwd: '/w' } } as never, {}, undefined)
    const notifications: { subject: string; todoCount: number }[] = []
    const unsubscribe = harness.surface.status.subscribe(() => {
      const snapshot = harness.surface.status.snapshot()
      notifications.push({
        subject: snapshot.view.subject.kind,
        todoCount: snapshot.activity.todoCount,
      })
    })
    try {
      // The CHILD commit: the presentation projection plus the store patch are
      // ONE transaction. A pre-empting store write would publish an
      // intermediate snapshot (child subject beside the parent activity).
      harness.surface.commitStatus(
        {
          collaboration: { plan: { effective: true } },
          view: { subject: { kind: 'subagent', id: CHILD_ID, mode: 'continuable' } },
        } as never,
        {},
        {
          sessionId: CHILD_ID,
          title: 'child title',
          workspaceRoot: '/w',
          todos: [
            { content: 'child todo one', status: 'pending' },
            { content: 'child todo two', status: 'pending' },
          ],
        } as never,
      )
      await settle()
    } finally {
      unsubscribe()
    }
    assert.equal(notifications.length, 1,
      `exactly ONE store transaction per commitStatus (saw ${JSON.stringify(notifications)})`)
    assert.equal(notifications[0]!.subject, 'subagent',
      'the single published snapshot already carries the child display subject')
    assert.equal(notifications[0]!.todoCount, 2,
      'and the SAME snapshot already carries the child activity (never a parent-activity intermediate)')
  } finally {
    harness.dispose()
  }
})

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

interface PreparingHarness {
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
async function mountPreparingHarness(welcome: {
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
function wirePreparingRows(wire: string): { id: string; text: string }[] {
  const nodes = foldLiveNodes(wire)
  const rows: { id: string; text: string }[] = []
  for (const [id, node] of nodes) {
    if (node.k !== 'row') continue
    rows.push({ id, text: node.childIds.map(child => String(nodes.get(child)?.p['text'] ?? '')).join('') })
  }
  return rows
}

/** Every node id the wire currently shows (the LIVE set, never the history). */
function liveWireIds(wire: string): string[] {
  return [...foldLiveNodes(wire).keys()]
}

/** The official-shaped live tool-call delta of one streaming tool call. */
function toolCallDelta(id: string, index: number, name: string | undefined, argumentsDelta: string): AssistantLiveInput {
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
async function awaitWire(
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
function wireRowCount(harness: PreparingHarness): number {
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
function deliverAssistantInput(
  harness: PreparingHarness,
  agent: object,
  input: AssistantLiveInput,
): boolean {
  if (!harness.surface.isCurrentAssistantAgent(agent)) return false
  harness.surface.applyAssistantInput(input)
  return true
}

test('a live tool-call delta reaches the mounted TSP renderer as ONE Preparing row', async () => {
  const harness = await mountPreparingHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()

    // The official stream input: a named tool whose arguments are still
    // arriving. The PRODUCTION owner extracts the summary and the bytes.
    // The input is delivered through the production identity admission.
    assert.equal(harness.surface.isCurrentAssistantAgent(harness.agent()), true,
      'the live Agent is the current one')
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-bash', 0, 'bash', '{"command":"pnpm test --filter transcript","description":"Run focused tests"}')),
    true, 'the live Agent delta is admitted')
    harness.surface.paintNow()
    await awaitWire(() => wireRowCount(harness) === 1, 'the Preparing row to reach the wire')

    // The owner really holds the preview (no pre-decided flag was injected).
    assert.equal(harness.previews.size, 1, 'the production preview owner holds one preview')
    const rows = wirePreparingRows(harness.tern.output.text())
    assert.equal(rows.length, 1, 'exactly one Preparing row reached the wire')
    assert.ok(rows[0]!.text.startsWith('Preparing Bash…'), `the row names the tool: ${rows[0]!.text}`)
    assert.ok(rows[0]!.text.includes('Run focused tests'), 'the owner-extracted summary is shown')
    assert.ok(rows[0]!.text.endsWith(' B'), 'the exact byte count is shown')

    // The formal tool call: the owner clears the preview BEFORE the fold, so
    // ONE repaint shows the durable tool and no Preparing row.
    harness.route(toolCall(2, 'call-bash', 'bash', { command: 'pnpm test --filter transcript', description: 'Run focused tests' }))
    harness.surface.paintNow()
    await awaitWire(() => wireRowCount(harness) === 0, 'the Preparing row to leave the wire')
    assert.equal(harness.previews.size, 0, 'the formal call cleared the preview')
    assert.equal(wirePreparingRows(harness.tern.output.text()).length, 0, 'no Preparing row survives the handoff')
    assert.ok(harness.tern.output.text().includes('"k":"tool"'), 'the durable tool row is on the wire')
  } finally {
    await harness.dispose()
  }
})

test('the retry, the attempt, the step end and the turn end each clear the row', async () => {
  const harness = await mountPreparingHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()

    const showRow = async (id: string, name: string, args: string): Promise<void> => {
      deliverAssistantInput(harness, harness.agent(), toolCallDelta(id, 0, name, args))
      harness.surface.paintNow()
      await awaitWire(() => wireRowCount(harness) === 1, `the ${id} row to reach the wire`)
    }
    const assertCleared = async (what: string): Promise<void> => {
      await awaitWire(() => wireRowCount(harness) === 0, `the row to leave the wire after the ${what}`)
      assert.equal(harness.previews.size, 0, `the ${what} cleared the preview owner`)
      assert.equal(wireRowCount(harness), 0, `no ghost row survives the ${what}`)
    }

    // The retry boundary: the owner drops the step's previews.
    await showRow('call-bash', 'bash', '{"command":"pnpm test"}')
    harness.route(ev('llm/retry', { turn: 1, step: 0 }, 2))
    harness.surface.paintNow()
    await assertCleared('retry')

    // The committed attempt: the attempt's deltas never materialized, so its
    // step's previews must not survive as ghost rows.
    await showRow('call-read', 'read', '{"file_path":"src/a.ts"}')
    harness.route(ev('assistant/attempt', { turn: 1, step: 0 }, 3))
    harness.surface.paintNow()
    await assertCleared('attempt')

    // The step boundary.
    await showRow('call-read-2', 'read', '{"file_path":"src/b.ts"}')
    harness.route(ev('step/end', { turn: 1, step: 0 }, 4))
    harness.surface.paintNow()
    await assertCleared('step end')

    // The turn boundary: the whole turn's previews go with it.
    await showRow('call-bash-2', 'bash', '{"command":"pnpm test --filter transcript"}')
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5))
    harness.surface.paintNow()
    await assertCleared('turn end')
  } finally {
    await harness.dispose()
  }
})

test('a retired Agent\'s delta never reaches the preview owner', async () => {
  const harness = await mountPreparingHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()

    // The live Agent's delta is admitted and reaches the wire.
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-bash', 0, 'bash', '{"command":"pnpm test"}')),
    true, 'the live Agent delta is admitted')
    harness.surface.paintNow()
    await awaitWire(() => wireRowCount(harness) === 1, 'the live Preparing row to reach the wire')
    assert.equal(harness.previews.size, 1, 'the owner holds the live preview')
    const rowsBefore = wirePreparingRows(harness.tern.output.text())
    assert.equal(rowsBefore.length, 1, 'the row is on the wire')

    // The owner is replaced: the retired Agent object is no longer the
    // registered one, so the production identity fence refuses its delta.
    const retired = harness.agent()
    harness.replaceAgent()
    assert.equal(harness.surface.isCurrentAssistantAgent(retired), false,
      'the retired Agent is not the current one')
    assert.equal(deliverAssistantInput(harness, retired,
      toolCallDelta('call-stale', 1, 'bash', '{"command":"pnpm test --stale"}')),
    false, 'the retired Agent delta is refused by the production admission')
    // A frame that DOES change the transcript proves the wire settled after
    // the refused delta: any row the refused delta had created would be in
    // this frame too.
    harness.route(userMessage(2, 'user-2', 'after the retired delta'))
    harness.surface.paintNow()
    await awaitWire(() => harness.tern.output.text().includes('after the retired delta'),
      'the frame after the refused delta to reach the wire')
    assert.equal(harness.previews.size, 1, 'the refused delta changed no preview')
    const rowsAfter = wirePreparingRows(harness.tern.output.text())
    assert.equal(rowsAfter.length, 1, 'the refused delta drew no second row')
    assert.equal(rowsAfter[0]!.text, rowsBefore[0]!.text, 'the visible row is the live one, unchanged')

    // A fully retired Agent (the registry no longer knows it) is refused too.
    harness.retireAgent()
    assert.equal(harness.surface.isCurrentAssistantAgent(harness.agent()), false,
      'an unregistered Agent is never current')
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-stale-2', 2, 'bash', '{"command":"pnpm test --stale-2"}')),
    false, 'the unregistered Agent delta is refused')
    harness.route(userMessage(3, 'user-3', 'after the unregistered delta'))
    harness.surface.paintNow()
    await awaitWire(() => harness.tern.output.text().includes('after the unregistered delta'),
      'the frame after the second refused delta to reach the wire')
    assert.equal(harness.previews.size, 1, 'the refused delta still changed no preview')
    assert.equal(wireRowCount(harness), 1, 'the refused delta still drew no second row')
  } finally {
    await harness.dispose()
  }
})

// ── TSP-7 Welcome D: the real authority → repaint → Main chain (W05/W06/W07) ─
//
// These three cases run the WHOLE production path: the injected read-only
// `SessionReader.blank` port, the real `TranscriptFolder`, the real
// `TranscriptWindowController`, the real `SurfaceRuntime.repaintTarget` and the
// MOUNTED TSP renderer's own Main selection. Nothing here writes a renderer
// state by hand or injects a pre-computed `isEmpty`.

/** Whether the Welcome is the Main the wire currently shows. */
function welcomeOnWire(harness: PreparingHarness): boolean {
  return liveWireIds(harness.tern.output.text()).some(id => id.includes('welcome-box'))
}

/** Whether the wire currently shows a transcript message row. */
function messageRowOnWire(harness: PreparingHarness): boolean {
  return liveWireIds(harness.tern.output.text()).some(id => /(^|\.)s\d+-msg-/u.test(id))
}

test('W05: the blank authority plus an empty fold reaches the mounted TSP Main as the Welcome, and the first real turn retires it', async () => {
  // The stand-in models the official Direct mapping (`blank` = "no started
  // turn"): it flips where the Host's turn-boundary projection flips — on the
  // routed `turn/start` — and nothing writes renderer state directly.
  let started = false
  const harness = await mountPreparingHarness({
    nativeEl: true,
    sessionBlank: () => !started,
  })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank main subject to present the Welcome')
    assert.equal(messageRowOnWire(harness), false, 'the empty subject shows no message row')

    // The FIRST real request starts a turn: the official turn boundary stops
    // being blank, and the NEXT authorized repaint retires the Main empty
    // state — BEFORE any display row exists, so the hide is the authority's
    // doing and never a row count.
    harness.route(ev('turn/start', { turn: 1 }, 0))
    started = true
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the started turn boundary to retire the Welcome')
    assert.equal(messageRowOnWire(harness), false, 'nothing was projected yet — the hide came from the authority')
    // The first message then lands through the same production chain.
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the first real row to reach the wire')
  } finally {
    await harness.dispose()
  }
})

test('W06: a started turn with no displayable row yet vetoes the empty state while the authority still claims blank', async () => {
  // The reachable Remote intermediate: the listed session summary still answers
  // `blank:true` (its snapshot has not refreshed), while the fold has already
  // applied a real `turn/start` that has produced NO displayable row. The
  // grouped turn index is still empty here — it counts turns that yielded
  // cards — so the veto must read the fold's real turn ACTIVITY instead.
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank subject to present the Welcome')
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.surface.paintNow()
    // The witness is the PAINTED result, not the recorded argument: wait until
    // the frame that lifted the Welcome is on the wire.
    await awaitWire(() => !welcomeOnWire(harness), 'the started turn to retire the painted Welcome')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden',
      'and the surface committed the veto, rather than the renderer painting around a stale invitation')
    assert.equal(messageRowOnWire(harness), false,
      'the hide needed no displayable row at all — the turn ACTIVITY is the evidence')
    // The action left with the state: no Welcome action node survives anywhere.
    assert.equal(liveWireIds(harness.tern.output.text()).some(id => id.includes('welcome-resume')), false,
      'the Resume action is not painted on a subject that has already started')
  } finally {
    await harness.dispose()
  }
})

test('W06: a turn in the complete fold vetoes the empty state even when the authority still claims blank', async () => {
  // The Remote shape this veto exists for: the listed summary still says
  // `blank:true` while the complete fold already carries the turn. The veto
  // reads the fold's own turn facts, never the projected window, so no window
  // re-selection can bring the Welcome back.
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank subject to present the Welcome')
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'A turn already ran.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the real row to reach the wire')
    assert.equal(welcomeOnWire(harness), false,
      'the fold\'s turn vetoed the stale blank claim: no Welcome came back')
    // The decisive witness is the argument the surface COMMITTED, taken from
    // the production consumer's own method: one turn in the fold must answer
    // `'hidden'`, so the veto is the authority's decision and not only a
    // presentation-side accident of the painted frame.
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden',
      `the repaint committed the veto itself: ${JSON.stringify(harness.committedEligibilities)}`)
  } finally {
    await harness.dispose()
  }
})

test('W06: the veto reads the complete fold, so a bounded window that shows nothing of the history never re-presents the empty state', async () => {
  // A one-turn window over a two-turn history: the projection is a strict
  // subset of the fold, and the plan's rule is that the subset is never the
  // authority. The blank claim stays `true` throughout, so the ONLY fact that
  // can keep the Welcome away is the fold's own turn index.
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true, windowTurns: 1 })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the empty subject to present the Welcome')
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'The oldest turn of the history.'))
    harness.route(ev('turn/start', { turn: 2 }, 1))
    harness.route(userMessage(2, 'user-2', 'The newest turn of the history.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the bounded window to paint a row')
    assert.equal(welcomeOnWire(harness), false, 'a fold with turns never re-becomes the empty state')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden',
      'the veto came from the complete fold, not from the one-turn window it painted')
    // And re-anchoring the ONE-turn window onto the OLDER turn keeps it away:
    // the window's contents are not the eligibility input.
    assert.equal(harness.window.anchorAt(1), true, 'the window re-anchors onto the older turn')
    harness.surface.paintNow()
    await awaitWire(() => !harness.window.isLatest(), 'the window to leave the live tail')
    assert.equal(welcomeOnWire(harness), false,
      're-selecting the bounded window never brings the Welcome back')
  } finally {
    await harness.dispose()
  }
})

test('W07: a viewed child never borrows the main subject\'s Welcome, and leaving it restores the main projection', async () => {
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank main subject to present the Welcome')
    harness.viewChild()
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the child subject to drop the main Welcome')
    harness.exitChild()
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the main blank subject to present its own Welcome again')
  } finally {
    await harness.dispose()
  }
})

test('W06: a zero-row window over a non-empty fold is unreachable through the public controller, so the veto cannot be window-derived', () => {
  // The plan's W06 asks for "the window re-selected to zero rows". This proves
  // the state itself: every window selection the production controller ACCEPTS
  // over a fold that has turns paints at least one row, and the only accepted
  // re-selections are anchors inside the fold's own turn index. A test that
  // fabricated an empty window would be constructing a state production cannot
  // reach, so the claim is carried here instead: the veto input is the fold's
  // turn index, and no reachable window state can make a non-empty fold look
  // empty. Every public operation of `TranscriptWindowController` is walked
  // below — `setTurns`, `latest`, `resetToLatest`, `anchorAt`, `moveOlder`,
  // `turnOlder`, `turnNewer`, `moveNewer` — including the ones that must be
  // REFUSED (`anchorAt` outside the index at both ends, the older moves at the
  // oldest turn, the newer moves from `latest`).
  const events = (offset: number) => [
    ev('turn/start', { turn: 1 + offset }, offset * 10),
    userMessage(1 + offset * 10, `user-w${offset}`, `the ${offset}nd turn`),
  ]
  for (const turns of [1, 2, 3]) {
    const folder = new TranscriptFolder()
    folder.apply(Array.from({ length: turns }, (_, index) => events(index)).flat())
    const controller = new TranscriptWindowController({ windowTurns: 1, stepTurns: 1 })
    controller.setTurns(folder.groupedTurns())
    assert.equal(folder.groupedTurns().length, turns, 'the fold really carries the history')
    const projected = () => {
      const endTurn = controller.endTurn()
      return folder.window({ maxTurns: controller.windowTurns, ...(endTurn === undefined ? {} : { endTurn }) }).messages.length
    }
    const nonEmpty = (where: string): void => {
      assert.ok(projected() > 0, `${where}: the window still paints at least one row`)
    }
    nonEmpty('latest')
    // Re-anchor onto every turn the fold actually has: none is empty.
    for (const turn of folder.groupedTurns()) {
      assert.equal(controller.anchorAt(turn), true, `anchorAt(${turn}) is a real re-selection`)
      nonEmpty(`anchorAt(${turn})`)
    }
    // Refused re-selections change nothing, so they cannot empty the window.
    assert.equal(controller.anchorAt(9999), false, 'a turn the fold never had is refused')
    assert.equal(controller.anchorAt(0), false, 'a turn below the index is refused')
    nonEmpty('after the refused anchors')
    // Walk the whole older/newer ladder, both by page and by single turn.
    controller.latest()
    nonEmpty('latest again')
    while (controller.moveOlder()) nonEmpty('moveOlder page')
    while (controller.turnOlder()) nonEmpty('turnOlder step')
    assert.equal(controller.turnOlder(), false, 'the oldest turn is reached')
    nonEmpty('the oldest reachable window')
    while (controller.turnNewer()) nonEmpty('turnNewer step')
    while (controller.moveNewer()) nonEmpty('moveNewer page')
    nonEmpty('the newest reachable window')
    // The two reset spellings are both covered: `latest()` and the Host
    // handler alias `resetToLatest()` reach the same live-tail state.
    assert.equal(controller.anchorAt(folder.groupedTurns()[0]!), true, 're-anchored for the reset alias')
    assert.equal(controller.resetToLatest(), true, 'resetToLatest() is a real transition from history')
    nonEmpty('resetToLatest()')
    // A swapped-in empty index is the ONE way to a zero-row fold — and there
    // the veto correctly reports no history, so it is not the window lying.
    controller.setTurns([])
    assert.equal(controller.state().mode, 'latest', 'setTurns([]) resets to latest, never an empty history window')
    nonEmpty('after setTurns([]) on a fold that still has turns')
  }
})

test('W16: the Remote session-summary blank bit drives the same repaint chain, including the UNKNOWN case', async () => {
  // The authority is the REAL Remote port object, not a boolean the fixture
  // pre-computed: `RemoteSessionReader.blank()` reads the official Client
  // session-summary snapshot, and the snapshot's `phase` is what makes an
  // answer UNKNOWN. The surface, the fold, the repaint and the mounted
  // renderer are the production ones.
  const { RemoteSessionReader } = await import('../../src/runtime/remote/session-reader-remote.ts')
  const { createObservableGenerationHarness } = await import('../support/remote-generation.ts')
  const generations = createObservableGenerationHarness()
  const rows: Record<string, { id: string; updatedAt: number; running: boolean; blank?: boolean }> = {
    'session-live-pr2': { id: SESSION_ID, updatedAt: 10, running: false, blank: true },
  }
  let phase: 'ready' | 'loading' = 'ready'
  const source = {
    list: {
      getSnapshot: () => ({ ids: Object.keys(rows), byId: rows, phase }),
      refresh: async () => {},
      subscribe: () => () => {},
    },
    bindings: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
  } as never
  const reader = new RemoteSessionReader(source, generations.source)
  assert.equal(reader.blank(SESSION_ID), true, 'the port answers blank for the listed row')

  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: id => reader.blank(id) })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the Remote-blank subject to present the Welcome')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'blank-session',
      'the eligibility came from the Remote port read')

    // The summary flips to non-blank: the next authorized repaint retires it.
    rows[SESSION_ID] = { id: SESSION_ID, updatedAt: 20, running: false, blank: false }
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the non-blank summary to retire the Welcome')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden')

    // UNKNOWN: the list is not ready, so the bit is not a fact. The Welcome
    // must stay away — an unknown authority is never read as blank.
    rows[SESSION_ID] = { id: SESSION_ID, updatedAt: 30, running: false, blank: true }
    phase = 'loading'
    assert.equal(reader.blank(SESSION_ID), undefined, 'the port answers undefined while loading')
    harness.surface.paintNow()
    await awaitWire(() => harness.committedEligibilities.at(-1) === 'hidden',
      'the unknown authority to answer hidden')
    assert.equal(welcomeOnWire(harness), false, 'an UNKNOWN blank bit never shows the empty state')
  } finally {
    await harness.dispose()
  }
})

test('W05: a composition with no injected blank authority carries no eligibility and shows no Welcome', async () => {
  // The PiTui/older shape: the surface performs no Host read and commits no
  // argument, so the mounted renderer keeps the transcript Main.
  const harness = await mountPreparingHarness({ nativeEl: true })
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'No authority composed.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the real projection to reach the wire')
    assert.equal(welcomeOnWire(harness), false, 'no authority, no empty state')
  } finally {
    await harness.dispose()
  }
})
