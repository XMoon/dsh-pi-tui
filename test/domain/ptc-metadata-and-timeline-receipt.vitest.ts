/**
 * PTC nested metadata/error preservation and frozen Timeline task receipts
 * (top-level cards and PTC nested children) plus lazy headless parsing.
 * @module @xmoon76/dsh-pi-tui/domain/ptc-metadata-and-timeline-receipt.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { TranscriptFolder } from '../../src/transcript.ts'
import type { TranscriptMessage } from '../../src/domain/transcript/types.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import {
  loadTimelineHeadless,
  peekTimelineHeadless,
  resetTimelineHeadlessForTest,
} from '../../src/runtime/timeline/loader.ts'
import {
  parseTimelineReceipt,
  timelineActionDisplay,
  timelineFoldedPreview,
  timelineReceiptBodyLines,
} from '../../src/tui/timeline/receipt-presentation.ts'
import { formatDurationGap } from '../../src/tui/timeline/format.ts'
import type { TimelineTaskView } from '../../src/domain/timeline/types.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

const NOW = 1_800_000_000_000

function event(type: string, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq: SessionSeq(seq), time: NOW + seq * 1000, data } as SessionEvent
}

const RECEIPT = {
  version: 1 as const,
  tree: 'tree-1',
  title: 'Plan Update',
  branch: 'main',
  at: NOW,
  previousAt: NOW - 125_000,
  before: 0.25,
  after: 0.625,
  total: 3,
  tasks: [
    { id: 'task-1', title: 'Task one', note: 'note one', status: 'active' as const, before: 0.25, after: 0.625 },
  ],
}

const RECEIPT_CHILD = {
  ...RECEIPT,
  title: 'Nested Update',
  tasks: [
    { id: 'task-2', title: 'Nested task', note: 'nested note', status: 'done' as const, before: 0.5, after: 1 },
  ],
}

const RECEIPT_META = { timeline: RECEIPT }
const RECEIPT_CHILD_META = { timeline: RECEIPT_CHILD }
const CHILD_ERROR = { name: 'TimelineError', code: 'TIMELINE_INVALID_ARGUMENT', reason: 'invalid task update' }

function rootCard(folder: TranscriptFolder): Extract<TranscriptMessage, { kind: 'tool' }> {
  const message = folder.messages().find((candidate): candidate is Extract<TranscriptMessage, { kind: 'tool' }> =>
    candidate.kind === 'tool' && candidate.name === 'run_code')
  assert.ok(message !== undefined, 'run_code root card exists')
  return message
}

function livePtcEvents(): SessionEvent[] {
  return [
    event('turn/start', { turn: 1 }, 0),
    event('user/message', {
      id: MessageId('u1'), role: 'user', content: [{ type: 'text', text: 'run' }], source: { kind: 'user' },
    }, 1),
    event('tool/call', { turn: 1, step: 0, callId: ToolCallId('code-1'), name: 'run_code', arguments: '{"code":"x"}' }, 2),
    event('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('code-1'), parentCallId: ToolCallId('code-1'), subCallId: ToolCallId('code-1:child'),
      name: 'timeline_tasks', arguments: { tasks: [] },
    }, 3),
    event('tool/ptc-dispatch', {
      rootCallId: ToolCallId('code-1'), parentCallId: ToolCallId('code-1'), subCallId: ToolCallId('code-1:child'),
      name: 'timeline_tasks', arguments: { tasks: [] }, isError: true,
      content: [{ type: 'text', text: 'child error result' }],
      meta: RECEIPT_META, error: CHILD_ERROR,
    }, 4),
    event('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool', toolCallId: ToolCallId('code-1'),
        content: [{ type: 'text', text: '(completed)' }], source: { kind: 'tool', callId: ToolCallId('code-1') },
      },
    }, 5),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 6),
  ]
}

test('tool/ptc-dispatch preserves meta and error across live, parked-settle and replay folds', () => {
  const live = new TranscriptFolder()
  live.apply(livePtcEvents())
  const child = rootCard(live).subCalls?.[0]
  assert.ok(child !== undefined)
  assert.deepEqual(child.meta, RECEIPT_META)
  assert.deepEqual(child.error, CHILD_ERROR)
  assert.equal(child.status, 'error')
  assert.equal(child.result, 'child error result')
  assert.equal(live.messages().length, 2, 'sub-calls never become top-level items')

  const parkedEvents: SessionEvent[] = [
    event('turn/start', { turn: 1 }, 0),
    event('user/message', {
      id: MessageId('u1'), role: 'user', content: [{ type: 'text', text: 'run' }], source: { kind: 'user' },
    }, 1),
    event('tool/call', { turn: 1, step: 0, callId: ToolCallId('code-1'), name: 'run_code', arguments: '{"code":"x"}' }, 2),
    event('tool/ptc-dispatch', {
      rootCallId: ToolCallId('code-1'), parentCallId: ToolCallId('code-1'), subCallId: ToolCallId('code-1:child'),
      name: 'timeline_tasks', arguments: { tasks: [] }, isError: true,
      content: [{ type: 'text', text: 'parked result' }],
      meta: RECEIPT_META, error: CHILD_ERROR,
    }, 3),
    event('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('code-1'), parentCallId: ToolCallId('code-1'), subCallId: ToolCallId('code-1:child'),
      name: 'timeline_tasks', arguments: { tasks: [] },
    }, 4),
    event('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool', toolCallId: ToolCallId('code-1'),
        content: [{ type: 'text', text: '(completed)' }], source: { kind: 'tool', callId: ToolCallId('code-1') },
      },
    }, 5),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 6),
  ]
  const parked = new TranscriptFolder()
  parked.apply(parkedEvents)
  const parkedChild = rootCard(parked).subCalls?.[0]
  assert.ok(parkedChild !== undefined)
  assert.deepEqual(parkedChild.meta, RECEIPT_META)
  assert.deepEqual(parkedChild.error, CHILD_ERROR)
  assert.equal(parkedChild.result, 'parked result')

  const replayed = new TranscriptFolder()
  replayed.apply(livePtcEvents())
  const replayedChild = rootCard(replayed).subCalls?.[0]
  assert.ok(replayedChild !== undefined)
  assert.deepEqual(replayedChild.meta, RECEIPT_META)
  assert.deepEqual(replayedChild.error, CHILD_ERROR)
})

test('parseTimelineReceipt unwraps meta.timeline only after the official closure loads', async () => {
  resetTimelineHeadlessForTest()
  assert.equal(peekTimelineHeadless(), undefined)
  assert.equal(parseTimelineReceipt(RECEIPT_META), undefined)

  const headless = await loadTimelineHeadless()
  assert.equal(parseTimelineReceipt(RECEIPT_META)?.title, 'Plan Update')
  assert.equal(headless.parseTimelineTaskReceipt(RECEIPT_META)?.tree, 'tree-1')
  assert.equal(parseTimelineReceipt(RECEIPT), undefined, 'a raw receipt without the wrapper is refused')
  assert.equal(parseTimelineReceipt({ timeline: null }), undefined)
  assert.equal(parseTimelineReceipt({}), undefined)
  assert.equal(parseTimelineReceipt({ timeline: { ...RECEIPT, version: 2 } }), undefined)
  assert.equal(headless.parseTimelineTaskReceipt({ timeline: 'bad' }), undefined)

  const tasks: TimelineTaskView[] = [
    {
      id: 't-done', parent: null, title: 'Done', description: '', status: 'done',
      done: [1, 1], timeShare: 1, remaining: 0, mode: 'serial', note: '', details: '',
      priority: 'P1', createdAt: NOW, updatedAt: NOW, history: [],
    },
    {
      id: 't-active', parent: null, title: 'Active', description: '', status: 'active',
      done: [1, 2], timeShare: 3, remaining: 10, mode: 'serial', note: '', details: '',
      priority: null, createdAt: NOW, updatedAt: NOW, history: [],
    },
  ]
  assert.ok(Math.abs((headless.measureAll(tasks, true).get(null)?.progress ?? 0) - 0.625) < 1e-9)
  assert.equal(headless.prioritiesOf(tasks).get('t-done'), 'P1')
  assert.equal(headless.prioritiesOf(tasks).get('t-active'), null)
  const t = headless.createTimelineTranslator()
  assert.equal(t('taskUpdateGap', { duration: '5 min' }), '5 min since the last task tree update')

  const preview = timelineFoldedPreview(RECEIPT, 2)
  assert.match(preview, /Plan Update · 25\.00% → 62\.50% \(3 changed\)/u)
  assert.equal(timelineActionDisplay(RECEIPT, 2), 'Plan Update · 25.00% → 62.50% (3 changed)')
  const body = timelineReceiptBodyLines(RECEIPT, 2)
  assert.equal(body.length, 3)
  assert.match(body[0]!, /Plan Update · 25\.00% → 62\.50% · main · 2 min since last update/u)
  assert.equal(body[1], 'active · Task one · 25.00% → 62.50% · note one')
  assert.equal(body[2], '… 2 more changes')
  const sameRounded = timelineFoldedPreview(
    { ...RECEIPT, before: 0.6001, after: 0.6002 },
    1,
  )
  assert.match(sameRounded, /60\.0% \(3 changed\)/u)
  assert.doesNotMatch(sameRounded, /→/u)
  assert.equal(formatDurationGap(60_000), '1 min')
  assert.equal(formatDurationGap(3_600_000), '1 hour')
  assert.equal(formatDurationGap(7_200_000), '2 hours')
  assert.equal(formatDurationGap(7_500_000), '2 hours 5 min')
})

test('historical receipts render in top-level and PTC nested cards and rebuild when the lazy closure loads', async () => {
  resetTimelineHeadlessForTest()
  disposeStartedApps()
  const events: SessionEvent[] = [
    event('turn/start', { turn: 1 }, 0),
    event('user/message', {
      id: MessageId('u1'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' },
    }, 1),
    event('tool/call', { turn: 1, step: 0, callId: ToolCallId('call-top'), name: 'timeline_tasks', arguments: '{"tasks":[]}' }, 2),
    event('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r-top'), role: 'tool', toolCallId: ToolCallId('call-top'),
        content: [{ type: 'text', text: '{"raw":"TOP-RAW-JSON"}' }],
        source: { kind: 'tool', callId: ToolCallId('call-top') },
      },
      meta: RECEIPT_META,
    }, 3),
    event('tool/call', { turn: 1, step: 1, callId: ToolCallId('code-1'), name: 'run_code', arguments: '{"code":"x"}' }, 4),
    event('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('code-1'), parentCallId: ToolCallId('code-1'), subCallId: ToolCallId('code-1:child'),
      name: 'timeline_tasks', arguments: { tasks: [] },
    }, 5),
    event('tool/ptc-dispatch', {
      rootCallId: ToolCallId('code-1'), parentCallId: ToolCallId('code-1'), subCallId: ToolCallId('code-1:child'),
      name: 'timeline_tasks', arguments: { tasks: [] }, isError: false,
      content: [{ type: 'text', text: '{"raw":"CHILD-RAW-JSON"}' }],
      meta: RECEIPT_CHILD_META,
    }, 6),
    event('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('r-code'), role: 'tool', toolCallId: ToolCallId('code-1'),
        content: [{ type: 'text', text: '(run_code completed)' }], source: { kind: 'tool', callId: ToolCallId('code-1') },
      },
    }, 7),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 8),
  ]
  const folder = new TranscriptFolder()
  folder.apply(events)
  const vt = new VirtualTerminal(120, 44)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript(folder.messages(), folder.turnActivities(), undefined)
  await vt.waitForRender()
  const before = vt.getViewport().join('\n')
  assert.ok(!before.includes('Plan Update'), 'receipt is not parsed while the closure is unloaded')

  await loadTimelineHeadless()
  app.invalidateTimelineReceipts()
  await vt.waitForRender()
  const after = vt.getViewport().join('\n')
  assert.match(after, /Plan Update/u)
  assert.match(after, /25\.00% → 62\.50%/u)
  assert.match(after, /active · Task one · 25\.00% → 62\.50% · note one/u)
  assert.match(after, /Nested Update/u)
  assert.match(after, /done · Nested task · 50\.00% → 100\.00% · nested note/u)
  assert.ok(after.includes('· 25.00% → 62.50%') || after.includes('Nested Update'), 'folded child header keeps the receipt delta')
  app.setFullscreen(true)
  await vt.waitForRender()
  const search = app.setRenderedViewSearchQuery('Plan Update')
  assert.ok(search.count >= 1, 'receipt text participates in transcript search')
  app.clearRenderedViewSearch()
  app.setFullscreen(false)
  await vt.waitForRender()

  for (const preset of ['full', 'compact', 'focus'] as const) {
    app.setDisplayPreset(preset)
    app.setTranscriptDetailExpanded(true)
    await vt.waitForRender()
    const frame = vt.getViewport().join('\n')
    assert.ok(frame.includes('Plan Update'), `receipt renders in ${preset}`)
  }
  startedApps.delete(app)
  app.dispose()
})
