import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  SESSION_ID, CHILD_ID, ev, userMessage, mountHarness,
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
// These cases run the WHOLE production path: the injected read-only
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
    harness.route(userMessage(1, 'user-1', 'The started turn now has a row.'))
    harness.surface.paintNow()
    await awaitWire(() => messageRowOnWire(harness), 'the first transcript row reaches the wire')
    assert.equal(welcomeOnWire(harness), false)
    assert.equal(harness.committedEligibilities.at(-1), 'hidden')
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
    harness.surface.paintNow()
    await awaitWire(() => welcomeOnWire(harness), 'the ready blank summary restores Welcome')
    phase = 'loading'
    assert.equal(reader.blank(SESSION_ID), undefined, 'the port answers undefined while loading')
    harness.surface.paintNow()
    await awaitWire(() => !welcomeOnWire(harness), 'the unknown summary retires Welcome')
    assert.equal(harness.committedEligibilities.at(-1), 'hidden')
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
    harness.surface.paintNow()
    harness.surface.display.notify('empty projection observation')
    await awaitWire(() => harness.tern.output.text().includes('empty projection observation'), 'the empty projection repaint')
    assert.equal(harness.committedEligibilities.at(-1), undefined, 'no authority supplies no eligibility')
    assert.equal(messageRowOnWire(harness), false)
    assert.equal(welcomeOnWire(harness), false, 'no authority, no empty state')
  } finally {
    await harness.dispose()
  }
})
