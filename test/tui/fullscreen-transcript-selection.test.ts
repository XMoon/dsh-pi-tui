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
import { type Component, Container, resetCapabilitiesCache, ScrollView, setCapabilities, Text, TuiAltScreen } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { FocusLivePaddingComponent } from '../../src/tui/components/transcript-leaves.ts'
import { VisualAssistantBody } from '../../src/tui/components/transcript/visual-assistant-body.ts'
import { markdownTheme } from '../../src/tui/theme/runtime.ts'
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

test('fullscreen selection copies a composed Markdown answer without padding or soft wraps', async () => {
  const vt = new VirtualTerminal(72, 44)
  const copied: string[] = []
  await startFullscreen(vt, [
    assistantEvent(0, 0, 0, [
      'Intro with a long sentence that must wrap across display rows and keep exactly one space.',
      'See https://example.com/a/very/long/path?query=value&x=1 for the reference.',
      'CJK 这是一段很长的中文内容，用来验证折行后不会插入或丢失空格。',
      '',
      '- item one that is long enough to wrap as well',
      '  > quoted paragraph that wraps inside the nested item',
      '  - nested child',
      '',
      '```yaml',
      'key: value',
      'list:',
      '  - one',
      '```',
      '',
      '| col | 值 |',
      '| --- | --- |',
      '| a | 1 |',
    ].join('\n')),
  ], copied)
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('Intro with a long sentence that must wrap across display rows and keep exactly one space.'), text)
  assert.ok(text.includes('https://example.com/a/very/long/path?query=value&x=1'), text)
  assert.ok(text.includes('CJK 这是一段很长的中文内容'), text)
  assert.ok(!text.includes('```'), text)
  assert.ok(text.includes('key: value\nlist:\n  - one'), text)
  assert.match(text, /^ {4}[-•] nested child$/mu)
  assert.ok(text.includes('quoted paragraph that wraps inside the nested item'), text)
  assert.ok(!text.includes('│ quoted'), text)
  assert.match(text, /│ a +│ 1 +│/u)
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
        arguments: JSON.stringify({ command: 'echo a\n\necho b\necho c\necho d' }),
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
  assert.ok(payload.includes('more command lines'), payload)
})

test('fullscreen selection copies an expanded diff body without signs or gutters', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const events: SessionEvent[] = [
    userEvent(0, 'edit it'),
    {
      type: 'tool/call', seq: SessionSeq(1), time: 1_700_000_000_001,
      data: {
        turn: 1, step: 0, callId: ToolCallId('c5'), name: 'edit',
        arguments: JSON.stringify({ file_path: 'x.ts', old_string: 'a\nb', new_string: 'a\nB' }),
      },
    },
    {
      type: 'tool/result', seq: SessionSeq(2), time: 1_700_000_000_100,
      data: {
        turn: 1, step: 0,
        message: {
          id: MessageId('r5'), role: 'tool', toolCallId: ToolCallId('c5'),
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'tool', callId: ToolCallId('c5') },
        },
      },
    },
    assistantEvent(3, 1, 1, 'done'),
  ] as SessionEvent[]
  await startFullscreen(vt, events, copied)
  const headerRow = vt.getViewport().findIndex(line => line.includes('Edit'))
  assert.ok(headerRow >= 0, vt.getViewport().join('\n'))
  vt.sendInput(`\x1b[<0;2;${headerRow + 1}M`)
  vt.sendInput(`\x1b[<0;2;${headerRow + 1}m`)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('a\nb\nB'), text)
  assert.ok(!text.includes('- b') && !text.includes('+ B'), text)
})

test('fullscreen selection copies a Context notice body without the card indent', async () => {
  const vt = new VirtualTerminal(64, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'system',
    turn: 0,
    text: 'notice body line one\nnotice body line two',
    label: 'agent-message',
    icon: 'context-generic',
    context: true,
    contextPresentation: { form: 'relay', sourceKind: 'agent-message', senderSessionId: 'child-2', role: 'inject' },
  } as Extract<import('../../src/transcript.ts').TranscriptMessage, { kind: 'system' }>])
  app.setFullscreen(true)
  await vt.waitForRender()
  const viewport = vt.getViewport().join('\n')
  assert.ok(viewport.includes('notice body line one') && viewport.includes('notice body line two'), viewport)
  await dragTranscript(vt)
  assert.equal(copied.length, 1, viewport)
  const text = copied[0] ?? ''
  assert.ok(text.includes('notice body line one\nnotice body line two'), text)
  assert.ok(!text.includes('  notice body line one'), text)
})

