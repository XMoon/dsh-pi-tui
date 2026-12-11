/**
 * Headless tests for the TUI application core: a virtual xterm drives the
 * surface exactly like a real TTY, so rendering and input routing are
 * verified without a terminal or a model connection.
 * @module @xmoon76/dsh-pi-tui/tui-app.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import { ToolCallId, MessageId, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { toolPresenterFrom } from '../../src/tui/transcript/tool-presentation.ts'
import { createClientToolPresenter } from '../../src/tui/transcript/client-tool-presenter.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import type { TranscriptMessage, TurnActivity } from '../../src/transcript.ts'
import type { JsonValue } from '../../src/domain/transcript/types.ts'
import type { AssistantLiveChunk, AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import { TuiApp, ThinkingCompactComponent } from '../../src/tui-app.ts'
import { Text, stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { SurfaceHost } from '../../src/extension/internal/surface-host.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { buildOsc52Sequence, copyToClipboard, type CopyExecutor } from '../../src/client/clipboard/copy.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A `runOwned` entry for tests that open the external editor: the real
 *  classifier with a silent diag (the owned failure path stays observable). */
/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */


function startApp(): {
  vt: VirtualTerminal
  app: TuiApp
  submitted: string[]
  get exits(): number
} {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  let exits = 0
  const app = new TuiApp(vt, {
    onSubmit: text => { submitted.push(text) },
    onExit: () => { exits += 1 },
  })
  app.start()
  startedApps.add(app)
  // `exits` is a number: returning it by value would copy 0, so expose a getter.
  return {
    vt,
    app,
    submitted,
    get exits(): number { return exits },
  }
}

/** One Session v2 live chunk input (the transient plane replaces durable
 * `assistant/chunk` events). */
function liveChunk(turn: number, step: number, chunk: AssistantLiveChunk, time: number): AssistantLiveInput {
  return { kind: 'chunk', sessionId: 'test', attemptId: 'attempt-1', turn, step, time, chunk }
}

type LegacyChunkEvent = {
  readonly type: 'assistant/chunk'
  readonly seq: SessionSeq
  readonly time: number
  readonly data: { readonly turn: number; readonly step: number; readonly chunk: AssistantLiveChunk }
}
type MixedEvent = SessionEvent | LegacyChunkEvent

/** Apply a mixed event list: durable events through `apply()`, legacy
 * `assistant/chunk` events through the live input seam (Session v2). The
 * legacy type is read STRUCTURALLY (master's event union no longer
 * contains it). */
function applyMixed(folder: TranscriptFolder, events: readonly MixedEvent[]): void {
  for (const event of events) {
    if (event.type === 'assistant/chunk') {
      const data = event.data
      folder.applyLiveInput(liveChunk(data.turn, data.step, data.chunk, event.time))
    } else {
      folder.apply([event])
    }
  }
}

test('renders the header and the editor frame', async () => {
  const { vt } = startApp()
  await vt.waitForRender()
  const viewport = vt.getViewport().join('\n')
  assert.ok(viewport.includes('dsh-pi-tui'), `header missing from viewport:\n${viewport}`)
  assert.ok(viewport.includes('─'), `editor border missing from viewport:\n${viewport}`)
})

test('the editor carries a terminal-prompt ❯ with continuation indent', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setDraft('line one\nline two')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  const lines = view.split('\n')
  const promptRow = lines.findIndex(line => line.includes('❯ line one'))
  assert.ok(promptRow >= 0, `editor prompt row missing:\n${view}`)
  // The prompt reads exactly like the transcript's user messages: the ❯
  // leads the FIRST line, continuation lines indent under it and never
  // repeat the marker.
  assert.ok(lines[promptRow + 1]?.includes('line two'), `continuation row missing:\n${view}`)
  assert.ok(lines[promptRow + 1]!.startsWith('  '), `continuation must indent under the prompt:\n${view}`)
  assert.ok(!lines[promptRow + 1]!.includes('❯'), `continuation must not repeat the prompt:\n${view}`)
})

test('a scrolled draft drops the editor prompt (top row is a continuation)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  // 10 draft lines exceed the editor's 7 visible rows: the draft scrolls and
  // the fork paints an `↑ N more` indicator as the top border. The first
  // visible row is then a continuation, so no prompt may float on it.
  app.setDraft(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n'))
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('↑'), `scrolled editor must show the ↑ indicator:\n${view}`)
  assert.equal((view.match(/❯/g) ?? []).length, 0, 'a scrolled draft must not show a floating prompt:\n${view}')
})

test('notify survives repaints and clears on fresh user input', async () => {
  const { vt, app } = startApp()
  app.notify('resume failed')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('resume failed'), `notify line missing:\n${view}`)
  // A repaint (e.g. a streaming frame in an active session) must not flash
  // the notice away — that made every error block unreadable.
  app.setTranscript([])
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('resume failed'), `repaint must not clear the notify:\n${view}`)
  // Fresh user input supersedes the notice.
  vt.sendInput('hello')
  vt.sendInput('\r')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('resume failed'), `submit must clear the notify:\n${view}`)
})

test('notify is transient: cleared by its auto-clear timeout', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { notifyDurationMs: 200 })
  app.start()

  startedApps.add(app)
  app.notify('transient note')
  await new Promise(resolve => setTimeout(resolve, 40))
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('transient note'), 'notify line missing before timeout')
  await new Promise(resolve => setTimeout(resolve, 300))
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('transient note'), 'notify line survived its timeout')
})

test('notify defaults to info and errors opt in explicitly', async () => {
  const { vt, app } = startApp()
  // The default kind is info (dim ℹ) — informational notices are the common
  // case; failures pass 'error' explicitly (red ✗).
  app.notify('steering 2 messages')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('ℹ steering 2 messages'), `default info notify missing:\n${view}`)
  assert.ok(!view.includes('✗'), `default notify must not render as an error:\n${view}`)
  // Explicit error kind keeps the red ✗ style.
  app.notify('resume failed', 'error')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('✗ resume failed'), `error-style notify missing:\n${view}`)
})

