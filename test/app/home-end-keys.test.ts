/**
 * Issue #9 tests: the Home/End navigation preset (input vs viewport) and
 * its fullscreen behavior. The preset only remaps the alt screen's
 * top/bottom viewport bindings — the editor's own Home/End/Ctrl+Home/
 * Ctrl+End bindings are untouched (plan §4.3).
 * @module @xmoon76/dsh-pi-tui/home-end-keys.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from '@xmoon76/pi-tui'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** The keybindings manager is a process-global singleton: every test
 * starts from a pristine manager so presets never leak across tests. */
function resetKeybindings(): void {
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS))
}

/** Whether the viewport contains the EXACT rendered line — `includes('line 1')`
 * would also match `line 10`..`line 19`, and the first transcript line
 * carries the bullet prefix (`🐋  line 1`), so the match is a trimmed
 * endsWith. The v0.85.1 full-track scrollbar paints `│`/`┃`/`█` on the
 * last column of every scroll-pane row, so the trailing scrollbar char is
 * stripped before the match. The fullscreen jump-to-latest indicator
 * composites over the viewport's last row, so it too is stripped — the
 * assertion must read the underlying transcript row. */
function viewportHasLine(vt: VirtualTerminal, text: string): boolean {
  return vt.getViewport().some(line => line
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/↓ Latest.*$/, '')
    .replace(/[│┃█]$/, '')
    .trim()
    .endsWith(text))
}

function startFullscreenApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  folder.apply([
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m1'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: lines.join('\n') }] } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  return { vt, app }
}

test('registered older-boundary callback preserves history follow state', async () => {
  const vt = new VirtualTerminal(80, 24)
  const transcript = (lines: number) => [{
    kind: 'assistant' as const,
    turn: 0,
    text: Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join('\n'),
  }]
  let app!: TuiApp
  let loadCount = 0
  const loadOlder = () => {
    loadCount += 1
    app.setTranscript(transcript(120), undefined, { mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0 })
    app.scrollToBottom({ disableFollow: true })
    return true
  }
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onTranscriptMoveOlder: loadOlder })
  app.start()
  startedApps.add(app)
  app.setTranscript(transcript(80))
  app.setFullscreen(true)
  await vt.waitForRender()

  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  vt.sendInput('\x1b[57421u') // PageUp at the top invokes the registered older-boundary callback.
  await vt.waitForRender()
  assert.equal(loadCount, 1)
  const history = app.fullscreenScrollForTest()
  assert.ok(history !== undefined)
  assert.equal(history.isFollowingEnd, false, 'history positioning must suppress follow-end')
  const before = history.scrollTop

  app.setTranscript(transcript(160), undefined, { mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0 })
  await vt.waitForRender()
  const after = app.fullscreenScrollForTest()
  assert.ok(after !== undefined)
  assert.equal(after.scrollTop, before, 'new history content must preserve the current viewport')
  assert.ok(after.scrollTop < after.maxScrollTop, 'new history content must not jump back to its end')
  app.stop()
})

test('history window paging preserves the overlap row across uneven heights', async () => {
  const vt = new VirtualTerminal(80, 24)
  const longMarkdown = ['turn-82', ...Array.from({ length: 80 }, (_, index) => `markdown row ${index + 1}`)].join('\n')
  const allMessages = Array.from({ length: 101 }, (_, turn) => ({
    kind: 'assistant' as const,
    turn,
    text: turn === 82 ? longMarkdown : `turn-${turn}`,
  }))
  const windowAt = (first: number, last: number) => allMessages.slice(first, last + 1)
  let app!: TuiApp
  const moveOlder = (): boolean => {
    const anchor = app.captureTranscriptViewportAnchor()
    app.setTranscript(windowAt(71, 90))
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'top')
  }
  const moveNewer = (): boolean => {
    const anchor = app.captureTranscriptViewportAnchor()
    app.setTranscript(windowAt(81, 100))
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'bottom')
  }
  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptMoveOlder: moveOlder,
    onTranscriptMoveNewer: moveNewer,
  })
  app.start()
  startedApps.add(app)
  try {
    app.setTranscript(windowAt(81, 100))
    app.setFullscreen(true)
    await vt.waitForRender()
    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    assert.ok(viewportHasLine(vt, 'turn-81'), 'the initial top edge must show turn 81')

    assert.equal(moveOlder(), true, 'older paging must restore a captured anchor')
    await vt.waitForRender()
    const older = app.fullscreenScrollForTest()
    assert.ok(older !== undefined)
    assert.ok(older.scrollTop < older.maxScrollTop, 'older paging must not jump to the new window bottom')
    assert.ok(viewportHasLine(vt, 'turn-81'), 'older paging must keep the old top overlap row visible')
    assert.ok(!viewportHasLine(vt, 'turn-90'), 'the long turn 82 must not let bottom anchoring hide the old top')

    app.scrollToBottom({ disableFollow: true })
    await vt.waitForRender()
    assert.ok(viewportHasLine(vt, 'turn-90'), 'the older window bottom must show its bottom overlap row')
    assert.equal(moveNewer(), true, 'newer paging must restore a captured anchor')
    await vt.waitForRender()
    const newer = app.fullscreenScrollForTest()
    assert.ok(newer !== undefined)
    assert.ok(newer.scrollTop > 0, 'newer paging must not jump to the new window top')
    assert.ok(newer.scrollTop < newer.maxScrollTop, 'newer paging must preserve the overlap instead of following the end')
    assert.ok(viewportHasLine(vt, 'turn-90'), 'newer paging must keep the old bottom overlap row visible')
    assert.ok(!viewportHasLine(vt, 'turn-100'), 'newer paging must not skip past the preserved bottom overlap')
  } finally {
    app.dispose()
  }
})

