/**
 * Focus Mode headless UI tests (plan §58/§59/§60): the live Thought
 * disclosure — running turns expand/collapse by clicking the header, new
 * events stream into the expanded region, turn/end preserves the user's
 * choice, the final assistant never duplicates, the WorkingIndicator
 * survives every Focus state, and Ctrl+O cannot leak a collapsed turn.
 * The tail of this file locks the fullscreen+Focus interaction supplement
 * (plan 2026-08-25): Ctrl+O owns the Thought-root bulk (expand recent /
 * collapse all) in fullscreen Focus ONLY, and a click on a blank visual
 * row inside an expanded Thought collapses that Thought.
 * @module @xmoon76/dsh-pi-tui/focus-ui.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { ToolCallId, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { TranscriptFolder, windowMessages, type TranscriptMessage, type TranscriptToolMessage, type WorkflowMemberView, type WorkflowRunId } from '../../src/transcript.ts'
import type { AssistantLiveChunk, AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import { EXPAND_RECENT_TURNS, TuiApp, transcriptContentWidth } from '../../src/tui-app.ts'
import type { StreamingToolPreview } from '../../src/app/surface/streaming-tool-preparing.ts'
import type { DisplayState } from '../../src/domain/display/preset.ts'
import type { ToolPresenter } from '../../src/tui/transcript/tool-presentation.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { deliveredFilesCapabilityStub } from '../support/delivered-files.ts'
import { countFocusHeaders, findFocusHeaderRow, hasFocusHeader, isFocusHeader } from '../support/focus-header.ts'
import { setAssistantVisualPresentation } from '../../src/domain/visual/presentation.ts'
import type { PublishedVisual } from '../../src/domain/visual/publication.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(displayState: DisplayState = { preset: 'full' }): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

/** A realistic base time: synthetic fixture events would produce absurd
 * running durations against Date.now(). */
const T0 = Date.now() - 60_000

/** Build an event with a controlled time. */
function eventAt(type: string, data: Record<string, unknown>, time: number, seq: number): SessionEvent {
  return { type, seq, time, data } as SessionEvent
}

/** One Session v2 live chunk input (the transient plane replaces durable
 * `assistant/chunk` events). */
function liveChunk(turn: number, step: number, chunk: AssistantLiveChunk, time: number): AssistantLiveInput {
  return { kind: 'chunk', sessionId: 'test', attemptId: 'attempt-1', turn, step, time, chunk }
}

/** A folder that can fold both the durable event plane and the Session v2
 * live input seam (TranscriptFolder shares this surface with StatsFolder). */
interface LiveFoldable {
  apply(events: readonly SessionEvent[]): void
  applyLiveInput(input: AssistantLiveInput): void
}

/** Apply a mixed event list: durable events through `apply()`, legacy
 * `assistant/chunk` events through the live input seam (Session v2). The
 * legacy type is read STRUCTURALLY (master's event union no longer
 * contains it). */
function applyMixed(folder: LiveFoldable, events: readonly SessionEvent[]): void {
  for (const event of events) {
    const kind = event.type as string
    if (kind === 'assistant/chunk') {
      const data = event.data as { turn: number; step: number; chunk: AssistantLiveChunk }
      folder.applyLiveInput(liveChunk(data.turn, data.step, data.chunk, event.time))
    } else {
      folder.apply([event])
    }
  }
}

/** A running turn with user + thinking + a running tool. */
function runningTurn(seqBase: number): SessionEvent[] {
  return [
    eventAt('turn/start', { turn: 1 }, T0, seqBase),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'check the transcript' }],
      source: { kind: 'user' },
    }, T0 + 1, seqBase + 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'locating the transcript path…' } }, T0 + 2, seqBase + 2),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('c1'), name: 'read', arguments: JSON.stringify({ path: 'src/transcript.ts' }) }, T0 + 3, seqBase + 3),
  ]
}

/** The remaining events that settle the running turn. */
function settleEvents(seqBase: number): SessionEvent[] {
  return [
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
    }, T0 + 5000, seqBase + 4),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [{ type: 'text', text: 'The transcript folds events incrementally.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 6000, seqBase + 5),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 7000, seqBase + 6),
  ]
}

/** A MINIMAL settled turn (one bash call, no reasoning): enough turns to
 * exercise the recent-turn derivation. */
function miniTurn(turn: number, baseSeq: number): SessionEvent[] {
  return [
    eventAt('turn/start', { turn }, T0 + baseSeq, baseSeq),
    eventAt('user/message', { id: MessageId(`u${turn}`), role: 'user', content: [{ type: 'text', text: `prompt ${turn}` }], source: { kind: 'user' } }, T0 + baseSeq + 1, baseSeq + 1),
    eventAt('tool/call', { turn, step: 0, callId: ToolCallId(`c${turn}`), name: 'bash', arguments: JSON.stringify({ command: `cmd ${turn}` }) }, T0 + baseSeq + 2, baseSeq + 2),
    eventAt('assistant/message', { turn, step: 1, message: { id: MessageId(`a${turn}`), role: 'assistant', content: [{ type: 'text', text: `done ${turn}` }], source: { kind: 'model', provider: 'p', model: 'm' } } }, T0 + baseSeq + 3, baseSeq + 3),
    eventAt('turn/end', { turn, reason: { kind: 'completed' } }, T0 + baseSeq + 4, baseSeq + 4),
  ]
}

/** The row (0-based viewport y) whose text contains `needle`, or -1. */
function findRow(view: readonly string[], needle: string): number {
  return view.findIndex(line => line.includes(needle))
}

/** True when the row is visually blank. The v0.85.1 full-track scrollbar
 * paints `│`/`┃`/`█` on the last column of every scroll-pane row, so a
 * blank row carries that char when the transient scrollbar is visible. */
function isBlankRow(line: string): boolean {
  return line.replace(/[│┃█]$/, '').trim() === ''
}

/** SGR click on one viewport cell (the fork converts to 0-based). */
function click(vt: VirtualTerminal, x: number, y: number): void {
  vt.sendInput(`\x1b[<0;${x};${y}M`)
  vt.sendInput(`\x1b[<0;${x};${y}m`)
}

/** Push a folder snapshot into the app (the runner's repaint contract). */
function show(app: TuiApp, folder: TranscriptFolder, previews?: readonly StreamingToolPreview[]): void {
  app.setTranscript(folder.messages(), folder.turnActivities(), undefined, previews)
}

test('Focus collapsed Edit Tool slot keeps the presenter-owned path once', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/foo.ts',
        diffs: [{ path: 'src/foo.ts', oldText: 'old', newText: 'new' }],
        locations: [],
      }),
      result: () => undefined,
    },
  })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u-edit'), role: 'user',
      content: [{ type: 'text', text: 'edit the file' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('edit-focus'), name: 'edit',
      arguments: JSON.stringify({ file_path: 'src/foo.ts', old_string: 'old', new_string: 'new' }),
    }, T0 + 2, 2),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  const toolLine = vt.getViewport().find(line => line.includes('Action:')) ?? ''
  assert.ok(toolLine.includes('Edit src/foo.ts'), `presenter-owned Edit title missing:\n${vt.getViewport().join('\n')}`)
  assert.equal(toolLine.split('src/foo.ts').length - 1, 1, `Focus Tool path duplicated:\n${toolLine}`)
  app.stop()
})

test('Focus collapsed Preparing uses the Tool slot and temporarily overrides the formal tool', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder, [
    { callId: 'p-edit', turn: 1, step: 0, index: 0, name: 'edit', argumentBytes: 0 },
    { callId: 'p-bash', turn: 1, step: 0, index: 1, name: 'bash', argumentBytes: 0 },
  ])
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('Action:  Preparing Edit +1'), `Preparing must own the compact Tool slot:\n${joined}`)
  assert.ok(!joined.includes('Action:  Read src/transcript.ts'), `the formal Tool slot must be overridden:\n${joined}`)
  assert.ok(!joined.includes('Preparing Edit...'), `collapsed Focus must not append a standalone preview row:\n${joined}`)

  show(app, folder, [{ callId: 'p-read', turn: 1, step: 0, index: 0, name: 'read', argumentBytes: 0 }])
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Action:  Preparing Read…'), `the live Tool-slot summary must refresh:\n${joined}`)
  assert.ok(!joined.includes('Preparing Edit +1'), `the cached previous summary must be replaced:\n${joined}`)

  show(app, folder)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(joined.includes('Action:  Read src/transcript.ts'), `clearing Preparing must restore the formal Tool slot:\n${joined}`)
  assert.ok(!joined.includes('Preparing'), `clearing Preparing must remove its presentation:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('a stale Preparing snapshot after turn/end never updates the settled Focus root', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, [...runningTurn(0), ...settleEvents(0)])
  app.setDisplayPreset('focus')
  // A stale snapshot that reaches the app AFTER the turn settled: production
  // clears it on `turn/end`, so this is projection-only evidence that must not
  // resurrect live state on a historical root.
  show(app, folder, [
    { callId: 'p-bash', turn: 1, step: 0, index: 1, name: 'bash', argumentBytes: 0 },
    { callId: 'p-edit', turn: 1, step: 0, index: 0, name: 'edit', argumentBytes: 0 },
  ])
  app.setFullscreen(true)
  await vt.waitForRender()
  const collapsed = vt.getViewport()
  const collapsedJoined = collapsed.join('\n')
  assert.ok(hasFocusHeader(collapsedJoined, false), `collapsed Thought missing:\n${collapsedJoined}`)
  assert.ok(!/Action:\s+Preparing/.test(collapsedJoined),
    `the settled Action slot never paints a stale live call:\n${collapsedJoined}`)
  // The stale snapshot is ONE fail-open standalone evidence row per preview —
  // never an aggregated Activity card and never a second summary.
  assert.equal((collapsedJoined.match(/Preparing Edit/g) ?? []).length, 1,
    `the edit preview renders exactly once:\n${collapsedJoined}`)
  assert.equal((collapsedJoined.match(/Preparing Bash/g) ?? []).length, 1,
    `the bash preview renders exactly once:\n${collapsedJoined}`)
  assert.ok(!collapsedJoined.includes('Preparing Edit +1'), `no aggregated pending Activity summary:\n${collapsedJoined}`)
  const headerRow = findFocusHeaderRow(collapsed, false)
  assert.ok(headerRow >= 0, `collapsed Thought missing:\n${collapsedJoined}`)
  click(vt, 3, headerRow + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  const view = vt.getViewport()
  const joined = view.join('\n')
  const processRow = findRow(view, 'Read src/transcript.ts')
  const preparingRow = findRow(view, 'Preparing Edit')
  const finalRow = findRow(view, 'The transcript folds events incrementally.')
  assert.ok(hasFocusHeader(joined, true), `expanded Thought missing:\n${joined}`)
  assert.ok(processRow >= 0 && preparingRow >= 0 && finalRow >= 0, `expanded ordering rows missing:\n${joined}`)
  assert.ok(preparingRow > finalRow,
    `a stale fail-open row stays after the settled final, never inside the root history:\n${joined}`)
  assert.equal((joined.match(/Preparing Edit/g) ?? []).length, 1, `the edit preview renders once:\n${joined}`)
  assert.equal((joined.match(/Preparing Bash/g) ?? []).length, 1, `the bash preview renders once:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('running Thought pointer round trip preserves the live summary and WorkingIndicator', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  app.setWorking(true)
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const initial = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(initial, false), initial)
  assert.ok(initial.includes('Think:   locating the transcript path…'), initial)
  assert.ok(initial.includes('Action:  Read src/transcript.ts'), initial)
  assert.ok(!initial.includes('Read src/transcript.ts [running]'), initial)
  assert.ok(!initial.includes('🌊 Thinking'), initial)
  assert.ok(initial.includes('Working...'), initial)
  let view = vt.getViewport()
  const y = findFocusHeaderRow(view, false)
  assert.ok(y >= 0, `Thought header row missing:\n${view.join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  const joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, true), `expanded symbol missing after click:\n${joined}`)
  // The open Thought reveals the process timeline: the tool card is
  // visible (compact) — and the Thinking card is COMPACT with its
  // preview (the disclosure model never hides a block that exists).
  assert.ok(joined.includes('Read src/transcript.ts [running]'), `expanded tool card must appear:\n${joined}`)
  assert.ok(joined.includes('locating the transcript path'), `Thinking must be visible (compact) in Focus:\n${joined}`)
  assert.ok(joined.includes('(click to expand)'), `the compact Thinking card must carry the click hint:\n${joined}`)
  // The WorkingIndicator is untouched by the expansion.
  assert.ok(joined.includes('Working...'), `WorkingIndicator must stay while expanded:\n${joined}`)
  const closeY = findFocusHeaderRow(view, true)
  assert.ok(closeY >= 0)
  click(vt, 20, closeY + 1)
  await vt.waitForRender()
  const closed = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(closed, false), closed)
  assert.ok(!closed.includes('Read src/transcript.ts [running]'), closed)
  assert.ok(!closed.includes('🌊 Thinking'), closed)
  assert.ok(closed.includes('Working...'), closed)
  app.setFullscreen(false)
  app.stop()
})

test('new events stream into the RUNNING expansion', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  // The compact Thinking card is visible by default: click it into full
  // so the reasoning is the live surface.
  let view = vt.getViewport()
  const ty = findRow(view, 'locating the transcript path')
  assert.ok(ty >= 0, `Thinking secondary missing:\n${view.join('\n')}`)
  click(vt, 10, ty + 1)
  await vt.waitForRender()
  // The turn keeps running: a second tool call + reasoning land live.
  applyMixed(folder, [
    eventAt('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'checking turn boundaries…' } }, T0 + 4000, 10),
    eventAt('tool/call', { turn: 1, step: 1, callId: ToolCallId('c2'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) }, T0 + 4100, 11),
  ])
  show(app, folder)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('checking turn boundaries…'), `new reasoning must stream into the expansion:\n${joined}`)
  assert.ok(joined.includes('pnpm test'), `new tool call must stream into the expansion:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('a collapsed running turn stays collapsed after turn/end (◐ → ▸) and shows only the final', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), false), 'starts collapsed')
  applyMixed(folder, settleEvents(0))
  show(app, folder)
  await vt.waitForRender()
  const view = vt.getViewport()
  const joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, false), `completed collapsed symbol missing:\n${joined}`)
  assert.ok(!joined.includes('🐳'), 'collapsed process stays hidden after turn/end (no thinking card)')
  assert.ok(!joined.includes('📖'), 'collapsed process stays hidden after turn/end (no tool card)')
  assert.ok(joined.includes('The transcript folds events incrementally.'), `final assistant must show below the card:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('collapsed Focus renders the opening inject, the steer, and the Thought in input-summary order', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  const steerMessage = {
    id: MessageId('ui-steer'),
    role: 'user',
    content: [{ type: 'text', text: 'steer after inject' }],
    source: { kind: 'user' },
  }
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    // The opening injected trigger wakes the turn (no opening human prompt).
    eventAt('user/message', {
      id: MessageId('ui-inject'), role: 'user',
      content: [{ type: 'text', text: 'system reminder' }],
      source: { kind: 'plugin', plugin: 'agent-instructions' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'thinking…' } }, T0 + 2, 2),
    eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [steerMessage] }, T0 + 3, 3),
    eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, T0 + 3.1, 4),
    eventAt('user/message', steerMessage, T0 + 4, 5),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('ui-a'), role: 'assistant', content: [{ type: 'text', text: 'answer' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 6, 6),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 7000, 7),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const view = vt.getViewport()
  const joined = view.join('\n')
  // The collapsed system row shows its producer label (the body is folded
  // behind the `(ctrl+o to expand)` hint), so the inject is located by the
  // Context-injection card title.
  const injectRow = findRow(view, 'Context injection agent-instructions')
  const steerRow = findRow(view, 'steer after inject')
  const thoughtRow = findFocusHeaderRow(view, false)
  assert.ok(injectRow >= 0, `opening inject row missing:\n${joined}`)
  assert.ok(steerRow >= 0, `steer row missing:\n${joined}`)
  assert.ok(thoughtRow >= 0, `Thought row missing:\n${joined}`)
  assert.ok(injectRow < steerRow && steerRow < thoughtRow,
    `collapsed Focus must render opening inject → steer → Thought (rows ${injectRow}, ${steerRow}, ${thoughtRow}):\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('Ctrl+O cannot leak a collapsed Focus turn (outer gate)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  app.setTranscriptDetailExpanded(true) // Ctrl+O master switch ON
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('🐳'), `Ctrl+O must not leak collapsed thinking:\n${joined}`)
  assert.ok(!joined.includes('📖'), `Ctrl+O must not leak collapsed tools:\n${joined}`)
  // Focus OFF restores the normal Ctrl+O semantics (the same snapshot now
  // renders the process because the projection no longer hides it).
  app.setDisplayPreset('full')
  await vt.waitForRender()
  const restored = vt.getViewport().join('\n')
  assert.ok(restored.includes('locating the transcript path'), `Focus OFF must restore Ctrl+O expansion:\n${restored}`)
  app.setFullscreen(false)
  app.stop()
})

test('the subagent-viewer scope preserves and restores the parent disclosures', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'parent turn expanded')
  // Enter the child scope: the parent's expansion must NOT leak into the
  // child (its turn numbers are a separate namespace — plan §26), and the
  // child shows the turn collapsed again.
  app.enterFocusViewerScope()
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), false), 'viewer scope starts collapsed')
  // Exit: the parent's disclosure choice is restored (review fix — the
  // saved set must be a COPY, never the live set that gets cleared).
  app.exitFocusViewerScope()
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'parent expansion must be restored')
  app.setFullscreen(false)
  app.stop()
})

test('discardFocusViewerScope never restores the parked disclosures (Esc exits restore; swaps discard)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'parent turn expanded')
  app.enterFocusViewerScope()
  await vt.waitForRender()
  // Discard WITHOUT a session-override clear: the parked snapshot must be
  // dropped, never restored (the swap teardown's explicit intent).
  app.discardFocusViewerScope()
  show(app, folder)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), `discard must leave the turn collapsed:\n${joined}`)
  assert.ok(!hasFocusHeader(joined, true), `discard must never restore the old disclosure:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('a session switch while viewing DISCARDS the parent Focus disclosures (never restores them)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'session A turn expanded')
  // Enter the child scope: the parent's expansion parks in the stack.
  app.enterFocusViewerScope()
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), false), 'viewer scope starts collapsed')
  // Session swap while viewing: the runner clears the old session's
  // transient state, then tears the viewer down. The swap must DISCARD
  // the parked parent disclosure — restoring it (the old exitFocusViewerScope
  // in the teardown) would leak Session A's turn expansion into Session B,
  // which the new session's SAME turn number would then render expanded.
  app.clearSessionOverrides()
  app.discardFocusViewerScope()
  show(app, folder)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), `the new session must NOT inherit the old disclosure:\n${joined}`)
  assert.ok(!hasFocusHeader(joined, true), `no restore into the new session:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('a session switch with the SAME turn number and revision renders the NEW activity (no stale Thought)', async () => {
  const { vt, app } = startApp()
  // Session A: turn 1 with one read call (revision 2 after 2 events).
  const folderA = new TranscriptFolder()
  applyMixed(folderA, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('ca'), name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) }, T0 + 1, 1),
  ])
  app.setDisplayPreset('focus')
  show(app, folderA)
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('read ×1'), 'session A shows its read activity')
  // Session B: the SAME turn number with the SAME revision count but a
  // DIFFERENT activity (bash). The activity-object identity in the cache
  // key must force a rebuild — never a stale parent component (review fix).
  const folderB = new TranscriptFolder()
  applyMixed(folderB, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('cb'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) }, T0 + 1, 1),
  ])
  app.clearSessionOverrides() // the runner's session-switch cleanup
  show(app, folderB)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('bash ×1'), `session B must render its OWN activity:\n${joined}`)
  assert.ok(!joined.includes('read ×'), `session A's activity must not leak into B:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('boot restore: the shared Focus preset applies BEFORE the first frame', async () => {
  // Startup resolves persistence into the shared DisplayState before the app
  // starts or receives its first transcript snapshot. The prompt and UI must
  // therefore observe the same canonical preset without a /focus command.
  const displayState: DisplayState = { preset: 'focus' }
  const { vt, app } = startApp(displayState)
  assert.equal(app.displayPreset(), 'focus')
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  show(app, folder)      // the first snapshot lands AFTER the restore
  app.setFullscreen(true)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), `restored Focus must project the running turn:\n${joined}`)
  assert.ok(!joined.includes('🐳'), `restored Focus must hide the process:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('Alt+T is the ONE Thinking detail toggle, shared by Focus ON/OFF (unified disclosure contract)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Focus ON: expand the root — Thinking is COMPACT but PRESENT (the
  // disclosure model has no hidden state).
  let y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('locating the transcript path'), 'Focus expanded must show Thinking (compact) by default')
  assert.ok(joined.includes('(click to expand)'), 'the compact Thinking card must carry the click hint')
  // Alt+T: full — the compact hint disappears.
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('(click to expand)'), 'Alt+T must expand Thinking (no compact hint)')
  // Focus OFF keeps the SAME preference — there is no second Focus state.
  app.setDisplayPreset('full')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('(click to expand)'), 'Focus OFF must keep the expanded Thinking preference')
  assert.ok(joined.includes('locating the transcript path'), 'Focus OFF keeps the same Thinking card')
  // Alt+T again: compact — the block stays VISIBLE with its preview.
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), 'the second Alt+T returns to compact (hint back)')
  assert.ok(joined.includes('locating the transcript path'), 'Alt+T must never remove the Thinking block')
  app.setFullscreen(false)
  app.stop()
})

test('Focus OFF renders the ordinary transcript (strong regression)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('locating the transcript path'), `Focus OFF must keep current behavior:\n${joined}`)
  assert.ok(!hasFocusHeader(joined), 'no Focus card when Focus is off')
  app.setFullscreen(false)
  app.stop()
})

test('a failed turn collapses to ⚠ with the error line and no final', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    ...runningTurn(0),
    eventAt('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'E_BOOM', message: 'tool failed' } } }, T0 + 8000, 20),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('🐋 Failed after 8s'), `failed header missing:\n${joined}`)
  assert.ok(joined.includes('Error:   E_BOOM: tool failed'), `error line missing:\n${joined}`)
  assert.ok(!joined.includes('The transcript folds events incrementally.'), 'no final for a failed turn')
  app.setFullscreen(false)
  app.stop()
})