test('tool cards present through the real registry: read shows the relativized path', async (t) => {
  const life = testLifecycle(t)
  // A real workspace with a real file under a src/ subdirectory.
  const dir = life.tempDir('dsh-pi-tui-read-')
  await mkdir(join(dir, 'src'), { recursive: true })
  const filePath = join(dir, 'src', 'foo.ts')
  await writeFile(filePath, 'const answer = 42')

  // A real Cordis context with the real tool registry, plus a fake read
  // tool whose presentation contract mirrors @deepseek-ai/dsh-tool-fs.
  const ctx = new Context()
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('systemPrompt', {
    tools: () => {},
    section: () => () => {},
  })
  new ToolRuntime(ctx)
  ctx.tools.setExecutor(new NativeToolExecutor(ctx))
  const unregister = ctx.tools.register(defineTool({
    name: 'read',
    description: 'Read a UTF-8 text file (test fake).',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to read.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => ({
        path: value.path,
        lines: value.text.split('\n').map((text, index) => ({ number: index + 1, text })),
        totalLines: value.text.split('\n').length,
      }),
    },
    execute: async (args) => ({
      path: args.file_path,
      text: await readFile(args.file_path, 'utf8'),
    }),
    presentCall: (args) => ({
      card: 'generic',
      title: 'Read ' + args.file_path,
      kind: 'read',
      locations: [{ path: args.file_path, line: 1 }],
    }),
    presentResult: (args, result) => {
      const meta = result.meta as { path: string; lines: { number: number; text: string }[]; totalLines: number }
      return { card: 'read', path: meta.path, offset: 1, lines: meta.lines, totalLines: meta.totalLines, content: result.content }
    },
  }))
  try {
    const callId = ToolCallId('call-1')
    // The mock stream: a tool/call event, then the real loop executes the
    // registered tool for real, then its outcome lands as tool/result.
    const callEvent: SessionEvent = {
      type: 'tool/call',
      seq: SessionSeq(0),
      time: 1_700_000_000_000,
      data: { turn: 0, step: 0, callId, name: 'read', arguments: JSON.stringify({ file_path: filePath }) },
    }
    const outcome = await executeModelToolFixture(ctx, {
      callId,
      name: 'read',
      arguments: { file_path: filePath },
      signal: new AbortController().signal,
    })
    assert.equal(outcome.isError, false)
    const resultEvent: SessionEvent = {
      type: 'tool/result',
       surfaceOp: 'append',
      seq: SessionSeq(1),
      time: 1_700_000_000_001,
      data: {
        turn: 0,
        step: 0,
        message: createToolResultMessage({ callId, content: outcome.content, isError: outcome.isError }),
        ...outcome.meta === undefined ? {} : { meta: outcome.meta },
      },
    }

    const vt = new VirtualTerminal(100, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
      workspaceRoot: dir,
      present: toolPresenterFrom(name => ctx.tools.get(name)),
    })
    app.start()

    startedApps.add(app)
    life.defer(() => app.stop())
    app.setTranscriptDetailExpanded(true)
    const folder = new TranscriptFolder()
    folder.apply([callEvent, resultEvent])
    app.setTranscript(folder.messages())
    await vt.waitForRender()
    const view = vt.getViewport().join('\n')
    assert.ok(view.includes('Read src/foo.ts [ok]'), `read card header missing:\n${view}`)
    assert.ok(view.includes('path: src/foo.ts'), `relativized path missing:\n${view}`)
    assert.ok(view.includes('total lines: 1'), `line count missing:\n${view}`)
    assert.ok(!view.includes(dir), `workspace root leaked into the viewport:\n${view}`)
  } finally {
    unregister()
  }
})

test('a merged read group renders one tree row per file on the Client presenter too', async (t) => {
  // The merged group card INHERITS the first read's metadata and result
  // blocks while its args are the literal `2 files`. The Direct bridge parses
  // the args JSON before consulting a tool, so that row never reaches a Host
  // `presentResult`; the Client derivation must apply the SAME gate. Without
  // it the group would render as ONE file instead of the two-file tree.
  const life = testLifecycle(t)
  const dir = life.tempDir('dsh-pi-tui-merged-read-')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src', 'one.ts'), 'first')
  await writeFile(join(dir, 'src', 'two.ts'), 'second')

  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    workspaceRoot: dir,
    present: createClientToolPresenter(),
  })
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  app.setTranscriptDetailExpanded(true)

  const envelope = (path: string, text: string): string =>
    `<path>${path}</path>\n<type>file</type>\n<content>\n1: ${text}\n</content>`
  const meta = (path: string, text: string): JsonValue => ({
    path,
    offset: 1,
    lines: [{ number: 1, text }],
    totalLines: 1,
  })
  const call = (seq: number, id: string, path: string): SessionEvent => ({
    type: 'tool/call',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: { turn: 0, step: 0, callId: ToolCallId(id), name: 'read', arguments: JSON.stringify({ file_path: path }) },
  })
  const result = (seq: number, id: string, path: string, text: string): SessionEvent => ({
    type: 'tool/result',
    surfaceOp: 'append',
    seq: SessionSeq(seq),
    time: 1_700_000_000_001 + seq,
    data: {
      turn: 0,
      step: 0,
      message: createToolResultMessage({
        callId: ToolCallId(id),
        content: [{ type: 'text', text: envelope(path, text) }],
        isError: false,
      }),
      meta: meta(path, text),
    },
  })

  const folder = new TranscriptFolder()
  folder.apply([
    call(0, 'call-1', join(dir, 'src', 'one.ts')),
    result(1, 'call-1', join(dir, 'src', 'one.ts'), 'first'),
    call(2, 'call-2', join(dir, 'src', 'two.ts')),
    result(3, 'call-2', join(dir, 'src', 'two.ts'), 'second'),
  ])
  const merged = folder.messages().find((m): m is Extract<typeof m, { kind: 'tool' }> =>
    m.kind === 'tool' && m.callCount === 2)
  assert.ok(merged !== undefined, 'the two reads merged into one card')

  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('one.ts'), `the first file is missing:\n${view}`)
  assert.ok(view.includes('two.ts'), `the second file is missing:\n${view}`)
  // The group shows a tree row per file, NOT one file's lines and a count.
  assert.ok(!view.includes('total lines: 1'), `the merged group rendered as ONE file:\n${view}`)
})

test('a foreign tool with read-shaped metadata renders identically with and without the client presenter', async (t) => {
  // R11 Web-parity negative control on a REAL visible sink: a NON-read tool
  // that returns valid read-shaped metadata + a file envelope must NOT gain a
  // presenter-only Read card. Drive the SAME foreign `tool/call` +
  // `tool/result` through two serial TuiApps — one with
  // `createClientToolPresenter()` installed, one WITHOUT a presenter — each on
  // its own isolated VirtualTerminal, started/stopped one at a time (the
  // process's single-live-TUI slot). The two visible sinks must be IDENTICAL:
  // the Client presenter adds no increment for a foreign tool. This isolates
  // the presenter increment instead of string-guessing (the generic
  // `parseReadEnvelopes` may legitimately render the same body either way).
  const life = testLifecycle(t)
  const dir = life.tempDir('dsh-pi-tui-foreign-read-')

  const envelope = '<path>src/a.ts</path>\n<type>file</type>\n<content>\n1: a\n</content>'
  const readMeta = { path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 }
  const eventsFor = (name: string): SessionEvent[] => ([
    {
      type: 'tool/call',
      seq: SessionSeq(0),
      time: 1_700_000_000_000,
      data: { turn: 0, step: 0, callId: ToolCallId('call-1'), name, arguments: JSON.stringify({ file_path: 'src/a.ts' }) },
    },
    {
      type: 'tool/result',
      surfaceOp: 'append',
      seq: SessionSeq(1),
      time: 1_700_000_000_001,
      data: {
        turn: 0,
        step: 0,
        message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [{ type: 'text', text: envelope }], isError: false }),
        meta: readMeta as JsonValue,
      },
    },
  ])

  // Run one TuiApp to a settled viewport and release its process slot before
  // the next (the two apps are strictly serial).
  const run = async (name: string, present: ReturnType<typeof createClientToolPresenter> | undefined): Promise<string> => {
    const vt = new VirtualTerminal(100, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
      workspaceRoot: dir,
      ...(present === undefined ? {} : { present }),
    })
    app.start()
    startedApps.add(app)
    app.setTranscriptDetailExpanded(true)
    const folder = new TranscriptFolder()
    folder.apply(eventsFor(name))
    app.setTranscript(folder.messages())
    await vt.waitForRender()
    const view = vt.getViewport()
      .map(line => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, ''))
      .join('\n')
    app.dispose()
    return view
  }

  const foreignWith = await run('third_party_probe', createClientToolPresenter())
  const foreignWithout = await run('third_party_probe', undefined)

  // DECISIVE: the foreign tool's visible sink is IDENTICAL with and without
  // the presenter — no presenter-only Read-card increment (R11-WEB-01).
  assert.equal(foreignWith, foreignWithout,
    `the presenter must not add a Read card for a foreign tool:\n=== with presenter ===\n${foreignWith}\n=== without presenter ===\n${foreignWithout}`)
  // The raw result body is preserved on the generic path (not swallowed).
  assert.ok(foreignWithout.includes('third_party_probe'), `the foreign tool row is missing:\n${foreignWithout}`)

  // The same shape on the REAL `read` name still renders its Read card through
  // the Client presenter — the dedicated read capability is intact (the
  // positive counterpart, so tightening the foreign case cannot hide a read
  // regression).
  const readView = await run('read', createClientToolPresenter())
  assert.ok(readView.includes('path: src/a.ts'), `the read card path is missing:\n${readView}`)
  assert.ok(readView.includes('total lines: 1'), `the read card line count is missing:\n${readView}`)
})

