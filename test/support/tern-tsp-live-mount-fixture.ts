/** Existing scripted SDK mount shared by the transcript and residual surface journeys. */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { connect as sdkConnect, concatBytes, ui } from '@stencil-hq/tern'
import type { Op, Session, TermInput, TermOutput, WireNode } from '@stencil-hq/tern'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ModelPickerRequest } from '../../src/app/command/model-presentation.ts'
import { applyAssistantLiveInput } from '../../src/app/surface/session-presentation.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import type { AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import type { ComposerSubmitRequest } from '../../src/tui-app.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import type { TaskSurfaceSource } from '../../src/app/surface/task-runtime.ts'
import type { TaskSubagentEntry } from '../../src/runtime/task-read-port.ts'
import {
  createSurfaceRuntime,
  type SurfaceRuntime,
  type SurfaceRendererMount,
} from '../../src/app/surface/runtime.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { resolveTspNativeFooterConfig } from '../../src/domain/footer/tsp-native-config.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { isQuitKey, mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { foldWireNodes, wireNodes } from './tsp-picker-wire.ts'
import { readTspBlobMessages, type ObservedTspBlob } from './tsp-blob-wire.ts'
import type { ImageAttachmentRefLike } from '../../src/domain/media/types.ts'
import { svgContentBlocks, svgFactFromArgs } from '../../src/domain/visual/svg.ts'
import { testLifecycle } from './temp-lifecycle.ts'
import { createInputHistory } from '../../src/app/surface/input-history.ts'
import type { SurfaceDisplaySeam } from '../../src/app/surface/display-seam.ts'
import type { HistoryScopeSettlement } from '../../src/client/history/recall-scope.ts'
import { historyFilePath, loadHistoryRecords } from '../../src/client/history/store.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { waitUntil } from './tsp-runner-harness.ts'
import { createInputMemoryRecall, type InputMemoryRecall } from '../../src/client/history/memory-recall.ts'

const ENCODER = new TextEncoder()
export const DECODER = new TextDecoder()
export const SESSION_ID = 'session-pr3a-mount'
export const T0 = 1_700_000_000_000

// ── The scripted Tern pane (PR2's fixture family) ───────────────────────────

class FakeInput extends EventEmitter implements TermInput {
  readonly isTTY = true
  isRaw = false
  readonly raw: boolean[] = []
  readonly received: string[] = []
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

export const HELLO = {
  r: 'hello',
  v: 1,
  term: 'tern',
  ver: '0.6.2',
  kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'message', 'button'],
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

function decodeFrames(text: string): WireFrame[] {
  const frames: WireFrame[] = []
  for (const match of text.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
    frames.push(JSON.parse(match[1]!) as WireFrame)
  }
  return frames
}

export class ScriptedTern {
  readonly input = new FakeInput()
  readonly output = new FakeOutput()
  readonly frames: WireFrame[] = []
  readonly blobs: ObservedTspBlob[] = []
  readonly closeBodies: unknown[] = []
  /** The pane-shaped frame reader the shared wire helpers fold. */
  readonly pane = { frames: (): readonly WireFrame[] => this.frames }

  constructor(hello: typeof HELLO = HELLO) {
    this.output.onWrite = bytes => {
      const text = DECODER.decode(bytes)
      if (text.includes('\u001b[c')) {
        setTimeout(() => this.input.type(`\u001b_tsp;r;${JSON.stringify(hello)}\u001b\\\u001b[?62;52;c`), 1)
        return
      }
      for (const blob of readTspBlobMessages(bytes)) this.blobs.push(blob)
      for (const match of text.matchAll(/\u001b_tsp;x;([\s\S]*?)\u001b\\/g)) {
        try { this.closeBodies.push(JSON.parse(match[1]!)) } catch { /* ignore */ }
      }
      for (const frame of decodeFrames(text)) {
        this.frames.push(frame)
        setTimeout(() => this.input.type(
          `\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`,
        ), 0)
      }
    }
  }
}

export async function openSession(tern: ScriptedTern): Promise<Session> {
  const session = await sdkConnect({ env: {}, input: tern.input, output: tern.output, exitHooks: false, timeout: 500 })
  assert.ok(session !== null, 'the scripted pane is accepted by the shipped SDK')
  return session
}

// ── Events ──────────────────────────────────────────────────────────────────

export function ev(type: string, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq: SessionSeq(seq), time: T0 + seq, data } as SessionEvent
}

export function userMessage(seq: number, text: string, id = `user-${seq}`): SessionEvent {
  return ev('user/message', {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }, seq)
}

export function toolCall(seq: number, callId: string): SessionEvent {
  return ev('tool/call', { turn: 1, step: 0, callId: ToolCallId(callId), name: 'read', arguments: '{}' }, seq)
}

export function toolResult(seq: number, callId: string, text: string): SessionEvent {
  return ev('tool/result', {
    turn: 1,
    step: 0,
    message: {
      id: MessageId(`result-${callId}`),
      role: 'tool',
      toolCallId: ToolCallId(callId),
      content: [{ type: 'text', text }],
      source: { kind: 'tool', callId: ToolCallId(callId) },
    },
  }, seq)
}

export function assistantMessage(seq: number, id: string, text: string): SessionEvent {
  return ev('assistant/message', {
    turn: 1,
    step: 0,
    message: {
      id: MessageId(id),
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'p', model: 'm' },
      stream: [],
    },
  }, seq)
}

