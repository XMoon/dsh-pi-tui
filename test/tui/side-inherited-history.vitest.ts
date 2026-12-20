import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TuiApp } from '../../src/tui-app.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import type { TranscriptInheritedHistoryFacts } from '../../src/app/surface/display-seam.ts'
import { isReservedHostKey } from '../../src/extension/internal/keybinding-registry.ts'
import { TRANSCRIPT_RIGHT_GUTTER } from '../../src/tui/components/transcript-leaves.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function buildFolder(
  inheritedTurns: number,
  ownTurns: number,
  options: {
    readonly inheritedPrefix?: string
    readonly ownPrefix?: string
    readonly liveLastOwn?: boolean
  } = {},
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
  if (inheritedTurns > 0) push('session/end-seed', { inherited: true })
  for (let turn = inheritedTurns + 1; turn <= inheritedTurns + ownTurns; turn += 1) {
    const prefix = options.ownPrefix ?? 'OWN'
    if (options.liveLastOwn === true && turn === inheritedTurns + ownTurns) {
      push('turn/start', { turn })
      push('user/message', {
        id: MessageId(`user-${prefix}-${turn}`),
        role: 'user',
        content: [{ type: 'text', text: `${prefix}_${turn}` }],
        source: { kind: 'user' },
      })
      push('step/start', { turn, step: 0 })
      continue
    }
    pushTurn(turn, prefix)
  }
  const folder = new TranscriptFolder()
  folder.hydrate(events)
  return folder
}

function factsFor(
  folder: TranscriptFolder,
  options: { readonly hasMore?: boolean; readonly parentTitle?: string } = {},
): TranscriptInheritedHistoryFacts | undefined {
  if (!folder.hasInheritedBoundary()) return undefined
  const inheritedMessages = folder.inheritedMessages()
  const inheritedCount = inheritedMessages.size
  const hasUnloadedOlder = options.hasMore === true
  if (inheritedCount === 0 && !hasUnloadedOlder) return undefined
  const firstOwnTurn = folder.firstOwnTurn()
  return {
    inheritedMessages,
    inheritedCount,
    hasUnloadedOlder,
    ...(firstOwnTurn === undefined ? {} : { firstOwnTurn }),
    ...(options.parentTitle === undefined ? {} : { parentTitle: options.parentTitle }),
  }
}

function publish(
  app: TuiApp,
  folder: TranscriptFolder,
  options: {
    readonly maxTurns?: number
    readonly endTurn?: number
    readonly hasMore?: boolean
    readonly parentTitle?: string
  } = {},
): ReturnType<TranscriptFolder['window']> {
  const maxTurns = options.maxTurns ?? 20
  const projection = folder.window({
    maxTurns,
    ...(options.endTurn === undefined ? {} : { endTurn: options.endTurn }),
  })
  app.setTranscript(
    projection.messages,
    folder.turnActivities(),
    {
      mode: options.endTurn === undefined ? 'latest' : 'history',
      ...(options.endTurn === undefined ? {} : { endTurn: options.endTurn }),
      firstTurn: projection.firstTurn,
      lastTurn: projection.lastTurn,
      hasOlder: projection.hasOlder,
      hasNewer: projection.hasNewer,
    },
    [],
    undefined,
    factsFor(folder, options),
  )
  return projection
}

function startApp(width = 100, height = 30): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(width, height)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

function rows(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(row => stripTerminalSequences(row).trimEnd())
}

