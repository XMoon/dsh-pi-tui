/**
 * The native TSP Queue manager sheet (PR-Q) over the REAL reconciled wire tree.
 *
 * The sheet is driven through the production composition the application uses:
 * `installTspPane({ queueManager: true })` negotiates the kinds the sheet really
 * paints, `mountTspRenderer` mounts the production renderer, `bindQueueManager`
 * installs the application-level `QueueManagerController` and the ONE
 * `QueuePresentation` is attached exactly as the composition root attaches it.
 * Only the tty boundary, the Host pending-input projection and the semantic
 * writer are fakes; every assertion reads the SDK's folded node tree (the
 * picker's own props, the overlay/editor/button nodes and their wire ids), so a
 * renderer-local field can never satisfy them.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-queue-manager.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { connect } from '@stencil-hq/tern'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

import { QueueManagerController } from '../../src/app/queue/manager.ts'
import { queueTextOf } from '../../src/app/surface/pending-presentation.ts'
import type { PendingInputItem, PendingInputReader } from '../../src/runtime/pending-input-reader-port.ts'
import type { SessionWriter } from '../../src/runtime/session-writer-port.ts'
import type { TspRenderer } from '../../src/tui/tsp/session.ts'
import { mountTspRenderer } from '../../src/tui/tsp/session.ts'
import { TspQueueManager } from '../../src/tui/tsp/queue-manager.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import {
  clickNodeById,
  layerNodes,
  pickerActionByBase,
  pickerNode,
  pickerProps,
  sendAction,
  sendActivate,
  sendSelect,
  wireNodes,
  wireTextPerFrame,
  type WireNode,
} from '../support/tsp-picker-wire.ts'

/**
 * The queue sheet's root IS the base surface's `layer` region: the presenter
 * returns the picker/overlay node itself (its `key` carries the panel serial),
 * so the wire id of the sheet root is `layer` and its children are `layer.*`.
 * Reading that region therefore addresses exactly the mounted sheet.
 */
const SHEET = 'layer'

/** The wire nodes of the mounted queue sheet, in node order. */
function sheetNodes(pane: TspPane): WireNode[] {
  return layerNodes(pane, SHEET)
}

/** The mounted Browse picker, or undefined while another page/closed. */
function sheetPicker(pane: TspPane): WireNode | undefined {
  return pickerNode(pane, SHEET)
}

/** The Browse picker's props (`{}` while no picker is mounted). */
function sheetProps(pane: TspPane): Record<string, unknown> {
  return pickerProps(pane, SHEET)
}

/** The Browse picker's OWN item ids, in wire order. */
function itemIds(pane: TspPane): string[] {
  return ((sheetProps(pane).items ?? []) as Array<Record<string, unknown>>)
    .map(item => String(item.id))
}

/** One action-bar entry by the BASE id it really does (its id carries a frame token). */
function sheetAction(pane: TspPane, base: string): Record<string, unknown> | undefined {
  return pickerActionByBase(pane, base, SHEET)
}

/** The action BASES the wire carries, i.e. what each entry really does. */
function actionBases(pane: TspPane): string[] {
  return ((sheetProps(pane).actions ?? []) as Array<Record<string, unknown>>)
    .map(entry => String(entry.id).split('#')[0]!)
}

/** Send one Browse action through the id the wire REALLY painted. */
function clickAction(pane: TspPane, base: string): void {
  const entry = sheetAction(pane, base)
  const picker = sheetPicker(pane)
  assert.ok(entry !== undefined, `no ${base} action on the sheet: ${JSON.stringify(sheetProps(pane).actions)}`)
  assert.ok(picker !== undefined, 'the Browse picker must be mounted')
  sendAction(pane, String(entry.id), undefined, picker.id)
}

/** One sheet node of a kind (overlay/editor/button), in wire order. */
function sheetNode(pane: TspPane, kind: string): WireNode | undefined {
  return sheetNodes(pane).find(node => node.k === kind)
}

/** One button of the sheet by the key it was built from. */
function sheetButton(pane: TspPane, fragment: string): WireNode {
  const node = sheetNodes(pane).find(entry => entry.k === 'button' && entry.id.includes(fragment))
  assert.ok(node !== undefined, `no ${fragment} button on the sheet: ${sheetNodes(pane).map(entry => `${entry.k}:${entry.id}`).join(', ')}`)
  return node
}

/** Whether the wire paints `text` as one text node (the confirmation warning). */
function carriesText(pane: TspPane, text: string): boolean {
  return sheetNodes(pane).some(node => node.k === 'text' && String(node.p.text ?? '').includes(text))
}

interface WriteRecord {
  readonly sessionId: string
  readonly id: string
  readonly kind: 'edit' | 'remove' | 'steer'
  readonly content?: readonly unknown[]
}

interface Mounted {
  readonly pane: TspPane
  readonly renderer: TspRenderer
  readonly controller: QueueManagerController
  readonly writes: WriteRecord[]
  readonly resumes: string[]
  /** Admit the next queued `runOwned` task (the owner's write). */
  readonly tasks: () => number
  readonly drain: () => Promise<void>
  /** Hold the next writer call until its gate is released. */
  readonly holdNextWrite: () => { readonly started: Promise<void>; readonly release: () => void }
}

/** One queued Host occurrence. */
function queued(id: string, content: readonly unknown[]): PendingInputItem {
  return { id, placement: 'queued', content }
}

const TEXT_ONE = queued('occ-1', [{ type: 'text', text: 'first queued' }])
const TEXT_TWO = queued('occ-2', [{ type: 'text', text: 'second queued' }])
const FILE_ROW = queued('occ-file', [
  { type: 'text', text: 'please read' },
  { type: 'file', attachment: { attachmentId: 'host-file-a', name: 'old.bin', bytes: 3 } },
])

/**
 * Mount the production TSP renderer over ONE scripted pane and wire the REAL
 * application-level queue controller to it. The pending-input presentation is
 * committed exactly as the display owner commits it, so the Dock queue lane is
 * painted from the same facts the sheet reads.
 */
