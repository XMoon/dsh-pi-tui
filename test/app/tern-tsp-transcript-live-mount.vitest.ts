/** Mounted transcript reading and disclosure through real SurfaceRuntime and SDK. */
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
import type { ComposerSubmitRequest } from '../../src/tui-app.ts'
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
import { isQuitKey, mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { foldWireNodes, wireNodes } from '../support/tsp-picker-wire.ts'
import { readTspBlobMessages, type ObservedTspBlob } from '../support/tsp-blob-wire.ts'
import type { ImageAttachmentRefLike } from '../../src/domain/media/types.ts'
import { svgContentBlocks, svgFactFromArgs } from '../../src/domain/visual/svg.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createInputHistory } from '../../src/app/surface/input-history.ts'
import type { SurfaceDisplaySeam } from '../../src/app/surface/display-seam.ts'
import type { HistoryScopeSettlement } from '../../src/client/history/recall-scope.ts'
import { historyFilePath, loadHistoryRecords } from '../../src/client/history/store.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import { createInputMemoryRecall, type InputMemoryRecall } from '../../src/client/history/memory-recall.ts'

import {
  SESSION_ID,
  T0,
  ev,
  userMessage,
  toolCall,
  toolResult,
  assistantMessage,
  liveChunk,
  type Harness,
  mountTspHarness,
  harnessFreeInput,
  settle,
  attachWorkflowTaskSource,
  awaitWireFact,
  type ModeWireNode,
  mountedNodes,
  mountedSections,
  firstActivityId,
  routeTwoWorkTurn,
  nodeText,
  contextEvent,
} from '../support/tern-tsp-live-mount-fixture.ts'

test('cold hydration renders the first frame; tool settle and live delta update in place', async () => {
  const harness = await mountTspHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'hydrate the renderer'))
    harness.route(toolCall(2, 'call-read-1'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool') && mountedNodes(harness).some(node => nodeText(node).includes('hydrate the renderer')), 'initial live tool and user')
    const firstFrame = harness.tern.frames.at(-1)
    assert.ok(firstFrame !== undefined, 'the cold frame reached the wire')
    assert.ok(harness.tern.output.text().includes('hydrate the renderer'), 'the user row rendered')

    // The durable settle updates the SAME tool node (no del/move).
    harness.route(toolResult(3, 'call-read-1', 'the file body'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool' && node.p['status'] === 'done'), 'durable tool settled')
    const settleFrame = harness.tern.frames.at(-1)!
    assert.equal(settleFrame.ops.filter(op => op[0] === 'del').length, 0, 'the settle deletes nothing')
    assert.equal(settleFrame.ops.filter(op => op[0] === 'move').length, 0, 'the settle moves nothing')

    // A live token delta appends to the retained streaming card.
    harness.surface.applyAssistantInput(liveChunk('streaming '))
    harness.surface.paintNow()
    await awaitWireFact(() => harness.tern.output.text().includes('streaming '), 'first streaming chunk')
    const streamingMark = harness.tern.frames.length
    harness.surface.applyAssistantInput(liveChunk('tail'))
    harness.surface.paintNow()
    await awaitWireFact(() => harness.tern.frames.slice(streamingMark).some(frame => frame.ops.some(op => op[0] === 'text')), 'incremental text operation')
    assert.ok(harness.tern.output.text().includes('tail'), 'the actual tail reaches the wire')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── A-05: the REAL owner gap — Loading survives the old fold's repaint ──────

test('hydration fences old transcript and Preparing rows even during an answer refresh', async () => {
  const harness = await mountTspHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'owner-a-content'))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'owner-a-attempt', turn: 1, step: 0,
      time: T0 + 2, chunk: { type: 'tool-call-delta', index: 0, id: 'retired-preparing', name: 'bash', argumentsDelta: '{"command":"ls"}' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('owner-a-content')), 'source A committed')
    assert.ok(harness.tern.output.text().includes('owner-a-content'), 'A commits first')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.includes('retired-preparing')), 'A has a live Preparing row')

    // The PRODUCTION generation bump: `resetForGeneration()` raises the
    // hydration window BEFORE the new fold exists (the old folder is still
    // mounted and its controller re-bound — exactly what the surface does).
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('Loading session')), 'loading fence committed')
    assert.ok(harness.tern.output.text().includes('Loading session…'), 'the bump shows the explicit Loading state')

    // The REAL production gap: between the bump and the new fold's first
    // commit, a repaint still reads the OLD fold. It must be FENCED — the
    // old rows may never reappear (nor be relabelled as the new subject).
    const framesBeforeFencedRepaint = harness.tern.frames.length
    harness.surface.paintNow()
    harness.renderer().interaction.setSettledQuestionAnswersLookup(() => [])
    // Bounded negative observation: a fenced repaint has no completion frame.
    await settle()
    assert.ok(mountedNodes(harness).some(node => nodeText(node).includes('Loading session')), 'Loading survives the retired fold repaint')
    assert.equal(harness.tern.frames.length, framesBeforeFencedRepaint,
      'the fenced old-fold repaint is DROPPED (no frame at all)')
    assert.ok(!mountedNodes(harness).some(node => node.id.includes('retired-preparing')), 'the retired Preparing row stays absent')
    assert.ok(!harness.tern.output.text().slice(harness.tern.output.text().indexOf('Loading session…')).includes('owner-a-content'),
      'A rows never reappear after the fence')

    // The new owner's own fold commits under a NEW source token.
    harness.replaceMain()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'owner-b-content'))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'owner-b-attempt', turn: 1, step: 0,
      time: T0 + 2, chunk: { type: 'tool-call-delta', index: 0, id: 'current-preparing', name: 'read', argumentsDelta: '{"file_path":"src/b.ts"}' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('owner-b-content')), 'source B committed')
    assert.ok(harness.tern.output.text().includes('owner-b-content'), 'B renders after its own commit')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.includes('current-preparing')), 'B owns its new Preparing row')
    assert.ok(!mountedNodes(harness).some(node => node.id.includes('retired-preparing')))
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── A-06: a replacement scope gets a FRESH SDK namespace ─────────────────────

test('a same-id fold replacement re-scopes into a fresh node namespace', async () => {
  const harness = await mountTspHarness()
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'identical-rows'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('identical-rows')), 'first scope committed')
    const prefixOf = (wire: string): Set<string> =>
      new Set([...wire.matchAll(/main\.(s\d+)-/g)].map(m => m[1]!))
    const firstScopes = prefixOf(harness.tern.output.text())
    assert.equal(firstScopes.size, 1, 'the first scope used exactly one namespace')

    // Same-id cold rehydrate carrying the SAME rows: a different fold object
    // (a NEW source token), so the presentation keys must re-scope. The SDK
    // may not silently reuse the old ids and keep terminal-local state.
    harness.replaceMain()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'identical-rows'))
    harness.surface.paintNow()
    await awaitWireFact(() => prefixOf(harness.tern.output.text()).size > firstScopes.size, 'replacement scope committed')
    const allScopes = prefixOf(harness.tern.output.text())
    assert.ok(allScopes.size >= 2,
      `the replacement opened a NEW namespace (saw ${[...allScopes].join(', ')})`)
    const [firstScope] = [...firstScopes]
    assert.ok([...allScopes].some(scope => scope !== firstScope),
      'the replacement namespace differs from the original scope')

    // An ORDINARY delta keeps the current scope (no gratuitous rebuild).
    const framesBefore = harness.tern.frames.length
    harness.route(userMessage(2, 'another-row'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('another-row')), 'ordinary delta committed')
    const deltaFrame = harness.tern.frames.at(-1)!
    assert.ok(harness.tern.frames.length > framesBefore, 'the delta committed')
    assert.ok(deltaFrame.ops.some(op => op[0] === 'add'),
      'the ordinary delta added a row inside the retained scope')
    assert.deepEqual(prefixOf(JSON.stringify(deltaFrame.ops)), new Set([[...allScopes].at(-1)!]),
      'the delta stays in the CURRENT scope (no new namespace)')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── A-07: dispose closes the surface and session once, restores raw mode ────

test('a routed PTC child start/settle reaches the mounted renderer wire', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' } })
  const codeArgs = { code: 'print(1)', description: 'Inspect project and run tests' }
  const readArgs = { file_path: 'src/a.ts' }
  /** Every node the SDK has ever ADDED to the real surface. */
  const collectWireNodes = (): WireNode[] => {
    const nodes: WireNode[] = []
    const visit = (node: WireNode): void => {
      nodes.push(node)
      for (const child of node.c ?? []) visit(child)
    }
    for (const frame of harness.tern.frames) {
      for (const op of frame.ops) {
        if (op[0] === 'add') visit(op[4])
      }
    }
    return nodes
  }
  try {
    harness.surface.bindRendererInput()
    // A genuine durable PTC sequence through the PRODUCTION route: the
    // SessionEvent goes through `routeSessionEvent` → the real folder/window →
    // `SurfaceRuntime.repaintTarget` → the mounted `mountTspRenderer` → the
    // shipped SDK surface. The child START arrives while the parent is running;
    // the parent then settles BEFORE the child's own settle.
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'Inspect and run the PTC program.'))
    harness.route(ev('tool/call', {
      turn: 1,
      step: 0,
      callId: ToolCallId('code-1'),
      name: 'run_code',
      arguments: JSON.stringify(codeArgs),
    }, 2))
    harness.route(ev('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('code-1'),
      parentCallId: ToolCallId('code-1'),
      subCallId: ToolCallId('code-1:code:1'),
      name: 'read',
      arguments: readArgs,
    }, 3))
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the collapsed parent Tool header')
    const parent = mountedNodes(harness).find(node => node.k === 'tool')!
    assert.equal(parent.p['collapsible'], true)
    assert.equal(parent.p['collapsed'], true, 'the PTC subtree starts hidden with its parent body')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: parent.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).find(node => node.id === parent.id)?.p['collapsed'] === false,
      'the current parent owner receives its exact native disclosure target')
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.endsWith('.sub-code-1:code:1')),
      'the child header after the parent body opens')
    harness.route(toolResult(4, 'code-1', 'program output'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).find(node => node.id === parent.id)?.p['status'] === 'done',
      'the parent Tool result after its body is open')

    const initial = collectWireNodes()
    const child = initial.find(node => node.id.endsWith('.sub-code-1:code:1'))
    assert.ok(child !== undefined, 'the routed PTC start reached the mounted renderer wire')
    const childId = child.id
    const rootId = childId.slice(0, -'.sub-code-1:code:1'.length)
    assert.equal(child.k, 'tool')
    assert.equal(child.p?.['frame'], 'inline', 'the routed child is a native inline tool')
    assert.equal(child.p?.['status'], 'running')
    assert.equal(initial.find(node => node.id === `${rootId}.child-head`)?.p?.['text'], 'Child calls · 1')
    assert.equal(mountedNodes(harness).find(node => node.id === rootId)?.p?.['status'], 'done',
      'the parent settled before the child settle')
    assert.equal(initial.filter(node => node.id === childId).length, 1,
      'the routed child node was added exactly once')

    // The child SETTLE is routed the same way, after the parent already settled.
    harness.route(ev('tool/ptc-dispatch', {
      rootCallId: ToolCallId('code-1'),
      parentCallId: ToolCallId('code-1'),
      subCallId: ToolCallId('code-1:code:1'),
      name: 'read',
      arguments: readArgs,
      isError: false,
      content: [{ type: 'text', text: 'file.txt' }],
    }, 5))
    harness.surface.paintNow()
    // PR2: the Main children are maintained by targeted raw ops, so a retained
    // parent card's own one-root diff may also RE-ADD its changed child subtree
    // instead of only `set`-ing the child. Both are the same correctness claim:
    // the child node the client ends up with is the SAME id, now settled.
    await awaitWireFact(
      () => harness.tern.frames.some(frame => frame.ops.some(op =>
        op[0] === 'set' && op[1] === childId && (op[2] as { status?: string }).status === 'done')),
      'the routed child settle to reach the mounted renderer wire',
    )

    const settleFrame = harness.tern.frames.at(-1)!
    const childDone = (node: WireNode): boolean => node.id === childId && node.p?.['status'] === 'done'
    assert.ok(settleFrame.ops.some(op => op[0] === 'set' && op[1] === childId
      && (op[2] as { status?: string }).status === 'done')
    || settleFrame.ops.some(op => op[0] === 'add' && childDone(op[4] as unknown as WireNode)),
    'the routed settle updates the SAME child node on the real wire')
    // The retained parent root is re-diffed, never re-keyed: no op may delete or
    // move the ROOT card itself.
    assert.equal(settleFrame.ops.some(op => op[0] === 'del' && op[1] === rootId), false, 'the routed settle deletes no root')
    assert.equal(settleFrame.ops.some(op => op[0] === 'move' && op[1] === rootId), false, 'the routed settle moves no root')
    assert.equal(collectWireNodes().some(node => node.id === `${childId}.result`), false,
      'a settled child body remains hidden until its own Tool disclosure opens')
    const settledChild = collectWireNodes().find(node => node.id === childId)!
    assert.equal(settledChild.p?.['collapsed'], true)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: childId, collapsed: false, raw: {} })
    await awaitWireFact(() => collectWireNodes().some(node => node.id === `${childId}.result`),
      'the child result after its independent disclosure opens')
    const bodyFrame = harness.tern.frames[harness.tern.frames.length - 1]!
    const addedResult = bodyFrame.ops
      .flatMap(op => op[0] === 'add' ? [op[4]] : [])
      .flatMap(node => {
        const out: WireNode[] = []
        const visit = (current: WireNode): void => {
          out.push(current)
          for (const next of current.c ?? []) visit(next)
        }
        visit(node)
        return out
      })
      .find(node => node.id === `${childId}.result`)
    assert.equal(addedResult?.p?.['text'], 'file.txt', 'the complete child result reaches the real wire on open')
    assert.equal(addedResult?.p?.['wrap'], true)
    assert.equal(bodyFrame.ops.some(op => op[0] === 'set' && op[1] === rootId), false,
      'the child toggle never rewrites the root card')
    assert.equal(collectWireNodes().filter(node => node.id === childId).length, 1,
      'the child node was never remounted across settlement and disclosure')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})
