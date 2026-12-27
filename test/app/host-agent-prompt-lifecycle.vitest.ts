/** Host prompt ownership and exact Turn-boundary lifecycle. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { installTuiPromptTurnLatch } from '../../src/app/agent/turn-policy.ts'
import { HostAgentPromptOwner } from '../../src/app/host/features/agent-prompt.ts'

test('the latch samples ONCE at turn/start, freezes for the Turn, and clears only at the matching turn/end', () => {
  // A minimal synchronous event plane matching the official `session/event`
  // contract (the real one is covered by the assembly test below).
  const listeners: Array<(session: { id: string }, event: { type: string; data?: unknown }) => void> = []
  const source = {
    on: (_event: 'session/event', listener: (session: { id: string }, event: { type: string; data?: unknown }) => void) => {
      listeners.push(listener)
      return () => { listeners.splice(listeners.indexOf(listener), 1) }
    },
  }
  const sessionA = { id: 'session-a' }
  const sessionB = { id: 'session-b' }
  let samples = 0
  let next: { eligible: boolean; focus: boolean } = { eligible: true, focus: false }
  const latch = installTuiPromptTurnLatch(source, sessionA, () => {
    samples += 1
    return next
  })
  try {
    const emit = (session: { id: string }, type: string, turn: number): void => {
      for (const listener of [...listeners]) listener(session, { type, data: { turn } })
    }
    assert.equal(latch.currentTurn(), undefined, 'between Turns there is no policy')
    // Another Session's boundary never moves this latch.
    emit(sessionB, 'turn/start', 1)
    assert.equal(latch.currentTurn(), undefined)
    assert.equal(samples, 0, 'a foreign Session never samples this Agent')
    // A REPLACED same-id Session object never moves this latch either.
    emit({ id: 'session-a' }, 'turn/start', 1)
    assert.equal(samples, 0, 'a replaced same-id Session never samples this Agent')
    // The first real boundary samples ONCE and freezes.
    emit(sessionA, 'turn/start', 1)
    assert.deepEqual(latch.currentTurn(), { eligible: true, focus: false })
    assert.equal(samples, 1)
    // A later viewer change must NOT move the frozen Turn.
    next = { eligible: false, focus: true }
    assert.deepEqual(latch.currentTurn(), { eligible: true, focus: false },
      'the sampled policy is frozen for exactly this Turn')
    assert.equal(samples, 1, 'the sampler is called once per Turn')
    // A stale (wrong Turn number) or replaced-object end boundary must NOT
    // clear the frozen Turn.
    emit(sessionA, 'turn/end', 2)
    emit({ id: 'session-a' }, 'turn/end', 1)
    assert.deepEqual(latch.currentTurn(), { eligible: true, focus: false },
      'only the exact matching turn/end clears the frozen Turn')
    // The exact matching turn/end clears.
    emit(sessionA, 'turn/end', 1)
    assert.equal(latch.currentTurn(), undefined, 'the matching turn/end clears the latch')
    // The next Turn resamples the CURRENT viewers.
    emit(sessionA, 'turn/start', 2)
    assert.deepEqual(latch.currentTurn(), { eligible: false, focus: true })
    assert.equal(samples, 2)
    // Disposal removes exactly this listener and clears the policy.
    latch.dispose()
    emit(sessionA, 'turn/end', 2)
    emit(sessionA, 'turn/start', 3)
    assert.equal(samples, 2, 'a disposed latch never samples again')
    assert.equal(listeners.length, 0, 'the listener was removed')
  } finally {
    latch.dispose()
  }
})

test('a remounted latch never reconstructs a Turn that started before it existed', () => {
  // Plan §8.5 (Host remount): an already-open Turn has no authoritative
  // previous Focus snapshot — the latch must FAIL CLOSED (no TUI policy for
  // the remainder of that Turn), never reconstruct one from current views.
  const listeners: Array<(session: { id: string }, event: { type: string; data?: unknown }) => void> = []
  const source = {
    on: (_event: 'session/event', listener: (session: { id: string }, event: { type: string; data?: unknown }) => void) => {
      listeners.push(listener)
      return () => { listeners.splice(listeners.indexOf(listener), 1) }
    },
  }
  const sessionA = { id: 'session-a' }
  const emit = (session: { id: string }, type: string, turn: number): void => {
    for (const listener of [...listeners]) listener(session, { type, data: { turn } })
  }
  // The Turn (turn 1) is ALREADY open when the latch installs mid-Turn.
  let samplingAllowed = false
  const latch = installTuiPromptTurnLatch(source, sessionA, () => {
    if (!samplingAllowed) throw new Error('a remounted latch must never sample an already-open Turn')
    return { eligible: true, focus: false }
  })
  try {
    assert.equal(latch.currentTurn(), undefined,
      'no snapshot is reconstructed for a Turn that started before the latch existed')
    // The already-open Turn's own end boundary changes nothing.
    emit(sessionA, 'turn/end', 1)
    assert.equal(latch.currentTurn(), undefined)
    // The NEXT Turn freezes normally from the current viewers.
    samplingAllowed = true
    emit(sessionA, 'turn/start', 2)
    assert.deepEqual(latch.currentTurn(), { eligible: true, focus: false },
      'the next Turn samples at its own boundary like any other')
  } finally {
    latch.dispose()
  }
})

test('the Host prompt owner releases every observer and section at dispose, and remounts cleanly', () => {
  // ONE roster-observer pair per owner lifetime: dispose() releases the
  // agent/created + agent/disposed listeners and unregisters every installed
  // section; a late roster event installs nothing; a remount is a fresh owner.
  const listeners = new Map<string, Array<(payload: { agent: unknown }) => void>>()
  const emit = (event: string, agent: unknown): void => {
    for (const listener of [...listeners.get(event) ?? []]) listener({ agent })
  }
  const ctx = {
    on(event: string, listener: (payload: { agent: unknown }) => void) {
      listeners.set(event, [...listeners.get(event) ?? [], listener])
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener))
      }
    },
    effect(fn: () => () => void) {
      fn()
    },
    reflect: { get: () => ({ list: () => [makeAgent('a1')] }) },
  }
  const registered: string[] = []
  const unregistered: string[] = []
  const assembleListeners = new Map<string, Set<unknown>>()
  const makeAgent = (id: string, origin = 'user'): unknown => ({
    id,
    session: { id, header: { origin } },
    ctx: {
      get: (name: string) => (name === 'systemPrompt' ? {
        section: (spec: { name: string }) => {
          registered.push(`${id}:${spec.name}`)
          return () => { unregistered.push(`${id}:${spec.name}`) }
        },
        assemble: async () => ({ sections: [] }),
      } : undefined),
      on: (event: string, listener: unknown) => {
        assert.equal(event, 'system-prompt/assemble', 'the Agent scope registers only the prompt waterfall')
        const listeners = assembleListeners.get(id) ?? new Set<unknown>()
        listeners.add(listener)
        assembleListeners.set(id, listeners)
        return () => { listeners.delete(listener) }
      },
    },
  })
  const options = {
    ctx,
    voters: { snapshotVoters: () => ({ eligible: false, focus: false }) },
    preferences: {
      progressUpdates: () => ({ mode: 'off' }),
      responseStyle: () => ({ style: 'concise' }),
      gitAttribution: () => ({ mode: 'product' }),
    },
  }
  const owner = new HostAgentPromptOwner(ctx as never, options as never)
  owner.installLiveAgents()
  assert.equal(registered.length, 5,
    'the four policy sections plus the shared append baseline install once on the live Agent')
  assert.equal(assembleListeners.get('a1')?.size, 1,
    'the live Agent installs exactly one scoped system-prompt/assemble waterfall listener')
  emit('agent/created', makeAgent('a2'))
  assert.equal(registered.length, 10, 'a later Agent installs through the roster event')
  assert.equal(assembleListeners.get('a2')?.size, 1,
    'a later Agent installs its own scoped system-prompt/assemble waterfall listener')
  owner.dispose()
  assert.equal(listeners.get('agent/created')?.length, 0, 'dispose releases the created observer')
  assert.equal(listeners.get('agent/disposed')?.length, 0, 'dispose releases the disposed observer')
  assert.equal(unregistered.length, 10, 'dispose unregisters every installed section')
  assert.equal(listeners.get('session/event')?.length, 0, 'dispose releases every Turn listener')
  assert.equal(assembleListeners.get('a1')?.size, 0, 'dispose unregisters the a1 prompt waterfall listener')
  assert.equal(assembleListeners.get('a2')?.size, 0, 'dispose unregisters the a2 prompt waterfall listener')
  emit('agent/created', makeAgent('a3'))
  assert.equal(registered.length, 10, 'a disposed owner never installs again')
  assert.equal(assembleListeners.has('a3'), false, 'a disposed owner registers no prompt waterfall listener')
  emit('agent/created', makeAgent('sub-1', 'subagent'))
  emit('agent/created', makeAgent('side-1', 'side'))
  assert.equal(assembleListeners.has('sub-1'), false, 'a subagent Session gets no prompt waterfall listener')
  assert.equal(assembleListeners.has('side-1'), false, 'a side Session gets no prompt waterfall listener')
  // A remount is a fresh owner over the same Host state.
  const remounted = new HostAgentPromptOwner(ctx as never, options as never)
  remounted.installLiveAgents()
  assert.equal(registered.length, 15, 'the remounted owner installs on the live Agent exactly once')
  assert.equal(assembleListeners.get('a1')?.size, 1, 'the remounted owner installs the prompt waterfall listener again')
  remounted.dispose()
  assert.equal(unregistered.length, 15, 'the remounted owner releases everything it installed')
  assert.equal(assembleListeners.get('a1')?.size, 0, 'the remounted owner releases the prompt waterfall listener')
})
