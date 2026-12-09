import assert from 'node:assert/strict'
import test from 'node:test'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import {
  SESSION_ID, CHILD_ID, ev, userMessage, mountHarness, settle,
  mountPreparingHarness, awaitWire, liveWireIds, type PreparingHarness,
} from '../support/tern-tsp-live-projection-fixture.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''

// ── R2-2: ONE atomic display-subject commit on the PiTui branch ─────────────

test('surface.commitStatus publishes ONE atomic store transaction on PiTui', async () => {
  const harness = mountHarness({})
  try {
    // A MAIN commit first, so the store starts from a known subject.
    harness.surface.commitStatus({ workspace: { cwd: '/w' } } as never, {}, undefined)
    const notifications: { subject: string; todoCount: number }[] = []
    const unsubscribe = harness.surface.status.subscribe(() => {
      const snapshot = harness.surface.status.snapshot()
      notifications.push({
        subject: snapshot.view.subject.kind,
        todoCount: snapshot.activity.todoCount,
      })
    })
    try {
      // The CHILD commit: the presentation projection plus the store patch are
      // ONE transaction. A pre-empting store write would publish an
      // intermediate snapshot (child subject beside the parent activity).
      harness.surface.commitStatus(
        {
          collaboration: { plan: { effective: true } },
          view: { subject: { kind: 'subagent', id: CHILD_ID, mode: 'continuable' } },
        } as never,
        {},
        {
          sessionId: CHILD_ID,
          title: 'child title',
          workspaceRoot: '/w',
          todos: [
            { content: 'child todo one', status: 'pending' },
            { content: 'child todo two', status: 'pending' },
          ],
        } as never,
      )
      await settle()
    } finally {
      unsubscribe()
    }
    assert.equal(notifications.length, 1,
      `exactly ONE store transaction per commitStatus (saw ${JSON.stringify(notifications)})`)
    assert.equal(notifications[0]!.subject, 'subagent',
      'the single published snapshot already carries the child display subject')
    assert.equal(notifications[0]!.todoCount, 2,
      'and the SAME snapshot already carries the child activity (never a parent-activity intermediate)')
  } finally {
    harness.dispose()
  }
})

// ── TSP-7 Welcome D: the real authority → repaint → Main chain (W05/W06/W07) ─
//
// These three cases run the WHOLE production path: the injected read-only
// `SessionReader.blank` port, the real `TranscriptFolder`, the real
// `TranscriptWindowController`, the real `SurfaceRuntime.repaintTarget` and the
// MOUNTED TSP renderer's own Main selection. Nothing here writes a renderer
// state by hand or injects a pre-computed `isEmpty`.

/** Whether the Welcome is the Main the wire currently shows. */
function welcomeOnWire(harness: PreparingHarness): boolean {
  return liveWireIds(harness.tern.output.text()).some(id => id.includes('welcome-box'))
}

/** Whether the wire currently shows a transcript message row. */
function messageRowOnWire(harness: PreparingHarness): boolean {
  return liveWireIds(harness.tern.output.text()).some(id => /(^|\.)s\d+-msg-/u.test(id))
}

test('W05: the blank authority plus an empty fold reaches the mounted TSP Main as the Welcome, and the first real turn retires it', async () => {
  // The stand-in models the official Direct mapping (`blank` = "no started
  // turn"): it flips where the Host's turn-boundary projection flips — on the
  // routed `turn/start` — and nothing writes renderer state directly.
  let started = false
  const harness = await mountPreparingHarness({
    nativeEl: true,
    sessionBlank: () => !started,
  })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank main subject to present the Welcome')
    assert.equal(messageRowOnWire(harness), false, 'the empty subject shows no message row')

    // The FIRST real request starts a turn: the official turn boundary stops
    // being blank, and the NEXT authorized repaint retires the Main empty
    // state — BEFORE any display row exists, so the hide is the authority's
    // doing and never a row count.
    harness.route(ev('turn/start', { turn: 1 }, 0))
    started = true
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the started turn boundary to retire the Welcome')
    assert.equal(messageRowOnWire(harness), false, 'nothing was projected yet — the hide came from the authority')
    // The first message then lands through the same production chain.
    harness.route(userMessage(1, 'user-1', 'Run the focused test.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the first real row to reach the wire')
  } finally {
    await harness.dispose()
  }
})

test('W06: a started turn with no displayable row yet vetoes the empty state while the authority still claims blank', async () => {
  // The reachable Remote intermediate: the listed session summary still answers
  // `blank:true` (its snapshot has not refreshed), while the fold has already
  // applied a real `turn/start` that has produced NO displayable row. The
  // grouped turn index is still empty here — it counts turns that yielded
  // cards — so the veto must read the fold's real turn ACTIVITY instead.
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank subject to present the Welcome')
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.surface.paintNow()
    // The witness is the PAINTED result, not the recorded argument: wait until
    // the frame that lifted the Welcome is on the wire.
    await awaitWire(() => !welcomeOnWire(harness), 'the started turn to retire the painted Welcome')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden',
      'and the surface committed the veto, rather than the renderer painting around a stale invitation')
    assert.equal(messageRowOnWire(harness), false,
      'the hide needed no displayable row at all — the turn ACTIVITY is the evidence')
    // The action left with the state: no Welcome action node survives anywhere.
    assert.equal(liveWireIds(harness.tern.output.text()).some(id => id.includes('welcome-resume')), false,
      'the Resume action is not painted on a subject that has already started')
  } finally {
    await harness.dispose()
  }
})