test('current User and Assistant native Copy actions use the same injected clipboard sink once each', async () => {
  const copied: string[] = []
  const harness = await mountTspHarness({
    displayState: { preset: 'full' },
    copyVisual: async text => { copied.push(text); return true },
  })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'question  with raw spacing\n'))
    harness.route(assistantMessage(2, 'answer-1', 'answer  bytes\n'))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'message'), 'the native User message')

    const user = mountedNodes(harness).find(node => node.k === 'message' && node.p['role'] === 'dsh.transcript.user')
    const userAction = (user?.p['actions'] as Array<{ readonly act?: string }> | undefined)?.find(action => action.act === 'dsh-transcript-copy')
    assert.ok(user && userAction, 'the actual wire message carries the custom action')
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'action', sf, id: user.id, act: userAction.act, raw: {} })
    await awaitWireFact(() => copied.length === 1, 'the User Copy sink call')
    assert.equal(copied[0], 'question  with raw spacing\n')

    const button = mountedNodes(harness).find(node => node.k === 'button' && node.p['role'] === 'dsh.transcript.copy')
    assert.ok(button, 'the Assistant footer has a real native button node')
    assert.deepEqual(button.p['actions'], { click: 'dsh-transcript-copy' })
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: button.id, act: 'dsh-transcript-copy', raw: {},
    })
    await awaitWireFact(() => copied.length === 2, 'the Assistant Copy sink call')
    assert.equal(copied[1], 'answer  bytes\n')
    assert.equal(copied.length, 2, 'one real SDK action invokes exactly one injected clipboard callback')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a modal-covered or retired transcript Copy node performs no clipboard write', async () => {
  const copied: string[] = []
  const harness = await mountTspHarness({
    displayState: { preset: 'full' },
    copyVisual: async text => { copied.push(text); return true },
  })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'subject A prompt'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p['role'] === 'dsh.transcript.user'), 'subject A Copy node')
    const oldUser = mountedNodes(harness).find(node => node.p['role'] === 'dsh.transcript.user')!
    const pending = harness.renderer().interaction.askQuestions([{ id: 'copy-modal', question: 'Continue?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Continue?'), 'the real Question seat')
    // Bounded negative observation: a covered Copy has no completion signal,
    // so drain the event loop for a bounded window before observing the sink.
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: oldUser.id, act: 'dsh-transcript-copy', raw: {},
    })
    await settle() // bounded negative observation window: no observable completion event exists
    assert.equal(copied.length, 0, 'a Question modal blocks the underlying action')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('Loading session')), 'loading before stale Copy')
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: oldUser.id, act: 'dsh-transcript-copy', raw: {},
    })
    await settle() // bounded negative observation window: a retired frame id has no completion event
    assert.equal(copied.length, 0, 'hydration rejects the retired frame node')

    harness.replaceMain()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'subject B prompt'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('subject B prompt')), 'subject B frame')
    const newUser = mountedNodes(harness).find(node => node.p['role'] === 'dsh.transcript.user')!
    assert.notEqual(newUser.id, oldUser.id, 'a new source receives a distinct node namespace')
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: oldUser.id, act: 'dsh-transcript-copy', raw: {},
    })
    await settle() // bounded negative observation window: an old source id has no completion event
    assert.equal(copied.length, 0, 'an old source node id cannot copy subject B')
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: newUser.id, act: 'dsh-transcript-copy', raw: {},
    })
    await awaitWireFact(() => copied.length === 1, 'subject B current Copy action')
    assert.equal(copied[0], 'subject B prompt')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('inner Thinking, Context and Tool toggles use the exact current node owner and respect covered or retired seats', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, nativeImages: true })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect all transcript details'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 0,
      message: {
        id: MessageId('inner-thinking'), role: 'assistant',
        content: [{ type: 'reasoning', text: 'first reasoning line\nlatest reasoning line' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
        stream: [
          { type: 'chunk', time: T0 + 2, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
          { type: 'chunk', time: T0 + 3, chunk: { type: 'reasoning-delta', index: 0, text: 'first reasoning line\nlatest reasoning line' } },
          { type: 'chunk', time: T0 + 4, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'first reasoning line\nlatest reasoning line' } } },
        ],
      },
    }, 2))
    harness.route(toolCall(3, 'inner-read'))
    harness.route(toolResult(4, 'inner-read', 'full tool result'))
    harness.route(contextEvent(5, 'inner-snapshot-a', 'first hidden context', 'first label'))
    harness.route(contextEvent(6, 'inner-snapshot-b', 'second hidden context', 'second label'))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 7))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => String(node.p['text'] ?? '').includes('latest reasoning line')),
      'the Full Thinking Section head')

    const current = (): ModeWireNode[] => mountedNodes(harness)
    // A queued SIGNAL hint from an earlier commit (`settle`) or the caret
    // re-assertion after a modal retires (`focus`) may flush on the next ack;
    // neither paints content, so the frame witness counts only frames that
    // carry a real CONTENT op.
    const painted = (): number => harness.tern.frames.filter(frame => frame.ops.some(op => op[0] !== 'settle' && op[0] !== 'focus')).length
    const byKey = (needle: string): ModeWireNode | undefined => current().find(node => node.k === 'section' && String(node.p['key']).includes(needle))
    const thinking = byKey('msg-')
    assert.ok(thinking !== undefined && nodeText(thinking).includes('latest reasoning line'))
    assert.equal(thinking.p['collapsed'], true)
    assert.equal(current().some(node => node.id === `${thinking.id}.body`), false)
    const tool = current().find(node => node.k === 'tool' && node.p['name'] === 'read')
    assert.ok(tool !== undefined)
    assert.equal(tool.p['collapsed'], true)
    assert.equal(current().some(node => node.id === `${tool.id}.result`), false)
    const cluster = byKey('ctx-')
    assert.ok(cluster !== undefined)
    assert.equal(cluster.p['collapsed'], true)
    assert.equal(current().some(node => node.p['text'] === 'first hidden context'), false)

    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: thinking.id, collapsed: false, raw: {} })
    await awaitWireFact(() => current().some(node => node.id === `${thinking.id}.body`), 'the Thinking body after exact toggle')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: cluster.id, collapsed: false, raw: {} })
    await awaitWireFact(() => current().filter(node => node.k === 'section'
      && (node.p['head'] === 'first label · ambient' || node.p['head'] === 'second label · ambient')).length === 2,
    'the two canonical Context member Sections after the Cluster opens')
    const memberOf = (head: string): ModeWireNode => {
      const node = current().find(entry => entry.k === 'section' && entry.p['head'] === head)
      assert.ok(node !== undefined, `the current member Section exists: ${head}`)
      return node
    }
    const memberA = memberOf('first label · ambient')
    const memberB = memberOf('second label · ambient')
    assert.ok(memberA.id !== memberB.id, 'each Cluster member has its own exact node id')
    for (const member of [memberA, memberB]) {
      assert.equal(member.p['collapsible'], true)
      assert.equal(member.p['collapsed'], true, 'a member body starts independently closed')
      assert.equal(current().some(node => node.id === `${member.id}.body`), false)
    }
    assert.equal(current().some(node => node.p['text'] === 'first hidden context'), false,
      'opening the canonical Cluster alone materializes no member body')
    const memberBodies = (): { readonly a: boolean; readonly b: boolean } => ({
      a: current().some(node => node.id === `${memberA.id}.body` && node.p['text'] === 'first hidden context'),
      b: current().some(node => node.id === `${memberB.id}.body` && node.p['text'] === 'second hidden context'),
    })
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: memberA.id, collapsed: false, raw: {} })
    await awaitWireFact(() => memberBodies().a, 'the exact member A body after its own toggle')
    assert.deepEqual(memberBodies(), { a: true, b: false }, 'member A opens without opening B')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: memberB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => memberBodies().b, 'the exact member B body after its own toggle')
    assert.deepEqual(memberBodies(), { a: true, b: true }, 'both members are independently open')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: memberA.id, collapsed: true, raw: {} })
    await awaitWireFact(() => !memberBodies().a, 'closing member A retires only its own body')
    assert.deepEqual(memberBodies(), { a: false, b: true }, 'member B keeps its own open state')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: cluster.id, collapsed: true, raw: {} })
    await awaitWireFact(() => current().every(node => node.id !== memberA.id && node.id !== memberB.id),
      'closing the Cluster retires both member nodes')
    // A stale member id under the closed ancestor names no current contribution.
    const framesWithClusterClosed = painted()
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: memberA.id, collapsed: false, raw: {} })
    // Bounded negative observation: a stale member id must paint no frame.
    await settle()
    assert.equal(painted(), framesWithClusterClosed, 'a stale member id under a closed Cluster paints no frame')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: cluster.id, collapsed: false, raw: {} })
    await awaitWireFact(() => current().some(node => node.id === memberB.id), 'the same Cluster reopens')
    assert.equal(current().find(node => node.id === memberA.id)?.p['collapsed'], true,
      'reopening the Cluster restores member A closed')
    assert.equal(current().find(node => node.id === memberB.id)?.p['collapsed'], false,
      'reopening the Cluster restores member B open')
    assert.deepEqual(memberBodies(), { a: false, b: true }, 'the member preference survives the Cluster close/open cycle')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: memberA.id, collapsed: false, raw: {} })
    await awaitWireFact(() => memberBodies().a, 'member A reopens independently again')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: tool.id, collapsed: false, raw: {} })
    await awaitWireFact(() => current().some(node => node.id === `${tool.id}.result`), 'the exact Tool result body')

    const stableIds = [thinking.id, cluster.id, tool.id, memberA.id, memberB.id]
    harness.route(ev('user/message', { id: MessageId('inner-followup'), role: 'user', content: [{ type: 'text', text: 'same Source follow-up' }], source: { kind: 'user' } }, 8))
    harness.surface.paintNow()
    await awaitWireFact(() => current().some(node => nodeText(node).includes('same Source follow-up')), 'a later same-source projection')
    for (const id of stableIds) assert.ok(current().some(node => node.id === id), `the streaming/formal commit keeps inner id ${id}`)
    assert.equal(current().find(node => node.id === thinking.id)?.p['collapsed'], false, 'the opened Thinking stays open')
    assert.equal(current().find(node => node.id === cluster.id)?.p['collapsed'], false, 'the opened Cluster stays open')
    assert.equal(current().find(node => node.id === tool.id)?.p['collapsed'], false, 'the opened Tool stays open')
    assert.equal(current().find(node => node.id === memberA.id)?.p['collapsed'], false, 'member A stays open')
    assert.equal(current().find(node => node.id === memberB.id)?.p['collapsed'], false, 'member B stays open')
    assert.deepEqual(memberBodies(), { a: true, b: true }, 'the same-source update keeps both member bodies')

    const pending = harness.renderer().interaction.askQuestions([{ id: 'inner-seat-q', question: 'Proceed?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Proceed?'), 'the current modal seat')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: thinking.id, collapsed: true, raw: {} })
    // Bounded negative observation: a modal-covered pointer must paint no late frame.
    await settle()
    const openedThinking = current().find(node => node.id === thinking.id)
    assert.equal(openedThinking?.p['collapsed'], false,
      'a covered toggle does not mutate the manual owner')
    assert.equal(current().some(node => node.id === `${thinking.id}.body`), true,
      'the covered close does not remove the Thinking body')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: memberA.id, collapsed: true, raw: {} })
    // Bounded negative observation: a covered member toggle must paint no frame.
    await settle()
    assert.equal(current().find(node => node.id === memberA.id)?.p['collapsed'], false,
      'a covered member toggle does not mutate the member owner')
    assert.deepEqual(memberBodies(), { a: true, b: true }, 'the covered member close keeps its body')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    const oldIds = [...stableIds]
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => current().some(node => nodeText(node).includes('Loading session')), 'the source retirement frame')
    const framesDuringHydration = painted()
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: oldIds[0]!, collapsed: true, raw: {} })
    // Bounded negative observation: a hydration-retired id must paint no frame.
    await settle()
    assert.equal(painted(), framesDuringHydration, 'a retired exact node id is rejected during hydration')
    harness.replaceMain()
    harness.route(ev('turn/start', { turn: 1 }, 20))
    harness.route(userMessage(21, 'incoming source'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 0,
      message: { id: MessageId('incoming-thinking'), role: 'assistant', content: [{ type: 'reasoning', text: 'incoming reasoning' }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
    }, 22))
    harness.surface.paintNow()
    await awaitWireFact(() => current().some(node => node.p['text'] === 'incoming source'), 'the replacement subject frame')
    const incomingThinking = current().find(node => node.k === 'section' && nodeText(node).includes('incoming reasoning'))
    assert.ok(incomingThinking !== undefined)
    assert.equal(incomingThinking.p['collapsed'], true, 'the new Source starts with no inherited inner expansion')
    const beforeLate = painted()
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: oldIds[1]!, collapsed: true, raw: {} })
    // Bounded negative observation: a retired Context Cluster id must paint no late frame.
    await settle()
    assert.equal(painted(), beforeLate, 'a retired Context cluster id cannot act on the new Source')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: oldIds[3]!, collapsed: false, raw: {} })
    // Bounded negative observation: a retired Cluster member id must paint no late frame.
    await settle()
    assert.equal(painted(), beforeLate, 'a retired Cluster member id cannot act on the new Source')
    assert.equal(current().some(node => node.p['text'] === 'incoming reasoning'), true)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