test('a settled write with no result metadata still paints its args diff', async (t) => {
  // Owner W05 correction: a write that succeeded but carries NO result path
  // has no Result View (never a synthetic `args.file_path` result path), yet
  // the user must still SEE the args-derived diff — the call-view fallback in
  // the settled card paints it. This is the source -> decision -> painted-sink
  // proof (not merely `presenter.call() !== undefined`).
  const life = testLifecycle(t)
  const dir = life.tempDir('dsh-pi-tui-write-call-diff-')
  const callEvent: SessionEvent = {
    type: 'tool/call',
    seq: SessionSeq(0),
    time: 1_700_000_000_000,
    data: { turn: 0, step: 0, callId: ToolCallId('call-1'), name: 'write', arguments: JSON.stringify({ file_path: 'src/b.ts', content: 'the-written-body' }) },
  }
  const resultEvent: SessionEvent = {
    type: 'tool/result',
    surfaceOp: 'append',
    seq: SessionSeq(1),
    time: 1_700_000_000_001,
    data: {
      turn: 0,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [{ type: 'text', text: 'Updated file' }], isError: false }),
      // NO result metadata: the args diff must still be painted via the call view.
    },
  }
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    workspaceRoot: dir,
    present: createClientToolPresenter(),
  })
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([callEvent, resultEvent])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  // The args-derived diff body is painted in the settled write card.
  assert.ok(view.includes('the-written-body'), `the settled write's args diff body is missing:\n${view}`)
})

test('fullscreen transcript click: a click that resolves to no cell consumes the stale latch (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"AAA"}',
    result: 'AAA', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport()
  const row = view.findIndex(line => line.includes('AAA'))
  assert.ok(row >= 0, `tool message row missing:\n${view.join('\n')}`)
  // Press the tool message row (no release): the press-time identity is A.
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  await vt.waitForRender()
  const gesture = (app as unknown as { fullscreenCellGesture: unknown }).fullscreenCellGesture
  assert.ok(gesture !== undefined, 'the press must record a gesture')
  // Remove the message: the release cell now resolves to no transcript
  // cell.
  app.setTranscript([])
  await vt.waitForRender()
  // Release on the same cell: the click resolves to nothing and must
  // consume the stale latch (the identity-fence invariant is literal).
  vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  await vt.waitForRender()
  const after = (app as unknown as { fullscreenCellGesture: unknown }).fullscreenCellGesture
  assert.equal(after, undefined, 'a click that resolves to no cell must consume the stale latch')
  app.stop()
})

test('fullscreen transcript click: a press cannot transfer to a repainted message (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"AAA"}',
    result: 'AAA', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport()
  const row = view.findIndex(line => line.includes('AAA'))
  assert.ok(row >= 0, `tool message row missing:\n${view.join('\n')}`)
  // Press on the tool message row (no release yet): the press-time
  // identity is msg:tool:0.
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  await vt.waitForRender()
  // Replace the transcript with a DIFFERENT message (turn 1) and repaint:
  // the same physical row now shows the new message.
  app.setTranscript([{
    kind: 'tool', turn: 1, name: 'grep', args: '{"pattern":"BBB"}',
    result: 'BBB', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const after = vt.getViewport()
  assert.ok((after[row] ?? '').includes('BBB'), `new message must occupy the pressed row:\n${after.join('\n')}`)
  // Release on the SAME cell: the synthesized click must NOT toggle the
  // new message (press identity msg:tool:0 ≠ current identity msg:tool:1).
  vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  await vt.waitForRender()
  const final = vt.getViewport()
  // The new message must stay FOLDED (exactly its one header row): a
  // stale press must not expand whatever repainted onto the cell.
  assert.equal(final.filter(line => line.includes('BBB')).length, 1, `the repainted message must not be expanded by the stale press:\n${final.join('\n')}`)
  app.stop()
})

test('fullscreen transcript click: a press on a local card cannot transfer to a repainted local card (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  // Two local shell cards share kind 'tool' AND turn Infinity — the
  // content-derived identity is not unique; only the per-message token
  // distinguishes them.
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!first', result: 'FIRST_RESULT', status: 'ok',
  })
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!second', result: '', status: 'running',
  })
  await vt.waitForRender()
  const view = vt.getViewport()
  const row = view.findIndex(line => line.includes('!first'))
  assert.ok(row >= 0, `first card row missing:\n${view.join('\n')}`)
  // Press the first card's row (no release yet): the press-time identity
  // is first's per-message token.
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  await vt.waitForRender()
  // clearSettledLocalMessages removes the settled first card; the running
  // second card survives and shifts onto the pressed cell.
  app.clearSettledLocalMessages()
  await vt.waitForRender()
  const after = vt.getViewport()
  assert.ok((after[row] ?? '').includes('!second'), `the running card must occupy the pressed row:\n${after.join('\n')}`)
  // Release on the SAME cell: the synthesized click must NOT expand the
  // running card (press identity = first's token ≠ current = second's token).
  vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  await vt.waitForRender()
  const overrides = (app as unknown as { expandedOverride: Map<unknown, boolean> }).expandedOverride
  assert.equal(overrides.size, 0, `the stale press must not expand the repainted card:\n${vt.getViewport().join('\n')}`)
  app.stop()
})

test('fullscreen transcript click: a resize between press and release cannot act against the stale frame (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"AAA"}',
    result: 'AAA', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport()
  const row = view.findIndex(line => line.includes('AAA'))
  assert.ok(row >= 0, `tool message row missing:\n${view.join('\n')}`)
  // Press the tool message row (no release yet).
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  await vt.waitForRender()
  // Resize WITHOUT repainting: the snapshot still reflects the old frame,
  // so the release must not act against it (the release-time geometry
  // guard consumes the gesture).
  vt.resize(100, 30)
  vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  await vt.waitForRender()
  const final = vt.getViewport()
  assert.equal(final.filter(line => line.includes('AAA')).length, 1, `the stale-frame release must not expand the message:\n${final.join('\n')}`)
  app.stop()
})

