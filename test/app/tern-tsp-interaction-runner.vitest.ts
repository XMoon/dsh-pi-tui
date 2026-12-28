/**
 * PR3-B B3 L6 runner tests (the B3 addendum's §5.2): the production
 * source→decision→sink chain for Question and Approval on the TSP renderer.
 *
 * Chain under test (REAL unless marked otherwise):
 *
 *     official InteractionPort request (the Direct adapter over the Host plane)
 *       -> the REAL `createSurfaceRuntime` + its ONE `InteractionRuntime`
 *       -> the REAL `QuestionSurfaceController` (claim/continued/park/settled)
 *       -> the REAL TSP renderer mount + the REAL interaction seat
 *       -> real SDK keys through the ONE input loop (scripted pane)
 *       -> the ORIGINAL approve/answer sink the official port was given
 *
 * FIXTURE MANIFEST
 * - REAL: `createSurfaceRuntime`, `InteractionRuntime`, `SurfaceInteractionPresenter`
 *   wiring, `QuestionSurfaceController`, `mountTspRenderer`, the shipped SDK
 *   session/surface, `DirectInteractionPort`, the session-currentness reads.
 * - STAND-IN (the single external boundary): the Host SERVICE PLANE behind the
 *   Direct adapter (`userQuestions.attachWait/answer`, the `sessionProjections`
 *   registry, the `approval/request` + `user-questions/request` emitters) and
 *   the scripted tty pane. No renderer-local business state is fabricated: the
 *   questions, the projection snapshot and the answer sink all arrive from the
 *   Host side of the port.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-interaction-runner.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { connect as sdkConnect, concatBytes } from '@stencil-hq/tern'
import type { Op, Session, TermInput, TermOutput } from '@stencil-hq/tern'
import { EventEmitter, getEventListeners } from 'node:events'
import type { InteractionPort, QuestionSurfaceSnapshot, QuestionWaitClaim } from '../../src/runtime/interaction-port.ts'
interface HostContextLike {
  get(name: string): unknown
  on(event: string, listener: (request: unknown, next: unknown) => unknown): () => boolean
}
import { createSurfaceRuntime, type SurfaceRuntime, type SurfaceRendererMount } from '../../src/app/surface/runtime.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { wireNodes, type WireNode } from '../support/tsp-picker-wire.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import type { TuiQuestionStatus } from '../../src/app/surface/interaction-presenter.ts'
type AskUserQuestionAnswer = { readonly answers: readonly { readonly id: string; readonly selected: string[]; readonly custom?: string }[] }

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()
const SESSION_ID = 'session-b3-runner'

// ── The scripted tty pane ───────────────────────────────────────────────────

class FakeInput extends EventEmitter implements TermInput {
  readonly isTTY = true
  isRaw = false
  readonly raw: boolean[] = []
  setRawMode(mode: boolean): void { this.isRaw = mode; this.raw.push(mode) }
  type(text: string): void { this.emit('data', ENCODER.encode(text)) }
}

class FakeOutput implements TermOutput {
  readonly isTTY = true
  readonly columns = 100
  readonly rows = 30
  readonly chunks: Uint8Array[] = []
  onWrite: ((bytes: Uint8Array) => void) | undefined
  write(data: Uint8Array | string): boolean {
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    this.chunks.push(bytes)
    this.onWrite?.(bytes)
    return true
  }
  text(): string { return DECODER.decode(concatBytes(this.chunks)) }
}

const HELLO = {
  r: 'hello', v: 1, term: 'tern', ver: '0.6.2',
  kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool'],
  features: ['flow', 'styles'], apc: 65536, credits: 4, cols: 120,
  cell: { w: 8, h: 17 }, dark: true, reduceMotion: false, hour12: false,
}

interface WireFrame { readonly sf: string; readonly s: number; readonly ops: readonly Op[] }

class ScriptedTern {
  readonly input = new FakeInput()
  readonly output = new FakeOutput()
  readonly frames: WireFrame[] = []
  readonly closeBodies: unknown[] = []
  /** The advertised handshake: the base vocabulary, or the native modal kinds
   *  on top of it when the case opts in (the seat's own capability gate reads
   *  exactly this, so a case that wants the native branch must NEGOTIATE it). */
  constructor(nativeInteraction = false) {
    const hello = nativeInteraction
      ? { ...HELLO, kinds: [...HELLO.kinds, 'questions', 'overlay', 'row', 'text', 'input', 'button', 'scroll'] }
      : HELLO
    this.output.onWrite = bytes => {
      const text = DECODER.decode(bytes)
      if (text.includes('\u001b[c')) {
        setTimeout(() => this.input.type(`\u001b_tsp;r;${JSON.stringify(hello)}\u001b\\\u001b[?62;52;c`), 1)
        return
      }
      for (const match of text.matchAll(/\u001b_tsp;x;([\s\S]*?)\u001b\\/g)) {
        try { this.closeBodies.push(JSON.parse(match[1]!)) } catch { /* not a close body */ }
      }
      for (const match of text.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
        const frame = JSON.parse(match[1]!) as WireFrame
        this.frames.push(frame)
        setTimeout(() => this.input.type(
          `\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`,
        ), 0)
      }
    }
  }
  ops(): Op[] { return this.frames.flatMap(frame => frame.ops) }
  key(sequence: string): void { this.input.type(sequence) }
  /** ONE pane event, written the way a real pane writes it (the SDK decodes
   *  it; no test calls a node handler directly). */
  event(value: unknown): void { this.input.type(`\u001b_tsp;e;${JSON.stringify({ sf: 's1', ...value as object })}\u001b\\`) }
}

// ── The fake Host SERVICE PLANE (the one external boundary) ─────────────────

interface HostPlane {
  ctx: HostContextLike
  readonly listeners: Map<string, (request: unknown, next: unknown) => unknown>
  /** The official projection state the `sessionProjections` service reports,
   *  keyed by session id (`currentSessionId` decides which one is read). */
  readonly states: Map<string, { questions: { active: unknown[]; settled: unknown[] } }>
  /** Fire the projection-change subscription (the controller reconciles). */
  changed(): void
  /** The session the Host plane currently books projections for. */
  currentSessionId: string
  /** How many claims the CALLER's lifetime released (the adapter's `release()`). */
  claimReleases: number
  /** A synchronous hook fired by every projection READ the port performs. */
  onProjectionRead: (() => void) | undefined
  /** The answers the Host `userQuestions.answer` sink received. */
  readonly continuedAnswers: { callId: string; answer: AskUserQuestionAnswer }[]
  /** Whether the Host still accepts the continued answer for `callId`. */
  answerable: boolean
  /** The claim stream the timed wait observes (Host side). */
  claim: (callId: string, signal: AbortSignal) => AsyncIterable<{ remainingMs: number }>
  /** The deadline the NEXT claim reports (the Host's remaining wait). */
  remainingMs: number
  /**
   * End the live Host wait from the HOST side (a stream loss or the Host
   * closing the wait): the claim's `ended` settles without any user action.
   */
  endClaim(): void
  /** The Host records the timed call as `continued` (its own timeout bookkeeping). */
  markContinued(callId: string, questions: readonly unknown[]): void
  /** The Host settles the call with the late answer batch (its own bookkeeping). */
  settle(callId: string, answers: readonly unknown[]): void
}

function hostPlane(): HostPlane {
  const listeners = new Map<string, (request: unknown, next: unknown) => unknown>()
  const states = new Map<string, { questions: { active: unknown[]; settled: unknown[] } }>()
  const stateOf = (sessionId: string) => {
    const existing = states.get(sessionId)
    if (existing !== undefined) return existing
    const created = { questions: { active: [] as unknown[], settled: [] as unknown[] } }
    states.set(sessionId, created)
    return created
  }
  const plane: HostPlane = {
    listeners,
    states,
    changed: () => { for (const listener of projectionListeners) listener() },
    currentSessionId: SESSION_ID,
    claimReleases: 0,
    onProjectionRead: undefined,
    continuedAnswers: [],
    answerable: true,
    remainingMs: 60_000,
    claim: (_callId, signal) => ({
      async *[Symbol.asyncIterator]() {
        // The first frame opens the claim with the Host's remaining wait. The
        // stream then ends for ONE of the two real reasons, exactly like the
        // Host wait the Direct adapter wires: the CALLER releases the claim
        // (its lifetime signal aborts — the adapter's `release()`), or the HOST
        // ends it (a stream loss / the Host closing the wait).
        yield { remainingMs: plane.remainingMs }
        await new Promise<void>((_resolve, reject) => {
          const onRelease = (): void => {
            endWait = undefined
            plane.claimReleases += 1
            reject(new Error('the claim lifetime was released'))
          }
          const onHostEnd = (): void => {
            signal.removeEventListener('abort', onRelease)
            reject(new Error('the Host wait ended'))
          }
          endWait = onHostEnd
          if (signal.aborted) { onRelease(); return }
          signal.addEventListener('abort', onRelease, { once: true })
        })
      },
    }),
    endClaim: () => { const end = endWait; endWait = undefined; end?.() },
    markContinued: (callId, questions) => {
      stateOf(plane.currentSessionId).questions.active = [{ callId, questions, state: 'continued' }]
      plane.changed()
    },
    settle: (callId, answers) => {
      const state = stateOf(plane.currentSessionId)
      state.questions.active = state.questions.active.filter(call => (call as { callId?: string }).callId !== callId)
      state.questions.settled = [...state.questions.settled, { callId, answers }]
      plane.changed()
    },
    ctx: undefined as unknown as HostContextLike,
  }
  let endWait: (() => void) | undefined
  const projectionListeners = new Set<() => void>()
  const services: Record<string, unknown> = {
    userQuestions: {
      attachWait: (_agent: unknown, callId: string, signal: AbortSignal) => plane.claim(callId, signal),
      answer: (_agent: unknown, callId: string, answer: AskUserQuestionAnswer) => {
        if (!plane.answerable) return false
        plane.continuedAnswers.push({ callId, answer })
        return true
      },
    },
    sessionProjections: {
      stateOf: (session: unknown, key: string) => {
        if (key !== 'userQuestions') return undefined
        // A REAL synchronous port read: a reentrant official request created
        // here runs inside the controller's own snapshot call.
        plane.onProjectionRead?.()
        const id = (session as { readonly id?: unknown } | undefined)?.id
        return typeof id === 'string' ? stateOf(id) : undefined
      },
      onChanged: (listener: () => void) => {
        projectionListeners.add(listener)
        return () => { projectionListeners.delete(listener) }
      },
    },
  }
  plane.ctx = {
    get: (name: string) => services[name],
    on: (event: string, listener: (request: unknown, next: unknown) => unknown) => {
      listeners.set(event, listener)
      return listener
    },
  } as unknown as HostContextLike
  return plane
}

// ── The harness: the REAL SurfaceRuntime over the scripted pane ─────────────

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

interface RunnerHarness {
  readonly tern: ScriptedTern
  readonly surface: SurfaceRuntime<never>
  readonly plane: HostPlane
  readonly port: InteractionPort
  /** Deliver one official approval request through the Host event plane. */
  readonly approvalRequest: (request: Record<string, unknown>) => Promise<unknown>
  /** Deliver one official question request through the Host event plane. */
  readonly questionRequest: (request: Record<string, unknown>) => Promise<unknown>
  /** Move the surface's currentness to another session (an A→B switch). */
  setSession(sessionId: string): void
  /** How many times the application CANCEL path ran (a modal must own its Esc). */
  cancelCalls(): number
  route(event: { type: string; seq?: number; data?: unknown }): void
  dispose(): Promise<void>
  /**
   * The SIZES of every batched presenter withdrawal, in order (external review
   * P2-D): a publication must hand the renderer ONE batch, never one call per
   * replaced modal (which would promote and paint a member of the batch).
   */
  readonly withdrawalBatches: number[]
  /** Every rendered `layer` region, in order (P2-E: no replaced modal may appear). */
  readonly layerRenders: string[]
}

