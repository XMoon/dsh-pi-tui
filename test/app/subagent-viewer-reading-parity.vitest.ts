/**
 * Subagent viewer reading parity over the real mounted surface composition:
 * SurfaceRuntime owns the mounted TuiApp and the active-folder routing, so
 * transcript search and published visuals follow the viewed child rather
 * than the parent session.
 *
 * The test drives real terminal input through TuiApp's Host input ladder and
 * the real SurfaceRuntime search/transcript projection. Host service
 * boundaries stay minimal stand-ins; no route under test is replaced.
 * @module @xmoon76/dsh-pi-tui/subagent-viewer-reading-parity.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { createSurfaceRuntime, type SurfaceEventRoutingSource, type SurfaceViewedChildPresentation } from '../../src/app/surface/runtime.ts'
import { viewerActionCapability } from '../../src/app/surface/viewer-policy.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { setAssistantVisualPresentation, type VisualPresentationKey } from '../../src/domain/visual/presentation.ts'
import type { ChartFact } from '../../src/domain/visual/chart.ts'
import type { PublishedVisual } from '../../src/domain/visual/publication.ts'
import { svgFactFromArgs } from '../../src/domain/visual/svg.ts'
import { TranscriptFolder, type TranscriptMessage } from '../../src/transcript.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned, type OwnedTaskOptions } from '../../src/runtime/process/tasks.ts'
import { TuiApp, type SubagentViewerTarget } from '../../src/tui-app.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

// These cases qualify viewer reading/navigation over the real mounted surface;
// the isolated resvg child is an external rasterizer boundary covered by
// `test/client/svg-raster.vitest.ts`. Replace only that child's result so the
// viewer assertions wait for the real SvgRasterLoader settle/repaint, never for
// OS child startup latency (which is not bounded by the UI condition).
vi.mock('../../src/client/media/svg/rasterize.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/media/svg/rasterize.ts')>()
  return {
    ...actual,
    rasterizeSvg: async (_source: string, options: { readonly targetWidth: number }) => ({
      png: new Uint8Array(),
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      widthPx: options.targetWidth,
      heightPx: 8,
    }),
  }
})

const MAIN_ID = 'sess-main'
const CHILD_ID = 'child-1'
const REF_SVG = `sv2_${'c'.repeat(20)}`
const REF_CHART = `sv2_${'d'.repeat(20)}`
const SVG_SOURCE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32">'
  + '<rect width="64" height="32" fill="#3b82f6"/>'
  + '<text x="4" y="20" font-size="12" fill="#ffffff">Gateway</text></svg>'
const CHART: ChartFact = {
  version: 1,
  type: 'chart',
  kind: 'bars',
  title: 'Request latency',
  unit: 'ms',
  series: [{ label: 'p50', value: 42 }, { label: 'p99', value: 70 }],
}

function marker(ref: string): string {
  return `[dsh-visual-${ref}]: <#>`
}

function svgPublication(ref: string): PublishedVisual {
  const fact = svgFactFromArgs({
    title: 'Service topology',
    description: 'Gateway -> App -> Database',
    svg: SVG_SOURCE,
  })
  return {
    ref,
    turn: 0,
    step: 0,
    stepStartSeq: 5,
    callSeq: 6,
    resultSeq: 7,
    callId: 'present-svg',
    source: {
      ref,
      type: 'svg',
      title: fact.title,
      turn: 0,
      step: 0,
      stepStartSeq: 1,
      callSeq: 2,
      resultSeq: 3,
      callId: 'svg-source',
      chart: undefined,
      svg: fact,
      svgSource: SVG_SOURCE,
      svgAdmissionWidth: 64,
    },
  }
}

function chartPublication(ref: string): PublishedVisual {
  return {
    ref,
    turn: 0,
    step: 0,
    stepStartSeq: 5,
    callSeq: 6,
    resultSeq: 7,
    callId: 'present-chart',
    source: {
      ref,
      type: 'chart',
      title: CHART.title,
      turn: 0,
      step: 0,
      stepStartSeq: 1,
      callSeq: 2,
      resultSeq: 3,
      callId: 'chart-source',
      chart: CHART,
      svg: undefined,
      svgSource: undefined,
      svgAdmissionWidth: undefined,
    },
  }
}

function visualKey(
  message: Extract<TranscriptMessage, { kind: 'assistant' }>,
  subjectId = CHILD_ID,
): VisualPresentationKey {
  return {
    subjectKind: 'viewed-child',
    subjectId,
    sourceIdentity: {},
    session: {},
    sessionId: subjectId,
    turn: message.turn,
    step: 0,
    text: message.text,
    content: message.content,
    assistantRevision: 0,
  }
}

function assistantOf(folder: TranscriptFolder): Extract<TranscriptMessage, { kind: 'assistant' }> {
  const message = folder.messages().find(
    (candidate): candidate is Extract<TranscriptMessage, { kind: 'assistant' }> => candidate.kind === 'assistant',
  )
  assert.ok(message !== undefined)
  return message
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  resetCapabilitiesCache()
})

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

function ownTask<T>(
  label: string,
  task: () => T | Promise<T>,
  options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>,
): void {
  runOwned(label, task, { ...options, diag })
}

let nextEventSeq = 0

function sessionEvent(type: string, data: Record<string, unknown>): SessionEvent {
  const seq = nextEventSeq++
  return { type, seq, time: 1_700_000_000_000 + seq, data } as unknown as SessionEvent
}

/** A small canonical transcript with one visible answer and optional reasoning. */
function answerFolder(text: string, options: { readonly reasoning?: string } = {}): TranscriptFolder {
  const folder = new TranscriptFolder()
  folder.apply([
    sessionEvent('turn/start', { turn: 0 }),
    sessionEvent('user/message', {
      id: MessageId(`user-${nextEventSeq}`),
      role: 'user',
      content: [{ type: 'text', text: 'read the child transcript' }],
      source: { kind: 'user' },
    }),
    sessionEvent('assistant/message', {
      turn: 0,
      step: 0,
      message: {
        id: MessageId(`assistant-${nextEventSeq}`),
        role: 'assistant',
        content: [
          ...options.reasoning === undefined ? [] : [{ type: 'reasoning', text: options.reasoning }],
          { type: 'text', text },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }),
    sessionEvent('turn/end', { turn: 0, reason: { kind: 'completed' } }),
  ])
  return folder
}

interface ChildModel {
  readonly id: string
  readonly label: string
  readonly folder: TranscriptFolder
  readonly stats: StatsFolder
  readonly window: TranscriptWindowController
  readonly previews: Map<string, never>
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly surface: ReturnType<typeof createSurfaceRuntime<SessionPresentationEvent>>
  readonly mainFolder: TranscriptFolder
  readonly child: ChildModel
  readonly copied: string[]
  readonly viewerTarget: () => SubagentViewerTarget | undefined
  enterViewer(target: SubagentViewerTarget): void
  leaveViewer(): void
  childMessages(): ReadonlySet<TranscriptMessage>
  dispose(): void
}

function startHarness(options: {
  readonly mainText?: string
  readonly childText?: string
  readonly childReasoning?: string
  readonly fullscreen?: boolean
} = {}): Harness {
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  const mainFolder = answerFolder(options.mainText ?? 'parentonly main session answer')
  const childFolder = answerFolder(options.childText ?? 'childonly viewed subagent answer', {
    ...(options.childReasoning === undefined ? {} : { reasoning: options.childReasoning }),
  })
  const child2: ChildModel = {
    id: 'child-2',
    label: 'audit',
    folder: answerFolder('successoronly replacement child answer'),
    stats: new StatsFolder(),
    window: new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 }),
    previews: new Map<string, never>(),
  }
  const mainStats = new StatsFolder()
  const childStats = new StatsFolder()
  const mainWindow = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const childWindow = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const child: ChildModel = {
    id: CHILD_ID,
    label: 'research',
    folder: childFolder,
    stats: childStats,
    window: childWindow,
    previews: new Map<string, never>(),
  }
  const children = new Map<string, ChildModel>([
    [child.id, child],
    [child2.id, child2],
  ])
  let viewing: ChildModel | undefined
  const copied: string[] = []
  const mainPresentation = {
    folder: mainFolder,
    stats: mainStats,
    window: mainWindow,
    previews: new Map(),
    applyToolPreview: () => {},
  }
  const childPresentation = {
    get id() { return viewing!.id },
    get folder() { return viewing!.folder },
    get stats() { return viewing!.stats },
    get window() { return viewing!.window },
    get previews() { return viewing!.previews },
    applyToolPreview: () => {},
    beginTurn: () => {},
    endTurn: () => {},
    refreshFooter: () => {},
  } as SurfaceViewedChildPresentation<SessionPresentationEvent>
  const routing = {
    isCleanedUp: () => false,
    isAttachedSession: () => true,
    currentSessionId: () => MAIN_ID,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => mainPresentation,
    viewedChildId: () => viewing?.id,
    viewedChild: () => childPresentation,
    mainFolder: () => mainFolder,
    viewedChildFolder: () => viewing!.folder,
    pendingSubjectId: () => undefined,
    pendingSnapshot: () => undefined,
    submissionEchoes: () => undefined,
    queueTextOf: () => '',
    exitView: () => { leaveViewer(); return true },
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
    registeredAgentIs: () => true,
    isCurrentOwnerAgent: () => true,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: () => undefined,
    applyViewedChildAssistantInput: () => {},
    applyMainAssistantInput: () => {},
  } as unknown as SurfaceEventRoutingSource<SessionPresentationEvent>
  const surface = createSurfaceRuntime<SessionPresentationEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation as never,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  surface.attachEventRouting(routing)
  let app!: TuiApp
  let target: SubagentViewerTarget | undefined
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      surface.dispose()
    } finally {
      restoreTerminal()
    }
  }
  cleanups.push(dispose)
  const leaveViewer = (): void => {
    viewing = undefined
    target = undefined
    app.setViewerMode(undefined)
    surface.commitStatus({ view: { subject: { kind: 'main' } } } as never, {}, undefined)
    surface.repaint()
  }
  const enterViewer = (next: SubagentViewerTarget): void => {
    const nextChild = children.get(next.childSessionId)
    assert.ok(nextChild !== undefined, `the harness routes the requested child ${next.childSessionId}`)
    viewing = nextChild
    target = next
    surface.repaint()
    app.setViewerMode(next)
    surface.commitStatus({
      view: {
        subject: {
          kind: 'subagent',
          id: next.childSessionId,
          label: next.label,
          mode: next.mode,
          activity: next.activity,
        },
      },
    } as never, {}, {
      sessionId: next.childSessionId,
      workspaceRoot: '/workspace/child',
      title: next.label,
      todos: [],
      goal: undefined,
    })
    surface.repaint()
  }
  surface.start({
    events: {
      onSubmit: () => {},
      onExit: () => {},
      onSingleEscape: () => {
        if (viewing === undefined) return false
        leaveViewer()
        return true
      },
      runOwned: ownTask,
      onExtensionAction: () => {},
    },
    workspaceRoot: '/workspace/main',
    iconStyle: 'emoji',
    displayState: { preset: 'full' },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/workspace/main',
    captureHistoryScope: () => ({ sessionId: MAIN_ID, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async (text: string) => {
      copied.push(text)
      return true
    },
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: (text: string) => text,
  } as never)
  app = surface.app
  surface.commitStatus({ view: { subject: { kind: 'main' } } } as never, {}, undefined)
  surface.repaint()
  if (options.fullscreen === true) app.setFullscreen(true)
  const harness: Harness = {
    vt,
    app,
    surface,
    mainFolder,
    child,
    copied,
    viewerTarget: () => target,
    enterViewer,
    leaveViewer,
    childMessages: () => new Set(child.folder.messages()),
    dispose,
  }
  return harness
}

const continuable = (overrides: Partial<SubagentViewerTarget> = {}): SubagentViewerTarget => ({
  parentSessionId: MAIN_ID,
  childSessionId: CHILD_ID,
  label: 'research',
  mode: 'continuable',
  activity: 'inactive',
  access: 'interactive-direct-child',
  ...overrides,
})

const oneShot = (): SubagentViewerTarget => continuable({
  label: 'one-shot research',
  mode: 'one-shot',
  access: 'readonly-one-shot',
  activity: 'running',
})

const readonlyNested = (): SubagentViewerTarget => continuable({
  label: 'nested research',
  access: 'readonly-nested',
})

const strip = (line: string): string => stripTerminalSequences(line)
const viewport = (vt: VirtualTerminal): string => vt.getViewport().map(strip).join('\n')

async function press(h: Harness, data: string): Promise<void> {
  h.vt.sendInput(data)
  await h.vt.waitForRender()
}

function hasMessageText(message: TranscriptMessage, needle: string): boolean {
  return (message.kind === 'assistant' || message.kind === 'user') && message.text.includes(needle)
}

function cellOf(view: string, needle: string): { readonly x: number; readonly y: number } {
  const lines = view.split('\n')
  for (const [index, line] of lines.entries()) {
    const at = line.indexOf(needle)
    if (at >= 0) return { x: visibleWidth(line.slice(0, at)) + 1, y: index + 1 }
  }
  assert.fail(`missing ${needle}:\n${view}`)
}

async function clickCell(vt: VirtualTerminal, cell: { readonly x: number; readonly y: number }): Promise<void> {
  vt.sendInput(`\x1b[<0;${cell.x};${cell.y}M`)
  vt.sendInput(`\x1b[<0;${cell.x};${cell.y}m`)
  await vt.waitForRender()
}

function visualInternals(app: TuiApp): {
  workspaceLease?: unknown
  svgViewerFence?: unknown
  visualSelection?: unknown
} {
  return {
    workspaceLease: app.workspaceLeaseForTest(),
    svgViewerFence: app.svgViewerFenceForTest(),
    visualSelection: (app as unknown as { visualSelection?: unknown }).visualSelection,
  }
}

test('subagent viewers search only the viewed child transcript through both Find scopes', async () => {
  for (const target of [continuable(), oneShot(), readonlyNested()]) {
    const h = startHarness()
    h.enterViewer(target)
    await h.vt.waitForRender()
    assert.ok(viewport(h.vt).includes('childonly'), 'precondition: the viewed child transcript is mounted')
    assert.equal(viewport(h.vt).includes('parentonly'), false, 'precondition: the main transcript is not mounted')

    // View Find (Ctrl+F): a child-only query matches one rendered occurrence;
    // the parent-only query matches none while the viewer stays mounted.
    await press(h, '\x06')
    assert.equal(h.app.isSearching(), true, `${target.label}: Ctrl+F opens View Find in the viewer`)
    await press(h, 'childonly')
    assert.equal(h.app.renderedViewSearchStatus()?.count, 1, `${target.label}: View Find matches only the child`)
    await press(h, '\x1b')
    assert.equal(h.app.isSearching(), false)
    assert.ok(h.viewerTarget() !== undefined, 'closing Find leaves the viewer mounted')

    await press(h, '\x06')
    await press(h, 'parentonly')
    assert.equal(h.app.renderedViewSearchStatus()?.count ?? 0, 0,
      `${target.label}: View Find never reaches the parent transcript`)
    await press(h, '\x1b')

    // Full Find (Ctrl+Shift+F): the semantic search result set belongs only
    // to the active child folder, never to the parent folder.
    await press(h, '\x1b[102;6u')
    assert.equal(h.app.isSearching(), true, `${target.label}: Ctrl+Shift+F opens Full Find in the viewer`)
    await press(h, 'childonly')
    const childMatches = [...h.app.searchMatchMessagesForTest()]
    assert.ok(childMatches.length > 0, `${target.label}: Full Find finds the child answer`)
    assert.ok(childMatches.every(message => h.childMessages().has(message)),
      `${target.label}: Full Find result rows are the viewed child's messages`)
    assert.ok(childMatches.some(message => hasMessageText(message, 'childonly')))
    await press(h, '\x1b')
    assert.equal(h.app.isSearching(), false)
    assert.ok(h.viewerTarget() !== undefined, 'closing Find leaves the viewer mounted')

    await press(h, '\x1b[102;6u')
    await press(h, 'parentonly')
    assert.equal(h.app.searchMatchMessagesForTest().size, 0,
      `${target.label}: Full Find never reaches the parent transcript`)
    await press(h, '\x1b')
    h.dispose()
  }
})

test('the first Esc closes subagent Find, and the second Esc exits the viewer', async () => {
  for (const target of [continuable(), oneShot(), readonlyNested()]) {
    const h = startHarness()
    h.enterViewer(target)
    await h.vt.waitForRender()
    await press(h, '\x06')
    await press(h, 'childonly')
    assert.equal(h.app.isSearching(), true)
    await press(h, '\x1b')
    assert.equal(h.app.isSearching(), false, `${target.label}: first Esc closes Find`)
    assert.ok(h.viewerTarget() !== undefined, `${target.label}: first Esc keeps the viewer`)
    assert.equal(h.app.isFullscreen(), false, `${target.label}: regular View Find restores the regular viewer`)
    await press(h, '\x1b')
    assert.equal(h.viewerTarget(), undefined, `${target.label}: second Esc exits the viewer`)
    h.dispose()
  }
})

test('user-remapped Find actions still open the child-scoped search from a viewer', async () => {
  const h = startHarness()
  h.enterViewer(continuable())
  await h.vt.waitForRender()
  const diagnostics: string[] = []
  h.app.applyUserKeybindings({
    'app.transcript.search.view': 'alt+y',
    'app.transcript.search': 'alt+u',
  }, message => { diagnostics.push(message) })
  assert.deepEqual(diagnostics, [])
  await h.vt.waitForRender()

  await press(h, '\x1by')
  assert.equal(h.app.isSearching(), true, 'the remapped View Find opens search')
  await press(h, 'childonly')
  assert.equal(h.app.renderedViewSearchStatus()?.count, 1)
  await press(h, '\x1b')

  await press(h, '\x1bu')
  assert.equal(h.app.isSearching(), true, 'the remapped Full Find opens search')
  await press(h, 'childonly')
  assert.ok(h.app.searchMatchMessagesForTest().size > 0)
  assert.ok([...h.app.searchMatchMessagesForTest()].every(message => h.childMessages().has(message)))
  await press(h, '\x1b')
  h.dispose()
})

test('viewer or surface transitions close Search and reset SurfaceRuntime search state', async () => {
  for (const change of ['exit', 'child-switch', 'side-undefined'] as const) {
    const h = startHarness()
    h.enterViewer(continuable())
    await h.vt.waitForRender()
    await press(h, '\x1b[102;6u')
    await press(h, 'childonly')
    assert.ok(h.app.searchMatchMessagesForTest().size > 0, 'precondition: Full Find has child matches')

    if (change === 'exit') {
      h.leaveViewer()
    } else if (change === 'child-switch') {
      h.enterViewer(continuable({ childSessionId: 'child-2', label: 'audit' }))
    } else {
      h.app.setSideMode(undefined)
    }
    await h.vt.waitForRender()
    assert.equal(h.app.isSearching(), false, `${change}: the search overlay closes`)
    assert.equal(h.app.searchMatchMessagesForTest().size, 0, `${change}: Full Find state is cleared`)
    assert.equal(h.app.renderedViewSearchStatus(), undefined, `${change}: View Find decoration is cleared`)

    if (change !== 'exit') {
      await press(h, '\x1b[102;6u')
      await press(h, 'childonly')
      if (change === 'child-switch') {
        assert.equal(h.app.searchMatchMessagesForTest().size, 0,
          'the successor child search never reuses the previous child\'s matches')
      } else {
        assert.ok(h.app.searchMatchMessagesForTest().size > 0,
          'the same child remains searchable after a no-op Side transition')
      }
      await press(h, '\x1b')
    }
    h.dispose()
  }
})

test('a plugin open-search action remains admissible while a child viewer is mounted', () => {
  // The runner's capability gate is the semantic half; the raw Host key path
  // is covered by the real keyboard tests above. Both must agree.
  assert.equal(viewerActionCapability('open-search', { mode: 'one-shot' }), true)
  assert.equal(viewerActionCapability('open-search', { mode: 'continuable' }), true)
})

test('child published visuals support keyboard select, copy, and opening the leased SVG viewer', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  for (const target of [continuable(), oneShot()]) {
    const h = startHarness({
      fullscreen: true,
      childText: `Child figure.\n\n${marker(REF_SVG)}`,
    })
    setAssistantVisualPresentation(assistantOf(h.child.folder), visualKey(assistantOf(h.child.folder)), [svgPublication(REF_SVG)])
    h.enterViewer(target)
    await h.vt.waitForRender()
    await vi.waitFor(() => {
      const view = viewport(h.vt)
      assert.ok(view.includes('Service topology') && view.includes('Copy SVG') && view.includes('View'), view)
    })
    assert.equal(viewport(h.vt).includes('parentonly'), false)

    await press(h, '\x1bv')
    assert.ok(viewport(h.vt).includes('Selected 1/1 · Service topology'),
      `${target.label}: Alt+V selects the viewed child's published visual`)
    await press(h, '\x1bc')
    await vi.waitFor(() => assert.deepEqual(h.copied, [SVG_SOURCE],
      `${target.label}: Alt+C copies the child's admitted SVG source`))
    await press(h, '\x1bo')
    await vi.waitFor(() => assert.ok(viewport(h.vt).includes('SVG · Service topology'),
      `${target.label}: Alt+O opens the child's SVG viewer`))
    assert.ok(visualInternals(h.app).workspaceLease !== undefined, 'the SVG viewer holds a workspace lease')
    assert.ok(visualInternals(h.app).visualSelection !== undefined)

    h.leaveViewer()
    await h.vt.waitForRender()
    assert.equal(visualInternals(h.app).workspaceLease, undefined, 'leaving the viewer closes the SVG lease')
    assert.equal(visualInternals(h.app).svgViewerFence, undefined, 'leaving the viewer clears the SVG fence')
    assert.equal(visualInternals(h.app).visualSelection, undefined, 'leaving the viewer clears visual selection')
    assert.equal(viewport(h.vt).includes('SVG · Service topology'), false)
    h.dispose()
  }
})