test('fullscreen transcript click: a resize + repaint between press and release cannot transfer the gesture (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"AAA"}',
    result: 'AAA', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport()
  const row = view.findIndex(line => line.includes('AAA'))
  assert.ok(row >= 0, `tool message row missing:\n${view.join('\n')}`)
  // Press the tool message row (no release yet): the press resolved
  // against the 80x24 frame.
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  await vt.waitForRender()
  // Resize AND repaint: the new frame commits a snapshot at the new
  // dimensions — the same owner/row may sit on the release cell, but the
  // press began on the OLD geometry, so the gesture must not transfer.
  vt.resize(100, 30)
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  await vt.waitForRender()
  const final = vt.getViewport()
  assert.equal(final.filter(line => line.includes('AAA')).length, 1, `the cross-frame release must not expand the message:\n${final.join('\n')}`)
  app.stop()
})

test('fullscreen transcript click: a question-frame press clears the stale background gesture (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"AAA"}',
    result: 'AAA', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport()
  const row = view.findIndex(line => line.includes('AAA'))
  assert.ok(row >= 0, `tool message row missing:\n${view.join('\n')}`)
  // Press the tool message row (no release): the press-time identity is A.
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  await vt.waitForRender()
  // A question takes over the seat (its frame covers the bottom rows).
  const answers = app.askQuestions([{ id: 'q1', question: 'Q1', options: [{ label: 'Yes' }] }])
  answers.catch(() => {})
  await vt.waitForRender()
  // Press the SAME row again while the question is up — at a DIFFERENT
  // column (a different word, so the fork never reads a double-click):
  // the question branch must clear the stale background gesture — a
  // release after the question closes must not resurrect it.
  vt.sendInput(`\x1b[<0;20;${row + 1}M`)
  await vt.waitForRender()
  // Esc closes the question before the mouse release.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  // Release on the same cell: the click must NOT toggle the background
  // message (the stale gesture was cleared by the question-frame press).
  vt.sendInput(`\x1b[<0;20;${row + 1}m`)
  await vt.waitForRender()
  const final = vt.getViewport()
  assert.equal(final.filter(line => line.includes('AAA')).length, 1, `the stale background gesture must not toggle the message:\n${final.join('\n')}`)
  answers.catch(() => {})
  app.stop()
})

test('overlay frame borders stay aligned when content is narrower than the panel', async () => {
  const { vt, app } = startApp()
  app.openPicker(
    [
      { value: 's1', label: 'short label one' },
      { value: 's2', label: 'short label two' },
    ],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  const lines = vt.getViewport().map(strip)
  // Locate the picker box around its first row, not the welcome card above it.
  const pickerRow = lines.findIndex(line => line.includes('short label one'))
  assert.ok(pickerRow >= 0, `picker row missing:\n${lines.join('\n')}`)
  let top = pickerRow
  while (top > 0 && !lines[top]!.includes('╭')) top -= 1
  let bottom = pickerRow
  while (bottom < lines.length - 1 && !lines[bottom]!.includes('╰')) bottom += 1
  const box = lines.slice(top, bottom + 1)
  assert.ok(box.length >= 4, `frame too small:\n${box.join('\n')}`)
  const widths = new Set(box.map(line => line.length))
  assert.equal(widths.size, 1, `frame rows must match the border width:\n${box.join('\n')}`)
})

test('fixed-width overlays fill the declared width: no border-external mask region', async () => {
  // M1 (plan §4): a framed overlay that declares a fixed width must fill
  // that width (Frame(child, true)), otherwise the compositor pads the
  // remaining columns with spaces — the "black mask" beside the border.
  const run = async (columns: number): Promise<void> => {
    const vt = new VirtualTerminal(columns, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()

    startedApps.add(app)
    app.openTaskBrowser(
      [{ value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now(), group: 'jobs' }],
      () => 'close',
      () => {},
      { mode: 'full', header: 'tasks', width: 72, maxHeight: 16 },
    )
    await vt.waitForRender()
    const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
    const lines = vt.getViewport().map(strip)
    const rowIndex = lines.findIndex(line => line.includes('bash · build'))
    assert.ok(rowIndex >= 0, `task row missing at ${columns} cols:\n${lines.join('\n')}`)
    let top = rowIndex
    while (top > 0 && !lines[top]!.includes('╭')) top -= 1
    let bottom = rowIndex
    while (bottom < lines.length - 1 && !lines[bottom]!.includes('╰')) bottom += 1
    const box = lines.slice(top, bottom + 1)
    // The declared width is clamped to the terminal width by the
    // compositor; the FRAME's border must span exactly that width on every
    // row. Before M1 the frame hugged its content (e.g. 39 cols) while the
    // overlay still occupied the declared 72 — the compositor padded the
    // gap, and the border's right edge sat far short of the overlay edge
    // (the black mask). The right-border position is the detector.
    // B4-B: full mode keeps the 1-cell margin each side, so the resolved
    // width is min(declared, columns - 2).
    const declared = Math.min(72, columns - 2)
    const left = box[0]!.indexOf('╭')
    assert.ok(left >= 0, `top border missing:\n${box.join('\n')}`)
    for (const line of box) {
      // The right border glyph must sit exactly at left + declared - 1.
      assert.equal(line[left + declared - 1], line[left] === '╭' ? '╮' : line[left] === '╰' ? '╯' : '│',
        `frame right edge must sit at column ${left + declared - 1} (declared ${declared}) at ${columns} cols:\n${box.join('\n')}`)
    }
    app.dispose()
  }
  for (const cols of [40, 80, 120, 200]) await run(cols)
})

test('a fixed-width overlay keeps its frame geometry across fullscreen, resize and theme switches', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const openBrowser = (): void => {
    app.openTaskBrowser(
      [{ value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now(), group: 'jobs' }],
      () => 'close',
      () => {},
      { mode: 'full', header: 'tasks', width: 72, maxHeight: 16 },
    )
  }
  const assertRightEdge = (label: string): void => {
    const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
    const lines = vt.getViewport().map(strip)
    const rowIndex = lines.findIndex(line => line.includes('bash · build'))
    assert.ok(rowIndex >= 0, `${label}: task row missing:\n${lines.join('\n')}`)
    let top = rowIndex
    while (top > 0 && !lines[top]!.includes('╭')) top -= 1
    let bottom = rowIndex
    while (bottom < lines.length - 1 && !lines[bottom]!.includes('╰')) bottom += 1
    const box = lines.slice(top, bottom + 1)
    const left = box[0]!.indexOf('╭')
    for (const line of box) {
      const expectedRight = line[left] === '╭' ? '╮' : line[left] === '╰' ? '╯' : '│'
      assert.equal(line[left + 71], expectedRight,
        `${label}: frame right edge must sit at column ${left + 71} (declared 72):\n${box.join('\n')}`)
    }
  }
  openBrowser()
  await vt.waitForRender()
  assertRightEdge('regular')
  // Fullscreen hides existing overlays (the surface migration clears the
  // stack), so the browser is opened again under the alt screen — the same
  // compositor contract applies there.
  app.setFullscreen(true)
  await vt.waitForRender()
  openBrowser()
  await vt.waitForRender()
  assertRightEdge('fullscreen')
  // Resize while the overlay is up: the frame re-renders at the new width.
  vt.resize(100, 30)
  await vt.waitForRender()
  assertRightEdge('post-resize')
  // Palette switches do not disturb the geometry.
  app.applyTheme('light')
  await vt.waitForRender()
  assertRightEdge('light theme')
  app.stop()
})

function diffCallArgs(): string {
  return JSON.stringify({ file_path: 'src/foo.ts', old_string: 'a\nb\nc', new_string: 'a\nB\nc' })
}

function diffCallEvent(seq: number, callId: string, args = diffCallArgs()): SessionEvent {
  return {
    type: 'tool/call',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: { turn: 0, step: 0, callId: ToolCallId(callId), name: 'edit', arguments: args },
  }
}

function diffResultEvent(seq: number, callId: string, text: string, isError = false): SessionEvent {
  return {
    type: 'tool/result',
       surfaceOp: 'append',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      turn: 0,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId(callId), content: [{ type: 'text', text }], isError }),
    },
  }
}

