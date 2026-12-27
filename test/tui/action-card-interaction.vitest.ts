import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import type {
  ActionCardDecision,
  ActionCardId,
  ActionCardProposal,
  ActionCardResult,
  ActionCardView,
} from '@deepseek-ai/dsh-action-cards/types'
import type { RecommendationDetails } from '@deepseek-ai/dsh-plugin-recommendations/types'
import { TuiApp } from '../../src/tui-app.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { ActionCardTailComponent } from '../../src/tui/components/action-card-tail.ts'
import {
  projectActionCardState,
  type ActionCardViewModel,
} from '../../src/tui/presentation/action-cards.ts'
import type { ActionCardsPort } from '../../src/runtime/action-cards-port.ts'
import { currentPalette, setTheme } from '../../src/tui/theme/runtime.ts'
import { createArtifactsCommands } from '../../src/tui/commands/artifacts.ts'
import { ActionCardOverlay, registerActionCardsCommand } from '../../src/tui/commands/action-cards.ts'
import { RendererRegistry } from '../../src/extension/internal/renderer-registry.ts'
import type { ExtensionView } from '../../src/extension/public-types.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const PLUGIN = '@deepseek-ai/dsh-plugin-github'
const CARD_ID = 'assistant-1' as ActionCardId

const startedApps = new Set<TuiApp>()
afterEach(() => {
  setTheme('dark')
  for (const app of [...startedApps]) {
    startedApps.delete(app)
    if (app.isDisposed()) continue
    try { app.dispose() } catch {}
  }
})

function proposal(overrides: Partial<ActionCardProposal> = {}): ActionCardProposal {
  return {
    cardId: CARD_ID,
    turn: 1,
    action: 'enable_official_plugin',
    title: 'GitHub MCP',
    brief: 'Manage issues and pull requests from chat.',
    details: { name: PLUGIN },
    ...overrides,
  }
}

function cardView(proposals: readonly ActionCardProposal[], decisions: Record<string, ActionCardDecision> = {}): ActionCardView {
  return {
    proposals: Object.fromEntries(proposals.map(item => [item.cardId, item])),
    decisions,
  }
}

function decision(cardId: ActionCardId, phase: string, data?: Record<string, string | readonly string[]>): ActionCardDecision {
  return {
    cardId,
    action: 'enable_official_plugin',
    phase,
    ...(data === undefined ? {} : { data: data as ActionCardDecision['data'] }),
  }
}

function available(overrides: Partial<Extract<RecommendationDetails, { status: 'available' }>> = {}): RecommendationDetails {
  return {
    status: 'available',
    title: { en: 'GitHub MCP' },
    description: { en: 'Manage issues, pull requests and CI runs from chat.' },
    enabled: false,
    ...overrides,
  }
}

function installable(title = 'Native Helper', description = 'Runs locally with your approval.'): RecommendationDetails {
  return { status: 'installable', title: { en: title }, description: { en: description }, icon: 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%221%22%20height%3D%221%22%2F%3E' }
}

function actionCardText(fields: { action?: string; title?: string; brief?: string; name?: string } = {}): string {
  return [
    '```action-card',
    JSON.stringify({
      action: fields.action ?? 'enable_official_plugin',
      title: fields.title ?? 'GitHub MCP',
      brief: fields.brief ?? 'Manage issues and pull requests from chat.',
      details: { name: fields.name ?? PLUGIN },
    }),
    '```',
  ].join('\n')
}

function sessionEvents(text: string, turn = 1, id = 'assistant-1'): SessionEvent[] {
  const base = turn * 10
  return [
    { type: 'turn/start', seq: SessionSeq(base), time: 1_700_000_000_000 + base, data: { turn } } as SessionEvent,
    {
      type: 'assistant/message',
      seq: SessionSeq(base + 1),
      time: 1_700_000_000_001 + base,
      data: {
        turn,
        step: 0,
        message: {
          id: MessageId(id),
          role: 'assistant',
          content: [{ type: 'text', text }],
          source: { kind: 'model', provider: 'test', model: 'test' },
        },
        stream: [],
      },
    } as unknown as SessionEvent,
    { type: 'turn/end', seq: SessionSeq(base + 2), time: 1_700_000_000_002 + base, data: { turn, reason: { kind: 'completed' } } } as SessionEvent,
  ]
}

function fixture(text: string, turn = 1, id = 'assistant-1') {
  const folder = new TranscriptFolder()
  folder.hydrate(sessionEvents(text, turn, id))
  return { messages: folder.messages(), activities: folder.turnActivities() }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fakePort(options: {
  readonly describe?: (cardId: ActionCardId) => Promise<RecommendationDetails | undefined>
  readonly act?: (cardId: ActionCardId, verb: string) => Promise<ActionCardResult | undefined>
} = {}) {
  const calls: { kind: 'describe' | 'act'; cardId: ActionCardId; verb?: string }[] = []
  const port: ActionCardsPort = {
    async describePlugin(_sessionId, cardId) {
      calls.push({ kind: 'describe', cardId })
      return options.describe === undefined ? available() : options.describe(cardId)
    },
    async act(_sessionId, cardId, verb) {
      calls.push({ kind: 'act', cardId, verb })
      return options.act === undefined ? { status: 'accepted' } : options.act(cardId, verb)
    },
  }
  return { port, calls, acts: () => calls.filter(call => call.kind === 'act') }
}

function plainLines(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(line => stripTerminalSequences(line))
}

function plainView(vt: VirtualTerminal): string {
  return plainLines(vt).join('\n')
}

function findCell(vt: VirtualTerminal, text: string): { row: number; col: number; line: string } | undefined {
  const lines = plainLines(vt)
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row]!
    const index = line.indexOf(text)
    if (index < 0) continue
    return { row, col: visibleWidth(line.slice(0, index)), line }
  }
  return undefined
}

function findExactLine(vt: VirtualTerminal, label: string): { row: number; col: number; line: string } | undefined {
  const lines = plainLines(vt)
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row]!
    const content = (line.includes('│') ? line.split('│')[1] ?? '' : line.trim()).trim()
    if (content.replace(/^> /u, '') !== label) continue
    return { row, col: visibleWidth(line.slice(0, line.lastIndexOf(label))), line }
  }
  return undefined
}