async function mountRunnerHarness(options: {
  /** The official projection state present BEFORE `attachInteraction` runs. */
  readonly projection?: { readonly active: unknown[]; readonly settled: unknown[] }
  /** The remaining wait the NEXT official claim reports (the Host deadline). */
  readonly remainingMs?: number
  /** Negotiate the native modal kinds, so the seat takes its native branch. */
  readonly nativeInteraction?: boolean
} = {}): Promise<RunnerHarness> {
  const tern = new ScriptedTern(options.nativeInteraction === true)
  const session: Session | null = await sdkConnect({
    env: {},
    input: tern.input,
    output: tern.output,
    exitHooks: false,
    timeout: 500,
  })
  assert.ok(session !== null, 'the scripted pane is accepted by the shipped SDK')
  const plane = hostPlane()
  if (options.remainingMs !== undefined) plane.remainingMs = options.remainingMs
  let currentSessionId = SESSION_ID
  const sessionState = () => {
    const existing = plane.states.get(currentSessionId)
    if (existing !== undefined) return existing
    const created = { questions: { active: [] as unknown[], settled: [] as unknown[] } }
    plane.states.set(currentSessionId, created)
    return created
  }
  if (options.projection !== undefined) {
    sessionState().questions.active = [...options.projection.active]
    sessionState().questions.settled = [...options.projection.settled]
  }
  const port: InteractionPort = {
    questions: {
      onRequest: (provider) => {
        plane.ctx.on('user-questions/request', (rawReq: unknown, next: unknown) => {
          const req = rawReq as {
            readonly sessionId?: string
            readonly agent?: { readonly session?: { readonly id?: string } }
            readonly callId?: string
            readonly wait?: { readonly callId?: string; readonly timed?: boolean }
            readonly questions?: readonly unknown[]
            readonly signal?: AbortSignal
          }
          const sessionId = req.sessionId ?? req.agent?.session?.id ?? currentSessionId
          return provider({
            sessionId,
            callId: req.callId ?? req.wait?.callId,
            timed: req.wait?.timed === true,
            questions: (req.questions ?? []) as never,
            signal: req.signal,
          }, next as () => Promise<never>)
        })
        return true
      },
      snapshot: (sessionId): QuestionSurfaceSnapshot | undefined => {
        const proj = plane.ctx.get('sessionProjections') as { stateOf?(session: unknown, key: string): { questions?: { active?: unknown[]; settled?: unknown[] } } | undefined } | undefined
        const state = proj?.stateOf?.({ id: sessionId }, 'userQuestions')
        if (state?.questions === undefined) return undefined
        const active = (state.questions.active ?? []).map(entry => ({
          ...(entry as Record<string, unknown>),
          sessionId,
        }))
        const settled = (state.questions.settled ?? []).map(entry => ({
          ...(entry as Record<string, unknown>),
          sessionId,
        }))
        return {
          sessionId,
          active: active as never,
          settled: settled as never,
          queuedReplyCallIds: new Set(),
        }
      },
      subscribe: (sessionId, listener) => {
        const proj = plane.ctx.get('sessionProjections') as { onChanged?(l: (session?: { id?: string }, key?: string) => void): () => void } | undefined
        return proj?.onChanged?.((session, key) => {
          if (key !== 'userQuestions' && key !== 'inbox') return
          if (session?.id !== sessionId) return
          listener()
        })
      },
      claimTimedWait: async (_sessionId, callId, signal): Promise<QuestionWaitClaim | undefined> => {
        if (signal?.aborted) return undefined
        const controller = new AbortController()
        const onAbort = (): void => { controller.abort() }
        signal?.addEventListener('abort', onAbort, { once: true })
        const uq = plane.ctx.get('userQuestions') as { attachWait(agent: unknown, id: string, sig: AbortSignal): AsyncIterable<{ remainingMs: number }> }
        const iter = uq.attachWait(undefined, callId, controller.signal)[Symbol.asyncIterator]()
        const first = await iter.next()
        if (first.done) { signal?.removeEventListener('abort', onAbort); return undefined }
        const ended = (async () => {
          try { while (!(await iter.next()).done) {} } catch {} finally { signal?.removeEventListener('abort', onAbort) }
        })()
        return {
          remainingMs: first.value.remainingMs,
          ended,
          release: () => { controller.abort() },
        }
      },
      answerContinued: async (_sessionId, callId, answer) => {
        const uq = plane.ctx.get('userQuestions') as { answer(agent: unknown, id: string, ans: AskUserQuestionAnswer): boolean }
        return uq.answer(undefined, callId, answer) ? 'queued' : 'not-continued'
      },
    },
    onApprovalRequest: (listener) => {
      plane.ctx.on('approval/request', (rawReq: unknown, next: unknown) => {
        const req = rawReq as Record<string, unknown> & { readonly agent?: { readonly session?: { readonly id?: string } } }
        const sessionId = typeof req.sessionId === 'string' ? req.sessionId : req.agent?.session?.id
        return listener({ ...req, ...(sessionId === undefined ? {} : { sessionId }) } as never, next as never)
      })
    },
  }

  let folder = new TranscriptFolder()
  let mountedRenderer: TspRenderer | undefined
  let exitCount = 0
  let cancelCalls = 0
  const controller = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const source: SurfaceEventRoutingSource<never> = {
    isCleanedUp: () => false,
    isAttachedSession: candidate => (candidate as { id?: string }).id === currentSessionId,
    currentSessionId: () => currentSessionId,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({
      folder: { apply: (events: readonly never[]) => folder.apply(events) },
      stats: { apply: () => {} },
      get window() { return controller },
      previews: new Map(),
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
    applyMainAssistantInput: () => {},
  }

  const surface = createSurfaceRuntime<never>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  surface.attachEventRouting(source)
  const withdrawalBatches: number[] = []
  /**
   * Every `layer` region the TSP session actually RENDERED, in order (external
   * review P2-E): an intermediate frame that promotes a replaced modal is
   * deterministic here even when SDK flow control coalesces it away from the wire.
   */
  const layerRenders: string[] = []
  const originalOpen = session.open
  ;(session as unknown as { open: (...args: unknown[]) => unknown }).open = (...args: unknown[]) => {
    const opened = (originalOpen as (...callArgs: unknown[]) => unknown).call(session, ...args) as {
      render(view: { readonly layer?: unknown }): unknown
    }
    const originalRender = opened.render
    opened.render = (view: { readonly layer?: unknown }) => {
      layerRenders.push(JSON.stringify(view.layer ?? null))
      return originalRender.call(opened, view)
    }
    return opened
  }
  const renderer: SurfaceRendererMount = {
    mount: (binding, statusReader) => {
      mountedRenderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit: () => { exitCount += 1 } })
      // TSP-7 PR-A: bind the read-only status reader exactly as the production
      // mount does (the renderer samples it only at a formal display commit).
      mountedRenderer.bindStatusReader(statusReader)
      // PR-C: the mount hands the renderer the ONE image binding of this
      // surface — the fake mount installs it, it never fakes success.
      mountedRenderer.bindImages(binding)
      // Observe the REAL presenter call sizes (the unbound original is called with
      // the presenter as receiver, never `.bind`).
      const interaction = mountedRenderer.interaction
      const originalWithdraw = interaction.withdrawPresentations
      interaction.withdrawPresentations = lifetimes => {
        withdrawalBatches.push(lifetimes.length)
        return originalWithdraw.call(interaction, lifetimes)
      }
      return mountedRenderer
    },
    releaseUnmounted: async () => { await mountedRenderer?.dispose() },
  }
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {}, onCancel: () => { cancelCalls += 1 } },
    renderer,
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    captureHistoryScope: () => ({ sessionId: currentSessionId, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })
  // The PRODUCTION order (bootstrap): the Task Center owner attaches first (the
  // interaction owner borrows its diagnostics channel), then the ONE input
  // bind, then the interaction attach.
  surface.attachTasks({
    sessionId: () => SESSION_ID,
    captureSubject: () => undefined,
    subjectMatches: () => true,
    enterView: async () => {},
    interruptSubagent: async () => ({ kind: 'refused', code: 'not-exercised' }),
    rowSelectionDisposition: () => 'keep-open',
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: () => '',
    jobObservation: {
      open: () => () => {},
      stop: async () => ({ kind: 'stopped' }),
    },
  } as never, { diag: SILENT_DIAG, isCleanedUp: () => false })
  surface.bindRendererInput()
  surface.attachInteraction(port, { lookupCallArgs: () => undefined, dangerCommand: () => false })

  const deliver = async (event: string, request: Record<string, unknown>): Promise<unknown> => {
    const listener = plane.listeners.get(event)
    assert.ok(listener !== undefined, `${event} is registered by the real Direct port`)
    return await listener(request, async () => ({ answers: [] }))
  }

  return {
    tern,
    surface,
    plane,
    port,
    approvalRequest: request => deliver('approval/request', request),
    questionRequest: request => deliver('user-questions/request', request),
    setSession: (sessionId: string) => { currentSessionId = sessionId; plane.currentSessionId = sessionId },
    cancelCalls: () => cancelCalls,
    withdrawalBatches,
    layerRenders,
    route: event => { surface.routeSessionEvent({ id: currentSessionId } as never, event as never) },
    async dispose() {
      surface.dispose()
      await surface.whenRendererReleased()
      await session.close()
    },
  }
}

const T0 = 1_700_000_000_000

/** The task-center diagnostics stand-in (the runner's own channel shape). */
const SILENT_DIAG = { debug() {}, info() {}, warn() {}, error() {}, dispose() {} }

/** One `ask_user_question` tool call + its recorded (possibly timed-out) result. */
function questionToolEvents(callId: string, result: string): { type: string; seq: number; time: number; data: unknown }[] {
  return [
    { type: 'tool/call', seq: 1, time: T0, data: { turn: 1, step: 0, callId, name: 'ask_user_question', arguments: '{"questions":[]}' } },
    {
      type: 'tool/result',
      seq: 2,
      time: T0 + 1,
      data: {
        turn: 1,
        step: 0,
        message: {
          id: `result-${callId}`,
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: result }],
          source: { kind: 'tool', callId },
        },
      },
    },
  ]
}


/** Every string a frame carried (node props included), for exact-value scans:
 *  the wire JSON escapes quotes, so a substring check on the raw text is not
 *  an honest way to look for a JSON payload. */
function frameStrings(frames: readonly WireFrame[]): string[] {
  const out: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value === 'string') { out.push(value); return }
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (typeof value === 'object' && value !== null) {
      for (const child of Object.values(value)) visit(child)
    }
  }
  for (const frame of frames) visit(frame.ops)
  return out
}

/** One overlay id added to the `layer` region (in wire order). */
/** The OVERLAY ids added to the `layer` region — exactly `layer.modal-<n>`,
 *  never a nested node of one (which would inflate every modal-count assert). */
function overlayAdds(ops: readonly Op[]): string[] {
  return ops
    .filter(op => op[0] === 'add' && /^layer\.modal-\d+$/.test(String(op[1])))
    .map(op => String(op[1]))
}

/** The overlay ids STILL mounted after replaying every op in order. */
function liveOverlays(ops: readonly Op[]): string[] {
  const live = new Set<string>()
  for (const op of ops) {
    if (op[0] === 'add' && /^layer\.modal-\d+$/u.test(op[1])) live.add(op[1])
    else if (op[0] === 'del' && /^layer\.modal-\d+$/u.test(op[1])) live.delete(op[1])
  }
  return [...live]
}

// ── Approval: official request → TSP key → the ORIGINAL sink ────────────────

