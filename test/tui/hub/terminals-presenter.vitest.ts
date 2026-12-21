import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@xmoon76/pi-tui'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import { SessionHubOverlay } from '../../../src/tui/hub/session-hub-overlay.ts'
import { elideMiddlePath } from '../../../src/tui/hub/presenters/terminals-presenter.ts'
import { color } from '../../../src/tui/theme/runtime.ts'
import type {
  SessionHubOverlayOptions,
  SessionHubTerminalsViewState,
} from '../../../src/tui/hub/types.ts'
import {
  TERMINAL_ATTACH_DETACH_LABEL,
  TERMINAL_OPEN_FULLSCREEN_LABEL,
} from '../../../src/tui/keybindings/hints.ts'
import type { SideConversationSummary } from '../../../src/runtime/sidechat-port.ts'

const TERM_ID = 'term-1' as WebTerminalId
const AGENT_ID = 'term-agent' as WebTerminalId
const BETA_ID = 'term-beta' as WebTerminalId
const overlays = new Set<SessionHubOverlay>()

afterEach(() => {
  for (const overlay of overlays) overlay.dispose()
  overlays.clear()
})

function terminalInfo(overrides: Partial<WebTerminalInfo> = {}): WebTerminalInfo {
  return {
    id: TERM_ID,
    title: 'Build',
    shell: { path: '/bin/sh', args: [], name: 'sh' },
    cwd: '/workspace',
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null,
    origin: 'user',
    control: 'user',
    ...overrides,
  }
}

function sideRow(index: number): SideConversationSummary {
  return {
    sessionId: `side-${index}`,
    parentSessionId: 'main',
    title: `Title ${index}`,
    displayTitle: `Side title ${index}`,
    updatedAt: Date.now() - index * 60_000,
    running: false,
    status: 'idle',
    firstUseIndex: index,
    formatStatus: 'current',
  }
}

function termState(
  items: readonly WebTerminalInfo[] = [],
  overrides: Partial<SessionHubTerminalsViewState> = {},
): SessionHubTerminalsViewState {
  return {
    loading: false,
    items,
    canSplitRight: false,
    busy: false,
    ...overrides,
  }
}

function makeHub(options: {
  readonly state?: SessionHubTerminalsViewState
  readonly initialTab?: SessionHubOverlayOptions['initialTab']
  readonly withSide?: boolean
  readonly handBackResult?: 'confirm' | 'handled'
} = {}) {
  const calls = {
    attach: [] as Array<{ readonly id: WebTerminalId; readonly options?: { readonly forceFullscreen?: boolean } }>,
    create: 0,
    handBack: [] as WebTerminalId[],
    handBackConfirm: [] as WebTerminalId[],
    close: [] as WebTerminalId[],
    cancel: 0,
  }
  const overlay = new SessionHubOverlay({
    requestRender: () => {},
    mouseActionsEnabled: () => true,
    onSelect: () => 'keep-open',
    onCancel: () => { calls.cancel += 1 },
    initialTab: options.initialTab ?? 'terminals',
    terminalsAvailable: true,
    terminals: options.state ?? termState([terminalInfo()]),
    ...(options.withSide === true
      ? {
          sidechatAvailable: true,
          side: { availability: 'ready' as const, items: [sideRow(0)], renameAvailable: true },
        }
      : {}),
    onTerminalAttach: (id, attachOptions) => {
      calls.attach.push({ id, ...(attachOptions === undefined ? {} : { options: attachOptions }) })
    },
    onTerminalCreate: () => { calls.create += 1 },
    onTerminalHandBack: (id, settled) => {
      calls.handBack.push(id)
      settled(options.handBackResult ?? 'confirm')
    },
    onTerminalHandBackConfirm: (id) => { calls.handBackConfirm.push(id) },
    onTerminalClose: (id) => { calls.close.push(id) },
  })
  overlays.add(overlay)
  return { overlay, calls }
}

function hubMouse(
  type: 'press' | 'click' | 'wheel',
  x: number,
  y: number,
  width: number,
  height: number,
  overrides: Partial<TuiMouseEvent> = {},
): TuiMouseEvent {
  return {
    type,
    button: type === 'wheel' ? 'none' : 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...(type === 'wheel' ? { wheelDelta: overrides.wheelDelta ?? 1 } : {}),
    ...overrides,
  }
}

