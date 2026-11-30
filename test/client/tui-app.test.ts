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
import { TuiApp, ThinkingCompactComponent, TODO_COMPACT_LIMIT, TODO_SHORT_COMPACT_LIMIT, TODO_SHORT_SCREEN_MAX_ROWS, todoCompactLimit, type OwnedRunner } from '../../src/tui-app.ts'
import type { ExitSessionActivity as ExitActivity } from '../../src/domain/command/policy.ts'
import { exitChoiceAsking, exitChoiceUnconfirmed, type ExitChoiceOption } from '../../src/app/surface/exit-choice.ts'
import { createExitIntentFacts } from '../../src/app/bootstrap/exit-facts.ts'
import { createExitIntentCoordinator } from '../../src/app/bootstrap/exit-intent.ts'
import { pituiExitChoiceSeam } from '../../src/app/surface/exit-choice-pitui.ts'
import type { LiveSessionScope, SessionScope } from '../../src/app/session/scope.ts'
import { Text, getKeybindings, stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { SurfaceHost } from '../../src/extension/internal/surface-host.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { APP_KEYBINDINGS } from '../../src/tui/keybindings/definitions.ts'
import { buildOsc52Sequence, copyToClipboard, type CopyExecutor } from '../../src/client/clipboard/copy.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { FileHistorySearchSource } from '../../src/client/history/search.ts'
import { historyFilePath } from '../../src/client/history/store.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A `runOwned` entry for tests that open the external editor: the real
 *  classifier with a silent diag (the owned failure path stays observable). */
function ownedTaskEntry(): OwnedRunner {
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  return (label, task, options) => {
    runOwned(label, task, { ...options, diag })
  }
}

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */


function startApp(): {
  vt: VirtualTerminal
  app: TuiApp
  submitted: string[]
  /** Settle the submission at `index` (the order it was submitted in), with
   *  the occurrence token THAT submission carried. */
  settleAt: (index: number, owner: string | undefined, outcome: 'written' | 'skipped') => void
  get exits(): number
} {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  const tokens: (number | undefined)[] = []
  let exits = 0
  const app = new TuiApp(vt, {
    onSubmit: (text, _request, scopeToken) => {
      submitted.push(text)
      tokens.push(scopeToken)
    },
    onExit: () => { exits += 1 },
  })
  app.start()
  startedApps.add(app)
  // `exits` is a number: returning it by value would copy 0, so expose a getter.
  return {
    vt,
    app,
    submitted,
    settleAt: (index, owner, outcome) => {
      const token = tokens[index]
      app.settleScopeInput({
        ...(token === undefined ? {} : { token }),
        owner,
        outcome,
        text: submitted[index]!,
      })
    },
    get exits(): number { return exits },
  }
}

/** Pause longer than the todo click-coalescing window (500ms): a
 * deliberate second todo click must be a NEW gesture, never coalesced. */
function sleepBeyondTodoCoalesce(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 550))
}

/** Start an app on a terminal of the given height (the Todo short-screen
 * policy is vertical, so only rows vary here). */
function startRows(rows: number): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(80, rows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

/** Todo items in a mixed status pattern: `in_progress, pending, completed`
 * repeating, so the ordered render (`in_progress → pending → completed`) is
 * never the input order. */
function todoItems(count: number): Array<{ id: string; content: string; status: 'in_progress' | 'pending' | 'completed' }> {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${i}`,
    content: `todo item ${i}`,
    status: i % 3 === 0 ? 'in_progress' as const : i % 3 === 1 ? 'pending' as const : 'completed' as const,
  }))
}

/** Click the currently rendered row carrying `needle` (the fullscreen todo
 * panel is only reachable through real mouse coordinates). */
function clickTodoRow(vt: VirtualTerminal, needle: string): void {
  const row = vt.getViewport().findIndex(line => line.includes(needle))
  assert.ok(row >= 0, `the todo row must be rendered before clicking: ${needle}`)
  vt.sendInput(`\x1b[<0;20;${row + 1}M`)
  vt.sendInput(`\x1b[<0;20;${row + 1}m`)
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

test('submits editor content to the onSubmit event', async () => {
  const { vt, submitted } = startApp()
  await vt.waitForRender()
  vt.sendInput('hello')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(submitted, ['hello'])
})

test('same-key Ctrl+C confirms after two seconds but not after the three-second window', async (t) => {
  const surface = startApp()
  await surface.vt.waitForRender()
  let elapsed = 0
  const realNow = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => realNow() + elapsed)
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'a single Ctrl+C only arms')
  elapsed += 2_000
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'two seconds remains within the default window')
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  elapsed += 3_100
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'the expired press only re-arms')
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 2, 'the fresh arm still confirms')
})

test('ctrl+d requires same-key confirmation and ignores kitty repeat/release', async () => {
  const surface = startApp()
  await surface.vt.waitForRender()

  const { setKittyProtocolActive } = await import('@xmoon76/pi-tui')
  setKittyProtocolActive(true)
  try {
    surface.vt.sendInput('\x1b[100;5:1u') // ctrl+d press: arm
    await surface.vt.waitForRender()
    assert.equal(surface.exits, 0, 'the first Ctrl+D only arms confirmation')
    surface.vt.sendInput('\x1b[100;5:2u') // ctrl+d repeat
    await surface.vt.waitForRender()
    assert.equal(surface.exits, 0, 'repeat must not confirm or disarm')
    surface.vt.sendInput('\x1b[100;5:3u') // ctrl+d release
    await surface.vt.waitForRender()
    assert.equal(surface.exits, 0, 'release must not confirm or disarm')
    surface.vt.sendInput('\x1b[100;5:1u') // ctrl+d press
    await surface.vt.waitForRender()
    assert.equal(surface.exits, 1, 'a same-key press confirms')
  } finally {
    setKittyProtocolActive(false)
  }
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


test('footer mode slot badges every permission preset', async () => {
  const { vt, app } = startApp()
  app.setStatus({ model: 'm', cwd: 'c', permission: 'danger-full-access' })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('[yolo]'), `yolo badge missing:\n${view}`)
  app.setStatus({ permission: 'read-only' })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('[read-only]'), `read-only badge missing:\n${view}`)
  app.setStatus({ permission: 'custom' })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('[custom]'), `custom badge missing:\n${view}`)
  // The default preset badges too, so the effective write scope is always
  // visible in the footer (the dock no longer carries a perm line).
  app.setStatus({ permission: 'workspace-write' })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('[workspace-write]'), `workspace-write badge missing:\n${view}`)
  assert.ok(!view.includes('[yolo]'), `stale badge:\n${view}`)
})

test('shift+tab with no overlay cycles the permission through the host', async () => {
  const vt = new VirtualTerminal(80, 24)
  let cycled = 0
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onCyclePermission: () => { cycled += 1 } })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x1b[Z') // shift+tab
  await vt.waitForRender()
  assert.equal(cycled, 1, `shift+tab must reach the host:\n`)
  app.stop()
})

test('the goal line keeps the full objective up to the real terminal width and truncates at the cell budget', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  // A long objective (the old 24-char domain cut used to discard everything
  // past 24 chars BEFORE any width was known). The 80-column terminal minus
  // the shared 2-cell right gutter budgets 78 cells.
  const objective = 'ship the 0.5.7 goal dock with full width aware truncation behavior for the dock row'
  app.setStatus({ goal: `goal ● ${objective}` })
  await vt.waitForRender()
  const line = vt.getViewport().find(row => row.includes('goal ●'))
  assert.ok(line !== undefined, `goal line missing:\n${vt.getViewport().join('\n')}`)
  assert.ok(line.includes('width aware'), `long objective truncated before the terminal width:\n${line}`)
  assert.ok(line.trimEnd().endsWith('…'), `an overflowing goal line must end in the visible ellipsis:\n${line}`)
  assert.ok(visibleWidth(line.trimEnd()) <= 80, `goal line exceeded the terminal width:\n${line}`)
  // A resize re-derives the baked truncation at the new width: growing the
  // terminal reveals strictly more of the objective.
  vt.resize(120, 24)
  await vt.waitForRender()
  const wider = vt.getViewport().find(row => row.includes('goal ●'))
  assert.ok(wider !== undefined, `goal line missing after resize:\n${vt.getViewport().join('\n')}`)
  assert.ok(wider.includes('truncation behavior for'), `a wider terminal must reveal more objective:\n${wider}`)
  assert.ok(visibleWidth(wider.trimEnd()) <= 120, `goal line exceeded the terminal width:\n${wider}`)
  // The single-line contract: newlines and tabs in the raw objective collapse
  // to one physical row, never a second dock line.
  app.setStatus({ goal: 'goal ● multi\r\nline\tobjective' })
  await vt.waitForRender()
  const rows = vt.getViewport().filter(row => row.includes('goal ●'))
  assert.equal(rows.length, 1, `a multiline objective must single-line the goal dock:\n${vt.getViewport().join('\n')}`)
  assert.ok(rows[0]!.includes('multi'), `single-lined objective text missing:\n${rows[0]}`)
  app.stop()
})

test('the dock strip shows the todo summary only while non-empty; tasks live in the footer badge and goal on its own line', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(!view.includes('☑'), `empty dock must not render a todo line:\n${view}`)
  // Everything present: goal (own line above the queue), todo summary, and
  // the task count in the footer badge only.
  app.setStatus({ goal: 'goal ● fix the build' })
  app.setTodoSummary([{ content: 'write tests', status: 'in_progress' }, { content: 'ship', status: 'pending' }])
  app.setTasks([{ id: 'bash-1', label: 'audit repo', status: 'running', kind: 'bash' }])
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('goal ● fix the build'), `goal missing from its own line:\n${view}`)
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

test('the fallback todo dock keeps the full safe summary and reveals more at wider widths', async () => {
  const { vt, app } = startApp()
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

  vt.resize(120, 24)
  await vt.waitForRender()
  line = dockRows()[0]!
  assert.ok(line.includes('MARK-B'), `a wider terminal must reveal the next segment:\n${line}`)
  assert.ok(!line.includes('MARK-C'), `the 120-column dock must not paint the 160-column tail:\n${line}`)
  assert.ok(visibleWidth(line.trimEnd()) <= 120, `the dock row exceeded 120 cells:\n${line}`)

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
  // The TUI exposes ONLY the three bulk/submit gestures (plan §6.2 D): the
  // keymap has NO per-row queue edit/remove action, so a symbolic or
  // key-only row action cannot exist silently.
  const queueActions = Object.keys(APP_KEYBINDINGS).filter(id => /queue|dequeue|steer/i.test(id)).sort()
  assert.deepEqual(queueActions, ['app.input.dequeue', 'app.input.queue', 'app.input.steer', 'app.queue.open'],
    'the manager entry exists; per-row edit/remove still has no bound action')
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

test('queue pane renders every semantic queued row with the same steer affordances', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setQueueItems([
    { id: 'j-1', text: 'bash-2 pnpm build finished: exit 0', mode: 'steer' },
    { id: 'm-1', text: 'please also fix the lint', mode: 'followup' },
  ])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ bash-2 pnpm build finished'), `first semantic row missing:\n${view}`)
  assert.ok(view.includes('❯ please also fix the lint'), `second semantic row missing:\n${view}`)
  assert.equal((view.match(/❯/g) ?? []).length, 3, 'both queue rows and the editor prompt use the same marker')
  assert.ok(view.includes('ctrl+s to steer all'), `steer hints missing:\n${view}`)
  assert.ok(view.includes('alt+up to recall all'), `recall-all hint missing:\n${view}`)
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
  assert.ok(view.includes('waiting for the next prompt — send a message to continue'), `idle parked queue explanation missing:\n${view}`)
  assert.ok(!view.includes('ctrl+s to steer all'), `idle queue must not advertise a no-op steer:\n${view}`)

  app.setQueueItems([{ id: 'idle-q', text: 'wait for the next turn', mode: 'followup' }], true)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('ctrl+s to steer all'), `running queue must restore the steer affordance:\n${view}`)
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

test('a client-local queued echo renders its content marked sending in the queue pane', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [{ id: 'req-1', rpcId: 'req-1', text: 'queued locally', mode: 'followup', local: true }],
    tail: [],
    running: true,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ queued locally'), `local queued content missing:\n${view}`)
  assert.ok(view.includes('sending…'), `local queued row must be marked sending:\n${view}`)
})

test('the ephemeral pending-steering lane renders user content at the conversation tail', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const before = (vt.getViewport().join('\n').match(/❯/g) ?? []).length
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 'req-2', rpcId: 'req-2', text: 'steer this now', local: true } }],
    running: true,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ steer this now'), `pending steering content missing:\n${view}`)
  assert.ok(view.includes('steering…'), `pending steering status missing:\n${view}`)
  // The lane is a user-style row outside the queue pane: only the editor
  // prompt plus the lane bullet carry the ❯ marker.
  assert.equal((view.match(/❯/g) ?? []).length, before + 1, `the lane must add exactly one user marker:\n${view}`)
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
})

test('an ultra-narrow queue pane never wraps the local status onto a detached row', async () => {
  const { vt, app } = startApp()
  vt.resize(10, 24)
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [{
      id: 'req-ultra',
      rpcId: 'req-ultra',
      text: 'a long queued local submission',
      mode: 'followup',
      local: true,
    }],
    tail: [],
    running: true,
  })
  await vt.waitForRender()
  const lines = vt.getViewport()
  assert.ok(!lines.some(line => line.trim() === 'sending…'),
    `the status must not detach onto its own row:\n${lines.join('\n')}`)
  const row = lines.findIndex(line => line.includes('❯'))
  assert.ok(row >= 0, `the local queue row must render:\n${lines.join('\n')}`)
  assert.ok(visibleWidth(lines[row]!) <= 10, `the row must fit the pane width:\n${lines.join('\n')}`)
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

test('the viewer clears the main pending-steering lane on entry', async () => {
  const { vt, app } = startApp()
  app.setPendingInputPresentation({
    queued: [],
    tail: [{ kind: 'user', row: { id: 's', text: 'main steering must not leak', local: true } }],
    running: true,
  })
  await vt.waitForRender()
  app.setViewerMode({
    parentSessionId: 'parent',
    childSessionId: 'child',
    label: 'child',
    mode: 'continuable',
    activity: 'running',
    access: 'interactive-direct-child',
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('main steering must not leak'), `main lane leaked into the viewer:\n${view}`)
})

test('todo panel rebuilds its border from the live width', async () => {
  const { vt, app } = startApp()
  vt.resize(120, 24)
  await vt.waitForRender()
  app.setTodoSummary(Array.from({ length: 8 }, (_, index) => ({
    content: `todo ${index}`,
    status: 'pending' as const,
  })))
  app.toggleTodoPanel()
  await vt.waitForRender()
  const borderRowsBefore = (width: number): number => {
    const lines = vt.getViewport()
    const title = lines.findIndex(line => line.includes('Todo'))
    assert.ok(title > 0, `todo title missing at ${width} columns:\n${lines.join('\n')}`)
    let count = 0
    for (let index = title - 1; index >= 0 && lines[index]!.includes('─'); index -= 1) count += 1
    assert.equal(visibleWidth(lines[title - 1]!), width)
    return count
  }
  assert.equal(borderRowsBefore(120), 1)
  vt.resize(40, 24)
  await vt.waitForRender()
  assert.equal(borderRowsBefore(40), 1, 'the narrow todo border must not retain stale wrapped rows')
  vt.resize(120, 24)
  await vt.waitForRender()
  assert.equal(borderRowsBefore(120), 1)
})

test('height-only resize refreshes the extension widget row budget', async () => {
  const vt = new VirtualTerminal(80, 16)
  const ledger = new ExtensionLedger()
  let app!: TuiApp
  const host = new SurfaceHost(ledger, () => app.requestRender())
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { extensionHost: host })
  startedApps.add(app)
  host.attach({ header: new Text('', 0, 0), dock: new Text('', 0, 0), footer: new Text('', 0, 0) }, {
    surfaceId: host.surfaceId,
    generation: 1,
    width: 80,
    height: 16,
    fullscreen: false,
    focusedSeat: 'editor',
    themeId: 'dark',
    themeRevision: 0,
  })
  ledger.register('input.widget.below', { id: 'resize-widget' }, {
    view: { kind: 'rows', rows: [
      { kind: 'text', spans: [{ text: 'row one' }] },
      { kind: 'text', spans: [{ text: 'row two' }] },
      { kind: 'text', spans: [{ text: 'row three' }] },
    ] },
  }, 'resize-test')
  host.refreshOutlets()
  app.start()
  const widgetRows = (): number => host.widgetsBelowText().split('\n').filter(line => line !== '').length
  await vt.waitForRender()
  assert.equal(widgetRows(), 3)
  vt.resize(80, 7)
  await vt.waitForRender()
  assert.equal(widgetRows(), 1, `height-only shrink must reduce the below-widget budget (surface=${JSON.stringify(host.state().surface)})`)
  vt.resize(80, 10)
  await vt.waitForRender()
  assert.equal(widgetRows(), 2)
  vt.resize(80, 16)
  await vt.waitForRender()
  assert.equal(widgetRows(), 3)
})

test('History replaces the EDITOR SEAT: the transcript stays above it and no floating frame is painted', async () => {
  const rows = [
    { id: 'a', content: 'entry alpha', cwd: '/work/project', ts: 1_700_000_000_000, sourceFile: '/history.jsonl', sourceByteOffset: 0 },
  ]
  const source: import('../../src/client/history/search.ts').HistorySearchSource = {
    search: async () => ({ results: rows, exhausted: true }),
  }
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { historySearchSource: source, captureHistoryScope: () => ({ sessionId: undefined, isCurrent: () => true }) })
  app.start()
  startedApps.add(app)
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'transcript marker above the seat' }])
  await vt.waitForRender()
  app.openHistorySearch()
  await vt.waitForRender()
  await new Promise(resolve => setTimeout(resolve, 100))
  await vt.waitForRender()
  const viewport = vt.getViewport().map(line => stripTerminalSequences(line))
  const transcriptRow = viewport.findIndex(line => line.includes('transcript marker above the seat'))
  const headerRow = viewport.findIndex(line => line.includes('Input History'))
  assert.ok(transcriptRow >= 0, `the transcript must stay visible:\n${viewport.join('\n')}`)
  assert.ok(headerRow > transcriptRow, `the History seat must sit BELOW the live transcript:\n${viewport.join('\n')}`)
  // A SEAT is full-width and flush: no centered floating frame, no outer border
  // and no horizontal margin.
  assert.ok(viewport[headerRow]!.startsWith(' Input History'),
    `the seat header must start at column 0:\n${JSON.stringify(viewport[headerRow])}`)
  assert.ok(viewport.some(line => line.includes('entry alpha')), 'the results are painted')
  assert.ok(viewport.some(line => line.includes('Esc cancel')), 'the seat action bar is painted')
  app.stop()
})

test('History reflows across a resize without restarting its search state', async () => {
  const rows = [
    { id: 'a', content: 'entry alpha', cwd: '/work/project', ts: 1_700_000_000_000, sourceFile: '/history.jsonl', sourceByteOffset: 0 },
    { id: 'b', content: 'entry beta', cwd: '/work/project', ts: 1_700_000_000_001, sourceFile: '/history.jsonl', sourceByteOffset: 1 },
  ]
  const source: import('../../src/client/history/search.ts').HistorySearchSource = {
    search: async () => ({ results: rows, exhausted: true }),
  }
  const vt = new VirtualTerminal(50, 10)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { historySearchSource: source, captureHistoryScope: () => ({ sessionId: undefined, isCurrent: () => true }) })
  app.start()
  startedApps.add(app)
  app.openHistorySearch()
  await vt.waitForRender()
  vt.sendInput('x')
  await new Promise(resolve => setTimeout(resolve, 100))
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('x'), `history query missing before resize:\n${view}`)
  assert.ok(view.includes('entry beta'), `history selection missing before resize:\n${view}`)
  vt.resize(120, 40)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('entry beta'), `history selection lost after grow:\n${view}`)
  // The seat spans the terminal's CURRENT content width (never the retired
  // 100-column overlay cap) and the header reflows with it.
  const headerRow = vt.getViewport().map(line => stripTerminalSequences(line))
    .find(line => line.includes('Input History'))
  assert.ok(headerRow !== undefined, `the seat header must survive the resize:\n${view}`)
  assert.ok(visibleWidth(headerRow!.trimEnd()) > 80,
    `the seat must reflow to the grown width:\n${JSON.stringify(headerRow)}`)
  assert.ok(view.includes('Current Directory'), `the scope tabs did not reflow after grow:\n${view}`)
  vt.resize(50, 10)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Input History'), `the seat must survive shrink:\n${view}`)
  assert.ok(view.includes('Esc cancel'), `the seat hint must survive shrink:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('History preserves query and selection across fullscreen rebinds', async () => {
  const rows = [
    { id: 'a', content: 'entry alpha', cwd: '/work/project', ts: 1_700_000_000_000, sourceFile: '/history.jsonl', sourceByteOffset: 0 },
    { id: 'b', content: 'entry beta', cwd: '/work/project', ts: 1_700_000_000_001, sourceFile: '/history.jsonl', sourceByteOffset: 1 },
  ]
  const source: import('../../src/client/history/search.ts').HistorySearchSource = {
    search: async () => ({ results: rows, exhausted: true }),
  }
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { historySearchSource: source, captureHistoryScope: () => ({ sessionId: undefined, isCurrent: () => true }) })
  app.start()
  startedApps.add(app)
  app.openHistorySearch()
  await vt.waitForRender()
  vt.sendInput('x')
  await new Promise(resolve => setTimeout(resolve, 100))
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  const strip = (line: string): string => stripTerminalSequences(line)
  const hasSelectedBeta = (viewport: string[]): boolean => viewport.some(line => {
    const plain = strip(line)
    return plain.includes('entry beta') && plain.startsWith('> ')
  })
  const before = vt.getViewport().map(strip).join('\n')
  assert.ok(before.includes('Search: > x'), `history query must be visible before fullscreen:\n${before}`)
  assert.ok(hasSelectedBeta(vt.getViewport()), `history selection must be visible before fullscreen:\n${before}`)

  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Search: > x'), `fullscreen rebind must preserve the query:\n${view}`)
  assert.ok(hasSelectedBeta(vt.getViewport()), `fullscreen rebind must preserve the selection:\n${view}`)

  app.setFullscreen(false)
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Search: > x'), `regular rebind must preserve the query:\n${view}`)
  assert.ok(hasSelectedBeta(vt.getViewport()), `regular rebind must preserve the selection:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})


test('task browser no-match state fits a short terminal without clipping the hint', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 8)
  await vt.waitForRender()
  app.openTaskBrowser(
    [{ value: 'job:1', label: 'bash · build', status: 'running', group: 'jobs' }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, noMatchText: 'no matching tasks' },
  )
  await vt.waitForRender()
  vt.sendInput('/') // explicit search mode owns printable filtering
  for (const key of 'zzzz') vt.sendInput(key) // no match
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('no matching tasks'), `no-match message must survive:\n${view}`)
  assert.ok(view.includes('Esc back'), `no-match hint must survive:\n${view}`)
  assert.ok(view.includes('╰'), `frame bottom must not be clipped:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('Task Center full mode keeps the selected task on a very short terminal', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 8)
  await vt.waitForRender()
  app.openTaskBrowser(
    Array.from({ length: 20 }, (_, index) => ({
      value: `task-${index}`,
      label: `task ${index}`,
      status: 'running',
      group: 'jobs',
    })),
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', maxVisible: 10 },
  )
  await vt.waitForRender()
  for (let index = 0; index < 3; index += 1) vt.sendInput('\x1b[B') // select task 3
  await vt.waitForRender()
  // 80x8 full mode: margin 2 + frame borders 2 leave a 4-row panel grant.
  // The semantic degradation must keep the SELECTED task row (header and
  // hint may share the grant, but never squeeze the main row out).
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('task 3'), `selected task must survive the 4-row grant:\n${view}`)
  assert.ok(view.includes('╰'), `frame bottom must not be clipped:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('Task Center full mode keeps search input and the selected task at 10 rows', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 10)
  await vt.waitForRender()
  app.openTaskBrowser(
    Array.from({ length: 20 }, (_, index) => ({
      value: `task-${index}`,
      label: `task ${index}`,
      status: 'running',
      group: 'jobs',
    })),
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', maxVisible: 10, enableSearch: true },
  )
  await vt.waitForRender()
  vt.sendInput('/')
  await vt.waitForRender()
  for (let index = 0; index < 2; index += 1) vt.sendInput('\x1b[B') // select task 2
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes(' / search…'), `search input must survive the 6-row grant:\n${view}`)
  assert.ok(view.includes('task 2'), `selected task must survive the 6-row grant:\n${view}`)
  assert.ok(view.includes('╰'), `frame bottom must not be clipped:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('openTaskBrowser honors percentage width and maxHeight (fork sizing rules)', async () => {
  const items = [{ value: 'job:1', label: 'bash · build', status: 'running', group: 'jobs' }]
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').trim()
  // width '50%' of a 100-column terminal → the frame spans exactly 50.
  {
    const vt = new VirtualTerminal(100, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    app.openTaskBrowser(items, () => 'close', () => {}, { mode: 'full', width: '50%' })
    await vt.waitForRender()
    const lines = vt.getViewport().map(strip)
    const top = lines.findIndex(line => line.includes('╭'))
    assert.ok(top >= 0, `percentage width must render a frame:\n${lines.join('\n')}`)
    assert.equal(visibleWidth(lines[top]!), 50, 'width 50% must resolve to 50 columns')
    app.dispose()
  }
  // maxHeight '70%' of a 40-row terminal → the frame is at most 28 rows.
  {
    const vt = new VirtualTerminal(80, 40)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    app.openTaskBrowser(items, () => 'close', () => {}, { mode: 'full', maxHeight: '70%' })
    await vt.waitForRender()
    const lines = vt.getViewport().map(strip)
    const top = lines.findIndex(line => line.includes('╭'))
    const bottom = lines.findIndex(line => line.includes('╰'))
    assert.ok(top >= 0 && bottom >= top, `maxHeight 70% must render a frame:\n${lines.join('\n')}`)
    assert.ok(bottom - top + 1 <= 28, `frame must be capped at 28 rows (${bottom - top + 1})`)
    app.dispose()
  }
})

test('openTaskBrowser full mode honors explicit numeric width and maxHeight', async () => {
  const items = [{ value: 'job:1', label: 'bash · build', status: 'running', group: 'jobs' }]
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').trim()
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  // Explicit options always win, even in full mode: 100 wide / 20 tall
  // (clamped by the margin-inset available area, never forced to 100%).
  app.openTaskBrowser(items, () => 'close', () => {}, { mode: 'full', width: 100, maxHeight: 20 })
  await vt.waitForRender()
  const lines = vt.getViewport().map(strip)
  const top = lines.findIndex(line => line.includes('╭'))
  const bottom = lines.findIndex(line => line.includes('╰'))
  assert.ok(top >= 0 && bottom >= top, `full-mode explicit size must render a frame:\n${lines.join('\n')}`)
  assert.equal(visibleWidth(lines[top]!), 100, 'explicit width 100 must win over the full-mode default')
  assert.ok(bottom - top + 1 <= 20, `explicit maxHeight 20 must cap the frame (${bottom - top + 1})`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  app.dispose()
})

test('task browser keeps the selected row and hint visible after a height shrink', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 30)
  await vt.waitForRender()
  app.openTaskBrowser(
    Array.from({ length: 24 }, (_, index) => ({
      value: `task-${index}`,
      label: `task ${index}`,
      status: 'running',
      group: 'jobs',
      // Real task rows carry detail lines under the main row; a tiny-grant
      // fallback must keep the SELECTED MAIN row, not its detail tail.
      detail: `detail line ${index}`,
    })),
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', maxVisible: 10, enableSearch: true },
  )
  await vt.waitForRender()
  for (let index = 0; index < 17; index += 1) vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.resize(80, 10)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('task 17'), `selected task main row must remain visible after shrink:\n${view}`)
  assert.ok(view.includes('Esc close'), `task hint must remain visible after shrink:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('generic picker preserves its selected row and hint after a short resize', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 30)
  await vt.waitForRender()
  app.openPicker(
    Array.from({ length: 24 }, (_, index) => ({ value: `choice-${index}`, label: `choice ${index}` })),
    () => {},
    () => {},
    { header: 'Choices', showHint: true },
  )
  await vt.waitForRender()
  for (let index = 0; index < 17; index += 1) vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.resize(80, 10)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('choice 17'), `selected picker row must remain visible:\n${view}`)
  assert.ok(view.includes('Esc close'), `picker hint must remain visible:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('settings list preserves its selected row and hint after a short resize', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 30)
  await vt.waitForRender()
  app.openSettings(
    Array.from({ length: 24 }, (_, index) => ({
      id: `setting-${index}`,
      label: `setting ${index}`,
      currentValue: 'on',
      values: ['on', 'off'],
    })),
    () => {},
    () => {},
  )
  await vt.waitForRender()
  for (let index = 0; index < 17; index += 1) vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.resize(80, 10)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('setting 17'), `selected settings row must remain visible:\n${view}`)
  assert.ok(view.includes('Esc to cancel'), `settings hint must remain visible:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('down opens the on-demand Task Quick only when the B4-B admission holds; ctrl+j is inert', async () => {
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
  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
  await vt.waitForRender()
  // No active tasks: ↓ is inert.
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 0, `no tasks means no Quick`)
  // B4-B: the admission needs the Quick projection alongside the badge.
  app.setQuickTaskItems([{ value: 'job:bash-1', label: 'pnpm build', status: 'running', source: 'job' }])
  app.setTasks([{ id: 'bash-1', label: 'pnpm build', status: 'running', kind: 'bash' }])
  await vt.waitForRender()
  // Empty editor on its last visual line + active tasks: ↓ enters Quick.
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 1, `down must enter the Task Quick`)
  // Ctrl+J is deliberately unbound: legacy terminals send it as LF, which
  // the editor treats as Enter — it must NOT enter Quick (the task surface
  // is ↓ + `/tasks`).
  vt.sendInput('\n') // ctrl+j is LF
  await sleep(20)
  assert.equal(opened, 1, `ctrl+j must not enter the Task Quick`)
  // B4-B: the press above ENTERED Quick — leave it before the draft witness.
  vt.sendInput('\x1b')
  await sleep(20)
  // A NON-last-visual-line draft: ↓ keeps its editing meaning (no Quick).
  app.setDraft('ls -la\nsecond line')
  await vt.waitForRender()
  // Park the cursor on the first visual line.
  vt.sendInput('\x1b[A')
  await sleep(20)
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 1, `down must not enter Quick from a non-last visual line`)
  // Tasks cleared: the trigger disarms.
  app.setTasks([])
  app.setQuickTaskItems([])
  app.setDraft('')
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 1, `the trigger must disarm when no tasks are active`)
  app.stop()
})

test('the footer badges active tasks and advertises the ↓ trigger on an empty editor', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  // B4-B: the hint follows the admission facts — badge + projection together.
  app.setQuickTaskItems([{ value: 'job:bash-1', label: 'pnpm build', status: 'running', source: 'job' }])
  app.setTasks([{ id: 'bash-1', label: 'pnpm build', status: 'running', kind: 'bash' }])
  await vt.waitForRender()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('[1 task running · ↓ view]'), `footer task badge missing:\n${view}`)
  // B4-B: a NON-last-visual-line draft drops the hint (the ↓ stays the
  // editor's); the badge survives.
  app.setDraft('typed text\nsecond')
  await vt.waitForRender()
  // Park the cursor on a NON-last visual line: the ↓ admission drops. The
  // footer hint is a compose-time projection — settle it with a real status
  // commit (the same churn production uses) and read the recomposed frame.
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  app.setStatus({ model: 'probe' })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('[1 task running]'), `badge must stay with a draft:\n${view}`)
  assert.ok(!view.includes('↓ view'), `the ↓ hint must not show while the ↓ is the editor's:\n${view}`)
  app.setTasks([])
  app.setQuickTaskItems([])
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('task running'), `badge survived clearing:\n${view}`)
})

test('live continuable subagents arm the task browser trigger through setAgents', async () => {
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
  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
  await vt.waitForRender()
  // No live agents: inert.
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 0, `no agents means no browser`)
  // A live continuable child arms the trigger even with zero jobs.
  // B4-B: the admission needs the Quick projection too.
  app.setQuickTaskItems([{ value: 'agent:child-abc', label: 'research', status: 'running', source: 'subagent' }])
  app.setAgents([{ id: 'child-abc', label: 'research', activity: 'running' }])
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 1, `down must open the task browser with a live subagent`)
  // Ctrl+J is deliberately unbound (legacy LF ambiguity): inert here too.
  vt.sendInput('\n') // ctrl+j is LF
  await sleep(20)
  assert.equal(opened, 1, `ctrl+j must not open the task browser with a live subagent`)
  // B4-B: the press above ENTERED Quick — leave it before the disarm witness.
  vt.sendInput('\x1b')
  await sleep(20)
  // Clearing agents disarms; clearing jobs while agents live must not.
  app.setAgents([])
  app.setQuickTaskItems([])
  app.setTasks([])
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 1, `the trigger must disarm when no agents are active`)
  app.setTasks([{ id: 'bash-1', label: 'pnpm build', status: 'running', kind: 'bash' }])
  app.setQuickTaskItems([{ value: 'job:bash-1', label: 'pnpm build', status: 'running', source: 'job' }])
  app.setAgents([])
  await vt.waitForRender()
  app.setTasks([])
  app.setQuickTaskItems([{ value: 'agent:child-abc', label: 'research', status: 'running', source: 'subagent' }])
  app.setAgents([{ id: 'child-abc', label: 'research', activity: 'running' }])
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await sleep(20)
  assert.equal(opened, 2, `agents must keep the trigger armed when tasks clear`)
  app.stop()
})

test('fullscreen click on the todo panel toggles its compact/full expansion', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 9 }, (_, i) => ({
    id: `t-${i}`,
    content: `todo item ${i}`,
    status: i % 3 === 0 ? ('in_progress' as const) : i % 3 === 1 ? ('pending' as const) : ('completed' as const),
  }))
  app.setTodoSummary(todos)
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('todo item 0'), `compact panel must show the first rows:\n${view}`)
  assert.ok(!view.includes('todo item 8'), `compact panel must hide later rows:\n${view}`)
  assert.ok(!app.isTodoPanelExpanded(), 'starts compact')
  // SGR click (press + release on the same cell) inside the todo panel
  // area. Fullscreen layout on the 80x24 test terminal: footer (1) +
  // editor seat (1) sit at the bottom, so the todo panel (border + title +
  // 5 rows = 7) occupies 0-based rows 15..21 — click row 18.
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(app.isTodoPanelExpanded(), 'click must expand the panel')
  assert.ok(view.includes('todo item 8'), `expanded panel must show the full list:\n${view}`)
  // Click again (a DIFFERENT cell — same-cell rapid clicks read as a
  // double-click word selection, never a disclosure). The layout must have
  // repainted after the expansion (the expanded panel moves rows), or the
  // click still lands on the stale scroll pane rect. The three-state loop:
  // full list → the panel closes back to the summary row. Geometry on the
  // 80x24 terminal: footer (2) + editor seat (3) at the bottom, so the
  // expanded panel (11 rows) spans 0-based rows 8..19 — click row 17 (a
  // different row from the first click, so the fork never reads a
  // double-click). Paced beyond the todo click-coalescing window: this is
  // a DELIBERATE second gesture, not a rapid double-click.
  await vt.waitForRender()
  await sleepBeyondTodoCoalesce()
  vt.sendInput('\x1b[<0;30;18M')
  vt.sendInput('\x1b[<0;30;18m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'second click must close the panel back to the summary')
  assert.ok(!app.isTodoPanelExpanded(), 'closing resets the expansion')
  assert.ok(!vt.getViewport().join('\n').includes('todo item 8'), 'closed panel must hide later rows')
  app.setFullscreen(false)
})