test('an official approval request is answered on the TSP pane and resolves the ORIGINAL sink', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const delivered = harness.approvalRequest({
      toolName: 'bash',
      reason: 'needs the shell',
      signal: new AbortController().signal,
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the approval modal reached the TSP pane')
    assert.ok(harness.tern.output.text().includes('needs the shell'), 'the official reason is rendered')
    harness.tern.key('y')
    assert.equal(await delivered, 'allowed-once', 'the explicit y resolved the official approval answer')
    await waitFor(() => harness.tern.ops().some(op => op[0] === 'del' && String(op[1]).startsWith('layer.modal-')), 'the modal unmounted')
  } finally {
    await harness.dispose()
  }
})

// ── Question: official request → real controller → TSP form → sink ──────────

test('an official Question request is answered through the real controller and the official sink', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-1' },
      questions: [{ id: 'q1', question: 'Which target?', options: [{ label: 'alpha' }, { label: 'beta' }] }],
      signal: new AbortController().signal,
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the question form reached the pane')
    assert.ok(harness.tern.output.text().includes('Which target?'), 'the official question text is rendered')
    harness.tern.key('\r')
    harness.tern.key('\r')
    const answer = await delivered
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['alpha'] }] }, 'the official producer observed the real answers')
  } finally {
    await harness.dispose()
  }
})

test('an official CUA system-input approval renders fixed legacy rows without Other', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-legacy-cua-system-input' },
      questions: [{
        id: 'cua-system-input',
        question: 'Allow the agent to directly control your keyboard and mouse?',
        detail: 'Once allowed, the agent can send keystrokes and move or click the mouse, which may interrupt what you are doing. This permission applies only to this session and expires when you close the session or restart DeepSeek Harness.',
        options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
        intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
      }],
      signal: new AbortController().signal,
    })
    await waitFor(() => wireNodes({ frames: () => harness.tern.frames }).some(node => node.id.endsWith('.row-1')),
      'the fixed legacy rows reached the pane')
    const live = (): WireNode[] => wireNodes({ frames: () => harness.tern.frames })
    const row = (index: number): WireNode | undefined =>
      live().find(node => node.id.endsWith(`.row-${index}`))
    assert.ok(String(row(0)?.p.text ?? '').includes('Allow for this session'),
      'row 0 is the original Allow label')
    assert.ok(String(row(1)?.p.text ?? '').includes('Deny'),
      'row 1 is the original Deny label')
    assert.equal(row(2), undefined, 'fixed CUA system input offers no third Other row')
    assert.equal(live().some(node => String(node.p.text ?? '').includes('Type something.')), false,
      'no Other label is painted on the legacy form')
    harness.tern.key('\x1b[B')
    harness.tern.key('\x1b[B')
    await waitFor(() => String(row(1)?.p.text ?? '').startsWith('❯'),
      'Down clamps the cursor on Deny after two presses')
    assert.ok(!String(row(0)?.p.text ?? '').startsWith('❯'),
      'the cursor stayed on row 1 instead of wrapping to row 0')
    harness.tern.key('\r')
    await waitFor(() => live().some(node => node.id.endsWith('.review')
      && String(node.p.text ?? '').includes('Review your answers')), 'Enter opens Review')
    harness.tern.key('\r')
    assert.deepEqual(await delivered, { answers: [{ id: 'cua-system-input', selected: ['Deny'] }] },
      'the original fixed system-input answer reached the official sink')
  } finally {
    await harness.dispose()
  }
})

// ── Cold continued: projection → parked count → Alt+Q → late answer ─────────

test('a cold continued projection is parked, counted in the dock, and answered through Alt+Q', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: {
      active: [{
        callId: 'call-b3-continued',
        questions: [{ id: 'q-c', question: 'Late answer?', options: [{ label: 'yes' }, { label: 'no' }] }],
        state: 'continued',
      }],
      settled: [],
    },
  })
  try {
    // The attach-time reconcile discovered it as PARKED: no form stole the seat.
    await waitFor(() => harness.tern.output.text().includes('Continued questions: 1'), 'the dock shows the parked count')
    assert.equal(overlayAdds(harness.tern.ops()).length, 0, 'a cold discovery mounts no form')
    harness.tern.key('\x1bq')
    await waitFor(() => harness.tern.output.text().includes('call-b3-continued'), 'the Alt+Q list shows the parked row')
    harness.tern.key('\r')
    await waitFor(() => harness.tern.output.text().includes('Late answer?'), 'the controller mounted the real form')
    harness.tern.key('\r')   // adopt 'yes' and advance to review
    harness.tern.key('\r')   // submit the late answer
    await waitFor(() => harness.plane.continuedAnswers.length === 1, 'the official answerContinued sink received exactly one answer')
    assert.deepEqual(harness.plane.continuedAnswers[0]?.answer, { answers: [{ id: 'q-c', selected: ['yes'] }] })
  } finally {
    await harness.dispose()
  }
})

// ── The authoritative settled batch on the transcript row ───────────────────

test('the official settled batch reaches the tool row, and an EMPTY batch never falls back', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: {
      active: [],
      settled: [{ callId: 'call-b3-settled', answers: [{ id: 'q1', selected: ['yes'] }] }],
    },
  })
  try {
    for (const event of questionToolEvents('call-b3-settled', 'the question timed out')) harness.route(event as never)
    harness.surface.paintNow()
    const settled = '{"answers":[{"id":"q1","selected":["yes"]}]}'
    await waitFor(() => frameStrings(harness.tern.frames).includes(settled), 'the settled batch reached the row')
    assert.equal(frameStrings(harness.tern.frames).includes('the question timed out'), false, 'the timeout payload was replaced by the authoritative batch')
  } finally {
    await harness.dispose()
  }
})

test('an EMPTY settled batch is authoritative and does not fall back to the recorded result', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: { active: [], settled: [{ callId: 'call-b3-empty', answers: [] }] },
  })
  try {
    for (const event of questionToolEvents('call-b3-empty', 'the question timed out')) harness.route(event as never)
    harness.surface.paintNow()
    await waitFor(() => frameStrings(harness.tern.frames).includes('{"answers":[]}'), 'the empty batch reached the row')
    assert.equal(frameStrings(harness.tern.frames).includes('the question timed out'), false, 'an empty batch is a real settled outcome')
  } finally {
    await harness.dispose()
  }
})

// ── Lifecycle: teardown settles the live form and closes the SDK once ───────

test('disposal settles the live approval, closes the SDK exactly once and leaves input inert', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  let disposed = false
  try {
    const delivered = harness.approvalRequest({
      toolName: 'bash',
      reason: 'teardown',
      signal: new AbortController().signal,
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the modal opened')
    await harness.dispose()
    disposed = true
    assert.equal(await delivered, 'cancelled', 'the pending approval settled cancelled at teardown')
    assert.equal(harness.tern.closeBodies.length, 1, 'exactly one SDK close frame')
    const frames = harness.tern.frames.length
    harness.tern.key('y')
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(harness.tern.frames.length, frames, 'input after retirement stays inert')
  } finally {
    if (!disposed) await harness.dispose()
  }
})

// ── F4: the settled lookup is read even when the recorded result is empty ────

test('a settled batch reaches a row whose recorded result is EMPTY', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: {
      active: [],
      settled: [{ callId: 'call-b3-empty-result', answers: [{ id: 'q1', selected: ['yes'] }] }],
    },
  })
  try {
    for (const event of questionToolEvents('call-b3-empty-result', '')) harness.route(event as never)
    harness.surface.paintNow()
    const settled = '{"answers":[{"id":"q1","selected":["yes"]}]}'
    await waitFor(() => frameStrings(harness.tern.frames).includes(settled),
      'the official settled batch reached the row with no recorded result')
  } finally {
    await harness.dispose()
  }
})

test('control: with no settled entry an empty recorded result still renders no result body', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    for (const event of questionToolEvents('call-b3-no-settlement', '')) harness.route(event as never)
    harness.surface.paintNow()
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(
      frameStrings(harness.tern.frames).some(text => text.includes('"answers"')),
      false,
      'an absent settled entry fabricates no result body',
    )
  } finally {
    await harness.dispose()
  }
})

// ── F6.2: the official approval sink covers rejection and every abort shape ──

test('rejection and each abort shape settle through the official approval sink', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const rejected = harness.approvalRequest({ toolName: 'bash', reason: 'no thanks', signal: new AbortController().signal })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the modal opened')
    harness.tern.key('n')
    assert.equal(await rejected, 'rejected', 'the explicit n resolved the official rejection')

    const already = new AbortController()
    already.abort()
    assert.equal(await harness.approvalRequest({ toolName: 'bash', reason: 'gone', signal: already.signal }), 'cancelled')
    assert.equal(overlayAdds(harness.tern.ops()).length, 1, 'an already-aborted request never mounts')

    const activeAbort = new AbortController()
    const active = harness.approvalRequest({ toolName: 'bash', reason: 'active', signal: activeAbort.signal })
    const queuedAbort = new AbortController()
    const queued = harness.approvalRequest({ toolName: 'bash', reason: 'queued', signal: queuedAbort.signal })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the active modal opened')
    queuedAbort.abort()
    assert.equal(await queued, 'cancelled', 'a queued abort settles only its own request')
    activeAbort.abort()
    assert.equal(await active, 'cancelled', 'an active abort settles cancelled — never an allow')

    const allowed = harness.approvalRequest({ toolName: 'bash', reason: 'final', signal: new AbortController().signal })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 3, 'the last modal opened')
    harness.tern.key('y')
    assert.equal(await allowed, 'allowed-once', 'the ONE answerer stays interactive after every abort')
  } finally {
    await harness.dispose()
  }
})

// ── F6.4: reentrant successors and mixed Question/Approval handoff ──────────

test('a successor created from the answered request is not answered by the same key', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    // The production reentry shape: the official consumer of the FIRST answer
    // immediately asks again (a microtask reentry, not a pre-created pair).
    const first = harness.approvalRequest({ toolName: 'bash', reason: 'first', signal: new AbortController().signal })
    const successor = first.then(() => harness.approvalRequest({ toolName: 'bash', reason: 'successor', signal: new AbortController().signal }))
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the first modal opened')
    harness.tern.key('y')
    assert.equal(await first, 'allowed-once')
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the successor took the seat')
    assert.equal(String(await Promise.race([successor, new Promise(resolve => setTimeout(() => resolve('pending'), 150))])), 'pending',
      'the key that answered the first request settled nothing else')
    harness.tern.key('n')
    assert.equal(await successor, 'rejected', 'the successor needed its OWN key')
  } finally {
    await harness.dispose()
  }
})

test('a question created while an approval owns the seat waits its turn (mixed handoff)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const approval = harness.approvalRequest({ toolName: 'bash', reason: 'owns the seat', signal: new AbortController().signal })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the approval modal opened')
    // A question arrives while the approval is up: it must QUEUE, not replace.
    const question = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-mixed' },
      questions: [{ id: 'q-mixed', question: 'Pick', options: [{ label: 'A' }] }],
      signal: new AbortController().signal,
    })
    // "Queued, not preempted" is checked on the frames the ask itself produced:
    // the seat's own add/focus ops are synchronous, so draining one turn is the
    // whole effect of the request having been made. The handoff below is then
    // proven by the successor's own seat-taking frame.
    await Promise.resolve()
    assert.equal(overlayAdds(harness.tern.ops()).length, 1, 'the queued question did not steal the seat')
    harness.tern.key('y')
    assert.equal(await approval, 'allowed-once')
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the queued question took the seat')
    assert.ok(harness.tern.output.text().includes('Pick'), 'the question form is the one now presented')
    harness.tern.key('\r')   // adopt A
    harness.tern.key('\r')   // submit
    assert.deepEqual(await question, { answers: [{ id: 'q-mixed', selected: ['A'] }] })
  } finally {
    await harness.dispose()
  }
})