export function liveChunk(text: string): AssistantLiveInput {
  return {
    kind: 'chunk',
    sessionId: SESSION_ID,
    attemptId: 'attempt-pr3a',
    turn: 1,
    step: 0,
    time: T0 + 100,
    chunk: { type: 'text-delta', index: 0, text },
  } as AssistantLiveInput
}

// ── The harness: the real SurfaceRuntime + the TSP renderer mount ───────────

export const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

export interface Harness {
  readonly surface: SurfaceRuntime<SessionEvent>
  /** The REAL `surface.start` inputs, so a second start can be driven as-is. */
  readonly startDeps: Parameters<SurfaceRuntime<SessionEvent>['start']>[0]
  readonly tern: ScriptedTern
  readonly imageReads: { readonly attachmentId: string; readonly scope: unknown }[]
  setImageScope(scope: unknown): void
  route(event: SessionEvent): void
  selectHistoryTurn(turn: number): boolean
  selectLatestWindow(): boolean
  windowSnapshot(): ReturnType<TranscriptWindowController['snapshot']>
  /** Replace the main fold under the same session id (re-hydration shape). */
  replaceMain(): void
  exitRequested(): boolean
  /** PR-C (TSP-7): the handlers the input bind delivered (undefined pre-bind). */
  boundHandlers(): Parameters<TspRenderer['bindInput']>[0] | undefined
  /** The mounted TSP renderer itself; throws before the mount commits. */
  renderer(): TspRenderer
  dispose(): Promise<void>
}

