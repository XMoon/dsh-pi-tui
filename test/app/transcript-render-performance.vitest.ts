import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TuiApp } from '../../src/tui-app.ts'
import { AssistantMarkdownComponent } from '../../src/tui/components/transcript/assistant-markdown-source-proof.ts'
import { markdownTheme } from '../../src/tui/theme/runtime.ts'
import type { StreamingToolPreview } from '../../src/app/surface/streaming-tool-preparing.ts'
import { TranscriptFolder, assistantPresentationRevision, type TranscriptMessage, type TurnActivity } from '../../src/transcript.ts'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { setAssistantVisualPresentation } from '../../src/domain/visual/presentation.ts'
import type { PublishedVisual } from '../../src/domain/visual/publication.ts'
import type { AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const startedApps = new Set<TuiApp>()
const T0 = Date.now() - 60_000

afterEach(() => {
  for (const app of startedApps) {
    startedApps.delete(app)
    if (!app.isDisposed()) app.dispose()
  }
})

function startApp(columns = 80, rows = 30): { app: TuiApp; terminal: VirtualTerminal } {
  const terminal = new VirtualTerminal(columns, rows)
  const app = new TuiApp(terminal, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { app, terminal }
}

function assistant(turn: number, text: string): Extract<TranscriptMessage, { kind: 'assistant' }> {
  return { kind: 'assistant', turn, text }
}

function eventAt(type: string, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq, time: T0 + seq, data } as SessionEvent
}

function liveStart(turn = 1): AssistantLiveInput {
  return { kind: 'start', sessionId: 'render-perf', attemptId: 'attempt-1', turn, step: 0 }
}

function liveText(text: string, turn = 1): AssistantLiveInput {
  return {
    kind: 'chunk',
    sessionId: 'render-perf',
    attemptId: 'attempt-1',
    turn,
    step: 0,
    time: T0 + text.length,
    chunk: { type: 'text-delta', index: 0, text },
  }
}

function liveReasoning(text: string, turn = 1): AssistantLiveInput {
  return {
    kind: 'chunk',
    sessionId: 'render-perf',
    attemptId: 'attempt-1',
    turn,
    step: 0,
    time: T0 + text.length,
    chunk: { type: 'reasoning-delta', index: 0, text },
  }
}

function startLiveFolder(): TranscriptFolder {
  const folder = new TranscriptFolder()
  folder.apply([
    eventAt('turn/start', { turn: 1 }, 1),
    eventAt('user/message', {
      id: 'render-perf-user',
      role: 'user',
      content: [{ type: 'text', text: 'render performance user prompt' }],
      source: { kind: 'user' },
    }, 2),
  ])
  folder.applyLiveInput(liveStart())
  folder.applyLiveInput(liveText('seed line'))
  return folder
}

function showFolder(app: TuiApp, folder: TranscriptFolder): void {
  app.setTranscript(folder.messages(), folder.turnActivities(), undefined, [])
}

function diagnostics(app: TuiApp) {
  return app.transcriptPresentationDiagnosticsForTest()
}

function mountedComponents(app: TuiApp): unknown[] {
  const host = app as unknown as {
    messagesView: { children: Array<{ constructor: { name: string }; child?: unknown }> }
  }
  return host.messagesView.children
    .filter(child => child.constructor.name === 'TranscriptGutterComponent')
    .map(child => child.child)
}

function mountedTranscriptBatch(app: TuiApp): Array<{ rendered: readonly string[]; component: unknown }> {
  return (app as unknown as {
    mountedTranscriptBlocks: Array<{ rendered: readonly string[]; component: unknown }>
  }).mountedTranscriptBlocks
}

function mountedEntryFor(app: TuiApp, message: TranscriptMessage): {
  readonly component: unknown
  readonly rendered: readonly string[]
} {
  const entries = (app as unknown as {
    mountedTranscriptBlocks: Array<{
      block: { kind: string; message?: TranscriptMessage }
      component: unknown
      rendered: readonly string[]
    }>
  }).mountedTranscriptBlocks
  const entry = entries.find(candidate => candidate.block.kind === 'message' && candidate.block.message === message)
  assert.ok(entry !== undefined, 'the message must be present in the mounted transcript batch')
  return entry
}

function searchSelectionOf(app: TuiApp, message: TranscriptMessage): {
  readonly exact: boolean
  readonly matches: readonly unknown[]
  readonly exactPaintedSegments?: ReadonlyArray<{ readonly row: number; readonly startCol: number; readonly endCol: number }>
} | undefined {
  const entries = (app as unknown as {
    mountedTranscriptBlocks: Array<{
      block: { kind: string; message?: TranscriptMessage }
      searchSelection?: {
        readonly exact: boolean
        readonly matches: readonly unknown[]
        readonly exactPaintedSegments?: ReadonlyArray<{ readonly row: number; readonly startCol: number; readonly endCol: number }>
      }
    }>
  }).mountedTranscriptBlocks
  return entries.find(candidate => candidate.block.kind === 'message' && candidate.block.message === message)?.searchSelection
}

function startPlainAssistant(text: string): {
  app: TuiApp
  terminal: VirtualTerminal
  message: Extract<TranscriptMessage, { kind: 'assistant' }>
} {
  const { app, terminal } = startApp()
  const message = assistant(1, text)
  app.setTranscript([message])
  return { app, terminal, message }
}

test('identical indexed projections are no-op and equivalent summaries reuse the mount', () => {
  const { app } = startApp()
  const firstSummary = { kind: 'summary' as const, text: '… 4 earlier turns — window 20 turns' }
  const secondSummary = { kind: 'summary' as const, text: firstSummary.text }
  const answer = assistant(5, 'stable answer')
  app.setTranscript([firstSummary, answer])
  app.resetTranscriptPresentationDiagnosticsForTest()

  app.setTranscript([secondSummary, answer])
  const diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0)
  assert.equal(diag.contentCommits, 0)
  assert.equal(diag.noopCommits, 1)
  assert.equal(mountedComponents(app).length, 2)
  const published = (app as unknown as {
    mountedTranscriptBlocks: Array<{ block: { message?: unknown } }>
  }).mountedTranscriptBlocks
  assert.equal(published[0]?.block.message, secondSummary, 'a no-op must publish fresh equivalent block metadata')
})

