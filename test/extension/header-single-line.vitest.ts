/**
 * Header single-line contract (external review P2, PR #254): the global
 * header is ALWAYS exactly one physical line, on every surface and display
 * preset. The app mark, plan badge and extension header badges keep their
 * semantics; the SESSION TITLE is the flexible element and is ANSI/CJK/emoji-
 * safe truncated (or dropped) so the composed row never wraps.
 * @module @xmoon76/dsh-pi-tui/header-single-line.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { stripTerminalSequences, Text, visibleWidth } from '@xmoon76/pi-tui'
import { apply as applyBuiltins } from '../../src/builtins.ts'
import { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { SurfaceHost } from '../../src/extension/internal/surface-host.ts'
import type { HeaderBadge } from '../../src/extension/public-types.ts'
import { apply as applyExtensionHost } from '../../src/extensions.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { enterChildDisplaySubject } from '../support/display-subject.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(columns = 100, rows = 24, host?: SurfaceHost): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(columns, rows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} },
    host === undefined ? {} : { extensionHost: host })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

function plain(row: string): string {
  return stripTerminalSequences(row).trimEnd()
}

/** The CONTENT width of a rendered row (Text.render pads to the terminal
 *  width, so `visibleWidth(row)` alone cannot detect a stale bake). */
function contentWidth(row: string): number {
  return visibleWidth(plain(row))
}

/** Both editor borders survive: anchor on the prompt row, because a busy
 *  top border also carries the embedded working status at 20 columns. */
function editorFrameVisible(lines: readonly string[]): boolean {
  const rows = lines.map(plain)
  const promptRow = rows.findIndex(line => line.includes('❯'))
  if (promptRow <= 0) return false
  const topLine = rows[promptRow - 1] ?? ''
  return (topLine.includes('── ') || topLine.includes('─'.repeat(10)))
    && rows.slice(promptRow + 1).some(line => line.includes('─'.repeat(10)))
}

/** A real extension host with one header badge contribution, wired into the app. */
function startAppWithHeaderBadge(columns = 40): {
  vt: VirtualTerminal
  app: TuiApp
  host: SurfaceHost
  ledger: ExtensionLedger
} {
  const ledger = new ExtensionLedger(() => {})
  let app!: TuiApp
  const host = new SurfaceHost(ledger, () => app.requestRender())
  const started = startApp(columns, 24, host)
  app = started.app
  host.attach({ header: new Text('', 0, 0), dock: new Text('', 0, 0), footer: new Text('', 0, 0) }, {
    surfaceId: host.surfaceId,
    generation: 1,
    width: columns,
    height: 24,
    fullscreen: false,
    focusedSeat: 'editor',
    themeId: 'dark',
    themeRevision: 0,
  })
  ledger.register('chrome.header.badge', { id: 'badge' }, { text: 'B' }, 'p1')
  host.refreshOutlets()
  return { vt: started.vt, app, host, ledger }
}

type HeaderBadgeSpec = {
  readonly id: string
  readonly order: number
  readonly text: string
  readonly tone?: 'info' | 'warning' | 'error' | 'success'
}

function attachHostApp(columns: number, ledger: ExtensionLedger): {
  vt: VirtualTerminal
  app: TuiApp
  host: SurfaceHost
} {
  let app!: TuiApp
  const host = new SurfaceHost(ledger, () => app.requestRender())
  const started = startApp(columns, 24, host)
  app = started.app
  host.attach({ header: new Text('', 0, 0), dock: new Text('', 0, 0), footer: new Text('', 0, 0) }, {
    surfaceId: host.surfaceId,
    generation: 1,
    width: columns,
    height: 24,
    fullscreen: false,
    focusedSeat: 'editor',
    themeId: 'dark',
    themeRevision: 0,
  })
  return { vt: started.vt, app, host }
}