test('switching the viewed child closes its open SVG viewer and clears selection', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const h = startHarness({
    fullscreen: true,
    childText: `Child A figure.\n\n${marker(REF_SVG)}`,
  })
  setAssistantVisualPresentation(assistantOf(h.child.folder), visualKey(assistantOf(h.child.folder)), [svgPublication(REF_SVG)])
  h.enterViewer(continuable())
  await h.vt.waitForRender()
  await vi.waitFor(() => {
    const view = viewport(h.vt)
    assert.ok(view.includes('Service topology') && view.includes('Copy SVG'), view)
    assert.equal(view.includes('Rendering SVG image'), false, view)
  })
  await press(h, '\x1bv')
  await press(h, '\x1bo')
  await vi.waitFor(() => assert.ok(viewport(h.vt).includes('SVG · Service topology')))
  assert.ok(visualInternals(h.app).workspaceLease !== undefined)

  h.enterViewer(continuable({ childSessionId: 'child-2', label: 'audit' }))
  await h.vt.waitForRender()
  assert.equal(visualInternals(h.app).workspaceLease, undefined, 'child switch closes the old SVG lease')
  assert.equal(visualInternals(h.app).svgViewerFence, undefined, 'child switch clears the old SVG fence')
  assert.equal(visualInternals(h.app).visualSelection, undefined, 'child switch clears the old selection')
  assert.ok(viewport(h.vt).includes('successoronly'), 'the successor child transcript is mounted')
  h.dispose()
})