test('max-tokens keeps the settled output with the truncated marker', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    ...runningTurn(0),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('a2'), role: 'assistant',
        content: [{ type: 'text', text: 'Useful partial conclusion.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 6000, 21),
    eventAt('turn/end', { turn: 1, reason: { kind: 'max-tokens' } }, T0 + 7000, 22),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('🐋 Max tokens'), `max-tokens header missing:\n${joined}`)
  assert.ok(joined.includes('Useful partial conclusion.'), `settled output must stay visible:\n${joined}`)
  assert.ok(joined.includes('output may be truncated'), `truncated marker missing:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

// ── secondary disclosures (the 2026-08-24 supplement) ───────────────────

test('a RUNNING turn supports live secondary disclosures (plan §41)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  app.setWorking(true)
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root.
  let view = vt.getViewport()
  let y = findFocusHeaderRow(view, false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  // Thinking is compact by default: click the compact card full.
  assert.ok(view.join('\n').includes('locating the transcript path'), 'the compact Thinking preview must be visible by default')
  // Click the compact Thinking card: full reveal.
  const ty = findRow(view, 'locating the transcript path')
  click(vt, 10, ty + 1)
  await vt.waitForRender()
  // Append a new reasoning delta: it streams into the OPEN secondary.
  applyMixed(folder, [
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'checking turn boundaries…' } }, T0 + 4000, 10),
  ])
  show(app, folder)
  await vt.waitForRender()
  view = vt.getViewport()
  const joined = view.join('\n')
  assert.ok(joined.includes('checking turn boundaries…'), `new reasoning must stream into the open secondary:\n${joined}`)
  // Click the reasoning body (a DIFFERENT cell than the expand click —
  // the alt screen treats a fast repeat at the same cell as a double-click
  // word selection): the secondary folds, the root stays open.
  const bodyY = findRow(view, 'checking turn boundaries')
  click(vt, 30, bodyY + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  const after = view.join('\n')
  assert.ok(hasFocusHeader(after, true), 'the root must stay open')
  // The compact card carries the expand hint; the full one does not.
  assert.ok(after.includes('(click to expand)'), `the secondary must fold back to compact (click hint):\n${after}`)
  assert.ok(after.includes('Working...'), 'the WorkingIndicator must stay')
  app.setFullscreen(false)
  app.stop()
})

test('turn/end keeps the root and the secondary open; the final appears outside (plan §42)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root, then the Thinking secondary (compact by default).
  let view = vt.getViewport()
  let y = findFocusHeaderRow(view, false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  const ty = findRow(view, 'locating the transcript path')
  assert.ok(ty >= 0)
  assert.ok(view.join('\n').includes('(click to expand)'))
  click(vt, 10, ty + 1)
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('(click to expand)'), 'the secondary is full before settlement')
  // turn/end: the root AND the secondary stay open; the final appears.
  applyMixed(folder, settleEvents(0))
  show(app, folder)
  await vt.waitForRender()
  view = vt.getViewport()
  const joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, true), 'the root must stay open after turn/end')
  assert.ok(joined.includes('locating the transcript path'), 'the secondary must stay open after turn/end')
  assert.ok(joined.includes('The transcript folds events incrementally.'), 'the final must appear outside the Thought')
  assert.ok(!joined.includes('(click to expand)'), 'the secondary remains full')
  assert.equal((joined.match(/The transcript folds events incrementally\./g) ?? []).length, 1)
  assert.ok(findRow(view, 'The transcript folds events incrementally.') > findFocusHeaderRow(view, true))
  app.setFullscreen(false)
  app.stop()
})

test('Ctrl+O cannot force the secondaries full inside an expanded Thought (plan §44)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  app.setTranscriptDetailExpanded(true) // Ctrl+O master switch ON
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Focus collapsed: no process leak.
  let joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('🐳'), 'Ctrl+O must not leak collapsed process rows')
  // Expand the root: the secondaries stay COMPACT even with Ctrl+O on —
  // Thinking included: the fullscreen click hint marks the click-owned
  // card, and Ctrl+O (the process detail master) never expands it.
  const y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 'the root must expand')
  assert.ok(joined.includes('(click to expand)'), 'the Thinking secondary must stay compact under Ctrl+O (click hint)')
  // Focus OFF restores the ordinary Ctrl+O semantics for TOOLS (the
  // recent-turn boundary expands the tool card — no hint) while the
  // Thinking card stays compact and click-owned (fullscreen).
  app.setDisplayPreset('full')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Read src/transcript.ts'), 'Focus OFF must restore the Ctrl+O tool expansion')
  assert.ok(joined.includes('(click to expand)'), 'Thinking stays compact: Ctrl+O does not own Thinking detail')
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Thinking: compact default, click-full, Alt+T toggles the bulk level (plan §45 → unified)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root: Thinking is COMPACT by default (the unified
  // disclosure model — a block that exists is always present).
  let view = vt.getViewport()
  let y = findFocusHeaderRow(view, false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('locating the transcript path'), 'Thinking must be visible (compact) in Focus')
  assert.ok(joined.includes('(click to expand)'), 'the Thinking secondary must be COMPACT (click hint)')
  // Click it: the full reasoning appears (the hint disappears).
  const ty = findRow(view, 'locating the transcript path')
  click(vt, 10, ty + 1)
  await vt.waitForRender()
  const full = vt.getViewport().join('\n')
  assert.ok(full.includes('locating the transcript path'), 'the full reasoning must appear')
  assert.ok(!full.includes('(click to expand)'), 'the full reasoning must not carry the compact hint')
  // Alt+T toggles the BULK level (clearing the per-card override): full.
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  const expanded = vt.getViewport().join('\n')
  assert.ok(expanded.includes('locating the transcript path'), 'Alt+T keeps the block visible')
  assert.ok(!expanded.includes('(click to expand)'), 'bulk expanded: no compact hint')
  // Alt+T again: compact — the block stays PRESENT with its preview
  // (never removed: Alt+T is a detail toggle, not a visibility gate).
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  const collapsed = vt.getViewport().join('\n')
  assert.ok(collapsed.includes('(click to expand)'), 'the second Alt+T must return to compact (hint back)')
  assert.ok(collapsed.includes('locating the transcript path'), 'compact must keep the preview — never remove the block')
  assert.ok(hasFocusHeader(collapsed, true), 'the root and the rest of the timeline must stay')
  app.setFullscreen(false)
  app.stop()
})

test('a session switch clears the secondary expansions with the other overrides (plan §30)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root, then the Thinking secondary (compact by default).
  let view = vt.getViewport()
  let y = findFocusHeaderRow(view, false)
  click(vt, 20, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  const ty = findRow(view, 'locating the transcript path')
  assert.ok(ty >= 0)
  assert.ok(view.join('\n').includes('(click to expand)'))
  click(vt, 10, ty + 1)
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('(click to expand)'), 'precondition: secondary open')
  // Session switch: the secondary overrides are cleared with the rest —
  // the THINKING bulk preference is a runtime UI preference and survives
  // (plan §5.3).
  app.clearSessionOverrides()
  show(app, folder)
  await vt.waitForRender()
  view = vt.getViewport()
  const joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, false), 'the switch must re-collapse the turn')
  // Reopen: the Thinking secondary is compact again (the per-card
  // override was cleared; the category is still visible).
  y = findFocusHeaderRow(view, false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  const reopened = view.join('\n')
  assert.ok(hasFocusHeader(reopened, true), 'the root must reopen')
  assert.ok(reopened.includes('(click to expand)'), 'the secondary must be compact after the switch')
  app.setFullscreen(false)
  app.stop()
})

test('revealSearchMatch opens the owner Thought and full-reveals the matched secondary (plan §28)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // The search hit is the THINKING card (a secondary) inside the collapsed
  // turn: the jump must open the Thought AND full-reveal the matched card,
  // or the hit would stay hidden in the compact timeline.
  const messages = folder.messages()
  const thinking = messages.find(m => m.kind === 'thinking')
  assert.ok(thinking !== undefined, 'fixture: the thinking card exists')
  app.revealSearchMatch(thinking)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, true), 'the owner Thought must open')
  assert.ok(view.includes('locating the transcript path'), 'the matched reasoning must be visible')
  assert.ok(!view.includes('(click to expand)'), 'the matched secondary must be full-revealed (no compact hint)')
  app.setFullscreen(false)
  app.stop()
})

test('a plugin tool renderer sees the EFFECTIVE expansion inside an expanded Thought (review finding)', async () => {
  const { RendererRegistry } = await import('../../src/extension/internal/renderer-registry.ts')
  const registry = new RendererRegistry()
  registry.registerToolRenderer({
    id: 'probe', toolName: 'read',
    render: (snapshot) => ({ kind: 'text', spans: [{ text: `probe ${snapshot.expanded}` }] }),
  }, 'plugin')
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { renderers: registry })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root: the tool secondary stays COMPACT — the plugin
  // renderer must see expanded=false (the host's effective rule), never
  // the old boundary-driven full state.
  const y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('probe false'), `the plugin renderer must see the compact state:\n${view}`)
  // The per-card override full-reveals it: expanded=true.
  const ty = findRow(vt.getViewport(), 'probe false')
  click(vt, 10, ty + 1)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('probe true'), `the plugin renderer must see the full state:\n${view}`)
  app.setFullscreen(false)
  app.stop()
})

test('regular mode: Ctrl+O is the Focus detail master (review contract)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  // Regular + Focus + Ctrl+O OFF: compact card, no process rows.
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, false), 'regular Focus starts compact')
  assert.ok(!joined.includes('Read src/transcript.ts [running]'), 'no process rows while compact')
  // Ctrl+O ON: the recent Focus Thought full-reveals (the keyboard
  // master); Thinking appears COMPACT (never hidden — Alt+T owns its
  // detail).
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, true), 'Ctrl+O must expand the recent Focus Thought')
  assert.ok(joined.includes('Read src/transcript.ts [running]'), 'the tool card must be revealed')
  assert.ok(joined.includes('locating the transcript path'), 'Thinking stays present (compact) in the regular detail mode')
  assert.ok(joined.includes('(alt+t to expand)'), 'the compact Thinking card carries the Alt+T hint')
  // Alt+T: the FULL Thinking appears (regular has no secondary click).
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('locating the transcript path'), 'Alt+T must expand Thinking in regular detail mode')
  assert.ok(!joined.includes('(alt+t to expand)'), 'the full card must not carry the compact hint')
  // Ctrl+O OFF: back to compact.
  app.setTranscriptDetailExpanded(false)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), 'Ctrl+O must collapse the recent Focus Thoughts')
  assert.ok(!joined.includes('Read src/transcript.ts [running]'), 'the process must hide again')
  // The bulk Thinking preference is untouched by Ctrl+O: reopening the
  // root (Alt+T-independent) still renders Thinking full.
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('(alt+t to expand)'), 'Thinking stays full — Ctrl+O never touches its detail')
  app.stop()
})

test('switching to fullscreen drops the Ctrl+O-derived reveal; back to regular it returns (plan §16)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  app.setTranscriptDetailExpanded(true) // regular Ctrl+O master ON
  show(app, folder)
  await vt.waitForRender()
  // Regular: the derived reveal is active.
  let joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 'regular Ctrl+O reveals the recent Thought')
  // Enter fullscreen: the derived state must NOT carry over — the manual
  // disclosures (focusExpandedTurns) are the only fullscreen state.
  app.setFullscreen(true)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), 'fullscreen must not inherit the Ctrl+O-derived reveal')
  // Back to regular: the keyboard master is still ON — the reveal returns.
  app.setFullscreen(false)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 'regular must restore the Ctrl+O full detail')
  app.stop()
})

test('regular mode: a manually revealed turn full-reveals its process (no dead compact cards)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  // Manually expand the turn (the search-reveal path).
  app.expandFocusTurn(1)
  await vt.waitForRender()
  // Regular has no mouse: ANY expanded Focus root full-reveals its
  // non-Thinking process — never a dead `(ctrl+o to expand)` card that
  // Ctrl+O cannot open. Thinking renders COMPACT with its Alt+T hint
  // (its own disclosure owner).
  let joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 'the manual reveal opens the Thought')
  assert.ok(joined.includes('Read src/transcript.ts [running]'), 'the tool card must be revealed')
  assert.ok(!joined.includes('(ctrl+o to expand)'), 'no compact secondary affordance in regular mode')
  assert.ok(joined.includes('locating the transcript path'), 'Thinking is present (compact preview)')
  assert.ok(joined.includes('(alt+t to expand)'), 'the compact Thinking card carries the Alt+T hint')
  // Alt+T: the FULL Thinking appears.
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('locating the transcript path'), 'Alt+T expands the Thinking')
  assert.ok(!joined.includes('(alt+t to expand)'), 'the full Thinking is never compact')
  app.stop()
})

test('regular Ctrl+O derives ONLY the recent Focus turns; older roots stay collapsed (plan §11)', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 4; turn += 1) applyMixed(folder, miniTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  // Ctrl+O OFF: everything compact.
  let joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), 'starts compact')
  assert.ok(!joined.includes('🖥️  Bash cmd 2'), 'no process rows while compact')
  // Ctrl+O ON: the RECENT 3 turns derive-expand (their tool cards appear);
  // the OLDEST turn stays collapsed (its process stays hidden).
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  const expandedHeaders = countFocusHeaders(joined, true)
  assert.equal(expandedHeaders, 3, `exactly the recent 3 turns derive-expand:\n${joined}`)
  assert.ok(joined.includes('🖥️  Bash cmd 4'), 'the newest turn full-reveals')
  assert.ok(joined.includes('🖥️  Bash cmd 2'), 'the boundary turn full-reveals')
  assert.ok(!joined.includes('🖥️  Bash cmd 1'), 'the OLDEST turn stays collapsed (no derived reveal)')
  app.stop()
})

test('regular search reveal of a NON-recent root full-reveals its process (no dead compact cards)', async () => {
  const vt = new VirtualTerminal(100, 60)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 4; turn += 1) applyMixed(folder, miniTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  app.setTranscriptDetailExpanded(true) // Ctrl+O ON: turns 2-4 derive
  show(app, folder)
  await vt.waitForRender()
  // The search reveals the OLDEST turn — NOT inside the recent boundary:
  // regular mode must still full-reveal its process (a manual root is
  // never a dead compact timeline).
  const oldestTool = folder.messages().find((m): m is Extract<TranscriptMessage, { kind: 'tool' }> => m.kind === 'tool' && m.turn === 1)
  assert.ok(oldestTool !== undefined, 'fixture: the oldest turn has a tool card')
  app.revealSearchMatch(oldestTool)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('🖥️  Bash cmd 1'), `the non-recent root full-reveals its tool card in regular mode:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), 'no dead compact secondary affordance')
  app.stop()
})

test('regular Focus expanded roots render large diffs in FULL (no mouse, no cap)', async () => {
  const vt = new VirtualTerminal(100, 40)
  const newLines = Array.from({ length: 30 }, (_, i) => `new ${i}`).join('\n')
  const presenterLines = Array.from({ length: 30 }, (_, i) => `presenter ${i}`).join('\n')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'diff' as const,
        title: 'Edit src/big.ts',
        diffs: [{ path: 'src/big.ts', oldText: null, newText: presenterLines }],
        locations: [],
      }),
      result: () => undefined,
    },
  })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('cdiff'),
      name: 'edit',
      arguments: JSON.stringify({ file_path: 'src/big.ts', old_string: 'new 0', new_string: newLines }),
    }, T0 + 1, 1),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 2, 2),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  // Ctrl+O OFF: the collapsed turn's process is absent.
  let joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('new 15'), 'no process rows while compact')
  // Ctrl+O ON: the derived root full-reveals — the large diff renders in
  // FULL (regular has no mouse affordance to open a capped body).
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 'the derived root must expand')
  assert.ok(joined.includes('new 15'), 'the regular Focus expanded root must render the call-time diff in FULL')
  assert.ok(!joined.includes('presenter 15'), 'the expanded running Edit must not switch to presentCall data')
   assert.ok(!joined.includes('more changes hidden'), 'no cap footer in the regular Focus reveal')
  app.stop()
})

test('same expanded diff follows Full -> Focus -> Full caps without stale rendering', async () => {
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
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('cdiff'), name: 'edit', arguments: JSON.stringify({ file_path: 'src/big.ts', old_string: 'new 0', new_string: newLines }) }, T0 + 1, 1),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 2, 2),
  ])
  // Focus OFF + Ctrl+O ON: the ordinary fold expands the card, the diff CAPS.
  app.setTranscriptDetailExpanded(true)
  show(app, folder)
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Edit src/big.ts'), 'the card renders')
  assert.ok(!joined.includes('new 15'), 'the diff is capped (Focus OFF ordinary fold)')
  // /focus on: the SAME card with the SAME expanded state — but the
  // surface contract full-reveals the diff. The cache MUST rebuild.
  app.setDisplayPreset('focus')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('new 15'), 'the same tool must become FULL after /focus on')
  assert.ok(!joined.includes('more changes hidden'), 'no cap footer after /focus on')
  app.setDisplayPreset('full')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('new 15'), 'Full restores the capped ordinary presentation')
  assert.ok(joined.includes('more changes hidden'), 'the cap footer returns')
  app.stop()
})

test('cache identity: the Thinking hint rebuilds on surface switches (alt+t ↔ click)', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'thinking', turn: 0, text: 'secret reasoning' }])
  await vt.waitForRender()
  // Regular compact Thinking carries the Alt+T hint.
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(alt+t to expand)'), 'regular compact Thinking shows the Alt+T hint')
  // Fullscreen: the SAME compact card must rebuild to the click hint
  // (the surface switch changed the hint owner — never reuse the old).
  app.setFullscreen(true)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), 'fullscreen must rebuild the hint to click')
  assert.ok(!joined.includes('(alt+t to expand)'), 'the Alt+T hint must not survive the surface switch')
  // Back to regular: the Alt+T hint rebuilds again.
  app.setFullscreen(false)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(alt+t to expand)'), 'regular must restore the Alt+T hint')
  assert.ok(!joined.includes('(click to expand)'), 'the click hint must not survive back into regular')
  app.stop()
})

/** A realistic multiline Bash heredoc (the ghost-row repro shape). */
const MULTILINE_BASH_COMMAND = [
  "python3 - <<'PYEOF'",
  'p = "src/commands.ts"',
  's = open(p).read()',
  'old = "..."',
  'assert old in s',
  'PYEOF',
].join('\n')

/** A presenter whose bash call returns the FULL multiline command as the
 * terminal card title (the DSH bash presenter's real shape). */
function bashHeredocPresenter(): ToolPresenter {
  return {
    call(name) {
      return name === 'bash'
        ? { card: 'terminal', title: MULTILINE_BASH_COMMAND, description: 'Patch commands test' }
        : undefined
    },
    result() { return undefined },
  }
}

/** A running turn with ONE multiline Bash call (no reasoning). */
function multilineBashTurn(seqBase: number): SessionEvent[] {
  return [
    eventAt('turn/start', { turn: 1 }, T0, seqBase),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'run the patch' }],
      source: { kind: 'user' },
    }, T0 + 1, seqBase + 1),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('c1'), name: 'bash', arguments: JSON.stringify({ command: MULTILINE_BASH_COMMAND }) }, T0 + 2, seqBase + 2),
  ]
}

/** The same turn WITHOUT the tool call: the clean baseline frame that
 * establishes the alt-screen diff state before the call arrives. */
function noToolTurn(seqBase: number): SessionEvent[] {
  return multilineBashTurn(seqBase).slice(0, 2)
}

/** The remaining events that settle the multiline Bash turn (✓ ok). */
function settleMultilineBashTurn(seqBase: number): SessionEvent[] {
  return [
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
    }, T0 + 5000, seqBase + 3),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [{ type: 'text', text: 'patched.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 6000, seqBase + 4),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 7000, seqBase + 5),
  ]
}

test('fullscreen Focus: a multiline Bash heredoc stays ONE row and never ghosts across repeated repaints (ghost-row fix)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { present: bashHeredocPresenter() })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  // Baseline frame WITHOUT the tool: the alt screen's diff state is
  // established cleanly (a first frame with the multiline row would be a
  // full redraw that self-heals — the ghost only escapes when the row is
  // written by a DIFF frame whose following rows are unchanged).
  applyMixed(folder, noToolTurn(0))
  app.setDisplayPreset('focus')
  app.setWorking(true)
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const assertNoGhost = (label: string) => {
    const joined = vt.getViewport().join('\n')
    // The compact Tool slot shows the presenter's human description, not
    // the command — so the multiline command cannot even reach the row.
    assert.ok(joined.includes('Patch commands test'), `${label}: the Tool preview must carry the presenter description:\n${joined}`)
    assert.ok(!joined.includes("python3 - <<'PYEOF'"), `${label}: the command must not surface in the compact row:\n${joined}`)
    for (const ghost of ['p = "src/commands.ts"', 's = open(p)', 'assert old']) {
      assert.ok(!joined.includes(ghost), `${label}: heredoc line leaked as a ghost row:\n${joined}`)
    }
  }
  // The multiline tool call arrives in a DIFF frame: pre-fix its embedded
  // newlines escape onto the unchanged rows below the Tool slot.
  applyMixed(folder, multilineBashTurn(0).slice(2))
  show(app, folder)
  await vt.waitForRender()
  assertNoGhost('tool call frame')
  // The turn settles: the Tool row is rewritten (✓ prefix) — pre-fix that
  // rewrite re-ghosts; the final assistant row lands below it.
  applyMixed(folder, settleMultilineBashTurn(0))
  show(app, folder)
  await vt.waitForRender()
  assertNoGhost('settle frame')
  // Repeated repaints (the runner's snapshot contract / streaming
  // heartbeats) WITHOUT any resize must not accumulate ghost rows.
  for (let i = 0; i < 3; i++) {
    show(app, folder)
    await vt.waitForRender()
    assertNoGhost(`repaint ${i + 1}`)
  }
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus expand/collapse: the expanded Bash card keeps the multiline command, collapse returns to ONE line (ghost-row fix)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { present: bashHeredocPresenter() })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  // Same diff-frame sequence: clean baseline, then ONLY the appended
  // suffix (tool/call + settle) lands in one later frame — a real
  // append-only event stream, never a duplicated user/message.
  applyMixed(folder, noToolTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  applyMixed(folder, [...multilineBashTurn(0).slice(2), ...settleMultilineBashTurn(0)])
  show(app, folder)
  await vt.waitForRender()
  // Collapsed: the Tool slot is ONE row with the presenter description only.
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Patch commands test'), `collapsed preview missing:\n${joined}`)
  assert.ok(!joined.includes("python3 - <<'PYEOF'"), `the command must not surface while collapsed:\n${joined}`)
  assert.ok(!joined.includes('p = "src/commands.ts"'), `heredoc leaked while collapsed:\n${joined}`)
  // Expand the Thought: the Bash full card renders the complete multiline
  // command (expanded mode legitimately uses multiple physical rows).
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${joined}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  // The folded card caps the command; clicking the cap marker (fullscreen
  // mouse-owned disclosure) full-reveals it.
  let capY = findRow(vt.getViewport(), 'more command lines')
  assert.ok(capY >= 0, `cap marker missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 10, capY + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), `expansion failed:\n${joined}`)
  assert.ok(joined.includes('p = "src/commands.ts"'), `expanded Bash card must keep the full command:\n${joined}`)
  assert.ok(joined.includes('assert old in s'), `expanded Bash card must keep the full command:\n${joined}`)
  // Collapse again: only the single-line preview may remain — the old
  // multiline command rows must not be left behind (no resize anywhere).
  y = findFocusHeaderRow(vt.getViewport(), true)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, false), `collapse failed:\n${joined}`)
  assert.ok(joined.includes('Patch commands test'), `collapsed preview missing after collapse:\n${joined}`)
  assert.ok(!joined.includes("python3 - <<'PYEOF'"), `the command must not survive the collapse:\n${joined}`)
  assert.ok(!joined.includes('p = "src/commands.ts"'), `old multiline command rows must not survive the collapse:\n${joined}`)
  assert.ok(!joined.includes('assert old in s'), `old multiline command rows must not survive the collapse:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

// ===========================================================================
// Fullscreen + Focus Ctrl+O root bulk disclosure + Thought blank-row
// collapse (plan 2026-08-25 §22/§23): Ctrl+O owns the Thought-root bulk in
// fullscreen Focus ONLY (expand recent / collapse all); a click on a blank
// visual row inside an expanded Thought collapses that Thought (the
// header-offscreen escape hatch). Regular / Focus-OFF / fullscreen+Focus-OFF
// keep their historical behavior.
// ===========================================================================

/** A settled turn with reasoning and a bash tool whose result is LONG
 * (40 lines): the folded card previews only the FIRST lines (merged), so
 * the LAST line (`out N line 39`) proves compact vs full-reveal — it
 * renders only when the secondary is actually expanded. */
function settledThoughtTurn(turn: number, baseSeq: number): SessionEvent[] {
  const lines = Array.from({ length: 40 }, (_, i) => `out ${turn} line ${i}`).join('\n')
  return [
    eventAt('turn/start', { turn }, T0 + baseSeq, baseSeq),
    eventAt('user/message', {
      id: MessageId(`u${turn}`), role: 'user',
      content: [{ type: 'text', text: `prompt ${turn}` }],
      source: { kind: 'user' },
    }, T0 + baseSeq + 1, baseSeq + 1),
    eventAt('assistant/chunk', { turn, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: `reasoning ${turn} line A\nreasoning ${turn} line B` } }, T0 + baseSeq + 2, baseSeq + 2),
    eventAt('tool/call', { turn, step: 0, callId: ToolCallId(`c${turn}`), name: 'bash', arguments: JSON.stringify({ command: `cmd ${turn}` }) }, T0 + baseSeq + 3, baseSeq + 3),
    eventAt('tool/result', {
      turn, step: 0,
      message: {
        id: MessageId(`r${turn}`), role: 'tool',
        toolCallId: ToolCallId(`c${turn}`),
        content: [{ type: 'text', text: lines }],
        source: { kind: 'tool', callId: ToolCallId(`c${turn}`) },
      },
    }, T0 + baseSeq + 4, baseSeq + 4),
    eventAt('assistant/message', {
      turn, step: 1,
      message: {
        id: MessageId(`a${turn}`), role: 'assistant',
        content: [{ type: 'text', text: `done ${turn}` }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + baseSeq + 5, baseSeq + 5),
    eventAt('turn/end', { turn, reason: { kind: 'completed' } }, T0 + baseSeq + 6, baseSeq + 6),
  ]
}

/** A settled turn whose FIRST bash result is LONG (120 lines), followed
 * by a SECOND Thinking card and a SECOND (small) tool card before the
 * final — the header-scrolled-out-of-view blank-row scenario (plan
 * §23.1). The blank row above the second tool card is an INTERIOR blank
 * of the expanded Thought (between two of its cards): a click there
 * collapses the Thought, while pre-fix the spacer was charged to the
 * SECONDARY Thinking card and only toggled it — the test discriminates
 * the new fallback. */
function offscreenThoughtTurn(seqBase: number): SessionEvent[] {
  const lines = Array.from({ length: 120 }, (_, i) => `result line ${i}`).join('\n')
  return [
    eventAt('turn/start', { turn: 1 }, T0, seqBase),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'make it big' }],
      source: { kind: 'user' },
    }, T0 + 1, seqBase + 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'checking the projection…' } }, T0 + 2, seqBase + 2),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('c1'), name: 'bash', arguments: JSON.stringify({ command: 'seq 1 120' }) }, T0 + 3, seqBase + 3),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: lines }],
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
    }, T0 + 4, seqBase + 4),
    eventAt('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'cross-checking the tail…' } }, T0 + 5, seqBase + 5),
    eventAt('tool/call', { turn: 1, step: 2, callId: ToolCallId('c2'), name: 'bash', arguments: JSON.stringify({ command: 'echo done' }) }, T0 + 6, seqBase + 6),
    eventAt('assistant/message', {
      turn: 1, step: 3,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 7, seqBase + 7),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 8, seqBase + 8),
  ]
}

