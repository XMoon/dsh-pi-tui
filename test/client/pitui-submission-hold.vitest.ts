/** Native PiTui submission-hold and process-recall adapter journeys. */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { TuiApp, type OwnedRunner } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function ownedTaskEntry(): OwnedRunner {
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  return (label, task, options) => {
    runOwned(label, task, { ...options, diag })
  }
}

interface HoldMount {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly submitted: Array<{ text: string; request: string }>
  readonly steered: string[]
  readonly draftsAtSubmit: string[]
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
    draftsAtSubmit: [],
    admissions,
    admit: () => 'legacy',
  }
  const app = new TuiApp(vt, {
    onSubmit: (text, request) => {
      submitted.push({ text, request })
      mount.draftsAtSubmit.push(mount.app.getDraft())
    },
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
  h.app.insertIntoEditor(' UNSENT')
  h.app.setEditorText('replacement')
  assert.equal(h.app.getDraft(), 'held prompt', 'programmatic writers are fenced too')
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

test('PR2: a legacy verdict keeps the pre-PR2 clear-then-submit ordering', async () => {
  const h = startHoldApp()
  await typeHold(h.vt, '/status')
  await typeHold(h.vt, '\r')
  assert.deepEqual(h.submitted, [{ text: '/status', request: 'enter' }],
    'a legacy line reaches onSubmit exactly as before')
  assert.deepEqual(h.draftsAtSubmit, [''], 'the legacy path cleared the draft before dispatching')
  assert.equal(h.app.getDraft(), '')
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
  await typeHold(h.vt, '\x13') // real Ctrl+S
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

test('borrowed Directory recall keeps the composer quiet and revocation restores the exact browse draft', async () => {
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
    assert.ok(!vt.getViewport().join('\n').includes('↑↓ Directory history'), 'borrowing does not change the Composer placeholder')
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
  let host: import('../../src/extension/public-types.ts').EditorHost | undefined
  let inputEvents = 0
  registry.register({
    id: 'plugin-editor',
    priority: 1,
    create: editorHost => {
      host = editorHost
      return {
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
          if (event.kind === 'key') pluginText += event.key.key
          return true
        },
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
    assert.equal(app.seatEditorForTest().id, 'plugin-editor')
    app.holdSubmission('attempt-plugin')
    await vt.waitForRender()
    const textAtHold = pluginText
    assert.ok(host, 'the mounted plugin owns the public host')
    host.replaceText('unsent extension text')
    assert.equal(pluginText, textAtHold, 'public replaceText is fenced')
    vt.sendInput('x')
    await vt.waitForRender()
    assert.equal(inputEvents, 0,
      'the replacement editor input is consumed while the composer is held')
    assert.equal(pluginText, textAtHold, `the plugin document is unchanged (${JSON.stringify(textAtHold)})`)
    app.settleSubmission('attempt-plugin', 'accepted')
    await vt.waitForRender()
    assert.equal(pluginText, '', 'the acceptance clears the LIVE plugin seat document')
    assert.equal(inputEvents, 0, 'no unsent plugin input ever entered the cleared document')
    host.replaceText('post-acceptance write')
    assert.equal(pluginText, 'post-acceptance write')
    vt.sendInput('x')
    await vt.waitForRender()
    assert.equal(inputEvents, 1, 'semantic plugin input is admitted again')
    assert.equal(pluginText, 'post-acceptance writex')
  } finally {
    app.stop()
  }
})

test('stopped acceptance and refusal settle the document and process recall once on restart', async () => {
  const vt = new VirtualTerminal(100, 24)
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: 'stopped-settlement' })
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { inputRecall: recall })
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
    assert.deepEqual(app.getInputHistory(), ['accepted recall witness'])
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
    app.setDraft('refused while stopped')
    app.holdSubmission('attempt-refused-stopped')
    app.stop()
    app.settleSubmission('attempt-refused-stopped', 'not-accepted')
    app.start()
    await vt.waitForRender()
    vt.sendInput('+refused')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'refused while stopped+refused')
    assert.deepEqual(app.getInputHistory(), ['live recall witness', 'accepted recall witness'])
  } finally {
    app.stop()
  }
})

test('companion draft insertion appends without overwriting and preserves the shell prefix', async () => {
  const h = startHoldApp()
  assert.equal(h.app.insertIntoLiveMainDraft('first quote'), 'inserted')
  assert.equal(h.app.getDraft(), 'first quote')
  assert.equal(h.app.insertIntoLiveMainDraft('second quote'), 'inserted')
  assert.equal(h.app.getDraft(), 'first quote\n\nsecond quote')

  h.app.setDraft('!echo existing')
  assert.equal(h.app.insertIntoLiveMainDraft('quoted reply'), 'inserted')
  assert.equal(h.app.getDraft(), '!echo existing\n\nquoted reply',
    'the existing shell draft prefix survives the append')
  assert.equal(h.app.insertIntoLiveMainDraft('another reply'), 'inserted')
  assert.equal(h.app.getDraft(), '!echo existing\n\nquoted reply\n\nanother reply')
})

test('companion draft insertion refuses held submissions and fullscreen viewers', async () => {
  const h = startHoldApp()
  h.app.setDraft('keep draft')
  h.app.holdSubmission('held-draft-admission')
  assert.equal(h.app.insertIntoLiveMainDraft('blocked'), 'refused-busy')
  assert.equal(h.app.getDraft(), 'keep draft')
  h.app.settleSubmission('held-draft-admission', 'not-accepted')
  await h.vt.waitForRender()

  h.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  assert.equal(h.app.insertIntoLiveMainDraft('blocked side'), 'refused-not-viewing')
  h.app.setSideMode(undefined)
  assert.equal(h.app.getDraft(), 'keep draft', 'the parked main draft is untouched')

  h.app.setViewerMode({
    parentSessionId: 'main-1',
    childSessionId: 'child-1',
    label: 'child',
    mode: 'one-shot',
    activity: 'inactive',
  })
  assert.equal(h.app.insertIntoLiveMainDraft('blocked viewer'), 'refused-not-viewing')
  h.app.setViewerMode(undefined)
  assert.equal(h.app.getDraft(), 'keep draft')
})

test('companion draft insertion refuses while the external editor owns the document', async () => {
  const vt = new VirtualTerminal(100, 24)
  let opened!: () => void
  const openedPromise = new Promise<void>(resolve => { opened = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    openExternalEditor: async (draft) => {
      opened()
      await gate
      return draft
    },
    runOwned: ownedTaskEntry(),
  })
  app.start()
  startedApps.add(app)
  try {
    app.setDraft('external editor draft')
    vt.sendInput('\x07')
    await openedPromise
    assert.equal(app.insertIntoLiveMainDraft('blocked external'), 'refused-busy')
    assert.equal(app.getDraft(), 'external editor draft')
    release()
    await vt.waitForRender()
    assert.equal(app.insertIntoLiveMainDraft('after editor'), 'inserted')
    assert.equal(app.getDraft(), 'external editor draft\n\nafter editor')
  } finally {
    release()
    app.stop()
  }
})