test('child SVG title, description, and blank rows are inert, while painted actions work', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const h = startHarness({
    fullscreen: true,
    childText: [
      'First paragraph that is long enough to wrap onto a second painted row at this width.',
      '',
      'Second paragraph.',
      '',
      marker(REF_SVG),
      '',
      'After.',
    ].join('\n'),
  })
  setAssistantVisualPresentation(assistantOf(h.child.folder), visualKey(assistantOf(h.child.folder)), [svgPublication(REF_SVG)])
  h.enterViewer(continuable())
  await h.vt.waitForRender()
  await vi.waitFor(() => {
    const view = viewport(h.vt)
    assert.ok(view.includes('Service topology') && view.includes('Copy SVG') && view.includes('View'), view)
    assert.ok(!view.includes('Rendering SVG image'), view)
  })
  const settled = viewport(h.vt)
  const lines = settled.split('\n')
  const rowOf = (needle: string): number => lines.findIndex(line => line.includes(needle)) + 1
  const titleRow = rowOf('Service topology')
  const descriptionRow = rowOf('Gateway -> App -> Database')
  const lastDescriptionRow = rowOf('SVG source available in the expanded tool call')
  const actionRow = rowOf('Copy SVG')
  assert.ok(titleRow > 0 && descriptionRow > 0 && lastDescriptionRow > 0 && actionRow > 0, settled)
  const titleLine = lines[titleRow - 1]!
  const contentCol = visibleWidth(titleLine.slice(0, titleLine.indexOf('Service topology'))) + 1
  const viewerOpen = (): boolean => viewport(h.vt).includes('SVG · Service topology')

  for (const row of [titleRow, descriptionRow, lastDescriptionRow, lastDescriptionRow + 1]) {
    const beforeClick = viewport(h.vt)
    await clickCell(h.vt, { x: contentCol + 2, y: row })
    assert.equal(viewerOpen(), false, `figure text row ${row} never opens the viewer`)
    assert.equal(viewport(h.vt), beforeClick, `figure text row ${row} never folds the parent answer`)
  }

  const pixelFirst = lastDescriptionRow + 2
  const pixelLast = actionRow - 1
  assert.ok(pixelLast > pixelFirst, `the SVG thumbnail has painted pixel rows:\n${settled}`)
  await clickCell(h.vt, { x: contentCol + 2, y: pixelFirst })
  await vi.waitFor(() => assert.equal(viewerOpen(), true, 'a painted thumbnail pixel row opens the child SVG viewer'))
  await press(h, '\x1b')
  assert.equal(viewerOpen(), false)

  await clickCell(h.vt, cellOf(viewport(h.vt), 'Copy SVG'))
  await vi.waitFor(() => assert.deepEqual(h.copied, [SVG_SOURCE], 'Copy SVG copies the child source'))
  await clickCell(h.vt, cellOf(viewport(h.vt), 'View'))
  await vi.waitFor(() => assert.equal(viewerOpen(), true, 'the View action opens the child SVG viewer'))
  await press(h, '\x1b')
  assert.equal(viewerOpen(), false)
  h.dispose()
})

