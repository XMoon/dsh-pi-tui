/**
 * Live transcript projection contract tests (Tern Surface Protocol).
 *
 * The chain under test is the PRODUCTION one:
 *
 *     realistic SessionEvent / AssistantLiveInput
 *       -> the REAL `routeSessionEvent` / `applyAssistantInput` routing bodies
 *       -> ONE real `TranscriptFolder` + `TranscriptWindowController`
 *       -> the REAL `SurfaceRuntime.repaintTarget()` projection glue
 *       -> the real mounted `TuiApp` (VirtualTerminal) committed the SAME array
 *       -> the production display seam's opaque projection-source identity
 *
 * STANDS-IN (never claimed as production): the runner-owned routing source
 * (the fold/window instances, the session facts and the status/preview sinks)
 * is a test fixture, exactly like `transcript-history-extension.test.ts`; the
 * TSP panes are scripted ttys that answer the official handshake and ack
 * frames under credit flow control. Nothing here is L5 (real Host wire) or L6
 * (a real pane running the app); see `docs/tsp/overview.md`.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-live-projection.test
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TuiApp } from '../../src/tui-app.ts'
import type { SubmissionPresentationItem } from '../../src/app/submission/presentation.ts'
import {
  SESSION_ID, CHILD_SESSION, REMOTE_ID, ev, userMessage, toolCall, toolResult,
  assistantMessage, liveChunk, mountHarness, route, hasUserText, flush,
  mountPresentationHarness, mountPreparingHarness, wirePreparingRows,
  wireRowCount, toolCallDelta, deliverAssistantInput, awaitWire,
} from '../support/tern-tsp-live-projection-fixture.ts'

beforeEach(() => {
  vi.stubEnv('NO_COLOR', '')
  vi.stubEnv('FORCE_COLOR', '')
})
afterEach(() => vi.unstubAllEnvs())

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// ── P2-04: the existing fences still decide ─────────────────────────────────

test('an event from a session the surface is not attached to commits nothing', async () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    harness.surface.paintNow()
    const baseline = harness.commits.length
    assert.equal(baseline, 1)

    // A stale/late event for another Session never reaches the fold AND never
    // schedules a repaint (asserted through the coalescing window, not a flag).
    const other = { id: 'session-other' }
    harness.surface.routeSessionEvent(other, userMessage(9, 'user-9', 'stale'))
    // A live delta for another Session is dropped by the neutral routing too.
    harness.surface.applyAssistantInput(liveChunk({ type: 'text-delta', index: 0, text: 'stale' }, 'session-other'))
    // The observation must span the coalescer window to detect a wrongly scheduled repaint.
    await flush()
    assert.equal(harness.commits.length, baseline, 'neither the foreign durable event nor its stream commits a projection')
    assert.equal(hasUserText(harness.folder.messages(), 'stale'), false, 'the foreign content never entered the fold')
  } finally {
    harness.dispose()
  }
})

// ── P2-05: main <-> viewed child ────────────────────────────────────────────

test('the viewed child and the main session each commit their own projection scope', () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    route(harness, userMessage(1, 'user-1', 'main prompt'))
    harness.surface.paintNow()
    assert.equal(harness.commits.length, 1)
    const mainIdentity = harness.commits[0]!.sourceIdentity
    assert.ok(mainIdentity !== undefined, 'the production seam carries an opaque source token')

    const child = harness.viewChild()
    harness.surface.routeSessionEvent(CHILD_SESSION, ev('turn/start', { turn: 1 }, 0))
    harness.surface.routeSessionEvent(CHILD_SESSION, userMessage(1, 'child-1', 'child prompt'))
    harness.surface.routeSessionEvent(CHILD_SESSION, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))

    const childCommits = harness.commits.slice(1)
    assert.ok(childCommits.length > 0, 'the viewed child committed while mounted')
    for (const commit of childCommits) {
      assert.equal(commit.sourceIdentity, childCommits[0]!.sourceIdentity, 'the child keeps one identity')
      assert.notEqual(commit.sourceIdentity, mainIdentity, 'the child scope is not the main scope')
      assert.notEqual(commit.sourceIdentity, child, 'the child fold itself is never the source token')
    }
    assert.ok(childCommits.some(commit => hasUserText(commit.messages, 'child prompt')))

    // A main-session event still folds into the MAIN transcript while the child
    // is displayed; the ACTIVE projection stays the child's (the displayed
    // subject owns the pane), exactly as the production selection does.
    route(harness, userMessage(4, 'user-4', 'main continues'))
    harness.surface.paintNow()
    assert.ok(hasUserText(harness.folder.messages(), 'main continues'),
      'the main fold kept updating behind the viewer')
    assert.equal(harness.commits.at(-1)!.sourceIdentity, childCommits[0]!.sourceIdentity,
      'the displayed subject still owns the pane')

    harness.exitChild()
    harness.surface.paintNow()
    const back = harness.commits.at(-1)!
    assert.equal(back.sourceIdentity, mainIdentity, 'the main fold keeps its identity across the viewer round trip')
    assert.ok(hasUserText(back.messages, 'main continues'), 'the main projection carries the hidden update')
  } finally {
    harness.dispose()
  }
})

// ── P2-06 / P2-07: a replaced fold under the SAME session id ────────────────

// ── P2-09: coalescing and the unchanged projection ──────────────────────────

test('coalesced repaints keep one commit per flush', async () => {
  const harness = mountHarness({})
  try {
    route(harness, ev('turn/start', { turn: 1 }, 0))
    route(harness, userMessage(1, 'user-1', 'one'))
    harness.surface.paintNow()
    assert.equal(harness.committed.length, 1)

    // Three durable events inside one flush window: the surface still commits
    // ONCE (the production 50 ms coalescing owns the schedule).
    route(harness, userMessage(4, 'user-4', 'two'))
    route(harness, toolCall(5, 'call-bash-1', 'bash', { command: 'true' }))
    route(harness, toolResult(6, 'call-bash-1', 'ok'))
    await vi.waitFor(() => assert.equal(harness.committed.length, 2))
    assert.equal(harness.committed.length, 2, 'the three events coalesced into one commit')
    assert.equal(harness.commits.length, 2, 'the production seam received exactly that one commit')

    // An explicit repaint of the unchanged projection is still ONE commit to
    // the mounted app (no second fold/window or hidden projection).
    harness.surface.paintNow()
    // Observe a full coalescer window for a second, wrongly queued commit.
    await flush()
    assert.equal(harness.committed.length, 3, 'the repaint committed again')
    assert.equal(harness.commits.length, 3, 'the repaint reached the production seam exactly once')
  } finally {
    harness.dispose()
  }
})

// ── P2-14: the product module boundary ──────────────────────────────────────

test('no product source outside the TSP renderer imports the TSP SDK', () => {
  const sources: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(?:ts|tsx|mts|cts)$/u.test(entry.name)) sources.push(path)
    }
  }
  walk(join(ROOT, 'src'))
  assert.ok(sources.length > 0)
  for (const path of sources) {
    if (relative(ROOT, path).replaceAll('\\', '/').startsWith('src/tui/tsp/')) continue
    assert.doesNotMatch(readFileSync(path, 'utf8'), /@stencil-hq\/tern/u,
      `${relative(ROOT, path)} must not import the TSP SDK`)
  }
})

test('the production Remote cold hydration commits the first projection', async () => {
  const harness = mountPresentationHarness({ sessionId: SESSION_ID })
  try {
    const hydrated = [
      ev('turn/start', { turn: 1 }, 0),
      userMessage(1, 'user-1', 'cold hydrated prompt'),
      assistantMessage(2, 'assistant-1', 'cold hydrated answer'),
    ]
    harness.setWindow(hydrated, false)
    await harness.initRemote()

    assert.equal(harness.committed.length, 1, 'the hydration commit is the ONLY commit')
    assert.equal(harness.commits.length, 1, 'the production display seam received exactly one projection')
    const commit = harness.commits[0]!
    assert.ok(commit.sourceIdentity !== undefined, 'the projection carries the production source token')
    assert.equal(commit.messages, harness.committed[0], 'the seam carries the committed array itself')
    assert.ok(hasUserText(commit.messages, 'cold hydrated prompt'), 'the hydrated prompt is in the first projection')
    assert.ok(commit.messages.some(message => message.kind === 'assistant'), 'the hydrated answer is in the first projection')
    assert.equal(harness.windowCalls(), 1,
      'the first projection asked the fold for a window exactly once: no second projection was added')
    assert.equal(harness.mainFolder().messages().length, commit.messages.length,
      'the committed projection is the fold the production hydration installed')
  } finally {
    harness.dispose()
  }
})

test('the production Remote rehydrate commits the widened window as a new scope', async () => {
  const harness = mountPresentationHarness({ sessionId: REMOTE_ID })
  try {
    const tail = [
      ev('turn/start', { turn: 2 }, 8),
      userMessage(9, 'u-tail', 'tail prompt'),
      assistantMessage(10, 'a-tail', 'tail answer'),
    ]
    const older = [
      ev('turn/start', { turn: 1 }, 0),
      userMessage(1, 'u-older', 'older prompt'),
      assistantMessage(2, 'a-older', 'older answer'),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3),
    ]

    // The FIRST bounded window: the newer tail only, older history unpaged.
    harness.setWindow(tail, true)
    await harness.initRemote()
    assert.equal(harness.commits.length, 1)
    const first = harness.commits[0]!
    assert.ok(first.sourceIdentity !== undefined, 'the first window carries a production source token')
    assert.ok(hasUserText(first.messages, 'tail prompt'), 'the window tail is projected')
    assert.equal(hasUserText(first.messages, 'older prompt'), false, 'the unpaged history is not projected')
    const controllerBefore = harness.mainWindow()
    const staleFolder = harness.mainFolder()
    const projectionsBefore = harness.windowCalls()

    // The older page joins the reader window: the production rehydrate replaces
    // the fold itself.
    harness.setWindow([...older, ...tail], false)
    await harness.rehydrate()
    assert.equal(harness.commits.length, 2, 'the widened window committed')
    assert.equal(harness.windowCalls(), projectionsBefore + 1,
      'the widened window projected exactly once: no extra re-fold from the seam')
    const second = harness.commits[1]!
    assert.notEqual(second.sourceIdentity, first.sourceIdentity, 'the widened window is a NEW fold scope')
    assert.notEqual(harness.mainFolder(), staleFolder, 'the production rehydrate installed a new fold')
    assert.equal(harness.mainWindow(), controllerBefore, 'the ONE window controller is retained and re-bound')
    assert.ok(hasUserText(second.messages, 'older prompt'), 'the widened window projects the earlier history')
    assert.ok(hasUserText(second.messages, 'tail prompt'), 'the newer tail is preserved')
    assert.equal(second.messages, harness.committed[1], 'the seam carries the committed array itself')

    // A later ordinary repaint stays on the new scope.
    harness.surface.paintNow()
    assert.equal(harness.commits[2]!.sourceIdentity, second.sourceIdentity, 'the new source keeps one identity')
    assert.ok(hasUserText(harness.commits[2]!.messages, 'older prompt'))
  } finally {
    harness.dispose()
  }
})

test('a stale Remote read installs no fold and commits nothing', async () => {
  const harness = mountPresentationHarness({ sessionId: REMOTE_ID })
  try {
    const tail = [
      ev('turn/start', { turn: 2 }, 8),
      userMessage(9, 'u-tail', 'tail prompt'),
    ]
    const older = [
      ev('turn/start', { turn: 1 }, 0),
      userMessage(1, 'u-older', 'older prompt'),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3),
    ]
    harness.setWindow(tail, true)
    await harness.initRemote()
    assert.equal(harness.commits.length, 1)
    const installed = harness.mainFolder()

    // The ownership generation moves (a session switch/rollover) while the
    // widening read is in flight: the commit must be dropped by the §6.5 fence.
    harness.setWindow([...older, ...tail], false)
    harness.onMidRead(() => harness.setCurrent(false))
    await harness.rehydrate()
    assert.equal(harness.commits.length, 1, 'the stale widening committed nothing')
    assert.equal(harness.mainFolder(), installed, 'the stale read installed no new fold')

    // A current read still commits.
    harness.setCurrent(true)
    await harness.rehydrate()
    assert.equal(harness.commits.length, 2, 'the current widening commits')
    assert.ok(hasUserText(harness.commits[1]!.messages, 'older prompt'))
  } finally {
    harness.dispose()
  }
})

// ── F10: the pending refresh only scrolls for NEW OWN input (PiTui default) ──

test('a background pending refresh never yanks the reader; a new own echo does', async () => {
  const ownEcho = (requestId: string, text: string): SubmissionPresentationItem => ({
    requestId,
    placement: 'transcript',
    text,
    createdAt: 1,
    attachments: [],
    foldableText: true,
  })
  let echoes: readonly SubmissionPresentationItem[] | undefined
  let snapshot: { readonly running: boolean; readonly items: readonly unknown[] } | undefined
  const harness = mountHarness({
    pending: {
      subjectId: SESSION_ID,
      echoes: () => echoes,
      snapshot: () => snapshot,
    },
  })
  try {
    const app = harness.app
    for (let turn = 1; turn <= harness.window.windowTurns + 1; turn++) {
      route(harness, ev('turn/start', { turn }, turn * 3))
      route(harness, userMessage(turn * 3 + 1, `user-${turn}`, `historical prompt ${turn}`))
      route(harness, ev('turn/end', { turn, reason: { kind: 'completed' } }, turn * 3 + 2))
    }
    harness.surface.paintNow()
    assert.equal(harness.window.moveOlder(), true, 'a real earlier window is available')
    harness.surface.paintNow()
    const history = harness.window.snapshot()
    assert.equal(history.mode, 'history')
    const lastPrompt = `historical prompt ${harness.window.windowTurns + 1}`
    assert.equal(hasUserText(harness.commits.at(-1)!.messages, lastPrompt), false)
    const prototype = Object.getPrototypeOf(app) as { scrollToBottom: TuiApp['scrollToBottom'] }
    const original = prototype.scrollToBottom
    let scrolls = 0
    app.scrollToBottom = (...args: Parameters<TuiApp['scrollToBottom']>) => {
      scrolls += 1
      return original.call(app, ...args)
    }
    try {
      // An empty refresh (another client's activity) never moves the viewport.
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 0, 'an empty refresh never scrolls')

      // An authoritative BACKGROUND `context` occurrence is not own input.
      snapshot = {
        running: true,
        items: [{ id: 'bg-1', placement: 'context', content: [{ type: 'text', text: 'background context' }] }],
      }
      harness.surface.refreshPendingInput()
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 0, 'a background Context occurrence never scrolls (even repeated)')
      assert.deepEqual(harness.window.snapshot(), history, 'background activity preserves the actual history anchor')

      // A NEW client-local own echo takes the viewport exactly once.
      echoes = [ownEcho('local-1', 'my own input')]
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 1, 'a NEW own echo scrolls exactly once')
      assert.equal(harness.window.isLatest(), true, 'own input restores the actual latest window')
      assert.equal(hasUserText(harness.commits.at(-1)!.messages, lastPrompt), true)
      harness.surface.refreshPendingInput()
      assert.equal(scrolls, 1, 'an unchanged own echo does not scroll again')
    } finally {
      app.scrollToBottom = original
    }
  } finally {
    harness.dispose()
  }
})

test('a live tool-call delta reaches the mounted TSP renderer as ONE Preparing row', async () => {
  const harness = await mountPreparingHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()

    // The official stream input: a named tool whose arguments are still
    // arriving. The PRODUCTION owner extracts the summary and the bytes.
    // The input is delivered through the production identity admission.
    assert.equal(harness.surface.isCurrentAssistantAgent(harness.agent()), true,
      'the live Agent is the current one')
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-bash', 0, 'bash', '{"command":"pnpm test --filter transcript","description":"Run focused tests"}')),
    true, 'the live Agent delta is admitted')
    harness.surface.paintNow()
    await awaitWire(() => wireRowCount(harness) === 1, 'the Preparing row to reach the wire')

    // The owner really holds the preview (no pre-decided flag was injected).
    assert.equal(harness.previews.size, 1, 'the production preview owner holds one preview')
    const rows = wirePreparingRows(harness.tern.output.text())
    assert.equal(rows.length, 1, 'exactly one Preparing row reached the wire')
    assert.ok(rows[0]!.text.startsWith('Preparing Bash…'), `the row names the tool: ${rows[0]!.text}`)
    assert.ok(rows[0]!.text.includes('Run focused tests'), 'the owner-extracted summary is shown')
    const bytes = Buffer.byteLength('{"command":"pnpm test --filter transcript","description":"Run focused tests"}')
    assert.ok(rows[0]!.text.endsWith(`${bytes} B`), 'the byte count comes from the actual argument input')
    const rowId = rows[0]!.id
    const beforeUpdate = harness.tern.frames.length
    const extra = ' '.repeat(16)
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-bash', 0, undefined, extra)), true)
    harness.surface.paintNow()
    await awaitWire(() => wirePreparingRows(harness.tern.output.text())
      .some(row => row.id === rowId && row.text.endsWith(`${bytes + extra.length} B`)), 'the retained Preparing row receives the new byte count')
    assert.equal(wireRowCount(harness), 1)
    const updateOps = harness.tern.frames.slice(beforeUpdate).flatMap(frame => frame.ops)
    assert.ok(updateOps.some(op => op[0] === 'text' && op[1] === `${rowId}.bytes`),
      'the SDK updates the retained byte text')
    assert.ok(!updateOps.some(op => op[0] === 'del' && op[1] === rowId),
      'the SDK never deletes the row on an argument update')

    // The formal tool call: the owner clears the preview BEFORE the fold, so
    // ONE repaint shows the durable tool and no Preparing row.
    harness.route(toolCall(2, 'call-bash', 'bash', { command: 'pnpm test --filter transcript', description: 'Run focused tests' }))
    harness.surface.paintNow()
    await awaitWire(() => wireRowCount(harness) === 0, 'the Preparing row to leave the wire')
    assert.equal(harness.previews.size, 0, 'the formal call cleared the preview')
    assert.equal(wirePreparingRows(harness.tern.output.text()).length, 0, 'no Preparing row survives the handoff')
    assert.ok(harness.tern.output.text().includes('"k":"tool"'), 'the durable tool row is on the wire')
  } finally {
    await harness.dispose()
  }
})

test('the retry, the attempt, the step end and the turn end each clear the row', async () => {
  const harness = await mountPreparingHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()

    const showRow = async (id: string, name: string, args: string): Promise<void> => {
      deliverAssistantInput(harness, harness.agent(), toolCallDelta(id, 0, name, args))
      harness.surface.paintNow()
      await awaitWire(() => wireRowCount(harness) === 1, `the ${id} row to reach the wire`)
    }
    const assertCleared = async (what: string): Promise<void> => {
      await awaitWire(() => wireRowCount(harness) === 0, `the row to leave the wire after the ${what}`)
      assert.equal(harness.previews.size, 0, `the ${what} cleared the preview owner`)
      assert.equal(wireRowCount(harness), 0, `no ghost row survives the ${what}`)
    }

    // The retry boundary: the owner drops the step's previews.
    await showRow('call-bash', 'bash', '{"command":"pnpm test"}')
    harness.route(ev('llm/retry', { turn: 1, step: 0 }, 2))
    harness.surface.paintNow()
    await assertCleared('retry')

    // The committed attempt: the attempt's deltas never materialized, so its
    // step's previews must not survive as ghost rows.
    await showRow('call-read', 'read', '{"file_path":"src/a.ts"}')
    harness.route(ev('assistant/attempt', { turn: 1, step: 0 }, 3))
    harness.surface.paintNow()
    await assertCleared('attempt')

    // The step boundary.
    await showRow('call-read-2', 'read', '{"file_path":"src/b.ts"}')
    harness.route(ev('step/end', { turn: 1, step: 0 }, 4))
    harness.surface.paintNow()
    await assertCleared('step end')

    // The turn boundary: the whole turn's previews go with it.
    await showRow('call-bash-2', 'bash', '{"command":"pnpm test --filter transcript"}')
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5))
    harness.surface.paintNow()
    await assertCleared('turn end')
  } finally {
    await harness.dispose()
  }
})

test('a retired Agent\'s delta never reaches the preview owner', async () => {
  const harness = await mountPreparingHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()

    // The live Agent's delta is admitted and reaches the wire.
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-bash', 0, 'bash', '{"command":"pnpm test"}')),
    true, 'the live Agent delta is admitted')
    harness.surface.paintNow()
    await awaitWire(() => wireRowCount(harness) === 1, 'the live Preparing row to reach the wire')
    assert.equal(harness.previews.size, 1, 'the owner holds the live preview')
    const rowsBefore = wirePreparingRows(harness.tern.output.text())
    assert.equal(rowsBefore.length, 1, 'the row is on the wire')

    // The owner is replaced: the retired Agent object is no longer the
    // registered one, so the production identity fence refuses its delta.
    const retired = harness.agent()
    harness.replaceAgent()
    assert.equal(harness.surface.isCurrentAssistantAgent(retired), false,
      'the retired Agent is not the current one')
    assert.equal(deliverAssistantInput(harness, retired,
      toolCallDelta('call-stale', 1, 'bash', '{"command":"pnpm test --stale"}')),
    false, 'the retired Agent delta is refused by the production admission')
    // A frame that DOES change the transcript proves the wire settled after
    // the refused delta: any row the refused delta had created would be in
    // this frame too.
    harness.route(userMessage(2, 'user-2', 'after the retired delta'))
    harness.surface.paintNow()
    await awaitWire(() => harness.tern.output.text().includes('after the retired delta'),
      'the frame after the refused delta to reach the wire')
    assert.equal(harness.previews.size, 1, 'the refused delta changed no preview')
    const rowsAfter = wirePreparingRows(harness.tern.output.text())
    assert.equal(rowsAfter.length, 1, 'the refused delta drew no second row')
    assert.equal(rowsAfter[0]!.text, rowsBefore[0]!.text, 'the visible row is the live one, unchanged')

    // A fully retired Agent (the registry no longer knows it) is refused too.
    harness.retireAgent()
    assert.equal(harness.surface.isCurrentAssistantAgent(harness.agent()), false,
      'an unregistered Agent is never current')
    assert.equal(deliverAssistantInput(harness, harness.agent(),
      toolCallDelta('call-stale-2', 2, 'bash', '{"command":"pnpm test --stale-2"}')),
    false, 'the unregistered Agent delta is refused')
    harness.route(userMessage(3, 'user-3', 'after the unregistered delta'))
    harness.surface.paintNow()
    await awaitWire(() => harness.tern.output.text().includes('after the unregistered delta'),
      'the frame after the second refused delta to reach the wire')
    assert.equal(harness.previews.size, 1, 'the refused delta still changed no preview')
    assert.equal(wireRowCount(harness), 1, 'the refused delta still drew no second row')
  } finally {
    await harness.dispose()
  }
})
