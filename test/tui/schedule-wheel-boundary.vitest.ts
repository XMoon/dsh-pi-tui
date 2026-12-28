/**
 * PR-4 R3 boundary control: a zero-effect wheel must keep the legitimate
 * same-cell press (the wheel only retires a gesture when the pointed pane's
 * viewport really moved). Kept in its own file/process so the SGR input route
 * is not affected by the large schedule matrix' preceding tests.
 *
 * @module @xmoon76/dsh-pi-tui/schedule-wheel-boundary.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import type { ScheduleCatalogEntry } from '../../src/app/schedule/presentation.ts'
import { ScheduleWorkspaceController } from '../../src/app/schedule/workspace-controller.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import type { SessionReader } from '../../src/runtime/session-reader-port.ts'
import type { SchedulePort } from '../../src/runtime/schedule-port.ts'

const task = (overrides: { readonly id: string; readonly title: string }): ScheduleCatalogEntry => ({
  id: overrides.id,
  title: overrides.title,
  kind: 'daily',
  time: '09:00:00',
  timeZone: 'Asia/Shanghai',
  scheduledAt: '2026-06-01T09:00:00.000Z',
  prompt: 'prompt',
  target: { kind: 'session', sessionId: 'session-target' },
  involvedSessionIds: [],
  status: 'active',
  updatedAt: '2026-06-01T08:00:00.000Z',
} as unknown as ScheduleCatalogEntry)

const sessionReader: SessionReader = {
  list: async () => [],
  projectionBatch: async () => new Map(),
  searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } as const },
  blank: () => undefined,
  measureContext: () => undefined,
  turnOutline: () => undefined,
  sessionStatus: () => undefined,
}

async function mount(rows: readonly ScheduleCatalogEntry[]) {
  const port: SchedulePort = {
    async catalog() { return rows },
    async list() { return { items: [...rows], shown: rows.length, total: rows.length, limit: 100, offset: 0 } },
    async view(request) { return rows.find(row => row.id === request.id) ?? { id: request.id, code: 'schedule_not_found' } },
    async history(request) { return { id: request.id, code: 'schedule_not_found' } },
    async deliveryLimits() { return { newSessionIntervalSeconds: 60 } },
    async create() { throw new Error('unexpected create') },
    async edit() { throw new Error('unexpected edit') },
    async run() { throw new Error('unexpected run') },
    async deleteInactive() { throw new Error('unexpected delete') },
    onChanged() { return () => {} },
  }
  const owned: Promise<void>[] = []
  const controller = new ScheduleWorkspaceController({
    port,
    sessionReader,
    runOwned: (_label, task) => { owned.push(task()) },
    captureSessionSwitch: () => async () => ({ kind: 'failed', message: 'unused' }),
    closeWorkspace: () => {},
  })
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  const handle = app.openScheduleWorkspace({
    snapshot: () => controller.snapshot(),
    dispatch: intent => { controller.dispatch(intent) },
    onClose: () => controller.dispose(),
  })
  const unsubscribe = controller.subscribe(() => handle.update(controller.snapshot()))
  const paint = async () => {
    while (owned.length > 0) await owned.shift()
    await vt.waitForRender()
  }
  const dispose = () => {
    unsubscribe()
    app.dispose()
    controller.dispose()
  }
  try {
    controller.open()
    await paint()
    return { controller, vt, paint, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

test('a zero-effect boundary wheel keeps the legitimate same-cell list press', async () => {
  const { controller, vt, paint, dispose } = await mount([task({ id: 'task-alpha', title: 'Alpha report' })])
  try {
    const rows = (): string[] => vt.getViewport().map(stripTerminalSequences)
    const row = rows().findIndex(line => line.includes('Alpha report'))
    assert.ok(row >= 0, `the list row is painted:\n${rows().join('\n')}`)
    const column = rows()[row]!.indexOf('Alpha report')
    const press = (): void => { vt.sendInput(`\x1b[<0;${column + 1};${row + 1}M`) }
    const release = (): void => { vt.sendInput(`\x1b[<0;${column + 1};${row + 1}m`) }
    press()
    await paint()
    const beforeWheel = rows().join('\n')
    vt.sendInput(`\x1b[<64;6;${Math.min(row + 2, rows().length - 2)}M`)
    await paint()
    assert.equal(rows().join('\n'), beforeWheel, 'the top-boundary wheel changed nothing')
    release()
    await paint()
    assert.equal(controller.snapshot().mode, 'detail', 'a zero-effect wheel keeps the legitimate same-cell row press')
  } finally {
    dispose()
  }
})

test('boundary/no-op wheels keep the legitimate press in the other modes too (no over-retirement)', async () => {
  // A longer list + a help page long enough to scroll + an editor whose caret
  // sits at the end (the caret-follow reveal clamps every wheel back): in all
  // three the wheel changes the raw offset but the PAINTED window stays put.
  const rows = Array.from({ length: 40 }, (_, index) => ({
    ...task({ id: `task-${index}`, title: `Task ${String(index).padStart(2, '0')}` }),
    prompt: Array.from({ length: 60 }, (_, line) => `caret proof line ${String(line).padStart(2, '0')}`).join('\n'),
  }))
  const { controller, vt, paint, dispose } = await mount(rows)
  try {
    const rowsOf = (): string[] => vt.getViewport().map(stripTerminalSequences)
    const window = (pattern: RegExp): string => rowsOf().map(line => pattern.exec(line)?.[1]).filter((v): v is string => v !== undefined).join(',')
    const press = (row: number, col: number): void => { vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`) }
    const release = (row: number, col: number): void => { vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`) }
    const wheel = (row: number, col: number): void => { vt.sendInput(`\x1b[<65;${col + 1};${row + 1}M`) }

    // ── List at the BOTTOM: wheel-down is clamped (the window cannot move) ──
    for (let step = 0; step < 80; step += 1) vt.sendInput(`\x1b[<65;6;10M`)
    await paint()
    const listWindow = window(/Task (\d{2})/)
    const listRow = rowsOf().findIndex(line => /Task \d{2}/.test(line))
    const listCol = rowsOf()[listRow]!.indexOf('Task ')
    const selected = /Task (\d{2})/.exec(rowsOf()[listRow]!)?.[1]
    assert.ok(selected !== undefined)
    // Press a visible task row, then a bottom-boundary wheel, then release.
    press(listRow, listCol + 2)
    wheel(listRow + 2, 6)
    await paint()
    assert.equal(window(/Task (\d{2})/), listWindow, 'the bottom-boundary list wheel left the painted list window unchanged')
    release(listRow, listCol + 2)
    await paint()
    assert.equal(controller.snapshot().mode, 'detail', 'a clamped bottom-boundary list wheel keeps the legitimate row press')
    assert.equal(controller.snapshot().detail?.id, `task-${Number(selected)}`, 'the actual pressed row opens its own detail')

    // ── Help at the BOTTOM: the down wheel is clamped ──
    vt.sendInput('\x1b')
    await paint()
    vt.sendInput('\t')
    await paint()
    vt.sendInput('?')
    await paint()
    for (let step = 0; step < 80; step += 1) vt.sendInput(`\x1b[<65;20;10M`)
    await paint()
    const helpRow = rowsOf().findIndex(line => line.includes('Esc close help'))
    const helpCol = rowsOf()[helpRow]!.indexOf('Esc close help')
    const beforeHelp = rowsOf().join('\n')
    press(helpRow, helpCol)
    wheel(Math.max(2, helpRow - 2), 20)
    await paint()
    assert.equal(rowsOf().join('\n'), beforeHelp, 'the bottom-boundary help wheel left the painted Help page unchanged')
    release(helpRow, helpCol)
    await paint()
    assert.notEqual(controller.snapshot().mode, 'help', 'a clamped bottom-boundary help wheel keeps the legitimate close-help press')

    // ── RAW Editor: caret at the end, the reveal clamps every wheel back ──
    vt.sendInput('\r')
    await paint()
    vt.sendInput('e')
    await paint()
    assert.equal(controller.snapshot().mode, 'editor', 'the editor page is open')
    // Tab from Title to the Instruction RAW textarea, then walk the caret to
    // the LAST line: the caret-follow reveal anchors the window on that line.
    vt.sendInput('\t')
    await paint()
    for (let step = 0; step < 60; step += 1) vt.sendInput('\x1b[B')
    await paint()
    assert.ok(rowsOf().some(line => line.includes('caret proof line 59')), 'the caret-follow window is anchored on the last line')
    const escRow = rowsOf().findIndex(line => line.includes('Esc back'))
    const escCol = rowsOf()[escRow]!.indexOf('Esc back')
    const beforeEditor = rowsOf().join('\n')
    press(escRow, escCol)
    // The bottom caret makes a wheel-UP window move get revealed back to the
    // caret: the painted window must not change, so the press stays valid.
    vt.sendInput(`\x1b[<64;30;${Math.max(2, escRow - 2)}M`)
    await paint()
    assert.equal(rowsOf().join('\n'), beforeEditor, 'the caret-reveal-clamped wheel left the painted editor window unchanged')
    release(escRow, escCol)
    await paint()
    assert.notEqual(controller.snapshot().mode, 'editor', 'a caret-reveal-clamped wheel keeps the legitimate Esc-back press')
  } finally {
    dispose()
  }
})
