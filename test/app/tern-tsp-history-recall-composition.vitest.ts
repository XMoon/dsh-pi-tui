/**
 * TSP recall composition with the surviving Client-root process recall.
 *
 *   `SurfaceRuntime.pendingInputBinding` (one real mount)
 *     → the REAL `SubmissionController` admission/settlement
 *     → the REAL injected `InputMemoryRecall`
 *     → the REAL display seams (`beginInputHistoryScope`, `reseedInputRecall`,
 *       `resetInputRecallScope`)
 *     → a REAL decoded ↑/↓ on the controlled `ui.editor` wire
 *
 * EVIDENCE LEVEL: application-composed / SDK wire. The SurfaceRuntime, its
 * input binding, the TSP mount, the SDK, the controller, the process recall
 * memory and the display seam are real; the Host/model side is a declared
 * stand-in (scripted Agent-like, synchronous writer sink, scripted tty — not a
 * physical Tern client or Remote qualification).
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-history-recall-composition.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { EventEmitter } from 'node:events'
import { connect as sdkConnect, concatBytes } from '@stencil-hq/tern'
import type { Op, Session, TermInput, TermOutput } from '@stencil-hq/tern'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createSubmissionController, type SubmissionControllerDeps } from '../../src/app/submission/controller.ts'
import { bindSubmissionRuntime, type SubmissionRuntimeSurface } from '../../src/app/submission/runtime.ts'
import { preparePrompt } from '../../src/app/submission/prepared-prompt.ts'
import { mergeDraft } from '../../src/app/submission/steer.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSurfaceRuntime, type SurfaceRendererMount, type SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import type { ComposerSubmitRequest } from '../../src/tui-app.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { draftHasAttachments } from '../../src/client/media/draft-attachments.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { createInputMemoryRecall, type InputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()
const SESSION_ID = 'session-recall-chain'
const UP = '\u001b[A'
const DOWN = '\u001b[B'
const ENTER = '\r'

// ── The scripted Tern pane (the same fixture family as the live-mount lane) ──

class FakeInput extends EventEmitter implements TermInput {
  readonly isTTY = true
  isRaw = false
  setRawMode(mode: boolean): void { this.isRaw = mode }
  type(text: string): void { this.emit('data', ENCODER.encode(text)) }
}

class FakeOutput implements TermOutput {
  readonly isTTY = true
  readonly columns = 100
  readonly chunks: Uint8Array[] = []
  write(bytes: Uint8Array | string): boolean {
    this.chunks.push(typeof bytes === 'string' ? ENCODER.encode(bytes) : bytes)
    return true
  }
  text(): string { return DECODER.decode(concatBytes(this.chunks)) }
}

const HELLO = {
  r: 'hello', v: 1, term: 'tern', ver: '0.6.2',
  kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'editor', 'input', 'text'],
  features: ['flow', 'styles', 'paste'],
  apc: 65536, credits: 2, cols: 120, cell: { w: 8, h: 17 },
  dark: true, reduceMotion: false, hour12: false,
}

interface WireFrame { readonly sf: string; readonly s: number; readonly ops: readonly Op[] }

class ScriptedTern {
  readonly input = new FakeInput()
  readonly output = new FakeOutput()
  readonly frames: WireFrame[] = []
  /** The pane-shaped frame reader the shared wire helpers fold. */
  readonly pane = { frames: (): readonly WireFrame[] => this.frames }

  constructor() {
    this.output.write = ((bytes: Uint8Array | string): boolean => {
      const write = FakeOutput.prototype.write.call(this.output, bytes)
      const text = DECODER.decode(typeof bytes === 'string' ? ENCODER.encode(bytes) : bytes)
      if (text.includes('\u001b[c')) {
        setTimeout(() => this.input.type(`\u001b_tsp;r;${JSON.stringify(HELLO)}\u001b\\\u001b[?62;52;c`), 1)
        return write
      }
      for (const match of text.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
        const frame = JSON.parse(match[1]!) as WireFrame
        this.frames.push(frame)
        setTimeout(() => this.input.type(
          `\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`,
        ), 0)
      }
      return write
    }) as typeof this.output.write
  }
}