test('streaming preview turn movement is structural in regular mode', () => {
  const { app } = startApp()
  const preview = (turn: number): StreamingToolPreview => ({
    callId: 'preview-call',
    argumentBytes: 1,
    turn,
    step: 0,
    index: 0,
    name: 'read',
    summary: 'src/file.ts',
  })
  app.setTranscript([], undefined, undefined, [preview(1)])
  app.resetTranscriptPresentationDiagnosticsForTest()

  app.setTranscript([], undefined, undefined, [preview(2)])
  const diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
  assert.equal(diag.mountReplacements, 0)
})

test('ordinary assistant streaming reuses only the dirty mounted block in place', async () => {
  const { app, terminal } = startApp()
  const folder = startLiveFolder()
  showFolder(app, folder)
  await terminal.waitForRender()
  const before = mountedComponents(app)
  const beforeBatch = mountedTranscriptBatch(app)
  app.resetTranscriptPresentationDiagnosticsForTest()

  folder.applyLiveInput(liveText(' changed content'))
  showFolder(app, folder)
  await terminal.waitForRender()
  const after = mountedComponents(app)
  const afterBatch = mountedTranscriptBatch(app)
  const diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0)
  assert.equal(diag.contentCommits, 1)
  assert.equal(diag.dirtyBlocks, 1)
  assert.equal(diag.mountReplacements, 0)
  assert.equal(diag.rowMapRefreshes, 1)
  assert.equal(after.length, before.length)
  assert.ok(after[after.length - 1] instanceof AssistantMarkdownComponent)
  assert.strictEqual(after[after.length - 1], before[before.length - 1],
    'the dirty Assistant Markdown component is reused in place')
  assert.ok(!beforeBatch[beforeBatch.length - 1]?.rendered.some(line => line.includes('changed content')))
  assert.ok(afterBatch[afterBatch.length - 1]?.rendered.some(line => line.includes('changed content')),
    'the rendered rows carry the appended text')
  for (let index = 0; index < beforeBatch.length - 1; index += 1) {
    assert.strictEqual(
      afterBatch[index]?.rendered,
      beforeBatch[index]?.rendered,
      `unchanged block ${index} must reuse rendered metadata`,
    )
  }
  assert.ok(terminal.getViewport().some(line => line.includes('changed content')))
  const published = (app as unknown as {
    mountedTranscriptBlocks: Array<{ block: { kind: string }; component: unknown }>
  }).mountedTranscriptBlocks
  assert.deepEqual(
    published.map(entry => entry.component),
    after,
    'the published batch must point at the physical mounted children after replacement',
  )
  app.resetTranscriptPresentationDiagnosticsForTest()
  showFolder(app, folder)
  assert.equal(diagnostics(app).noopCommits, 1)
  assert.equal(diagnostics(app).mountReplacements, 0)
  assert.equal(diagnostics(app).structuralCommits, 0)
  assert.equal(diagnostics(app).contentCommits, 0)
})