async function mounted(
  t: { onTestFinished(fn: () => unknown): void },
  items: readonly PendingInputItem[],
  queueOpenKeys: readonly string[] = ['alt+i'],
  running: () => boolean = () => true,
): Promise<Mounted> {
  const pane = installTspPane({ queueManager: true })
  t.onTestFinished(() => pane.restore())
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session)
  const renderer = mountTspRenderer(session, {
    copyVisual: async () => false,
    requestExit() {},
    onFatal: (error) => assert.fail(String(error)),
    queueOpenKeys: () => queueOpenKeys,
  })
  t.onTestFinished(() => renderer.dispose())
  renderer.bindInput({
    exit() {},
    cancel() {},
    submit() {},
    steer() {},
    pasteMedia() {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true,
    shouldRememberInput: () => true,
    noteUserInput() {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker() {},
    openModelQuick() {},
    openSessionBrowser() {},
    sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
  })

  const writes: WriteRecord[] = []
  const resumes: string[] = []
  const tasks: Promise<void>[] = []
  let writeGate: {
    readonly promise: Promise<void>
    readonly started: Promise<void>
    readonly markStarted: () => void
    readonly release: () => void
  } | undefined
  const reader: PendingInputReader = { snapshot: () => ({ running: running(), items }) }
  const writer: SessionWriter = {
    prompt: async () => ({ kind: 'committed', value: undefined }),
    updateQueue: async (sessionId, itemId, action) => {
      writes.push(action.kind === 'edit'
        ? { sessionId, id: itemId, kind: 'edit', content: action.content }
        : { sessionId, id: itemId, kind: action.kind })
      if (writeGate !== undefined) {
        const gate = writeGate
        gate.markStarted()
        await gate.promise
      }
      return { kind: 'committed', value: undefined }
    },
    resumeQueue: async (sessionId) => {
      resumes.push(sessionId)
      if (writeGate !== undefined) {
        const gate = writeGate
        gate.markStarted()
        await gate.promise
      }
      return { kind: 'committed', value: undefined }
    },
    cancel: async () => ({ kind: 'committed', value: undefined }),
    rename: async () => ({ kind: 'committed', value: { title: 't' } }),
    refreshTitle: async () => ({ kind: 'unsupported', reason: 'none' }),
  }
  const controller = new QueueManagerController({
    reader,
    writer,
    captureSessionId: () => 'session-a',
    captureSubject: () => ({}),
    isSubjectCurrent: () => true,
    captureScope: () => ({ sessionId: 'session-a' } as never),
    isScopeCurrent: () => true,
    isViewing: () => false,
    withWriter: async (_scope, task) => task(),
    beginClientWrite: () => () => {},
    runOwned: (_label, task) => { tasks.push(task()) },
    refreshPendingInput: () => {},
    notify: () => {},
    textOf: content => queueTextOf(content as readonly ContentBlock[]),
  })
  const bind = renderer.bindQueueManager
  assert.ok(bind !== undefined, 'the mounted renderer exposes the queue controller bind')
  bind(controller)
  const presentation = renderer.queuePresentation
  assert.ok(presentation !== undefined, 'the pane negotiated every kind the sheet paints')
  controller.attach(presentation)
  renderer.display.setPendingInputPresentation({
    queued: items.map(item => ({
      id: item.id,
      text: queueTextOf(item.content as readonly ContentBlock[]),
      mode: 'followup' as const,
    })),
    tail: [],
    running: running(),
  })
  await waitUntil(items.length > 0 ? 'the Dock Queue header' : 'the mounted TSP Dock', () => items.length > 0
    ? wireNodes(pane).some(node => node.id === 'dock.queue-header')
    : wireNodes(pane).some(node => node.id === 'dock'))
  return {
    pane,
    renderer,
    controller,
    writes,
    resumes,
    tasks: () => tasks.length,
    drain: async () => {
      for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) await task
    },
    holdNextWrite: () => {
      let release!: () => void
      let markStarted!: () => void
      const promise = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { markStarted = resolve })
      writeGate = { promise, started, markStarted, release }
      return {
        started,
        release: () => {
          writeGate = undefined
          release()
        },
      }
    },
  }
}

test('native Queue: the Dock queue lane and Manage open the Browse sheet', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  const ids = wireNodes(m.pane).map(node => node.id)
  // The Dock lane is painted from the SAME presentation the sheet reads.
  assert.equal(ids.includes('dock.queue-header'), true, `the queue header row: ${JSON.stringify(ids)}`)
  assert.equal(ids.includes('dock.queue-header.queue-manage'), true, 'the Manage click target')
  assert.equal(ids.includes('dock.queue-occ-1'), true, 'one clickable row per Host occurrence')
  assert.equal(ids.includes('dock.queue-occ-2'), true)
  const label = wireNodes(m.pane).find(node => node.id === 'dock.queue-header.queue-manage.queue-manage-label')
  assert.equal(label?.p.text, 'Manage [Alt+I]', 'the Dock label names the LIVE injected queue-open chord')
  assert.equal(sheetPicker(m.pane), undefined, 'the sheet starts closed')

  // The Manage entry is a REAL node click: the SDK dispatches its own onClick.
  clickNodeById(m.pane, 'dock.queue-header.queue-manage')
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  // The real client paints a `layer` only through its verified region-root
  // shape: the sheet root MUST be a `ui.col` (a bare picker as the region root
  // was silently ignored by the real Tern client, found by the real-pane lane).
  const layerRoot = wireNodes(m.pane).find(node => node.id === 'layer')
  assert.equal(layerRoot?.k, 'col', `the sheet layer root is a col: ${JSON.stringify(layerRoot)}`)
  assert.equal(sheetProps(m.pane).title, 'Queue')
  assert.equal(sheetProps(m.pane).subtitle, '2 queued')
  assert.deepEqual(itemIds(m.pane), ['occ-1', 'occ-2'], 'the picker rows are the Host occurrences')
  assert.deepEqual(actionBases(m.pane), ['edit', 'steer', 'delete', 'close'])
  assert.match(String(sheetAction(m.pane, 'edit')?.id), /^edit#\d+$/, 'the bar carries the frame revision')
  assert.equal(sheetAction(m.pane, 'edit')?.disabled, undefined, 'a text-only row is editable')
  assert.equal(sheetAction(m.pane, 'steer')?.label, 'Steer')
  assert.deepEqual(sheetAction(m.pane, 'steer')?.keys, ['S'])
  assert.match(String(sheetAction(m.pane, 'steer')?.id), /^steer#\d+$/)
  assert.equal(sheetAction(m.pane, 'delete')?.label, 'Delete')
  assert.equal(m.controller.isOpen(), true)

  // Close through the sheet's own action, then open the SAME sheet from a Dock row.
  clickAction(m.pane, 'close')
  await waitUntil('the sheet closed', () => sheetPicker(m.pane) === undefined)
  clickNodeById(m.pane, 'dock.queue-occ-2')
  await waitUntil('a Dock row reopened Browse', () => sheetPicker(m.pane) !== undefined)
  assert.equal(sheetProps(m.pane).selected, 'occ-2', 'the clicked occurrence is the preselection')
  assert.equal(m.controller.view().selectedId, 'occ-2')
})

test('native Queue: PageDown and PageUp move the Browse selection', async (t) => {
  const many = Array.from({ length: 12 }, (_unused, index) =>
    queued(`occ-${index + 1}`, [{ type: 'text', text: `queued ${index + 1}` }]))
  const m = await mounted(t, many)
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  assert.equal(sheetProps(m.pane).selected, 'occ-1')
  m.pane.key('\u001b[6~')
  await waitUntil('PageDown moved the selection by five', () => sheetProps(m.pane).selected === 'occ-6')
  m.pane.key('\u001b[5~')
  await waitUntil('PageUp moved the selection back by five', () => sheetProps(m.pane).selected === 'occ-1')
})

test('native Queue: a bare backdrop close dismisses Browse, Edit and the Delete confirmation', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  const backdropClose = (id: string): void => {
    m.pane.event({
      ev: 'action',
      sf: m.pane.frames().at(-1)!.sf,
      id,
      act: 'close',
      value: { reason: 'backdrop' },
    })
  }
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  backdropClose(sheetPicker(m.pane)!.id)
  await waitUntil('bare close dismisses Browse', () => !m.controller.isOpen() && sheetPicker(m.pane) === undefined)

  m.controller.open()
  await waitUntil('the Browse sheet again', () => sheetPicker(m.pane) !== undefined)
  clickAction(m.pane, 'edit')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'overlay') !== undefined)
  backdropClose(sheetNode(m.pane, 'overlay')!.id)
  await waitUntil('bare close dismisses Edit', () => !m.controller.isOpen() && sheetNode(m.pane, 'overlay') === undefined)

  m.controller.open()
  await waitUntil('the Browse sheet for delete', () => sheetPicker(m.pane) !== undefined)
  clickAction(m.pane, 'delete')
  await waitUntil('the Delete confirmation', () => sheetNode(m.pane, 'overlay') !== undefined)
  backdropClose(sheetNode(m.pane, 'overlay')!.id)
  await waitUntil('bare close dismisses Delete confirmation', () => !m.controller.isOpen() && sheetNode(m.pane, 'overlay') === undefined)
})