/** One canonical surfaced Context event with its producer form/label. */
test('Focus Context Row preferences survive same-source updates and preset round trips', async () => {
  const displayState: { preset: 'focus' | 'compact' | 'full' } = { preset: 'focus' }
  const harness = await mountTspHarness({ displayState })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect persistent Focus context'))
    harness.route(assistantMessage(2, 'focus-context-narration', 'the Agent is checking the Context'))
    harness.route(contextEvent(3, 'focus-context-a', 'first Focus context body', 'runtime-context'))
    harness.route(contextEvent(4, 'focus-context-b', 'second Focus context body', 'runtime-context'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => String(node.p['key']).includes('focus-')),
      'the canonical Focus root materializes')
    const focusRoot = mountedSections(harness).find(node => String(node.p['key']).includes('focus-'))!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: focusRoot.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === focusRoot.id && node.p['collapsed'] === false),
      'the canonical Focus root opens before its Context Rows are queried')
    const rows = mountedSections(harness).filter(node => node.p['head'] === 'runtime-context')
    const ids = rows.map(row => row.id)
    assert.equal(rows.length, 2, JSON.stringify({
      sections: mountedSections(harness).map(node => ({ id: node.id, p: node.p, children: node.c })),
    }))
    assert.ok(rows.every(row => row.p['collapsed'] === true), 'each Context Row starts with its own detail closed')
    for (const row of rows) {
      harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: row.id, collapsed: false, raw: {} })
      await awaitWireFact(() => mountedNodes(harness).some(node => node.id === `${row.id}.body`),
        `the exact Focus Context Row ${row.id} opens`)
    }
    assert.ok(mountedNodes(harness).some(node => node.p['text'] === 'first Focus context body'))
    assert.ok(mountedNodes(harness).some(node => node.p['text'] === 'second Focus context body'))

    for (const preset of ['full', 'compact'] as const) {
      displayState.preset = preset
      harness.surface.paintNow()
      await awaitWireFact(() => mountedSections(harness).some(node => String(node.p['key']).includes('ctx-')),
        `the ${preset} projection uses its canonical Cluster`)
      displayState.preset = 'focus'
      harness.surface.paintNow()
      await awaitWireFact(() => ids.every(id => mountedSections(harness).some(node => node.id === id)),
        'the same Focus Row occurrences return')
      for (const id of ids) {
        assert.equal(mountedSections(harness).find(node => node.id === id)?.p['collapsed'], false,
          `the ${preset} round trip keeps the loaded Row preference`)
        assert.ok(mountedNodes(harness).some(node => node.id === `${id}.body`))
      }
    }

    // A same-Source authoritative commit rebuilds canonical Work/Cluster
    // membership while Focus continues to present the same rows independently.
    harness.route(contextEvent(5, 'focus-context-c', 'third same-source Focus context', 'runtime-context'))
    const beforeReprojection = harness.tern.frames.length
    harness.surface.paintNow()
    await awaitWireFact(() => harness.tern.frames.length > beforeReprojection
      && mountedSections(harness).filter(node => node.p['head'] === 'runtime-context').length === 3, 'the same-source Focus context projection')
    for (const id of ids) {
      const row = mountedSections(harness).find(node => node.id === id)
      assert.equal(row?.p['collapsed'], false, `Focus keeps the same Context Row owner open: ${id}`)
      assert.ok(mountedNodes(harness).some(node => node.id === `${id}.body`), `the exact Context Row body remains mounted: ${id}`)
    }
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('an open live Thinking Section keeps one id and follows later reasoning through status commits', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect the live reasoning stream'))
    harness.route(ev('step/start', { turn: 1, step: 0 }, 2))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'live-thinking-owner', turn: 1, step: 0,
      time: T0 + 3, chunk: { type: 'reasoning-delta', index: 0, text: 'checking the first row\n' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('checking the first row')),
      'the first live reasoning prefix reaches a native Thinking Section')
    const root = mountedSections(harness).find(node => String(node.p['key']).includes('focus-'))!
    assert.equal(root.p['collapsed'], true)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === root.id && node.p['collapsed'] === false),
      'the exact Focus Root opens before Work and Thinking are queried')
    const work = mountedSections(harness).find(node => String(node.p['key']).includes('work-'))!
    assert.equal(work.p['collapsed'], true)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: work.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === work.id && node.p['collapsed'] === false),
      'the exact canonical Work opens before selecting the transient Thinking row')
    const firstThinking = mountedSections(harness).find(node => /^(?:s\d+-)?msg-\d+$/u.test(String(node.p['key']))
      && nodeText(node).includes('checking the first row'))!
    const thinkingId = firstThinking.id
    assert.equal(firstThinking.p['collapsed'], true)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: thinkingId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === `${thinkingId}.body`),
      'the exact live Thinking body opens before the next chunk')
    const firstBody = mountedNodes(harness).find(node => node.id === `${thinkingId}.body`)
    assert.equal(firstBody?.p['text'], 'checking the first row\n')
    assert.equal(firstBody?.p['stream'], true)

    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'live-thinking-owner', turn: 1, step: 0,
      time: T0 + 4, chunk: { type: 'reasoning-delta', index: 0, text: 'latest reasoning line' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === `${thinkingId}.body`
      && String(node.p['text']).includes('latest reasoning line')),
    'the same open live body advances to the later reasoning delta')
    const secondBody = mountedNodes(harness).find(node => node.id === `${thinkingId}.body`)
    assert.equal(mountedSections(harness).find(node => node.id === thinkingId)?.p['collapsed'], false)
    assert.equal(secondBody?.p['text'], 'checking the first row\nlatest reasoning line')
    assert.equal(secondBody?.p['stream'], true)

    const rootTitle = (): string => String(mountedNodes(harness).find(node => node.id === `${root.id}.head.title`)?.p['text'] ?? '')
    const statusFrame = harness.tern.frames.length
    harness.surface.commitStatus({
      activity: { phase: 'waiting-question', busy: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
    } as never, {}, undefined)
    await awaitWireFact(() => harness.tern.frames.length > statusFrame
      && rootTitle().includes('Waiting for input')
      && mountedSections(harness).some(node => node.id === thinkingId && node.p['collapsed'] === false),
    'a formal status commit changes the Focus phase without replacing the opened Thinking owner')
    assert.equal(mountedNodes(harness).find(node => node.id === `${thinkingId}.body`)?.p['text'],
      'checking the first row\nlatest reasoning line')
    const resumedFrame = harness.tern.frames.length
    harness.surface.commitStatus({
      activity: { phase: 'working', busy: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
    } as never, {}, undefined)
    await awaitWireFact(() => harness.tern.frames.length > resumedFrame
      && rootTitle().includes('Working')
      && mountedSections(harness).some(node => node.id === thinkingId && node.p['collapsed'] === false),
    'the resumed working status keeps the exact expanded Thinking row')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('the SAME live DisplayState drives Full, Compact and Focus while preserving same-source Turn choice', async () => {
  const displayState: { preset: 'focus' | 'compact' | 'full' } = { preset: 'full' }
  const harness = await mountTspHarness({ displayState })
  const appendAssistant = (seq: number, id: string, text: string): void => {
    harness.route(ev('assistant/message', {
      turn: 1, step: seq,
      message: { id: MessageId(id), role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
    }, seq))
    harness.surface.paintNow()
  }
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('the final answer')), 'the Full turn frame')
    assert.equal(mountedSections(harness).filter(node => String(node.p['key']).includes('work-') || String(node.p['key']).includes('focus-')).length, 0,
      'Full paints no Work/Activity or Focus root container')
    assert.ok(mountedNodes(harness).some(node => node.k === 'tool'), 'Full keeps the native Tool rows')

    // The authority is the SAME object the composition root owns: each mode
    // switch is observed by the next real transcript commit.
    displayState.preset = 'compact'
    appendAssistant(10, 'mode-compact', 'a later Compact commit')
    await awaitWireFact(() => mountedSections(harness).length === 2, 'the Compact Activity sections after the mode change')
    assert.ok(mountedSections(harness).every(section => section.p['collapsible'] === true && section.p['collapsed'] === true),
      'Compact defaults every canonical Work collapsed')

    displayState.preset = 'focus'
    appendAssistant(11, 'mode-focus', 'a later Focus commit')
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')), 'the Focus root after the mode change')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    assert.equal(mountedSections(harness).filter(node => node.id.startsWith(`${root.id}.s1-work-`)).length, 0,
      'Focus Work is absent while the root is collapsed')
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === root.id)?.p['collapsed'] === false,
      'the current Focus root opens')

    displayState.preset = 'full'
    appendAssistant(12, 'mode-full-again', 'a later Full commit')
    await awaitWireFact(() => mountedSections(harness).every(node =>
      !String(node.p['key']).includes('work-') && !String(node.p['key']).includes('focus-')),
    'Full has no remaining Work or Focus disclosure roots')
    assert.ok(mountedNodes(harness).some(node => node.k === 'tool'), 'Full restores flat Tool rows')

    displayState.preset = 'focus'
    appendAssistant(13, 'mode-focus-again', 'a later Focus commit')
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === root.id && node.p['collapsed'] === false),
      'the same-source Focus choice survives Full and returns expanded')
    assert.ok(mountedSections(harness).some(node => node.id.startsWith(`${root.id}.s1-work-`)),
      'the expanded root restores its nested canonical Work sections')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a real toggle on the measured Activity node id expands exactly that Work, and a repeated target state is idempotent', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).length === 2, 'the two Compact Activity sections')
    const sections = mountedSections(harness)
    const first = sections[0]
    const second = sections[1]
    assert.ok(first !== undefined && second !== undefined, 'both Activity sections exist')
    const targetId = first.id
    const otherId = second.id
    assert.equal(mountedNodes(harness).filter(node => node.k === 'tool').length, 0, 'collapsed Activities build no Tool node')

    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: false, key: targetId.slice(targetId.lastIndexOf('.') + 1), raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'), 'the first Work Tool body after the real toggle')
    let current = mountedSections(harness)
    assert.equal(current.find(node => node.id === targetId)?.p['collapsed'], false, 'Work A is open')
    assert.equal(current.find(node => node.id === otherId)?.p['collapsed'], true, 'Work B is untouched')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'tool').length, 1, 'only Work A materialized its Tool')

    // A repeated `collapsed:false` is the client's REPORTED target state: it
    // must not invert the local owner (no double toggle).
    const framesBefore = harness.tern.frames.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    current = mountedSections(harness)
    assert.equal(current.find(node => node.id === targetId)?.p['collapsed'], false, 'the repeated expand did not collapse the Work')
    assert.equal(harness.tern.frames.length, framesBefore, 'an unchanged target state paints no new frame')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).filter(node => node.k === 'tool').length === 0, 'the Work collapse retires its Tool node')
    assert.equal(mountedSections(harness).find(node => node.id === targetId)?.p['collapsed'], true, 'Work A is collapsed again')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('Focus root and nested Work toggles keep one semantic owner and reset only its children', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the native Focus root')
    const sections = mountedSections(harness)
    const root = sections.find(node => node.id.includes('focus-'))
    assert.ok(root !== undefined)
    assert.equal(sections.filter(node => node.id.startsWith(`${root.id}.work-`)).length, 0,
      'collapsed root has no nested Work nodes')
    assert.equal(root.p['collapsed'], true)
    assert.equal(sections.filter(node => !node.id.includes('.work-')).length, 1,
      'Focus paints one top-level disclosure root, not an Action sibling')

    const sf = harness.tern.frames.at(-1)!.sf
    const rootId = root.id
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).filter(node => node.id.startsWith(`${rootId}.s1-work-`)).length === 2,
      'the expanded Focus root Work children')
    assert.equal(mountedSections(harness).find(node => node.id === rootId)?.p['collapsed'], false,
      'the same root id opens')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'tool').length, 0,
      'opening the root leaves both nested Work spans collapsed')

    const works = mountedSections(harness).filter(node => node.id.startsWith(`${rootId}.s1-work-`))
    const workA = works[0]!
    const workB = works[1]!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: workB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool' && node.id.startsWith(`${workB.id}.`)),
      'only Work B materializes its Tool')
    assert.equal(mountedSections(harness).find(node => node.id === workA.id)?.p['collapsed'], true,
      'Work A stays closed')
    assert.equal(mountedSections(harness).find(node => node.id === workB.id)?.p['collapsed'], false,
      'Work B has its own native disclosure owner')
    const toolB = mountedNodes(harness).find(node => node.k === 'tool' && node.id.startsWith(`${workB.id}.`))!
    const thinkingB = mountedSections(harness).find(node => node.id.startsWith(`${workB.id}.`) && nodeText(node).includes('Thinking'))!
    assert.equal(toolB.p['collapsed'], true, 'the Tool detail starts independently collapsed')
    assert.equal(thinkingB.p['collapsed'], true, 'Thinking starts independently collapsed')
    let currentSf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: currentSf, id: toolB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === `${toolB.id}.result`),
      'the exact Tool result after its own disclosure opens')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: thinkingB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === `${thinkingB.id}.body`),
      'the exact Thinking body after its own disclosure opens')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: workB.id, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === workB.id)?.p['collapsed'] === true,
      'closing Work B physically removes its inner rows')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: workB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === thinkingB.id)?.p['collapsed'] === false,
      'reopening Work B restores its manual Thinking choice')
    assert.equal(mountedNodes(harness).find(node => node.id === toolB.id)?.p['collapsed'], false,
      'reopening Work B restores its manual Tool choice')

    const beforeRepeated = harness.tern.frames.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a repeated target state must paint no frame
    assert.equal(harness.tern.frames.length, beforeRepeated, 'a repeated root target is idempotent')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).filter(node => node.k === 'tool').length === 0,
      'closing the root removes its Work Tool nodes')
    assert.equal(mountedSections(harness).find(node => node.id === rootId)?.p['collapsed'], true)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === rootId)?.p['collapsed'] === false,
      'the same root reopens')
    const reopenedWorks = mountedSections(harness).filter(node => node.id.startsWith(`${rootId}.s1-work-`))
    assert.equal(reopenedWorks.length, 2)
    assert.ok(reopenedWorks.every(node => node.p['collapsed'] === true),
      'closing the root reset only its nested Work expansions')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'tool').length, 0)
    const reopenedWorkB = reopenedWorks.find(node => node.id === workB.id)!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: reopenedWorkB.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool' && node.id === toolB.id),
      'Work B rematerializes after its Root reopens')
    assert.equal(mountedNodes(harness).find(node => node.id === toolB.id)?.p['collapsed'], true,
      'Root close cleared the Tool body preference for its own Turn')
    assert.equal(mountedSections(harness).find(node => node.id === thinkingB.id)?.p['collapsed'], true,
      'Root close cleared the Thinking body preference for its own Turn')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

/** Two completed Focus turns with ordinary process, a semantic Context Cluster,
 *  a settled human-interaction Tool and a PTC parent/child. */
function routeFocusResetTurns(harness: Harness): void {
  harness.route(ev('turn/start', { turn: 1 }, 0))
  harness.route(userMessage(1, 'focus reset turn one', 'focus-reset-user-1'))
  harness.route(ev('assistant/message', {
    turn: 1, step: 0,
    message: {
      id: MessageId('focus-reset-think-1'), role: 'assistant',
      content: [{ type: 'reasoning', text: 'turn1 reasoning line' }],
      source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
    },
  }, 2))
  harness.route(ev('tool/call', { turn: 1, step: 0, callId: ToolCallId('focus-reset-read-1'), name: 'read', arguments: '{}' }, 3))
  harness.route(ev('tool/result', {
    turn: 1, step: 0,
    message: {
      id: MessageId('focus-reset-read-result-1'), role: 'tool', toolCallId: ToolCallId('focus-reset-read-1'),
      content: [{ type: 'text', text: 'turn1 read body' }], source: { kind: 'tool', callId: 'focus-reset-read-1' },
    },
  }, 4))
  harness.route(contextEvent(5, 'focus-reset-context-a', 'turn1 context A body', 'turn1-context-a'))
  harness.route(contextEvent(6, 'focus-reset-context-b', 'turn1 context B body', 'turn1-context-b'))
  harness.route(ev('tool/call', {
    turn: 1, step: 1, callId: ToolCallId('focus-reset-question-1'), name: 'ask_user_question',
    arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Continue?', options: ['Yes'] }] }),
  }, 7))
  harness.route(ev('tool/result', {
    turn: 1, step: 1,
    message: {
      id: MessageId('focus-reset-question-result'), role: 'tool', toolCallId: ToolCallId('focus-reset-question-1'),
      content: [{ type: 'text', text: '{"answers":[]}' }], source: { kind: 'tool', callId: 'focus-reset-question-1' },
    },
  }, 8))
  harness.route(ev('tool/call', { turn: 1, step: 2, callId: ToolCallId('focus-reset-ptc-1'), name: 'run_code', arguments: '{}' }, 9))
  harness.route(ev('tool/ptc-dispatch-start', {
    rootCallId: ToolCallId('focus-reset-ptc-1'), parentCallId: ToolCallId('focus-reset-ptc-1'),
    subCallId: 'focus-reset-child-1', name: 'read', arguments: { file_path: 'turn1-child.ts' },
  }, 10))
  harness.route(ev('tool/result', {
    turn: 1, step: 2,
    message: {
      id: MessageId('focus-reset-ptc-result'), role: 'tool', toolCallId: ToolCallId('focus-reset-ptc-1'),
      content: [{ type: 'text', text: 'turn1 program output' }], source: { kind: 'tool', callId: 'focus-reset-ptc-1' },
    },
  }, 11))
  harness.route(ev('tool/ptc-dispatch', {
    rootCallId: ToolCallId('focus-reset-ptc-1'), parentCallId: ToolCallId('focus-reset-ptc-1'),
    subCallId: 'focus-reset-child-1', name: 'read', arguments: { file_path: 'turn1-child.ts' },
    isError: false, content: [{ type: 'text', text: 'turn1 child read body' }],
  }, 12))
  harness.route(ev('assistant/message', {
    turn: 1, step: 3,
    message: {
      id: MessageId('focus-reset-final-1'), role: 'assistant', content: [{ type: 'text', text: 'turn1 final answer' }],
      source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
    },
  }, 13))
  harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 14))

  harness.route(ev('turn/start', { turn: 2 }, 20))
  harness.route(userMessage(21, 'focus reset turn two', 'focus-reset-user-2'))
  harness.route(ev('assistant/message', {
    turn: 2, step: 0,
    message: {
      id: MessageId('focus-reset-think-2'), role: 'assistant',
      content: [{ type: 'reasoning', text: 'turn2 reasoning line' }],
      source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
    },
  }, 22))
  harness.route(ev('tool/call', { turn: 2, step: 0, callId: ToolCallId('focus-reset-read-2'), name: 'read', arguments: '{}' }, 23))
  harness.route(ev('tool/result', {
    turn: 2, step: 0,
    message: {
      id: MessageId('focus-reset-read-result-2'), role: 'tool', toolCallId: ToolCallId('focus-reset-read-2'),
      content: [{ type: 'text', text: 'turn2 read body' }], source: { kind: 'tool', callId: 'focus-reset-read-2' },
    },
  }, 24))
  harness.route(ev('assistant/message', {
    turn: 2, step: 1,
    message: {
      id: MessageId('focus-reset-final-2'), role: 'assistant', content: [{ type: 'text', text: 'turn2 final answer' }],
      source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
    },
  }, 25))
  harness.route(ev('turn/end', { turn: 2, reason: { kind: 'completed' } }, 26))
  harness.surface.paintNow()
}