function startAppWithHeaderBadges(columns: number, badges: readonly HeaderBadgeSpec[]): {
  vt: VirtualTerminal
  app: TuiApp
  host: SurfaceHost
  ledger: ExtensionLedger
} {
  const ledger = new ExtensionLedger(() => {})
  const { vt, app, host } = attachHostApp(columns, ledger)
  for (const badge of badges) {
    ledger.register<HeaderBadge>('chrome.header.badge', { id: badge.id, order: badge.order }, {
      text: badge.text,
      ...badge.tone === undefined ? {} : { tone: badge.tone },
    }, 'p1')
  }
  host.refreshOutlets()
  return { vt, app, host, ledger }
}

function assertSingleHeaderRow(app: TuiApp, columns: number): string {
  const rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `${columns} cols: the header must be one physical row:\n${rows.join('\n')}`)
  assert.ok(visibleWidth(rows[0]!) <= columns,
    `${columns} cols: the header must fit (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
  return plain(rows[0]!)
}

test('the header stays one physical line at narrow and wide columns for a 200-char title', async () => {
  for (const columns of [20, 120]) {
    const { vt, app } = startApp(columns, 24)
    app.setSessionTitle('L'.repeat(200))
    app.setPlanMode(true)
    await vt.waitForRender()
    const rows = app.headerRenderRowsForTest()
    assert.equal(rows.length, 1, `columns ${columns}: the header must be exactly one row:\n${rows.join('\n')}`)
    assert.ok(visibleWidth(rows[0]!) <= columns,
      `columns ${columns}: the header must fit (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
    // The app mark survives; the title is the element that yields.
    assert.ok(plain(rows[0]!).includes('dsh-pi-tui'), `columns ${columns}: the app mark must survive:\n${rows[0]}`)
    app.dispose()
  }
})

