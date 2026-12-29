/**
 * PR3-A live-mount contract tests (Tern Surface Protocol).
 *
 * The chain under test is the PRODUCTION read-only TSP mount:
 *
 *     realistic SessionEvent routing (the PR2 harness shape)
 *       -> ONE real TranscriptFolder + window controller
 *       -> the REAL SurfaceRuntime with the TSP renderer mount
 *       -> the REAL SDK session/surface on a scripted pane tty
 *
 * A-04: cold Direct hydration renders the first frame; a durable tool settle
 *       + a live token delta update the SAME node (no delete/move rebuild).
 * A-05: an owner A→B transition shows the explicit Loading state, then B's
 *       own fold commits; a B-scope frame never carries A's rows.
 * A-06: a same-id fold replacement re-scopes presentation keys; the same
 *       token never survives the replacement.
 * A-07: dispose closes the SDK surface (x keep:false) and the session ONCE,
 *       restoring raw mode; a late repaint after dispose writes nothing.
 * A-08: an approval/question arriving at the read-only renderer resolves
 *       through the LEGAL fail-closed paths (unavailable / next) with an
 *       observable dock notice — no auto-approve, no hanging promise.
 *
 * STANDS-IN: the pane is a scripted tty (not a real Tern); the app graph is
 * the real SurfaceRuntime + a minimal routing source (PR2's harness family).
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-live-mount.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { EventEmitter } from 'node:events'
import { connect as sdkConnect, concatBytes, ui } from '@stencil-hq/tern'
import type { Op, Session, TermInput, TermOutput, WireNode } from '@stencil-hq/tern'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ModelPickerRequest } from '../../src/app/command/model-presentation.ts'
import { applyAssistantLiveInput } from '../../src/app/surface/session-presentation.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import type { AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import type { TaskSurfaceSource } from '../../src/app/surface/task-runtime.ts'
import type { TaskSubagentEntry } from '../../src/runtime/task-read-port.ts'
import {
  createSurfaceRuntime,
  type SurfaceRuntime,
  type SurfaceRendererMount,
} from '../../src/app/surface/runtime.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { resolveTspNativeFooterConfig } from '../../src/domain/footer/tsp-native-config.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { foldWireNodes, wireNodes } from '../support/tsp-picker-wire.ts'
import { readTspBlobMessages, type ObservedTspBlob } from '../support/tsp-blob-wire.ts'
import type { ImageAttachmentRefLike } from '../../src/domain/media/types.ts'
import { svgContentBlocks, svgFactFromArgs } from '../../src/domain/visual/svg.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createApplicationEvents, type ApplicationEventsDeps } from '../../src/app/surface/application-events.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'

import {
  DECODER,
  SESSION_ID,
  T0,
  HELLO,
  ScriptedTern,
  openSession,
  ev,
  userMessage,
  nullPresentation,
  type Harness,
  mountTspHarness,
  harnessFreeInput,
  settle,
  awaitWireFact,
  type ModeWireNode,
  mountedNodes,
  mountedSections,
  firstActivityId,
  contextEvent,
} from '../support/tern-tsp-live-mount-fixture.ts'

test('dispose closes the SDK surface (x keep:false) and the session exactly once', async () => {
  const harness = await mountTspHarness()
  const session = harness.session
  try {
    harness.route(userMessage(1, 'before-dispose'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p.text === 'before-dispose'), 'the live message before disposal')

    await harness.dispose()
    await session.close()

    const closes = harness.tern.closeBodies.filter(body => (body as { id?: string }).id === 's1')
    assert.equal(closes.length, 1, 'exactly one x close for the surface')
    assert.deepEqual((closes[0] as { keep?: boolean }).keep, false, 'the normal close keeps nothing')
    assert.deepEqual(harness.tern.input.raw, [true, false], 'raw mode restored exactly once')

    // A late repaint after dispose writes nothing further.
    const framesBefore = harness.tern.frames.length
    harness.surface.routeSessionEvent({ id: SESSION_ID }, userMessage(9, 'late-after-dispose'))
    harness.surface.paintNow()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(harness.tern.frames.length, framesBefore, 'a late projection never frames a closed surface')
  } finally {
    await harness.dispose().catch(() => {})
    await session.close().catch(() => {})
  }
})

test('SurfaceRuntime retires all native presenter getters on dispose', async () => {
  const harness = await mountTspHarness({ sessionBrowserCapabilities: true })
  const session = harness.session
  try {
    assert.ok(harness.surface.modelPresentation, 'the TSP renderer exposes its Model presenter')
    assert.ok(harness.surface.presetPresentation, 'the TSP renderer exposes its Preset presenter')
    assert.ok(harness.surface.sessionBrowserPresentation, 'the TSP renderer exposes its Session Browser presenter')

    await harness.dispose()

    assert.equal(harness.surface.modelPresentation, undefined)
    assert.equal(harness.surface.presetPresentation, undefined)
    assert.equal(harness.surface.sessionBrowserPresentation, undefined)
  } finally {
    await harness.dispose().catch(() => {})
    await session.close().catch(() => {})
  }
})

test('the PiTUI Host Editor workspace control is inert on a TSP mount', async () => {
  const harness = await mountTspHarness({ sessionBrowserCapabilities: true })
  const session = harness.session
  try {
    // The TSP renderer branch has NO TuiApp: the runtime bridge's `app?.` call
    // is a strict no-op, so the `←←` gesture (a TuiApp-local state machine)
    // cannot exist on this mount at all.
    assert.throws(() => harness.surface.app, /the surface is not mounted/u)
    const nativeBrowser = harness.surface.sessionBrowserPresentation
    assert.ok(nativeBrowser !== undefined, 'the TSP renderer keeps its native Session Browser presenter')
    let touched = 0
    assert.doesNotThrow(() => harness.surface.setEditorWorkspaceEntry({
      available: () => { touched += 1; return true },
      captureIsCurrent: () => { touched += 1; return () => true },
      openAll: () => { touched += 1 },
    }))
    assert.equal(touched, 0, 'an inert bridge never evaluates the control')
    assert.throws(() => harness.surface.app, /the surface is not mounted/u,
      'the install attempt must never create a TuiApp')
    assert.equal(harness.surface.sessionBrowserPresentation, nativeBrowser,
      'the native Session Browser presenter is unchanged')
  } finally {
    await harness.dispose().catch(() => {})
    await session.close().catch(() => {})
  }
})

test('the default HELLO (no picker/row/text/scroll) declares no Task Center', async () => {
  const harness = await mountTspHarness()
  const session = harness.session
  try {
    assert.equal(harness.surface.display.supportsTaskCenter, false,
      'the default pane cannot present the Hub or read its Reader, so /tasks stays refused')
    assert.equal(harness.surface.display.supportsViewer, false, 'and no Viewer is advertised')
  } finally {
    await harness.dispose().catch(() => {})
    await session.close().catch(() => {})
  }
})

test('a fully negotiated HELLO declares the Task Center and STILL no Viewer', async () => {
  // The Session Browser opt-in advertises exactly the negotiated vocabulary the
  // Hub + Reader need (`picker`, `row`, `text`, `overlay` and `scroll`; `col` is
  // base), so the display seam's ONE capability truth flips — and nothing else
  // on the seam does.
  const harness = await mountTspHarness({ sessionBrowserCapabilities: true })
  const session = harness.session
  try {
    assert.equal(harness.surface.display.supportsTaskCenter, true,
      'the negotiated pane truthfully declares the production Task Center')
    assert.equal(harness.surface.display.supportsViewer, false,
      'the Task Center capability never implies the business Viewer')
    assert.equal(harness.surface.display.supportsModals, false,
      'and never implies modals: the interaction seat keeps its own admission')
  } finally {
    await harness.dispose().catch(() => {})
    await session.close().catch(() => {})
  }
})

// ── PR-C (TSP-7): the late-bound `/model` UI entry reaches the bound renderer ─
//
// The composition's seam is narrow by construction: bootstrap assigns a
// callback AFTER registration, `createSurfaceRuntime` forwards it verbatim
// into the renderer input binding, and the renderer's handlers are the ONLY
// consumers. These cases pin that wiring (the full business chain — command
// owner → catalog → picker → writer — is qualified end-to-end by the
// composer-actions suite and the model-picker suites).

test('unwired business entries expose no usable authority and refuse explicitly', async () => {
  const harness = await mountTspHarness()
  try {
    harness.surface.bindRendererInput()
    const bound = harness.boundHandlers()
    assert.ok(bound)
    // The runtime's placeholder throws: a dead composer control must be
    // VISIBLE (the renderer reports it), not a silent no-op.
    assert.throws(() => bound!.openModelPicker('models'), /model picker command entry is not wired/)
    assert.deepEqual(bound.permissionOptions?.(), [])
    assert.throws(() => bound.selectPermission?.('workspace-write'), /permission UI owner is not composed/)
    assert.equal(bound.tasksBrowserUiAvailable(), false)
    assert.throws(() => bound.openTasksBrowserUi(), /tasks browser command entry is not wired/)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('production assembly: surface.commitStatus + the Permission seam reach the Quiet Composer menu and one select', async () => {
  const selects: string[] = []
  const harness = await mountTspHarness({
    composerActions: true,
    permissionUi: {
      options: () => ['read-only', 'workspace-write', 'danger-full-access'],
      select: id => { selects.push(id) },
    },
  })
  try {
    harness.surface.bindRendererInput()
    harness.surface.commitStatus(
      { access: { permissionPreset: { id: 'workspace-write', label: 'Workspace Write', matched: true } } } as never,
      {},
      undefined,
    )
    await waitUntil('the quiet composer permission trigger paints', () =>
      wireNodes({ frames: () => harness.tern.frames }).some(node => node.k === 'el'
        && String(node.id).includes('.composer-permission-s')
        && !String(node.id).includes('option')))
    const trigger = wireNodes({ frames: () => harness.tern.frames }).find(node => node.k === 'el'
      && String(node.id).includes('.composer-permission-s')
      && !String(node.id).includes('option'))
    assert.ok(trigger)
    harnessFreeInput(harness.tern, { ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: trigger!.id, act: 'click' })
    await waitUntil('the three standard permission options paint', () =>
      wireNodes({ frames: () => harness.tern.frames }).filter(node => node.k === 'el'
        && String(node.id).includes('.composer-permission-option-')).length === 3)
    const full = wireNodes({ frames: () => harness.tern.frames }).find(node => node.k === 'el'
      && String(node.id).includes('.composer-permission-option-')
      && String(node.p['text'] ?? '').includes('Full Access'))
    assert.ok(full)
    harnessFreeInput(harness.tern, { ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: full!.id, act: 'click' })
    await waitUntil('the select callback ran', () => selects.length === 1)
    assert.deepEqual(selects, ['danger-full-access'])
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a hostile notice never reaches the TSP wire raw', async () => {
  const harness = await mountTspHarness()
  try {
    const hostile = 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jname'
    harness.surface.display.notify(hostile, 'error')
    await awaitWireFact(() => mountedNodes(harness).some(node => String(node.p.text ?? '').includes('evil')), 'sanitized notice')
    const wire = mountedNodes(harness).map(node => String(node.p.text ?? '')).join('\n')
    assert.ok(!wire.includes('YXR0YWNr'), `no OSC 52 payload reaches the TSP wire:\n${wire.slice(0, 400)}`)
    assert.doesNotMatch(wire, /[\x1b\x07\u009b]/u, 'no raw terminal control reaches a committed notice')
    assert.ok(wire.includes('evil'), 'the readable notice text survives the projection')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('repeated notices keep unique dock keys (no SDK duplicate-key ViewError)', async () => {
  const harness = await mountTspHarness()
  try {
    for (let index = 0; index < 8; index += 1) {
      harness.surface.display.notify(`notice number ${index}`, 'error')
      await awaitWireFact(() => mountedNodes(harness).some(node => node.p.text === `! notice number ${index}`), `committed notice ${index}`)
    }
    const wire = harness.tern.output.text()
    assert.ok(wire.includes('notice number 7'), 'the newest notice is rendered')
    const noticeIds = [...wire.matchAll(/"id":"dock\.notice-([^"]+)"/g)].map(m => m[1]!)
    assert.ok(noticeIds.length >= 8, `every notice frame landed (${noticeIds.length})`)
    // The pinned modals notice (A-08 path) coexisting with transient notices
    // must not collide either.
    harness.surface.display.setDockNotice({ id: 'pinned', text: 'pinned notice', kind: 'info' })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p.text === 'pinned notice'), 'pinned notice')
    harness.surface.display.notify('after pinned', 'error')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p.text === '! after pinned'), 'notice beside pin')
    harness.surface.display.setDockNotice(undefined)
    await awaitWireFact(() => !mountedNodes(harness).some(node => node.p.text === '! after pinned' || node.p.text === 'pinned notice'), 'notice clear')
    harness.surface.display.notify('after clear', 'info')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p.text === 'after clear'), 'notice after clear')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('the joined pending presentation (queued + tail) renders in the dock', async () => {
  const harness = await mountTspHarness()
  try {
    harness.surface.display.setPendingInputPresentation({
      queued: [
        { id: 'q-1', text: 'queued local text', mode: 'followup' },
        { id: 'q-2', text: 'queued steer text', mode: 'steer' },
      ],
      tail: [
        { kind: 'user', row: { id: 'u-1', text: 'steering text', status: 'steering' } },
        { kind: 'context', row: { id: 'c-1', text: 'background context text' } },
      ],
      running: true,
    } as never)
    const current = () => mountedNodes(harness).map(node => String(node.p.text ?? '')).join('\n')
    await awaitWireFact(() => current().includes('background context text'), 'joined queue and tail')
    const wire = current()
    assert.ok(wire.includes('queued local text'), 'the queued row is visible')
    assert.ok(wire.includes('queued steer text'), 'the steer row is visible')
    assert.ok(wire.includes('steering text'), 'the pending user row is visible')
    assert.ok(wire.includes('(steering…)'), 'the pending status is visible')
    assert.ok(wire.includes('background context text'), 'the non-user Context row is visible')
    assert.ok(wire.includes('context:'), 'the Context row keeps its non-user identity')

    // Clearing the presentation removes the rows again.
    harness.surface.display.setPendingInputPresentation({ queued: [], tail: [], running: false } as never)
    await awaitWireFact(() => !current().includes('queued local text') && !current().includes('background context text'), 'queue and tail cleared')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('an idle authoritative queue explains the next-prompt wake; local-only/running do not', async () => {
  const harness = await mountTspHarness()
  const lastFrame = (wire: string): string => wire.slice(wire.lastIndexOf('_tsp;f;') + 1)
  try {
    harness.surface.display.setPendingInputPresentation({
      queued: [{ id: 'q-parked', text: 'parked queue text', mode: 'followup' }],
      tail: [],
      running: false,
    } as never)
    await waitUntil('the parked queue hint', () => lastFrame(harness.tern.output.text()).includes('dock.queue-parked-hint'))
    let wire = harness.tern.output.text()
    const parked = lastFrame(wire)
    assert.ok(parked.includes('"add","dock.queue-parked-hint"') && parked.includes('waiting for the next prompt — send a message to continue'),
      `the idle authoritative queue must explain the next-prompt wake:\n${parked}`)

    harness.surface.display.setPendingInputPresentation({
      queued: [{ id: 'q-local', text: 'local-only text', mode: 'followup', local: true }],
      tail: [],
      running: false,
    } as never)
    await waitUntil('the local-only queue row', () => lastFrame(harness.tern.output.text()).includes('local-only text'))
    wire = harness.tern.output.text()
    const local = lastFrame(wire)
    assert.ok(local.includes('local-only text'), `the local echo must stay visible:\n${local}`)
    assert.ok(local.includes('sending…'), `a local echo is still being admitted:\n${local}`)
    assert.ok(!foldWireNodes(harness.tern.frames).some(node => node.id === 'dock.queue-parked-hint'),
      `the old parked hint must be retired from the folded wire for local-only rows:\n${local}`)

    // Re-establish the parked state, then transition directly to running: this
    // proves the parked → running retirement, not just local → running.
    harness.surface.display.setPendingInputPresentation({
      queued: [{ id: 'q-parked-again', text: 'parked again', mode: 'followup' }],
      tail: [],
      running: false,
    } as never)
    await waitUntil('the parked hint returns', () => foldWireNodes(harness.tern.frames).some(node => node.id === 'dock.queue-parked-hint'))
    harness.surface.display.setPendingInputPresentation({
      queued: [{ id: 'q-running', text: 'running queue text', mode: 'followup' }],
      tail: [],
      running: true,
    } as never)
    await waitUntil('the running queue row', () => lastFrame(harness.tern.output.text()).includes('running queue text'))
    wire = harness.tern.output.text()
    const running = lastFrame(wire)
    assert.ok(!foldWireNodes(harness.tern.frames).some(node => node.id === 'dock.queue-parked-hint'),
      `a BUSY queued row is normal queueing, not parked; the hint is retired from the folded wire:\n${running}`)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a real SDK iterator failure routes the SAME error to the FATAL intent', async () => {
  const tern = new ScriptedTern()
  const session = await openSession(tern)
  let fatal: unknown
  let fatalCount = 0
  let exits = 0
  const renderer = mountTspRenderer(session, { copyVisual: async () => false,
    requestExit: () => { exits += 1 },
    onFatal: error => { fatal = error; fatalCount += 1 },
  })
  try {
    // Manufacture a REAL mounted failure through the shipped SDK route: a node
    // handler that throws. The SDK's #chain catches it and rejects the next
    // iterator read with that exact error (session.ts #fail).
    const mountedFailure = new Error('mounted tty died')
    const sdkSurface = session.surface('s1')
    assert.ok(sdkSurface !== undefined, 'the mounted renderer owns surface s1')
    sdkSurface.render(ui.col(
      { key: 'probe' },
      ui.text({ key: 'boom', onAction: { boom: () => { throw mountedFailure } } } as never, 'x'),
    ))
    await awaitWireFact(() => foldWireNodes(tern.frames).some(node => node.id === 'main.probe.boom'), 'throwing SDK action installed')
    harnessFreeInput(tern, { ev: 'action', sf: 's1', id: 'main.probe.boom', act: 'boom', mods: [] })
    await awaitWireFact(() => fatalCount > 0, 'fatal routed')

    assert.equal(fatalCount, 1, 'the input loop surfaced the failure exactly once')
    assert.equal(fatal, mountedFailure,
      'the SAME error INSTANCE reaches the fatal route (identity, not message equality)')
    assert.equal(exits, 0, 'a mounted failure NEVER reports a normal exit intent')
  } finally {
    await renderer.dispose()
  }
})

// ── A-15 (F3-002): a client protocol rejection is DIAGNOSED, nothing else ───
//
// The client answers a refused protocol operation with `error` (`msg` required;
// `sf`/`s`/`op`/`sheet`/`id` optional). The SDK neither interprets nor consumes it
// (`Surface.dispatch` has no `error` branch), so without an application branch it is
// silently dropped — the confirmed diagnostic gap. These cases go through the REAL
// SDK connect + `mountTspRenderer` + the real wire (`harnessFreeInput`), so the SDK's
// own routing decides which events reach the iterator.
//
// WHICH ASSERTIONS DISCRIMINATE (stated explicitly, per review):
//  - The DIAGNOSTIC assertions (`diagnostics.length`, `message`, `fields`) are the
//    discriminative ones: they fail without the new branch.
//  - The "nothing else changed" witnesses (no frame, no extra focus op, no notify, no
//    fatal, business counters at zero) are OUTCOME witnesses, not discriminators: the
//    pre-existing routes already decline `error` (`interaction.ts` claims only
//    focus/edit/undo/send; both pickers require `select|activate|action` plus a known
//    `id`), so they also hold without the fix. They are kept to catch a regression that
//    makes an `error` act somewhere. A-15e carries the one genuinely discriminative
//    contrast: the legal focus route still re-asserts focus under a modal, while the same
//    state plus an `error` does not take that re-assert path. It does NOT show that the
//    error failed to ENTER the seat — every consumer already declines `error`, so no
//    black-box observation can separate a branch before the seat from one after it.

interface Diagnostic {
  readonly message: string
  readonly fields: Record<string, unknown> | undefined
}

/** Mount the renderer with the diagnostics + notification sinks observed and the business counters. */
async function mountDiagnosed(tern: ScriptedTern) {
  const diagnostics: Diagnostic[] = []
  const notifications: string[] = []
  const business = { submit: 0, steer: 0, cancel: 0, noteUserInput: 0, exits: 0 }
  const fatals: unknown[] = []
  const renderer = mountTspRenderer(await openSession(tern), { copyVisual: async () => false,
    requestExit: () => { business.exits += 1 },
    onFatal: error => { fatals.push(error) },
    logError: (message, fields) => { diagnostics.push({ message, fields }) },
  })
  // A user-visible notification is a MUST-NOT for a protocol error: witness it. Keep the
  // UNBOUND original and forward through `.call` so the receiver stays the live `display`
  // object (a bound patch would pin it to whatever it was bound to).
  const notify = renderer.display.notify
  renderer.display.notify = (text, kind) => { notifications.push(text); notify.call(renderer.display, text, kind) }
  renderer.bindInput({
    exit: () => { business.exits += 1 },
    cancel: () => { business.cancel += 1 },
    submit: () => { business.submit += 1 },
    steer: () => { business.steer += 1 },
    pasteMedia: () => {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true, shouldRememberInput: () => true,
    noteUserInput: () => { business.noteUserInput += 1 },
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker() {}, openModelQuick() {}, openSessionBrowser() {}, sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
  })
  return { renderer, diagnostics, notifications, business, fatals }
}

const NO_BUSINESS = { submit: 0, steer: 0, cancel: 0, noteUserInput: 0, exits: 0 }

/** The `focus` ops sent so far — the side-effect witness for "an error changes nothing". */
function focusOps(tern: ScriptedTern): string[] {
  return tern.frames.flatMap(frame => frame.ops.filter(op => op[0] === 'focus').map(op => String(op[1])))
}

test('a local-surface protocol error is diagnosed exactly once and changes nothing else', async () => {
  const tern = new ScriptedTern()
  const { renderer, diagnostics, notifications, business, fatals } = await mountDiagnosed(tern)
  try {
    await awaitWireFact(() => tern.frames.length > 0, 'initial frame')
    const framesBefore = tern.frames.length
    const opsBefore = focusOps(tern)

    harnessFreeInput(tern, { ev: 'error', sf: 's1', s: 5, op: 5, msg: 'unknown id layer.modal-1.answer' })
    await awaitWireFact(() => diagnostics.length >= 1, 'protocol diagnostic')

    // Discriminative: without the new branch this stays empty.
    assert.equal(diagnostics.length, 1, 'ONE protocol rejection produces exactly ONE diagnostic')
    assert.equal(diagnostics[0]?.message, 'tsp renderer: client rejected protocol operation')
    assert.deepEqual(diagnostics[0]?.fields, { sf: 's1', s: 5, op: 5, msg: 'unknown id layer.modal-1.answer' },
      'the diagnostic carries the exact structured fields the client sent')
    // Outcome witnesses (they also hold without the fix — see the group comment).
    assert.deepEqual(notifications, [], 'a protocol error never raises a user notification')
    assert.equal(tern.frames.length, framesBefore, 'an error is never a reason to render')
    assert.deepEqual(focusOps(tern), opsBefore, 'an error never re-asserts focus')
    assert.deepEqual(business, NO_BUSINESS, 'the business handlers never see a protocol error')
    assert.deepEqual(fatals, [], 'a refused operation is not a fatal renderer failure')
    assert.equal(renderer.composer.getDraft(), '', 'the composer draft is untouched')
  } finally {
    await renderer.dispose()
    assert.ok(tern.closeBodies.length >= 1, 'the session still closed and released the tty')
    assert.deepEqual(fatals, [], 'disposal reports no fatal either')
  }
})

test('optional `sf`/`s`/`op` are never fabricated, and a foreign surface is not attributed', async () => {
  const tern = new ScriptedTern()
  const { renderer, diagnostics, notifications, business, fatals } = await mountDiagnosed(tern)
  try {
    await awaitWireFact(() => tern.frames.length > 0, 'initial frame')
    // Session-level: `msg` alone is a legal ErrorEvent. It MUST be recorded and MUST NOT
    // gain an invented `sf`/`s`/`op`.
    harnessFreeInput(tern, { ev: 'error', msg: 'session level refusal' })
    await awaitWireFact(() => diagnostics.length >= 1, 'message-only diagnostic')
    assert.equal(diagnostics.length, 1, 'a message-only refusal is still diagnosed')
    assert.deepEqual(diagnostics[0]?.fields, { msg: 'session level refusal' },
      'the diagnostic carries ONLY what the client sent (no fabricated sf/s/op)')

    // Another surface's error is NOT this renderer's to attribute.
    harnessFreeInput(tern, { ev: 'error', sf: 's2', s: 3, op: 1, msg: 'a foreign refusal' })
    harnessFreeInput(tern, { ev: 'error', msg: 'following local diagnostic' })
    await awaitWireFact(() => diagnostics.some(d => d.fields?.msg === 'following local diagnostic'), 'ordered input after foreign error')
    assert.equal(diagnostics.length, 2, 'only the two local diagnostics are attributed')
    assert.deepEqual(notifications, [])
    assert.deepEqual(business, NO_BUSINESS)
    assert.deepEqual(fatals, [])
  } finally {
    await renderer.dispose()
    assert.ok(tern.closeBodies.length >= 1, 'the session still closed')
    assert.deepEqual(fatals, [])
  }
})

test('an error that ALSO carries an optional `id` is still an error, never a business route', async () => {
  const tern = new ScriptedTern()
  const { renderer, diagnostics, notifications, business, fatals } = await mountDiagnosed(tern)
  try {
    await awaitWireFact(() => tern.frames.length > 0, 'initial frame')
    const framesBefore = tern.frames.length
    const opsBefore = focusOps(tern)
    // The pinned SDK type allows `id` on an ErrorEvent. Routing must NOT depend on it:
    // this must take the error branch, not the node-id keyed presenter route.
    harnessFreeInput(tern, { ev: 'error', sf: 's1', id: 'layer.preset-1-rev-1', s: 9, op: 0, msg: 'unknown id dock.composer' })
    await awaitWireFact(() => diagnostics.length >= 1, 'protocol diagnostic with node id')
    assert.equal(diagnostics.length, 1, 'an error with an `id` is diagnosed exactly once')
    assert.deepEqual(diagnostics[0]?.fields, { sf: 's1', s: 9, op: 0, msg: 'unknown id dock.composer' },
      'the optional `id` is NOT logged (the diagnostic contract takes sf/s/op/msg)')
    assert.deepEqual(notifications, [])
    assert.equal(tern.frames.length, framesBefore, 'the `id` did NOT open a presenter path that renders')
    assert.deepEqual(focusOps(tern), opsBefore, 'and it did not move focus')
    assert.deepEqual(business, NO_BUSINESS)
    assert.deepEqual(fatals, [])
  } finally {
    await renderer.dispose()
    assert.ok(tern.closeBodies.length >= 1, 'the session still closed')
    assert.deepEqual(fatals, [])
  }
})

test('under a modal the LEGAL focus route still re-asserts focus, while an `error` does not', async () => {
  const tern = new ScriptedTern()
  const { renderer, diagnostics, notifications, business, fatals } = await mountDiagnosed(tern)
  try {
    await awaitWireFact(() => tern.frames.length > 0, 'initial frame')
    let settled = false
    const pending = renderer.interaction.askQuestions([{ id: 'a15-q2', question: 'legal route control' }], undefined, undefined, false)
      .then(() => { settled = true }, () => { settled = true })
    await awaitWireFact(() => foldWireNodes(tern.frames).some(node => String(node.p.text ?? '').includes('legal route control')), 'question mounted')
    // POSITIVE CONTROL for the untouched legal route: while the seat is up, a terminal
    // `focus` claim is re-asserted by the pre-existing modal branch (a NEW focus op).
    const opsBeforeFocus = focusOps(tern).length
    harnessFreeInput(tern, { ev: 'focus', sf: 's1', id: 'dock.composer' })
    await awaitWireFact(() => focusOps(tern).length > opsBeforeFocus, 'legal focus reassertion')
    const opsAfterFocus = focusOps(tern).length
    assert.ok(opsAfterFocus > opsBeforeFocus,
      `the legal modal focus route still re-asserts focus (${opsBeforeFocus} -> ${opsAfterFocus})`)
    // ...and the SAME state + an `error` adds a diagnostic but no focus op and no repaint.
    const framesBefore = tern.frames.length
    harnessFreeInput(tern, { ev: 'error', sf: 's1', s: 7, op: 0, msg: 'unknown id dock.composer' })
    await awaitWireFact(() => diagnostics.length >= 1, 'modal protocol diagnostic')
    assert.equal(settled, false, 'the protocol error cannot settle the question')
    assert.equal(diagnostics.length, 1, 'the error is diagnosed next to the legal route')
    assert.equal(focusOps(tern).length, opsAfterFocus, 'and it does NOT take the legal re-assert path')
    assert.equal(tern.frames.length, framesBefore, 'nor does it render')
    assert.deepEqual(notifications, [])
    assert.deepEqual(business, NO_BUSINESS)
    assert.deepEqual(fatals, [])
    renderer.interaction.withdrawPending()
    await pending
  } finally {
    await renderer.dispose()
    assert.ok(tern.closeBodies.length >= 1, 'the session still closed')
    assert.deepEqual(fatals, [])
  }
})

test('a rejected mount closes the connected SDK session once (no leaked tty owner)', async () => {
  const tern = new ScriptedTern()
  const session = await openSession(tern)
  let closes = 0
  const originalClose = session.close.bind(session)
  session.close = async () => { closes += 1; await originalClose() }
  // Force `session.open` to throw: the connect-time ownership must close the
  // session before re-raising (raw-mode stdin would otherwise stay held with
  // no registered disposer).
  const originalOpen = session.open.bind(session)
  session.open = () => { throw new Error('open exploded') }
  try {
    const { connectTspRenderer } = await import('../../src/tui/tsp/session.ts')
    await assert.rejects(
      connectTspRenderer({ copyVisual: async () => false, requestExit: () => {}, connect: async () => session, connectTimeout: 50 }),
      /open exploded/,
    )
    // R2-3 ownership: the CONNECTOR is the one owner that connected the session,
    // so it performs the ONE release; `mountTspRenderer` re-raises a throwing
    // `open` without closing (a second close would be a double owner).
    assert.equal(closes, 1, `the connector closed the session exactly once (${closes})`)
  } finally {
    session.open = originalOpen
    if (closes === 0) await session.close().catch(() => {})
  }
})

test('a secondary tty-restoration failure never replaces the primary mount error', async () => {
  const tern = new ScriptedTern()
  const session = await openSession(tern)
  let closes = 0
  const originalClose = session.close.bind(session)
  const originalOpen = session.open.bind(session)
  session.open = () => { throw new Error('open exploded') }
  session.close = async () => { closes += 1; throw new Error('raw restore exploded') }
  const recorded: { message: string; fields?: Record<string, unknown> }[] = []
  try {
    const { connectTspRenderer } = await import('../../src/tui/tsp/session.ts')
    await assert.rejects(
      connectTspRenderer({
        copyVisual: async () => false,
        requestExit: () => {},
        connect: async () => session,
        connectTimeout: 50,
        logError: (message, fields) => { recorded.push({ message, fields }) },
      }),
      /open exploded/,
      'the PRIMARY mount error is the one that propagates',
    )
    assert.equal(closes, 1, 'the release was ATTEMPTED exactly once')
    assert.equal(recorded.length, 1, 'the secondary restoration failure is recorded, never swallowed')
    assert.match(String(recorded[0]!.fields?.error), /raw restore exploded/)
    assert.match(String(recorded[0]!.fields?.primary), /open exploded/)
  } finally {
    session.open = originalOpen
    session.close = originalClose
    await session.close().catch(() => {})
  }
})

test('a mounted teardown preserves BOTH close failures (never truncates the first)', async () => {
  const tern = new ScriptedTern()
  const session = await openSession(tern)
  const renderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit: () => {}, onFatal: () => {} })
  const sdkSurface = session.surface('s1')
  assert.ok(sdkSurface !== undefined, 'the mounted renderer owns surface s1')
  const surfaceFailure = new Error('surface close exploded')
  const sessionFailure = new Error('session close exploded')
  // Fault injection at the SDK boundary: keep the UNBOUND originals so the
  // teardown can still release the real tty afterwards.
  const originalSurfaceClose = sdkSurface.close
  const originalSessionClose = session.close
  sdkSurface.close = async () => { throw surfaceFailure }
  session.close = async () => { throw sessionFailure }
  try {
    const failure = await renderer.dispose().then(() => undefined, (error: unknown) => error)
    assert.ok(failure instanceof AggregateError,
      `both close failures surface together (got ${String(failure)})`)
    assert.deepEqual((failure as AggregateError).errors, [surfaceFailure, sessionFailure],
      'the FIRST failure keeps its position instead of being discarded')
  } finally {
    sdkSurface.close = originalSurfaceClose
    session.close = originalSessionClose
    await sdkSurface.close({ keep: false }).catch(() => {})
    await session.close().catch(() => {})
  }
})