async function openSession(tern: ScriptedTern): Promise<Session> {
  const session = await sdkConnect({ env: {}, input: tern.input, output: tern.output, exitHooks: false, timeout: 500 })
  assert.ok(session !== null, 'the shipped SDK accepts the scripted pane')
  return session
}

/** The controlled editor of THIS mount (the user's visible composer). */
function visibleEditor(tern: ScriptedTern): { text: string; cursor: number } {
  const node = wireNodes(tern.pane).find(candidate => candidate.id === 'dock.composer')
  assert.ok(node, 'the controlled editor node is on the wire')
  return { text: String(node.p.text ?? ''), cursor: Number(node.p.cursor ?? 0) }
}

// ── The application composition (the REAL owners, no hand-rolled writer) ────

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

interface AgentLike {
  status: string
  readonly session: { readonly id: string }
  readonly options: Record<string, unknown>
  cancel(): void
}

interface ChainHarness {
  readonly surface: SurfaceRuntime<SessionEvent>
  readonly tern: ScriptedTern
  readonly renderer: () => TspRenderer
  /** The controller's REAL public entry — the ONE production path an Enter takes. */
  readonly controller: ReturnType<typeof createSubmissionController<AgentLike>>
  readonly recall: InputMemoryRecall
  readonly writes: Array<{ sessionId: string; message: unknown }>
  readonly acceptances: string[]
  readonly submits: Array<{ text: string; request: string }>
  readonly images: DraftImageStore
  type(text: string): Promise<void>
  /** Press Enter and wait for the REAL writer acceptance settlement. */
  enter(text: string): Promise<void>
  /** Arm/disarm the application's in-flight pasted-path delivery gate. */
  setPendingPastedPath(path: string | undefined): void
  /** A REAL decoded key, followed by the shared SDK render wait. */
  key(bytes: string, expected?: { text: string; cursor: number }): Promise<void>
  /** The RESOLVED current owner's frame, never a shadow state. */
  editor(): { text: string; cursor: number }
}