test('closing and reopening a Compact Work keeps member and PTC-child manual owners', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'compact disclosure memory', 'compact-memory-user'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 0,
      message: {
        id: MessageId('compact-memory-think'), role: 'assistant',
        content: [{ type: 'reasoning', text: 'compact reasoning line' }],
        source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
      },
    }, 2))
    harness.route(toolCall(3, 'compact-memory-read'))
    harness.route(toolResult(4, 'compact-memory-read', 'compact read body'))
    harness.route(contextEvent(5, 'compact-memory-context-a', 'compact context A body', 'compact-context-a'))
    harness.route(contextEvent(6, 'compact-memory-context-b', 'compact context B body', 'compact-context-b'))
    harness.route(ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('compact-memory-ptc'), name: 'run_code', arguments: '{}' }, 7))
    harness.route(ev('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('compact-memory-ptc'), parentCallId: ToolCallId('compact-memory-ptc'),
      subCallId: 'compact-memory-child', name: 'read', arguments: { file_path: 'compact-child.ts' },
    }, 8))
    harness.route(ev('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('compact-memory-ptc-result'), role: 'tool', toolCallId: ToolCallId('compact-memory-ptc'),
        content: [{ type: 'text', text: 'compact program output' }], source: { kind: 'tool', callId: 'compact-memory-ptc' },
      },
    }, 9))
    harness.route(ev('tool/ptc-dispatch', {
      rootCallId: ToolCallId('compact-memory-ptc'), parentCallId: ToolCallId('compact-memory-ptc'),
      subCallId: 'compact-memory-child', name: 'read', arguments: { file_path: 'compact-child.ts' },
      isError: false, content: [{ type: 'text', text: 'compact child read body' }],
    }, 10))
    harness.route(ev('assistant/message', {
      turn: 1, step: 2,
      message: {
        id: MessageId('compact-memory-final'), role: 'assistant', content: [{ type: 'text', text: 'compact final answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
      },
    }, 11))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 12))
    harness.surface.paintNow()

    const section = (id: string): ModeWireNode | undefined => mountedSections(harness).find(node => node.id === id)
    const toolNode = (id: string): ModeWireNode | undefined => mountedNodes(harness).find(node => node.id === id)
    const toggle = (id: string, collapsed: boolean): void => {
      harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id, collapsed, raw: {} })
    }
    await awaitWireFact(() => mountedSections(harness).filter(node => String(node.p['key']).includes('work-')).length === 1,
      'the one Compact Activity section of the canonical Work run')
    const works = mountedSections(harness).filter(node => String(node.p['key']).includes('work-'))
    const workA = works[0]!
    if (workA.p['collapsed'] === true) toggle(workA.id, false)
    await awaitWireFact(() => section(workA.id)?.p['collapsed'] === false, 'the Compact Work opens')

    const thinking = mountedSections(harness).find(node =>
      node.id.startsWith(`${workA.id}.`) && node.k === 'section'
      && /^(?:s\d+-)?msg-\d+$/u.test(String(node.p['key'])) && nodeText(node).includes('compact reasoning line'))!
    const read = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read'
      && node.id.startsWith(`${workA.id}.`))!
    const cluster = mountedSections(harness).find(node =>
      node.id.startsWith(`${workA.id}.`) && String(node.p['key']).includes('ctx-'))!
    assert.ok(thinking !== undefined && read !== undefined && cluster !== undefined)
    toggle(thinking.id, false)
    toggle(read.id, false)
    toggle(cluster.id, false)
    await awaitWireFact(() => mountedSections(harness).some(node =>
      node.id.startsWith(`${cluster.id}.`) && node.p['head'] === 'compact-context-a · ambient'), 'the Compact member headers')
    const memberA = mountedSections(harness).find(node =>
      node.id.startsWith(`${cluster.id}.`) && node.p['head'] === 'compact-context-a · ambient')!
    const memberB = mountedSections(harness).find(node =>
      node.id.startsWith(`${cluster.id}.`) && node.p['head'] === 'compact-context-b · ambient')!
    toggle(memberA.id, false)
    await awaitWireFact(() => toolNode(`${memberA.id}.body`) !== undefined, 'the Compact member A body')

    const parent = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'run_code'
      && node.id.startsWith(`${workA.id}.`))!
    assert.ok(parent !== undefined)
    toggle(parent.id, false)
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'
      && node.id.startsWith(`${parent.id}.`) && node.id.endsWith('.sub-compact-memory-child')), 'the Compact PTC child')
    const child = mountedNodes(harness).find(node => node.k === 'tool'
      && node.id.startsWith(`${parent.id}.`) && node.id.endsWith('.sub-compact-memory-child'))!
    toggle(child.id, false)
    await awaitWireFact(() => toolNode(`${child.id}.result`) !== undefined, 'the Compact PTC child body')

    // Close and reopen the enclosing Work: nothing below it loses its own
    // manual owner (the Tool parent close/reopen preserves its child too).
    toggle(workA.id, true)
    await awaitWireFact(() => section(workA.id)?.p['collapsed'] === true, 'Work A closes')
    toggle(workA.id, false)
    await awaitWireFact(() => section(workA.id)?.p['collapsed'] === false, 'Work A reopens')
    assert.equal(section(thinking.id)?.p['collapsed'], false, 'the Thinking preference survives the Work close')
    assert.equal(toolNode(read.id)?.p['collapsed'], false, 'the Tool preference survives the Work close')
    assert.equal(section(cluster.id)?.p['collapsed'], false, 'the Cluster preference survives the Work close')
    assert.equal(section(memberA.id)?.p['collapsed'], false, 'member A survives the Work close')
    assert.equal(toolNode(`${memberA.id}.body`) !== undefined, true)
    assert.equal(section(memberB.id)?.p['collapsed'], true, 'the sibling member stays closed')

    toggle(parent.id, true)
    await awaitWireFact(() => mountedNodes(harness).every(node => !node.id.startsWith(`${parent.id}.`)),
      'the closed PTC parent retires its child nodes')
    toggle(parent.id, false)
    await awaitWireFact(() => toolNode(`${parent.id}.result`) !== undefined, 'the PTC parent reopens')
    assert.equal(toolNode(child.id)?.p['collapsed'], false,
      'the PTC child keeps its manual disclosure through the parent close/reopen')
    assert.equal(toolNode(`${child.id}.result`) !== undefined, true, 'the child body follows its preserved owner')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('an explicit Focus root close resets only the process owners that root projects', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    routeFocusResetTurns(harness)
    const section = (id: string): ModeWireNode | undefined => mountedSections(harness).find(node => node.id === id)
    const toolNode = (id: string): ModeWireNode | undefined => mountedNodes(harness).find(node => node.id === id)
    const toggle = (id: string, collapsed: boolean): void => {
      harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id, collapsed, raw: {} })
    }
    const waitState = async (id: string, collapsed: boolean, label: string): Promise<void> => {
      await awaitWireFact(() => section(id)?.p['collapsed'] === collapsed, label)
    }
    const painted = (): number => harness.tern.frames.filter(frame =>
      frame.ops.some(op => op[0] !== 'settle' && op[0] !== 'focus')).length
    const under = (rootId: string): ModeWireNode[] => mountedNodes(harness)
      .filter(node => node.id.startsWith(`${rootId}.`))
    const worksUnder = (rootId: string): ModeWireNode[] => mountedSections(harness)
      .filter(node => node.id.startsWith(`${rootId}.`) && String(node.p['key']).includes('work-'))

    await awaitWireFact(() => mountedSections(harness).filter(node => String(node.p['key']).includes('focus-')).length === 2,
      'the two canonical Focus roots')
    const roots = mountedSections(harness).filter(node => String(node.p['key']).includes('focus-'))
    const root1 = roots[0]!
    const root2 = roots[1]!
    toggle(root1.id, false)
    await waitState(root1.id, false, 'the first Focus root opens')
    toggle(root2.id, false)
    await waitState(root2.id, false, 'the second Focus root opens')

    await awaitWireFact(() => worksUnder(root1.id).length === 2, 'the two turn-1 Work spans')
    const works1 = worksUnder(root1.id)
    for (const work of works1) {
      if (work.p['collapsed'] === true) toggle(work.id, false)
    }
    await awaitWireFact(() => worksUnder(root1.id).every(node => node.p['collapsed'] === false),
      'both turn-1 Work spans open')

    const isThinkingSection = (node: ModeWireNode, line: string): boolean =>
      node.k === 'section' && /^(?:s\d+-)?msg-\d+$/u.test(String(node.p['key'])) && nodeText(node).includes(line)
    await awaitWireFact(() => mountedSections(harness).some(node => isThinkingSection(node, 'turn1 reasoning line')),
      'the turn-1 Thinking node')
    const thinking1 = mountedSections(harness).find(node => isThinkingSection(node, 'turn1 reasoning line'))!
    const workA = works1.find(work => thinking1.id.startsWith(`${work.id}.`))!
    assert.ok(workA !== undefined, 'the Thinking node belongs to a turn-1 Work')
    const workB = works1.find(work => work.id !== workA.id)!
    assert.ok(workB !== undefined, 'the PTC Work is the other turn-1 Work')
    toggle(thinking1.id, false)
    await awaitWireFact(() => toolNode(`${thinking1.id}.body`) !== undefined, 'the turn-1 Thinking body')
    const read1 = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read'
      && node.id.startsWith(`${workA.id}.`))!
    assert.ok(read1 !== undefined)
    toggle(read1.id, false)
    await awaitWireFact(() => toolNode(`${read1.id}.result`) !== undefined, 'the turn-1 ordinary Tool body')

    const cluster1 = mountedSections(harness).find(node =>
      node.id.startsWith(`${workA.id}.`) && String(node.p['key']).includes('ctx-'))!
    assert.ok(cluster1 !== undefined)
    toggle(cluster1.id, false)
    await awaitWireFact(() => mountedSections(harness).some(node =>
      node.id.startsWith(`${cluster1.id}.`) && node.p['head'] === 'turn1-context-a · ambient'), 'the turn-1 member headers')
    const memberA = mountedSections(harness).find(node =>
      node.id.startsWith(`${cluster1.id}.`) && node.p['head'] === 'turn1-context-a · ambient')!
    const memberB = mountedSections(harness).find(node =>
      node.id.startsWith(`${cluster1.id}.`) && node.p['head'] === 'turn1-context-b · ambient')!
    toggle(memberA.id, false)
    await awaitWireFact(() => toolNode(`${memberA.id}.body`) !== undefined, 'the turn-1 member A body')
    assert.equal(section(memberB.id)?.p['collapsed'], true, 'member B stays independently closed')

    const question = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'ask_user_question')
    assert.ok(question !== undefined, 'the settled human-interaction Tool is a surfaced row')
    toggle(question.id, false)
    await awaitWireFact(() => toolNode(`${question.id}.result`) !== undefined, 'the settled interaction Tool body')

    const ptcParent = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'run_code'
      && node.id.startsWith(`${workB.id}.`))!
    assert.ok(ptcParent !== undefined)
    toggle(ptcParent.id, false)
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool'
      && node.id.startsWith(`${ptcParent.id}.`) && node.id.endsWith('.sub-focus-reset-child-1')), 'the PTC child')
    const ptcChild = mountedNodes(harness).find(node => node.k === 'tool'
      && node.id.startsWith(`${ptcParent.id}.`) && node.id.endsWith('.sub-focus-reset-child-1'))!
    toggle(ptcChild.id, false)
    await awaitWireFact(() => toolNode(`${ptcChild.id}.result`) !== undefined, 'the PTC child body')

    await awaitWireFact(() => worksUnder(root2.id).length === 1, 'the turn-2 Work span')
    const work2 = worksUnder(root2.id)[0]!
    if (work2.p['collapsed'] === true) toggle(work2.id, false)
    await awaitWireFact(() => section(work2.id)?.p['collapsed'] === false, 'the turn-2 Work opens')
    const thinking2 = mountedSections(harness).find(node =>
      node.id.startsWith(`${work2.id}.`) && node.k === 'section'
      && /^(?:s\d+-)?msg-\d+$/u.test(String(node.p['key'])) && nodeText(node).includes('turn2 reasoning line'))!
    const read2 = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read'
      && node.id.startsWith(`${work2.id}.`))!
    toggle(thinking2.id, false)
    await awaitWireFact(() => toolNode(`${thinking2.id}.body`) !== undefined, 'the turn-2 Thinking body')
    toggle(read2.id, false)
    await awaitWireFact(() => toolNode(`${read2.id}.result`) !== undefined, 'the turn-2 Tool body')

    // The user explicitly closes the FIRST root. Its Work/Thinking/ordinary
    // Tool roots reset; its independent Context, settled interaction and PTC
    // child owners, plus the whole second Turn, keep their manual state.
    toggle(root1.id, true)
    await waitState(root1.id, true, 'the first Focus root closes')
    await awaitWireFact(() => [thinking1.id, read1.id, cluster1.id, question.id]
      .every(id => mountedNodes(harness).every(node => node.id !== id)),
    'the closed root retires its inner nodes')
    assert.deepEqual(under(root2.id).filter(node => node.id === thinking2.id)
      .map(node => node.p['collapsed']), [false], 'the other Turn Thinking stays open')
    assert.deepEqual(under(root2.id).filter(node => node.id === read2.id)
      .map(node => node.p['collapsed']), [false], 'the other Turn Tool stays open')
    assert.deepEqual(under(root2.id).filter(node => node.id === work2.id)
      .map(node => node.p['collapsed']), [false], 'the other Turn Work stays open')
    const closedFrames = painted()
    toggle(thinking1.id, true)
    // Bounded negative observation: a stale inner id must paint no frame.
    await settle()
    assert.equal(painted(), closedFrames, 'a stale inner id under the closed root paints no frame')

    toggle(root1.id, false)
    await waitState(root1.id, false, 'the first Focus root reopens')
    await awaitWireFact(() => toolNode(question.id) !== undefined, 'the reopened root materializes its persistent rows')
    await awaitWireFact(() => toolNode(question.id)?.p['collapsed'] === false
      && toolNode(`${question.id}.result`) !== undefined,
    'the settled interaction Tool keeps its open preference without its root-hidden Work')
    assert.deepEqual(worksUnder(root1.id).map(node => node.p['collapsed']), [true, true],
      'the explicit root close reset both owned Work owners')
    assert.equal(under(root1.id).some(node => node.id === thinking1.id), false,
      'a collapsed Work materializes no Thinking node')

    const reopenedWorkA = section(workA.id)!
    toggle(reopenedWorkA.id, false)
    await waitState(reopenedWorkA.id, false, 'the first Work reopens')
    assert.equal(section(thinking1.id)?.p['collapsed'], true, 'the root close reset the owned Thinking owner')
    assert.equal(toolNode(read1.id)?.p['collapsed'], true, 'the root close reset the owned ordinary Tool root')
    assert.equal(section(cluster1.id)?.p['collapsed'], false, 'the independent Context Cluster keeps its preference')
    assert.equal(section(memberA.id)?.p['collapsed'], false, 'the independent Context member keeps its preference')
    assert.equal(toolNode(`${memberA.id}.body`) !== undefined, true)
    assert.equal(section(memberB.id)?.p['collapsed'], true, 'the closed sibling member is unchanged')

    const reopenedWorkB = section(workB.id)!
    toggle(reopenedWorkB.id, false)
    await waitState(reopenedWorkB.id, false, 'the second Work reopens')
    assert.equal(toolNode(ptcParent.id)?.p['collapsed'], true, 'the root close reset the PTC parent root')
    toggle(ptcParent.id, false)
    await awaitWireFact(() => toolNode(`${ptcParent.id}.result`) !== undefined, 'the PTC parent body reopens')
    assert.equal(toolNode(ptcChild.id)?.p['collapsed'], false,
      'the PTC child keeps its own disclosure owner through the parent/root reset')
    assert.equal(toolNode(`${ptcChild.id}.result`) !== undefined, true,
      'the PTC child body is readable again with its preserved preference')

    assert.equal(section(work2.id)?.p['collapsed'], false, 'the other Turn Work is still open')
    assert.equal(toolNode(`${thinking2.id}.body`) !== undefined, true, 'the other Turn Thinking body is still visible')
    assert.equal(toolNode(`${read2.id}.result`) !== undefined, true, 'the other Turn Tool body is still visible')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a TSP Main ignores a virtual history anchor and retains its latest live Preparing', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    harness.route(ev('turn/start', { turn: 2 }, 10))
    harness.route(userMessage(11, 'prepare the next operation', 'user-live-turn-2'))
    harness.route(ev('step/start', { turn: 2, step: 0 }, 12))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'history-live-preparing', turn: 2, step: 0,
      time: T0 + 13,
      chunk: { type: 'tool-call-delta', index: 0, id: 'history-live-bash', name: 'bash', argumentsDelta: '{"command":"echo pending"}' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => String(node.p['text'] ?? '').includes('Preparing Bash')),
      'the live Preparing summary at the latest loaded document tail')
    const latestNodes = mountedNodes(harness)
    assert.equal(harness.windowSnapshot().hasNewer, false, 'the same Folder controller proves this is latest')
    assert.ok(latestNodes.some(node => node.p['text'] === 'prepare the next operation'),
      'the latest loaded document contains the current live turn')
    assert.ok(latestNodes.some(node => String(node.p['text'] ?? '').includes('Preparing Bash')),
      'the latest Root carries the current Preparing summary')
    const sf = harness.tern.frames.at(-1)!.sf
    const currentRoot = mountedSections(harness).at(-1)!
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: currentRoot.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.includes('preparing-history-live-bash')),
      'the live Preparing row inside its opened Root')

    const rootId = currentRoot.id
    assert.equal(harness.selectHistoryTurn(1), true, 'the production window controller selects the earlier turn')
    assert.equal(harness.windowSnapshot().mode, 'history', 'the production controller owns a history selection')
    assert.equal(harness.windowSnapshot().hasNewer, true, 'the selected Folder window proves newer turns exist')
    harness.surface.paintNow()
    // The SDK emits no frame for this identical loaded node tree; this bounded
    // observation window lets its synchronous input/write path drain before the live-set negative assertions.
    await settle()
    const historyNodes = mountedNodes(harness)
    assert.ok(historyNodes.some(node => node.p['text'] === 'inspect the repository'),
      'the earlier loaded User remains on the same Main')
    assert.ok(historyNodes.some(node => node.p['text'] === 'prepare the next operation'),
      'the virtual history anchor cannot remove the latest loaded User')
    const livePreparingRows = historyNodes.filter(node => node.k === 'row'
      && node.id.includes('preparing-history-live-bash'))
    assert.equal(livePreparingRows.length, 1,
      'the authorized live Preparing remains one row under the same source and Root id')
    assert.ok(livePreparingRows[0]!.id.startsWith(`${rootId}.`), 'the Preparing row remains inside the original Root')
    assert.ok(historyNodes.some(node => node.id === rootId), 'the existing Focus Root id remains mounted')
    assert.ok(historyNodes.some(node => String(node.p['text'] ?? '').includes('Preparing Bash')),
      'history metadata cannot suppress the current Preparing summary')
    assert.ok(!historyNodes.some(node => nodeText(node).includes('Earlier turns')),
      'the application does not synthesize a window summary for TSP Main')
    assert.equal(harness.tern.frames.at(-1)!.sf, sf, 'the same native Main surface remains current')

    assert.equal(harness.selectLatestWindow(), true, 'the production window controller resumes the latest tail')
    harness.surface.paintNow()
    // This selection also projects an identical tree, so the SDK may send zero
    // ops; the bounded drain observes the live node set without requiring a frame.
    await settle()
    const latestAgain = mountedNodes(harness)
    assert.ok(latestAgain.some(node => node.p['text'] === 'inspect the repository'))
    assert.ok(latestAgain.some(node => node.p['text'] === 'prepare the next operation'))
    assert.ok(latestAgain.some(node => node.id === rootId), 'returning to latest does not mint a new Root id')
    assert.ok(latestAgain.some(node => String(node.p['text'] ?? '').includes('Preparing Bash')),
      'the live Preparing remains mounted without an application-level Follow command')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.includes('preparing-history-live-bash')),
      'the same live Preparing row remains inside its original Root')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a Compact TSP Main keeps its current Work preview while the virtual window is anchored in history', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    for (let turn = 1; turn <= 25; turn += 1) {
      const seq = (turn - 1) * 3
      harness.route(ev('turn/start', { turn }, seq))
      harness.route(userMessage(seq + 1, `loaded Main turn ${turn}`, `compact-loaded-${turn}`))
      harness.route(ev('turn/end', { turn, reason: { kind: 'completed' } }, seq + 2))
    }
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p['text'] === 'loaded Main turn 25'),
      'the latest loaded User before the virtual anchor')
    assert.equal(harness.selectHistoryTurn(1), true, 'the virtual Controller can select an earlier turn')

    harness.route(ev('turn/start', { turn: 26 }, 75))
    harness.route(userMessage(76, 'prepare the next compact operation', 'compact-live-user-26'))
    harness.route(ev('tool/call', {
      turn: 26, step: 0, callId: ToolCallId('compact-preview-seed'), name: 'read', arguments: '{}',
    }, 77))
    harness.route(ev('tool/result', {
      turn: 26, step: 0,
      message: {
        id: MessageId('compact-preview-seed-result'), role: 'tool',
        toolCallId: ToolCallId('compact-preview-seed'),
        content: [{ type: 'text', text: 'seeded the canonical Work' }],
        source: { kind: 'tool', callId: ToolCallId('compact-preview-seed') },
      },
    }, 78))
    harness.route(ev('step/start', { turn: 26, step: 1 }, 79))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'compact-history-preview', turn: 26, step: 1,
      time: T0 + 80,
      chunk: { type: 'tool-call-delta', index: 0, id: 'compact-live-bash', name: 'bash', argumentsDelta: '{"command":"echo pending"}' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node =>
      node.k === 'section' && node.p['collapsible'] === true && nodeText(node).includes('Preparing Bash')),
    'the live Preparing summary in the latest Compact Work')

    const nodes = mountedNodes(harness)
    assert.equal(harness.windowSnapshot().mode, 'history', 'the virtual Controller still reports its earlier history anchor')
    assert.ok(nodes.some(node => node.p['text'] === 'loaded Main turn 1'), 'the oldest loaded User remains mounted')
    assert.ok(nodes.some(node => node.p['text'] === 'loaded Main turn 25'), 'the prior latest User remains mounted')
    assert.ok(nodes.some(node => node.p['text'] === 'prepare the next compact operation'),
      'the current live User remains mounted despite the virtual history anchor')
    const activity = nodes.find(node => node.k === 'section'
      && node.p['collapsible'] === true && nodeText(node).includes('Preparing Bash'))!
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: activity.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === activity.id)?.p['collapsed'] === false,
      'the exact latest Compact Activity expands under its real wire id')
    const expandedRows = mountedNodes(harness).filter(node => node.k === 'row' && nodeText(node).includes('Preparing Bash'))
    assert.equal(expandedRows.length, 1, 'the authorized live Preparing row appears exactly once')
    assert.ok(expandedRows[0]!.id.startsWith(`${activity.id}.`), 'the live Preparing belongs to the expanded Compact Activity')
    assert.ok(!nodes.some(node => nodeText(node).includes('Earlier turns')),
      'the TSP Main has no virtual-window summary')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