test('unchanged pending tails leave live Thinking updates to transcript publication', async () => {
  const { app, terminal } = startApp(100, 40)
  const folder = startLiveFolder()
  app.setDisplayPreset('full')
  folder.applyLiveInput(liveReasoning('initial reasoning'))
  showFolder(app, folder)
  app.toggleThinkingExpanded()
  app.setPendingInputPresentation({ queued: [], tail: [], running: true })
  await terminal.waitForRender()
  assert.ok(terminal.getViewport().join('\n').includes('initial reasoning'))

  const context = { kind: 'context' as const, row: { id: 'ctx', text: 'pending context' } }
  const scenarios = [
    { queued: [], tail: [], running: true },
    { queued: [{ id: 'q', text: 'queued followup', mode: 'followup' as const }], tail: [], running: true },
    { queued: [], tail: [context], running: true },
  ]
  for (const [index, presentation] of scenarios.entries()) {
    if (index === 2) {
      app.setPendingInputPresentation(presentation)
      await terminal.waitForRender()
      assert.ok(terminal.getViewport().join('\n').includes(context.row.text))
    }
    const delta = 'reasoning-witness-' + index
    folder.applyLiveInput(liveReasoning('\n' + delta))
    app.setPendingInputPresentation(structuredClone(presentation))
    await terminal.waitForRender()
    const view = terminal.getViewport().join('\n')
    assert.ok(view.includes('initial reasoning'), 'the expanded Thinking card remains visible')
    assert.ok(!view.includes(delta), 'a pending-only refresh must not publish an unpublished Thinking delta')
    if (index === 1) assert.ok(view.includes('queued followup'), 'the changed queue still paints')
    if (index === 2) assert.ok(view.includes(context.row.text), 'the unchanged pending context remains visible')

    showFolder(app, folder)
    await terminal.waitForRender()
    assert.ok(terminal.getViewport().join('\n').includes(delta), 'normal transcript publication paints the delta')
  }
})

test('Focus collapsed and expanded streaming stays on the content path', () => {
  const { app } = startApp()
  const folder = startLiveFolder()
  app.setDisplayPreset('focus')
  showFolder(app, folder)
  app.resetTranscriptPresentationDiagnosticsForTest()

  folder.applyLiveInput(liveReasoning('reasoning update'))
  showFolder(app, folder)
  let diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0)
  assert.equal(diag.contentCommits, 1)

  app.toggleFocusTurn(1)
  app.resetTranscriptPresentationDiagnosticsForTest()
  folder.applyLiveInput(liveReasoning('expanded reasoning update'))
  showFolder(app, folder)
  diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0)
  assert.equal(diag.contentCommits, 1)
})

test('live turn finalization is structural when Focus projection shape changes', () => {
  const { app } = startApp()
  const folder = startLiveFolder()
  app.setDisplayPreset('focus')
  showFolder(app, folder)
  app.resetTranscriptPresentationDiagnosticsForTest()

  folder.applyLiveInput({
    kind: 'end',
    sessionId: 'render-perf',
    attemptId: 'attempt-1',
    turn: 1,
    step: 0,
    status: 'committed',
    settlement: 'attempt',
  })
  folder.apply([eventAt('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: {
      id: 'render-perf-final',
      role: 'assistant',
      content: [{ type: 'text', text: 'final answer' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
  }, 3)])
  folder.apply([eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4)])
  showFolder(app, folder)
  const diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
})

test('read-group reflow is structural when grouped card topology changes', () => {
  const { app } = startApp()
  const folder = new TranscriptFolder()
  const readResult = (seq: number, callId: string, text: string): SessionEvent => eventAt('tool/result', {
    turn: 0,
    step: 0,
    message: {
      id: `read-${seq}`,
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text }],
      source: { kind: 'tool', callId },
    },
  }, seq)
  folder.apply([
    eventAt('turn/start', { turn: 0 }, 1),
    eventAt('tool/call', { turn: 0, step: 0, callId: 'r1', name: 'read', arguments: '{}' }, 2),
    readResult(3, 'r1', 'first'),
    eventAt('tool/call', { turn: 0, step: 0, callId: 'r2', name: 'read', arguments: '{}' }, 4),
    eventAt('turn/start', { turn: 1 }, 5),
    eventAt('user/message', {
      id: 'reflow-user', role: 'user', content: [{ type: 'text', text: 'next turn' }], source: { kind: 'user' },
    }, 6),
  ])
  app.setTranscript(folder.messages(), folder.turnActivities())
  app.resetTranscriptPresentationDiagnosticsForTest()

  folder.apply([readResult(7, 'r2', 'second')])
  app.setTranscript(folder.messages(), folder.turnActivities())
  const diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
})

test('append and window navigation are structural commits', () => {
  const { app } = startApp()
  const initial = [assistant(1, 'first')]
  app.setTranscript(initial)
  app.resetTranscriptPresentationDiagnosticsForTest()

  app.setTranscript([...initial, assistant(1, 'second')])
  let diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)

  const messages = Array.from({ length: 25 }, (_, turn) => assistant(turn, `turn ${turn}`))
  app.setTranscript(messages.slice(5), undefined, { mode: 'latest', firstTurn: 5, lastTurn: 24 })
  app.resetTranscriptPresentationDiagnosticsForTest()
  app.setTranscript(messages.slice(0, 11), undefined, { mode: 'history', endTurn: 10, firstTurn: 0, lastTurn: 10 })
  diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.structuralFallbacks, 0)
})

