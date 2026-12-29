import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createSurfaceRuntime, type SurfaceEventRoutingSource } from '../../src/app/surface/runtime.ts'
import {
  createSideSurfaceController,
  type SideView,
  type SideViewLiveSinks,
  type SideViewSource,
} from '../../src/app/surface/side-surface-runtime.ts'
import {
  createViewerRuntime,
  type ViewerChildLiveSinks,
  type ViewerChildSource,
  type ViewerChildView,
} from '../../src/app/surface/viewer-runtime.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import type { AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import type { StreamingToolPreview } from '../../src/app/surface/streaming-tool-preparing.ts'
import { stripActionCardFences } from '../../src/tui/presentation/action-cards.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

type Event = SessionPresentationEvent

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

function createHarness() {
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  let activeId: string | undefined
  let activeFolder = new TranscriptFolder()
  let activeWindow = new TranscriptWindowController({
    windowTurns: 20,
    stepTurns: 10,
    turns: activeFolder.groupedTurns(),
  })
  let activeStats = new StatsFolder()
  let activePreviews = new Map<string, StreamingToolPreview>()
  const mainFolder = new TranscriptFolder()
  const mainWindow = new TranscriptWindowController({
    windowTurns: 20,
    stepTurns: 10,
    turns: mainFolder.groupedTurns(),
  })
  const mainStats = new StatsFolder()
  const mainPreviews = new Map<string, StreamingToolPreview>()
  const noop = () => {}
  const source = {
    isCleanedUp: () => false,
    isAttachedSession: (session: { readonly id: string }) =>
      session.id === 'main-1' || session.id === activeId,
    currentSessionId: () => 'main-1',
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({
      folder: mainFolder,
      stats: mainStats,
      window: mainWindow,
      previews: mainPreviews,
      applyToolPreview: noop,
      refreshRecentPerformanceAvailability: noop,
    }),
    viewedChildId: () => activeId,
    viewedChild: () => ({
      id: activeId ?? '',
      folder: activeFolder,
      stats: activeStats,
      window: activeWindow,
      previews: activePreviews,
      applyToolPreview: noop,
      beginTurn: noop,
      endTurn: noop,
      refreshFooter: noop,
    }),
    mainFolder: () => mainFolder,
    viewedChildFolder: () => activeFolder,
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
  } as unknown as SurfaceEventRoutingSource<Event>

  const surface = createSurfaceRuntime<Event>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
    sideTarget: () => activeId?.startsWith('side-') === true
      ? { sessionId: activeId, current: true, hasMore: false, parentTitle: 'Parent' }
      : undefined,
  })
  surface.attachEventRouting(source)
  surface.start({
    events: { onSubmit: noop, onExit: noop },
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'full' },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    captureHistoryScope: () => ({ sessionId: activeId ?? 'main-1', isCurrent: () => true }),
    onTerminalResize: noop,
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: noop,
    readClipboardText: async () => undefined,
    imageFallbackColor: (text: string) => text,
  })
  const app = surface.app
  const originalSetTranscript = app.setTranscript
  let transcriptPaints = 0
  app.setTranscript = function (this: typeof app, ...args: Parameters<typeof app.setTranscript>) {
    transcriptPaints += 1
    return originalSetTranscript.call(this, ...args)
  }
  const setViewed = (model: {
    readonly id: string
    readonly folder: TranscriptFolder
    readonly window: TranscriptWindowController
    readonly stats: StatsFolder
    readonly previews: Map<string, StreamingToolPreview>
  } | undefined): void => {
    activeId = model?.id
    activeFolder = model?.folder ?? new TranscriptFolder()
    activeWindow = model?.window ?? new TranscriptWindowController({
      windowTurns: 20,
      stepTurns: 10,
      turns: activeFolder.groupedTurns(),
    })
    activeStats = model?.stats ?? new StatsFolder()
    activePreviews = model?.previews ?? new Map()
  }
  return {
    vt,
    surface,
    app,
    setViewed,
    transcriptPaints: () => transcriptPaints,
    resetTranscriptPaints: () => { transcriptPaints = 0 },
    dispose: () => {
      app.setTranscript = originalSetTranscript
      surface.dispose()
      restoreTerminal()
    },
  }
}

