import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { TuiApp } from '../../src/tui-app.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { createSurfaceRuntime } from '../../src/app/surface/runtime.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const nullNotificationPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

/** `turns` turns of 40-line user messages: content far beyond the viewport, so a
 * page gesture can reach the local scroll boundary. */
function boundaryFolder(turns: number): TranscriptFolder {
  const folder = new TranscriptFolder()
  const events: unknown[] = []
  let seq = 0
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push({ type: 'turn/start', seq: seq++, time: turn * 10, data: { turn } })
    events.push({
      type: 'user/message', seq: seq++, time: turn * 10 + 1, data: {
        content: [{ type: 'text', text: Array.from({ length: 40 }, (_, index) => `turn ${turn} line ${index}`).join('\n') }],
        source: { kind: 'user' },
      },
    })
    events.push({ type: 'turn/end', seq: seq++, time: turn * 10 + 2, data: { turn, reason: { kind: 'completed' } } })
  }
  folder.hydrate(events as never[])
  return folder
}

function viewportHasLine(vt: VirtualTerminal, needle: string): boolean {
  return vt.getViewport().some(line => line.replace(/\u001b\[[0-9;]*m/g, '').includes(needle))
}

interface BoundaryHarness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly folder: TranscriptFolder
  readonly controller: TranscriptWindowController
  readonly trace: string[]
  readonly extension: { calls: number; answer: boolean }
  dispose(): void
}

/** The real surface runtime mounted over a virtual terminal, with the boundary
 * handlers instrumented for an ordered call trace. */
