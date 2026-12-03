/**
 * Headless tests for the steer-all orchestration (Ctrl+S). The send core
 * snapshots and re-validates before entering its async writer window. The
 * delivery gates (empty payload, onlyDraft, writer seam), barrier coverage
 * and draft-restore merge semantics are pinned here too.
 * @module @xmoon76/dsh-pi-tui/steer.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { hasParkedSteering, mergeDraft, PARKED_STEERING_NOTICE, refuseByTransitionFence, sessionUnchanged, steerAll, steerHasPayload, type SteerDeps, type SteerSubjectLike } from '../../src/app/submission/steer.ts'
import { SessionOperationBarrier, TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'
import { SessionTransitionGate } from '../../src/app/session/transition-gate.ts'
import { SessionScopeSupersededError } from '../../src/app/session/scope.ts'
import { SessionArchivedAdmissionError } from '../../src/app/session/archive-admission.ts'
import type { PendingInputReader } from '../../src/runtime/pending-input-reader-port.ts'

interface FakeAgent extends SteerSubjectLike {
  status: 'idle' | 'running'
  steer(message: unknown): void
  followup(message: unknown): void
  inbox: {
    readonly nextTurn: readonly { id: string }[]
    readonly nextStep: readonly { id: string }[]
    remove(id: string): void
  }
  /** The live queue state (splices mutate this). */
  state: { nextTurn: { id: string }[]; nextStep: { id: string }[] }
  steered: { id: string; text: string }[]
  followed: { id: string; text: string }[]
}

/** A mutable fake agent whose queue can be mutated. */
function fakeAgent(ids: string[], sessionId = 'session-steer'): FakeAgent {
  const steered: { id: string; text: string }[] = []
  const followed: { id: string; text: string }[] = []
  const state = { nextTurn: ids.map(id => ({ id })), nextStep: [] as { id: string }[] }
  return {
    session: { id: sessionId },
    inbox: {
      get nextTurn() { return state.nextTurn },
      get nextStep() { return state.nextStep },
      remove(id: string) {
        state.nextTurn = state.nextTurn.filter(m => m.id !== id)
        state.nextStep = state.nextStep.filter(m => m.id !== id)
      },
    },
    status: 'running',
    steer: (message) => { steered.push(message as { id: string; text: string }) },
    followup: (message) => { followed.push(message as { id: string; text: string }) },
    state,
    steered,
    followed,
  } as FakeAgent
}

/** Test-only semantic reader: production code never receives the fake Agent's
 * inbox; the reader exposes the same placement projection as the Direct
 * adapter. */
function pendingReaderFor(getAgent: () => SteerSubjectLike | undefined): PendingInputReader {
  return {
    snapshot: (sessionId) => {
      const agent = getAgent() as FakeAgent | undefined
      if (agent === undefined || agent.session.id !== sessionId) return undefined
      return {
        running: agent.status === 'running',
        items: [
          ...agent.state.nextTurn.map(message => ({ id: message.id, placement: 'queued' as const, content: [] })),
          ...agent.state.nextStep.map(message => ({ id: message.id, placement: 'steering' as const, content: [] })),
        ],
      }
    },
  }
}

/** Test-only semantic writer used by the default dependency fixture. */
function writerFor(getAgent: () => SteerSubjectLike | undefined): SteerDeps['writer'] {
  return {
    prompt: async (sessionId, message, mode) => {
      const agent = getAgent() as FakeAgent | undefined
      if (agent === undefined || agent.session.id !== sessionId) {
        return { kind: 'rejected' as const, error: { code: 'session/not-found', message: 'session is gone' } }
      }
      const recorded = message as { id: string; text: string }
      if (mode === 'steer') agent.steered.push(recorded)
      else agent.followed.push(recorded)
      return { kind: 'committed' as const, value: undefined }
    },
    updateQueue: async (sessionId, messageId, action) => {
      if (action.kind !== 'steer') {
        return { kind: 'rejected' as const, error: { code: 'test/unexpected-queue-action', message: 'steerAll must use the steer action' } }
      }
      const agent = getAgent() as FakeAgent | undefined
      if (agent === undefined || agent.session.id !== sessionId) {
        return { kind: 'rejected' as const, error: { code: 'session/not-found', message: 'session is gone' } }
      }
      const message = agent.state.nextTurn.find(item => item.id === messageId)
      if (message === undefined) {
        return { kind: 'rejected' as const, error: { code: 'session/queue-item-not-found', message: 'queued item is gone' } }
      }
      if (agent.status !== 'running') {
        return { kind: 'rejected' as const, error: { code: 'session/steer-unavailable', message: 'steering is unavailable' } }
      }
      agent.state.nextTurn = agent.state.nextTurn.filter(item => item.id !== messageId)
      agent.steered.push(message as { id: string; text: string })
      return { kind: 'committed' as const, value: undefined }
    },
  }
}

/**
 * A dep whose identity getters return DIFFERENT values on the re-read:
 * the deterministic model of a session switch between the snapshot and
 * the re-validation (the TOCTOU surface the stale checks exist for).
 * Reads 1-2 (the wrapper's sessionId probe + the core's capture) return
 * `first`; reads 3+ (the re-validation) return `second`.
 */
function switchingIdentities(options: {
  first: FakeAgent
  second: FakeAgent
  firstGeneration?: number
  secondGeneration?: number
}): () => SteerDeps {
  let agentReads = 0
  let generation = options.firstGeneration ?? 1
  return () => ({
    currentSubject: () => {
      agentReads += 1
      return agentReads <= 2 ? options.first : options.second
    },
    currentGeneration: () => {
      const result = generation
      generation = options.secondGeneration ?? generation
      return result
    },
    pendingInputReader: pendingReaderFor(() => options.first),
    writer: writerFor(() => options.first),
     notify: (message, kind) => { void message; void kind },
    restoreDraft: () => true,
    createDraft: (text) => ({ id: `draft:${text}`, text }),
    staleNotice: () => 'changed while sending',
    mergedNotice: () => 'draft merged',
  })
}

function makeDeps(options: {
  agent: () => SteerSubjectLike | undefined
  generation?: () => number
  notices?: string[]
  restored?: string[]
  writerSection?: <T>(task: () => Promise<T>) => Promise<T>
  dispatchAdmission?: () => void
}): SteerDeps {
  return {
    currentSubject: options.agent,
    currentGeneration: options.generation ?? (() => 1),
    pendingInputReader: pendingReaderFor(options.agent),
    writer: writerFor(options.agent),
    writerSection: options.writerSection,
    dispatchAdmission: options.dispatchAdmission,
    notify: (message, kind) => options.notices?.push(`${kind}: ${message}`),
    restoreDraft: (text) => { options.restored?.push(text); return true },
    createDraft: (text) => ({ id: `draft:${text}`, text }),
    staleNotice: () => 'changed while sending',
    mergedNotice: () => 'draft merged',
  }
}

/** Runner-shaped deps: the EXACT restore wiring index.ts uses — mergeDraft
 * over the live editor string; verbatim only when the merged result IS the
 * draft. `restored` records every restore call, to prove each operation
 * restores exactly once. */
