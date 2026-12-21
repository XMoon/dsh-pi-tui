import assert from 'node:assert/strict'
import { test } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createSurfaceRuntime, type SurfaceEventRoutingSource } from '../../src/app/surface/runtime.ts'
import {
  createSideSurfaceController,
  type SideSurfaceDeps,
  type SideView,
  type SideViewLiveSinks,
  type SideViewSource,
  type SideViewSnapshot,
} from '../../src/app/surface/side-surface-runtime.ts'
import type { SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import { createRemoteSideViewSource } from '../../src/app/remote/side-view.ts'
import type { RemoteLiveIngress } from '../../src/app/remote/live-ingress.ts'
import type { PresentationReadSnapshot } from '../../src/runtime/presentation-read-port.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { stripTerminalSequences } from '@xmoon76/pi-tui'

const nullNotificationPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

function buildFolder(
  inheritedTurns: number,
  ownTurns: number,
  options: { readonly inheritedPrefix?: string; readonly ownPrefix?: string; readonly taggedBoundary?: boolean } = {},
): TranscriptFolder {
  const events: SessionEvent[] = []
  const push = (type: string, data: Record<string, unknown>): void => {
    const seq = events.length
    events.push({ type, seq: SessionSeq(seq), time: 1_700_000_000_000 + seq, data } as SessionEvent)
  }
  const pushTurn = (turn: number, prefix: string): void => {
    push('turn/start', { turn })
    push('user/message', {
      id: MessageId(`user-${prefix}-${turn}`),
      role: 'user',
      content: [{ type: 'text', text: `${prefix}_${turn}` }],
      source: { kind: 'user' },
    })
    push('assistant/message', {
      turn,
      step: 0,
      message: {
        id: MessageId(`assistant-${prefix}-${turn}`),
        role: 'assistant',
        content: [{ type: 'text', text: `reply ${prefix}_${turn}` }],
        source: { kind: 'model', provider: 'test', model: 'test' },
      },
    })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  for (let turn = 1; turn <= inheritedTurns; turn += 1) {
    pushTurn(turn, options.inheritedPrefix ?? 'INHERITED')
  }
  if (inheritedTurns > 0 || options.taggedBoundary === true) {
    push('session/end-seed', options.taggedBoundary === false ? {} : { inherited: true })
  }
  for (let turn = inheritedTurns + 1; turn <= inheritedTurns + ownTurns; turn += 1) {
    pushTurn(turn, options.ownPrefix ?? 'OWN')
  }
  const folder = new TranscriptFolder()
  folder.hydrate(events)
  return folder
}

function rows(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(row => stripTerminalSequences(row).trimEnd())
}

interface SideRuntimeHarness {
  readonly vt: VirtualTerminal
  readonly surface: ReturnType<typeof createSurfaceRuntime<SessionEvent>>
  readonly app: ReturnType<typeof createSurfaceRuntime<SessionEvent>>['app']
  readonly controller: TranscriptWindowController
  readonly extension: { calls: number }
  readonly anchorCalls: number[]
  readonly repaints: () => number
  resetCounters(): void
  setFolder(folder: TranscriptFolder): void
  setHasMore(hasMore: boolean): void
  setActiveSide(active: boolean): void
  dispose(): void
}

function createHarness(
  initialFolder: TranscriptFolder,
  options: { readonly hasMore?: boolean; readonly windowTurns?: number; readonly stepTurns?: number } = {},
): SideRuntimeHarness {
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  let currentFolder = initialFolder
  let hasMore = options.hasMore === true
  let activeSide = true
  const controller = new TranscriptWindowController({
    windowTurns: options.windowTurns ?? 20,
    stepTurns: options.stepTurns ?? 10,
    turns: initialFolder.groupedTurns(),
  })
  const mainFolder = new TranscriptFolder()
  const mainController = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10, turns: mainFolder.groupedTurns() })
  const previews = new Map()
  const extension = { calls: 0 }
  const anchorCalls: number[] = []
  let repaintCount = 0

  const mainPresentation = {
    folder: mainFolder as never,
    stats: {} as never,
    window: mainController,
    previews,
    applyToolPreview: () => {},
  }
  const sidePresentation = {
    get id() { return 'side-1' },
    folder: { apply: () => {} } as never,
    stats: { apply: () => {} } as never,
    window: controller,
    previews,
    applyToolPreview: () => {},
    beginTurn: () => {},
    endTurn: () => {},
    refreshFooter: () => {},
  }
  const routingSource = {
    isCleanedUp: () => false,
    currentSessionId: () => 'main-1',
    main: () => mainPresentation,
    mainFolder: () => mainFolder,
    viewedChildId: () => activeSide ? 'side-1' : undefined,
    viewedChild: () => sidePresentation,
    viewedChildFolder: () => currentFolder,
    extendLoadedHistory: () => {
      extension.calls += 1
      return true
    },
  } as unknown as SurfaceEventRoutingSource<SessionEvent>

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullNotificationPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
    sideTarget: () => activeSide
      ? { sessionId: 'side-1', current: true, hasMore, parentTitle: 'Parent' }
      : undefined,
  })
  surface.attachEventRouting(routingSource)
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'full' },
    readImage: () => Promise.reject(new Error('not exercised by this test')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    captureHistoryScope: () => ({ sessionId: 'side-1', isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: (text: string) => text,
  })
  const app = surface.app
  const originalSetTranscript = app.setTranscript
  app.setTranscript = function (this: typeof app, ...args: Parameters<typeof app.setTranscript>) {
    repaintCount += 1
    return originalSetTranscript.call(this, ...args)
  }
  const originalAnchorAt = controller.anchorAt
  controller.anchorAt = function (this: TranscriptWindowController, turn: number) {
    anchorCalls.push(turn)
    return originalAnchorAt.call(this, turn)
  }
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  surface.repaint()

  return {
    vt, surface, app, controller, extension, anchorCalls,
    repaints: () => repaintCount,
    resetCounters: () => {
      repaintCount = 0
      anchorCalls.length = 0
      extension.calls = 0
    },
    setFolder: (folder) => {
      currentFolder = folder
      controller.setTurns(folder.groupedTurns())
    },
    setHasMore: (next) => { hasMore = next },
    setActiveSide: (active) => { activeSide = active },
    dispose: () => {
      app.setTranscript = originalSetTranscript
      controller.anchorAt = originalAnchorAt
      surface.dispose()
      restoreTerminal()
    },
  }
}