function render(overlay: SessionHubOverlay, width: number, rows: number, terminalCols = 100): string[] {
  overlay.setLayout(width, rows, terminalCols)
  return overlay.render(width)
}

function plain(rows: readonly string[]): string[] {
  return rows.map(line => stripTerminalSequences(line))
}

function findCell(rows: readonly string[], text: string): { readonly row: number; readonly col: number } {
  const labels = plain(rows)
  const row = labels.findIndex(line => line.includes(text))
  assert.ok(row >= 0, `expected ${JSON.stringify(text)} in:\n${labels.join('\n')}`)
  const line = labels[row]!
  return { row, col: visibleWidth(line.slice(0, line.indexOf(text))) }
}

function clickText(overlay: SessionHubOverlay, width: number, text: string, occurrence = 1): void {
  let rows = overlay.render(width)
  let cell: { row: number; col: number } | undefined
  const labels = plain(rows)
  let seen = 0
  let foundRow = -1
  for (let row = 0; row < labels.length; row += 1) {
    const line = labels[row]!
    let from = 0
    for (;;) {
      const index = line.indexOf(text, from)
      if (index < 0) break
      seen += 1
      if (seen === occurrence) {
        foundRow = row
        cell = { row, col: visibleWidth(line.slice(0, index)) }
        break
      }
      from = index + 1
    }
    if (cell !== undefined) break
  }
  assert.ok(cell !== undefined && foundRow >= 0, `expected ${JSON.stringify(text)} in:\n${labels.join('\n')}`)
  rows = overlay.render(width)
  overlay.handleMouse(hubMouse('press', cell.col, cell.row, width, rows.length))
  overlay.handleMouse(hubMouse('click', cell.col, cell.row, width, rows.length))
}

test('two-line terminal rows use shared status words, chips, elided cwd and an informative preview', () => {
  const items = [
    terminalInfo({
      id: TERM_ID,
      title: 'Build log',
      shell: { path: '/bin/zsh', args: [], name: 'zsh' },
      cwd: '/Users/xmoon/project/dsh-pi-tui/.agents/worktrees/feat/dsh-030-phase3b-pr3b-terminal-ux',
      cols: 80,
      rows: 24,
    }),
    terminalInfo({
      id: AGENT_ID,
      title: 'Agent term',
      shell: { path: '/bin/bash', args: [], name: 'bash' },
      cwd: '/Users/xmoon/project/dsh-pi-tui/examples/very-long-terminal-project',
      cols: 100,
      rows: 24,
      origin: 'agent',
      control: 'user',
    }),
    terminalInfo({ id: 'exited' as WebTerminalId, title: 'Old', state: 'exited', exitCode: 7 }),
    terminalInfo({ id: 'failed' as WebTerminalId, title: 'Boom', state: 'failed', exitCode: null }),
  ]
  const { overlay } = makeHub({ state: termState(items, { canSplitRight: true }) })
  const rows = render(overlay, 104, 26, 130)
  const lines = plain(rows)
  const view = lines.join('\n')
  assert.match(view, /\[Terminals \(4\)\]/u)
  assert.match(view, /‣ Running/u)
  assert.match(view, /‣ Exited \(7\)/u)
  assert.match(view, /‣ Failed/u)
  assert.ok(view.includes('> Build log'), `selected row pointer:\n${view}`)
  const firstDetail = lines.find(line => line.includes('zsh ·'))!
  assert.ok(firstDetail.includes('/Users/…/dsh-030-phase3b-pr3b-terminal-ux'))
  assert.ok(firstDetail.includes('80×24'))
  const agentLine = lines.find(line => line.includes('Agent term'))!
  assert.match(agentLine, /\[agent\] · \[user control\] · ‣ Running/u)
  const exitedLine = lines.find(line => line.includes('Old'))!
  assert.equal(exitedLine.includes('[agent]'), false)
  assert.ok(view.includes('Preview · Build log'))
  assert.ok(view.includes('Title: Build log'))
  assert.ok(view.includes('Shell: zsh'))
  assert.ok(view.includes('Directory: /Users/xmoon/'))
  assert.ok(view.includes('Size: 80×24'))
  assert.ok(view.includes('State: ‣ Running'))
  assert.ok(view.includes('Origin / Control: user / user'))
  assert.ok(view.includes('ID: term-1'))
  assert.ok(view.includes(`${TERMINAL_ATTACH_DETACH_LABEL} detach · ${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`))
  assert.equal(elideMiddlePath('/a/b/c/d/e', 8), '/a/…/e')
  assert.equal(elideMiddlePath('', 8), '')
  assert.equal(elideMiddlePath('/short', 20), '/short')
})