function editorRestoreDeps(options: {
  agent: () => SteerSubjectLike | undefined
  generation?: () => number
  editor: () => string
  setEditor: (text: string) => void
  restored?: string[]
}): SteerDeps {
  const deps = makeDeps({ agent: options.agent, generation: options.generation, restored: options.restored })
  deps.restoreDraft = (draft) => {
    options.restored?.push(draft)
    const merged = mergeDraft(options.editor(), draft)
    options.setEditor(merged)
    return merged === draft
  }
  return deps
}

// ── re-validation mechanism (stale aborts) ─────────────────────────────────

test('a session switch between the snapshot and the delivery aborts stale and restores the draft', async () => {
  const oldAgent = fakeAgent(['a'])
  const newAgent = fakeAgent(['z'])
  const depsFactory = switchingIdentities({ first: oldAgent, second: newAgent })
  const restored: string[] = []
  const notices: string[] = []
  const deps = { ...depsFactory(), restoreDraft: (text: string) => { restored.push(text); return true }, notify: (message: string, kind: 'info' | 'error') => notices.push(`${kind}: ${message}`) }
  assert.equal(await steerAll(deps, 'x'), 'stale')
  assert.deepEqual(oldAgent.steered, [], 'the OLD session must not receive the payload')
  assert.deepEqual(newAgent.steered, [], 'the NEW session must not receive a stale payload')
  assert.deepEqual(restored, ['x'], 'the stale send must restore the editor draft')
  assert.ok(notices.some(note => note.includes('changed while sending')), notices.join(' | '))
})

test('a generation bump between the snapshot and the delivery aborts stale and restores the draft', async () => {
  const agent = fakeAgent(['a'])
  const depsFactory = switchingIdentities({ first: agent, second: agent, firstGeneration: 1, secondGeneration: 2 })
  const restored: string[] = []
  const deps = { ...depsFactory(), restoreDraft: (text: string) => { restored.push(text); return true } }
  assert.equal(await steerAll(deps, 'x'), 'stale')
  assert.deepEqual(agent.steered, [])
  assert.deepEqual(restored, ['x'], 'the stale send must restore the editor draft')
})

// ── delivery semantics ──────────────────────────────────────────────────────

test('a non-empty draft takes priority over queued occurrences', async () => {
  const agent = fakeAgent(['a', 'b'])
  const outcome = await steerAll(makeDeps({ agent: () => agent }), 'draft', { draftHasPayload: true })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.state.nextTurn.map(message => message.id), ['a', 'b'], 'the queue remains untouched')
  assert.deepEqual(agent.steered.map(m => m.id), ['draft:draft'], 'only the draft is steered')
  assert.deepEqual(agent.followed, [], 'the running draft does not queue')
})

test('an empty draft steers exactly the confirmed queue occurrences and removes only them', async () => {
  const agent = fakeAgent(['a', 'b'])
  const notices: string[] = []
  const outcome = await steerAll(makeDeps({ agent: () => agent, notices }), '', { draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.state.nextTurn, [], 'confirmed messages are removed')
  assert.equal(agent.steered.length, 2, 'both queued messages are steered')
  assert.deepEqual(agent.steered.map(m => m.id), ['a', 'b'])
  assert.ok(notices.some(note => note.includes('steering 2 messages')), notices.join(' | '))
})

test('empty-draft queue sweep ignores steering and context placements', async () => {
  const agent = fakeAgent(['queued'])
  agent.state.nextStep.push({ id: 'already-steering' })
  const deps = makeDeps({ agent: () => agent })
  deps.pendingInputReader = {
    snapshot: () => ({
      running: true,
      items: [
        { id: 'queued', placement: 'queued', content: [] },
        { id: 'already-steering', placement: 'steering', content: [] },
        { id: 'context', placement: 'context', content: [] },
      ],
    }),
  }
  const outcome = await steerAll(deps, '', { draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(message => message.id), ['queued'])
})

test('an empty queue falls back to the classic single-draft steer', async () => {
  const agent = fakeAgent([])
  agent.status = 'idle'
  const pending = steerAll(makeDeps({ agent: () => agent }), 'hello')
  assert.equal(await pending, 'ok')
  assert.deepEqual(agent.followed.map(m => m.id), ['draft:hello'], 'an idle agent takes a followup')
  agent.status = 'running'
  const pending2 = steerAll(makeDeps({ agent: () => agent }), 'hello')
  assert.equal(await pending2, 'ok')
  assert.deepEqual(agent.steered.map(m => m.id), ['draft:hello'], 'a running agent takes a steer')
})

test('onlyDraft steers the draft alone: explicitly queued messages stay queued', async () => {
  // Busy-Enter steer (web busyEnter parity): Enter steers the DRAFT only —
  // a message the user queued explicitly (a queue-mode submission,
  // `queue-draft`, or a notice) must not be swept into the turn, because
  // already-steered input cannot be pulled back.
  const agent = fakeAgent(['queued'])
  agent.status = 'running'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), 'draft text', { onlyDraft: true })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(m => m.text), ['draft text'], 'the draft must be steered')
  assert.deepEqual(agent.state.nextTurn.map(m => m.id), ['queued'], 'the queued message must stay queued')
  assert.deepEqual(agent.followed, [], 'no followup')
})

test('onlyDraft while idle falls back to a followup', async () => {
  const agent = fakeAgent([])
  agent.status = 'idle'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), 'draft text', { onlyDraft: true })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.followed.map(m => m.text), ['draft text'], 'an idle agent takes a followup')
  assert.deepEqual(agent.steered, [], 'nothing steered')
})

// ── P0: empty-payload no-op (the empty-draft semantics, plan §6.3 Gate B) ──

test('empty draft + empty queue is a NO-OP (draftHasPayload=false) — never an empty followup/steer', async () => {
  const agent = fakeAgent([])
  agent.status = 'idle'
  const notices: string[] = []
  const outcome = await steerAll(
    makeDeps({ agent: () => agent, notices }),
    '',
    { draftHasPayload: false },
  )
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered, [], 'nothing steered')
  assert.deepEqual(agent.followed, [], 'nothing followed up — an empty draft must not produce an empty message')
  assert.deepEqual(notices, [], 'no notice at all (a no-op is silent)')
})

test('empty draft + empty queue with onlyDraft is a NO-OP too (busy-Enter steer)', async () => {
  const agent = fakeAgent([])
  agent.status = 'running'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), '', { onlyDraft: true, draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered, [], 'onlyDraft + empty payload must never steer')
})

test('empty QUEUE + non-empty draft still steers (the classic single-draft path)', async () => {
  const agent = fakeAgent([])
  agent.status = 'running'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), 'hello', { draftHasPayload: true })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(m => m.text), ['hello'])
})