test('native Queue: Close stays accepted after a background frame revision', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const closeBefore = String(sheetAction(m.pane, 'close')!.id)
  sendSelect(m.pane, 'occ-2', sheetPicker(m.pane)!.id)
  await waitUntil('selection repainted', () => sheetProps(m.pane).selected === 'occ-2')
  sendAction(m.pane, closeBefore, undefined, sheetPicker(m.pane)!.id)
  await waitUntil('the Close action captured before the repaint still dismisses',
    () => !m.controller.isOpen() && sheetPicker(m.pane) === undefined)
})

test('native Queue: the raw Alt+I chord opens and closes the sheet', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.pane.key('\u001bi')
  await waitUntil('Alt+I opened the sheet', () => sheetPicker(m.pane) !== undefined)
  // The real client paints a `layer` only through its verified region-root
  // shape: the sheet root MUST be a `ui.col` (a bare picker as the region root
  // was silently ignored by the real Tern client, found by the real-pane lane).
  const layerRoot = wireNodes(m.pane).find(node => node.id === 'layer')
  assert.equal(layerRoot?.k, 'col', `the sheet layer root is a col: ${JSON.stringify(layerRoot)}`)
  assert.equal(sheetProps(m.pane).title, 'Queue')
  // The SAME injected `app.queue.open` binding is the toggle-close of the one
  // entry: a repeated open on a live panel closes it in every renderer.
  m.pane.key('\u001bi')
  await waitUntil('the repeated Alt+I closes Browse', () => !m.controller.isOpen() && sheetPicker(m.pane) === undefined)
  assert.equal(m.controller.isOpen(), false,
    `a repeated Alt+I must toggle the sheet closed (layer wire: ${JSON.stringify(sheetNodes(m.pane).map(node => `${node.k}:${node.id}`))})`)
  assert.equal(sheetPicker(m.pane), undefined, 'and the sheet must leave the wire')
})

test('native Queue: Edit types into the controlled editor and Ctrl+S writes one edit', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)

  clickAction(m.pane, 'edit')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'overlay') !== undefined)
  assert.equal(sheetNode(m.pane, 'overlay')?.p.head, 'Edit queued message')
  const editor = (): WireNode | undefined => sheetNode(m.pane, 'editor')
  assert.equal(editor()?.p.text, 'first queued', 'the editor holds the occurrence text')
  assert.equal(m.controller.view().draft, 'first queued')

  // Raw key events reach the app presenter: a typed character edits the
  // controller's draft (never a Host write) and one Enter inserts a newline.
  m.pane.key('XY')
  await waitUntil('the typed draft', () => m.controller.view().draft === 'first queuedXY')
  await waitUntil('the wire editor paints the typed text', () => editor()?.p.text === 'first queuedXY')
  m.pane.key('\r')
  await waitUntil('Enter inserts a newline', () => m.controller.view().draft === 'first queuedXY\n')
  await waitUntil('the wire editor carries the newline', () => editor()?.p.text === 'first queuedXY\n')
  assert.deepEqual(m.writes, [], 'typing and Enter never write')

  m.pane.key('\u0013')
  await waitUntil('the edit write admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('the sheet returned to Browse', () => sheetPicker(m.pane) !== undefined
    && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes, [{
    sessionId: 'session-a',
    id: 'occ-1',
    kind: 'edit',
    content: [{ type: 'text', text: 'first queuedXY\n' }],
  }], 'Ctrl+S commits exactly ONE official edit with the controlled draft')
})

test('native Queue: edits typed while a save is pending are ignored instead of silently rolled back', async (t) => {
  const m = await mounted(t, [TEXT_ONE])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  clickAction(m.pane, 'edit')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'editor') !== undefined)
  m.pane.key('A')
  await waitUntil('typed A', () => m.controller.view().draft === 'first queuedA')
  const write = m.holdNextWrite()
  m.pane.key('\u0013')
  await write.started
  await waitUntil('pending save', () => m.controller.view().pending)
  const draftBefore = m.controller.view().draft
  m.pane.key('B')
  // reason: a pending key must produce no local editor rewrite; wait out the
  // bounded window in which a divergent local edit would have painted.
  await waitFixedSlice()
  assert.equal(m.controller.view().draft, draftBefore, 'the controller draft stays at the admitted value')
  assert.equal(sheetNode(m.pane, 'editor')?.p.text, draftBefore,
    'the visible editor never diverges from the controller while the save is pending')
  m.pane.key('\u0013')
  // reason: a refused second save is a no-op in this bounded window; it cannot roll back the pending draft.
  await waitFixedSlice()
  assert.equal(sheetNode(m.pane, 'editor')?.p.text, draftBefore, 'a refused second save cannot roll the editor draft back')
  write.release()
  await m.drain()
  await waitUntil('returned to Browse after the edit settles', () => m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes, [{
    sessionId: 'session-a',
    id: 'occ-1',
    kind: 'edit',
    content: [{ type: 'text', text: 'first queuedA' }],
  }])
})

test('native Queue: an action whose frame token is stale is refused', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const first = sheetAction(m.pane, 'edit')
  const token = Number(String(first?.id).split('#')[1])
  assert.ok(token > 0, `the bar's token is the frame revision: ${JSON.stringify(first)}`)

  // A REAL row select is one admitted intent: the next frame carries a NEW token.
  const pickerId = sheetPicker(m.pane)!.id
  sendSelect(m.pane, 'occ-2', pickerId)
  await waitUntil('the highlight moved', () => sheetProps(m.pane).selected === 'occ-2')
  const current = sheetAction(m.pane, 'edit')
  assert.notEqual(current?.id, first?.id, "the fresh frame's bar is re-tokenized")
  assert.match(String(current?.id), /^edit#\d+$/)

  // The PREVIOUS frame's token names no admitted intent: no Edit page exists.
  sendAction(m.pane, `edit#${token}`, undefined, sheetPicker(m.pane)!.id)
  sendSelect(m.pane, 'occ-1', pickerId)
  await waitUntil('ordered Browse selection after the stale action', () => sheetProps(m.pane).selected === 'occ-1')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'a stale token opens no page')
  assert.equal(sheetNode(m.pane, 'editor'), undefined)
  assert.equal(sheetPicker(m.pane) !== undefined, true, 'and Browse stays mounted')
  assert.deepEqual(m.writes, [], 'a stale token never writes')

  // The CURRENT frame's own id is the positive control.
  sendSelect(m.pane, 'occ-2', pickerId)
  await waitUntil('current selection before editing', () => sheetProps(m.pane).selected === 'occ-2')
  clickAction(m.pane, 'edit')
  await waitUntil('the current token opens Edit', () => sheetNode(m.pane, 'editor') !== undefined)
  assert.equal(m.controller.view().selectedId, 'occ-2')
})