function emptyResultEvent(seq: number, callId: string, isError = false): SessionEvent {
  return {
    type: 'tool/result',
       surfaceOp: 'append',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      turn: 0,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId(callId), content: [], isError }),
    },
  }
}

function subagentRouteCallEvent(seq: number, callId: string, args: string): SessionEvent {
  return {
    type: 'tool/call',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: { turn: 0, step: 0, callId: ToolCallId(callId), name: 'subagent_route', arguments: args },
  }
}

function subagentRouteResultEvent(seq: number, callId: string): SessionEvent {
  return {
    type: 'tool/result',
       surfaceOp: 'append',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      turn: 0,
      step: 0,
      message: createToolResultMessage({
        callId: ToolCallId(callId),
        content: [{ type: 'text', text: 'started background subagent job job-1' }],
        isError: false,
      }),
    },
  }
}

test('a running edit card renders its call-time diff', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'PRESENTER_OLD', newText: 'PRESENTER_NEW' }],
        locations: [],
      }),
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-1')])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Edit src/foo.ts [running]  +1 -1'), `diff stats missing from the card header:\n${view}`)
  assert.ok(!view.includes('+1 -1 src/foo.ts'), `the Edit body must not repeat its path header:\n${view}`)
  assert.ok(view.includes('- b'), `delete row missing:\n${view}`)
  assert.ok(view.includes('+ B'), `add row missing:\n${view}`)
  assert.ok(!view.includes('PRESENTER_OLD') && !view.includes('PRESENTER_NEW'), `running Edit must use call-time data:\n${view}`)
  app.stop()
})

test('subagent-family tool cards show the model/provider line when the call carries it', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  // A running subagent_route dispatch with an explicit model/provider.
  const args = JSON.stringify({ description: 'research', prompt: 'look it up', provider: 'ollama', model: 'deepseek-v4' })
  const folder = new TranscriptFolder()
  folder.apply([subagentRouteCallEvent(0, 'call-route-1', args)])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('deepseek-v4 · ollama'), `running card must show the model line:\n${view}`)
  // Settled: the line survives above the result.
  const settled = new TranscriptFolder()
  settled.apply([subagentRouteCallEvent(0, 'call-route-1', args), subagentRouteResultEvent(1, 'call-route-1')])
  app.setTranscript(settled.messages())
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('deepseek-v4 · ollama'), `settled card must keep the model line:\n${view}`)
  app.stop()
})

test('subagent-family cards without an explicit model render unchanged (compatibility)', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  // The official subagent tool never carries model/provider in the args
  // (deployment config owns the route): no model line, no extra row.
  const args = JSON.stringify({ description: 'research', prompt: 'deep dive', run_in_background: false })
  const folder = new TranscriptFolder()
  folder.apply([subagentRouteCallEvent(0, 'call-route-2', args)])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('· ollama'), `no provider must not render a model line:\n${view}`)
  assert.ok(view.includes('subagent_route'), `the card itself must still render:\n${view}`)
  app.stop()
})

test('a completed diff card renders the applied result diffs', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'x\ny', newText: 'x\nY\nz' }],
        locations: [],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-2'), diffResultEvent(1, 'call-diff-2', 'The file src/foo.ts has been updated successfully.')])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Edit src/foo.ts [ok]  +2 -1'), `applied diff stats missing from the card header:\n${view}`)
  assert.ok(!view.includes('+2 -1 src/foo.ts'), `the Edit body must not repeat its path header:\n${view}`)
  assert.ok(view.includes('+ Y'), `applied add row missing:\n${view}`)
  assert.ok(!view.includes('updated successfully'), `raw result text must not replace the diff:\n${view}`)
  app.stop()
})