test('zero-height mount transitions fall back structurally', () => {
  const { app } = startApp()
  const message = assistant(1, '')
  app.setTranscript([message])
  app.resetTranscriptPresentationDiagnosticsForTest()

  message.text = 'visible after the zero-height state'
  app.setTranscript([message])
  let diag = diagnostics(app)
  assert.equal(diag.structuralFallbacks, 1)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)

  app.resetTranscriptPresentationDiagnosticsForTest()
  message.text = ''
  app.setTranscript([message])
  diag = diagnostics(app)
  assert.equal(diag.structuralFallbacks, 1)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
})

test('structural fallback diagnostics retain partial dirty work', () => {
  const { app } = startApp()
  const first: TranscriptMessage = { kind: 'user', turn: 1, text: 'a' }
  const second = assistant(1, '')
  app.setTranscript([first, second])
  app.resetTranscriptPresentationDiagnosticsForTest()

  first.text = 'changed'
  second.text = 'now visible'
  app.setTranscript([first, second])
  const diag = diagnostics(app)
  assert.equal(diag.structuralFallbacks, 1)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.dirtyBlocks, 1)
  assert.equal(diag.mountReplacements, 1)
  assert.equal(diag.contentCommits, 0)
})

test('streaming multi-paragraph markdown with completed code blocks reuses one AssistantMarkdownComponent', async () => {
  const { app, terminal } = startApp(100, 60)
  const folder = new TranscriptFolder()
  folder.apply([
    eventAt('turn/start', { turn: 1 }, 1),
    eventAt('user/message', {
      id: 'streaming-markdown-user',
      role: 'user',
      content: [{ type: 'text', text: 'stream a long markdown answer' }],
      source: { kind: 'user' },
    }, 2),
  ])
  folder.applyLiveInput(liveStart())
  const theme = markdownTheme as { highlightCode?: (code: string, lang?: string) => string[] }
  const originalHighlight = theme.highlightCode
  const highlightCalls: Array<{ readonly code: string; readonly lang: string | undefined }> = []
  theme.highlightCode = (code, lang) => {
    highlightCalls.push({ code, lang })
    return code.split('\n')
  }
  try {
    const initialText = [
      'Opening paragraph with **bold** text.',
      '',
      '```ts',
      'const alpha = 1',
      'const beta = 2',
      '```',
      '',
      'Middle paragraph.',
      '',
      '```js',
      'function gamma() { return 3 }',
      '```',
      '',
      'Tail starts here.',
    ].join('\n')
    folder.applyLiveInput(liveText(initialText))
    showFolder(app, folder)
    await terminal.waitForRender()
    const assistantMessage = folder.messages().find(
      (message): message is Extract<TranscriptMessage, { kind: 'assistant' }> => message.kind === 'assistant',
    )
    assert.ok(assistantMessage !== undefined)
    const initialEntry = mountedEntryFor(app, assistantMessage)
    assert.ok(initialEntry.component instanceof AssistantMarkdownComponent)
    const initialComponent = initialEntry.component
    const initialMarkdown = (initialComponent as unknown as { markdown: unknown }).markdown
    assert.deepEqual(highlightCalls.map(call => call.lang), ['ts', 'js'],
      'each completed code block highlights once initially')
    let revision = assistantPresentationRevision(assistantMessage)
    app.resetTranscriptPresentationDiagnosticsForTest()

    for (let chunk = 1; chunk <= 5; chunk += 1) {
      const marker = `Streamed chunk ${chunk} ${'grows '.repeat(chunk)}`.trimEnd()
      folder.applyLiveInput(liveText(`\n\n${marker}.`))
      const liveMessage = folder.messages().find(
        (message): message is Extract<TranscriptMessage, { kind: 'assistant' }> => message.kind === 'assistant',
      )
      assert.strictEqual(liveMessage, assistantMessage, 'the folder streams into the same Assistant row')
      assert.ok(assistantPresentationRevision(assistantMessage) > revision,
        'the live chunk advances assistantPresentationRevision')
      revision = assistantPresentationRevision(assistantMessage)
      showFolder(app, folder)
      await terminal.waitForRender()
      const entry = mountedEntryFor(app, assistantMessage)
      assert.strictEqual(entry.component, initialComponent,
        'the streaming Assistant keeps its AssistantMarkdownComponent instance')
      assert.strictEqual((entry.component as unknown as { markdown: unknown }).markdown, initialMarkdown,
        'the Markdown renderer and its block/highlight caches stay the same instance')
      assert.deepEqual(highlightCalls.map(call => call.lang), ['ts', 'js'],
        `completed code blocks are not re-highlighted at streaming chunk ${chunk}`)
      assert.ok(terminal.getViewport().join('\n').includes(marker), `the viewport paints streaming chunk ${chunk}`)
    }
    const diag = diagnostics(app)
    assert.equal(diag.mountReplacements, 0, 'in-place streaming never replaces the mount')
    assert.equal(diag.contentCommits, 5, 'each streamed chunk is one content commit')
    assert.equal(diag.structuralCommits, 0)
  } finally {
    if (originalHighlight === undefined) delete theme.highlightCode
    else theme.highlightCode = originalHighlight
  }
})