function pressAt(vt: VirtualTerminal, row: number, col: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}

function releaseAt(vt: VirtualTerminal, row: number, col: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}

async function clickText(vt: VirtualTerminal, text: string): Promise<void> {
  const cell = findCell(vt, text)
  assert.ok(cell !== undefined, `expected ${JSON.stringify(text)} in viewport:\n${plainView(vt)}`)
  pressAt(vt, cell.row, cell.col)
  releaseAt(vt, cell.row, cell.col)
  await vt.waitForRender()
}

async function waitForText(vt: VirtualTerminal, text: string, attempts = 30): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    await vt.waitForRender()
    if (plainView(vt).includes(text)) return
  }
  assert.fail(`expected ${JSON.stringify(text)} after waiting:\n${plainView(vt)}`)
}

function mount(options: {
  readonly columns: number
  readonly rows: number
  readonly fullscreen?: boolean
  readonly port?: ActionCardsPort
  readonly view?: ActionCardView
  readonly decisions?: Record<string, ActionCardDecision>
  readonly text?: string
  readonly turn?: number
  readonly sessionId?: string
  readonly preset?: 'full' | 'compact' | 'focus'
  readonly renderers?: RendererRegistry
}) {
  const vt = new VirtualTerminal(options.columns, options.rows)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: (_label, task, settle) => {
      Promise.resolve().then(() => task()).then(
        result => settle.onResult?.(result),
        error => settle.onError?.(error),
      )
    },
  }, {
    displayState: { preset: options.preset ?? 'full' },
    ...(options.port === undefined ? {} : { actionCards: options.port }),
    ...(options.renderers === undefined ? {} : { renderers: options.renderers }),
  })
  app.start()
  startedApps.add(app)
  if (options.fullscreen === true) app.setFullscreen(true)
  const content = fixture(options.text ?? actionCardText(), options.turn ?? 1)
  app.setActionCardView(options.view ?? cardView([proposal()], options.decisions), options.sessionId ?? 'session-1')
  app.setTranscript(content.messages, content.activities)
  return { vt, app, ...content }
}

function tailModel(overrides: {
  readonly proposal?: Partial<ActionCardProposal>
  readonly decision?: ActionCardDecision
  readonly lookup?: RecommendationDetails | null
  readonly catalog?: Extract<RecommendationDetails, { status: 'available' }>
} = {}): ActionCardViewModel {
  return projectActionCardState(
    proposal(overrides.proposal),
    overrides.decision,
    overrides.lookup === undefined ? available() : overrides.lookup,
    overrides.catalog,
    undefined,
    undefined,
    false,
  )
}

test('Action Card Pane obeys the frozen width/tone/icon matrix without borders or clipped verbs', () => {
  const activeModel = tailModel()
  const blockedModel = tailModel({
    decision: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }),
    lookup: installable(),
  })
  const matrix: ReadonlyArray<readonly [number, number]> = [
    [200, 50], [120, 40], [100, 40], [80, 24], [80, 10], [72, 24], [44, 20],
  ]
  for (const [columns] of matrix) {
    const width = columns - 2
    const tail = new ActionCardTailComponent(activeModel, { pointerActions: true })
    const rows = tail.render(width)
    assert.ok(rows.length > 0)
    for (const row of rows) {
      assert.ok(visibleWidth(row) <= width, `tail overflow at content width ${width}: ${JSON.stringify(row)}`)
      assert.doesNotMatch(row, /[╭╮╰╯─│]/u, 'the transcript Pane paints no frame or horizontal rule')
      assert.doesNotMatch(row, /\[Official\]/u)
    }
    const joined = rows.map(stripTerminalSequences).join('\n')
    assert.match(joined, /Action card · official/u)
    assert.match(joined, /‣ Working…|Install & enable|Enable/u)
    if (width >= 56) {
      assert.ok(rows[0]!.includes('Details'), `Details must be painted at width ${width}`)
      assert.ok(tail.paintedActionHits(width).length >= 2, 'header Details + body actions are hit targets')
      assert.ok(joined.includes('Enable · Not now'))
    } else {
      assert.ok(!joined.includes('Details'), `Details hidden below 56 at width ${width}`)
      assert.ok(joined.includes('Enable · Not now'), `primary + Not now still fit at ${width}`)
    }
    const blocked = new ActionCardTailComponent(blockedModel, { pointerActions: true })
    const blockedRows = blocked.render(width)
    const blockedText = blockedRows.map(stripTerminalSequences).join('\n')
    assert.match(blockedText, /Allow scripts & install/u)
    const actionRow = blockedRows.find(row => stripTerminalSequences(row).includes('Allow scripts & install'))
    assert.ok(actionRow !== undefined && !actionRow.includes('…'), `verb must never be truncated at width ${width}`)
    assert.match(blockedText, /pkg-a/u)
    assert.match(blockedText, /pkg-b/u)
    assert.ok(blockedText.includes('‣ Build scripts require approval'))
  }
  // The Regular surface paints no pseudo-buttons and folds `/card` into the header.
  const regular = new ActionCardTailComponent(activeModel, { pointerActions: false })
  const regularText = regular.render(78).map(stripTerminalSequences).join('\n')
  assert.match(regularText, /Action card · official · \/card/u)
  assert.ok(!regularText.includes('Not now'))
  assert.ok(!regularText.includes('Details'))
  assert.deepEqual(regular.paintedActionHits(78), [])

  // Narrow width fallback: when even the primary verb cannot fit no click
  // target is painted and the header advertises `/card`.
  const veryNarrow = new ActionCardTailComponent(blockedModel, { pointerActions: true })
  const narrowRows = veryNarrow.render(24).map(stripTerminalSequences)
  assert.match(narrowRows[0]!, /Action card.*\/card/u)
  assert.equal(narrowRows.some(row => row.includes('Allow scripts & install')), false)
  assert.deepEqual(veryNarrow.paintedActionHits(24), [])
  // Stale width returns no hits: the width fence is explicit.
  assert.deepEqual(veryNarrow.paintedActionHits(25), [])

  for (const tone of ['dark', 'light'] as const) {
    setTheme(tone)
    const themed = new ActionCardTailComponent(activeModel, { pointerActions: true })
    for (const row of themed.render(78)) {
      assert.ok(visibleWidth(row) <= 78)
      assert.doesNotMatch(row, /[╭╮╰╯─│]/u)
    }
  }
  setTheme('dark')
})