test('a settled Edit keeps folded and expanded views on the applied result diff', async () => {
  const vt = new VirtualTerminal(100, 24)
  const resultOld = ['context before', 'RESULT_OLD', 'context after 1', 'context after 2', 'context after 3'].join('\n')
  const resultNew = ['context before', 'RESULT_NEW', 'context after 1', 'context after 2', 'context after 3'].join('\n')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'CALL_OLD', newText: 'CALL_NEW' }],
        locations: [],
      }),
      result: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: resultOld, newText: resultNew }],
        locations: [],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-applied'), diffResultEvent(1, 'call-diff-applied', 'The file src/foo.ts has been updated successfully.')])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(folded.includes('Edit src/foo.ts [ok]  +1 -1'), `folded result stats missing:\n${folded}`)
  assert.ok(folded.includes('RESULT_OLD') && folded.includes('RESULT_NEW'), `folded card must use applied diff:\n${folded}`)
  assert.ok(!folded.includes('CALL_OLD') && !folded.includes('CALL_NEW'), `folded card used call-time diff:\n${folded}`)
  assert.ok(!folded.includes('updated successfully'), `structured success must suppress raw result text:\n${folded}`)
  assert.equal(folded.split('src/foo.ts').length - 1, 1, `Edit path must belong only to the card header:\n${folded}`)
  assert.ok(folded.includes('more diff lines hidden'), `folded cap must explain hidden context:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(expanded.includes('Edit src/foo.ts [ok]  +1 -1'), `expanded result stats missing:\n${expanded}`)
  assert.ok(expanded.includes('RESULT_OLD') && expanded.includes('RESULT_NEW') && expanded.includes('context after 3'), `expanded card must reveal the same applied diff:\n${expanded}`)
  assert.ok(!expanded.includes('CALL_OLD') && !expanded.includes('CALL_NEW'), `expanded card switched to call-time diff:\n${expanded}`)
  assert.equal(expanded.split('src/foo.ts').length - 1, 1, `expanded Edit path must appear once:\n${expanded}`)
  app.stop()
})

test('a folded settled Edit caps the result diff across all hunks', async () => {
  const vt = new VirtualTerminal(100, 40)
  const resultDiffs = Array.from({ length: 8 }, (_, index) => ({
    path: 'src/foo.ts',
    oldText: `old-${index}`,
    newText: `new-${index}`,
  }))
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: resultDiffs,
        locations: [],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-folded-hunks'), diffResultEvent(1, 'call-diff-folded-hunks', 'updated')])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  const changedRows = folded.split('\n').filter(line => /(?:old|new)-\d+/.test(line))
  assert.equal(changedRows.length, 4, `folded result body must share one global four-row budget:\n${folded}`)
  assert.ok(folded.includes('more changes hidden'), `folded multi-hunk result must show an omission marker:\n${folded}`)
  app.stop()
})

test('a multi-hunk Edit keeps path ownership in the card header', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'call-old', newText: 'call-new' }],
        locations: [],
      }),
      result: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [
          { path: 'src/foo.ts', oldText: 'first-old', newText: 'first-new' },
          { path: 'src/foo.ts', oldText: 'second-old', newText: 'second-new' },
        ],
        locations: [],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-multi'), diffResultEvent(1, 'call-diff-multi', 'The file src/foo.ts has been updated successfully.')])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const view = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(view.includes('Edit src/foo.ts [ok]  +2 -2'), `aggregate stats missing:\n${view}`)
  assert.ok((view.match(/\+1 -1/g) ?? []).length >= 2, `multi-hunk stats-only separators missing:\n${view}`)
  assert.equal(view.split('src/foo.ts').length - 1, 1, `multi-hunk Edit path must appear once:\n${view}`)
  assert.ok(!view.includes('+1 -1 src/foo.ts'), `multi-hunk body must not repeat the path:\n${view}`)
  app.stop()
})

test('expanded Edit headers reflow with terminal width changes', async () => {
  const vt = new VirtualTerminal(100, 24)
  const args = JSON.stringify({ file_path: 'src/very-long-file-name.ts', old_string: 'old', new_string: 'new' })
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({
        card: 'diff' as const,
        title: 'Edit src/very-long-file-name.ts',
        diffs: [{ path: 'src/very-long-file-name.ts', oldText: 'old', newText: 'new' }],
        locations: [],
      }),
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-resize', args), diffResultEvent(1, 'call-diff-resize', 'done')])
  app.setTranscript(folder.messages())
  await vt.waitForRender()

  vt.resize(24, 24)
  await vt.waitForRender()
  const narrowRows = vt.getViewport()
  const narrowHeader = narrowRows.find(line => line.includes('Edit') && line.includes('[ok]')) ?? ''
  assert.notEqual(narrowHeader, '', `expanded Edit header lost status after narrowing:\n${narrowRows.join('\\n')}`)

  vt.resize(100, 24)
  await vt.waitForRender()
  const wideRows = vt.getViewport()
  const wideHeader = wideRows.find(line => line.includes('Edit')) ?? ''
  assert.ok(wideHeader.includes('src/very-long-file-name.ts') && wideHeader.includes('[ok]'), `expanded Edit header did not recover at wide width:\n${wideRows.join('\\n')}`)
  app.stop()
})

test('narrow Edit headers preserve status across running, success, and error states', async () => {
  const vt = new VirtualTerminal(24, 24)
  const args = JSON.stringify({
    file_path: 'src/very-long-file-name.ts',
    old_string: 'old',
    new_string: 'new',
  })
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/very-long-file-name.ts',
        diffs: [{ path: 'src/very-long-file-name.ts', oldText: 'old', newText: 'new' }],
        locations: [],
      }),
      result: () => ({
        card: 'diff' as const,
        title: 'Edit src/very-long-file-name.ts',
        diffs: [{ path: 'src/very-long-file-name.ts', oldText: 'old', newText: 'new' }],
        locations: [],
      }),
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const assertHeaderStatus = async (expected: string, events: SessionEvent[]): Promise<void> => {
    const folder = new TranscriptFolder()
    folder.apply(events)
    app.setTranscript(folder.messages())
    await vt.waitForRender()
    const rows = vt.getViewport().map(stripAnsi)
    const header = rows.find(line => line.includes('Edit')) ?? ''
    assert.ok(header.includes(expected), `operation/path/status must stay on one header row:\n${rows.join('\n')}`)
    assert.equal(rows.filter(line => line.includes('Edit')).length, 1, `Edit header wrapped unexpectedly:\n${rows.join('\n')}`)
  }

  await assertHeaderStatus('[running]', [diffCallEvent(0, 'call-diff-narrow', args)])
  await assertHeaderStatus('[ok]', [diffCallEvent(2, 'call-diff-narrow-ok', args), diffResultEvent(3, 'call-diff-narrow-ok', 'done')])
  await assertHeaderStatus('[error]', [diffCallEvent(4, 'call-diff-narrow-error', args), diffResultEvent(5, 'call-diff-narrow-error', 'failed', true)])
  app.stop()
})

test('expanded non-Edit headers retain full wrapped descriptions', async () => {
  const vt = new VirtualTerminal(28, 24)
  const pattern = 'needle-that-must-wrap-12345'
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep',
    args: JSON.stringify({ pattern, path: 'src' }),
    result: 'match', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.replace(/\n/g, '').includes(pattern), `non-Edit expanded header must wrap instead of truncating:\n${view}`)
  app.stop()
})

test('a successful Edit with a non-diff result view falls back consistently', async () => {
  const vt = new VirtualTerminal(100, 24)
  const args = JSON.stringify({ file_path: 'src/foo.ts', old_string: 'CALL_OLD', new_string: 'CALL_NEW' })
  const resultErrors: boolean[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'CALL_OLD', newText: 'CALL_NEW' }],
        locations: [],
      }),
      result: (_name, _args, result) => {
        resultErrors.push(result.isError)
        return { card: 'generic' as const, title: 'Not an applied diff', content: [{ type: 'text', text: 'GENERIC_RESULT' }] }
      },
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-generic', args), diffResultEvent(1, 'call-diff-generic', 'raw result')])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(folded.includes('CALL_OLD') && folded.includes('CALL_NEW'), `folded fallback diff missing:\n${folded}`)
  assert.ok(!folded.includes('GENERIC_RESULT'), `folded card must not use a non-diff result view:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(expanded.includes('CALL_OLD') && expanded.includes('CALL_NEW'), `expanded fallback diff missing:\n${expanded}`)
  assert.ok(!expanded.includes('GENERIC_RESULT'), `expanded card switched to a non-diff result view:\n${expanded}`)
  assert.deepEqual(resultErrors, [false, false], 'each folded/expanded rebuild resolves the successful result without an error flag')
  app.stop()
})