test('native Queue: a file-bearing occurrence refuses Edit and still deletes', async (t) => {
  const m = await mounted(t, [TEXT_ONE, FILE_ROW])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)

  // Reach the file row the sheet's OWN keyboard walk uses (a disabled row is
  // still addressable so Delete remains reachable — the reason is a word, not a
  // dead end).
  m.pane.key('\u001b[B')
  await waitUntil('the file occurrence is selected', () => m.controller.view().selectedId === 'occ-file')
  assert.equal(sheetProps(m.pane).selected, 'occ-file')
  assert.equal(sheetAction(m.pane, 'edit')?.disabled, 'Contains attachments · Editing unavailable',
    'the Edit entry states why it is inert')
  assert.equal(sheetAction(m.pane, 'steer')?.disabled, undefined, 'attachments stay part of a whole-occurrence Steer')
  assert.equal(sheetAction(m.pane, 'delete')?.disabled, undefined, 'Delete stays available')

  // Both activation shapes hit the SAME raw-content admission: no Edit page.
  sendActivate(m.pane, 'occ-file', sheetPicker(m.pane)!.id)
  sendSelect(m.pane, 'occ-1', sheetPicker(m.pane)!.id)
  await waitUntil('ordered selection after disabled activation', () => sheetProps(m.pane).selected === 'occ-1')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'activating a file row opens nothing')
  sendSelect(m.pane, 'occ-file', sheetPicker(m.pane)!.id)
  await waitUntil('file selection for explicit Edit action', () => sheetProps(m.pane).selected === 'occ-file')
  sendAction(m.pane, String(sheetAction(m.pane, 'edit')!.id), undefined, sheetPicker(m.pane)!.id)
  await waitUntil('explicit Edit refusal is visible', () => sheetProps(m.pane).message === 'Contains attachments · Editing unavailable')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'the Edit action is refused too')
  assert.equal(sheetProps(m.pane).message, 'Contains attachments · Editing unavailable',
    'Browse states the refusal on the wire')
  assert.deepEqual(m.writes, [], 'no edit write for a non-text occurrence')

  // Delete still works: the confirmation names the attachment and removes once.
  clickAction(m.pane, 'delete')
  await waitUntil('the Delete confirmation', () => sheetNode(m.pane, 'overlay') !== undefined)
  assert.equal(carriesText(m.pane, 'old.bin'), true, 'the confirmation lists the occurrence attachments')
  assert.equal(carriesText(m.pane, 'This queued message cannot be restored after deletion.'), true, 'the confirmation states the consequence')
  assert.deepEqual(m.writes, [], 'neither refusal nor the confirmation itself writes')
  clickNodeById(m.pane, sheetButton(m.pane, 'queue-delete-confirm').id)
  await waitUntil('the remove admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('the sheet returned to Browse', () => sheetPicker(m.pane) !== undefined
    && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes, [{ sessionId: 'session-a', id: 'occ-file', kind: 'remove' }],
    'a file-bearing occurrence deletes with ONE remove')
})

test('native Queue: a disabled/leader-only queue-open binding paints Manage with no dead key', async (t) => {
  const m = await mounted(t, [TEXT_ONE], [])
  const label = wireNodes(m.pane).find(node => node.id === 'dock.queue-header.queue-manage.queue-manage-label')
  assert.equal(label?.p.text, 'Manage', 'no shortcut is advertised when the effective action has no direct key')
  m.pane.key('\u001bi')
  m.pane.key('x')
  await waitUntil('composer input after unbound shortcut', () => m.renderer.composer.getDraft().includes('x'))
  assert.equal(m.controller.isOpen(), false, 'the unbound raw chord never opens the sheet')
  assert.equal(sheetPicker(m.pane), undefined)
})

test('a pane without the sheet kinds mounts no presenter, no Manage and no raw entry', async (t) => {
  // The base HELLO set has no picker/overlay/editor/button/row/el: the sheet
  // cannot paint, so NOTHING may advertise or accept the queue entry.
  const pane = installTspPane()
  t.onTestFinished(() => pane.restore())
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session)
  const renderer = mountTspRenderer(session, {
    copyVisual: async () => false,
    requestExit() {},
    onFatal: (error) => assert.fail(String(error)),
    queueOpenKeys: () => ['alt+i'],
  })
  t.onTestFinished(() => renderer.dispose())
  renderer.bindInput({
    exit() {},
    cancel() {},
    submit() {},
    steer() {},
    pasteMedia() {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true,
    shouldRememberInput: () => true,
    noteUserInput() {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker() {},
    openModelQuick() {},
    openSessionBrowser() {},
    sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
  } as never)
  const controller = new QueueManagerController({
    reader: { snapshot: () => ({ running: true, items: [TEXT_ONE] }) },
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
    textOf: content => queueTextOf(content as readonly ContentBlock[]),
  })
  renderer.bindQueueManager?.(controller)
  assert.equal(renderer.queuePresentation, undefined, 'no sheet presentation is exposed without its kinds')
  // The controller cannot be attached to a presentation that does not exist.
  assert.deepEqual(controller.open(), { opened: false, message: 'Queue management is unavailable on this renderer' })

  renderer.display.setPendingInputPresentation({
    queued: [{ id: 'occ-1', text: 'first queued', mode: 'followup' }],
    tail: [],
    running: true,
  })
  await waitUntil('the legacy Dock row', () => wireNodes(pane).some(node => node.id === 'dock.queue-occ-1'))
  const nodes = wireNodes(pane)
  assert.equal(nodes.some(node => node.id.includes('queue-header')), false, 'no Queue header is advertised')
  assert.equal(nodes.some(node => node.id.includes('queue-manage')), false, 'no Manage control is advertised')
  assert.equal(nodes.some(node => node.k === 'el' || node.k === 'button'), false,
    'the renderer sends no control kind the pane did not negotiate')
  assert.equal(nodes.filter(node => node.k === 'text').some(node => String(node.p.text).includes('queued (followup): first queued')), true,
    'the historical plain queue lane is preserved')

  pane.key('\u001bi')
  pane.key('x')
  await waitUntil('composer input after unavailable shortcut', () => renderer.composer.getDraft().includes('x'))
  assert.equal(controller.isOpen(), false, 'the raw queue chord cannot open a sheet that is not mounted')
  assert.equal(controller.view().mode, 'closed')
})

test('native Queue: a lost Dock preselection paints no cursor and no actionable row', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  // A Dock row disappeared while the sheet was already open.
  m.controller.open({ initialItemId: 'gone' })
  await waitUntil('the selection cleared', () => m.controller.view().selectedId === undefined
    && sheetProps(m.pane).selected === '')
  assert.equal(sheetProps(m.pane).selected, '', 'the picker paints no selected occurrence')
  assert.equal(sheetAction(m.pane, 'edit')?.disabled, 'Select a queued message')
  assert.equal(sheetAction(m.pane, 'steer')?.disabled, 'Select a queued message')
  assert.equal(sheetAction(m.pane, 'delete')?.disabled, 'Select a queued message')

  m.pane.key('\r')
  m.pane.key('d')
  m.pane.key('s')
  await waitUntil('no-selection Steer refusal is visible', () => sheetProps(m.pane).message === 'Select a queued message')
  sendSelect(m.pane, 'occ-2', sheetPicker(m.pane)!.id)
  await waitUntil('selection after disabled keys', () => sheetProps(m.pane).selected === 'occ-2')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'neither key opens a page without a selection')
  assert.deepEqual(m.writes, [])
})

test('native Queue: the Steer action and raw S steer the selected occurrence once without a confirmation page', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const pickerId = sheetPicker(m.pane)!.id
  sendSelect(m.pane, 'occ-2', pickerId)
  await waitUntil('the second occurrence selected', () => sheetProps(m.pane).selected === 'occ-2')
  const steer = sheetAction(m.pane, 'steer')
  assert.match(String(steer?.id), /^steer#\d+$/, 'the Steer action carries the current frame revision')
  assert.equal(steer?.label, 'Steer')
  assert.deepEqual(steer?.keys, ['S'])
  assert.equal(steer?.disabled, undefined)
  sendAction(m.pane, String(steer!.id), undefined, pickerId)
  await waitUntil('the Steer write admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('Browse after Steer', () => sheetPicker(m.pane) !== undefined && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes, [{ sessionId: 'session-a', id: 'occ-2', kind: 'steer' }])
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'Steer opens no confirmation overlay')
  assert.equal(sheetProps(m.pane).selected, 'occ-2')

  sendSelect(m.pane, 'occ-1', sheetPicker(m.pane)!.id)
  await waitUntil('the first occurrence selected', () => sheetProps(m.pane).selected === 'occ-1')
  m.pane.key('s')
  await waitUntil('the raw S Steer admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('Browse after raw S', () => sheetPicker(m.pane) !== undefined && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes, [
    { sessionId: 'session-a', id: 'occ-2', kind: 'steer' },
    { sessionId: 'session-a', id: 'occ-1', kind: 'steer' },
  ])
  assert.equal(sheetNode(m.pane, 'overlay'), undefined)
})