test('VirtualTerminal true frames keep the frozen Action Card matrix, themes and icon modes intact', async () => {
  const matrix: ReadonlyArray<readonly [number, number]> = [
    [200, 50], [120, 40], [100, 40], [80, 24], [80, 10], [72, 24], [44, 20],
  ]
  const checkFrame = async (columns: number, rows: number, mountOptions: { readonly iconStyle?: 'emoji' | 'symbols' | 'minimal' } = {}) => {
    const port = fakePort()
    const { vt, app } = mount({ columns, rows, fullscreen: true, port: port.port })
    if (mountOptions.iconStyle !== undefined) app.setIconStyle(mountOptions.iconStyle)
    await waitForText(vt, 'Enable · Not now')
    const lines = plainLines(vt)
    const actionRow = lines.findIndex(line => line.includes('Enable · Not now'))
    assert.ok(actionRow >= 0, `action line visible at ${columns}x${rows}`)
    const headerRow = lines.findIndex(line => line.includes('Action card · official'))
    const firstRow = headerRow >= 0 ? headerRow : Math.max(0, actionRow - 5)
    const cardRegion = lines.slice(firstRow, actionRow + 1)
    for (const line of cardRegion) {
      assert.ok(visibleWidth(line) <= columns, `frame overflow at ${columns}x${rows}: ${JSON.stringify(line)}`)
      assert.doesNotMatch(line, /[╭╮╰╯─│]/u, `Action Card paints no frame at ${columns}x${rows}: ${JSON.stringify(line)}`)
    }
    if (columns - 2 >= 56) assert.ok(lines.some(line => line.includes('Details')), `Details at ${columns}x${rows}`)
    else assert.equal(lines.some(line => line.includes('Details')), false, `no Details below 56 at ${columns}x${rows}`)
    app.dispose()
    startedApps.delete(app)
  }
  for (const [columns, rows] of matrix) await checkFrame(columns, rows)
  for (const theme of ['dark', 'light'] as const) {
    setTheme(theme)
    await checkFrame(80, 24)
  }
  setTheme('custom', { ...currentPalette, primary: '#334455', textStrong: '#f0f0f0' })
  await checkFrame(80, 24)
  setTheme('dark')
  for (const iconStyle of ['symbols', 'minimal', 'emoji'] as const) await checkFrame(80, 24, { iconStyle })
})

test('Regular and Fullscreen surfaces share the same card binding and Fullscreen pointer press/release invokes once', async () => {
  const port = fakePort()
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: false, port: port.port, text: `Intro.\n\n${actionCardText()}\n\nOutro.` })
  await waitForText(vt, 'Action card · official · /card')
  const regular = plainView(vt)
  assert.match(regular, /Intro\./u)
  assert.match(regular, /Outro\./u)
  assert.ok(!regular.includes('enable_official_plugin'), 'raw fence JSON never leaks into the transcript')
  assert.ok(!regular.includes('Not now'), 'Regular advertises no dead buttons')
  assert.equal(port.acts().length, 0)

  app.setFullscreen(true)
  await waitForText(vt, 'Enable · Not now')
  const full = plainView(vt)
  assert.match(full, /Action card · official/u)
  assert.ok(full.includes('Details'))
  await clickText(vt, 'Enable')
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'enable']])

  // Clicking Details opens the overlay without dispatching a mutation.
  const actsBeforeDetails = port.acts().length
  await clickText(vt, 'Details')
  await waitForText(vt, 'Open Settings → Plugins')
  assert.match(plainView(vt), /Package: @deepseek-ai\/dsh-plugin-github/u)
  assert.equal(port.acts().length, actsBeforeDetails)
  vt.sendInput('\x1b')
  await vt.waitForRender()

  // A fresh actionCardView update revokes a held press even when the same
  // action is painted at the same cell.
  const cell = findCell(vt, 'Enable')
  assert.ok(cell !== undefined)
  pressAt(vt, cell.row, cell.col)
  app.setActionCardView(cardView([proposal()]), 'session-1')
  await vt.waitForRender()
  releaseAt(vt, cell.row, cell.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, actsBeforeDetails, 'a stale press never activates after refresh')

  // A settled decision rebuilds the cached message and compresses the card.
  app.setActionCardView(cardView([proposal()], { [CARD_ID]: decision(CARD_ID, 'dismissed') }), 'session-1')
  await waitForText(vt, '‣ Dismissed')
  const settled = plainView(vt)
  assert.ok(!settled.includes('Enable · Not now'))
  assert.ok(!settled.includes('Install & enable'))
  assert.ok(!settled.includes('Not now'))
})

test('the Action Card overlay keeps a click across the press repaint and a real resize revokes it', async () => {
  const port = fakePort()
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port })
  await waitForText(vt, 'Enable · Not now')
  assert.equal(app.openActionCardOverlay({ view: 'actions', cardId: CARD_ID }).kind, 'success')
  await waitForText(vt, 'Close [Esc]')
  const action = findExactLine(vt, 'Not now')
  assert.ok(action !== undefined, `expected the overlay action:\n${plainView(vt)}`)
  pressAt(vt, action.row, action.col)
  await vt.waitForRender()
  releaseAt(vt, action.row, action.col)
  await vt.waitForRender()
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'dismiss']],
    'the same-geometry repaint between press and release keeps the gesture')
  app.dispose()
  startedApps.delete(app)

  const resizedPort = fakePort()
  const resized = mount({ columns: 100, rows: 30, fullscreen: true, port: resizedPort.port })
  await waitForText(resized.vt, 'Enable · Not now')
  assert.equal(resized.app.openActionCardOverlay({ view: 'actions', cardId: CARD_ID }).kind, 'success')
  await waitForText(resized.vt, 'Close [Esc]')
  const beforeResize = findExactLine(resized.vt, 'Not now')
  assert.ok(beforeResize !== undefined)
  pressAt(resized.vt, beforeResize.row, beforeResize.col)
  resized.vt.resize(60, 30)
  await resized.vt.waitForRender()
  const afterResize = findExactLine(resized.vt, 'Not now')
  assert.ok(afterResize !== undefined)
  releaseAt(resized.vt, afterResize.row, afterResize.col)
  await resized.vt.waitForRender()
  assert.equal(resizedPort.acts().length, 0, 'a geometry change between press and release revokes the gesture')
  resized.app.dispose()
  startedApps.delete(resized.app)
})