test('W06: a turn in the complete fold vetoes the empty state even when the authority still claims blank', async () => {
  // The Remote shape this veto exists for: the listed summary still says
  // `blank:true` while the complete fold already carries the turn. The veto
  // reads the fold's own turn facts, never the projected window, so no window
  // re-selection can bring the Welcome back.
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank subject to present the Welcome')
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'A turn already ran.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the real row to reach the wire')
    assert.equal(welcomeOnWire(harness), false,
      'the fold\'s turn vetoed the stale blank claim: no Welcome came back')
    // The decisive witness is the argument the surface COMMITTED, taken from
    // the production consumer's own method: one turn in the fold must answer
    // `'hidden'`, so the veto is the authority's decision and not only a
    // presentation-side accident of the painted frame.
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden',
      `the repaint committed the veto itself: ${JSON.stringify(harness.committedEligibilities)}`)
  } finally {
    await harness.dispose()
  }
})

test('W06: the veto reads the complete fold, so a bounded window that shows nothing of the history never re-presents the empty state', async () => {
  // A one-turn window over a two-turn history: the projection is a strict
  // subset of the fold, and the plan's rule is that the subset is never the
  // authority. The blank claim stays `true` throughout, so the ONLY fact that
  // can keep the Welcome away is the fold's own turn index.
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true, windowTurns: 1 })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the empty subject to present the Welcome')
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'The oldest turn of the history.'))
    harness.route(ev('turn/start', { turn: 2 }, 1))
    harness.route(userMessage(2, 'user-2', 'The newest turn of the history.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the bounded window to paint a row')
    assert.equal(welcomeOnWire(harness), false, 'a fold with turns never re-becomes the empty state')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden',
      'the veto came from the complete fold, not from the one-turn window it painted')
    // And re-anchoring the ONE-turn window onto the OLDER turn keeps it away:
    // the window's contents are not the eligibility input.
    assert.equal(harness.window.anchorAt(1), true, 'the window re-anchors onto the older turn')
    harness.surface.paintNow()
    await awaitWire(() => !harness.window.isLatest(), 'the window to leave the live tail')
    assert.equal(welcomeOnWire(harness), false,
      're-selecting the bounded window never brings the Welcome back')
  } finally {
    await harness.dispose()
  }
})

test('W07: a viewed child never borrows the main subject\'s Welcome, and leaving it restores the main projection', async () => {
  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: () => true })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the blank main subject to present the Welcome')
    harness.viewChild()
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the child subject to drop the main Welcome')
    harness.exitChild()
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the main blank subject to present its own Welcome again')
  } finally {
    await harness.dispose()
  }
})