test('todoCompactLimit is purely vertical: 5 normally, 3 at or below 16 rows', () => {
  assert.equal(TODO_COMPACT_LIMIT, 5)
  assert.equal(TODO_SHORT_COMPACT_LIMIT, 3)
  assert.equal(TODO_SHORT_SCREEN_MAX_ROWS, 16)
  assert.equal(todoCompactLimit(24), 5)
  assert.equal(todoCompactLimit(17), 5)
  assert.equal(todoCompactLimit(16), 3)
  assert.equal(todoCompactLimit(10), 3)
})

test('a 24-row fullscreen keeps the 5-row compact Todo first open (plan §8)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTodoSummary(todoItems(8))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  const compact = vt.getViewport().join('\n')
  assert.ok(compact.includes('todo item 4'), `the fifth compact row must show:\n${compact}`)
  assert.ok(!compact.includes('todo item 5'), `the sixth row must stay hidden:\n${compact}`)
  assert.equal(app.isTodoPanelExpanded(), false, 'the first open is compact')
  app.toggleTodoExpanded()
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('todo item 5'), 'the full state must reveal the hidden row')
  app.setFullscreen(false)
  app.stop()
})

test('a 16-row fullscreen opens the Todo panel with 3 rows and expands to full', async () => {
  const { vt, app } = startRows(16)
  await vt.waitForRender()
  app.setTodoSummary(todoItems(8))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  const compact = vt.getViewport().join('\n')
  assert.ok(compact.includes('todo item 6'), `the third compact row must show:\n${compact}`)
  assert.ok(!compact.includes('todo item 1'), `the fourth row must stay hidden on a short screen:\n${compact}`)
  assert.equal(app.isTodoPanelExpanded(), false, 'the short first open is compact')
  app.toggleTodoExpanded()
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('todo item 1'), 'the full state must reveal the fourth row')
  app.setFullscreen(false)
  app.stop()
})

test('a short fullscreen with 3 items has no redundant full Todo state', async () => {
  const { vt, app } = startRows(16)
  await vt.waitForRender()
  app.setTodoSummary(todoItems(3))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.equal(app.toggleTodoExpanded(), false, '3 items fit the short compact cap: no full state')
  assert.equal(app.isTodoPanelExpanded(), false)
  // The click loop's next step closes the panel instead of a no-op full.
  clickTodoRow(vt, 'todo item 0')
  await vt.waitForRender()
  assert.equal(app.isTodoPanelVisible(), false, 'the second gesture must close the panel')
  app.setFullscreen(false)
  app.stop()
})

test('a short fullscreen with 4 items keeps the full Todo state', async () => {
  const { vt, app } = startRows(16)
  await vt.waitForRender()
  app.setTodoSummary(todoItems(4))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('todo item 2'), 'the fourth ordered row starts hidden')
  assert.equal(app.toggleTodoExpanded(), true, '4 items exceed the short compact cap')
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('todo item 2'))
  app.setFullscreen(false)
  app.stop()
})

test('shrinking the terminal re-derives the compact Todo cap and stays compact', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTodoSummary(todoItems(8))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('todo item 4'), '24 rows start with 5 compact rows')
  vt.resize(80, 16)
  await vt.waitForRender()
  const short = vt.getViewport().join('\n')
  assert.ok(short.includes('todo item 6'), `the third row survives:\n${short}`)
  assert.ok(!short.includes('todo item 1'), `the fourth row must hide after the shrink:\n${short}`)
  assert.equal(app.isTodoPanelExpanded(), false, 'a compact panel stays compact across the shrink')
  app.setFullscreen(false)
  app.stop()
})

test('growing the terminal re-derives the compact Todo cap up to 5', async () => {
  const { vt, app } = startRows(16)
  await vt.waitForRender()
  app.setTodoSummary(todoItems(8))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('todo item 1'), '16 rows start with 3 compact rows')
  vt.resize(80, 24)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('todo item 1'), '24 rows restore the fourth row')
  assert.equal(app.isTodoPanelExpanded(), false)
  app.setFullscreen(false)
  app.stop()
})

test('an explicit full Todo survives a shrink but normalizes on a grow past the cap', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTodoSummary(todoItems(8))
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  app.toggleTodoExpanded()
  await vt.waitForRender()
  assert.equal(app.isTodoPanelExpanded(), true)
  // Shrinking keeps the user's explicit full state (8 > 3 still overflows).
  vt.resize(80, 16)
  await vt.waitForRender()
  assert.equal(app.isTodoPanelExpanded(), true, 'an explicit full survives the shrink')
  // Growing past the cap for a 4-item list normalizes the ghost state.
  app.setTodoSummary(todoItems(4))
  vt.resize(80, 24)
  await vt.waitForRender()
  assert.equal(app.isTodoPanelExpanded(), false, 'a full state identical to compact must be cleared')
  assert.ok(vt.getViewport().join('\n').includes('todo item 2'), 'all 4 items still render')
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen click on the todo summary dock row opens the todo panel', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 9 }, (_, i) => ({
    id: `t-${i}`,
    content: `todo item ${i}`,
    status: i % 3 === 0 ? ('in_progress' as const) : i % 3 === 1 ? ('pending' as const) : ('completed' as const),
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('☑'), `todo summary must render in the dock:\n${view}`)
  assert.ok(!app.isTodoPanelVisible(), 'panel starts closed')
  // The dock summary row sits at 0-based row 18 (editor seat 3 + footer 2
  // at the bottom on the 80x24 test terminal: the canonical display-preset status
  // row and stats row occupy the two footer lines; the closed
  // panel renders zero rows, so the todo region clamps to [18, 19) —
  // exactly the dock row).
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'click on the summary row must open the panel')
  assert.ok(!app.isTodoPanelExpanded(), 'opens compact')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('todo item 0'), `compact panel must show after the click:\n${view}`)
  // With the panel open the summary is hidden and the panel owns rows
  // 12..18 — the same cell is now a panel row, so the next click runs the
  // compact → full step of the loop. Paced beyond the todo click-coalescing
  // window: a DELIBERATE second gesture, not a rapid double-click.
  await sleepBeyondTodoCoalesce()
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'panel must stay open (the cell is now a panel row)')
  assert.ok(app.isTodoPanelExpanded(), 'the click now expands the panel (compact → full)')
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen todo: a dock press cannot run the panel action after a keyboard toggle (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 9 }, (_, i) => ({
    id: `t-${i}`,
    content: `todo item ${i}`,
    status: i % 3 === 0 ? ('in_progress' as const) : i % 3 === 1 ? ('pending' as const) : ('completed' as const),
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport()
  assert.ok(view.join('\n').includes('☑'), `todo summary must render in the dock:\n${view.join('\n')}`)
  assert.ok(!app.isTodoPanelVisible(), 'panel starts closed')
  // The dock summary row sits at 0-based row 18 (editor seat 3 + footer 2
  // at the bottom on the 80x24 test terminal: the canonical display-preset status
  // row and stats row occupy the two footer lines; the closed
  // panel renders zero rows, so the todo region clamps to [18, 19) —
  // exactly the dock row).
  const dockY = 18
  // Press the dock row (no release): the press identity is todo:dock.
  vt.sendInput(`\x1b[<0;20;${dockY + 1}M`)
  await vt.waitForRender()
  // Keyboard todo-toggle (Ctrl+T) while the mouse is held: the panel
  // opens, the dock vanishes, and the same physical cell becomes a panel
  // row.
  vt.sendInput('\x14')
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(app.isTodoPanelVisible(), 'the keyboard toggle must open the panel')
  assert.ok(!app.isTodoPanelExpanded(), 'opens compact')
  assert.ok((view[dockY] ?? '').includes('todo item'), `the pressed cell must now be a panel row:\n${view.join('\n')}`)
  // Release on the same cell: the click must NOT run the panel action
  // (the press identity is todo:dock, the current surface is the panel).
  vt.sendInput(`\x1b[<0;20;${dockY + 1}m`)
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'the panel must stay open')
  assert.ok(!app.isTodoPanelExpanded(), `the dock press must not expand the panel:\n${vt.getViewport().join('\n')}`)
  // A fresh panel press/release runs the panel action (compact → full).
  await sleepBeyondTodoCoalesce()
  vt.sendInput(`\x1b[<0;20;${dockY + 1}M`)
  vt.sendInput(`\x1b[<0;20;${dockY + 1}m`)
  await vt.waitForRender()
  assert.ok(app.isTodoPanelExpanded(), `a fresh panel press must expand the panel:\n${vt.getViewport().join('\n')}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen todo: a dock press cannot toggle the panel across a session switch (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 9 }, (_, i) => ({
    id: `t-${i}`,
    content: `todo item ${i}`,
    status: i % 3 === 0 ? ('in_progress' as const) : i % 3 === 1 ? ('pending' as const) : ('completed' as const),
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport()
  assert.ok(view.join('\n').includes('☑'), `todo summary must render in the dock:\n${view.join('\n')}`)
  assert.ok(!app.isTodoPanelVisible(), 'panel starts closed')
  // The dock summary row sits at 0-based row 18 (editor seat 3 + footer 2
  // at the bottom on the 80x24 test terminal: the canonical display-preset status
  // row and stats row occupy the two footer lines; the closed
  // panel renders zero rows, so the todo region clamps to [18, 19) —
  // exactly the dock row).
  const dockY = 18
  // Press the dock row (no release): the press identity is todo:dock.
  vt.sendInput(`\x1b[<0;20;${dockY + 1}M`)
  await vt.waitForRender()
  // Session switch while the mouse is held: the new session reuses the
  // same dock geometry, and the todo identities are generic (todo:dock /
  // todo:panel) — only the session-boundary gesture clear rejects the
  // stale press.
  app.clearSessionOverrides()
  app.setTodoSummary(todos)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.join('\n').includes('☑'), `the dock must still render after the switch:\n${view.join('\n')}`)
  // Release on the same cell: the click must NOT toggle the panel (the
  // session boundary cancelled the in-flight gesture).
  vt.sendInput(`\x1b[<0;20;${dockY + 1}m`)
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), `the stale session press must not toggle the panel:\n${vt.getViewport().join('\n')}`)
  // A fresh dock press/release opens the panel (the identity works).
  await sleepBeyondTodoCoalesce()
  vt.sendInput(`\x1b[<0;30;${dockY + 1}M`)
  vt.sendInput(`\x1b[<0;30;${dockY + 1}m`)
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), `a fresh dock press must open the panel:\n${vt.getViewport().join('\n')}`)
  app.setFullscreen(false)
  app.stop()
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

test('fullscreen todo: a session switch resets the click-coalescing window (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 9 }, (_, i) => ({
    id: `t-${i}`,
    content: `todo item ${i}`,
    status: i % 3 === 0 ? ('in_progress' as const) : i % 3 === 1 ? ('pending' as const) : ('completed' as const),
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport()
  assert.ok(view.join('\n').includes('☑'), `todo summary must render in the dock:\n${view.join('\n')}`)
  assert.ok(!app.isTodoPanelVisible(), 'panel starts closed')
  // The dock summary row sits at 0-based row 18 (editor seat 3 + footer 2
  // at the bottom on the 80x24 test terminal: the canonical display-preset status
  // row and stats row occupy the two footer lines).
  const dockY = 18
  // A completed todo click in session A opens the panel AND sets the
  // click-coalescing window.
  vt.sendInput(`\x1b[<0;20;${dockY + 1}M`)
  vt.sendInput(`\x1b[<0;20;${dockY + 1}m`)
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'the click must open the panel')
  // Session switch while the coalescing window is still active.
  app.clearSessionOverrides()
  app.setTodoSummary(todos)
  await vt.waitForRender()
  // Close the panel (keyboard toggle — it does not touch the mouse
  // coalescing window).
  vt.sendInput('\x14')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'the panel must close')
  // A fresh dock press/release in session B IMMEDIATELY (inside the old
  // session's coalescing window; a different column so the fork never
  // reads a double-click): the panel must open — the new session must not
  // inherit the old click-coalescing window.
  vt.sendInput(`\x1b[<0;30;${dockY + 1}M`)
  vt.sendInput(`\x1b[<0;30;${dockY + 1}m`)
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), `a fresh click in the new session must open the panel:\n${vt.getViewport().join('\n')}`)
  app.setFullscreen(false)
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

test('the footer badge combines tasks and live agents, hint only at the eligible Editor visual boundary', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  // B4-B: the hint follows the admission facts — badge + projection together.
  app.setQuickTaskItems([{ value: 'agent:child-abc', label: 'research', status: 'running', source: 'subagent' }])
  app.setAgents([{ id: 'child-abc', label: 'research', activity: 'running' }])
  await vt.waitForRender()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('[1 agent · ↓ view]'), `agent-only badge missing:\n${view}`)
  app.setQuickTaskItems([
    { value: 'agent:child-abc', label: 'research', status: 'running', source: 'subagent' },
    { value: 'job:bash-1', label: 'pnpm build', status: 'running', source: 'job' },
  ])
  app.setTasks([{ id: 'bash-1', label: 'pnpm build', status: 'running', kind: 'bash' }])
  await vt.waitForRender()
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('[1 task running · 1 agent · ↓ view]'), `combined badge missing:\n${view}`)
  app.setDraft('typed text\nsecond')
  await vt.waitForRender()
  // Park the cursor on a NON-last visual line: the ↓ admission drops (the
  // footer hint is a compose-time projection — settle with a real commit).
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  app.setStatus({ model: 'probe' })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('[1 task running · 1 agent]'), `badge must stay with a draft:\n${view}`)
  assert.ok(!view.includes('↓ view'), `the ↓ hint must not show while the ↓ is the editor's:\n${view}`)
  app.setTasks([])
  app.setAgents([])
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('agent ·'), `badge survived clearing:\n${view}`)
})

test('a tiny terminal clamps the todo click geometry to the visible screen', async () => {
  // Bottom-up geometry on a 6-row terminal: footer + editor seat take the
  // bottom rows, so the todo panel's top overflows the screen and clamps
  // to row 0 — the derived region is [0, todoBottom), never negative or
  // inverted, and clicks outside it are ignored.
  const vt = new VirtualTerminal(80, 6)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  const todos = Array.from({ length: 3 }, (_, i) => ({
    content: `todo item ${i}`,
    status: i === 0 ? ('in_progress' as const) : ('pending' as const),
  }))
  app.setTodoSummary(todos)
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelExpanded(), 'starts compact')
  // Row 0 (SGR y=1) sits inside the clamped region [0, todoBottom): with
  // the footer (2) + editor seat (3) on the 6-row terminal, todoBottom
  // clamps to 1. With 3 todos (≤5) the panel is a two-state summary ↔
  // list — the click CLOSES it directly (no redundant full state).
  vt.sendInput('\x1b[<0;40;1M')
  vt.sendInput('\x1b[<0;40;1m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'a click inside the clamped region closes the ≤5 panel (list → summary)')
  // Reopen, then row 5 (SGR y=6) sits in the editor/footer rows below the
  // region: ignored.
  app.toggleTodoPanel()
  await vt.waitForRender()
  vt.sendInput('\x1b[<0;40;6M')
  vt.sendInput('\x1b[<0;40;6m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'a click outside the clamped region must be ignored')
  app.setFullscreen(false)
  app.stop()
})

test('todo state machine: ≤5 items is a two-state summary ↔ list (no redundant full state)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 5 }, (_, i) => ({
    content: `todo item ${i}`,
    status: i === 0 ? ('in_progress' as const) : ('pending' as const),
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  // The dock summary row sits at 0-based row 18 (editor seat 3 + footer 2
  // at the bottom on the 80x24 test terminal: the canonical display-preset status
  // row and stats row occupy the two footer lines; the closed
  // panel renders zero rows, so the todo region clamps to [18, 19) —
  // exactly the dock row). Click it: summary → list.
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'dock click opens the panel')
  assert.ok(!app.isTodoPanelExpanded(), 'opens compact (visually identical to full at ≤5)')
  // With the panel open (border + title + 5 rows = rows 13..18) the same
  // cell is a panel row: a DELIBERATE second click (paced beyond the
  // coalescing window) must close the panel DIRECTLY — the second click
  // returns to the summary, no third click needed, and no intermediate
  // todoExpanded state exists.
  await sleepBeyondTodoCoalesce()
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'second click closes the panel (list → summary)')
  assert.ok(!app.isTodoPanelExpanded(), 'no ghost expanded state at ≤5')
  app.setFullscreen(false)
  app.stop()
})

test('todo rapid double-click at the SAME coordinate is ONE gesture (no flash open/close)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 5 }, (_, i) => ({
    content: `todo item ${i}`,
    status: i === 0 ? ('in_progress' as const) : ('pending' as const),
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  // The dock summary row sits at 0-based row 18 (editor seat 3 + footer 2
  // at the bottom on the 80x24 test terminal: the canonical display-preset status
  // row and stats row occupy the two footer lines). Two
  // press/release groups at the SAME coordinate, the first render landing
  // between them, both inside the double-click window (no pacing): the
  // first click opens the panel, the layout mutates (the dock vanishes,
  // the panel takes its rows), and the second click would land on a panel
  // row — WITHOUT the todo coalescing it would immediately close the panel
  // (the todo "flashes and vanishes"). The coalesced pair must leave the
  // todo in the state the FIRST click produced.
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'fixture: the first click opens the panel')
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'the rapid second click must be coalesced — the panel stays open')
  assert.ok(!app.isTodoPanelExpanded(), 'and stays in the first click\'s state (compact)')
  // A click on the TRANSCRIPT (a different target) resets the coalescing:
  // the next todo click is a fresh gesture and closes the panel.
  vt.sendInput('\x1b[<0;40;5M')
  vt.sendInput('\x1b[<0;40;5m')
  await vt.waitForRender()
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'after a different-target click the next todo click works')
  app.setFullscreen(false)
  app.stop()
})

test('todo state machine: 1 item also closes on the second click (boundary)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTodoSummary([{ content: 'only todo', status: 'in_progress' }])
  app.setFullscreen(true)
  await vt.waitForRender()
  // The dock summary row: 0-based 18 (editor seat 3 + footer 2 on the
  // 80x24 terminal with the canonical display-preset status row).
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'dock click opens the panel')
  // Deliberate second gesture (paced beyond the coalescing window).
  await sleepBeyondTodoCoalesce()
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'second click closes the 1-item panel')
  assert.ok(!app.isTodoPanelExpanded(), 'no expanded state with 1 item')
  app.setFullscreen(false)
  app.stop()
})