test('an interrupted streaming assistant rebuilds its card', async () => {
  const { app, terminal, message } = startPlainAssistant('initial answer')
  const original = mountedEntryFor(app, message).component
  assert.ok(original instanceof AssistantMarkdownComponent)
  app.resetTranscriptPresentationDiagnosticsForTest()

  message.interrupted = true
  message.text = 'interrupted body'
  app.setTranscript([message])
  const rebuilt = mountedEntryFor(app, message).component
  const diag = diagnostics(app)
  assert.notStrictEqual(rebuilt, original, 'the interrupted wrapper is a new component')
  assert.ok(!(rebuilt instanceof AssistantMarkdownComponent))
  assert.equal(diag.contentCommits, 1)
  assert.equal(diag.mountReplacements, 1)
  assert.equal(diag.structuralCommits, 0)
  await terminal.waitForRender()
  const view = terminal.getViewport().join('\n')
  assert.ok(view.includes('interrupted body'))
  assert.ok(view.includes('(interrupted)'))
  assert.ok(!view.includes('initial answer'))
})

test('a pure action-card fence transition rebuilds to the empty body card', async () => {
  const { app, terminal, message } = startPlainAssistant('initial answer')
  const original = mountedEntryFor(app, message).component
  assert.ok(original instanceof AssistantMarkdownComponent)
  app.resetTranscriptPresentationDiagnosticsForTest()

  message.text = ['```action-card', '{"action":"enable_official_plugin","title":"Plugin"}', '```'].join('\n')
  app.setTranscript([message])
  const rebuilt = mountedEntryFor(app, message).component
  const diag = diagnostics(app)
  assert.notStrictEqual(rebuilt, original)
  assert.ok(!(rebuilt instanceof AssistantMarkdownComponent))
  assert.equal(diag.structuralFallbacks, 1)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
  await terminal.waitForRender()
  assert.ok(!terminal.getViewport().join('\n').includes('initial answer'))
})

test('deliverables arriving on a streaming assistant rebuild the wrapped card', async () => {
  const { app, terminal, message } = startPlainAssistant('initial answer')
  const original = mountedEntryFor(app, message).component
  assert.ok(original instanceof AssistantMarkdownComponent)
  app.resetTranscriptPresentationDiagnosticsForTest()

  message.deliverables = [{ path: '/ws/report.md' }]
  message.text = 'final answer'
  app.setTranscript([message])
  const rebuilt = mountedEntryFor(app, message).component
  const diag = diagnostics(app)
  assert.notStrictEqual(rebuilt, original)
  assert.ok(!(rebuilt instanceof AssistantMarkdownComponent))
  assert.equal(diag.contentCommits, 1)
  assert.equal(diag.mountReplacements, 1)
  assert.equal(diag.structuralCommits, 0)
  await terminal.waitForRender()
  const view = terminal.getViewport().join('\n')
  assert.ok(view.includes('final answer'))
  assert.ok(view.includes('report.md'))
})

test('a theme change rebuilds the streaming Assistant Markdown card', async () => {
  const { app, terminal, message } = startPlainAssistant('initial answer')
  const original = mountedEntryFor(app, message).component
  assert.ok(original instanceof AssistantMarkdownComponent)
  app.resetTranscriptPresentationDiagnosticsForTest()

  app.applyTheme('light')
  await terminal.waitForRender()
  const rebuilt = mountedEntryFor(app, message).component
  assert.notStrictEqual(rebuilt, original)
  assert.ok(rebuilt instanceof AssistantMarkdownComponent)
  assert.ok(terminal.getViewport().join('\n').includes('initial answer'))
  app.applyTheme('dark')
  await terminal.waitForRender()
})

test('a fold change rebuilds the streaming Assistant Markdown card', () => {
  const { app, message } = startPlainAssistant('initial answer')
  const original = mountedEntryFor(app, message).component
  assert.ok(original instanceof AssistantMarkdownComponent)
  app.resetTranscriptPresentationDiagnosticsForTest()

  app.setTranscriptDetailExpanded(true)
  const rebuilt = mountedEntryFor(app, message).component
  assert.notStrictEqual(rebuilt, original)
  assert.ok(rebuilt instanceof AssistantMarkdownComponent)
  assert.equal(mountedEntryFor(app, message).component, rebuilt)
})

