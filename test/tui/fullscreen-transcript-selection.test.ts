/**
 * Real fullscreen transcript selection journey: the application-owned drag
 * selection must copy the logical displayed text (fork divergence X081), not
 * the padded physical rows. A headless VirtualTerminal drives the actual TuiApp
 * and the injected copySelection policy is the observable sink.
 * @module @xmoon76/dsh-pi-tui/tui/fullscreen-transcript-selection.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TuiApp } from '../../src/tui-app.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started, disposeAll } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeAll()
})

async function startFullscreen(
  vt: VirtualTerminal,
  events: readonly SessionEvent[],
  copied: string[],
): Promise<TuiApp> {
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  const folder = new TranscriptFolder()
  folder.apply(events)
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  await vt.waitForRender()
  return app
}

/** Drag from the first transcript row to the last visible transcript row. */
async function dragTranscript(vt: VirtualTerminal): Promise<void> {
  const rows = vt.rows
  const columns = vt.columns
  vt.sendInput('\x1b[<0;1;2M')
  vt.sendInput(`\x1b[<32;${columns - 1};${rows - 5}M`)
  vt.sendInput(`\x1b[<0;${columns - 1};${rows - 5}m`)
  await vt.waitForRender()
}

function userEvent(seq: number, text: string): SessionEvent {
  return {
    type: 'user/message',
    surfaceOp: 'append',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      id: MessageId(`u${seq}`),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
  } as SessionEvent
}

function assistantEvent(seq: number, turn: number, step: number, text: string): SessionEvent {
  return {
    type: 'assistant/message',
    surfaceOp: 'append',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      stream: [],
      turn,
      step,
      message: {
        id: MessageId(`a${seq}`),
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text }],
      },
    },
  } as SessionEvent
}

test('fullscreen selection copies the logical Markdown answer without bullet padding or soft wraps', async () => {
  const vt = new VirtualTerminal(56, 30)
  const copied: string[] = []
  await startFullscreen(vt, [
    assistantEvent(0, 0, 0, [
      'Intro with a long sentence that must wrap across display rows and keep exactly one space.',
      '',
      '- item one that is long enough to wrap as well',
      '',
      '```js',
      'const x = 1',
      '```',
    ].join('\n')),
  ], copied)
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.equal(
    copied[0],
    'Intro with a long sentence that must wrap across display rows and keep exactly one space.\n\n• item one that is long enough to wrap as well\n\nconst x = 1',
  )
})

test('fullscreen selection copies user text with the role marker and bubble padding removed', async () => {
  const vt = new VirtualTerminal(56, 24)
  const copied: string[] = []
  await startFullscreen(vt, [userEvent(0, 'hello   world')], copied)
  await dragTranscript(vt)
  assert.deepEqual(copied, ['hello   world'])
})

test('fullscreen selection copies a settled card body without its chrome prefix', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const events: SessionEvent[] = [
    userEvent(0, 'run it'),
    {
      type: 'tool/call', seq: SessionSeq(1), time: 1_700_000_000_001,
      data: {
        turn: 1, step: 0, callId: ToolCallId('c1'), name: 'bash',
        arguments: JSON.stringify({ command: 'printf "alpha\\nbeta"' }),
      },
    },
    {
      type: 'tool/result', seq: SessionSeq(2), time: 1_700_000_000_100,
      data: {
        turn: 1, step: 0,
        message: {
          id: MessageId('r1'), role: 'tool', toolCallId: ToolCallId('c1'),
          content: [{ type: 'text', text: 'alpha\nbeta' }],
          source: { kind: 'tool', callId: ToolCallId('c1') },
        },
      },
    },
    {
      type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(3), time: 1_700_000_000_200,
      data: {
        stream: [], turn: 1, step: 1,
        message: {
          id: MessageId('a1'), role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'done' }],
        },
      },
    },
  ] as SessionEvent[]
  await startFullscreen(vt, events, copied)
  // Expand the folded card through its painted header row, then select the
  // expanded body through the real pointer journey.
  const headerRow = vt.getViewport().findIndex(line => line.includes('Bash'))
  assert.ok(headerRow >= 0, vt.getViewport().join('\n'))
  vt.sendInput(`\x1b[<0;2;${headerRow + 1}M`)
  vt.sendInput(`\x1b[<0;2;${headerRow + 1}m`)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('alpha\nbeta'), text)
  assert.ok(!text.includes('$ printf'), text)
  assert.ok(!text.includes('[ok]'), text)
  assert.ok(text.includes('done'), text)
})

test('a resize between press and release refuses the stale logical range', async () => {
  const vt = new VirtualTerminal(56, 24)
  const copied: string[] = []
  await startFullscreen(vt, [assistantEvent(0, 0, 0, 'alpha beta gamma delta epsilon')], copied)
  vt.sendInput('\x1b[<0;1;2M')
  vt.sendInput('\x1b[<32;20;2M')
  vt.resize(40, 24)
  await vt.waitForRender()
  vt.sendInput('\x1b[<0;20;2m')
  await vt.waitForRender()
  assert.deepEqual(copied, [])
})