test('fullscreen selection copies Workflow member text without the disclosure chrome', async () => {
  const vt = new VirtualTerminal(72, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'workflow',
    turn: 0,
    runId: 'run-1' as never,
    name: 'audit',
    status: 'running',
    members: [{
      seq: 0,
      label: 'worker one',
      phase: 'Build',
      childId: 'child-1' as never,
      status: 'running',
    }],
  } as Extract<import('../../src/transcript.ts').TranscriptMessage, { kind: 'workflow' }>])
  app.setFullscreen(true)
  await vt.waitForRender()
  const viewport = vt.getViewport().join('\n')
  assert.ok(viewport.includes('worker one'), viewport)
  await dragTranscript(vt)
  assert.equal(copied.length, 1, viewport)
  const text = copied[0] ?? ''
  assert.ok(text.includes('worker one'), text)
  assert.ok(!text.includes('  worker one'), text)
})

test('a plain transcript click never writes the clipboard', async () => {
  const vt = new VirtualTerminal(56, 24)
  const copied: string[] = []
  await startFullscreen(vt, [userEvent(0, 'hello there'), assistantEvent(1, 0, 0, 'the answer')], copied)
  const row = vt.getViewport().findIndex(line => line.includes('the answer'))
  assert.ok(row >= 0, vt.getViewport().join('\n'))
  vt.sendInput(`\x1b[<0;1;${row + 1}M`)
  vt.sendInput(`\x1b[<0;1;${row + 1}m`)
  await vt.waitForRender()
  assert.deepEqual(copied, [])
})

test('fullscreen selection copies a PTC sub-call body through its nested card', async () => {
  const vt = new VirtualTerminal(72, 34)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'tool',
    turn: 0,
    name: 'run_code',
    args: '{}',
    result: 'ok',
    status: 'ok',
    subCalls: [{
      kind: 'tool',
      turn: 0,
      name: 'bash',
      args: JSON.stringify({ command: 'echo hello' }),
      result: 'hello',
      status: 'ok',
      subCallId: 's1',
      parentCallId: 'root-1',
      rootCallId: 'root-1',
    }],
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  const headerRow = vt.getViewport().findIndex(line => line.includes('Run code'))
  if (headerRow >= 0) {
    vt.sendInput(`\x1b[<0;2;${headerRow + 1}M`)
    vt.sendInput(`\x1b[<0;2;${headerRow + 1}m`)
    await vt.waitForRender()
  }
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('hello'), text)
  assert.ok(!text.includes('  hello'), text)
})

test('a fresh fullscreen session starts a fresh logical selection', async () => {
  const vt = new VirtualTerminal(56, 24)
  const copied: string[] = []
  const app = await startFullscreen(vt, [assistantEvent(0, 0, 0, 'alpha beta')], copied)
  await dragTranscript(vt)
  assert.equal(copied.length, 1)
  app.setFullscreen(false)
  await vt.waitForRender()
  app.setFullscreen(true)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.deepEqual(copied, ['alpha beta', 'alpha beta'])
})

test('fullscreen selection copies search match text without the file and line gutters', async () => {
  const vt = new VirtualTerminal(72, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    workspaceRoot: '/ws',
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: () => undefined,
      result: () => ({
        card: 'search',
        shape: 'matches',
        files: [{ path: '/ws/src/foo.ts', matches: [{ lineNumber: 12, line: 'const a = 1' }] }],
        truncated: true,
        total: 42,
      }),
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep',
    args: '{"pattern":"const","path":"/ws/src"}',
    result: '12: const a = 1', status: 'ok', resultBlocks: [],
  }])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('const a = 1')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('const a = 1'), text)
  assert.ok(text.includes('… truncated — 42 total matches'), text)
  assert.ok(!text.includes('12 │'), text)
  assert.ok(!text.includes('src/foo.ts'), text)
})

test('fullscreen selection copies a local shell card command and body', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'echo alpha', result: 'alpha\n[exit 0]', status: 'ok',
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('echo alpha')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const folded = copied[0] ?? ''
  assert.ok(folded.includes('echo alpha'), folded)
  assert.ok(!folded.includes('$ echo alpha'), folded)
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.trim() === 'alpha'), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 2, vt.getViewport().join('\n'))
  assert.ok((copied[1] ?? '').includes('alpha'), copied[1])
})

