import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import { createRenderingHarness } from '../support/rendering-harness.ts'

const { startApp, startAppWithWrites, viewport, clickCell, disposeStartedApps } = createRenderingHarness()
afterEach(() => {
  vi.restoreAllMocks()
  disposeStartedApps()
})

const todos = (count: number) => Array.from({ length: count }, (_, i) => ({
  content: `todo item ${i}`,
  status: i % 3 === 0 ? 'in_progress' as const : i % 3 === 1 ? 'pending' as const : 'completed' as const,
}))

test('keyboard Todo disclosure follows ordered rows and the live width/height grant', async () => {
  const { vt, app } = startApp(120, 24)
  app.setTodoSummary(todos(8))
  assert.ok(!(await viewport(vt)).includes('Todo'), 'summary is the default')
  vt.sendInput('\x14')
  await viewport(vt)
  app.setFullscreen(true)
  let view = await viewport(vt)
  assert.ok(view.includes('● todo item 0') && view.includes('○ todo item 4'), 'active rows precede pending rows')
  assert.ok(!view.includes('todo item 7'), 'sixth ordered item is outside the normal cap')
  const border = () => {
    const rows = vt.getViewport()
    const title = rows.findIndex(row => row.includes('Todo'))
    assert.ok(title > 0)
    return visibleWidth(rows[title - 1]!)
  }
  assert.equal(border(), 120)
  vt.resize(40, 17)
  view = await viewport(vt)
  assert.equal(border(), 40)
  assert.ok(view.includes('todo item 4'))
  vt.resize(40, 16)
  view = await viewport(vt)
  assert.ok(view.includes('todo item 6') && !view.includes('todo item 1'), 'the short cap follows height, not width')
  vt.resize(120, 24)
  view = await viewport(vt)
  assert.equal(border(), 120)
  assert.ok(view.includes('todo item 4') && !view.includes('todo item 7'))
  assert.equal(app.toggleTodoExpanded(), true)
  assert.ok((await viewport(vt)).includes('✓ todo item 5'), 'full disclosure includes the completed rows')
  vt.resize(80, 16)
  await viewport(vt)
  assert.equal(app.isTodoPanelExpanded(), true, 'a real full state survives while there is overflow')
  app.setTodoSummary(todos(4))
  await viewport(vt)
  vt.resize(80, 24)
  view = await viewport(vt)
  assert.equal(app.isTodoPanelExpanded(), false, 'a larger grant normalizes the redundant full state')
  assert.ok(view.includes('todo item 2'))
  app.setTodoSummary(todos(6))
  assert.equal(app.toggleTodoExpanded(), true)
  await viewport(vt)
  app.setTodoSummary(todos(5))
  assert.equal(app.isTodoPanelExpanded(), false, 'a shrinking list normalizes the redundant state too')
  vt.sendInput('\x14')
  assert.ok(!(await viewport(vt)).includes('Todo'))
})

test('fullscreen Todo mouse disclosure coalesces a rapid pair and admits a new gesture after the time boundary', async () => {
  const { vt, app } = startApp(80, 24)
  app.setTodoSummary(todos(6))
  app.setFullscreen(true)
  await viewport(vt)
  const row = (needle: string) => {
    const y = vt.getViewport().findIndex(line => line.includes(needle))
    assert.ok(y >= 0, `painted row missing: ${needle}`)
    return y
  }
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const dockY = row('☑')
  clickCell(vt, 19, dockY)
  let view = await viewport(vt)
  assert.ok(app.isTodoPanelVisible() && !app.isTodoPanelExpanded())
  assert.ok(!view.includes('todo item 5'))
  clickCell(vt, 19, dockY)
  await viewport(vt)
  assert.ok(app.isTodoPanelVisible() && !app.isTodoPanelExpanded(), 'the immediate same-cell pair is one gesture')
  now += 501
  clickCell(vt, 29, row('todo item 0'))
  view = await viewport(vt)
  assert.ok(app.isTodoPanelExpanded() && view.includes('todo item 5'), 'a later intentional click expands')
  // A different target also resets the coalescing family without a timer.
  clickCell(vt, 39, 0)
  await viewport(vt)
  clickCell(vt, 29, row('todo item 0'))
  await viewport(vt)
  assert.ok(!app.isTodoPanelVisible() && !app.isTodoPanelExpanded(), 'the full state closes')

  app.setTodoSummary(todos(5))
  await viewport(vt)
  now += 501
  clickCell(vt, 19, row('☑'))
  view = await viewport(vt)
  assert.ok(app.isTodoPanelVisible() && view.includes('todo item 2'))
  assert.equal(app.toggleTodoExpanded(), false, 'five items have no distinct full state')
  now += 501
  clickCell(vt, 29, row('todo item 0'))
  await viewport(vt)
  assert.ok(!app.isTodoPanelVisible() && !app.isTodoPanelExpanded(), 'the fitting list closes directly')
  app.setTodoSummary([])
  app.toggleTodoPanel()
  await viewport(vt)
  now += 501
  clickCell(vt, 19, row('Todo'))
  await viewport(vt)
  assert.ok(!app.isTodoPanelVisible() && !app.isTodoPanelExpanded(), 'the empty panel also closes directly')
})