test('fullscreen Focus Ctrl+O expands ONLY the recent roots; secondaries stay compact (plan §22.1)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 5; turn += 1) applyMixed(folder, settledThoughtTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'precondition: every root collapsed')
  // Ctrl+O with NOTHING expanded → Expand Recent.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  const expanded = [...app.focusExpandedTurnsForTest()].sort((a, b) => a - b)
  assert.deepEqual(expanded, [3, 4, 5],
    `Ctrl+O must expand exactly the ${EXPAND_RECENT_TURNS} most recent eligible roots (got ${JSON.stringify(expanded)})`)
  // The secondaries stay COMPACT: the folded preview shows only the FIRST
  // merged lines — the LAST result line renders only on a full-reveal, so
  // its absence proves Ctrl+O opens roots only, never the per-card detail
  // (plan §4).
  const joined = vt.getViewport().join('\n')
  for (const turn of [3, 4, 5]) {
    assert.ok(!joined.includes(`out ${turn} line 39`), `Ctrl+O must not full-reveal secondaries (turn ${turn}):\n${joined}`)
  }
  // Thinking still follows the global preference (compact by default):
  // the expanded roots' Thinking cards carry the click hint.
  assert.ok(hasFocusHeader(joined, true), `an expanded header must be visible:\n${joined}`)
  assert.ok(joined.includes('(click to expand)'), `Thinking stays compact under Ctrl+O (click hint):\n${joined}`)
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [])
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort((a, b) => a - b), [3, 4, 5])
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Ctrl+O Expand Recent follows a pre-set global Thinking preference (plan §22.1/§5)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 3; turn += 1) applyMixed(folder, settledThoughtTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Pre-set the bulk Thinking preference (Alt+T) BEFORE the expansion:
  // Expand Recent must neither hide it nor ignore it.
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  assert.equal(app.isThinkingExpanded(), true, 'precondition: Thinking bulk-full')
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1, 2, 3], 'Ctrl+O expanded the recent roots')
  assert.equal(app.isThinkingExpanded(), true, 'Ctrl+O must never change the global Thinking preference')
  const joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('(click to expand)'), `the expanded roots' Thinking cards must follow the bulk-full preference:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Ctrl+O collapses ALL roots once any is expanded (plan §22.2)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 5; turn += 1) applyMixed(folder, settledThoughtTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  app.toggleFocusTurn(2)
  app.toggleFocusTurn(4)
  app.toggleFocusTurn(5)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 3, 'precondition: three roots expanded')
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'Ctrl+O must collapse EVERY expanded root')
  const joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('🐳'), `no expanded Thought may remain:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Ctrl+O Collapse All clears every secondary override; the global Thinking preference survives (plan §22.4)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root by clicking the header.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 'precondition: root expanded')
  // Local overrides: bulk Thinking ON (Alt+T), then collapse ONLY the
  // Thinking card via a click (the per-card override expresses the
  // opposite of the effective state) — the Thinking card is still above
  // the fold here.
  app.toggleThinkingExpanded()
  await vt.waitForRender()
  const thinkY = findRow(vt.getViewport(), '🌊 Thinking')
  assert.ok(thinkY >= 0, `full Thinking card missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 10, thinkY + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), 'precondition: the Thinking click collapsed only that card (local override)')
  // Full-reveal the Bash card; the settled expand preserved the viewport,
  // so scroll to the tail — the last result line proves the card is full
  // (plan 2026-08-25).
  const bashY = findRow(vt.getViewport(), 'Bash cmd 1')
  assert.ok(bashY >= 0, `Bash card missing:\n${joined}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  app.scrollToBottom()
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('out 1 line 39'), 'precondition: the Bash card is locally full (tail visible)')
  // Ctrl+O = Collapse All: every override is dropped, the bulk Thinking
  // preference survives, and the tool master normalizes OFF (plan §8).
  app.setTranscriptDetailExpanded(true) // pre-arm the master: the bulk fold must reset it
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'all roots collapsed')
  assert.equal(app.isTranscriptDetailExpanded(), false, 'Collapse All normalizes the Ctrl+O master OFF (fullscreen Focus path only)')
  assert.equal(app.isThinkingExpanded(), true, 'Collapse All never touches the global Thinking preference')
  // Re-expand: the old local overrides must NOT resurrect.
  y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), 're-expansion must work after Collapse All')
  assert.ok(!joined.includes('out 1 line 39'), `the old Bash local full-reveal must not resurrect:\n${joined}`)
  assert.ok(!joined.includes('(click to expand)'), `the global Thinking preference must survive Collapse All:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('regular Ctrl+O never writes the fullscreen Focus root set (plan §22.5/§22.6)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  // Regular + Focus ON: Ctrl+O toggles the DERIVED reveal — the manual
  // root set must stay empty.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, 'regular Ctrl+O still owns the detail master')
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'regular Ctrl+O must never write focusExpandedTurns')
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'regular Focus Ctrl+O must keep deriving the reveal')
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), false, 'second Ctrl+O folds the derived reveal back')
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), false), 'the derived reveal must fold back')
  // Regular + Focus OFF: the historical master switch only.
  app.setDisplayPreset('full')
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, 'Focus OFF keeps the historical Ctrl+O')
  assert.equal(app.focusExpandedTurnsForTest().size, 0)
  app.stop()
})

test('Question keeps the editor seat while the effective fold key inspects transcript context', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': 'ctrl+x' }))
  const promise = app.askQuestions([{ id: 'q1', question: 'What should be recorded?' }])
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('What should be recorded?'), `question missing:\n${view}`)
  vt.sendInput('ab')
  await vt.waitForRender()
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  vt.sendInput('\x18') // remapped app.transcript.toggleExpand
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, 'the effective fold key must pass through the Question modal')
  assert.ok(vt.getViewport().join('\n').includes('What should be recorded?'), 'the Question must remain mounted')
  vt.sendInput('X')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('aXb'), `fold inspection must preserve the Question input/cursor:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)

  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), false, 'the second effective fold key toggles the regular disclosure back')
  assert.ok(vt.getViewport().join('\n').includes('Approve bash?'), 'Approval must remain the keyboard owner')
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')
})

test('Question fixed PageUp wins over a conflicting transcript inspection remap', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': 'pageUp' }))
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Which context should be retained?',
    detail: Array.from({ length: 64 }, (_, index) => `detail-${index}`).join('\n'),
    options: [{ label: 'Continue' }],
  }])
  await vt.waitForRender()
  const internals = app as unknown as { activeQuestions?: { flow: { bodyScroll: number } } }
  const flow = internals.activeQuestions?.flow
  assert.ok(flow !== undefined, 'Question flow must own the response seat')
  vt.sendInput('\x1b[6~')
  await vt.waitForRender()
  assert.ok(flow.bodyScroll > 0, 'Question PageDown must first move its own scrollport')
  const rootsBefore = [...app.focusExpandedTurnsForTest()]
  vt.sendInput('\x1b[5~')
  await vt.waitForRender()
  assert.equal(flow.bodyScroll, 0, 'Question PageUp must beat the conflicting global fold remap')
  assert.deepEqual([...app.focusExpandedTurnsForTest()], rootsBefore, 'PageUp must not disclose transcript roots')
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  app.setFullscreen(false)
})

test('Question text editing beats conflicting inspection remaps for every Input control', async () => {
  const cases = [
    { key: 'left', moves: ['\x1b[D'], expected: 'abXc' },
    { key: 'home', moves: ['\x1b[H'], expected: 'Xabc' },
    { key: 'end', moves: ['\x1b[H', '\x1b[F'], expected: 'abcX' },
    { key: 'ctrl+a', moves: ['\x01'], expected: 'Xabc' },
    { key: 'ctrl+b', moves: ['\x02'], expected: 'abXc' },
    { key: 'ctrl+e', moves: ['\x1b[H', '\x05'], expected: 'abcX' },
    { key: 'ctrl+f', moves: ['\x1b[H', '\x06'], expected: 'aXbc' },
    { key: 'ctrl+end', moves: ['\x1b[H', '\x1b[1;5F'], expected: 'abcX' },
  ] as const
  const { vt, app } = startApp()

  for (const scenario of cases) {
    app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': scenario.key }))
    const promise = app.askQuestions([{ id: 'q1', question: `Type with ${scenario.key}?` }])
    await vt.waitForRender()
    vt.sendInput('abc')
    await vt.waitForRender()
    for (const move of scenario.moves) {
      vt.sendInput(move)
      await vt.waitForRender()
    }
    vt.sendInput('X')
    await vt.waitForRender()
    vt.sendInput('\r')
    await vt.waitForRender()
    vt.sendInput('\r')
    assert.deepEqual(await promise, [{ id: 'q1', selected: [], custom: scenario.expected }], scenario.key)
  }
})

test('Question text edit cancel beats a conflicting Ctrl+C inspection remap', async () => {
  const { vt, app } = startApp()
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': 'ctrl+c' }))
  const promise = app.askQuestions([{ id: 'q1', question: 'Cancel text editing?' }])
  await vt.waitForRender()
  vt.sendInput('draft')
  await vt.waitForRender()
  const internals = app as unknown as { activeQuestions?: { flow: { editingOther: boolean } } }
  assert.equal(internals.activeQuestions?.flow.editingOther, true)
  vt.sendInput('\x03')
  await vt.waitForRender()
  assert.equal(internals.activeQuestions?.flow.editingOther, false, 'Ctrl+C must leave text editing before inspection routing')
  vt.sendInput('\x03')
  await assert.rejects(promise, /cancelled/)
})

test('Question navigation preserves Input-owned remaps after Esc', async () => {
  const cases = [
    { key: 'home', moves: ['\x1b[H'], expected: 'Xabc' },
    { key: 'end', moves: ['\x1b[H', '\x1b[F'], expected: 'abcX' },
    { key: 'ctrl+a', moves: ['\x01'], expected: 'Xabc' },
    { key: 'ctrl+b', moves: ['\x02'], expected: 'abXc' },
    { key: 'ctrl+e', moves: ['\x1b[H', '\x05'], expected: 'abcX' },
    { key: 'ctrl+f', moves: ['\x1b[H', '\x06'], expected: 'aXbc' },
    { key: 'ctrl+end', moves: ['\x1b[H', '\x1b[1;5F'], expected: 'abcX' },
  ] as const
  const { vt, app } = startApp()

  for (const scenario of cases) {
    app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': scenario.key }))
    const promise = app.askQuestions([{ id: 'q1', question: `Re-enter with ${scenario.key}?` }])
    await vt.waitForRender()
    vt.sendInput('abc')
    await vt.waitForRender()
    vt.sendInput('\x1b')
    await vt.waitForRender()
    const internals = app as unknown as { activeQuestions?: { flow: { editingOther: boolean } } }
    assert.equal(internals.activeQuestions?.flow.editingOther, false, scenario.key)
    for (const move of scenario.moves) {
      vt.sendInput(move)
      await vt.waitForRender()
    }
    vt.sendInput('X')
    await vt.waitForRender()
    vt.sendInput('\r')
    await vt.waitForRender()
    vt.sendInput('\r')
    assert.deepEqual(await promise, [{ id: 'q1', selected: [], custom: scenario.expected }], scenario.key)
  }
})

test('Question and Approval allow only explicit read-only inspection actions', async () => {
  const vt = new VirtualTerminal(100, 30)
  let jumps = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptJumpLatest: () => { jumps += 1; return true },
  })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setTodoSummary([{ content: 'inspect todo', status: 'pending' }])
  app.setFullscreen(true)
  await vt.waitForRender()
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    'app.transcript.toggleExpand': 'ctrl+x',
    'app.transcript.toggleThinking': 'ctrl+y',
    'app.transcript.jumpLatest': 'ctrl+g',
    'app.todo.toggle': 'ctrl+t',
  }))
  const question = app.askQuestions([{ id: 'q1', question: 'Inspect safely?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput('\x18')
  vt.sendInput('\x19')
  vt.sendInput('\x07')
  vt.sendInput('\x14')
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1], 'fold inspection must work under Question')
  assert.equal(app.isThinkingExpanded(), true, 'Thinking inspection must work under Question')
  assert.equal(jumps, 1, 'jump-latest inspection must work under Question')
  assert.equal(app.isTodoPanelVisible(), true, 'Todo presentation must work under Question')
  assert.ok(vt.getViewport().join('\n').includes('Inspect safely?'), 'Question remains the response owner')
  vt.sendInput('1')
  vt.sendInput('\r')
  assert.deepEqual(await question, [{ id: 'q1', selected: ['Continue'] }])

  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'inspect safely' })
  await vt.waitForRender()
  vt.sendInput('\x18')
  vt.sendInput('\x19')
  vt.sendInput('\x07')
  vt.sendInput('\x14')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'Approval fold inspection closes the root')
  assert.equal(app.isThinkingExpanded(), false, 'Approval Thinking inspection is reversible')
  assert.equal(jumps, 2, 'jump-latest inspection must work under Approval')
  assert.equal(app.isTodoPanelVisible(), false, 'Todo presentation must remain reversible under Approval')
  assert.ok(vt.getViewport().join('\n').includes('Approve bash?'), 'Approval remains the response owner')
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')
  app.setFullscreen(false)
})

test('Question and Approval allow safe leader inspection while blocking mutations', async () => {
  const vt = new VirtualTerminal(100, 30)
  let steers = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSteer: () => { steers += 1 },
  })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    leader: 'ctrl+x',
    bindings: {
      'app.transcript.toggleExpand': '<leader>o',
      'app.input.steer': '<leader>t',
    },
  }))

  const question = app.askQuestions([{ id: 'q1', question: 'Inspect with a leader?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  vt.sendInput('t')
  await vt.waitForRender()
  assert.equal(steers, 0, 'leader-bound mutation must stay blocked by Question')
  assert.ok(vt.getViewport().join('\n').includes('Inspect with a leader?'), 'Question remains the response owner')
  vt.sendInput('\x18')
  await vt.waitForRender()
  vt.sendInput('o')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, 'leader-bound fold inspection must work under Question')
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  assert.deepEqual(await question, [{ id: 'q1', selected: ['Continue'] }])

  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'leader inspection' })
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  vt.sendInput('o')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), false, 'leader-bound fold inspection must work under Approval')
  assert.ok(vt.getViewport().join('\n').includes('Approve bash?'), 'Approval remains the response owner')
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')
})

test('Question fixed selection wins over a pending leader completion', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    leader: 'ctrl+x',
    bindings: { 'app.transcript.toggleExpand': '<leader>1' },
  }))
  const question = app.askQuestions([{ id: 'q1', question: 'Fixed selection wins?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  vt.sendInput('1')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), false, 'Question selection must beat the leader completion')
  vt.sendInput('\r')
  assert.deepEqual(await question, [{ id: 'q1', selected: ['Continue'] }])
})

test('settling Question cancels a pending modal leader', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    leader: 'ctrl+x',
    bindings: { 'app.transcript.toggleExpand': '<leader>o' },
  }))
  const controller = new AbortController()
  const question = app.askQuestions([{ id: 'q1', question: 'Abort the pending leader?' }], controller.signal)
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  controller.abort()
  await assert.rejects(question, /aborted|cancelled/)
  vt.sendInput('o')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), false, 'a settled Question must cancel its pending leader')
})

test('Question does not fall through to generic Host transcript search', async () => {
  const { vt, app } = startApp()
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.search': 'ctrl+f' }))
  const promise = app.askQuestions([{ id: 'q1', question: 'Search remains deferred?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput('\x06')
  await vt.waitForRender()
  assert.equal(app.isSearching(), false, 'Question must consume deferred Search input')
  assert.ok(vt.getViewport().join('\n').includes('Search remains deferred?'), 'Question remains mounted')
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('fullscreen Focus Question permits read-only background inspection and keeps modal focus', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setTodoSummary([{ content: 'modal todo', status: 'pending' }])
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Inspect context?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  let view = vt.getViewport()
  let y = findFocusHeaderRow(view, false)
  assert.ok(y >= 0, `collapsed Thought missing behind Question:\n${view.join('\n')}`)
  const todoY = findRow(view, 'modal todo')
  assert.ok(todoY >= 0, `Todo disclosure missing behind Question:\n${view.join('\n')}`)
  click(vt, 3, todoY + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.equal(app.isTodoPanelVisible(), true, 'Todo presentation remains usable behind Question')
  assert.ok(view.join('\n').includes('modal todo'), 'Todo presentation remains visible behind Question')
  const ordinaryY = findRow(view, 'prompt 1')
  assert.ok(ordinaryY >= 0, `ordinary user row missing behind Question:\n${view.join('\n')}`)
  click(vt, 3, ordinaryY + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'an ordinary presentation target must not mutate Focus roots')
  assert.ok(view.join('\n').includes('Inspect context?'), 'Question remains visible after presentation inspection')
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(hasFocusHeader(view.join('\n'), true), `the background Thought disclosure must work:\n${view.join('\n')}`)
  assert.ok(view.join('\n').includes('Inspect context?'), 'the Question must remain visible after background disclosure')

  const bashY = findRow(view, 'Bash cmd 1')
  assert.ok(bashY >= 0, `expanded process card missing:\n${view.join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.join('\n').includes('out 1 line 6'), `secondary process disclosure must work behind Question:\n${view.join('\n')}`)
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Continue'] }])
  app.setFullscreen(false)
})

test('Question transcript gestures cannot leak after the Question settles', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Inspect context?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed Thought missing:\n${vt.getViewport().join('\n')}`)
  // Press on the background target, settle the Question before release, then
  // release at the old cell. The Question-owned latch must not become a
  // normal fullscreen gesture.
  vt.sendInput(`\x1b[<0;3;${y + 1}M`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  vt.sendInput(`\x1b[<0;3;${y + 1}m`)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a stale Question press must not expand after settle')
  app.setFullscreen(false)
})

test('Question presentation and settlement invalidate a pre-modal fullscreen gesture', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed Thought missing:\n${vt.getViewport().join('\n')}`)

  // The ordinary fullscreen press happens before the modal owns the seat.
  vt.sendInput(`\x1b[<0;3;${y + 1}M`)
  const promise = app.askQuestions([{ id: 'q1', question: 'Inspect context?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  vt.sendInput(`\x1b[<0;3;${y + 1}m`)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a pre-modal press must not resume after Question settles')
  app.setFullscreen(false)
})

test('fullscreen surface swaps invalidate a Question-owned transcript gesture', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed Thought missing:\n${vt.getViewport().join('\n')}`)
  const promise = app.askQuestions([{ id: 'q1', question: 'Inspect context?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;3;${y + 1}M`)
  app.setFullscreen(false)
  app.setFullscreen(true)
  await vt.waitForRender()

  // The fork does not synthesize a release click across an alt-screen swap;
  // exercise the Host release path directly to prove its Question latch was
  // nevertheless invalidated at the remount boundary.
  const internals = app as unknown as { handleFullscreenClick(x: number, y: number): void }
  internals.handleFullscreenClick(3, y)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a pre-swap Question gesture must not survive remount')
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  app.setFullscreen(false)
})

test('session changes invalidate a Question-owned transcript gesture and paint snapshot', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed Thought missing:\n${vt.getViewport().join('\n')}`)
  const promise = app.askQuestions([{ id: 'q1', question: 'Inspect context?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;3;${y + 1}M`)
  app.clearSessionOverrides()
  const internals = app as unknown as { handleFullscreenClick(x: number, y: number): void }
  internals.handleFullscreenClick(3, y)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a session boundary must consume the old Question gesture')
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  app.setFullscreen(false)
})

test('fullscreen Focus Approval keeps ownership while the effective fold key inspects context', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': 'ctrl+x' }))
  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await vt.waitForRender()
  const approvalY = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(approvalY >= 0, 'the transcript remains painted behind Approval')
  click(vt, 3, approvalY + 1)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1],
    'Approval fullscreen clicks may activate only the modal-safe transcript disclosure')
  vt.sendInput('\x18')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0,
    'Approval must keep allowing the semantic transcript disclosure action')
  assert.ok(vt.getViewport().join('\n').includes('Approve bash?'), 'Approval must remain visible after disclosure')
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')
  app.setFullscreen(false)
})

test('fullscreen native link activation keeps ordinary behavior during Question and Approval', async () => {
  const vt = new VirtualTerminal(100, 30)
  const opened: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    openExternalUrl: (url) => opened.push(url),
  })
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  await vt.waitForRender()
  const fullscreen = (app as unknown as {
    fullscreen?: { openUrl?: (url: string) => void }
  }).fullscreen
  assert.ok(fullscreen?.openUrl, 'the fullscreen test seam must expose the configured opener')

  const question = app.askQuestions([{ id: 'q1', question: 'Inspect this link?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  fullscreen.openUrl?.('https://question.example')
  assert.deepEqual(opened, ['https://question.example'], 'Question must not add a modal-specific OSC8 prohibition')
  vt.sendInput('\x1b')
  await assert.rejects(question, /cancelled/)

  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await vt.waitForRender()
  fullscreen.openUrl?.('https://approval.example')
  assert.deepEqual(opened, ['https://question.example', 'https://approval.example'], 'Approval must not add a modal-specific OSC8 prohibition')
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')

  fullscreen.openUrl?.('https://ordinary.example')
  assert.deepEqual(opened, ['https://question.example', 'https://approval.example', 'https://ordinary.example'], 'the opener remains available after modal ownership ends')
  app.setFullscreen(false)
})

test('Question modal inspection allowlist separates presentation from mutation', () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const internals = app as unknown as { isModalInspectionSafeHit(hitId: string): boolean }
  const allowed = [
    'user:expand:1',
    'pending-user:collapse:key',
    'user:collapse:2',
    'focus:toggle:1',
    'focus:collapse:1',
    'ptc:1:call-1',
    'message:disclosure:1',
    'message:toggle:1',
    // Image UX PR2: only the read-only occurrence FOLD is modal-safe; the
    // image body's Viewer route is explicitly rejected below.
    'attachment:collapse:1:0',
    'todo:dock',
    'todo:panel',
    'workflow:run:run-1',
    'workflow:phase:run-1:phase-1',
  ]
  for (const hitId of allowed) assert.equal(internals.isModalInspectionSafeHit(hitId), true, hitId)
  const blocked = [
    'attachment:view:1:0',
    'attachment:1:0',
    'workflow:member:run-1:1:child-1',
    'workflow:phase-agents:run-1:phase-1',
    'workflow:run-agents:run-1',
    'plugin:action',
    'link:https://example.test',
    'inert',
  ]
  for (const hitId of blocked) assert.equal(internals.isModalInspectionSafeHit(hitId), false, hitId)
})

test('Question background inspection rejects a repaint or resize between press and release', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Inspect context?', options: [{ label: 'Continue' }] }])
  await vt.waitForRender()
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed Thought missing:\n${vt.getViewport().join('\n')}`)

  // The pressed target disappears before release: the old Question gesture
  // must not fall through to the normal fullscreen path.
  vt.sendInput(`\x1b[<0;3;${y + 1}M`)
  app.setTranscript([], new Map())
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;3;${y + 1}m`)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a repainted-away target must stay inert')

  show(app, folder)
  await vt.waitForRender()
  y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `restored Thought missing:\n${vt.getViewport().join('\n')}`)
  // The snapshot changes dimensions before release; the old press cannot act
  // on the newly painted frame even if the same target returns at the cell.
  vt.sendInput(`\x1b[<0;3;${y + 1}M`)
  vt.resize(80, 24)
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;3;${y + 1}m`)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a resized frame must consume the stale gesture')
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  app.setFullscreen(false)
})

test('fullscreen + Focus OFF: Ctrl+O keeps the historical tool master — never the root bulk (plan §22.7)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 3; turn += 1) applyMixed(folder, settledThoughtTurn(turn, turn * 100))
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'Focus OFF must not enter the root-bulk branch')
  assert.equal(app.isTranscriptDetailExpanded(), true, 'the historical tool master keeps toggling')
  app.setFullscreen(false)
  app.stop()
})

test('an interior blank collapses its nested Work with the Thought header offscreen', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, offscreenThoughtTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root, then full-reveal the Bash card; scroll to the bottom
  // so the Thought header scrolls OUT of view (the settled-thought expand
  // preserves the viewport — plan 2026-08-25 — the user scrolls to the
  // tail).
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  const bashY = findRow(vt.getViewport(), 'Bash seq 1 120')
  assert.ok(bashY >= 0, `Bash card missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  app.scrollToBottom()
  await vt.waitForRender()
  let view = vt.getViewport()
  assert.ok(findFocusHeaderRow(view, true) < 0, `precondition: the header must be scrolled out of view:\n${view.join('\n')}`)
  // The tail shows the result body, then a SECOND Thinking card, then a
  // SECOND tool card. The blank row above the tool card is an INTERIOR
  // blank of the same expanded Thought (between two of its cards) — the
  // blank-row escape hatch: pre-fix that spacer belonged to the Thinking
  // secondary (a click toggled only the card), so this test discriminates
  // the new fallback.
  const echoY = findRow(view, 'Bash echo done')
  assert.ok(echoY >= 0, `the second tool card must be visible at the tail:\n${view.join('\n')}`)
  assert.ok(isBlankRow(view[echoY - 1]), `the clicked row must be a blank visual row:\n${view.join('\n')}`)
  // Click the blank row (0-based `echoY - 1`): the Thought collapses and
  // its header anchors back into view — the existing collapse anchor, no
  // new scrolling (plan §18).
  click(vt, 3, echoY)
  await vt.waitForRender()
  view = vt.getViewport()
  const joined = view.join('\n')
  // F6 nearest-container rule: the spacer is INSIDE the nested Work, so it
  // collapses that Work container (its header anchors near the top) while the
  // outer Thought stays expanded.
  assert.ok(hasFocusHeader(joined, true), `the Thought root must stay expanded:\n${joined}`)
  assert.ok(joined.includes('▸ Activity'), `the internal blank-row click must collapse the owning Work:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('a secondary content row toggles only the secondary; the adjacent blank collapses its Work', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  // The Bash card's CONTENT row toggles only the secondary: the last
  // result line proves the full-reveal, and the ROOT stays open. The
  // settled expand preserved the viewport — scroll to the tail to see the
  // full-reveal proof (plan 2026-08-25).
  const bashY = findRow(vt.getViewport(), 'Bash cmd 1')
  assert.ok(bashY >= 0, `Bash card missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  app.scrollToBottom()
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('out 1 line 39'), 'the Bash secondary must full-reveal on its own row')
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1], 'the Thought root must stay expanded')
  // Scroll back to the top: the blank row between Thinking and Bash
  // (charged to the Thinking entry) is now visible again — clicking it
  // collapses the Thought; the card's own rows never do.
  app.scrollToTop()
  await vt.waitForRender()
  const topView = vt.getViewport()
  const topBashY = findRow(topView, 'Bash cmd 1')
  assert.ok(topBashY >= 0, `Bash card missing at the top:\n${topView.join('\n')}`)
  assert.ok(isBlankRow(topView[topBashY - 1]), `the clicked row must be a blank visual row:\n${topView.join('\n')}`)
  click(vt, 3, topBashY)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), `the Thought root must stay expanded:\n${joined}`)
  assert.ok(joined.includes('▸ Activity'), `the internal blank row must collapse the owning Work:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('clicking the Thinking row toggles the secondary, never the root (plan §23.3)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  let y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), 'precondition: Thinking compact with the hint')
  const thinkY = findRow(vt.getViewport(), '🌊 Thinking')
  assert.ok(thinkY >= 0, `Thinking card missing:\n${joined}`)
  click(vt, 10, thinkY + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('(click to expand)'), `the Thinking click must full-reveal only that card:\n${joined}`)
  assert.ok(hasFocusHeader(joined, true), `the Thought root must stay expanded:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('a blank-row click inside turn 2 collapses ONLY that turn\'s nested Work (F6 nearest container)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  applyMixed(folder, settledThoughtTurn(2, 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand both roots: click each collapsed header in turn.
  let view = vt.getViewport()
  let y = findFocusHeaderRow(view, false)
  assert.ok(y >= 0, `first Thought header missing:\n${view.join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  y = findFocusHeaderRow(view, false)
  assert.ok(y >= 0, `second Thought header missing:\n${view.join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1, 2], 'precondition: both roots expanded')
  const joined = view.join('\n')
  assert.equal(countFocusHeaders(joined, true), 2, `precondition: two expanded headers visible:\n${joined}`)
  // The blank row INSIDE turn 2 (between its Thinking and Bash cards):
  // only turn 2 collapses.
  app.scrollToBottom()
  await vt.waitForRender()
  view = vt.getViewport()
  const bash2Y = findRow(view, 'Bash cmd 2')
  assert.ok(bash2Y >= 0, `turn-2 Bash card missing:\n${joined}`)
  assert.ok(isBlankRow(view[bash2Y - 1]), `the clicked row must be a blank spacer row:\n${joined}`)
  const worksBefore = app.expandedWorkOwnersForTest()
  assert.equal(worksBefore.size, 2)
  click(vt, 3, bash2Y)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1, 2], 'the Thought roots stay expanded')
  const worksAfter = app.expandedWorkOwnersForTest()
  assert.equal(worksAfter.size, 1)
  assert.ok([...worksAfter].every(owner => worksBefore.has(owner)))
  const after = vt.getViewport().join('\n')
  assert.equal(countFocusHeaders(after, true), 2, `both Thoughts stay expanded:\n${after}`)
  assert.ok(after.includes('▸ Activity'), `the OWNING Work container collapses:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('clicking a blank row that belongs to NO Thought is a no-op (plan §23.5)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  let y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  // The rows BELOW the final assistant belong to no Thought: blank clicks
  // there must be no-ops (plan §16 — never guess a "nearest Thought").
  const finalY = findRow(vt.getViewport(), 'done 1')
  assert.ok(finalY >= 0, `final assistant missing:\n${vt.getViewport().join('\n')}`)
  const blankView = vt.getViewport()
  assert.ok(isBlankRow(blankView[finalY + 2]), `the clicked row must be blank and outside every Thought region:\n${blankView.join('\n')}`)
  const before = [...app.focusExpandedTurnsForTest()]
  click(vt, 3, finalY + 3) // two blank rows below the final
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], before, 'a global blank must not collapse anything')
  const joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), `the Thought must stay expanded:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('clicks on the editor seat and the footer never collapse a Thought (plan §23.6)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  let y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  // Bottom chrome rows: the footer (row 29) and rows above it (editor
  // seat / working / queue chrome). None may reach the blank-row fallback.
  for (const row of [29, 27, 25]) {
    click(vt, 3, row)
    await vt.waitForRender()
    assert.deepEqual([...app.focusExpandedTurnsForTest()], [1],
      `a bottom-chrome click at row ${row} must not collapse the Thought`)
  }
  const joined = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(joined, true), `the Thought must stay expanded:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('the blank-row fallback never pierces an open modal overlay (plan §23.7)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  let y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'precondition: root expanded')
  // An open MODAL overlay owns the click: the blank row between Thinking and
  // Bash is INSIDE the expanded Thought, yet must NOT collapse it — and
  // must not even reach the secondary (the Thinking card stays compact:
  // pre-fix the spacer click toggled it behind the overlay). The transcript
  // search box is the ONE exempt overlay (fork X058); every other modal keeps
  // this block, including a modal stacked WITH the search box.
  const picker = app.openPicker([{ value: 'opt', label: 'option' }], () => {}, () => {})
  await vt.waitForRender()
  const overlayView = vt.getViewport()
  const bashY = findRow(overlayView, 'Bash cmd 1')
  assert.ok(bashY >= 0, `Bash card missing:\n${overlayView.join('\n')}`)
  assert.ok(isBlankRow(overlayView[bashY - 1]), `the clicked row must be blank:\n${overlayView.join('\n')}`)
  click(vt, 3, bashY)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1], 'an open modal must block the blank-row collapse')
  const after = vt.getViewport().join('\n')
  assert.ok(after.includes('(click to expand)'), `the Thinking card must stay untouched behind the overlay:\n${after}`)
  // CONCRETE rows are equally inert behind the overlay: the guard covers
  // the whole transcript hit-test, not just the blank fallback — the
  // Bash content row must not full-reveal either.
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1], 'a content row must not reach the transcript behind the overlay')
  const after2 = vt.getViewport().join('\n')
  assert.ok(!after2.includes('out 1 line 39'), `the Bash card must not full-reveal behind the overlay:\n${after2}`)
  picker.close()
  app.setFullscreen(false)
  app.stop()
})

test('the search overlay keeps background disclosure clicks live (X058)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'precondition: root expanded')

  // The search box is the ONLY visible modal: it is a viewport-passthrough
  // overlay, so the transcript disclosure underneath stays clickable.
  app.startTranscriptSearch()
  await vt.waitForRender()
  const view = vt.getViewport()
  const bashY = findRow(view, 'Bash cmd 1')
  assert.ok(bashY >= 0, `Bash card missing:\n${view.join('\n')}`)
  const previewRows = view.filter(line => line.includes('out 1 line')).length
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  const revealed = vt.getViewport()
  const revealedRows = revealed.filter(line => line.includes('out 1 line')).length
  assert.ok(revealedRows > previewRows,
    `the Bash card must full-reveal under the search box (${previewRows} -> ${revealedRows}):\n${revealed.join('\n')}`)

  // Stacking an ORDINARY modal SUPPRESSES the search box (it becomes hidden,
  // not closed): the host must treat the picker as the blocking modal — a
  // disclosure click OUTSIDE the picker rectangle must stay inert — and must
  // restore the search passthrough once the picker closes.
  const picker = app.openPicker([{ value: 'opt', label: 'option' }], () => {}, () => {}, { width: 20, maxHeight: 3 })
  await vt.waitForRender()
  const stacked = vt.getViewport().join('\n')
  assert.ok(!stacked.includes('Find transcript'), `the picker must suppress the search box:\n${stacked}`)
  const headerY = findFocusHeaderRow(vt.getViewport(), true)
  assert.ok(headerY >= 0, `expanded Thought header missing:\n${stacked}`)
  click(vt, 3, headerY + 1)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1],
    'a modal that suppressed the search box must block the transcript again')

  picker.close()
  await vt.waitForRender()
  assert.ok(vt.getViewport().some(line => line.includes('Find transcript')),
    `closing the picker must reveal the search box again:\n${vt.getViewport().join('\n')}`)
  const restoredHeaderY = findFocusHeaderRow(vt.getViewport(), true)
  assert.ok(restoredHeaderY >= 0, `expanded Thought header missing after restore:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, restoredHeaderY + 1)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [],
    'the search passthrough is restored once the blocking modal closes')
  app.closeTranscriptSearch()
  app.setFullscreen(false)
  app.stop()
})