test('a child chart Copy Data click copies only the child chart payload', async () => {
  setCapabilities({ images: null, trueColor: true, hyperlinks: false })
  const h = startHarness({
    fullscreen: true,
    childText: `Child chart.\n\n${marker(REF_CHART)}`,
  })
  setAssistantVisualPresentation(assistantOf(h.child.folder), visualKey(assistantOf(h.child.folder)), [chartPublication(REF_CHART)])
  h.enterViewer(oneShot())
  await h.vt.waitForRender()
  await vi.waitFor(() => {
    const view = viewport(h.vt)
    assert.ok(view.includes('Request latency') && view.includes('Copy Data'), view)
  })
  await clickCell(h.vt, cellOf(viewport(h.vt), 'Copy Data'))
  await vi.waitFor(() => assert.deepEqual(h.copied, [JSON.stringify(CHART, null, 2)]))
  h.dispose()
})

test('the main session visual cannot be selected, copied, or opened from a child viewer', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const h = startHarness({
    fullscreen: true,
    mainText: `Parent figure.\n\n${marker(REF_SVG)}`,
  })
  setAssistantVisualPresentation(assistantOf(h.mainFolder), visualKey(assistantOf(h.mainFolder), MAIN_ID), [svgPublication(REF_SVG)])
  h.surface.repaint()
  await h.vt.waitForRender()
  await vi.waitFor(() => assert.ok(viewport(h.vt).includes('Service topology'), viewport(h.vt)))
  await press(h, '\x1bv')
  assert.ok(viewport(h.vt).includes('Selected 1/1 · Service topology'), 'precondition: the main visual is selectable')

  h.enterViewer(oneShot())
  await vi.waitFor(() => {
    const view = viewport(h.vt)
    assert.ok(view.includes('childonly'), 'the child transcript becomes the mounted view')
    assert.equal(view.includes('Copy SVG'), false, `the child view does not mount the main figure:\n${view}`)
    assert.equal(view.includes('Gateway -> App -> Database'), false, 'the main figure body is not mounted')
  })
  assert.equal(visualInternals(h.app).visualSelection, undefined,
    'entering the child viewer retires the main visual selection')
  await press(h, '\x1bc')
  await press(h, '\x1bo')
  assert.deepEqual(h.copied, [], 'main visual copy/open actions are unavailable inside the child viewer')
  assert.equal(h.app.isSearching(), false)
  assert.equal(viewport(h.vt).includes('SVG · Service topology'), false)
  await press(h, '\x1bv')
  assert.ok(viewport(h.vt).includes('No published visuals in the current transcript window'),
    'the child viewer has no main visual selection candidate')
  h.dispose()
})