test('a stale Todo press cannot transfer to a different painted surface or Session; the new subject accepts a fresh click', async () => {
  const { vt, app } = startApp(80, 24)
  app.setTodoSummary(todos(9))
  app.setFullscreen(true)
  await viewport(vt)
  const dockY = vt.getViewport().findIndex(row => row.includes('☑'))
  assert.ok(dockY >= 0)
  const press = () => vt.sendInput(`\x1b[<0;20;${dockY + 1}M`)
  const release = () => vt.sendInput(`\x1b[<0;20;${dockY + 1}m`)
  press()
  vt.sendInput('\x14')
  await viewport(vt)
  assert.ok(vt.getViewport()[dockY]?.includes('todo item'), 'the old dock cell is now a panel row')
  release()
  await viewport(vt)
  assert.ok(app.isTodoPanelVisible() && !app.isTodoPanelExpanded())
  vt.sendInput('\x14')
  await viewport(vt)
  press()
  app.clearSessionOverrides()
  app.setTodoSummary(todos(9))
  await viewport(vt)
  release()
  await viewport(vt)
  assert.equal(app.isTodoPanelVisible(), false, 'the subject switch retires the old press')
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  clickCell(vt, 29, dockY)
  await viewport(vt)
  assert.equal(app.isTodoPanelVisible(), true, 'the new subject has a real clickable dock')
  // The just-completed click armed the 500ms window in the old subject.
  // Keep the next gesture inside it regardless of rendering wall-clock time.
  app.clearSessionOverrides()
  app.setTodoSummary(todos(9))
  vt.sendInput('\x14')
  await viewport(vt)
  assert.equal(app.isTodoPanelVisible(), false, 'the panel is closed before the fresh gesture')
  const newDockY = vt.getViewport().findIndex(row => row.includes('☑'))
  assert.ok(newDockY >= 0, 'the new subject paints its clickable dock')
  clock.mockReturnValue(now + 100)
  clickCell(vt, 39, newDockY)
  await viewport(vt)
  assert.equal(app.isTodoPanelVisible(), true, 'the new subject never inherits the old coalescing window')
})

test('a tiny fullscreen clips Todo hit geometry to the real visible rows', async () => {
  const { vt, app } = startApp(80, 6)
  app.setTodoSummary(todos(3))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await viewport(vt)
  clickCell(vt, 39, 0)
  await viewport(vt)
  assert.equal(app.isTodoPanelVisible(), false, 'the clamped visible row closes the fitting list')
  app.toggleTodoPanel()
  await viewport(vt)
  clickCell(vt, 39, 5)
  await viewport(vt)
  assert.equal(app.isTodoPanelVisible(), true, 'the footer/editor are not Todo targets')
})

test('a read-only Todo click outside the active Question frame preserves the response owner', async () => {
  const { vt, app } = startApp(100, 24)
  app.setTodoSummary(todos(3))
  app.setFullscreen(true)
  await viewport(vt)
  const answer = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  const cancelled = assert.rejects(answer, /cancelled/)
  assert.ok((await viewport(vt)).includes('Proceed?'))
  const dockY = vt.getViewport().findIndex(row => row.includes('☑'))
  assert.ok(dockY >= 0)
  clickCell(vt, 10, dockY)
  assert.ok((await viewport(vt)).includes('Proceed?'))
  assert.equal(app.isTodoPanelVisible(), true)
  vt.sendInput('\x1b')
  await cancelled
})