test('an approval created while a question owns the seat waits its turn', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const question = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-sym' },
      questions: [{ id: 'q-sym', question: 'Pick', options: [{ label: 'A' }] }],
      signal: new AbortController().signal,
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the question owns the seat')
    const approval = harness.approvalRequest({ toolName: 'bash', reason: 'queued behind the question', signal: new AbortController().signal })
    await Promise.resolve()
    assert.equal(overlayAdds(harness.tern.ops()).length, 1, 'the approval queued instead of preempting')
    harness.tern.key('\r')   // adopt A
    harness.tern.key('\r')   // submit
    assert.deepEqual(await question, { answers: [{ id: 'q-sym', selected: ['A'] }] })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the queued approval took the seat afterwards')
    assert.ok(harness.tern.output.text().includes('queued behind the question'), 'the approval form is the one now shown')
    harness.tern.key('y')
    assert.equal(await approval, 'allowed-once')
  } finally {
    await harness.dispose()
  }
})

test('a reentrant official request created inside a controller projection READ does not preempt the form', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    let reentered: Promise<unknown> | undefined
    const question = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-readreentry' },
      questions: [{ id: 'q-read', question: 'Pick', options: [{ label: 'A' }] }],
      signal: new AbortController().signal,
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the question opened')
    // EVERY projection read the controller performs now creates an official
    // approval SYNCHRONOUSLY — a callback reentry inside the port read path.
    harness.plane.onProjectionRead = () => {
      if (reentered !== undefined) return
      reentered = harness.approvalRequest({ toolName: 'bash', reason: 'reentrant read', signal: new AbortController().signal })
    }
    harness.route({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    await waitFor(() => reentered !== undefined, 'the reentrant request was created inside the read')
    harness.plane.onProjectionRead = undefined
    assert.equal(overlayAdds(harness.tern.ops()).length, 1, 'the reentrant approval did not preempt the active question')
    harness.tern.key('\r')
    harness.tern.key('\r')
    assert.deepEqual(await question, { answers: [{ id: 'q-read', selected: ['A'] }] })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the queued approval took the seat')
    harness.tern.key('y')
    assert.equal(await reentered, 'allowed-once')
  } finally {
    await harness.dispose()
  }
})

// ── F6.1: the genuine timed claim → timeout → continued → late answer ───────

test('a real timed claim times out into the continued form (the official sink sees ASK_TIMED_OUT)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ remainingMs: 150 })
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-timed', timed: true },
      questions: [{ id: 'q-timed', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }],
      signal: new AbortController().signal,
    }).then(value => value, (error: unknown) => error)
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the timed form opened')
    assert.ok(harness.tern.output.text().includes('Foreground wait'), 'the real countdown status is rendered')

    // Wait for the real timeout result before publishing the Host's continued fact.
    const timedOut = await delivered
    assert.equal((timedOut as { code?: string }).code, 'ASK_TIMED_OUT')
    harness.plane.markContinued('call-b3-timed', [{ id: 'q-timed', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }])
    await waitFor(() => harness.tern.output.text().includes('The Agent continued'), 'the continued form was offered', 8_000)

    // SAME CALL, the rest of the chain: park it, reach it through the dock +
    // Alt+Q, answer late, and see the authority confirm the queued answer and
    // the settled result card.
    // The continued page is the OPTION LIST, so ONE Escape parks the form. A
    // second Escape would leave the modal seat and reach the main cancel path,
    // which this test asserts never happens.
    harness.tern.key('\x1b')
    await waitFor(() => harness.tern.output.text().includes('Continued questions: 1'), 'the parked count is in the dock', 8_000)
    assert.equal(harness.cancelCalls(), 0, 'parking a continued form never reaches the main cancel path')
    harness.tern.key('\x1b[113;3u')  // Alt+Q (CSI-u): the fresh authoritative list
    await waitFor(() => harness.tern.output.text().includes('call-b3-timed'), 'the parked row is listed', 8_000)
    harness.tern.key('\r')     // reopen through the controller's own recheck
    await waitFor(() => harness.tern.output.text().includes('The Agent continued'), 'the reopened late-answer form is presented', 8_000)
    harness.tern.key('\r')     // adopt A
    harness.tern.key('\r')     // submit the late answer
    await waitFor(() => harness.plane.continuedAnswers.length === 1, 'the official answerContinued sink got exactly one answer', 8_000)
    assert.deepEqual(harness.plane.continuedAnswers[0]?.answer, { answers: [{ id: 'q-timed', selected: ['A'] }] })
    await waitFor(() => harness.tern.output.text().includes('queued'), 'the authority confirmed the queued reply', 8_000)

    // §3.9's retained-row contract: the tool row is on screen FIRST, carrying
    // its recorded timeout payload, and the later authoritative batch must
    // UPDATE that same node (a re-created row would prove nothing).
    for (const event of questionToolEvents('call-b3-timed', 'the recorded timeout payload')) harness.route(event as never)
    harness.surface.paintNow()
    await waitFor(() => harness.tern.output.text().includes('the recorded timeout payload'), 'the timeout row is on screen first', 8_000)
    // A nested node rides its parent's `add` payload, so the row identity is
    // collected by walking the payloads rather than by scanning op ids.
    const resultRowIds = (): string[] => {
      const ids: string[] = []
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) { for (const item of value) visit(item); return }
        if (typeof value !== 'object' || value === null) return
        const record = value as { readonly id?: unknown; readonly c?: unknown }
        if (typeof record.id === 'string' && record.id.endsWith('.result')) ids.push(record.id)
        visit(record.c)
      }
      for (const frame of harness.tern.frames) visit(frame.ops)
      return ids
    }
    const rowIds = resultRowIds()
    const rowId = rowIds[rowIds.length - 1]
    assert.notEqual(rowId, undefined, 'the timeout row has its own node identity')

    harness.plane.settle('call-b3-timed', [{ id: 'q-timed', selected: ['A'] }])
    harness.surface.paintNow()
    // The wire text encodes the payload as JSON inside the frame, so the
    // assertion reads the row's OWN ops rather than a raw substring.
    // PR2: a retained Main root is updated by targeted ops under its own
    // subtree, so a late settled answer can arrive as a descendant `add`.
    // The last update of the retained row is read by id OR by its subtree.
    const rowOps = (): Op[] => harness.tern.ops().filter(op => typeof op[1] === 'string'
      && (op[1] === rowId || op[1].startsWith(`${rowId}.`)))
    /** The payload of the LATEST wire update to the retained `.result` node.
     *  A targeted Main diff may replace its text with a `set`/`text` op or add
     *  the whole root with a nested result child; ops are read newest-first so
     *  the initial timeout payload can never shadow the settled batch. */
    const textInAdd = (op: Op): string | undefined => {
      if (op[0] !== 'add') return undefined
      const visit = (node: { readonly id?: string; readonly p?: Record<string, unknown>; readonly c?: readonly unknown[] }): string | undefined => {
        if (node.id === rowId && typeof node.p?.text === 'string') return String(node.p.text)
        for (const child of node.c ?? []) {
          const found = visit(child as never)
          if (found !== undefined) return found
        }
        return undefined
      }
      return visit(op[4] as never)
    }
    const rowUpdateText = (): string => {
      const ops = harness.tern.ops()
      for (let index = ops.length - 1; index >= 0; index -= 1) {
        const op = ops[index]!
        if (typeof op[1] !== 'string') continue
        if (op[1] === rowId && op[0] === 'text') return String(op[3])
        if (op[1] === rowId && op[0] === 'set' && typeof op[2].text === 'string') return String(op[2].text)
        if (op[1] === rowId && op[0] === 'set') return JSON.stringify(op[2])
        if (op[0] === 'add' && (op[1] === rowId || op[1].startsWith('main.'))) {
          const text = textInAdd(op)
          if (text !== undefined) return text
        }
      }
      return ''
    }
    const expectedBatch = JSON.stringify({ answers: [{ id: 'q-timed', selected: ['A'] }] })
    await waitFor(() => rowUpdateText() === expectedBatch,
      'the retained row carries the EXACT authoritative batch (never a wrong/empty one)', 8_000)
    assert.equal(rowOps().some(op => op[0] === 'del'), false, 'the retained row was never deleted and re-created')
    assert.deepEqual(resultRowIds(), rowIds, 'no second result row was created for the same call')

    // The removal control: with the settled entry gone the SAME row falls back
    // to its own recorded result (never a stale batch).
    const state = harness.plane.states.get(SESSION_ID)
    assert.ok(state !== undefined)
    state.questions.settled = []
    harness.surface.paintNow()
    await waitFor(() => {
      const latest = harness.tern.ops().filter(op => op[1] === rowId && (op[0] === 'text' || op[0] === 'set')).at(-1)
      return JSON.stringify(latest ?? {}).includes('the recorded timeout payload')
    }, 'dropping the settled entry falls the same row back to its recorded result', 8_000)
  } finally {
    await harness.dispose()
  }
})

test('a real answer mutation before the deadline freezes the countdown', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ remainingMs: 300 })
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-frozen', timed: true },
      questions: [{ id: 'q-frozen', question: 'Pick any', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
      signal: new AbortController().signal,
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the timed form opened')
    harness.tern.key(' ')    // a REAL answer mutation: the controller freezes
    await waitFor(() => harness.tern.output.text().includes('Editing —'), 'the countdown froze on the real mutation')
    await new Promise(resolve => setTimeout(resolve, 1_500))
    assert.equal(overlayAdds(harness.tern.ops()).length, 1, 'the frozen form is still the seat')
    assert.equal(harness.tern.output.text().includes('The Agent continued'), false, 'a frozen form never times out')
    harness.tern.key('\r')   // continue -> review
    harness.tern.key('\r')   // submit
    assert.deepEqual(await delivered, { answers: [{ id: 'q-frozen', selected: ['A'] }] })
  } finally {
    await harness.dispose()
  }
})

test('the Host closing the timed wait rejects ASK_ABORTED, never a user cancel', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ remainingMs: 5_000 })
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-hostended', timed: true },
      questions: [{ id: 'q-host', question: 'Pick', options: [{ label: 'A' }] }],
      signal: new AbortController().signal,
    }).then(value => value, (error: unknown) => error)
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the timed form opened')
    harness.plane.endClaim()
    const ended = await delivered
    assert.equal((ended as { code?: string }).code, 'ASK_ABORTED', 'the Host-ended wait is aborted, not cancelled by the user')
  } finally {
    await harness.dispose()
  }
})

// ── F6.3: currentness — retirement never writes into the new session ────────

test('a retired request cannot touch the new session, and B gets a FRESH seat identity', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: {
      active: [],
      settled: [{ callId: 'call-b3-cross', answers: [{ id: 'q-a', selected: ['ANS-ONLY-IN-A'] }] }],
    },
  })
  try {
    const aSignal = new AbortController()
    const pending = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-live-a' },
      questions: [{ id: 'q-live-a', question: 'A question', options: [{ label: 'A' }] }],
      signal: aSignal.signal,
    }).then(value => value, (error: unknown) => error)
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the A form opened')

    // The surface moves to B: the production router re-derives answerability.
    harness.setSession('session-b3-beta')
    harness.route({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    const composer = harness.surface.composer
    composer.setDraft('B draft')

    // The Host waterfall owns a LIVE request's retirement; the seat must follow
    // it without writing into the session now on screen.
    const opsBefore = harness.tern.ops().length
    aSignal.abort()
    const retired = await pending
    assert.equal((retired as { code?: string }).code, 'ASK_ABORTED',
      'the Host-ended request is classified ABORTED, never a user cancel')
    await waitFor(() => harness.tern.ops().some(op => op[0] === 'del' && op[1] === 'layer.modal-1'),
      'the retired A modal left the pane')
    const retirementDelta = harness.tern.ops().slice(opsBefore)
    assert.equal(retirementDelta.some(op => op[0] === 'add' && String(op[1]).startsWith('layer.modal-')), false,
      'the retirement mounted NO form: the delta adds no overlay at all')
    assert.equal(composer.getDraft(), 'B draft', "the retired request never wrote into B's composer")

    // B's own request gets its OWN seat identity (never a reused A overlay).
    const bQuestion = harness.questionRequest({
      agent: { session: { id: 'session-b3-beta' } },
      wait: { callId: 'call-b3-b' },
      questions: [{ id: 'q-b', question: 'B question', options: [{ label: 'X' }] }],
      signal: new AbortController().signal,
    })
    await waitFor(() => harness.tern.output.text().includes('B question'), "B's own form is presented")
    assert.deepEqual(overlayAdds(harness.tern.ops()), ['layer.modal-1', 'layer.modal-2'],
      "B's form is a FRESH seat id, not the retired A overlay")
    harness.tern.key('\r')   // adopt X
    harness.tern.key('\r')   // submit
    assert.deepEqual(await bQuestion, { answers: [{ id: 'q-b', selected: ['X'] }] })

    // The same callId in B carries none of A's settled answers.
    for (const event of questionToolEvents('call-b3-cross', 'the recorded timeout payload')) harness.route(event as never)
    harness.surface.paintNow()
    await waitFor(() => frameStrings(harness.tern.frames).includes('the recorded timeout payload'),
      'the current Session row carries its own recorded result')
    assert.equal(frameStrings(harness.tern.frames).some(text => text.includes('ANS-ONLY-IN-A')), false,
      "another session's settled answers never reach this session's row")
  } finally {
    await harness.dispose()
  }
})