test('resize keeps the blank-row click map aligned (plan §23.8)', async () => {
  const vt = new VirtualTerminal(100, 60)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, offscreenThoughtTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root, then full-reveal the Bash card.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let view = vt.getViewport()
  const bashY = findRow(view, 'Bash seq 1 120')
  assert.ok(bashY >= 0, `Bash card missing:\n${view.join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  // The settled expand preserved the viewport: scroll to the tail so the
  // result tail is visible (plan 2026-08-25).
  app.scrollToBottom()
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(findRow(view, 'result line 119') >= 0, 'precondition: the result tail is visible')
  // Resize: rows re-wrap — the y-regions must be re-measured, never stale.
  vt.resize(60, 40)
  await vt.waitForRender()
  view = vt.getViewport()
  const echoY = findRow(view, 'Bash echo done')
  assert.ok(echoY >= 0, `the second tool card missing after resize:\n${view.join('\n')}`)
  assert.ok(isBlankRow(view[echoY - 1]), `the clicked row must still be the interior blank after resize:\n${view.join('\n')}`)
  // The frame painted at the new size (the paint probe stamped it), so
  // the interior blank above the second tool card collapses the Thought
  // with the header anchored — no stale frame involved.
  click(vt, 3, echoY)
  await vt.waitForRender()
  const after = vt.getViewport().join('\n')
  // F6: the spacer inside the nested Work collapses that Work, not the Thought.
  assert.ok(hasFocusHeader(after, true), `the Thought must stay expanded:\n${after}`)
  assert.ok(after.includes('▸ Activity'), `the blank-row collapse must work after resize:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('a blank-row click BEFORE the first paint after a resize is dropped — rebuilds do not re-arm it (round-4 P1)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, offscreenThoughtTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root, then full-reveal the long Bash card.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let view = vt.getViewport()
  const bashY = findRow(view, 'Bash seq 1 120')
  assert.ok(bashY >= 0, `Bash card missing:\n${view.join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  // The settled expand preserved the viewport: scroll to the tail so the
  // second tool card is visible (plan 2026-08-25).
  app.scrollToBottom()
  await vt.waitForRender()
  view = vt.getViewport()
  const preEchoY = findRow(view, 'Bash echo done')
  assert.ok(preEchoY >= 0, `second tool card missing:\n${view.join('\n')}`)
  const beforeWorks = app.expandedWorkOwnersForTest()
  assert.ok(beforeWorks.size > 0)
  // Resize AND rebuild in the SAME tick, then click before ANY paint at
  // the new size: the on-screen frame still shows the old geometry — the
  // destructive blank click is dropped (a rebuild only SCHEDULES the
  // paint; it must not re-arm the guard).
  vt.resize(60, 40)
  app.setTranscript(folder.messages(), folder.turnActivities())
  click(vt, 3, preEchoY) // the OLD frame's blank position
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1], 'the pre-paint blank click must be dropped')
  assert.deepEqual(app.expandedWorkOwnersForTest(), beforeWorks, 'the stale press leaves Work disclosure unchanged')
  // After the paint at the new size, the next blank click resolves.
  view = vt.getViewport()
  const echoY = findRow(view, 'Bash echo done')
  assert.ok(echoY >= 0, `second tool card missing after the paint:\n${view.join('\n')}`)
  assert.ok(isBlankRow(view[echoY - 1]), 'the clicked row must be blank')
  click(vt, 10, echoY)
  await vt.waitForRender()
  const after = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(after, true), `the Thought must stay expanded:\n${after}`)
  assert.ok(after.includes('▸ Activity'), `the post-paint blank click must collapse the Work:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('Collapse All clears a secondary override parked on a WINDOWED-AWAY message (plan §7 review finding)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  applyMixed(folder, settledThoughtTurn(2, 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand turn 1 and full-reveal its Bash card: a per-card override on
  // turn 1's tool message.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let view = vt.getViewport()
  const bashY = findRow(view, 'Bash cmd 1')
  assert.ok(bashY >= 0, `Bash card missing:\n${view.join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  // The settled expand preserved the viewport: scroll to the tail so the
  // full-reveal proof is visible (plan 2026-08-25).
  app.scrollToBottom()
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.join('\n').includes('out 1 line 39'), 'precondition: turn-1 Bash is locally full')
  // Window turn 1 away (the transcript folds to the most recent turn):
  // the override stays PARKED on turn 1's old message objects.
  app.setTranscript(windowMessages(folder.messages(), 1), folder.turnActivities())
  await vt.waitForRender()
  // Ctrl+O #1 with NOTHING expanded IN VIEW expands the visible recent
  // root (turn 2) — the parked turn-1 root stays parked.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  const afterExpand = [...app.focusExpandedTurnsForTest()]
  assert.deepEqual(afterExpand.sort((a, b) => a - b), [1, 2]);
  assert.ok(afterExpand.includes(2), `Ctrl+O must expand the visible root first (got ${JSON.stringify(afterExpand)})`)
  // Ctrl+O #2: a visible expanded root exists → Collapse All — and the
  // bulk fold must ALSO clear the PARKED override (the round-1 contract).
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'Collapse All cleared the roots')
  // Widen the window again: turn 1 returns with the SAME message objects.
  app.setTranscript(folder.messages(), folder.turnActivities())
  await vt.waitForRender()
  // Re-expand turn 1: the parked override must NOT resurrect the old
  // full-reveal (the bulk fold's cleanup contract covers parked state).
  app.scrollToTop()
  await vt.waitForRender()
  y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `collapsed header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Bash cmd 1'), 'the returned Work actually renders')
  assert.ok(!joined.includes('out 1 line 39'), `the parked override must not resurrect the full-reveal:\n${joined}`)
  assert.ok(hasFocusHeader(joined, true), 're-expansion must work after Collapse All')
  app.setFullscreen(false)
  app.stop()
})

/** A settled turn whose LAST process row is a reasoning-only assistant
 * message (NO text block): the image pipeline keeps it as a zero-height
 * entry, so the Thought's boundary spacer visually follows the tool card
 * — the interior test must follow the VISUAL sequence, never a
 * zero-height entry (round-2 review finding). */
function reasoningTailTurn(seqBase: number): SessionEvent[] {
  return [
    eventAt('turn/start', { turn: 1 }, T0, seqBase),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'go' }],
      source: { kind: 'user' },
    }, T0 + 1, seqBase + 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'think' } }, T0 + 2, seqBase + 2),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('c1'), name: 'bash', arguments: JSON.stringify({ command: 'x' }) }, T0 + 3, seqBase + 3),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
    }, T0 + 4, seqBase + 4),
    // The reasoning-only assistant message: zero rendered rows.
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('e1'), role: 'assistant',
        content: [{ type: 'reasoning', text: 'only reasoning' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 5, seqBase + 5),
    eventAt('assistant/message', {
      turn: 1, step: 2,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 6, seqBase + 6),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 7, seqBase + 7),
  ]
}

test('a zero-height trailing process row must not turn the boundary spacer into an interior blank (round-2 P1)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, reasoningTailTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  let view = vt.getViewport()
  assert.ok(hasFocusHeader(view.join('\n'), true), 'precondition: root expanded')
  // The reasoning-only row renders NOTHING: the blank directly above the
  // final is the Thought's BOUNDARY spacer (the final follows visually) —
  // clicking it must be a no-op, never a collapse.
  const doneY = findRow(view, 'Done.')
  assert.ok(doneY >= 0, `final missing:\n${view.join('\n')}`)
  assert.ok(isBlankRow(view[doneY - 1]), 'precondition: the clicked row is blank')
  click(vt, 3, doneY)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1], 'the boundary spacer must stay a no-op')
  const after = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(after, true), `the Thought must stay expanded:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('a Thought with NO process cards: the header trailing spacer stays a no-op', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', { id: MessageId('u1'), role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, T0 + 1, 1),
    eventAt('assistant/message', { turn: 1, step: 0, message: { id: MessageId('a1'), role: 'assistant', content: [{ type: 'text', text: 'hi back' }], source: { kind: 'model', provider: 'p', model: 'm' } } }, T0 + 2, 2),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 3, 3),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const view = vt.getViewport()
  const headerY = findFocusHeaderRow(view, true)
  assert.ok(headerY >= 0, `expanded header missing:\n${view.join('\n')}`)
  // No process rows follow the header: its trailing spacer is the
  // boundary before the final — a no-op, never a collapse.
  assert.ok(isBlankRow(view[headerY + 1]), 'precondition: the row below the header is blank')
  click(vt, 3, headerY + 2)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [1], 'the no-card Thought blank must be a no-op')
  app.setFullscreen(false)
  app.stop()
})

test('the boundary spacer between two adjacent Thoughts is a no-op', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  applyMixed(folder, settledThoughtTurn(2, 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand turn 1 only.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `first Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  const view = vt.getViewport()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1], 'precondition: only turn 1 expanded')
  // The blank above turn 2's header belongs to turn 1's LAST row (the
  // final, unmarked): clicking it must never collapse turn 1 — and must
  // never touch turn 2 (its header row is not the click target).
  const t2y = findFocusHeaderRow(view, false)
  assert.ok(t2y >= 0, `turn-2 header missing:\n${view.join('\n')}`)
  assert.ok(isBlankRow(view[t2y - 1]), 'precondition: the clicked row is blank')
  click(vt, 3, t2y)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1], 'the boundary blank must not collapse the neighbor')
  const after = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(after, true), `turn 1 must stay expanded:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('the collapsed header block trailing spacer stays a no-op — never expands (plan §13/§16)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const view = vt.getViewport()
  // The collapsed block = header + preview rows; the blank BELOW the last
  // preview row is its trailing spacer — a no-op (the Thought is not
  // expanded, so nothing collapses; it must not toggle-open either).
  const toolY = findRow(view, 'Action:')
  assert.ok(toolY >= 0, `collapsed preview missing:\n${view.join('\n')}`)
  assert.ok(isBlankRow(view[toolY + 1]), 'precondition: the clicked row is blank')
  click(vt, 3, toolY + 2)
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'the collapsed block blank must not expand the Thought')
  const after = vt.getViewport().join('\n')
  assert.ok(!after.includes('🐳'), `no expansion may happen:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('Ctrl+O with a PARKED expansion on a windowed-away root still expands the visible recent roots (round-4 P1)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  for (let turn = 1; turn <= 5; turn += 1) applyMixed(folder, settledThoughtTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand turn 1 by API — the viewport only shows the most recent
  // collapsed headers, so clicking would hit the wrong turn.
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1], 'precondition: turn 1 expanded')
  // Window turn 1 away: its expansion stays PARKED in the disclosure set
  // while the projection no longer shows it.
  app.setTranscript(windowMessages(folder.messages(), 2), folder.turnActivities())
  await vt.waitForRender()
  // Ctrl+O with NOTHING expanded IN VIEW: expand the visible recent
  // roots — the parked turn-1 root must not force Collapse All.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  const expanded = [...app.focusExpandedTurnsForTest()].sort((a, b) => a - b)
  assert.ok(expanded.includes(4) && expanded.includes(5),
    `Ctrl+O must expand the visible recent roots (got ${JSON.stringify(expanded)})`)
  app.setFullscreen(false)
  app.stop()
})