test('active search falls back structurally on streamed text and proves the latest source range', async () => {
  const { app, terminal } = startApp(100, 30)
  const message = assistant(1, 'needle before')
  app.setFullscreen(true)
  app.setTranscript([message])
  await terminal.waitForRender()
  const setTarget = (range: { readonly start: number; readonly end: number }): void => {
    app.setTranscriptSearchTarget({
      query: 'needle',
      match: {
        id: 1,
        turn: 1,
        occurrence: 0,
        source: { kind: 'message' },
        sourceOccurrence: 0,
        normalizedSourceRange: range,
      },
      message,
    })
  }
  setTarget({ start: 0, end: 6 })
  assert.equal(searchSelectionOf(app, message)?.exact, true)
  assert.deepEqual(searchSelectionOf(app, message)?.exactPaintedSegments, [{ row: 0, startCol: 4, endCol: 10 }])

  app.resetTranscriptPresentationDiagnosticsForTest()
  message.text = 'prefix needle after'
  app.setTranscript([message])
  const diag = diagnostics(app)
  assert.equal(diag.structuralFallbacks, 1)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
  assert.equal(searchSelectionOf(app, message)?.exact, false, 'the stale source range is not proven')
  assert.equal(searchSelectionOf(app, message)?.exactPaintedSegments, undefined)
  await terminal.waitForRender()
  const view = terminal.getViewport().join('\n')
  assert.ok(view.includes('prefix needle after'))
  assert.ok(!view.includes('needle before'))

  app.resetSearchPresentationDiagnosticsForTest()
  setTarget({ start: 7, end: 13 })
  assert.ok(app.searchPresentationDiagnosticsForTest().markdownProofs >= 1)
  assert.equal(searchSelectionOf(app, message)?.exact, true)
  assert.deepEqual(searchSelectionOf(app, message)?.exactPaintedSegments, [{ row: 0, startCol: 11, endCol: 17 }])
  const liveEntry = mountedEntryFor(app, message)
  assert.ok(liveEntry.component instanceof AssistantMarkdownComponent)
  const renderWidth = (app as unknown as { transcriptRenderWidth(): number }).transcriptRenderWidth()
  const proof = liveEntry.component.proveSourceSpan({ start: 7, end: 13 }, renderWidth)
  assert.equal(proof.kind, 'PROVEN')
  assert.deepEqual(proof.kind === 'PROVEN' ? proof.segments : [], [{ row: 0, startCol: 11, endCol: 17 }],
    'setText() proves the latest streamed source text')
  await terminal.waitForRender()
  assert.ok(terminal.getViewport().join('\n').includes('prefix needle after'))
})

test('active search content change falls back to one structural rebuild', () => {
  const { app } = startApp()
  const message = assistant(1, 'needle before')
  app.setTranscript([message])
  app.setTranscriptSearchTarget({
    query: 'needle',
    match: {
      id: 1,
      turn: 1,
      occurrence: 0,
      source: { kind: 'message' },
      sourceOccurrence: 0,
    },
    message,
  })
  app.resetTranscriptPresentationDiagnosticsForTest()
  message.text = 'needle after' // the live folder mutates the same entry in place
  app.setTranscript([message])
  const diag = diagnostics(app)
  assert.equal(diag.structuralFallbacks, 1)
  assert.equal(diag.structuralCommits, 1)
  assert.equal(diag.contentCommits, 0)
})

test('fullscreen content refresh updates geometry without remounting unchanged blocks', async () => {
  const { app, terminal } = startApp(50, 24)
  const folder = startLiveFolder()
  app.setFullscreen(true)
  showFolder(app, folder)
  await terminal.waitForRender()
  const beforeHeight = app.transcriptContentHeightForTest()
  const before = mountedComponents(app)
  const beforeBatch = mountedTranscriptBatch(app)
  app.resetTranscriptPresentationDiagnosticsForTest()

  folder.applyLiveInput(liveText('\nsecond line that changes the row height'))
  showFolder(app, folder)
  await terminal.waitForRender()
  const after = mountedComponents(app)
  const afterBatch = mountedTranscriptBatch(app)
  const diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0)
  assert.equal(diag.contentCommits, 1)
  assert.ok(app.transcriptContentHeightForTest() > beforeHeight)
  assert.equal(after.length, before.length)
  for (let index = 0; index < beforeBatch.length - 1; index += 1) {
    assert.strictEqual(
      afterBatch[index]?.rendered,
      beforeBatch[index]?.rendered,
      `fullscreen unchanged block ${index} must reuse rendered metadata`,
    )
  }
})