test('todo state machine: 0 items never shows an empty full state', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTodoSummary([])
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(app.isTodoPanelVisible(), 'the empty panel can open (border + title only)')
  assert.ok(!app.isTodoPanelExpanded(), 'no full state with 0 items')
  // A panel-row click with 0 items closes the panel (no overflow → no
  // expansion step).
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'a click on the empty panel closes it')
  app.setFullscreen(false)
  app.stop()
})

test('todo state machine: >5 items keeps summary → compact → full → summary', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const todos = Array.from({ length: 6 }, (_, i) => ({
    content: `todo item ${i}`,
    status: i === 0 ? ('in_progress' as const) : ('pending' as const),
  }))
  app.setTodoSummary(todos)
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('todo item 0'), `compact panel shows the first rows:\n${view}`)
  assert.ok(!view.includes('todo item 5'), `compact panel hides the 6th row:\n${view}`)
  assert.ok(!app.isTodoPanelExpanded(), 'starts compact')
  // Compact panel (border + title + 5 rows = 7) occupies rows 15..21 —
  // click row 18: compact → full.
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelExpanded(), 'click must expand (compact → full)')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('todo item 5'), `expanded panel shows the full list:\n${view}`)
  // Full panel (8 rows) occupies rows 14..21 — click a DIFFERENT row
  // (17): full → summary. Paced beyond the todo click-coalescing window:
  // a DELIBERATE third gesture, not a rapid double-click.
  await sleepBeyondTodoCoalesce()
  vt.sendInput('\x1b[<0;30;18M')
  vt.sendInput('\x1b[<0;30;18m')
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelVisible(), 'third click closes the panel (full → summary)')
  assert.ok(!app.isTodoPanelExpanded(), 'closing resets the expansion')
  app.setFullscreen(false)
  app.stop()
})

test('todo state machine: a >5 → ≤5 shrink clears the ghost expanded state', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const six = Array.from({ length: 6 }, (_, i) => ({
    content: `todo item ${i}`,
    status: i === 0 ? ('in_progress' as const) : ('pending' as const),
  }))
  app.setTodoSummary(six)
  app.toggleTodoPanel()
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand to full.
  vt.sendInput('\x1b[<0;20;19M')
  vt.sendInput('\x1b[<0;20;19m')
  await vt.waitForRender()
  assert.ok(app.isTodoPanelExpanded(), 'fixture: the 6-item panel is full')
  // The host updates the list to 5: the ghost expansion must clear.
  app.setTodoSummary(six.slice(0, 5))
  await vt.waitForRender()
  assert.ok(!app.isTodoPanelExpanded(), 'a shrink to the compact cap clears todoExpanded')
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('todo item 0'), 'the panel still renders the list')
  assert.ok(!view.includes('todo item 5'), 'the 6th item is gone')
  app.setFullscreen(false)
  app.stop()
})

test('todo state machine: toggleTodoExpanded is fail-closed without overflow', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTodoSummary([{ content: 'one', status: 'in_progress' }])
  app.toggleTodoPanel()
  await vt.waitForRender()
  assert.equal(app.toggleTodoExpanded(), false, 'no overflow → the toggle refuses to expand')
  assert.ok(!app.isTodoPanelExpanded(), 'no meaningless expanded state')
  app.stop()
})

test('live subagents render as a footer badge only (no dock detail lines)', async () => {
  const { vt, app } = startApp()
  app.setAgents([
    { id: 'child-abc', label: 'research', activity: 'running' },
    { id: 'child-def', label: 'audit repo', activity: 'running' },
  ])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('🤖'), `subagent detail must not render in the dock:\n${view}`)
  assert.ok(view.includes('[2 agents'), `footer subagent badge missing:\n${view}`)
})

test('the output viewer refreshes on a timer, stops on s, and closes on esc', async () => {
  const { vt, app } = startApp()
  const stopped: string[] = []
  let closed = 0
  let tick = 0
  const close = app.openOutputViewer({
    title: 'bash 1 · pnpm build — running',
    initial: 'first line',
    refresh: () => `first line\ntick ${++tick}`,
    onStop: () => { stopped.push('stop') },
    onClose: () => { closed += 1 },
    intervalMs: 10,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('bash 1 · pnpm build'), `viewer title missing:\n${view}`)
  assert.ok(view.includes('first line'), `viewer body missing:\n${view}`)
  // The refresh timer swaps the body in place.
  await new Promise(resolve => setTimeout(resolve, 40))
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(/tick \d+/.test(view), `refreshed body missing:\n${view}`)
  // `s` fires the stop hook; Esc closes (idempotent).
  vt.sendInput('s')
  assert.deepEqual(stopped, ['stop'])
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(closed, 1, `esc must close the viewer once`)
  close()
  assert.equal(closed, 1, `the closer must be idempotent`)
  app.stop()
})

test('the output viewer shows a bottom action hint and stops through the tasks.stop semantic', async () => {
  const { vt, app } = startApp()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  const stopped: string[] = []
  app.openOutputViewer({
    title: 'job detail',
    initial: 'job-running',
    refresh: () => 'job-running',
    onStop: () => { stopped.push('stop') },
    canStop: () => true,
    closeHint: 'back',
    intervalMs: 10,
  })
  await vt.waitForRender()
  assert.ok(view().includes('job detail'), `viewer title missing:\n${view()}`)
  assert.ok(view().includes('job-running'), `viewer body missing:\n${view()}`)
  // The action hint is SEPARATE chrome: it never rides in the body string.
  assert.ok(view().includes('S stop · Esc back'), `action hint missing:\n${view()}`)
  assert.ok(!view().includes('job-runningS stop'), `the hint must not be appended to the body:\n${view()}`)
  // The semantic stop key fires onStop (the same definition the hint shows).
  vt.sendInput('s')
  assert.deepEqual(stopped, ['stop'])
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!view().includes('job detail'), `Esc must close the viewer:\n${view()}`)
  app.stop()
})

test('a settled job drops the Stop hint and makes the stop key a no-op', async () => {
  const { vt, app } = startApp()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  const stopped: string[] = []
  let canStop = true
  app.openOutputViewer({
    title: 'job detail',
    initial: 'job-running',
    refresh: () => 'job-running',
    onStop: () => { stopped.push('stop') },
    canStop: () => canStop,
    closeHint: 'back',
    intervalMs: 10,
  })
  await vt.waitForRender()
  assert.ok(view().includes('S stop · Esc back'), `the running hint must offer Stop:\n${view()}`)

  canStop = false
  await new Promise(resolve => setTimeout(resolve, 40))
  await vt.waitForRender()
  assert.ok(view().includes('Esc back'), `Esc back must survive the settle:\n${view()}`)
  assert.ok(!view().includes('stop'), `the Stop hint must disappear once settled:\n${view()}`)
  vt.sendInput('s')
  assert.deepEqual(stopped, [], 'the stop key must be a no-op once settled')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!view().includes('job detail'), `Esc must still close the viewer:\n${view()}`)
  app.stop()
})

test('a long body keeps the Esc back hint on genuinely short terminals (rows 8..2)', async () => {
  const longBody = Array.from({ length: 200 }, (_, index) => `body line ${index}`).join('\n')
  for (const rows of [8, 6, 5, 4, 3, 2]) {
    const { vt, app } = startApp()
    vt.resize(80, rows)
    await vt.waitForRender()
    const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
    app.openOutputViewer({
      title: 'job detail',
      initial: longBody,
      refresh: () => longBody,
      onStop: () => {},
      canStop: () => true,
      closeHint: 'back',
    })
    await vt.waitForRender()
    // The granted box is (rows - 2 frame borders) CONTENT rows; the hint must
    // always survive even when that leaves no room for the body. At rows=2
    // the fork keeps the top border + the hint.
    assert.ok(view().includes('Esc back'), `rows=${rows}: the Esc back hint must survive:\n${view()}`)
    assert.ok(!view().includes('body line 199'), `rows=${rows}: the body must be budgeted:\n${view()}`)
    if (rows >= 5) assert.ok(view().includes('body line 0'), `rows=${rows}: the body should still start:\n${view()}`)
    app.dispose()
  }
})

test('a one-row terminal is below the bordered viewer floor (documented physical limit)', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 1)
  await vt.waitForRender()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  assert.equal(app.overlayGraphState().handles, 0)
  app.openOutputViewer({
    title: 'job detail',
    initial: 'body',
    refresh: () => 'body',
    onStop: () => {},
    canStop: () => true,
    closeHint: 'back',
  })
  await vt.waitForRender()
  // The viewer mounts and never throws, but the fork keeps only the FIRST
  // `maxHeight` (=1) line of the bordered box: the top border. No bordered
  // overlay can render content at one row — this is the documented floor, so
  // the hint contract starts at two rows.
  assert.equal(app.overlayGraphState().handles, 1, 'the viewer still mounts at one row')
  assert.ok(view().includes('╭'), `the documented floor is the frame border:\n${view()}`)
  app.dispose()
})