test('native Queue: a stale Steer frame token and an idle session refuse without writing', async (t) => {
  const running = { value: true }
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO], ['alt+i'], () => running.value)
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const pickerId = sheetPicker(m.pane)!.id
  sendSelect(m.pane, 'occ-2', pickerId)
  await waitUntil('the second occurrence selected', () => sheetProps(m.pane).selected === 'occ-2')
  const stale = sheetAction(m.pane, 'steer')!
  sendSelect(m.pane, 'occ-1', pickerId)
  await waitUntil('the first occurrence selected', () => sheetProps(m.pane).selected === 'occ-1')
  assert.notEqual(sheetAction(m.pane, 'steer')?.id, stale.id, 'selection re-tokenizes the Steer action')
  sendAction(m.pane, String(stale.id), undefined, pickerId)
  sendSelect(m.pane, 'occ-2', pickerId)
  await waitUntil('selection after the stale Steer action', () => sheetProps(m.pane).selected === 'occ-2')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'a stale Steer token opens no page')
  assert.deepEqual(m.writes, [], 'a stale Steer token never writes')

  running.value = false
  sendSelect(m.pane, 'occ-1', pickerId)
  await waitUntil('the first occurrence selected after going idle', () => sheetProps(m.pane).selected === 'occ-1')
  assert.equal(sheetAction(m.pane, 'steer')?.disabled, 'Steering requires a running session')
  sendAction(m.pane, String(sheetAction(m.pane, 'steer')!.id), undefined, pickerId)
  await waitUntil('the idle Steer refusal is visible', () => sheetProps(m.pane).message === 'Steering requires a running session')
  m.pane.key('s')
  await waitUntil('raw S stays refused while idle', () => sheetProps(m.pane).message === 'Steering requires a running session')
  assert.deepEqual(m.writes, [])
  assert.equal(m.tasks(), 0)
})

test('native Queue: a pending Steer action holds the serial gate and writes once', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const pickerId = sheetPicker(m.pane)!.id
  sendSelect(m.pane, 'occ-2', pickerId)
  await waitUntil('the second occurrence selected', () => sheetProps(m.pane).selected === 'occ-2')
  const initial = sheetAction(m.pane, 'steer')!
  const write = m.holdNextWrite()
  sendAction(m.pane, String(initial.id), undefined, pickerId)
  await write.started
  await waitUntil('pending Steer frame', () => m.controller.view().pending && m.tasks() === 1)
  const pendingAction = sheetAction(m.pane, 'steer')
  assert.match(String(pendingAction?.id), /^steer#\d+$/)
  assert.notEqual(pendingAction?.id, initial.id, 'entering the pending state repaints and re-tokenizes the action')
  assert.equal(pendingAction?.disabled, 'A queue write is in progress')
  assert.equal(sheetAction(m.pane, 'edit')?.disabled, 'A queue write is in progress')
  assert.equal(sheetAction(m.pane, 'delete')?.disabled, 'A queue write is in progress')
  assert.equal(sheetAction(m.pane, 'close')?.disabled, undefined, 'Close stays available while pending')
  assert.equal(m.controller.view().mode, 'browse')

  const framesBeforeAction = m.pane.frames().length
  sendAction(m.pane, String(pendingAction!.id), undefined, pickerId)
  await waitUntil('pending native action refusal is painted', () => m.pane.frames().length > framesBeforeAction)
  assert.equal(sheetProps(m.pane).message, 'A queue write is in progress')
  assert.equal(m.tasks(), 1, 'a native action while pending creates no second writer task')
  assert.equal(m.writes.length, 1)

  const framesBeforeKey = m.pane.frames().length
  m.pane.key('s')
  await waitUntil('pending raw S refusal is painted', () => m.pane.frames().length > framesBeforeKey)
  assert.equal(sheetProps(m.pane).message, 'A queue write is in progress')
  assert.equal(m.tasks(), 1, 'a raw S key while pending creates no second writer task')
  assert.equal(m.writes.length, 1)

  m.pane.key('\x1b')
  await waitUntil('Esc closes the sheet while pending', () => !m.controller.isOpen() && sheetPicker(m.pane) === undefined)
  const running = m.drain()
  write.release()
  await running
  assert.equal(m.controller.isOpen(), false, 'the settled write does not reopen the Esc-closed sheet')
  assert.equal(sheetPicker(m.pane), undefined)
  assert.deepEqual(m.writes, [{ sessionId: 'session-a', id: 'occ-2', kind: 'steer' }])
})