const chunk = (text: string): AssistantLiveInput => ({
  kind: 'chunk',
  sessionId: 'subject-1',
  attemptId: 'attempt-1',
  turn: 0,
  step: 0,
  time: 1_700_000_100_000,
  chunk: { type: 'text-delta', index: 0, text },
})

test('surface schedulePaint coalesces bursts, repaint flushes and dispose cancels the timer', async () => {
  const harness = createHarness()
  try {
    harness.resetTranscriptPaints()
    harness.surface.schedulePaint()
    harness.surface.schedulePaint()
    harness.surface.schedulePaint()
    assert.equal(harness.transcriptPaints(), 0, 'scheduled paints are deferred')
    // Bounded observation window past the 50ms coalescing interval: three calls produce one paint.
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    assert.equal(harness.transcriptPaints(), 1, 'a burst of scheduled paints coalesces into one setTranscript')

    harness.resetTranscriptPaints()
    harness.surface.schedulePaint()
    harness.surface.repaint()
    assert.equal(harness.transcriptPaints(), 1, 'repaint clears the pending timer and paints immediately')
    // Bounded observation window proves the cancelled timer never fires a second paint.
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    assert.equal(harness.transcriptPaints(), 1, 'the cancelled timer never produces a duplicate frame')

    harness.resetTranscriptPaints()
    harness.surface.schedulePaint()
    harness.surface.dispose()
    // Bounded observation window proves dispose cancelled the pending 50ms timer.
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    assert.equal(harness.transcriptPaints(), 0, 'dispose cancels a pending paint without touching the disposed surface')
  } finally {
    harness.dispose()
  }
})

test('Side onLiveInput coalesces into one 50ms paint while turn/end flushes immediately', async () => {
  const harness = createHarness()
  let sideSinks: SideViewLiveSinks<Event> | undefined
  let liveDispose = 0
  const sideView: SideViewSource<Event> = {
    async open(target) {
      const view: SideView<Event> = {
        sideSessionId: target.sideSessionId,
        parentSessionId: target.parentSessionId,
        snapshot: { durableEvents: [], liveInputs: [], activity: 'idle', cwd: '/side', revision: 1 },
        rehydrate: async () => undefined,
        loadOlder: async () => {},
        currentActivity: () => 'idle',
        subscribe(sinks) {
          sideSinks = sinks
          return { dispose: () => { liveDispose += 1 } }
        },
        release: () => {},
      }
      return view
    },
    pinGeneration: () => ({ release: () => {} }),
    withTransientOperationReference: async (_sessionId, _signal, task) => await task(),
    sessionRow: () => undefined,
    subscribeSessions: () => () => {},
  }
  const controller = createSideSurfaceController<Event>({
    surface: harness.surface,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    isCleanedUp: () => false,
    signal: new AbortController().signal,
    sidechat: {
      available: () => true,
      fork: async () => ({ kind: 'forked', sessionId: 'side-1' }),
      waitUntilListed: async () => 'listed',
      archiveUnused: async () => ({ kind: 'archived' }),
      readSideConversations: () => ({ availability: 'ready', items: [] }),
      subscribeSideConversations: () => () => {},
      refreshProjections: async () => {},
      dispose: () => {},
    } as never,
    sideView,
    sessionWriter: {
      prompt: async () => ({ kind: 'committed', value: undefined }),
      updateQueue: async () => ({ kind: 'committed', value: undefined }),
      cancel: async () => ({ kind: 'committed', value: undefined }),
      rename: async () => ({ kind: 'committed', value: { title: '' } }),
      refreshTitle: async () => ({ kind: 'ok', title: undefined }),
    } as never,
    pendingInputReader: { snapshot: () => undefined } as never,
    summaryKeys: toolSummaryKeys,
    preparePrompt: async (_sessionId, text) => ({ text }),
    copyToClipboard: async () => true,
    stripActionCardFences,
    workspaceArchive: {
      archiveState: () => 'current',
      subscribe: () => () => {},
    },
    viewer: { isViewing: () => false, exitView: () => false },
    parent: {
      captureScope: () => ({ sessionId: 'main-1' }) as never,
      isScopeCurrent: () => true,
      currentSessionId: () => 'main-1',
      exists: () => true,
    },
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    notify: () => {},
    now: () => 1_000,
  })
  try {
    assert.deepEqual(await controller.openNewSide(), { kind: 'success' })
    const read = controller.read()
    assert.ok(read !== undefined)
    harness.setViewed(read)
    harness.surface.repaint()
    assert.ok(sideSinks !== undefined)
    harness.resetTranscriptPaints()

    sideSinks.onLiveInput({ ...chunk('one'), sessionId: 'side-1' })
    sideSinks.onLiveInput({ ...chunk(' two'), sessionId: 'side-1' })
    sideSinks.onLiveInput({ ...chunk(' three'), sessionId: 'side-1' })
    assert.equal(harness.transcriptPaints(), 0, 'Side live chunks defer the frame instead of repainting per chunk')
    // Bounded observation window past the 50ms interval proves the three chunks paint once.
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    assert.equal(harness.transcriptPaints(), 1, 'Side live chunks coalesce into one setTranscript')

    harness.resetTranscriptPaints()
    sideSinks.onDurableEvent({
      type: 'turn/end',
      seq: 1,
      time: 1_700_000_100_100,
      data: { turn: 0, reason: { kind: 'completed' } },
    } as unknown as Event)
    assert.equal(harness.transcriptPaints(), 1, 'Side turn/end flushes the final frame immediately')
    assert.equal(liveDispose, 0)
  } finally {
    controller.dispose()
    harness.dispose()
  }
})