test('a standalone output viewer (no onStop) shows Esc close and never offers Stop', async () => {
  const { vt, app } = startApp()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  app.openOutputViewer({
    title: 'Sign in',
    initial: 'device code ABCD',
    refresh: () => 'device code ABCD',
  })
  await vt.waitForRender()
  assert.ok(view().includes('Esc close'), `a standalone notice must say Esc close:\n${view()}`)
  assert.ok(!view().includes('stop'), `a standalone notice must never offer Stop:\n${view()}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!view().includes('Sign in'), `Esc must close the notice:\n${view()}`)
  app.stop()
})

test('a Job View opened from Quick returns to the exact parent browser state on Esc', async () => {
  const { vt, app } = startApp()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  app.setEditorText('draft')
  const handle = app.openTaskBrowser(
    [
      { value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' },
      { value: 'job:2', label: 'bash · lint', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' },
    ],
    (value) => {
      app.openOutputViewer({
        title: 'job detail',
        initial: `selected ${value}`,
        refresh: () => `selected ${value}`,
        onStop: () => {},
        canStop: () => true,
        closeHint: 'back',
      })
      return 'keep-open'
    },
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, maxVisible: 8 },
  )
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // move to the second row
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.ok(view().includes('job detail') && view().includes('selected job:2'),
    `the Job View must open for the selected row:\n${view()}`)
  assert.ok(!view().includes('Open Task Center'), `Quick must be hidden beneath it:\n${view()}`)
  assert.equal(app.overlayGraphState().handles, 2, 'Quick stays mounted beneath the Job View')
  assert.equal(app.focusSeatForTest(), 'overlay')
  assert.notEqual(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'the Job View holds physical focus')
  vt.sendInput('X') // must be consumed by the Job View, never leak into the draft
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'draft', 'printables must not reach the editor')

  // A live refresh lands on the HIDDEN parent (the runtime's commit path):
  // the same mounted instance must show the update after it is restored —
  // this proves the parent is preserved by the overlay stack, not rebuilt
  // from a saved snapshot.
  handle.setItems([
    { value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' },
    { value: 'job:2', label: 'bash · lint (updated)', status: 'completed', active: true, source: 'job', type: 'bash', canStop: false, startedAt: Date.now(), group: 'jobs' },
  ])

  vt.sendInput('\x1b') // close only the Job View
  await vt.waitForRender()
  assert.ok(!view().includes('job detail'), `Esc must close the Job View:\n${view()}`)
  assert.ok(view().includes('Tasks [TRACKED]'), `the parent browser must be restored:\n${view()}`)
  assert.ok(view().includes('bash · lint (updated)'), `the hidden parent must have absorbed the live refresh:\n${view()}`)
  assert.equal(app.overlayGraphState().handles, 1, 'only the browser remains tracked')
  assert.equal(handle.getViewState!().selectedId, 'job:2', 'the parent selection must be preserved')
  assert.equal(app.focusSeatForTest(), 'overlay')
  assert.notEqual(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'the restored browser holds physical focus')

  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!view().includes('Tasks [TRACKED]'), `the second Esc must close the browser:\n${view()}`)
  assert.equal(app.focusSeatForTest(), 'editor')
  assert.equal(app.focusedComponentForTest(), app.seatEditorForTest().component)
  vt.sendInput('Z')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'draftZ')
  app.stop()
})

test('a Job View opened from Full returns to the exact Full state (type filter, tree disclosure, search, selection)', async () => {
  const { vt, app } = startApp()
  const view = (): string => vt.getViewport().map(stripTerminalSequences).join('\n')
  const handle = app.openTaskBrowser(
    [
      { value: 'agent:parent', label: 'subagent · parent', status: 'completed', active: false, source: 'subagent', type: 'subagent', hasChildren: true, group: 'subagents' },
      { value: 'agent:child', label: 'subagent · child', status: 'completed', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:parent', group: 'subagents' },
      { value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' },
    ],
    (value) => {
      app.openOutputViewer({
        title: 'job detail',
        initial: `selected ${value}`,
        refresh: () => `selected ${value}`,
        onStop: () => {},
        canStop: () => true,
        closeHint: 'back',
      })
      return 'keep-open'
    },
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, maxVisible: 18 },
  )
  await vt.waitForRender()
  // Establish a non-default TYPE FILTER through the explicit f list
  // (`All` → the first row type; Tab no longer cycles types, FR2).
  vt.sendInput('f')
  vt.sendInput('\x1b[B')
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(handle.getViewState!().typeFilter, 'subagent', 'the f list must set the type filter')
  // Establish non-default TREE DISCLOSURE on the selected parent row.
  vt.sendInput('\x1b[D') // left arrow: collapse
  await vt.waitForRender()
  assert.ok(handle.getViewState!().collapsedIds.has('agent:parent'), 'left arrow must collapse the parent')
  // Establish SEARCH state.
  vt.sendInput('/')
  for (const key of 'parent') vt.sendInput(key)
  await vt.waitForRender()
  const before = handle.getViewState!()
  assert.equal(before.searchMode, true)
  assert.equal(before.searchQuery, 'parent')
  assert.equal(before.typeFilter, 'subagent')
  assert.ok(before.collapsedIds.has('agent:parent'))

  vt.sendInput('\r') // Enter selects the matching parent row
  await vt.waitForRender()
  assert.ok(view().includes('job detail') && view().includes('selected agent:parent'),
    `the Job View must open for the filtered row:\n${view()}`)
  assert.ok(!view().includes('Open Task Center'), `the parent browser must be hidden beneath it:\n${view()}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  const after = handle.getViewState!()
  assert.equal(after.searchMode, true, 'Full search mode must survive the Job View')
  assert.equal(after.searchQuery, 'parent', 'the Full search query must survive the Job View')
  assert.equal(after.typeFilter, 'subagent', 'the Full type filter must survive the Job View')
  assert.ok(after.collapsedIds.has('agent:parent'), 'the Full tree disclosure must survive the Job View')
  assert.equal(after.selectedId, 'agent:parent', 'the Full selection must survive the Job View')
  app.stop()
})

test('the queue manager opens from the Alt+I action, paints its rows and closes on Esc', async () => {
  const vt = new VirtualTerminal(100, 30)
  let controller: import('../../src/app/queue/manager.ts').QueueManagerController | undefined
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onOpenQueue: initialItemId => {
      controller?.open(initialItemId === undefined ? {} : { initialItemId })
    },
  })
  const items = [
    { id: 'occ-1', placement: 'queued' as const, content: [{ type: 'text', text: 'check the API compatibility' }] },
    { id: 'occ-2', placement: 'queued' as const, content: [{ type: 'text', text: 'run the whole suite' }] },
  ]
  const { QueueManagerController } = await import('../../src/app/queue/manager.ts')
  const { queueTextOf } = await import('../../src/app/surface/pending-presentation.ts')
  controller = new QueueManagerController({
    reader: { snapshot: () => ({ running: true, items }) },
    writer: {
      prompt: async () => ({ kind: 'committed', value: undefined }),
      updateQueue: async () => ({ kind: 'committed', value: undefined }),
      cancel: async () => ({ kind: 'committed', value: undefined }),
      rename: async () => ({ kind: 'committed', value: { title: 't' } }),
      refreshTitle: async () => ({ kind: 'unsupported', reason: 'none' }),
    },
    captureSessionId: () => 'session-a',
    captureSubject: () => ({}),
    isSubjectCurrent: () => true,
    captureScope: () => ({ sessionId: 'session-a' } as never),
    isScopeCurrent: () => true,
    isViewing: () => false,
    withWriter: async (_scope, task) => task(),
    beginClientWrite: () => () => {},
    runOwned: () => {},
    refreshPendingInput: () => {},
    notify: () => {},
    textOf: content => queueTextOf(content as never),
  })
  app.attachQueueManager(controller)
  app.start()
  startedApps.add(app)
  vt.sendInput('\x1bi') // alt+i: the effective app.queue.open default
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Queue'), `the wide overlay header is painted:\n${view}`)
  assert.ok(view.includes('2 queued'), `the queued count is painted:\n${view}`)
  assert.ok(view.includes('check the API compatibility'), `the authoritative rows are painted:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('2 queued'), 'Esc closes Browse')
  app.stop()
})

test('a real fullscreen SGR press → release → click opens the Dock row manager', async () => {
  const vt = new VirtualTerminal(100, 30)
  const opened: Array<string | undefined> = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onOpenQueue: initialItemId => { opened.push(initialItemId) },
  })
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  app.setQueueItems([{ id: 'occ-1', text: 'check the API compatibility', mode: 'followup' }], true)
  await vt.waitForRender()
  const row = vt.getViewport().findIndex(line => line.includes('check the API compatibility'))
  assert.ok(row >= 0, `the Dock row must be painted:\n${vt.getViewport().join('\n')}`)
  // The REAL SGR sequence the terminal sends: press, release, synthesized click.
  vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  await vt.waitForRender()
  assert.deepEqual(opened, ['occ-1'], 'the synthesized click carries the pressed Host occurrence id')
  app.stop()
})

test('alt+up with no overlay reaches the dequeue host', async () => {
  const vt = new VirtualTerminal(80, 24)
  let dequeued = 0
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onDequeue: () => { dequeued += 1 } })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x1b[1;3A') // alt+up
  await vt.waitForRender()
  assert.equal(dequeued, 1, `alt+up must reach the host`)
  app.stop()
})

test('setDraft and getDraft round-trip the editor text', async () => {
  const { vt, app } = startApp()
  app.setDraft('pulled back queue text')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'pulled back queue text')
})

test('resetInputHistory replaces the recall history wholesale (session switch)', async () => {
  const { vt, app } = startApp()
  const editorLine = (): string => {
    const lines = vt.getViewport()
    const index = lines.findIndex(line => line.includes('cmd') || line.includes('recall'))
    return index === -1 ? '' : lines[index]!.trim()
  }
  app.seedInputHistory(['old cmd', 'older cmd'])
  app.resetInputHistory(['new cmd'])
  await vt.waitForRender()
  assert.deepEqual(app.getInputHistory(), ['new cmd'], 'the persistence mirror must be replaced')
  // ↑ in the EMPTY editor recalls the NEW workspace's entry, never the old one.
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(editorLine(), '❯ new cmd', 'the OLD workspace entry must not be recalled')
  // An empty reset clears the mirror, and a later seed recalls ONLY the new
  // entries (nothing of the old workspace survives).
  app.resetInputHistory([])
  assert.deepEqual(app.getInputHistory(), [], 'cleared mirror must be empty')
  app.resetInputHistory(['fresh cmd'])
  await vt.waitForRender()
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(editorLine(), '❯ fresh cmd', 'only the newest workspace entries must be recallable')
  app.stop()
})

/** Type into the editor and press Enter through the REAL submit entry. */
async function submitThroughEditor(app: TuiApp, vt: VirtualTerminal, text: string): Promise<void> {
  app.setDraft('')
  vt.sendInput(text)
  vt.sendInput('\r')
  await vt.waitForRender()
}

test('the cold cross-cwd session seed drives real PiTui ↑/↓ recall', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('pi-tui-app-cross-cwd-')
  // The same Session in two cwd files; the OTHER cwd row is newer.
  const other = historyFilePath(home, '/other-workspace')
  await mkdir(join(home, 'user-history'), { recursive: true })
  await writeFile(other, JSON.stringify({ v: 2, content: 'cross cwd newest', cwd: '/other-workspace', ts: 2_000, sessionId: 'ses_a', writeId: 'w1' }) + '\n', 'utf8')
  const current = historyFilePath(home, '/current-workspace')
  await writeFile(current, JSON.stringify({ v: 2, content: 'current cwd older', cwd: '/current-workspace', ts: 1_000, sessionId: 'ses_a' }) + '\n', 'utf8')
  const seed = await new FileHistorySearchSource({ dshHome: home }).readSessionRecall('ses_a')
  assert.deepEqual(seed.entries, ['cross cwd newest', 'current cwd older'])
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(seed.entries, 'ses_a', seed.writeIds)
  await vt.waitForRender()
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'cross cwd newest', 'the first ↑ recalls the cross-cwd newest row')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'current cwd older', 'the second ↑ walks to the older row')
  vt.sendInput('\x1b[B')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'leaving the browse restores the empty draft')
  assert.deepEqual(submitted, [], 'browsing and restoring never submit')
  app.stop()
})

test('an async recall reseed restores the PiTui draft abandoned to ↑ browse', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['old row'])
  app.setDraft('my draft')
  await vt.waitForRender()
  vt.sendInput('\x1b[H') // Home: the first ↑ from column 0 enters the browse
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'old row', 'the browse really replaced the draft with the recalled row')
  // The cold cross-cwd seed lands while the browse is open: the user's own
  // draft/caret must come back, not silently disappear with the bookmark.
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'my draft', 'the async reseed restores the abandoned draft')
  assert.deepEqual(app.getInputHistory(), ['new row'], 'and commits the new projection')
  app.stop()
})

test('a PiTui edit that happens to equal another history row is never overwritten by a reseed', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['abc', 'abcd'])
  app.setDraft('mine')
  await vt.waitForRender()
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abc', 'the browse replaced the draft with the newest row')
  vt.sendInput('\x1b[F') // End: edit the recalled row itself
  await vt.waitForRender()
  vt.sendInput('d')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abcd', 'the user now owns a real draft that happens to equal an older history row')
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abcd', 'the cold seed keeps the REAL edited draft, never restores the stale bookmark')
  app.stop()
})

test('a PiTui prompt draft survives a browse across a shell row and an async reseed', async () => {
  const { vt, app } = startApp()
  const editor = (app as unknown as { editor: { getInputMode(): string } }).editor
  app.resetInputHistory(['!echo shell', 'plain row'])
  app.setDraft('my prompt')
  await vt.waitForRender()
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '!echo shell', 'the shell row is recalled')
  assert.equal(editor.getInputMode(), 'shell-context', 'the recalled row switched the real input mode')
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'my prompt', 'the original prompt draft is restored')
  assert.equal(editor.getInputMode(), 'prompt', 'the original prompt mode is restored, not the shell row mode')
  app.stop()
})

test('a PiTui edit after a recall in the same turn never leaves a restore bookmark', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['abc'])
  app.setDraft('mine')
  await vt.waitForRender()
  const editor = (app as unknown as {
    editor: {
      setCursor(cursor: { line: number; col: number }): void
      handleInput(data: string): unknown
    }
  }).editor
  editor.setCursor({ line: 0, col: 0 })
  // The REAL StdinBuffer splits ONE raw stdin chunk into two synchronous
  // editor input events: ↑ recalls `abc`, then `d` edits, same JS turn.
  const { StdinBuffer } = await import('@xmoon76/pi-tui')
  const buffer = new StdinBuffer({ timeout: 5, escapeTimeout: 5 })
  buffer.on('data', sequence => editor.handleInput(sequence))
  buffer.process('\x1b[Ad')
  buffer.removeAllListeners()
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'dabc', 'the same-turn edit is the real draft')
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'dabc', 'the cold seed never restores a stale browse bookmark over it')
  app.stop()
})

test('a pointer exit from PiTui history browse retires the bookmark', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  app.resetInputHistory(['row one'])
  app.setDraft('my draft')
  await vt.waitForRender()
  const editor = (app as unknown as { editor: { getCursor(): { line: number; col: number } } }).editor
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'row one', 'the browse row is active')
  const beforeClick = editor.getCursor()
  const viewport = vt.getViewport()
  const row = viewport.findIndex(line => line.includes('row one'))
  assert.ok(row >= 0, `the recalled row must be painted before the pointer probe:\n${viewport.join('\n')}`)
  const column = viewport[row]!.indexOf('row one') + 3
  const sendMouse = (kind: 'press' | 'release'): void => {
    vt.sendInput(`\x1b[<0;${column + 1};${row + 1}${kind === 'press' ? 'M' : 'm'}`)
  }
  sendMouse('press')
  await vt.waitForRender()
  sendMouse('release')
  await vt.waitForRender()
  const afterClick = editor.getCursor()
  assert.notDeepEqual(afterClick, beforeClick, 'the pointer really moved the caret and left browse')
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'row one', 'the clicked recalled row is not replaced by the pre-browse draft')
  assert.deepEqual(editor.getCursor(), afterClick, 'the clicked caret survives the reseed')
  app.stop()
})

test('a large-paste registry entry survives a PiTui browse reseed', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['old row'])
  const body = Array.from({ length: 40 }, (_, index) => `pasted line ${index}`).join('\n')
  vt.sendInput(`before ${'\x1b[200~'}${body}${'\x1b[201~'} after`)
  await vt.waitForRender()
  const editor = (app as unknown as { editor: { getCursor(): { line: number; col: number } } }).editor
  const document = app.seatTextForTest()
  const expanded = app.getDraft()
  assert.match(document, /\[paste #1 \+40 lines\]/, 'the raw document carries the registry marker')
  assert.ok(expanded.includes('pasted line 39'), 'the production wire draft expands the payload')
  assert.ok(!expanded.includes('[paste #'), 'the wire draft never carries registry-bound marker text')
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  const cursorAtBrowse = editor.getCursor()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  const holder = (app as unknown as { editorSeatHolder: { notifyChanged(): void } }).editorSeatHolder
  const originalNotify = holder.notifyChanged.bind(holder)
  let notifications = 0
  holder.notifyChanged = () => { notifications += 1; originalNotify() }
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.ok(notifications > 0, 'the restored draft is published through the host onChange/seat notification channel')
  assert.equal(app.seatTextForTest(), document, 'the marker document survives the browse reseed byte for byte')
  assert.equal(app.getDraft(), expanded, 'the paste registry still resolves to the full payload')
  assert.deepEqual(editor.getCursor(), cursorAtBrowse, 'the browse-entry caret survives the reseed')
  app.stop()
})

test('a no-op history-next gesture never creates a PiTui browse bookmark', async () => {
  const keybindings = getKeybindings()
  const previousBindings = keybindings.getUserBindings()
  keybindings.setUserBindings({ ...previousBindings, 'tui.editor.historyNext': 'ctrl+n' })
  const { vt, app } = startApp()
  try {
    app.resetInputHistory(['old row'])
    app.setDraft('my draft')
    await vt.waitForRender()
    const editor = (app as unknown as { editor: { getCursor(): { line: number; col: number } } }).editor
    vt.sendInput('\x1b[H') // caret at the start
    await vt.waitForRender()
    vt.sendInput('\x0e') // configured history-next at the bottom: a real no-op
    await vt.waitForRender()
    vt.sendInput('\x1b[C') // move the caret without editing the text
    await vt.waitForRender()
    const beforeReseed = { text: app.getDraft(), cursor: editor.getCursor() }
    assert.notDeepEqual(beforeReseed.cursor, { line: 0, col: 0 }, 'the caret really moved after the no-op browse gesture')
    app.resetInputHistory(['new row'])
    await vt.waitForRender()
    assert.equal(app.getDraft(), beforeReseed.text, 'the no-op gesture never replaces the current draft')
    assert.deepEqual(editor.getCursor(), beforeReseed.cursor, 'the no-op gesture never restores a stale caret')
  } finally {
    app.stop()
    keybindings.setUserBindings(previousBindings)
  }
})

test('the recall scope reconciles written, skipped and pending occurrences in the append order', async () => {
  const { vt, app, submitted, settleAt } = startApp()
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  // A hydration commit for a real Session closes the sessionless pool.
  app.resetInputHistory(['a old row'], 'session-a')
  // A replacement owner publishes: the scope takes the new owner.
  app.beginInputHistoryScope('session-b')
  await submit('a')
  await submit('b')
  await submit('c')
  assert.deepEqual(submitted, ['a', 'b', 'c'])
  // The outgoing Session's rows are gone as soon as the new owner was published:
  // its hydration has not committed yet, and ↑ must never recall Session A here.
  assert.deepEqual(app.getInputHistory(), ['c', 'b', 'a'])
  // The write owner reports `a` SKIPPED (the CWD-level policy) and `b` WRITTEN,
  // in append order; `c` is still unsettled. The reseed keeps the append order
  // for the rows (`b`) and places the skipped `a` where its settlement sits,
  // with the unsettled `c` at its own rank in the scope's submission order.
  settleAt(0, 'session-b', 'skipped')
  settleAt(1, 'session-b', 'written')
  app.resetInputHistory(['b'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['c', 'b', 'a'],
    'skipped/written/unsettled occurrences interleave in submission order, never reordered')
  assert.equal(app.getInputHistory().filter(entry => entry === 'b').length, 1, 'exactly one b occurrence')
  // The window is closed: ordinary submissions and ↑ use the plain path again.
  await submit('settled entry')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'settled entry', '↑ recalls the settled submission')
  // A NEWER owner publishes before this scope's hydration ever committed: the
  // replaced scope's occurrences never cross into it.
  app.beginInputHistoryScope('session-c')
  await submit('c transient')
  app.beginInputHistoryScope('session-d')
  app.resetInputHistory(['new owner row'], 'session-d')
  assert.deepEqual(app.getInputHistory(), ['new owner row'],
    'the replaced scope inherits nothing into the new owner')
  app.stop()
})

test('a skipped occurrence is placed by its settlement, not ahead of every row', async () => {
  // F2-R4 case 1: the only scope occurrence was SKIPPED and a later Ctrl+S steer
  // wrote a row. Its settlement precedes the steer's append, so the steer's row
  // is NEWER and must come first (the old text walk inlined the skipped text at
  // the front and produced ['a','z']).
  const { vt, app, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'a')
  settleAt(0, 'session-b', 'skipped')
  // The steer has no occurrence token: its row is the other writer's.
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'z' })
  app.resetInputHistory(['z'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['z', 'a'],
    'the skipped occurrence sits after the row appended later, at its settlement rank')
  app.stop()
})

test('repeated identical submissions settle by occurrence token, and keep their ranks', async () => {
  // F2-R4 case 2: a(skipped) → b(written) → a(written) → Ctrl+S z(written).
  // The token attributes each settlement to ITS occurrence, so the first `a`
  // stays skipped while the third one owns the appended row.
  const { vt, app, submitted, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('a')
  await submit('b')
  await submit('a')
  assert.deepEqual(submitted, ['a', 'b', 'a'])
  settleAt(0, 'session-b', 'skipped')      // the FIRST a is the one the policy skipped
  settleAt(1, 'session-b', 'written')      // b
  settleAt(2, 'session-b', 'written')      // the LATER a owns the appended row
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'z' })
  app.resetInputHistory(['z', 'a', 'b'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['z', 'a', 'b', 'a'],
    'every occurrence survives with its own rank: both a occurrences, b and the steer row')
  app.stop()
})

test('a scope submission identical to the outgoing Session\'s newest row still survives the reseed', async () => {
  // The mirror keeps the outgoing Session's rows until the new owner's reseed,
  // so its head must not decide the OPEN scope's consecutive duplicate: B's
  // first input may legitimately repeat A's last one.
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(['same'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'same')
  assert.deepEqual(submitted, ['same'])
  assert.deepEqual(app.getInputHistory(), ['same'], 'the text is already the mirror head')
  app.resetInputHistory([], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['same'],
    'the fresh Session\'s empty snapshot must not drop the accepted input')
  app.stop()
})

test('a same-Session earlier-window repeat block never consumes the open scope\'s own occurrences', async () => {
  // /resume back into a Session whose disk rows already end with the same block
  // the user submits again: the snapshot rows are EARLIER occurrences, and
  // nothing is settled in this window.
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(['old'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('a')
  await submit('b')
  await submit('c')
  assert.deepEqual(submitted, ['a', 'b', 'c'])
  app.resetInputHistory(['b', 'a'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['c', 'b', 'a', 'b', 'a'],
    'every occurrence survives: the three accepted submissions in front of the earlier-window rows')
  app.stop()
})

test('the sessionless pool covers a mounted surface whose owner hydration is still awaited', async () => {
  // No publication call at all: the pool scope is open from construction. A
  // mounted surface can accept input while the owner's hydration is still
  // awaited (the Remote startup resume's `remote.read`), and the reseed that
  // finally commits must adopt those entries instead of dropping them.
  const { vt, app, submitted } = startApp()
  await submitThroughEditor(app, vt, 'pool entry')
  assert.deepEqual(submitted, ['pool entry'])
  app.resetInputHistory(['resumed row'], 'resumed-session')
  assert.deepEqual(app.getInputHistory(), ['pool entry', 'resumed row'],
    'the resumed owner\'s reseed adopts the pool entry')
  app.stop()
})

test('a written occurrence whose row is beyond the recall window is not re-inlined', async () => {
  // The row cap: a settled write older than the snapshot's window has no row in
  // the projection at all, exactly like the baseline snapshot — the occurrence
  // is not re-added as a synthetic extra entry.
  const { vt, app, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'beyond the cap')
  settleAt(0, 'session-b', 'written')
  app.resetInputHistory(['someone else row', 'older'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['someone else row', 'older'],
    'a claimed row outside the recall window adds nothing')
  app.stop()
})

test('a sessionless occurrence another owner wrote never re-enters the new Session', async () => {
  // F6: a deferred `/settings` writes a SESSIONLESS row. The occurrence IS settled,
  // but its row is not part of any Session's projection, so the reseed that
  // adopts the pool must not re-inline it.
  const { vt, app, submitted, settleAt } = startApp()
  await submitThroughEditor(app, vt, '/settings')          // the sessionless pool occurrence
  await submitThroughEditor(app, vt, 'first B prompt') // the occurrence that creates B
  assert.deepEqual(submitted, ['/settings', 'first B prompt'])
  settleAt(0, undefined, 'written')                    // the row is sessionless
  app.beginInputHistoryScope('B')                      // the pool is adopted by B
  app.resetInputHistory([], 'B')
  assert.deepEqual(app.getInputHistory(), ['first B prompt'],
    'a row written under another identity adds nothing to the new Session')
  app.stop()
})

test('a cap-evicted settlement keeps its fact and expires behind the window', async () => {
  // F2-R5: the settlement queue is bounded, so the OLDEST settlement is evicted
  // once 100 newer ones arrive. The evicted occurrence is still settled (its
  // durable fact lives outside the queue) and it was settled before every
  // retained append, so it expires behind the window instead of being promoted
  // to the newest end.
  const { vt, app, submitted, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'old Enter')
  settleAt(0, 'session-b', 'skipped')                  // oldest settlement: evicted below
  const rows: string[] = []
  for (let index = 1; index <= 100; index += 1) {
    const text = `steer ${index}`
    rows.push(text)
    app.settleScopeInput({ owner: 'session-b', outcome: 'written', text })
  }
  assert.deepEqual(submitted, ['old Enter'])
  const newestFirst = [...rows].reverse()             // steer 100 … steer 1
  app.resetInputHistory(newestFirst, 'session-b')
  assert.deepEqual(app.getInputHistory(), newestFirst,
    'the evicted occurrence must not displace a real row: only the newest 100 rows are recalled')
  app.stop()
})

test('an Enter accepted after another writer\'s row keeps its own occurrence and rank', async () => {
  // F7: a steer writes a row WITHOUT updating the scope, so a later identical
  // Enter is NOT a consecutive duplicate of the scope head — it is a real new
  // occurrence that must survive the reseed (the old head check dropped it).
  const { vt, app, submitted, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('a')
  settleAt(0, 'session-b', 'skipped')
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'b' })
  await submit('a')                                   // accepted, still unsettled
  assert.deepEqual(submitted, ['a', 'a'])
  app.resetInputHistory(['b'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['a', 'b', 'a'],
    'the late occurrence keeps its own token and rank around the other writer\'s row')
  app.stop()
})

test('the recall reconcile is linear in the scope and the window', async () => {
  // F8: the frozen plan bounds this reconcile at O(100). The rank lookup is one
  // map built once, and the reconstruction walks the window and the occurrences
  // with a single cursor, so the visited positions stay linear in both.
  const { vt, app, submitted, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  for (let index = 1; index <= 100; index += 1) await submit(`pending ${index}`)
  assert.equal(submitted.length, 100)
  const rows: string[] = []
  for (let index = 1; index <= 100; index += 1) {
    const text = `written ${index}`
    rows.push(text)
    app.settleScopeInput({ owner: 'session-b', outcome: 'written', text })
  }
  app.resetInputHistory([...rows].reverse(), 'session-b')
  const recalled = app.getInputHistory()
  assert.equal(recalled.length, 100, 'the seed caps the recall at 100 entries')
  assert.equal(recalled[0], 'pending 100', 'the newest occurrence is recalled first')
  assert.ok(app.reconcileStepsForTest() <= 4 * (100 + 100),
    `the reconcile must visit a linear number of positions: ${app.reconcileStepsForTest()}`)
  void settleAt
  app.stop()
})

test('an evicted SKIP expires behind the whole window, not only the retained one', async () => {
  // F2-R5 boundary: a skip, then a write, then 100 further skips evict BOTH the
  // skip and the write from the queue. The write's row is still part of the
  // projection (the durable append watermark knows the window's row count), and
  // the evicted skip is older than every appended row, so it expires behind it.
  const { vt, app, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'a')
  settleAt(0, 'session-b', 'skipped')                       // evicted below
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'z' })   // evicted below
  for (let index = 0; index < 100; index += 1) {
    app.settleScopeInput({ owner: 'session-b', outcome: 'skipped', text: 'z' })
  }
  app.resetInputHistory(['z', 'older B'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['z', 'a', 'older B'],
    'the evicted write keeps its row and the evicted skip expires behind it')
  app.stop()
})

test('the durable settlement facts stay bounded by the scope occurrence cap', async () => {
  // The fact map must not become an unbounded per-token leak: a long window
  // (here 150 accepted occurrences, each settled) drops the occurrences beyond
  // the cap together with their facts.
  const { vt, app, submitted, settleAt } = startApp()
  app.beginInputHistoryScope('session-b')
  for (let index = 1; index <= 150; index += 1) {
    await submitThroughEditor(app, vt, `submission ${index}`)
    settleAt(index - 1, 'session-b', 'skipped')   // settle THAT occurrence
  }
  assert.equal(submitted.length, 150)
  assert.ok(app.scopeFactCountForTest() <= 100,
    `the durable facts must be bounded by the scope cap: ${app.scopeFactCountForTest()}`)
  app.stop()
})

test('a long run of identical pending submissions never evicts an older occurrence', async () => {
  // The scope's cap counts RUNS, exactly like the editor/mirror recall it feeds:
  // one pending `a` plus 100 consecutive pending `b`s must still recall both.
  const { vt, app, submitted } = startApp()
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'a')
  for (let index = 1; index <= 100; index += 1) await submitThroughEditor(app, vt, 'b')
  assert.equal(submitted.length, 101)
  app.resetInputHistory([], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['b', 'a'],
    'the run of duplicates collapses to one entry and the older occurrence survives')
  app.stop()
})

test('an evicted SKIP that settled after an evicted write stays newer than its row', async () => {
  // F2: the covered window also carries rows whose WRITE settlement the cap
  // evicted, so the skip's rank cannot be "behind the whole window" — it sits at
  // the append boundary its own settlement recorded.
  const { vt, app, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('w')
  await submit('s')
  settleAt(0, 'session-b', 'written')    // w's row is appended first
  settleAt(1, 'session-b', 'skipped')   // s settles after that append: s is newer
  for (let index = 0; index < 100; index += 1) {
    app.settleScopeInput({ owner: 'session-b', outcome: 'skipped', text: 'x' })
  }
  app.resetInputHistory(['w'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['s', 'w'],
    'the later skip is newer than the evicted write row it settled after')
  app.stop()
})

test('two evicted skips keep their own boundaries across evicted writes', async () => {
  // N1: the evicted skips must be consumed in boundary order, so a skip that
  // settled early is not dumped behind a row it is newer than just because a
  // later skip exists.
  const { vt, app, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('w')
  await submit('s1')
  await submit('w2')
  await submit('s2')
  settleAt(0, 'session-b', 'written')    // w   (appendsBefore 0)
  settleAt(1, 'session-b', 'skipped')    // s1  (newerRows 1)
  settleAt(2, 'session-b', 'written')    // w2  (appendsBefore 1)
  settleAt(3, 'session-b', 'skipped')    // s2  (newerRows 0)
  for (let index = 0; index < 100; index += 1) {
    app.settleScopeInput({ owner: 'session-b', outcome: 'skipped', text: 'x' })
  }
  app.resetInputHistory(['w2', 'w'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['s2', 'w2', 's1', 'w'],
    'each evicted skip lands at the boundary its own settlement recorded')
  app.stop()
})

test('a published owner drops the outgoing Session recall before its hydration commits', async () => {
  // The transition window, measured from the SYNCHRONOUS publication: Session B is
  // current, its hydration is still pending, and ↑ must already be B's alone.
  const { vt, app } = startApp()
  app.resetInputHistory(['A old prompt'], 'session-a')
  app.beginInputHistoryScope('session-b')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.notEqual(app.getDraft(), 'A old prompt',
    'the outgoing Session must not be recallable once the new owner is published')
  // An input accepted for B is recalled even though hydration has not committed.
  await submitThroughEditor(app, vt, 'B new prompt')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'B new prompt', 'the accepted B input is recallable')
  app.resetInputHistory(['B persisted'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['B new prompt', 'B persisted'],
    'the commit keeps the new Session records AND the occurrence accepted before it landed')
  app.stop()
})

test('the first Session publication isolates the boot recall of the CWD history', async () => {
  // No Session yet: the boot recall holds the CWD history of earlier Sessions. The
  // FIRST publication must isolate it as well, while the occurrence it just
  // accepted stays recallable until hydration folds it.
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(['old A prompt', 'older B prompt'])
  await submitThroughEditor(app, vt, 'first prompt')
  assert.deepEqual(submitted, ['first prompt'])
  app.beginInputHistoryScope('session-b')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'first prompt',
    'only the occurrence accepted for the new Session is recallable, not the CWD pool')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.notEqual(app.getDraft(), 'old A prompt', 'the boot recall is isolated at publication')
  app.resetInputHistory(['new row'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['first prompt', 'new row'],
    'hydration folds the snapshot under the accepted occurrence')
  app.stop()
})

test('the first publication never re-seeds an occurrence another identity already wrote', async () => {
  // A sessionless `/settings` (its row is written with `sessionId: undefined`) followed
  // by the prompt that creates Session B: the publication must NOT re-seed the
  // sessionless occurrence into B's temporary recall, while the accepted but still
  // unpersisted prompt stays.
  const { vt, app, submitted, settleAt } = startApp()
  await submitThroughEditor(app, vt, '/settings')
  await submitThroughEditor(app, vt, 'first prompt')
  assert.deepEqual(submitted, ['/settings', 'first prompt'])
  settleAt(0, undefined, 'written')       // /settings wrote a SESSIONLESS row
  app.beginInputHistoryScope('B')         // the boot recall is dropped, B published
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'first prompt', 'the unpersisted B prompt is recallable')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.notEqual(app.getDraft(), '/settings',
    'a sessionless occurrence already written under another identity is not re-seeded')
  app.resetInputHistory([], 'B')
  assert.deepEqual(app.getInputHistory(), ['first prompt'],
    'hydration keeps the B projection: the sessionless row adds nothing')
  app.stop()
})

test('a skipped sessionless occurrence is not re-seeded into the new Session either', async () => {
  // The sessionless identity decides cross-Session visibility, not whether a row
  // happened to be written: `/settings` skipped by the CWD-level dedupe is as foreign
  // as a written sessionless row, and must not appear in the new Session's recall
  // even before hydration replaces the mirror.
  const { vt, app, settleAt } = startApp()
  await submitThroughEditor(app, vt, '/settings')
  await submitThroughEditor(app, vt, 'first prompt')
  settleAt(0, undefined, 'written')    // a sessionless row
  settleAt(0, undefined, 'skipped')    // (idempotent: the durable fact stays sessionless)
  app.beginInputHistoryScope('B')
  assert.deepEqual(app.getInputHistory(), ['first prompt'],
    'only the occurrence this owner can still own is re-seeded')
  app.resetInputHistory([], 'B')
  assert.deepEqual(app.getInputHistory(), ['first prompt'],
    'hydration agrees with the publication: the sessionless occurrence adds nothing')
  app.stop()
})

test('the pre-session welcome invites the first message and clears on facts', async () => {
  const { vt, app } = startApp()
  app.setWelcomeIdle(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('type a message to start a session'), `idle invitation missing:\n${view}`)
  // Real facts replace the invitation.
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-1', model: 'p/m', version: '0.1.0' })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('session-1'), `welcome card missing:\n${view}`)
  assert.ok(!view.includes('type a message to start'), `invitation survived:\n${view}`)
  // No preset was provided: the preset row is omitted entirely.
  assert.ok(!view.includes('preset'), `preset row must be omitted when undefined:\n${view}`)
})

test('the idle welcome adapts to stacked and compact widths', async () => {
  // One unique marker per whale variant; any of them proves the whale is
  // rendered (the variant is picked randomly once per process).
  const whaleMarkers = [".--'---._", '.------._', '.-------.', ".---'--.", '/ /~~~~~~']
  const hasWhale = (text: string): boolean => whaleMarkers.some(marker => text.includes(marker))
  // Stacked (60): the whale stays, the invitation reads without the emoji.
  const stackedVt = new VirtualTerminal(60, 24)
  const stackedApp = new TuiApp(stackedVt, { onSubmit: () => {}, onExit: () => {} })
  stackedApp.start()
  startedApps.add(stackedApp)
  stackedApp.setWelcomeIdle(true)
  await stackedVt.waitForRender()
  let view = stackedVt.getViewport().join('\n')
  assert.ok(view.includes('type a message to start a session'), `stacked idle invitation missing:\n${view}`)
  assert.ok(hasWhale(view), `stacked idle whale missing:\n${view}`)
  assert.ok(!view.includes('🐋 dsh-pi-tui'), `stacked idle must not use the compact emoji title:\n${view}`)
  // Dispose releases the process-global TuiApp slot before the next app.
  stackedApp.dispose()
  // Compact (23): the whale is replaced by the emoji title; the invitation
  // wraps, so join the stripped rows with a space (the wrap boundary is a
  // word boundary) before matching.
  const compactVt = new VirtualTerminal(23, 24)
  const compactApp = new TuiApp(compactVt, { onSubmit: () => {}, onExit: () => {} })
  compactApp.start()
  startedApps.add(compactApp)
  compactApp.setWelcomeIdle(true)
  await compactVt.waitForRender()
  view = compactVt.getViewport().join('\n')
  const joined = view.split('\n')
    .map(line => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/[│╭╮╰╯]/g, '').trimEnd())
    .join(' ')
    .replace(/\s+/g, ' ')
  assert.ok(joined.includes('🐋 dsh-pi-tui'), `compact idle emoji title missing:\n${view}`)
  assert.ok(joined.includes('type a message to start a session'), `compact idle invitation missing:\n${view}`)
  assert.ok(!hasWhale(joined), `compact idle must not show the full whale:\n${view}`)
  compactApp.dispose()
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

test('an approval dialog stacked over the settings panel hides it modally and restores it', async () => {
  const { vt, app } = startApp()
  app.openSettings(
    [{ id: 'a', label: '[next 1] follow up on the audit report', description: 'msg-1111', currentValue: '' }],
    () => {},
    () => {},
  )
  void app.showApprovalPrompt({ toolName: 'Bash', reason: 'run a shell command', danger: true })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Approve Bash?'), `approval title missing:\n${view}`)
  assert.ok(view.includes('run a shell command'), `dialog content missing:\n${view}`)
  // Modal stacking: the fork's compositor interleaves stacked boxes line by
  // line, so the settings panel is HIDDEN beneath the dialog instead of
  // bleeding its borders around it.
  assert.ok(!view.includes('follow up on the audit'), `settings panel must be hidden behind the dialog:\n${view}`)
  // Approving the dialog restores the panel beneath it.
  vt.sendInput('y')
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('follow up on the audit'), `settings panel must return after the dialog closes:\n${view}`)
  assert.ok(!view.includes('Approve Bash?'), `dialog survived approval:\n${view}`)
})

test('openSettings returns a closer so action-style lists can dismiss themselves', async () => {
  const { vt, app } = startApp()
  const close = app.openSettings(
    [{ id: 'view', label: 'View transcript', description: 'Watch read-only', currentValue: '', values: ['✓'] }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('View transcript'), `settings list missing:\n${view}`)
  // The action fires and the list dismisses itself — without the closer the
  // list would stay mounted as a ghost overlay eating every later key (the
  // /subagents trap, observed live in tmux).
  close()
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('View transcript'), `settings overlay survived its closer:\n${view}`)
  // Esc on the empty surface must NOT reopen or revive the closed list.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('View transcript'), `closed overlay revived:\n${view}`)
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

test('openTaskBrowser renders semantic statuses and live counts in the overlay', async () => {
  const { vt, app } = startApp()
  app.openTaskBrowser(
    [
      { value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now() - 3_000, group: 'jobs' },
      { value: 'job:2', label: 'bash · lint', status: 'completed', startedAt: Date.now() - 60_000, group: 'jobs' },
      { value: 'agent:1', label: 'subagent · research', status: 'running', group: 'subagents' },
    ],
    () => 'close',
    () => {},
    { mode: 'full', header: 'tasks · subagents', enableSearch: true },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  const view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('tasks · subagents'), `header missing:\n${view}`)
  assert.ok(view.includes('‣ Running'), `running status marker and word missing:\n${view}`)
  assert.ok(view.includes('‣ Completed'), `completed status marker and word missing:\n${view}`)
  assert.ok(view.includes('running'), `running detail status missing:\n${view}`)
  assert.ok(view.includes('3s'), `elapsed missing:\n${view}`)
  assert.ok(view.includes('1m'), `completed elapsed missing:\n${view}`)
  assert.ok(view.includes('── jobs ──') && view.includes('── subagents ──'), `group headers missing:\n${view}`)
  app.stop()
})

test('openTaskBrowser: Enter selects the highlighted row; Esc closes', async () => {
  const { vt, app } = startApp()
  let selected: string | undefined
  let cancelled = false
  app.openTaskBrowser(
    [
      { value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now(), group: 'jobs' },
      { value: 'job:2', label: 'bash · lint', status: 'completed', startedAt: Date.now(), group: 'jobs' },
    ],
(value) => { selected = value; return 'close' },
    () => { cancelled = true },
    { mode: 'full', header: 'tasks' },
  )
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // move to the second row
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(selected, 'job:2', `Enter must select the highlighted row`)
  // Re-open and cancel.
  app.openTaskBrowser(
    [{ value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now(), group: 'jobs' }],
    () => 'close',
    () => { cancelled = true },
    { mode: 'full', header: 'tasks' },
  )
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(cancelled, true, `Esc must cancel the browser`)
  app.stop()
})

test('openTaskBrowser setItems replaces rows live', async () => {
  const { vt, app } = startApp()
  const handle = app.openTaskBrowser(
    [{ value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now(), group: 'jobs' }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'tasks' },
  )
  await vt.waitForRender()
  handle.setItems([
    { value: 'job:1', label: 'bash · build', status: 'completed', startedAt: Date.now(), group: 'jobs' },
    { value: 'job:2', label: 'bash · deploy', status: 'failed', startedAt: Date.now(), group: 'jobs' },
  ])
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  const view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('bash · deploy'), `replaced row missing:\n${view}`)
  assert.ok(view.includes('failed'), `new status missing:\n${view}`)
  app.stop()
})

test('Quick Tasks overlay consumes non-whitelisted printable input (no editor leak, single-Esc close)', async () => {
  // The real Host/overlay input path (not a direct panel call): opening the
  // Quick overlay via the same `openTaskBrowser` the footer ↓ trigger uses,
  // then driving the VirtualTerminal exactly like a TTY. Every printable
  // must be a consumed no-op — neither a Quick action nor an editor edit.
  const { vt, app } = startApp()
  app.setEditorText('keep-this-draft')
  await vt.waitForRender()
  app.openTaskBrowser(
    [
      { value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' },
      { value: 'job:2', label: 'bash · lint', status: 'completed', active: false, source: 'job', type: 'bash', startedAt: Date.now(), group: 'jobs' },
    ],
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, maxVisible: 8 },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  vt.sendInput('s')
  await vt.waitForRender()
  // Full's stop chord: s arms, a navigation key cancels (the same contract
  // the Quick whitelist used to prove by ignoring the key entirely).
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  for (const key of ['t', 'x', 'N', 'T']) vt.sendInput(key)
  await vt.waitForRender()
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Tasks [TRACKED]'), `the browser must stay open:\n${view}`)
  assert.ok(!view.includes('confirm stop'), `no hidden stop confirmation:\n${view}`)
  assert.ok(!view.includes('type to filter'), `no hidden search mode:\n${view}`)
  assert.equal(app.seatTextForTest(), 'keep-this-draft', 'printables must not reach the editor')
  // A single Esc closes the browser; the editor regains input ownership.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('Tasks [TRACKED]'), `one Esc must close the browser:\n${view}`)
  vt.sendInput('Z')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'keep-this-draftZ', 'the editor owns input again after the single Esc')
  app.stop()
})

test('Quick Tasks: S then a single Esc returns to the editor (original regression)', async () => {
  const { vt, app } = startApp()
  app.setEditorText('draft')
  await vt.waitForRender()
  app.openTaskBrowser(
    [{ value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, maxVisible: 8 },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  // B4-B: this surface is the FULL browser now — S arms the destructive
  // chord (the Full contract; the retired Quick ignored it), Esc cancels the
  // chord, and the SECOND Esc closes the browser back to the editor.
  vt.sendInput('S')
  await vt.waitForRender()
  assert.ok(/confirm stop/iu.test(vt.getViewport().map(strip).join('\n')),
    'S arms the stop chord (never confirms without Y)')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!/confirm stop/iu.test(vt.getViewport().map(strip).join('\n')),
    'Esc cancels the armed chord')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!vt.getViewport().map(strip).join('\n').includes('Tasks [TRACKED]'),
    'the second Esc closes the browser')
  vt.sendInput('Z')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'draftZ', 'the editor owns input again after Esc')
  app.stop()
})

test('the Full browser owns its own search state (B4-B: no modal Quick to drop into)', async () => {
  // B4-B retired the modal Quick together with its restore input: the Full
  // browser OWNS its query — typing one filters its rows and stays visible
  // in the search input; one Esc still closes the browser.
  const { vt, app } = startApp()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  app.openTaskBrowser(
    [{ value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', startedAt: Date.now(), group: 'jobs' }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, maxVisible: 8 },
  )
  await vt.waitForRender()
  const view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Tasks [TRACKED]'), `the browser must open:\n${view}`)
  vt.sendInput('/')
  vt.sendInput('no-match')
  await vt.waitForRender()
  const filtered = vt.getViewport().map(strip).join('\n')
  assert.ok(!filtered.includes('bash · build'), 'the query must filter the rows')
  // One Esc leaves search mode, the second closes the browser.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(vt.getViewport().map(strip).join('\n').includes('Tasks [TRACKED]'),
    'the first Esc only leaves search mode')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!vt.getViewport().map(strip).join('\n').includes('Tasks [TRACKED]'),
    'the second Esc closes the browser')
  app.stop()
})

test('openTaskBrowser repaints a subagent row in place on runtime re-projection (running -> inactive)', async () => {
  // The runner's agent/status path: the TaskBrowserRuntime re-projects
  // the CACHED catalog from the Agent registry and commits through
  // handle.setItems — the open browser must flip the SAME row's status
  // word to inactive WITHOUT closing (plan §6.2 Case A), repainting the
  // shared marker and semantic word together.
  const { vt, app } = startApp()
  const handle = app.openTaskBrowser(
    [{
      value: 'agent:child-1',
      label: 'subagent · research',
      suffix: 'continuable',
      status: 'running',
      group: 'subagents',
      treePrefix: '├─ ',
      canStop: true,
      type: 'subagent',
    }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'tasks · subagents', enableSearch: true },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('running'), `running row missing:\n${view}`)
  assert.ok(view.includes('‣ Running'), `a running row must paint the shared marker and word:\n${view}`)
  // The child's driver goes idle: the runtime-only commit re-projects
  // the row (SAME value, new status) — this is exactly what the runner's
  // commitRows hook does on agent/status.
  handle.setItems([{
    value: 'agent:child-1',
    label: 'subagent · research',
    suffix: 'continuable',
    status: 'inactive',
    group: 'subagents',
    treePrefix: '├─ ',
    canStop: false,
    type: 'subagent',
  }])
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('inactive'), `the row must repaint to inactive in place:\n${view}`)
  assert.ok(!view.includes('running'), `the old status word must be gone:\n${view}`)
  assert.ok(view.includes('‣ Inactive'), `an idle row must paint the shared marker and word:\n${view}`)
  assert.ok(!view.includes('‣ Running'), `the old status marker/word must be gone:\n${view}`)
  assert.ok(view.includes('tasks · subagents'), `the browser must stay open:\n${view}`)
  app.stop()
})

test('openSettings revert() restores a rejected row display (M5 gate)', async () => {
  const { vt, app } = startApp()
  let revertedValue = ''
  app.openSettings(
    [{ id: 'ext', label: 'Plugin setting', currentValue: 'old', values: ['old', 'new'] }],
    (id, value, revert) => {
      assert.equal(id, 'ext')
      // The fork already mutated the row to 'new' before calling onChange;
      // the host calls revert('old') to restore the rejected value.
      revert('old')
      revertedValue = value
    },
    () => {},
  )
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Plugin setting'), `settings list missing:\n${view}`)
  // Activate the row: Enter cycles the value.
  vt.sendInput('\r')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal(revertedValue, 'new', 'the onChange received the new value')
  // The displayed row shows the REVERTED (old) value, not the rejected new.
  const stripped = view.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(stripped.includes('old'), `rejected row must show the previous value:\n${stripped}`)
  app.stop()
})

test('submitDraft with an empty draft and a staged image submits (image-only gate)', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    isImageDraft: () => true,
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  // The runner resolves the placeholders to image blocks (plan §11.1): an
  // empty-text draft with images is NOT empty.
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(submitted, [''])
  app.stop()
})

test('submitDraft with an empty draft and no image stays a no-op even with the gate wired', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    isImageDraft: () => false,
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(submitted, [])
  app.stop()
})

test('HOST EDITOR Enter with an image-only draft still submits (empty gate mirror, F1)', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    isImageDraft: () => true,
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  // Physical Enter on the host editor with an empty body + staged images:
  // the empty guard must NOT swallow it — the image verdict is consulted
  // exactly like submitDraft consults it (the two host-owned submit paths
  // must agree on what counts as a payload).
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(submitted, [''], 'image-only Enter must fire onSubmit')
  app.stop()
})

test('HOST EDITOR Enter with NO image and an empty body stays a no-op (isImageDraft=false)', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    isImageDraft: () => false,
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(submitted, [], 'an empty Enter with no image payload must never submit')
  app.stop()
})

test('ctrl+v routes to onClipboardPaste and consumes the key', async () => {
  const vt = new VirtualTerminal(100, 24)
  let pasted = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onClipboardPaste: () => { pasted += 1 },
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x16') // legacy Ctrl+V byte
  await vt.waitForRender()
  assert.equal(pasted, 1, 'ctrl+v fires the clipboard paste event')
  assert.ok(!vt.getViewport().join('\n').includes('^V'), 'the key is consumed, never inserted')
  // Kitty-protocol Ctrl+V press routes the same way.
  const { setKittyProtocolActive } = await import('@xmoon76/pi-tui')
  setKittyProtocolActive(true)
  try {
    vt.sendInput('\x1b[118;5u') // ctrl+v press
    await vt.waitForRender()
    assert.equal(pasted, 2)
  } finally {
    setKittyProtocolActive(false)
  }
  app.stop()
})

test('a multimodal submission refused by shouldRememberInput never recalls (review finding)', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    // The runner refuses lines carrying image placeholders: their drafts
    // die on consume, so ↑ must never resurrect them as plain text.
    shouldRememberInput: (text) => !text.includes('[image #'),
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('分析 [image #1 (800×600)]')
  await vt.waitForRender()
  vt.sendInput('\r') // submit
  await vt.waitForRender()
  assert.deepEqual(submitted, ['分析 [image #1 (800×600)]'])
  // ↑ (history previous): the multimodal line must NOT come back.
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('[image #1'), `dead placeholder recalled:\n${view}`)
  app.stop()
})

test('a plain-text submission still recalls through the editor history', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    shouldRememberInput: (text) => !text.includes('[image #'),
  })
  app.start()

  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('plain prompt')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(submitted, ['plain prompt'])
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('plain prompt'), `plain text recalls:\n${view}`)
  app.stop()
})

test('fullscreen drag selection copies through the host copySelection policy (issue #7)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const copied: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: async (text) => { copied.push(text); return true },
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { id: MessageId('m1'), role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } } as SessionEvent,
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(1), time: 1_700_000_000_001, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m2'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'alpha\nbeta' }] } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  await vt.waitForRender()
  // The fullscreen layout pins the header at row 0, so the transcript
  // starts at row 1: drag from (1,1) across the user + assistant rows
  // (rows 0..4: header, ❯ hello, spacer, 🐋 alpha, beta continuation).
  vt.sendInput('\x1b[<0;1;1M')
  vt.sendInput('\x1b[<32;10;5M')
  vt.sendInput('\x1b[<0;10;5m')
  await vt.waitForRender()
  assert.equal(copied.length, 1, `the drag selection must reach the host policy:\n${vt.getViewport().join('\n')}`)
  const text = copied[0] ?? ''
  assert.ok(text.includes('alpha'), `selected text must carry the transcript content: ${JSON.stringify(text)}`)
  assert.ok(text.includes('beta'), `selected text must carry the wrapped line: ${JSON.stringify(text)}`)
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Copied!'), `the success flash must render:\n${view}`)
  app.stop()
})

test('fullscreen drag selection reaches the shared clipboard policy (Remote ORCA regression)', async () => {
  // The selection seam end-to-end: the app's copySelection callback is
  // wired to the REAL unified copy policy, so a mouse drag must run the
  // native compatibility leg AND still emit OSC 52 — the ORCA/xterm.js
  // remote case has no SSH_* env and a host helper that succeeds, yet the
  // terminal client is the only clipboard the user can paste from.
  const vt = new VirtualTerminal(80, 24)
  const emitted: string[] = []
  const sequences: string[] = []
  const helperCalls: string[] = []
  const run: CopyExecutor = async (command, args) => {
    helperCalls.push(`${command} ${args.join(' ')}`)
    return { code: 0 }
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    copySelection: (text) => copyToClipboard(text, run, {
      platform: 'linux',
      env: { TMUX: '/tmp/tmux-1000/default,1,0', WAYLAND_DISPLAY: 'wayland-0' },
      exists: () => true,
      isTTY: () => true,
      writeOsc52: (value) => {
        emitted.push(value)
        sequences.push(buildOsc52Sequence(value, true))
      },
    }),
  })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { id: MessageId('s1'), role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } } as SessionEvent,
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(1), time: 1_700_000_000_001, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('s2'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'alpha\nbeta' }] } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  await vt.waitForRender()
  vt.sendInput('\x1b[<0;1;1M')
  vt.sendInput('\x1b[<32;10;5M')
  vt.sendInput('\x1b[<0;10;5m')
  await vt.waitForRender()

  assert.ok(helperCalls.length > 0, 'the selection shares the native compatibility leg')
  assert.equal(emitted.length, 1, `the drag selection must also reach the terminal-client writer:\n${vt.getViewport().join('\n')}`)
  assert.ok(emitted[0]!.includes('alpha') && emitted[0]!.includes('beta'), `the OSC 52 payload must carry the selection: ${JSON.stringify(emitted[0])}`)
  assert.ok(sequences[0]!.startsWith('\x1bPtmux;'), 'inside tmux the terminal leg rides the existing passthrough')
  app.stop()
})

test('an interrupted assistant message keeps its body and renders a separate marker', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  folder.apply([
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      seq: SessionSeq(0),
      time: 1_700_000_000_000,
      data: {
        turn: 0,
        step: 0,
      stream: [],
        message: {
          id: MessageId('interrupted-message'),
          role: 'assistant',
          content: [{ type: 'text', text: 'partial answer' }],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
        interrupted: true,
      },
    } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('partial answer'), `interrupted body must remain visible:\n${view}`)
  assert.ok(view.includes('(interrupted)'), `interrupted marker must render separately:\n${view}`)
  const [message] = folder.messages()
  assert.ok(message?.kind === 'assistant')
  assert.equal(message.text, 'partial answer')
  app.stop()
})

test('a reasoning-only assistant message (no text) adds no blank row between cards', async () => {
  const vt = new VirtualTerminal(60, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { id: MessageId('m1'), role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } } as SessionEvent,
    // Thinking streams (Session v2: THROUGH THE LIVE SEAM), then the step
    // settles with a reasoning-only message (NO text block): the image
    // pipeline's non-text-block retention keeps the empty assistant entry —
    // it must not occupy a spacer row, or the thinking card and the next
    // card read two blank rows apart.
    { type: 'assistant/chunk', seq: SessionSeq(1), time: 1_700_000_000_001, data: { turn: 0, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'think one\nthink two\n' } } },
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(2), time: 1_700_000_000_002, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m2'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'reasoning', text: 'think one\nthink two' }] } } } as SessionEvent,
    { type: 'tool/call', seq: 3, time: 1_700_000_000_003, data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } } as SessionEvent,
    { type: 'tool/result', surfaceOp: 'append', seq: 4, time: 1_700_000_000_004, data: { turn: 0, step: 0, message: createToolResultMessage({ callId: ToolCallId('c1'), content: [{ type: 'text', text: 'file.txt' }], isError: false }) } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport()
  // The compact Thinking card previews the LATEST reasoning line.
  const thinkingRow = view.findIndex(line => line.includes('think two'))
  const bashRow = view.findIndex(line => line.includes('Bash ls'))
  assert.ok(thinkingRow >= 0, `thinking card must render:\n${view.join('\n')}`)
  assert.ok(bashRow >= 0, `bash card must render:\n${view.join('\n')}`)
  // Exactly ONE blank row between the cards (the spacer) — the invisible
  // reasoning-only entry must not add a second one.
  const between = view.slice(thinkingRow + 1, bashRow)
  const blankCount = between.filter(line => line.trim() === '').length
  assert.equal(blankCount, 1, `exactly one blank row between cards:\n${view.join('\n')}`)
  app.stop()
})

test('a running compact Thinking row follows its reasoning tail (Focus off)', async () => {
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const reasoning = `HEAD-TOKEN ${'x'.repeat(80)} TAIL-TOKEN`
  applyMixed(folder, [
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { id: MessageId('t1'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
    { type: 'assistant/chunk', seq: SessionSeq(1), time: 1_700_000_000_001, data: { turn: 0, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: reasoning } } },
  ])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  const view = vt.getViewport()
  assert.ok(view.some(line => line.includes('TAIL-TOKEN')), `the running tail must be visible:\n${view.join('\n')}`)
  assert.ok(!view.some(line => line.includes('HEAD-TOKEN')), `the head must be clipped once the line overflows:\n${view.join('\n')}`)
  app.stop()
})

test('ThinkingCompactComponent re-windows the running preview on resize', () => {
  const message = {
    kind: 'thinking',
    turn: 0,
    text: `HEAD-TOKEN ${'x'.repeat(120)} TAIL-TOKEN`,
    running: true,
  } as Extract<TranscriptMessage, { kind: 'thinking' }>
  const component = new ThinkingCompactComponent(message, 'alt+t')
  const narrow = component.render(30).join('\n')
  assert.ok(narrow.includes('TAIL-TOKEN'), `narrow must follow the tail: ${JSON.stringify(narrow)}`)
  assert.ok(!narrow.includes('HEAD-TOKEN'), `narrow must clip the head: ${JSON.stringify(narrow)}`)
  const wide = component.render(200).join('\n')
  assert.ok(wide.includes('HEAD-TOKEN') && wide.includes('TAIL-TOKEN'), `wide must restore the head: ${JSON.stringify(wide)}`)
  // A settled row keeps head truncation at every width.
  const settled = new ThinkingCompactComponent({ ...message, running: false }, 'alt+t')
  const settledRow = settled.render(30).join('\n')
  assert.ok(settledRow.includes('HEAD-TOKEN'), `settled keeps the head: ${JSON.stringify(settledRow)}`)
  assert.ok(!settledRow.includes('TAIL-TOKEN'), `settled must not follow the tail: ${JSON.stringify(settledRow)}`)
})

test('opening an approval freezes the live Focus timer through the app projection', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 5_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt + 1, data: { id: MessageId('f1'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  app.setFocusMode(true)
  app.setWorking(true)
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const activity = folder.turnActivity(0)!
  const before = app.focusTimingForTest().activeMillis(activity, 'working', Date.now())
  assert.ok(before !== undefined && before >= 5_000, `the live timer must be running: ${before}`)
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  decision.catch(() => {})
  await vt.waitForRender()
  const frozen = app.focusTimingForTest().activeMillis(activity, 'waiting-approval', Date.now())
  assert.ok(frozen !== undefined && frozen < 30_000, `the wait must freeze the live value: ${frozen}`)
  assert.equal(
    app.focusTimingForTest().activeMillis(activity, 'waiting-approval', Date.now() + 60_000),
    frozen,
    'a 60s approval wait must not grow the active timer',
  )
  app.stop()
})

test('an approval that opens before the delayed transcript repaint keeps the pre-wait active time', async () => {
  // The production race (review P1): `folder.apply` schedules a delayed
  // repaint, while the approval can open synchronously first. The activity
  // map is therefore published only AFTER the phase is already
  // waiting-approval — the timer must still count the span from the turn
  // start to the pause boundary instead of reporting 0s.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 5_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt + 1, data: { id: MessageId('race1'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  app.setFocusMode(true)
  app.setWorking(true)
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  decision.catch(() => {})
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const activity = folder.turnActivity(0)!
  const frozen = app.focusTimingForTest().activeMillis(activity, 'waiting-approval', Date.now())
  assert.ok(frozen !== undefined && frozen >= 5_000, `the pre-approval active span must survive the publication race: ${frozen}`)
  const later = app.focusTimingForTest().activeMillis(activity, 'waiting-approval', Date.now() + 60_000)
  assert.ok(later !== undefined && later < 30_000, `the wait itself must never count: ${later}`)
  app.stop()
})

test('an approval that opens AND resolves before the delayed transcript repaint keeps the pre-wait active time', async () => {
  // Review round-2 race: the approval is resolved inside the delayed-repaint
  // gap, so the activity is first published after the pause already closed.
  // The retained pause window must still be subtracted from the active span
  // (the ~600ms hold is measurable: without the subtraction the reported
  // active time would include it).
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 3_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt + 1, data: { id: MessageId('race2'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  app.setFocusMode(true)
  app.setWorking(true)
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  await new Promise(resolve => setTimeout(resolve, 600))
  vt.sendInput('y')
  assert.equal(await decision, 'allowed-once')
  // The activity is published only now, after the pause resolved.
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const activity = folder.turnActivity(0)!
  const active = app.focusTimingForTest().activeMillis(activity, 'working', Date.now())
  assert.ok(active !== undefined && active >= 2_400, `the pre-approval active span must survive the fast-resolution race: ${active}`)
  assert.ok(active < 3_300, `the approval wait must be subtracted: ${active}`)
  app.stop()
})

test('two live activities published together both keep the pre-wait span', async () => {
  // Review round-3 finding: the publication pass observes every activity in
  // one loop. Clearing the pause windows per-activity would give the second
  // activity wall time without the subtraction.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 3_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'turn/start', seq: 1, time: startedAt + 1, data: { turn: 1 } } as SessionEvent,
  ])
  app.setFocusMode(true)
  app.setWorking(true)
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  await new Promise(resolve => setTimeout(resolve, 600))
  vt.sendInput('y')
  assert.equal(await decision, 'allowed-once')
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const timing = app.focusTimingForTest()
  const first = timing.activeMillis(folder.turnActivity(0)!, 'working', Date.now())
  const second = timing.activeMillis(folder.turnActivity(1)!, 'working', Date.now())
  assert.ok(first !== undefined && first >= 2_400 && first < 3_300, `first: ${first}`)
  assert.ok(second !== undefined && second >= 2_400 && second < 3_300, `second: ${second}`)
  assert.ok(Math.abs(first - second) < 100, `both activities must share the window snapshot: ${first} vs ${second}`)
  app.stop()
})

test('an approval resolved before turn/end and before the delayed publish still freezes the active time', async () => {
  // Review round-5 race: the live pause window is observed, then the turn
  // ends, and only THEN is the activity first published. A completed turn
  // must still freeze from the live window instead of the raw wall elapsed.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 1_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt + 1, data: { id: MessageId('race3'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  app.setFocusMode(true)
  app.setWorking(true)
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  await new Promise(resolve => setTimeout(resolve, 600))
  vt.sendInput('y')
  assert.equal(await decision, 'allowed-once')
  // The turn ends BEFORE its first transcript publication.
  applyMixed(folder, [{ type: 'turn/end', seq: 2, time: Date.now(), data: { turn: 0, reason: { kind: 'completed' } } } as SessionEvent])
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const activity = folder.turnActivity(0)!
  const active = app.focusTimingForTest().activeMillis(activity, 'idle', Date.now())
  const wall = activity.endedAt! - activity.startedAt!
  assert.ok(active !== undefined, 'the completed turn must freeze from live evidence')
  assert.ok(active >= 700 && active < 1_300, `~1s of active time minus the ~600ms wait: ${active} (wall ${wall})`)
  app.stop()
})

test('a session switch resets the Focus timer phase and pause windows', async () => {
  // Review round-6 finding: segments are keyed by activity object, but the
  // shared phase/pause timeline must not let the old session's wait leak
  // into the new session's first live turn.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setFocusMode(true)
  app.setWorking(true)
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  await new Promise(resolve => setTimeout(resolve, 600))
  vt.sendInput('y')
  assert.equal(await decision, 'allowed-once')
  // The session-switch boundary while the old pause window is still retained.
  app.clearSessionOverrides()
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 1_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt + 1, data: { id: MessageId('sess2'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const activity = folder.turnActivity(0)!
  const active = app.focusTimingForTest().activeMillis(activity, 'working', Date.now())
  assert.ok(active !== undefined && active >= 900 && active < 1_300, `the old session wait must not be subtracted: ${active}`)
  app.stop()
})

test('the timer publication pass observes only windowed turns, never the full activity map', async () => {
  // Review round-6 perf finding: `turnActivities()` is every known turn, so
  // iterating it on every publication would reintroduce an O(total) scan
  // into the long-session repaint path.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 5_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt + 1, data: { id: MessageId('win1'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  const activities = new Map<number, TurnActivity>()
  for (let turn = 0; turn < 2_000; turn += 1) {
    activities.set(turn, { turn, startedAt, endedAt: startedAt + 1, completed: true, assistantMessages: 0, toolCalls: 0, tools: new Map(), revision: 0 })
  }
  const store = app.focusTimingForTest()
  const original = store.observe.bind(store)
  let observed = 0
  store.observe = (activity, phase, now) => { observed += 1; original(activity, phase, now) }
  try {
    app.setTranscript(folder.messages(), activities)
    await vt.waitForRender()
  } finally {
    store.observe = original
  }
  assert.ok(observed > 0, 'the windowed turn must be observed')
  assert.ok(observed < 50, `the pass must stay windowed, observed ${observed} activities`)
  app.stop()
})

test('the live timer keeps freezing while the transcript window shows history', async () => {
  // Review round-7 blocker: the timer must not be presentation-window-local.
  // Once a live turn has a segment, its pause/resume advances even when the
  // user browses history and the turn is no longer in `messages`.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const folder = new TranscriptFolder()
  const startedAt = Date.now() - 1_000
  applyMixed(folder, [
    { type: 'turn/start', seq: 0, time: startedAt - 5_000, data: { turn: 0 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(1), time: startedAt - 4_999, data: { id: MessageId('h0'), role: 'user', content: [{ type: 'text', text: 'old' }], source: { kind: 'user' } } } as SessionEvent,
    { type: 'turn/end', seq: 2, time: startedAt - 4_000, data: { turn: 0, reason: { kind: 'completed' } } } as SessionEvent,
    { type: 'turn/start', seq: 3, time: startedAt, data: { turn: 1 } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(4), time: startedAt + 1, data: { id: MessageId('live1'), role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } } as SessionEvent,
  ])
  app.setFocusMode(true)
  app.setWorking(true)
  const activities = folder.turnActivities()
  app.setTranscript(folder.messages(), activities)
  await vt.waitForRender()
  const live = folder.turnActivity(1)!
  const initial = app.focusTimingForTest().activeMillis(live, 'working', Date.now())
  assert.ok(initial !== undefined && initial >= 900, 'the live timer runs')
  // Scroll to a history window that EXCLUDES the live turn.
  const history = folder.messages().filter(message => !('turn' in message) || message.turn === 0)
  app.setTranscript(history, activities)
  await vt.waitForRender()
  // Approval opens and resolves while the live turn is off-window.
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  await new Promise(resolve => setTimeout(resolve, 600))
  // A history repaint during the wait must not clear the live boundary.
  app.setTranscript(history, activities)
  await vt.waitForRender()
  vt.sendInput('y')
  assert.equal(await decision, 'allowed-once')
  // Back to the latest window.
  app.setTranscript(folder.messages(), activities)
  await vt.waitForRender()
  const active = app.focusTimingForTest().activeMillis(live, 'working', Date.now())
  const wall = Date.now() - startedAt
  assert.ok(active !== undefined && active >= 900, `the pre-wait span must survive: ${active}`)
  assert.ok(active !== undefined && active < wall - 500, `the off-window wait must not count: active=${active} wall=${wall}`)
  app.stop()
})

test('applyPluginPalette records the live plugin-theme selection (the unload-fallback source)', () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  assert.equal(app.activePluginTheme(), undefined, 'no selection before any plugin theme applies')
  app.applyPluginPalette('Foo', {
    primary: '#000', accent: '#000', text: '#000', textStrong: '#000', textDim: '#000',
    textMuted: '#000', border: '#000', borderFocus: '#000', success: '#000', warning: '#000',
    error: '#000', diffAdded: '#000', diffRemoved: '#000', roleUser: '#000', roleUserBg: '#000',
    roleAssistant: '#000', shellMode: '#000',
  } as never)
  assert.equal(app.activePluginTheme(), 'Foo', 'a plugin palette must record its selectable name')
  // A builtin/custom-file theme clears the selection (no unload fallback
  // applies to it) — the review's P2 contract.
  app.clearActivePluginTheme()
  assert.equal(app.activePluginTheme(), undefined)
  app.stop()
})

test('picker onFilterChange reports typed filter edits with the new query', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    { enableSearch: true, onFilterChange: (query) => changes.push(query) },
  )
  await vt.waitForRender()
  vt.sendInput('fo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['fo'], 'a typed edit must report the new filter value')
  handle.close()
})

test('picker onFilterChange reports programmatic setFilter like a typed edit', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    { enableSearch: true, onFilterChange: (query) => changes.push(query) },
  )
  await vt.waitForRender()
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'])
  // The same value again must NOT repeat the callback.
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'], 'an unchanged filter must not re-report')
  // Clearing reports the empty query.
  handle.setFilter?.('')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo', ''], 'clearing the filter must report the empty query')
  handle.close()
})

test('picker onFilterChange never fires after the picker closed', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    { enableSearch: true, onFilterChange: (query) => changes.push(query) },
  )
  await vt.waitForRender()
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'])
  handle.close()
  handle.setFilter?.('bar')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'], 'a closed picker must not report filter changes')
})

test('categorized picker onFilterChange reports typed and programmatic edits', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    {
      enableSearch: true,
      onFilterChange: (query) => changes.push(query),
      categories: [
        { id: 'one', label: 'One', header: 'one', items: () => [{ value: 'a', label: 'alpha', description: '', group: '' }] },
        { id: 'two', label: 'Two', header: 'two', items: () => [{ value: 'b', label: 'beta', description: '', group: '' }] },
      ],
    },
  )
  await vt.waitForRender()
  vt.sendInput('be')
  await vt.waitForRender()
  assert.deepEqual(changes, ['be'], 'a typed edit must report on a categorized picker')
  handle.setFilter?.('al')
  await vt.waitForRender()
  assert.deepEqual(changes, ['be', 'al'], 'a programmatic edit must report on a categorized picker')
  handle.close()
})

test('picker onFilterChange never fires after a pre-aborted signal', async () => {
  const { vt, app } = startApp()
  const controller = new AbortController()
  controller.abort()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    { enableSearch: true, signal: controller.signal, onFilterChange: (query) => changes.push(query) },
  )
  await vt.waitForRender()
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, [], 'a pre-aborted picker must never report filter changes')
})

test('categorized picker onFilterChange never fires after the app is disposed', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    {
      enableSearch: true,
      onFilterChange: (query) => changes.push(query),
      categories: [
        { id: 'one', label: 'One', header: 'one', items: () => [{ value: 'a', label: 'alpha', description: '', group: '' }] },
      ],
    },
  )
  await vt.waitForRender()
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'])
  // The app's final dispose hides overlays WITHOUT the handle's close
  // path — the disposal fence must still silence the callback.
  app.dispose()
  handle.setFilter?.('bar')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'], 'a disposed app must not report filter changes')
})

test('fullscreen openPicker responds to mouse clicks (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const picked: string[] = []
  app.openPicker(
    [
      { value: 'first', label: 'first choice' },
      { value: 'second', label: 'second choice' },
      { value: 'third', label: 'third choice' },
    ],
    (value) => { picked.push(value) },
    () => {},
    { header: 'Choices', showHint: true },
  )
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const secondRow = viewport.findIndex(line => line.includes('second choice'))
  assert.ok(secondRow >= 0, `second choice row missing:\n${viewport.join('\n')}`)
  const leftBorder = viewport[secondRow]?.indexOf('│') ?? -1
  assert.ok(leftBorder >= 0, 'picker frame left border missing')
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${secondRow + 1}M`)
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${secondRow + 1}m`)
  await vt.waitForRender()
  assert.deepEqual(picked, ['second'], 'clicking the second item must activate it')
  app.dispose()
})

function clickFullscreenLabel(vt: VirtualTerminal, label: string): void {
  const viewport = vt.getViewport()
  const row = viewport.findIndex(line => line.includes(label))
  assert.ok(row >= 0, `Fullscreen label '${label}' must be painted:\n${viewport.join('\n')}`)
  const column = viewport[row]!.indexOf(label)
  assert.ok(column >= 0)
  vt.sendInput(`\x1b[<0;${column + 1};${row + 1}M`)
  vt.sendInput(`\x1b[<0;${column + 1};${row + 1}m`)
}

test('question: Regular/Main keeps the keyboard hint without painting a mouse action row', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }, { label: 'B' }] },
  ])
  void answers.catch(() => {})
  await vt.waitForRender()
  let view = vt.getViewport()
  assert.ok(view.some(line => line.includes('Review')), `Regular/Main keeps the Review stage label:\n${view.join('\n')}`)
  assert.ok(view.some(line => line.includes('↑↓ select') && line.includes('esc cancel')),
    `Regular/Main retains the legacy keyboard hint:\n${view.join('\n')}`)
  assert.ok(!view.some(line => line.includes('Skip [→]') || line.includes('Continue [→]') || line.includes('Cancel [Esc]')),
    `Regular/Main must not paint the mouse action row:\n${view.join('\n')}`)

  vt.sendInput('\x1b')
  await vt.waitForRender()
  await assert.rejects(answers, /question flow cancelled/u)
  app.stop()
})

test('question: Fullscreen SGR Submit resolves the original answer Promise once', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  let settlements = 0
  const answers = app.askQuestions([
    { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: 'Choose a deployment', options: [{ label: 'C' }] },
  ]).then(value => { settlements += 1; return value })

  await vt.waitForRender()
  clickFullscreenLabel(vt, '[1] A')
  await vt.waitForRender()
  clickFullscreenLabel(vt, '[1] C')
  await vt.waitForRender()
  const review = vt.getViewport()
  assert.ok(review.some(line => line.includes('Review your answer before submit')))
  assert.ok(review.some(line => line.includes('✓ Review')), `the final top tab must read Review:\n${review.join('\n')}`)
  assert.ok(review.some(line => line.includes('Submit [Enter]')), `Submit must remain in the bottom action row:\n${review.join('\n')}`)
  assert.ok(!review.some(line => line.includes('← back · ↵ submit · esc cancel')),
    `fullscreen actions replace the keyboard hint instead of adding a second row:\n${review.join('\n')}`)
  clickFullscreenLabel(vt, 'Submit [Enter]')

  assert.deepEqual(await answers, [
    { id: 'q1', selected: ['A'] },
    { id: 'q2', selected: ['C'] },
  ])
  assert.equal(settlements, 1)
  assert.equal(app.focusSeatForTest(), 'editor', 'the question seat returns to the original editor')
  app.stop()
})

test('question: Fullscreen Review Cancel rejects the original Request without answering', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }] },
  ])
  void answers.catch(() => {})
  await vt.waitForRender()
  clickFullscreenLabel(vt, '[1] A')
  await vt.waitForRender()
  clickFullscreenLabel(vt, 'Cancel [Esc]')
  await assert.rejects(answers, /question flow cancelled/u)
  assert.equal(app.focusSeatForTest(), 'editor', 'cancel restores the original editor seat')
  app.stop()
})

test('question: Fullscreen frame border and padding presses cannot transfer to Cancel on release', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  let settled = false
  const answers = app.askQuestions([
    { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }] },
  ]).then(value => { settled = true; return value })
  void answers.catch(() => {})
  await vt.waitForRender()

  const cancelLocation = (viewport: string[]): { row: number; column: number } => {
    const row = viewport.findIndex(line => line.includes('Cancel [Esc]'))
    assert.ok(row >= 0, `Cancel must be painted before the probe:\n${viewport.join('\n')}`)
    const column = viewport[row]!.indexOf('Cancel [Esc]')
    assert.ok(column >= 0)
    return { row, column }
  }
  const sendMouse = (kind: 'press' | 'release', column: number, row: number): void => {
    const suffix = kind === 'press' ? 'M' : 'm'
    vt.sendInput(`\x1b[<0;${column + 1};${row + 1}${suffix}`)
  }

  for (const target of ['border', 'padding'] as const) {
    const before = vt.getViewport()
    const { row } = cancelLocation(before)
    const leftBorder = before[row]!.indexOf('│')
    assert.ok(leftBorder >= 0, `the Question frame border must be visible:\n${before.join('\n')}`)
    const column = target === 'border' ? leftBorder : leftBorder + 1
    if (target === 'padding') {
      assert.equal(before[row]![column], ' ', `the press target must be Frame padding:\n${before[row]}`)
    }
    sendMouse('press', column, row)
    await vt.waitForRender()

    // Resolve the release cell from the current viewport, not the press frame.
    const afterPress = vt.getViewport()
    const release = cancelLocation(afterPress)
    sendMouse('release', release.column, release.row)
    await vt.waitForRender()
    const view = vt.getViewport()
    assert.ok(view.some(line => line.includes('Choose a route')), `${target} press must not close the Question:\n${view.join('\n')}`)
    assert.equal(settled, false, `${target} press released over Cancel must not settle the flow`)
  }

  vt.sendInput('\x1b')
  await vt.waitForRender()
  await assert.rejects(answers, /question flow cancelled/u)
  app.stop()
})

test('question: press Q1 option → keyboard advance → release same cell must not activate Q2 (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'q1', question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: 'Q2', options: [{ label: 'C' }, { label: 'D' }] },
  ])
  await vt.waitForRender()
  // Q1: option A on some row.
  const view = vt.getViewport()
  const rowA = view.findIndex(line => line.includes('[1] A'))
  assert.ok(rowA >= 0, `option A missing:\n${view.join('\n')}`)
  // Press option A (no release yet): the press-time identity is Q1/A.
  vt.sendInput(`\x1b[<0;9;${rowA + 1}M`)
  await vt.waitForRender()
  // Keyboard Enter advances to Q2.
  vt.sendInput('\r')
  await vt.waitForRender()
  // Q2: option C now occupies the same physical row.
  const after = vt.getViewport()
  assert.ok((after[rowA] ?? '').includes('[1] C'), `option C must occupy the pressed row:\n${after.join('\n')}`)
  // Release on the SAME cell: the synthesized click must NOT activate C
  // (press identity Q1/A ≠ current identity Q2/C).
  vt.sendInput(`\x1b[<0;9;${rowA + 1}m`)
  await vt.waitForRender()
  // Q2 must not be answered: the flow stays on Q2 (not advanced to submit).
  const final = vt.getViewport()
  assert.ok(final.some(line => line.includes('?  Q2')), `the flow must still be on Q2:\n${final.join('\n')}`)
  // stop() cancels the still-open flow: consume the rejection.
  answers.catch(() => {})
  app.stop()
})

test('question: a queued flow cannot consume the previous flow press (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers1 = app.askQuestions([
    { id: 'q1', question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
  ])
  const answers2 = app.askQuestions([
    { id: 'q1', question: 'Q1', options: [{ label: 'C' }, { label: 'D' }] },
  ])
  await vt.waitForRender()
  // F1: option A on some row. Press it (no release): the press-time
  // identity belongs to F1's flow instance.
  const view = vt.getViewport()
  const rowA = view.findIndex(line => line.includes('[1] A'))
  assert.ok(rowA >= 0, `option A missing:\n${view.join('\n')}`)
  vt.sendInput(`\x1b[<0;9;${rowA + 1}M`)
  await vt.waitForRender()
  // Keyboard completes F1: Enter confirms A, Enter submits the review.
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  // F2 (queued, same question id) takes over: option C on the same row.
  const after = vt.getViewport()
  assert.ok((after[rowA] ?? '').includes('[1] C'), `option C must occupy the pressed row:\n${after.join('\n')}`)
  // Release on the SAME cell: F2 must NOT consume F1's press (the
  // gesture object belongs to F1's flow instance).
  vt.sendInput(`\x1b[<0;9;${rowA + 1}m`)
  await vt.waitForRender()
  // F2 must not be answered: the flow stays on F2's Q1.
  const final = vt.getViewport()
  assert.ok(final.some(line => line.includes('?  Q1')), `the flow must still be on F2's Q1:\n${final.join('\n')}`)
  answers1.catch(() => {})
  answers2.catch(() => {})
  app.stop()
})

test('question: a queued same-id flow cannot consume a stale Review Submit release', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers1 = app.askQuestions([
    { id: 'same', question: 'Confirm?', options: [{ label: 'A' }] },
  ])
  const answers2 = app.askQuestions([
    { id: 'same', question: 'Confirm?', options: [{ label: 'A' }] },
  ])
  void answers1.catch(() => {})
  void answers2.catch(() => {})
  await vt.waitForRender()
  clickFullscreenLabel(vt, '[1] A')
  await vt.waitForRender()

  let view = vt.getViewport()
  const submitRow = view.findIndex(line => line.includes('Submit [Enter]'))
  assert.ok(submitRow >= 0, `the first flow must reach Review before the press:\n${view.join('\n')}`)
  const submitColumn = view[submitRow]!.indexOf('Submit [Enter]')
  assert.ok(submitColumn >= 0)
  vt.sendInput(`\x1b[<0;${submitColumn + 1};${submitRow + 1}M`)
  await vt.waitForRender()

  vt.sendInput('\r') // keyboard Submit hands the seat to the queued flow
  await vt.waitForRender()
  assert.deepEqual(await answers1, [{ id: 'same', selected: ['A'] }])
  vt.sendInput('\r') // answer the queued same-id question and reach Review
  await vt.waitForRender()
  view = vt.getViewport()
  const nextSubmitRow = view.findIndex(line => line.includes('Submit [Enter]'))
  assert.equal(nextSubmitRow, submitRow, `the queued Review action must occupy the pressed row:\n${view.join('\n')}`)
  const nextSubmitColumn = view[nextSubmitRow]!.indexOf('Submit [Enter]')
  assert.equal(nextSubmitColumn, submitColumn, `the queued Review action must occupy the pressed span:\n${view.join('\n')}`)

  vt.sendInput(`\x1b[<0;${submitColumn + 1};${submitRow + 1}m`)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.some(line => line.includes('Review your answer before submit')),
    `the old flow's press must not Submit the queued flow:\n${view.join('\n')}`)
  assert.ok(view.some(line => line.includes('✓ Review')), `the queued flow remains in Review:\n${view.join('\n')}`)

  vt.sendInput('\r') // the queued Review remains open and can submit normally
  await vt.waitForRender()
  assert.deepEqual(await answers2, [{ id: 'same', selected: ['A'] }])
  app.stop()
})

test('question: a press cannot transfer to the next question with a duplicate id (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'same', question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'same', question: 'Q2', options: [{ label: 'C' }, { label: 'D' }] },
  ])
  await vt.waitForRender()
  // Q1: option A on some row. Press it (no release): the press-time
  // identity is Q1's question INDEX + option A.
  const view = vt.getViewport()
  const rowA = view.findIndex(line => line.includes('[1] A'))
  assert.ok(rowA >= 0, `option A missing:\n${view.join('\n')}`)
  vt.sendInput(`\x1b[<0;9;${rowA + 1}M`)
  await vt.waitForRender()
  // Keyboard Enter confirms A and advances to Q2 (same caller id).
  vt.sendInput('\r')
  await vt.waitForRender()
  // Q2: option C now occupies the same physical row.
  const after = vt.getViewport()
  assert.ok((after[rowA] ?? '').includes('[1] C'), `option C must occupy the pressed row:\n${after.join('\n')}`)
  // Release on the SAME cell: the press from Q1 must NOT activate Q2's C
  // (the question INDEX changed even though the caller id is duplicated).
  vt.sendInput(`\x1b[<0;9;${rowA + 1}m`)
  await vt.waitForRender()
  // Q2 must not be answered: the flow stays on Q2.
  const final = vt.getViewport()
  assert.ok(final.some(line => line.includes('?  Q2')), `the flow must still be on Q2:\n${final.join('\n')}`)
  answers.catch(() => {})
  app.stop()
})

test('question: Esc between press and release cannot re-enter the free-text edit (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'q1', question: 'Type your answer' },
  ])
  await vt.waitForRender()
  // Enter the free-text edit.
  vt.sendInput('h')
  await vt.waitForRender()
  const view = vt.getViewport()
  const pinnedRow = view.findIndex(line => line.includes('h') && !line.includes('dsh'))
  assert.ok(pinnedRow >= 0, `pinned input row missing:\n${view.join('\n')}`)
  // ONE continuous batch: press the input row, Esc (exits the edit),
  // release the same cell — all before the next repaint. The stale
  // edit-state press must NOT re-enter the edit.
  vt.sendInput(`\x1b[<0;3;${pinnedRow + 1}M`)
  vt.sendInput('\x1b')
  vt.sendInput(`\x1b[<0;3;${pinnedRow + 1}m`)
  await vt.waitForRender()
  // The flow must stay in optionless navigation state, whose fullscreen
  // action row exposes Edit and Cancel instead of the keyboard hint.
  const final = vt.getViewport()
  assert.ok(final.some(line => line.includes('Edit [Enter]')), `the flow must stay in the navigation state:\n${final.join('\n')}`)
  assert.ok(final.some(line => line.includes('Cancel [Esc]')), `navigation must retain its flow cancellation:\n${final.join('\n')}`)
  assert.ok(!final.some(line => line.includes('Leave edit [Esc]')), 'the release must not re-enter the edit')
  answers.catch(() => {})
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

test('a client-local queued echo alone never gets the parked-queue explanation', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setPendingInputPresentation({
    queued: [{ id: 'req-local', rpcId: 'req-local', text: 'not yet acknowledged', mode: 'followup', local: true }],
    tail: [],
    running: false,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ not yet acknowledged'), `the local echo must stay visible:\n${view}`)
  assert.ok(!view.includes('waiting for the next prompt'), `a local-only echo is not Host-acked parked work:\n${view}`)
})

// ── PR2 composer submission hold (renderer contract) ───────────────────────
// The fork Editor keeps the exact submitted document until the Host acceptance;
// the host input ladder, the public disableSubmit contract and the programmatic
// mutator fences are the ONE freeze. (Owned here with TuiApp: the product lane's
// Windows argv budget forbids one more test file.)


interface HoldMount {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly submitted: Array<{ text: string; request: string }>
  readonly steered: string[]
  readonly admissions: Array<{ text: string; request: string }>
  /** Answers `beginComposerSubmission`; default `'legacy'`. */
  admit(text: string, request: string): 'held' | 'legacy' | 'refused'
}

function startHoldApp(): HoldMount {
  const vt = new VirtualTerminal(100, 24)
  const submitted: Array<{ text: string; request: string }> = []
  const steered: string[] = []
  const admissions: Array<{ text: string; request: string }> = []
  const mount: HoldMount = {
    vt,
    app: undefined as unknown as TuiApp,
    submitted,
    steered,
    admissions,
    admit: () => 'legacy',
  }
  const app = new TuiApp(vt, {
    onSubmit: (text, request) => { submitted.push({ text, request }) },
    onSteer: (text) => { steered.push(text) },
    onExit: () => {},
    onCancel: () => {},
    beginComposerSubmission: (text, request) => {
      admissions.push({ text, request })
      return mount.admit(text, request)
    },
  })
  app.start()
  startedApps.add(app)
  ;(mount as { app: TuiApp }).app = app
  return mount
}

async function typeHold(vt: VirtualTerminal, data: string): Promise<void> {
  vt.sendInput(data)
  await vt.waitForRender()
}

test('PR2: a held Enter keeps the document, freezes editing and never fires onSubmit', async () => {
  const h = startHoldApp()
  let holds = 0
  h.admit = (text) => {
    holds += 1
    h.app.holdSubmission(`attempt-${holds}`)
    return 'held'
  }
  await typeHold(h.vt, 'held prompt')
  await typeHold(h.vt, '\r')
  assert.equal(h.admissions.length, 1, 'the fork submit went through the ONE admission')
  assert.deepEqual(h.admissions[0]?.text, 'held prompt')
  assert.deepEqual(h.submitted, [], 'a held line is dispatched by the application, never by onSubmit')
  assert.equal(h.app.getDraft(), 'held prompt', 'the fork kept the exact submitted document')
  // Typing into the frozen composer changes nothing.
  await typeHold(h.vt, 'X')
  assert.equal(h.app.getDraft(), 'held prompt', 'the held document is read-only')
  // A repeated Enter is consumed: no second admission, no submission.
  await typeHold(h.vt, '\r')
  assert.equal(h.admissions.length, 1, 'a repeated Enter is a no-op while sending')
  assert.deepEqual(h.submitted, [])
  // The accepted settlement clears the committed draft exactly once.
  h.app.settleSubmission('attempt-1', 'accepted')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'only the Host acceptance clears the draft')
})

test('PR2: a refusal unlocks the editor with the draft intact and editable', async () => {
  const h = startHoldApp()
  h.admit = () => {
    h.app.holdSubmission('attempt-refuse')
    return 'held'
  }
  await typeHold(h.vt, 'keep me')
  await typeHold(h.vt, '\r')
  assert.equal(h.app.getDraft(), 'keep me')
  h.app.settleSubmission('attempt-refuse', 'not-accepted')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'keep me', 'the refused draft is never cleared')
  await typeHold(h.vt, '!')
  assert.equal(h.app.getDraft(), 'keep me!', 'the editor is editable again (no restore duplicated the text)')
})