test('local shell cards stay folded in fullscreen Focus even with the Ctrl+O master on (round-4 P1)', async () => {
  const vt = new VirtualTerminal(100, 60)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const long = Array.from({ length: 30 }, (_, i) => `shell line ${i}`).join('\n')
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'ls -la', result: long, status: 'ok',
  })
  // Regular: Ctrl+O turns the shell master ON and the card expands.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, 'precondition: master ON')
  assert.ok(vt.getViewport().join('\n').includes('shell line 0'), 'precondition: the card is expanded in regular')
  // Switch to fullscreen Focus: Ctrl+O owns the Thought roots there, so
  // the shell card keeps its folded state (the documented contract).
  app.setDisplayPreset('focus')
  app.setFullscreen(true)
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('shell line 0'), `the shell card must be folded in fullscreen Focus:\n${joined}`)
  assert.ok(joined.includes('shell line 29'), `the folded tail must still show:\n${joined}`)
  // The MOUSE can still full-reveal it (the per-card override wins).
  const shellY = findRow(vt.getViewport(), 'ls -la')
  assert.ok(shellY >= 0, `shell card row missing:\n${joined}`)
  click(vt, 10, shellY + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('shell line 0'), `a mouse click must full-reveal the shell card:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('gutter blocker: the fullscreen Focus hit-map stays aligned across the disclosure sequence and a resize (40 → 16)', async () => {
  // The right-gutter contract's blocker test (plan §8.3): with
  // the transcript content 2 cells narrower than the terminal, every click
  // must still hit the SAME visual block — collapsed Thought → thinking
  // secondary → resize → secondary again → root collapse — with no
  // one-row drift anywhere in the sequence.
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'run the flow' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'alpha reasoning\nalpha latest' } }, T0 + 2, 2),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('c1'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) }, T0 + 3, 3),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
    }, T0 + 4, 4),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [{ type: 'text', text: 'the final answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 5, 5),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 6, 6),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // 1. The collapsed Thought header: a click expands the process timeline.
  let lines = vt.getViewport()
  let y = findFocusHeaderRow(lines, false)
  assert.ok(y >= 0, `Thought header missing:\n${lines.join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('🌊 Thinking'), `the process timeline must appear under the expanded Thought:\n${view}`)
  assert.ok(view.includes('(click to expand)'), `the Thinking secondary must be compact with the click hint:\n${view}`)
  // 2. Click the Thinking secondary → the FULL reasoning body renders.
  lines = vt.getViewport()
  let ty = findRow(lines, '🌊 Thinking')
  assert.ok(ty >= 0, `Thinking secondary missing:\n${lines.join('\n')}`)
  click(vt, 3, ty + 1)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('alpha reasoning'), `the secondary click must reveal the full reasoning body:\n${view}`)
  assert.ok(!view.includes('(click to expand)'), `the expanded secondary must drop the click hint:\n${view}`)
  // 3. Resize 40 → 16: the hit map re-derives; clicking the SAME block
  // (now 14 content cols) collapses the secondary again. A DIFFERENT
  // cell than the previous click — the alt screen treats a fast repeat
  // at the same cell as a double-click word selection (the established
  // fullscreen-click convention).
  vt.resize(16, 24)
  await vt.waitForRender()
  lines = vt.getViewport()
  ty = lines.findIndex(line => line.includes('🌊 Thinking') || line.includes('Thin'))
  assert.ok(ty >= 0, `secondary missing after resize:\n${lines.join('\n')}`)
  click(vt, 14, ty + 1)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  // At 14 content cols the compact hint truncates ('(click to e…'), so
  // the COMPACT MARKER (▸) and the missing full body prove the collapse.
  assert.ok(view.includes('🌊 Thinking'), `the post-resize click must collapse the secondary back:\n${view}`)
  assert.ok(!view.includes('alpha reasoning'), `the collapsed secondary must hide the full body:\n${view}`)
  // 4. Click the Thought header again → the whole process collapses; the
  // click map must still land on the root, never a stray row.
  lines = vt.getViewport()
  y = findFocusHeaderRow(lines, true)
  assert.ok(y >= 0, `expanded Thought header missing:\n${lines.join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, false), `the root collapse must land on the Thought:\n${view}`)
  assert.ok(!view.includes('🌊 Thinking'), `the collapsed root must hide the process timeline:\n${view}`)
  app.setFullscreen(false)
  app.stop()
})

test('the truncated marker stays ONE row inside the gutter: a click below it still hits its block at 16 columns', async () => {
  // Review finding: the max-tokens marker row is charged to the message's
  // hit height (+1), but an unwrapped full-width marker wrapped to two
  // rows at narrow terminals while the hit-map counted one — every click
  // below it drifted a row. The marker must truncate to the transcript
  // content width (14 at 16 cols) and the NEXT turn's Thought header must
  // still expand when clicked.
  const vt = new VirtualTerminal(16, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    // Turn 1: a max-tokens turn whose final carries the truncated marker.
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'first run' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [{ type: 'text', text: 'Useful partial conclusion.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 2, 2),
    eventAt('turn/end', { turn: 1, reason: { kind: 'max-tokens' } }, T0 + 3, 3),
    // Turn 2: a settled turn whose (collapsed) Thought header renders
    // BELOW the marker — the hit-map drift target.
    eventAt('turn/start', { turn: 2 }, T0 + 4, 4),
    eventAt('user/message', {
      id: MessageId('u2'), role: 'user',
      content: [{ type: 'text', text: 'second run' }],
      source: { kind: 'user' },
    }, T0 + 5, 5),
    eventAt('tool/call', { turn: 2, step: 0, callId: ToolCallId('c2'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) }, T0 + 6, 6),
    eventAt('tool/result', {
      turn: 2, step: 0,
      message: {
        id: MessageId('r2'), role: 'tool',
        toolCallId: ToolCallId('c2'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('c2') },
      },
    }, T0 + 7, 7),
    eventAt('assistant/message', {
      turn: 2, step: 1,
      message: {
        id: MessageId('a2'), role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 8, 8),
    eventAt('turn/end', { turn: 2, reason: { kind: 'completed' } }, T0 + 9, 9),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  let lines = vt.getViewport()
  const marker = lines.findIndex(line => line.includes('output may'))
  assert.ok(marker >= 0, `truncated marker missing:\n${lines.join('\n')}`)
  // ONE row inside the 14-col content width — never a wrapped second line
  // (a wrapped marker would add a framebuffer row the hit-map does not
  // count and shift every click below it).
  assert.ok(visibleWidth(lines[marker]!) <= transcriptContentWidth(16),
    `the marker must fit the 14-col content width: ${JSON.stringify(lines[marker])}`)
  assert.ok(!lines[marker + 1]!.includes('truncated'),
    `the marker must be exactly ONE row:\n${lines.join('\n')}`)
  // Click turn 2's Thought header (BELOW the marker): the hit-map must
  // land on the Thought — a one-row drift would hit turn 2's user row
  // above it and leave the Thought collapsed.
  const thoughtY = lines.findIndex((line, index) => index > marker && hasFocusHeader(line, false))
  assert.ok(thoughtY > marker, `turn-2 Thought header missing below the marker:\n${lines.join('\n')}`)
  click(vt, 3, thoughtY + 1)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, true), `the post-marker click must expand turn 2 (no row drift):\n${view}`)
  app.setFullscreen(false)
  app.stop()
})

test('editor/footer clicks are clipped OUT of the transcript hit-test when scrolled up (review P1)', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, offscreenThoughtTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the root and full-reveal the long Bash card: tall content.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  let view = vt.getViewport()
  const bashY = findRow(view, 'Bash seq 1 120')
  assert.ok(bashY >= 0, `Bash card missing:\n${view.join('\n')}`)
  click(vt, 10, bashY + 1)
  await vt.waitForRender()
  // The settled expand preserved the viewport: scroll to the tail so the
  // full-reveal proof is visible (plan 2026-08-25).
  app.scrollToBottom()
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.join('\n').includes('result line 119'), 'precondition: the Bash card is full')
  // Scroll UP so scrollTop = 0 while the content still overflows: the
  // pre-clip code translated a bottom-chrome click into
  // `y - header + scrollTop` — a REAL transcript row (here: the marked
  // result body) and collapsed the Thought.
  app.scrollToTop()
  await vt.waitForRender()
  const scroll = app.fullscreenScrollForTest()
  assert.ok(scroll !== undefined && scroll.maxScrollTop > 0, 'precondition: the content overflows the viewport')
  // Every row at/after `viewportHeight` (0-based rowInScroll) lies BELOW
  // the scroll pane — the working/editor/footer chrome: strict no-ops.
  for (let row = scroll.viewportHeight + 1; row <= 29; row += 1) {
    click(vt, 3, row + 1)
    await vt.waitForRender()
    assert.deepEqual([...app.focusExpandedTurnsForTest()].sort(), [1],
      `a chrome click at row ${row} must never reach the transcript`)
  }
  // The Bash card is untouched: still full at the bottom.
  app.scrollToBottom()
  await vt.waitForRender()
  const after = vt.getViewport().join('\n')
  assert.ok(after.includes('result line 119'), `the Bash full-reveal must survive chrome clicks:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

test('Collapse All keeps a local shell card mouse-expanded (its override is not a Focus-secondary) (review P2)', async () => {
  const vt = new VirtualTerminal(100, 60)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, settledThoughtTurn(1, 0))
  const long = Array.from({ length: 30 }, (_, i) => `shell line ${i}`).join('\n')
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'ls -la', result: long, status: 'ok',
  })
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  // Expand the Thought by clicking its header.
  let y = findFocusHeaderRow(vt.getViewport(), false)
  assert.ok(y >= 0, `Thought header missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  // Mouse-expand the local shell card (fullscreen Focus owns its detail
  // through the per-card override).
  let view = vt.getViewport()
  const shellY = findRow(view, 'ls -la')
  assert.ok(shellY >= 0, `shell card missing:\n${view.join('\n')}`)
  click(vt, 10, shellY + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.join('\n').includes('shell line 0'), 'precondition: the shell card is mouse-expanded')
  // Ctrl+O Collapse All: the Thought roots fold, the shell card is NOT a
  // Focus-secondary of any root — its override must survive.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'Collapse All cleared the roots')
  const after = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(after, false), `the Thought must be collapsed:\n${after}`)
  assert.ok(after.includes('shell line 0'), `the shell card must keep its mouse full-reveal:\n${after}`)
  app.setFullscreen(false)
  app.stop()
})

// ---------------------------------------------------------------------------
// Temporary search presentation target (plan §6, §9)
// ---------------------------------------------------------------------------

test('search target: clearing restores the user collapsed Thought (runtime-like sequence)', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const messages = folder.messages()
  const thinking = messages.find(m => m.kind === 'thinking')
  assert.ok(thinking !== undefined, 'fixture: the thinking card exists')
  assert.ok(!hasFocusHeader(vt.getViewport().join('\n'), true), 'precondition: the Thought is collapsed')

  app.setTranscriptSearchTarget({
    query: 'locating',
    match: { id: 0, turn: 1, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: thinking,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, true), 'the temporary reveal opens the owner Thought')
  assert.ok(view.includes('\n  locating the transcript path'), 'the matched reasoning is full')
  assert.equal(app.isThinkingExpanded(), false, 'the bulk preference is never written by search')

  app.setTranscriptSearchTarget(undefined)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!hasFocusHeader(view, true), 'clearing the target restores the collapsed Thought')
  assert.ok(!view.includes('\n  locating the transcript path'), 'the temporary full reveal is gone')
  app.setFullscreen(false)
  app.stop()
})

test('search target: surfaced context stays visible without opening its Thought', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('search-context'), role: 'user',
      content: [{ type: 'text', text: 'surfaced context' }],
      source: { kind: 'plugin', plugin: 'search-context' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', {
      turn: 1, step: 0,
      chunk: { type: 'reasoning-delta', index: 0, text: 'hidden search thinking' },
    }, T0 + 2, 2),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const context = folder.messages().find(message => message.kind === 'system' && message.context === true)
  assert.ok(context !== undefined, 'fixture: injected context folds to a surfaced system row')
  const collapsed = vt.getViewport().join('\n')
  assert.ok(!hasFocusHeader(collapsed, true), 'precondition: the Thought is collapsed')
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [], 'precondition: no durable Thought root is expanded')
  const collapsedThinkingRows = collapsed.split('\n').filter(line => line.includes('hidden search thinking')).length

  app.setTranscriptSearchTarget({
    query: 'surfaced context',
    match: { id: 0, turn: 1, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: context,
  })
  await vt.waitForRender()
  const searched = vt.getViewport().join('\n')
  assert.ok(searched.includes('surfaced context'), 'the visible context row remains searchable')
  assert.ok(!hasFocusHeader(searched, true), 'searching surfaced context must not open its Thought')
  assert.equal(searched.split('\n').filter(line => line.includes('hidden search thinking')).length, collapsedThinkingRows,
    'searching context must not add a revealed process row')
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [], 'context search must remain a temporary row reveal')

  app.setTranscriptSearchTarget(undefined)
  await vt.waitForRender()
  const dismissed = vt.getViewport().join('\n')
  assert.ok(!hasFocusHeader(dismissed, true), 'dismissing context search preserves the collapsed Thought')
  assert.deepEqual([...app.focusExpandedTurnsForTest()], [], 'dismissal must not promote a context search root')
  app.setFullscreen(false)
  app.stop()
})

test('surfaced context keeps its local expansion when its Thought is toggled', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('local-context'), role: 'user',
      content: [{ type: 'text', text: 'surfaced context\ncontext detail line' }],
      source: { kind: 'plugin', plugin: 'local-context' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', {
      turn: 1, step: 0,
      chunk: { type: 'reasoning-delta', index: 0, text: 'hidden reasoning' },
    }, T0 + 2, 2),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('local-context-tool'),
      name: 'read', arguments: JSON.stringify({ path: 'context.txt' }),
    }, T0 + 3, 3),
  ])
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()

  let view = vt.getViewport()
  const contextRow = findRow(view, 'Context injection local-context')
  assert.ok(contextRow >= 0, `surfaced context row missing:\n${view.join('\n')}`)
  assert.ok(!view.join('\n').includes('context detail line'), 'precondition: context starts folded')
  click(vt, 8, contextRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.join('\n').includes('context detail line'), 'the context row must expand locally')

  app.expandFocusTurn(1)
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'the Thought must open')
  const expandedHeader = findFocusHeaderRow(vt.getViewport(), true)
  assert.ok(expandedHeader >= 0)
  click(vt, 8, expandedHeader + 1)
  await vt.waitForRender()
  const collapsed = vt.getViewport().join('\n')
  assert.ok(!hasFocusHeader(collapsed, true), 'the Thought must close again')
  assert.ok(collapsed.includes('context detail line'),
    'collapsing the Thought must not clear the surfaced context local disclosure')
  app.setFullscreen(false)
  app.stop()
})

test('search-revealing an old tool does not Thought-expand unrelated surfaced context', async () => {
  const vt = new VirtualTerminal(100, 60)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('old-context'), role: 'user',
      content: [{ type: 'text', text: 'old surfaced context\nold context detail line' }],
      source: { kind: 'plugin', plugin: 'old-context' },
    }, T0 + 1, 1),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('old-context-tool'),
      name: 'read', arguments: JSON.stringify({ path: 'old-context.txt' }),
    }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('old-context-answer'), role: 'assistant', content: [{ type: 'text', text: 'old answer' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 4, 4),
  ])
  for (let turn = 2; turn <= 4; turn += 1) applyMixed(folder, miniTurn(turn, turn * 100))
  app.setDisplayPreset('focus')
  app.setTranscriptDetailExpanded(true)
  show(app, folder)
  await vt.waitForRender()
  const tool = folder.messages().find((message): message is Extract<TranscriptMessage, { kind: 'tool' }> => message.kind === 'tool' && message.turn === 1)
  assert.ok(tool !== undefined, 'fixture: the old tool exists')
  const collapsed = vt.getViewport().join('\n')
  assert.ok(!collapsed.includes('old context detail line'), 'precondition: the old context starts folded')

  app.revealSearchMatch(tool)
  await vt.waitForRender()
  const revealed = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(revealed, true), 'search must reveal the old Thought')
  assert.ok(revealed.includes('old-context.txt'), `the searched tool must be visible:\n${revealed}`)
  assert.ok(!revealed.includes('old context detail line'),
    'searching the tool must not owner-expand unrelated surfaced context')
  app.stop()
})

test('search target: a nested PTC hit expands the ancestor path to the child body', async () => {
  const child: TranscriptToolMessage = {
    kind: 'tool', turn: 1, name: 'bash', args: '{"cmd":"tests"}', result: 'grandchild-needle output',
    status: 'ok', subCallId: 'child-1', parentCallId: 'root-1', rootCallId: 'root-1',
  }
  const root: TranscriptToolMessage = {
    kind: 'tool', turn: 1, name: 'run_code', args: '{}', result: 'ok', status: 'ok',
    subCalls: [child], subCallId: undefined,
  }
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscript([root])
  app.setTranscriptSearchTarget({
    query: 'grandchild-needle',
    match: {
      id: 0, turn: 1, occurrence: 0,
      source: { kind: 'subcall-field', subCallIds: ['child-1'], field: 'result' },
      sourceOccurrence: 0,
    },
    message: root,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('grandchild-needle output'), `the matched sub-call body must be visible:\n${view}`)
  app.setFullscreen(false)
  app.stop()
})

test('search target: scrollToSearchTarget anchors an old occurrence in fullscreen', async () => {
  const { vt, app } = startApp()
  const messages: Array<{ kind: 'user'; turn: number; text: string }> = []
  for (let turn = 0; turn < 60; turn += 1) messages.push({ kind: 'user', turn, text: `turn ${turn} filler content` })
  // A deep historical target in the middle of a long transcript.
  const target = { kind: 'user' as const, turn: 5, text: 'a uniquely deep needle target' }
  messages[5] = target
  app.setFullscreen(true)
  app.setTranscript(messages)
  app.scrollToBottom()
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('deep needle'), 'precondition: the target is scrolled away')

  app.setTranscriptSearchTarget({
    query: 'deep needle',
    match: { id: 5, turn: 5, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: target,
  })
  app.scrollToSearchTarget()
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('deep needle'), 'the exact occurrence must be anchored into view')
  app.setFullscreen(false)
  app.stop()
})

test('search target: clicking the search-opened Thought header collapses it on the first click', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const thinking = folder.messages().find(message => message.kind === 'thinking')
  assert.ok(thinking !== undefined, 'fixture: the thinking card exists')
  app.setTranscriptSearchTarget({
    query: 'locating',
    match: { id: 0, turn: 1, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: thinking,
  })
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'precondition: the search target opens the Thought')
  const y = findFocusHeaderRow(vt.getViewport(), true)
  assert.ok(y >= 0)
  click(vt, 3, y + 1)
  await vt.waitForRender()
  assert.ok(!hasFocusHeader(vt.getViewport().join('\n'), true), 'the FIRST header click must collapse the search-opened Thought')
  // A passive reflow that replaces the representative card object must NOT
  // re-grant the reveal the user just revoked (perf plan S2 §5.1).
  app.rebindTranscriptSearchTarget({ ...thinking } as typeof thinking)
  await vt.waitForRender()
  assert.equal(app.transcriptSearchPresentationForTest()?.revealGranted, false,
    'a passive rebind must preserve the revoked reveal grant')
  assert.ok(!hasFocusHeader(vt.getViewport().join('\n'), true),
    'the reflowed card must not resurrect the collapsed Thought')
  app.setFullscreen(false)
  app.stop()
})

test('search target: Ctrl+O collapses a search-only Thought instead of expanding recent roots', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  app.setFullscreen(true)
  await vt.waitForRender()
  const thinking = folder.messages().find(message => message.kind === 'thinking')
  assert.ok(thinking !== undefined)
  app.setTranscriptSearchTarget({
    query: 'locating',
    match: { id: 0, turn: 1, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: thinking,
  })
  await vt.waitForRender()
  assert.ok(hasFocusHeader(vt.getViewport().join('\n'), true), 'precondition: the search target opens the Thought')
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.ok(!hasFocusHeader(vt.getViewport().join('\n'), true), 'Ctrl+O must Collapse All (revoke the search reveal), not expand recent roots')
  app.setFullscreen(false)
  app.stop()
})

// ── Synthetic-Action repaint (presentation-convergence addendum v2 §39) ───

test('collapsed Focus repaints the Action line and action stats when synthetic evidence lands', async () => {
  const { vt, app } = startApp()
  const folder = new TranscriptFolder()
  applyMixed(folder, runningTurn(0))
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Action:  Read src/transcript.ts'), `the initial Action line:\n${joined}`)
  assert.ok(joined.includes('1 action'), `the initial action total:\n${joined}`)

  // A retry lands WITHOUT any genuine tool-state mutation: the header stats
  // and the collapsed Action line must both refresh.
  folder.apply([eventAt('llm/retry', { turn: 1, step: 1, retry: 1, delayMs: 2_000, failure: { code: 'X', message: 'x' } }, T0 + 4, 4)])
  show(app, folder)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('2 actions'), `the action total repaints:\n${joined}`)
  assert.ok(joined.includes('retry ×1'), `the subtype stat repaints:\n${joined}`)
  assert.ok(joined.includes('Action:  Retry 1 in 2s · X: x'), `the Action line repaints:\n${joined}`)

  // Another retry lands next: same repaint requirement.
  folder.apply([eventAt('llm/retry', { turn: 1, step: 2, retry: 2, delayMs: 4_000, failure: { code: 'X', message: 'y' } }, T0 + 5, 5)])
  show(app, folder)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('3 actions'), `the retry counts:\n${joined}`)
  assert.ok(joined.includes('Action:  Retry 2 in 4s · X: y'), `the latest retry owns the Action line:\n${joined}`)
  app.stop()
})

// ── TOOL_NOT_STARTED standalone diagnostic (DSH 0.1.7-rc.2 compat) ────────

/** A settled turn whose only process-plane evidence is a not-started
 * recovery diagnostic for a requested `bash` call. */
function notStartedTurn(): SessionEvent[] {
  return [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'run the checks' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/message', {
      turn: 1, step: 0,
      message: {
        id: MessageId('a1'), role: 'assistant',
        content: [
          { type: 'text', text: 'checking.' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'bash', arguments: '{"command":"ls"}' },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
    }, T0 + 2, 2),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.' }],
        isError: true,
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
      error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 1, reason: { kind: 'interrupted' } }, T0 + 4, 4),
  ]
}

test('Focus keeps a TOOL_NOT_STARTED diagnostic standalone: no Action slot, no action count, no plugin renderer', async () => {
  const { RendererRegistry } = await import('../../src/extension/internal/renderer-registry.ts')
  const registry = new RendererRegistry()
  registry.registerToolRenderer({
    id: 'probe', toolName: 'bash',
    render: () => ({ kind: 'text', spans: [{ text: 'PLUGIN_TOOL_RENDERER_SHOULD_NOT_RUN' }] }),
  }, 'plugin')
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { renderers: registry })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, notStartedTurn())
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')

  assert.ok(!view.includes('PLUGIN_TOOL_RENDERER_SHOULD_NOT_RUN'),
    `the keyed extension tool renderer must never present a not-started row:\n${view}`)
  assert.ok(view.includes('Tool request not started · Bash'),
    `the diagnostic is visible in the DEFAULT collapsed Focus view:\n${view}`)
  assert.ok(!view.includes('Action:'),
    `the diagnostic never becomes the collapsed Action owner:\n${view}`)
  assert.ok(!/\d+ actions?/.test(view),
    `the diagnostic is not counted in the action stats:\n${view}`)
  assert.ok(!view.includes('[ok]') && !view.includes('[running]'),
    `no executed-tool lifecycle pill is fabricated:\n${view}`)

  // Opening the turn root reveals the diagnostic as a STANDALONE attention
  // row (the shared classification already provides this — no Focus-specific
  // predicate): never inside a Work span, never an executed tool card.
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = vt.getViewport().join('\n')
  assert.ok(expanded.includes('Tool request not started · Bash'),
    `the expanded Thought shows the standalone not-started diagnostic:\n${expanded}`)
  assert.ok(expanded.includes('interrupted before the Harness recorded it as started'),
    `the expanded diagnostic keeps the DSH recovery guidance:\n${expanded}`)
  assert.ok(!expanded.includes('PLUGIN_TOOL_RENDERER_SHOULD_NOT_RUN'),
    `the plugin tool renderer stays bypassed when expanded:\n${expanded}`)
  assert.ok(!expanded.includes('Action:'),
    `the expanded turn owns no Action slot:\n${expanded}`)
  app.stop()
})

// ── Collapsed-Focus controls: the OTHER attention origins keep their
// turn-level presentation and are NOT hoisted standalone (P1 fix) ────────

/** A turn closed with the given end reason, carrying one real tool call so
 * the turn has ordinary work beside the terminal fact. */
function closedReasonTurn(reason: Record<string, unknown>): SessionEvent[] {
  return [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u1'), role: 'user',
      content: [{ type: 'text', text: 'do work' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('c1'), name: 'bash', arguments: JSON.stringify({ command: 'ls' }) }, T0 + 2, 2),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r1'), role: 'tool',
        toolCallId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('c1') },
      },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 1, reason }, T0 + 4, 4),
  ]
}

test('collapsed Focus keeps turn-error/interrupted/max-tokens inside the Thought (no standalone duplicates)', async () => {
  // Each case: the Focus header keeps its turn-level status label, and the
  // synthetic terminal row's text appears ONLY inside the Thought's own
  // labeled slots — never as a standalone hoisted card duplicating the fact.
  const cases: ReadonlyArray<{ name: string; reason: Record<string, unknown>; label: RegExp; synthetic: RegExp; allowedOn: RegExp }> = [
    {
      name: 'turn-error',
      reason: { kind: 'error', error: { code: 'E', message: 'boom' } },
      label: /Failed/,
      synthetic: /E: boom/,
      allowedOn: /^Error:/,
    },
    {
      name: 'turn-interrupted',
      reason: { kind: 'aborted' },
      label: /Interrupted/,
      synthetic: /cancelled by user/,
      allowedOn: /^Error:/,
    },
    {
      name: 'turn-max-tokens',
      reason: { kind: 'max-tokens' },
      label: /Max tokens/,
      synthetic: /max tokens reached/,
      allowedOn: /^Error:/,
    },
  ]
  for (const testCase of cases) {
    const { vt, app } = startApp()
    const folder = new TranscriptFolder()
    applyMixed(folder, closedReasonTurn(testCase.reason))
    app.setDisplayPreset('focus')
    show(app, folder)
    await vt.waitForRender()
    const view = vt.getViewport().join('\n')
    assert.ok(testCase.label.test(view), `${testCase.name}: the Focus header keeps its turn-level status label:\n${view}`)
    const occurrences = view.split('\n').filter(line => testCase.synthetic.test(line))
    assert.ok(occurrences.every(line => testCase.allowedOn.test(line)),
      `${testCase.name}: the synthetic terminal fact stays inside the Thought's labeled slots, never a standalone duplicate:\n${view}`)
    // The process allows ONE live TuiApp: dispose before the next case.
    startedApps.delete(app)
    if (!app.isDisposed()) app.dispose()
  }
})

test('a TOOL_NOT_STARTED diagnostic title never keeps a stale truncation after a resize', async () => {
  const vt = new VirtualTerminal(24, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  applyMixed(folder, notStartedTurn())
  app.setDisplayPreset('focus')
  show(app, folder)
  await vt.waitForRender()
  const narrow = vt.getViewport().join('\n')
  assert.ok(narrow.includes('Tool request not sta'), `the narrow terminal truncates the diagnostic title:\n${narrow}`)
  assert.ok(!narrow.includes('· Bash'), `the narrow terminal cuts the tool identity:\n${narrow}`)

  vt.resize(100, 30)
  await vt.waitForRender()
  const wide = vt.getViewport().join('\n')
  assert.ok(wide.includes('Tool request not started · Bash'),
    `the wide terminal rebuilds the title without the stale truncation (collapsed):\n${wide}`)

  // The expanded layout bakes the title row too.
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  vt.resize(24, 24)
  await vt.waitForRender()
  const narrowExpanded = vt.getViewport().join('\n')
  assert.ok(!narrowExpanded.includes('· Bash'), `the narrow EXPANDED terminal cuts the identity again:\n${narrowExpanded}`)
  vt.resize(100, 30)
  await vt.waitForRender()
  const wideExpanded = vt.getViewport().join('\n')
  assert.ok(wideExpanded.includes('Tool request not started · Bash'),
    `the wide EXPANDED terminal rebuilds the title (no stale truncation):\n${wideExpanded}`)
  app.stop()
})

// ── Snapshot Context follows the Thought (2026-10-19 Owner decision) ──────

/** One durable `time-context` Snapshot injection in its official source shape. */
function focusSnapshotEvent(id: string, text: string, time: number, seq: number): SessionEvent {
  return eventAt('user/message', {
    id: MessageId(id), role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', body: text }] },
  }, time, seq)
}

test('collapsed Focus hides an opening time-context snapshot and restores it inside the expanded Thought', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('focus-snap-u1'), role: 'user',
      content: [{ type: 'text', text: 'go' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    focusSnapshotEvent('focus-snap-ctx', 'FOCUS_SNAPSHOT time reading', T0 + 2, 2),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'reasoning' } }, T0 + 3, 3),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('focus-snap-c1'), name: 'read', arguments: '{}' }, T0 + 4, 4),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('focus-snap-r1'), role: 'tool', toolCallId: ToolCallId('focus-snap-c1'),
        content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: ToolCallId('focus-snap-c1') },
      },
    }, T0 + 5, 5),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('focus-snap-final'), role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 6, 6),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 9000, 7),
  ])
  show(app, folder)
  await vt.waitForRender()
  const collapsed = vt.getViewport().join('\n')
  assert.equal(countFocusHeaders(collapsed), 1, `one Thought for the turn:\n${collapsed}`)
  assert.ok(!collapsed.includes('FOCUS_SNAPSHOT'),
    `the opening Snapshot must not surface outside the collapsed Thought:\n${collapsed}`)
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const expanded = lines.join('\n')
  assert.equal(expanded.split('FOCUS_SNAPSHOT').length - 1, 1, `the Snapshot is restored exactly once:\n${expanded}`)
  const headerRow = findFocusHeaderRow(lines)
  const snapshotRow = lines.findIndex(line => line.includes('FOCUS_SNAPSHOT'))
  const toolRow = lines.findIndex(line => /Read\b/.test(line))
  assert.ok(headerRow >= 0 && snapshotRow > headerRow, `the Snapshot lives inside the expanded Thought:\n${expanded}`)
  assert.ok(toolRow < 0 || snapshotRow < toolRow, `the Snapshot keeps its raw order before the Process rows:\n${expanded}`)
})

test('collapsed Focus keeps a mixed instructions+snapshot cluster above the Thought', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('mixed-focus-u1'), role: 'user',
      content: [{ type: 'text', text: 'go' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('user/message', {
      id: MessageId('mixed-focus-inst'), role: 'user',
      content: [{ type: 'text', text: 'instructions body' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [{ path: 'AGENTS.md' }] },
    }, T0 + 2, 2),
    focusSnapshotEvent('mixed-focus-snap', 'MIXED_FOCUS_SNAPSHOT reading', T0 + 3, 3),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'reasoning' } }, T0 + 4, 4),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('mixed-focus-c1'), name: 'read', arguments: '{}' }, T0 + 5, 5),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('mixed-focus-final'), role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 6, 6),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 9000, 7),
  ])
  show(app, folder)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const collapsed = lines.join('\n')
  assert.match(collapsed, /Context · 2 injections/u, `the mixed cluster keeps one visible header:\n${collapsed}`)
  assert.ok(!collapsed.includes('MIXED_FOCUS_SNAPSHOT'), 'the cluster members stay behind their disclosure')
  const headerRow = findFocusHeaderRow(lines)
  const clusterRow = lines.findIndex(line => line.includes('Context · 2 injections'))
  assert.ok(headerRow >= 0 && clusterRow >= 0 && clusterRow < headerRow,
    `the mixed cluster keeps its foundation position above the Thought:\n${collapsed}`)
  // The cluster is the turn's opening foundation; it is not hoisted INTO the
  // Thought nor torn apart by the fold.
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  const expanded = vt.getViewport().join('\n')
  assert.match(expanded, /▾ .*Context · 2 injections/u, `the cluster remains operable:\n${expanded}`)
  assert.ok(expanded.includes('MIXED_FOCUS_SNAPSHOT'), 'the Snapshot member is reachable through the cluster')
})