test('Full Find expands an in-window inherited match without anchoring, on first and reopened searches', async () => {
  const folder = buildFolder(2, 2, { inheritedPrefix: 'INHERITED_NEEDLE', ownPrefix: 'OWN_NEEDLE' })
  const harness = createHarness(folder)
  try {
    await harness.vt.waitForRender()
    assert.ok(rows(harness.vt).join('\n').includes('4 inherited messages hidden'))
    assert.ok(!rows(harness.vt).join('\n').includes('INHERITED_NEEDLE_1'))

    harness.app.startTranscriptSearch('full')
    await harness.vt.waitForRender()
    harness.resetCounters()
    harness.vt.sendInput('INHERITED_NEEDLE')
    await harness.vt.waitForRender()
    assert.deepEqual(harness.anchorCalls, [], 'an in-window match must never call controller.anchorAt')
    assert.equal(harness.controller.isLatest(), true, 'the latest window stays intact')
    assert.equal(harness.controller.endTurn(), undefined)
    assert.equal(harness.repaints(), 1, 'the inherited expansion lands in the single search repaint')
    const expanded = rows(harness.vt).join('\n')
    assert.ok(expanded.includes('▾ Forked from Parent · inherited history shown'), expanded)
    assert.ok(expanded.includes('INHERITED_NEEDLE_1'), 'the inherited hit is now visible')

    harness.app.closeTranscriptSearch('dismiss')
    await harness.vt.waitForRender()
    assert.ok(rows(harness.vt).join('\n').includes('INHERITED_NEEDLE_1'), 'closing search keeps inherited history expanded')

    harness.app.startTranscriptSearch('full')
    await harness.vt.waitForRender()
    harness.resetCounters()
    harness.vt.sendInput('INHERITED_NEEDLE')
    await harness.vt.waitForRender()
    assert.deepEqual(harness.anchorCalls, [], 'a reopened search with a stale bound revision still does not anchor')
    assert.equal(harness.controller.isLatest(), true)
    assert.equal(harness.repaints(), 1)
    assert.ok(rows(harness.vt).join('\n').includes('INHERITED_NEEDLE_1'))
  } finally {
    harness.dispose()
  }
})

test('Full Find keeps folded state for an own-side match', async () => {
  const folder = buildFolder(2, 2, { inheritedPrefix: 'INHERITED_NEEDLE', ownPrefix: 'OWN_NEEDLE' })
  const harness = createHarness(folder)
  try {
    await harness.vt.waitForRender()
    harness.app.startTranscriptSearch('full')
    await harness.vt.waitForRender()
    harness.resetCounters()
    harness.vt.sendInput('OWN_NEEDLE_3')
    await harness.vt.waitForRender()
    assert.deepEqual(harness.anchorCalls, [])
    assert.equal(harness.controller.isLatest(), true)
    const view = rows(harness.vt).join('\n')
    assert.ok(view.includes('4 inherited messages hidden'), 'own matches never expand inherited history')
    assert.ok(!view.includes('INHERITED_NEEDLE_1'))
    assert.ok(view.includes('OWN_NEEDLE_3'))
  } finally {
    harness.dispose()
  }
})