test('PR2: a programmatic insertion cannot mutate the held document', async () => {
  const h = startHoldApp()
  h.admit = () => {
    h.app.holdSubmission('attempt-insert')
    return 'held'
  }
  await typeHold(h.vt, 'original')
  await typeHold(h.vt, '\r')
  assert.equal(h.app.getDraft(), 'original')
  h.app.insertIntoEditor(' UNSENT')
  assert.equal(h.app.getDraft(), 'original', 'a held composer refuses programmatic insertion')
  h.app.setEditorText('replacement')
  assert.equal(h.app.getDraft(), 'original', 'and programmatic replacement too')
  h.app.settleSubmission('attempt-insert', 'accepted')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'the accepted settlement clears the ORIGINAL document only')
})

test('PR2: a legacy verdict keeps the pre-PR2 clear-then-submit ordering', async () => {
  const h = startHoldApp()
  await typeHold(h.vt, '/status')
  await typeHold(h.vt, '\r')
  assert.deepEqual(h.submitted, [{ text: '/status', request: 'enter' }],
    'a legacy line reaches onSubmit exactly as before')
  assert.equal(h.app.getDraft(), '', 'the legacy path cleared the draft before dispatching')
})

test('PR2: a refused verdict neither clears nor dispatches', async () => {
  const h = startHoldApp()
  h.admit = () => 'refused'
  await typeHold(h.vt, 'ignored')
  await typeHold(h.vt, '\r')
  assert.deepEqual(h.submitted, [])
  assert.equal(h.app.getDraft(), 'ignored', 'the draft is preserved by a refused gesture')
})

