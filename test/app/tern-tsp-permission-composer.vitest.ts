/**
 * Quiet Composer permission menu over the real SDK and scripted tty.
 * The observed sink is the renderer's permission intent, not a Host write.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { connect } from '@stencil-hq/tern'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { emptyStatusSnapshot, type StatusSnapshot, type StatusSnapshotReader } from '../../src/domain/status/types.ts'
import { createRemoteHistorySeat } from '../../src/runtime/history-search-seat.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type { RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import { wireNodes, type WireNode } from '../support/tsp-picker-wire.ts'

interface Calls {
  selects: string[]
  cancels: number
  modelEntries: string[]
  quickEntries: string[]
}
interface Mounted {
  readonly pane: TspPane
  readonly renderer: TspRenderer
  readonly calls: Calls
  commitStatus(snapshot: StatusSnapshot): Promise<void>
  dispose(): Promise<void>
}

function permissionSnapshot(id: string, label = id, matched = true): StatusSnapshot {
  const base = emptyStatusSnapshot()
  return { ...base, access: { permissionPreset: { id, label, matched } } } as StatusSnapshot
}

async function mountPermissionComposer(t: TestContext, options: {
  readonly roster?: readonly string[]
  /** TSP-7 PR-G: advertise the kinds the composer's combined Model·Effort
   *  quick menu needs, so the two composer menus can be exercised together. */
  readonly modelQuick?: boolean
  /** TSP I-E: bind the real History seat, so the Permission control can be
   *  exercised while ANOTHER owner holds the composer seat. */
  readonly historySearch?: boolean
} = {}): Promise<Mounted> {
  const pane = installTspPane({
    composerActions: true,
    ...(options.modelQuick === true ? { modelPicker: true, modelQuick: true } : {}),
    ...(options.historySearch === true ? { historySearch: true } : {}),
  })
  let session: Awaited<ReturnType<typeof connect>> = null
  let acquired: TspRenderer | undefined
  let disposal: Promise<void> | undefined
  const dispose = () => disposal ??= (async () => {
    try {
      if (acquired !== undefined) await acquired.dispose()
      else await session?.close()
    } finally {
      pane.restore()
    }
  })()
  t.onTestFinished(dispose)
  session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session)
  const renderer = acquired = mountTspRenderer(session, {
    copyVisual: async () => false,
    requestExit() {},
    onFatal: (error) => assert.fail(String(error)),
  })
  const calls: Calls = {
    selects: [],
    cancels: 0,
    modelEntries: [],
    quickEntries: [],
  }
  const roster = options.roster ?? ['read-only', 'workspace-write', 'danger-full-access']
  renderer.bindInput({
    exit() {},
    cancel: () => { calls.cancels += 1 },
    submit() {},
    steer() {},
    pasteMedia() {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true, shouldRememberInput: () => true,
    noteUserInput() {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker: entry => { calls.modelEntries.push(entry) },
    openModelQuick: () => { calls.quickEntries.push('quick') },
    openSessionBrowser: () => {},
    sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
    permissionOptions: () => roster,
    selectPermission: id => { calls.selects.push(id) },
  })
  let current = permissionSnapshot('workspace-write', 'Workspace Write')
  const reader: StatusSnapshotReader = { snapshot: () => current }
  renderer.bindStatusReader(reader)
  if (options.historySearch === true) {
    const scope: RemoteHistoryOpenScope = {
      initialScope: 'session',
      directory: () => ({ available: false, reason: 'directory-unavailable' }),
      isCurrent: () => true,
      subscribe: () => () => {},
      dispose: () => {},
    }
    const read: HistorySearchReadPort = {
      search: async () => ({ kind: 'ready', generation: 'permission-composer', items: [], nextCursor: null }),
      readText: async () => ({ kind: 'unavailable', reason: 'not-found' }),
      readSessionRecall: async (request) => ({ kind: 'ready', sessionId: request.sessionId, items: [] }),
    }
    const diag: Diag = {
      debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
    }
    renderer.bindHistorySearch({
      captureScope: () => ({ sessionId: 'ses_a', isCurrent: () => true, remote: scope }),
      read,
      diag,
      createRemoteSeat: createRemoteHistorySeat,
    })
  }
  const mounted: Mounted = {
    pane,
    renderer,
    calls,
    async commitStatus(snapshot) {
      const before = pane.frameCount()
      current = snapshot
      renderer.display.commitDisplaySubject({}, {}, undefined)
      await waitUntil('the status committed', () => pane.frameCount() > before && textOf(pane, permissionTrigger(pane)).includes(snapshot.access.permissionPreset!.label))
    },
    dispose,
  }
  await mounted.commitStatus(current)
  return mounted
}

function buttonsOfKind(pane: TspPane, fragment: string): WireNode[] {
  return wireNodes(pane).filter(node => node.k === 'el' && String(node.id).includes(fragment))
}

function permissionTrigger(pane: TspPane): WireNode {
  const node = buttonsOfKind(pane, '.composer-permission-s').find(candidate => !String(candidate.id).includes('option'))
  assert.ok(node, 'the permission trigger is on the wire')
  return node
}

function permissionOptions(pane: TspPane, epoch?: number): WireNode[] {
  return buttonsOfKind(pane, '.composer-permission-option-')
    .filter(node => epoch === undefined || String(node.id).includes(`-${epoch}-`))
}

function click(pane: TspPane, node: WireNode): void {
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: node.id, act: 'click' })
}