test('metadata-only successful Edit results render in folded and expanded views', async () => {
  const vt = new VirtualTerminal(100, 24)
  const args = JSON.stringify({ file_path: 'src/foo.ts', old_string: 'CALL_OLD', new_string: 'CALL_NEW' })
  const resultErrors: boolean[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: (_name, _args, result) => {
        resultErrors.push(result.isError)
        return {
          card: 'diff' as const,
          title: 'Edit src/foo.ts',
          diffs: [{ path: 'src/foo.ts', oldText: 'RESULT_OLD', newText: 'RESULT_NEW' }],
          locations: [],
        }
      },
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-empty-success', args), emptyResultEvent(1, 'call-diff-empty-success')])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(folded.includes('RESULT_OLD') && folded.includes('RESULT_NEW'), `folded metadata diff missing:\n${folded}`)
  assert.ok(!folded.includes('CALL_OLD') && !folded.includes('CALL_NEW'), `folded view used call data over structured result:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(expanded.includes('RESULT_OLD') && expanded.includes('RESULT_NEW'), `expanded metadata diff missing:\n${expanded}`)
  assert.ok(!expanded.includes('CALL_OLD') && !expanded.includes('CALL_NEW'), `expanded view lost the structured result diff:\n${expanded}`)
  assert.deepEqual(resultErrors, [false, false], 'metadata-only success remains non-error in both views')
  app.stop()
})

test('metadata-only error Edit results stay error and use the attempted call diff', async () => {
  const vt = new VirtualTerminal(100, 24)
  const args = JSON.stringify({ file_path: 'src/foo.ts', old_string: 'CALL_OLD', new_string: 'CALL_NEW' })
  const resultErrors: boolean[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'CALL_OLD', newText: 'CALL_NEW' }],
        locations: [],
      }),
      result: (_name, _args, result) => {
        resultErrors.push(result.isError)
        return {
          card: 'diff' as const,
          title: 'Edit src/foo.ts',
          diffs: [{ path: 'src/foo.ts', oldText: 'RESULT_OLD', newText: 'RESULT_NEW' }],
          locations: [],
        }
      },
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-empty-error', args), emptyResultEvent(1, 'call-diff-empty-error', true)])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(folded.includes('Edit src/foo.ts [error]'), `folded error identity missing:\n${folded}`)
  assert.ok(folded.includes('CALL_OLD') && folded.includes('CALL_NEW'), `folded attempted diff missing:\n${folded}`)
  assert.ok(!folded.includes('RESULT_OLD') && !folded.includes('RESULT_NEW'), `folded error used applied data:\n${folded}`)
  assert.ok(!folded.includes('+1 -1'), `folded error fabricated success stats:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(expanded.includes('Edit src/foo.ts [error]'), `expanded error identity missing:\n${expanded}`)
  assert.ok(expanded.includes('CALL_OLD') && expanded.includes('CALL_NEW'), `expanded attempted diff missing:\n${expanded}`)
  assert.ok(!expanded.includes('RESULT_OLD') && !expanded.includes('RESULT_NEW'), `expanded error used applied data:\n${expanded}`)
  assert.deepEqual(resultErrors, [true], 'expanded error forwards isError to the presenter')
  app.stop()
})

test('malformed Edit args never substitute presenter call diffs', async () => {
  const vt = new VirtualTerminal(100, 24)
  let callCount = 0
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => {
        callCount += 1
        return {
          card: 'diff' as const,
          title: 'Edit src/presenter-only.ts',
          diffs: [{ path: 'src/presenter-only.ts', oldText: 'PRESENTER_OLD', newText: 'PRESENTER_NEW' }],
          locations: [],
        }
      },
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-malformed-edit', '{not-json'), diffResultEvent(1, 'call-malformed-edit', 'unstructured result')])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(!folded.includes('PRESENTER_OLD') && !folded.includes('PRESENTER_NEW'), `folded malformed Edit used presenter call data:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(!expanded.includes('PRESENTER_OLD') && !expanded.includes('PRESENTER_NEW'), `expanded malformed Edit used presenter call data:\n${expanded}`)
  assert.equal(callCount, 0, 'malformed Edit args must not invoke a presenter call diff fallback')
  app.stop()
})

test('a completed diff card without a result view falls back to the call-time diff', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'a\nb\nc', newText: 'a\nB\nc' }],
        locations: [],
      }),
      result: () => undefined, // no meta on replay: the tool attaches no view
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-3'), diffResultEvent(1, 'call-diff-3', 'The file src/foo.ts has been updated successfully.')])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Edit src/foo.ts [ok]  +1 -1'), `call diff stats missing from the card header:\n${view}`)
  assert.ok(!view.includes('+1 -1 src/foo.ts'), `the Edit body must not repeat its path header:\n${view}`)
  assert.ok(!view.includes('updated successfully'), `raw result text must not replace the diff:\n${view}`)
  app.stop()
})

test('an error Edit stays an error and never renders an applied result diff', async () => {
  const vt = new VirtualTerminal(100, 24)
  const args = JSON.stringify({ file_path: 'src/foo.ts', old_string: 'CALL_OLD', new_string: 'CALL_NEW' })
  const resultErrors: boolean[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'CALL_OLD', newText: 'CALL_NEW' }],
        locations: [],
      }),
      result: (_name, _args, result) => {
        resultErrors.push(result.isError)
        return {
          card: 'diff' as const,
          title: 'Edit src/foo.ts',
          diffs: [{ path: 'src/foo.ts', oldText: 'RESULT_OLD', newText: 'RESULT_NEW' }],
          locations: [],
        }
      },
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-error', args), diffResultEvent(1, 'call-diff-error', 'edit failed', true)])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(folded.includes('Edit src/foo.ts [error]'), `error identity missing:\n${folded}`)
  assert.ok(folded.includes('CALL_OLD') && folded.includes('CALL_NEW'), `error card should show the attempted call diff:\n${folded}`)
  assert.ok(!folded.includes('RESULT_OLD') && !folded.includes('RESULT_NEW'), `error card must not show an applied result diff:\n${folded}`)
  assert.ok(!folded.includes('+1 -1'), `error card must not fabricate success stats:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(expanded.includes('Edit src/foo.ts [error]'), `expanded error identity missing:\n${expanded}`)
  assert.ok(expanded.includes('CALL_OLD') && expanded.includes('CALL_NEW'), `expanded error card switched diff source:\n${expanded}`)
  assert.ok(!expanded.includes('RESULT_OLD') && !expanded.includes('RESULT_NEW'), `expanded error card rendered applied data:\n${expanded}`)
  assert.deepEqual(resultErrors, [true], 'expanded error rendering preserves isError')
  app.stop()
})

test('an error Edit ignores non-diff result views and keeps the call diff', async () => {
  const vt = new VirtualTerminal(100, 24)
  const args = JSON.stringify({ file_path: 'src/foo.ts', old_string: 'CALL_OLD', new_string: 'CALL_NEW' })
  const resultErrors: boolean[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'CALL_OLD', newText: 'CALL_NEW' }],
        locations: [],
      }),
      result: (_name, _args, result) => {
        resultErrors.push(result.isError)
        return { card: 'generic' as const, title: 'Failed Edit', content: [{ type: 'text', text: 'RESULT_GENERIC' }] }
      },
    },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([diffCallEvent(0, 'call-diff-error-generic', args), diffResultEvent(1, 'call-diff-error-generic', 'edit failed', true)])
  app.setTranscript(folder.messages())
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')
  const folded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(folded.includes('CALL_OLD') && folded.includes('CALL_NEW'), `folded attempted diff missing:\n${folded}`)
  assert.ok(!folded.includes('RESULT_GENERIC'), `folded error should not show result content:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = stripAnsi(vt.getViewport().join('\n'))
  assert.ok(expanded.includes('CALL_OLD') && expanded.includes('CALL_NEW'), `expanded attempted diff missing:\n${expanded}`)
  assert.ok(!expanded.includes('RESULT_GENERIC'), `expanded error must not use a non-diff result view:\n${expanded}`)
  assert.deepEqual(resultErrors, [true], 'expanded error forwards isError to the presenter')
  app.stop()
})