test('one logical Focus root survives no-op, bridged and Action refreshes', async () => {
  const { app, terminal } = startApp()
  app.setDisplayPreset('focus')
  const activity = {
    turn: 1, completed: false, assistantMessages: 0, toolCalls: 1, tools: new Map([['read', 1]]), revision: 1,
  } as TurnActivity
  const userRow: TranscriptMessage = { kind: 'user', turn: 1, text: 'go' }
  const readRow: TranscriptMessage = { kind: 'tool', turn: 1, name: 'read', args: '{}', result: 'ok', status: 'ok' }
  const commandRow: TranscriptMessage = {
    kind: 'command', commandId: CommandId('cmd-1'), seq: SessionSeq(4), time: T0,
    name: 'model', args: null, outcome: { kind: 'success', text: 'switched' },
  }
  const thinkingRow: TranscriptMessage = { kind: 'thinking', turn: 1, text: 'run B reasoning', running: true }
  const retryRow: TranscriptMessage = { kind: 'system', turn: 1, text: 'llm retry 1 in 2s — x', origin: 'llm-retry' }
  const activities = new Map<number, TurnActivity>([[1, activity]])

  // (0) A TRAILING command is not bridged yet: it stays a standalone tail row
  // after the one summary.
  const trailing: TranscriptMessage[] = [userRow, readRow, commandRow]
  app.setTranscript(trailing, activities)
  await terminal.waitForRender()
  const tailMounted = mountedComponents(app)
  assert.equal(tailMounted.length, 3, 'one root plus its visible prompt and trailing control row')
  const rootComponent = tailMounted[1]

  // (1) A refresh with NO content change reuses every component identity.
  app.resetTranscriptPresentationDiagnosticsForTest()
  app.setTranscript(trailing, activities)
  await terminal.waitForRender()
  let diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0)
  assert.equal(diag.mountReplacements, 0, 'a no-op refresh never thrashes the logical root')
  assert.deepEqual(mountedComponents(app), tailMounted, 'every component identity is stable')

  // (2) Same-turn continuation evidences the bridge: the command reflows ahead
  // of the ONE summary and the root component (same owner object) is reused.
  app.resetTranscriptPresentationDiagnosticsForTest()
  const bridged: TranscriptMessage[] = [userRow, readRow, commandRow, thinkingRow]
  app.setTranscript(bridged, activities)
  await terminal.waitForRender()
  const bridgedMounted = mountedComponents(app)
  assert.equal(bridgedMounted.length, 3, 'the command is now a visible bridge row before the root')
  assert.strictEqual(bridgedMounted[2], rootComponent,
    'the logical root keeps its component when a continuation reflows the command')
  diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 1, 'the reflow is a structural position change, not a root rebuild')

  // (3) A NEW hidden Action candidate repaints ONLY the one root component.
  app.resetTranscriptPresentationDiagnosticsForTest()
  const withRetry: TranscriptMessage[] = [userRow, readRow, commandRow, thinkingRow, retryRow]
  app.setTranscript(withRetry, activities)
  await terminal.waitForRender()
  diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0, 'a hidden Action change stays on the content path')
  assert.equal(diag.mountReplacements, 1, 'exactly the affected logical root is replaced')
  const afterRetry = mountedComponents(app)
  assert.notStrictEqual(afterRetry[2], rootComponent, 'the changed root is rebuilt')
  assert.strictEqual(afterRetry[0], bridgedMounted[0], 'the untouched prompt keeps its component')
  assert.strictEqual(afterRetry[1], bridgedMounted[1], 'the untouched command keeps its component')
  const rebuiltRoot = afterRetry[2]

  // (4) A visible search target never churns the root; a HIDDEN target opens
  // it legitimately, still as the ONE logical root.
  app.setTranscriptSearchTarget({
    query: 'go',
    match: { id: 0, turn: 1, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: userRow,
  })
  await terminal.waitForRender()
  app.resetTranscriptPresentationDiagnosticsForTest()
  app.setTranscript(withRetry, activities)
  await terminal.waitForRender()
  diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0, 'an active search target must not force a structural fallback')
  assert.equal(diag.mountReplacements, 0, 'a visible search target never churns an unchanged root')
  assert.strictEqual(mountedComponents(app)[2], rebuiltRoot, 'the root identity stays stable while searching')
  app.setTranscriptSearchTarget({
    query: 'retry',
    match: { id: 0, turn: 1, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: retryRow,
  })
  await terminal.waitForRender()
  app.resetTranscriptPresentationDiagnosticsForTest()
  app.setTranscript(withRetry, activities)
  await terminal.waitForRender()
  diag = diagnostics(app)
  assert.equal(diag.structuralCommits, 0, 'the temporary reveal never falls back to a structural rebuild')
  const revealedRoots = mountedComponents(app)
    .filter(component => (component as { constructor?: { name?: string } }).constructor?.name === 'FocusActivityComponent')
  assert.equal(revealedRoots.length, 1, 'the hidden-target reveal opens the one logical root')
  app.setTranscriptSearchTarget(undefined)

  // (5) The cache is keyed by the root OWNER and pruned when that owner leaves
  // the window: the dropped root keeps no stale component to resurrect, and the
  // displaced region mints its own logical root.
  app.setTranscript([thinkingRow, retryRow], activities)
  await terminal.waitForRender()
  assert.notStrictEqual(mountedComponents(app)[0], rebuiltRoot,
    'an evicted root never resurrects its stale component (it is rebuilt, not reused)')
  app.setTranscript(withRetry, activities)
  await terminal.waitForRender()
  assert.notStrictEqual(mountedComponents(app)[2], rebuiltRoot, 'the returning root is not the evicted component')
})