test('empty, loading and failure states render their guidance without leaking control sequences', () => {
  const loading = makeHub({ state: termState([], { loading: true, failure: undefined }) }).overlay
  const loadingView = plain(render(loading, 84, 24)).join('\n')
  assert.ok(loadingView.includes('Loading terminals…'))
  assert.equal(loadingView.includes('No terminals in this session.'), false)

  const empty = makeHub({ state: termState([]) }).overlay
  const emptyView = plain(render(empty, 84, 24)).join('\n')
  assert.ok(emptyView.includes('No terminals in this session.'))
  assert.ok(emptyView.includes(`Press n to create one · ${TERMINAL_ATTACH_DETACH_LABEL} detaches once attached.`))

  const failed = makeHub({
    state: termState([], {
      loading: false,
      failure: 'Terminal list unavailable: boom \x1b]52;c;BAD\x07red',
    }),
  }).overlay
  const failedRaw = render(failed, 84, 24).join('\n')
  assert.ok(failedRaw.includes(color.error('✗ ')))
  const failedPlain = stripTerminalSequences(failedRaw)
  assert.ok(failedPlain.includes('Terminal list unavailable: boom red'))
  assert.equal(failedRaw.includes('BAD'), false)
  assert.equal(failedPlain.includes('No terminals in this session.'), false)
})

test('hand back and close use staged inline confirmation, narrow titles and modal locks', () => {
  const agentTerm = terminalInfo({
    id: AGENT_ID,
    title: 'Agent term',
    origin: 'agent',
    control: 'user',
  })
  const betaTerm = terminalInfo({ id: BETA_ID, title: 'Beta' })
  const { overlay, calls } = makeHub({
    state: termState([agentTerm, betaTerm]),
    withSide: true,
  })
  render(overlay, 110, 26)
  assert.ok(plain(overlay.render(110)).join('\n').includes('[Terminals (2)]'))
  overlay.handleInput('h')
  assert.deepEqual(calls.handBack, [AGENT_ID])
  let rows = overlay.render(110)
  let view = plain(rows).join('\n')
  assert.ok(view.includes('Hand back "Agent term" to the Agent?'))
  assert.ok(view.includes('y confirm') && view.includes('n cancel') && view.includes('Esc cancel'))
  const promptRow = rows.find(line => stripTerminalSequences(line).includes('Hand back'))!
  assert.ok(promptRow.includes(color.textStrong('Hand back "Agent term" to the Agent?')))
  overlay.handleInput('\t')
  assert.equal(overlay.getActiveTab(), 'terminals', 'confirmation locks Tab switching')
  const selectedBefore = overlay.getViewState().selectedId
  rows = overlay.render(110)
  const betaRow = plain(rows).findIndex(line => line.includes('Beta'))
  overlay.handleMouse(hubMouse('wheel', 2, betaRow, 110, rows.length, { wheelDelta: 1 }))
  assert.equal(overlay.getViewState().selectedId, selectedBefore, 'confirmation masks wheel navigation')
  overlay.handleInput('y')
  assert.deepEqual(calls.handBackConfirm, [AGENT_ID])
  assert.equal(plain(overlay.render(110)).join('\n').includes('Hand back "Agent term"'), false)

  overlay.handleInput('x')
  rows = overlay.render(110)
  view = plain(rows).join('\n')
  assert.ok(view.includes('Close "Agent term"? Terminates the running process.'))
  const closePrompt = rows.find(line => stripTerminalSequences(line).includes('Close '))!
  for (const ink of [color.warning('Close'), color.textStrong('"Agent term"'), color.textDim(' Terminates the running process.')]) {
    assert.ok(closePrompt.includes(ink))
  }
  const actionRow = rows.at(-1)!
  assert.ok(actionRow.includes(`${color.textMuted('y')} ${color.text('confirm')}`))
  assert.ok(actionRow.includes(`${color.textMuted('n')} ${color.textDim('cancel')}`))
  assert.ok(actionRow.includes(`${color.textMuted('Esc')} ${color.textDim('cancel')}`))
  overlay.handleInput('n')
  assert.equal(plain(overlay.render(110)).join('\n').includes('Close "Agent term"?'), false)
  assert.deepEqual(calls.close, [])
  overlay.handleInput('d')
  assert.ok(plain(overlay.render(110)).join('\n').includes('Close "Agent term"?'))
  overlay.handleInput('\x1b')
  assert.equal(plain(overlay.render(110)).join('\n').includes('Close "Agent term"?'), false)
  overlay.handleInput('X')
  overlay.handleInput('Y')
  assert.deepEqual(calls.close, [AGENT_ID])

  const exited = makeHub({ state: termState([terminalInfo({ state: 'exited', exitCode: 2, title: 'Old' })]) })
  render(exited.overlay, 110, 26)
  exited.overlay.handleInput('x')
  const exitedView = plain(exited.overlay.render(110)).join('\n')
  assert.ok(exitedView.includes('Close "Old"?'))
  assert.equal(exitedView.includes('Terminates the running process.'), false)
  exited.overlay.handleInput('n')

  const failed = makeHub({ state: termState([terminalInfo({ state: 'failed', exitCode: null, title: 'Boom' })]) })
  render(failed.overlay, 110, 26)
  failed.overlay.handleInput('x')
  const failedView = plain(failed.overlay.render(110)).join('\n')
  assert.ok(failedView.includes('Close "Boom"?'))
  assert.equal(failedView.includes('Terminates the running process.'), false)
  assert.ok(failedView.includes('‣ Failed'))

  const narrow = makeHub({ state: termState([terminalInfo({ title: 'A very long terminal title that exceeds narrow width' })]) })
  render(narrow.overlay, 40, 24, 100)
  narrow.overlay.handleInput('x')
  const narrowRows = narrow.overlay.render(40)
  const narrowPrompt = plain(narrowRows).find(line => line.includes('Close'))!
  assert.ok(narrowPrompt.includes('…') && visibleWidth(narrowPrompt) <= 40)
  assert.equal(narrowPrompt.includes('Terminates'), false)
  assert.ok(plain(narrowRows).every(line => visibleWidth(line) <= 40))
})