test('PR2: the Ctrl+S steer gesture shares the admission and the freeze', async () => {
  const h = startHoldApp()
  h.admit = (_text, request) => {
    if (request !== 'steer') return 'legacy'
    h.app.holdSubmission('attempt-steer')
    return 'held'
  }
  await typeHold(h.vt, 'steer me')
  const dispatched = (h.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  assert.equal(dispatched, true)
  assert.equal(h.admissions.at(-1)?.request, 'steer', 'the steer gesture used the ONE admission')
  assert.deepEqual(h.steered, [], 'a held steer is dispatched by the application, never re-dispatched')
  assert.equal(h.app.getDraft(), 'steer me', 'the steered draft stays frozen until acceptance')
  h.app.settleSubmission('attempt-steer', 'accepted')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '')
})

// ── PR2/F1/F2: the hold owns every draft/publication entry point ───────────

test('PR2: Ctrl+G during a held submission never starts the external editor', async () => {
  const vt = new VirtualTerminal(100, 24)
  const launches: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    openExternalEditor: async (draft) => { launches.push(draft); return draft },
    runOwned: ownedTaskEntry(),
  })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('held draft')
    app.holdSubmission('attempt-editor')
    await vt.waitForRender()
    vt.sendInput('\x07') // Ctrl+G
    await vt.waitForRender()
    assert.deepEqual(launches, [], 'a held composer never hands its document to $EDITOR')
    assert.equal(app.getDraft(), 'held draft', 'the submitted document is untouched')
    // The Host acceptance releases the hold; the editor entry works again.
    app.settleSubmission('attempt-editor', 'accepted')
    await vt.waitForRender()
    app.setDraft('next draft')
    vt.sendInput('\x07')
    await vt.waitForRender()
    assert.deepEqual(launches, ['next draft'], 'after the acceptance the external editor runs normally')
  } finally {
    app.stop()
  }
})