async function mountChain(
  life: import('../support/temp-lifecycle.ts').TestLifecycle,
  home: string,
  inputRecall: InputMemoryRecall,
): Promise<ChainHarness> {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  const tern = new ScriptedTern()
  const session = await openSession(tern)
  // If mounting fails before ownership transfers, the SDK remains test-owned.
  let rendererOwned = false
  life.defer(async () => { if (!rendererOwned) await session.close() })
  let folder = new TranscriptFolder()
  const controllerWindow = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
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
      stats: { apply: () => {} },
      get window() { return controllerWindow },
      previews: new Map(),
      applyToolPreview: () => {},
      refreshRecentPerformanceAvailability: () => {},
    }),
    viewedChildId: () => undefined,
    viewedChild: () => { throw new Error('no viewer in this composition') },
    mainFolder: () => folder,
    viewedChildFolder: () => { throw new Error('no viewer in this composition') },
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
    applyViewedChildAssistantInput: () => { throw new Error('no viewer in this composition') },
    applyMainAssistantInput: input => folder.applyLiveInput(input),
  }

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  life.defer(() => surface.dispose())
  surface.attachEventRouting(source)

  // The REAL controller. The composition's onSubmit entry calls its PUBLIC
  // `submit(text, request)` entry; the Host/model sink is the stand-in.
  let controller!: ReturnType<typeof createSubmissionController<AgentLike>>
  const writes: Array<{ sessionId: string; message: unknown }> = []
  const acceptances: string[] = []
  const submitting: Array<{ text: string; request: string }> = []
  let mountedRenderer: TspRenderer | undefined
  const rendererMount: SurfaceRendererMount = {
    mount: (binding, statusReader) => {
      mountedRenderer = mountTspRenderer(session, {
        copyVisual: async () => false,
        requestExit: () => {},
        inputRecall,
      })
      rendererOwned = true
      mountedRenderer.bindStatusReader(statusReader)
      mountedRenderer.bindImages(binding)
      return mountedRenderer
    },
    releaseUnmounted: async () => { await mountedRenderer?.dispose() },
  }
  let pendingPastedPath: string | undefined
  surface.start({
    events: {
      onSubmit: (text: string, request: ComposerSubmitRequest) => {
        submitting.push({ text, request: String(request) })
        controller.submit(text, request)
      },
      // The Split Client's held-composer admission is the production TSP path.
      beginComposerSubmission: (text: string, request: ComposerSubmitRequest | 'steer') =>
        controller.beginComposerSubmission(text, request),
      onExit: () => {},
      shouldRememberInput: (text: string) => !draftHasAttachments(text, images, files)
        && (pendingPastedPath === undefined || !text.includes(pendingPastedPath)),
    },
    terminalPastedPath: {
      accept: () => {},
      blocksDelivery: (text: string) => pendingPastedPath !== undefined && text.includes(pendingPastedPath),
    },
    renderer: rendererMount,
    workspaceRoot: home,
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised')) },
    inputRecall,
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => home,
    captureHistoryScope: () => ({ sessionId: SESSION_ID, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })
  surface.bindRendererInput()

  const agent: AgentLike = { status: 'idle', session: { id: SESSION_ID }, options: {}, cancel: () => {} }
  const images = new DraftImageStore()
  const files = new DraftFileStore()
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner({} as never, SESSION_ID)
  let draft = ''
  const runtimeSurface: SubmissionRuntimeSurface = {
    withWriter: async (_scope, task) => task(),
    withPromptAdmission: async (_scope, _line, task) => task(),
    isDisposed: () => false,
    isScopeCurrent: () => true,
    mergeDraftIntoEditor: (text) => {
      const merged = mergeDraft(draft, text)
      draft = merged
      return merged === text
    },
    restoreStaleDraftIntoEditor: (text) => {
      const merged = mergeDraft(draft, text)
      draft = merged
      return merged === text ? 'merged-verbatim' : 'merged'
    },
    consumeDraftAttachments: () => {},
    markDispatch: () => {},
    prepareSubmissionFeedback: () => {},
    settleLocalSubmission: () => {},
    settleSubmitAck: () => {},
    notify: () => {},
    refuseByTransitionFence: (text) => { draft = mergeDraft(draft, text) },
    prepareMessage: async (text, requestId) => preparePrompt(SESSION_ID, text, { images, files }, requestId),
    prompt: async (sessionId, message, options) => {
      writes.push({ sessionId, message })
      // The declared Host stand-in fires the REAL writer acceptance seam. A
      // committed Promise alone is intentionally not acceptance authority.
      if (options?.onAccepted !== undefined) {
        const requestId = `tsp-recall-request-${writes.length}`
        acceptances.push(requestId)
        options.onAccepted(requestId)
      }
      return { kind: 'committed', value: undefined }
    },
  }
  const submissionRuntime = bindSubmissionRuntime({ surface: runtimeSurface })
  const inert = new Proxy(function inert(): void {}, {
    get: (_target, key) => (key === 'then' ? undefined : inert),
    apply: () => undefined,
  })
  const deps: Record<string, unknown> = {
    app: () => surface.composer,
    diag: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} },
    signal: new AbortController().signal,
    isCleanedUp: () => false,
    logError: () => {},
    liveAgent: () => agent,
    ownership: {
      generation: () => core.generation(),
      captureSubject: () => core.subject(),
      transitionPending: () => false,
      awaitTransitionSettled: async () => {},
      beginNavigationIntent: () => () => {},
      soleNavigationIntentPending: () => false,
    },
    scope: {
      captureLive: () => ({ sessionId: SESSION_ID, subject: core.captureSubject()! } as never),
      isCurrent: () => true,
      requireLive: () => ({ sessionId: SESSION_ID, subject: core.captureSubject()! } as never),
    },
    session: {
      ensureSession: async () => {},
      beginCommandSettlement: () => {},
      abortCommandSettlement: () => {},
      settleCommandSettlement: () => {},
      trackSettlementWork: () => {},
    },
    submissionRuntime,
    command: {
      ...new Proxy({}, { get: () => () => false }),
      withCommandDelivery: <T,>(_delivery: unknown, run: () => T): T => run(),
      wasAdvertisedClaim: () => false,
      hostClaimOf: () => undefined,
      hostOriginClaimOf: () => undefined,
      hostCatalogResolves: () => false,
      clientClaimsLine: () => false,
      isSkillWrapperName: () => false,
      isSkillInvocation: () => false,
      takeCommandDraftDisposition: () => undefined,
      clientCommands: { get: () => undefined, execute: async () => undefined },
    },
    backend: inert,
    drafts: { images, files },
    status: { sessionCwd: () => home },
    surface: { refreshPendingInput: () => {} },
    submissionPresentation: { snapshot: () => undefined },
    viewer: { isViewing: () => false },
    extensions: {
      findContribution: () => undefined,
      handlerFor: () => undefined,
      commandIdFor: () => undefined,
      recordHealthRef: () => undefined,
      recordError: () => {},
      clearError: () => {},
    },
    artifacts: { start: () => {} },
    shell: { run: () => {}, interrupt: () => {}, cancelRun: () => false },
    supportsLocalShellCards: false,
    supportsTuiBuiltinUi: true,
    retainsStaleDraftRestore: true,
    model: { selected: { get current() { return undefined } } },
    image: { attachments: () => undefined, llm: () => undefined },
    tuiSettings: undefined,
    captureMatches: () => true,
    ownerWasReplaced: () => false,
    direct: { withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task() },
    requestExit: () => {},
    isPlanActive: () => false,
    prepareTransport: async (text: string, requestId: string) => preparePrompt(SESSION_ID, text, { images, files }, requestId),
  }
  controller = createSubmissionController<AgentLike>(deps as unknown as SubmissionControllerDeps<AgentLike>)

  const harness: ChainHarness = {
    surface,
    tern,
    renderer: () => {
      assert.ok(mountedRenderer, 'the TSP renderer committed its mount')
      return mountedRenderer
    },
    controller,
    recall: inputRecall,
    writes,
    acceptances,
    submits: submitting,
    images,
    setPendingPastedPath: (path) => { pendingPastedPath = path },
    async type(text) {
      tern.input.type(text)
      await waitUntil(`the composer holds ${JSON.stringify(text)}`, () => surface.composer.getDraft() === text)
    },
    async enter(text) {
      await harness.type(text)
      const expected = writes.length + 1
      tern.input.type(ENTER)
      await waitUntil(`the real writer observed ${expected} prompt(s)`, () => writes.length === expected, 30_000)
      await waitUntil('the accepted settlement cleared the composer', () => surface.composer.getDraft() === '', 30_000)
    },
    async key(bytes, expected) {
      tern.input.type(bytes)
      if (expected === undefined) {
        // A deliberately refused/boundary gesture need not emit a frame.
        // reason: bounded negative observation before checking the unchanged editor.
        await new Promise(resolve => setTimeout(resolve, 80))
      } else {
        await waitUntil(`editor transition to ${JSON.stringify(expected)}`, () => {
          const actual = visibleEditor(tern)
          return actual.text === expected.text && actual.cursor === expected.cursor
        })
      }
    },
    editor: () => visibleEditor(tern),
  }
  return harness
}