test('W06: a zero-row window over a non-empty fold is unreachable through the public controller, so the veto cannot be window-derived', () => {
  // The plan's W06 asks for "the window re-selected to zero rows". This proves
  // the state itself: every window selection the production controller ACCEPTS
  // over a fold that has turns paints at least one row, and the only accepted
  // re-selections are anchors inside the fold's own turn index. A test that
  // fabricated an empty window would be constructing a state production cannot
  // reach, so the claim is carried here instead: the veto input is the fold's
  // turn index, and no reachable window state can make a non-empty fold look
  // empty. Every public operation of `TranscriptWindowController` is walked
  // below — `setTurns`, `latest`, `resetToLatest`, `anchorAt`, `moveOlder`,
  // `turnOlder`, `turnNewer`, `moveNewer` — including the ones that must be
  // REFUSED (`anchorAt` outside the index at both ends, the older moves at the
  // oldest turn, the newer moves from `latest`).
  const events = (offset: number) => [
    ev('turn/start', { turn: 1 + offset }, offset * 10),
    userMessage(1 + offset * 10, `user-w${offset}`, `the ${offset}nd turn`),
  ]
  for (const turns of [1, 2, 3]) {
    const folder = new TranscriptFolder()
    folder.apply(Array.from({ length: turns }, (_, index) => events(index)).flat())
    const controller = new TranscriptWindowController({ windowTurns: 1, stepTurns: 1 })
    controller.setTurns(folder.groupedTurns())
    assert.equal(folder.groupedTurns().length, turns, 'the fold really carries the history')
    const projected = () => {
      const endTurn = controller.endTurn()
      return folder.window({ maxTurns: controller.windowTurns, ...(endTurn === undefined ? {} : { endTurn }) }).messages.length
    }
    const nonEmpty = (where: string): void => {
      assert.ok(projected() > 0, `${where}: the window still paints at least one row`)
    }
    nonEmpty('latest')
    // Re-anchor onto every turn the fold actually has: none is empty.
    for (const turn of folder.groupedTurns()) {
      assert.equal(controller.anchorAt(turn), true, `anchorAt(${turn}) is a real re-selection`)
      nonEmpty(`anchorAt(${turn})`)
    }
    // Refused re-selections change nothing, so they cannot empty the window.
    assert.equal(controller.anchorAt(9999), false, 'a turn the fold never had is refused')
    assert.equal(controller.anchorAt(0), false, 'a turn below the index is refused')
    nonEmpty('after the refused anchors')
    // Walk the whole older/newer ladder, both by page and by single turn.
    controller.latest()
    nonEmpty('latest again')
    while (controller.moveOlder()) nonEmpty('moveOlder page')
    while (controller.turnOlder()) nonEmpty('turnOlder step')
    assert.equal(controller.turnOlder(), false, 'the oldest turn is reached')
    nonEmpty('the oldest reachable window')
    while (controller.turnNewer()) nonEmpty('turnNewer step')
    while (controller.moveNewer()) nonEmpty('moveNewer page')
    nonEmpty('the newest reachable window')
    // The two reset spellings are both covered: `latest()` and the Host
    // handler alias `resetToLatest()` reach the same live-tail state.
    assert.equal(controller.anchorAt(folder.groupedTurns()[0]!), true, 're-anchored for the reset alias')
    assert.equal(controller.resetToLatest(), true, 'resetToLatest() is a real transition from history')
    nonEmpty('resetToLatest()')
    // A swapped-in empty index is the ONE way to a zero-row fold — and there
    // the veto correctly reports no history, so it is not the window lying.
    controller.setTurns([])
    assert.equal(controller.state().mode, 'latest', 'setTurns([]) resets to latest, never an empty history window')
    nonEmpty('after setTurns([]) on a fold that still has turns')
  }
})

test('W16: the Remote session-summary blank bit drives the same repaint chain, including the UNKNOWN case', async () => {
  // The authority is the REAL Remote port object, not a boolean the fixture
  // pre-computed: `RemoteSessionReader.blank()` reads the official Client
  // session-summary snapshot, and the snapshot's `phase` is what makes an
  // answer UNKNOWN. The surface, the fold, the repaint and the mounted
  // renderer are the production ones.
  const { RemoteSessionReader } = await import('../../src/runtime/remote/session-reader-remote.ts')
  const { createObservableGenerationHarness } = await import('../support/remote-generation.ts')
  const generations = createObservableGenerationHarness()
  const rows: Record<string, { id: string; updatedAt: number; running: boolean; blank?: boolean }> = {
    'session-live-pr2': { id: SESSION_ID, updatedAt: 10, running: false, blank: true },
  }
  let phase: 'ready' | 'loading' = 'ready'
  const source = {
    list: {
      getSnapshot: () => ({ ids: Object.keys(rows), byId: rows, phase }),
      refresh: async () => {},
      subscribe: () => () => {},
    },
    bindings: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
  } as never
  const reader = new RemoteSessionReader(source, generations.source)
  assert.equal(reader.blank(SESSION_ID), true, 'the port answers blank for the listed row')

  const harness = await mountPreparingHarness({ nativeEl: true, sessionBlank: id => reader.blank(id) })
  try {
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the Remote-blank subject to present the Welcome')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'blank-session',
      'the eligibility came from the Remote port read')

    // The summary flips to non-blank: the next authorized repaint retires it.
    rows[SESSION_ID] = { id: SESSION_ID, updatedAt: 20, running: false, blank: false }
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the non-blank summary to retire the Welcome')
    assert.deepEqual(harness.committedEligibilities.at(-1), 'hidden')

    // UNKNOWN: the list is not ready, so the bit is not a fact. The Welcome
    // must stay away — an unknown authority is never read as blank.
    rows[SESSION_ID] = { id: SESSION_ID, updatedAt: 30, running: false, blank: true }
    phase = 'loading'
    assert.equal(reader.blank(SESSION_ID), undefined, 'the port answers undefined while loading')
    harness.surface.paintNow()
    await awaitWire(() => harness.committedEligibilities.at(-1) === 'hidden',
      'the unknown authority to answer hidden')
    assert.equal(welcomeOnWire(harness), false, 'an UNKNOWN blank bit never shows the empty state')
  } finally {
    await harness.dispose()
  }
})

test('W05: a composition with no injected blank authority carries no eligibility and shows no Welcome', async () => {
  // The PiTui/older shape: the surface performs no Host read and commits no
  // argument, so the mounted renderer keeps the transcript Main.
  const harness = await mountPreparingHarness({ nativeEl: true })
  try {
    harness.route(ev('turn/start', { turn: 1 }, 0))
    harness.route(userMessage(1, 'user-1', 'No authority composed.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the real projection to reach the wire')
    assert.equal(welcomeOnWire(harness), false, 'no authority, no empty state')
  } finally {
    await harness.dispose()
  }
})