test('fullscreen selection keeps raw diff markers and file headers', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: '{}',
    result: 'diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new',
    status: 'ok',
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('+new')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('diff --git a/x b/x'), text)
  assert.ok(text.includes('-old') && text.includes('+new'), text)
})

test('fullscreen selection copies a pending steer without its status chrome', async () => {
  const vt = new VirtualTerminal(64, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'working' }])
  app.setFullscreen(true)
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'p1', text: 'pending steer text', status: 'steering', foldableText: true } }],
    running: true,
  })
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('pending steer text')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('pending steer text'), text)
  assert.ok(!text.includes('steering…'), text)
})

test('Focus live padding rows never add fake blank lines to a logical copy', async () => {
  const vt = new VirtualTerminal(24, 8)
  const copied: string[] = []
  const tui = new TuiAltScreen(vt, false, undefined, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  try {
    const root = new Container()
    root.addChild(new FocusLivePaddingComponent(() => 3, () => true))
    root.addChild(new Text('body text', 0, 0))
    tui.setLayoutRoot(new ScrollView(root, { primary: true, selectionCopy: 'logical' }))
    tui.start()
    await vt.waitForRender()
    vt.sendInput('\x1b[<0;1;1M')
    vt.sendInput('\x1b[<32;20;4M')
    vt.sendInput('\x1b[<0;20;4m')
    await vt.waitForRender()
    assert.deepEqual(copied, ['body text'])
  } finally {
    tui.stop()
  }
})

test('fullscreen selection copies a legacy Context body instead of dropping it', async () => {
  const vt = new VirtualTerminal(64, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{ kind: 'system', turn: 0, text: 'legacy line one\nlegacy line two', context: true }])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('legacy line one')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.deepEqual(copied, ['legacy line one\nlegacy line two'])
})

test('fullscreen selection copies search path results without the list indent', async () => {
  const vt = new VirtualTerminal(64, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    workspaceRoot: '/ws',
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: () => undefined,
      result: () => ({ card: 'search', shape: 'paths', paths: ['/ws/src/a.ts', '/ws/src/b.ts'], truncated: false, total: 2 }),
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{ kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"x"}', result: 'src/a.ts', status: 'ok' }])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('src/a.ts')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.deepEqual(copied, ['src/a.ts\nsrc/b.ts'])
})

test('fullscreen selection omits a pure empty PTC fragment like the base projection', async () => {
  const vt = new VirtualTerminal(72, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: name => name === 'plan'
        ? { card: 'generic', title: 'plan', content: [{ type: 'text', text: 'para one\n\npara two' }] }
        : undefined,
      result: () => undefined,
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'run_code', args: '{}', result: 'ok', status: 'ok',
    subCalls: [{
      kind: 'tool', turn: 0, name: 'plan', args: '{}', result: '', status: 'ok',
      subCallId: 's1', parentCallId: 'root-1', rootCallId: 'root-1',
    }],
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('para one')), vt.getViewport().join('\n'))
  const viewport = vt.getViewport()
  const first = viewport.findIndex(line => line.includes('para one'))
  const second = viewport.findIndex(line => line.includes('para two'))
  assert.ok(first >= 0 && second === first + 1, viewport.join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, viewport.join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('para one\npara two'), text)
  assert.ok(!text.includes('para one\n\npara two'), text)
  assert.ok(!text.includes('  para one'), text)
})