test('the header budget accounts for plan + extension badges, not only the title', async () => {
  const { vt, app, host } = startAppWithHeaderBadge()
  app.setSessionTitle('L'.repeat(200))
  app.setPlanMode(true)
  app.refreshChrome()
  host.refreshOutlets()
  await vt.waitForRender()
  let rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `a long title + plan + extension badge must stay one row:\n${rows.join('\n')}`)
  assert.ok(visibleWidth(rows[0]!) <= 40, `the row must fit 40 (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
  assert.ok(plain(rows[0]!).includes('[plan]'), `the plan badge must survive:\n${rows[0]}`)
  // A long title must not starve an extension badge that fits alongside the
  // recognizable-title target: the title takes the truncated remainder while
  // `[B]` survives.
  assert.ok(plain(rows[0]!).includes('[B]'),
    `the extension badge must survive a long title + plan:\n${rows[0]}`)
  // A short title leaves room for both the title and the badge run.
  app.setSessionTitle('short')
  app.refreshChrome()
  host.refreshOutlets()
  await vt.waitForRender()
  rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `a short title stays one row:\n${rows.join('\n')}`)
  assert.ok(plain(rows[0]!).includes('short'), `the short title must render:\n${rows[0]}`)
  assert.ok(plain(rows[0]!).includes('[B]'), `the extension badge must render when room allows:\n${rows[0]}`)
  app.dispose()
})

test('a state badge is shown whole or dropped, never half-cut, on a narrow header', async () => {
  // 20 columns: the app mark (14 cells with the emoji) + ' [plan]' (7) does not
  // fit -> the plan badge is DROPPED whole, never rendered as `[pla…`.
  const narrow = startApp(20, 24)
  narrow.app.setPlanMode(true)
  narrow.app.setSessionTitle('x')
  await narrow.vt.waitForRender()
  let rows = narrow.app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `20 cols: one row\n${rows.join('\n')}`)
  assert.ok(visibleWidth(rows[0]!) <= 20, `20 cols: fits\n${rows[0]}`)
  assert.ok(!plain(rows[0]!).includes('[pla'), `20 cols: the plan badge must be whole or absent:\n${rows[0]}`)
  narrow.app.dispose()

  // 21 columns: the app mark + ' [plan]' fits exactly and is shown whole.
  const exact = startApp(21, 24)
  exact.app.setPlanMode(true)
  exact.app.setSessionTitle('x')
  await exact.vt.waitForRender()
  rows = exact.app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `21 cols: one row\n${rows.join('\n')}`)
  assert.ok(plain(rows[0]!).includes('[plan]'), `21 cols: the plan badge fits whole:\n${rows[0]}`)
  exact.app.dispose()
})

test('at the exact fixed-chrome width the extension run never clips a whole state badge', async () => {
  // app mark (14) + ' [plan]' (7) = 21 = the terminal width: the extension run
  // has ZERO room, so it must not be appended at all. Otherwise its min-1
  // budget yields `…` and the final width bound cuts the plan badge's closing
  // bracket (`🐋  dsh-pi-tui [plan…`).
  const { vt, app, host } = startAppWithHeaderBadge(21)
  app.setSessionTitle('L'.repeat(200))
  app.setPlanMode(true)
  app.refreshChrome()
  host.refreshOutlets()
  await vt.waitForRender()
  const rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `one row at exactly 21 columns:\n${rows.join('\n')}`)
  assert.ok(visibleWidth(rows[0]!) <= 21, `fits 21 (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
  assert.ok(plain(rows[0]!).includes('[plan]'),
    `the plan badge must stay WHOLE at the exact fixed-chrome width:\n${plain(rows[0]!)}`)
  assert.ok(!plain(rows[0]!).includes('[plan…'),
    `the plan badge must never be half-cut:\n${plain(rows[0]!)}`)
  app.dispose()
})

test('a CJK / emoji / ANSI title is truncated cell-safely to one row', async () => {
  const titles = [
    '研究子会话标题'.repeat(20),
    '🐋'.repeat(60),
    '\u001b[31mred title\u001b[0m'.repeat(20),
    'e\u0301 combining title '.repeat(20),
  ]
  for (const title of titles) {
    const columns = 40
    const { vt, app } = startApp(columns, 24)
    app.setSessionTitle(title)
    await vt.waitForRender()
    const rows = app.headerRenderRowsForTest()
    assert.equal(rows.length, 1, `columns ${columns}: one row expected for ${JSON.stringify(title.slice(0, 12))}:\n${rows.join('\n')}`)
    assert.ok(visibleWidth(rows[0]!) <= columns,
      `columns ${columns}: fits (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
    app.dispose()
  }
})

test('20x10 fullscreen with a 200-char title keeps the editor on main AND in the child viewer', async () => {
  // MAIN.
  const main = startApp(20, 10)
  main.app.setSessionTitle('L'.repeat(200))
  main.app.setStatus({ model: 'p/m', cwd: '/w', turns: 1, steps: 1 })
  main.app.setFullscreen(true)
  await main.vt.waitForRender()
  let lines = main.vt.getViewport()
  assert.ok(editorFrameVisible(lines),
    `the MAIN editor frame must survive a 200-char title:\n${lines.map(plain).join('\n')}`)
  assert.ok(lines.map(plain)[0]!.startsWith('🐋'), 'the header owns row 0')
  main.app.setFullscreen(false)
  main.app.dispose()

  // CHILD viewer: the bar must sit directly under the one-line header and the
  // editor frame must survive.
  const child = startApp(20, 10)
  child.app.setSessionTitle('L'.repeat(200))
  child.app.setStatus({ model: 'p/m', cwd: '/w', turns: 1, steps: 1 })
  enterChildDisplaySubject(child.app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '/child', turns: 1, steps: 1,
  })
  child.app.setFullscreen(true)
  await child.vt.waitForRender()
  lines = child.vt.getViewport()
  const view = lines.map(plain)
  assert.equal(view.findIndex(line => line.includes('‹')), 1,
    `the subject bar must be the row under the one-line header:\n${view.join('\n')}`)
  assert.ok(editorFrameVisible(lines),
    `the CHILD editor frame must survive:\n${view.join('\n')}`)
  child.app.setFullscreen(false)
  child.app.dispose()
})

test('regular, fullscreen and every display preset share the one-line header rule', async () => {
  for (const preset of ['full', 'compact', 'focus'] as const) {
    const vt = new VirtualTerminal(40, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset } })
    app.start()
    startedApps.add(app)
    app.setSessionTitle('L'.repeat(200))
    await vt.waitForRender()
    assert.equal(app.headerRenderRowsForTest().length, 1, `${preset}: regular one row`)
    app.setFullscreen(true)
    await vt.waitForRender()
    assert.equal(app.headerRenderRowsForTest().length, 1, `${preset}: fullscreen one row`)
    app.setFullscreen(false)
    app.dispose()
  }
})

test('a host-less resize re-bakes the header at the new width (shrink and widen)', async () => {
  // No extension host: the width-change geometry pass must refresh the header
  // itself (the host-backed refreshChrome path never runs here). A stale
  // width-baked header would WRAP when the terminal shrinks and keep the old
  // ellipsis when it grows.
  const { vt, app } = startApp(80, 24)
  app.setSessionTitle('L'.repeat(200))
  await vt.waitForRender()
  let rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `80 cols: one row\n${rows.join('\n')}`)
  assert.equal(visibleWidth(rows[0]!), 80, '80 cols: the title fills the row')

  vt.resize(20, 24)
  await vt.waitForRender()
  rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `shrunk to 20 cols: still ONE row (a stale bake would wrap):\n${rows.join('\n')}`)
  assert.ok(visibleWidth(rows[0]!) <= 20, `shrunk to 20 cols: fits (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)

  vt.resize(120, 24)
  await vt.waitForRender()
  rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `widened to 120 cols: one row\n${rows.join('\n')}`)
  // CONTENT width (Text.render pads to the terminal width, so visibleWidth
  // alone would report 120 even for a stale 80-col truncation).
  assert.ok(contentWidth(rows[0]!) > 80,
    `widened to 120 cols: the header must re-bake (stale 80-col truncation detected, got ${contentWidth(rows[0]!)}):\n${plain(rows[0]!)}`)
  app.dispose()
})

test('a multiline / control-laden session title stays one physical row', async () => {
  const titles = ['first\nsecond', 'a\r\nb\tc', 'x\u0007y\u001b[31mz\u001b[0m']
  for (const title of titles) {
    const columns = 120
    const { vt, app } = startApp(columns, 24)
    app.setSessionTitle(title)
    await vt.waitForRender()
    const rows = app.headerRenderRowsForTest()
    assert.equal(rows.length, 1,
      `columns ${columns}: one row for ${JSON.stringify(title)}:\n${rows.join('\n')}`)
    assert.ok(visibleWidth(rows[0]!) <= columns,
      `columns ${columns}: fits (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
    assert.ok(!plain(rows[0]!).includes('\n') && !plain(rows[0]!).includes('\r'),
      `columns ${columns}: no raw line break may survive:\n${JSON.stringify(rows[0])}`)
    app.dispose()
  }
})

test('a host-less shrink to 20x10 with a long/multiline title keeps the editor and the bar', async () => {
  // MAIN: shrink 80x10 -> 20x10 in fullscreen with a long title.
  const main = startApp(80, 10)
  main.app.setSessionTitle('L'.repeat(200))
  main.app.setStatus({ model: 'p/m', cwd: '/w', turns: 1, steps: 1 })
  main.app.setFullscreen(true)
  await main.vt.waitForRender()
  main.vt.resize(20, 10)
  await main.vt.waitForRender()
  let lines = main.vt.getViewport()
  assert.equal(main.app.headerRenderRowsForTest().length, 1, 'MAIN: header one row after shrink')
  assert.ok(editorFrameVisible(lines),
    `MAIN: the editor frame must survive the shrink:\n${lines.map(plain).join('\n')}`)
  main.app.setFullscreen(false)
  main.app.dispose()

  // CHILD viewer: same, with a multiline title and the bar under the header.
  const child = startApp(80, 10)
  child.app.setSessionTitle('first\nsecond\n' + 'L'.repeat(200))
  child.app.setStatus({ model: 'p/m', cwd: '/w', turns: 1, steps: 1 })
  enterChildDisplaySubject(child.app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '/child', turns: 1, steps: 1,
  })
  child.app.setFullscreen(true)
  await child.vt.waitForRender()
  child.vt.resize(20, 10)
  await child.vt.waitForRender()
  lines = child.vt.getViewport()
  const view = lines.map(plain)
  assert.equal(child.app.headerRenderRowsForTest().length, 1, 'CHILD: header one row after shrink')
  assert.equal(view.findIndex(line => line.includes('‹')), 1,
    `CHILD: the subject bar must be the row under the header:\n${view.join('\n')}`)
  assert.ok(editorFrameVisible(lines),
    `CHILD: the editor frame must survive:\n${view.join('\n')}`)
  child.app.setFullscreen(false)
  child.app.dispose()
})

test('the 44-column header keeps a recognizable title and yields default/info badges tail-to-head', async () => {
  const badges: readonly HeaderBadgeSpec[] = [
    { id: 'alpha', order: 0, text: 'alpha', tone: 'info' },
    { id: 'beta', order: 1, text: 'beta-long', tone: 'info' },
    { id: 'gamma', order: 2, text: 'gamma' },
  ]
  const titles = [
    { title: 'Investigate header truncation', expectedTitle: '· Investigat' },
    { title: '研究子会话标题', expectedTitle: '· 研究子会话' },
    { title: 'short', expectedTitle: '· short' },
  ] as const
  for (const { title, expectedTitle } of titles) {
    const { vt, app } = startAppWithHeaderBadges(44, badges)
    app.setPlanMode(true)
    app.setSessionTitle(title)
    app.refreshChrome()
    await vt.waitForRender()
    let row = assertSingleHeaderRow(app, 44)
    assert.ok(row.includes('dsh-pi-tui'), `app mark must survive:\n${row}`)
    assert.ok(row.includes('[plan]'), `plan badge must survive whole at 44 cols:\n${row}`)
    assert.ok(row.includes('[alpha]'), `head yieldable badge must survive whole:\n${row}`)
    assert.ok(!row.includes('beta-long') && !row.includes('gamma'),
      `tail yieldable badges must yield atomically:\n${row}`)
    assert.ok(!/\[[^\]]*…/.test(row), `no badge may be half-cut:\n${row}`)
    assert.ok(row.includes(expectedTitle), `recognizable title missing for ${JSON.stringify(title)}:\n${row}`)
    for (const columns of [80, 120]) {
      vt.resize(columns, 24)
      await vt.waitForRender()
      row = assertSingleHeaderRow(app, columns)
      assert.ok(row.includes('[alpha] [beta-long] [gamma]'),
        `${columns} cols must restore all badges in original registration order:\n${row}`)
      assert.ok(row.includes(expectedTitle), `${columns} cols must keep the title:\n${row}`)
    }
    app.dispose()
  }
})

test('protected warning/error/success badges never yield to the title', async () => {
  for (const tone of ['warning', 'error', 'success'] as const) {
    const { vt, app } = startAppWithHeaderBadges(44, [{ id: 'keep', order: 0, text: 'keep', tone }])
    app.setPlanMode(true)
    app.setSessionTitle('Investigate header truncation')
    app.refreshChrome()
    await vt.waitForRender()
    const row = assertSingleHeaderRow(app, 44)
    assert.ok(row.includes('[keep]'), `${tone} badge must never yield for the title:\n${row}`)
    assert.ok(row.includes('· Investigat'), `${tone} case must keep a recognizable title:\n${row}`)
    app.dispose()
  }
})

test('a protected badge run wider than the budget is truncated ANSI-safely without cutting graphemes', async () => {
  const { vt, app, host } = startAppWithHeaderBadges(40, [
    { id: 'err-one', order: 0, text: 'err-one', tone: 'error' },
    { id: 'cjk-warn', order: 1, text: '中文标题', tone: 'warning' },
  ])
  app.setPlanMode(true)
  app.setSessionTitle('Investigate header truncation')
  app.refreshChrome()
  await vt.waitForRender()
  const rows = app.headerRenderRowsForTest()
  assert.equal(rows.length, 1, `a truncated protected run must stay one row:\n${rows.join('\n')}`)
  assert.ok(visibleWidth(rows[0]!) <= 40,
    `40 cols: the header must fit (got ${visibleWidth(rows[0]!)}):\n${rows[0]}`)
  assert.ok(visibleWidth(host.headerBadgeText()) <= 19,
    `the protected run must stay inside its 19-cell extension room:\n${host.headerBadgeText()}`)
  const row = plain(rows[0]!)
  assert.ok(row.includes('[plan]'), `plan badge must survive whole:\n${row}`)
  assert.ok(row.includes('err-one'), `a protected badge must not be dropped whole:\n${row}`)
  assert.ok(row.includes('中文'), `CJK protected text must be truncated at grapheme boundaries:\n${row}`)
  assert.ok(row.includes('…'), `a truncated protected run must show the ellipsis:\n${row}`)
  assert.ok(!row.includes('\uFFFD'), `a truncated protected run must not split a grapheme:\n${row}`)
  const withoutSgr = rows[0]!.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(!withoutSgr.includes('\x1b'), `truncation must not leave a broken escape sequence:\n${JSON.stringify(withoutSgr)}`)
  assert.ok(!row.includes('·'), `the title must be dropped whole when its budget is zero:\n${row}`)
  assert.ok(!row.includes(' · …') && !row.includes(' ·…') && !row.includes(' …'),
    `the header must not render a meaningless ellipsis fragment:\n${row}`)
  app.dispose()
})

test('yieldable badges around a protected badge yield tail-to-head and restore in registration order', async () => {
  const { vt, app } = startAppWithHeaderBadges(44, [
    { id: 'alpha', order: 0, text: 'alpha', tone: 'info' },
    { id: 'warn', order: 1, text: 'warn', tone: 'warning' },
    { id: 'beta', order: 2, text: 'beta', tone: 'info' },
  ])
  app.setPlanMode(true)
  app.setSessionTitle('Investigate header truncation')
  app.refreshChrome()
  await vt.waitForRender()
  let row = assertSingleHeaderRow(app, 44)
  assert.ok(row.includes('[warn]'), `protected badge must survive at 44 cols:\n${row}`)
  assert.ok(!row.includes('[alpha]') && !row.includes('[beta]'),
    `yieldable badges around the protected badge must yield:\n${row}`)
  assert.ok(!/\[[^\]]*…/.test(row), `no badge may be half-cut:\n${row}`)
  assert.ok(row.includes('· Investigat'), `title must stay recognizable:\n${row}`)
  vt.resize(120, 24)
  await vt.waitForRender()
  row = assertSingleHeaderRow(app, 120)
  assert.ok(row.includes('[alpha] [warn] [beta]'),
    `120 cols must restore original registration order:\n${row}`)
  app.dispose()
})

test('a title below its meaningful floor is dropped whole while exact-fit short titles render', async () => {
  const droppedCases = [
    { columns: 25, title: 'Investigate header truncation' },
    { columns: 26, title: '研究子会话标题' },
    { columns: 25, title: '\u0301' + 'a'.repeat(50) },
  ] as const
  for (const { columns, title } of droppedCases) {
    const { vt, app } = startApp(columns, 24)
    app.setPlanMode(true)
    app.setSessionTitle(title)
    await vt.waitForRender()
    const row = assertSingleHeaderRow(app, columns)
    assert.ok(row.includes('[plan]'), `${columns} cols must keep the plan badge:\n${row}`)
    assert.ok(!row.includes('·') && !row.includes('…'),
      `${columns} cols must drop the title and separator whole for ${JSON.stringify(title)}:\n${row}`)
    assert.ok(!row.includes(' · …') && !row.includes(' ·…') && !row.includes(' …'),
      `${columns} cols must not render a meaningless ellipsis fragment:\n${row}`)
    app.dispose()
  }
  const exactFitCases = [
    { columns: 25, title: 'x', expected: '· x' },
    { columns: 26, title: '研', expected: '· 研' },
  ] as const
  for (const { columns, title, expected } of exactFitCases) {
    const { vt, app } = startApp(columns, 24)
    app.setPlanMode(true)
    app.setSessionTitle(title)
    await vt.waitForRender()
    const row = assertSingleHeaderRow(app, columns)
    assert.ok(row.includes(expected), `${columns} cols must render the exact-fit title ${JSON.stringify(title)}:\n${row}`)
    assert.ok(!row.includes('…'), `${columns} cols must not truncate an exact-fit title:\n${row}`)
    app.dispose()
  }
})

test('a small default/info badge is kept when protected badges already leave less than the title floor', async () => {
  for (const tone of [undefined, 'info'] as const) {
    const smallBadge: HeaderBadgeSpec = tone === undefined
      ? { id: 'small', order: 2, text: 'B' }
      : { id: 'small', order: 2, text: 'B', tone }
    const { vt, app } = startAppWithHeaderBadges(46, [
      { id: 'err-one', order: 0, text: 'err-one', tone: 'error' },
      { id: 'warn-two', order: 1, text: 'warn-two', tone: 'warning' },
      smallBadge,
    ])
    app.setPlanMode(true)
    app.setSessionTitle('Investigate header truncation')
    app.refreshChrome()
    await vt.waitForRender()
    const row = assertSingleHeaderRow(app, 46)
    assert.ok(row.includes('[err-one] [warn-two] [B]'),
      `small ${tone ?? 'default'} badge must not be sacrificed for a title that cannot survive:\n${row}`)
    assert.ok(!row.includes('·'), `the title must be dropped when its budget is zero:\n${row}`)
    app.dispose()
  }
})

test('regular and fullscreen resize shrink/grow keeps one row and restores all badges in order', async () => {
  const badges: readonly HeaderBadgeSpec[] = [
    { id: 'alpha', order: 0, text: 'alpha', tone: 'info' },
    { id: 'beta', order: 1, text: 'beta-long', tone: 'info' },
    { id: 'gamma', order: 2, text: 'gamma' },
  ]
  for (const mode of ['regular', 'fullscreen'] as const) {
    const { vt, app } = startAppWithHeaderBadges(120, badges)
    app.setPlanMode(true)
    app.setSessionTitle('Investigate header truncation')
    if (mode === 'fullscreen') app.setFullscreen(true)
    app.refreshChrome()
    await vt.waitForRender()
    let row = assertSingleHeaderRow(app, 120)
    assert.ok(row.includes('[alpha] [beta-long] [gamma]'),
      `${mode}: all badges must render in registration order at 120 cols:\n${row}`)
    assert.ok(row.includes('· Investigate header truncation'),
      `${mode}: the whole title must render at 120 cols:\n${row}`)

    vt.resize(44, 24)
    await vt.waitForRender()
    row = assertSingleHeaderRow(app, 44)
    assert.ok(row.includes('[alpha]') && !row.includes('beta-long') && !row.includes('[gamma]'),
      `${mode}: 44 cols must yield tail badges and keep [alpha]:\n${row}`)
    assert.ok(!/\[[^\]]*…/.test(row), `${mode}: no badge may be half-cut at 44 cols:\n${row}`)
    assert.ok(row.includes('· Investigat'), `${mode}: recognizable title at 44 cols:\n${row}`)
    vt.resize(120, 24)
    await vt.waitForRender()
    row = assertSingleHeaderRow(app, 120)
    assert.ok(row.includes('[alpha] [beta-long] [gamma]'),
      `${mode}: 44 -> 120 cols must restore all badges in order:\n${row}`)

    vt.resize(44, 24)
    await vt.waitForRender()
    row = assertSingleHeaderRow(app, 44)
    assert.ok(row.includes('[alpha]') && !row.includes('beta-long') && !row.includes('[gamma]'),
      `${mode}: 44 cols must yield tail badges before 20 cols:\n${row}`)
    vt.resize(20, 24)
    await vt.waitForRender()
    row = assertSingleHeaderRow(app, 20)
    assert.ok(!row.includes('['), `${mode}: no badge or plan fragment at 20 cols:\n${row}`)
    assert.ok(!row.includes(' · …') && !row.includes(' ·…') && !row.includes(' …'),
      `${mode}: no meaningless ellipsis fragment at 20 cols:\n${row}`)
    vt.resize(120, 24)
    await vt.waitForRender()
    row = assertSingleHeaderRow(app, 120)
    assert.ok(row.includes('[alpha] [beta-long] [gamma]'),
      `${mode}: 20 -> 120 cols must restore all badges in order:\n${row}`)
    if (mode === 'fullscreen') app.setFullscreen(false)
    app.dispose()
  }
})

test('the real builtin version badge yields at 44 columns and restores at 120', async () => {
  const ctx = new Context()
  let app: TuiApp | undefined
  try {
    await ctx.plugin(Loader)
    const startupFiber = ctx.plugin((c) => {
      c.provide(TUI_STARTUP_SERVICE, {})
    })
    await startupFiber
    const hostFiber = ctx.plugin(applyExtensionHost)
    await hostFiber
    const builtinsFiber = ctx.plugin(applyBuiltins)
    await builtinsFiber
    const service = ctx.get('piTuiExtensions') as { _ledger(): ExtensionLedger }
    const ledger = service._ledger()
    const versionBadge = ledger.snapshot<HeaderBadge>('chrome.header.badge').records
      .find(record => record.id === 'builtin-version')
    assert.equal(versionBadge?.value.tone, 'info', 'the real builtin version badge must use info tone')

    const fixture = attachHostApp(44, ledger)
    app = fixture.app
    app.setPlanMode(true)
    app.setSessionTitle('Investigate header truncation')
    app.refreshChrome()
    await fixture.vt.waitForRender()
    let row = assertSingleHeaderRow(app, 44)
    assert.ok(row.includes('[plan]'), `plan badge must survive at 44 cols:\n${row}`)
    assert.ok(!row.includes('[tui-v'), `the builtin version badge must yield at 44 cols:\n${row}`)
    assert.ok(row.includes('· Investigat'), `title must stay recognizable at 44 cols:\n${row}`)
    assert.ok(!/\[[^\]]*…/.test(row), `no badge may be half-cut at 44 cols:\n${row}`)

    fixture.vt.resize(120, 24)
    await fixture.vt.waitForRender()
    row = assertSingleHeaderRow(app, 120)
    assert.ok(/\[(?:dsh-[^\]·]+ · )?tui-v[^\]]+\]/.test(row),
      `the builtin version badge must restore at 120 cols:\n${row}`)
    assert.ok(row.includes('· Investigate header truncation'),
      `the whole title must render at 120 cols:\n${row}`)
  } finally {
    app?.dispose()
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})