test('Full Find expands an off-window inherited match and then anchors its turn', async () => {
  const folder = buildFolder(8, 25, { inheritedPrefix: 'INHERITED_FAR', ownPrefix: 'OWN' })
  const harness = createHarness(folder)
  try {
    await harness.vt.waitForRender()
    assert.ok(!rows(harness.vt).join('\n').includes('Forked from'))
    harness.app.startTranscriptSearch('full')
    await harness.vt.waitForRender()
    harness.resetCounters()
    harness.vt.sendInput('INHERITED_FAR_2')
    await harness.vt.waitForRender()
    assert.deepEqual(harness.anchorCalls, [2], 'an off-window inherited match anchors its exact turn')
    assert.equal(harness.controller.isLatest(), false)
    assert.equal(harness.controller.endTurn(), 2)
    const view = rows(harness.vt).join('\n')
    assert.ok(view.includes('inherited history shown'))
    assert.ok(view.includes('INHERITED_FAR_2'))
  } finally {
    harness.dispose()
  }
})

test('Ctrl+Up navigates every own turn but stops at the inherited boundary', async () => {
  const folder = buildFolder(2, 3, { ownPrefix: 'OWN' })
  const harness = createHarness(folder)
  try {
    harness.app.setFullscreen(true)
    harness.surface.repaint()
    await harness.vt.waitForRender()
    harness.vt.sendInput('\x1b[1;5A')
    await harness.vt.waitForRender()
    assert.equal(harness.controller.endTurn(), 4)
    harness.vt.sendInput('\x1b[1;5A')
    await harness.vt.waitForRender()
    assert.equal(harness.controller.endTurn(), 3)
    harness.vt.sendInput('\x1b[1;5A')
    await harness.vt.waitForRender()
    assert.equal(harness.controller.endTurn(), 3, 'the inherited boundary stops Ctrl+Up after the first own turn')
    assert.ok(!rows(harness.vt).join('\n').includes('INHERITED_1'))
  } finally {
    harness.dispose()
  }
})

test('PageUp stops at the folded boundary without loading older history', async () => {
  const folder = buildFolder(8, 25, { ownPrefix: 'OWN' })
  const harness = createHarness(folder)
  try {
    harness.app.setFullscreen(true)
    harness.surface.repaint()
    await harness.vt.waitForRender()
    harness.app.scrollToTop({ disableFollow: true })
    await harness.vt.waitForRender()
    harness.resetCounters()
    harness.vt.sendInput('\x1b[57421u')
    await harness.vt.waitForRender()
    assert.equal(harness.controller.endTurn(), 23)
    assert.equal(harness.controller.snapshot().firstTurn, 4)
    assert.equal(harness.extension.calls, 0)
    harness.app.scrollToTop({ disableFollow: true })
    await harness.vt.waitForRender()
    harness.vt.sendInput('\x1b[57421u')
    await harness.vt.waitForRender()
    assert.equal(harness.controller.endTurn(), 23, 'the next older page is blocked at the fork boundary')
    assert.equal(harness.extension.calls, 0, 'the blocked gesture never reaches extendLoadedHistory')
  } finally {
    harness.dispose()
  }
})

