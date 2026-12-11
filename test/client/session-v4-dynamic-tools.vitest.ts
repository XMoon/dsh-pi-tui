/** V4 tool-registry updates are transparent to transcript search and rewind; long tool results retain their source and bounded presentation. */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { test, afterEach } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import {
  MessageId,
  ToolCallId,
  createDeveloperMessage,
  createToolResultMessage,
  type ContentBlock,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { writeFoldedPreview } from '../../src/tui/transcript/tool-presentation.ts'
import { rewindCandidateOfLoadedWindow } from '../../src/domain/session/rewind.ts'
import {
  TranscriptFolder,
  type TranscriptMessage,
} from '../../src/transcript.ts'
import { TuiApp, transcriptContentWidth } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Every TuiApp started here must be stopped: the vendored keybindings hold
 *  one process-global live-surface slot. */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const text = (value: string): ContentBlock => ({ type: 'text', text: value })

function event(type: string, data: Record<string, unknown>, seq: number, surfaceOp?: 'append'): SessionEvent {
  return {
    type,
    seq: SessionSeq(seq),
    time: 1000 + seq,
    ...surfaceOp === undefined ? {} : { surfaceOp },
    data,
  } as unknown as SessionEvent
}

function header(tools: readonly string[], seq: number): SessionEvent {
  return event('request/header', {
    header: {
      config: { provider: 'p', model: 'm' },
      tools: tools.map(name => ({ name, description: `${name} tool`, parameters: {} })),
    },
    reason: 'change',
  }, seq)
}

/** One official-shape `developer/message` tool update (the Agent loop's own
 *  `createDeveloperMessage({ source: { kind: 'tool-registry' }, content })`). */
function developerUpdate(
  seq: number,
  blocks: readonly ({ type: 'tool-addition'; toolName: string } | { type: 'tool-removal'; toolName: string })[],
  headerSeq?: number,
  turn = 0,
): SessionEvent {
  return event('developer/message', {
    turn,
    step: 0,
    message: createDeveloperMessage({ source: { kind: 'tool-registry' } as never, content: blocks as never }),
    ...headerSeq === undefined ? {} : { headerSeq: SessionSeq(headerSeq) },
  }, seq, 'append')
}

function userMessage(seq: number, value: string): SessionEvent {
  return event('user/message', {
    id: MessageId(`u-${seq}`),
    role: 'user',
    content: [text(value)],
    source: { kind: 'user' },
  }, seq, 'append')
}

function toolCall(seq: number, callId: string, name: string): SessionEvent {
  return event('tool/call', { turn: 0, step: 0, callId: ToolCallId(callId), name, arguments: '{}' }, seq)
}

function toolResult(seq: number, callId: string, value: string): SessionEvent {
  return event('tool/result', {
    turn: 0,
    step: 0,
    message: createToolResultMessage({ callId: ToolCallId(callId), content: [text(value)], isError: false }),
  }, seq, 'append')
}

function turnStart(seq: number, turn: number): SessionEvent {
  return event('turn/start', { turn }, seq)
}

function turnEnd(seq: number, turn: number): SessionEvent {
  return event('turn/end', { turn, reason: { kind: 'completed' } }, seq)
}

/** One rc.2 session body with an addition and a removal in an already-live
 *  session (the request/header + developer/message ordering the Agent loop
 *  actually appends). */
function dynamicToolEvents(): SessionEvent[] {
  return [
    turnStart(0, 0),
    userMessage(1, 'first question'),
    header(['read'], 2),
    toolCall(3, 'c1', 'read'),
    toolResult(4, 'c1', 'read ok'),
    header(['read', 'rc2_live_tool_probe'], 5),
    developerUpdate(6, [{ type: 'tool-addition', toolName: 'rc2_live_tool_probe' }], 5),
    toolCall(7, 'c2', 'rc2_live_tool_probe'),
    toolResult(8, 'c2', 'probe ok'),
    turnEnd(9, 0),
    turnStart(10, 1),
    userMessage(11, 'second question'),
    header(['read'], 12),
    developerUpdate(13, [{ type: 'tool-removal', toolName: 'rc2_live_tool_probe' }], undefined, 1),
    turnEnd(14, 1),
  ]
}

function fold(events: readonly SessionEvent[]): { folder: TranscriptFolder; messages: TranscriptMessage[] } {
  const folder = new TranscriptFolder()
  folder.apply(events)
  return { folder, messages: folder.messages() }
}

test('a V4 Session with developer tool updates folds without a fake row and keeps chronology', () => {
  const { folder, messages } = fold(dynamicToolEvents())
  // The two human prompts and the two tool cards survive; the developer
  // updates contribute no user/assistant/tool/system row.
  assert.deepEqual(messages.map(message => message.kind), ['user', 'tool', 'tool', 'user'])
  const toolNames = messages.filter(message => message.kind === 'tool').map(message => (message as { name: string }).name)
  assert.deepEqual(toolNames, ['read', 'rc2_live_tool_probe'])
  for (const query of ['first question', 'read ok', 'probe ok', 'second question']) {
    assert.equal(folder.search(query).length, 1)
  }
  for (const query of ['tool-addition', 'tool-removal', 'rc2_live_tool_probe tool']) {
    assert.equal(folder.search(query).length, 0)
  }
})

test('selected rewind material ignores developer tool updates and keeps the predecessor boundary', () => {
  const candidate = rewindCandidateOfLoadedWindow(dynamicToolEvents(), 10)
  assert.equal(candidate?.editorText, 'second question')
  assert.equal(candidate?.forkAtSeq, 9)
  assert.equal(candidate?.turn, 1)
})

test('a folded write card preview reads the envelope verb from a very long multibyte result, never the body', () => {
  const body = '汉字🙂'.repeat(5_000)
  const envelope = `<path>src/长文件名.ts</path><type>file</type><content>Created file</content>${body}`
  const preview = writeFoldedPreview(envelope)
  assert.equal(preview, ' — Created', 'the write card preview reads the envelope verb')
  assert.ok(preview.length < envelope.length, 'the preview never dumps the long body')
  assert.ok(!preview.includes('\uFFFD') && !preview.includes('汉字'), 'the preview never leaks the body bytes')
  // A raw (non-envelope) result yields no folded preview at all — the generic
  // raw-preview truncation is a render-time concern, not this pure seam.
  assert.equal(writeFoldedPreview(body), '')
})

test('a folded generic tool-result preview stays width-bounded on a long multibyte result', async () => {
  // The generic raw preview is the render-time `preview()` + `truncateToWidth()`
  // path in tui-app (RESULT_PREVIEW_LINES). Render one real folded card to prove
  // the truncation boundary never splits a CJK/emoji grapheme or dumps the body.
  const width = 60
  const vt = new VirtualTerminal(width, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const body = '汉字🙂'.repeat(4_000) + ' tail-marker'
  const { folder, messages } = fold([
    turnStart(0, 0), toolCall(1, 'long', 'grep'), toolResult(2, 'long', body), turnEnd(3, 0),
  ])
  const card = messages.find(message => message.kind === 'tool')
  assert.ok(card?.kind === 'tool')
  assert.equal(card.result, body)
  assert.equal(folder.search('tail-marker').length, 1)
  app.setTranscript(messages)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const joined = lines.join('\n')
  assert.ok(!joined.includes('\uFFFD'), 'no folded row gains a replacement character')
  assert.ok(!joined.includes(body), 'the collapsed card never dumps the full result')
  const previewRows = lines.filter(line => line.includes('汉字'))
  assert.ok(previewRows.length > 0, 'the collapsed card shows a valid multibyte prefix')
  for (const line of previewRows) {
    assert.ok(visibleWidth(line) <= transcriptContentWidth(width),
      `a folded multibyte preview row exceeds the transcript content width: ${JSON.stringify(line)}`)
  }
  app.stop()
})