test('native Queue: a vanished painted occurrence rejects delayed edit, steer and delete actions before and after background repaint', async (t) => {
  const items: PendingInputItem[] = [TEXT_ONE, TEXT_TWO]
  const m = await mounted(t, items)
  const picker = (): WireNode => {
    const node = sheetPicker(m.pane)
    assert.ok(node !== undefined, 'the Browse picker is mounted')
    return node
  }
  const commitProjection = (): void => {
    m.renderer.display.setPendingInputPresentation({
      queued: items.map(row => ({
        id: row.id,
        text: queueTextOf(row.content as readonly ContentBlock[]),
        mode: 'followup' as const,
      })),
      tail: [],
      running: true,
    })
  }
  const selectA = async (): Promise<void> => {
    if (!items.some(row => row.id === 'occ-1')) items.unshift(TEXT_ONE)
    sendSelect(m.pane, 'occ-1', picker().id)
    await waitUntil('occ-1 selected', () => sheetProps(m.pane).selected === 'occ-1'
      && m.controller.view().selectedId === 'occ-1')
  }
  const assertStaleNoTarget = async (
    base: 'edit' | 'steer' | 'delete',
    actionId: string,
    pickerId: string,
  ): Promise<void> => {
    const writesBefore = m.writes.length
    const tasksBefore = m.tasks()
    const framesBefore = m.pane.frames().length
    sendAction(m.pane, actionId, undefined, pickerId)
    sendSelect(m.pane, 'occ-2', sheetPicker(m.pane)?.id ?? pickerId)
    await waitUntil('ordered stale action and select processed', () =>
      m.pane.frames().length > framesBefore && sheetProps(m.pane).selected === 'occ-2')
    assert.equal(sheetNode(m.pane, 'overlay'), undefined, `${base}: stale action opened no confirmation/edit page`)
    assert.equal(sheetNode(m.pane, 'editor'), undefined, `${base}: stale action opened no editor`)
    assert.equal(m.controller.view().mode, 'browse', `${base}: stale action kept Browse`)
    assert.equal(m.controller.view().selectedId, 'occ-2', `${base}: the fallback selection is B`)
    assert.equal(m.writes.length, writesBefore, `${base}: stale action wrote nothing`)
    assert.equal(m.tasks(), tasksBefore, `${base}: stale action created no writer task`)
  }
  const freshPositive = async (base: 'edit' | 'steer' | 'delete'): Promise<void> => {
    const action = sheetAction(m.pane, base)
    assert.ok(action !== undefined, `fresh ${base} action is painted`)
    const writesBefore = m.writes.length
    sendAction(m.pane, String(action.id), undefined, picker().id)
    if (base === 'steer') {
      await waitUntil('fresh B steer admitted', () => m.tasks() === 1)
      await m.drain()
      await waitUntil('fresh B steer settles', () => !m.controller.view().pending && m.controller.view().mode === 'browse')
      assert.deepEqual(m.writes.slice(writesBefore), [{ sessionId: 'session-a', id: 'occ-2', kind: 'steer' }])
      return
    }
    if (base === 'edit') {
      await waitUntil('fresh B edit page', () => sheetNode(m.pane, 'editor') !== undefined)
      assert.equal(m.controller.view().selectedId, 'occ-2')
      assert.equal(sheetNode(m.pane, 'overlay')?.p.head, 'Edit queued message')
      m.pane.key('\x1b')
      await waitUntil('back to Browse after edit cancel', () => sheetPicker(m.pane) !== undefined
        && sheetNode(m.pane, 'overlay') === undefined)
      assert.equal(m.writes.length, writesBefore)
      return
    }
    await waitUntil('fresh B delete confirmation', () => sheetNode(m.pane, 'overlay') !== undefined)
    assert.equal(m.controller.view().selectedId, 'occ-2')
    assert.equal(sheetNode(m.pane, 'overlay')?.p.head, 'Delete queued message')
    m.pane.key('\x1b')
    await waitUntil('back to Browse after delete cancel', () => sheetPicker(m.pane) !== undefined
      && sheetNode(m.pane, 'overlay') === undefined)
    assert.equal(m.writes.length, writesBefore)
  }

  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  await waitUntil('occ-1 selected initially', () => sheetProps(m.pane).selected === 'occ-1')

  // Pre-repaint: A vanishes from the authoritative reader; no render or user
  // selection has occurred, so the old A action token is still current.
  for (const base of ['edit', 'delete', 'steer'] as const) {
    await selectA()
    const stale = sheetAction(m.pane, base)
    assert.ok(stale !== undefined)
    const pickerId = picker().id
    items.splice(0, 1)
    await assertStaleNoTarget(base, String(stale.id), pickerId)
    await freshPositive(base)
  }

  // A passive projection repaint with the SAME semantic target keeps the token.
  await selectA()
  const tokenBeforePassive = sheetAction(m.pane, 'steer')?.id
  const framesBeforePassive = m.pane.frames().length
  m.renderer.display.setPendingInputPresentation({
    queued: [
      { id: 'occ-1', text: 'first queued', mode: 'followup' },
      { id: 'occ-2', text: 'second queued (dock text changed)', mode: 'followup' },
    ],
    tail: [],
    running: true,
  })
  await waitUntil('passive projection repaint changes the Dock row', () =>
    m.pane.frames().length > framesBeforePassive
    && wireNodes(m.pane).some(node => String(node.p['text'] ?? '').includes('dock text changed')))
  assert.equal(sheetAction(m.pane, 'steer')?.id, tokenBeforePassive)

  // After-background-repaint: A vanishes and the external projection commit
  // paints B under a fresh token before the old A action arrives.
  for (const base of ['edit', 'delete', 'steer'] as const) {
    await selectA()
    const stale = sheetAction(m.pane, base)
    assert.ok(stale !== undefined)
    const pickerId = picker().id
    items.splice(0, 1)
    const framesBefore = m.pane.frames().length
    commitProjection()
    await waitUntil('background repaint paints B with a fresh token', () =>
      m.pane.frames().length > framesBefore
      && sheetProps(m.pane).selected === 'occ-2'
      && sheetAction(m.pane, base)?.id !== stale.id)
    await assertStaleNoTarget(base, String(stale.id), pickerId)
    await freshPositive(base)
  }
})

test('native Queue: raw input never selects an unseen arrival or vanished occurrence before render', async (t) => {
  const items: PendingInputItem[] = []
  const m = await mounted(t, items)
  const picker = (): WireNode => {
    const node = sheetPicker(m.pane)
    assert.ok(node !== undefined, 'the Browse picker is mounted')
    return node
  }
  m.controller.open()
  await waitUntil('empty Browse sheet', () => sheetPicker(m.pane) !== undefined && sheetProps(m.pane).selected === '')
  assert.equal(m.controller.view().selectedId, undefined)

  // Empty→arrival before repaint: raw S must not auto-select and steer unseen B.
  items.push(queued('unseen-B', [{ type: 'text', text: 'new' }]))
  const framesBeforeArrival = m.pane.frames().length
  m.pane.key('s')
  await waitUntil('empty arrival refusal rendered', () => m.pane.frames().length > framesBeforeArrival)
  assert.equal(sheetProps(m.pane).message, 'Select a queued message')
  assert.deepEqual(m.writes, [])
  assert.equal(m.tasks(), 0)
  // Normal render fallback now publishes B selected; fresh raw S steers B.
  await waitUntil('render fallback paints unseen-B selected', () => sheetProps(m.pane).selected === 'unseen-B')
  m.pane.key('s')
  await waitUntil('fresh selected B steer admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('fresh selected B steer settles', () => !m.controller.view().pending && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes, [{ sessionId: 'session-a', id: 'unseen-B', kind: 'steer' }])

  // Painted A vanishes before repaint: raw S must refuse A rather than steer B.
  items.splice(0, items.length,
    queued('occ-a', [{ type: 'text', text: 'A' }]),
    queued('occ-b', [{ type: 'text', text: 'B' }]))
  sendSelect(m.pane, 'occ-a', picker().id)
  await waitUntil('A selected', () => sheetProps(m.pane).selected === 'occ-a')
  items.splice(0, 1)
  const framesBeforeVanished = m.pane.frames().length
  m.pane.key('s')
  await waitUntil('vanished A raw S refusal rendered', () => m.pane.frames().length > framesBeforeVanished)
  assert.equal(sheetProps(m.pane).message, 'This message is no longer queued')
  assert.equal(m.writes.length, 1, 'vanished A raw S did not steer B')
  assert.equal(m.tasks(), 0)
  await waitUntil('render fallback paints occ-b selected', () => sheetProps(m.pane).selected === 'occ-b')
  m.pane.key('s')
  await waitUntil('fresh occ-b steer admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('fresh occ-b steer settles', () => !m.controller.view().pending && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes.slice(1), [{ sessionId: 'session-a', id: 'occ-b', kind: 'steer' }])

  // Rapid explicit Down→S before repaint intentionally steers the newly selected row.
  items.push(queued('occ-c', [{ type: 'text', text: 'C' }]))
  m.pane.key('\x1b[B')
  m.pane.key('s')
  await waitUntil('rapid Down→S steer admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('rapid Down→S steer settles', () => !m.controller.view().pending && m.controller.view().mode === 'browse')
  assert.deepEqual(m.writes.slice(2), [{ sessionId: 'session-a', id: 'occ-c', kind: 'steer' }])
})

test('native Queue: native actions keep an unpainted absence distinct from the current target', async (t) => {
  const items: PendingInputItem[] = []
  const m = await mounted(t, items)
  const picker = (): WireNode => {
    const node = sheetPicker(m.pane)
    assert.ok(node !== undefined, 'the Browse picker is mounted')
    return node
  }
  const openEmpty = async (): Promise<void> => {
    m.controller.open()
    await waitUntil('empty Browse sheet', () => sheetPicker(m.pane) !== undefined && sheetProps(m.pane).selected === '')
    assert.equal(m.controller.view().selectedId, undefined)
  }

  await openEmpty()
  const emptyEdit = sheetAction(m.pane, 'edit')
  const emptySteer = sheetAction(m.pane, 'steer')
  assert.ok(emptyEdit !== undefined && emptySteer !== undefined)
  assert.equal(emptyEdit.disabled, 'Select a queued message')
  assert.equal(emptySteer.disabled, 'Select a queued message')
  const emptyPickerId = picker().id
  items.push(queued('unseen-B', [{ type: 'text', text: 'new' }]))

  // Edit with no painted target stays inert; a native Steer refusal then paints B.
  const framesBeforeEdit = m.pane.frames().length
  sendAction(m.pane, String(emptyEdit.id), undefined, emptyPickerId)
  const framesBeforeSteer = m.pane.frames().length
  sendAction(m.pane, String(emptySteer.id), undefined, emptyPickerId)
  await waitUntil('native no-target steer refusal rendered', () => m.pane.frames().length > framesBeforeSteer)
  assert.equal(sheetProps(m.pane).message, 'Select a queued message')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'no-target Edit opened no page')
  assert.equal(sheetNode(m.pane, 'editor'), undefined)
  assert.deepEqual(m.writes, [])
  assert.equal(m.tasks(), 0)
  assert.equal(m.pane.frames().length > framesBeforeEdit, true)
  await waitUntil('render fallback paints unseen-B selected', () => sheetProps(m.pane).selected === 'unseen-B')

  // Close, return to an empty projection, then prove native Delete also refuses
  // empty absence before a fresh selected-B Delete opens its confirmation.
  m.pane.key('\x1b')
  await waitUntil('empty Browse closed', () => sheetPicker(m.pane) === undefined)
  items.splice(0, items.length)
  await openEmpty()
  const emptyDelete = sheetAction(m.pane, 'delete')
  assert.ok(emptyDelete !== undefined)
  assert.equal(emptyDelete.disabled, 'Select a queued message')
  const secondEmptyPickerId = picker().id
  items.push(queued('unseen-C', [{ type: 'text', text: 'next' }]))
  const framesBeforeDelete = m.pane.frames().length
  sendAction(m.pane, String(emptyDelete.id), undefined, secondEmptyPickerId)
  await waitUntil('native no-target delete refusal rendered', () => m.pane.frames().length > framesBeforeDelete)
  assert.equal(sheetProps(m.pane).message, 'Select a queued message')
  assert.equal(sheetNode(m.pane, 'overlay'), undefined, 'no-target Delete opened no confirmation')
  assert.deepEqual(m.writes, [])
  await waitUntil('render fallback paints unseen-C selected', () => sheetProps(m.pane).selected === 'unseen-C')
  clickAction(m.pane, 'delete')
  await waitUntil('fresh selected C delete confirmation', () => sheetNode(m.pane, 'overlay') !== undefined)
  assert.equal(m.controller.view().selectedId, 'unseen-C')
  assert.equal(sheetNode(m.pane, 'overlay')?.p.head, 'Delete queued message')
  assert.deepEqual(m.writes, [])
})

test('native Queue: raw S types into the Edit draft instead of steering and Ctrl+S still saves', async (t) => {
  const m = await mounted(t, [TEXT_ONE])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  clickAction(m.pane, 'edit')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'editor') !== undefined)
  m.pane.key('s')
  await waitUntil('S typed into the draft', () => m.controller.view().draft === 'first queueds')
  assert.deepEqual(m.writes, [], 'typing S in Edit never steers')
  m.pane.key('\u0013')
  await waitUntil('the edit write admitted', () => m.tasks() === 1)
  await m.drain()
  assert.deepEqual(m.writes, [{
    sessionId: 'session-a',
    id: 'occ-1',
    kind: 'edit',
    content: [{ type: 'text', text: 'first queueds' }],
  }])
})