test('fullscreen selection copies expanded Thinking and the answer without its card chrome', async () => {
  const vt = new VirtualTerminal(56, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([
    { kind: 'thinking', turn: 0, text: 'reasoning line one\nreasoning line two' },
    { kind: 'assistant', turn: 0, text: 'the answer' },
  ])
  app.setFullscreen(true)
  await vt.waitForRender()
  // Open the Thinking card through its painted header row.
  const thinkingRow = vt.getViewport().findIndex(line => line.includes('Thinking'))
  assert.ok(thinkingRow >= 0, vt.getViewport().join('\n'))
  vt.sendInput(`\x1b[<0;2;${thinkingRow + 1}M`)
  vt.sendInput(`\x1b[<0;2;${thinkingRow + 1}m`)
  await vt.waitForRender()
  // Leave the double-click window so the following drag is a fresh gesture.
  await new Promise(resolve => setTimeout(resolve, 650)) // Reason: the fork's multi-click window is wall-clock time.
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('reasoning line one\nreasoning line two'), text)
  assert.ok(text.includes('the answer'), text)
})

test('the same visible Assistant body copies identically in Full, Compact and Focus presets', async () => {
  const source = 'A paragraph that wraps across the visible transcript width and keeps its logical words.'
  const copyIn = async (preset: 'full' | 'compact' | 'focus'): Promise<string | undefined> => {
    const vt = new VirtualTerminal(56, 28)
    const copied: string[] = []
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
      displayState: { preset },
      copySelection: async text => {
        copied.push(text)
        return true
      },
    })
    app.start()
    started.add(app)
    app.setTranscript([{ kind: 'assistant', turn: 0, text: source }])
    app.setFullscreen(true)
    await vt.waitForRender()
    await dragTranscript(vt)
    assert.equal(copied.length, 1, `${preset}:\n${vt.getViewport().join('\n')}`)
    const text = copied[0]
    await app.dispose()
    started.delete(app)
    return text
  }
  const full = await copyIn('full')
  assert.equal(await copyIn('compact'), full)
  assert.equal(await copyIn('focus'), full)
})

test('fullscreen selection copies a read card body without its line-number gutter', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const events: SessionEvent[] = [
    userEvent(0, 'read it'),
    {
      type: 'tool/call', seq: SessionSeq(1), time: 1_700_000_000_001,
      data: {
        turn: 1, step: 0, callId: ToolCallId('c2'), name: 'read',
        arguments: JSON.stringify({ path: 'src/x.ts' }),
      },
    },
    {
      type: 'tool/result', seq: SessionSeq(2), time: 1_700_000_000_100,
      data: {
        turn: 1, step: 0,
        message: {
          id: MessageId('r2'), role: 'tool', toolCallId: ToolCallId('c2'),
          content: [{ type: 'text', text: '<path>src/x.ts</path><type>text</type><content>1: alpha\n2: \n3: beta</content>' }],
          source: { kind: 'tool', callId: ToolCallId('c2') },
        },
      },
    },
    assistantEvent(3, 1, 1, 'done'),
  ] as SessionEvent[]
  await startFullscreen(vt, events, copied)
  if (!vt.getViewport().some(line => line.includes('alpha'))) {
    const headerRow = vt.getViewport().findIndex(line => line.includes('Read'))
    assert.ok(headerRow >= 0, vt.getViewport().join('\n'))
    vt.sendInput(`\x1b[<0;2;${headerRow + 1}M`)
    vt.sendInput(`\x1b[<0;2;${headerRow + 1}m`)
    await vt.waitForRender()
  }
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('alpha\n\nbeta'), text)
  assert.ok(!text.includes('│ alpha'), text)
})


test('fullscreen selection keeps a folded multi-line command blank line', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const events: SessionEvent[] = [
    userEvent(0, 'run it'),
    {
      type: 'tool/call', seq: SessionSeq(1), time: 1_700_000_000_001,
      data: {
        turn: 1, step: 0, callId: ToolCallId('c4'), name: 'bash',
        arguments: JSON.stringify({ command: 'echo a\n\necho b' }),
      },
    },
    {
      type: 'tool/result', seq: SessionSeq(2), time: 1_700_000_000_100,
      data: {
        turn: 1, step: 0,
        message: {
          id: MessageId('r4'), role: 'tool', toolCallId: ToolCallId('c4'),
          content: [{ type: 'text', text: 'a\n\nb' }],
          source: { kind: 'tool', callId: ToolCallId('c4') },
        },
      },
    },
    assistantEvent(3, 1, 1, 'done'),
  ] as SessionEvent[]
  await startFullscreen(vt, events, copied)
  // The card starts folded (the Full transcript previews the command); the
  // blank command line is a real source row painted only with the prompt
  // indent, so it must survive as one hard newline.
  const text = vt.getViewport().join('\n')
  assert.ok(text.includes('echo a') && text.includes('echo b'), text)
  await dragTranscript(vt)
  assert.equal(copied.length, 1, text)
  const payload = copied[0] ?? ''
  assert.ok(payload.includes('echo a\n\necho b'), payload)
})