test('folder window summaries do not discard the older-page top anchor', async () => {
  const vt = new VirtualTerminal(100, 50)
  const folder = new TranscriptFolder()
  const events: SessionEvent[] = []
  for (let turn = 0; turn <= 100; turn += 1) {
    events.push({
      type: 'assistant/message',
      surfaceOp: 'append',
      seq: SessionSeq(turn),
      time: 1_700_000_000_000 + turn,
      data: {
        turn,
        step: 0,
      stream: [],
        message: {
          id: MessageId(`summary-anchor-${turn}`),
          role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: [`turn-${turn}`, `detail-${turn}-one`, `detail-${turn}-two`, `detail-${turn}-three`].join('\n') }],
        },
      },
    } as SessionEvent)
  }
  folder.apply(events)
  const controller = new TranscriptWindowController({
    windowTurns: 20,
    stepTurns: 10,
    turns: folder.groupedTurns(),
  })
  let app!: TuiApp
  const renderProjection = (): void => {
    const endTurn = controller.endTurn()
    const projection = folder.window({
      maxTurns: controller.windowTurns,
      ...(endTurn === undefined ? {} : { endTurn }),
    })
    app.setTranscript(projection.messages, undefined, {
      ...controller.state(),
      firstTurn: projection.firstTurn,
      lastTurn: projection.lastTurn,
      hasNewer: projection.hasNewer,
    })
  }
  const moveOlder = (): boolean => {
    const anchor = app.captureTranscriptViewportAnchor()
    if (!controller.moveOlder()) return false
    renderProjection()
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'top')
  }
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onTranscriptMoveOlder: moveOlder })
  app.start()
  startedApps.add(app)
  try {
    renderProjection()
    app.setFullscreen(true)
    await vt.waitForRender()
    assert.equal(folder.window({ maxTurns: 20 }).messages[0]?.kind, 'summary')
    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    const viewportRow = (text: string): number => vt.getViewport().findIndex(line => line.replace(/[│┃█]$/, '').trim().endsWith(text))
    const beforeAnchor = app.captureTranscriptViewportAnchor()
    assert.equal(beforeAnchor?.top?.turn, 81, 'the top anchor must skip the leading presentation-only summary')
    const beforeRow = viewportRow('turn-81')
    assert.ok(beforeRow >= 0, 'the latest window must show turn 81 below its summary')

    assert.equal(moveOlder(), true, 'older paging must restore the summary-skipping anchor')
    await vt.waitForRender()
    assert.equal(folder.window({ maxTurns: 20, endTurn: 90 }).messages[0]?.kind, 'summary')
    const afterRow = viewportRow('turn-81')
    assert.equal(afterRow, beforeRow, 'the overlap row must stay at the same viewport row after the summary-bearing window swap')
  } finally {
    app.dispose()
  }
})