test('a draft that references a staged attachment refuses the recall and keeps the draft, caret and staged bytes', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pi-tui-tsp-recall-admission-')
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: SESSION_ID })
  const h = await mountChain(life, home, recall)
  h.surface.display.beginInputHistoryScope(SESSION_ID)
  {
    const bytes = new Uint8Array(33)
    const staged = h.images.add({ bytes, mediaType: 'image/png', width: 8, height: 8, source: { type: 'clipboard' } })
    h.surface.composer.setDraft(`${staged.placeholder} caption`)
    await waitUntil('the staged draft is live', () => h.editor().text === `${staged.placeholder} caption`)
    recall.applySeed([{ messageId: 'seed-plain', text: 'a plain row' }], SESSION_ID)
    h.surface.display.reseedInputRecall()
    await h.key(UP, { text: `${staged.placeholder} caption`, cursor: 0 })
    await h.key(UP)
    assert.deepEqual(h.editor(), { text: `${staged.placeholder} caption`, cursor: 0 },
      'the attachment predicate refused the recall: the multimodal draft is intact and only the '
      + 'boundary-causing Home step moved the caret')
    assert.equal(h.images.get(staged.id)?.byteLength, 33,
      'the staged image is still resolvable — no path from a refused browse can drop it')

    h.images.remove(staged.id)
    await h.key(UP)
    await h.key(UP, { text: 'a plain row', cursor: 0 })
    assert.deepEqual(h.editor(), { text: 'a plain row', cursor: 0 },
      'once the placeholder no longer resolves, the same draft recalls normally')
  }
})