test('busy state keeps keyboard Esc/q and the clickable Esc close action on one close admission', () => {
  const { overlay, calls } = makeHub({
    state: termState([terminalInfo({ id: AGENT_ID, origin: 'agent', control: 'user' })], { busy: true }),
  })
  const rows = render(overlay, 110, 24)
  const bar = plain(rows).at(-1)!
  assert.ok(bar.includes('Esc close'))
  assert.equal(bar.includes('n new') || bar.includes('Enter') || bar.includes('x close') || bar.includes('Tab switch'), false)
  overlay.handleInput('n')
  overlay.handleInput('x')
  overlay.handleInput('h')
  assert.equal(calls.create, 0)
  assert.deepEqual(calls.close, [])
  assert.deepEqual(calls.handBack, [])
  overlay.handleInput('q')
  assert.equal(calls.cancel, 1, 'q closes the Hub even while busy')
  overlay.handleInput('\x1b')
  assert.equal(calls.cancel, 2, 'keyboard Esc closes the Hub while busy')
  clickText(overlay, 110, 'Esc close')
  assert.equal(calls.cancel, 3, 'the painted Esc close action shares the close admission')

  const hidden = makeHub({
    state: termState([terminalInfo({ id: TERM_ID })], { busy: true }),
  })
  render(hidden.overlay, 110, 24)
  const leaf = render(hidden.overlay, 84, 24).at(-1)!
  assert.ok(stripTerminalSequences(leaf).includes('Esc close'))
  const cell = findCell(hidden.overlay.render(84), 'Esc close')
  const hiddenRows = hidden.overlay.render(84)
  hidden.overlay.handleMouse(hubMouse('press', cell.col, cell.row, 84, hiddenRows.length))
  hidden.overlay.handleMouse(hubMouse('click', cell.col, cell.row, 84, hiddenRows.length))
  assert.equal(hidden.calls.cancel, 1)
})

