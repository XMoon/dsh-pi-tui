/**
 * PR1 A1 + A2 + A3 acceptance on the real `TuiApp` + `VirtualTerminal`:
 * - the four quantitative screen-space bars (80x24 / 44x20 / Regular / heavy
 *   Question + Approval foreground protection, plus height-only resize);
 * - the interactive direct-child viewer's read-only Queue Inspector routed
 *   through real `createViewerRuntime` queue authority and real
 *   `createApplicationEvents` wiring.
 *
 * @module @xmoon76/dsh-pi-tui/app/queue-space-and-viewer-inspector.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Text, stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@xmoon76/pi-tui'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { TuiApp, type TuiAppEvents } from '../../src/tui-app.ts'
import { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { SurfaceHost } from '../../src/extension/internal/surface-host.ts'
import { setTheme } from '../../src/tui/theme/runtime.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { QueueManagerController, queueManagerCommandResult } from '../../src/app/queue/manager.ts'
import { registerQueueCommand } from '../../src/tui/commands/queue.ts'
import type { TuiCommandSpec } from '../../src/commands.ts'
import { queueTextOf } from '../../src/app/surface/pending-presentation.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PendingInputItem, PendingInputReader } from '../../src/runtime/pending-input-reader-port.ts'
import type { SessionWriter } from '../../src/runtime/session-writer-port.ts'
import { createApplicationEvents, type ApplicationEventsDeps } from '../../src/app/surface/application-events.ts'
import { createViewerRuntime, type ViewerChildSource } from '../../src/app/surface/viewer-runtime.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import type { SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'

setTheme('dark')

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function strip(line: string): string {
  return stripTerminalSequences(line).trimEnd()
}

function viewport(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(strip)
}

function viewText(vt: VirtualTerminal): string {
  return viewport(vt).join('\n')
}

function cell(vt: VirtualTerminal, needle: string): { readonly row: number; readonly x: number } {
  const lines = viewport(vt)
  for (let row = lines.length - 1; row >= 0; row -= 1) {
    const index = lines[row]!.indexOf(needle)
    if (index >= 0) return { row, x: index }
  }
  throw new Error(`${needle} is not painted:\n${lines.join('\n')}`)
}

const press = (vt: VirtualTerminal, at: { row: number; x: number }): void => {
  vt.sendInput(`\x1b[<0;${at.x + 1};${at.row + 1}M`)
}
const release = (vt: VirtualTerminal, at: { row: number; x: number }): void => {
  vt.sendInput(`\x1b[<0;${at.x + 1};${at.row + 1}m`)
}
const click = async (vt: VirtualTerminal, at: { row: number; x: number }): Promise<void> => {
  press(vt, at)
  release(vt, at)
  await vt.waitForRender()
}

function queueItems(count: number, prefix = 'queued message'): Array<{ id: string; text: string; mode: 'followup' }> {
  return Array.from({ length: count }, (_, index) => ({
    id: `occ-${index + 1}`,
    text: `${prefix} ${index + 1}`,
    mode: 'followup' as const,
  }))
}

function queueHeight(app: TuiApp, width: number): number {
  const comp = app as unknown as { queuePane: { render(width: number): string[] } }
  return comp.queuePane.render(width).length
}

function editorHeight(app: TuiApp, width: number): number {
  const comp = app as unknown as { editorSeat: { render(width: number): string[] } }
  return comp.editorSeat.render(width).length
}

function startBasic(cols: number, rows: number, options: {
  readonly fullscreen?: boolean
  readonly onOpenQueue?: (initialItemId?: string) => void
} = {}): {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly opened: Array<string | undefined>
  readonly submitted: string[]
} {
  const vt = new VirtualTerminal(cols, rows)
  const opened: Array<string | undefined> = []
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => { submitted.push(text) },
    onExit: () => {},
    onOpenQueue: (id) => {
      opened.push(id)
      options.onOpenQueue?.(id)
    },
  })
  app.start()
  startedApps.add(app)
  if (options.fullscreen === true) app.setFullscreen(true)
  return { vt, app, opened, submitted }
}

const DRAFT_LINES = [
  'draft L1 planning the A3 fixture',
  'draft L2 still editing while queue is pending',
  'draft L3 check composer border and prompt',
  'draft L4 second line under pressure',
  'draft L5 verify editor stays reachable',
  'draft L6 final draft line',
]
const DRAFT = DRAFT_LINES.join('\n')
const TODOS = [
  { content: 'A3 audit transcript viewport', status: 'in_progress' as const },
  { content: 'A3 audit queue dock header and rows', status: 'pending' as const },
  { content: 'A3 audit composer border and prompt', status: 'pending' as const },
  { content: 'A3 audit footer and widgets', status: 'completed' as const },
]
const GOAL = 'goal ● Finish A3 merged pressure audit'

function a3Transcript(): unknown[] {
  return [
    { kind: 'user', turn: 0, text: 'Please review the merged A3 layout fixture.\nSecond user line with details.' },
    {
      kind: 'assistant',
      turn: 0,
      text: 'I will inspect the transcript viewport, composer, queue, todo, goal, widgets, and working status.\nLine two of the assistant response.\nLine three of the assistant response.',
    },
    {
      kind: 'tool',
      turn: 0,
      name: 'bash',
      args: '{"command":"printf A3","description":"Inspect layout"}',
      result: Array.from({ length: 12 }, (_, index) => `A3 result line ${index + 1}`).join('\n'),
      status: 'ok',
    },
    { kind: 'user', turn: 1, text: 'Also check a second turn and keep the transcript scrollable.' },
    {
      kind: 'assistant',
      turn: 1,
      text: 'Second assistant response line one.\nSecond assistant response line two.\nSecond assistant response line three.',
    },
    { kind: 'thinking', turn: 1, text: 'A3 thinking line one\nA3 thinking line two' },
    {
      kind: 'assistant',
      turn: 1,
      text: 'Final A3 assistant marker for scroll and viewport verification. '
        + 'Additional sentence to wrap at narrow width. '.repeat(3),
    },
  ]
}

function startHeavy(cols: number, rows: number): {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly ledger: ExtensionLedger
  readonly host: SurfaceHost
  readonly opened: Array<string | undefined>
} {
  const vt = new VirtualTerminal(cols, rows)
  const ledger = new ExtensionLedger(() => {})
  const opened: Array<string | undefined> = []
  let app!: TuiApp
  const host = new SurfaceHost(ledger, () => app.requestRender())
  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onOpenQueue: (id) => opened.push(id),
  }, { extensionHost: host } as never)
  app.start()
  startedApps.add(app)
  host.attach({ header: new Text('', 0, 0), dock: new Text('', 0, 0), footer: new Text('', 0, 0) }, {
    surfaceId: host.surfaceId,
    generation: 1,
    width: cols,
    height: rows,
    fullscreen: false,
    focusedSeat: 'editor',
    themeId: 'dark',
    themeRevision: 0,
  })
  app.refreshChrome()
  app.setFullscreen(true)
  return { vt, app, ledger, host, opened }
}

async function configureHeavy(
  h: ReturnType<typeof startHeavy>,
  queueCount: number,
): Promise<void> {
  const { app, ledger, host } = h
  app.setStatus({
    model: 'provider/model-a3',
    cwd: '/ws/a3',
    branch: 'main',
    turns: 3,
    steps: 7,
    permission: 'workspace-write',
    goal: GOAL,
  })
  app.setTodoSummary(TODOS)
  app.toggleTodoPanel()
  ledger.register('input.widget.above', { id: 'a3-above', order: 0 }, {
    view: { kind: 'text', spans: [{ text: 'ABOVE-WIDGET-A3' }] },
    importance: 0,
  }, 'a3')
  ledger.register('input.widget.below', { id: 'a3-below', order: 0 }, {
    view: { kind: 'text', spans: [{ text: 'BELOW-WIDGET-A3' }] },
    importance: 0,
  }, 'a3')
  host.refreshOutlets()
  app.refreshChrome()
  app.setWorking(true)
  app.setSessionTitle('A3 merged pressure fixture')
  app.setTranscript(a3Transcript() as never)
  app.setQueueItems(queueCount === 0 ? [] : queueItems(queueCount, 'queued message'), true)
  app.setDraft(DRAFT)
  app.seatEditorForTest().setCursor(DRAFT.length)
  await h.vt.waitForRender()
}

// ── Section A: quantitative screen-space acceptance (real TuiApp + VT) ─────

test('80x24 AltScreen with 20 accepted items keeps the composer complete, footer visible, transcript usable, and Manage reachable', async () => {
  const h = startBasic(80, 24, { fullscreen: true })
  const { vt, app } = h
  app.setStatus({ model: 'p/m', cwd: '/ws', turns: 1, steps: 2 })
  app.setTranscript(a3Transcript() as never)
  app.setDraft('composer draft line')
  app.setQueueItems(queueItems(20), true)
  await vt.waitForRender()
  const lines = viewport(vt)
  const text = lines.join('\n')
  assert.ok(queueHeight(app, 80) <= 5, 'Queue is bounded to at most 5 physical rows')
  assert.equal(queueHeight(app, 80), 5)
  assert.ok(text.includes('Queue · 20'), text)
  assert.ok(text.includes('+17'), text)
  assert.ok(text.includes('Manage [Alt+I]'), text)
  assert.ok(!text.includes('queued message 4'), 'FIFO preview stops at three rows')
  const scroll = app.fullscreenScrollForTest()
  assert.ok(scroll !== undefined && scroll.viewportHeight >= 4, `transcript viewport >= 4: ${JSON.stringify(scroll)}`)
  assert.ok(app.footerRenderRowsForTest().length > 0, 'Footer paints at least one row')
  assert.ok(text.includes('[p/m]') && text.includes('full'), 'Footer content is visible')
  const promptRow = lines.findIndex(line => line.includes('❯ composer draft line'))
  assert.ok(promptRow > 0, `composer prompt is visible:\n${text}`)
  assert.ok(lines.slice(0, promptRow).some(line => line.includes('─')), 'composer top border is visible')
  assert.ok(lines.slice(promptRow + 1).some(line => line.includes('─')), 'composer bottom border is visible')
  assert.equal(editorHeight(app, 80), 3, 'the complete 3-row composer is painted unclipped')

  // Manage is reachable through the painted pointer target.
  await click(vt, cell(vt, 'Manage [Alt+I]'))
  assert.deepEqual(h.opened, [undefined], 'the Dock Manage click reaches the shared Queue entry')
  // And through the effective app.queue.open key.
  vt.sendInput('\x1bi')
  await vt.waitForRender()
  assert.deepEqual(h.opened, [undefined, undefined])
})

test('80x24 AltScreen heavy chrome keeps Question and Approval fully visible and operable over a 20-item queue', async () => {
  for (const variant of ['question', 'approval'] as const) {
    const baseline = startHeavy(80, 24)
    await configureHeavy(baseline, 0)
    let baselineDecision: Promise<unknown>
    if (variant === 'question') {
      baselineDecision = baseline.app.askQuestions([{
        id: 'a3-q1',
        question: 'A3 combined pressure question — should we continue?',
        options: [{ label: 'Continue' }, { label: 'Abort' }],
      }], undefined, undefined, true)
    } else {
      baselineDecision = baseline.app.showApprovalPrompt({
        toolName: 'bash',
        reason: 'A3 combined pressure approval request for layout',
      }, true)
    }
    await baseline.vt.waitForRender()
    const baselineText = viewText(baseline.vt)
    if (variant === 'question') {
      assert.ok(baselineText.includes('Continue') && baselineText.includes('Abort'), baselineText)
      assert.ok(baselineText.includes('Cancel [Esc]') || baselineText.includes('Skip [→]'), baselineText)
      baseline.vt.sendInput('\r')
      await baseline.vt.waitForRender()
      baseline.vt.sendInput('\r')
      await baseline.vt.waitForRender()
      await baselineDecision
    } else {
      assert.ok(baselineText.includes('Allow once') && baselineText.includes('Reject') && baselineText.includes('Cancel'), baselineText)
      baseline.vt.sendInput('y')
      await baseline.vt.waitForRender()
      await baselineDecision
    }
    baseline.app.dispose()

    const h = startHeavy(80, 24)
    await configureHeavy(h, 20)
    assert.equal(h.app.getDraft(), DRAFT, 'draft preserved before the modal')
    let decision: Promise<unknown>
    if (variant === 'question') {
      decision = h.app.askQuestions([{
        id: 'a3-q1',
        question: 'A3 combined pressure question — should we continue?',
        options: [{ label: 'Continue' }, { label: 'Abort' }],
      }], undefined, undefined, true)
    } else {
      decision = h.app.showApprovalPrompt({
        toolName: 'bash',
        reason: 'A3 combined pressure approval request for layout',
      }, true)
    }
    await h.vt.waitForRender()
    const text = viewText(h.vt)
    assert.equal(h.app.getDraft(), DRAFT, 'draft preserved while the modal is foreground')
    assert.ok(queueHeight(h.app, 80) <= 1, 'Queue is reduced to an inert summary or zero rows')
    assert.ok(!text.includes('queued message'), 'no Queue preview row paints under the modal')
    assert.ok(!text.includes('Manage') && !text.includes('Inspect'), 'no Queue action affordance paints under the modal')
    assert.ok(!text.includes('to steer') && !text.includes('to recall'), 'no ordinary Queue hint paints under the modal')
    if (variant === 'question') {
      assert.ok(text.includes('Continue') && text.includes('Abort'), `Question options remain visible:\n${text}`)
      assert.ok(text.includes('Cancel [Esc]') || text.includes('Skip [→]'), `Question actions remain visible:\n${text}`)
      h.vt.sendInput('\r')
      await h.vt.waitForRender()
      h.vt.sendInput('\r')
      await h.vt.waitForRender()
      const answers = await decision
      assert.ok(JSON.stringify(answers).includes('Continue'), 'the Question is answerable and settles with the selection')
    } else {
      assert.ok(text.includes('Allow once') && text.includes('Reject') && text.includes('Cancel'),
        `all Approval actions remain visible:\n${text}`)
      h.vt.sendInput('y')
      await h.vt.waitForRender()
      assert.equal(await decision, 'allowed-once', 'the Approval decision settles')
    }
    await h.vt.waitForRender()
    const restored = viewText(h.vt)
    assert.ok(restored.includes('Manage [Alt+I]'), `Queue entry is restored after the modal:\n${restored}`)
    assert.ok(restored.includes('queued message 1'), 'live Queue preview is restored after the modal')
    // The restored preview row is a live pointer target (no stale hit).
    await click(h.vt, cell(h.vt, 'queued message 1'))
    assert.deepEqual(h.opened, ['occ-1'], 'the restored Queue row opens its exact occurrence')
    h.app.dispose()
  }
})

test('44x20 AltScreen keeps the composer complete, heavy-chrome decisions reachable, and height-only resizes free of stale hits', async () => {
  // A1 normal editing at the 44-column/20-row floor.
  const normal = startBasic(44, 20, { fullscreen: true })
  normal.app.setStatus({ model: 'p/m', cwd: '/ws', turns: 1, steps: 2 })
  normal.app.setTranscript(a3Transcript() as never)
  normal.app.setDraft('narrow composer draft')
  normal.app.setQueueItems(queueItems(20), true)
  await normal.vt.waitForRender()
  const lines = viewport(normal.vt)
  const text = lines.join('\n')
  for (const line of lines) assert.ok(visibleWidth(line) <= 44, `row fits 44 columns: ${line}`)
  assert.ok(queueHeight(normal.app, 44) <= 5)
  assert.ok(text.includes('Queue · 20') && text.includes('+17') && text.includes('Manage [Alt+I]'), text)
  const promptRow = lines.findIndex(line => line.includes('❯ narrow composer draft'))
  assert.ok(promptRow > 0, `composer prompt visible at 44x20:\n${text}`)
  assert.ok(lines.slice(0, promptRow).some(line => line.includes('─')), 'composer top border visible')
  assert.ok(lines.slice(promptRow + 1).some(line => line.includes('─')), 'composer bottom border visible')
  assert.equal(editorHeight(normal.app, 44), 3, 'the complete composer is unclipped at 44x20')
  assert.ok(normal.app.footerRenderRowsForTest().length > 0, 'Footer remains visible')
  normal.app.dispose()

  // A3 heavy chrome at 44x20: Question and Approval decisions stay reachable.
  for (const variant of ['question', 'approval'] as const) {
    const h = startHeavy(44, 20)
    await configureHeavy(h, 20)
    const promise = variant === 'question'
      ? h.app.askQuestions([{
          id: 'a3-q1',
          question: 'A3 combined pressure question — should we continue?',
          options: [{ label: 'Continue' }, { label: 'Abort' }],
        }], undefined, undefined, true)
      : h.app.showApprovalPrompt({
          toolName: 'bash',
          reason: 'A3 combined pressure approval request for layout',
        }, true)
    await h.vt.waitForRender()
    const modalText = viewText(h.vt)
    assert.equal(h.app.getDraft(), DRAFT, 'draft preserved under heavy 44x20 modal pressure')
    assert.ok(queueHeight(h.app, 44) <= 1)
    if (variant === 'question') {
      assert.ok(modalText.includes('Continue') && modalText.includes('Abort'), modalText)
      assert.ok(modalText.includes('Cancel') || modalText.includes('Skip'), modalText)
      h.vt.sendInput('\r')
      await h.vt.waitForRender()
      h.vt.sendInput('\r')
      await h.vt.waitForRender()
      await promise
    } else {
      assert.ok(modalText.includes('Allow once') && modalText.includes('Reject') && modalText.includes('Cancel'), modalText)
      h.vt.sendInput('y')
      await h.vt.waitForRender()
      assert.equal(await promise, 'allowed-once')
    }
    await h.vt.waitForRender()
    const restored = viewText(h.vt)
    assert.ok(restored.includes('Manage [Alt+I]'), `Queue Manage restored after modal at 44x20:\n${restored}`)
    await click(h.vt, cell(h.vt, 'Manage [Alt+I]'))
    assert.deepEqual(h.opened, [undefined], 'the restored Queue header is a live pointer target')
    h.app.dispose()
  }

  // Height-only shrink & grow: the Queue budget is re-derived and a stale
  // press cannot activate the old cell.
  const resize = startBasic(80, 24, { fullscreen: true })
  resize.app.setStatus({ model: 'p/m', cwd: '/ws', turns: 1, steps: 2 })
  resize.app.setTranscript(a3Transcript() as never)
  resize.app.setDraft('resize draft')
  resize.app.setQueueItems(queueItems(20), true)
  await resize.vt.waitForRender()
  assert.equal(queueHeight(resize.app, 80), 5)
  assert.ok(viewText(resize.vt).includes('to steer all'), 'running hint present at 80x24')
  const firstRow = cell(resize.vt, 'queued message 1')
  press(resize.vt, firstRow)
  await resize.vt.waitForRender()
  resize.vt.resize(80, 10)
  await resize.vt.waitForRender()
  assert.equal(queueHeight(resize.app, 80), 4, 'height-only shrink re-derives the Queue grant (hint yields)')
  assert.ok(!viewText(resize.vt).includes('to steer all'), 'ordinary hint is dropped on the shrunk frame')
  release(resize.vt, firstRow)
  await resize.vt.waitForRender()
  assert.deepEqual(resize.opened, [], 'a press from the 80x24 frame cannot activate after a height-only shrink')
  resize.vt.resize(80, 24)
  await resize.vt.waitForRender()
  assert.equal(queueHeight(resize.app, 80), 5, 'height-only grow restores the bounded preview + hint')
  await click(resize.vt, cell(resize.vt, 'queued message 1'))
  assert.deepEqual(resize.opened, ['occ-1'], 'a fresh gesture after grow activates the live row')
})

test('Regular 80x24 with 20 accepted items bounds the queue near the composer and opens the full Manager from Alt+I and /queue', async () => {
  const vt = new VirtualTerminal(80, 24)
  const items: PendingInputItem[] = queueItems(20).map(row => ({
    id: row.id,
    placement: 'queued',
    content: [{ type: 'text', text: row.text }],
  }))
  const writes: unknown[] = []
  let controller: QueueManagerController | undefined
  const tasks: Promise<void>[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onOpenQueue: (initialItemId) => {
      controller?.open(initialItemId === undefined ? {} : { initialItemId })
    },
  })
  const reader: PendingInputReader = {
    snapshot: () => ({ running: true, items }),
  }
  const writer: SessionWriter = {
    prompt: async () => ({ kind: 'committed', value: undefined }),
    updateQueue: async (_sessionId, id, action) => {
      writes.push({ id, action })
      return { kind: 'committed', value: undefined }
    },
    resumeQueue: async () => ({ kind: 'committed', value: undefined }),
    cancel: async () => ({ kind: 'committed', value: undefined }),
    rename: async () => ({ kind: 'committed', value: { title: 't' } }),
    refreshTitle: async () => ({ kind: 'unsupported', reason: 'none' }),
  }
  const subject = {}
  controller = new QueueManagerController({
    reader,
    writer,
    captureSessionId: () => 'session-a',
    captureSubject: () => subject,
    isSubjectCurrent: () => true,
    captureScope: () => ({ sessionId: 'session-a' } as never),
    isScopeCurrent: () => true,
    isViewing: () => false,
    withWriter: async (_scope, task) => task(),
    beginClientWrite: () => () => {},
    runOwned: (_label, task) => { tasks.push(task()) },
    refreshPendingInput: () => {},
    notify: () => {},
    textOf: content => queueTextOf(content as readonly ContentBlock[]),
  })
  app.attachQueueManager(controller)
  app.start()
  startedApps.add(app)
  app.setStatus({ model: 'p/m', cwd: '/ws', turns: 1, steps: 2 })
  app.setTranscript(a3Transcript() as never)
  app.setDraft('regular composer draft')
  app.setQueueItems(queueItems(20), true)
  await vt.waitForRender()
  const lines = viewport(vt)
  const text = lines.join('\n')
  assert.ok(queueHeight(app, 80) <= 5, 'Regular Queue is bounded to <=5 rows')
  assert.equal(queueHeight(app, 80), 5)
  assert.ok(text.includes('Queue · 20') && text.includes('+17') && text.includes('Manage [Alt+I]'), text)
  assert.ok(text.includes('Final A3 assistant marker'), 'transcript remains in the Regular viewport')
  assert.ok(text.includes('❯ regular composer draft'), 'composer remains directly below the bounded queue')
  assert.ok(app.footerRenderRowsForTest().length > 0)
  const queueIndex = lines.findIndex(line => line.includes('Queue · 20'))
  const promptIndex = lines.findIndex(line => line.includes('❯ regular composer draft'))
  assert.ok(queueIndex > 0 && promptIndex > queueIndex && promptIndex - queueIndex <= 7,
    'the composer sits within the bounded queue band')

  vt.sendInput('\x1bi')
  await vt.waitForRender()
  assert.equal(controller.isOpen(), true, 'Alt+I opens the full Manager')
  assert.ok(viewText(vt).includes('20 queued'), viewText(vt))
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(controller.isOpen(), false)

  // The real /queue command handler opens the SAME attached Manager.
  let spec: TuiCommandSpec | undefined
  registerQueueCommand({
    runner: {
      openQueueManager: () => queueManagerCommandResult(controller.open()),
    },
    registerTuiCommand: value => { spec = value },
  })
  assert.ok(spec !== undefined)
  const invocation = {
    commandId: 'command-1' as never,
    agent: {} as never,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  } as Parameters<TuiCommandSpec['handler']>[0]
  assert.deepEqual(await spec.handler(invocation), { kind: 'success' })
  await vt.waitForRender()
  assert.equal(controller.isOpen(), true, '/queue opens the full Manager')
  assert.ok(viewText(vt).includes('20 queued'), viewText(vt))
  assert.deepEqual(writes, [])
  controller.close()
})

// ── Section B: A2 viewer read-only Queue Inspector on real composition ─────

const PARENT = 'session-parent'
const CHILD = 'child-1'
const CHILD2 = 'child-2'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

interface ViewerHarness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly viewer: ReturnType<typeof createViewerRuntime<SessionPresentationEvent>>
  readonly events: TuiAppEvents
  readonly queueOpened: Array<{ readonly initialItemId?: string } | undefined>
  readonly childPrompts: Array<{
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly delivery: string
    readonly content: readonly Record<string, unknown>[]
  }>
  readonly parentSubmits: string[]
  readonly writerUpdates: Array<{ readonly id: string; readonly kind: string }>
  readonly notices: Array<{ readonly text: string; readonly kind: string }>
  readonly images: DraftImageStore
  readonly drain: () => Promise<void>
}

function mountViewerApp(options: {
  readonly cols?: number
  readonly rows?: number
  readonly fullscreen?: boolean
} = {}): ViewerHarness {
  const cols = options.cols ?? 80
  const rows = options.rows ?? 24
  const vt = new VirtualTerminal(cols, rows)
  const queueOpened: ViewerHarness['queueOpened'] = []
  const childPrompts: Array<ViewerHarness['childPrompts'][number]> = []
  const parentSubmits: string[] = []
  const writerUpdates: Array<{ readonly id: string; readonly kind: string }> = []
  const notices: Array<{ readonly text: string; readonly kind: string }> = []
  const tasks: Promise<unknown>[] = []
  const images = new DraftImageStore()
  const files = new DraftFileStore()
  let realEvents: Record<PropertyKey, unknown> = { onSubmit: () => {}, onExit: () => {} }
  const eventsProxy = new Proxy({} as TuiAppEvents, {
    get: (_target, prop) => Reflect.get(realEvents, prop),
    has: (_target, prop) => Reflect.has(realEvents, prop),
  })
  const app = new TuiApp(vt, eventsProxy, {
    draftImagePreviewSource: { values: () => images.values() },
    draftImagePreviewLiveDraft: read => images.setLiveDraftTextSource(read),
    draftImagePreviewReserve: text => images.pinReferenced(text),
    draftImagePreviewUndo: {
      registerUndoOwner: (owner, retireDraftImage) => images.registerUndoOwner(owner, retireDraftImage),
      releaseUndoForOwner: owner => images.releaseUndoForOwner(owner),
      reconcileUndoOwner: (owner, placeholders) => images.reconcileUndoOwner(owner, placeholders),
    },
    imageTheme: { fallbackColor: text => text },
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => {
    notices.push({ text, kind: kind ?? 'info' })
    originalNotify(text, kind)
  }
  let cleanedUp = false
  const pendingItems: PendingInputItem[] = [
    { id: 'child-occ-1', placement: 'queued', content: [{ type: 'text', text: 'child queued one' }] },
    { id: 'child-occ-2', placement: 'queued', content: [{ type: 'text', text: 'child queued two' }] },
  ]
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async (target) => ({
      childSessionId: target.childSessionId,
      parentSessionId: target.parentSessionId,
      snapshot: {
        durableEvents: [],
        liveInputs: [],
        activity: target.activity,
        cwd: '',
        revision: 1,
      },
      rehydrate: async () => undefined,
      loadOlder: async () => {},
      currentActivity: () => target.activity,
      subscribe: () => ({ dispose() {} }),
      release: () => {},
    }),
    childWriterSubject: () => undefined,
  }
  const surface = {
    app,
    routeSessionEvent: () => {},
    repaint: () => { app.requestRender() },
    schedulePaint: () => { app.requestRender() },
    refreshPendingInput: () => {},
    display: displaySeamStub({ getViewerGeneration: () => app.getViewerGeneration() }),
    restoreMainTranscriptAnchor: () => {},
    enterFocusViewerScope: () => {},
    exitFocusViewerScope: () => {},
    clearLocalMessages: () => {},
    clearNotify: () => {},
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => cleanedUp,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: (_label, task) => {
      const tracked = task().then(() => undefined, () => undefined)
      tasks.push(tracked)
    },
  })
  const viewerDeps = {
    isViewing: () => viewer.isViewing(),
    canInspectQueue: (childSessionId: string) =>
      viewer.viewedQueueAuthority()?.childSessionId === childSessionId,
    read: () => viewer.read(),
    exitView: () => viewer.exitView(),
    followUpSignal: () => viewer.followUpSignal(),
    settleSubmit: (
      request: Parameters<typeof viewer.settleSubmit>[0],
      text: Parameters<typeof viewer.settleSubmit>[1],
      outcome: Parameters<typeof viewer.settleSubmit>[2],
      viewerGeneration: Parameters<typeof viewer.settleSubmit>[3],
    ) => viewer.settleSubmit(request, text, outcome, viewerGeneration),
  }
  const deps = {
    archiveEligibility: () => 'current' as const,
    submission: {
      submit: (text: string) => { parentSubmits.push(text) },
      replayDeferredDraftRestores: () => {},
      beginComposerSubmission: () => 'legacy' as const,
      cancelLocalShellIfRunning: () => {},
      composerHoldActive: () => false,
      steer: () => {},
      abortLocalShell: () => {},
      dequeue: () => {},
      beginClientWrite: () => () => {},
      withWriterSection: async <T>(task: () => Promise<T>): Promise<T> => await task(),
    },
    queueManager: {
      open: (openOptions?: { readonly initialItemId?: string }) => { queueOpened.push(openOptions) },
    },
    viewer: viewerDeps,
    surface: {
      app,
      composer: {
        getDraft: () => app.getDraft(),
        getAllLiveDrafts: () => [],
        setDraft: () => {},
        setEditorText: () => {},
        insertIntoEditor: () => {},
        notify: () => {},
        setSubmitPending: () => {},
        draftWriteAccepted: () => true,
        holdSubmission: () => {},
        settleSubmission: () => {},
      },
      display: { getViewerGeneration: () => app.getViewerGeneration() },
      handleTerminalFocus: () => {},
      noteUserInput: () => {},
      openTasksBrowser: () => {},
    },
    pastedImageIntake: {
      blocksDelivery: () => false,
      accept: () => {},
    },
    status: { cyclePermission: () => {} },
    settings: { busyEnter: () => false, setFullscreen: () => {} },
    client: {},
    drafts: { images, files },
    imageLimits: () => undefined,
    rewind: {},
    subagentDelivery: {
      queueSubjectFor: (childId: string) => {
        const authority = viewer.viewedQueueAuthority()
        return authority !== undefined && authority.childSessionId === childId
          ? authority.subject
          : undefined
      },
      pendingInputReader: {
        snapshot: () => ({ running: true, items: pendingItems }),
      },
      writer: {
        prompt: async () => ({ kind: 'committed' as const, value: undefined }),
        updateQueue: async (_sessionId: string, id: string, action: { readonly kind: string }) => {
          writerUpdates.push({ id, kind: action.kind })
          return { kind: 'committed' as const, value: undefined }
        },
      },
      writerSection: async <T>(task: () => Promise<T>): Promise<T> => await task(),
      subagent: {
        prompt: async (request: {
          readonly parentSessionId: string
          readonly childSessionId: string
          readonly delivery: string
          readonly content: readonly Record<string, unknown>[]
        }) => {
          childPrompts.push({
            parentSessionId: request.parentSessionId,
            childSessionId: request.childSessionId,
            delivery: request.delivery,
            content: request.content,
          })
          return { kind: 'ok' as const, messageId: 'msg-1' }
        },
      },
      hostFile: { canonicalizeMentions: async (_scope: unknown, text: string) => text },
    },
    lifecycle: {
      runOwned: <T>(label: string, task: () => T | Promise<T>, owned?: {
        onResult?: (value: T) => void
        onError?: (error: unknown) => void
        onCancel?: (error: unknown) => void
      }): void => {
        runOwned(label, () => {
          const result = task()
          const tracked = Promise.resolve(result).then(() => undefined, () => undefined)
          tasks.push(tracked)
          return result
        }, { diag, ...owned })
      },
      isCleanedUp: () => cleanedUp,
      requestExit: () => {},
      liveAgent: () => ({ session: { id: PARENT } }),
      generation: () => 1,
      currentSessionId: () => PARENT,
      navigationEpoch: () => 1,
      signal: () => new AbortController().signal,
    },
  } as unknown as ApplicationEventsDeps
  const events = createApplicationEvents(deps).events
  realEvents = events as unknown as Record<PropertyKey, unknown>
  app.start()
  startedApps.add(app)
  if (options.fullscreen === true) app.setFullscreen(true)
  const drain = async (): Promise<void> => {
    for (let index = 0; index < 6; index += 1) {
      while (tasks.length > 0) await tasks.shift()
      await new Promise(resolve => setImmediate(resolve))
      await vt.waitForRender()
    }
  }
  return {
    vt,
    app,
    viewer,
    events,
    queueOpened,
    childPrompts,
    parentSubmits,
    writerUpdates,
    notices,
    images,
    drain,
  }
}

async function enterViewer(
  h: ViewerHarness,
  options: {
    readonly childId?: string
    readonly label?: string
    readonly mode?: 'one-shot' | 'continuable'
    readonly activity?: 'running' | 'inactive'
    readonly depth?: number
  } = {},
): Promise<void> {
  await h.viewer.enterView(
    options.childId ?? CHILD,
    options.label ?? 'child research',
    options.mode ?? 'continuable',
    PARENT,
    options.activity ?? 'running',
    options.depth ?? 1,
  )
  await h.vt.waitForRender()
}

const childQueue = (): Array<{ id: string; text: string; mode: 'followup'; local?: boolean }> => [
  { id: 'child-occ-1', text: 'child queued one', mode: 'followup' },
  { id: 'child-occ-2', text: 'child queued two', mode: 'followup' },
  { id: 'child-local', text: 'child local echo', mode: 'followup', local: true },
]

test('interactive direct-child viewer opens the read-only inspector via Alt+I, Dock Inspect/rows and bare /queue with symmetric close and Esc order', async () => {
  const h = mountViewerApp({ fullscreen: true })
  await enterViewer(h)
  assert.equal(h.viewer.viewedQueueAuthority()?.childSessionId, CHILD)
  h.app.setQueueItems(childQueue(), true)
  await h.vt.waitForRender()
  let text = viewText(h.vt)
  assert.ok(text.includes('Queue · 2'), text)
  assert.ok(text.includes('Inspect [Alt+I]'), `viewer advertises Inspect, not Manage:\n${text}`)
  assert.ok(!text.includes('Manage'), 'a viewer never paints Manage')
  assert.ok(text.includes('child local echo') && text.includes('sending…'))

  // Alt+I opens the read-only Inspector.
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  text = viewText(h.vt)
  assert.ok(text.includes('[read-only]'), text)
  assert.ok(text.includes('2 queued'), text)
  assert.ok(text.includes('1 sending…'), text)
  assert.ok(text.includes('child queued one') && text.includes('child queued two') && text.includes('child local echo'), text)
  assert.ok(text.includes('Esc close'), text)
  assert.ok(!/\b(Edit|Delete|Resume|Recall|Steer)\b/u.test(text), 'the inspector has zero write affordances')
  assert.deepEqual(h.queueOpened, [], 'viewer inspection never falls back to the main Queue manager')
  assert.deepEqual(h.childPrompts, [])
  assert.deepEqual(h.parentSubmits, [])

  // Repeated Alt+I closes the Inspector via the symmetric toggle action.
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'repeated Alt+I closes the Inspector')
  assert.equal(h.viewer.isViewing(), true, 'the viewer remains mounted')

  // Esc closes the Inspector first; a second Esc exits the Viewer.
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'))
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'the first Esc closes the Inspector')
  assert.equal(h.viewer.isViewing(), true, 'the first Esc never exits the Viewer')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(h.viewer.isViewing(), false, 'the second Esc exits the Viewer')

  // Dock Inspect header click opens the same read-only Inspector.
  await enterViewer(h)
  h.app.setQueueItems(childQueue(), true)
  await h.vt.waitForRender()
  await click(h.vt, cell(h.vt, 'Inspect [Alt+I]'))
  text = viewText(h.vt)
  assert.ok(text.includes('[read-only]'), `Dock Inspect opens the Inspector:\n${text}`)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // Clicking a visible Dock row preselects that exact occurrence.
  await click(h.vt, cell(h.vt, 'child queued two'))
  text = viewText(h.vt)
  assert.ok(text.includes('[read-only]'), text)
  const lines = viewport(h.vt)
  assert.ok(lines.some(line => /(?:^|│ )>\s*2\./u.test(line)), `the clicked occurrence is selected:\n${text}`)
  assert.ok(lines.join('\n').includes('child queued two'))
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // Bare prompt-mode `/queue` + Enter consumes the child draft locally and
  // sends zero child or parent prompts.
  h.vt.sendInput('/queue')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '/queue')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  text = viewText(h.vt)
  assert.ok(text.includes('[read-only]'), `bare /queue opens the Inspector:\n${text}`)
  assert.equal(h.app.getDraft(), '', 'the local command consumes the child draft')
  assert.deepEqual(h.childPrompts, [], 'bare /queue never submits to the child')
  assert.deepEqual(h.parentSubmits, [], 'bare /queue never submits to the parent')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // Effective keymap remap moves both label and action; a disabled binding
  // paints no dead key while the bare command stays reachable.
  h.app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.queue.open': 'alt+q' }))
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('Inspect [Alt+Q]'), viewText(h.vt))
  h.vt.sendInput('\x1bq')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'), 'the remapped key opens the Inspector')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.queue.open': false }))
  await h.vt.waitForRender()
  const disabledText = viewText(h.vt)
  assert.ok(disabledText.includes('Inspect'), disabledText)
  assert.ok(!disabledText.includes('Inspect ['), 'a disabled binding paints no dead key hint')
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'the disabled key opens nothing')
  h.vt.sendInput('/queue')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'), 'bare /queue stays reachable when the key is disabled')
})

test('interactive viewer preserves child submit semantics for /queue arguments, shell mode, accelerated and explicit-queue, and refuses under modal or missing authority without losing the draft', async () => {
  const h = mountViewerApp()
  await enterViewer(h)
  h.app.setQueueItems(childQueue(), true)
  await h.vt.waitForRender()

  // `/queue clear` keeps existing child submit semantics.
  h.vt.sendInput('/queue clear')
  h.vt.sendInput('\r')
  await h.drain()
  assert.equal(h.childPrompts.length, 1)
  assert.equal(h.childPrompts[0]!.childSessionId, CHILD)
  assert.ok(JSON.stringify(h.childPrompts[0]!.content).includes('/queue clear'))
  assert.equal(h.app.getDraft(), '')
  assert.ok(!viewText(h.vt).includes('[read-only]'))

  // Shell-mode `!/queue` is never the prompt-mode bare command.
  h.vt.sendInput('!')
  await h.vt.waitForRender()
  h.vt.sendInput('/queue')
  h.vt.sendInput('\r')
  await h.drain()
  assert.equal(h.childPrompts.length, 2)
  assert.ok(JSON.stringify(h.childPrompts[1]!.content).includes('!/queue'),
    JSON.stringify(h.childPrompts[1]))
  assert.ok(!viewText(h.vt).includes('[read-only]'))

  // Accelerated submit with a draft reaches the child boundary unchanged.
  h.vt.sendInput('accelerated child text')
  await h.vt.waitForRender()
  h.vt.sendInput('\x13')
  await h.drain()
  assert.equal(h.childPrompts.length, 3)
  assert.ok(JSON.stringify(h.childPrompts[2]!.content).includes('accelerated child text'))
  assert.ok(!viewText(h.vt).includes('[read-only]'))

  // Empty accelerated submit remains the child-scoped steer-all, never an
  // Inspector and never an empty prompt.
  h.vt.sendInput('\x13')
  await h.drain()
  assert.equal(h.childPrompts.length, 3, 'empty accelerated never becomes a child prompt')
  assert.deepEqual(h.writerUpdates, [
    { id: 'child-occ-1', kind: 'steer' },
    { id: 'child-occ-2', kind: 'steer' },
  ])
  assert.ok(!viewText(h.vt).includes('[read-only]'))

  // explicit-queue keeps its queue delivery intent.
  h.vt.sendInput('queue this child prompt')
  await h.vt.waitForRender()
  h.app.submitDraft('explicit-queue')
  await h.drain()
  assert.equal(h.childPrompts.length, 4)
  assert.equal(h.childPrompts[3]!.delivery, 'queue')
  assert.ok(JSON.stringify(h.childPrompts[3]!.content).includes('queue this child prompt'))
  assert.ok(!viewText(h.vt).includes('[read-only]'))

  // An attachment-bearing draft is never the bare /queue command: it keeps
  // the existing child submission (text + image part) untouched.
  const image = h.images.add({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'shot.png' })
  h.app.setEditorText(`/queue ${image.placeholder}`)
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.drain()
  assert.equal(h.childPrompts.length, 4 + 1, 'an attachment-bearing /queue draft still reaches the child')
  assert.ok(JSON.stringify(h.childPrompts[4]!.content).includes('/queue'))
  assert.ok(JSON.stringify(h.childPrompts[4]!.content).includes('"type":"image"'))
  assert.ok(!viewText(h.vt).includes('[read-only]'))

  // Refusal under an active modal preserves the child draft and sends nothing;
  // once the modal settles the same bare command opens the Inspector.
  h.app.setEditorText('/queue')
  await h.vt.waitForRender()
  const approval = h.app.showApprovalPrompt({ toolName: 'bash', reason: 'hold /queue while deciding' }, true)
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '/queue', 'the modal leaves the child draft intact')
  assert.ok(!viewText(h.vt).includes('[read-only]'))
  assert.equal(h.childPrompts.length, 5)
  assert.equal(h.parentSubmits.length, 0)
  // The programmatic submit path also refuses while the modal owns the stage.
  h.app.submitDraft('enter')
  await h.drain()
  assert.equal(h.app.getDraft(), '/queue', 'the pre-clear admission guard preserves the draft')
  assert.equal(h.childPrompts.length, 5, 'the modal-owned /queue sends zero child prompts')
  assert.equal(h.parentSubmits.length, 0, 'the modal-owned /queue sends zero parent prompts')
  assert.ok(!viewText(h.vt).includes('[read-only]'))
  h.vt.sendInput('y')
  await h.vt.waitForRender()
  assert.equal(await approval, 'allowed-once')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'), 'after the modal settles /queue is admitted')
  assert.equal(h.app.getDraft(), '')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // Missing authority refuses with the existing notice, preserves the draft,
  // leaves the Dock inert, and sends zero child/parent prompts.
  h.viewer.setViewedQueueAgent(undefined)
  h.app.setPendingInputPresentation({
    queued: childQueue().map(item => ({ ...item, id: item.id, rpcId: item.id })),
    tail: [],
    running: true,
  })
  await h.vt.waitForRender()
  assert.equal(h.viewer.viewedQueueAuthority(), undefined)
  let dockText = viewText(h.vt)
  assert.ok(dockText.includes('Queue · 2'), dockText)
  assert.ok(!dockText.includes('Inspect') && !dockText.includes('Manage'), 'missing authority paints an inert Dock')
  h.app.setEditorText('/queue')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.drain()
  assert.equal(h.app.getDraft(), '/queue', 'a refused /queue preserves the child draft')
  assert.equal(h.childPrompts.length, 5, 'a refused /queue never reaches the child')
  assert.equal(h.parentSubmits.length, 0, 'a refused /queue never reaches the parent')
  assert.ok(!viewText(h.vt).includes('[read-only]'))
  assert.ok(h.notices.some(notice => notice.text === 'Queue management is unavailable in a subagent viewer'),
    JSON.stringify(h.notices))
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'Alt+I is refused with missing authority')
  assert.deepEqual(h.queueOpened, [], 'no fallback to the main Queue manager')
})

test('switching or exiting the viewer, or losing its queue authority, retires the inspector; read-only viewers stay refused and inert', async () => {
  const h = mountViewerApp({ fullscreen: true })
  await enterViewer(h)
  h.app.setQueueItems(childQueue(), true)
  await h.vt.waitForRender()
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'))

  // Switching children retires the open Inspector immediately.
  await enterViewer(h, { childId: CHILD2, label: 'child two' })
  assert.equal(h.viewer.isViewing(), true)
  assert.equal(h.viewer.read()?.id, CHILD2)
  assert.equal(h.viewer.viewedQueueAuthority()?.childSessionId, CHILD2)
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'switching children closes the Inspector')
  h.app.setQueueItems([{ id: 'child2-occ', text: 'child two item', mode: 'followup' }], true)
  await h.vt.waitForRender()
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'))

  // Exiting the viewer retires the Inspector.
  assert.equal(h.viewer.exitView(), true)
  await h.vt.waitForRender()
  assert.equal(h.viewer.isViewing(), false)
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'exiting the viewer closes the Inspector')

  // Re-enter, open the Inspector, then lose queue authority: the next
  // pending-presentation commit retires the Inspector immediately.
  await enterViewer(h)
  h.app.setQueueItems(childQueue(), true)
  await h.vt.waitForRender()
  h.vt.sendInput('\x1bi')
  await h.vt.waitForRender()
  assert.ok(viewText(h.vt).includes('[read-only]'))
  h.viewer.setViewedQueueAgent(undefined)
  assert.equal(h.viewer.viewedQueueAuthority(), undefined)
  h.app.setPendingInputPresentation({
    queued: childQueue().map(item => ({ ...item, id: item.id, rpcId: item.id })),
    tail: [],
    running: true,
  })
  await h.vt.waitForRender()
  assert.ok(!viewText(h.vt).includes('[read-only]'), 'losing authority retires the Inspector')
  assert.equal(h.viewer.isViewing(), true, 'authority loss never exits the viewer')
  assert.ok(!viewText(h.vt).includes('Inspect'), 'the now-unauthorized Dock paints no Inspect')
  h.app.dispose()

  // Read-only viewers (one-shot and nested) expose no queue authority and
  // every entry stays inert/refused with zero fallback to the main manager.
  for (const target of [
    { mode: 'one-shot' as const, depth: 1 },
    { mode: 'continuable' as const, depth: 2 },
  ]) {
    const ro = mountViewerApp({ fullscreen: true })
    await enterViewer(ro, target)
    assert.equal(ro.viewer.viewedQueueAuthority(), undefined, 'read-only viewers publish no queue authority')
    ro.app.setQueueItems(childQueue(), true)
    await ro.vt.waitForRender()
    const text = viewText(ro.vt)
    assert.ok(text.includes('Queue · 2'), text)
    assert.ok(!text.includes('Inspect') && !text.includes('Manage'), `read-only Dock is inert:\n${text}`)
    await click(ro.vt, cell(ro.vt, 'child queued one'))
    assert.ok(!viewText(ro.vt).includes('[read-only]'), 'a read-only Dock row click opens nothing')
    ro.vt.sendInput('\x1bi')
    await ro.vt.waitForRender()
    assert.ok(!viewText(ro.vt).includes('[read-only]'), 'Alt+I opens nothing in a read-only viewer')
    ro.vt.sendInput('/queue')
    ro.vt.sendInput('\r')
    await ro.drain()
    assert.equal(ro.childPrompts.length, 0)
    assert.equal(ro.parentSubmits.length, 0)
    assert.deepEqual(ro.queueOpened, [])
    assert.ok(!viewText(ro.vt).includes('[read-only]'))
    ro.app.dispose()
  }
})