for (const preset of ['full', 'compact', 'focus'] as const) {
  test(`a TSP ${preset} Main retains all loaded User messages past the PiTui window`, async () => {
    const harness = await mountTspHarness({ displayState: { preset } })
    const userNodes = (): ModeWireNode[] => mountedNodes(harness).filter(node =>
      node.k === 'message' && node.p['role'] === 'dsh.transcript.user')
    const routeTurn = (turn: number, seq: number): void => {
      const marker = `MAIN-${String(turn).padStart(2, '0')}`
      harness.route(ev('turn/start', { turn }, seq))
      harness.route(userMessage(seq + 1, marker, marker))
      harness.route(ev('turn/end', { turn, reason: { kind: 'completed' } }, seq + 2))
    }
    try {
      for (let turn = 1; turn <= 25; turn += 1) routeTurn(turn, (turn - 1) * 3)
      harness.surface.paintNow()

      const anchors = ['MAIN-01', 'MAIN-13', 'MAIN-25']
      await awaitWireFact(() => anchors.every(marker =>
        userNodes().filter(node => nodeText(node).includes(marker)).length === 1),
      `${preset} Main mounts the earliest, middle and latest loaded Users`)
      const projectedUsers = userNodes()
      assert.equal(projectedUsers.length, 25, 'every loaded User message remains in the same Main')
      for (const marker of anchors) {
        assert.equal(projectedUsers.filter(node => nodeText(node).includes(marker)).length, 1,
          `${marker} is mounted exactly once`)
      }
      assert.ok(!mountedNodes(harness).some(node => nodeText(node).includes('Earlier turns')),
        'TSP does not add a synthetic virtual-window summary')

      const earliest = projectedUsers.find(node => nodeText(node).includes('MAIN-01'))!
      const framesBeforeAppend = harness.tern.frames.length
      routeTurn(26, 75)
      harness.surface.paintNow()
      await awaitWireFact(() => userNodes().some(node => nodeText(node).includes('MAIN-26')),
        `${preset} Main mounts the next loaded User`)
      const afterAppend = userNodes()
      const earliestAfterAppend = afterAppend.find(node => nodeText(node).includes('MAIN-01'))
      assert.equal(earliestAfterAppend?.id, earliest.id, 'the earliest User keeps its SDK node id')
      assert.equal(afterAppend.length, 26, 'the next turn appends without evicting a loaded User')
      const earliestMutations = harness.tern.frames.slice(framesBeforeAppend).flatMap(frame => frame.ops)
        .filter(op => (op[0] === 'del' && op[1] === earliest.id)
          || (op[0] === 'move' && op.some(value => value === earliest.id)))
      assert.equal(earliestMutations.length, 0, 'the appended turn neither deletes nor moves the earliest User')
    } finally {
      await harness.dispose()
      await harness.session.close()
    }
  })
}

test('a TSP source replacement shows only loaded rows until an earlier Folder is rehydrated', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' } })
  const userNodes = (): ModeWireNode[] => mountedNodes(harness).filter(node =>
    node.k === 'message' && node.p['role'] === 'dsh.transcript.user')
  const routeTurn = (turn: number, seq: number, marker: string): void => {
    harness.route(ev('turn/start', { turn }, seq))
    harness.route(userMessage(seq + 1, marker, marker))
    harness.route(ev('turn/end', { turn, reason: { kind: 'completed' } }, seq + 2))
  }
  try {
    routeTurn(1, 0, 'MAIN-01')
    routeTurn(2, 3, 'MAIN-02')
    harness.surface.paintNow()
    await awaitWireFact(() => userNodes().length === 2, 'the original loaded source')
    const originalIds = userNodes().map(node => node.id)

    // Fixture-level source replacement models an authorized Remote rehydrate;
    // it is not evidence of a Remote Host reader.
    harness.replaceMain()
    routeTurn(24, 0, 'REMOTE-TAIL-24')
    routeTurn(25, 3, 'REMOTE-TAIL-25')
    harness.surface.paintNow()
    await awaitWireFact(() => userNodes().some(node => nodeText(node).includes('REMOTE-TAIL-25')),
      'the replacement source tail')
    let replacementUsers = userNodes()
    assert.equal(replacementUsers.length, 2, 'only the two loaded replacement rows are mounted')
    assert.ok(replacementUsers.some(node => nodeText(node).includes('REMOTE-TAIL-24')))
    assert.ok(replacementUsers.some(node => nodeText(node).includes('REMOTE-TAIL-25')))
    assert.ok(replacementUsers.every(node => !originalIds.includes(node.id)), 'the new source receives a new node namespace')
    assert.ok(replacementUsers.every(node => !nodeText(node).includes('MAIN-')),
      'the retired Folder rows do not leak into the new source')
    const firstTailId = replacementUsers.find(node => nodeText(node).includes('REMOTE-TAIL-25'))!.id

    // Only a second authoritative Folder replacement may add an earlier row;
    // it is submitted first so the loaded chronology stays valid.
    harness.replaceMain()
    routeTurn(23, 0, 'REMOTE-OLDER-23')
    routeTurn(24, 3, 'REMOTE-TAIL-24')
    routeTurn(25, 6, 'REMOTE-TAIL-25')
    harness.surface.paintNow()
    await awaitWireFact(() => userNodes().some(node => nodeText(node).includes('REMOTE-OLDER-23')),
      'the explicitly rehydrated earlier row')
    replacementUsers = userNodes()
    assert.equal(replacementUsers.length, 3)
    assert.ok(replacementUsers.some(node => nodeText(node).includes('REMOTE-OLDER-23')))
    assert.ok(replacementUsers.some(node => nodeText(node).includes('REMOTE-TAIL-24')))
    const rehydratedTailId = replacementUsers.find(node => nodeText(node).includes('REMOTE-TAIL-25'))!.id
    assert.notEqual(rehydratedTailId, firstTailId, 'each authoritative Folder replacement retires the former source namespace')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})