test('ActionCardOverlay retires a held press when its painted geometry changes', () => {
  const acts: string[] = []
  const makeOverlay = (): ActionCardOverlay => {
    const overlay = new ActionCardOverlay({
      initial: { view: 'actions', cardId: CARD_ID },
      entries: () => [{ cardId: CARD_ID, viewModel: tailModel() }],
      act: (_cardId, verb) => { acts.push(verb) },
      retryLookup: () => {},
      openPlugins: () => {},
      close: () => {},
      requestRender: () => {},
    })
    overlay.setMaxRows(22)
    return overlay
  }
  const cellIn = (rows: readonly string[]): { row: number; col: number } => {
    for (let row = 0; row < rows.length; row += 1) {
      const plain = stripTerminalSequences(rows[row]!)
      const at = plain.indexOf('Not now')
      if (at >= 0) return { row, col: visibleWidth(plain.slice(0, at)) }
    }
    assert.fail(`expected the Not now action:\n${rows.map(line => stripTerminalSequences(line)).join('\n')}`)
  }
  const eventAt = (type: 'press' | 'click', cell: { row: number; col: number }, width: number, height: number) => ({
    type,
    button: 'left' as const,
    x: cell.col,
    y: cell.row,
    screenX: cell.col,
    screenY: cell.row,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  })

  const live = makeOverlay()
  const same = live.render(68)
  const sameCell = cellIn(same)
  live.handleMouse(eventAt('press', sameCell, 68, same.length))
  live.render(68) // the press-triggered repaint: same painted geometry
  live.handleMouse(eventAt('click', sameCell, 68, same.length))
  assert.deepEqual(acts, ['dismiss'], 'a same-geometry repaint keeps the press live')
  acts.length = 0

  const resized = makeOverlay()
  const wide = resized.render(68)
  const pressCell = cellIn(wide)
  resized.handleMouse(eventAt('press', pressCell, 68, wide.length))
  const narrow = resized.render(56)
  const narrowCell = cellIn(narrow)
  assert.deepEqual(narrowCell, pressCell, 'the same hit cell is painted after the width change')
  resized.handleMouse(eventAt('click', narrowCell, 56, narrow.length))
  assert.deepEqual(acts, [], 'a painted geometry change retires the held press')
})

test('approve Allow stays clickable when the press-triggered repaint happens before release', async () => {
  const port = fakePort({ describe: async () => installable() })
  const blockedView = cardView([proposal()], { [CARD_ID]: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }) })
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port, view: blockedView })
  await waitForText(vt, 'Allow scripts & install · Not now')
  const open = findCell(vt, 'Allow scripts & install')
  assert.ok(open !== undefined)
  pressAt(vt, open.row, open.col)
  await vt.waitForRender()
  releaseAt(vt, open.row, open.col)
  await waitForText(vt, 'Approve build scripts')
  const allow = findExactLine(vt, 'Allow')
  assert.ok(allow !== undefined, `Allow must be painted:\n${plainView(vt)}`)
  pressAt(vt, allow.row, allow.col)
  await vt.waitForRender()
  releaseAt(vt, allow.row, allow.col)
  await vt.waitForRender()
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'approve']],
    'the security-relevant Allow control remains pointer-activatable after the press repaint')
})

test('a pure fence answer paints only the Action Card tail without an empty bullet row', async () => {
  const port = fakePort()
  const { vt } = mount({ columns: 80, rows: 24, fullscreen: true, port: port.port, text: actionCardText() })
  await waitForText(vt, 'Enable · Not now')
  const lines = plainLines(vt)
  const cardRow = lines.findIndex(line => line.includes('Action card · official'))
  assert.ok(cardRow >= 0)
  assert.equal(lines.some(line => line.trim() === '●'), false, `no isolated empty bullet row:\n${lines.join('\n')}`)
  assert.equal(plainView(vt).includes('action-card'), false)
})

test('Allow scripts & install always opens Approve Confirmation; Cancel/Allow keys and mouse dispatch once while in-flight locks', async () => {
  const pending = deferred<ActionCardResult>()
  const port = fakePort({ describe: async () => installable(), act: async () => pending.promise })
  const blockedView = cardView([proposal()], { [CARD_ID]: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }) })
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port, view: blockedView })
  await waitForText(vt, 'Allow scripts & install · Not now')

  await clickText(vt, 'Allow scripts & install')
  await waitForText(vt, 'Approve build scripts')
  const overlay = plainView(vt)
  assert.match(overlay, /pkg-a/u)
  assert.match(overlay, /pkg-b/u)
  assert.match(overlay, /install scripts/iu)
  assert.equal(port.acts().length, 0, 'opening confirmation never dispatches approve')

  // Default focus is Cancel: a bare Enter cancels without any Host call.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Approve build scripts'), false)
  assert.equal(port.acts().length, 0)

  // Reopen with the mouse and explicitly switch to Allow, then Enter.
  await clickText(vt, 'Allow scripts & install')
  await waitForText(vt, 'Approve build scripts')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'approve']])
  // In-flight lock: repeat Enter and a mouse click on Allow do nothing.
  vt.sendInput('\r')
  await vt.waitForRender()
  const allowCell = findExactLine(vt, 'Allow')
  assert.ok(allowCell !== undefined, `Allow option must stay painted while in-flight:\n${plainView(vt)}`)
  pressAt(vt, allowCell.row, allowCell.col)
  releaseAt(vt, allowCell.row, allowCell.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 1, 'in-flight confirmation never duplicates approve')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Approve build scripts'), false, 'Esc closes the overlay while the Host owns the request')

  const outcome = deferred<ActionCardResult>()
  pending.resolve({ status: 'accepted' })
  await vt.waitForRender()
  app.dispose()
  startedApps.delete(app)
  const mousePort = fakePort({ describe: async () => installable(), act: async () => outcome.promise })
  const second = mount({ columns: 100, rows: 30, fullscreen: true, port: mousePort.port, view: blockedView })
  await waitForText(second.vt, 'Allow scripts & install · Not now')
  await clickText(second.vt, 'Allow scripts & install')
  await waitForText(second.vt, 'Approve build scripts')
  const allowButton = findExactLine(second.vt, 'Allow')
  assert.ok(allowButton !== undefined)
  pressAt(second.vt, allowButton.row, allowButton.col)
  releaseAt(second.vt, allowButton.row, allowButton.col)
  await second.vt.waitForRender()
  assert.deepEqual(mousePort.acts().map(call => call.verb), ['approve'])
  outcome.resolve({ status: 'accepted' })
  await second.vt.waitForRender()
  second.app.dispose()
  startedApps.delete(second.app)

  // `/card enable` on a build-blocked card never silently enables it either.
  const commandPort = fakePort({ describe: async () => installable() })
  const third = mount({ columns: 100, rows: 30, fullscreen: false, port: commandPort.port, view: blockedView })
  await waitForText(third.vt, 'Action card · official · /card')
  const result = await third.app.runActionCardCommand({ kind: 'enable', cardId: CARD_ID })
  assert.equal(result.kind, 'success')
  await waitForText(third.vt, 'Approve build scripts')
  assert.equal(commandPort.acts().length, 0)
})