test('empty draft + NON-empty queue steers only while the turn accepts steering', async () => {
  for (const status of ['idle', 'running'] as const) {
    const agent = fakeAgent(['A', 'B'])
    agent.status = status
    const outcome = await steerAll(makeDeps({ agent: () => agent }), '', { draftHasPayload: false })
    assert.equal(outcome, 'ok')
    assert.deepEqual(agent.steered.map(m => m.id), status === 'running' ? ['A', 'B'] : [], `${status}: dsh-web convergence never replays unavailable queue items`)
    assert.deepEqual(agent.followed, [], `${status}: a queue batch never follows up`)
    assert.deepEqual(agent.state.nextTurn, status === 'running' ? [] : [{ id: 'A' }, { id: 'B' }], `${status}: unavailable queue items remain pending`)
  }
})

test('idle empty-draft queue steering does not call the occurrence writer', async () => {
  const agent = fakeAgent(['A'])
  agent.status = 'idle'
  let writes = 0
  const deps = makeDeps({ agent: () => agent })
  deps.writer = {
    ...deps.writer,
    updateQueue: async () => {
      writes += 1
      return { kind: 'committed' as const, value: undefined }
    },
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'ok')
  assert.equal(writes, 0, 'an idle empty-draft gesture stops before occurrence writes')
  assert.deepEqual(agent.state.nextTurn, [{ id: 'A' }])
})

// ── parked next-step steering: the empty-Ctrl+S recovery notice ──────────────

test('hasParkedSteering requires idle AND a steering occurrence (context/queued never count)', () => {
  const item = (placement: 'queued' | 'steering' | 'context'): { id: string; placement: 'queued' | 'steering' | 'context'; content: [] } =>
    ({ id: placement, placement, content: [] })
  assert.equal(hasParkedSteering({ running: false, items: [item('steering')] }), true)
  assert.equal(hasParkedSteering({ running: true, items: [item('steering')] }), false, 'a running steer is active, not parked')
  assert.equal(hasParkedSteering({ running: false, items: [item('context')] }), false, 'context never enters the pending USER surface')
  assert.equal(hasParkedSteering({ running: false, items: [item('queued')] }), false, 'a queued occurrence is not parked steering')
  assert.equal(hasParkedSteering({ running: false, items: [] }), false)
})