test('selection prefers preferredTerminalId, preserves the previous id, clamps and clears stale confirmations', () => {
  const a = terminalInfo({ id: TERM_ID, title: 'Alpha' })
  const b = terminalInfo({ id: BETA_ID, title: 'Beta' })
  const c = terminalInfo({ id: AGENT_ID, title: 'Gamma', origin: 'agent', control: 'user' })
  const { overlay, calls } = makeHub({ state: termState([a, b]) })
  render(overlay, 110, 26)
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Alpha'))
  overlay.handleInput('j')
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Beta'))

  overlay.setTerminalsState(termState([a, b, c], { preferredTerminalId: AGENT_ID }))
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Gamma'))
  overlay.handleInput('k')
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Beta'))

  overlay.setTerminalsState(termState([a, b]))
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Beta'), 'previous id survives a state refresh')
  overlay.handleInput('j')
  overlay.setTerminalsState(termState([a, b, c], { preferredTerminalId: AGENT_ID }))
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Gamma'))
  overlay.setTerminalsState(termState([a, b], { preferredTerminalId: AGENT_ID }))
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Beta'), 'unknown preferred id falls back to previous/clamp')

  overlay.setTerminalsState(termState([a, b], { preferredTerminalId: AGENT_ID }))
  overlay.setTerminalsState(termState([a, b, terminalInfo({ id: 'extra' as WebTerminalId, title: 'Extra' })]))
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Beta'))
  overlay.setTerminalsState(termState([]))
  assert.ok(plain(overlay.render(110)).join('\n').includes('No terminals in this session.'))
  overlay.setTerminalsState(termState([a, b]))
  assert.ok(plain(overlay.render(110)).join('\n').includes('> Alpha'), 'empty list clamps back to the first row')

  overlay.handleInput('n')
  assert.equal(calls.create, 1)

  overlay.setTerminalsState(termState([c], { preferredTerminalId: AGENT_ID }))
  overlay.handleInput('h')
  assert.ok(plain(overlay.render(110)).join('\n').includes('Hand back "Gamma" to the Agent?'))
  overlay.setTerminalsState(termState([{ ...c, state: 'exited', exitCode: 0 }]))
  assert.equal(plain(overlay.render(110)).join('\n').includes('Hand back "Gamma"'), false,
    'a hand-back confirmation is cleared when the target is no longer eligible')

  overlay.setTerminalsState(termState([c], { preferredTerminalId: AGENT_ID }))
  overlay.handleInput('h')
  assert.ok(plain(overlay.render(110)).join('\n').includes('Hand back "Gamma"'))
  overlay.setTerminalsState(termState([a]))
  assert.equal(plain(overlay.render(110)).join('\n').includes('Hand back "Gamma"'), false,
    'a confirmation is cleared when its terminal disappears')
})

test('action bar compacts at 64/44 columns while keeping the painted Esc target clickable', () => {
  for (const width of [64, 44]) {
    const { overlay, calls } = makeHub({
      state: termState([terminalInfo({ id: AGENT_ID, origin: 'agent', control: 'user' })]),
    })
    const rows = render(overlay, width, 24, 100)
    const labels = plain(rows)
    assert.ok(labels.every(line => visibleWidth(line) <= width),
      `${width} cols stay within the grant:\n${labels.map(line => `${visibleWidth(line)}: ${line}`).join('\n')}`)
    const bar = labels.at(-1)!
    assert.ok(bar.trimEnd().endsWith('Esc close'), `${width} cols keeps Esc close last:\n${bar}`)
    assert.ok(bar.includes('Enter'), `attach hint survives at ${width} cols:\n${bar}`)
    assert.ok(bar.includes('n new'), `create hint survives at ${width} cols:\n${bar}`)
    if (width === 44) assert.equal(bar.includes('x close') || bar.includes('Tab switch'), false)
    const cell = findCell(rows, 'Esc close')
    overlay.handleMouse(hubMouse('press', cell.col, cell.row, width, rows.length))
    overlay.handleMouse(hubMouse('click', cell.col, cell.row, width, rows.length))
    assert.equal(calls.cancel, 1)
  }

  for (const width of [64, 44]) {
    const { overlay } = makeHub({ state: termState([terminalInfo()]) })
    render(overlay, width, 24, 100)
    overlay.handleInput('x')
    const labels = plain(overlay.render(width))
    assert.ok(labels.every(line => visibleWidth(line) <= width))
    const bar = labels.at(-1)!
    assert.ok(bar.includes('y confirm') && bar.includes('n cancel') && bar.includes('Esc cancel'))
  }
})