test('expanded Focus inserts the live Preparing call after every nested Work part', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('focus-prep-u1'), role: 'user',
      content: [{ type: 'text', text: 'go' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    focusSnapshotEvent('focus-prep-snap-a', 'time A', T0 + 2, 2),
    focusSnapshotEvent('focus-prep-snap-b', 'time B', T0 + 3, 3),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'reasoning' } }, T0 + 4, 4),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('focus-prep-c1'), name: 'read', arguments: '{}' }, T0 + 5, 5),
  ])
  show(app, folder, [
    { callId: 'focus-prep-live', argumentBytes: 3, turn: 1, step: 0, index: 0, name: 'bash', summary: 'pnpm test' },
  ])
  app.expandFocusTurn(1)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const joined = lines.join('\n')
  assert.ok(hasFocusHeader(joined, true), `precondition: the Thought is open:\n${joined}`)
  const clusterRow = lines.findIndex(line => line.includes('Context · 2 injections'))
  const toolRow = lines.findIndex(line => /Read\b/.test(line))
  const preparingRow = lines.findIndex(line => line.includes('Preparing Bash'))
  assert.ok(clusterRow >= 0, `the nested snapshot cluster renders inside the Work:\n${joined}`)
  assert.ok(toolRow >= 0, `the durable Tool renders:\n${joined}`)
  assert.ok(preparingRow >= 0, `the live call renders:\n${joined}`)
  assert.ok(preparingRow > clusterRow, `the live call follows the nested cluster header:\n${joined}`)
  assert.ok(preparingRow > toolRow, `the live call follows every durable Work part:\n${joined}`)
})

test('a late older-step settlement never releases the latest pending final in the real TuiApp sink', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('older-step-u'), role: 'user',
      content: [{ type: 'text', text: 'older-step prompt' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('step/start', { turn: 1, step: 2 }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 1, step: 2,
      message: { id: MessageId('older-step-latest'), role: 'assistant', content: [{ type: 'text', text: 'LATEST_STEP_PENDING' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('step/end', { turn: 1, step: 2 }, T0 + 4, 4),
    eventAt('command/run', { commandId: 'older-step-cmd', name: 'model', source: { kind: 'user' } }, T0 + 5, 5),
    eventAt('command/done', { commandId: 'older-step-cmd', kind: 'success', text: 'switched' }, T0 + 6, 6),
    // A late durable settlement for the OLDER step, appended after the command:
    // the physical tail is not the structural latest step.
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('older-step-evidence'), role: 'assistant', content: [{ type: 'text', text: 'OLDER_STEP_EVIDENCE' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 7, 7),
  ])
  show(app, folder)
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('OLDER_STEP_EVIDENCE'), `the older-step evidence stays visible in the expanded sink:\n${joined}`)
  assert.equal(joined.includes('LATEST_STEP_PENDING'), false,
    'the real latest-step pending final is not painted before turn/end')

  applyMixed(folder, [eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 8, 8)])
  show(app, folder)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.equal((joined.match(/LATEST_STEP_PENDING/g) ?? []).length, 1,
    `exactly one qualified final is painted after turn/end:\n${joined}`)
  assert.equal((joined.match(/OLDER_STEP_EVIDENCE/g) ?? []).length, 1,
    'the older-step evidence remains retained after the final')
  app.stop()
})

test('a live Focus run stays after a trailing foreign replay fence', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 0 }, T0, 0),
    eventAt('tool/call', { turn: 0, step: 0, callId: ToolCallId('tail-a'), name: 'read', arguments: '{}' }, T0 + 1, 1),
    eventAt('tool/result', {
      turn: 0, step: 0,
      message: { id: MessageId('tail-ar'), role: 'tool', toolCallId: ToolCallId('tail-a'), content: [{ type: 'text', text: 'A result' }], source: { kind: 'tool', callId: ToolCallId('tail-a') } },
    }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 0, step: 1,
      message: { id: MessageId('tail-af'), role: 'assistant', content: [{ type: 'text', text: 'A final' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 0, reason: { kind: 'completed' } }, T0 + 4, 4),
    eventAt('turn/start', { turn: 1 }, T0 + 5, 5),
    eventAt('user/message', {
      id: MessageId('tail-u'), role: 'user', content: [{ type: 'text', text: 'B prompt' }], source: { kind: 'user' },
    }, T0 + 6, 6),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('tail-b1'), name: 'read', arguments: '{}' }, T0 + 7, 7),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: { id: MessageId('tail-b1r'), role: 'tool', toolCallId: ToolCallId('tail-b1'), content: [{ type: 'text', text: 'B1 result' }], source: { kind: 'tool', callId: ToolCallId('tail-b1') } },
    }, T0 + 8, 8),
    eventAt('step/end', { turn: 1, step: 0 }, T0 + 9, 9),
    // The raw tail is a late orphan result of the settled Turn A: an independent
    // hard fence, with NO Turn-1 continuation after it.
    eventAt('tool/result', {
      turn: 0, step: 9,
      message: { id: MessageId('tail-late'), role: 'tool', toolCallId: ToolCallId('tail-late-c'), content: [{ type: 'text', text: 'LATE_TAIL_REPLAY' }], source: { kind: 'tool', callId: ToolCallId('tail-late-c') } },
    }, T0 + 10, 10),
  ])
  show(app, folder, [
    { callId: 'tail-live', turn: 1, step: 1, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const blocks = (app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly turn?: number
      readonly message?: { readonly text?: string; readonly turn?: number; readonly kind?: string }
      readonly containerPath?: readonly { readonly kind: string }[]
    }[]
  }).transcriptBlocks(new Set([1]))
  // The late orphan card is the raw Turn-0 TOOL message; the Turn-0 assistant
  // final is emitted at the end of its own collapsed Activity.
  const replayIndex = blocks.findIndex(block => block.kind === 'message'
    && block.message?.turn === 0 && block.message.kind === 'tool')
  const previewIndex = blocks.findIndex(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  assert.ok(replayIndex >= 0, 'the replay fence is visible')
  assert.ok(previewIndex > replayIndex,
    `the live call fails open AFTER the independent replay fence:\n${JSON.stringify({ replayIndex, previewIndex })}`)
  assert.equal(blocks[previewIndex]?.containerPath, undefined, 'no Focus ancestry across the fence')
  app.stop()
})

test('a hidden pending Assistant beyond a replay fence lends no root to a live run', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 0 }, T0, 0),
    eventAt('tool/call', { turn: 0, step: 0, callId: ToolCallId('pend-a'), name: 'read', arguments: '{}' }, T0 + 1, 1),
    eventAt('tool/result', {
      turn: 0, step: 0,
      message: { id: MessageId('pend-ar'), role: 'tool', toolCallId: ToolCallId('pend-a'), content: [{ type: 'text', text: 'A result' }], source: { kind: 'tool', callId: ToolCallId('pend-a') } },
    }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 0, step: 1,
      message: { id: MessageId('pend-af'), role: 'assistant', content: [{ type: 'text', text: 'A final' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 0, reason: { kind: 'completed' } }, T0 + 4, 4),
    eventAt('turn/start', { turn: 1 }, T0 + 5, 5),
    eventAt('user/message', {
      id: MessageId('pend-u'), role: 'user', content: [{ type: 'text', text: 'B prompt' }], source: { kind: 'user' },
    }, T0 + 6, 6),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('pend-b1'), name: 'read', arguments: '{}' }, T0 + 7, 7),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: { id: MessageId('pend-b1r'), role: 'tool', toolCallId: ToolCallId('pend-b1'), content: [{ type: 'text', text: 'B1 result' }], source: { kind: 'tool', callId: ToolCallId('pend-b1') } },
    }, T0 + 8, 8),
    eventAt('step/end', { turn: 1, step: 0 }, T0 + 9, 9),
    eventAt('tool/result', {
      turn: 0, step: 9,
      message: { id: MessageId('pend-late'), role: 'tool', toolCallId: ToolCallId('pend-late-c'), content: [{ type: 'text', text: 'LATE_PENDING_REPLAY' }], source: { kind: 'tool', callId: ToolCallId('pend-late-c') } },
    }, T0 + 10, 10),
    // The structural latest step settles in the DISJOINT secondary region; it
    // is still the pending final, hidden, and its raw tail is NOT a member of
    // the primary region that owns the Thought.
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('pend-hidden'), role: 'assistant', content: [{ type: 'text', text: 'PENDING_SECONDARY' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 11, 11),
  ])
  show(app, folder, [
    { callId: 'pend-live', turn: 1, step: 2, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const blocks = (app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly turn?: number
      readonly message?: { readonly text?: string }
      readonly containerPath?: readonly { readonly kind: string }[]
    }[]
  }).transcriptBlocks(new Set([1]))
  assert.equal(blocks.some(block => block.kind === 'message' && block.message?.text === 'PENDING_SECONDARY'), false,
    'the pending final beyond the fence stays suppressed')
  const preview = blocks.find(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  assert.ok(preview !== undefined, 'the live call is present exactly once')
  assert.equal(preview.containerPath, undefined,
    'a suppressed pending beyond the fence never lends the primary root to the call')
  app.stop()
})

test('an expanded Focus live run with no projected root fails open standalone', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [eventAt('turn/start', { turn: 1 }, T0, 0)])
  show(app, folder, [
    { callId: 'no-root-live', turn: 1, step: 0, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Preparing Bash'),
    `a preview with no projected root renders once standalone instead of being dropped:\n${joined}`)
  app.stop()
})

test('a live Focus run after a replay fence inserts after the later visible assistant', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 0 }, T0, 0),
    eventAt('tool/call', { turn: 0, step: 0, callId: ToolCallId('pp-a'), name: 'read', arguments: '{}' }, T0 + 1, 1),
    eventAt('tool/result', {
      turn: 0, step: 0,
      message: { id: MessageId('pp-ar'), role: 'tool', toolCallId: ToolCallId('pp-a'), content: [{ type: 'text', text: 'A result' }], source: { kind: 'tool', callId: ToolCallId('pp-a') } },
    }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 0, step: 1,
      message: { id: MessageId('pp-af'), role: 'assistant', content: [{ type: 'text', text: 'A final' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 0, reason: { kind: 'completed' } }, T0 + 4, 4),
    eventAt('turn/start', { turn: 1 }, T0 + 5, 5),
    eventAt('user/message', {
      id: MessageId('pp-u'), role: 'user', content: [{ type: 'text', text: 'B prompt' }], source: { kind: 'user' },
    }, T0 + 6, 6),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('pp-b1'), name: 'read', arguments: '{}' }, T0 + 7, 7),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: { id: MessageId('pp-b1r'), role: 'tool', toolCallId: ToolCallId('pp-b1'), content: [{ type: 'text', text: 'B1 result' }], source: { kind: 'tool', callId: ToolCallId('pp-b1') } },
    }, T0 + 8, 8),
    eventAt('step/end', { turn: 1, step: 0 }, T0 + 9, 9),
    // A late orphan result for the settled Turn A: a replay hard fence.
    eventAt('tool/result', {
      turn: 0, step: 9,
      message: { id: MessageId('pp-late'), role: 'tool', toolCallId: ToolCallId('pp-late-c'), content: [{ type: 'text', text: 'late evidence' }], source: { kind: 'tool', callId: ToolCallId('pp-late-c') } },
    }, T0 + 10, 10),
    // B settles an intermediate Assistant in the disjoint region, then a real
    // next step starts: the Assistant is now visible fail-open WITHOUT a path.
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('pp-later'), role: 'assistant', content: [{ type: 'text', text: 'LATER_REGION_ASSISTANT' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 11, 11),
    eventAt('step/start', { turn: 1, step: 2 }, T0 + 12, 12),
  ])
  show(app, folder, [
    { callId: 'pp-live', turn: 1, step: 2, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const view = vt.getViewport()
  assert.ok(view.join('\n').includes('LATER_REGION_ASSISTANT'),
    `the later-region intermediate assistant is visible fail-open:\n${view.join('\n')}`)
  const blocks = (app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly turn?: number
      readonly message?: { readonly text?: string }
      readonly containerPath?: readonly { readonly kind: string }[]
    }[]
  }).transcriptBlocks(new Set([1]))
  const assistantIndex = blocks.findIndex(block => block.kind === 'message' && block.message?.text === 'LATER_REGION_ASSISTANT')
  const previewIndex = blocks.findIndex(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  assert.ok(assistantIndex >= 0 && previewIndex > assistantIndex,
    `the live call is inserted AFTER the later raw assistant:\n${JSON.stringify({ assistantIndex, previewIndex })}`)
  assert.equal(blocks[previewIndex]?.containerPath, undefined, 'the live call keeps no Focus ancestry after the fence')
  assert.equal(blocks.filter(block => block.kind === 'streaming-tool-previews' && block.turn === 1).length, 1,
    'exactly one live preview row')
  app.stop()
})

test('a result-only orphan diagnostic never releases the pending final in the real TuiApp sink', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', { id: MessageId('orphan-u'), role: 'user', content: [{ type: 'text', text: 'orphan prompt' }], source: { kind: 'user' } }, T0 + 1, 1),
    eventAt('step/start', { turn: 1, step: 2 }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 1, step: 2,
      message: { id: MessageId('orphan-latest'), role: 'assistant', content: [{ type: 'text', text: 'ORPHAN_PENDING_LATEST' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('step/end', { turn: 1, step: 2 }, T0 + 4, 4),
    eventAt('command/run', { commandId: 'orphan-cmd', name: 'model', source: { kind: 'user' } }, T0 + 5, 5),
    eventAt('command/done', { commandId: 'orphan-cmd', kind: 'success', text: 'switched' }, T0 + 6, 6),
    eventAt('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('orphan-diag'), role: 'tool', toolCallId: ToolCallId('orphan-call'),
        content: [{ type: 'text', text: 'ORPHAN_DIAGNOSTIC' }], source: { kind: 'tool', callId: ToolCallId('orphan-call') },
      },
    }, T0 + 7, 7),
  ])
  show(app, folder)
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.equal(joined.includes('ORPHAN_PENDING_LATEST'), false,
    'the result-only orphan never releases the latest pending final in the painted frame')
  const blocks = (app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly message?: { readonly result?: string }
      readonly span?: { readonly members: readonly { readonly result?: string }[] }
    }[]
  }).transcriptBlocks(new Set([1]))
  const retained = blocks.some(block => block.kind === 'message'
    ? block.message?.result === 'ORPHAN_DIAGNOSTIC'
    : block.span?.members.some(member => member.result === 'ORPHAN_DIAGNOSTIC') === true)
  assert.equal(retained, true, 'the zero-call diagnostic stays retained in the expanded projection')

  applyMixed(folder, [eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 8, 8)])
  show(app, folder)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.equal((joined.match(/ORPHAN_PENDING_LATEST/g) ?? []).length, 1,
    `exactly one qualified final is painted after turn/end:\n${joined}`)
  app.stop()
})

test('a live Focus run never re-adopts an earlier Work across a replay fence', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 0 }, T0, 0),
    eventAt('tool/call', { turn: 0, step: 0, callId: ToolCallId('fence-a'), name: 'read', arguments: '{}' }, T0 + 1, 1),
    eventAt('tool/result', {
      turn: 0, step: 0,
      message: {
        id: MessageId('fence-ar'), role: 'tool', toolCallId: ToolCallId('fence-a'),
        content: [{ type: 'text', text: 'A result' }], source: { kind: 'tool', callId: ToolCallId('fence-a') },
      },
    }, T0 + 2, 2),
    eventAt('assistant/message', {
      turn: 0, step: 1,
      message: { id: MessageId('fence-af'), role: 'assistant', content: [{ type: 'text', text: 'A final' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 3, 3),
    eventAt('turn/end', { turn: 0, reason: { kind: 'completed' } }, T0 + 4, 4),
    eventAt('turn/start', { turn: 1 }, T0 + 5, 5),
    eventAt('user/message', {
      id: MessageId('fence-bu'), role: 'user',
      content: [{ type: 'text', text: 'B prompt' }], source: { kind: 'user' },
    }, T0 + 6, 6),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('fence-b1'), name: 'read', arguments: '{}' }, T0 + 7, 7),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('fence-b1r'), role: 'tool', toolCallId: ToolCallId('fence-b1'),
        content: [{ type: 'text', text: 'B1 result' }], source: { kind: 'tool', callId: ToolCallId('fence-b1') },
      },
    }, T0 + 8, 8),
    eventAt('step/end', { turn: 1, step: 0 }, T0 + 9, 9),
    // A late orphan result for the settled Turn A: a replay hard fence between
    // the root's primary region and the later same-turn Work B2.
    eventAt('tool/result', {
      turn: 0, step: 9,
      message: {
        id: MessageId('fence-late'), role: 'tool', toolCallId: ToolCallId('fence-late-c'),
        content: [{ type: 'text', text: 'late evidence' }], source: { kind: 'tool', callId: ToolCallId('fence-late-c') },
      },
    }, T0 + 10, 10),
    eventAt('tool/call', { turn: 1, step: 1, callId: ToolCallId('fence-b2'), name: 'bash', arguments: '{}' }, T0 + 11, 11),
    eventAt('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('fence-b2r'), role: 'tool', toolCallId: ToolCallId('fence-b2'),
        content: [{ type: 'text', text: 'B2 result' }], source: { kind: 'tool', callId: ToolCallId('fence-b2') },
      },
    }, T0 + 12, 12),
    eventAt('step/end', { turn: 1, step: 1 }, T0 + 13, 13),
  ])
  show(app, folder, [
    { callId: 'fence-live', turn: 1, step: 2, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const blocks = (app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly turn?: number
      readonly message?: { readonly turn?: number; readonly result?: string }
      readonly preparingSummary?: { readonly text?: string }
      readonly containerPath?: readonly { readonly kind: string }[]
    }[]
  }).transcriptBlocks(new Set([1]))
  const works = blocks.filter(block => block.kind === 'work')
  assert.equal(works.some(block => block.preparingSummary?.text?.includes('Preparing') === true), false,
    'the earlier Work never re-adopts a live call across the replay fence')
  const previewBlocks = blocks.filter(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  assert.equal(previewBlocks.length, 1, 'the live run is inserted exactly once')
  assert.equal(previewBlocks[0]?.containerPath, undefined,
    'the later fail-open region gives the live run no Focus ancestry')
  const previewIndex = blocks.findIndex(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  const b2Index = blocks.findIndex(block => block.kind === 'message' && block.message?.result === 'B2 result')
  assert.ok(b2Index >= 0 && previewIndex > b2Index,
    'the live run renders after the raw later-region evidence, never inside the earlier region')

  // The same holds when the later fail-open region ends in a NON-Work same-turn
  // row (a surfaced Context row): the numeric turn alone never admits the call.
  applyMixed(folder, [
    eventAt('user/message', {
      id: MessageId('fence-ctx'), role: 'user',
      content: [{ type: 'text', text: 'late B context' }], source: { kind: 'agent-instructions' }, turn: 1,
    }, T0 + 14, 14),
  ])
  show(app, folder, [
    { callId: 'fence-live', turn: 1, step: 2, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  await vt.waitForRender()
  const nonWorkBlocks = (app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly turn?: number
      readonly message?: { readonly turn?: number }
      readonly preparingSummary?: { readonly text?: string }
      readonly containerPath?: readonly { readonly kind: string }[]
    }[]
  }).transcriptBlocks(new Set([1]))
  const nonWorkPreview = nonWorkBlocks.filter(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  assert.equal(nonWorkPreview.length, 1, 'the live run is still inserted once')
  assert.equal(nonWorkPreview[0]?.containerPath, undefined,
    'a non-Work fail-open same-turn tail also keeps the live run standalone')
  assert.equal(nonWorkBlocks.filter(block => block.kind === 'work')
    .some(block => block.preparingSummary?.text?.includes('Preparing') === true), false,
  'no earlier Work re-adopts the call across the replay fence')
  app.stop()
})

test('an expanded Focus live run after an unbridged trailing command stays standalone', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('trail-cmd-u1'), role: 'user',
      content: [{ type: 'text', text: 'finish then report' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('trail-cmd-a'), name: 'read', arguments: '{}' }, T0 + 2, 2),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('trail-cmd-ra'), role: 'tool', toolCallId: ToolCallId('trail-cmd-a'),
        content: [{ type: 'text', text: 'first result' }], source: { kind: 'tool', callId: ToolCallId('trail-cmd-a') },
      },
    }, T0 + 3, 3),
    eventAt('command/run', { commandId: 'trail-cmd-id', name: 'model', args: 'switch', source: { kind: 'user' } }, T0 + 4, 4),
    eventAt('command/done', { commandId: 'trail-cmd-id', kind: 'success', text: 'switched' }, T0 + 5, 5),
  ])
  show(app, folder, [
    { callId: 'trail-live', turn: 1, step: 1, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport()
  const headerRow = findFocusHeaderRow(view, false)
  assert.ok(headerRow >= 0, `collapsed Thought missing:\n${view.join('\n')}`)
  click(vt, 3, headerRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, true), `the one root did not open:\n${joined}`)
  const commandRow = findRow(view, '/model switch')
  const preparingRow = findRow(view, 'Preparing Bash')
  assert.ok(commandRow >= 0 && preparingRow > commandRow,
    `the live run renders after the independent command boundary:\n${joined}`)

  // The region does not reach the raw tail, so the live run is standalone: its
  // row must carry NO Focus ancestry and a real click can never collapse the
  // one root through it.
  click(vt, 3, preparingRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(app.focusExpandedTurnsForTest().has(1),
    `an independent trailing boundary keeps the live run outside the root:\n${joined}`)
  assert.ok(joined.includes('Preparing Bash'), 'the live run still renders exactly once')

  // The semantic projection agrees: the inserted live block carries NO Focus
  // ancestry after the independent boundary (the click test above alone would
  // pass even if the path were wrong, because a preview row's hit is inert).
  const internals = app as unknown as {
    transcriptBlocks(expanded: ReadonlySet<number>): readonly {
      readonly kind: string
      readonly turn?: number
      readonly containerPath?: readonly { readonly kind: string }[]
    }[]
  }
  const previewBlocks = (): readonly { readonly turn?: number; readonly containerPath?: readonly { readonly kind: string }[] }[] =>
    internals.transcriptBlocks(new Set([1])).filter(block => block.kind === 'streaming-tool-previews' && block.turn === 1)
  assert.equal(previewBlocks().length, 1, 'the live run is inserted exactly once')
  assert.equal(previewBlocks()[0]?.containerPath, undefined,
    'an independent trailing boundary gives the live run no semantic Focus path')

  // Once the SAME Turn's evidence resumes, the command bridges and the live
  // call is admitted into the one root again.
  applyMixed(folder, [
    eventAt('tool/call', { turn: 1, step: 1, callId: ToolCallId('trail-cmd-b'), name: 'read', arguments: '{}' }, T0 + 6, 6),
    eventAt('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('trail-cmd-rb'), role: 'tool', toolCallId: ToolCallId('trail-cmd-b'),
        content: [{ type: 'text', text: 'second result' }], source: { kind: 'tool', callId: ToolCallId('trail-cmd-b') },
      },
    }, T0 + 7, 7),
  ])
  show(app, folder, [
    { callId: 'trail-live', turn: 1, step: 1, index: 0, name: 'bash', summary: 'pnpm test', argumentBytes: 3 },
  ])
  await vt.waitForRender()
  const bridgedBlocks = internals.transcriptBlocks(new Set([1]))
  const admittedPreview = bridgedBlocks.some(block => block.kind === 'streaming-tool-previews'
    && block.turn === 1 && block.containerPath?.some(node => node.kind === 'focus-root') === true)
  // A collapsed trailing Work owns the call in its Tool slot instead of a
  // separate row; either admission is under the ONE root.
  const admittedSlot = bridgedBlocks.some(block => block.kind === 'work'
    && block.containerPath?.some(node => node.kind === 'focus-root') === true
    && (block as { readonly preparingSummary?: unknown }).preparingSummary !== undefined)
  assert.ok(admittedPreview || admittedSlot,
    `resumed same-Turn evidence admits the live run under the one root :: ${JSON.stringify(bridgedBlocks.map(block => ({ kind: block.kind, path: 'containerPath' in block ? block.containerPath : undefined })))}`)
  app.setFullscreen(false)
  app.stop()
})

test('expanded Focus starts a post-command Preparing row after the turnless command', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('cmd-focus-u1'), role: 'user',
      content: [{ type: 'text', text: 'go' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'working' } }, T0 + 2, 2),
    focusSnapshotEvent('cmd-focus-snap', 'time reading', T0 + 3, 3),
    eventAt('command/run', { commandId: 'cmd-focus-status', name: 'status' }, T0 + 4, 4),
  ])
  show(app, folder, [
    { callId: 'cmd-focus-preparing', argumentBytes: 3, turn: 1, step: 0, index: 0, name: 'bash', summary: 'pnpm test' },
  ])
  app.expandFocusTurn(1)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const view = lines.join('\n')
  const commandRow = lines.findIndex(line => line.includes('/status'))
  const preparingRow = lines.findIndex(line => line.includes('Preparing Bash'))
  assert.ok(hasFocusHeader(view, true), `precondition: the Thought is open:\n${view}`)
  assert.ok(commandRow >= 0, `the command boundary renders:\n${view}`)
  assert.ok(preparingRow >= 0, `the new pending run renders:\n${view}`)
  assert.ok(preparingRow > commandRow, `the pending run follows the command boundary:\n${view}`)
  assert.ok(!lines.some(line => /Action:\s+Preparing/.test(line)),
    `the collapsed Action slot never owns a call from a new run:\n${view}`)
})

// ── Working tool-jobs Notice follows the Thought (v2 plan §11) ────────────