test('parked steering: an empty Ctrl+S explains the recovery and writes NOTHING', async () => {
  const agent = fakeAgent([])
  agent.status = 'idle'
  agent.state.nextStep.push({ id: 'parked-a' })
  const notices: string[] = []
  const writes: string[] = []
  const deps = makeDeps({ agent: () => agent, notices })
  deps.writer = {
    prompt: async () => { writes.push('prompt'); return { kind: 'committed' as const, value: undefined } },
    updateQueue: async () => { writes.push('updateQueue'); return { kind: 'committed' as const, value: undefined } },
  }
  const outcome = await steerAll(deps, '', { draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.deepEqual(writes, [], 'the recovery notice must never reach the writer')
  assert.deepEqual(agent.steered, [], 'the parked occurrence is never re-steered')
  assert.deepEqual(agent.followed, [], 'the parked occurrence is never replayed as a followup')
  assert.deepEqual(agent.state.nextStep, [{ id: 'parked-a' }], 'the parked occurrence stays in the inbox, identity unchanged')
  assert.deepEqual(notices, [`info: ${PARKED_STEERING_NOTICE}`], 'exactly one info recovery notice')
})

test('parked steering + empty Ctrl+S is a CONTRACT: explain the recovery, never replay or fake-resume', async () => {
  // A future maintainer reads THIS test as the rule: the empty Ctrl+S
  // recovery is an explanation, not a remove/resend. Assert every write seam
  // and the inbox removal count are untouched.
  const agent = fakeAgent([])
  agent.status = 'idle'
  agent.state.nextStep.push({ id: 'parked-contract' })
  let removals = 0
  const originalRemove = agent.inbox.remove.bind(agent.inbox)
  ;(agent.inbox as { remove: (id: string) => void }).remove = (id: string) => { removals += 1; originalRemove(id) }
  let prompts = 0
  let queueWrites = 0
  const deps = makeDeps({ agent: () => agent })
  deps.writer = {
    prompt: async () => { prompts += 1; return { kind: 'committed' as const, value: undefined } },
    updateQueue: async () => { queueWrites += 1; return { kind: 'committed' as const, value: undefined } },
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'ok')
  assert.equal(prompts, 0, 'no prompt')
  assert.equal(queueWrites, 0, 'no updateQueue')
  assert.equal(removals, 0, 'no inbox remove')
  assert.deepEqual(agent.steered, [], 'no re-steer')
  assert.deepEqual(agent.followed, [], 'no followup')
  assert.deepEqual(agent.state.nextStep, [{ id: 'parked-contract' }])
})

test('plain idle empty Ctrl+S stays silent: no notice without a parked steering occurrence', async () => {
  const agent = fakeAgent([])
  agent.status = 'idle'
  const notices: string[] = []
  const outcome = await steerAll(makeDeps({ agent: () => agent, notices }), '', { draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.deepEqual(notices, [], 'an ordinary idle no-op must not add notice noise')
})

test('a context occurrence must not enter the parked-steering recovery surface', async () => {
  const agent = fakeAgent([])
  agent.status = 'idle'
  const notices: string[] = []
  const deps = makeDeps({ agent: () => agent, notices })
  deps.pendingInputReader = {
    snapshot: () => ({ running: false, items: [{ id: 'ctx', placement: 'context' as const, content: [] }] }),
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'ok')
  assert.deepEqual(notices, [])
})

test('whitespace-only no-payload queue steering restores on a non-commit', async () => {
  const agent = fakeAgent(['A'])
  const restored: string[] = []
  const deps = makeDeps({ agent: () => agent, restored })
  deps.writer = {
    ...deps.writer,
    updateQueue: async () => ({
      kind: 'rejected' as const,
      error: { code: 'session/write-failed', message: 'write failed' },
    }),
  }

  const outcome = await steerAll(deps, '   ', { draftHasPayload: false })
  assert.equal(outcome, 'stale')
  assert.deepEqual(restored, ['   '], 'a non-payload whitespace draft is still restored after a failed queue write')
  assert.deepEqual(agent.steered, [], 'a rejected queue write never claims delivery')
  assert.deepEqual(agent.followed, [], 'the whitespace gesture never falls through to a child prompt')
})

test('whitespace-only no-payload steering restores when the child authority is unavailable', async () => {
  const restored: string[] = []
  const outcome = await steerAll(
    makeDeps({ agent: () => undefined, restored }),
    '   ',
    { draftHasPayload: false },
  )
  assert.equal(outcome, 'ok')
  assert.deepEqual(restored, ['   '], 'a missing child cannot swallow the cleared whitespace draft')
})

test('Ctrl+S steers queued occurrences FIFO inside one operation-barrier turn', async () => {
  const agent = fakeAgent(['a', 'b'])
  const barrier = new SessionOperationBarrier()
  const events: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const deps = makeDeps({ agent: () => agent, writerSection: (task) => barrier.runWriter('session-steer', task) })
  deps.writer = {
    prompt: async () => {
      events.push('draft')
      return { kind: 'committed' as const, value: undefined }
    },
    updateQueue: async (_sessionId, messageId) => {
      events.push(`queued:${messageId}:start`)

      await firstGate
      agent.inbox.remove(messageId)
      events.push(`queued:${messageId}:end`)
      return { kind: 'committed' as const, value: undefined }
    },
  }

  const steering = steerAll(deps, '', { draftHasPayload: false })
  assert.equal(barrier.activeWriters, 1, 'the whole FIFO sweep enters the barrier before it settles')
  let transitionRan = false
  const transition = barrier.runTransition(async () => { transitionRan = true; events.push('transition') })
  await Promise.resolve()
  assert.equal(transitionRan, false, 'a transition waits for the complete FIFO sweep')
  releaseFirst()
  assert.equal(await steering, 'ok')
  await transition
  assert.deepEqual(events, [
    'queued:a:start',
    'queued:a:end',
    'queued:b:start',
    'queued:b:end',
    'transition',
  ])
})

test('a transition that starts during an admitted steer must NOT truncate the FIFO sweep (writer-first)', async () => {
  // REAL production-shaped race: two queued occurrences, the first write
  // blocks, a REAL SessionTransitionGate transition starts (its task waits on
  // the operation barrier), then the first write releases. The admitted steer
  // writer must finish the WHOLE sweep before the transition runs.
  //
  // `useGateInFence` models the two wirings: `true` is the pre-fix production
  // (`fence: () => gate.busy`), `false` is the fixed production (the main
  // steer's fence carries only the surface lifetime). The gate/barrier are
  // real, so the test fails if the gate creeps back into the writer's fence.
  const runRace = async (useGateInFence: boolean): Promise<{
    outcome: Awaited<ReturnType<typeof steerAll>>
    steered: string[]
    events: string[]
    transitionRan: boolean
  }> => {
    const agent = fakeAgent(['a', 'b'])
    const barrier = new SessionOperationBarrier()
    const gate = new SessionTransitionGate()
    const events: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    const deps = makeDeps({
      agent: () => agent,
      writerSection: (task) => barrier.runWriter('session-steer', task),
    })
    deps.fence = useGateInFence ? () => gate.busy : () => false
    deps.writer = {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async (_sessionId, messageId) => {
        events.push(`${messageId}:start`)
        if (messageId === 'a') await firstGate
        agent.inbox.remove(messageId)
        agent.steered.push({ id: messageId, text: '' })
        events.push(`${messageId}:end`)
        return { kind: 'committed' as const, value: undefined }
      },
    }
    const steering = steerAll(deps, '', { draftHasPayload: false })
    assert.equal(barrier.activeWriters, 1, 'the admitted steer owns the barrier before it yields')
    let transitionRan = false
    const transition = gate.run(() => barrier.runTransition(async () => {
      transitionRan = true
      events.push('transition')
    }))
    // Let the queued transition start so `gate.busy` is true while the writer
    // is still admitted (and blocked on the first occurrence).
    await Promise.resolve()
    assert.equal(gate.busy, true, 'the real transition is executing while the writer is admitted')
    releaseFirst()
    const outcome = await steering
    await transition
    return { outcome, steered: agent.steered.map(message => message.id), events, transitionRan }
  }

  // Pre-fix production: the gate in the fence axis truncates the admitted
  // sweep after the FIRST occurrence — the regression this lock guards.
  const before = await runRace(true)
  assert.equal(before.outcome, 'stale')
  assert.deepEqual(before.steered, ['a'], 'the gate fence truncates the admitted FIFO sweep')
  assert.equal(before.transitionRan, true)

  // Fixed production: the WHOLE sweep is written, then the transition runs.
  const after = await runRace(false)
  assert.equal(after.outcome, 'ok')
  assert.deepEqual(after.steered, ['a', 'b'], 'the admitted writer completes the whole sweep')
  assert.deepEqual(after.events, ['a:start', 'a:end', 'b:start', 'b:end', 'transition'],
    'the transition waits for the WHOLE writer')
})

test('a child queue sweep stops before the next occurrence after a same-id Agent rollover', async () => {
  const oldAgent = fakeAgent(['a', 'b'])
  const replacement = fakeAgent(['b'], oldAgent.session.id)
  let current: FakeAgent = oldAgent
  const deps = makeDeps({ agent: () => current })
  const baseWriter = writerFor(() => current)
  deps.writer = {
    ...baseWriter,
    updateQueue: async (sessionId, messageId) => {
      const outcome = await baseWriter.updateQueue(sessionId, messageId, { kind: 'steer' })
      current = replacement
      return outcome
    },
  }

  const outcome = await steerAll(deps, '', { draftHasPayload: false })
  assert.equal(outcome, 'stale')
  assert.deepEqual(oldAgent.steered.map(message => message.id), ['a'], 'the old child receives only the first occurrence')
  assert.deepEqual(replacement.steered, [], 'the replacement child is never written by the old sweep')
})

test('a child queue sweep stops before the next occurrence after viewer exit', async () => {
  const child = fakeAgent(['a', 'b'])
  let current: FakeAgent | undefined = child
  const deps = makeDeps({ agent: () => current })
  const fixedWriter = writerFor(() => child)
  deps.writer = {
    ...fixedWriter,
    updateQueue: async (sessionId, messageId) => {
      const outcome = await fixedWriter.updateQueue(sessionId, messageId, { kind: 'steer' })
      current = undefined
      return outcome
    },
  }

  const outcome = await steerAll(deps, '', { draftHasPayload: false })
  assert.equal(outcome, 'stale')
  assert.deepEqual(child.steered.map(message => message.id), ['a'], 'closing the viewer fences the next child write')
})

test('non-empty draft takes priority over queue [A,B] and steers only draft C', async () => {
  const agent = fakeAgent(['A', 'B'])
  agent.status = 'running'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), 'C', { draftHasPayload: true })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(m => m.id), ['draft:C'])
  assert.deepEqual(agent.state.nextTurn.map(message => message.id), ['A', 'B'])
})

// ── runner Gate A (steerHasPayload): the empty-Ctrl+S gate, headless-pinned ───────────────

test('Gate A: DEFERRED START + empty draft + empty queue MUST be a no-op (ensureSession never runs)', () => {
  // The original bug: fresh session (liveAgent === undefined), empty Ctrl+S
  // used to create the session inside ensureSession() before the emptiness
  // was noticed. steerHasPayload(false, { onlyDraft: false, queuedCount: 0,
  // liveAgent: false }) must return false BEFORE any session work.
  assert.equal(steerHasPayload(false, { onlyDraft: false, queuedCount: 0, liveAgent: false }), false,
    'no payload + no session + no queue = nothing to steer')
})

test('Gate A: deferred start + NON-empty draft is a real steer (still eligible)', () => {
  assert.equal(steerHasPayload(true, { onlyDraft: false, queuedCount: 0, liveAgent: false }), true)
})

test('Gate A: live agent + empty draft + NON-empty queue steers (queue-only Ctrl+S)', () => {
  assert.equal(steerHasPayload(false, { onlyDraft: false, queuedCount: 2, liveAgent: true }), true)
  assert.equal(steerHasPayload(false, { onlyDraft: false, queuedCount: 0, liveAgent: true }), false)
})

test('Gate A: onlyDraft (busy-Enter) is judged on the draft verdict ALONE', () => {
  assert.equal(steerHasPayload(false, { onlyDraft: true, queuedCount: 3, liveAgent: true }), false,
    'busy-Enter steer of an empty draft no-ops even with a queue')
  assert.equal(steerHasPayload(true, { onlyDraft: true, queuedCount: 0, liveAgent: true }), true)
})

test('Gate A: an undefined verdict is a VERBATIM pass-through (legacy callers keep historical behavior)', () => {
  assert.equal(steerHasPayload(undefined, { onlyDraft: false, queuedCount: 0, liveAgent: false }), true)
  assert.equal(steerHasPayload(undefined, { onlyDraft: true, queuedCount: 0, liveAgent: true }), true)
})

test('an EXPLICIT payload claim takes priority over the queue even with empty text', async () => {
  // The runner owns shell/image semantics: an attachment-only draft can have
  // text='' and still claim payload=TRUE. That payload-bearing draft is the
  // whole gesture; the queued occurrences remain untouched.
  const agent = fakeAgent(['A', 'B'])
  agent.status = 'running'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), '', { draftHasPayload: true })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(m => m.id), ['draft:'],
    'payload=true + text="" steers the empty-text draft alone')
  assert.deepEqual(agent.state.nextTurn.map(message => message.id), ['A', 'B'],
    'payload=true leaves the queue untouched')
})

