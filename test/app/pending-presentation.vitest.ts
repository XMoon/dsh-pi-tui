/**
 * Focused unit tests for the ONE pending-presentation join (plan §9.1–§9.3):
 * the ordered queue/tail split, the identity-only (never text) correlation,
 * and the real-TUI pending Context tail rendering including narrow widths.
 * @module @xmoon76/dsh-pi-tui/pending-presentation.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { buildPendingPresentation } from '../../src/app/surface/pending-presentation.ts'
import type { PendingInputSnapshot } from '../../src/runtime/pending-input-reader-port.ts'
import type { SubmissionPresentationItem } from '../../src/app/submission/presentation.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { visibleWidth, stripTerminalSequences } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const textOf = (content: readonly unknown[]): string => content
  .map(block => {
    if (typeof block !== 'object' || block === null) return ''
    const value = block as { readonly type?: unknown; readonly text?: unknown }
    return value.type === 'text' && typeof value.text === 'string' ? value.text : ''
  })
  .join(' ')

const text = (text: string): readonly unknown[] => [{ type: 'text', text }]
const echo = (
  requestId: string,
  placement: SubmissionPresentationItem['placement'],
  echoText: string,
): SubmissionPresentationItem => ({ requestId, placement, createdAt: 1, text: echoText, attachments: [] })

// ── 9.1 Pending presentation ordering ───────────────────────────────────────

test('the join splits queued to the pane and preserves the Context/User/Context tail order', () => {
  const snapshot: PendingInputSnapshot = {
    running: true,
    items: [
      { id: 'q', placement: 'queued', content: text('Q') },
      { id: 'a', placement: 'context', content: text('A') },
      { id: 'b', placement: 'steering', content: text('B'), rpcId: 'rpc-b' },
      { id: 'c', placement: 'context', content: text('C') },
    ],
  }
  const rows = buildPendingPresentation({ hasDurableUserRpcId: () => false, pending: snapshot, submissions: [], textOf })
  assert.deepEqual(rows.queued.map(row => row.id), ['q'], 'only the queued occurrence enters the pane')
  assert.deepEqual(
    rows.tail.map(item => item.kind),
    ['context', 'user', 'context'],
    'the ONE ordered tail preserves Context/User/Context',
  )
  assert.deepEqual(
    rows.tail.map(item => item.kind === 'user' ? item.row.text : item.row.text),
    ['A', 'B', 'C'],
  )
})

test('an unavailable pending projection yields an empty join (no fabricated rows)', () => {
  const rows = buildPendingPresentation({ hasDurableUserRpcId: () => false, pending: undefined, submissions: [], textOf })
  assert.deepEqual(rows, { queued: [], tail: [], running: false })
})

// ── 9.2 Identity / dedupe ───────────────────────────────────────────────────

test('a context occurrence never correlates with a same-text human local echo', () => {
  const snapshot: PendingInputSnapshot = {
    running: true,
    items: [{ id: 'ctx-1', placement: 'context', content: text('same') }],
  }
  const rows = buildPendingPresentation({ hasDurableUserRpcId: () => false,
    pending: snapshot,
    submissions: [echo('req-1', 'steering', 'same')],
    textOf,
  })
  // Two distinct rows: the context occurrence has no user rpc identity, so
  // the same-TEXT echo is not suppressed.
  assert.equal(rows.tail.length, 2, `text is never a correlation key: ${JSON.stringify(rows.tail)}`)
  assert.deepEqual(rows.tail.map(item => item.kind), ['context', 'user'])
})

test('only a real user rpcId identity suppresses the matching human local echo', () => {
  const snapshot: PendingInputSnapshot = {
    running: true,
    items: [
      { id: 'occ-1', placement: 'steering', content: text('same'), rpcId: 'req-1' },
      { id: 'ctx-1', placement: 'context', content: text('same') },
    ],
  }
  const rows = buildPendingPresentation({ hasDurableUserRpcId: () => false,
    pending: snapshot,
    submissions: [
      echo('req-1', 'steering', 'same'),
      echo('req-2', 'steering', 'same'),
    ],
    textOf,
  })
  // req-1's echo is suppressed by the authoritative rpc identity; req-2 stays.
  const userRows = rows.tail.filter(item => item.kind === 'user').map(item => item.row)
  assert.deepEqual(userRows.map(row => row.rpcId), ['req-1', 'req-2'],
    'the authoritative rpc row replaces req-1; req-2 stays distinct')
  // rc.2 keeps the accepted echo until the inbox watermark and frame retire.
  // During that overlap the durable row wins over both stale representations.
  const admitted = buildPendingPresentation({
    hasDurableUserRpcId: id => id === 'req-1',
    pending: snapshot,
    submissions: [echo('req-1', 'steering', 'same'), echo('req-2', 'steering', 'same')],
    textOf,
  })
  assert.deepEqual(admitted.tail.map(item => item.kind === 'user' ? item.row.rpcId : item.row.id),
    ['ctx-1', 'req-2'], 'only the exact admitted identity disappears from the tail')

})

// ── 9.3 Real TUI pending Context render ─────────────────────────────────────

function startApp(width = 80, preset?: 'focus' | 'compact' | 'full'): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(width, 24)
  const app = new TuiApp(
    vt,
    { onSubmit: () => {}, onExit: () => {} },
    preset === undefined ? {} : { displayState: { preset } },
  )
  app.start()
  startedApps.add(app)
  return { vt, app }
}

test('a placement=context snapshot renders a visible generic Context tail row, never a user bubble or queue row', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'ctx-1', text: 'background result is ready' } }],
    running: true,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('background result is ready'), `the Context preview must be visible:\n${view}`)
  assert.ok(view.includes('waiting for next step…'), `the running waiting status must render:\n${view}`)
  assert.ok(!view.includes('❯ background result is ready'), `context is not a user bubble:\n${view}`)
  assert.ok(!view.includes('to steer all') && !view.includes('to recall all'),
    `no queue bulk hint may render:\n${view}`)
  for (const preset of ['focus', 'compact', 'full'] as const) {
    app.setDisplayPreset(preset)
    await vt.waitForRender()
    assert.ok(vt.getViewport().join('\n').includes('background result is ready'), preset)
  }
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'ctx-1', text: 'background result is ready' } }],
    running: false,
  })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('waiting for next turn…'))
  assert.ok(!view.includes('waiting for next step…'))

})

test('a long context preview is bounded to two body rows with an ellipsis', async () => {
  const { vt, app } = startApp(40)
  await vt.waitForRender()
  const long = Array.from({ length: 30 }, (_, index) => `word${index}`).join(' ')
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'ctx-long', text: long } }],
    running: true,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('…'), `the truncated preview must ellipsize:\n${view}`)
  assert.ok(!view.includes('word29'), `content beyond the preview bound must not render:\n${view}`)
  // Header + 2 body rows + status: every physical row obeys the width.
  for (const line of vt.getViewport()) {
    if (line.trim() === '') continue
    assert.ok(visibleWidth(line) <= 40, `every row must obey the terminal width: ${JSON.stringify(line)}`)
  }
  vt.resize(12, 24)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('word0'))
  assert.ok(vt.getViewport().every(line => visibleWidth(line) <= 12))

})

// ── 9.6 Pending -> durable transition ───────────────────────────────────────

test('the Host claim removes the Context row and the durable Context replaces it in the same lifecycle', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  // Phase 1: the authoritative pending occurrence renders in the tail.
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'ctx-1', text: 'claim me durably' } }],
    running: true,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('claim me durably'), `the pending Context preview must be visible:\n${view}`)
  assert.ok(view.includes('waiting for next step…'), `phase 1 reads the pending status:\n${view}`)

  // Phase 2: the Host claims the occurrence — the inbox projection no longer
  // holds it, and the durable `user/message` Context lands in the transcript
  // as an ordinary standalone Context card (its producer label is the durable
  // identity; the payload stays behind the row's own disclosure).
  app.setTranscript([
    {
      kind: 'system', turn: 0, text: 'claim me durably', label: 'Background job', context: true,
      contextPresentation: { form: 'notice', sourceKind: 'tool-jobs', role: 'inject' },
    },
  ], new Map())
  app.setPendingInputPresentation({ queued: [], tail: [], running: true })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Background job'), `the durable Context card must render through the normal transcript path:\n${view}`)
  // The pending lane's status line is gone — the visible row is the durable
  // card, not a retained tail duplicate.
  assert.ok(!view.includes('waiting for next step…'), `no pending tail duplicate may survive the claim:\n${view}`)
  assert.equal(app.pendingInputForTest().tail.length, 0, 'the tail state holds no shadow row')
})

test('the queue pane renders pending rows and hides when empty', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  // The editor prompt is the only `❯` on screen: the empty queue must
  // render no pane rows.
  assert.equal((view.match(/❯/g) ?? []).length, 1, `empty queue must leave only the editor prompt:\n${view}`)
  app.setQueueItems([
    { id: 'm-1', text: 'follow up on the audit', mode: 'followup' },
    { id: 'm-2', text: 'steer a correction', mode: 'steer' },
  ])
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ follow up on the audit'), `followup row missing:\n${view}`)
  assert.ok(view.includes('❯ steer a correction'), `steer row missing:\n${view}`)
  assert.ok(view.includes('ctrl+s to steer all'), `steer-all hint missing:\n${view}`)
  assert.ok(view.includes('alt+up to recall all'), `recall-all hint missing:\n${view}`)
  assert.ok(view.includes(' Queue · 2'), `queue header/count missing:\n${view}`)
  assert.ok(view.includes('Manage [Alt+I]'), `live Manage binding missing:\n${view}`)
  assert.equal((view.match(/❯/g) ?? []).length, 3, 'two queue rows plus the editor prompt only')
  // Every rendered queue row is EXACTLY the marker plus its text — no action
  // token, bracket hint, or extra control (viewport padding is trimmed).
  const plainLines = stripTerminalSequences(view).split('\n').map(line => line.trim())
  assert.deepEqual(
    plainLines.filter(line => line.startsWith('❯ ') && line !== '❯'),
    ['❯ follow up on the audit', '❯ steer a correction'],
    'each queued row is exactly the marker plus its text',
  )
  app.setQueueItems([])
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal((view.match(/❯/g) ?? []).length, 1, `cleared queue still rendered:\n${view}`)
})

test('queue pane does not advertise the disabled recall-all gesture in a viewer', async () => {
  const { vt, app } = startApp()
  app.setViewerMode({
    parentSessionId: 'parent',
    childSessionId: 'child',
    label: 'child',
    mode: 'continuable',
    activity: 'running',
    access: 'interactive-direct-child',
  })
  app.setQueueItems([{ id: 'child-q', text: 'child queue item', mode: 'followup' }])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('ctrl+s to steer all'), `viewer queue steer hint missing:\n${view}`)
  assert.ok(!view.includes('alt+up to recall all'), `viewer must not advertise disabled recall-all:\n${view}`)
})

test('queue pane suppresses steer-all affordance while the active subject is idle', async () => {
  const { vt, app } = startApp()
  app.setQueueItems([{ id: 'idle-q', text: 'wait for the next turn', mode: 'followup' }], false)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ wait for the next turn'), `idle queue row missing:\n${view}`)
  assert.ok(view.includes('waiting for the next prompt — open Queue to resume or send a message'),
    `idle parked queue explanation missing:\n${view}`)
  assert.ok(!view.includes('send a message to continue'), `the resumable idle hint replaces the old wording:\n${view}`)
  assert.ok(!view.includes('ctrl+s to steer all'), `idle queue must not advertise a no-op steer:\n${view}`)

  app.setQueueItems([{ id: 'idle-q', text: 'wait for the next turn', mode: 'followup' }], true)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('ctrl+s to steer all'), `running queue must restore the steer affordance:\n${view}`)
})

test('an idle viewer queue keeps the historical next-prompt hint without advertising Queue resume', async () => {
  const { vt, app } = startApp()
  app.setViewerMode({
    parentSessionId: 'parent',
    childSessionId: 'child',
    label: 'child',
    mode: 'continuable',
    activity: 'running',
    access: 'interactive-direct-child',
  })
  app.setQueueItems([{ id: 'child-q', text: 'child parked item', mode: 'followup' }], false)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('child parked item'))
  assert.ok(view.includes('waiting for the next prompt — send a message to continue'),
    `a viewer cannot open Queue and keeps the plain parked hint:\n${view}`)
  assert.ok(!view.includes('open Queue to resume'), `no Queue resume affordance in a viewer:\n${view}`)
})

test('queue pane reflows from raw items across a narrow-to-wide resize', async () => {
  const { vt, app } = startApp()
  const fullText = 'QUEUE-RESIZE ' + 'the semantic row survives the narrow frame '.repeat(2)
  app.setQueueItems([{ id: 'queue-1', text: fullText, mode: 'steer' }])
  await vt.waitForRender()
  vt.resize(40, 24)
  await vt.waitForRender()
  let lines = vt.getViewport()
  const narrowRow = lines.findIndex(line => line.includes('QUEUE-RESIZE'))
  assert.ok(narrowRow > 0, `queue row must remain visible after narrowing:\n${lines.join('\n')}`)
  // The pane's first row is the compact Queue header (it replaced the old
  // decorative rule). A narrow frame must not leave stale wrapped rows behind
  // it, and the header must occupy exactly the terminal width.
  const headerRow = narrowRow - 1
  assert.ok(lines[headerRow]!.includes('Queue · 1'), `a narrow queue must keep its compact header:\n${lines.join('\n')}`)
  assert.ok(lines[headerRow]!.includes('Manage'), `a narrow queue must keep the Manage affordance:\n${lines.join('\n')}`)
  assert.ok(!lines.slice(Math.max(0, headerRow - 2), headerRow).some(line => line.includes('─')),
    `no stale queue border row may survive above the header:\n${lines.join('\n')}`)
  assert.equal(visibleWidth(lines[headerRow]!), 40)
  vt.resize(120, 24)
  await vt.waitForRender()
  lines = vt.getViewport()
  assert.ok(lines.some(line => line.includes(fullText.trim())), `the wide queue must recover the raw semantic row:\n${lines.join('\n')}`)
})

test('an active steering row reads steering…; an interrupted (parked) one reads waiting for next turn…', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const parked = (running: boolean): void => {
    app.setPendingInputPresentation({
      queued: [],
      tail: [{ kind: 'user', row: { id: 'occ-1', rpcId: 'occ-1', text: 'steer this now', status: 'steering' } }],
      running,
    })
  }
  parked(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ steer this now'), `pending steering content missing:\n${view}`)
  assert.ok(view.includes('steering…'), `an active steer must read steering…:\n${view}`)
  assert.ok(!view.includes('waiting for next turn'), `an active steer must not read waiting:\n${view}`)

  // The turn is Interrupted: the Host leaves the steering occurrence PARKED in
  // the inbox until the next wake. The row STAYS visible and only its status
  // line changes — the semantic placement is untouched.
  parked(false)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ steer this now'), `the parked row must stay visible:\n${view}`)
  assert.ok(view.includes('waiting for next turn…'), `a parked steer must read waiting:\n${view}`)
  assert.ok(!view.includes('steering…'), `a parked steer must no longer read steering…:\n${view}`)
})

test('a client-local steering echo never renders waiting: only an authoritative row can be parked', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  // A local echo has no Host occurrence yet, so an idle subject must NOT turn
  // it into a parked row while its submission is still in flight.
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'echo-1', rpcId: 'echo-1', text: 'local steer echo', local: true, status: 'steering' } }],
    running: false,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ local steer echo'), `the local echo must stay visible:\n${view}`)
  assert.ok(view.includes('steering…'), `a local steering echo keeps steering…:\n${view}`)
  assert.ok(!view.includes('waiting for next turn'), `a local echo is never parked:\n${view}`)
})

test('the parked waiting label follows the ACTIVE subject across a child viewer round trip', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'parent-occ', text: 'parent steer', status: 'steering' } }],
    running: true,
  })
  await vt.waitForRender()
  app.setViewerMode({
    parentSessionId: 'parent',
    childSessionId: 'child',
    label: 'child',
    mode: 'continuable',
    activity: 'inactive',
    access: 'interactive-direct-child',
  })
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('parent steer'), 'viewer entry clears the parent lane before the next projection')
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'child-occ', text: 'child steer', status: 'steering' } }],
    running: false,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ child steer'), `the child parked row must be visible:\n${view}`)
  assert.ok(view.includes('waiting for next turn…'), `the child parked row must read waiting:\n${view}`)
  assert.ok(!view.includes('parent steer'), `the parent row must not leak into the child viewer:\n${view}`)

  app.setViewerMode(undefined)
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'parent-occ', text: 'parent steer', status: 'steering' } }],
    running: true,
  })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('child steer'), `the child parked row must not leak back into the parent:\n${view}`)
  assert.ok(view.includes('parent steer'), `the parent row must return:\n${view}`)
  assert.ok(view.includes('steering…'), `the parent active steer must read steering…:\n${view}`)
})

test('a pending Context tail row follows the active subject across a child viewer round trip', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'parent-ctx', text: 'PARENT-CONTEXT-ROW' } }],
    running: true,
  })
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('PARENT-CONTEXT-ROW'),
    'the parent pending Context row renders before the viewer opens')

  // Entering the child viewer clears the parent tail (no parent leak), then
  // the child subject's own Context occurrence renders.
  app.setViewerMode({
    parentSessionId: 'parent',
    childSessionId: 'child',
    label: 'child',
    mode: 'continuable',
    activity: 'inactive',
    access: 'interactive-direct-child',
  })
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('PARENT-CONTEXT-ROW'),
    'entering the viewer must clear the parent Context tail')
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'child-ctx', text: 'CHILD-CONTEXT-ROW' } }],
    running: true,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('CHILD-CONTEXT-ROW'), `the child Context row must render in the viewer:\n${view}`)
  assert.ok(!view.includes('PARENT-CONTEXT-ROW'), `the parent Context row must not leak into the viewer:\n${view}`)

  // Leaving the viewer: the tail is re-projected from the MAIN subject by the
  // runner's next atomic presentation (the same contract as the user lane),
  // so the parent's rows replace the child's with no residue.
  app.setViewerMode(undefined)
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'context', row: { id: 'parent-ctx', text: 'PARENT-CONTEXT-ROW' } }],
    running: true,
  })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('PARENT-CONTEXT-ROW'), `the parent Context row returns:\n${view}`)
  assert.ok(!view.includes('CHILD-CONTEXT-ROW'), `the child Context row must not leak back:\n${view}`)
})

test('a narrow queue pane keeps a local sending suffix on the same row', async () => {
  const { vt, app } = startApp()
  vt.resize(24, 24)
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [{
      id: 'req-narrow',
      rpcId: 'req-narrow',
      text: 'a long queued local submission that cannot fit',
      mode: 'followup',
      local: true,
    }],
    tail: [],
    running: true,
  })
  await vt.waitForRender()
  const lines = vt.getViewport()
  const row = lines.findIndex(line => line.includes('❯') && line.includes('a long queue'))
  assert.ok(row >= 0, `the local queue row must render:\n${lines.join('\n')}`)
  assert.ok(lines[row]!.includes('sending…'),
    `the sending suffix must stay on the row, not wrap:\n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.trim() === 'sending…'),
    `the suffix must never detach onto its own line:\n${lines.join('\n')}`)
  assert.ok(visibleWidth(lines[row]!) <= 24, `the row must fit the pane width:\n${lines.join('\n')}`)
  vt.resize(10, 24)
  await vt.waitForRender()
  assert.ok(!vt.getViewport().some(line => line.trim() === 'sending…'))
  assert.ok(vt.getViewport().every(line => visibleWidth(line) <= 10))
})

test('a local-only queue pane does not advertise the bulk steer/recall actions', async () => {
  const { vt, app } = startApp()
  app.setPendingInputPresentation({
    queued: [{ id: 'req-l', rpcId: 'req-l', text: 'local only', mode: 'followup', local: true }],
    tail: [],
    running: true,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ local only'), `the local row must render:\n${view}`)
  assert.ok(view.includes('sending…'), `the local row must be marked sending:\n${view}`)
  assert.ok(!view.includes('to steer all'),
    `a local-only pane must not advertise a no-op steer-all:\n${view}`)
  assert.ok(!view.includes('to recall all'),
    `a local-only pane must not advertise a no-op recall-all:\n${view}`)

  app.setPendingInputPresentation({
    queued: [{ id: 'req-l', rpcId: 'req-l', text: 'local only', mode: 'followup', local: true }],
    tail: [],
    running: false,
  })
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('waiting for the next prompt'), 'local-only is not Host-acked parked work')
  // A mixed pane keeps the hint: the bulk actions DO apply to its
  // authoritative rows.
  app.setPendingInputPresentation({
    queued: [
      { id: 'req-l', rpcId: 'req-l', text: 'local only', mode: 'followup', local: true },
      { id: 'auth-q', rpcId: 'auth-rpc', text: 'authoritative row', mode: 'followup' },
    ],
    tail: [],
    running: true,
  })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('to steer accepted'),
    `a mixed pane must scope the hint to the accepted rows:\n${view}`)
  assert.ok(view.includes('to recall accepted'),
    `a mixed pane must scope the recall hint too:\n${view}`)
  assert.ok(!view.includes('to steer all'),
    `a mixed pane must not claim the sending row participates:\n${view}`)
})

test('the pending presentation never steals the fullscreen viewport (force-tail ownership is the runner\'s)', async () => {
  const { vt, app } = startApp()
  app.setTranscript(Array.from({ length: 40 }, (_, index) => ({
    kind: 'assistant' as const,
    turn: index,
    text: `history row ${index}`,
  })))
  app.setFullscreen(true)
  await vt.waitForRender()
  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, false,
    'the reader must be browsing history before the update')

  // A local echo and an authoritative steering occurrence alike are pure
  // presentation updates here: the RUNNER decides whether own input takes the
  // viewport (it also owns the virtual transcript window).
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'req-local', rpcId: 'req-local', text: 'LOCAL-MARKER', local: true } }],
    running: true,
  })
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, false,
    'TuiApp must not force the viewport for a local echo on its own')

  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'req-local', rpcId: 'req-local', text: 'LOCAL-MARKER', local: true } }, { kind: 'user', row: { id: 'remote-occ', rpcId: 'remote-rpc', text: 'REMOTE-MARKER', status: 'steering' } }],
    running: true,
  })
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, false,
    'a background authoritative steering row must never steal the viewport')
})

test('clearing the pending-input presentation removes the lane and the queue pane', async () => {
  const { vt, app } = startApp()
  app.setPendingInputPresentation({
    queued: [{ id: 'q', text: 'queued row', mode: 'followup', local: true }],
    tail: [{ kind: 'user', row: { id: 's', text: 'steering row', local: true } }],
    running: true,
  })
  await vt.waitForRender()
  app.setPendingInputPresentation({ queued: [], tail: [], running: false })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('steering row'), `stale steering row survived:\n${view}`)
  assert.ok(!view.includes('queued row'), `stale queue row survived:\n${view}`)
  assert.equal((view.match(/❯/g) ?? []).length, 1, `only the editor prompt remains:\n${view}`)
})