test('collapsed Focus hides a proven Working tool-jobs notice and restores it in the expanded Thought', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  const message = {
    id: MessageId('working-ui-notice'), role: 'user',
    content: [{ type: 'text', text: 'WORKING_UI_NOTICE body' }],
    source: { kind: 'tool-jobs', form: 'notice', summary: 'job completed' },
  }
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('working-ui-u1'), role: 'user',
      content: [{ type: 'text', text: 'go' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'first' } }, T0 + 2, 2),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('working-ui-c1'), name: 'read', arguments: '{}' }, T0 + 3, 3),
    eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] }, T0 + 4, 4),
    eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, T0 + 4.1, 5),
    eventAt('user/message', message, T0 + 4.2, 6),
    eventAt('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'second' } }, T0 + 7, 7),
    eventAt('tool/call', { turn: 1, step: 1, callId: ToolCallId('working-ui-c2'), name: 'bash', arguments: '{}' }, T0 + 8, 8),
    eventAt('assistant/message', {
      turn: 1, step: 2,
      message: { id: MessageId('working-ui-final'), role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 9, 9),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 9000, 10),
  ])
  show(app, folder)
  await vt.waitForRender()
  const collapsed = vt.getViewport().join('\n')
  assert.equal(countFocusHeaders(collapsed), 1, `one Thought for the turn:\n${collapsed}`)
  assert.ok(!collapsed.includes('WORKING_UI_NOTICE') && !collapsed.includes('job completed'),
    `the Working notice must not surface outside the collapsed Thought:\n${collapsed}`)
  app.toggleFocusTurn(1)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const expanded = lines.join('\n')
  assert.equal(expanded.split('WORKING_UI_NOTICE').length - 1, 1, `the notice is restored exactly once:\n${expanded}`)
  // The expanded Thought may be taller than the viewport (its whale header can
  // scroll off-screen); the materialized nested Work header is the visible
  // container anchor.
  const containerRow = lines.findIndex(line => /^\s*[▸▾] Activity/.test(line))
  const noticeRow = lines.findIndex(line => line.includes('WORKING_UI_NOTICE') || line.includes('job completed'))
  assert.ok(containerRow >= 0 && noticeRow > containerRow, `the notice lives inside the expanded Thought:\n${expanded}`)
})

test('a next-turn wakeup tool-jobs notice stays before the collapsed Thought', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  const message = {
    id: MessageId('wake-ui-notice'), role: 'user',
    content: [{ type: 'text', text: 'WAKE_UI_NOTICE body' }],
    source: { kind: 'tool-jobs', form: 'notice', summary: 'wakeup cause' },
  }
  applyMixed(folder, [
    eventAt('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }, T0, 0),
    eventAt('turn/start', { turn: 1 }, T0 + 1, 1),
    eventAt('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }, T0 + 2, 2),
    eventAt('user/message', message, T0 + 3, 3),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'woken' } }, T0 + 4, 4),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('wake-ui-c1'), name: 'read', arguments: '{}' }, T0 + 5, 5),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('wake-ui-final'), role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, T0 + 6, 6),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 9000, 7),
  ])
  show(app, folder)
  await vt.waitForRender()
  const lines = vt.getViewport()
  const view = lines.join('\n')
  const wakeRow = lines.findIndex(line => line.includes('wakeup cause'))
  const headerRow = findFocusHeaderRow(lines, false)
  assert.ok(wakeRow >= 0, `the wakeup cause remains visible:\n${view}`)
  assert.ok(headerRow >= 0 && wakeRow < headerRow, `the wakeup notice precedes the Thought:\n${view}`)
  assert.equal(countFocusHeaders(view), 1, `the notice is not absorbed into a second Thought:\n${view}`)
})


// ── published visuals own the same final row under Focus ──────────────────

function focusChartPublication(ref: string): PublishedVisual {
  return {
    ref, turn: 1, step: 1, stepStartSeq: 5, callSeq: 6, resultSeq: 7, callId: 'present-focus',
    source: {
      ref, type: 'chart', title: 'Focus latency', turn: 1, step: 0, stepStartSeq: 1, callSeq: 2, resultSeq: 3, callId: 'chart-focus',
      chart: { version: 1, type: 'chart', kind: 'bars', title: 'Focus latency', unit: 'ms', series: [{ label: 'p50', value: 42 }] },
      svg: undefined, svgSource: undefined, svgAdmissionWidth: undefined,
    },
  }
}

test('the real Ctrl+O key folds a process-bearing visual answer and keeps one inline figure', async () => {
  const ref = `sv2_${'d'.repeat(20)}`
  const marker = `[dsh-visual-${ref}]: <#>`
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u-visual-focus-key'), role: 'user',
      content: [{ type: 'text', text: 'draw it with work' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'checking the foldable process' } }, T0 + 2, 2),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('visual-focus-key'),
      name: 'bash', arguments: JSON.stringify({ command: 'echo focus-key-process' }),
    }, T0 + 3, 3),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('r-visual-focus-key'), role: 'tool',
        toolCallId: ToolCallId('visual-focus-key'),
        content: [{ type: 'text', text: 'focus-key-result' }],
        source: { kind: 'tool', callId: ToolCallId('visual-focus-key') },
      },
    }, T0 + 4, 4),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('a-visual-focus-key'), role: 'assistant',
        content: [{ type: 'text', text: `Before focus.\n\n${marker}\n\nAfter focus.` }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 5, 5),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 6, 6),
  ])
  const assistant = folder.messages().find(message => message.kind === 'assistant')
  assert.ok(assistant !== undefined && assistant.kind === 'assistant')
  setAssistantVisualPresentation(assistant, {
    subjectKind: 'main', subjectId: 'focus', sourceIdentity: {}, session: {}, sessionId: 'focus',
    turn: 1, step: 1, text: assistant.text, content: undefined, assistantRevision: 0,
  }, [focusChartPublication(ref)])

  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset: 'focus' } })
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  show(app, folder)
  await vt.waitForRender()
  const collapsed = vt.getViewport().join('\n')
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'precondition: the process-bearing Thought is collapsed')
  assert.ok(hasFocusHeader(collapsed, false), `collapsed Focus header visible:\n${collapsed}`)
  assert.equal(collapsed.split('Focus latency').length - 1, 1, `one inline chart while collapsed:\n${collapsed}`)

  vt.sendInput('\x0f')
  await vt.waitForRender()
  const expanded = vt.getViewport().join('\n')
  assert.equal(app.focusExpandedTurnsForTest().size, 1, 'Ctrl+O expanded the process-bearing Thought')
  assert.ok(hasFocusHeader(expanded, true), `expanded Focus header visible:\n${expanded}`)
  assert.equal(expanded.split('Focus latency').length - 1, 1, `the inline chart is not duplicated on expand:\n${expanded}`)
  assert.ok(expanded.includes('Before focus.'), 'the final answer row stays visible')

  vt.sendInput('\x0f')
  await vt.waitForRender()
  const collapsedAgain = vt.getViewport().join('\n')
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'a second Ctrl+O collapsed the Thought')
  assert.ok(hasFocusHeader(collapsedAgain, false), `collapsed header restored:\n${collapsedAgain}`)
  assert.equal(collapsedAgain.split('Focus latency').length - 1, 1, `the inline chart is not duplicated on collapse:\n${collapsedAgain}`)
  app.stop()
})

test('a settled !! card keeps its accepted transcript position and never joins Work/Thought counts', async () => {
  // The real fold: Tool A settles, the user accepts `!!`, then Tool B and the
  // final answer arrive. The card must stay between Tool A and Tool B in
  // Full, and stay visible outside a collapsed Work/Thought — while the
  // canonical action counts never see it.
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('u-order'), role: 'user',
      content: [{ type: 'text', text: 'run the flow' }],
      source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('order-first'),
      name: 'bash', arguments: JSON.stringify({ command: 'first-tool' }),
    }, T0 + 2, 2),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('order-first-result'), role: 'tool',
        toolCallId: ToolCallId('order-first'),
        content: [{ type: 'text', text: 'FIRST_OUTPUT' }],
        source: { kind: 'tool', callId: ToolCallId('order-first') },
      },
    }, T0 + 3, 3),
  ])
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset: 'full' } })
  app.start()
  startedApps.add(app)
  show(app, folder)
  await vt.waitForRender()
  const placement = app.captureLocalShellPlacement()
  const card = app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'echo SHELL_MARKER', result: '[exit 0]', status: 'ok',
  }, placement)
  applyMixed(folder, [
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('order-second'),
      name: 'bash', arguments: JSON.stringify({ command: 'second-tool' }),
    }, T0 + 4, 4),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('order-second-result'), role: 'tool',
        toolCallId: ToolCallId('order-second'),
        content: [{ type: 'text', text: 'SECOND_OUTPUT' }],
        source: { kind: 'tool', callId: ToolCallId('order-second') },
      },
    }, T0 + 5, 5),
  ])
  show(app, folder)
  await vt.waitForRender()
  // The SECOND shell is accepted at the later source row, but its anchor is
  // folded into the SAME Work/Thought carrier as the first shell.
  const secondPlacement = app.captureLocalShellPlacement()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'echo SHELL_MARKER_B', result: '[exit 0]', status: 'ok',
  }, secondPlacement)
  applyMixed(folder, [
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('order-final'), role: 'assistant',
        content: [{ type: 'text', text: 'FINAL_ANSWER' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 6, 6),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 7, 7),
  ])
  show(app, folder)
  await vt.waitForRender()

  for (const preset of ['full', 'compact', 'focus'] as const) {
    app.setDisplayPreset(preset)
    await vt.waitForRender()
    const view = vt.getViewport()
    const joined = view.join('\n')
    const shellRow = view.findIndex(line => line.includes('SHELL_MARKER') && !line.includes('SHELL_MARKER_B'))
    const shellBRow = view.findIndex(line => line.includes('SHELL_MARKER_B'))
    assert.ok(shellRow >= 0 && shellBRow >= 0, `${preset}: both !! cards must stay visible:\n${joined}`)
    if (preset === 'full') {
      const firstRow = view.findIndex(line => line.includes('first-tool'))
      const secondRow = view.findIndex(line => line.includes('second-tool'))
      const finalRow = view.findIndex(line => line.includes('FINAL_ANSWER'))
      assert.ok(firstRow >= 0 && secondRow >= 0 && finalRow >= 0, `full rows missing:\n${joined}`)
      assert.ok(firstRow < shellRow && shellRow < secondRow && secondRow < shellBRow && shellBRow < finalRow,
        `full chronology must be Tool A → shell A → Tool B → shell B → final:\n${joined}`)
    } else {
      assert.ok(shellRow < shellBRow,
        `${preset}: different anchors in the same folded group must keep acceptance order:\n${joined}`)
    }
    // Collapsing Work/Focus never hides or duplicates the standalone cards.
    assert.equal(joined.split('Shell echo SHELL_MARKER [ok]').length - 1, 1, `${preset}: exactly one card A instance:\n${joined}`)
    assert.equal(joined.split('Shell echo SHELL_MARKER_B').length - 1, 1, `${preset}: exactly one card B instance:\n${joined}`)
    // The shell card is not an Action input: removing it leaves every
    // Work/Thought header untouched. Full has no aggregate header at all.
    if (preset !== 'full') {
      const headers = (): string[] => vt.getViewport().filter(line => /\d+ actions?/u.test(line) || isFocusHeader(line) || line.includes('Activity'))
      const withCard = headers()
      assert.ok(withCard.length > 0, `${preset}: a Work/Thought header must exist:\n${joined}`)
      app.removeLocalMessage(card)
      await vt.waitForRender()
      assert.deepEqual(headers(), withCard, `${preset}: removing the local card must not change Work/Thought counts`)
      app.pushLocalMessage(card, placement)
      await vt.waitForRender()
      // Expanding the surrounding Work/Thought must neither hide nor duplicate
      // the standalone shell card.
      vt.sendInput('\x0f')
      await vt.waitForRender()
      const expanded = vt.getViewport().join('\n')
      assert.equal(expanded.split('Shell echo SHELL_MARKER [ok]').length - 1, 1,
        `${preset}: expanding the aggregate must keep exactly one shell card A:\n${expanded}`)
      assert.equal(expanded.split('Shell echo SHELL_MARKER_B').length - 1, 1,
        `${preset}: expanding the aggregate must keep exactly one shell card B:\n${expanded}`)
    }
  }
  app.stop()
})

test('one incremental live Turn publishes exactly one Focus summary across command, context and Preparing', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  const publish = async (previews?: readonly StreamingToolPreview[]): Promise<string> => {
    show(app, folder, previews)
    await vt.waitForRender()
    return vt.getViewport().join('\n')
  }
  const expectOneSummary = (joined: string, phase: string): void => {
    assert.equal(countFocusHeaders(joined), 1, `${phase}: exactly one Focus summary\n${joined}`)
  }
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('inc-u1'), role: 'user',
      content: [{ type: 'text', text: 'check the transcript' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'locating the transcript path…' } }, T0 + 2, 2),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'usage', usage: { inputTokens: 12_000, outputTokens: 3_000 } } }, T0 + 3, 3),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('inc-c1'), name: 'read',
      arguments: JSON.stringify({ path: 'src/transcript.ts' }),
    }, T0 + 4, 4),
    eventAt('llm/retry', { turn: 1, step: 1, retry: 1, delayMs: 2_000, failure: { code: '529', message: 'overloaded' } }, T0 + 5, 5),
  ])
  let joined = await publish()
  expectOneSummary(joined, 'running')
  let header = vt.getViewport()[findFocusHeaderRow(vt.getViewport(), false)] ?? ''
  assert.ok(header.includes('Working'), `the running header is missing:\n${header}`)
  assert.ok(header.includes('15k tok'), `the authoritative token usage renders once:\n${header}`)
  assert.ok(header.includes('2 actions'), `read + retry are the real actions:\n${header}`)
  assert.ok(joined.includes('Action:  Retry 1 in 2s'),
    `the latest hidden retry owns the Action slot:\n${joined}`)

  // A mid-turn command lifecycle: the same logical Turn keeps ONE summary and
  // the command card stays visible exactly once.
  applyMixed(folder, [
    eventAt('command/run', { commandId: 'inc-cmd', name: 'model', source: { kind: 'user' } }, T0 + 6, 6),
    eventAt('command/done', { commandId: 'inc-cmd', kind: 'success', text: 'switched' }, T0 + 7, 7),
  ])
  joined = await publish()
  expectOneSummary(joined, 'after the mid-turn command')
  assert.equal((joined.match(/\/model/g) ?? []).length, 1, `the command renders exactly once:\n${joined}`)

  // Context-only continuation of the SAME Turn.
  applyMixed(folder, [
    eventAt('user/message', {
      id: MessageId('inc-ctx'), role: 'user',
      content: [{ type: 'text', text: 'docs/AGENTS.md' }], source: { kind: 'agent-instructions' },
    }, T0 + 8, 8),
  ])
  joined = await publish()
  expectOneSummary(joined, 'after the context injection')
  assert.equal((joined.match(/Context injection/g) ?? []).length, 1,
    `the context row surfaces exactly once:\n${joined}`)

  // More live evidence: another retry plus one streaming tool call.
  applyMixed(folder, [
    eventAt('llm/retry', { turn: 1, step: 2, retry: 2, delayMs: 4_000, failure: { code: '529', message: 'overloaded again' } }, T0 + 9, 9),
  ])
  const preview: StreamingToolPreview = { callId: 'inc-live', turn: 1, step: 3, index: 0, name: 'bash', argumentBytes: 3 }
  joined = await publish([preview])
  expectOneSummary(joined, 'with live Preparing')
  assert.ok(joined.includes('Preparing Bash'), `the one live preview owns the header Action slot:\n${joined}`)
  assert.equal((joined.match(/Preparing/g) ?? []).length, 1, `exactly one bounded preview row:\n${joined}`)

  // Settle: one terminal summary, the final answer once, no ghost row.
  applyMixed(folder, [
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('inc-r1'), role: 'tool',
        toolCallId: ToolCallId('inc-c1'),
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: ToolCallId('inc-c1') },
      },
    }, T0 + 10, 10),
    eventAt('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('inc-a1'), role: 'assistant',
        content: [{ type: 'text', text: 'The transcript folds events incrementally.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 11, 11),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 12, 12),
  ])
  joined = await publish()
  expectOneSummary(joined, 'settled')
  header = vt.getViewport()[findFocusHeaderRow(vt.getViewport(), false)] ?? ''
  assert.ok(header.includes('Turn complete'), `the settled header is missing:\n${header}`)
  assert.equal((joined.match(/The transcript folds events incrementally\./g) ?? []).length, 1,
    `the qualified final renders exactly once:\n${joined}`)
  assert.equal((joined.match(/Preparing/g) ?? []).length, 0, `the live preview retires on settlement:\n${joined}`)
  assert.equal((joined.match(/\/model/g) ?? []).length, 1, `the command stays exactly once:\n${joined}`)
  app.stop()
})

/** One open Turn whose canonical Work A / Work B are split by a real mid-turn
 * command with a long outcome (so the command card has its own fold). */
function commandBridgeFolder(): TranscriptFolder {
  const longOutcome = Array.from({ length: 12 }, (_, index) => `switched line ${index}`).join('\n')
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('pointer-cmd-u1'), role: 'user',
      content: [{ type: 'text', text: 'run both stages' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('pointer-cmd-a'), name: 'bash',
      arguments: JSON.stringify({ command: 'echo stage-a' }),
    }, T0 + 2, 2),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('pointer-cmd-ra'), role: 'tool', toolCallId: ToolCallId('pointer-cmd-a'),
        content: [{ type: 'text', text: 'stage-a result' }], source: { kind: 'tool', callId: ToolCallId('pointer-cmd-a') },
      },
    }, T0 + 3, 3),
    eventAt('command/run', { commandId: 'pointer-cmd-mid', name: 'model', args: 'switch', source: { kind: 'user' } }, T0 + 4, 4),
    eventAt('command/done', { commandId: 'pointer-cmd-mid', kind: 'success', text: longOutcome }, T0 + 5, 5),
    eventAt('tool/call', {
      turn: 1, step: 1, callId: ToolCallId('pointer-cmd-b'), name: 'bash',
      arguments: JSON.stringify({ command: 'echo stage-b' }),
    }, T0 + 6, 6),
    eventAt('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('pointer-cmd-rb'), role: 'tool', toolCallId: ToolCallId('pointer-cmd-b'),
        content: [{ type: 'text', text: 'stage-b result' }], source: { kind: 'tool', callId: ToolCallId('pointer-cmd-b') },
      },
    }, T0 + 7, 7),
  ])
  return folder
}

test('fullscreen Focus pointer journey keeps the bridged command independent of the one open root', async () => {
  const { vt, app } = startApp()
  app.setDisplayPreset('focus')
  show(app, commandBridgeFolder())
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport()
  const headerRow = findFocusHeaderRow(view, false)
  assert.ok(headerRow >= 0, `collapsed Thought missing:\n${view.join('\n')}`)
  click(vt, 3, headerRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(hasFocusHeader(joined, true), `the one root did not open:\n${joined}`)
  assert.ok(app.focusExpandedTurnsForTest().has(1))
  assert.equal((joined.match(/Activity/g) ?? []).length, 2, `both canonical Works are nested:\n${joined}`)
  assert.equal(countFocusHeaders(joined), 1, 'opening the root never duplicates the summary')

  // Clicking the command toggles ONLY its own detail: the root and every Work
  // disclosure stay untouched (the command keeps no container ancestry).
  let commandRow = findRow(view, '/model switch')
  assert.ok(commandRow >= 0, `the bridged command is visible inside the root:\n${joined}`)
  assert.equal(joined.includes('switched line 11'), false, 'precondition: the command outcome is folded')
  const worksBefore = app.expandedWorkOwnersForTest()
  click(vt, 3, commandRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  // The expanded command body may scroll the header out of the viewport; the
  // authoritative disclosure state and the nested Work headers prove the root
  // is still open.
  assert.ok(app.focusExpandedTurnsForTest().has(1), 'clicking the command must not collapse the root')
  assert.ok(joined.includes('Activity'), `the open root still materializes its Works:\n${joined}`)
  assert.deepEqual(app.expandedWorkOwnersForTest(), worksBefore, 'the command click never touches Work disclosure')
  assert.ok(joined.includes('switched line 11'), `the command detail opens independently:\n${joined}`)

  // Clicking it again closes only its own detail. The second click uses a
  // different cell of the same head: the vendored client's multi-click
  // selection gesture deliberately consumes a same-cell repeat, and this test
  // is about the fold ownership, not that pre-existing selection policy.
  commandRow = findRow(view, '/model switch')
  assert.ok(commandRow >= 0)
  click(vt, 30, commandRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(app.focusExpandedTurnsForTest().has(1), 'the root stays open')
  assert.equal(joined.includes('switched line 11'), false, 'the command detail closes independently')

  // The blank spacer between Work A and the command is an inert boundary blank:
  // it has no shared semantic container with the command row, so it can never
  // become an accidental root/Work collapse.
  commandRow = findRow(view, '/model switch')
  assert.ok(commandRow > 0 && isBlankRow(view[commandRow - 1]), `a blank spacer precedes the command:\n${joined}`)
  const worksBeforeBlank = app.expandedWorkOwnersForTest()
  click(vt, 3, commandRow)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(app.focusExpandedTurnsForTest().has(1), `the command-adjacent blank spacer is inert:\n${joined}`)
  assert.ok(joined.includes('Activity'), 'the root keeps its Works after the inert spacer')
  assert.deepEqual(app.expandedWorkOwnersForTest(), worksBeforeBlank, 'the spacer click never toggles a Work')

  // A Work header still opens its own members; the command and root stay as is.
  const activityRow = view.findIndex(line => /Activity/.test(line))
  assert.ok(activityRow >= 0, `the first Work header is visible:\n${joined}`)
  click(vt, 3, activityRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(app.focusExpandedTurnsForTest().has(1), 'opening a Work never collapses the root')
  assert.ok(joined.includes('stage-a result'), `the opened Work reveals its own member:\n${joined}`)
  assert.ok(joined.includes('/model switch'), 'the command stays independently visible')

  // The one root still closes through its own header.
  const closeRow = findFocusHeaderRow(view, true)
  if (closeRow < 0) {
    app.scrollToTop()
    await vt.waitForRender()
    view = vt.getViewport()
    joined = view.join('\n')
  }
  const scrolledCloseRow = closeRow >= 0 ? closeRow : findFocusHeaderRow(vt.getViewport(), true)
  assert.ok(scrolledCloseRow >= 0, `the open root header is reachable:\n${joined}`)
  click(vt, 3, scrolledCloseRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.equal(app.focusExpandedTurnsForTest().size, 0, `the one root closes through its header:\n${joined}`)
  assert.ok(joined.includes('/model switch'), 'the command stays visible after the root closes')
  assert.equal(countFocusHeaders(joined), 1, 'closing never duplicates the summary')
  app.setFullscreen(false)
  app.stop()
})

test('a terminal Turn error still paints exactly one bounded Focus summary', async () => {
  const { vt, app } = startApp({ preset: 'focus' })
  const folder = new TranscriptFolder()
  applyMixed(folder, [
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('error-turn-u1'), role: 'user',
      content: [{ type: 'text', text: 'the failing request' }], source: { kind: 'user' },
    }, T0 + 1, 1),
    eventAt('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'working before the failure' } }, T0 + 2, 2),
    eventAt('tool/call', { turn: 1, step: 0, callId: ToolCallId('error-turn-c1'), name: 'bash', arguments: '{}' }, T0 + 3, 3),
    eventAt('llm/retry', { turn: 1, step: 1, retry: 1, delayMs: 1_000, failure: { code: '529', message: 'overloaded' } }, T0 + 4, 4),
    eventAt('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'E', message: 'boom' } } }, T0 + 5, 5),
  ])
  show(app, folder)
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.equal(countFocusHeaders(joined), 1, `a failed Turn keeps exactly one summary:\n${joined}`)
  assert.ok(/Failed/.test(joined), `the terminal reason is named:\n${joined}`)
  assert.ok(joined.includes('Action:'), `the bounded Action slot remains:\n${joined}`)
  app.stop()
})

// ---------------------------------------------------------------------------
// PR2 C02: standalone compaction stays independent of the Focus root
// ---------------------------------------------------------------------------

/** PR2 R1-01 fixture: two REAL Turns + one numeric in-turn Context compaction
 *  + one REAL standalone (`turn: null`) compaction between them. The body-only
 *  markers prove a collapsed card cannot satisfy a visible-body assertion. */
function standaloneCompactionFolder(): TranscriptFolder {
  const folder = new TranscriptFolder()
  folder.apply([
    eventAt('turn/start', { turn: 1 }, T0, 0),
    eventAt('user/message', {
      id: MessageId('pr2-u1'), role: 'user',
      content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' },
    }, T0 + 1_000, 1),
    eventAt('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('pr2-c1'), name: 'bash',
      arguments: JSON.stringify({ command: 'echo first' }),
    }, T0 + 2_000, 2),
    eventAt('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('pr2-r1'), role: 'tool', toolCallId: ToolCallId('pr2-c1'),
        content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: ToolCallId('pr2-c1') },
      },
    }, T0 + 5_000, 3),
    // A NUMERIC in-turn automatic compaction stays a normal Context card of its
    // real turn (never a standalone fence and never a second root).
    eventAt('compaction/start', { compactionId: 'pr2-numeric', turn: 1 }, T0 + 6_000, 4),
    eventAt('compaction/summary', {
      compactionId: 'pr2-numeric', summary: [{ type: 'text', text: 'NUMERIC_SUMMARY_BODY' }],
      shadowedSeqs: [0], shadowedTokenCount: 20,
    }, T0 + 7_000, 5),
    eventAt('compaction/end', { compactionId: 'pr2-numeric', turn: 1 }, T0 + 8_000, 6),
    eventAt('assistant/message', {
      turn: 1, step: 0,
      message: {
        id: MessageId('pr2-a1'), role: 'assistant',
        content: [{ type: 'text', text: 'first final answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 9_000, 7),
    eventAt('turn/end', { turn: 1, reason: { kind: 'completed' } }, T0 + 10_000, 8),
    // The REAL upstream idle maintenance shape: `turn: null` BETWEEN turns.
    eventAt('compaction/start', { compactionId: 'pr2-standalone', turn: null }, T0 + 11_000, 9),
    eventAt('compaction/summary', {
      compactionId: 'pr2-standalone', summary: [{ type: 'text', text: 'STANDALONE_SUMMARY_BODY' }],
      shadowedSeqs: [0], shadowedTokenCount: 10,
    }, T0 + 12_000, 10),
    eventAt('compaction/end', { compactionId: 'pr2-standalone', turn: null }, T0 + 13_000, 11),
    eventAt('turn/start', { turn: 2 }, T0 + 14_000, 12),
    eventAt('user/message', {
      id: MessageId('pr2-u2'), role: 'user',
      content: [{ type: 'text', text: 'second prompt' }], source: { kind: 'user' },
    }, T0 + 15_000, 13),
    eventAt('tool/call', {
      turn: 2, step: 0, callId: ToolCallId('pr2-c2'), name: 'bash',
      arguments: JSON.stringify({ command: 'echo second' }),
    }, T0 + 16_000, 14),
    eventAt('tool/result', {
      turn: 2, step: 0,
      message: {
        id: MessageId('pr2-r2'), role: 'tool', toolCallId: ToolCallId('pr2-c2'),
        content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: ToolCallId('pr2-c2') },
      },
    }, T0 + 17_000, 15),
    eventAt('assistant/message', {
      turn: 2, step: 0,
      message: {
        id: MessageId('pr2-a2'), role: 'assistant',
        content: [{ type: 'text', text: 'second final answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, T0 + 18_000, 16),
    eventAt('turn/end', { turn: 2, reason: { kind: 'completed' } }, T0 + 19_000, 17),
  ])
  return folder
}

test('fullscreen Focus: the standalone compaction owns its real click action and never a root key', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
  })
  app.start()
  startedApps.add(app)
  const folder = standaloneCompactionFolder()
  app.setFullscreen(true)
  show(app, folder)
  await vt.waitForRender()
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.equal(countFocusHeaders(joined), 2, 'only the two REAL turns own a Focus root')
  assert.equal(countFocusHeaders(joined, true), 0, 'both real roots start collapsed')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'), 'the standalone card starts folded')
  assert.ok(!joined.includes('NUMERIC_SUMMARY_BODY'), 'the numeric card starts folded')
  const cardRows = view.map((line, index) => line.includes('Context compacted') ? index : -1)
    .filter(index => index >= 0)
  assert.equal(cardRows.length, 2, 'both compaction cards render once')
  const cardLine = view[(cardRows.at(-1) ?? -1) + 1] ?? ''
  assert.ok(cardLine.includes('click to expand'),
    `the card advertises its actual mouse action:\n${cardLine}`)
  assert.ok(!cardLine.includes('ctrl+o to expand'),
    `the card must not advertise a root key that cannot open it:\n${cardLine}`)
  const standaloneTitleRow = (): number => {
    const rows = vt.getViewport()
      .map((line, index) => line.includes('Context compacted') ? index : -1)
      .filter(index => index >= 0)
    return (rows.at(-1) ?? 0) + 1
  }

  // A real pointer click flips the visible card state; the Focus roots stay
  // untouched in both directions.
  click(vt, 10, standaloneTitleRow())
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('STANDALONE_SUMMARY_BODY'),
    `the standalone body opens through its own card click:\n${joined}`)
  assert.equal(countFocusHeaders(joined), 2, 'opening the card mints no Focus root')
  assert.equal(countFocusHeaders(joined, true), 0, 'opening the card never opens a Thought root')
  // A different cell: Pi's double-click word-selection window must not turn
  // the pair into a text selection instead of two card toggles.
  click(vt, 25, standaloneTitleRow())
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'),
    `the second click closes the card again:\n${joined}`)
  assert.equal(countFocusHeaders(joined, true), 0, 'closing the card never touches a Thought root')

  // Fullscreen Focus Ctrl+O owns the Thought roots, not this card.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'),
    `root Ctrl+O must not open the standalone card:\n${joined}`)
  app.setFullscreen(false)
})

test('fullscreen Full: a master-ON standalone card still closes and reopens through its own click', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'full' },
  })
  app.start()
  startedApps.add(app)
  const folder = standaloneCompactionFolder()
  app.setFullscreen(true)
  show(app, folder)
  await vt.waitForRender()
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true, 'precondition: the Full master is ON')
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('STANDALONE_SUMMARY_BODY'),
    `the master-ON default opens the standalone card:\n${joined}`)
  assert.ok(joined.includes('NUMERIC_SUMMARY_BODY'),
    `the master-ON default expands the numeric control card too:\n${joined}`)
  const standaloneTitleRow = (): number => {
    const rows = vt.getViewport()
      .map((line, index) => line.includes('Context compacted') ? index : -1)
      .filter(index => index >= 0)
    return (rows.at(-1) ?? 0) + 1
  }
  // Under a bulk-ON default the first click must CLOSE the card instead of
  // writing a no-op `true` that leaves the OR-expression (and the card) open.
  click(vt, 3, standaloneTitleRow())
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'),
    `the first click closes the standalone card under master ON:\n${joined}`)
  assert.equal(app.isTranscriptDetailExpanded(), true, 'the bulk master stays ON')
  assert.ok(joined.includes('NUMERIC_SUMMARY_BODY'),
    'the unrelated numeric Context card keeps its master default')
  view = vt.getViewport()
  const closedHintRow = view[standaloneTitleRow()] ?? ''
  assert.ok(closedHintRow.includes('click to expand'),
    `the closed card advertises the actual click owner under Full master ON:\n${closedHintRow}`)
  assert.ok(!closedHintRow.includes('ctrl+o to expand'),
    `the card must not advertise a key that a negative choice defeats:\n${closedHintRow}`)
  // A second click (different cell: avoids the double-click word selection)
  // reopens it while the master is still ON.
  click(vt, 25, standaloneTitleRow())
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('STANDALONE_SUMMARY_BODY'),
    `the second click reopens the standalone card under master ON:\n${joined}`)
  assert.equal(app.isTranscriptDetailExpanded(), true, 'the bulk master still stays ON')
  // Third click: park an explicit NEGATIVE choice while the master is ON.
  click(vt, 3, standaloneTitleRow())
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'),
    `the negative choice closes the card again:\n${joined}`)
  assert.equal(app.isTranscriptDetailExpanded(), true, 'the bulk master is still ON')
  // Turn the Full master OFF, then return to the REGULAR surface. The parked
  // negative choice must not veto regular's sole operable keyboard owner: the
  // FIRST Ctrl+O expansion opens this card, and the next Ctrl+O folds it.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), false, 'precondition: the Full master is OFF')
  app.setFullscreen(false)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'),
    `precondition: the negative choice leaves the card folded on regular:\n${joined}`)
  assert.equal(app.isTranscriptDetailExpanded(), false, 'precondition: regular master OFF')
  vt.sendInput('\x0f')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.equal(app.isTranscriptDetailExpanded(), true,
    'the first regular expansion turns the master ON')
  assert.ok(joined.includes('STANDALONE_SUMMARY_BODY'),
    `the FIRST regular expansion opens the card despite the parked negative choice:\n${joined}`)
  vt.sendInput('\x0f')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.equal(app.isTranscriptDetailExpanded(), false, 'the second press folds the master again')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'),
    `the regular collapse folds the card again:\n${joined}`)
})