test('a cold Side without a boundary may load older history; loading the boundary folds, and rehydrate keeps expansion', async () => {
  const ownOnly = buildFolder(0, 5, { ownPrefix: 'OWN' })
  const harness = createHarness(ownOnly, { hasMore: true })
  try {
    harness.app.setFullscreen(true)
    harness.surface.repaint()
    await harness.vt.waitForRender()
    assert.ok(!rows(harness.vt).join('\n').includes('Forked from'))
    harness.app.scrollToTop({ disableFollow: true })
    await harness.vt.waitForRender()
    harness.resetCounters()
    harness.vt.sendInput('\x1b[57421u')
    await harness.vt.waitForRender()
    assert.equal(harness.extension.calls, 1, 'without inherited facts the older-history seam remains reachable')

    const fullFolder = buildFolder(8, 5, { ownPrefix: 'OWN' })
    harness.setFolder(fullFolder)
    harness.surface.repaint()
    await harness.vt.waitForRender()
    let view = rows(harness.vt).join('\n')
    assert.ok(view.includes('▸ Forked from Parent · earlier history hidden'), view)
    assert.ok(!view.includes('INHERITED_1'))

    harness.vt.sendInput('\x1bh')
    harness.app.scrollToTop({ disableFollow: true })
    await harness.vt.waitForRender()
    view = rows(harness.vt).join('\n')
    assert.ok(view.includes('▾ Forked from Parent · inherited history shown'))
    assert.ok(view.includes('INHERITED_1'))

    const rehydrated = buildFolder(8, 5, { ownPrefix: 'OWN' })
    harness.setFolder(rehydrated)
    harness.surface.repaint()
    harness.app.scrollToTop({ disableFollow: true })
    await harness.vt.waitForRender()
    view = rows(harness.vt).join('\n')
    assert.ok(view.includes('▾ Forked from Parent · inherited history shown'), 'passive rehydrate keeps the expanded state')
    assert.ok(view.includes('INHERITED_1'))

    harness.setActiveSide(false)
    harness.app.setSideMode(undefined)
    harness.surface.repaint()
    await harness.vt.waitForRender()
    harness.setActiveSide(true)
    harness.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
    harness.surface.repaint()
    harness.app.scrollToTop({ disableFollow: true })
    await harness.vt.waitForRender()
    view = rows(harness.vt).join('\n')
    assert.ok(view.includes('▸ Forked from Parent · earlier history hidden'), 'leaving and re-entering restores the folded default')
    assert.ok(!view.includes('INHERITED_1'))
  } finally {
    harness.dispose()
  }
})

test('the side controller publishes the parent title and refreshes hasMore on rehydrate', async () => {
  const events: SessionEvent[] = []
  let refoldSnapshot: SideViewSnapshot<SessionEvent> = {
    durableEvents: events,
    liveInputs: [],
    activity: 'idle',
    cwd: '/side',
    revision: 1,
    hasMore: true,
  }
  let liveSinks: SideViewLiveSinks<SessionEvent> | undefined
  let resolveRefold!: (snapshot: SideViewSnapshot<SessionEvent> | undefined) => void
  let resolveCommitted!: () => void
  const committed = new Promise<void>((resolve) => { resolveCommitted = resolve })
  const refold = new Promise<SideViewSnapshot<SessionEvent> | undefined>((resolve) => { resolveRefold = resolve })
  const view: SideView<SessionEvent> = {
    sideSessionId: 'side-1',
    parentSessionId: 'main-1',
    snapshot: refoldSnapshot,
    rehydrate: () => refold,
    loadOlder: async () => {},
    currentActivity: () => 'idle',
    subscribe: (sinks) => {
      liveSinks = sinks
      return { dispose: () => {} }
    },
    release: () => {},
  }
  let parentTitle: string | undefined = 'Parent title'
  let sessionsListener: (() => void) | undefined
  const sideView: SideViewSource<SessionEvent> = {
    open: async () => view,
    pinGeneration: () => ({ release: () => {} }),
    withTransientOperationReference: async (_sessionId, _signal, task) => await task(),
    sessionRow: (id) => id === 'main-1'
      ? { origin: 'side', running: false, ...(parentTitle === undefined ? {} : { title: parentTitle }) }
      : id === 'side-1'
        ? { origin: 'side', running: false, title: 'Side title' }
        : undefined,
    subscribeSessions: (listener) => {
      sessionsListener = listener
      return () => { sessionsListener = undefined }
    },
  }
  let sideMode: { parentSessionId: string; sideSessionId: string; parentTitle?: string } | undefined
  const app = {
    get sideMode() { return sideMode },
    getViewerGeneration: () => 1,
    currentTheme: () => 'dark',
    setSideMode(mode: { parentSessionId: string; sideSessionId: string; parentTitle?: string } | undefined) {
      sideMode = mode
    },
  }
  let repaints = 0
  const surface = {
    app,
    routeSessionEvent: () => {},
    repaint: () => { repaints += 1 },
    withdrawReplacedPresentation: () => {},
    refreshPendingInput: () => {},
  } as unknown as SurfaceRuntime<SessionEvent>
  const deps: SideSurfaceDeps<SessionEvent> = {
    surface,
    diag: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} } as never,
    isCleanedUp: () => false,
    signal: new AbortController().signal,
    sidechat: {
      available: () => true,
      fork: async () => ({ kind: 'unavailable' }),
      waitUntilListed: async () => 'listed',
      archiveUnused: async () => ({ kind: 'kept' }),
      readSideConversations: () => ({ availability: 'ready', items: [] }),
      subscribeSideConversations: () => () => {},
      refreshProjections: async () => {},
      dispose: () => {},
    },
    sideView,
    sessionWriter: {
      prompt: async () => ({ kind: 'committed', value: undefined }),
      updateQueue: async () => ({ kind: 'committed', value: undefined }),
      cancel: async () => ({ kind: 'committed', value: undefined }),
      rename: async () => ({ kind: 'committed', value: { title: '' } }),
      refreshTitle: async () => ({ kind: 'ok', title: undefined }),
    },
    pendingInputReader: { snapshot: () => undefined } as never,
    summaryKeys: () => [],
    preparePrompt: async (_sessionId, text) => ({ text }),
    copyToClipboard: async () => true,
    stripActionCardFences: text => text,
    workspaceArchive: {
      archiveState: () => 'current',
      subscribe: () => () => {},
    },
    viewer: { isViewing: () => false, exitView: () => false },
    parent: {
      captureScope: () => ({ sessionId: 'main-1' }) as never,
      isScopeCurrent: () => true,
      currentSessionId: () => 'main-1',
      exists: id => id === 'main-1',
    },
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    notify: () => {},
  }
  const controller = createSideSurfaceController(deps)
  const opened = await controller.openExistingSide('main-1', 'side-1')
  assert.deepEqual(opened, { kind: 'success' })
  assert.equal(sideMode?.parentTitle, 'Parent title')
  assert.equal(controller.read()?.parentTitle, 'Parent title')
  assert.equal(controller.read()?.hasMore, true)

  repaints = 0
  parentTitle = 'Renamed parent'
  sessionsListener?.()
  assert.equal(repaints, 1, 'a live parent-title change repaints the Side projection')
  assert.equal(controller.read()?.parentTitle, 'Renamed parent')
  parentTitle = undefined
  sessionsListener?.()
  assert.equal(repaints, 2, 'clearing the parent title also repaints the Side projection')
  assert.equal(controller.read()?.parentTitle, undefined)
  parentTitle = 'Parent title'
  sessionsListener?.()
  assert.equal(repaints, 3)

  refoldSnapshot = {
    durableEvents: events,
    liveInputs: [],
    activity: 'idle',
    cwd: '/side',
    revision: 2,
    hasMore: false,
  }
  liveSinks!.onWindowRefoldRequired()
  resolveRefold({
    ...refoldSnapshot,
    commit: (write) => {
      write()
      resolveCommitted()
      return true
    },
  })
  await committed
  assert.equal(controller.read()?.hasMore, false, 'rehydrate updates the published hasMore fact')
  controller.dispose()
})