test('native Queue: attachment badges name images, files and mixed attachments', async (t) => {
  const m = await mounted(t, [
    queued('img', [{ type: 'image', attachment: { attachmentId: 'i1', mediaType: 'image/png', name: 'shot.png' } }]),
    queued('file', [{ type: 'file', attachment: { attachmentId: 'f1', name: 'report.pdf', bytes: 12 } }]),
    queued('mixed', [
      { type: 'file', attachment: { attachmentId: 'f2', name: 'a.bin', bytes: 1 } },
      { type: 'image', attachment: { attachmentId: 'i2', mediaType: 'image/png', name: 'b.png' } },
    ]),
  ])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const items = (sheetProps(m.pane).items ?? []) as Array<{ id: string; badges?: Array<{ text: string }> }>
  const badge = (id: string): string | undefined => items.find(item => item.id === id)?.badges?.[0]?.text
  assert.equal(badge('img'), '1 image')
  assert.equal(badge('file'), '1 file')
  assert.equal(badge('mixed'), '2 attachments')
})

test('native Queue: Host control sequences never reach picker/confirm/editor text', async (t) => {
  const evil = 'hello\u001b[2J world\u001b]52;c;ZXZpbA==\u0007'
  const m = await mounted(t, [queued('evil', [{ type: 'text', text: evil }])])
  m.controller.open()
  await waitUntil('the Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const texts = JSON.stringify(sheetProps(m.pane).items)
  assert.ok(texts.includes('hello') && texts.includes('world'), 'the actual picker item retains readable text')
  assert.equal(texts.includes('\\u001b'), false, 'the serialized picker never carries an escape')
  assert.equal(texts.includes(']52;'), false, 'the picker never carries OSC 52')
  m.pane.key('d')
  await waitUntil('the Delete confirmation', () => sheetNode(m.pane, 'overlay') !== undefined)
  const confirm = sheetNodes(m.pane).map(node => String(node.p.text ?? '')).join('\n')
  assert.equal(confirm.includes('\u001b[2J'), false, 'the confirmation never carries the raw text')
  m.controller.cancelBack()
  m.controller.startEdit('evil')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'editor') !== undefined)
  const editorText = String(sheetNode(m.pane, 'editor')?.p.text ?? '')
  assert.equal(editorText.includes('\u001b[2J'), false, 'the editor display never carries the Host CSI clear')
  assert.equal(m.controller.view().draft, evil, 'the controller keeps the RAW draft')
})

test('native Queue: a REAL bracketed paste is safe in every committed editor frame', async (t) => {
  const m = await mounted(t, [TEXT_ONE])
  m.controller.open()
  m.controller.startEdit('occ-1')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'editor') !== undefined)
  const before = m.pane.frames().length
  m.pane.key('\u001b[200~pasted\u001b[2J \u001b]52;c;ZXZpbA==\u0007 text\u001b[201~')
  await waitUntil('the pasted text reaches the draft', () => m.controller.view().draft?.includes('pasted') === true)
  await waitUntil('the pasted text reaches the committed editor', () => String(sheetNode(m.pane, 'editor')?.p.text).includes('pasted'))
  assert.doesNotMatch(m.controller.view().draft ?? '', /[\x1b\x07]/u, 'the paste does not store terminal controls')
  const perFrame = wireTextPerFrame(m.pane).slice(before)
  assert.ok(perFrame.length > 0, 'the paste committed at least one frame')
  for (const texts of perFrame) {
    const all = texts.join('\n')
    assert.equal(all.includes('\u001b[2J'), false, 'no committed frame carries the pasted CSI clear')
    assert.equal(all.includes(']52;'), false, 'no committed frame carries the pasted OSC 52')
  }
})

test('native Queue: a ctrl++ effective open chord matches the + base key', () => {
  const presenter = new TspQueueManager({
    controller: {} as QueueManagerController,
    render: () => {},
    canInteract: () => true,
    queueOpenKeys: () => ['ctrl++'],
    notify: () => {},
  })
  assert.equal(presenter.matchesOpenKey({ name: '+', ctrl: true, alt: false, shift: false, meta: false }), true)
  assert.equal(presenter.matchesOpenKey({ name: 'i', ctrl: false, alt: true, shift: false, meta: false }), false)
})