test('Viewer onLiveInput coalesces into one 50ms paint while turn/end flushes immediately', async () => {
  const harness = createHarness()
  let childSinks: ViewerChildLiveSinks<Event> | undefined
  const childView: ViewerChildSource<Event> = {
    async open(target) {
      const view: ViewerChildView<Event> = {
        childSessionId: target.childSessionId,
        parentSessionId: target.parentSessionId,
        snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
        rehydrate: async () => undefined,
        loadOlder: async () => {},
        currentActivity: () => 'inactive',
        subscribe(sinks) {
          childSinks = sinks
          return { dispose: () => {} }
        },
        release: () => {},
      }
      return view
    },
    childWriterSubject: () => undefined,
  }
  const viewer = createViewerRuntime<Event>({
    surface: harness.surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => 'main-1',
    liveParentSessionId: () => 'main-1',
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  })
  try {
    await viewer.enterView('child-1', 'child', 'one-shot', 'main-1', 'inactive')
    const read = viewer.read()
    assert.ok(read !== undefined)
    harness.setViewed({
      id: read.id,
      folder: read.folder,
      window: viewer.presentation().window,
      stats: read.stats,
      previews: read.previews,
    })
    harness.surface.repaint()
    assert.ok(childSinks !== undefined)
    harness.resetTranscriptPaints()

    childSinks.onLiveInput({ ...chunk('one'), sessionId: 'child-1' })
    childSinks.onLiveInput({ ...chunk(' two'), sessionId: 'child-1' })
    childSinks.onLiveInput({ ...chunk(' three'), sessionId: 'child-1' })
    assert.equal(harness.transcriptPaints(), 0, 'Viewer live chunks defer the frame instead of repainting per chunk')
    // Bounded observation window past the 50ms interval proves the three chunks paint once.
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    assert.equal(harness.transcriptPaints(), 1, 'Viewer live chunks coalesce into one setTranscript')

    harness.resetTranscriptPaints()
    childSinks.onDurableEvent({
      type: 'turn/end',
      seq: 1,
      time: 1_700_000_100_100,
      data: { turn: 0, reason: { kind: 'completed' } },
    } as unknown as Event)
    assert.equal(harness.transcriptPaints(), 1, 'Viewer turn/end flushes the final frame immediately')
  } finally {
    viewer.dispose()
    harness.dispose()
  }
})