test('hostile Todo content is safe in both the summary and the disclosed list', async () => {
  const { vt, app, writes } = startAppWithWrites()
  app.setTodoSummary([{ content: 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jtask', status: 'in_progress' }])
  assert.match(await viewport(vt), /evil/)
  vt.sendInput('\x14')
  assert.match(await viewport(vt), /evil/)
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'))
  assert.ok(!stream.includes('\u009b'))
})

test('the fallback todo dock keeps the full safe summary and reveals more at wider widths', async () => {
  const { vt, app } = startApp(80, 24)
  await vt.waitForRender()
  const content = `${'A'.repeat(50)}MARK-A${'B'.repeat(30)}MARK-B${'C'.repeat(30)}MARK-C${'D'.repeat(40)}END`
  app.setTodoSummary([{ content, status: 'in_progress' }])
  await vt.waitForRender()

  const dockRows = (): string[] => vt.getViewport().filter(row => row.includes('☑'))
  let line = dockRows()[0]
  assert.ok(line !== undefined, `the todo dock row is missing:\n${vt.getViewport().join('\n')}`)
  assert.ok(line.includes('MARK-A'), `the 80-column dock must show content past the old 40-char cut:\n${line}`)
  assert.ok(!line.includes('MARK-B'), `the 80-column dock must still end at the live width:\n${line}`)
  assert.ok(visibleWidth(line.trimEnd()) <= 80, `the dock row exceeded 80 cells:\n${line}`)

  vt.resize(160, 24)
  await vt.waitForRender()
  line = dockRows()[0]!
  assert.ok(line.includes('MARK-C'), `the 160-column terminal must reveal a farther tail:\n${line}`)
  assert.ok(!line.includes('END'), `the 160-column dock still truncates its overflow:\n${line}`)
  assert.ok(visibleWidth(line.trimEnd()) <= 160, `the dock row exceeded 160 cells:\n${line}`)

  vt.resize(44, 24)
  await vt.waitForRender()
  line = dockRows()[0]!
  assert.equal(dockRows().length, 1, `a narrow dock is exactly one physical row:\n${vt.getViewport().join('\n')}`)
  assert.ok(line.includes('…'), `a narrow dock marks its truncation:\n${line}`)
  assert.ok(visibleWidth(line.trimEnd()) <= 44, `the narrow dock exceeded 44 cells:\n${line}`)

  vt.resize(160, 24)
  await vt.waitForRender()
  line = dockRows()[0]!
  assert.ok(line.includes('MARK-C'), `widening again must recover the longer summary:\n${line}`)

  // A tab/CR/LF-bearing, CJK+emoji summary folds onto ONE physical row.
  app.setTodoSummary([{ content: '多行\t第一段\r\n第二段 🚀', status: 'in_progress' }])
  await vt.waitForRender()
  assert.equal(dockRows().length, 1, `a multiline summary must never become a second dock row:\n${vt.getViewport().join('\n')}`)
  assert.ok(dockRows()[0]!.includes('第二段'), `the folded summary keeps its tail:\n${dockRows()[0]}`)
  assert.ok(dockRows()[0]!.includes('🚀'), 'the emoji survives the single-row projection')

  // Panel visibility and the empty/completed-only semantics stay unchanged.
  app.toggleTodoPanel()
  await vt.waitForRender()
  assert.equal(dockRows().length, 0, 'an open todo panel hides the summary line')
  app.toggleTodoPanel()
  await vt.waitForRender()
  assert.equal(dockRows().length, 1, 'closing the panel restores the summary line')
  app.setTodoSummary([])
  await vt.waitForRender()
  assert.equal(dockRows().length, 0, 'an empty list paints no dock row')
  app.setTodoSummary([
    { content: 'done one', status: 'completed' },
    { content: 'done two', status: 'completed' },
  ])
  await vt.waitForRender()
  assert.ok(dockRows()[0]!.includes('2 todo done'), `completed-only keeps the count summary:\n${dockRows()[0]}`)
  assert.ok(!dockRows()[0]!.includes('done one'), 'completed-only does not claim an active label')
})

test('the dock strip shows the todo summary only while non-empty; tasks live in the footer badge and goal on its own line', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(!view.includes('☑'), `empty dock must not render a todo line:\n${view}`)
  // Everything present: goal (own line above the queue), todo summary, and
  // the task count in the footer badge only.
  app.setStatus({ goal: 'goal ● fix\r\nthe\tbuild' })
  app.setTodoSummary([{ content: 'write tests', status: 'in_progress' }, { content: 'ship', status: 'pending' }])
  app.setTasks([{ id: 'bash-1', label: 'audit repo', status: 'running', kind: 'bash' }])
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal(vt.getViewport().filter(row => row.includes('goal ●')).length, 1)
  assert.match(view, /goal ● fix +the +build/, 'the single goal row keeps all words')
  assert.ok(view.includes('☑  2 active · write tests'), `todo summary missing:\n${view}`)
  // Task details are NOT in the dock anymore — only the footer badge count.
  assert.ok(!view.includes('⏳  bash-1 · audit repo'), `task detail leaked into the dock:\n${view}`)
  assert.ok(view.includes('[1 task running'), `footer task badge missing:\n${view}`)
  // Lines drop out as their data clears.
  app.setTasks([])
  app.setTodoSummary([])
  app.setStatus({ goal: undefined })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('☑'), `cleared todo line survived:\n${view}`)
  assert.ok(!view.includes('goal ●'), `cleared goal line survived:\n${view}`)
})