test('a big diff card caps in the default view with an expand hint', async () => {
  const vt = new VirtualTerminal(100, 40)
  const newLines = Array.from({ length: 30 }, (_, i) => `new ${i}`).join('\n')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/big.ts',
        diffs: [{ path: 'src/big.ts', oldText: null, newText: newLines }],
        locations: [],
      }),
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  const folder = new TranscriptFolder()
  folder.apply([{
    type: 'tool/call',
    seq: SessionSeq(0),
    time: 1_700_000_000_000,
    data: {
      turn: 0,
      step: 0,
      callId: ToolCallId('call-diff-4'),
      name: 'edit',
      arguments: JSON.stringify({ file_path: 'src/big.ts', old_string: '', new_string: newLines }),
    },
  }])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Edit src/big.ts [running]  +30'), `create stats missing from the card header:\n${view}`)
  assert.ok(!view.includes('+30 src/big.ts'), `the Edit body must not repeat its path header:\n${view}`)
  assert.ok(view.includes('more changes hidden (click to expand)'), `cap footer missing:\n${view}`)
  app.stop()
})

test('the one-shot subagent viewer covers the editor, consumes input, and restores the draft on exit', async () => {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  let singleEscapes = 0
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    onSingleEscape: () => { singleEscapes += 1; return true },
  })
  app.start()

  startedApps.add(app)
  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
  app.setDraft('my precious draft')
  await vt.waitForRender()
  app.setViewerMode({ parentSessionId: 'session-main', childSessionId: 'child-1', label: 'research', mode: 'one-shot', activity: 'running' })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('viewing subagent: research — one-shot · read-only · Esc returns'), `placeholder missing:\n${view}`)
  // DECISION B (viewer UX plan §1.2): the header no longer badges the
  // viewer. The child identity lives in the subject bar, which follows the
  // COMMITTED display subject — a bare setViewerMode does not commit one.
  assert.ok(!view.includes('[viewing subagent'), `the retired header badge must never render:\n${view}`)
  // Typing goes nowhere, Enter does not submit, ↓ does not open anything.
  vt.sendInput('hello')
  vt.sendInput('\r')
  vt.sendInput('\x1b[B')
  await sleep(20)
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('hello'), `typed text leaked into the editor:\n${view}`)
  assert.ok(view.includes('viewing subagent: research'), `placeholder must survive keys:\n${view}`)
  assert.equal(submitted.length, 0, `Enter must not submit while viewing`)
  // The preserved draft is still the real draft.
  assert.equal(app.getDraft(), 'my precious draft')
  // Esc exits through onSingleEscape while the viewer is up.
  vt.sendInput('\x1b')
  await sleep(20)
  assert.equal(singleEscapes, 1, `Esc must reach onSingleEscape while viewing`)
  // Leaving the viewer restores the draft and drops the badge.
  app.setViewerMode(undefined)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('my precious draft'), `draft not restored:\n${view}`)
  assert.ok(!view.includes('[viewing subagent') && !view.includes('‹ back'), `the viewer identity survived leaving:\n${view}`)
  app.stop()
})

test('ctrl+o still folds the viewed transcript while the viewer is up', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
  })
  app.start()

  startedApps.add(app)
  app.setViewerMode({ parentSessionId: 'session-main', childSessionId: 'child-1', label: 'research', mode: 'one-shot', activity: 'running' })
  await vt.waitForRender()
  app.setTranscriptDetailExpanded(false)
  vt.sendInput('\x0f') // ctrl+o
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, `ctrl+o must still toggle the fold while viewing`)
  app.setViewerMode(undefined)
  app.stop()
})

test('a nonCapturing overlay does not suppress the Host shortcut ladder (↓ Task Quick)', async () => {
  const vt = new VirtualTerminal(80, 24)
  let opened = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
  })
  const realEntry = app.enterTaskQuick.bind(app)
  app.enterTaskQuick = () => {
    const entered = realEntry.call(app)
    if (entered) opened += 1
    return entered
  }
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  // B4-B: the admission needs the Quick projection alongside the badge.
  app.setQuickTaskItems([{ value: 'job:job-1', label: 'build', status: 'running', source: 'job' }])
  app.setTasks([{ id: 'job:1', label: 'build', status: 'running' }])
  await vt.waitForRender()
  // A nonCapturing notice owns no keyboard: the ↓ admission (focusedSeat
  // 'editor' + tasksActive + the Quick projection) must still reach the
  // resolver.
  app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'HUD notice' }] }, { nonCapturing: true })
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // down
  await vt.waitForRender()
  assert.equal(opened, 1, '↓ must enter Task Quick under a nonCapturing overlay')
  // B4-B: leave Quick before the capturing witness.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  // A capturing overlay HOLDS the keyboard: the same ↓ belongs to it, so the
  // conditional affordance must be refused while it is focused.
  const capturing = app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'modal notice' }] })
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'overlay', 'the capturing overlay must own the seat')
  vt.sendInput('\x1b[B') // down
  await vt.waitForRender()
  assert.equal(opened, 1, 'a focused capturing overlay must own ↓')
  // Releasing it restores the editor's ↓ route.
  capturing.close()
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // down
  await vt.waitForRender()
  assert.equal(opened, 2, '↓ must open Quick Tasks again once the capturing overlay closes')
  app.stop()
})

test('a nonCapturing overlay keeps other Host shortcuts live (Ctrl+F search)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'HUD notice' }] }, { nonCapturing: true })
  await vt.waitForRender()
  const before = app.overlayGraphState().handles
  assert.equal(before, 1, 'only the notice overlay is tracked')
  vt.sendInput('\x06') // Ctrl+F → app.transcript.search
  await vt.waitForRender()
  assert.equal(app.overlayGraphState().handles, before + 1,
    'the Host search shortcut must still fire under a nonCapturing overlay')
  app.stop()
})

test('a narrow short terminal prefers Esc back over the Stop hint', async () => {
  const { vt, app } = startApp()
  // One content row AND a width too small for `S stop · Esc back`: the full
  // hint word-wraps, and its first line is all Stop — the close/back verb
  // must win instead.
  vt.resize(20, 2)
  await vt.waitForRender()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  app.openOutputViewer({
    title: 'job detail',
    initial: 'body',
    refresh: () => 'body',
    onStop: () => {},
    canStop: () => true,
    closeHint: 'back',
  })
  await vt.waitForRender()
  assert.ok(view().includes('Esc back'), `the close/back verb must survive a narrow short terminal:\n${view()}`)
  assert.ok(!view().includes('stop'), `Stop must degrade away first:\n${view()}`)
  app.dispose()
})

// ── PR2 composer submission hold (renderer contract) ───────────────────────
// The fork Editor keeps the exact submitted document until the Host acceptance;
// the host input ladder, the public disableSubmit contract and the programmatic
// mutator fences are the ONE freeze. (Owned here with TuiApp: the product lane's
// Windows argv budget forbids one more test file.)