test('Fullscreen Action Card secondary Not now dispatches its own verb after every primary action', async () => {
  const enabledPort = fakePort()
  const enabled = mount({ columns: 100, rows: 30, fullscreen: true, port: enabledPort.port })
  await waitForText(enabled.vt, 'Enable · Not now')
  await clickText(enabled.vt, 'Not now')
  assert.deepEqual(enabledPort.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'dismiss']])
  enabled.app.dispose()
  startedApps.delete(enabled.app)

  const blockedPort = fakePort({ describe: async () => installable() })
  const blocked = mount({
    columns: 100,
    rows: 30,
    fullscreen: true,
    port: blockedPort.port,
    view: cardView([proposal()], { [CARD_ID]: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }) }),
  })
  await waitForText(blocked.vt, 'Allow scripts & install · Not now')
  await clickText(blocked.vt, 'Not now')
  assert.deepEqual(blockedPort.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'dismiss']])
  assert.ok(!plainView(blocked.vt).includes('Approve build scripts'), 'Not now must not open or dispatch the primary approve action')
})

test('Approve confirmation requires the complete risk and build list before pointer or Enter can approve at 80x10', async () => {
  const port = fakePort({ describe: async () => installable() })
  const blockedView = cardView([proposal()], { [CARD_ID]: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }) })
  const { vt, app } = mount({ columns: 80, rows: 10, fullscreen: true, port: port.port, view: blockedView })
  await waitForText(vt, 'Allow scripts & install · Not now')
  await clickText(vt, 'Allow scripts & install')
  await waitForText(vt, 'Approve build scripts')
  const frames: string[] = [plainView(vt)]

  const allowBefore = findExactLine(vt, 'Allow')
  assert.ok(allowBefore !== undefined, `Allow row must be painted:\n${plainView(vt)}`)
  pressAt(vt, allowBefore.row, allowBefore.col)
  releaseAt(vt, allowBefore.row, allowBefore.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'a painted Allow row before evidence must not have a hit target')

  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'focusing Allow before seeing the complete risk and builds cannot approve')

  for (let step = 0; step < 20 && port.acts().length === 0; step += 1) {
    vt.sendInput('\x1b[6~')
    await vt.waitForRender()
    frames.push(plainView(vt))
  }
  const allFrames = frames.join('\n').replace(/\s+/gu, ' ')
  assert.match(allFrames, /Allow only packages you trust\./u, 'the complete risk sentence must have been painted')
  assert.match(allFrames, /pkg-a/u)
  assert.match(allFrames, /pkg-b/u)
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'approve']])
  app.dispose()
  startedApps.delete(app)
})

test('changing pendingBuilds revokes prior Approve evidence, focus and scroll position', async () => {
  const port = fakePort({ describe: async () => installable() })
  const blockedView = cardView([proposal()], { [CARD_ID]: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }) })
  const { vt, app } = mount({ columns: 80, rows: 10, fullscreen: true, port: port.port, view: blockedView })
  await waitForText(vt, 'Allow scripts & install · Not now')
  await clickText(vt, 'Allow scripts & install')
  await waitForText(vt, 'Approve build scripts')
  for (let step = 0; step < 12; step += 1) {
    vt.sendInput('\x1b[6~')
    await vt.waitForRender()
  }
  vt.sendInput('\x1b[B')
  await vt.waitForRender()

  app.setActionCardView(cardView([proposal()], {
    [CARD_ID]: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-c'] }),
  }), 'session-1')
  await waitForText(vt, 'Approve build scripts')
  const frames: string[] = [plainView(vt)]
  const allowBefore = findExactLine(vt, 'Allow')
  assert.ok(allowBefore !== undefined, `Allow row must remain painted after the update:\n${plainView(vt)}`)
  pressAt(vt, allowBefore.row, allowBefore.col)
  releaseAt(vt, allowBefore.row, allowBefore.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'old evidence must not authorize the updated build list')

  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'focus must restart on Cancel and incomplete new evidence cannot approve')

  for (let step = 0; step < 20 && port.acts().length === 0; step += 1) {
    vt.sendInput('\x1b[6~')
    await vt.waitForRender()
    frames.push(plainView(vt))
  }
  const allFrames = frames.join('\n').replace(/\s+/gu, ' ')
  assert.match(allFrames, /pkg-c/u)
  assert.match(allFrames, /Allow only packages you trust\./u)
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'approve']])
  app.dispose()
  startedApps.delete(app)
})