// ── F6.1: the claim lifetime is released when the surface retires ────────────

test('disposing the surface releases the live Host claim (the caller lifetime)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ remainingMs: 30_000 })
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-b3-release', timed: true },
      questions: [{ id: 'q-release', question: 'Pick', options: [{ label: 'A' }] }],
      signal: new AbortController().signal,
    }).then(value => value, (error: unknown) => error)
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the timed form opened with a held claim')
    assert.equal(harness.plane.claimReleases, 0, 'the claim is held while the form is up')
    await harness.dispose()
    assert.equal(harness.plane.claimReleases, 1, 'the surface teardown released the claim exactly once')
    assert.equal((await delivered as { code?: string }).code, 'ASK_ABORTED',
      'a claim the surface released ends the request as ABORTED')
  } finally {
    await harness.dispose()
  }
})

// ── Findings F9/F10: per-request identity and admission currentness ─────────

test('two approvals sharing ONE borrowed cancellation scope are BOTH withdrawn at publication', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    // The official request's signal is a BORROWED caller cancellation scope: two
    // legal approvals may share it. Each presentation must still be separately
    // addressable, or the queued one survives into the replacement.
    const shared = new AbortController()
    const sessionRef = { session: { id: SESSION_ID } }
    const first = harness.approvalRequest({ agent: sessionRef, toolName: 'bash', reason: 'first', signal: shared.signal })
    const second = harness.approvalRequest({ agent: sessionRef, toolName: 'bash', reason: 'second', signal: shared.signal })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the first prompt is presented')
    assert.ok(harness.tern.output.text().includes('first'), 'the first prompt owns the seat')

    // The replacement Session is published: BOTH presentations must leave.
    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    await waitFor(() => liveOverlays(harness.tern.ops()).length === 0,
      'the queued second prompt was NOT promoted after the sweep')

    // Only the Host's own lifetime settles them, fail-closed.
    shared.abort()
    assert.equal(await first, 'cancelled')
    assert.equal(await second, 'cancelled')
  } finally {
    await harness.dispose()
  }
})

test('answering the FIRST of two shared-scope approvals does not erase the SECOND request\'s registration', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const shared = new AbortController()
    const sessionRef = { session: { id: SESSION_ID } }
    const first = harness.approvalRequest({ agent: sessionRef, toolName: 'bash', reason: 'first', signal: shared.signal })
    const second = harness.approvalRequest({ agent: sessionRef, toolName: 'bash', reason: 'second', signal: shared.signal })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the first prompt is presented')
    harness.tern.key('y')
    assert.equal(await first, 'allowed-once', 'the first approval is answered explicitly')
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the queued prompt took the seat')

    // The first request's settlement must not have deleted the second's
    // registration: the publication sweep still finds it.
    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    await waitFor(() => liveOverlays(harness.tern.ops()).length === 0,
      'the pending second prompt was withdrawn by the sweep')
    shared.abort()
    assert.equal(await second, 'cancelled')
  } finally {
    await harness.dispose()
  }
})

test('a replaced subject\'s request that arrives AFTER the publication never mounts', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  let release: (() => void) | undefined
  try {
    // A legal upstream waterfall middleware awaits before calling `next`, so the
    // request reaches this answerer only after the replacement was published.
    const original = harness.plane.listeners.get('user-questions/request')
    assert.ok(original !== undefined, 'the Direct port registered the question listener')
    const held = new Promise<void>(resolve => { release = resolve })
    let admitted = false
    harness.plane.listeners.set('user-questions/request', (request, next) => held.then(() => {
      admitted = true
      return original(request, next)
    }))
    const abort = new AbortController()
    let settledAs: string | undefined
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-late' },
      questions: [{ id: 'q-late', question: 'Late?', options: [{ label: 'yes' }] }],
      signal: abort.signal,
    })
    void delivered.then(
      () => { settledAs = 'answered' },
      (error: unknown) => { settledAs = String((error as { readonly code?: unknown }).code) },
    )
    assert.deepEqual(overlayAdds(harness.tern.ops()), [], 'nothing is presented while the middleware holds it')

    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    release!()
    // The proof is the REAL admission, not a timer: the listener was invoked...
    await waitFor(() => admitted, 'the delayed request reached the Direct listener')
    // ...and the answerer refused it synchronously.
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(overlayAdds(harness.tern.ops()), [],
      'the replaced subject\'s late request is never mounted into the replacement')
    assert.equal(settledAs, undefined, 'it keeps its own lifetime (no fabricated settlement)')

    abort.abort()
    await waitFor(() => settledAs !== undefined, 'its own lifetime ends it')
    assert.equal(settledAs, 'ASK_ABORTED', 'the Host end classifies it ASK_ABORTED')
  } finally {
    // A held middleware always has a fallback release: a failing assertion must
    // never leave the fake Host's request chain parked.
    release?.()
    await harness.dispose()
  }
})

// ── Findings F11/F12: refused-admission ownership and opening consistency ────

test('a refused approval admission is drained by the surface teardown (and its borrowed listener detached)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  let release: (() => void) | undefined
  try {
    // A legal upstream delay: the request reaches the answerer only after the
    // replacement was published, so it is refused at admission and NEVER
    // registered in the seat or the live-approval registry.
    const original = harness.plane.listeners.get('approval/request')
    assert.ok(original !== undefined, 'the Direct port registered the approval listener')
    const held = new Promise<void>(resolve => { release = resolve })
    harness.plane.listeners.set('approval/request', (request, next) => held.then(() => original(request, next)))
    const host = new AbortController()
    let settledAs: string | undefined
    const delivered = harness.approvalRequest({
      agent: { session: { id: SESSION_ID } },
      toolName: 'bash',
      reason: 'refused admission',
      signal: host.signal,
    })
    void delivered.then(
      value => { settledAs = String(value) },
      (error: unknown) => { settledAs = `rejected:${String(error)}` },
    )
    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    release!()
    await waitFor(() => getEventListeners(host.signal, 'abort').length === 1,
      'the refused admission wired the borrowed Host lifetime')
    await Promise.resolve()
    assert.deepEqual(overlayAdds(harness.tern.ops()), [], 'a refused admission mounts nothing')
    assert.equal(settledAs, undefined, 'a refused admission does not settle early')

    // The surface teardown owns this wait: it must drain it exactly once and
    // detach the borrowed listener instead of leaving an unowned pending promise.
    harness.surface.dispose()
    await waitFor(() => settledAs !== undefined, 'the surface teardown settled the refused admission')
    assert.equal(settledAs, 'cancelled', 'the fail-closed outcome, never an allow')
    assert.equal(getEventListeners(host.signal, 'abort').length, 0,
      'the borrowed Host listener was detached with the drained wait')
    harness.surface.dispose()
    assert.equal(settledAs, 'cancelled', 'a repeated dispose is inert')
  } finally {
    // A held middleware always has a fallback release: a failing assertion must
    // never leave the fake Host's request chain parked.
    release?.()
    await harness.dispose()
  }
})

test('a signal-less refused admission settles fail-closed at admission (never waits for TUI exit)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  let release: (() => void) | undefined
  try {
    const original = harness.plane.listeners.get('approval/request')
    assert.ok(original !== undefined)
    const held = new Promise<void>(resolve => { release = resolve })
    harness.plane.listeners.set('approval/request', (request, next) => held.then(() => original(request, next)))
    let settledAs: string | undefined
    const delivered = harness.approvalRequest({
      agent: { session: { id: SESSION_ID } },
      toolName: 'bash',
      reason: 'signal-less refused admission',
    })
    void delivered.then(
      value => { settledAs = String(value) },
      (error: unknown) => { settledAs = `rejected:${String(error)}` },
    )
    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    release!()
    // The official signal is optional, so THIS owner is the only possible end:
    // an already-inadmissible request settles at admission (P2-A) instead of
    // waiting for the surface teardown.
    await waitFor(() => settledAs !== undefined, 'the refused admission settled at admission')
    assert.equal(settledAs, 'cancelled', 'fail-closed, never an allow')
    // A teardown afterwards is still inert and leaves nothing behind.
    harness.surface.dispose()
    assert.equal(settledAs, 'cancelled')
  } finally {
    // A held middleware always has a fallback release: a failing assertion must
    // never leave the fake Host's request chain parked.
    release?.()
    await harness.dispose()
  }
})

test('an OPENING target\'s flow is admitted, survives the ordinary reconcile, and is retired on rollback', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const token = harness.surface.openingJournal.begin('session-target')
    const abort = new AbortController()
    let settledAs: string | undefined
    const delivered = harness.questionRequest({
      agent: { session: { id: 'session-target' } },
      wait: { callId: 'call-opening' },
      questions: [{ id: 'q-opening', question: 'Opening target?', options: [{ label: 'yes' }] }],
      signal: abort.signal,
    })
    void delivered.then(
      () => { settledAs = 'answered' },
      (error: unknown) => { settledAs = String((error as { readonly code?: unknown }).code) },
    )
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1,
      'the opening target\'s request IS admitted (a tentative opening is not a replacement)')

    // The ordinary activity poll must NOT treat the opening target as replaced.
    const withdrawalsBefore = harness.withdrawalBatches.length
    harness.surface.reconcileInteractionPresentation()
    // The actual presenter receives the synchronous withdrawal batch before
    // SDK frame coalescing. No opening lifetime may be in that batch.
    assert.equal(harness.withdrawalBatches.slice(withdrawalsBefore).reduce((sum, count) => sum + count, 0), 0,
      'ordinary reconciliation withdraws no opening-target lifetime')
    assert.equal(harness.surface.openingJournal.isOpening('session-target'), true, 'the journal is still opening it')
    assert.equal(
      harness.tern.ops().some(op => op[0] === 'del' && /^layer\.modal-/u.test(String(op[1]))), false,
      'the ordinary reconcile committed NO withdrawal frame for the opening target')
    assert.deepEqual(liveOverlays(harness.tern.ops()).length, 1,
      'the opening target keeps its flow through the ordinary reconcile')
    assert.equal(settledAs, undefined, 'and its request is untouched')

    // The opening is ROLLED BACK (cleared without publication): the same rule that
    // admitted it now retires it, without waiting for a publication that never comes.
    harness.surface.openingJournal.clear(token)
    harness.surface.reconcileInteractionPresentation()
    await waitFor(() => liveOverlays(harness.tern.ops()).length === 0,
      'the rolled-back target\'s flow is retired by the ordinary pass')
    assert.equal(harness.withdrawalBatches.slice(withdrawalsBefore).reduce((sum, count) => sum + count, 0), 1,
      'rollback withdraws exactly the previously admitted lifetime')
    assert.equal(settledAs, undefined, 'the presentation-only retirement settles nothing')

    abort.abort()
    await waitFor(() => settledAs !== undefined, 'its own lifetime ends it')
    assert.equal(settledAs, 'ASK_ABORTED', 'the Host end classifies it ASK_ABORTED')
  } finally {
    await harness.dispose()
  }
})