test('fullscreen selection keeps a folded generic preview visible as a legacy row', async () => {
  const vt = new VirtualTerminal(64, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch', args: '{}',
    result: 'diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new', status: 'ok',
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('diff --git')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.ok((copied[0] ?? '').includes('diff --git'), copied[0])
})

test('an opaque VisualAssistant child keeps its visible text as a legacy row', async () => {
  class RawBody implements Component {
    invalidate(): void {}
    render(): string[] {
      return ['opaque visual text']
    }
  }
  const body = new VisualAssistantBody({
    pieces: [],
    definitions: [],
    blocks: [{} as never],
    theme: markdownTheme,
    markdownOptions: {},
    paint: text => text,
    requestRender: () => {},
    figure: () => { throw new Error('no figure expected') },
    nonText: () => new RawBody(),
  })
  const vt = new VirtualTerminal(40, 8)
  const copied: string[] = []
  const tui = new TuiAltScreen(vt, false, undefined, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  try {
    tui.setLayoutRoot(new ScrollView(body, { primary: true, selectionCopy: 'logical' }))
    tui.start()
    await vt.waitForRender()
    vt.sendInput('\x1b[<0;1;1M')
    vt.sendInput('\x1b[<32;30;1M')
    vt.sendInput('\x1b[<0;30;1m')
    await vt.waitForRender()
    assert.deepEqual(copied, ['opaque visual text'])
  } finally {
    tui.stop()
  }
})

test('fullscreen Relay selection carries narrow whitespace across a line', async () => {
  const vt = new VirtualTerminal(16, 24)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'system', turn: 0, text: 'abcdefghijk  \n\n\nxyz', label: 'agent-message',
    icon: 'context-generic', context: true,
    contextPresentation: { form: 'relay', sourceKind: 'agent-message', senderSessionId: 'child-2', role: 'inject' },
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('abcdefghijk')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.ok((copied[0] ?? '').includes('abcdefghijk  \n\n\nxyz'), JSON.stringify(copied[0]))
  assert.ok(!(copied[0] ?? '').includes('abcdefghijk  \n  \n'), copied[0])
})

test('fullscreen selection copies a labeled folded Context summary', async () => {
  const vt = new VirtualTerminal(64, 24)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'system', turn: 0, text: 'payload body', label: 'Background job',
    summary: 'the summary', icon: 'context-notice', context: true,
    contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' },
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('the summary')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.ok((copied[0] ?? '').includes('the summary'), copied[0])
})

test('an SVG thumbnail text fallback stays copyable', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const { SvgThumbnail } = await import('../../src/tui/components/media/svg-thumbnail.ts')
  const thumbnail = new SvgThumbnail(
    'digest',
    '<svg/>',
    320,
    {
      get: () => ({ state: 'loading' }),
      load: () => {},
      subscribe: () => () => {},
    } as never,
    { fallbackColor: text => text },
    () => {},
    undefined,
    undefined,
    'kitty',
  )
  const vt = new VirtualTerminal(40, 8)
  const copied: string[] = []
  const tui = new TuiAltScreen(vt, false, undefined, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  try {
    tui.setLayoutRoot(new ScrollView(thumbnail, { primary: true, selectionCopy: 'logical' }))
    tui.start()
    await vt.waitForRender()
    assert.ok(vt.getViewport().some(line => line.includes('Rendering SVG')), vt.getViewport().join('\n'))
    vt.sendInput('\x1b[<0;1;1M')
    vt.sendInput('\x1b[<32;35;1M')
    vt.sendInput('\x1b[<0;35;1m')
    await vt.waitForRender()
    assert.deepEqual(copied, ['Rendering SVG image…'])
  } finally {
    thumbnail.dispose()
    tui.stop()
    resetCapabilitiesCache()
  }
})

test('fullscreen selection keeps a folded diff visible truncation hint', async () => {
  const vt = new VirtualTerminal(64, 30)
  const copied: string[] = []
  const oldText = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n')
  const newText = Array.from({ length: 20 }, (_, index) => `changed ${index}`).join('\n')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'edit',
    args: JSON.stringify({ file_path: 'x.ts', old_string: oldText, new_string: newText }),
    result: 'ok', status: 'ok',
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('more changes hidden')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.ok((copied[0] ?? '').includes('more changes hidden'), copied[0])
})

test('expanded Notice keeps its base paint and does not invent an omitted empty line', async () => {
  const vt = new VirtualTerminal(64, 24)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'system', turn: 0, text: 'alpha\n\nbeta', label: 'subagent-settled',
    icon: 'context-notice', context: true,
    contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' },
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const alpha = viewport.findIndex(line => line.includes('alpha'))
  const beta = viewport.findIndex(line => line.includes('beta'))
  assert.ok(alpha >= 0 && beta === alpha + 1, viewport.join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, viewport.join('\n'))
  assert.ok((copied[0] ?? '').includes('alpha\nbeta'), copied[0])
  assert.ok(!(copied[0] ?? '').includes('alpha\n\nbeta'), copied[0])
})

test('Relay keeps a real painted whitespace-only body line selectable', async () => {
  const vt = new VirtualTerminal(64, 24)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([{
    kind: 'system', turn: 0, text: 'alpha\n   \nbeta', label: 'agent-message',
    icon: 'context-generic', context: true,
    contextPresentation: { form: 'relay', sourceKind: 'agent-message', senderSessionId: 'child-2', role: 'inject' },
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  const viewport = vt.getViewport()
  assert.ok(viewport.some(line => line.trim() === ''), viewport.join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, viewport.join('\n'))
  assert.ok((copied[0] ?? '').includes('alpha\n   \nbeta'), copied[0])
})

test('Focus TuiApp keeps exactly one visible Spacer boundary between two messages', async () => {
  const vt = new VirtualTerminal(64, 24)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
    copySelection: async text => {
      copied.push(text)
      return true
    },
  })
  app.start()
  started.add(app)
  app.setTranscript([
    { kind: 'user', turn: 0, text: 'first message' },
    { kind: 'assistant', turn: 0, text: 'second message' },
  ])
  app.setFullscreen(true)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.deepEqual(copied, ['first message\n\nsecond message'])
})

test('PTC generic prewrapped long text keeps its exact soft-wrap payload', async () => {
  const vt = new VirtualTerminal(72, 30)
  const copied: string[] = []
  const longLine = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: name => name === 'plan'
        ? { card: 'generic', title: 'plan', content: [{ type: 'text', text: `${longLine}\n\npara two` }] }
        : undefined,
      result: () => undefined,
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'run_code', args: '{}', result: 'ok', status: 'ok',
    subCalls: [{
      kind: 'tool', turn: 0, name: 'plan', args: '{}', result: '', status: 'ok',
      subCallId: 's1', parentCallId: 'root-1', rootCallId: 'root-1',
    }],
  } as never])
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('alpha beta')), vt.getViewport().join('\n'))
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes(longLine), text)
  assert.ok(text.includes('para two'), text)
})