test('extension-owned Assistant keeps the Action Card tail and renderer switches retire stale action targets', async () => {
  const registry = new RendererRegistry()
  const port = fakePort()
  const { vt, app, messages, activities } = mount({
    columns: 100,
    rows: 30,
    fullscreen: true,
    port: port.port,
    renderers: registry,
    text: `Intro.\n\n${actionCardText()}\n\nOutro.`,
  })
  await waitForText(vt, 'Enable · Not now')
  const hostEnable = findCell(vt, 'Enable')
  assert.ok(hostEnable !== undefined)

  const viewText = (text: string): ExtensionView => ({ kind: 'text', spans: [{ text }] })
  const handle = registry.registerMessageRenderer({
    id: 'assistant-card-host',
    kind: 'assistant',
    render: () => viewText('EXTENSION CARD BODY\nLINE TWO\nLINE THREE\nLINE FOUR\nLINE FIVE\nLINE SIX'),
  }, 'plugin-owner')
  app.setTranscript(messages, activities)
  await waitForText(vt, 'LINE SIX')
  await waitForText(vt, 'Enable · Not now')
  const extensionFrame = plainView(vt)
  assert.equal(extensionFrame.split('Action card · official').length - 1, 1, 'extension ownership still renders exactly one tail')
  const extensionEnable = findCell(vt, 'Enable')
  assert.ok(extensionEnable !== undefined)
  assert.notEqual(extensionEnable.row, hostEnable.row, 'the renderer switch moved the painted action row')

  pressAt(vt, hostEnable.row, hostEnable.col)
  releaseAt(vt, hostEnable.row, hostEnable.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'the old Host action row must not remain a ghost hit on the extension card')
  await clickText(vt, 'Not now')
  assert.deepEqual(port.acts().map(call => [call.cardId, call.verb]), [[CARD_ID, 'dismiss']])

  handle.dispose()
  app.setTranscript(messages, activities)
  await waitForText(vt, 'Outro.')
  await waitForText(vt, 'Action card · official')
  assert.equal(plainView(vt).split('Action card · official').length - 1, 1)
  app.dispose()
  startedApps.delete(app)
})

test('extremely short overlay grants never overflow and never paint unbacked confirmation buttons', () => {
  const blockedModel = tailModel({
    decision: decision(CARD_ID, 'failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }),
    lookup: installable(),
  })
  const make = (view: 'details' | 'approve', maxRows: number) => {
    const actions: string[] = []
    const overlay = new ActionCardOverlay({
      initial: { view, cardId: CARD_ID },
      entries: () => [{ cardId: CARD_ID, viewModel: blockedModel }],
      act: (_cardId, verb) => { actions.push(verb) },
      retryLookup: () => {},
      openPlugins: () => {},
      close: () => {},
      requestRender: () => {},
    })
    overlay.setMaxRows(maxRows)
    return { overlay, actions }
  }
  for (const view of ['details', 'approve'] as const) {
    for (let cap = 0; cap <= 3; cap += 1) {
      const { overlay, actions } = make(view, cap)
      const rows = overlay.render(20).map(stripTerminalSequences)
      assert.ok(rows.length <= cap, `${view} cap ${cap} painted ${rows.length} rows`)
      if (view === 'approve' && cap > 0) {
        assert.equal(rows.some(row => row.includes('Cancel')), false)
        assert.equal(rows.some(row => row.trim() === 'Allow'), false)
      }
      if (view === 'details') {
        overlay.handleInput('\t')
        overlay.handleInput('\r')
        assert.deepEqual(actions, [], `details at cap ${cap} must not run an unpainted action`)
      }
    }
  }
  const tinyApprove = make('approve', 3)
  tinyApprove.overlay.handleInput('\x1b[B')
  tinyApprove.overlay.handleInput('\r')
  assert.deepEqual(tinyApprove.actions, [])
  const shortWithButtons = make('approve', 4)
  const rowCount = shortWithButtons.overlay.render(20).length
  assert.equal(rowCount, 4)
})

test('Details overlay scrolls with keys and wheel, consumes outside clicks, and publishes only the painted Esc span', async () => {
  const description = ['DESC-START', ...Array.from({ length: 24 }, (_, index) => `detail line ${index + 1}`), 'DESC-END'].join(' ')
  const port = fakePort({
    describe: async () => available({ description: { en: description } }),
  })
  const { vt, app } = mount({ columns: 80, rows: 10, fullscreen: true, port: port.port })
  await waitForText(vt, 'Enable · Not now')
  const before = plainView(vt)
  const opened = app.openActionCardOverlay({ view: 'details', cardId: CARD_ID })
  assert.equal(opened.kind, 'success')
  await waitForText(vt, '╭')
  const first = plainView(vt)
  assert.match(first, /Details/u)
  assert.ok(!first.includes('DESC-END'))

  // Home/End and wheel scroll the bounded body, not the transcript behind it.
  vt.sendInput('\x1b[6~')
  await vt.waitForRender()
  assert.notEqual(plainView(vt), first, 'PageDown scrolls the overlay body')
  vt.sendInput('\x1b[5~')
  await vt.waitForRender()
  assert.equal(plainView(vt), first, 'PageUp returns to the first body row')
  vt.sendInput('\x1b[F')
  await vt.waitForRender()
  assert.match(plainView(vt), /DESC-END/u)
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  assert.doesNotMatch(plainView(vt), /DESC-END/u)
  const frameCell = findCell(vt, '╭')
  assert.ok(frameCell !== undefined)
  const wheelX = frameCell.col + 5
  const wheelY = frameCell.row + 3
  vt.sendInput(`\x1b[<65;${wheelX + 1};${wheelY + 1}M`)
  await vt.waitForRender()
  assert.notEqual(plainView(vt), first, 'wheel moves the Details body')

  // Outside the frame is ignored: neither closes nor reaches the transcript.
  pressAt(vt, 0, 0)
  releaseAt(vt, 0, 0)
  await vt.waitForRender()
  assert.ok(plainView(vt).includes('╭'), 'outside click keeps the overlay open')

  // Footer Esc hit (and Back hit when nested) uses only the painted text span.
  const footLines = plainLines(vt)
  const footIndex = footLines.findIndex(line => line.includes('Close [Esc]'))
  assert.ok(footIndex >= 1, `expected Close [Esc] footer:\n${plainView(vt)}`)
  const footLine = footLines[footIndex]!
  const escCol = visibleWidth(footLine.slice(0, footLine.indexOf('Close [Esc]')))
  const optional = footLine.indexOf('↑↓ scroll')
  if (optional >= 0) {
    const optCol = visibleWidth(footLine.slice(0, optional))
    pressAt(vt, footIndex, optCol + 1)
    releaseAt(vt, footIndex, optCol + 1)
    await vt.waitForRender()
    assert.ok(plainView(vt).includes('╭'), 'non-Esc footer columns are inert')
  }
  // Tab/arrow moves the details action bar and Enter runs the selected verb.
  vt.sendInput('\t')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(port.acts().map(call => call.verb), ['dismiss'])
  pressAt(vt, footIndex, escCol)
  releaseAt(vt, footIndex, escCol)
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('╭'), false, 'painted Close [Esc] closes the overlay')
  assert.equal(plainView(vt), before, 'overlay keys, wheel and clicks never moved the underlying transcript')
  assert.ok(before.includes('DESC-START'))
})