test('a new Preparing after an Assistant remains a Root row beside an earlier Focus Work', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect then prepare'))
    harness.route(toolCall(2, 'focus-before-pending'))
    harness.route(toolResult(3, 'focus-before-pending', 'first result'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('focus-before-ownerless'), role: 'assistant', content: [{ type: 'text', text: 'intermediate answer' }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
    }, 4))
    harness.route(ev('step/start', { turn: 1, step: 2 }, 5))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'focus-ownerless-attempt', turn: 1, step: 2,
      time: T0 + 6,
      chunk: { type: 'tool-call-delta', index: 0, id: 'focus-after-assistant', name: 'bash', argumentsDelta: '{"command":"echo pending"}' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('Action: Preparing Bash')),
      'the collapsed root shows the new streamed Preparing')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === root.id)?.p['collapsed'] === false,
      'the same Focus root expands')
    const works = mountedSections(harness).filter(node => node.id.startsWith(`${root.id}.s1-work-`))
    assert.equal(works.length, 1, 'the pending run creates no phantom Work')
    assert.ok(!nodeText(works[0]!).includes('Preparing'), 'the earlier Work never adopts the new preview')
    const rows = mountedNodes(harness).filter(node => node.k === 'row' && node.id.includes('preparing-focus-after-assistant'))
    assert.equal(rows.length, 1, 'opening the root retains the new Preparing exactly once')
    assert.equal(rows[0]!.id, `${root.id}.preparing-focus-after-assistant`, 'the row belongs directly to its real Root')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a streamed Preparing preview is owned only by the exact trailing Focus Work', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'inspect then prepare'))
    harness.route(toolCall(2, 'focus-live-read'))
    harness.route(toolResult(3, 'focus-live-read', 'first result'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 1,
      message: { id: MessageId('focus-between-works'), role: 'assistant', content: [{ type: 'text', text: 'intermediate answer' }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
    }, 4))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'focus-preparing-attempt', turn: 1, step: 2,
      time: T0 + 5,
      chunk: { type: 'block-start', index: 0, blockType: 'reasoning' },
    } as never)
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'focus-preparing-attempt', turn: 1, step: 2,
      time: T0 + 6,
      chunk: { type: 'reasoning-delta', index: 0, text: 'preparing the final check' },
    } as never)
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'focus-preparing-attempt', turn: 1, step: 2,
      time: T0 + 7,
      chunk: {
        type: 'tool-call-delta', index: 1, id: 'focus-live-preparing', name: 'bash',
        argumentsDelta: '{"command":"echo pending"}',
      },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the current Focus root with a live Preparing preview')

    const collapsedRoot = mountedSections(harness).find(node => node.id.includes('focus-'))!
    assert.ok(nodeText(collapsedRoot).includes('Action: Preparing Bash'),
      `the collapsed root Action slot uses the current preview: ${JSON.stringify({ root: collapsedRoot, nodes: mountedNodes(harness).map(node => ({ id: node.id, text: node.p['text'] })) })}`)
    assert.equal(mountedSections(harness).length, 1, 'no synthetic Preparing Work section is created')

    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: collapsedRoot.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).filter(node => node.id.startsWith(`${collapsedRoot.id}.s1-work-`)).length === 2,
      'the expanded root has both canonical Work owners')
    const works = mountedSections(harness).filter(node => node.id.startsWith(`${collapsedRoot.id}.s1-work-`))
    const earlierWork = works.find(node => nodeText(node).includes('read ×1'))
    const trailingWork = works.find(node => nodeText(node).includes('Preparing Bash'))
    assert.ok(earlierWork !== undefined, `the first canonical Work is present: ${JSON.stringify(works.map(node => nodeText(node)))}`)
    assert.ok(trailingWork !== undefined, `the trailing Work owns the summary: ${JSON.stringify(works.map(node => nodeText(node)))}`)
    assert.notEqual(earlierWork.id, trailingWork.id, 'the two canonical Work owners remain distinct')
    assert.equal(works.filter(node => nodeText(node).includes('Preparing Bash')).length, 1,
      'only one nested Work header owns the same-Turn preview')

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: trailingWork.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.includes('preparing-focus-live-preparing')),
      'the real mapped Preparing row inside the opened tail Work')
    const preparingRows = mountedNodes(harness).filter(node => node.k === 'row'
      && node.id.includes('preparing-focus-live-preparing'))
    assert.equal(preparingRows.length, 1, 'the live preview is materialized exactly once')
    assert.ok(preparingRows[0]!.id.startsWith(`${trailingWork.id}.`), 'the row belongs to the exact trailing Work node')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('Focus root toggle is refused by modal and retired source fences', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the Focus root before modal admission')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    const rootId = root.id
    const sf = harness.tern.frames.at(-1)!.sf
    // A queued SIGNAL hint from an earlier commit (`settle`) or a caret
    // re-assertion (`focus`) may flush on the next ack; neither paints content,
    // so the frame witness counts only frames carrying a real CONTENT op.
    const painted = (): number => harness.tern.frames.filter(frame => frame.ops.some(op => op[0] !== 'settle' && op[0] !== 'focus')).length
    const beforeUnknown = painted()
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: 'main.not-a-real-focus-root', collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    assert.equal(painted(), beforeUnknown, 'an unknown root id paints no frame')
    assert.equal(mountedSections(harness).find(node => node.id === rootId)?.p['collapsed'], true,
      'an unknown id cannot alter the real root owner')
    const pending = harness.renderer().interaction.askQuestions([{ id: 'focus-q', question: 'Continue?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Continue?'), 'the real modal seat')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: 'foreign-surface', id: rootId, collapsed: false, raw: {} })
    await settle() // bounded observation window: covered and foreign toggles must paint no frame
    assert.equal(mountedSections(harness).find(node => node.id === rootId)?.p['collapsed'], true,
      'covered and foreign root events leave the Focus owner closed')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'tool').length, 0,
      'the covered toggle never materializes background Work members')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).find(node => node.id === rootId)?.p['collapsed'] === false,
      'the current root opens after the modal retires')
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('Loading session')),
      'hydration paints the Loading state')
    const duringHydration = painted()
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a hydration-retired id must paint no frame
    assert.equal(painted(), duringHydration, 'the retired root id is refused during hydration')

    harness.replaceMain()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-') && node.id !== rootId),
      'the replacement source Focus root')
    const replacement = mountedSections(harness).find(node => node.id.includes('focus-'))!
    assert.notEqual(replacement.id, rootId, 'the replacement source receives a new root namespace')
    assert.equal(replacement.p['collapsed'], true, 'the replacement source inherits no Focus disclosure')
    const beforeStale = painted()
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: rootId, collapsed: false, raw: {} })
    await settle() // bounded observation window: the prior source id must paint no frame
    assert.equal(painted(), beforeStale, 'the prior source root id cannot alter the replacement')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a formal status commit refreshes the Focus root without a transcript commit', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'waiting on the user'))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'attempt-focus-status', turn: 1, step: 0,
      time: T0 + 2, chunk: { type: 'reasoning-delta', index: 0, text: 'checking the request' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the live Focus root before its phase transition')
    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    const rootTitle = (): string => String(mountedNodes(harness).find(node => node.id === `${root.id}.head.title`)?.p['text'] ?? '')
    assert.ok(rootTitle().includes('Working'), 'the initial formal phase reads Working')

    harness.surface.commitStatus({
      activity: { phase: 'waiting-question', busy: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
    } as never, {}, undefined)
    await awaitWireFact(() => rootTitle().includes('Waiting for input'),
      'the status commit repaints the same root without a transcript commit')

    harness.surface.commitStatus({
      activity: { phase: 'working', busy: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
    } as never, {}, undefined)
    await awaitWireFact(() => rootTitle().includes('Working'),
      'resuming the official phase repaints the same root')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a foreign surface, an unknown node id and a stale scope toggle never open a Work', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).length === 2, 'the Compact Activity sections')
    const targetId = firstActivityId(harness)
    const lastFrame = harness.tern.frames.at(-1)
    assert.ok(lastFrame !== undefined)
    const sf = lastFrame.sf
    const before = harness.tern.frames.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: 'some-other-surface', id: targetId, collapsed: false, raw: {} })
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: 'main.not-a-real-node', collapsed: false, raw: {} })
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: `${targetId}-suffix`, collapsed: false, raw: {} })
    // An arbitrary ancestor prefix is NOT the SDK's fixed `main.` namespace.
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: `layer.${targetId.slice('main.'.length)}`, collapsed: false, raw: {} })
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: `other.${targetId.slice('main.'.length)}`, collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    assert.equal(harness.tern.frames.length, before, 'no rejected toggle painted a frame')
    assert.ok(mountedSections(harness).every(section => section.p['collapsed'] === true), 'every Work stays collapsed')

    // A REAL expand first, so the stale-scope negative has something to lose.
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(section => section.p['collapsed'] === false), 'the real expand')
    const staleId = targetId
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('Loading session')), 'loading before stale toggle')
    const duringHydration = harness.tern.frames.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: staleId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    assert.equal(harness.tern.frames.length, duringHydration, 'the hydration window refuses the old Work toggle')

    // The new subject commits under a NEW scope; the old node id is gone.
    harness.replaceMain()
    harness.route(ev('turn/start', { turn: 1 }, 20))
    harness.route(userMessage(21, 'the incoming subject'))
    harness.route(toolCall(22, 'call-new'))
    harness.route(toolResult(23, 'call-new', 'new body'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('the incoming subject')), 'the new subject frame')
    const newSections = mountedSections(harness)
    assert.ok(newSections.length > 0, 'the new subject has its own Activity')
    assert.ok(!newSections.some(section => section.id === staleId), 'the retired scope id is absent')
    assert.ok(newSections.every(section => section.p['collapsed'] === true), 'the incoming subject starts collapsed')
    const framesNow = harness.tern.frames.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: staleId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    assert.equal(harness.tern.frames.length, framesNow, 'the retired id cannot open the new subject Work')
    assert.ok(mountedSections(harness).every(section => section.p['collapsed'] === true), 'the new Work stays collapsed')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('an open modal seat blocks the base Activity toggle without reaching the background Tool owner', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).length === 2, 'the Compact Activity sections')
    const targetId = firstActivityId(harness)
    const lastFrame = harness.tern.frames.at(-1)
    assert.ok(lastFrame !== undefined)
    const sf = lastFrame.sf
    // The REAL interaction owner opens a modal seat (never a fabricated flag).
    const pending = harness.renderer().interaction.askQuestions([
      { id: 'q1', question: 'Proceed?' },
    ], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Proceed?'), 'the real modal frame')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    assert.ok(mountedSections(harness).every(section => section.p['collapsed'] === true), 'the modal seat keeps every Work collapsed')
    assert.equal(mountedNodes(harness).filter(node => node.k === 'tool').length, 0,
      'the covered toggle reached neither the Work nor a background Tool owner')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a same-source streaming delta keeps an opened Work expanded, and dispose retires the Work owner', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' } })
  try {
    harness.surface.bindRendererInput()
    routeTwoWorkTurn(harness)
    await awaitWireFact(() => mountedSections(harness).length === 2, 'the Compact Activity sections')
    const targetId = firstActivityId(harness)
    const lastFrame = harness.tern.frames.at(-1)
    assert.ok(lastFrame !== undefined)
    const sf = lastFrame.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(section => section.p['collapsed'] === false), 'the manual expand')

    // An ordinary same-source delta: a NEW open turn of the SAME fold streams
    // live text (the production assistant-stream path, same source token).
    harness.route(ev('turn/start', { turn: 2 }, 11))
    harness.route(ev('user/message', { id: MessageId('user-2'), role: 'user', content: [{ type: 'text', text: 'a later prompt' }], source: { kind: 'user' } }, 12))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'attempt-later', turn: 2, step: 0,
      time: T0 + 13_000, chunk: { type: 'text-delta', index: 0, text: 'a later delta' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('a later delta')), 'the delta frame')
    assert.equal(mountedSections(harness).find(section => section.id === targetId)?.p['collapsed'], false,
      'the same-source delta did not reset the manual Work expansion')

    await harness.dispose()
    const afterDispose = harness.tern.frames.length
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: targetId, collapsed: false, raw: {} })
    await settle() // bounded observation window: a refused toggle must paint no frame
    assert.equal(harness.tern.frames.length, afterDispose, 'a disposed mount paints nothing for a late Work toggle')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('an unsettled streamed Assistant remains visible inside an expanded Focus root', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'read the live answer'))
    harness.route(ev('step/start', { turn: 1, step: 0 }, 2))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'focus-live-answer', turn: 1, step: 0,
      time: T0 + 3, chunk: { type: 'text-delta', index: 0, text: 'LIVE-ANSWER-CHUNK' },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => node.id.includes('focus-')),
      'the running Focus root with a live Assistant candidate')
    assert.equal(harness.imageReads.length, 0, 'the text candidate has no image read side effect')

    const root = mountedSections(harness).find(node => node.id.includes('focus-'))!
    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'col'
      && node.p['role'] === 'dsh.transcript.assistant'
      && nodeText(node).includes('LIVE-ANSWER-CHUNK')),
    'the unsettled Assistant candidate is painted as native content inside the expanded Root')
    assert.ok(mountedSections(harness).find(node => node.id === root.id)?.p['collapsed'] === false,
      'the same Focus root owns the live candidate')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a routed Command/Compaction card uses one exact native owner, late settlement and modal fencing', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'qualify native command cards'))
    harness.route(ev('command/run', {
      commandId: CommandId('cmd-l6'), name: 'status', args: ' --short', source: { kind: 'user' },
    }, 2))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'card'
      && nodeText(node).includes('/status --short')), 'the running Command static card')
    const running = mountedNodes(harness).find(node => node.k === 'card' && nodeText(node).includes('/status --short'))!
    assert.equal(running.p['collapsible'], undefined, 'a detail-less running Command offers no dead disclosure')
    assert.ok(nodeText(running).includes('Running'))

    harness.route(ev('command/done', {
      commandId: CommandId('cmd-l6'), kind: 'success', text: 'session healthy\nsecond line',
    }, 3))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('/status --short')),
      'the same transcript Command becomes a native Section')
    const command = mountedSections(harness).find(node => nodeText(node).includes('/status --short'))!
    assert.equal(command.p['collapsed'], true)
    assert.ok(nodeText(command).includes('session healthy'))
    assert.equal(mountedNodes(harness).some(node => node.id === `${command.id}.body`), false)
    assert.equal(mountedNodes(harness).some(node => node.id === running.id), false, 'the static key left the frame')

    const sf = harness.tern.frames.at(-1)!.sf
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: command.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node =>
      node.id === `${command.id}.body` && nodeText(node).includes('session healthy')), 'the exact Command body')
    assert.equal(mountedNodes(harness).find(node => node.id === command.id)?.p['collapsed'], false)

    // A same-source projection keeps the opened owner and the exact id.
    harness.route(userMessage(4, 'a same-source follow-up'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('a same-source follow-up')),
      'the same-source projection')
    assert.equal(mountedNodes(harness).find(node => node.id === command.id)?.p['collapsed'], false,
      'the Command manual owner survives a same-source repaint')

    // A modal seat covers the base surface: the pointer must not change it.
    const pending = harness.renderer().interaction.askQuestions([{ id: 'cmd-seat-q', question: 'Proceed?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Proceed?'), 'the modal seat')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf, id: command.id, collapsed: true, raw: {} })
    // Bounded negative observation: a covered pointer must not paint a late frame.
    await settle()
    assert.equal(mountedNodes(harness).find(node => node.id === command.id)?.p['collapsed'], false,
      'a covered toggle does not mutate the Command owner')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    // The official compaction lifecycle reaches the same live renderer.
    harness.route(ev('compaction/start', { compactionId: 'cpt-l6', turn: null }, 5))
    harness.route(ev('compaction/summary', {
      compactionId: 'cpt-l6', summary: [{ type: 'text', text: 'compacted summary body' }],
      shadowedSeqs: [1, 2], shadowedTokenCount: 12,
    }, 6))
    harness.route(ev('compaction/end', { compactionId: 'cpt-l6' }, 7))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('Context compacted')),
      'the routed Compaction Section')
    const compaction = mountedSections(harness).find(node => nodeText(node).includes('Context compacted'))!
    assert.equal(compaction.p['collapsed'], true)
    assert.ok(nodeText(compaction).includes('Compacted 2 history items (~12 tokens)'))
    assert.equal(mountedNodes(harness).some(node => node.id === `${compaction.id}.body`), false)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: compaction.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node =>
      node.id === `${compaction.id}.body` && nodeText(node).includes('compacted summary body')), 'the exact Compaction body')

    // A new Source starts with no inherited Command/Compaction disclosure.
    harness.surface.display.beginSessionHydration()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('Loading session')), 'hydration')
    harness.replaceMain()
    harness.route(ev('turn/start', { turn: 1 }, 20))
    harness.route(userMessage(21, 'incoming source without cards'))
    harness.route(ev('command/run', { commandId: CommandId('cmd-l6'), name: 'status', args: ' --short', source: { kind: 'user' } }, 22))
    harness.route(ev('command/done', { commandId: CommandId('cmd-l6'), kind: 'success', text: 'healthy again' }, 23))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('/status --short')),
      'the incoming source Command Section')
    const incoming = mountedSections(harness).find(node => nodeText(node).includes('/status --short'))!
    assert.equal(incoming.p['collapsed'], true, 'new Source Command starts collapsed')
    assert.equal(incoming.id !== command.id, true, 'a replaced Source owns a new exact node id')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('an explicit Focus root close leaves an independent Command owner open', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'focus' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'qualify Focus command independence'))
    harness.route(ev('command/run', { commandId: CommandId('cmd-focus'), name: 'status', source: { kind: 'user' } }, 2))
    harness.route(ev('command/done', { commandId: CommandId('cmd-focus'), kind: 'success', text: 'focus command result' }, 3))
    harness.route(assistantMessage(4, 'focus-answer', 'a focused answer'))
    harness.route(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'section'
      && String(node.p['key']).includes('focus-')), 'the Focus root')
    const command = mountedSections(harness).find(node => nodeText(node).includes('/status'))
    assert.ok(command !== undefined, 'the turnless Command stays standalone beside the Focus root')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: command.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id === `${command.id}.body`), 'the opened Command body')
    const root = mountedSections(harness).find(node => String(node.p['key']).includes('focus-'))!
    assert.equal(root.p['collapsed'], true)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: root.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === root.id && node.p['collapsed'] === false), 'Focus opens')
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: root.id, collapsed: true, raw: {} })
    await awaitWireFact(() => mountedSections(harness).some(node => node.id === root.id && node.p['collapsed'] === true), 'Focus closes')
    assert.equal(mountedNodes(harness).find(node => node.id === command.id)?.p['collapsed'], false,
      'closing the Focus root does not reset an independent Command')
    assert.ok(mountedNodes(harness).some(node => node.id === `${command.id}.body`),
      'the independent Command body stays materialized')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── T3-0B L6: routed Tool notes and standalone Context forms ────────────────