test('the PRODUCTION connector handshake releases a mount a REAL surface.start rejected', async () => {
  const tern = new ScriptedTern()
  const session = await openSession(tern)
  let closes = 0
  const originalClose = session.close.bind(session)
  session.close = async () => { closes += 1; await originalClose() }
  const { selectRendererMount, productionTspConnector } = await import('../../src/app/bootstrap/renderer-selection.ts')
  const requestExit = (): void => {}
  // ONLY the SDK connect boundary is replaced: the PRODUCTION connector and its
  // real `connectTspRenderer` (owned-session release + diagnostics) are the ones
  // under test (R3-3).
  const mount = await selectRendererMount({
    log: () => {},
    env: { DSH_PI_TUI_RENDERER: 'tsp' },
    resolveFooterConfig: () => resolveTspNativeFooterConfig({ doc: { footer: 'default' }, readiness: 'ready', userItems: { items: [], invalidCount: 0 } }),
    connectTsp: productionTspConnector({ copyVisual: async () => false,
      displayState: { preset: 'full' }, requestExit, onFatal: () => {}, log: () => {}, logError: () => {},
      connect: async () => session,
    }),
  })
  assert.ok(mount !== undefined, 'the PRODUCTION connector produced a mount')

  const harness = await mountTspHarness()
  try {
    // A REAL `surface.start` rejection on an ALREADY-MOUNTED surface (this guard
    // pins the RELEASE accessor and its idempotence; the disposed-DURING-handshake
    // cancellation path is the acquisition transaction's business, and this test
    // does NOT exercise that path).
    assert.throws(
      () => { harness.surface.start({ ...harness.startDeps, renderer: mount }) },
      /the surface is already mounted/,
      'the REAL surface.start rejected the mount',
    )
    await mount.releaseUnmounted()
    await mount.releaseUnmounted()
    assert.equal(closes, 1, 'the handshake release is idempotent and closes exactly once')
  } finally {
    await harness.dispose()
  }
})