function textOf(pane: TspPane, node: WireNode | undefined): string {
  if (node === undefined) return ''
  const nodes = wireNodes(pane)
  const live = nodes.find(candidate => candidate.id === node.id) ?? node
  const text = live.p['text']
  if (typeof text === 'string') return text
  return (live.c ?? []).map(child => {
    const liveChild = nodes.find(candidate => candidate.id === child.id) ?? child
    return String(liveChild.p['text'] ?? '')
  }).join('')
}

test('permission menu: the trigger reads the committed label and the menu offers the three standard presets in order', async (t) => {
  const m = await mountPermissionComposer(t)
  const { pane } = m
  assert.ok(textOf(pane, permissionTrigger(pane)).includes('Workspace Write'), textOf(pane, permissionTrigger(pane)))
  assert.ok(!wireNodes(pane).some(node => node.k === 'seg' && node.p['key'] === 'status-r1-permission'),
    'the capable composer replaces the default footer placement')
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  const options = permissionOptions(pane)
  assert.deepEqual(options.map(node => textOf(pane, node)), ['Read Only', 'Workspace Write ✓', 'Full Access'], 'the fixed three-row order with the current preselected')
  const current = options.filter(node => (node.p['attrs'] as Record<string, unknown> | undefined)?.['data-current'] === 'true')
  assert.equal(current.length, 1)
  assert.equal(textOf(pane, current[0]), 'Workspace Write ✓')
  const highlighted = options.filter(node => (node.p['attrs'] as Record<string, unknown> | undefined)?.['data-highlight'] === 'true')
  assert.equal(highlighted.length, 1)
  assert.equal(textOf(pane, highlighted[0]), 'Workspace Write ✓',
    'the keyboard highlight starts on the current preset and is a separate visual layer from the ✓')
  // Selecting the already-current preset closes the menu and never writes.
  click(pane, current[0]!)
  await waitUntil('current selection closed menu', () => permissionOptions(pane).length === 0)
  assert.deepEqual(m.calls.selects, [])
})

test('permission select: another preset closes first, dispatches exactly once, and never optimistically rewrites the label', async (t) => {
  const m = await mountPermissionComposer(t)
  const { pane } = m
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  const full = permissionOptions(pane).find(node => textOf(pane, node).startsWith('Full Access'))
  assert.ok(full)
  click(pane, full!)
  click(pane, full!) // the same admitted expansion must never dispatch twice
  await waitUntil('one permission select', () => m.calls.selects.length === 1)
  assert.deepEqual(m.calls.selects, ['danger-full-access'], 'the exact catalog id is dispatched, never the GUI label')
  await waitUntil('menu closed', () => permissionOptions(pane).length === 0)
  assert.ok(textOf(pane, permissionTrigger(pane)).includes('Workspace Write'), 'the trigger still shows the committed projection')
  await m.commitStatus(permissionSnapshot('danger-full-access', 'Full Access'))
  assert.ok(textOf(pane, permissionTrigger(pane)).includes('Full Access'))
  assert.deepEqual(m.calls.selects, ['danger-full-access'])
})