// ── steady-render display projection (no per-frame rescan) ─────────────────

test('a steady MULTI-SLOT compact render never rescans its unchanged text', async () => {
  const { CompactWorkComponent } = await import('../../src/tui/components/transcript/compact-work.ts')
  // The real render sequence: ONE component frame projects Think and Action
  // (two DIFFERENT sources); the next frame projects the same pair again.
  const summary = {
    actionStats: { total: 1, calls: 1, types: new Map(), retries: 0 },
    think: { text: 'long reasoning text '.repeat(200), running: false },
  } as never
  const action = { kind: 'tool', display: 'Bash · npm test' } as never
  const component = new CompactWorkComponent({
    span: {} as never,
    expanded: false,
    summary,
    action,
    showPreview: true,
  })
  component.render(80)
  const afterFirstFrame = component.displayProjectionRunsForTest()
  assert.ok(afterFirstFrame >= 2, `the first frame projects both slots (${afterFirstFrame})`)
  // A second, UNCHANGED frame must project NOTHING new: a single-slot memo
  // would thrash Think→Action and rescan both.
  component.render(80)
  component.render(80)
  assert.equal(component.displayProjectionRunsForTest(), afterFirstFrame,
    'a steady multi-slot frame rescans neither source')
  // A changed Think source reprojects immediately (and only it).
  ;(summary as unknown as { think: { text: string; running: boolean } }).think = { text: 'changed reasoning', running: false }
  component.render(80)
  assert.equal(component.displayProjectionRunsForTest(), afterFirstFrame + 1,
    'only the changed slot is reprojected')
})


test('a stable inline visual Assistant repaint is a no-op with a stable mounted component', () => {
  const ref = `sv2_${'9'.repeat(20)}`
  const marker = `[dsh-visual-${ref}]: <#>`
  const folder = new TranscriptFolder()
  folder.apply([
    eventAt('turn/start', { turn: 1 }, 1),
    eventAt('assistant/message', {
      turn: 1,
      step: 0,
      message: {
        id: MessageId('visual-render-perf'),
        role: 'assistant',
        content: [{ type: 'text', text: `Before.\n\n${marker}\n\nAfter.` }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, 2),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3),
  ])
  const assistant = folder.messages().find(
    (message): message is Extract<TranscriptMessage, { kind: 'assistant' }> => message.kind === 'assistant',
  )
  assert.ok(assistant !== undefined)
  const publication: PublishedVisual = {
    ref, turn: 1, step: 1, stepStartSeq: 5, callSeq: 6, resultSeq: 7, callId: 'present-perf',
    source: {
      ref, type: 'chart', title: 'Perf latency', turn: 1, step: 0, stepStartSeq: 1, callSeq: 2, resultSeq: 3, callId: 'chart-perf',
      chart: { version: 1, type: 'chart', kind: 'bars', title: 'Perf latency', unit: 'ms', series: [{ label: 'p50', value: 42 }] },
      svg: undefined, svgSource: undefined, svgAdmissionWidth: undefined,
    },
  }
  setAssistantVisualPresentation(assistant, {
    subjectKind: 'main', subjectId: 'perf', sourceIdentity: {}, session: {}, sessionId: 'perf',
    turn: 1, step: 0, text: assistant.text, content: undefined, assistantRevision: 0,
  }, [publication])
  const { app } = startApp()
  showFolder(app, folder)
  const first = diagnostics(app)
  const batch = mountedTranscriptBatch(app)
  const assistantBatch = batch.find(entry => entry.rendered.some(line => line.includes('Perf latency')))
  assert.ok(assistantBatch !== undefined, 'the inline chart is in the mounted batch')
  showFolder(app, folder)
  const second = diagnostics(app)
  assert.equal(second.noopCommits, first.noopCommits + 1, 'an unchanged visual answer takes the no-op path')
  assert.equal(second.structuralCommits, first.structuralCommits)
  assert.equal(second.structuralFallbacks, first.structuralFallbacks)
  assert.equal(mountedTranscriptBatch(app).find(entry => entry.rendered.some(line => line.includes('Perf latency')))?.component, assistantBatch.component, 'the mounted visual component is preserved')
  app.dispose()
})