test('the remote side view source forwards hasMore and the parent row title', async () => {
  let readyResolve!: () => void
  const ready = new Promise<void>((resolve) => { readyResolve = resolve })
  const binding = {
    session: { getSnapshot: () => ({ running: true, openState: 'open' as const }) },
    eventSource: { getSnapshot: () => ({ revision: 3 }) },
  }
  const sessions = {
    binding: (id: string) => id === 'side-1' ? binding : undefined,
    list: {
      getSnapshot: () => ({ byId: { 'side-1': { origin: 'side' as const, running: true, title: 'Parent title' } } }),
      subscribe: () => () => {},
    },
    retain: () => ({ sessionId: 'side-1', binding, ready, release: () => {} }),
  }
  const ingest = {
    subscribe: () => ({
      dispose: () => {},
      acknowledgeWindowRefold: () => true,
      refoldEligible: () => true,
      sink: {},
    }),
  } as unknown as RemoteLiveIngress
  const generation = { id: 1 }
  const source = createRemoteSideViewSource<SessionEvent>({
    sessions,
    reader: {
      read: async (id: string): Promise<PresentationReadSnapshot> => ({
        sessionId: id,
        durableEvents: [],
        liveInputs: [],
        revision: 3,
        coverage: 'bounded',
        hasMore: true,
        loadingOlder: false,
        openState: 'open',
      }),
      loadOlder: async () => undefined,
    },
    liveIngress: ingest,
    generation: { getSnapshot: () => generation, subscribe: () => () => {} } as never,
    sideCwd: id => `/side/${id}`,
    asEvent: event => event as SessionEvent,
  })
  assert.equal(source.sessionRow('side-1')?.title, 'Parent title')
  const opened = source.open({
    parentSessionId: 'main-1',
    sideSessionId: 'side-1',
    signal: new AbortController().signal,
  })
  readyResolve()
  const view = await opened
  assert.ok(view !== undefined)
  assert.equal(view.snapshot.hasMore, true)
  view.release()
})