test('older boundary: a short transcript at the top never pages into a bogus history state', async () => {
  const vt = new VirtualTerminal(100, 24)
  const folder = new TranscriptFolder()
  const events: SessionEvent[] = []
  for (let turn = 0; turn <= 1; turn += 1) {
    events.push({
      type: 'assistant/message',
      surfaceOp: 'append',
      seq: SessionSeq(turn),
      time: 1_700_000_000_000 + turn,
      data: {
        turn,
        step: 0,
      stream: [],
        message: {
          id: MessageId(`short-${turn}`),
          role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: [`turn-${turn}`, ...Array.from({ length: 30 }, (_, index) => `detail-${turn}-${index}`)].join('\n') }],
        },
      },
    } as SessionEvent)
  }
  folder.apply(events)
  const controller = new TranscriptWindowController({
    windowTurns: 20,
    stepTurns: 10,
    turns: folder.groupedTurns(),
  })
  let app!: TuiApp
  let moveOlderCalls = 0
  const renderProjection = (): void => {
    const endTurn = controller.endTurn()
    const projection = folder.window({
      maxTurns: controller.windowTurns,
      ...(endTurn === undefined ? {} : { endTurn }),
    })
    app.setTranscript(projection.messages, undefined, {
      ...controller.state(),
      firstTurn: projection.firstTurn,
      lastTurn: projection.lastTurn,
      hasNewer: projection.hasNewer,
    })
  }
  const moveOlder = (): boolean => {
    moveOlderCalls += 1
    const anchor = app.captureTranscriptViewportAnchor()
    if (!controller.moveOlder()) return false
    renderProjection()
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'top')
  }
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onTranscriptMoveOlder: moveOlder })
  app.start()
  startedApps.add(app)
  try {
    renderProjection()
    app.setFullscreen(true)
    await vt.waitForRender()
    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    const before = vt.getViewport().join('\n')
    assert.ok(viewportHasLine(vt, 'turn-0'), 'the short transcript must show its oldest turn at the top')
    // PageUp at the top invokes the registered older-boundary callback.
    vt.sendInput('\x1b[57421u')
    await vt.waitForRender()
    assert.equal(moveOlderCalls, 1, 'the older-boundary callback must fire')
    const after = vt.getViewport().join('\n')
    assert.equal(after, before, 'a no-op older move must leave the transcript unchanged')
    assert.equal(controller.isLatest(), true, 'the window mode must stay latest')
    assert.equal(controller.endTurn(), undefined, 'no bogus history anchor may appear')
    assert.ok(viewportHasLine(vt, 'turn-0'), 'the oldest turn must stay visible — the short session must not look empty')
    const projection = folder.window({ maxTurns: controller.windowTurns })
    assert.deepEqual(projection.messages.filter(message => message.kind === 'assistant').map(message => message.turn), [0, 1],
      'the projection must still contain BOTH turns — nothing was paged away')
  } finally {
    app.dispose()
  }
})

// ── Fullscreen jump-to-latest indicator ─────────────────────────────────

/** The plain text of the current viewport (ANSI + scrollbar stripped). */
function indicatorViewport(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/[│┃█]$/, '').trimEnd())
}

/** SGR primary-button press+release at a 0-based viewport cell. */
function clickIndicator(vt: VirtualTerminal, x: number, y: number): void {
  vt.sendInput(`\x1b[<0;${x + 1};${y + 1}M`)
  vt.sendInput(`\x1b[<0;${x + 1};${y + 1}m`)
}

test('jump-to-latest indicator: hidden at the live tail, shown after scrolling away', async () => {
  resetKeybindings()
  const { vt, app } = startFullscreenApp()
  await vt.waitForRender()
  assert.ok(!indicatorViewport(vt).some(line => line.includes('↓ Latest')), 'no indicator while following the live tail')

  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  assert.ok(indicatorViewport(vt).some(line => line.includes('↓ Latest · Ctrl+End')),
    `the indicator must appear after scrolling up:\n${indicatorViewport(vt).join('\n')}`)
  app.dispose()
})

test('jump-to-latest indicator: a click returns to the live tail (vendor fallback scroll)', async () => {
  resetKeybindings()
  const { vt, app } = startFullscreenApp()
  await vt.waitForRender()
  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, false)

  const rows = indicatorViewport(vt)
  const y = rows.findIndex(line => line.includes('↓ Latest'))
  assert.ok(y >= 0)
  clickIndicator(vt, rows[y]!.indexOf('↓'), y)
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, true, 'the click must resume follow-end')
  app.dispose()
})

test('jump-to-latest indicator: a history window shows it even at its own end', async () => {
  resetKeybindings()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'short history' }], undefined, {
    mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0,
  })
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, true, 'short history content follows its own end')
  assert.ok(indicatorViewport(vt).some(line => line.includes('↓ Latest')),
    `a history window must still offer the way back:\n${indicatorViewport(vt).join('\n')}`)
  app.dispose()
})

test('jump-to-latest indicator: a history click runs the host semantic jump back to latest', async () => {
  resetKeybindings()
  const vt = new VirtualTerminal(80, 24)
  let jumpCalls = 0
  let app!: TuiApp
  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptJumpLatest: () => {
      jumpCalls += 1
      app.setTranscript([{ kind: 'assistant', turn: 0, text: 'latest tail' }], undefined, { mode: 'latest' })
      app.scrollToBottom()
      return true
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'old history window' }], undefined, {
    mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0,
  })
  app.setFullscreen(true)
  await vt.waitForRender()

  const rows = indicatorViewport(vt)
  const y = rows.findIndex(line => line.includes('↓ Latest'))
  assert.ok(y >= 0, `history indicator missing:\n${rows.join('\n')}`)
  clickIndicator(vt, rows[y]!.indexOf('↓'), y)
  await vt.waitForRender()
  assert.equal(jumpCalls, 1, 'the semantic host action must run')
  assert.ok(!indicatorViewport(vt).some(line => line.includes('↓ Latest')), 'the indicator disappears at latest')
  app.dispose()
})