test('a request admitted only AFTER the surface ended takes the fail-closed cancellation (never a new unowned wait)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  let release: (() => void) | undefined
  try {
    // The DECLARED one-sided stand-in chain (this fake Host plane's listener map,
    // invoked directly — this witness exercises no Cordis dispatch) still holds the
    // request when the surface ends: the answerer is reached only afterwards, so a
    // registration here could never be drained by anyone.
    const original = harness.plane.listeners.get('approval/request')
    assert.ok(original !== undefined, 'the Direct port registered the approval listener')
    const held = new Promise<void>(resolve => { release = resolve })
    harness.plane.listeners.set('approval/request', (request, next) => held.then(() => original(request, next)))
    const host = new AbortController()
    let withSignal: string | undefined
    let withoutSignal: string | undefined
    // A session that is neither the shown one nor an opening target: the request
    // is NON-admissible, so it reaches the REFUSED branch (never the seat's own
    // disposed guard, which would mask a missing owner fence).
    const first = harness.approvalRequest({
      agent: { session: { id: 'session-foreign' } },
      toolName: 'bash',
      reason: 'admitted after the end (with signal)',
      signal: host.signal,
    })
    const second = harness.approvalRequest({
      agent: { session: { id: 'session-foreign' } },
      toolName: 'bash',
      reason: 'admitted after the end (no signal)',
    })
    void first.then(value => { withSignal = String(value) }, error => { withSignal = `rejected:${String(error)}` })
    void second.then(value => { withoutSignal = String(value) }, error => { withoutSignal = `rejected:${String(error)}` })

    // The surface ends (interaction owner, renderer release) while the requests
    // are still upstream.
    harness.surface.dispose()
    await harness.surface.whenRendererReleased()
    assert.equal(withSignal, undefined, 'nothing settled before the request arrived')
    assert.equal(withoutSignal, undefined, 'nothing settled before the request arrived')

    release!()
    await waitFor(() => withSignal !== undefined && withoutSignal !== undefined,
      'both post-dispose admissions took the fail-closed cancellation')
    assert.equal(withSignal, 'cancelled', 'never a registration nothing can drain')
    assert.equal(withoutSignal, 'cancelled', 'the signal-less shape is settled too, never pending')
    assert.equal(getEventListeners(host.signal, 'abort').length, 0, 'no borrowed listener was attached after the end')
    harness.surface.dispose()
    assert.equal(withSignal, 'cancelled', 'a repeated disposal stays inert')
    assert.equal(withoutSignal, 'cancelled')
  } finally {
    release?.()
    await harness.dispose()
  }
})

// ── External review P2-1/P2-2: late continued offers and signal-less waits ──

test('a late continued offer never mounts into the replacement published while it waited', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ remainingMs: 60 })
  try {
    let outcome: string | undefined
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-late-offer', timed: true },
      questions: [{ id: 'q-late-offer', question: 'Late offer?', options: [{ label: 'yes' }] }],
      signal: new AbortController().signal,
    })
    void delivered.then(
      () => { outcome = 'answered' },
      (error: unknown) => { outcome = String((error as { readonly code?: unknown }).code) },
    )
    // The foreground wait times out: the controller now waits (bounded) for the
    // official `continued` projection, which is still absent.
    await waitFor(() => outcome === 'ASK_TIMED_OUT', 'the foreground wait timed out')
    const addsBefore = overlayAdds(harness.tern.ops()).length
    await waitFor(() => liveOverlays(harness.tern.ops()).length === 0, 'the timed-out form left the seat')

    // The replacement is published while the offer is still waiting...
    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    // ...and A's projection NOW exposes the call as `continued`.
    const state = harness.plane.states.get(SESSION_ID) ?? { questions: { active: [] as unknown[], settled: [] as unknown[] } }
    harness.plane.states.set(SESSION_ID, state)
    state.questions.active.push({
      callId: 'call-late-offer',
      questions: [{ id: 'q-late-offer', question: 'Late offer?', options: [{ label: 'yes' }] }],
      state: 'continued',
    })

    // Give the bounded offer loop several of its polling cycles.
    await new Promise<void>(resolve => { setTimeout(resolve, 400) })
    assert.equal(overlayAdds(harness.tern.ops()).length, addsBefore,
      'the late offer never mounted into the replacement')
    assert.deepEqual(liveOverlays(harness.tern.ops()), [], 'the replacement still owns the seat')
    assert.equal(state.questions.active.length, 1,
      'the official continued call stays exactly as answerable as the Host made it')
  } finally {
    await harness.dispose()
  }
})

test('signal-less live requests are settled by the replacement (fail-closed, never left hanging)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    // The official signal is OPTIONAL for both kinds: these requests have no
    // lifetime of their own, so only this owner can ever end them.
    let questionOutcome: string | undefined
    let approvalOutcome: string | undefined
    const question = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-nosignal-question' },
      questions: [{ id: 'q-nosignal', question: 'No signal?', options: [{ label: 'yes' }] }],
    })
    const approval = harness.approvalRequest({
      agent: { session: { id: SESSION_ID } },
      toolName: 'bash',
      reason: 'no signal',
    })
    void question.then(
      () => { questionOutcome = 'answered' },
      (error: unknown) => { questionOutcome = String((error as { readonly code?: unknown }).code) },
    )
    void approval.then(
      value => { approvalOutcome = String(value) },
      (error: unknown) => { approvalOutcome = `rejected:${String(error)}` },
    )
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the first request is presented')
    assert.equal(questionOutcome, undefined, 'nothing is settled while its Session is still admissible')

    // The replacement: the presentation leaves AND the signal-less requests are
    // settled by their owner (only the Host's own lifetime could do it otherwise).
    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    await waitFor(() => questionOutcome !== undefined && approvalOutcome !== undefined,
      'the replacement settled both signal-less requests')
    assert.equal(questionOutcome, 'ASK_ABORTED', 'a session-driven end, never a user cancel')
    assert.equal(approvalOutcome, 'cancelled', 'the approval stays fail-closed, never an allow')
    assert.deepEqual(liveOverlays(harness.tern.ops()), [], 'no stale slot is left behind')
  } finally {
    await harness.dispose()
  }
})

test('an inadmissible request with NO Host lifetime settles at admission (no TUI exit needed)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  let release: (() => void) | undefined
  try {
    // Both kinds are held by a legal upstream middleware and released only AFTER
    // the replacement was published: they reach the answerers already
    // inadmissible, and neither carries a Host lifetime.
    const questionOriginal = harness.plane.listeners.get('user-questions/request')
    const approvalOriginal = harness.plane.listeners.get('approval/request')
    assert.ok(questionOriginal !== undefined && approvalOriginal !== undefined,
      'the Direct port registered both listeners')
    const held = new Promise<void>(resolve => { release = resolve })
    harness.plane.listeners.set('user-questions/request', (request, next) => held.then(() => questionOriginal(request, next)))
    harness.plane.listeners.set('approval/request', (request, next) => held.then(() => approvalOriginal(request, next)))
    let questionOutcome: string | undefined
    let approvalOutcome: string | undefined
    const question = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-p2a-question' },
      questions: [{ id: 'q-p2a', question: 'Late?', options: [{ label: 'yes' }] }],
    })
    const approval = harness.approvalRequest({
      agent: { session: { id: SESSION_ID } },
      toolName: 'bash',
      reason: 'late admission',
    })
    void question.then(
      () => { questionOutcome = 'answered' },
      (error: unknown) => { questionOutcome = String((error as { readonly code?: unknown }).code) },
    )
    void approval.then(
      value => { approvalOutcome = String(value) },
      (error: unknown) => { approvalOutcome = `rejected:${String(error)}` },
    )

    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    release!()
    await waitFor(() => questionOutcome !== undefined && approvalOutcome !== undefined,
      'both late requests settled at admission — WITHOUT any surface teardown')
    assert.equal(questionOutcome, 'ASK_ABORTED', 'the Question keeps its truthful Host-side classification')
    assert.equal(approvalOutcome, 'cancelled', 'the approval stays fail-closed, never an allow')
    assert.deepEqual(overlayAdds(harness.tern.ops()), [], 'neither late request was ever presented')

    // POSITIVE CONTROL: the surface is still alive and usable (nothing was
    // disposed to settle them) — the CURRENT subject's request presents normally.
    const current = harness.questionRequest({
      agent: { session: { id: 'session-b' } },
      wait: { callId: 'call-still-alive' },
      questions: [{ id: 'q-alive', question: 'Alive?', options: [{ label: 'yes' }] }],
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the replacement still presents its own request')
    harness.tern.key('\r')
    harness.tern.key('\r')
    assert.deepEqual(await current, { answers: [{ id: 'q-alive', selected: ['yes'] }] })
  } finally {
    release?.()
    await harness.dispose()
  }
})

test('a publication withdraws several replaced approvals atomically and the successor takes over', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const aRef = { session: { id: SESSION_ID } }
    const firstAbort = new AbortController()
    const secondAbort = new AbortController()
    let first: string | undefined
    let second: string | undefined
    void harness.approvalRequest({ agent: aRef, toolName: 'bash', reason: 'A first', signal: firstAbort.signal })
      .then(value => { first = String(value) })
    void harness.approvalRequest({ agent: aRef, toolName: 'bash', reason: 'A second', signal: secondAbort.signal })
      .then(value => { second = String(value) })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the first prompt is presented')
    const addsBefore = overlayAdds(harness.tern.ops()).length

    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    await waitFor(() => liveOverlays(harness.tern.ops()).length === 0, 'both replaced prompts left the seat')
    assert.deepEqual(harness.withdrawalBatches, [2],
      'the publication handed the renderer ONE batch with both replaced prompts (no per-modal call, so nothing is promoted or painted in between)')
    assert.equal(overlayAdds(harness.tern.ops()).length, addsBefore,
      'the sweep added no intermediate overlay for the queued replaced prompt')

    // A SUCCESSOR request queued behind the replaced pair takes the seat.
    const bAbort = new AbortController()
    let successor: string | undefined
    void harness.approvalRequest({ agent: { session: { id: 'session-b' } }, toolName: 'bash', reason: 'B request', signal: bAbort.signal })
      .then(value => { successor = String(value) })
    await waitFor(() => liveOverlays(harness.tern.ops()).length === 1, 'the successor is presented')
    assert.ok(harness.tern.output.text().includes('B request'), 'the successor owns the seat')

    firstAbort.abort()
    secondAbort.abort()
    bAbort.abort()
    await waitFor(() => first !== undefined && second !== undefined && successor !== undefined,
      'every request settled through its own lifetime')
    assert.equal(first, 'cancelled')
    assert.equal(second, 'cancelled')
    assert.equal(successor, 'cancelled')
  } finally {
    await harness.dispose()
  }
})

// ── External review P2-E: the SETTLE step must not run before the batch ──────