test('routed Tool notes and Notice/Recall/Relay forms keep exact current native owners', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' } })
  try {
    harness.surface.bindRendererInput()
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'qualify folded tool and context cards'))
    harness.route(ev('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('call-l6-read'), name: 'read', arguments: '{"file_path":"src/a.ts"}',
    }, 2))
    harness.route(ev('tool/result', {
      turn: 1, step: 0,
      message: {
        id: MessageId('result-l6-read'), role: 'tool', toolCallId: ToolCallId('call-l6-read'),
        content: [{ type: 'text', text: '<path>src/a.ts</path>\n<type>file</type>\n<content>\n1: a\n2: b\n(End of file - total 2 lines)\n</content>' }],
        source: { kind: 'tool', callId: ToolCallId('call-l6-read') },
      },
    }, 3))
    harness.route(ev('user/message', {
      id: MessageId('relay-l6'), role: 'user',
      content: [{ type: 'text', text: Array.from({ length: 12 }, (_, index) => `relay line ${index + 1}`).join('\n') }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'agent-1' },
    }, 4))
    harness.route(ev('user/message', {
      id: MessageId('notice-l6'), role: 'user',
      content: [{ type: 'text', text: 'notice full payload' }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'Agent completed\nsecond summary line' },
    }, 5))
    harness.route(ev('user/message', {
      id: MessageId('recall-l6'), role: 'user',
      content: [{ type: 'text', text: 'recalled details' }],
      source: { kind: 'session-reference', form: 'recall', references: [{ label: 'prior session' }] },
    }, 6))
    harness.route(ev('tool/call', {
      turn: 1, step: 1, callId: ToolCallId('call-l6-error'), name: 'read', arguments: '{"file_path":"missing.ts"}',
    }, 7))
    harness.route(ev('tool/result', {
      turn: 1, step: 1,
      message: {
        id: MessageId('result-l6-error'), role: 'tool', toolCallId: ToolCallId('call-l6-error'),
        content: [{ type: 'text', text: 'ENOENT: no such file or directory' }],
        isError: true, error: { name: 'ReadError', code: 'ENOENT' },
        source: { kind: 'tool', callId: ToolCallId('call-l6-error') },
      },
    }, 8))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'tool' && node.p['name'] === 'read'),
      'the routed read Tool')

    const read = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read' && node.p['status'] === 'done')!
    assert.equal(read.p['collapsed'], true)
    assert.equal(read.p['note'], '2 lines', 'the folded Tool carries only its trusted line count')
    assert.equal(mountedNodes(harness).some(node => node.id === `${read.id}.result`), false)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: read.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node =>
      node.id === `${read.id}.result` && nodeText(node).includes('<path>src/a.ts</path>')), 'the exact Tool body')
    assert.ok(mountedNodes(harness).find(node => node.id === read.id)?.p['note'] == null,
      'an opened Tool drops the folded note')

    const error = mountedNodes(harness).find(node => node.k === 'tool' && node.p['name'] === 'read' && node.p['status'] === 'error')!
    assert.equal(error.p['collapsed'], true)
    assert.ok(String(error.p['note']).startsWith('ENOENT'), 'the failure note keeps precedence')

    const relay = mountedSections(harness).find(node => nodeText(node).includes('Agent message · agent-1'))
    assert.ok(relay !== undefined, 'the long Relay is a native Section')
    assert.equal(relay.p['collapsed'], true)
    assert.ok(nodeText(relay).includes('First: relay line 1') && nodeText(relay).includes('Last: relay line 12'))
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: relay.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node =>
      node.id === `${relay.id}.body` && nodeText(node).includes('relay line 12')), 'the exact Relay body')

    const notice = mountedSections(harness).find(node => nodeText(node).includes('Agent completed'))
    assert.ok(notice !== undefined, 'the Notice keeps the producer summary in its native header')
    assert.equal(notice.p['collapsed'], true)
    assert.ok(nodeText(notice).includes('second summary line'), 'the summary wraps instead of being flattened')
    assert.equal(mountedNodes(harness).some(node => node.id === `${notice.id}.body`), false)
    harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: notice.id, collapsed: false, raw: {} })
    await awaitWireFact(() => mountedNodes(harness).some(node =>
      node.id === `${notice.id}.body` && nodeText(node).includes('notice full payload')), 'the exact Notice payload')

    const recall = mountedSections(harness).find(node => node.p['head'] === 'Session recall · prior session')
    assert.ok(recall !== undefined, 'the Recall names the official label without inventing a title')
    assert.equal(recall.p['collapsed'], true)

    // Same-source repaint keeps all three manual owners; the hidden payloads
    // stay hidden for the still-closed rows.
    harness.route(userMessage(9, 'same-source follow-up after the cards'))
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('same-source follow-up after the cards')),
      'the same-source follow-up')
    assert.equal(mountedNodes(harness).find(node => node.id === relay.id)?.p['collapsed'], false)
    assert.equal(mountedNodes(harness).find(node => node.id === notice.id)?.p['collapsed'], false)
    assert.equal(mountedNodes(harness).find(node => node.id === recall.id)?.p['collapsed'], true)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('current Workflow Run and Phase toggles use the exact SDK node and a current scoped browse action reaches the business sink', async () => {
  const scopedActions: Array<{ readonly kind: string; readonly childIds: readonly string[] }> = []
  const harness = await mountTspHarness({
    displayState: { preset: 'full' },
    sessionBrowserCapabilities: true,
    openWorkflowScopedAgents: action => { scopedActions.push(action) },
    workflowScopedAgentsAvailable: () => true,
  })
  try {
    harness.surface.bindRendererInput()
    const workflowEvents: SessionEvent[] = [
      ev('turn/start', { turn: 1 }, 0),
      ev('tool-workflow/run-start', { runId: 'run-live', name: 'deploy' }, 1),
      ev('tool-workflow/agent-start', { runId: 'run-live', seq: 1, label: 'prepare-a', phase: 'Prepare', childId: 'child-a' }, 2),
      ev('tool-workflow/agent-start', { runId: 'run-live', seq: 2, label: 'rollout-a', phase: 'Rollout', childId: 'child-b' }, 3),
      ev('tool-workflow/agent-start', { runId: 'run-live', seq: 3, label: 'rollout-b', phase: 'Rollout', childId: 'child-c' }, 4),
      ev('tool-workflow/agent-start', { runId: 'run-live', seq: 4, label: 'rollout-c', phase: 'Rollout', childId: 'child-d' }, 5),
      ev('tool-workflow/agent-start', { runId: 'run-live', seq: 5, label: 'rollout-d', phase: 'Rollout', childId: 'child-e' }, 6),
      ev('tool-workflow/agent-start', { runId: 'run-live', seq: 6, label: 'rollout-e', phase: 'Rollout', childId: 'child-f' }, 7),
      ev('tool-workflow/agent-end', { runId: 'run-live', seq: 1, outcome: 'failed' }, 8),
    ]
    for (const event of workflowEvents) harness.route(event)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('Workflow deploy [running]')),
      'the official Workflow events reach one native Run Section')

    const current = (): ModeWireNode[] => mountedNodes(harness)
    const run = current().find(node => node.k === 'section' && nodeText(node).includes('Workflow deploy [running]'))
    assert.ok(run !== undefined)
    assert.equal(run.p['collapsed'], false, 'an abnormal Run opens by default')
    assert.ok(nodeText(run).includes('6 agents'), 'the head keeps the exact run summary')
    // The Run Section's head is its own slot child; the Phase Sections are the
    // collapsible sections whose SDK key is the injective `phase-<base64url>`.
    const sections = current().filter(node => node.k === 'section'
      && String(node.p['key'] ?? '').startsWith('phase-'))
    assert.equal(sections.length, 2, 'the two Phase Sections are materialized')
    // Phase LABELS live in each head slot, not in the bounded member body.
    const headText = (node: ModeWireNode): string => {
      const parts: string[] = []
      const visit = (current: ModeWireNode): void => {
        if (current.id.endsWith('.head') || typeof current.p['head'] === 'string') {
          if (typeof current.p['head'] === 'string') parts.push(current.p['head'])
        }
        for (const child of current.c ?? []) visit(child)
      }
      visit(node)
      return parts.join(' ')
    }
    const prepare = sections.find(node => headText(node).includes('Prepare'))
    const rollout = sections.find(node => headText(node).includes('Rollout'))
    assert.ok(prepare !== undefined && rollout !== undefined)
    const button = current().find(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents'
      && nodeText(node).includes('View all 6 agents'))
    assert.ok(button !== undefined, 'the frame paints a real native scoped browse button')

    const sf = harness.tern.frames.at(-1)!.sf
    const toggle = (id: string, collapsed: boolean): void => {
      harnessFreeInput(harness.tern, { ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id, collapsed, raw: {} })
    }
    toggle(prepare.id, true)
    await awaitWireFact(() => current().find(node => node.id === prepare.id)?.p['collapsed'] === true,
      'the exact Phase toggle closes only Prepare')
    assert.equal(current().find(node => node.id === rollout.id)?.p['collapsed'], false)
    toggle(run.id, true)
    await awaitWireFact(() => current().find(node => node.id === run.id)?.p['collapsed'] === true,
      'the exact Run toggle closes the Run')
    assert.equal(current().some(node => node.id === prepare.id), false, 'a closed Run materializes no child')
    toggle(run.id, false)
    await awaitWireFact(() => current().some(node => node.id === prepare.id), 'reopening the Run restores its Phases')
    assert.equal(current().find(node => node.id === prepare.id)?.p['collapsed'], true,
      'the Phase manual choice survives the parent close/open')
    assert.equal(current().find(node => node.id === rollout.id)?.p['collapsed'], false,
      'the sibling Phase choice survives the parent close/open')

    const freshButton = current().find(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents'
      && nodeText(node).includes('View all 6 agents'))
    assert.ok(freshButton !== undefined && freshButton.id === button.id)
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: freshButton.id,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    await awaitWireFact(() => scopedActions.length === 1, 'the current native action reaches the scoped business sink')
    assert.equal(scopedActions[0]?.kind, 'open-run-agents')
    assert.deepEqual(scopedActions[0]?.childIds, ['child-a', 'child-b', 'child-c', 'child-d', 'child-e', 'child-f'])

    // A stale/foreign node id, a foreign surface and a modal seat all refuse.
    const before = scopedActions.length
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: `${freshButton.id}.stale`,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: 'foreign-surface', id: freshButton.id,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    const pending = harness.renderer().interaction.askQuestions([{ id: 'workflow-seat-q', question: 'Wait?' }], undefined, undefined, false)
    pending.catch(() => {})
    await awaitWireFact(() => harness.tern.output.text().includes('Wait?'), 'the modal seat')
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: freshButton.id,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    await settle() // bounded window: a covered action must paint no frame and reach no sink
    assert.equal(scopedActions.length, before, 'stale, foreign and covered actions never reach the business sink')
    harness.renderer().interaction.withdrawPending()
    await pending.catch(() => {})

    // A late official member changes the CURRENT childIds at action time.
    harness.route(ev('tool-workflow/agent-start', { runId: 'run-live', seq: 7, label: 'late', phase: 'Prepare', childId: 'child-late' }, 9))
    harness.surface.paintNow()
    await awaitWireFact(() => current().some(node => nodeText(node).includes('7 agents')), 'the same-source official update')
    const lateButton = current().find(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents'
      && nodeText(node).includes('View all 7 agents'))
    assert.ok(lateButton !== undefined)
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: lateButton.id,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    await awaitWireFact(() => scopedActions.length === before + 1, 'the current scoped action runs after the late update')
    assert.deepEqual(scopedActions.at(-1)?.childIds,
      ['child-a', 'child-b', 'child-c', 'child-d', 'child-e', 'child-f', 'child-late'])
    assert.equal(sf !== undefined, true)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a current Workflow scoped button reaches the REAL TaskRuntime and opens its exact child rows', async () => {
  const children: TaskSubagentEntry[] = [
    { kind: 'child', id: 'child-a', label: 'prepare-a', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
    { kind: 'child', id: 'child-b', label: 'prepare-b', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
    { kind: 'child', id: 'unrelated', label: 'unrelated', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
  ]
  const harness = await mountTspHarness({
    displayState: { preset: 'full' },
    sessionBrowserCapabilities: true,
  })
  try {
    attachWorkflowTaskSource(harness.surface, children)
    harness.surface.bindRendererInput()
    for (const event of [
      ev('turn/start', { turn: 1 }, 0),
      ev('tool-workflow/run-start', { runId: 'run-real', name: 'deploy' }, 1),
      ev('tool-workflow/agent-start', { runId: 'run-real', seq: 1, label: 'prepare-a', phase: 'Prepare', childId: 'child-a' }, 2),
      ev('tool-workflow/agent-start', { runId: 'run-real', seq: 2, label: 'prepare-b', phase: 'Prepare', childId: 'child-b' }, 3),
    ]) harness.route(event)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents'),
    'the production frame paints the scoped button')
    const button = mountedNodes(harness).find(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents')
    assert.ok(button !== undefined)
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: button.id,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'picker'
      && Array.isArray(node.p['items'])), 'the REAL TaskRuntime opens the scoped Work Hub')
    const hub = mountedNodes(harness).find(node => node.k === 'picker')
    const items = (hub?.p['items'] ?? []) as Array<{ readonly id: string }>
    assert.deepEqual(items.map(item => item.id).filter(id => id.startsWith('agent:')), ['agent:child-a', 'agent:child-b'],
      'the Hub rows are exactly the current Workflow childIds, never the unrelated catalog row')
    assert.equal(items.some(item => item.id === 'agent:unrelated'), false)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('a Workflow row committed before bindInput gains its scoped button when the business entry binds', async () => {
  const children: TaskSubagentEntry[] = [
    { kind: 'child', id: 'child-a', label: 'prepare-a', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
    { kind: 'child', id: 'child-b', label: 'prepare-b', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
  ]
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, sessionBrowserCapabilities: true })
  try {
    attachWorkflowTaskSource(harness.surface, children)
    for (const event of [
      ev('turn/start', { turn: 1 }, 0),
      ev('tool-workflow/run-start', { runId: 'run-bind', name: 'deploy' }, 1),
      ev('tool-workflow/agent-start', { runId: 'run-bind', seq: 1, label: 'prepare-a', phase: 'Prepare', childId: 'child-a' }, 2),
      ev('tool-workflow/agent-start', { runId: 'run-bind', seq: 2, label: 'prepare-b', phase: 'Prepare', childId: 'child-b' }, 3),
    ]) harness.route(event)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => nodeText(node).includes('Workflow deploy [running]')),
      'the Workflow row committed before the input bind')
    assert.equal(mountedNodes(harness).some(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents'), false,
    'an unbound renderer paints no dead scoped action')
    harness.surface.bindRendererInput()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.k === 'button'
      && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents'),
    'binding the real TaskRuntime entry repaints the same Workflow row with its live scoped button')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('the Workflow scoped button follows the Work Hub pane floor across resize round trips', async () => {
  const children: TaskSubagentEntry[] = [
    { kind: 'child', id: 'child-a', label: 'prepare-a', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
    { kind: 'child', id: 'child-b', label: 'prepare-b', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
  ]
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, sessionBrowserCapabilities: true })
  const browseButton = (): ModeWireNode | undefined => mountedNodes(harness).find(node => node.k === 'button'
    && (node.p['actions'] as { readonly click?: unknown } | undefined)?.click === 'dsh-workflow-scoped-agents')
  try {
    attachWorkflowTaskSource(harness.surface, children)
    harness.surface.bindRendererInput()
    for (const event of [
      ev('turn/start', { turn: 1 }, 0),
      ev('tool-workflow/run-start', { runId: 'run-width', name: 'deploy' }, 1),
      ev('tool-workflow/agent-start', { runId: 'run-width', seq: 1, label: 'prepare-a', phase: 'Prepare', childId: 'child-a' }, 2),
      ev('tool-workflow/agent-start', { runId: 'run-width', seq: 2, label: 'prepare-b', phase: 'Prepare', childId: 'child-b' }, 3),
    ]) harness.route(event)
    harness.surface.paintNow()
    await awaitWireFact(() => browseButton() !== undefined, 'the scoped button at the wide pane')
    const wideId = browseButton()!.id
    // 39 columns × the scripted 8px cell = 312px, below the Work Hub's 320px floor.
    harnessFreeInput(harness.tern, { ev: 'resize', sf: harness.tern.frames.at(-1)!.sf, cols: 39 })
    await awaitWireFact(() => harness.session.caps.cols === 39 && browseButton() === undefined,
      'the wide→narrow resize retires the scoped button with the Hub floor')
    harnessFreeInput(harness.tern, {
      ev: 'action', sf: harness.tern.frames.at(-1)!.sf, id: wideId,
      act: 'dsh-workflow-scoped-agents', raw: {},
    })
    await settle() // bounded window: the retired wide id must not paint or open a Hub
    assert.equal(mountedNodes(harness).some(node => node.k === 'picker'), false,
      'the retired wide id cannot open the Hub from a too-narrow pane')
    harnessFreeInput(harness.tern, { ev: 'resize', sf: harness.tern.frames.at(-1)!.sf, cols: 120 })
    await awaitWireFact(() => harness.session.caps.cols === 120 && browseButton() !== undefined,
      'the narrow→wide resize repaints the accepted scoped button')
    assert.equal(browseButton()!.id, wideId, 'the same Workflow root keeps its presentation identity')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── R13: the display-subject workspace owns the tool-path root ─────────────

/** The standalone mount root: the deliberate counter-example. It must never
 *  become the displayed tool-path root while a status reader is bound. */
const R13_LAUNCH_ROOT = '/r13/launch-A'
const R13_WORKSPACE_B = '/r13/workspace-B'
const R13_WORKSPACE_C = '/r13/workspace-C'
const R13_ABS_B = `${R13_WORKSPACE_B}/src/a.ts`
const R13_ABS_C = `${R13_WORKSPACE_C}/src/c.ts`

const r13Targets = (harness: Harness): string[] => mountedNodes(harness)
  .filter(node => node.k === 'tool')
  .map(node => String(node.p['target'] ?? ''))

const r13ActionLine = (harness: Harness): string | undefined =>
  mountedNodes(harness)
    .map(node => node.p['text'])
    .find((text): text is string => typeof text === 'string' && text.startsWith('Action: '))

const r13FooterCwd = (harness: Harness): string | undefined => {
  const node = mountedNodes(harness).find(candidate => candidate.p['key'] === 'status-r1-cwd')
  return node === undefined ? undefined : nodeText(node)
}

/** Every op since `frameMark` that would REMOUNT the retained User root: it or
 *  one of its ancestors is deleted/moved, or a subtree carrying it is added
 *  again. A status-only commit must never reset the mounted transcript. */
function r13UserRootRemountOps(harness: Harness, frameMark: number, rootId: string): string[] {
  const touches = (id: string): boolean => id === rootId || rootId.startsWith(`${id}.`)
  const containsRoot = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object') return false
    const current = node as { readonly id?: unknown; readonly c?: unknown }
    if (typeof current.id === 'string' && touches(current.id)) return true
    return Array.isArray(current.c) && current.c.some(containsRoot)
  }
  const found: string[] = []
  for (const frame of harness.tern.frames.slice(frameMark)) {
    for (const op of frame.ops) {
      if ((op[0] === 'del' || op[0] === 'move') && touches(String(op[1]))) found.push(`${op[0]} ${String(op[1])}`)
      if (op[0] === 'add' && containsRoot(op[4])) found.push(`add ${String(op[1])}`)
    }
  }
  return found
}

/** One FORMAL display commit of a workspace fact (the production
 *  `SurfaceRuntime.commitStatus` path: store write + display commit). */
async function r13CommitWorkspace(
  harness: Harness,
  workspace: { readonly cwd: string; readonly cwdUnavailable?: boolean },
): Promise<void> {
  harness.surface.commitStatus({ workspace } as never, {}, undefined)
  // Initial commits need no wait: each caller awaits its own painted target.
  // Subsequent commits are observed at the relevant node below.
}

/** One durable Read tool with an absolute B path (with a settled result). */
function r13DurableRead(harness: Harness, callId: string): void {
  harness.route(ev('turn/start', { turn: 1 }, 0))
  harness.route(userMessage(1, 'r13 committed workspace', `user-${callId}`))
  harness.route(ev('tool/call', {
    turn: 1, step: 0, callId: ToolCallId(callId), name: 'read',
    arguments: JSON.stringify({ file_path: R13_ABS_B }),
  }, 2))
  harness.route(toolResult(3, callId, 'r13 file body'))
}

/** One STILL-RUNNING Read tool (an open Work/Activity with a live Action). */
function r13RunningRead(harness: Harness, callId: string): void {
  harness.route(ev('turn/start', { turn: 1 }, 0))
  harness.route(ev('step/start', { turn: 1, step: 0 }, 1))
  harness.route(userMessage(2, 'r13 live workspace', `user-${callId}`))
  harness.route(ev('tool/call', {
    turn: 1, step: 0, callId: ToolCallId(callId), name: 'read',
    arguments: JSON.stringify({ file_path: R13_ABS_B }),
  }, 3))
}

test('R13 L4-A: the committed workspace root, not the mount cwd, owns the durable tool target', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_B })
    r13DurableRead(harness, 'r13-durable')
    harness.surface.paintNow()
    await awaitWireFact(() => r13Targets(harness).includes('src/a.ts'), 'the committed workspace tool target')
    assert.deepEqual(r13Targets(harness), ['src/a.ts'],
      'the durable Read target is B-relative — never launch-A, never the raw absolute path')
    const footer = r13FooterCwd(harness)
    assert.ok(footer?.includes('workspace-B') === true, `the Footer states workspace B (got ${String(footer)})`)
    assert.ok(footer?.includes('launch-A') !== true, 'the Footer never shows the launch directory')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('R13 L4-B: a status-only workspace change repaints the SAME tool card without a transcript event', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_B })
    r13DurableRead(harness, 'r13-status-only')
    harness.surface.paintNow()
    await awaitWireFact(() => r13Targets(harness).includes('src/a.ts'), 'the B-relative tool target')
    const before = mountedNodes(harness)
    const userBefore = before.find(node => node.k === 'message' && node.p['role'] === 'dsh.transcript.user')
    const toolBefore = before.find(node => node.k === 'tool')
    assert.ok(userBefore !== undefined && toolBefore !== undefined)
    const userRootId = userBefore.id
    const frameMark = harness.tern.frames.length
    const assertUserRootRetained = (step: string): void => {
      assert.deepEqual(r13UserRootRemountOps(harness, frameMark, userRootId), [],
        `${step} never deletes, moves or re-adds the retained User root or an ancestor`)
    }

    // B → C: NO tool/call, NO tool/result, NO Folder rebuild, NO scope change.
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_C })
    await awaitWireFact(() => r13Targets(harness)[0] === R13_ABS_B, 'C-relative projection committed')
    const afterC = mountedNodes(harness)
    const toolC = afterC.find(node => node.k === 'tool')
    const userC = afterC.find(node => node.k === 'message' && node.p['role'] === 'dsh.transcript.user')
    assert.ok(toolC !== undefined && userC !== undefined)
    assert.equal(toolC.id, toolBefore.id, 'the tool card keeps its node identity')
    assert.equal(String(toolC.p['target']), R13_ABS_B, 'the C root keeps B\'s absolute path')
    assert.equal(userC.id, userBefore.id, 'the unrelated User node identity is untouched')
    assert.deepEqual(userC.p, userBefore.p, 'the unrelated User node content is untouched')
    assertUserRootRetained('B → C')

    // C → B: the SAME card re-states the relative path.
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_B })
    await awaitWireFact(() => r13Targets(harness)[0] === 'src/a.ts', 'B restored')
    assert.deepEqual(r13Targets(harness), ['src/a.ts'], 'B re-relativizes the same card')
    assertUserRootRetained('C → B')

    // B → unavailable: a stated unknown root keeps the absolute path.
    await r13CommitWorkspace(harness, { cwd: '', cwdUnavailable: true })
    await awaitWireFact(() => r13Targets(harness)[0] === R13_ABS_B && r13FooterCwd(harness)?.includes('Unavailable') === true, 'unknown workspace committed')
    assert.deepEqual(r13Targets(harness), [R13_ABS_B], 'an unknown root keeps the absolute path')
    const userUnavailable = mountedNodes(harness)
      .find(node => node.k === 'message' && node.p['role'] === 'dsh.transcript.user')
    assert.equal(userUnavailable?.id, userRootId, 'the unavailable-root commit keeps the User node identity')
    assert.deepEqual(userUnavailable?.p, userBefore.p, 'the unavailable-root commit keeps the User node content')
    assertUserRootRetained('B → unavailable')
    const footer = r13FooterCwd(harness)
    assert.ok(footer?.includes('Unavailable') === true, `the Footer states the unknown workspace (got ${String(footer)})`)
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('R13 L4-C: status-only root changes repaint Compact and Focus heads with no new tool event', async () => {
  // ── Compact: the collapsed Activity Action + the expanded durable member ──
  const compact = await mountTspHarness({ displayState: { preset: 'compact' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    compact.surface.bindRendererInput()
    await r13CommitWorkspace(compact, { cwd: R13_WORKSPACE_B })
    r13RunningRead(compact, 'r13-compact-live')
    compact.surface.paintNow()
    await awaitWireFact(() => r13ActionLine(compact) === 'Action: Read src/a.ts', 'the Compact Activity Action at B')
    const sectionBefore = mountedSections(compact).find(node => String(node.p['key']).includes('work-'))
    assert.ok(sectionBefore !== undefined)
    await r13CommitWorkspace(compact, { cwd: R13_WORKSPACE_C })
    await awaitWireFact(() => r13ActionLine(compact) === `Action: Read ${R13_ABS_B}`, 'Compact head follows C')
    assert.equal(r13ActionLine(compact), `Action: Read ${R13_ABS_B}`,
      'the Compact Activity Action follows C with the exact absolute path')
    assert.equal(mountedSections(compact).find(node => String(node.p['key']).includes('work-'))?.id, sectionBefore.id,
      'the Compact Activity section keeps its identity')

    // Open the SAME Work section (control-injected toggle of an EXISTING head):
    // the expanded durable member must follow later status-only commits too.
    const workId = sectionBefore.id
    if (mountedSections(compact).find(node => node.id === workId)?.p['collapsed'] === true) {
      harnessFreeInput(compact.tern, { ev: 'toggle', sf: compact.tern.frames.at(-1)!.sf, id: workId, collapsed: false, raw: {} })
    }
    await awaitWireFact(() => r13Targets(compact).length > 0, 'the expanded durable member')
    assert.deepEqual(r13Targets(compact), [R13_ABS_B], 'the expanded member uses the current root C')
    await r13CommitWorkspace(compact, { cwd: R13_WORKSPACE_B })
    await awaitWireFact(() => r13Targets(compact)[0] === 'src/a.ts', 'expanded member follows B')
    assert.deepEqual(r13Targets(compact), ['src/a.ts'],
      'a status-only commit repaints the expanded member with no new tool event')
  } finally {
    await compact.dispose()
    await compact.session.close()
  }

  // ── Focus: the collapsed root Action head ──
  const focus = await mountTspHarness({ displayState: { preset: 'focus' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    await r13CommitWorkspace(focus, { cwd: R13_WORKSPACE_B })
    r13RunningRead(focus, 'r13-focus-live')
    focus.surface.paintNow()
    await awaitWireFact(() => r13ActionLine(focus) === 'Action: Read src/a.ts', 'the Focus Action head at B')
    await r13CommitWorkspace(focus, { cwd: R13_WORKSPACE_C })
    await awaitWireFact(() => r13ActionLine(focus) === `Action: Read ${R13_ABS_B}`, 'Focus head follows C')
    assert.equal(r13ActionLine(focus), `Action: Read ${R13_ABS_B}`,
      'the Focus Action head follows C with the exact absolute path')
  } finally {
    await focus.dispose()
    await focus.session.close()
  }
})

test('R13 L4-D: only the formal display commit publishes a status-only root change', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_B })
    r13DurableRead(harness, 'r13-formal')
    harness.surface.paintNow()
    await awaitWireFact(() => r13Targets(harness).includes('src/a.ts'), 'the B-relative tool target')

    // A bare store update commits NO display state: nothing may repaint.
    const framesBefore = harness.tern.frames.length
    harness.surface.status.update({ workspace: { cwd: R13_WORKSPACE_C } })
    // Bounded negative observation: no completion signal exists for "nothing
    // was painted", so the frame count is read after a fixed drained window.
    await settle()
    assert.equal(harness.tern.frames.length, framesBefore, 'a bare status.update paints no frame')
    assert.deepEqual(r13Targets(harness), ['src/a.ts'],
      'the painted tool target keeps the last FORMAL root until the display commit')
    harness.surface.display.commitDisplaySubject({}, {}, undefined)
    await awaitWireFact(() => r13Targets(harness)[0] === R13_ABS_B, 'formal root commit')
    assert.deepEqual(r13Targets(harness), [R13_ABS_B], 'the formal display commit samples the new root')

    // Hydration retires the old status AND the old transcript: neither root
    // may be authorized by the incoming source.
    harness.renderer().display.beginSessionHydration()
    await awaitWireFact(() => mountedNodes(harness).some(node => nodeText(node).includes('Loading session')), 'loading clears old targets')
    assert.ok(!r13Targets(harness).includes('src/a.ts'), 'hydration retires the old relative target')
    assert.ok(!r13Targets(harness).includes(R13_ABS_B), 'hydration retires the old absolute target too')
    harness.replaceMain()
    // The REPLACEMENT source carries paths under three roots: the retired
    // workspace B (a stale-root leak would abbreviate it), the mount root
    // launch-A (a fallback leak would abbreviate it) and the incoming
    // workspace C (the post-commit positive).
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'r13 replacement source', 'user-r13-replacement'))
    harness.route(ev('tool/call', {
      turn: 1, step: 0, callId: ToolCallId('r13-b-path'), name: 'read',
      arguments: JSON.stringify({ file_path: R13_ABS_B }),
    }, 2))
    harness.route(ev('tool/call', {
      turn: 1, step: 1, callId: ToolCallId('r13-a-path'), name: 'read',
      arguments: JSON.stringify({ file_path: `${R13_LAUNCH_ROOT}/src/x.ts` }),
    }, 3))
    harness.route(ev('tool/call', {
      turn: 1, step: 2, callId: ToolCallId('r13-c-path'), name: 'read',
      arguments: JSON.stringify({ file_path: R13_ABS_C }),
    }, 4))
    harness.surface.paintNow()
    await awaitWireFact(() => r13Targets(harness).length === 3, 'the replacement source tool cards')
    // BEFORE the new source's first formal status commit the effective root is
    // UNKNOWN: every path stays absolute — neither the retired B root nor the
    // launch root may abbreviate the incoming transcript.
    assert.deepEqual(r13Targets(harness).sort(), [`${R13_LAUNCH_ROOT}/src/x.ts`, R13_ABS_B, R13_ABS_C].sort(),
      'the pre-commit frame keeps every path absolute')
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_C })
    await awaitWireFact(() => r13Targets(harness).includes('src/c.ts'), 'incoming root committed')
    assert.deepEqual(r13Targets(harness).sort(), [`${R13_LAUNCH_ROOT}/src/x.ts`, R13_ABS_B, 'src/c.ts'].sort(),
      'the first formal C commit relativizes only the path the new root owns')
    assert.ok(!r13Targets(harness).includes('src/a.ts'), 'the retired B root is never reused')

    // A late formal commit on a disposed renderer paints nothing.
    const renderer = harness.renderer()
    await harness.dispose()
    const framesAfterDispose = harness.tern.frames.length
    renderer.display.commitDisplaySubject({}, {}, undefined)
    // Bounded negative observation: a disposed renderer has no completion
    // signal, so the frame count is read after a fixed drained window.
    await settle()
    assert.equal(harness.tern.frames.length, framesAfterDispose,
      'a disposed renderer paints no late status frame')
  } finally {
    await harness.session.close()
  }
})