test('the cards overlay lists newest unsettled first, scrolls End/Home/PgUp/PgDn, returns Back, and consumes wheel/outside clicks', async () => {
  const port = fakePort()
  const many = cardView(Array.from({ length: 6 }, (_, index) =>
    proposal({
      cardId: `card-${index + 1}` as ActionCardId,
      turn: index + 1,
      action: 'create_page',
      title: `Card ${index + 1}`,
    })))
  const { vt, app } = mount({ columns: 80, rows: 10, fullscreen: true, port: port.port })
  app.setActionCardView(many, 'session-1')
  await vt.waitForRender()
  assert.equal(app.openActionCardOverlay({ view: 'cards' }).kind, 'success')
  await waitForText(vt, 'Action cards')
  assert.match(plainView(vt), /> Card 6/u, 'newest unsettled card is selected first')
  vt.sendInput('\x1b[F')
  await vt.waitForRender()
  assert.match(plainView(vt), /> Card 1/u, 'End follows the selection into the scrolled cards list')
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  assert.match(plainView(vt), /> Card 6/u)
  vt.sendInput('\x1b[6~')
  await vt.waitForRender()
  assert.match(plainView(vt), /> Card 2/u, 'PageDown moves cards by the painted body rows')
  vt.sendInput('\x1b[5~')
  await vt.waitForRender()
  assert.match(plainView(vt), /> Card 6/u)
  // Enter opens actions with a nested Back [Esc] footer; Esc returns one level.
  vt.sendInput('\r')
  await waitForText(vt, 'Back [Esc]')
  assert.match(plainView(vt), /Not now/u)
  vt.sendInput('\x1b')
  await waitForText(vt, 'Close [Esc]')
  assert.ok(plainView(vt).includes('Action cards'))
  // Mouse: click a list row to open its actions, click painted Back, then Esc.
  const card5 = findCell(vt, 'Card 5')
  assert.ok(card5 !== undefined)
  pressAt(vt, card5.row, card5.col)
  releaseAt(vt, card5.row, card5.col)
  await waitForText(vt, 'Back [Esc]')
  assert.match(plainView(vt), /Card 5/u)
  await clickText(vt, 'Back [Esc]')
  await waitForText(vt, 'Action cards')
  assert.ok(plainView(vt).includes('╭'), 'Back returns to the cards list rather than closing')
  // A wheel revokes a held action-row press and never falls through.
  vt.sendInput('\r')
  await waitForText(vt, 'Back [Esc]')
  const notNow = findCell(vt, 'Not now')
  assert.ok(notNow !== undefined)
  pressAt(vt, notNow.row, notNow.col)
  vt.sendInput(`\x1b[<64;${notNow.col + 1};${notNow.row + 1}M`)
  await vt.waitForRender()
  releaseAt(vt, notNow.row, notNow.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'wheel cancellation revokes the held action press')
  // Outside click is ignored, and a background transcript action cannot leak.
  pressAt(vt, 0, 0)
  releaseAt(vt, 0, 0)
  await vt.waitForRender()
  assert.ok(plainView(vt).includes('╭'))
  vt.sendInput('\x1b')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('╭'), false)
})

test('outside clicks on the modal cards overlay never reach a visible transcript Action Card action', async () => {
  const port = fakePort()
  const { vt, app } = mount({ columns: 120, rows: 40, fullscreen: true, port: port.port })
  await waitForText(vt, 'Enable · Not now')
  assert.equal(app.openActionCardOverlay({ view: 'cards' }).kind, 'success')
  await waitForText(vt, 'Details')
  const enable = findCell(vt, 'Enable')
  assert.ok(enable !== undefined)
  pressAt(vt, enable.row, enable.col)
  releaseAt(vt, enable.row, enable.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'the visible background action is behind the modal')
  assert.ok(plainView(vt).includes('╭'), 'the overlay stays mounted')
})

test('Connect and the Details plugin shortcut invoke the injected Settings Plugins opener', async () => {
  const port = fakePort({ describe: async () => available({ enabled: true, connector: true }) })
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port })
  await waitForText(vt, 'Connect')
  let opened = 0
  app.setActionCardPluginOpener(() => {
    opened += 1
    return { kind: 'success' }
  })
  await clickText(vt, 'Connect')
  assert.equal(opened, 1)
  assert.equal(port.acts().length, 0, 'Connect navigates to Settings and never dispatches a card act')
  assert.equal(app.openActionCardOverlay({ view: 'details', cardId: CARD_ID }).kind, 'success')
  await waitForText(vt, 'Open Settings → Plugins')
  const shortcut = findCell(vt, 'Open Settings → Plugins')
  assert.ok(shortcut !== undefined)
  pressAt(vt, shortcut.row, shortcut.col)
  releaseAt(vt, shortcut.row, shortcut.col)
  await vt.waitForRender()
  assert.equal(opened, 2)
  assert.equal(plainView(vt).includes('╭'), false, 'the overlay closes before the Settings workspace opens')
})

test('/card command registration parses the closed subcommand set and routes to the mounted surface', async () => {
  const port = fakePort()
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port })
  await waitForText(vt, 'Enable · Not now')
  const definitions: Array<{ name: string; handler(invocation: { rawInput: string }): Promise<unknown> }> = []
  const commandRegistry = createClientCommandRegistry(parseCommand)
  registerActionCardsCommand({
    app,
    openPluginsWorkspace: () => ({ kind: 'success' }),
    registerTuiCommand: (definition) => {
      definitions.push(definition as never)
      commandRegistry.register({
        name: definition.name,
        description: definition.description,
        ...(definition.input === undefined ? {} : { input: definition.input }),
        handler: definition.handler,
      })
    },
  })
  const card = definitions.find(definition => definition.name === 'card')
  assert.ok(card !== undefined)
  assert.equal(
    commandRegistry.claimsLine(parseCommand('/card details')),
    true,
    'an argued /card line must be claimed by the Client command registry',
  )
  assert.deepEqual(await card.handler({ rawInput: '' }), { kind: 'success' })
  await waitForText(vt, 'Enable')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal((await card.handler({ rawInput: 'details' }) as { kind: string }).kind, 'success')
  await waitForText(vt, 'Close [Esc]')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal((await card.handler({ rawInput: 'nonsense' }) as { kind: string }).kind, 'error')
  assert.equal((await card.handler({ rawInput: 'details a b' }) as { kind: string }).kind, 'error')
  assert.equal((await card.handler({ rawInput: 'enable  ' }) as { kind: string }).kind, 'success')
})