test('an in-flight pasted path blocks the browse without losing the draft text or adding recall', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pi-tui-tsp-recall-pending-path-')
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: SESSION_ID })
  recall.applySeed([{ messageId: 'seed-plain', text: 'a plain row' }], SESSION_ID)
  const h = await mountChain(life, home, recall)
  h.surface.display.beginInputHistoryScope(SESSION_ID)
  {
    h.surface.display.reseedInputRecall()
    const path = '/tmp/pi-tui-tsp-recall/pending-shot.png'
    h.setPendingPastedPath(path)
    await h.type(`${path} `)
    await h.key(UP, { text: `${path} `, cursor: 0 })
    await h.key(UP)
    assert.deepEqual(h.editor(), { text: `${path} `, cursor: 0 },
      'the delivery gate refused the recall while the image read is in flight; the draft text is intact')
    assert.deepEqual([...recall.snapshot()], ['a plain row'], 'the refused browse adds no recall row')
    assert.equal(h.writes.length, 0, 'the refused browse submitted nothing')

    h.setPendingPastedPath(undefined)
    await h.key(UP)
    await h.key(UP, { text: 'a plain row', cursor: 0 })
    assert.deepEqual(h.editor(), { text: 'a plain row', cursor: 0 },
      'the same key recalls once the read settled and the gate opened')
  }
})