test('split-capable terminals advertise open right and route Enter, Shift+F and the painted actions together', () => {
  const { overlay, calls } = makeHub({
    state: termState([terminalInfo({ title: 'Build' })], { canSplitRight: true }),
  })
  let rows = render(overlay, 110, 26, 100)
  let view = plain(rows).join('\n')
  assert.ok(view.includes('Enter open right'))
  assert.ok(view.includes(`${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`))
  assert.equal(view.includes('Enter attach'), false)
  clickText(overlay, 110, 'Enter open right')
  assert.deepEqual([...calls.attach], [{ id: TERM_ID }])
  overlay.handleInput('\r')
  assert.deepEqual(calls.attach.at(-1), { id: TERM_ID })
  overlay.handleInput('F')
  assert.deepEqual(calls.attach.at(-1), { id: TERM_ID, options: { forceFullscreen: true } })
  clickText(overlay, 110, `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`)
  assert.deepEqual(calls.attach.at(-1), { id: TERM_ID, options: { forceFullscreen: true } })

  const plainHub = makeHub({ state: termState([terminalInfo({ title: 'Build' })]) })
  rows = render(plainHub.overlay, 110, 26, 100)
  view = plain(rows).join('\n')
  assert.ok(view.includes('Enter attach'))
  assert.equal(view.includes('Enter open right'), false)
  plainHub.overlay.handleInput('F')
  assert.deepEqual(plainHub.calls.attach, [], 'fullscreen attach requires split capability')
})

test('pointer clicks hit both rows: first click selects and a second click attaches the selected running row', () => {
  const build = terminalInfo({ title: 'Build', shell: { path: '/bin/zsh', args: [], name: 'zsh' }, cwd: '/first' })
  const beta = terminalInfo({ id: BETA_ID, title: 'Beta', shell: { path: '/bin/bash', args: [], name: 'bash' }, cwd: '/second' })
  const { overlay, calls } = makeHub({ state: termState([build, beta]) })
  render(overlay, 110, 26, 100)
  assert.match(plain(overlay.render(110)).join('\n'), /> Build/u)
  clickText(overlay, 110, '/second')
  assert.match(plain(overlay.render(110)).join('\n'), /> Beta/u)
  assert.equal(calls.attach.length, 0, 'clicking an unselected row only selects it')
  clickText(overlay, 110, '/second')
  assert.deepEqual([...calls.attach], [{ id: BETA_ID }])

  clickText(overlay, 110, 'Enter attach')
  assert.equal(calls.attach.length, 2)
  assert.equal(calls.attach[1]!.id, BETA_ID)
  overlay.handleInput('x')
  clickText(overlay, 110, 'y confirm')
  assert.deepEqual([...calls.close], [BETA_ID])
})

test('pointer journeys cover create, hand back, close and confirmation targets at wide and compact widths', () => {
  const agent = terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })
  {
    const { overlay, calls } = makeHub({ state: termState([agent]) })
    render(overlay, 110, 26, 100)
    clickText(overlay, 110, 'n new')
    assert.equal(calls.create, 1)

    clickText(overlay, 110, 'h hand back')
    assert.deepEqual([...calls.handBack], [AGENT_ID])
    assert.ok(plain(overlay.render(110)).join('\n').includes('Hand back "Agent term" to the Agent?'))
    clickText(overlay, 110, 'n cancel')
    assert.equal(plain(overlay.render(110)).join('\n').includes('Hand back "Agent term"'), false)
    clickText(overlay, 110, 'h hand back')
    clickText(overlay, 110, 'Esc cancel')
    assert.equal(plain(overlay.render(110)).join('\n').includes('Hand back "Agent term"'), false)
    assert.deepEqual(calls.handBackConfirm, [])
    clickText(overlay, 110, 'h hand back')
    clickText(overlay, 110, 'y confirm')
    assert.deepEqual(calls.handBackConfirm, [AGENT_ID])

    clickText(overlay, 110, 'x close')
    assert.ok(plain(overlay.render(110)).join('\n').includes('Close "Agent term"?'))
    clickText(overlay, 110, 'n cancel')
    assert.equal(plain(overlay.render(110)).join('\n').includes('Close "Agent term"?'), false)
    clickText(overlay, 110, 'x close')
    clickText(overlay, 110, 'Esc cancel')
    assert.equal(plain(overlay.render(110)).join('\n').includes('Close "Agent term"?'), false)
    assert.deepEqual(calls.close, [])
    clickText(overlay, 110, 'x close')
    clickText(overlay, 110, 'y confirm')
    assert.deepEqual(calls.close, [AGENT_ID])
    clickText(overlay, 110, 'Esc close')
    assert.equal(calls.cancel, 1)
  }
  {
    const { overlay, calls } = makeHub({ state: termState([agent]) })
    render(overlay, 64, 24, 100)
    assert.ok(plain(overlay.render(64)).every(line => visibleWidth(line) <= 64))
    clickText(overlay, 64, 'n new')
    assert.equal(calls.create, 1)
    clickText(overlay, 64, 'h hand back')
    clickText(overlay, 64, 'y confirm')
    assert.deepEqual(calls.handBackConfirm, [AGENT_ID])
    clickText(overlay, 64, 'x close')
    clickText(overlay, 64, 'n cancel')
    assert.deepEqual(calls.close, [])
  }
  {
    const { overlay, calls } = makeHub({ state: termState([agent]) })
    render(overlay, 44, 24, 100)
    const labels = plain(overlay.render(44))
    assert.ok(labels.every(line => visibleWidth(line) <= 44))
    const bar = labels.at(-1)!
    assert.ok(bar.includes('n new') && bar.includes('h hand') && bar.includes('Esc close'))
    clickText(overlay, 44, 'n new')
    assert.equal(calls.create, 1)
    clickText(overlay, 44, 'h hand')
    clickText(overlay, 44, 'n cancel')
    assert.deepEqual(calls.handBackConfirm, [])
    clickText(overlay, 44, 'h hand')
    clickText(overlay, 44, 'Esc cancel')
    assert.equal(plain(overlay.render(44)).join('\n').includes('Hand back "Agent term"'), false)
    clickText(overlay, 44, 'h hand')
    clickText(overlay, 44, 'y confirm')
    assert.deepEqual(calls.handBackConfirm, [AGENT_ID])
    clickText(overlay, 44, 'Esc close')
    assert.equal(calls.cancel, 1)
  }
})