test('a narrow read presenter keeps a two-line trailing-space carry', async () => {
  const vt = new VirtualTerminal(18, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    workspaceRoot: '/ws',
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: () => undefined,
      result: () => ({
        card: 'read',
        lines: [{ number: 1, text: 'abcde  ' }, { number: 2, text: 'xyz' }],
        path: '/ws/src/x.ts',
        offset: 1,
        totalLines: 2,
      }),
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read', args: '{"path":"src/x.ts"}',
    result: '1: abcde  \n2: xyz', status: 'ok', resultBlocks: [],
  }])
  app.setFullscreen(true)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.ok((copied[0] ?? '').includes('abcde  \nxyz'), JSON.stringify(copied[0]))
})

test('a narrow terminal command keeps its hard-LF trailing-space carry', async () => {
  const vt = new VirtualTerminal(16, 30)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: () => undefined,
      result: () => ({ card: 'terminal', output: 'ok', exitCode: 0 }),
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: JSON.stringify({ command: 'abcdefghi  \nxyz' }),
    result: 'ok', status: 'ok', resultBlocks: [],
  }])
  app.setFullscreen(true)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  assert.ok((copied[0] ?? '').includes('abcdefghi  \nxyz'), JSON.stringify(copied[0]))
})

test('a web presenter keeps a multiline answer as one independent record', async () => {
  const vt = new VirtualTerminal(64, 28)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async text => {
      copied.push(text)
      return true
    },
    present: {
      call: () => undefined,
      result: () => ({ card: 'web', kind: 'search', answer: 'first\nsecond line', sources: [{ url: 'x' }], truncated: false }),
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'web_search', args: '{}',
    result: 'ok', status: 'ok', resultBlocks: [],
  }])
  app.setFullscreen(true)
  await vt.waitForRender()
  await dragTranscript(vt)
  assert.equal(copied.length, 1, vt.getViewport().join('\n'))
  const text = copied[0] ?? ''
  assert.ok(text.includes('first\nsecond line'), text)
  assert.ok(text.includes('• x'), text)
})

test('terminal output records do not leak underline ANSI state across records', async () => {
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({ card: 'terminal', output: '\x1b[4mfirst\nsecond\x1b[24m', exitCode: 0 }),
    },
  })
  app.start()
  started.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash', args: '{"command":"run"}',
    result: 'ok', status: 'ok', resultBlocks: [],
  }])
  app.setFullscreen(true)
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const firstRow = viewport.findIndex(line => line.includes('first'))
  const secondRow = viewport.findIndex(line => line.includes('second'))
  assert.ok(firstRow >= 0 && secondRow === firstRow + 1, viewport.join('\n'))
  const buffer = (vt as unknown as { xterm: { buffer: { active: { getLine(row: number): { getCell(col: number): { isUnderline(): boolean } } } } } }).xterm.buffer.active
  assert.equal(Boolean(buffer.getLine(firstRow)!.getCell(0)!.isUnderline()), true)
  assert.equal(Boolean(buffer.getLine(secondRow)!.getCell(0)!.isUnderline()), false)
})