test('borrowed Directory recall keeps the normal placeholder, restores the browse draft on revoke and yields to accepted own input', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pi-tui-tsp-recall-directory-')
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: SESSION_ID })
  const h = await mountChain(life, home, recall)
  const borrowed = 'borrowed peer prompt for the TSP composer'
  const own = 'main own accepted prompt for the TSP composer'
  const placeholder = (): string => String(
    wireNodes(h.tern.pane).find(node => node.id === 'dock.composer')?.p.placeholder ?? '',
  )
  {
    h.surface.display.beginInputHistoryScope(SESSION_ID)
    recall.applyDirectory([
      { sessionId: 'peer-session', messageId: 'peer-message', firstEventSeq: 1, text: borrowed },
    ], SESSION_ID, home)
    h.surface.display.reseedInputRecall()
    assert.equal(placeholder(), 'Message', 'borrowing keeps the normal TSP editor placeholder')
    assert.deepEqual(h.editor(), { text: '', cursor: 0 }, 'the borrowed seed does not overwrite the draft')
    assert.deepEqual(recall.snapshot(), [borrowed])

    const priorDraft = 'browse before draft'
    await h.type(priorDraft)
    h.tern.input.type('\u001b[D'.repeat(5))
    const priorCursor = priorDraft.length - 5
    await waitUntil('the prior draft has a non-zero exact cursor', () => h.editor().cursor === priorCursor)

    await h.key(UP, { text: priorDraft, cursor: 0 })
    await h.key(UP, { text: borrowed, cursor: 0 })
    recall.revokeDirectory()
    h.surface.display.reseedInputRecall()
    await waitUntil('same-owner revocation restores the exact browse draft and caret', () => {
      const editor = h.editor()
      return editor.text === priorDraft && editor.cursor === priorCursor
    })
    assert.equal(recall.takeReseedNeeded(), true, 'the empty owner requests one Session-only reseed')
    assert.equal(recall.takeReseedNeeded(), false, 'the reseed request is consumed once')

    // Clear the restored draft through the real composer port before
    // exercising a fresh accepted-settlement borrow.
    h.surface.composer.setDraft('')
    await waitUntil('the composer is empty before the fresh borrow', () => h.editor().text === '')
    recall.applyDirectory([
      { sessionId: 'peer-session', messageId: 'peer-message', firstEventSeq: 1, text: borrowed },
    ], SESSION_ID, home)
    h.surface.display.reseedInputRecall()
    assert.deepEqual(recall.snapshot(), [borrowed], 'the fresh borrow is installed before submission')

    // The real TSP Enter reaches the real SubmissionController. Its accepted
    // settlement must revoke the preference before recording the own occurrence.
    await h.enter(own)
    assert.deepEqual(h.acceptances, ['tsp-recall-request-1'], 'the real writer acceptance callback fired exactly once')
    await waitUntil('accepted own input removes the borrowed root projection', () =>
      recall.directoryPreference() === undefined
      && recall.snapshot().length === 1
      && recall.snapshot()[0] === own)
    assert.deepEqual(h.editor(), { text: '', cursor: 0 }, 'the accepted settlement clears the composer')
    await h.key(UP, { text: own, cursor: 0 })
    assert.equal(recall.snapshot().includes(borrowed), false, 'the peer row never survives as own recall')
    assert.equal(h.writes.length, 1, 'browse and revoke dispatched no business prompt')
  }
})


test('the process root carrier reset retires the TSP browse and the next root owns its recall', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pi-tui-tsp-recall-carrier-')
  const recall = createInputMemoryRecall()
  const a = { carrier: { connection: { id: 'carrier-a' }, binding: { id: 'binding-a' } }, sessionId: 'session-a' }
  const b = { carrier: { connection: { id: 'carrier-b' }, binding: { id: 'binding-b' } }, sessionId: 'session-b' }
  recall.bindScope(a)
  recall.applySeed([
    { messageId: 'a-new', text: 'A newest original' },
    { messageId: 'a-old', text: 'A older original' },
  ], 'session-a')
  const h = await mountChain(life, home, recall)
  await h.key(UP, { text: 'A newest original', cursor: 0 })
  await h.key(UP, { text: 'A older original', cursor: 0 })
  assert.equal(recall.bindScope(b), true)
  h.surface.display.resetInputRecallScope()
  await h.key(DOWN, { text: 'A older original', cursor: 'A older original'.length })
  recall.applySeed([{ messageId: 'b-new', text: 'B only original' }], 'session-b')
  h.surface.display.reseedInputRecall()
  h.surface.composer.setDraft('')
  await waitUntil('the new scope starts from the cleared composer', () => h.editor().text === '')
  await h.key(UP, { text: 'B only original', cursor: 0 })
  await h.key(DOWN, { text: '', cursor: 0 })
  assert.deepEqual(h.writes, [], 'browsing does not submit')
})