test('a signal-less ACTIVE approval plus a signal-bearing QUEUED one leave in ONE batch', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness()
  try {
    const aRef = { session: { id: SESSION_ID } }
    const secondAbort = new AbortController()
    let firstOutcome: string | undefined
    let secondOutcome: string | undefined
    // A1 is ACTIVE and carries NO Host lifetime (its settlement is ours to defer);
    // A2 is QUEUED behind it and carries one.
    void harness.approvalRequest({ agent: aRef, toolName: 'bash', reason: 'A first' })
      .then(value => { firstOutcome = String(value) })
    void harness.approvalRequest({ agent: aRef, toolName: 'bash', reason: 'A second', signal: secondAbort.signal })
      .then(value => { secondOutcome = String(value) })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 1, 'the first prompt is presented')
    const rendersBefore = harness.layerRenders.length

    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    const pass = harness.layerRenders.slice(rendersBefore)
    assert.equal(pass.some(layer => layer.includes('A first') || layer.includes('A second')), false,
      'no frame of the publication presents a replaced modal (the deferred settlement cannot promote one)')
    assert.deepEqual(harness.withdrawalBatches, [2], 'both replaced prompts left in ONE batch')

    // The signal-less request is settled by THIS owner at the publication...
    await waitFor(() => firstOutcome !== undefined, 'the signal-less request settled at the publication')
    assert.equal(firstOutcome, 'cancelled', 'fail-closed, never an allow')
    // ...while the Host-owned one keeps its own lifetime.
    assert.equal(secondOutcome, undefined, 'the Host-owned request is untouched by the publication')
    secondAbort.abort()
    await waitFor(() => secondOutcome !== undefined, 'the Host-owned request settled by the Host')
    assert.equal(secondOutcome, 'cancelled')

    // The replacement's own input still works.
    const bAbort = new AbortController()
    let bOutcome: string | undefined
    void harness.approvalRequest({ agent: { session: { id: 'session-b' } }, toolName: 'bash', reason: 'B request', signal: bAbort.signal })
      .then(value => { bOutcome = String(value) })
    await waitFor(() => overlayAdds(harness.tern.ops()).length === 2, 'the replacement presents its own request')
    harness.tern.key('y')
    await waitFor(() => bOutcome === 'allowed-once', 'the replacement request is answered normally')
  } finally {
    await harness.dispose()
  }
})

test('a MOUNTED continued form plus a QUEUED approval leave in ONE batch', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: {
      active: [{
        callId: 'call-p2e-continued',
        questions: [{ id: 'q-p2e', question: 'Continued?', options: [{ label: 'yes' }] }],
        state: 'continued',
      }],
      settled: [],
    },
  })
  try {
    await waitFor(() => harness.tern.output.text().includes('Continued questions: 1'), 'the parked count')
    harness.tern.key('\x1bq')
    await waitFor(() => harness.tern.output.text().includes('call-p2e-continued'), 'the list shows the parked call')
    harness.tern.key('\r')
    await waitFor(() => harness.tern.output.text().includes('Continued?'), 'the continued form is MOUNTED')

    const aRef = { session: { id: SESSION_ID } }
    const approvalAbort = new AbortController()
    let approvalOutcome: string | undefined
    void harness.approvalRequest({ agent: aRef, toolName: 'bash', reason: 'A queued approval', signal: approvalAbort.signal })
      .then(value => { approvalOutcome = String(value) })
    await waitFor(() => overlayAdds(harness.tern.ops()).length >= 1, 'the queued approval is registered')
    const rendersBefore = harness.layerRenders.length

    harness.setSession('session-b')
    harness.surface.reconcileInteractionPresentation()
    const pass = harness.layerRenders.slice(rendersBefore)
    assert.equal(pass.some(layer => layer.includes('Continued?') || layer.includes('A queued approval')), false,
      'no frame of the publication presents the mounted continued form or the queued replaced approval')
    assert.deepEqual(harness.withdrawalBatches, [2],
      'the mounted form\'s lifetime joined the queued approval in ONE batch')

    approvalAbort.abort()
    await waitFor(() => approvalOutcome !== undefined, 'the queued approval settled through its own lifetime')
    assert.equal(approvalOutcome, 'cancelled')
    assert.deepEqual(harness.plane.continuedAnswers, [], 'the dropped continued form sent no late answer')

    // The replacement's own input still works (its own Question is answered).
    const current = harness.questionRequest({
      agent: { session: { id: 'session-b' } },
      wait: { callId: 'call-p2e-b' },
      questions: [{ id: 'q-p2e-b', question: 'B request?', options: [{ label: 'yes' }] }],
    })
    await waitFor(() => overlayAdds(harness.tern.ops()).length >= 2, 'the replacement presents its own Question')
    harness.tern.key('\r')
    harness.tern.key('\r')
    assert.deepEqual(await current, { answers: [{ id: 'q-p2e-b', selected: ['yes'] }] })
  } finally {
    await harness.dispose()
  }
})

// ── External review P2-F: an ordinary event must not close the Alt+Q list ────

test('an ordinary Session event keeps the Alt+Q list open (only a publication closes it)', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({
    projection: {
      active: [{
        callId: 'call-p2f',
        questions: [{ id: 'q-p2f', question: 'Still parked?', options: [{ label: 'yes' }] }],
        state: 'continued',
      }],
      settled: [],
    },
  })
  try {
    await waitFor(() => harness.tern.output.text().includes('Continued questions: 1'), 'the parked count')
    harness.tern.key('\x1bq')
    await waitFor(() => harness.tern.output.text().includes('call-p2f'), 'the transient list is open')

    // An ORDINARY event of the CURRENT session: the activity reconcile runs, but
    // nothing was published, so the user's list must stay exactly where it is.
    harness.route({ type: 'model/selection', seq: 9, data: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(liveOverlays(harness.tern.ops()), ['layer.modal-1'],
      'the replacement-free reconcile never closed the transient list')

    // The list still works: Enter reopens the parked call through the controller.
    harness.tern.key('\r')
    await waitFor(() => harness.tern.output.text().includes('Still parked?'), 'the reopened form')
  } finally {
    await harness.dispose()
  }
})

// ── The native composite branch on the PRODUCTION chain ─────────────────────
//
// The chain above is re-walked with the pane NEGOTIATING the native modal kinds,
// so the events that decide the outcome are the shapes a real client emits
// (`change` with the question as `item`, `action{act:'next'}`, a Review button's
// own pointer action, the Tool's `allow`/`deny`) delivered as raw tty bytes and
// decoded by the shipped SDK. Nothing calls a seat method directly: Host request
// → real controller → native form → SDK iterator → seat admission → the
// ORIGINAL Host sink, in one continuous run. The Host SERVICE PLANE stays the
// single stand-in boundary of the fixture manifest above.

/** The live native Questions node (call it only after the frame was awaited). */
function nativeFormOfNode(harness: RunnerHarness): WireNode {
  const node = wireNodes({ frames: () => harness.tern.frames }).find(entry => entry.k === 'questions')
  assert.ok(node !== undefined, 'the native questions form is on the wire')
  return node
}

/** Await the native Questions node of the current frame. */
async function nativeFormOf(harness: RunnerHarness, label = 'the native form reached the pane'): Promise<WireNode> {
  await waitFor(() => wireNodes({ frames: () => harness.tern.frames }).some(node => node.k === 'questions'), label, 8_000)
  return nativeFormOfNode(harness)
}

/** Await one Review/safe-row button by its key suffix. */
async function buttonOf(harness: RunnerHarness, suffix: string): Promise<WireNode> {
  await waitFor(() => wireNodes({ frames: () => harness.tern.frames })
    .some(node => node.k === 'button' && node.id.endsWith(suffix)), `the ${suffix} button reached the pane`, 8_000)
  const node = wireNodes({ frames: () => harness.tern.frames }).find(entry => entry.k === 'button' && entry.id.endsWith(suffix))
  assert.ok(node !== undefined)
  return node
}

/** The answers the seat currently projects back onto the native form. */
function projectedAnswers(harness: RunnerHarness): Record<string, unknown> {
  return (nativeFormOfNode(harness).p.answers ?? {}) as Record<string, unknown>
}

test('NATIVE chain: pointer events on the real form reach the official answer sink only through Review', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ nativeInteraction: true })
  try {
    let outcome: unknown = 'PENDING'
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-native-1' },
      questions: [
        { id: 'q1', question: 'Which target?', options: [{ label: 'alpha' }, { label: 'beta' }] },
        { id: 'q2', question: 'Which checks?', options: [{ label: 'smoke' }, { label: 'metrics' }], multiSelect: true },
      ],
      signal: new AbortController().signal,
    })
    void delivered.then(value => { outcome = value }, error => { outcome = error })
    const form = await nativeFormOf(harness)
    assert.equal(wireNodes({ frames: () => harness.tern.frames }).some(node => node.id.endsWith('.row-0')), false,
      'the native pane paints no legacy text option row')

    harness.tern.event({ ev: 'change', id: form.id, item: 'q-0', value: 'o-1' })
    await waitFor(() => projectedAnswers(harness)['q-0'] === 'o-1', 'the pick is projected back from the seat draft')
    harness.tern.event({ ev: 'action', id: nativeFormOfNode(harness).id, act: 'next', item: 'q-0' })
    await waitFor(() => nativeFormOfNode(harness).p.step === 1, 'the second page is current')
    harness.tern.event({ ev: 'change', id: nativeFormOfNode(harness).id, item: 'q-1', value: ['o-1', 'o-0'] })
    await waitFor(() => JSON.stringify(projectedAnswers(harness)['q-1']) === '["o-0","o-1"]',
      'the multi pick is projected in SOURCE order, not the client order')
    assert.equal(outcome, 'PENDING', 'no page action wrote to the Host')

    harness.tern.event({ ev: 'action', id: nativeFormOfNode(harness).id, act: 'submit', value: { 'q-0': 'injected' } })
    const submit = await buttonOf(harness, '.submit')
    assert.equal(outcome, 'PENDING', 'the native Submit only opened Review and wrote nothing')
    assert.equal(harness.tern.output.text().includes('injected'), false,
      'the client submit payload never reaches the wire at all')
    harness.tern.event({ ev: 'action', id: submit.id, act: 'review-submit' })
    assert.deepEqual(await delivered,
      { answers: [{ id: 'q1', selected: ['beta'] }, { id: 'q2', selected: ['smoke', 'metrics'] }] },
      'the official producer observed the real labels in source option order')
  } finally {
    await harness.dispose()
  }
})