test('a blocking approval sheet suppresses transcript Action Card pointer gestures', async () => {
  const port = fakePort()
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port })
  await waitForText(vt, 'Enable · Not now')
  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'modal blocking probe' })
  await vt.waitForRender()
  const cell = findCell(vt, 'Enable')
  assert.ok(cell !== undefined)
  pressAt(vt, cell.row, cell.col)
  releaseAt(vt, cell.row, cell.col)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0, 'no Action Card RPC while the approval sheet owns the modality')
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')
  assert.equal(port.acts().length, 0)
})

test('a blocking question flow suppresses transcript Action Card pointer gestures', async () => {
  const port = fakePort()
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true, port: port.port })
  await waitForText(vt, 'Enable · Not now')
  const question = app.askQuestions([{
    id: 'q1',
    question: 'Modal Action Card probe?',
    options: [{ label: 'Continue' }],
  }])
  await waitForText(vt, 'Modal Action Card probe?')
  const cell = findCell(vt, 'Enable')
  if (cell !== undefined) {
    pressAt(vt, cell.row, cell.col)
    releaseAt(vt, cell.row, cell.col)
    await vt.waitForRender()
  }
  assert.equal(port.acts().length, 0, 'no Action Card RPC while the Question owns the modal front')
  vt.sendInput('\x1b')
  await assert.rejects(question, /cancelled/u)
  assert.equal(port.acts().length, 0)
})

test('/copy strips action-card fences from the last assistant message', async () => {
  const copied: string[] = []
  const definitions: Array<{ name: string; handler(invocation: unknown): unknown }> = []
  const commands = createArtifactsCommands({
    runner: {
      app: undefined,
      requireLiveSessionScope: async () => ({}),
      lastAssistantText: async () => `Copy this paragraph.\n\n${actionCardText()}\n\nAnd this one.`,
      copyToClipboard: async (text: string) => { copied.push(text); return true },
      isSessionScopeCurrent: () => true,
      signal: new AbortController().signal,
    },
    app: undefined,
    composer: () => undefined,
    registerOne: (definition: { name: string; handler(invocation: unknown): unknown }) => { definitions.push(definition) },
    registerTuiCommand: () => {},
    detach: () => {},
    notifyOutcome: () => {},
  } as never)
  commands.registerCopy()
  const definition = definitions.find(candidate => candidate.name === 'copy')
  assert.ok(definition !== undefined)
  assert.deepEqual(await definition.handler({ rawInput: '' }), { kind: 'success', text: 'copied last assistant message' })
  assert.deepEqual(copied, ['Copy this paragraph.\n\nAnd this one.'])
  assert.ok(!copied[0]!.includes('action-card'))

  const empty = createArtifactsCommands({
    runner: {
      app: undefined,
      requireLiveSessionScope: async () => ({}),
      lastAssistantText: async () => actionCardText(),
      copyToClipboard: async () => { throw new Error('must not copy an empty projection') },
      isSessionScopeCurrent: () => true,
      signal: new AbortController().signal,
    },
    app: undefined,
    composer: () => undefined,
    registerOne: (definition: { name: string; handler(invocation: unknown): unknown }) => { definitions.push(definition) },
    registerTuiCommand: () => {},
    detach: () => {},
    notifyOutcome: () => {},
  } as never)
  definitions.length = 0
  empty.registerCopy()
  assert.deepEqual(
    await definitions.find(candidate => candidate.name === 'copy')!.handler({ rawInput: '' }),
    { kind: 'error', text: 'last assistant message has no text' },
  )
})

test('session switch, viewer entry and reset discard stale Action Card lookups', async () => {
  const firstLookup = deferred<RecommendationDetails | undefined>()
  const secondLookup = deferred<RecommendationDetails | undefined>()
  let calls = 0
  const port = fakePort({
    describe: async () => {
      calls += 1
      return calls === 1 ? firstLookup.promise : secondLookup.promise
    },
  })
  const first = fixture(actionCardText(), 1, 'assistant-1')
  const second = fixture(actionCardText({ title: 'Second Session' }), 1, 'assistant-2')
  const firstView = cardView([proposal({ cardId: 'assistant-1' as ActionCardId })])
  const secondView = cardView([proposal({ cardId: 'assistant-2' as ActionCardId, title: 'Second Session' })])
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: false, port: port.port, view: firstView })
  await vt.waitForRender()
  assert.equal(calls, 1, 'the first render starts exactly one lookup')

  // Viewer entry hides all Action Card controls and invalidates the lookup.
  app.setViewerMode({ parentSessionId: 'session-main', childSessionId: 'child-1', label: 'child', mode: 'one-shot', activity: 'inactive' })
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Action card'), false, 'subagent viewer paints no Action Card tail')
  firstLookup.resolve(available({ title: { en: 'OLD TITLE' } }))
  await vt.waitForRender()
  app.setViewerMode(undefined)
  app.setTranscript(first.messages, first.activities)
  await vt.waitForRender()
  assert.equal(port.acts().length, 0)
  // A fresh session publication for session-2 cannot receive the stale first lookup result.
  app.clearSessionOverrides()
  app.setActionCardView(secondView, 'session-2')
  app.setTranscript(second.messages, second.activities)
  await vt.waitForRender()
  assert.ok(calls >= 2, 'new session materialization starts its own lookup')
  const details = await app.runActionCardCommand({ kind: 'details', cardId: 'assistant-2' as ActionCardId })
  assert.equal(details.kind, 'success')
  await waitForText(vt, 'Second Session')
  secondLookup.resolve(installable('Second Plugin', 'New session details'))
  await vt.waitForRender()

  app.resetActionCards()
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Action card'), false, 'reset clears the projection')
})