test('entering a Side folds inherited history on the first frame across presets and widths', async () => {
  const folder = buildFolder(2, 2, { inheritedPrefix: 'INHERITED_HIDDEN', ownPrefix: 'OWN_VISIBLE' })
  const { vt, app } = startApp()
  // Production mountSide repaints before setSideMode: the first Side frame
  // must still fold immediately after setSideMode.
  publish(app, folder, { parentTitle: 'Parent project' })
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent project' })
  await vt.waitForRender()

  let view = rows(vt).join('\n')
  assert.ok(view.includes('▸ Forked from Parent project · 4 inherited messages hidden'), view)
  assert.ok(view.includes('OWN_VISIBLE_3'), 'own history stays visible')
  assert.ok(!view.includes('INHERITED_HIDDEN_1'), 'inherited history is folded on entry')
  const banner = rows(vt).find(row => row.includes('Forked from'))
  assert.ok(banner !== undefined && !banner.includes('──'),
    'the fold banner is a single text line without flanking rules')

  for (const preset of ['compact', 'full', 'focus'] as const) {
    app.setDisplayPreset(preset)
    await vt.waitForRender()
    view = rows(vt).join('\n')
    assert.ok(view.includes('Forked from Parent project'), `${preset}: banner stays visible`)
    assert.ok(!view.includes('INHERITED_HIDDEN_1'), `${preset}: inherited history stays folded`)
  }
  app.setDisplayPreset('full')
  await vt.waitForRender()

  publish(app, folder, { hasMore: true, parentTitle: 'Parent project' })
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('▸ Forked from Parent project · earlier history hidden'), view)

  app.setSideMode(undefined)
  app.setTranscript(
    [{ kind: 'user', turn: 0, text: 'MAIN_ONLY' }],
    new Map(),
    { mode: 'latest', firstTurn: 0, lastTurn: 0, hasOlder: false, hasNewer: false },
  )
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('MAIN_ONLY'))
  assert.ok(!view.includes('Forked from') && !view.includes('OWN_VISIBLE_3'),
    'leaving the Side restores Main with no fold banner or Side leakage')

  disposeStartedApps()
  const longTitle = 'Parent project with a deliberately long descriptive title'
  for (const width of [44, 60, 80, 120]) {
    const narrow = startApp(width, 30)
    narrow.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: longTitle })
    publish(narrow.app, folder, { parentTitle: longTitle })
    await narrow.vt.waitForRender()
    const banner = rows(narrow.vt).find(row => row.includes('Forked from'))
    assert.ok(banner !== undefined, `${width}: banner is painted`)
    assert.ok(visibleWidth(banner) <= width - TRANSCRIPT_RIGHT_GUTTER,
      `${width}: banner respects the transcript right gutter: ${banner}`)
    if (width <= 80) {
      assert.equal(visibleWidth(banner), width - TRANSCRIPT_RIGHT_GUTTER,
        `${width}: the banner uses the exact usable content width, without double-subtracting the gutter`)
    } else {
      assert.ok(banner.includes('Alt+H'), `${width}: the key hint fits in the usable content width`)
    }
    for (const row of rows(narrow.vt)) assert.ok(visibleWidth(row) <= width, `${width}: row overflows: ${row}`)
    disposeStartedApps()
  }

  const hintApp = startApp(68, 30)
  hintApp.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent project' })
  publish(hintApp.app, folder, { parentTitle: 'Parent project' })
  await hintApp.vt.waitForRender()
  const hintBanner = rows(hintApp.vt).find(row => row.includes('Forked from'))
  assert.ok(hintBanner?.includes('Alt+H'),
    `the 68-column usable width must keep the Alt+H hint: ${hintBanner}`)
  assert.equal(visibleWidth(hintBanner!), 68 - TRANSCRIPT_RIGHT_GUTTER)
  disposeStartedApps()

  const plainFolder = buildFolder(0, 1)
  const plain = startApp()
  plain.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  publish(plain.app, plainFolder)
  await plain.vt.waitForRender()
  assert.ok(!rows(plain.vt).join('\n').includes('Forked from'), 'a transcript without inherited facts paints no banner')
})

test('the fold banner follows the live parent title and falls back to main when cleared', async () => {
  const folder = buildFolder(1, 1)
  const { vt, app } = startApp()
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Stale title' })
  publish(app, folder, { parentTitle: 'Fresh title' })
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('▸ Forked from Fresh title · 2 inherited messages hidden'))

  publish(app, folder, {})
  await vt.waitForRender()
  let view = rows(vt).join('\n')
  assert.ok(view.includes('▸ Forked from main · 2 inherited messages hidden'), view)
  assert.ok(!view.includes('Stale title'), 'a cleared parent title must not fall back to the mount-time title')

  publish(app, folder, { parentTitle: 'Later title' })
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('▸ Forked from Later title · 2 inherited messages hidden'), view)
})

