import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { MessageId, ToolCallId, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssistantLiveChunk, AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createRenderingHarness } from '../support/rendering-harness.ts'
import { buildOsc52Sequence, copyToClipboard, type CopyExecutor } from '../../src/client/clipboard/copy.ts'

const { startedApps, disposeStartedApps, startApp, viewport } = createRenderingHarness()
afterEach(() => {
  disposeStartedApps()
  vi.restoreAllMocks()
})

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

test('fullscreen drag selection reaches the shared clipboard policy', async () => {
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
  assert.ok((await viewport(vt)).includes('Copied!'))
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
  vt.resize(200, 24)
  const wide = await viewport(vt)
  assert.ok(wide.includes('HEAD-TOKEN') && wide.includes('TAIL-TOKEN'), wide)
  app.stop()
})

const T0 = 1_700_000_000_000

function timedTurn(folder: TranscriptFolder, turn: number, seq: number, time: number): void {
  folder.apply([
    { type: 'turn/start', seq: SessionSeq(seq), time, data: { turn } } as SessionEvent,
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(seq + 1), time: time + 1,
      data: { id: MessageId(`timed-${turn}`), role: 'user', content: [{ type: 'text', text: `turn ${turn}` }], source: { kind: 'user' } } } as SessionEvent,
  ])
}

test('approval before the first publication preserves the active span through settlement and turn end', async () => {
  let now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { app, vt } = startApp(80)
  const folder = new TranscriptFolder()
  timedTurn(folder, 1, 0, T0)
  app.setDisplayPreset('focus')
  app.setWorking(true)
  now += 5000
  const pending = app.showApprovalPrompt({ toolName: 'bash' })
  const activity = folder.turnActivity(1)!
  await vt.waitForRender()
  now += 60000
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  assert.equal(app.focusTimingForTest().activeMillis(activity, 'waiting-approval', now), 5000)
  vt.sendInput('y')
  assert.equal(await pending, 'allowed-once')
  now += 2000
  folder.apply([{ type: 'turn/end', seq: SessionSeq(2), time: now, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent])
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  assert.equal(app.focusTimingForTest().activeMillis(activity, 'idle', now + 60000), 7000)
})

test('an approval that settles before the first publication still subtracts its full wait', async () => {
  let now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { app, vt } = startApp(80)
  const folder = new TranscriptFolder()
  timedTurn(folder, 1, 0, T0)
  app.setDisplayPreset('focus')
  app.setWorking(true)
  now += 3000
  const pending = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  now += 60000
  vt.sendInput('y')
  assert.equal(await pending, 'allowed-once')
  now += 1000
  folder.apply([{ type: 'turn/end', seq: SessionSeq(2), time: now, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent])
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  assert.equal(app.focusTimingForTest().activeMillis(folder.turnActivity(1)!, 'idle', now), 4000)
})

test('off-window live timing stays paused and a new session never inherits the old wait', async () => {
  let now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { app, vt } = startApp(80)
  const folder = new TranscriptFolder()
  timedTurn(folder, 0, 0, T0 - 10000)
  folder.apply([{ type: 'turn/end', seq: SessionSeq(2), time: T0 - 5000, data: { turn: 0, reason: { kind: 'completed' } } } as SessionEvent])
  timedTurn(folder, 1, 3, T0)
  app.setDisplayPreset('focus')
  app.setWorking(true)
  now += 1000
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  const activity = folder.turnActivity(1)!
  assert.equal(app.focusTimingForTest().activeMillis(activity, 'working', now), 1000)
  const historical = folder.window({ maxTurns: 1, endTurn: 0 }).messages
  app.setTranscript(historical, folder.turnActivities())
  await vt.waitForRender()
  const pending = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  now += 60000
  app.setTranscript(historical, folder.turnActivities())
  await vt.waitForRender()
  vt.sendInput('y')
  assert.equal(await pending, 'allowed-once')
  now += 2000
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  assert.equal(app.focusTimingForTest().activeMillis(activity, 'working', now), 3000)
  app.clearSessionOverrides()
  const next = new TranscriptFolder()
  timedTurn(next, 1, 0, now - 10000)
  app.setTranscript(next.messages(), next.turnActivities())
  await vt.waitForRender()
  assert.equal(app.focusTimingForTest().activeMillis(next.turnActivity(1)!, 'working', now), 10000)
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
  folder.apply([{ type: 'turn/end', seq: SessionSeq(2), time: startedAt + 2, data: { turn: 0, reason: { kind: 'completed' } } } as SessionEvent])
  for (let turn = 1; turn < 200; turn++) {
    timedTurn(folder, turn, turn * 3, startedAt + turn * 4)
    folder.apply([{ type: 'turn/end', seq: SessionSeq(turn * 3 + 2), time: startedAt + turn * 4 + 2, data: { turn, reason: { kind: 'completed' } } } as SessionEvent])
  }
  const activities = folder.turnActivities()
  const window = folder.window({ maxTurns: 1 }).messages
  const store = app.focusTimingForTest()
  const original = store.observe.bind(store)
  let observed = 0
  store.observe = (activity, phase, now) => { observed += 1; original(activity, phase, now) }
  try {
    app.setTranscript(window, activities)
    await vt.waitForRender()
  } finally {
    store.observe = original
  }
  assert.ok(observed > 0, 'the windowed turn must be observed')
  assert.ok(observed < 10, `the pass must stay windowed, observed ${observed} activities`)
  app.stop()
})