test('the hydrate-tail reset keeps committed status facts and an explicit undefined title clears', async () => {
  const harness = await mountTspHarness()
  try {
    harness.surface.display.commitStatusFacts({ sessionTitle: 'AUTHORITATIVE_TITLE', working: true, planMode: true, busy: true })
    const current = () => mountedNodes(harness).map(node => String(node.p.text ?? '')).join('\n')
    await awaitWireFact(() => current().includes('AUTHORITATIVE_TITLE'), 'committed title')
    harness.surface.display.setDockNotice({ id: 'retire-me', text: 'retired notice', kind: 'info' })
    await awaitWireFact(() => current().includes('retired notice'), 'old notice')
    harness.surface.display.resetSessionFacts()
    await awaitWireFact(() => !current().includes('retired notice'), 'hydrate-tail notice clear')
    assert.equal(harness.surface.display.getSessionTitle(), 'AUTHORITATIVE_TITLE',
      'the hydrate-tail reset does not clear the just-committed title')
    assert.ok(current().includes('AUTHORITATIVE_TITLE'), 'the title stays visible')

    // A partial commit must not drop the SIBLING facts. Each surviving fact is
    // witnessed on its OWN authority:
    //   title → the displayable legacy line;
    //   plan  → the NATIVE status row the projection owns (committed below).
    // The banner's `working` word retired with the banner (plan §1.3); the
    // run-phase display is PR-B scope and is NOT re-asserted here.
    harness.surface.display.commitStatusFacts({ todos: [{ content: 'a todo', status: 'pending' }] })
    await awaitWireFact(() => current().includes('todos 0/1'), 'todo commit')
    const wire = current()
    assert.ok(wire.includes('AUTHORITATIVE_TITLE'), 'the sibling title fact survives a partial commit')
    assert.ok(wire.includes('todos 0/1'), 'the todo fact is visible')
    // The plan fact is a NATIVE row now: it exists only after a formal display
    // commit has published the store snapshot that carries `collaboration.plan`.
    // Committing it is the setup, not the witness — the witness is that the
    // partial `todos` commit AFTER it does not drop the row.
    harness.surface.commitStatus(
      { workspace: { cwd: '/AUTHORITATIVE_WORKSPACE', project: 'AUTHORITATIVE_WORKSPACE' }, collaboration: { plan: { effective: true } } } as never,
      {},
      undefined,
    )
    assert.equal(harness.surface.status.snapshot().workspace.cwd, '/AUTHORITATIVE_WORKSPACE')
    await awaitWireFact(() => wireNodes(harness.tern.pane).some(node => node.k === 'seg' && node.p.key === 'status-r1-plan'), 'plan segment')
    const planSeg = wireNodes(harness.tern.pane)
      .find(node => node.k === 'seg' && node.p.key === 'status-r1-plan')
    assert.ok(planSeg !== undefined, 'the committed plan paints its native seg')
    assert.equal(planSeg.p.text, 'plan', 'the plan word is the builtin formatter output')
    harness.surface.display.commitStatusFacts({ sessionTitle: 'POST_PLAN_TITLE' })
    await awaitWireFact(() => current().includes('POST_PLAN_TITLE'), 'replacement title')
    const planAfterFactsCommit = wireNodes(harness.tern.pane)
      .find(node => node.k === 'seg' && node.p.key === 'status-r1-plan')
    assert.ok(planAfterFactsCommit !== undefined,
      'the plan seg survives a sibling status-facts commit')

    // PRESENCE semantics: an explicitly-present undefined title CLEARS it.
    harness.surface.display.commitStatusFacts({ sessionTitle: undefined })
    await awaitWireFact(() => !current().includes('POST_PLAN_TITLE'), 'title clear')
    assert.equal(harness.surface.display.getSessionTitle(), '',
      'explicit undefined clears even the replacement title')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('the read-only renderer advertises no modals and the dock notice is observable', async () => {
  const harness = await mountTspHarness()
  try {
    assert.equal(harness.surface.display.supportsModals, false)
    harness.surface.display.setDockNotice({ id: 'probe', text: 'modals unsupported probe', kind: 'info' })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p.text === 'modals unsupported probe'), 'read-only dock notice')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('Ctrl+V through the TSP renderer reaches clipboard intake without accessing the PiTui-only app', async () => {
  const harness = await mountTspHarness()
  try {
    const reads = { count: 0 }
    const failures: unknown[] = []
    const events = createApplicationEvents({
      submission: { composerHoldActive: () => false },
      viewer: { read: () => undefined },
      surface: harness.surface,
      settings: { busyEnter: () => false },
      client: {
        readClipboardImage: async () => {
          reads.count += 1
          return { kind: 'text' as const, text: 'tsp pasted prompt' }
        },
      },
      drafts: { images: new DraftImageStore(), files: new DraftFileStore() },
      lifecycle: {
        isCleanedUp: () => false,
        generation: () => 1,
        currentSessionId: () => SESSION_ID,
        runOwned: (_label: string, task: () => unknown) => {
          try {
            Promise.resolve(task()).catch(error => { failures.push(error) })
          } catch (error) {
            failures.push(error)
          }
        },
        signal: () => new AbortController().signal,
        requestExit: () => {},
        liveAgent: () => undefined,
        navigationEpoch: () => 0,
      },
    } as unknown as ApplicationEventsDeps).events
    const startEvents = harness.startDeps.events as { onClipboardPaste?: () => void }
    startEvents.onClipboardPaste = events.onClipboardPaste
    harness.surface.bindRendererInput()
    const handlers = harness.boundHandlers()
    assert.ok(handlers, 'the TSP renderer input handlers are bound')
    assert.doesNotThrow(() => handlers.pasteMedia())
    for (let index = 0; index < 4; index += 1) await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(failures, [], 'TSP paste never rejects through the PiTui-only app getter')
    assert.equal(reads.count, 1, 'the shared clipboard intake ran exactly once')
    assert.match(harness.surface.composer.getDraft(), /tsp pasted prompt/u,
      'plain clipboard text lands in the renderer-neutral composer')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('the interaction owner registers fail-closed answerers on a modal-less renderer', async () => {
  // The REAL interaction runtime over the TSP display seam: an approval ask
  // resolves 'unavailable' (the official no-answerer outcome — never an
  // implicit allow) and a question delegates to next() (the Host lifecycle).
  const { createInteractionRuntime } = await import('../../src/app/surface/interaction-runtime.ts')
  const notices: unknown[] = []
  const display = {
    supportsModals: false,
    setDockNotice: (notice: unknown) => { notices.push(notice) },
    notify: () => {},
    setTranscript: () => {},
    commitStatusFacts: () => {},
    commitDisplaySubject: () => {},
    resetSessionFacts: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    reseedInputRecall: () => {},
    resetInputRecallScope: () => {},
    setSearchResult: () => {},
    setWelcomeCard: () => {},
    setWelcomeIdle: () => {},
    setTerminalCwd: () => {},
    setPendingInputPresentation: () => {},
    getSessionTitle: () => '',
    getViewerGeneration: () => 0,
    supportsTaskCenter: false,
    supportsViewer: false,
  }
  let approvalListener: ((req: { toolName: string }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let questionProvider: ((req: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const port = {
    onApprovalRequest: (listener: typeof approvalListener) => { approvalListener = listener },
    questions: {
      onRequest: (provider: typeof questionProvider) => { questionProvider = provider; return true },
      snapshot: () => undefined,
      subscribe: () => undefined,
      claimTimedWait: () => undefined,
      subscribeAttention: () => undefined,
      answerContinued: async () => 'queued',
    },
    }
  const interaction = createInteractionRuntime({
    presenter: () => { throw new Error('no TuiApp on the TSP branch') },
    livePresenter: () => undefined,
    display: () => display as never,
    currentSessionId: () => 'session-a08',
    isAdmissibleSession: () => true,
    schedulePaint: () => {},
    diag: () => ({ debug() {}, info() {}, warn() {}, error() {}, dispose() {} }),
    isCleanedUp: () => false,
    onAttentionChanged: () => {},
    publishActivity: () => {},
  })
  interaction.attach(port as never, { lookupCallArgs: () => undefined, dangerCommand: () => false })
  try {
    assert.ok(approvalListener !== undefined, 'the approval answerer is registered (fail-closed)')
    assert.ok(questionProvider !== undefined, 'the question answerer is registered (delegating)')
    const outcome = await approvalListener!({ toolName: 'bash' }, async () => 'allowed-once')
    assert.equal(outcome, 'unavailable', 'an approval at the read-only renderer resolves unavailable — never allowed')
    assert.equal(notices.length, 2, 'the notice is published at attach AND at the approval request')
    const delegated: string[] = []
    const answer = await questionProvider!(null, async () => { delegated.push('next'); return 'host-answer' })
    assert.deepEqual(delegated, ['next'])
    assert.equal(answer, 'host-answer', 'a question delegates to the Host waterfall (its timeout/continued lifecycle owns it)')
    assert.equal(notices.length, 3, 'a delegated question re-publishes the same explicit notice too')
    assert.ok(String((notices[0] as { text: string }).text).includes('not answerable'), 'the notice is observable')

    // The notice is TRANSIENT: the hydrate-tail reset clears it and enough
    // ordinary notices evict it. A later request must make it observable AGAIN —
    // otherwise a programmatic/timed approval arrives with no visible
    // explanation at all.
    notices.length = 0
    const lateOutcome = await approvalListener!({ toolName: 'bash' }, async () => 'allowed-once')
    assert.equal(lateOutcome, 'unavailable')
    assert.equal(notices.length, 1,
      'an unsupported request AFTER the notice was cleared re-publishes it (current visibility, not history)')
    assert.equal((notices[0] as { id: string }).id, 'modals-unsupported')

    notices.length = 0
    await questionProvider!(null, async () => { delegated.push('next'); return 'host-answer' })
    assert.equal(notices.length, 1, 'a delegated question re-publishes the same explicit notice')
    assert.deepEqual(delegated, ['next', 'next'], 'the question still delegates (no fabricated answer)')
  } finally {
    interaction.dispose()
  }
})

test('the live harness OWNS its renderer release: a failed close surfaces, never as an unhandled rejection', async () => {
  const harness = await mountTspHarness()
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const output = harness.tern.output
    const original = output.onWrite
    const closeFailure = new Error('close write exploded')
    let armed = true
    output.onWrite = (bytes: Uint8Array): void => {
      if (armed && DECODER.decode(bytes).includes('\u001b_tsp;x;')) {
        armed = false
        throw closeFailure
      }
      original?.(bytes)
    }
    // The release outcome belongs to THIS caller, with the EXACT injected identity.
    const failure = await harness.dispose().then(() => undefined, (error: unknown) => error)
    assert.equal(failure, closeFailure,
      'the failed renderer release surfaces to the disposing caller as the SAME error')
    assert.equal(harness.tern.input.raw.at(-1), false,
      'the failing release still restored the tty (raw mode off)')
    // Give Node a turn to report any UNOWNED rejection before asserting.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [],
      'no unowned rejection: the harness consumed the release outcome it started')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('the surface withdraws the interaction owner BEFORE it starts the renderer release', async () => {
  // The order of the two teardown owners in ONE synchronous batch: the modal
  // promises are withdrawn before the terminal release begins, so a live
  // question/approval is never classified by a terminal that vanished first.
  const order: string[] = []
  const presenter = {
    showApprovalPrompt: () => Promise.resolve('cancelled' as const),
    askQuestions: () => Promise.resolve([]),
    setSettledQuestionAnswersLookup: () => {},
    notify: () => {},
    setQuestionAttention: () => {},
    withdrawPending: () => { order.push('interaction-withdraw') },
    withdrawPresentations: () => {},
    closeTransientList: () => {},
  }
  const display = {
    setTranscript: () => {},
    commitDisplaySubject: () => {},
    commitStatusFacts: () => {},
    resetSessionFacts: () => {},
    beginSessionHydration: () => {},
    clearActiveDraft: () => {},
    retainsStaleDraftRestore: () => false,
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    reseedInputRecall: () => {},
    resetInputRecallScope: () => {},
    setSearchResult: () => {},
    notify: () => {},
    setDockNotice: () => {},
    setWelcomeCard: () => {},
    setWelcomeIdle: () => {},
    setTerminalCwd: () => {},
    setPendingInputPresentation: () => {},
    getSessionTitle: () => '',
    getViewerGeneration: () => 0,
    supportsTaskCenter: false,
    supportsViewer: false,
    supportsModals: true,
  }
  const composer = {
    getDraft: () => '',
    getAllLiveDrafts: () => [],
    setDraft: () => {},
    setEditorText: () => {},
    insertIntoEditor: () => {},
    notify: () => {},
    setSubmitPending: () => {},
    clearSettledLocalMessages: () => {},
  }
  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    renderer: {
      // PR-C: the fake mount receives the ONE image binding of this surface.
      // It PROVES the binding carries a real loader and a scope sampler
      // instead of accepting a default that would hide a missing binder.
      mount: (binding, statusReader) => {
        assert.equal(typeof binding.imageLoader.load, 'function')
        assert.equal(typeof binding.imageScope, 'function')
        // TSP-7 PR-A: the mount hands over a READ-ONLY reader — no store
        // writer and no subscription travel with it.
        assert.equal(typeof statusReader.snapshot, 'function')
        return {
          display,
          // The TSP mount always supplies the Task Center presentation sink
          // (the internal Work Hub); this surface fixture never opens it.
          taskPresentation: {
            openBrowser: () => ({ close: () => {}, setItems: () => {}, setRefreshState: () => {} }),
            setQuickTaskItems: () => {},
            setAgents: () => {},
            setTasks: () => {},
            setQuestionAttention: () => {},
            setTaskSummary: () => {},
          },
          composer,
          interaction: presenter,
          // M6 UX PR1: every mount supplies the ONE Exit Choice seat.
          exitChoice: { open: () => {}, update: () => {}, close: () => {} },
          bindInput: () => {},
          dispose: async () => { order.push('renderer-release') },
        }
      },
      releaseUnmounted: async () => {},
    } as SurfaceRendererMount,
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    captureHistoryScope: () => ({ sessionId: 'session-b3-order', isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })
  surface.bindRendererInput()
  surface.dispose()
  await surface.whenRendererReleased()
  assert.deepEqual(order, ['interaction-withdraw', 'renderer-release'],
    'the interaction owner is withdrawn BEFORE the renderer release starts')
})

/** Wait for a real SDK-wire fact. The deadline bounds a genuine failure; the
 * loop itself observes the production signal, never a blind fixed sleep. */

/** The folded node shape the shared pane helper actually returns. */
test('a collapsed Compact Work image has no read/blob demand until expanded and never crosses source scopes', async () => {
  const scopeA = { scope: 'image-A' }
  const scopeB = { scope: 'image-B' }
  const attachment: ImageAttachmentRefLike = {
    attachmentId: 'att-compact-work', mediaType: 'image/png', bytes: 4, width: 2, height: 2, name: 'hidden.png',
  }
  const harness = await mountTspHarness({
    displayState: { preset: 'compact' },
    nativeImages: true,
    imageScope: scopeA,
    readImage: async (ref, scope) => ({ ref, data: new Uint8Array([scope === scopeA ? 1 : 2, 3, 4]) }),
  })
  const routeImageWork = (base: number): void => {
    harness.route(ev('turn/start', { turn: 1 }, base))
    harness.route(userMessage(base + 1, 'inspect the hidden image', `user-image-${base}`))
    const callId = `call-image-${base}`
    harness.route(ev('tool/call', { turn: 1, step: 0, callId: ToolCallId(callId), name: 'read_image', arguments: '{}' }, base + 2))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId(`result-image-${base}`), role: 'tool', toolCallId: ToolCallId(callId),
        content: [{ type: 'text', text: 'image result' }, { type: 'image', attachment }],
        source: { kind: 'tool', callId },
      },
    }, base + 3))
    harness.surface.paintNow()
  }
  try {
    harness.surface.bindRendererInput()
    routeImageWork(0)
    await awaitWireFact(() => mountedSections(harness).length === 1, 'the collapsed Activity containing the image Tool')
    assert.equal(harness.imageReads.length, 0, 'collapsed Work starts no attachment read')
    assert.equal(harness.tern.blobs.length, 0, 'collapsed Work sends no blob')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'image').length, 0, 'the hidden member has no image node')

    const sectionA = mountedSections(harness)[0]!
    const sfA = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: sfA, id: sectionA.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the Tool header after expanding Work A')
    const toolA = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(toolA.p['collapsed'], true, 'the Tool body has its own collapsed owner')
    assert.equal(harness.imageReads.length, 0, 'opening Work alone starts no hidden result read')
    const sfToolA = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: sfToolA, id: toolA.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'image'), 'the Tool image after its own disclosure opens')
    assert.deepEqual(harness.imageReads.map(read => [read.attachmentId, read.scope]), [['att-compact-work', scopeA]],
      'opening the exact Tool starts one read through the owning scope')
    assert.equal(harness.tern.blobs.length, 1, 'the expanded Tool sends one image blob')

    // An ordinary repaint of the same source keeps the visible Activity and
    // reuses the ImageLoader entry; neither the read nor the blob duplicates.
    harness.surface.paintNow()
    assert.equal(harness.imageReads.length, 1, 'same-source repaint does not re-read the image')
    assert.equal(harness.tern.blobs.length, 1, 'same-source repaint does not resend the blob')

    // Retire the expanded subject through the real generation/hydration path.
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => harness.tern.output.text().includes('Loading session…'), 'the hydration fence')
    harness.setImageScope(scopeB)
    harness.replaceMain()
    routeImageWork(10)
    await awaitWireFact(() => mountedSections(harness).length === 1, 'the collapsed Activity for source B')
    assert.equal(mountedSections(harness)[0]!.p['collapsed'], true, 'source B starts with a retired Work disclosure state')
    assert.equal(harness.imageReads.length, 1, 'collapsed source B starts no second read')
    assert.strictEqual(harness.imageReads[0]?.scope, scopeA, 'the only read remains owned by source A')
    assert.equal(harness.tern.blobs.length, 1, 'the source switch sends no hidden or stale blob')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'image').length, 0, 'source A image node is retired')

    const sectionB = mountedSections(harness)[0]!
    const sfB = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: sfB, id: sectionB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the new Source Tool header')
    const toolB = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(toolB.p['collapsed'], true, 'Source B does not inherit Source A Tool expansion')
    assert.equal(harness.imageReads.length, 1, 'opening only Source B Work starts no image read')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: toolB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => harness.imageReads.length === 2, 'the source B Tool image read')
    assert.deepEqual(harness.imageReads.map(read => read.scope), [scopeA, scopeB], 'source B reads only under its own scope')
    await awaitWireFact(() => harness.tern.blobs.length === 2, 'the source B blob')
    await awaitWireFact(() => mountedNodes(harness).filter(node => node.k === 'image').length === 1, 'source B image frame')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a closed Focus root or Work starts no image read until its owning disclosures open', async () => {
  const attachment: ImageAttachmentRefLike = {
    attachmentId: 'focus-hidden-image', mediaType: 'image/png', bytes: 4, width: 2, height: 2, name: 'hidden.png',
  }
  const harness = await mountTspHarness({
    displayState: { preset: 'focus' },
    nativeImages: true,
    readImage: async ref => ({ ref, data: new Uint8Array([1, 2, 3, 4]) }),
  })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect hidden image'))
    const callId = 'focus-image-call'
    harness.route(ev('tool/call', { turn: 1, step: 0, callId: ToolCallId(callId), name: 'read_image', arguments: '{}' }, 2))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('focus-image-result'), role: 'tool', toolCallId: ToolCallId(callId),
        content: [{ type: 'text', text: 'image result' }, { type: 'image', attachment }],
        source: { kind: 'tool', callId },
      },
    }, 3))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the collapsed Focus image root')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    assert.equal(harness.imageReads.length, 0, 'the collapsed root subscribes to no hidden image')
    assert.equal(harness.tern.blobs.length, 0, 'the collapsed root sends no blob')

    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.startsWith(`${root.id}.s1-work-`)),
      'the root-open but Work-collapsed image frame')
    assert.equal(harness.imageReads.length, 0, 'opening the root alone leaves the Work image hidden')
    assert.equal(harness.tern.blobs.length, 0, 'opening the root alone sends no image blob')

    const work = mountedSections(harness).find(node => node.id.startsWith(`${root.id}.s1-work-`))!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: work.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the Work Tool header')
    const tool = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(tool.p['collapsed'], true, 'the Tool body is a separate disclosure')
    assert.equal(harness.imageReads.length, 0, 'opening the Work alone still hides Tool result images')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: tool.id, collapsed: false, raw: {} })
    await awaitWireFact(() => harness.imageReads.length === 1, 'the opened Tool image read')
    await awaitWireFact(() => harness.tern.blobs.length === 1, 'the opened Tool image blob')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'image'),
      'the opened Tool member image frame')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).every(node => node.k !== 'image'), 'root close hides the image node')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === root.id)?.p['collapsed'] === false,
      'the Focus root opens again')
    assert.ok(mountedSections(harness).filter(node => node.id.startsWith(`${root.id}.s1-work-`)).every(node => node.p['collapsed'] === true),
      'the nested Work does not inherit its former open state')
    assert.equal(harness.tern.blobs.length, 1, 'reopening a collapsed root does not send another hidden blob')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('closing a Focus root resets only its nested Tool SVG disclosure', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' }, nativeImages: true })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'draw one figure'))
    const svgArgs = {
      title: 'Focus Box',
      description: 'one Focus-owned SVG',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
    }
    harness.route(ev('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('focus-svg-call'), name: 'dsh_pi_tui_svg', arguments: JSON.stringify(svgArgs),
    }, 2))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('focus-svg-result'), role: 'tool', toolCallId: ToolCallId('focus-svg-call'),
        content: svgContentBlocks(svgFactFromArgs(svgArgs)), source: { kind: 'tool', callId: 'focus-svg-call' },
      },
    }, 3))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the collapsed Focus SVG root')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.startsWith(`${root.id}.s1-work-`)),
      'the Focus nested Work section')
    const work = mountedSections(harness).find(node => node.id.startsWith(`${root.id}.s1-work-`))!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: work.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the SVG Tool node inside its Work')
    const tool = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(tool.p['collapsed'], true, 'the SVG Tool owns an independent disclosure')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: tool.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'image'), 'the opened SVG image node')
    assert.equal(harness.tern.blobs.length, 1, 'only the Tool disclosure requested the SVG blob')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === root.id)?.p['collapsed'] === true,
      'the Focus root closes')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === root.id)?.p['collapsed'] === false,
      'the same Focus root opens again')
    const reopenedWork = mountedSections(harness).find(node => node.id.startsWith(`${root.id}.s1-work-`))!
    assert.equal(reopenedWork.p['collapsed'], true, 'the root close reset its nested Work')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: reopenedWork.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the Work reopens')
    const reopenedTool = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(reopenedTool.p['collapsed'], true, 'the root close reset only this Turn Tool disclosure')
    assert.equal(mountedNodes(harness).some(node => node.k === 'image'), false,
      'the SVG stays hidden until its own disclosure is reopened')
    assert.equal(harness.tern.blobs.length, 1, 'reopening the root and Work sends no second blob')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a materialized Focus Tool toggle waits for the Question Modal and native Picker seats', async () => {
  const harness = await mountTspHarness({
    displayState: { preset: 'focus' },
    nativeImages: true,
    sessionBrowserCapabilities: true,
  })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'draw two figures'))
    for (const [step, id] of ['modal-tool', 'picker-tool'].entries()) {
      const callId = `focus-svg-${id}`
      const args = {
        title: `Figure ${step + 1}`,
        description: `Focus-owned SVG ${step + 1}`,
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="${step + 1}" height="10"/></svg>`,
      }
      harness.route(ev('tool/call', {
        turn: 1, step, callId: ToolCallId(callId), name: 'dsh_pi_tui_svg', arguments: JSON.stringify(args),
      }, 2 + step * 2))
      harness.route(ev('tool/result', {
        turn: 1, step,
        message: {
          id: MessageId(`result-${id}`), role: 'tool', toolCallId: ToolCallId(callId),
          content: svgContentBlocks(svgFactFromArgs(args)), source: { kind: 'tool', callId },
        },
      }, 3 + step * 2))
    }
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 6))
    harness.surface.paintNow()
    const sf = harness.tern.frames.at(-1)!.sf
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the collapsed Focus root')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.startsWith(`${root.id}.s1-work-`)),
      'the nested canonical Work')
    const works = mountedSections(harness).filter(node => node.id.startsWith(`${root.id}.s1-work-`))
    for (const work of works) {
      harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: work.id, collapsed: false, raw: {} })
      await awaitWireFact(() => mountedSections(harness).find(node => node.id === work.id)?.p['collapsed'] === false,
        'the Focus Work expansion frame')
    }
    const materializedTools = mountedNodes(harness).filter(node => node.k === 'tool')
    assert.equal(materializedTools.length, 2,
      `both materialized SVG Tool nodes: ${JSON.stringify({ nodes: mountedNodes(harness), sections: mountedSections(harness), tools: materializedTools })}`)
    const [modalTool, pickerTool] = materializedTools
    assert.ok(modalTool !== undefined && pickerTool !== undefined)
    assert.equal(modalTool.p['collapsed'], true)
    assert.equal(pickerTool.p['collapsed'], true)

    const pending = harness.renderer().interaction.askQuestions([{ id: 'focus-seat-q', question: 'Proceed?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Proceed?'), 'the actual Question Modal seat')
    await settle() // bounded window: the Modal's initial frame and focus update have landed
    const modalFrames = harness.tern.frames.length
    const modalBlobs = harness.tern.blobs.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: modalTool.id, collapsed: false, raw: {} })
    await settle() // bounded window: an admitted toggle must paint a frame; the seat must suppress it
    assert.equal(harness.tern.frames.length, modalFrames, 'the covered Tool toggle paints no Main frame')
    assert.equal(harness.tern.blobs.length, modalBlobs, 'the covered Tool toggle requests no SVG Blob')
    assert.equal(mountedNodes(harness).find(node => node.id === modalTool.id)?.p['collapsed'], true,
      'the covered Tool keeps its collapsed state')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: modalTool.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'image'),
      'the same Tool node expands after the modal releases its seat')
    await awaitWireFact(() => harness.tern.blobs.length === modalBlobs + 1, 'the admitted SVG Blob')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: modalTool.id, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).find(node => node.id === modalTool.id)?.p['collapsed'] === true,
      'the first Tool is collapsed before the picker case')
    const modelPresentation = harness.renderer().modelPresentation
    assert.ok(modelPresentation !== undefined, 'the pane negotiated the native Model Picker')
    const picker = modelPresentation.open({
      entry: 'models',
      apply() { throw new Error('model selection is not exercised') },
      retry() { throw new Error('model retry is not exercised') },
      isCurrent: () => true,
      runOwned() { throw new Error('model tasks are not exercised') },
    } satisfies ModelPickerRequest)
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'picker'), 'the native Model Picker frame')
    await settle() // bounded window: the Picker's initial frame and focus update have landed
    const pickerFrames = harness.tern.frames.length
    const pickerBlobs = harness.tern.blobs.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: pickerTool.id, collapsed: false, raw: {} })
    await settle() // bounded window: an admitted toggle must paint a frame; the seat must suppress it
    assert.equal(harness.tern.frames.length, pickerFrames, 'the covered Tool toggle paints no Main frame')
    assert.equal(harness.tern.blobs.length, pickerBlobs, 'the covered Tool toggle requests no SVG Blob')
    assert.equal(mountedNodes(harness).find(node => node.id === pickerTool.id)?.p['collapsed'], true,
      'the covered Tool keeps its collapsed state')
    picker.close()
    await awaitWireFact(() => mountedNodes(harness).every(node => node.k !== 'picker'), 'the native Picker retirement')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: pickerTool.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).find(node => node.id === pickerTool.id)?.p['collapsed'] === false,
      'the same Tool node expands after the Picker retires')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'image' && node.id.startsWith(`${pickerTool.id}.`)),
      'the expanded Tool materializes its SVG image after the Picker retires')
    await awaitWireFact(() => harness.tern.blobs.length === pickerBlobs + 1,
      'the expanded Tool requests its own Blob after the Picker retires')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a Compact Tool toggle is isolated by the Question Modal and expands when its seat releases', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' }, nativeImages: true })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'draw a figure'))
    const svgArgs = { title: 'Box', description: 'a box', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>' }
    harness.route(ev('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('svg-1'), name: 'dsh_pi_tui_svg',
      arguments: JSON.stringify(svgArgs),
    }, 2))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      // The REAL credential producer, so the fold admits a ready SVG state.
      message: { id: MessageId('svg-result'), role: 'tool', toolCallId: ToolCallId('svg-1'), content: svgContentBlocks(svgFactFromArgs(svgArgs)), source: { kind: 'tool', callId: ToolCallId('svg-1') } },
    }, 3))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).length === 1, 'the SVG Work Activity')
    const sectionId = firstActivityId(harness)
    const lastFrame = harness.tern.frames.at(-1)
    assert.ok(lastFrame !== undefined)
    const sf = lastFrame.sf
    assert.equal(mountedNodes(harness).filter(node => node.k === 'image').length, 0, 'the collapsed Activity draws no image')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: sectionId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the expanded Work Tool card')
    const toolNode = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(toolNode.p['collapsed'], true, 'the Tool SVG card keeps its OWN collapsed disclosure')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'image').length, 0, 'opening the Work demanded no SVG blob')

    const pending = harness.renderer().interaction.askQuestions([{ id: 'compact-seat-q', question: 'Proceed?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Proceed?'), 'the actual Question Modal seat')
    await settle() // bounded window: the Modal's initial frame and focus update have landed
    const modalFrames = harness.tern.frames.length
    const modalBlobs = harness.tern.blobs.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: toolNode.id, collapsed: false, raw: {} })
    await settle() // bounded window: an admitted toggle must paint a frame; the seat must suppress it
    assert.equal(harness.tern.frames.length, modalFrames, 'the covered Compact Tool toggle paints no Main frame')
    assert.equal(harness.tern.blobs.length, modalBlobs, 'the covered Compact Tool toggle requests no SVG Blob')
    assert.equal(mountedNodes(harness).find(node => node.id === toolNode.id)?.p['collapsed'], true,
      'the covered Compact Tool keeps its collapsed state')
    assert.equal(mountedSections(harness).find(section => section.id === sectionId)?.p['collapsed'], false,
      'the Tool toggle leaves its owning Activity expanded')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: toolNode.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'image' && node.id.startsWith(`${toolNode.id}.`)),
      'the same Compact Tool node expands after the Modal releases its seat')
    await awaitWireFact(() => harness.tern.blobs.length === modalBlobs + 1,
      'the admitted Compact Tool requests its SVG Blob')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

const streamChunk = (turn: number, text: string) => ({
  kind: 'chunk' as const,
  sessionId: SESSION_ID,
  attemptId: `attempt-stream-${turn}`,
  turn,
  step: 0,
  time: T0 + 100,
  chunk: { type: 'text-delta' as const, index: 0, text },
})

test('streaming setTranscript keeps Compact Work, Cluster and Tool disclosures open across frames', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect the repository', 'stream-user-1'))
    harness.route(ev('assistant/message', {
      turn: 1,
      step: 0,
      message: {
        id: MessageId('stream-think-a'),
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'checking the file' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
        stream: [
          { type: 'chunk', time: T0 + 2000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
          { type: 'chunk', time: T0 + 2010, chunk: { type: 'reasoning-delta', index: 0, text: 'checking the file' } },
          { type: 'chunk', time: T0 + 2020, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'checking the file' } } },
        ],
      },
    }, 2))
    harness.route(ev('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('stream-read'), name: 'read',
      arguments: JSON.stringify({ file_path: 'src/a.ts' }),
    }, 3))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('stream-read-result'), role: 'tool', toolCallId: ToolCallId('stream-read'),
        content: [{ type: 'text', text: 'stream file body' }],
        source: { kind: 'tool', callId: ToolCallId('stream-read') },
      },
    }, 4))
    harness.route(contextEvent(5, 'stream-ctx-a', 'first injected payload', 'repo'))
    harness.route(contextEvent(6, 'stream-ctx-b', 'second injected payload', 'build'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('stream-final-1'), role: 'assistant', content: [{ type: 'text', text: 'final answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
      },
    }, 7))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 8))
    harness.surface.paintNow()

    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('work-')), 'the Compact Work section')
    const workSection = mountedSections(harness).find(node => node.id.includes('work-'))!
    assert.equal(workSection.p['collapsed'], true)
    let sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: workSection.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === workSection.id && node.p['collapsed'] === false), 'the expanded Work')

    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('ctx-')), 'the nested Context cluster')
    const clusterSection = mountedSections(harness).find(node => node.id.includes('ctx-'))!
    assert.equal(clusterSection.p['collapsed'], true)
    sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: clusterSection.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === clusterSection.id && node.p['collapsed'] === false), 'the expanded Context cluster')

    const toolNode = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read')
    assert.ok(toolNode !== undefined, 'the expanded Work materializes its Tool card')
    assert.equal(toolNode.p['collapsed'], true)
    sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: toolNode.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === toolNode.id && node.p['collapsed'] === false), 'the expanded Tool')

    harness.route(ev('turn/start', { turn: 2 }, 20))
    harness.route(userMessage(21, 'stream a reply', 'stream-user-2'))
    for (const piece of ['first token', 'second token', 'third token']) {
      harness.surface.applyAssistantInput(streamChunk(2, piece))
      harness.surface.paintNow()
      await awaitWireFact(
        () => mountedNodes(harness).some(node => typeof node.p['text'] === 'string' && node.p['text'].includes(piece)),
        `the streamed text "${piece}"`,
      )
      assert.equal(mountedSections(harness).find(node => node.id === workSection.id)?.p['collapsed'], false,
        `Work stays expanded after the "${piece}" frame`)
      assert.equal(mountedSections(harness).find(node => node.id === clusterSection.id)?.p['collapsed'], false,
        `Cluster stays expanded after the "${piece}" frame`)
      assert.equal(mountedNodes(harness).find(node => node.id === toolNode.id)?.p['collapsed'], false,
        `Tool stays expanded after the "${piece}" frame`)
    }
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('streaming setTranscript keeps Focus root, nested Work and Tool disclosures open across frames', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect the repository', 'focus-user-1'))
    harness.route(ev('assistant/message', {
      turn: 1,
      step: 0,
      message: {
        id: MessageId('focus-think-a'),
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'checking the file' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
        stream: [
          { type: 'chunk', time: T0 + 2000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
          { type: 'chunk', time: T0 + 2010, chunk: { type: 'reasoning-delta', index: 0, text: 'checking the file' } },
          { type: 'chunk', time: T0 + 2020, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'checking the file' } } },
        ],
      },
    }, 2))
    harness.route(ev('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('focus-read'), name: 'read',
      arguments: JSON.stringify({ file_path: 'src/a.ts' }),
    }, 3))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('focus-read-result'), role: 'tool', toolCallId: ToolCallId('focus-read'),
        content: [{ type: 'text', text: 'focus file body' }],
        source: { kind: 'tool', callId: ToolCallId('focus-read') },
      },
    }, 4))
    harness.route(ev('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: MessageId('focus-final-1'), role: 'assistant', content: [{ type: 'text', text: 'final answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
      },
    }, 5))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 6))
    harness.surface.paintNow()

    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')), 'the Focus root')
    const focusRoot = mountedSections(harness).find(node => node.id.includes('focus-'))!
    assert.equal(focusRoot.p['collapsed'], true)
    let sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: focusRoot.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === focusRoot.id && node.p['collapsed'] === false), 'the expanded Focus root')

    await awaitWireFact(() => mountedSections(harness).some(node => node.id.startsWith(`${focusRoot.id}.`) && node.id.includes('work-')), 'the nested Work')
    const workSection = mountedSections(harness).find(node => node.id.startsWith(`${focusRoot.id}.`) && node.id.includes('work-'))!
    assert.equal(workSection.p['collapsed'], true)
    sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: workSection.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === workSection.id && node.p['collapsed'] === false), 'the expanded nested Work')

    const toolNode = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read')
    assert.ok(toolNode !== undefined, 'the expanded Focus Work materializes its Tool')
    assert.equal(toolNode.p['collapsed'], true)
    sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: toolNode.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === toolNode.id && node.p['collapsed'] === false), 'the expanded Focus Tool')

    harness.route(ev('turn/start', { turn: 2 }, 20))
    harness.route(userMessage(21, 'stream a reply', 'focus-user-2'))
    for (const piece of ['first token', 'second token', 'third token']) {
      harness.surface.applyAssistantInput(streamChunk(2, piece))
      harness.surface.paintNow()
      await awaitWireFact(
        () => mountedNodes(harness).some(node => typeof node.p['text'] === 'string' && node.p['text'].includes(piece)),
        `the streamed text "${piece}"`,
      )
      assert.equal(mountedSections(harness).find(node => node.id === focusRoot.id)?.p['collapsed'], false,
        `Focus root stays expanded after the "${piece}" frame`)
      assert.equal(mountedSections(harness).find(node => node.id === workSection.id)?.p['collapsed'], false,
        `nested Work stays expanded after the "${piece}" frame`)
      assert.equal(mountedNodes(harness).find(node => node.id === toolNode.id)?.p['collapsed'], false,
        `Tool stays expanded after the "${piece}" frame`)
    }
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── Mouse PR4: the first-party Tasks status segment's pointer entry ─────────
//
// The renderer paints the click action ONLY while its live admission predicate
// allows the click, and it admits an `action` event ONLY for the exact node id
// of the frame it committed. These cases drive the REAL scripted pane input, so
// the event shape (`sf`/`id`/`act`) is the client's own.

/** The protocol action the first-party Tasks segment sends. */
const TASKS_ACTION = 'dsh.footer.tasks.open'

/** The committed Tasks status segment carrying the click action, if any. */
function tasksActionNode(harness: Harness): ModeWireNode | undefined {
  return mountedNodes(harness).find(node => node.k === 'seg'
    && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === TASKS_ACTION)
}

/** Commit the real activity facts a running Task roster produces. */
function commitRunningTasks(harness: Harness): void {
  harness.surface.commitStatus({
    activity: { taskCount: 2, taskTotalCount: 3, childAgentCount: 0, childAgentTotalCount: 0 },
  } as never, {}, undefined)
}

test('Mouse PR4: a pane without the Task Center capability paints an inert badge and refuses a fabricated action', async () => {
  const opens: number[] = []
  const harness = await mountTspHarness({
    openTasksBrowserUi: () => { opens.push(1) },
    tasksBrowserUiAvailable: () => true,
  })
  try {
    harness.surface.bindRendererInput()
    commitRunningTasks(harness)
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'seg'
      && String(node.p['text'] ?? '').includes('2/3j')), 'the badge itself paints')
    assert.equal(tasksActionNode(harness), undefined,
      'a pane that cannot present the Hub never claims a click target')
    const badge = mountedNodes(harness).find(node => node.k === 'seg'
      && String(node.p['text'] ?? '').includes('2/3j'))!
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'action', sf, id: badge.id, act: TASKS_ACTION })
    harness.tern.input.type('x')
    await awaitWireFact(() => harness.surface.composer.getDraft() === 'x', 'input after the rejected action')
    assert.deepEqual(opens, [], 'the event is dropped, never routed around the capability')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('Mouse PR4: a foreign, stale or mismatched Tasks action is dropped without a call', async () => {
  const opens: number[] = []
  const harness = await mountTspHarness({
    sessionBrowserCapabilities: true,
    openTasksBrowserUi: () => { opens.push(1) },
    tasksBrowserUiAvailable: () => true,
  })
  try {
    harness.surface.bindRendererInput()
    commitRunningTasks(harness)
    await awaitWireFact(() => tasksActionNode(harness) !== undefined, 'the badge paints its click action')
    const badge = tasksActionNode(harness)!
    const sf = harness.tern.frames.at(-1)!.sf

    // A forged sibling id: no node of the committed frame has it.
    harnessFreeInput(harness.tern, { ev: 'action', sf, id: `${badge.id}.forged`, act: TASKS_ACTION })
    // The committed id with a different action name.
    harnessFreeInput(harness.tern, { ev: 'action', sf, id: badge.id, act: 'other.action' })
    // The right id and act on ANOTHER surface.
    harnessFreeInput(harness.tern, { ev: 'action', sf: `${sf}-other`, id: badge.id, act: TASKS_ACTION })
    harness.tern.input.type('x')
    await awaitWireFact(() => harness.surface.composer.getDraft() === 'x', 'input after forged actions')
    assert.deepEqual(opens, [], 'only the committed node id on its own surface is admitted')

    harnessFreeInput(harness.tern, { ev: 'action', sf, id: badge.id, act: TASKS_ACTION })
    await awaitWireFact(() => opens.length >= 1, 'valid badge opens')
    assert.deepEqual(opens, [1])

    // The frame that retires the badge retires its node id too.
    harness.surface.commitStatus({
      activity: { taskCount: 0, taskTotalCount: 0, childAgentCount: 0, childAgentTotalCount: 0 },
    } as never, {}, undefined)
    await awaitWireFact(() => tasksActionNode(harness) === undefined, 'the badge leaves the frame')
    harnessFreeInput(harness.tern, { ev: 'action', sf, id: badge.id, act: TASKS_ACTION })
    harness.tern.input.type('y')
    await awaitWireFact(() => harness.surface.composer.getDraft() === 'xy', 'input after retired action')
    assert.deepEqual(opens, [1], 'a retired node id can never claim the intent')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('Mouse PR4: an unbound renderer input admits no Tasks action', async () => {
  const opens: number[] = []
  const harness = await mountTspHarness({
    sessionBrowserCapabilities: true,
    openTasksBrowserUi: () => { opens.push(1) },
    tasksBrowserUiAvailable: () => true,
  })
  try {
    commitRunningTasks(harness)
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'seg'
      && String(node.p['text'] ?? '').includes('2/3j')), 'the badge itself paints')
    assert.equal(tasksActionNode(harness), undefined,
      'no action is claimed before the application input binding exists')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('C3: beginSessionHydration clears the retired title/todo/compaction facts before the Loading frame', async () => {
  const harness = await mountTspHarness()
  try {
    // The CURRENT live node set (flat): a top-level node's `c` snapshot still
    // carries children the wire deleted later, so a tree walk would resurrect
    // retired lines. The flat folded set is the committed visible truth.
    const liveText = (): string => wireNodes(harness.tern.pane)
      .map(node => typeof node.p.text === 'string' ? node.p.text : '')
      .join('\n')

    // Owner A commits every legacy dock fact.
    harness.surface.display.commitStatusFacts({
      sessionTitle: 'OWNER_A_TITLE',
      todos: [{ content: 'a todo', status: 'pending' }],
      compactionPhase: 'summarizing',
    })
    await awaitWireFact(() => liveText().includes('OWNER_A_TITLE'), 'owner A title on the committed frame')
    const before = liveText()
    assert.ok(before.includes('OWNER_A_TITLE'), 'owner A title is on the wire')
    assert.ok(before.includes('todos 0/1'), 'owner A todo summary is on the wire')
    assert.ok(before.includes('compacting (summarizing)'), 'owner A compaction label is on the wire')

    // The generation bump opens the hydration window: the CURRENT frame is the
    // explicit Loading state and carries no retired fact.
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => liveText().includes('Loading session'), 'the Loading frame after the generation bump')
    const loading = liveText()
    assert.ok(!loading.includes('OWNER_A_TITLE'), 'the retired title is absent from the Loading frame')
    assert.ok(!loading.includes('todos 0/1'), 'the retired todo summary is absent from the Loading frame')
    assert.ok(!loading.includes('compacting (summarizing)'), 'the retired compaction label is absent from the Loading frame')

    // Owner B's own commit repopulates every fact, and the hydrate-tail reset
    // is a same-subject clear: it must NOT drop B's values.
    harness.surface.display.commitStatusFacts({
      sessionTitle: 'OWNER_B_TITLE',
      todos: [{ content: 'b done', status: 'completed' }],
      compactionPhase: 'applying',
    })
    await awaitWireFact(() => liveText().includes('OWNER_B_TITLE'), 'owner B title on the committed frame')
    const afterB = liveText()
    assert.ok(afterB.includes('OWNER_B_TITLE'), 'owner B title is visible')
    assert.ok(afterB.includes('todos 1/1'), 'owner B todo summary is visible')
    assert.ok(afterB.includes('compacting (applying)'), 'owner B compaction label is visible')
    harness.surface.display.resetSessionFacts()
    await awaitWireFact(() => liveText().includes('OWNER_B_TITLE'), 'the hydrate-tail reset frame')
    const kept = liveText()
    assert.ok(kept.includes('OWNER_B_TITLE') && kept.includes('todos 1/1') && kept.includes('compacting (applying)'),
      'the hydrate-tail reset keeps the NEW subject facts')

    // A repeated Begin never resurrects either owner's facts. The Loading row
    // from the FIRST window is still mounted here, so the authoritative wait is
    // the retirement of B's facts, not the (already-present) Loading row.
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => !liveText().includes('OWNER_B_TITLE'), 'the repeated Loading frame retires the B facts')
    const second = liveText()
    assert.ok(second.includes('Loading session'), 'the repeated window is Loading again')
    assert.ok(!second.includes('OWNER_A_TITLE') && !second.includes('OWNER_B_TITLE'),
      'no retired title survives a repeated hydration window')
    assert.ok(!second.includes('todos 1/1') && !second.includes('compacting (applying)'),
      'no retired todo/compaction fact survives a repeated hydration window')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})