export async function mountTspHarness(options: {
  requestExit?: () => void
  onFatal?: (error: unknown) => void
  sessionBrowserCapabilities?: boolean
  /** PR-E (TSP-7): advertise `el` so the Quiet Composer shell mounts. */
  composerActions?: boolean
  /** PR-C (TSP-7): the composition's late-bound `/model` UI entry, injected
   *  exactly as `src/app/bootstrap.ts` injects it into `createSurfaceRuntime`. */
  openModelPicker?: (entry: 'models' | 'effort') => void
  /** PR-E (TSP-7): the composition's late-bound Permission UI seam. */
  permissionUi?: { options(): readonly string[]; select(id: string): void }
  /** Mouse PR4: the composition's late-bound `/tasks` UI entry, injected
   *  exactly as `src/app/bootstrap.ts` injects it into `createSurfaceRuntime`. */
  openTasksBrowserUi?: () => void
  /** Mouse PR4: the real `/tasks` business-entry availability read. */
  tasksBrowserUiAvailable?: () => boolean
  /** The narrow Workflow scoped-action sink and its live availability. */
  openWorkflowScopedAgents?: (action: { kind: 'open-phase-agents' | 'open-run-agents'; childIds: readonly string[] }) => void
  workflowScopedAgentsAvailable?: () => boolean
  /** Observe the same injected Client-local copy capability used by the renderer. */
  copyVisual?: (text: string) => Promise<boolean>
  /** TSP I-A: the ONE application submit entry the real `pendingInputBinding`
   *  forwards to (default: inert, exactly what every existing case assumes). */
  onSubmit?: (text: string, request: ComposerSubmitRequest, scopeToken?: number) => void
  /** TSP I-A: the composition's History-eligibility policy. Absent means the
   *  events table declares NO predicate at all (the PiTui `?.() === false`
   *  shape then accepts). */
  shouldRememberInput?: (text: string) => boolean
  /** The ONE live display authority. When present, the SAME object goes to
   *  both `surface.start` and the production `mountTspRenderer`, exactly as the
   *  composition root wires it. Absent keeps the historical standalone mount
   *  (no renderer displayState) that every older case asserts. */
  displayState?: { preset: 'focus' | 'compact' | 'full' }
  /** The Split Client root recall memory, exactly as the composition injects
   *  it into the production renderer. */
  inputRecall?: InputMemoryRecall
  /** Observe the production mount's authorized image-read port. */
  readImage?: (ref: ImageAttachmentRefLike, scope: unknown) => Promise<{ ref: unknown; data: Uint8Array }>
  imageScope?: unknown
  /** Advertise the native `image` kind + `blobs` feature so a ready Tool SVG
   *  really carries its own collapsible disclosure. */
  nativeImages?: boolean
  /** R13: the standalone SDK mount cwd (`TspRendererOptions.cwd`). In a case
   *  that binds a status reader it is a DELIBERATE counter-example: the mount
   *  root must never become the displayed tool-path root. */
  legacyCwd?: string
} = {}): Promise<Harness & { session: Session }> {
  const kinds = new Set(HELLO.kinds)
  const features = new Set(HELLO.features)
  if (options.nativeImages === true) {
    kinds.add('image')
    kinds.add('text')
    features.add('blobs')
  }
  if (options.sessionBrowserCapabilities === true) {
    for (const kind of ['picker', 'row', 'overlay', 'text', 'md']) kinds.add(kind)
    features.add('scroll')
  }
  if (options.composerActions === true) kinds.add('el')
  const hello = { ...HELLO, kinds: [...kinds], features: [...features] }
  const tern = new ScriptedTern(hello)
  const session = await openSession(tern)
  const imageReads: { readonly attachmentId: string; readonly scope: unknown }[] = []
  let activeImageScope: unknown = options.imageScope ?? { scope: 'test-image-scope' }
  let folder = new TranscriptFolder()
  let statsFolder = new StatsFolder()
  let mainPreviews = new Map<string, import('../../src/app/surface/streaming-tool-preparing.ts').StreamingToolPreview>()
  const controller = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  let exitCount = 0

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
      stats: { apply: (events: readonly SessionEvent[]) => statsFolder.apply(events) },
      get window() { return controller },
      previews: mainPreviews,
      applyToolPreview: () => {},
      refreshRecentPerformanceAvailability: () => {},
    }),
    viewedChildId: () => undefined,
    viewedChild: () => { throw new Error('no viewer in this harness') },
    mainFolder: () => folder,
    viewedChildFolder: () => { throw new Error('no viewer in this harness') },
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
    registeredAgentIs: () => false,
    isCurrentOwnerAgent: () => false,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: () => undefined,
    applyViewedChildAssistantInput: () => { throw new Error('no viewer in this harness') },
    applyMainAssistantInput: input => applyAssistantLiveInput(folder, statsFolder, mainPreviews, input, toolSummaryKeys),
  }

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
    // PR-C (TSP-7): the composition's late-bound `/model` UI entry, when the
    // case supplies one (the production bootstrap always does).
    ...(options.openModelPicker === undefined ? {} : { openModelPicker: options.openModelPicker }),
    // PR-E (TSP-7): the narrow Permission UI seam, forwarded by the runtime
    // into the renderer input binding exactly like the production bootstrap.
    ...(options.permissionUi === undefined ? {} : { permissionUi: options.permissionUi }),
    // Mouse PR4: the late-bound `/tasks` UI entry and its availability fact,
    // forwarded verbatim like the model/session entries above.
    ...(options.openTasksBrowserUi === undefined ? {} : { openTasksBrowserUi: options.openTasksBrowserUi }),
    ...(options.tasksBrowserUiAvailable === undefined ? {} : { tasksBrowserUiAvailable: options.tasksBrowserUiAvailable }),
  })
  surface.attachEventRouting(source)

  let mountedRenderer: TspRenderer | undefined
  // PR-C (TSP-7): the handlers `bindRendererInput` delivered, so a case can
  // drive the renderer's own input contract (the button click path's handler).
  let boundHandlers: Parameters<TspRenderer['bindInput']>[0] | undefined
  const copyVisual = options.copyVisual ?? (async () => false)
  const renderer: SurfaceRendererMount = {
    mount: (binding, statusReader) => {
      mountedRenderer = mountTspRenderer(session, { copyVisual,
        ...(options.legacyCwd === undefined ? {} : { cwd: options.legacyCwd }),
        requestExit: () => {
          exitCount += 1
          options.requestExit?.()
        },
        ...(options.onFatal === undefined ? {} : { onFatal: options.onFatal }),
        ...(options.displayState === undefined ? {} : { displayState: options.displayState }),
        ...(options.inputRecall === undefined ? {} : { inputRecall: options.inputRecall }),
      })
      // TSP-7 PR-A: the status reader is bound BEFORE the image binding, like
      // the production mount — a renderer that fails its image bind still
      // releases through the existing path.
      mountedRenderer.bindStatusReader(statusReader)
      // PR-C: the mount hands the renderer the ONE image binding of this
      // surface — the fake mount installs it, it never fakes success.
      mountedRenderer.bindImages(binding)
      const innerBind = mountedRenderer.bindInput.bind(mountedRenderer)
      mountedRenderer = new Proxy(mountedRenderer, {
        get(target, prop, receiver) {
          if (prop === 'bindInput') {
            return (handlers: Parameters<TspRenderer['bindInput']>[0]) => {
              // The narrow Workflow scoped entry is injected on the SAME binding
              // object the production `pendingInputBinding` built, exactly like a
              // composition that wires it before the renderer input is bound.
              if (options.openWorkflowScopedAgents !== undefined) {
                handlers.openWorkflowScopedAgents = options.openWorkflowScopedAgents as never
              }
              if (options.workflowScopedAgentsAvailable !== undefined) {
                handlers.workflowScopedAgentsAvailable = options.workflowScopedAgentsAvailable
              }
              boundHandlers = handlers
              innerBind(handlers)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
      return mountedRenderer
    },
    releaseUnmounted: async () => { await mountedRenderer?.dispose() },
  }
  const startDeps: Parameters<SurfaceRuntime<SessionEvent>['start']>[0] = {
    events: {
      // TSP I-A: the ONE application submit entry the real binding forwards to,
      // plus the optional History-eligibility policy the composition owns.
      onSubmit: (text, request, scopeToken) => { options.onSubmit?.(text, request, scopeToken) },
      onExit: () => {},
      ...(options.shouldRememberInput === undefined
        ? {}
        : { shouldRememberInput: options.shouldRememberInput }),
    },
    renderer,
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: options.displayState ?? { preset: 'compact' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised')) },
    readImage: async (ref, scope) => {
      imageReads.push({ attachmentId: ref.attachmentId, scope })
      if (options.readImage === undefined) throw new Error('image read was not configured for this harness')
      return await options.readImage(ref, scope)
    },
    imageScope: () => activeImageScope,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: SESSION_ID, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: copyVisual,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  }
  surface.start(startDeps)
  return {
    surface,
    startDeps,
    tern,
    session,
    imageReads,
    setImageScope(scope) { activeImageScope = scope },
    route(event) {
      surface.routeSessionEvent({ id: SESSION_ID }, event)
    },
    selectHistoryTurn(turn) {
      return controller.anchorAt(turn)
    },
    selectLatestWindow() {
      return controller.latest()
    },
    windowSnapshot() {
      return controller.snapshot()
    },
    replaceMain() {
      folder = new TranscriptFolder()
      statsFolder = new StatsFolder()
      mainPreviews = new Map()
      controller.setTurns(folder.groupedTurns())
    },
    exitRequested: () => exitCount > 0,
    /** PR-C (TSP-7): the handlers the input bind delivered (test-only read). */
    boundHandlers: () => boundHandlers,
    renderer: () => {
      const mounted = mountedRenderer
      if (mounted === undefined) throw new Error('no renderer is mounted in this harness')
      return mounted
    },
    async dispose() {
      // The ONE renderer-release promise owns the disposal outcome: a failed
      // release must surface to THIS caller (never as an unowned rejection), and
      // it is awaited before the harness considers the surface torn down.
      try {
        surface.dispose()
        await surface.whenRendererReleased()
      } finally {
        await settle()
      }
    },
  }
}


/** Feed one official TSP event frame into the scripted pane's input. */
export function harnessFreeInput(tern: ScriptedTern, event: Record<string, unknown>): void {
  tern.input.type(`\u001b_tsp;e;${JSON.stringify(event)}\u001b\\`)
}

export async function settle(): Promise<void> {
  for (let index = 0; index < 40; index += 1) await new Promise(resolve => setTimeout(resolve, 3))
}

/** Attach the REAL TaskRuntime source used below the production seam. The
 *  rows are the exact `childIds` the official Workflow events name. */
export function attachWorkflowTaskSource(surface: SurfaceRuntime<SessionEvent>, descendants: readonly TaskSubagentEntry[]): void {
  const subject = {}
  surface.attachTasks({
    sessionId: () => SESSION_ID,
    captureSubject: () => subject as never,
    subjectMatches: candidate => candidate === subject,
    enterView: async () => { throw new Error('a read-only scoped Workflow action must never enter a child viewer') },
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (_row, jobDetail) => jobDetail,
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: { open: () => () => {}, stop: async () => ({ kind: 'requested' } as never) },
    jobs: { list: () => [], subscribe: () => () => {} },
    taskRead: {
      currentKey: () => `g1:${SESSION_ID}`,
      currentSessionId: () => SESSION_ID,
      readTask: async () => ({ parentSessionId: SESSION_ID, parentAvailable: true, descendants, jobs: [] }),
      activityOf: () => 'running',
    },
  }, { diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false })
}

// ── A-04: cold hydration + live delta on the same node ──────────────────────

export async function awaitWireFact(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise(resolve => setImmediate(resolve))
  }
}

// ── B2-L6: the routed PTC subtree reaches the mounted production renderer ──

export interface ModeWireNode {
  readonly id: string
  readonly k: string
  readonly p: Record<string, unknown>
  readonly c?: ModeWireNode[]
}

/** The live wire node set of the mounted base surface. */
export function mountedNodes(harness: Harness): ModeWireNode[] {
  return wireNodes({ frames: () => harness.tern.frames }) as unknown as ModeWireNode[]
}

export const mountedSections = (harness: Harness): ModeWireNode[] => mountedNodes(harness).filter(node => node.k === 'section')

/** The real SDK node id of the first Compact Activity section. */
export function firstActivityId(harness: Harness): string {
  const section = mountedSections(harness).find(node => node.p['collapsible'] === true)
  assert.ok(section !== undefined, 'the frame carries a collapsible Activity section')
  return section.id
}

/** Drive one canonical two-Work turn through the REAL event route. */
export function routeTwoWorkTurn(harness: Harness): void {
  harness.route(ev('turn/start', { turn: 1 }, 0))
  harness.route(userMessage(1, 'inspect the repository'))
  harness.route(ev('assistant/message', {
    turn: 1, step: 0,
    message: {
      id: MessageId('think-a'), role: 'assistant',
      content: [{ type: 'reasoning', text: 'reading the structure first' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
      stream: [
        { type: 'chunk', time: T0 + 2, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
        { type: 'chunk', time: T0 + 4000, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'reading the structure first' } } },
      ],
    },
  }, 2))
  harness.route(toolCall(3, 'call-read'))
  harness.route(toolResult(4, 'call-read', 'the file body'))
  harness.route(ev('assistant/message', {
    turn: 1, step: 1,
    message: { id: MessageId('mid-1'), role: 'assistant', content: [{ type: 'text', text: 'intermediate narration' }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
  }, 5))
  harness.route(ev('tool/call', { turn: 1, step: 2, callId: ToolCallId('call-bash'), name: 'bash', arguments: '{"command":"echo hi"}' }, 6))
  harness.route(ev('tool/result', {
    turn: 1, step: 2,
    message: { id: MessageId('result-bash'), role: 'tool', toolCallId: ToolCallId('call-bash'), content: [{ type: 'text', text: 'hi' }], source: { kind: 'tool', callId: ToolCallId('call-bash') } },
  }, 7))
  harness.route(ev('assistant/message', {
    turn: 1, step: 3,
    message: { id: MessageId('final-1'), role: 'assistant', content: [{ type: 'text', text: 'the final answer' }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
  }, 8))
  harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 9))
  harness.surface.paintNow()
}

export const nodeText = (node: ModeWireNode): string => {
  const parts: string[] = []
  const visit = (current: ModeWireNode): void => {
    if (typeof current.p['text'] === 'string') parts.push(current.p['text'])
    for (const child of current.c ?? []) visit(child)
  }
  visit(node)
  return parts.join(' ')
}

export function contextEvent(seq: number, id: string, text: string, label: string): SessionEvent {
  return ev('user/message', {
    id: MessageId(id), role: 'user', content: [{ type: 'text', text }],
    source: { kind: 'plugin', form: 'snapshot', plugin: label },
  }, seq)
}