test('R13 L4-E: a Preparing-only projection refreshes on a status-only commit', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'full' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_B })
    // A live tool call whose arguments are still streaming: the transcript
    // holds NO durable message at all — only the live Preparing preview.
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(ev('step/start', { turn: 1, step: 0 }, 1))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'r13-preview-only', turn: 1, step: 0,
      time: T0 + 2,
      chunk: {
        type: 'tool-call-delta', index: 0, id: 'r13-preview-only-read', name: 'read',
        argumentsDelta: JSON.stringify({ file_path: R13_ABS_B }),
      },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedNodes(harness).some(node => node.id.includes('preparing-r13-preview-only-read')),
      'the preview-only Preparing row')
    assert.deepEqual(r13Targets(harness), [], 'the fixture holds no durable tool card')
    assert.ok(mountedNodes(harness).some(node => node.p['text'] === ' · src/a.ts'),
      'the Preparing summary uses the committed B root')
    // The status-only root change must re-derive even a Preparing-only
    // projection: the refresh condition may not require a durable message.
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_C })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p['text'] === ` · ${R13_ABS_B}`), 'preview follows C')
    assert.ok(mountedNodes(harness).some(node => node.p['text'] === ` · ${R13_ABS_B}`),
      'the status-only commit repaints the Preparing-only row')
    assert.ok(!mountedNodes(harness).some(node => node.p['text'] === ' · src/a.ts'),
      'the stale B-relative summary is gone')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

test('R13 L4-F: an adopted nested Preparing repaints through the journal on a status-only commit', async () => {
  const harness = await mountTspHarness({ displayState: { preset: 'compact' }, legacyCwd: R13_LAUNCH_ROOT })
  try {
    harness.surface.bindRendererInput()
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_B })
    // A Thinking-only Work (no durable tool row carries a path) plus one live
    // Preparing preview of the SAME turn: the trailing Work adopts it, so the
    // enclosing Work descriptor stamp is the only carrier of the root.
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(ev('step/start', { turn: 1, step: 0 }, 1))
    harness.route(userMessage(2, 'r13 adopted preview', 'user-r13-adopted-live'))
    harness.route(ev('assistant/message', {
      turn: 1, step: 0,
      message: {
        id: MessageId('think-r13-adopted'), role: 'assistant',
        content: [{ type: 'reasoning', text: 'planning the next read' }],
        source: { kind: 'model', provider: 'p', model: 'm' }, stream: [],
      },
    }, 3))
    harness.surface.applyAssistantInput({
      kind: 'chunk', sessionId: SESSION_ID, attemptId: 'r13-adopted-live', turn: 1, step: 0,
      time: T0 + 4,
      chunk: {
        type: 'tool-call-delta', index: 0, id: 'r13-adopted-read', name: 'read',
        argumentsDelta: JSON.stringify({ file_path: R13_ABS_B }),
      },
    } as never)
    harness.surface.paintNow()
    await awaitWireFact(() => mountedSections(harness).some(node => String(node.p['key']).includes('work-')),
      'the adopted Work section')
    const workId = mountedSections(harness).find(node => String(node.p['key']).includes('work-'))!.id
    // Open the EXISTING Work head (control-injected toggle) to materialize the
    // nested Preparing row the journal retains.
    harnessFreeInput(harness.tern, {
      ev: 'toggle', sf: harness.tern.frames.at(-1)!.sf, id: workId, collapsed: false, raw: {},
    })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p['text'] === ' · src/a.ts'),
      'the nested adopted Preparing row at B')
    // Status-only B -> C with no transcript event: the enclosing Work stamp
    // must carry the adopted preview root, or the journal keeps the stale row.
    await r13CommitWorkspace(harness, { cwd: R13_WORKSPACE_C })
    await awaitWireFact(() => mountedNodes(harness).some(node => node.p['text'] === ` · ${R13_ABS_B}`),
      'the nested adopted Preparing row at C')
    assert.ok(!mountedNodes(harness).some(node => node.p['text'] === ' · src/a.ts'),
      'the journal did not retain the stale B-relative nested row')
  } finally {
    await harness.dispose()
    await harness.session.close()
  }
})

// ── C3: the Loading frame retires the previous subject's legacy dock facts ──