// ── Stopped queue recovery (`Resume [R]`) ───────────────────────────────────

test('native Queue: an idle stopped queue offers Resume [R] without enabling Steer and resumes by action or raw R', async (t) => {
  const m = await mounted(t, [TEXT_ONE, TEXT_TWO], ['alt+i'], () => false)
  m.controller.open()
  await waitUntil('the idle Browse sheet', () => sheetPicker(m.pane) !== undefined)
  assert.deepEqual(actionBases(m.pane), ['edit', 'steer', 'resume', 'delete', 'close'],
    'Resume is inserted between Steer and Delete only while the stopped queue is resumable')
  const resume = sheetAction(m.pane, 'resume')
  assert.match(String(resume?.id), /^resume#\d+$/, 'the Resume action carries the frame revision')
  assert.equal(resume?.label, 'Resume')
  assert.deepEqual(resume?.keys, ['R'])
  assert.equal(resume?.disabled, undefined)
  assert.equal(sheetAction(m.pane, 'steer')?.disabled, 'Steering requires a running session',
    'the idle Steer entry keeps its disabled reason')

  sendAction(m.pane, String(resume!.id), undefined, sheetPicker(m.pane)!.id)
  await waitUntil('the Resume action admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('the Resume admission rendered', () => sheetProps(m.pane).message === 'Queue resume requested')
  assert.deepEqual(m.resumes, ['session-a'])
  assert.equal(m.controller.view().notice?.kind, 'info')

  const framesBeforeKey = m.pane.frames().length
  m.pane.key('r')
  await waitUntil('the raw R Resume admitted', () => m.tasks() === 1)
  await m.drain()
  await waitUntil('the raw R Resume rendered', () =>
    m.resumes.length === 2 && m.pane.frames().length > framesBeforeKey
    && sheetProps(m.pane).message === 'Queue resume requested')
  assert.deepEqual(m.resumes, ['session-a', 'session-a'])
  assert.deepEqual(m.writes, [])
})

test('native Queue: a pending resume disables the resume action and refuses a duplicate while in flight', async (t) => {
  const m = await mounted(t, [TEXT_ONE], ['alt+i'], () => false)
  m.controller.open()
  await waitUntil('the idle Browse sheet', () => sheetPicker(m.pane) !== undefined)
  const write = m.holdNextWrite()
  m.pane.key('r')
  await write.started
  await waitUntil('pending Resume frame', () =>
    m.controller.view().pending && m.tasks() === 1
    && sheetAction(m.pane, 'resume')?.disabled === 'A queue write is in progress')
  const pendingResume = sheetAction(m.pane, 'resume')
  assert.ok(pendingResume !== undefined)
  assert.match(String(pendingResume.id), /^resume#\d+$/)
  assert.equal(pendingResume.disabled, 'A queue write is in progress')
  assert.equal(pendingResume.label, 'Resume')

  sendAction(m.pane, String(pendingResume.id), undefined, sheetPicker(m.pane)!.id)
  await waitUntil('the pending native refusal rendered', () =>
    sheetProps(m.pane).message === 'A queue write is in progress')
  assert.equal(m.tasks(), 1)
  assert.deepEqual(m.resumes, ['session-a'])

  const framesBeforeKey = m.pane.frames().length
  m.pane.key('r')
  await waitUntil('the pending raw R refusal rendered', () =>
    m.pane.frames().length > framesBeforeKey && sheetProps(m.pane).message === 'A queue write is in progress')
  assert.equal(m.tasks(), 1, 'a pending raw R creates no second writer task')
  assert.deepEqual(m.resumes, ['session-a'], 'a pending raw R dispatches no second wake')

  write.release()
  await m.drain()
  await waitUntil('the pending resume settled', () => !m.controller.view().pending)
})

test('native Queue: raw R types into the Edit draft instead of resuming', async (t) => {
  const m = await mounted(t, [TEXT_ONE], ['alt+i'], () => false)
  m.controller.open()
  await waitUntil('the idle Browse sheet', () => sheetPicker(m.pane) !== undefined)
  clickAction(m.pane, 'edit')
  await waitUntil('the Edit page', () => sheetNode(m.pane, 'editor') !== undefined)
  m.pane.key('r')
  await waitUntil('R typed into the draft', () => m.controller.view().draft === 'first queuedr')
  assert.deepEqual(m.resumes, [], 'typing R in Edit never wakes the queue')
  assert.equal(m.tasks(), 0)
  assert.deepEqual(m.writes, [])
})

test('native Queue: a selection-suppressed count drop re-tokenizes the frame and refuses the old Resume action', async (t) => {
  const items: PendingInputItem[] = [TEXT_ONE]
  const m = await mounted(t, items, ['alt+i'], () => false)
  m.controller.open({ initialItemId: 'gone' })
  await waitUntil('the selection-suppressed Browse sheet', () =>
    sheetPicker(m.pane) !== undefined && sheetProps(m.pane).selected === '')
  assert.equal(m.controller.view().selectedId, undefined)
  assert.equal(m.controller.view().canResume, true)
  const oldResume = sheetAction(m.pane, 'resume')
  const oldEdit = sheetAction(m.pane, 'edit')
  assert.ok(oldResume !== undefined && oldEdit !== undefined)
  const oldToken = String(oldResume.id)

  items.splice(0, items.length)
  const framesBefore = m.pane.frames().length
  m.renderer.display.setPendingInputPresentation({ queued: [], tail: [], running: false })
  await waitUntil('the empty idle frame repainted with a fresh token', () =>
    m.pane.frames().length > framesBefore
    && sheetAction(m.pane, 'resume') === undefined
    && sheetAction(m.pane, 'edit')?.id !== oldEdit.id)
  assert.equal(m.controller.view().canResume, false)
  assert.match(String(sheetAction(m.pane, 'edit')?.id), /^edit#\d+$/)

  sendAction(m.pane, oldToken, undefined, sheetPicker(m.pane)!.id)
  await waitUntil('the stale Resume action refused without a wake', () => m.controller.view().mode === 'browse')
  assert.deepEqual(m.resumes, [], 'the old resume#N token cannot act after canResume flipped false')
  assert.equal(m.tasks(), 0)
  assert.deepEqual(m.writes, [])
})

test('native Queue: a running queue has no Resume action and raw R states it is already running', async (t) => {
  const m = await mounted(t, [TEXT_ONE], ['alt+i'], () => true)
  m.controller.open()
  await waitUntil('the running Browse sheet', () => sheetPicker(m.pane) !== undefined)
  assert.deepEqual(actionBases(m.pane), ['edit', 'steer', 'delete', 'close'])
  assert.equal(sheetAction(m.pane, 'resume'), undefined)
  const framesBefore = m.pane.frames().length
  m.pane.key('r')
  await waitUntil('the already-running refusal rendered', () =>
    m.pane.frames().length > framesBefore && sheetProps(m.pane).message === 'Session is already running')
  assert.deepEqual(m.resumes, [])
  assert.equal(m.tasks(), 0)
})

test('native Queue: the TSP Dock idle hint names Queue when the manager presentation is mounted', async (t) => {
  const m = await mounted(t, [TEXT_ONE], ['alt+i'], () => false)
  await waitUntil('the parked queue hint', () =>
    wireNodes(m.pane).some(node => node.id === 'dock.queue-parked-hint'))
  const hint = wireNodes(m.pane).find(node => node.id === 'dock.queue-parked-hint')
  assert.equal(hint?.p.text, 'waiting for the next prompt — open Queue to resume or send a message')
})