test('NATIVE chain: CUA fixed-choice approvals omit Other, ignore hidden focus and submit exact labels', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ nativeInteraction: true })
  try {
    const liveNodes = (): WireNode[] => wireNodes({ frames: () => harness.tern.frames })
    const itemsOf = (form: WireNode): readonly {
      id: string
      other?: unknown
      choices?: readonly { value: string; label: string }[]
      required?: boolean
    }[] => form.p.items as readonly {
      id: string
      other?: unknown
      choices?: readonly { value: string; label: string }[]
      required?: boolean
    }[]

    const systemDelivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-native-cua-system-input' },
      questions: [{
        id: 'cua-system-input',
        question: 'Allow the agent to directly control your keyboard and mouse?',
        detail: 'Once allowed, the agent can send keystrokes and move or click the mouse, which may interrupt what you are doing. This permission applies only to this session and expires when you close the session or restart DeepSeek Harness.',
        options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
        intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
      }],
      signal: new AbortController().signal,
    })
    const form = await nativeFormOf(harness, 'the native CUA system-input form reached the pane')
    const items = itemsOf(form)
    assert.equal(items.length, 1)
    assert.equal(items[0]?.id, 'q-0')
    assert.equal(Object.hasOwn(items[0]!, 'other'), false,
      'fixed CUA system input omits the native other prop')
    assert.deepEqual(items[0]?.choices?.map(choice => choice.value), ['o-0', 'o-1'])
    assert.deepEqual(items[0]?.choices?.map(choice => choice.label),
      ['Allow for this session', 'Deny'])
    assert.equal(items[0]?.required, false,
      'fixed approval keeps the source request required flag false')
    assert.equal(liveNodes().some(node => node.k === 'input' && node.id.endsWith('.q-0.other')), false,
      'fixed CUA system input emits no live native Other input child')

    harness.tern.event({ ev: 'change', id: form.id, item: 'q-0', value: 'o-1' })
    await waitFor(() => projectedAnswers(harness)['q-0'] === 'o-1',
      'the Deny choice is projected from the source draft')

    harness.tern.event({ ev: 'focus', id: `${form.id}.q-0.other` })
    harness.tern.key('x')
    harness.tern.key('\x1b[B')
    await waitFor(() => liveNodes().some(node => node.k === 'text'
      && node.id.endsWith('.keyboard-cursor')
      && node.p.text === 'Keyboard cursor: [2] Deny · enter select'),
    'the external focus claim leaves keyboard navigation active on Deny')
    assert.equal(projectedAnswers(harness)['q-0'], 'o-1',
      'typing after a missing focus claim never clears the selected Deny answer')
    assert.equal(liveNodes().some(node => node.k === 'input' && node.id.endsWith('.q-0.other')), false,
      'the focus claim never materialises a native Other input child')

    harness.tern.event({ ev: 'action', id: nativeFormOfNode(harness).id, act: 'submit' })
    const systemSubmit = await buttonOf(harness, '.submit')
    harness.tern.event({ ev: 'action', id: systemSubmit.id, act: 'review-submit' })
    assert.deepEqual(await systemDelivered,
      { answers: [{ id: 'cua-system-input', selected: ['Deny'] }] },
      'the native system-input Review submit reaches the official sink with the original fixed label')
    await waitFor(() => !liveNodes().some(node =>
      node.k === 'questions' || (node.k === 'button' && node.id.endsWith('.submit'))),
    'the system-input form and Review are gone before the app-access request')

    const appAccessDelivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-native-cua-app-access' },
      questions: [{
        id: 'cua-app-access',
        question: 'Allow computer use to launch if needed, read, capture, and control Notes?',
        detail: 'Once allowed, the agent can view and operate this app. You can manage app permissions anytime in plugin settings.',
        options: [
          { label: 'Allow for this session' },
          { label: 'Deny' },
          { label: 'Always allow' },
          { label: 'Always deny' },
        ],
        intent: {
          kind: 'approval',
          approve: 'Allow for this session',
          reject: 'Deny',
          remember: { approve: 'Always allow', reject: 'Always deny' },
        },
      }],
      signal: new AbortController().signal,
    })
    const accessForm = await nativeFormOf(harness, 'the native CUA app-access form reached the pane')
    const accessItems = itemsOf(accessForm)
    assert.equal(accessItems.length, 1)
    assert.equal(accessItems[0]?.id, 'q-0')
    assert.equal(Object.hasOwn(accessItems[0]!, 'other'), false,
      'fixed CUA app access omits the native other prop')
    assert.deepEqual(accessItems[0]?.choices?.map(choice => choice.value),
      ['o-0', 'o-1', 'o-2', 'o-3'])
    assert.deepEqual(accessItems[0]?.choices?.map(choice => choice.label),
      ['Allow for this session', 'Deny', 'Always allow', 'Always deny'])
    assert.equal(liveNodes().some(node => node.k === 'input' && node.id.endsWith('.q-0.other')), false,
      'fixed CUA app access emits no live native Other input child')
    harness.tern.event({ ev: 'change', id: accessForm.id, item: 'q-0', value: 'o-1' })
    await waitFor(() => projectedAnswers(harness)['q-0'] === 'o-1',
      'the app-access Deny choice is projected')
    harness.tern.event({ ev: 'action', id: nativeFormOfNode(harness).id, act: 'submit' })
    const accessSubmit = await buttonOf(harness, '.submit')
    harness.tern.event({ ev: 'action', id: accessSubmit.id, act: 'review-submit' })
    assert.deepEqual(await appAccessDelivered,
      { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] },
      'the native app-access Review submit reaches the official sink with the original fixed label')
  } finally {
    await harness.dispose()
  }
})

test('NATIVE chain: the real Tool approval settles the ORIGINAL approval sink', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ nativeInteraction: true })
  try {
    let settled = 'PENDING'
    const allowed = harness.approvalRequest({
      toolName: 'bash',
      reason: 'needs the shell',
      arguments: '{"command":"ls -la"}',
      signal: new AbortController().signal,
    })
    void allowed.then(value => { settled = String(value) })
    await waitFor(() => wireNodes({ frames: () => harness.tern.frames }).some(node => node.k === 'tool'),
      'the native approval reached the pane', 8_000)
    const tool = wireNodes({ frames: () => harness.tern.frames }).find(node => node.k === 'tool')!
    const overlayId = overlayAdds(harness.tern.ops()).at(-1)!
    const children = wireNodes({ frames: () => harness.tern.frames })
      .filter(node => node.id.startsWith(`${overlayId}.`) && !node.id.slice(overlayId.length + 1).includes('.'))
      .map(node => String(node.id.split('.').at(-1)))
    // This chain's `lookupCallArgs` stand-in supplies NO arguments, so the
    // order proof here is the tool identity and the reason. The full
    // arguments-before-decision order is proven on the wire where the seat
    // really receives them (`tern-tsp-interaction.vitest.ts`).
    assert.ok(children.indexOf('tool-name') < children.indexOf('approval-tool')
      && children.indexOf('reason') < children.indexOf('approval-tool'),
      `every tool fact is rendered BEFORE the approval control: ${children.join(',')}`)
    // A smuggled long-lived grant decides nothing.
    harness.tern.event({ ev: 'action', id: tool.id, act: 'allow', value: 'session' })
    // A refused approval action has no positive sink by contract (the promise must
    // stay pending), so this is a bounded negative-observation window covering the
    // only continuation the seat could still schedule for it.
    await new Promise(resolve => setTimeout(resolve, 200))  // reason: bounded negative-observation window
    assert.equal(settled, 'PENDING', 'a scoped allow never approves')
    harness.tern.event({ ev: 'action', id: tool.id, act: 'allow' })
    assert.equal(await allowed, 'allowed-once', 'the official approval sink saw exactly the original outcome')

    const denied = harness.approvalRequest({ toolName: 'write', reason: 'touches files', signal: new AbortController().signal })
    await waitFor(() => wireNodes({ frames: () => harness.tern.frames }).some(node => node.k === 'tool' && node.id !== tool.id),
      'the successor mounted its own tool node', 8_000)
    const second = wireNodes({ frames: () => harness.tern.frames }).find(node => node.k === 'tool' && node.id !== tool.id)!
    harness.tern.event({ ev: 'action', id: second.id, act: 'deny' })
    assert.equal(await denied, 'rejected')
    // A replay of the retired node id cannot settle a successor.
    harness.tern.event({ ev: 'action', id: second.id, act: 'allow' })
    // The retired request must settle NOTHING, so there is no authoritative signal
    // to await; this window covers one input dispatch plus the seat's synchronous
    // handling of it.
    await new Promise(resolve => setTimeout(resolve, 150))  // reason: bounded negative-observation window
    assert.equal(settled, 'allowed-once', 'the first approval never re-settles')
  } finally {
    await harness.dispose()
  }
})

test('NATIVE chain: a timed Host Question parks, reopens through Alt+Q and answers late on the native form', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ nativeInteraction: true, remainingMs: 150 })
  try {
    const delivered = harness.questionRequest({
      agent: { session: { id: SESSION_ID } },
      wait: { callId: 'call-native-timed', timed: true },
      questions: [{ id: 'q-t', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }],
      signal: new AbortController().signal,
    }).then(value => value, (error: unknown) => error)
    await nativeFormOf(harness, 'the timed native form opened')
    assert.ok(harness.tern.output.text().includes('Foreground wait'), 'the real countdown status is rendered')
    // Wait for the real timeout result before publishing the Host's continued fact.
    assert.equal((await delivered as { code?: string }).code, 'ASK_TIMED_OUT')
    harness.plane.markContinued('call-native-timed', [{ id: 'q-t', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }])
    await waitFor(() => harness.tern.output.text().includes('The Agent continued'), 'the continued form was offered', 8_000)
    const offered = await nativeFormOf(harness, 'the offered late-answer form is native')
    // One pick, then park: the draft belongs to the controller, not the client.
    harness.tern.event({ ev: 'change', id: offered.id, item: 'q-0', value: 'o-1' })
    await waitFor(() => projectedAnswers(harness)['q-0'] === 'o-1', 'the pick registered on the native form')
    harness.tern.key('\x1b')
    await waitFor(() => harness.tern.output.text().includes('Continued questions: 1'), 'the parked count is in the dock', 8_000)
    harness.tern.key('\x1b[113;3u')   // Alt+Q (CSI-u): the fresh authoritative list
    await waitFor(() => harness.tern.output.text().includes('call-native-timed'), 'the parked row is listed', 8_000)
    harness.tern.key('\r')            // reopen through the controller's own recheck
    const restored = await nativeFormOf(harness, 'the reopened late-answer form is native again')
    assert.deepEqual(projectedAnswers(harness)['q-0'], 'o-1',
      'the reopened native form restored the parked draft instead of starting blank')
    // The restored pick still needs the explicit Review commit.
    harness.tern.event({ ev: 'action', id: restored.id, act: 'submit' })
    const submit = await buttonOf(harness, '.submit')
    harness.tern.event({ ev: 'action', id: submit.id, act: 'review-submit' })
    await waitFor(() => harness.plane.continuedAnswers.length === 1, 'the official answerContinued sink got exactly one answer', 8_000)
    assert.deepEqual(harness.plane.continuedAnswers[0]?.answer, { answers: [{ id: 'q-t', selected: ['B'] }] },
      'the late answer carried the restored pick through the ORIGINAL sink')
  } finally {
    await harness.dispose()
  }
})

test('NATIVE chain: a background transcript repaint with a modal open never clears the modal layer', { timeout: 30_000 }, async () => {
  const harness = await mountRunnerHarness({ nativeInteraction: true })
  try {
    const outcome = harness.approvalRequest({
      toolName: 'bash', reason: 'needs the shell', signal: new AbortController().signal,
    })
    await waitFor(() => wireNodes({ frames: () => harness.tern.frames }).some(node => node.k === 'tool'),
      'the native approval is presented', 8_000)
    // The wire id of the open modal, and the SAME node's key as the submitted
    // layer tree carries it (`layerRenders` records the view, the frames the ids).
    const overlayId = overlayAdds(harness.tern.ops()).at(-1)!
    const overlayKey = overlayId.split('.').at(-1)!
    const rendersBefore = harness.layerRenders.length

    // A real background paint (the transcript owner committing, not the seat):
    // the ONE base render must keep submitting the seat's layer.
    harness.surface.paintNow()
    harness.surface.paintNow()
    await waitFor(() => harness.layerRenders.length > rendersBefore, 'the background repaint committed')
    const layers = harness.layerRenders.slice(rendersBefore)
    assert.ok(layers.length >= 1)
    for (const layer of layers) {
      assert.ok(layer.includes(`\"key\":\"${overlayKey}\"`), `the repaint still submits the live modal layer: ${layer.slice(0, 160)}`)
    }
    assert.equal(harness.tern.ops().some(op => op[0] === 'del' && op[1] === overlayId), false,
      'a repaint never unmounts the open modal')

    // The approval is still answerable afterwards, on the same node.
    const tool = wireNodes({ frames: () => harness.tern.frames }).find(node => node.k === 'tool')!
    harness.tern.event({ ev: 'action', id: tool.id, act: 'allow' })
    assert.equal(await outcome, 'allowed-once')

    // The negative control that makes the loop above mean something: with the
    // seat FREE, the SAME repaint path submits a layer with no modal in it.
    await waitFor(() => harness.tern.ops().some(op => op[0] === 'del' && op[1] === overlayId), 'the modal unmounted')
    const idleBefore = harness.layerRenders.length
    harness.surface.paintNow()
    await waitFor(() => harness.layerRenders.length > idleBefore, 'the idle repaint committed')
    assert.equal(harness.layerRenders.slice(idleBefore).some(layer => layer.includes('\"modal-\"')), false,
      'the same repaint path submits no modal once the seat is free')
  } finally {
    await harness.dispose()
  }
})