test('a long Side hides the fold banner mid-own-history, clamps the hint, and keeps streaming incremental', async () => {
  const longFolder = buildFolder(8, 25)
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  const latest = publish(app, longFolder, { parentTitle: 'Parent' })
  await vt.waitForRender()
  assert.equal(latest.firstTurn, 14)
  assert.equal(longFolder.firstOwnTurn(), 9)
  assert.ok(!rows(vt).join('\n').includes('Forked from'),
    'the latest own-history window must not show a fold banner above turn 14')

  const history = publish(app, longFolder, { endTurn: 23, parentTitle: 'Parent' })
  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  assert.equal(history.firstTurn, 4)
  let historyView = rows(vt).join('\n')
  assert.ok(historyView.includes('▸ Forked from Parent'), 'paging to the fork boundary reveals the banner')
  assert.ok(!historyView.includes('INHERITED_4'), 'inherited rows remain folded')
  assert.ok(historyView.includes('OWN_9'), 'own rows from the boundary stay visible')
  app.scrollToBottom({ disableFollow: true })
  await vt.waitForRender()
  historyView = rows(vt).join('\n')
  assert.ok(historyView.includes('History · turn 9–23'), 'the history hint clamps to firstOwnTurn')
  assert.ok(!historyView.includes('History · turn 4–23'))

  disposeStartedApps()
  const streamFolder = buildFolder(2, 1, { liveLastOwn: true })
  const chunk = (text: string) => ({
    kind: 'chunk' as const,
    sessionId: 'test',
    attemptId: 'attempt-1',
    turn: 3,
    step: 0,
    time: 1_700_000_100_000,
    chunk: { type: 'text-delta' as const, index: 0, text },
  })
  streamFolder.applyLiveInput(chunk('OWN_3 partial'))
  const stream = startApp()
  stream.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  const projection = streamFolder.window({ maxTurns: 20 })
  stream.app.setTranscript(projection.messages, streamFolder.turnActivities(), {
    mode: 'latest',
    firstTurn: projection.firstTurn,
    lastTurn: projection.lastTurn,
    hasOlder: projection.hasOlder,
    hasNewer: projection.hasNewer,
  }, [], undefined, factsFor(streamFolder, { parentTitle: 'Parent' }))
  await stream.vt.waitForRender()
  stream.app.resetTranscriptPresentationDiagnosticsForTest()
  streamFolder.applyLiveInput(chunk(' streamed update'))
  publish(stream.app, streamFolder, { parentTitle: 'Parent' })
  await stream.vt.waitForRender()
  const diagnostics = stream.app.transcriptPresentationDiagnosticsForTest()
  assert.equal(diagnostics.structuralCommits, 0, 'own streaming must not fall back to a structural rebuild')
  assert.ok(diagnostics.contentCommits >= 1)
  const streamView = rows(stream.vt).join('\n')
  assert.ok(streamView.includes('Forked from Parent'))
  assert.ok(!streamView.includes('INHERITED_1'))
})