test('stale painted action targets are rejected when the terminal state changes without a repaint', () => {
  const agent = terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })
  const { overlay, calls } = makeHub({ state: termState([agent]) })
  render(overlay, 110, 26, 100)
  const rows = overlay.render(110)
  const handBackCell = findCell(rows, 'h hand back')
  const attachCell = findCell(rows, 'Enter attach')
  overlay.setTerminalsState(termState([{ ...agent, state: 'exited', exitCode: 0 }]))
  for (const cell of [handBackCell, attachCell]) {
    assert.equal(overlay.handleMouse(hubMouse('press', cell.col, cell.row, 110, rows.length)), undefined)
    assert.equal(overlay.handleMouse(hubMouse('click', cell.col, cell.row, 110, rows.length)), undefined)
  }
  assert.deepEqual(calls.handBack, [])
  assert.deepEqual(calls.attach, [])
})

test('extreme height keeps the Action Bar and top-priority rows pointer-inert while confirmations degrade', () => {
  const { overlay, calls } = makeHub({ state: termState([terminalInfo({ title: 'Build' })]) })
  render(overlay, 80, 2, 100)
  let labels = plain(overlay.render(80))
  assert.ok(labels.some(line => line.includes('Build')))
  assert.ok(labels.some(line => line.includes('Esc close')))
  const contentRow = labels.findIndex(line => line.includes('Build'))
  assert.equal(overlay.handleMouse(hubMouse('press', 2, contentRow, 80, labels.length)), undefined,
    'minimal content rows are pointer-inert')
  assert.equal(overlay.handleMouse(hubMouse('click', 2, contentRow, 80, labels.length)), undefined)
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, contentRow, 80, labels.length, { wheelDelta: 1 })), undefined)
  clickText(overlay, 80, 'Esc close')
  assert.equal(calls.cancel, 1, 'the Action Bar stays a real pointer target in minimal height')

  const confirm = makeHub({ state: termState([terminalInfo({ title: 'Build' })]) })
  render(confirm.overlay, 80, 24, 100)
  confirm.overlay.handleInput('x')
  confirm.overlay.setLayout(80, 3, 100)
  labels = plain(confirm.overlay.render(80))
  assert.ok(labels.some(line => line.includes('Close "Build"?')))
  assert.ok(labels.some(line => line.includes('y confirm') && line.includes('Esc cancel')))
  confirm.overlay.setLayout(80, 2, 100)
  labels = plain(confirm.overlay.render(80))
  assert.ok(labels.some(line => line.includes('y confirm') && line.includes('Esc cancel')))
})