test('PR2: a settlement while the external editor is open releases the hold and discards the stale write-back', async () => {
  const vt = new VirtualTerminal(100, 24)
  let releaseEditor!: () => void
  const editorGate = new Promise<void>(resolve => { releaseEditor = resolve })
  let editorOpened!: () => void
  const opened = new Promise<void>(resolve => { editorOpened = resolve })
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    openExternalEditor: async () => {
      editorOpened()
      await editorGate
      return 'external rewrite'
    },
    runOwned: ownedTaskEntry(),
  })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('draft in editor')
    vt.sendInput('\x07') // Ctrl+G: the editor opens over a TEMPORARILY suspended surface
    await opened
    // The symmetric path: the attempt settles while the editor holds the tty.
    // The renderer must still release its hold (a temporary suspension is not
    // a stop) …
    app.holdSubmission('attempt-during-flight')
    app.settleSubmission('attempt-during-flight', 'accepted')
    releaseEditor()
    await vt.waitForRender()
    // … and the stale editor result must not be written back into the
    // settled/cleared composer.
    assert.equal(app.getDraft(), '', 'the stale external write-back is discarded')
    // The editor is usable again (no permanent lock): a fresh ordinary
    // submission works end to end.
    app.setDraft('after resumption')
    await vt.waitForRender()
    vt.sendInput('typed') // editable again — the input lock died with the hold
    await vt.waitForRender()
    assert.ok(app.getDraft().includes('typed'), 'the composer accepts typing again after the resumption')
  } finally {
    app.stop()
  }
})

test('PR2: Ctrl+V during a held submission never probes the clipboard', async () => {
  const vt = new VirtualTerminal(100, 24)
  let pastes = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onClipboardPaste: () => { pastes += 1 },
  })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('held')
    app.holdSubmission('attempt-paste')
    await vt.waitForRender()
    vt.sendInput('\x16') // Ctrl+V
    await vt.waitForRender()
    assert.equal(pastes, 0, 'a held composer consumes Ctrl+V without probing the clipboard')
    app.settleSubmission('attempt-paste', 'not-accepted')
    vt.sendInput('\x16')
    await vt.waitForRender()
    assert.equal(pastes, 1, 'after the release the paste intent runs again')
  } finally {
    app.stop()
  }
})

// ── PR2/F4: every remaining draft writer shares the ONE admission ──────────

test('PR2: a fullscreen right-click paste is dropped while the composer is held', async () => {
  const vt = new VirtualTerminal(100, 24)
  let releaseRead!: () => void
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
  }, {
    readClipboardText: () => gate.then(() => 'pasted text'),
  })
  app.start()
  startedApps.add(app)
  try {
    app.setFullscreen(true)
    await vt.waitForRender()
    app.setDraft('held right-click target')
    // The right-click paste intent starts while the composer is editable …
    vt.sendInput('\x1b[<2;10;10M')
    vt.sendInput('\x1b[<2;10;10m')
    await vt.waitForRender()
    // … the submission hold begins before the clipboard read settles …
    app.holdSubmission('attempt-rightclick')
    releaseRead()
    await vt.waitForRender()
    await new Promise(resolve => setImmediate(resolve))
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'held right-click target',
      'the synthetic bracketed paste never reaches the held document')
    // After the release the same paste path works again (the gate is one-shot:
    // assert through a fresh read).
    app.settleSubmission('attempt-rightclick', 'not-accepted')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'held right-click target')
  } finally {
    app.stop()
    app.setFullscreen(false)
  }
})

test('PR2: the advanced extension editor controls refuse writes while held', () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('extension base draft')
    const controls = app.advancedEditorControlsForTest()
    app.holdSubmission('attempt-extension')
    controls.setEditorText('extension rewrite')
    controls.insertEditorText(' inserted')
    controls.pasteToEditor(' pasted')
    assert.equal(app.getDraft(), 'extension base draft',
      'no advanced editor control may mutate a held composer')
    app.settleSubmission('attempt-extension', 'accepted')
    assert.equal(app.getDraft(), '', 'the accepted settlement clears the submitted document')
    controls.setEditorText('after acceptance')
    assert.equal(app.getDraft(), 'after acceptance', 'the controls work again once released')
  } finally {
    app.stop()
  }
})

test('PR2/F5: a settlement while stopped completes the hold; start() leaves no stranded lock', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('settle while stopped')
    app.holdSubmission('attempt-stopped')
    app.stop()
    // The Host acceptance lands while the surface is stopped: the LOGICAL
    // settlement must complete (hold released) even though the stopped screen
    // is never cleared or repainted — the document stays as inert state,
    // exactly like the remote teardown contract.
    app.settleSubmission('attempt-stopped', 'accepted')
    app.start()
    await vt.waitForRender()
    // RFL009: the accepted clear itself is deferred to the restart — the
    // stopped screen was never repainted, but the FIRST post-restart frame
    // shows a CLEARED composer (the accepted document is not a live draft
    // that a fresh Enter could resubmit).
    assert.equal(app.getDraft(), '',
      'the accepted-while-stopped document is cleared at the restart, never resubmittable')
    vt.sendInput('fresh after restart')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'fresh after restart',
      'the restarted editor accepts input — no stale submit lock')
    app.holdSubmission('attempt-after-restart')
    app.settleSubmission('attempt-after-restart', 'not-accepted')
    assert.equal(app.getDraft(), 'fresh after restart',
      'a rejection after the restart keeps the live draft')
  } finally {
    app.stop()
  }
})

test('PR2-A: the process recall commits an accepted-while-stopped input exactly once and never a refusal', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('stopped accepted input')
    app.holdSubmission('attempt-a')
    app.stop()
    // The Host acceptance lands while the surface is stopped: the LOGICAL
    // process-memory commit is not a physical effect, so it happens now.
    app.settleSubmission('attempt-a', 'accepted')
    assert.deepEqual([...recall.snapshot()], ['stopped accepted input'],
      'the accepted-while-stopped input is recalled from the process memory immediately')
    app.start()
    await vt.waitForRender()
    assert.deepEqual([...recall.snapshot()], ['stopped accepted input'],
      'the re-presentation mirrors the snapshot and never records the input twice')
    assert.equal(app.getDraft(), '', 'the deferred accepted clear ran once')

    // A refusal while stopped records nothing and keeps its retained draft.
    app.setDraft('stopped refused input')
    app.holdSubmission('attempt-b')
    app.stop()
    app.settleSubmission('attempt-b', 'not-accepted')
    app.start()
    await vt.waitForRender()
    assert.deepEqual([...recall.snapshot()], ['stopped accepted input'], 'a refusal is never recalled')
    assert.equal(app.getDraft(), 'stopped refused input', 'the refused draft stays live')

    // A late settlement of the already-retired attempt cannot record again.
    app.settleSubmission('attempt-a', 'accepted')
    assert.deepEqual([...recall.snapshot()], ['stopped accepted input'],
      'a retired attempt never records a second occurrence')

    // The real ↑ sink reads the process memory through the editor mirror.
    app.setDraft('')
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'stopped accepted input', '↑ recalls the process memory')
  } finally {
    app.stop()
  }
})

test('PR2-C: the Host seed and an official rpcId merge through the real editor mirror and reseat', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  const scope = { carrier: { connection: {}, binding: {} }, sessionId: 'session-a' }
  recall.bindScope(scope)
  recall.applySeed([
    { messageId: 'host-1', rpcId: 'rpc-1', text: 'Host newest' },
    { messageId: 'host-2', text: 'Host older' },
  ], 'session-a')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    assert.deepEqual([...app.getInputHistory()], ['Host newest', 'Host older'],
      'the mount mirrors the current Host-seeded scope')

    // The REAL accepted settlement carries the official rpcId: the matching
    // Host row is replaced by the local original text, once.
    app.setDraft('Local original')
    app.holdSubmission('attempt-seed')
    app.settleSubmission('attempt-seed', 'accepted', 'rpc-1')
    assert.deepEqual([...recall.snapshot()], ['Local original', 'Host older'])
    assert.deepEqual([...app.getInputHistory()], ['Local original', 'Host older'])
    assert.equal(app.getDraft(), '', 'the accepted settlement cleared the draft once')

    // The REAL ↑ sink must consume the rebuilt mirror BEFORE any later seed:
    // the local original is newest, then the older Host row. The replaced Host
    // projection must not survive in the editor and duplicate itself.
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'Local original', 'the accepted local original is the first ↑')
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'Host older',
      'the replaced Host projection is gone; the next ↑ is the older Host row')
    app.setDraft('')

    // A late async same-scope seed re-projects the authority into the real
    // ↑ sink; no Client file and no duplicated Host row is involved.
    recall.applySeed([
      { messageId: 'host-1', rpcId: 'rpc-1', text: 'Host newest' },
      { messageId: 'host-2', text: 'Host older' },
      { messageId: 'host-3', text: 'Host after reseed' },
    ], 'session-a')
    app.reseedInputRecall()
    await vt.waitForRender()
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'Local original', 'the local accepted occurrence is the newest')
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'Host after reseed',
      'repeated ↑ reaches the newly seeded Host row: the reseat rebuilt the real editor mirror')
  } finally {
    app.stop()
  }
})

test('a late borrowed Directory source repaints the quiet cue without user input', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: 'session-a' })
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    await vt.waitForRender()
    assert.ok(!vt.getViewport().join('\n').includes('↑↓ Directory history'))
    recall.applyDirectory([
      { sessionId: 'peer', messageId: 'm1', firstEventSeq: 1, text: 'borrowed prompt' },
    ], 'session-a', '/repo/host')
    app.reseedInputRecall()
    await vt.waitForRender()
    assert.ok(vt.getViewport().join('\n').includes('↑↓ Directory history'),
      'the async source-only placeholder change requests its own repaint')
  } finally {
    app.stop()
  }
})

test('borrowed Directory recall paints the quiet cue and same-owner revocation restores the exact browse draft', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: 'session-a' })
  recall.applyDirectory([
    { sessionId: 'peer', messageId: 'm1', firstEventSeq: 1, text: 'borrowed prompt' },
  ], 'session-a', '/repo/host')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    await vt.waitForRender()
    assert.ok(vt.getViewport().join('\n').includes('↑↓ Directory history'), 'the real Composer paints the borrowed source cue')
    app.setDraft('prior draft')
    assert.deepEqual([...app.getInputHistory()], ['borrowed prompt'], 'the mount mirrors the borrowed projection')
    vt.sendInput('\x1b[H')
    await vt.waitForRender()
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'borrowed prompt', 'the real ↑ sink recalls the borrowed row')

    recall.revokeDirectory()
    app.reseedInputRecall()
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'prior draft', 'same-owner source revocation restores the pre-browse draft')
    assert.ok(!vt.getViewport().join('\n').includes('↑↓ Directory history'), 'the cue disappears with the borrowed pool')
    assert.equal(recall.takeReseedNeeded(), true, 'an empty owner requests the Session-only reseed after borrowed input disappears')
    assert.equal(recall.takeReseedNeeded(), false, 'the request is consumed once')
  } finally {
    app.stop()
  }
})