test('fullscreen clicks and Alt+H share the fold toggle, respect modals, and stay inert when hidden', async () => {
  const folder = buildFolder(2, 2, { inheritedPrefix: 'INHERITED_HIDDEN', ownPrefix: 'OWN_VISIBLE' })
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  publish(app, folder, { parentTitle: 'Parent' })
  await vt.waitForRender()

  let view = rows(vt)
  let bannerRow = view.findIndex(row => row.includes('Forked from'))
  assert.ok(bannerRow >= 0, view.join('\n'))
  vt.sendInput(`\x1b[<0;4;${bannerRow + 1}M`)
  vt.sendInput(`\x1b[<0;4;${bannerRow + 1}m`)
  await vt.waitForRender()
  let text = rows(vt).join('\n')
  assert.ok(text.includes('▾ Forked from Parent · inherited history shown'), text)
  assert.ok(text.includes('INHERITED_HIDDEN_1'), 'clicking the banner expands inherited history')

  view = rows(vt)
  bannerRow = view.findIndex(row => row.includes('Forked from'))
  vt.sendInput(`\x1b[<0;4;${bannerRow + 1}M`)
  vt.sendInput(`\x1b[<0;4;${bannerRow + 1}m`)
  await vt.waitForRender()
  text = rows(vt).join('\n')
  assert.ok(text.includes('▸ Forked from Parent · 4 inherited messages hidden'), text)
  assert.ok(!text.includes('INHERITED_HIDDEN_1'))

  vt.sendInput('\x1bh')
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('inherited history shown'), 'Alt+H expands in fullscreen')
  vt.sendInput('\x1bh')
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('4 inherited messages hidden'), 'Alt+H folds in fullscreen')

  app.setFullscreen(false)
  await vt.waitForRender()
  vt.sendInput('\x1bh')
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('inherited history shown'), 'Alt+H expands in regular mode')
  vt.sendInput('\x1bh')
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('4 inherited messages hidden'))
  assert.equal(isReservedHostKey({ key: 'h', ctrl: false, alt: true, shift: false, super: false }), true,
    'Alt+H is reserved from plugin keybindings')

  const pending = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'yes' }] }])
  pending.catch(() => {})
  await vt.waitForRender()
  vt.sendInput('\x1bh')
  await vt.sendInput('h')
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('4 inherited messages hidden'),
    'a blocking Question keeps the fold state unchanged')
  assert.equal(app.getDraft(), '', 'the blocked Alt+H is consumed and never leaks into the editor')

  disposeStartedApps()
  const hidden = startApp()
  hidden.app.setFullscreen(true)
  hidden.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  const longFolder = buildFolder(8, 25)
  publish(hidden.app, longFolder, { parentTitle: 'Parent' })
  await hidden.vt.waitForRender()
  assert.ok(!rows(hidden.vt).join('\n').includes('Forked from'))
  hidden.vt.sendInput('\x1bh')
  await hidden.vt.waitForRender()
  publish(hidden.app, longFolder, { endTurn: 23, parentTitle: 'Parent' })
  hidden.app.scrollToTop({ disableFollow: true })
  await hidden.vt.waitForRender()
  assert.ok(rows(hidden.vt).join('\n').includes('▸ Forked from Parent'),
    'Alt+H while the banner is hidden must not silently flip the folded state')

  disposeStartedApps()
  const plain = startApp()
  plain.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  plain.app.setTranscript(
    [{ kind: 'user', turn: 0, text: 'MAIN_ONLY' }],
    new Map(),
    { mode: 'latest', firstTurn: 0, lastTurn: 0, hasOlder: false, hasNewer: false },
  )
  plain.vt.sendInput('\x1bh')
  await plain.vt.waitForRender()
  assert.ok(rows(plain.vt).join('\n').includes('MAIN_ONLY'))
})

test('a folded empty Side keeps its beginning local shell card under the banner and Main never sees it', async () => {
  const folder = buildFolder(25, 0)
  const { vt, app } = startApp()
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  const projection = publish(app, folder, { parentTitle: 'Parent' })
  assert.equal(projection.hasOlder, true)
  await vt.waitForRender()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!side-local-cmd', result: 'side-local-output', status: 'ok',
  })
  await vt.waitForRender()
  const view = rows(vt)
  const bannerRow = view.findIndex(row => row.includes('Forked from'))
  const shellRow = view.findIndex(row => row.includes('!side-local-cmd'))
  assert.ok(bannerRow >= 0 && shellRow > bannerRow,
    `the local shell card must stay visible below the fold banner:\n${view.join('\n')}`)

  app.setSideMode(undefined)
  app.setTranscript(
    [{ kind: 'user', turn: 0, text: 'MAIN_ONLY' }],
    new Map(),
    { mode: 'latest', firstTurn: 0, lastTurn: 0, hasOlder: false, hasNewer: false },
  )
  await vt.waitForRender()
  assert.ok(!rows(vt).join('\n').includes('!side-local-cmd'), 'Side local shell cards never leak into Main')
})