function mountBoundaryHarness(turns: number, options: {
  readonly windowTurns: number
  readonly stepTurns: number
  readonly extensionAnswer: boolean
}): BoundaryHarness {
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  const folder = boundaryFolder(turns)
  const controller = new TranscriptWindowController({
    windowTurns: options.windowTurns, stepTurns: options.stepTurns, turns: folder.turns(),
  })
  const trace: string[] = []
  const extension = { calls: 0, answer: options.extensionAnswer }
  const routingSource = {
    viewedChildId: () => undefined,
    observeDirectPendingSubmissionEvent: () => false,
    main: () => ({ folder, window: controller, previews: [] }),
    mainFolder: () => folder,
    extendLoadedHistory: () => {
      extension.calls += 1
      trace.push('extendLoadedHistory')
      return extension.answer
    },
  } as unknown as SurfaceEventRoutingSource<never>

  const surface =  createSurfaceRuntime({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullNotificationPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  surface.attachEventRouting(routingSource)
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
    captureHistoryScope: () => ({ sessionId: 'session-boundary-test', isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: (text) => text,
  })

  // Test-local instrumentation of the MOUNTED production handlers.
  const app = surface.app
  const captureOriginal = app.captureTranscriptViewportAnchor.bind(app)
  app.captureTranscriptViewportAnchor = () => {
    trace.push('capture')
    return captureOriginal()
  }
  const setTranscriptOriginal = app.setTranscript.bind(app)
  app.setTranscript = (...args: Parameters<TuiApp['setTranscript']>) => {
    trace.push('repaint')
    return setTranscriptOriginal(...args)
  }
  const restoreOriginal = app.restoreTranscriptViewportAnchor.bind(app)
  app.restoreTranscriptViewportAnchor = (...args: Parameters<TuiApp['restoreTranscriptViewportAnchor']>) => {
    trace.push(`restore:${args[1] ?? 'top'}`)
    return restoreOriginal(...args)
  }
  const scrollToBottomOriginal = app.scrollToBottom.bind(app)
  app.scrollToBottom = (...args: Parameters<TuiApp['scrollToBottom']>) => {
    trace.push('scrollToBottom')
    return scrollToBottomOriginal(...args)
  }
  const moveOlderOriginal = controller.moveOlder.bind(controller)
  controller.moveOlder = () => {
    trace.push('moveOlder')
    return moveOlderOriginal()
  }
  const moveNewerOriginal = controller.moveNewer.bind(controller)
  controller.moveNewer = () => {
    trace.push('moveNewer')
    return moveNewerOriginal()
  }

  return {
    vt, app, folder, controller, trace, extension,
    dispose: () => {
      surface.dispose()
      restoreTerminal()
    },
  }
}

/** The controller's CURRENT window, in the shape `repaintTarget()` publishes. */
function currentWindow(harness: BoundaryHarness): ReturnType<TranscriptFolder['window']> {
  const endTurn = harness.controller.endTurn()
  return harness.folder.window({
    maxTurns: harness.controller.windowTurns,
    ...(endTurn === undefined ? {} : { endTurn }),
  })
}

/** Seed the mounted surface with the controller's current window at one local
 * edge and clear the trace (the seed is test-local; production publishes the
 * same window through `repaintTarget`). */
async function seedWindow(harness: BoundaryHarness, at: 'top' | 'bottom'): Promise<void> {
  const projection = currentWindow(harness)
  harness.app.setFullscreen(true)
  harness.app.setTranscript(projection.messages, harness.folder.turnActivities(), {
    ...harness.controller.state(),
    firstTurn: projection.firstTurn,
    lastTurn: projection.lastTurn,
    hasNewer: projection.hasNewer,
  })
  await harness.vt.waitForRender()
  if (at === 'top') harness.app.scrollToTop({ disableFollow: true })
  else harness.app.scrollToBottom({ disableFollow: true })
  await harness.vt.waitForRender()
  harness.trace.length = 0
  harness.extension.calls = 0
}

test('the mounted newer fast-path performs ZERO capture/repaint on a local boundary no-op', async () => {
  const harness = mountBoundaryHarness(1, { windowTurns: 20, stepTurns: 10, extensionAnswer: false })
  try {
    await seedWindow(harness, 'bottom')
    const before = harness.app.fullscreenScrollForTest()
    assert.ok(before !== undefined)
    harness.vt.sendInput('\x1b[57422u') // PageDown at the tail = the newer boundary gesture
    await harness.vt.waitForRender()
    assert.deepEqual(harness.trace, ['moveNewer'],
      'a live-tail no-op must move, then return before any capture/repaint/restore')
    assert.equal(harness.app.fullscreenScrollForTest()?.scrollTop, before.scrollTop,
      'an unconsumed newer boundary leaves the viewport at the tail')
  } finally {
    harness.dispose()
  }
})

test('the mounted older fast-path performs ZERO capture/repaint and still reaches extendLoadedHistory() once', async () => {
  for (const answer of [false, true]) {
    const harness = mountBoundaryHarness(1, { windowTurns: 20, stepTurns: 10, extensionAnswer: answer })
    try {
      await seedWindow(harness, 'top')
      const before = harness.app.fullscreenScrollForTest()
      assert.ok(before !== undefined)
      harness.vt.sendInput('\x1b[57421u') // PageUp at the loaded floor = the older boundary gesture
      await harness.vt.waitForRender()
      assert.deepEqual(harness.trace, ['moveOlder', 'extendLoadedHistory'],
        `a local older no-op must reach the extension seam exactly once with no capture (answer=${answer})`)
      assert.equal(harness.extension.calls, 1, 'the Remote/official older-history seam is reached exactly once')
      assert.equal(harness.app.fullscreenScrollForTest()?.scrollTop, before.scrollTop,
        'neither extension answer repaints or moves the mounted viewport locally')
    } finally {
      harness.dispose()
    }
  }
})

test('a successful local older page move captures ONCE before the repaint and restores the top anchor', async () => {
  const harness = mountBoundaryHarness(25, { windowTurns: 20, stepTurns: 10, extensionAnswer: true })
  try {
    await seedWindow(harness, 'top')
    const topLine = harness.vt.getViewport()
      .map(line => line.replace(/\u001b\[[0-9;]*m/g, ''))
      .map(line => /turn \d+ line \d+/.exec(line)?.[0])
      .find(match => match !== undefined)
    assert.ok(topLine !== undefined, `the live window top edge must be visible:\n${harness.vt.getViewport().join('\n')}`)
    harness.vt.sendInput('\x1b[57421u')
    await harness.vt.waitForRender()
    assert.deepEqual(harness.trace, ['moveOlder', 'capture', 'repaint', 'restore:top'],
      'a real older movement captures the OLD projection exactly once, then repaints and restores the top edge')
    assert.equal(harness.extension.calls, 0, 'a successful LOCAL movement must not touch the Remote extension seam')
    assert.ok(viewportHasLine(harness.vt, topLine),
      `the observable overlap row (the old top edge) survives the page move: ${topLine}`)
  } finally {
    harness.dispose()
  }
})

test('a successful moveNewer that STAYS in history captures ONCE and restores the BOTTOM anchor', async () => {
  const harness = mountBoundaryHarness(30, { windowTurns: 10, stepTurns: 3, extensionAnswer: false })
  try {
    // Walk the REAL controller into a history window that is NOT at the newest
    // turn, so the production sink is the `restoreTranscriptViewportAnchor(...,
    // 'bottom')` branch — the latest fallback (`scrollToBottom`) is a DIFFERENT
    // branch, covered by the history@newest test below.
    assert.equal(harness.controller.moveOlder(), true)
    assert.equal(harness.controller.turnOlder(), true)
    assert.equal(harness.controller.isLatest(), false, 'the setup window is history, not the newest turn')
    await seedWindow(harness, 'bottom')
    const bottomLine = harness.vt.getViewport()
      .map(line => line.replace(/\u001b\[[0-9;]*m/g, ''))
      .map(line => /turn \d+ line \d+/.exec(line)?.[0])
      .filter(match => match !== undefined)
      .at(-1)
    assert.ok(bottomLine !== undefined, `the history window bottom edge must be visible:\n${harness.vt.getViewport().join('\n')}`)
    harness.vt.sendInput('\x1b[57422u') // PageDown at the history window bottom
    await harness.vt.waitForRender()
    assert.deepEqual(harness.trace, ['moveNewer', 'capture', 'repaint', 'restore:bottom'],
      'a newer movement that stays in history captures once (BEFORE the repaint) and restores the BOTTOM edge')
    assert.equal(harness.controller.isLatest(), false, 'the movement stayed inside history')
    assert.ok(viewportHasLine(harness.vt, bottomLine),
      `the observable overlap row (the old bottom edge) survives the move: ${bottomLine}`)
  } finally {
    harness.dispose()
  }
})

test('a successful moveNewer from history-at-newest captures ONCE before the repaint and jumps to the tail', async () => {
  const harness = mountBoundaryHarness(25, { windowTurns: 20, stepTurns: 10, extensionAnswer: false })
  try {
    // Walk the REAL controller to history@newest: the window then reaches the
    // newest turn while `snapshot().hasNewer === false` — the edge a caller must
    // never treat as a no-op.
    assert.equal(harness.controller.moveOlder(), true)
    while (harness.controller.snapshot().hasNewer) assert.equal(harness.controller.turnNewer(), true)
    assert.equal(harness.controller.isLatest(), false, 'still a history window')
    await seedWindow(harness, 'bottom')
    harness.vt.sendInput('\x1b[57422u') // PageDown at the history window bottom
    await harness.vt.waitForRender()
    assert.deepEqual(harness.trace, ['moveNewer', 'capture', 'repaint', 'scrollToBottom'],
      'history@newest -> latest is a real movement: capture once, repaint, then the latest fallback')
    assert.equal(harness.controller.isLatest(), true, 'the semantic mode switched to latest')
  } finally {
    harness.dispose()
  }
})
