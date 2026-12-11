import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createSessionPolicyObservation } from '../../src/app/command/session-policy-observation.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createEventRouting } from '../../src/app/surface/event-routing.ts'
import { createOpeningJournal } from '../../src/app/surface/opening-journal.ts'

interface RoutedEvent {
  readonly type: string
  readonly data: unknown
}

function fixture(t: { onTestFinished: (cleanup: () => void) => void }): {
  readonly routing: ReturnType<typeof createEventRouting<RoutedEvent>>
  readonly invalidations: string[]
  readonly observation: ReturnType<typeof createSessionPolicyObservation>
  readonly footerRefreshes: () => number
} {
  const invalidations: string[] = []
  const generation = {}
  const observation = createSessionPolicyObservation({
    generation: () => generation,
    isSubjectCurrent: () => true,
    canStartRead: () => false,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    read: async sessionId => ({
      kind: 'ready', sessionId,
      approval: { state: 'ready', effective: 'ask' },
      sandbox: { state: 'ready', effective: 'workspace-write' },
    }),
  })
  t.onTestFinished(() => observation.dispose())
  let footerRefreshes = 0
  const noop = () => {}
  const folder = { apply: noop } as never
  const source = {
    isCleanedUp: () => false,
    isAttachedSession: () => true,
    currentSessionId: () => 'main-session',
    hasLiveAgent: () => true,
    // MAIN owns no event here: every routed event below belongs to the viewed
    // child, so the main branch is never entered.
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({ setTranscript: noop, setStreamingToolPreviews: noop, setTurnActivity: noop }),
    viewedChildId: () => 'child-session',
    viewedChild: () => ({
      applyToolPreview: noop,
      folder,
      stats: folder,
      beginTurn: noop,
      endTurn: noop,
      refreshFooter: () => { footerRefreshes += 1 },
    }),
    mainFolder: () => folder,
    viewedChildFolder: () => folder,
    invalidateSessionPolicy: (sessionId: string) => { invalidations.push(sessionId); observation.invalidate(sessionId) },
  }
  const routing = createEventRouting<RoutedEvent>({
    source: () => source as never,
    mounted: () => ({} as never),
    openingJournal: createOpeningJournal<RoutedEvent>(),
    reconcileQuestions: noop,
    refreshAgents: noop,
    refreshAgentRuntimeOnly: noop,
    hasTaskChild: () => false,
    feedCompletionStatus: noop,
    setMainAgentProgress: noop,
    observeMainTurnStart: noop,
    observeMainTurnEnd: noop,
    mainProgressAuthority: 'local-events',
    refreshPendingInput: noop,
    schedulePaint: noop,
    paintNow: noop,
  })
  return { routing, invalidations, observation, footerRefreshes: () => footerRefreshes }
}

test('a viewed child policy event revokes only its own ready observation before footer repaint', async (t) => {
  for (const type of ['approval/policy', 'sandbox/mode', 'permission/preset']) {
    const h = fixture(t)
    await h.observation.refresh('main-session')
    await h.observation.refresh('child-session')
    h.routing.routeSessionEvent({ id: 'child-session' }, { type, data: {} })
    assert.deepEqual(h.invalidations, ['child-session'],
      `${type}: the child's exact session id must be invalidated`)
    assert.equal(h.footerRefreshes(), 1, `${type}: the footer still refreshes`)
    assert.equal(h.observation.readSnapshot('child-session').kind, 'checking')
    assert.equal(h.observation.readSnapshot('main-session').kind, 'ready')
  }
})

test('a viewed child NON-knob event refreshes the footer without a policy invalidation', async (t) => {
  const h = fixture(t)
  await h.observation.refresh('child-session')
  h.routing.routeSessionEvent({ id: 'child-session' }, { type: 'step/end', data: {} })
  assert.deepEqual(h.invalidations, [])
  assert.equal(h.observation.readSnapshot('child-session').kind, 'ready')
  assert.equal(h.footerRefreshes(), 1)
})