test('permission menu: only catalog-present standard presets render; an empty roster paints a read-only trigger', async (t) => {
  const m = await mountPermissionComposer(t, { roster: ['read-only', 'danger-full-access'] })
  const { pane } = m
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  assert.deepEqual(permissionOptions(pane).map(node => textOf(pane, node)), ['Read Only', 'Full Access'], 'absent catalog ids are never fabricated')
  click(pane, permissionTrigger(pane))
  await waitUntil('menu closed', () => permissionOptions(pane).length === 0)
  await m.commitStatus(permissionSnapshot('auto', 'Auto', false))
  const unmatched = permissionTrigger(pane)
  assert.equal((unmatched.p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'], 'true')
  click(pane, unmatched)
  await waitFixedSlice(80) // reason: a disabled click owes no frame; bounded absence
  assert.equal(permissionOptions(pane).length, 0)
  assert.deepEqual(m.calls.selects, [])
  await m.dispose()

  const empty = await mountPermissionComposer(t, { roster: [] })
  const emptyTrigger = permissionTrigger(empty.pane)
  assert.equal((emptyTrigger.p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'], 'true',
    'no catalog options => the trigger is the documented read-only state')
  click(empty.pane, emptyTrigger)
  await waitFixedSlice(80) // reason: a disabled click owes no frame; bounded absence observation
  assert.equal(permissionOptions(empty.pane).length, 0, 'an empty catalog never opens an active menu')
  assert.deepEqual(empty.calls.selects, [])
})

test('permission menu: an old expansion identity can never dispatch after close/reopen', async (t) => {
  const m = await mountPermissionComposer(t)
  const { pane } = m
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  const oldOption = permissionOptions(pane).find(node => textOf(pane, node).startsWith('Full Access'))
  assert.ok(oldOption)
  click(pane, permissionTrigger(pane)) // close
  await waitUntil('old menu closed', () => permissionOptions(pane).length === 0)
  click(pane, permissionTrigger(pane)) // reopen => a NEW menuEpoch
  await waitUntil('new menu opened', () => permissionOptions(pane).length === 3)
  const currentFullAccess = permissionOptions(pane).find(node => textOf(pane, node).startsWith('Full Access'))!
  assert.notEqual(currentFullAccess.id, oldOption!.id)
  const fresh = permissionOptions(pane).find(node => textOf(pane, node).startsWith('Read Only'))!
  click(pane, oldOption!) // a stale node id from the previous expansion
  click(pane, fresh)
  await waitUntil('fresh option accepted', () => m.calls.selects.length === 1 && permissionOptions(pane).length === 0)
  assert.deepEqual(m.calls.selects, ['read-only'], 'only the current, distinct option writes')
})

test('permission menu: hydration closes it, and a stale option then cannot act', async (t) => {
  const m = await mountPermissionComposer(t)
  const { pane } = m
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  const staleOption = permissionOptions(pane).find(node => textOf(pane, node).startsWith('Read Only'))
  assert.ok(staleOption)
  m.renderer.display.beginSessionHydration()
  await waitUntil('hydration retired menu', () => permissionOptions(pane).length === 0)
  click(pane, staleOption!)
  await waitFixedSlice(80) // reason: stale click during hydration owes no frame; bounded absence observation
  assert.deepEqual(m.calls.selects, [])
})

test('permission menu keyboard: Esc closes only the menu; Down+Enter chooses; Ctrl+C stays the cancel owner', async (t) => {
  const m = await mountPermissionComposer(t)
  const { pane } = m
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  pane.key('\u001b') // Esc
  await waitUntil('escape closed menu', () => permissionOptions(pane).length === 0)
  assert.equal(m.calls.cancels, 0, 'Esc never cancels the agent while the menu was open')

  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  pane.key('\u001b[B') // Down: the highlight starts on the current preset; move to Full Access
  await waitUntil('Full Access highlighted', () => permissionOptions(pane).some(node => textOf(pane, node) === 'Full Access' && (node.p['attrs'] as Record<string, unknown> | undefined)?.['data-highlight'] === 'true'))
  const afterDown = permissionOptions(pane)
  const highlightedAfterDown = afterDown.filter(node => (node.p['attrs'] as Record<string, unknown> | undefined)?.['data-highlight'] === 'true')
  assert.equal(highlightedAfterDown.length, 1)
  assert.equal(textOf(pane, highlightedAfterDown[0]), 'Full Access',
    'Down moves the visible keyboard highlight to Full Access')
  assert.ok(afterDown.some(node => (node.p['attrs'] as Record<string, unknown> | undefined)?.['data-current'] === 'true'
    && textOf(pane, node) === 'Workspace Write ✓'), 'the committed current ✓ stays independent')
  pane.key('\r')
  await waitUntil('Down+Enter chooses the next standard preset', () => m.calls.selects.length === 1)
  assert.deepEqual(m.calls.selects, ['danger-full-access'])
  assert.equal(m.calls.cancels, 0, 'Enter never cancels')

  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  pane.key('\u0003') // Ctrl+C
  await waitUntil('cancel delivered and menu closed', () => m.calls.cancels === 1 && permissionOptions(pane).length === 0)
  assert.equal(m.calls.cancels, 1, 'Ctrl+C still reaches the original cancel owner')
})

test('permission menu: a disposed renderer never dispatches a late option click', async (t) => {
  const m = await mountPermissionComposer(t)
  const { pane } = m
  click(pane, permissionTrigger(pane))
  await waitUntil('menu opened', () => permissionOptions(pane).length > 0)
  const option = permissionOptions(pane).find(node => textOf(pane, node).startsWith('Full Access'))
  assert.ok(option)
  await m.dispose()
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: option!.id, act: 'click' })
  await waitFixedSlice(80) // reason: a disposed renderer owes no frame; bounded late-event absence observation
  assert.deepEqual(m.calls.selects, [])
})

// TSP-7 PR-G: the two composer menus are mutually exclusive, and the quick
// menu's keys never leak into the Permission menu's keyboard route.
test('permission menu: the History seat owning the composer refuses both the open and the write', async (t) => {
  // The Permission control is a COMPOSER control, so while the History
  // card owns that seat it must neither open nor select. The projection already
  // painted it disabled; a click that still reached `selectPermission` behind
  // the card would be a business write the user cannot see and a second owner
  // of the seat the plan froze to one card.
  const mounted = await mountPermissionComposer(t, { historySearch: true })
  const { pane, calls } = mounted
  // Positive control: with the composer owning its seat the same click works.
  click(pane, permissionTrigger(pane))
  await waitUntil('the permission menu opened', () => permissionOptions(pane).length > 0)
  const option = permissionOptions(pane)[0]!
  click(pane, option)
  await waitUntil('the preset write landed', () => calls.selects.length === 1)
  const selectsBefore = calls.selects.length

  // Open the History card, then repeat both gestures.
  pane.key('\u0012')
  await waitUntil('the history card opened', () => wireNodes(pane).some(node => /history-card-\d+$/.test(String(node.id))))
  assert.equal((permissionTrigger(pane).p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'], 'true')
  click(pane, permissionTrigger(pane))
  await waitFixedSlice(80) // reason: a refused gesture owes no frame; bounded absence before the next control
  assert.equal(permissionOptions(pane).length, 0, 'no menu opened behind the card')
  assert.equal(calls.selects.length, selectsBefore, 'and no preset was selected')
  // A stale option cell from before the card cannot write either.
  click(pane, option)
  await waitFixedSlice(80) // reason: a retired click owes no frame; bounded absence before the fresh control
  assert.equal(calls.selects.length, selectsBefore, 'a stale option click writes nothing')

  // Once the card is gone the control behaves exactly as before.
  pane.key('\u001b')
  await waitUntil('the card closed', () => !wireNodes(pane).some(node => /history-card-\d+$/.test(String(node.id))))
  click(pane, permissionTrigger(pane))
  await waitUntil('the menu works again after the seat is released', () => permissionOptions(pane).length > 0)
  click(pane, permissionOptions(pane).find(node => textOf(pane, node).startsWith('Full Access'))!)
  await waitUntil('fresh permission intent after History closes', () => calls.selects.length === selectsBefore + 1)
  assert.deepEqual(calls.selects, ['read-only', 'danger-full-access'])
})

test('permission menu and the model quick menu are never both expanded', async (t) => {
  const m = await mountPermissionComposer(t, { modelQuick: true })
  const { pane, calls } = m

  // Open the model quick menu through the renderer's own presentation seam —
  // the same call the registered `/model` command makes for a live subject.
  const presentation = m.renderer.modelPresentation
  assert.ok(presentation?.openQuick, 'the pane negotiated the quick presentation')
  presentation!.openQuick!({
    subject: { sessionless: false },
    entry: 'models',
    isCurrent: () => true,
    retry() {},
    apply: () => 'committed',
    runOwned: (_label, task, ownedOptions) => {
      void Promise.resolve().then(task).then(ownedOptions.onResult, ownedOptions.onError)
    },
  })
  await waitUntil('the quick menu mounted', () => buttonsOfKind(pane, '.composer-quick-menu').length > 0)
  // Opening Permission revokes it in the same synchronous step.
  click(pane, permissionTrigger(pane))
  await waitUntil('the permission menu opened', () => permissionOptions(pane).length === 3)
  assert.equal(buttonsOfKind(pane, '.composer-quick-menu').length, 0,
    'the quick menu is retired before the permission frame paints')
  // Escape closes only the open Permission menu; the Agent is never cancelled.
  pane.key('\u001b')
  await waitUntil('escape closed menu', () => permissionOptions(pane).length === 0)
  assert.equal(m.calls.cancels, 0, 'closing a composer menu is never an Agent cancel')
  // Ctrl+C still reaches its original owner exactly once.
  pane.key('\u0003')
  await waitUntil('cancel delivered', () => m.calls.cancels === 1)
  assert.equal(m.calls.cancels, 1, 'Ctrl+C reached the cancel owner')
  assert.deepEqual(calls.selects, [], 'no permission write was dispatched by the menu keys')
})