test('a local-command acceptance keeps blank proof while a true Host acceptance revokes it', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: 'session-a' })
  recall.applyDirectory([], 'session-a', '/repo/host')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('/local')
    app.holdSubmission('local-command')
    app.settleSubmission('local-command', 'accepted', undefined, false)
    assert.deepEqual(recall.directoryPreference(), { sessionId: 'session-a', cwd: '/repo/host' },
      'the local command handover is not Host acceptance')

    app.setDraft('true Host input')
    app.holdSubmission('host-input')
    app.settleSubmission('host-input', 'accepted')
    assert.equal(recall.directoryPreference(), undefined, 'true Host acceptance revokes the blank preference')
    assert.deepEqual([...recall.snapshot()], ['true Host input', '/local'])
  } finally {
    app.stop()
  }
})

test('PR2-C: a legacy recorded input evicts an older root candidate from the editor ↑ sink too', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: 'session-a' })
  // The bounded candidate window is full: 99 identical display rows plus one
  // older distinct B. The visible projection is [A, B], but the editor must
  // never keep an independently unshifted B after the root evicts it.
  recall.applySeed([
    ...Array.from({ length: 99 }, (_value, index) => ({
      messageId: `a-${String(index)}`,
      text: 'A',
    })),
    { messageId: 'b', text: 'B' },
  ], 'session-a')
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => { submitted.push(text) },
    onExit: () => {},
  }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    assert.deepEqual([...app.getInputHistory()], ['A', 'B'],
      'the bounded root starts with the visible A/B projection')
    // A REAL legacy Enter (not the accepted-hold settlement): the root records C
    // without an official rpcId and evicts the oldest candidate B.
    vt.sendInput('C')
    await vt.waitForRender()
    vt.sendInput('\r')
    await vt.waitForRender()
    assert.deepEqual(submitted, ['C'])
    assert.deepEqual([...app.getInputHistory()], ['C', 'A'],
      'the root window evicted B when the 101st candidate arrived')
    const recalled: string[] = []
    for (let index = 0; index < 3; index += 1) {
      vt.sendInput('\x1b[A')
      await vt.waitForRender()
      recalled.push(app.getDraft())
    }
    assert.equal(recalled[0], 'C', 'the real ↑ sink starts at the new legacy input')
    assert.equal(recalled[1], 'A', 'the next ↑ reaches the remaining root row')
    assert.notEqual(recalled[2], 'B',
      'the editor mirror was rebuilt from the root, so the evicted B is unreachable')
  } finally {
    app.stop()
  }
})

test('PR2-A: a legacy steer draft is recalled once and an empty queue sweep records nothing', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  const steered: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSteer: (text) => { steered.push(text) },
  }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('steer this recall draft')
    vt.sendInput('\x13')
    await vt.waitForRender()
    assert.deepEqual(steered, ['steer this recall draft'], 'the legacy steer dispatch is unchanged')
    assert.deepEqual([...recall.snapshot()], ['steer this recall draft'],
      'a real non-empty steer draft is a recalled user input')
    assert.equal(app.getDraft(), '', 'the steer clear is unchanged')
    // An EMPTY steer sweeps the queue and delivers no draft: nothing to record.
    vt.sendInput('\x13')
    await vt.waitForRender()
    assert.deepEqual([...recall.snapshot()], ['steer this recall draft'],
      'an empty queue sweep never fabricates a recall entry')
  } finally {
    app.stop()
  }
})

test('PR2/R5-1: a deferred restore parked by a stop window is replayed at the restart', async () => {
  const vt = new VirtualTerminal(100, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => { submitted.push(text) },
    onExit: () => {},
  })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('B across the stop')
    app.holdSubmission('attempt-r5')
    // The settlement arrives while the surface is STOPPED: the logical release
    // runs (the hold clears), but the parked deferred restore cannot be
    // written yet.
    app.stop()
    app.settleSubmission('attempt-r5', 'accepted')
    app.start()
    await vt.waitForRender()
    assert.equal(app.getDraft(), '', 'the deferred accepted clear completed at the restart')
    // The renderer asked the owner to replay any parked obligation: nothing
    // was lost, nothing was duplicated, and the composer is editable.
    vt.sendInput('fresh input')
    await vt.waitForRender()
    assert.ok(app.getDraft().includes('fresh input'), 'the restarted composer is writable')
  } finally {
    app.stop()
  }
})

test('PR2/R5-1: the restart replays a parked restore after a rejected stopped settlement', async () => {
  const vt = new VirtualTerminal(100, 24)
  let replays = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onDeferredDraftRestore: () => { replays += 1 },
  })
  app.start()
  startedApps.add(app)
  try {
    const baseline = replays // the initial start also asks (an empty queue is a no-op)
    app.setDraft('B rejected while stopped')
    app.holdSubmission('attempt-r5-rej')
    app.stop()
    app.settleSubmission('attempt-r5-rej', 'not-accepted')
    app.start()
    await vt.waitForRender()
    assert.equal(replays, baseline + 1,
      'the re-presentation asked the owner to replay even without a deferred accepted clear')
    assert.equal(app.getDraft(), 'B rejected while stopped', 'the retained draft stayed')
    // A second stop/start cycle asks exactly once more (the owner is idempotent).
    app.stop()
    app.start()
    await vt.waitForRender()
    assert.equal(replays, baseline + 2, 'each re-presentation asks exactly once')
  } finally {
    app.stop()
  }
})

test('PR2/F5: a rejection while stopped unlocks the composer on start()', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('refused while stopped')
    app.holdSubmission('attempt-refused-stopped')
    app.stop()
    app.settleSubmission('attempt-refused-stopped', 'not-accepted')
    app.start()
    await vt.waitForRender()
    vt.sendInput('+refused')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'refused while stopped+refused',
      'a refusal settled while stopped still unlocks the editor for the restart')
  } finally {
    app.stop()
  }
})

test('working Ctrl+C during a hold cancels activity without clearing the submitted draft', async () => {
  const vt = new VirtualTerminal(100, 24)
  let cancels = 0
  let exits = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => { exits += 1 },
    onCancel: () => { cancels += 1 },
    sessionActivity: () => 'working',
  })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('held through ctrl+c')
    app.holdSubmission('attempt-ctrlc')
    await vt.waitForRender()
    vt.sendInput('\x03') // Ctrl+C — pi-parity clear-then-confirm key
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'held through ctrl+c',
      'the pre-acceptance document survives Ctrl+C (cancel-activity only)')
    assert.equal(cancels, 1)
    assert.equal(exits, 0)
    app.settleSubmission('attempt-ctrlc', 'accepted')
    await vt.waitForRender()
    assert.equal(app.getDraft(), '', 'the acceptance still clears the document')
  } finally {
    app.stop()
  }
})

test('PR2/RFL008: a replacement editor cannot mutate the held document', async () => {
  const vt = new VirtualTerminal(100, 24)
  const { EditorRegistry } = await import('../../src/extension/internal/editor-registry.ts')
  const registry = new EditorRegistry()
  let pluginText = 'held plugin base'
  let inputEvents = 0
  registry.register({
    id: 'plugin-editor',
    priority: 1,
    create: () => ({
      component: { kind: 'text', spans: [{ text: pluginText }] },
      getText: () => pluginText,
      setText: (text: string) => { pluginText = text },
      getCursor: () => 0,
      setCursor: () => {},
      // The routed SEMANTIC input channel (P1-5): the plugin owns the key
      // events it accepts. The hold gate must consume them before this hook.
      handleInput: (event: import('../../src/extension/public-types.ts').EditorInputEvent) => {
        inputEvents += 1
        if (event.kind === 'text') pluginText += event.text
        return true
      },
      dispose: () => {},
    }),
  }, 'plugin')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { editorRegistry: registry })
  app.start()
  startedApps.add(app)
  try {
    app.reconcileEditorNow()
    await vt.waitForRender()
    assert.equal(app.seatEditorForTest().id, 'plugin-editor')
    app.holdSubmission('attempt-plugin')
    await vt.waitForRender()
    const textAtHold = pluginText
    vt.sendInput('X')
    await vt.waitForRender()
    assert.equal(inputEvents, 0,
      'the replacement editor input is consumed while the composer is held')
    assert.equal(pluginText, textAtHold, `the plugin document is unchanged (${JSON.stringify(textAtHold)})`)
    app.settleSubmission('attempt-plugin', 'accepted')
    await vt.waitForRender()
    assert.equal(pluginText, '', 'the acceptance clears the LIVE plugin seat document')
    assert.equal(inputEvents, 0, 'no unsent plugin input ever entered the cleared document')
  } finally {
    app.stop()
  }
})

test('PR2/RFL011: a plugin EditorHost.replaceText cannot mutate the held document', async () => {
  const vt = new VirtualTerminal(100, 24)
  const { EditorRegistry } = await import('../../src/extension/internal/editor-registry.ts')
  const registry = new EditorRegistry()
  let pluginText = 'base'
  let host: import('../../src/extension/public-types.ts').EditorHost | undefined
  registry.register({
    id: 'plugin-editor',
    priority: 1,
    create: (editorHost) => {
      host = editorHost
      return {
        component: { kind: 'text', spans: [{ text: pluginText }] },
        getText: () => pluginText,
        setText: (text: string) => { pluginText = text },
        getCursor: () => 0,
        setCursor: () => {},
        dispose: () => {},
      }
    },
  }, 'plugin')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { editorRegistry: registry })
  app.start()
  startedApps.add(app)
  try {
    app.reconcileEditorNow()
    await vt.waitForRender()
    assert.ok(host !== undefined, 'the plugin received its EditorHost')
    app.holdSubmission('attempt-host-replace')
    await vt.waitForRender()
    host!.replaceText('new unsent extension text')
    await vt.waitForRender()
    assert.notEqual(pluginText, 'new unsent extension text',
      'the public replaceText seam refuses to write the held document')
    app.settleSubmission('attempt-host-replace', 'accepted')
    await vt.waitForRender()
    // After the release the seam is admitted again.
    host!.replaceText('post-acceptance write')
    assert.equal(pluginText, 'post-acceptance write',
      'the seam works again once the composer is released')
  } finally {
    app.stop()
  }
})

test('PR2/RFL009: an accepted-while-stopped prompt recalls exactly once after the restart', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('accepted recall witness')
    app.holdSubmission('attempt-recall-stopped')
    app.stop()
    app.settleSubmission('attempt-recall-stopped', 'accepted')
    app.start()
    await vt.waitForRender()
    assert.equal(app.getDraft(), '', 'the deferred accepted clear completed at the restart')
    // The recall row exists exactly once: ↑ recalls the accepted text.
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'accepted recall witness',
      'the accepted-while-stopped prompt recalls after the restart (deferred exactly once)')
    // And a LIVE acceptance still recalls the same way (no divergence).
    app.setDraft('live recall witness')
    await vt.waitForRender()
    app.holdSubmission('attempt-recall-live')
    app.settleSubmission('attempt-recall-live', 'accepted')
    await vt.waitForRender()
    vt.sendInput('\x1b[A')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'live recall witness', 'a live acceptance recalls identically')
  } finally {
    app.stop()
  }
})

// --- M6 UX PR1: the builtin physical Ctrl+C busy/unknown/idle rule ---

/** Start an app whose sessions report the SCRIPTED authoritative activity, and
 *  record the existing interrupt path (onCancel) beside the exit count. */
function startAppWithActivity(activity: () => ExitActivity): {
  vt: VirtualTerminal
  app: TuiApp
  submitted: string[]
  get exits(): number
  get cancels(): number
} {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  let exits = 0
  let cancels = 0
  const app = new TuiApp(vt, {
    onSubmit: (text) => { submitted.push(text) },
    onExit: () => { exits += 1 },
    onCancel: () => { cancels += 1 },
    sessionActivity: activity,
  })
  app.start()
  startedApps.add(app)
  return {
    vt,
    app,
    submitted,
    get exits() { return exits },
    get cancels() { return cancels },
  }
}

test('working Ctrl+C clears an editable draft before the next press cancels', async () => {
  const surface = startAppWithActivity(() => 'working')
  await surface.vt.waitForRender()
  surface.app.setDraft('working draft')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0, 'clearing the draft must not interrupt the running turn')
  assert.equal(surface.exits, 0)
  assert.equal(surface.app.getDraft(), '', 'the first press cleared the draft')
  assert.ok(!surface.vt.getViewport().join('\n').includes('Press Ctrl+C again to exit'))
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 1, 'the empty-draft press takes the existing cancel path once')
  assert.equal(surface.exits, 0)
})

test('unknown Ctrl+C clears a draft, then refuses to exit or cancel when empty', async () => {
  const surface = startAppWithActivity(() => 'unknown')
  await surface.vt.waitForRender()
  surface.app.setDraft('unsubmitted draft')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.app.getDraft(), '')
  assert.equal(surface.cancels, 0)
  assert.equal(surface.exits, 0)
  assert.ok(!surface.vt.getViewport().join('\n').includes('Press Ctrl+C again to exit'))
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0, 'unknown is not treated as busy')
  assert.equal(surface.exits, 0, 'unknown is never treated as idle')
  assert.match(surface.vt.getViewport().join('\n'), /running state cannot be verified/,
    'the refusal is visible')
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'a repeated unknown Ctrl+C still cannot exit')
})

test('ctrl+c while idle keeps the historical clear-then-same-key double press', async () => {
  const surface = startAppWithActivity(() => 'idle')
  await surface.vt.waitForRender()
  surface.app.setDraft('idle draft')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0, 'an idle press never cancels work')
  assert.equal(surface.exits, 0, 'the first idle press only clears + arms')
  assert.equal(surface.app.getDraft(), '', 'the historical clear-draft behavior is preserved')
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'the same key confirms the exit')
})

test('an idle arm cannot be used after the session becomes busy', async () => {
  let activity: ExitActivity = 'idle'
  const surface = startAppWithActivity(() => activity)
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03') // idle: arm
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0)
  activity = 'working'
  surface.vt.sendInput('\x03') // second press: the live state now wins
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 1, 'the second press cancels the now-working turn')
  assert.equal(surface.exits, 0, 'a stale idle arm can never confirm a busy exit')
})

test('clearing a busy draft never arms the following idle double press', async () => {
  let activity: ExitActivity = 'working'
  const surface = startAppWithActivity(() => activity)
  await surface.vt.waitForRender()
  surface.app.setDraft('working draft')
  surface.vt.sendInput('\x03') // busy: clear only
  await surface.vt.waitForRender()
  assert.equal(surface.app.getDraft(), '')
  assert.equal(surface.cancels, 0)
  activity = 'idle'
  surface.vt.sendInput('\x03') // idle: first real arm
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'the draft clear did not count as an idle arm')
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
})

test('a REMAPPED exit key keeps its ordinary double-press semantics while working', async () => {
  const surface = startAppWithActivity(() => 'working')
  await surface.vt.waitForRender()
  surface.app.applyUserKeybindings({ 'app.exit.request': 'ctrl+x' }, () => {})
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x18') // Ctrl+X — the effective exit key now
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0, 'the remapped key is never a busy cancel')
  assert.equal(surface.exits, 0, 'the first remapped press only arms')
  surface.vt.sendInput('\x18')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'the same remapped key confirms the exit intent')
})

test('ctrl+d while working still requires its own same-key confirmation', async () => {
  const surface = startAppWithActivity(() => 'working')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0, 'Ctrl+D never becomes a busy cancel')
  assert.equal(surface.exits, 0, 'the first Ctrl+D only arms')
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'the confirmed Ctrl+D reaches the exit intent')
})

test('the exit choice never stacks above a live Host approval', async () => {
  const surface = startApp()
  await surface.vt.waitForRender()
  let dismissed = 0
  const selection: ExitChoiceOption[] = []
  const pending = surface.app.showApprovalPrompt({ toolName: 'bash', reason: 'needs a shell', arguments: '{}' })
  await surface.vt.waitForRender()
  surface.app.openExitChoice({
    ...exitChoiceAsking('daemon-busy', option => { selection.push(option) }, () => { dismissed += 1 }),
  })
  await surface.vt.waitForRender()
  assert.equal(dismissed, 1, 'a real Host modal refuses the Client choice')
  assert.deepEqual(selection, [], 'withdrawal is not a decision')
  const view = surface.vt.getViewport().join('\n')
  assert.ok(!view.includes('Disconnect from dsh-pi-tui'), `the choice never paints over the modal:\n${view}`)
  surface.vt.sendInput('n')
  await surface.vt.waitForRender()
  assert.equal(await pending, 'rejected')
})

// --- M6 UX PR1: the Exit Choice physical lifecycle / real terminal budget ---

/** Start an app on an explicit terminal size (the choice is geometry-aware). */
function startSizedApp(columns: number, rows: number): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(columns, rows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

test('the exit choice survives a fullscreen screen swap and keeps its model', async () => {
  const surface = startApp()
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  assert.match(surface.vt.getViewport().join('\n'), /Keep working and disconnect/)
  surface.app.setFullscreen(true)
  await surface.vt.waitForRender()
  assert.match(surface.vt.getViewport().join('\n'), /Keep working and disconnect/,
    'the physical screen swap rebinds the seat instead of destroying the open decision')
  surface.vt.sendInput('\x1b[B')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['stop-and-disconnect'], 'the rebound seat drives the SAME model callback')
})

test('a 20-column terminal makes only Stay actable (no clipped Stop)', async () => {
  // RFL-009: a narrow real viewport must never leave a clipped destructive
  // action keyboard-reachable.
  const surface = startSizedApp(20, 24)
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  const view = surface.vt.getViewport().join('\n')
  assert.ok(!view.includes('Stop'), `no clipped Stop is painted:\n${view}`)
  assert.match(view, /Stay/u)
  surface.vt.sendInput('\x1b[B')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['stay'], 'the only actable option is Stay')
})

test('a six-row terminal keeps the risk line and only the safe Stay action', async () => {
  // Four content rows cannot host the risk line plus all three actions; the
  // destructive Stop is refused and the truthful safe path remains.
  const surface = startSizedApp(80, 6)
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  const view = surface.vt.getViewport().join('\n')
  assert.match(view, /Session is working\./u, 'the risk line survives')
  assert.match(view, /Stay in the TUI/u)
  assert.ok(!view.includes('Stop current work'), `no unhostable destructive action is painted:\n${view}`)
  surface.vt.sendInput('\x1b[B')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['stay'], 'the only actable option is Stay')
})

test('an eight-row terminal keeps the short risk line with all three actions', async () => {
  const surface = startSizedApp(80, 8)
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  const view = surface.vt.getViewport().join('\n')
  assert.match(view, /Session is working\./u, 'the compact risk line survives')
  assert.match(view, /Stop current work and disconnect/u)
  surface.vt.sendInput('\x1b[B')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['stop-and-disconnect'])
})

test('a three-row terminal offers only the Escape-Stay fallback', async () => {
  const surface = startSizedApp(80, 3)
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  const view = surface.vt.getViewport().join('\n')
  assert.ok(!view.includes('Stop current work'), `the box cannot host three actions:\n${view}`)
  assert.match(view, /Esc Stay/u)
  surface.vt.sendInput('\x1b[B')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, [], 'no action is reachable when the box cannot paint it')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['stay'], 'the safe exit path stays operable')
})

test('a preempted choice never reappears after the Host modal settles', async () => {
  // RFL-008/§3.6: a real Host Question/Approval withdraws the Client choice
  // and the choice is NEVER restored automatically afterwards.
  const surface = startApp()
  await surface.vt.waitForRender()
  let dismissed = 0
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', () => {}, () => { dismissed += 1 }))
  await surface.vt.waitForRender()
  const pending = surface.app.showApprovalPrompt({ toolName: 'bash', reason: 'needs a shell', arguments: '{}' })
  await surface.vt.waitForRender()
  assert.equal(dismissed, 1, 'the Host modal withdrew the Client choice')
  surface.vt.sendInput('n')
  await surface.vt.waitForRender()
  assert.equal(await pending, 'rejected')
  assert.ok(!surface.vt.getViewport().join('\n').includes('Keep working and disconnect'),
    'the withdrawn choice stays gone after the Host modal settles')
})

test('the live facts -> coordinator -> real PiTui seat -> ONE commit chain', async () => {
  // The composition seam (facts) and the renderer seam (the real TuiApp seat)
  // are exercised together, so this is a source -> decision -> sink path, not
  // two independently injected conclusions.
  const surface = startApp()
  await surface.vt.waitForRender()
  let live: LiveSessionScope | undefined = { sessionId: 'session-a' } as unknown as LiveSessionScope
  let running = true
  let current = true
  let tokenCurrent = true
  const facts = createExitIntentFacts({
    backend: () => 'daemon',
    scopes: {
      capture: () => (live ?? ({ sessionId: undefined } as unknown as SessionScope)),
      captureLive: () => live,
      isCurrent: () => current,
    },
    admissionPending: () => false,
    shellRunning: () => false,
    remote: {
      running: () => running,
      captureTransportToken: () => ({ generation: 1 }),
      isTransportTokenCurrent: () => tokenCurrent,
    },
  })
  const commits: Array<{ workStopped: boolean }> = []
  const coordinator = createExitIntentCoordinator({
    diag: createDiag({ filePath: undefined, stderrLevel: 'off', sinks: [] }),
    facts,
    commit: options => { commits.push(options) },
    presenter: () => pituiExitChoiceSeam(surface.app),
    stopCurrentWork: async () => assert.fail('Keep must never reach the Stop operation'),
  })
  coordinator.request('slash')
  await surface.vt.waitForRender()
  assert.match(surface.vt.getViewport().join('\n'), /Keep working and disconnect/)
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(commits, [{ workStopped: false }], 'Enter on the default Keep is the ONE commit')
  // The SAME chain detaches immediately once the live authority proves idle.
  running = false
  coordinator.request('slash')
  assert.deepEqual(commits, [{ workStopped: false }, { workStopped: false }])
  // A rolled transport turns the same input into the truthful unknown choice.
  tokenCurrent = false
  running = true
  coordinator.request('slash')
  await surface.vt.waitForRender()
  assert.match(surface.vt.getViewport().join('\n'), /Disconnect without stopping/)
})

test('a resize before the next paint refuses an old dangerous confirmation', async () => {
  // RFL-009: the keyboard uses the last painted action set; a geometry change
  // invalidates it immediately, before the repaint recomputes operability.
  const surface = startSizedApp(80, 24)
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceAsking('daemon-busy', option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b[B') // focus Stop in the 80-column frame
  await surface.vt.waitForRender()
  surface.vt.resize(20, 24) // invalidate before any repaint
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.ok(!selections.includes('stop-and-disconnect'),
    `a pre-resize dangerous confirmation can never fire: ${JSON.stringify(selections)}`)
  // After the repaint the 20-column frame makes only Stay actable.
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['stay'])
})

test('a long Host error detail never pushes the actable actions out of the box', async () => {
  // RFL-009: status rows are the REAL wrapped rows, not a fixed 2-row estimate.
  const surface = startSizedApp(80, 12)
  await surface.vt.waitForRender()
  const selections: ExitChoiceOption[] = []
  surface.app.openExitChoice(exitChoiceUnconfirmed('host-error: '.repeat(60), option => { selections.push(option) }, () => {}))
  await surface.vt.waitForRender()
  const view = surface.vt.getViewport().join('\n')
  assert.match(view, /Disconnect without stopping/u)
  assert.match(view, /Stay in the TUI/u)
  surface.vt.sendInput('\r')
  await surface.vt.waitForRender()
  assert.deepEqual(selections, ['disconnect-without-stop'])
})