test('draftHasPayload=false + text non-empty + queue non-empty drops the draft (verdict wins)', async () => {
  // The inverse contract: verdict=false wins over non-empty text (which the
  // runner would only pass for a whitespace-draft with images consuming it
  // elsewhere). queue keeps steering.
  const agent = fakeAgent(['A', 'B'])
  agent.status = 'running'
  const outcome = await steerAll(makeDeps({ agent: () => agent }), '   ', { draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(m => m.id), ['A', 'B'],
    'verdict=false never rides the draft even when text is non-empty')
})

test('draftHasPayload undefined derives an empty draft and sweeps the queue', async () => {
  const agent = fakeAgent(['a'])
  agent.status = 'running'
  // Direct callers without the runner verdict still derive an empty draft,
  // which selects the queue-only gesture.
  const outcome = await steerAll(makeDeps({ agent: () => agent }), '')
  assert.equal(outcome, 'ok')
  assert.deepEqual(agent.steered.map(m => m.id), ['a'], 'an absent verdict derives queue-only semantics for empty text')
})

test('sessionUnchanged requires the same writer subject and generation', () => {
  const a = { session: { id: 'a' } }
  assert.equal(sessionUnchanged({ subject: a, generation: 1 }, a, 1), true)
  assert.equal(sessionUnchanged({ subject: a, generation: 1 }, a, 2), false, 'generation bump')
  assert.equal(sessionUnchanged({ subject: a, generation: 1 }, { session: { id: 'b' } }, 1), false, 'subject switch')
  assert.equal(sessionUnchanged({ subject: a, generation: 1 }, undefined, 1), false, 'subject gone')
})

test('mergeDraft preserves BOTH texts when the editor changed mid-send', () => {
  // Editor strictly empty: the submitted (unsent) draft comes back.
  assert.equal(mergeDraft('', 'old submitted'), 'old submitted')
  // Editor already holds the same text: it is still APPENDED. Text equality
  // is never an identity — the identical string could be an independent
  // operation's restore or the user's re-typed input (the review's minimal
  // counterexample), so it must never short-circuit.
  assert.equal(mergeDraft('old submitted', 'old submitted'), 'old submitted\n\nold submitted')
  // The user typed something new while the send was in flight: the newer
  // text stays on top AND the unsent submission is preserved beneath it —
  // nothing may vanish silently.
  const merged = mergeDraft('new draft typed during the send', 'old submitted')
  assert.ok(merged.includes('new draft typed during the send'), merged)
  assert.ok(merged.includes('old submitted'), `the unsent submission must survive:\n${merged}`)
  assert.equal(merged.indexOf('new draft typed during the send'), 0, 'the newer text leads')
})

test('a MERGED draft gets the merged notice, never the verbatim-retry notice', async () => {
  const agentA = fakeAgent(['a'])
  const agentB = fakeAgent(['z'])
  const notices: string[] = []
  const depsFactory = switchingIdentities({ first: agentA, second: agentB })
  const deps = depsFactory()
  deps.notify = (message, kind) => notices.push(`${kind}: ${message}`)
  // The restore returns FALSE: the draft was merged with newer input, so a
  // verbatim retry is not what happens next.
  const original = deps.restoreDraft
  deps.restoreDraft = () => { original('x'); return false }
  assert.equal(await steerAll(deps, 'draft'), 'stale')
  assert.ok(notices.some(note => note.includes('draft merged')), notices.join(' | '))
  assert.ok(!notices.some(note => note.includes('changed while sending')), 'the verbatim-retry notice must not be shown for a merged draft')
})

test('mergeDraft handles empty submissions and whitespace input', () => {
  // Nothing was submitted (queue-only Ctrl+S with an empty draft): no change.
  assert.equal(mergeDraft('new draft', ''), 'new draft')
  assert.equal(mergeDraft('', ''), '')
  // Strict empty check: whitespace-only editor is real input, never swallowed.
  assert.ok(mergeDraft('   ', 'old unsent').includes('old unsent'), mergeDraft('   ', 'old unsent'))
  assert.ok(mergeDraft('   ', 'old unsent').startsWith('   '), 'whitespace input must lead')
})

test('two INDEPENDENT operations with the SAME text both survive (no text-level dedup)', () => {
  // The review's repro: operation A submits 'same' and fails; the editor
  // clears, the user submits 'same' AGAIN (independent operation B) which
  // also fails; meanwhile the user typed 'new draft'. Both unsent
  // submissions are real user input — text equality must NOT dedup them.
  const afterA = mergeDraft('new draft', 'same')
  const afterB = mergeDraft(afterA, 'same')
  assert.ok(afterB.includes('new draft'), afterB)
  assert.equal(afterB.match(/same/g)?.length, 2, `both submissions must survive:\n${afterB}`)
  // Different-text operations behave the same (already covered above).
  // The content-already-present case is the MINIMAL counterexample, not a
  // shortcut: the editor holding exactly the submitted text is appended,
  // because it may be an INDEPENDENT restore of the same text — text
  // equality never means "already restored".
  assert.equal(mergeDraft('same', 'same'), 'same\n\nsame')
})

test('mergeDraft on an EMPTY editor: sequential same-text restores keep BOTH copies', () => {
  // The review's minimal counterexample, pure-function level: A and B both
  // submit `same` on an EMPTY editor, both fail; A restores first, then B.
  // The equality shortcut used to collapse B into A (one copy lost).
  const afterA = mergeDraft('', 'same')
  assert.equal(afterA, 'same')
  const afterB = mergeDraft(afterA, 'same')
  assert.equal(afterB.match(/same/g)?.length, 2, `both unsent submissions must survive:\n${afterB}`)
  // The restore order is symmetric (merge appends, so the reverse order
  // produces the same result).
  const reverse = mergeDraft(mergeDraft('', 'same'), 'same')
  assert.equal(reverse, afterB)
})

test('mergeDraft keeps the user\'s NEW third draft AND both same-text submissions', () => {
  // Two independent same-text operations fail while the user typed a THIRD,
  // different draft in the editor: all three contents must survive — the
  // user's newest text leads, both unsent submissions are preserved below.
  const afterFirst = mergeDraft('third draft', 'same')
  const afterSecond = mergeDraft(afterFirst, 'same')
  assert.ok(afterSecond.startsWith('third draft'), afterSecond)
  assert.equal(afterSecond.match(/same/g)?.length, 2, `both unsent submissions must survive:\n${afterSecond}`)
})

test('two INDEPENDENT same-text operations aborted stale: both restores keep both copies', async () => {
  // The review's minimal counterexample at the orchestration level: A and B
  // both submit `same` via Ctrl+S (the editor was cleared before each
  // onSteer fired, tui-app.ts), both sends go stale, A restores first, B
  // second. Each operation hits exactly one terminal branch and restores
  // EXACTLY once — the second restore must append, never dedup.
  let editor = ''
  const restored: string[] = []
  const agentA = fakeAgent(['a'])
  const agentB = fakeAgent(['b'])
  let agentReadsA = 0
  // Op A: the surface switches away between A's snapshot and delivery.
  const depsA = editorRestoreDeps({ agent: () => (agentReadsA += 1) <= 2 ? agentA : agentB, editor: () => editor, setEditor: (text) => { editor = text }, restored })
  assert.equal(await steerAll(depsA, 'same'), 'stale')
  // Op B runs against the settled surface; the generation bumps before
  // its delivery (the same switch completes).
  let generationReadsB = 0
  const depsB = editorRestoreDeps({
    agent: () => agentB,
    generation: () => (generationReadsB += 1) === 1 ? 7 : 8,
    editor: () => editor,
    setEditor: (text) => { editor = text },
    restored,
  })
  assert.equal(await steerAll(depsB, 'same'), 'stale')
  assert.deepEqual(restored, ['same', 'same'], 'each failed operation restores exactly once')
  assert.equal(editor.match(/same/g)?.length, 2, `both unsent submissions must survive:\n${editor}`)
})

test('two INDEPENDENT same-text operations plus a THIRD draft typed mid-flight: all three survive', async () => {
  // Two sends go stale and BOTH restores merge into a third, different
  // draft typed before them. All three contents survive — the user's
  // newest text leads, neither unsent submission is dropped.
  const agentA = fakeAgent(['a'])
  const agentZ = fakeAgent(['z'])
  let editor = 'third draft' // the user's own draft is what the user sees
  const restored: string[] = []
  let readsA = 0
  const depsA = editorRestoreDeps({ agent: () => (readsA += 1) <= 2 ? agentA : agentZ, editor: () => editor, setEditor: (text) => { editor = text }, restored })
  assert.equal(await steerAll(depsA, 'same'), 'stale')
  let readsB = 0
  const depsB = editorRestoreDeps({ agent: () => (readsB += 1) <= 2 ? agentZ : agentA, editor: () => editor, setEditor: (text) => { editor = text }, restored })
  assert.equal(await steerAll(depsB, 'same'), 'stale')
  assert.equal(editor.match(/same/g)?.length, 2, `both unsent submissions must survive:\n${editor}`)
  assert.ok(editor.startsWith('third draft'), `the user's newest text leads:\n${editor}`)
  assert.equal(restored.length, 2, 'each failed operation restores exactly once')
})

test('two INDEPENDENT different-text operations failing in sequence: both survive', async () => {
  const agentA = fakeAgent(['a'])
  const agentB = fakeAgent(['b'])
  const agentC = fakeAgent(['c'])
  let editor = ''
  const restored: string[] = []
  let readsA = 0
  const depsA = editorRestoreDeps({ agent: () => (readsA += 1) <= 2 ? agentA : agentB, editor: () => editor, setEditor: (text) => { editor = text }, restored })
  assert.equal(await steerAll(depsA, 'alpha'), 'stale')
  let readsB = 0
  const depsB = editorRestoreDeps({ agent: () => (readsB += 1) <= 2 ? agentB : agentC, editor: () => editor, setEditor: (text) => { editor = text }, restored })
  assert.equal(await steerAll(depsB, 'beta'), 'stale')
  assert.deepEqual(restored, ['alpha', 'beta'], 'each failed operation restores exactly once')
  assert.ok(editor.includes('alpha') && editor.includes('beta'), `both submissions must survive:\n${editor}`)
})

test('same-text operations across a SESSION SWITCH: the stale copy survives untouched', async () => {
  // A's send is captured against session S1, the user switches to B, and
  // A's delivery hits the re-validation. A restores its submission into
  // the editor; B's own submission was delivered normally before the
  // switch's stale restore merged in.
  const agentA = fakeAgent(['a'], 'session-a')
  const agentB = fakeAgent(['z'], 'session-b')
  let editor = ''
  const restored: string[] = []
  let reads = 0
  const depsA = editorRestoreDeps({ agent: () => (reads += 1) <= 2 ? agentA : agentB, editor: () => editor, setEditor: (text) => { editor = text }, restored })
  assert.equal(await steerAll(depsA, 'same'), 'stale')
  // The NEW session (agentB) already received one queued message; the
  // stale restore merged A's editor draft back.
  assert.deepEqual(agentB.steered, [], 'the stale send must not deliver')
  assert.equal(editor, 'same', 'the stale restore lands verbatim on the empty editor')
})

// ── review round 4: the session-transition write fence ─────────────────────

test('the transition fence refuses the write, restores the draft and never calls steer/followup', async () => {
  const agent = fakeAgent([])
  const writes: string[] = []
  const writespied = new Proxy(agent, {
    get(target, prop, receiver) {
      if (prop === 'steer' || prop === 'followup') {
        return (message: unknown): void => { writes.push(String(prop)) }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const notices: string[] = []
  const restored: string[] = []
  const deps = makeDeps({ agent: () => writespied as never, notices, restored })
  deps.fence = () => true
  deps.fenceNotice = () => 'a session transition is in progress — try again in a moment'
  const outcome = await steerAll(deps, 'draft')
  assert.equal(outcome, 'stale')
  assert.deepEqual(writes, [], 'the fence must never let steer/followup reach the agent')
  assert.deepEqual(restored, ['draft'], 'the draft comes back')
  assert.deepEqual(notices, ['info: a session transition is in progress — try again in a moment'])
})

test('a TransitionInProgressError from the barrier refuses with the fence notice', async () => {
  const agent = fakeAgent([])
  const notices: string[] = []
  const restored: string[] = []
  const deps = makeDeps({ agent: () => agent, notices, restored })
  deps.writerSection = async () => { throw new TransitionInProgressError() }
  deps.fenceNotice = () => 'a session transition is in progress — try again in a moment'
  const outcome = await steerAll(deps, 'draft')
  assert.equal(outcome, 'stale')
  assert.deepEqual(agent.steered, [], 'no delivery during a transition')
  assert.deepEqual(restored, ['draft'], 'the draft comes back')
  assert.deepEqual(notices, ['info: a session transition is in progress — try again in a moment'])
})

test('a stale writer admission (SessionScopeSupersededError) refuses stale and restores the draft', async () => {
  const agent = fakeAgent([])
  const notices: string[] = []
  const restored: string[] = []
  const deps = makeDeps({ agent: () => agent, notices, restored })
  deps.writerSection = async () => { throw new SessionScopeSupersededError() }
  // The PRODUCTION wiring configures a transition-specific fence notice: a stale
  // capture must still take the STALE notice, never the transition one.
  deps.fenceNotice = () => 'a session transition is in progress — try again in a moment'
  const outcome = await steerAll(deps, 'draft')
  assert.equal(outcome, 'stale')
  assert.deepEqual(agent.steered, [], 'no delivery for a superseded capture')
  assert.deepEqual(restored, ['draft'], 'the draft comes back')
  assert.deepEqual(notices, ['info: changed while sending'],
    'a stale capture takes the refusal path (the draft is restored)')
})

test('the fence is a no-op when no transition is in flight', async () => {
  const agent = fakeAgent([])
  const writes: string[] = []
  const spied = new Proxy(agent, {
    get(target, prop, receiver) {
      if (prop === 'steer' || prop === 'followup') {
        return (message: unknown): void => { writes.push(String(prop)) }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const deps = makeDeps({ agent: () => spied as never })
  deps.writer = {
    ...deps.writer,
    prompt: async (_sessionId, message, mode) => {
      if (mode === 'steer') spied.steer(message)
      else spied.followup(message)
      return { kind: 'committed' as const, value: undefined }
    },
  }
  deps.fence = () => false
  const outcome = await steerAll(deps, 'draft')
  assert.equal(outcome, 'ok')
  assert.deepEqual(writes, ['steer'], 'a running agent takes the draft as a steer')
})

test('refuseByTransitionFence restores the draft verbatim and notifies the retry hint', () => {
  let editor = ''
  const notices: string[] = []
  refuseByTransitionFence('hello', () => editor, (text) => { editor = text }, (m: string, k: 'info' | 'error') => notices.push(`${k}: ${m}`))
  assert.equal(editor, 'hello', 'the refused submission comes back verbatim on an empty editor')
  assert.deepEqual(notices, ['info: a session transition is in progress — try again in a moment'])
})

test('refuseByTransitionFence MERGES newer input below the unsent submission', () => {
  let editor = 'newer draft'
  const notices: string[] = []
  refuseByTransitionFence('older unsent', () => editor, (text) => { editor = text }, (m: string, k: 'info' | 'error') => notices.push(`${k}: ${m}`))
  assert.ok(editor.includes('newer draft') && editor.includes('older unsent'), 'nothing is lost')
  assert.deepEqual(notices, ['info: the draft changed while transitioning — review it before submitting again'])
})

test('dsh-web steer stops at a convergent missing occurrence without a draft prompt', async () => {
  const agent = fakeAgent(['a', 'b'])
  const calls: string[] = []
  const restored: string[] = []
  const deps = makeDeps({ agent: () => agent, restored })
  deps.writer = {
    prompt: async (_sessionId, message, mode) => {
      calls.push(`prompt:${mode}:${(message as { id: string }).id}`)
      return { kind: 'committed' as const, value: undefined }
    },
    updateQueue: async (_sessionId, messageId) => {
      calls.push(`queue:${messageId}`)
      if (messageId === 'a') agent.inbox.remove(messageId)
      return messageId === 'a'
        ? { kind: 'committed' as const, value: undefined }
        : { kind: 'rejected' as const, error: { code: 'session/steer-unavailable', message: 'steering closed' } }
    },
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'ok')
  assert.deepEqual(calls, ['queue:a', 'queue:b'], 'a queue-only gesture stops without an extra prompt')
  assert.deepEqual(agent.state.nextTurn.map(message => message.id), ['b'], 'the unavailable occurrence remains queued')
  assert.deepEqual(restored, [], 'a convergent queue miss does not restore or replay an old occurrence')
})

test('steer does not include queue occurrences added after its initial snapshot', async () => {
  const agent = fakeAgent(['a', 'b'])
  const calls: string[] = []
  const deps = makeDeps({ agent: () => agent })
  deps.writer = {
    prompt: async () => ({ kind: 'committed' as const, value: undefined }),
    updateQueue: async (_sessionId, messageId) => {
      calls.push(messageId)
      agent.inbox.remove(messageId)
      if (messageId === 'a') agent.state.nextTurn.push({ id: 'c' })
      return { kind: 'committed' as const, value: undefined }
    },
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'ok')
  assert.deepEqual(calls, ['a', 'b'])
  assert.deepEqual(agent.state.nextTurn.map(message => message.id), ['c'])
})

test('a genuine per-occurrence steer refusal stops the empty-draft queue sweep', async () => {
  const agent = fakeAgent(['a'])
  const restored: string[] = []
  const calls: string[] = []
  const deps = makeDeps({ agent: () => agent, restored })
  deps.writer = {
    prompt: async () => {
      calls.push('prompt')
      return { kind: 'committed' as const, value: undefined }
    },
    updateQueue: async () => ({ kind: 'rejected' as const, error: { code: 'transport/failure', message: 'write failed' } }),
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'stale')
  assert.deepEqual(calls, [], 'a queue-only gesture has no separate draft prompt')
  assert.deepEqual(restored, [], 'there is no draft payload to restore')
})

test('an indeterminate per-occurrence steer stops without retrying or prompting', async () => {
  const agent = fakeAgent(['a'])
  const restored: string[] = []
  const calls: string[] = []
  const deps = makeDeps({ agent: () => agent, restored })
  deps.writer = {
    prompt: async () => {
      calls.push('prompt')
      return { kind: 'committed' as const, value: undefined }
    },
    updateQueue: async () => ({ kind: 'indeterminate' as const, error: { code: 'transport/unknown', message: 'unknown' } }),
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'indeterminate')
  assert.deepEqual(calls, [], 'an indeterminate queue-only gesture has no draft prompt')
  assert.deepEqual(restored, [], 'there is no draft payload to restore')
})

test('the empty-queue classic steer delivers through the SessionWriter, never a direct agent call', async () => {
  // The empty-queue path (queue == 0 + Ctrl+S + draft) previously called
  // now.steer/now.followup DIRECTLY, bypassing the semantic port. It must
  // go through the writer seam: writer.prompt with an explicit mode exactly once,
  // and the agent's own steer/followup NEVER called.
  for (const status of ['running', 'idle'] as const) {
    const agent = fakeAgent([])
    agent.status = status
    const writerCalls: string[] = []
    const deps = makeDeps({ agent: () => agent })
    deps.writer = {
      prompt: async (sessionId, message, mode) => {
        writerCalls.push(`${mode}:${sessionId}:${(message as { id: string }).id}`)
        return { kind: 'committed' as const, value: undefined }
      },
      updateQueue: async () => {
        writerCalls.push('updateQueue')
        return { kind: 'committed' as const, value: undefined }
      },
    }
    const outcome = await steerAll(deps, 'hello')
    assert.equal(outcome, 'ok')
    assert.equal(agent.steered.length, 0, `${status}: the agent's own steer is NEVER called directly`)
    assert.equal(agent.followed.length, 0, `${status}: the agent's own followup is NEVER called directly`)
    if (status === 'running') {
      assert.deepEqual(writerCalls, ['steer:session-steer:draft:hello'], 'running → writer.prompt(steer) exactly once')
    } else {
      assert.deepEqual(writerCalls, ['queue:session-steer:draft:hello'], 'idle → writer.prompt(queue) exactly once')
    }
  }
})

test('semantic steer rejection restores the draft and does not claim delivery', async () => {
  const agent = fakeAgent([])
  const restored: string[] = []
  const notices: string[] = []
  const deps = makeDeps({ agent: () => agent, restored, notices })
  deps.writer = {
    prompt: async () => ({ kind: 'rejected' as const, error: { code: 'session/not-found', message: 'session is gone' } }),
    updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
  }
  assert.equal(await steerAll(deps, 'draft'), 'stale')
  assert.deepEqual(restored, ['draft'])
  assert.deepEqual(agent.steered, [])
  assert.deepEqual(agent.followed, [])
  assert.deepEqual(notices, ['error: changed while sending'])
})

test('semantic steer indeterminate outcome stays absent and never retries', async () => {
  const agent = fakeAgent([])
  const restored: string[] = []
  const notices: string[] = []
  const deps = makeDeps({ agent: () => agent, restored, notices })
  let calls = 0
  deps.writer = {
    prompt: async () => {
      calls += 1
      return { kind: 'indeterminate' as const, error: { code: 'transport/unknown', message: 'unknown' } }
    },
    updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
  }
  assert.equal(await steerAll(deps, 'draft'), 'indeterminate')
  assert.equal(calls, 1)
  assert.deepEqual(restored, [])
  assert.deepEqual(notices, ['error: the session write outcome is indeterminate — do not retry automatically'])
})

test('a proven rejection reaches the owner seam with its code/message and settles nothing itself', async () => {
  const agent = fakeAgent([])
  const restored: string[] = []
  const notices: string[] = []
  const rejected: { code: string; message: string; count: number }[] = []
  const deps = makeDeps({ agent: () => agent, restored, notices })
  deps.onRejected = (error, steeredCount) => { rejected.push({ code: error.code, message: error.message, count: steeredCount }) }
  deps.writer = {
    prompt: async () => ({
      kind: 'rejected' as const,
      error: { code: 'session/writer-held', message: 'session is held by another writer — wait for it to release' },
    }),
    updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
  }
  assert.equal(await steerAll(deps, 'draft'), 'stale')
  assert.deepEqual(rejected, [{
    code: 'session/writer-held',
    message: 'session is held by another writer — wait for it to release',
    count: 0,
  }], 'the refusal identity reaches the owner BEFORE any settlement')
  assert.deepEqual(restored, [], 'the helper does not restore behind the owner')
  assert.deepEqual(notices, [], 'the helper emits no user-facing notice for a proven refusal')
})

test('a queue-occurrence rejection carries the steered count to the owner seam', async () => {
  const agent = fakeAgent(['a', 'b'])
  const rejected: { code: string; count: number }[] = []
  const notices: string[] = []
  const deps = makeDeps({ agent: () => agent, notices })
  deps.onRejected = (error, steeredCount) => { rejected.push({ code: error.code, count: steeredCount }) }
  deps.writer = {
    prompt: async () => ({ kind: 'committed' as const, value: undefined }),
    updateQueue: async (_sessionId, messageId) => messageId === 'a'
      ? { kind: 'committed' as const, value: undefined }
      : { kind: 'rejected' as const, error: { code: 'session/writer-held', message: 'session is held' } },
  }
  assert.equal(await steerAll(deps, '', { draftHasPayload: false }), 'stale')
  assert.deepEqual(rejected, [{ code: 'session/writer-held', count: 1 }],
    'the owner learns how many occurrences were steered before the refusal')
  assert.deepEqual(notices, [], 'the helper emits no generic queue-stopped notice')
})
test('a child-archive dispatch refusal mutates no queue occurrence and states the archive fact', async () => {
  const agent = fakeAgent(['m1', 'm2'])
  const notices: string[] = []
  const restored: string[] = []
  let admitted = 0
  const deps = makeDeps({
    agent: () => agent,
    notices,
    restored,
    dispatchAdmission: () => {
      admitted += 1
      throw new SessionArchivedAdmissionError('session-child', 'archived')
    },
  })
  const outcome = await steerAll(deps, '', { draftHasPayload: false })
  assert.equal(outcome, 'stale')
  assert.equal(admitted, 1, 'the admission runs immediately before the first dispatch')
  assert.deepEqual(agent.steered, [], 'no child inbox occurrence was committed')
  assert.deepEqual(agent.state.nextTurn, [{ id: 'm1' }, { id: 'm2' }], 'the child queue stays intact')
  assert.ok(notices.some(notice => notice.includes('Session archived — resolve or unarchive')),
    `the archive fact is stated: ${JSON.stringify(notices)}`)
})

test('an admitted sweep keeps its later occurrences after a later archive observation', async () => {
  const agent = fakeAgent(['m1', 'm2'])
  const notices: string[] = []
  let admitted = 0
  let archiveObserved = false
  const deps = makeDeps({
    agent: () => agent,
    notices,
    dispatchAdmission: () => {
      admitted += 1
      if (archiveObserved) throw new SessionArchivedAdmissionError('session-child', 'archived')
    },
  })
  const baseWriter = deps.writer
  deps.writer = {
    prompt: baseWriter.prompt,
    updateQueue: async (sessionId, itemId, action) => {
      const outcome = await baseWriter.updateQueue(sessionId, itemId, action)
      // The archive fact is observed only AFTER the first occurrence's Host
      // outcome: the admitted sweep must still settle the second occurrence.
      archiveObserved = true
      return outcome
    },
  }
  const outcome = await steerAll(deps, '', { draftHasPayload: false })
  assert.equal(outcome, 'ok')
  assert.equal(admitted, 1, 'ONE admission for the admitted sweep, never per occurrence')
  assert.deepEqual(agent.state.nextTurn, [], 'both admitted occurrences were steered')
  assert.ok(!notices.some(notice => notice.includes('archived')), 'no stale archive refusal for the admitted sweep')
})