// ---------------------------------------------------------------------------
// PR3 B4: ordinary fold hints follow the real disclosure owner
// ---------------------------------------------------------------------------

test('fullscreen Focus: standalone surfaced Context rows advertise click, ignore Ctrl+O, and toggle by click', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
  })
  app.start()
  startedApps.add(app)
  const notice: TranscriptMessage = {
    kind: 'system', turn: 0, text: 'NOTICE_BODY_MARKER', label: 'Background job', icon: 'context-notice', context: true,
    summary: 'notice summary',
    contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' },
  }
  const relayBody = Array.from({ length: 15 }, (_, index) => index === 7 ? 'RELAY_HIDDEN_MARKER' : `relay line ${index}`).join('\n')
  const relay: TranscriptMessage = {
    kind: 'system', turn: 0, text: relayBody, label: 'agent-message', icon: 'context-generic', context: true,
    contextPresentation: { form: 'relay', sourceKind: 'agent-message', senderSessionId: 'child-2', role: 'inject' },
  }
  const recall: TranscriptMessage = {
    kind: 'system', turn: 0, text: 'RECALL_BODY_MARKER', label: 'prior work', icon: 'context-recall', context: true,
    contextPresentation: { form: 'recall', sourceKind: 'session-reference', role: 'recall' },
  }
  const folder = new TranscriptFolder()
  folder.apply(miniTurn(1, 0))
  app.setFullscreen(true)
  app.setTranscript([notice, relay, recall, ...folder.messages()], folder.turnActivities())
  await vt.waitForRender()
  const headers = ['Background job', 'Agent message · child-2', 'Session recall · prior work']
  let view = vt.getViewport()
  let joined = view.join('\n')
  for (const label of headers) {
    const row = findRow(view, label)
    assert.ok(row >= 0, `standalone context row missing: ${label}\n${joined}`)
    assert.ok(view[row]!.includes('(click to expand)'), `fullscreen Focus must advertise click for ${label}:\n${view[row]}`)
    assert.ok(!view[row]!.includes('ctrl+o to expand'), `no dead Ctrl+O hint on ${label}:\n${view[row]}`)
  }
  assert.ok(!joined.includes('(ctrl+o to expand)'), `no ordinary card may advertise Ctrl+O in fullscreen Focus:\n${joined}`)
  assert.ok(!joined.includes('NOTICE_BODY_MARKER'), 'the notice starts folded')
  assert.ok(!joined.includes('RELAY_HIDDEN_MARKER'), 'the relay middle starts folded')
  assert.ok(!joined.includes('RECALL_BODY_MARKER'), 'the recall payload starts folded')

  const cards = [
    { label: 'Background job', body: 'NOTICE_BODY_MARKER' },
    { label: 'Agent message · child-2', body: 'RELAY_HIDDEN_MARKER' },
    { label: 'Session recall · prior work', body: 'RECALL_BODY_MARKER' },
  ]
  for (const card of cards) {
    view = vt.getViewport()
    let row = findRow(view, card.label)
    assert.ok(row >= 0, `card row missing before expand: ${card.label}`)
    click(vt, 80, row + 1)
    await vt.waitForRender()
    joined = vt.getViewport().join('\n')
    assert.ok(joined.includes(card.body), `${card.label} opens on its own click:\n${joined}`)
    view = vt.getViewport()
    row = findRow(view, card.label)
    assert.ok(row >= 0, `card row missing after expand: ${card.label}`)
    assert.ok(!view[row]!.includes('to expand'), `open ${card.label} drops its hint:\n${view[row]}`)
    click(vt, 80, row + 1)
    await vt.waitForRender()
    joined = vt.getViewport().join('\n')
    assert.ok(!joined.includes(card.body), `${card.label} collapses on its second click:\n${joined}`)
    view = vt.getViewport()
    row = findRow(view, card.label)
    assert.ok(row >= 0, `card row missing after collapse: ${card.label}`)
    assert.ok(view[row]!.includes('(click to expand)'), `${card.label} restores its click hint:\n${view[row]}`)
  }

  vt.sendInput('\x0f')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(app.focusExpandedTurnsForTest().size > 0, `Ctrl+O toggles the Thought roots instead:\n${joined}`)
  assert.ok(!joined.includes('NOTICE_BODY_MARKER'), 'Ctrl+O leaves the notice folded')
  assert.ok(!joined.includes('RELAY_HIDDEN_MARKER'), 'Ctrl+O leaves the relay folded')
  assert.ok(!joined.includes('RECALL_BODY_MARKER'), 'Ctrl+O leaves the recall folded')
  assert.ok(!joined.includes('(ctrl+o to expand)'), `Ctrl+O never becomes the ordinary card owner:\n${joined}`)
  for (const label of headers) {
    const row = findRow(vt.getViewport(), label)
    assert.ok(row >= 0, `card row missing after Ctrl+O: ${label}`)
    assert.ok(vt.getViewport()[row]!.includes('(click to expand)'), `${label} still advertises click:\n${joined}`)
  }
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus context hints follow surface, preset, and keymap switches', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
  })
  app.start()
  startedApps.add(app)
  const notice: TranscriptMessage = {
    kind: 'system', turn: 0, text: 'NOTICE_BODY_MARKER', label: 'Background job', icon: 'context-notice', context: true,
    summary: 'notice summary',
    contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' },
  }
  app.setFullscreen(true)
  app.setTranscript([notice], new Map())
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), `fullscreen Focus starts click-owned:\n${joined}`)
  assert.ok(!joined.includes('ctrl+o to expand'), `no dead key hint:\n${joined}`)

  app.setFullscreen(false)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(ctrl+o to expand)'), `regular Focus returns the shared key hint:\n${joined}`)
  assert.ok(!joined.includes('(click to expand)'), `regular Focus drops the click hint:\n${joined}`)

  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': 'ctrl+p' }))
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(ctrl+p to expand)'), `keymapRev rebuilds the cached card copy:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `the old key must not linger:\n${joined}`)

  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': 'ctrl+o' }))
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('(ctrl+o to expand)'), 'restoring the default key updates the copy')

  app.setFullscreen(true)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), `fullscreen Focus ignores the generic key hint:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `fullscreen Focus drops the generic key hint:\n${joined}`)

  app.setDisplayPreset('full')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(ctrl+o to expand)'), `fullscreen Full restores the expand key hint:\n${joined}`)
  assert.ok(!joined.includes('(click to expand)'), `fullscreen Full drops the click hint:\n${joined}`)

  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': false }))
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), `disabled key falls back to click:\n${joined}`)
  assert.ok(!joined.includes('the expand key'), `never a dead key hint:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `no disabled key hint:\n${joined}`)
  const row = findRow(vt.getViewport(), 'Background job')
  assert.ok(row >= 0, `notice row missing:\n${vt.getViewport().join('\n')}`)
  click(vt, 10, row + 1)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('NOTICE_BODY_MARKER'), 'click still opens the fold with the key disabled')
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus: collapsed numeric compaction advertises click and refuses Ctrl+O', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
  })
  app.start()
  startedApps.add(app)
  const folder = standaloneCompactionFolder()
  app.setFullscreen(true)
  show(app, folder)
  await vt.waitForRender()
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(!joined.includes('NUMERIC_SUMMARY_BODY'), 'the numeric card starts folded')
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'), 'the standalone card starts folded')
  const cardRows = view.map((line, index) => line.includes('Context compacted') ? index : -1)
    .filter(index => index >= 0)
  assert.equal(cardRows.length, 2, `both compaction cards render:\n${joined}`)
  for (const row of cardRows) {
    const hintLine = view[row + 1] ?? ''
    assert.ok(hintLine.includes('(click to expand)'), `each collapsed compaction card advertises click:\n${view.join('\n')}`)
    assert.ok(!hintLine.includes('(ctrl+o to expand)'), `no dead Ctrl+O hint:\n${view.join('\n')}`)
  }
  const numericTitle = cardRows[0]!
  click(vt, 10, numericTitle + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('NUMERIC_SUMMARY_BODY'), `the numeric card opens by click:\n${joined}`)
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'), 'only the clicked numeric card opens')
  assert.equal(app.focusExpandedTurnsForTest().size, 0, 'opening the card mints no Focus root')
  view = vt.getViewport()
  const numericRowsAfter = view.map((line, index) => line.includes('Context compacted') ? index : -1)
    .filter(index => index >= 0)
  click(vt, 25, numericRowsAfter[0]! + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(!joined.includes('NUMERIC_SUMMARY_BODY'), `the second click collapses the numeric card:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `the collapsed card never advertises Ctrl+O:\n${joined}`)
  vt.sendInput('\x0f')
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(app.focusExpandedTurnsForTest().size > 0, `Ctrl+O toggles the Thought roots instead:\n${joined}`)
  assert.ok(!joined.includes('NUMERIC_SUMMARY_BODY'), `Ctrl+O must not open the numeric compaction:\n${joined}`)
  assert.ok(!joined.includes('STANDALONE_SUMMARY_BODY'), 'Ctrl+O must not open the standalone compaction')
  assert.ok(!joined.includes('(ctrl+o to expand)'), `root Ctrl+O never paints an ordinary key hint:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus: fail-open tool and non-context system cards advertise click and open by click', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
  })
  app.start()
  startedApps.add(app)
  const commandLines = ['cmd line 0', 'cmd line 1', 'cmd line 2', 'cmd line 3', 'cmd line 4'].join('\n')
  const resultLines = Array.from({ length: 10 }, (_, index) =>
    index === 9 ? 'TOOL_RESULT_LAST_MARKER' : `result line ${index}`).join('\n')
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'bash',
    args: JSON.stringify({ command: commandLines }), result: resultLines, status: 'ok',
  }
  const system: TranscriptMessage = {
    kind: 'system', turn: 0, text: 'SYSTEM_BODY_MARKER', label: 'llm-retry', origin: 'llm-retry',
  }
  app.setFullscreen(true)
  app.setTranscript([tool, system], new Map())
  await vt.waitForRender()
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('more command lines'), `bash extra-line cap renders:\n${joined}`)
  assert.ok(joined.includes('(click to expand)'), `fail-open cards advertise click:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `no dead Ctrl+O hint on fail-open cards:\n${joined}`)
  assert.ok(!joined.includes('SYSTEM_BODY_MARKER'), 'the system body starts folded')
  assert.ok(!joined.includes('TOOL_RESULT_LAST_MARKER'), 'the tool tail starts folded')
  const capRow = findRow(view, 'more command lines')
  assert.ok(capRow >= 0, `cap row missing:\n${joined}`)
  click(vt, 10, capRow + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('TOOL_RESULT_LAST_MARKER'), `the tool opens by click:\n${joined}`)
  view = vt.getViewport()
  const systemRow = findRow(view, 'llm-retry')
  assert.ok(systemRow >= 0, `system row missing:\n${joined}`)
  assert.ok(view[systemRow]!.includes('(click to expand)'), `the system card still advertises click:\n${view[systemRow]}`)
  click(vt, 25, systemRow + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('SYSTEM_BODY_MARKER'), `the system card opens by click:\n${joined}`)
  assert.ok(!joined.includes('(click to expand)'), `all expanded cards drop their hints:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus: fail-open diff-capped tool advertises click and expands to the full diff', async () => {
  const vt = new VirtualTerminal(100, 40)
  const newLines = Array.from({ length: 30 }, (_, index) => `new ${index}`).join('\n')
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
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
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'edit',
    args: JSON.stringify({ file_path: 'src/big.ts', old_string: 'new 0', new_string: newLines }),
    result: '', status: 'ok',
  }
  app.setFullscreen(true)
  app.setTranscript([tool], new Map())
  await vt.waitForRender()
  const view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('more changes hidden (click to expand)'), `diff cap advertises click:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `no dead Ctrl+O hint:\n${joined}`)
  assert.ok(!joined.includes('new 15'), 'the diff body starts capped')
  const headerRow = findRow(view, 'Edit src/big.ts')
  assert.ok(headerRow >= 0, `diff card header missing:\n${joined}`)
  click(vt, 80, headerRow + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('new 15'), `click expands the capped diff:\n${joined}`)
  assert.ok(!joined.includes('more changes hidden'), `the cap footer disappears:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus: search reveal hides the Notice hint and click-collapse restores it with the anchor', async () => {
  const vt = new VirtualTerminal(100, 22)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
  })
  app.start()
  startedApps.add(app)
  const notice: TranscriptMessage = {
    kind: 'system', turn: 0, text: 'NOTICE_SEARCH_TARGET_MARKER', label: 'Background job', icon: 'context-notice', context: true,
    summary: 'notice summary',
    contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' },
  }
  const filler = Array.from({ length: 60 }, (_, index) => `filler line ${index}`).join('\n')
  const assistant: TranscriptMessage = { kind: 'assistant', turn: 1, text: filler }
  app.setFullscreen(true)
  app.setTranscript([notice, assistant], new Map())
  await vt.waitForRender()
  app.scrollToTop()
  await vt.waitForRender()
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('Background job'), `notice header missing:\n${joined}`)
  assert.ok(joined.includes('(click to expand)'), `notice starts click-owned:\n${joined}`)
  assert.ok(!joined.includes('NOTICE_SEARCH_TARGET_MARKER'), 'notice payload starts hidden')
  const anchor = app.captureTranscriptViewportAnchor()
  assert.equal(anchor?.top?.message, notice, `precondition: the Notice owns the top anchor:\n${joined}`)

  app.setTranscriptSearchTarget({
    query: 'NOTICE_SEARCH_TARGET_MARKER',
    match: { id: 0, turn: 0, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: notice,
  })
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(joined.includes('NOTICE_SEARCH_TARGET_MARKER'), `search reveals the Notice payload:\n${joined}`)
  const noticeRow = findRow(view, 'Background job')
  assert.ok(noticeRow >= 0, `revealed notice header missing:\n${joined}`)
  assert.ok(!view[noticeRow]!.includes('to expand'), `revealed Notice hides its hint:\n${view[noticeRow]}`)

  click(vt, 10, noticeRow + 1)
  await vt.waitForRender()
  view = vt.getViewport()
  joined = view.join('\n')
  assert.ok(!joined.includes('NOTICE_SEARCH_TARGET_MARKER'), `click collapses the revealed Notice:\n${joined}`)
  const restoredRow = findRow(view, 'Background job')
  assert.ok(restoredRow >= 0, `collapsed notice header missing:\n${joined}`)
  assert.ok(view[restoredRow]!.includes('(click to expand)'), `collapsed Notice restores click:\n${view[restoredRow]}`)
  assert.ok(!view[restoredRow]!.includes('ctrl+o to expand'), `collapsed Notice never advertises Ctrl+O:\n${view[restoredRow]}`)
  assert.equal(app.restoreTranscriptViewportAnchor(anchor!, 'top'), true, 'the captured Notice anchor still resolves')
  const after = app.captureTranscriptViewportAnchor()
  assert.equal(after?.top?.message, notice, 'the viewport keeps the Notice as its top semantic row')
  assert.equal(after?.top?.viewportOffset, anchor?.top?.viewportOffset, 'the anchor row keeps its viewport offset')
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Full with the expand key disabled paints click and opens ordinary folds by click', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'full' },
  })
  app.start()
  startedApps.add(app)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': false }))
  const notice: TranscriptMessage = {
    kind: 'system', turn: 0, text: 'NOTICE_BODY_MARKER', label: 'Background job', icon: 'context-notice', context: true,
    summary: 'notice summary',
    contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' },
  }
  app.setFullscreen(true)
  app.setTranscript([notice], new Map())
  await vt.waitForRender()
  let joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('(click to expand)'), `disabled key falls back to click:\n${joined}`)
  assert.ok(!joined.includes('the expand key'), `never paint a dead key hint:\n${joined}`)
  assert.ok(!joined.includes('(ctrl+o to expand)'), `no disabled key hint:\n${joined}`)
  const row = findRow(vt.getViewport(), 'Background job')
  assert.ok(row >= 0, `notice row missing:\n${joined}`)
  click(vt, 10, row + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('NOTICE_BODY_MARKER'), `click opens the fold with the key disabled:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus: non-foldable workflow keeps its own run control and no generic expand hint', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  app.setDisplayPreset('focus')
  const member: WorkflowMemberView = {
    seq: 0, label: 'a', phase: 'P', childId: 'child-0' as never, status: 'running',
  }
  const workflow: TranscriptMessage = {
    kind: 'workflow', turn: 0, runId: 'run-1' as WorkflowRunId, name: 'audit', status: 'running', members: [member],
  }
  app.setTranscript([workflow], new Map())
  app.expandFocusTurn(0)
  await vt.waitForRender()
  let view = vt.getViewport()
  let joined = view.join('\n')
  assert.ok(joined.includes('Workflow audit'), `workflow card renders:\n${joined}`)
  assert.ok(!joined.includes('to expand'), `workflow paints no generic expand hint:\n${joined}`)
  const headerRow = findRow(view, 'Workflow audit')
  assert.ok(headerRow >= 0, `workflow run header missing:\n${joined}`)
  const chevron = (text: string): string => {
    const line = text.split('\n').find(candidate => stripTerminalSequences(candidate).includes('Workflow audit'))
    assert.ok(line !== undefined, `workflow run header missing:\n${text}`)
    const match = stripTerminalSequences(line).match(/^[▶▼]/)
    assert.ok(match !== null, `workflow run header must start with its chevron:\n${text}`)
    return match[0]!
  }
  assert.equal(chevron(joined), '▼', 'a running workflow run starts open')
  click(vt, 10, headerRow + 1)
  await vt.waitForRender()
  joined = vt.getViewport().join('\n')
  assert.equal(chevron(joined), '▶', `the workflow run header toggles its own control:\n${joined}`)
  assert.ok(!joined.includes('to expand'), `the closed workflow card still paints no generic hint:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})

test('fullscreen Focus: non-foldable delivered files keeps its own controls and no generic expand hint', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset: 'focus' },
    deliveredFiles: deliveredFilesCapabilityStub,
  })
  app.start()
  startedApps.add(app)
  const assistant: TranscriptMessage = {
    kind: 'assistant', turn: 1, text: 'final delivered answer',
    deliverables: [
      { path: '/ws/docs/a.md' }, { path: '/ws/docs/b.md' }, { path: '/ws/docs/c.md' },
      { path: '/ws/docs/d.md' }, { path: '/ws/docs/e.md' },
    ],
  }
  app.setFullscreen(true)
  app.setTranscript([assistant], new Map())
  await vt.waitForRender()
  const joined = vt.getViewport().join('\n')
  assert.ok(joined.includes('Delivered files · 5'), `delivered tail renders:\n${joined}`)
  assert.ok(joined.includes('Browse all') || joined.includes('/deliverables'), `own controls render:\n${joined}`)
  assert.ok(!joined.includes('to expand'), `delivered files paints no generic expand hint:\n${joined}`)
  app.setFullscreen(false)
  app.stop()
})