test('View Find searches only mounted visible rows and never matches the folded banner', async () => {
  const folder = buildFolder(2, 2, { inheritedPrefix: 'INHERITED_NEEDLE', ownPrefix: 'OWN_NEEDLE' })
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
  publish(app, folder, { parentTitle: 'Parent' })
  await vt.waitForRender()

  assert.equal(app.setRenderedViewSearchQuery('INHERITED_NEEDLE').count, 0,
    'View Find cannot see folded inherited history')
  assert.equal(app.setRenderedViewSearchQuery('Forked from').count, 0,
    'View Find skips the fold banner')
  assert.ok(app.setRenderedViewSearchQuery('OWN_NEEDLE').count >= 1,
    'View Find still searches the visible own history')
  assert.ok(!rows(vt).join('\n').includes('INHERITED_NEEDLE_1'),
    'View Find never expands folded inherited history')
  app.setRenderedViewSearchQuery('')
})

test('a fold press is dropped when resize, modal, overlay, or Side exit intervenes before release', async () => {
  const folder = buildFolder(2, 2, { inheritedPrefix: 'INHERITED_HIDDEN', ownPrefix: 'OWN_VISIBLE' })
  const startFolded = async () => {
    const harness = startApp()
    harness.app.setFullscreen(true)
    harness.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1', parentTitle: 'Parent' })
    publish(harness.app, folder, { parentTitle: 'Parent' })
    await harness.vt.waitForRender()
    const bannerRow = rows(harness.vt).findIndex(row => row.includes('Forked from'))
    assert.ok(bannerRow >= 0, rows(harness.vt).join('\n'))
    return { ...harness, bannerRow }
  }
  const expectFolded = async (vt: VirtualTerminal, label: string): Promise<void> => {
    await vt.waitForRender()
    const view = rows(vt).join('\n')
    assert.ok(view.includes('4 inherited messages hidden'), `${label}: the stale press must not expand\n${view}`)
    assert.ok(!view.includes('INHERITED_HIDDEN_1'), `${label}: inherited rows stay hidden`)
  }

  let harness = await startFolded()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}M`)
  harness.vt.resize(90, 30)
  await harness.vt.waitForRender()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}m`)
  await expectFolded(harness.vt, 'resize')
  disposeStartedApps()

  harness = await startFolded()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}M`)
  harness.app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'yes' }] }]).catch(() => {})
  await harness.vt.waitForRender()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}m`)
  await expectFolded(harness.vt, 'modal')
  disposeStartedApps()

  harness = await startFolded()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}M`)
  harness.app.openSettings([{ id: 'a', label: 'alpha', currentValue: '', values: ['✓'] }], () => {}, () => {})
  await harness.vt.waitForRender()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}m`)
  await expectFolded(harness.vt, 'overlay')
  disposeStartedApps()

  harness = await startFolded()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}M`)
  harness.app.setSideMode(undefined)
  harness.app.setTranscript(
    [{ kind: 'user', turn: 0, text: 'MAIN_ONLY' }],
    new Map(),
    { mode: 'latest', firstTurn: 0, lastTurn: 0, hasOlder: false, hasNewer: false },
  )
  await harness.vt.waitForRender()
  harness.vt.sendInput(`\x1b[<0;4;${harness.bannerRow + 1}m`)
  await harness.vt.waitForRender()
  const mainView = rows(harness.vt).join('\n')
  assert.ok(mainView.includes('MAIN_ONLY'))
  assert.ok(!mainView.includes('Forked from'), 'Side exit before release must not act on Main')
  disposeStartedApps()
})
