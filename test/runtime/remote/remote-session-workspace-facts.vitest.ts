/**
 * Remote Workspace facts against controlled official Client faces, including
 * classification, explicit and incremental reads, Workspace follow and Inspector.
 * Structural authority doubles; no installed Host/Client wire is claimed.
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import {
  ACTIVITY_READ_CAPACITY,
  WORKSPACE_RESUME_TIMEOUT_MS,
  RemoteSessionWorkspaceFacts,
  type RemoteStreamItemLike,
  SESSION_FACTS_READ_CONCURRENCY,
  classifyReadFailure,
  createRemoteSessionBrowserStatus,
  deriveAttention,
  readPending,
  readQuestionProjection,
  type RemoteSessionFactsRemotes,
  type RemoteSessionWorkspaceFactsSource,
} from '../../../src/runtime/remote/session-workspace-facts-remote.ts'
import type { RemoteWorkspaceFollowFrameLike, RemoteWorkspaceNamespaceLike } from '../../../src/runtime/remote/session-lifecycle-remote.ts'
import type {
  RemoteConnectionGenerationSource,
  RemoteSessionsReadSource,
} from '../../../src/runtime/remote/session-reader-remote.ts'
import { SupersededReadError } from '../../../src/runtime/read-error.ts'
import type { SessionBrowserStatusView } from '../../../src/runtime/session-browser-status.ts'
import type { SessionSummary } from '../../../src/runtime/session-reader-port.ts'
import type { SessionPendingKind, WorkspaceFactsFrame } from '../../../src/runtime/session-workspace-facts-port.ts'
import type { RemoteProjectionValues } from '../../../src/runtime/remote/session-reader-remote.ts'
import {
  TestRemoteStreamCarrierError,
  unconfiguredWorkspaceStream,
} from '../../support/remote-session-workspace-source.ts'

// ── L1: the fixed classification ────────────────────────────────────────────

const KNOWN_IDLE = { kind: 'known' as const, running: false, pendingKinds: [] as readonly SessionPendingKind[] }

test('an approval pending input classifies as approval', () => {
  const facts = deriveAttention({ kind: 'known', running: true, pendingKinds: ['approval'] }, { kind: 'unknown' })
  assert.equal(facts.attention, 'approval')
  assert.equal(facts.attentionSourceState, 'known')
})

test('plan-review comes ONLY from the official AskUserQuestionItem intent', () => {
  const review = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: { active: [{ callId: 'c1', state: 'open', questions: [{ id: 'q', question: 'plan?', intent: { kind: 'plan-review', approve: 'Go' } }] }], settled: [] },
      inbox: { 'next-step': [], 'next-turn': [] },
    },
  })
  assert.deepEqual(
    deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, review).attention,
    'plan-review',
  )
  // Only the OPEN pending candidates count: an unrelated continued plan-review
  // must not relabel a different currently-pending question.
  const unrelatedContinued = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: {
        active: [
          { callId: 'old', state: 'continued', questions: [{ id: 'q', question: 'p', intent: { kind: 'plan-review', approve: 'Go' } }] },
          { callId: 'now', state: 'open', questions: [{ id: 'q', question: 'Continue?' }] },
        ],
        settled: [],
      },
      inbox: { 'next-step': [], 'next-turn': [] },
    },
  })
  assert.equal(deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, unrelatedContinued).attention, 'question',
    'a continued plan-review never labels the current open question')
  // Multiple open candidates with mixed intents are not guessed as plan-review.
  const mixedOpen = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: {
        active: [
          { callId: 'a', state: 'open', questions: [{ id: 'q', question: 'p', intent: { kind: 'plan-review', approve: 'Go' } }] },
          { callId: 'b', state: 'open', questions: [{ id: 'q', question: 'plain' }] },
        ],
        settled: [],
      },
      inbox: { 'next-step': [], 'next-turn': [] },
    },
  })
  assert.equal(deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, mixedOpen).attention, 'question')
  // An open plan-review whose reply is already queued is not the pending one.
  const queuedReview = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: { active: [{ callId: 'a', state: 'open', questions: [{ id: 'q', question: 'p', intent: { kind: 'plan-review', approve: 'Go' } }] }], settled: [] },
      inbox: { 'next-step': [], 'next-turn': [{ source: { kind: 'user-question-reply', callId: 'a' } }] },
    },
  })
  assert.equal(deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, queuedReview).attention, 'question')
  // The unreadable-inbox case keeps the generic question label.
  const noInboxReview = readQuestionProjection({
    kind: 'sequenced',
    values: { userQuestions: { active: [{ callId: 'a', state: 'open', questions: [{ id: 'q', question: 'p', intent: { kind: 'plan-review', approve: 'Go' } }] }], settled: [] } },
  })
  assert.equal(deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, noInboxReview).attention, 'question')
  // A title/snippet/option label never becomes a plan-review signal.
  const textOnly = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: { active: [{ callId: 'c1', state: 'open', questions: [{ id: 'q', question: 'plan-review', header: 'plan-review', options: [{ label: 'plan-review' }] }] }], settled: [] },
      inbox: { 'next-step': [], 'next-turn': [] },
    },
  })
  assert.equal(deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, textOnly).attention, 'question')
})

test('an unknown pending kind is never guessed as question or approval', () => {
  const facts = deriveAttention({ kind: 'known', running: true, pendingKinds: ['other'] }, { kind: 'unknown' })
  assert.equal(facts.attention, 'unknown')
  assert.equal(facts.attentionSourceState, 'unknown')
})

test('a pending question without a readable projection stays a question', () => {
  const facts = deriveAttention({ kind: 'known', running: true, pendingKinds: ['question'] }, { kind: 'unknown' })
  assert.equal(facts.attention, 'question')
  assert.equal(facts.attentionSourceState, 'known')
  assert.equal(facts.continuedQuestionCallIds, undefined)
})

test('none requires BOTH official sources to be readable and empty', () => {
  const empty = readQuestionProjection({
    kind: 'sequenced',
    values: { userQuestions: { active: [], settled: [] }, inbox: { 'next-step': [], 'next-turn': [] } },
  })
  assert.equal(deriveAttention(KNOWN_IDLE, empty).attention, 'none')
  // projection null / migration-required / missing unit are unknown, never none.
  assert.equal(deriveAttention(KNOWN_IDLE, readQuestionProjection(null)).attention, 'unknown')
  assert.equal(deriveAttention(KNOWN_IDLE, readQuestionProjection({ kind: 'migration-required', values: {} })).attention, 'unknown')
  assert.equal(deriveAttention(KNOWN_IDLE, readQuestionProjection({ kind: 'sequenced', values: { inbox: {} } })).attention, 'unknown')
  // an unreadable inbox cannot confirm that no continued call is answerable.
  const noInbox = readQuestionProjection({
    kind: 'sequenced',
    values: { userQuestions: { active: [{ callId: 'c1', state: 'continued', questions: [] }], settled: [] } },
  })
  assert.equal(deriveAttention(KNOWN_IDLE, noInbox).attention, 'unknown')
  assert.equal(deriveAttention(KNOWN_IDLE, noInbox).continuedQuestionCallIds, undefined)
})

test('a continued call is a late-answer candidate unless its reply is already queued', () => {
  const continued = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: { active: [{ callId: 'c1', state: 'continued', questions: [] }, { callId: 'c2', state: 'continued', questions: [] }], settled: [] },
      inbox: { 'next-step': [], 'next-turn': [{ source: { kind: 'user-question-reply', callId: 'c2' } }] },
    },
  })
  assert.deepEqual(continued.kind === 'known' ? continued.queuedReplyCallIds : undefined, new Set(['c2']))
  const facts = deriveAttention(KNOWN_IDLE, continued)
  assert.equal(facts.attention, 'question')
  assert.deepEqual(facts.continuedQuestionCallIds, ['c1'], 'the queued callId is not answerable')
  // A pendingInput=[] sample never overrides a real continued answerable call.
  assert.equal(facts.attentionSourceState, 'known')
  const mixedContinued = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: {
        active: [
          { callId: 'c1', state: 'continued', questions: [{ id: 'q', question: 'p', intent: { kind: 'plan-review', approve: 'Go' } }] },
          { callId: 'c2', state: 'continued', questions: [{ id: 'q', question: 'plain' }] },
        ],
        settled: [],
      },
      inbox: { 'next-step': [], 'next-turn': [] },
    },
  })
  assert.equal(deriveAttention(KNOWN_IDLE, mixedContinued).attention, 'question',
    'mixed continued intents are not guessed as plan-review')
})

test('an open timed call with no Gateway pending input fails closed to unknown', () => {
  const open = readQuestionProjection({
    kind: 'sequenced',
    values: {
      userQuestions: { active: [{ callId: 'c1', state: 'open', questions: [] }], settled: [] },
      inbox: { 'next-step': [], 'next-turn': [] },
    },
  })
  assert.equal(deriveAttention(KNOWN_IDLE, open).attention, 'unknown')
})

test('a malformed state/projection shape is unknown, never an empty fact', () => {
  assert.equal(readPending(undefined).kind, 'unknown')
  assert.equal(readPending({ running: 'yes', pendingInput: [] }).kind, 'unknown')
  assert.equal(readPending({ running: true, pendingInput: ['approval-like'] }).kind, 'unknown')
  assert.equal(readQuestionProjection({ kind: 'sequenced', values: { userQuestions: { active: [{ callId: '', state: 'open', questions: [] }], settled: [] } } }).kind, 'unknown')
  assert.equal(classifyReadFailure({ code: 'remote-access/denied' }), 'denied')
  assert.equal(classifyReadFailure({ code: 'gateway/invocation-unavailable' }), 'unavailable')
  assert.equal(classifyReadFailure({ code: 'gateway/internal' }), 'unknown')
  assert.equal(classifyReadFailure(new Error('timeout')), 'unknown')
})

// ── L3: the adapter over the official Client faces ──────────────────────────

interface ReadOutcome {
  readonly result: unknown
}

interface Harness {
  readonly facts: RemoteSessionWorkspaceFacts
  readonly stateCalls: string[]
  readonly projectionCalls: string[]
  readonly otherCalls: string[]
  readonly generation: RemoteConnectionGenerationSource
  setGeneration(id: string | undefined): void
  /** Replace the live generation without delivering its listener callback yet. */
  setGenerationSilently(id: string | undefined): void
  /** Fire the official list notification (the same subscribers the adapter holds). */
  notifyList(): void
  /** Replace the official listed rows (membership/order/running inputs). */
  setListed(next: readonly SessionSummary[]): void
  /** Replace one official list row's running bit. */
  setRunning(id: string, running: boolean): void
  /** Replace one Session's shared-store projection values (a scheduling witness). */
  setProjectionValues(id: string, values: RemoteProjectionValues | undefined): void
  /** Replace the borrowed binding identity (or remove it). */
  setBinding(next: unknown): void
  /** Replace one listed Session's borrowed binding identity. */
  setBindingFor(id: string, next: unknown): void
  /** Fire one current-generation official status event. */
  emitStatus(sessionId: string, running: boolean): void
  /** The live subscription counts, for dispose proof. */
  subscribers(): { readonly list: number; readonly generation: number }
}

function harness(options: {
  listed?: readonly SessionSummary[]
  /** The official list row `running` bits, INDEPENDENT of `SessionSummary.live`. */
  listedRunning?: Readonly<Record<string, boolean>>
  listPhase?: 'pending' | 'ready'
  states?: Readonly<Record<string, ReadOutcome | { readonly failure: unknown }>>
  projections?: Readonly<Record<string, ReadOutcome | { readonly failure: unknown }>>
  stateGate?: (sessionId: string) => Promise<void>
  /** Block one row's `session.projections` read (the controlled blocked-RPC case). */
  projectionGate?: (sessionId: string) => Promise<void>
  /** Omit the current Connection generation entirely. */
  noGeneration?: boolean
  workspace?: RemoteWorkspaceNamespaceLike
  /** The shared projection store values (the scheduling hint source). */
  projectionsBySession?: Readonly<Record<string, { readonly values: RemoteProjectionValues; readonly state: 'idle' | 'ready' }>>
  /** The ONE root status projection, when exercising B1 child aggregation. */
  statusView?: SessionBrowserStatusView
  events?: RemoteSessionWorkspaceFactsSource['events']
  workspaceStream?: RemoteSessionWorkspaceFactsSource['workspaceStream']
  initialGeneration?: RemoteSessionWorkspaceFactsSource['initialGeneration']
  /** Register a callback that receives the official list notification. */
  onListNotify?: (notify: () => void) => void
  /** The borrowed official binding identity (undefined = no binding, legal). */
  binding?: unknown
  /** Per-id borrowed bindings for the Activity observation. */
  bindings?: Readonly<Record<string, unknown>>
}): Harness {
  const stateCalls: string[] = []
  const projectionCalls: string[] = []
  const otherCalls: string[] = []
  let generation = options.noGeneration === true ? undefined : { id: 'gen-1' }
  let listed = options.listed ?? []
  let binding = options.binding
  const bindings = new Map(Object.entries(options.bindings ?? {}))
  let projectionStore = options.projectionsBySession ?? {}
  // The PR1 cases mutate their OWN `listedRunning` record in place to simulate
  // an official list transition; keep reading the caller's live record and use
  // the override map only for the Inspector-specific controlled setters.
  const runningOverrides = new Map<string, boolean>()
  const runningOf = (id: string): boolean =>
    runningOverrides.get(id) ?? options.listedRunning?.[id] ?? false
  const generationListeners = new Set<() => void>()
  const generationSource: RemoteConnectionGenerationSource = {
    getSnapshot: () => generation,
    subscribe: (listener: () => void) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  }
  const listListeners = new Set<() => void>()
  const statusListeners = new Set<(sessionId: string, running: boolean) => void>()
  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: listed.map(row => row.id),
        byId: Object.fromEntries(listed.map(row => [row.id, {
          id: row.id,
          running: runningOf(row.id),
          updatedAt: row.updatedAt,
          ...(row.origin === undefined ? {} : { origin: row.origin }),
        }])),
        phase: options.listPhase ?? 'ready',
        projectionsBySession: projectionStore,
      }),
      subscribe: (listener: () => void) => {
        listListeners.add(listener)
        options.onListNotify?.(listener)
        return () => { listListeners.delete(listener) }
      },
    },
    refresh: async () => { otherCalls.push('refresh') },
    searchStream: async function* () { yield { type: 'done', available: true, complete: true, hasMore: false } },
    binding: (id: string) => {
      otherCalls.push('binding')
      return bindings.has(id) ? bindings.get(id) : binding
    },
  } as unknown as RemoteSessionsReadSource
  const session: RemoteSessionFactsRemotes['session'] = {
    async state(request) {
      stateCalls.push(request.sessionId)
      if (options.stateGate !== undefined) await options.stateGate(request.sessionId)
      const outcome = options.states?.[request.sessionId]
      if (outcome === undefined) return { ok: true, value: { running: false, pendingInput: [] } }
      if ('failure' in outcome) throw outcome.failure
      return { ok: true, value: outcome.result as { readonly running: boolean; readonly pendingInput: readonly string[] } }
    },
    async projections(request) {
      projectionCalls.push(request.sessionId)
      if (options.projectionGate !== undefined) await options.projectionGate(request.sessionId)
      const outcome = options.projections?.[request.sessionId]
      if (outcome === undefined) return { ok: true, value: null }
      if ('failure' in outcome) throw outcome.failure
      return { ok: true, value: outcome.result }
    },
  }
  const source: RemoteSessionWorkspaceFactsSource = {
    sessions,
    remote: {
      session,
      workspace: options.workspace ?? (options.workspaceStream === undefined
        ? { create: async () => ({ ok: false, error: {} }), follow: () => { throw new Error('no workspace stream in this case') } }
        : {
            create: async () => ({ ok: false, error: {} }),
            // The scripted official stream drives the logical items itself; the
            // physical follow opened through `open` only needs a real handle.
            follow: () => ({
              [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> { await new Promise(() => {}) },
              dispose: () => {},
            }),
          }),
    },
    connection: { generation: generationSource },
    events: options.events ?? {
      onSessionStatus: (listener) => {
        statusListeners.add(listener)
        return () => { statusListeners.delete(listener) }
      },
    },
    workspaceStream: options.workspaceStream ?? unconfiguredWorkspaceStream(),
    initialGeneration: options.initialGeneration ?? generation,
    ...(options.statusView === undefined ? {} : { statusView: options.statusView }),
  }
  return {
    facts: new RemoteSessionWorkspaceFacts(source),
    stateCalls,
    projectionCalls,
    otherCalls,
    generation: generationSource,
    setGeneration: id => {
      generation = id === undefined ? undefined : { id }
      for (const listener of [...generationListeners]) listener()
    },
    setGenerationSilently: id => { generation = id === undefined ? undefined : { id } },
    notifyList: () => {
      for (const listener of [...listListeners]) listener()
    },
    setListed: next => { listed = next },
    setRunning: (id, running) => { runningOverrides.set(id, running) },
    setProjectionValues: (id, values) => {
      const next = { ...projectionStore }
      if (values === undefined) delete next[id]
      else next[id] = { values, state: 'idle' as const }
      projectionStore = next
    },
    setBinding: next => { binding = next },
    setBindingFor: (id, next) => {
      if (next === undefined) bindings.delete(id)
      else bindings.set(id, next)
    },
    emitStatus: (sessionId, running) => {
      for (const listener of [...statusListeners]) listener(sessionId, running)
    },
    subscribers: () => ({ list: listListeners.size, generation: generationListeners.size }),
  }
}

const row = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, updatedAt: 1, live: false, ...overrides })

test('readActivity keeps the caller roster/order and never enumerates another corpus', async () => {
  const h = harness({
    listed: [row('y'), row('not-requested'), row('x'), row('child', { origin: 'subagent' })],
    listedRunning: { x: true, y: false },
    states: {
      x: { result: { running: true, pendingInput: ['question'] } },
      y: { result: { running: false, pendingInput: [] } },
    },
    projections: {
      x: { result: { kind: 'sequenced', values: { userQuestions: { active: [{ callId: 'c1', state: 'continued', questions: [] }], settled: [] }, inbox: { 'next-step': [], 'next-turn': [] } } } },
      y: { result: { kind: 'sequenced', values: { userQuestions: { active: [], settled: [] }, inbox: { 'next-step': [], 'next-turn': [] } } } },
    },
  })
  // The roster rows carry the OPPOSITE `live` bits: `running` must come from the
  // official list row, never the old attachment bit.
  const facts = await h.facts.readActivity([row('x', { live: false }), row('child', { origin: 'subagent' }), row('y', { live: true })])
  assert.deepEqual(facts.map(fact => fact.sessionId), ['x', 'y'], 'subagent rows never enter the facts and no id is added')
  assert.equal(facts[0].running, true, 'the official list-row running is true despite live:false')
  assert.equal(facts[1].running, false, 'the official list-row running is false despite live:true')
  assert.equal(facts[0].attention, 'question')
  assert.deepEqual(facts[0].continuedQuestionCallIds, ['c1'])
  assert.equal(facts[1].attention, 'none')
  assert.deepEqual(h.otherCalls, [], 'readActivity never refreshes, retains or binds a Session')
  // The caller roster is the only corpus: a listed-but-unpassed row is not read.
  assert.deepEqual(h.stateCalls.sort(), ['x', 'y'])
  assert.deepEqual(h.projectionCalls.sort(), ['x', 'y'])
})

test('a row read failure keeps an in-row Unknown/Denied and does not clear the other rows', async () => {
  const h = harness({
    listed: [row('denied'), row('unavailable'), row('broken')],
    listedRunning: { denied: true, unavailable: true, broken: false },
    states: {
      denied: { failure: { code: 'remote-access/denied' } },
      unavailable: { failure: { code: 'gateway/invocation-unavailable' } },
      broken: { failure: { code: 'gateway/internal' } },
    },
    projections: {
      denied: { failure: { code: 'remote-access/denied' } },
      unavailable: { failure: { code: 'gateway/invocation-unavailable' } },
      broken: { failure: { code: 'gateway/protocol' } },
    },
  })
  const facts = await h.facts.readActivity([row('denied'), row('unavailable'), row('broken')])
  assert.deepEqual(facts.map(fact => fact.attentionSourceState), ['denied', 'unavailable', 'unknown'])
  assert.ok(facts.every(fact => fact.attention === 'unknown'))
  assert.ok(facts.every(fact => fact.pendingKinds === undefined), 'a failed read is never zero pending')
  // The official list-row running bit still answers even when the passive state is denied.
  assert.deepEqual(facts.map(fact => fact.running), [true, true, false])
})

test('the official list row owns normal running; the passive state only answers without a list row', async () => {
  const h = harness({
    listed: [row('list-running'), row('agree-idle'), row('state-only')],
    listedRunning: { 'list-running': true, 'agree-idle': false, 'state-only': false },
    // `list-running`'s passive state disagrees: the list row is the normal
    // authority (its status mutations are replayed by the Client Session
    // Manager), so no second cut is compared and no Unknown is fabricated.
    states: {
      'list-running': { result: { running: false, pendingInput: [] } },
      'agree-idle': { result: { running: false, pendingInput: [] } },
      'no-list-row': { result: { running: true, pendingInput: [] } },
      'state-only': { failure: { code: 'gateway/internal' } },
      'unproved': { failure: { code: 'gateway/internal' } },
    },
    projections: {},
  })
  const facts = await h.facts.readActivity([row('list-running'), row('agree-idle'), row('state-only'), row('no-list-row'), row('unproved', { live: true })])
  assert.equal(facts[0].running, true, 'the list row is the normal running authority')
  assert.equal(facts[1].running, false)
  assert.equal(facts[1].attention, 'unknown', 'idle state with no readable projection does not prove empty pending')
  assert.equal(facts[1].attentionSourceState, 'unknown')
  // A listed row whose list entry exists keeps the list answer even when the
  // passive state failed: the two sources are never compared.
  assert.equal(facts[2].running, false, 'a failed passive state never overrides the list row')
  // An id with NO list row answers from the passive state (the pending list
  // phase case); the roster alone is not a running authority.
  assert.equal(facts[3].running, true, 'without a list row the passive state answers')
  assert.equal(facts[4].running, undefined, 'without either authority even a live hint is unknown')
})

test('a pending list phase is not an idle claim: running comes from the passive state', async () => {
  const h = harness({
    listed: [row('x'), row('broken')],
    listPhase: 'pending',
    states: {
      x: { result: { running: true, pendingInput: ['question'] } },
      broken: { failure: { code: 'gateway/internal' } },
    },
    projections: { x: { failure: { code: 'gateway/internal' } }, broken: { failure: { code: 'gateway/internal' } } },
  })
  const facts = await h.facts.readActivity([row('x'), row('broken')])
  assert.equal(facts[0].running, true, 'the Host state still proves running with no ready list snapshot')
  assert.equal(facts[0].attention, 'question')
  assert.equal(facts[1].running, undefined, 'a failed state read is unknown, never idle')
  assert.equal(facts[1].attentionSourceState, 'unknown')
})

test('no current generation rejects the sample instead of reporting zero facts', async () => {
  const h = harness({ noGeneration: true })
  await assert.rejects(() => h.facts.readActivity([row('x')]), SupersededReadError)
})

test('a generation replacement during the read discards the WHOLE sample', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = harness({
    listed: [row('x', { live: true })],
    stateGate: async () => { await gate },
  })
  const pending = h.facts.readActivity([row('x')])
  h.setGeneration('gen-2')
  release()
  await assert.rejects(() => pending, SupersededReadError)
})

test('an abort rejects the sample instead of publishing it', async () => {
  const controller = new AbortController()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = harness({
    listed: [row('x', { live: true })],
    stateGate: async () => { await gate },
  })
  const pending = h.facts.readActivity([row('x')], controller.signal)
  controller.abort()
  release()
  await assert.rejects(() => pending, (error: unknown) => (error as Error).name === 'AbortError')
})

test('the passive read batch is bounded by the fixed concurrency', async () => {
  const ids = Array.from({ length: SESSION_FACTS_READ_CONCURRENCY * 2 }, (_, index) => `s${index}`)
  let inFlight = 0
  let peak = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = harness({
    listed: ids.map(id => row(id, { live: true })),
    stateGate: async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await gate
      inFlight -= 1
    },
  })
  const pending = h.facts.readActivity(ids.map(id => row(id)))
  try {
    await waitForActivity(() => peak >= SESSION_FACTS_READ_CONCURRENCY, 'the passive read batch reaches its capacity')
    assert.equal(peak, SESSION_FACTS_READ_CONCURRENCY)
  } finally {
    release()
    await pending
  }
  const facts = await pending
  assert.equal(peak, SESSION_FACTS_READ_CONCURRENCY, 'later work never exceeds the same capacity')
  assert.deepEqual(facts.map(fact => fact.sessionId), ids, 'the concurrency bound never truncates or reorders the roster')
})

// ── L3: the per-open Workspace stream ────────────────────────────────────────

function workspaceNamespace(
  frames: readonly RemoteWorkspaceFollowFrameLike[],
  completeSets = true,
): {
  readonly namespace: RemoteWorkspaceNamespaceLike
  readonly disposed: () => number
  readonly follows: () => number
  onFrame(callback: (index: number) => void): void
} {
  let disposeCount = 0
  let followCount = 0
  let hook: (index: number) => void = () => {}
  const namespace: RemoteWorkspaceNamespaceLike = {
    create: async () => ({ ok: false, error: {} }),
    follow: () => {
      followCount += 1
      let disposed = false
      return {
        [Symbol.asyncIterator]: async function* () {
          for (let index = 0; index < frames.length; index += 1) {
            hook(index)
            yield (completeSets
              ? withCompleteSets(frames[index] as unknown as Record<string, unknown>)
              : frames[index]) as never
          }
        },
        dispose: () => {
          if (disposed) return
          disposed = true
          disposeCount += 1
        },
      }
    },
  }
  return {
    namespace,
    disposed: () => disposeCount,
    follows: () => followCount,
    onFrame: callback => { hook = callback },
  }
}

const workspaceView = (id: string, sessionIds: readonly string[] = []) =>
  ({ workspaceId: id, path: `/host/${id}`, title: `Workspace ${id}`, sessionIds })

/** The official baseline/replace value always carries both complete Session
 *  sets; fixture frames that omit them mean the empty sets. A frame that
 *  deliberately omits one (to exercise the rejection) bypasses this helper. */
const withCompleteSets = (frame: Record<string, unknown>): Record<string, unknown> => {
  if (frame.type !== 'baseline' && frame.type !== 'replace') return frame
  const value = frame.value as {
    items: readonly unknown[]
    environments?: readonly unknown[]
    archivedSessionIds?: readonly string[]
    pinnedSessionIds?: readonly string[]
  }
  return {
    ...frame,
    value: {
      items: value.items,
      environments: value.environments ?? [],
      archivedSessionIds: value.archivedSessionIds ?? [],
      pinnedSessionIds: value.pinnedSessionIds ?? [],
    },
  }
}

test('the Workspace stream forwards baseline + every official increment including the archive/pin sets', async () => {
  const workspace = workspaceNamespace([
    { type: 'baseline', value: { items: [workspaceView('a', ['s1']), workspaceView('spare')] } },
    { type: 'upsert', workspace: workspaceView('b') },
    { type: 'order', workspaceIds: ['b', 'a', 'spare'] },
    { type: 'archived', archivedSessionIds: ['s9'] },
    { type: 'pinned', pinnedSessionIds: ['s1'] },
    { type: 'remove', workspaceId: 'a' },
    { type: 'replace', value: { items: [workspaceView('c')] } },
  ])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  const got: unknown[] = []
  for await (const frame of handle) got.push(frame)
  assert.deepEqual(got, [
    { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], environments: [], items: [{ workspaceId: 'a', path: '/host/a', title: 'Workspace a', sessionIds: ['s1'] }, { workspaceId: 'spare', path: '/host/spare', title: 'Workspace spare', sessionIds: [] }] },
    { type: 'upsert', workspace: { workspaceId: 'b', path: '/host/b', title: 'Workspace b', sessionIds: [] } },
    { type: 'order', workspaceIds: ['b', 'a', 'spare'] },
    { type: 'archived', archivedSessionIds: ['s9'] },
    { type: 'pinned', pinnedSessionIds: ['s1'] },
    { type: 'remove', workspaceId: 'a' },
    { type: 'replace', archivedSessionIds: [], pinnedSessionIds: [], environments: [], items: [{ workspaceId: 'c', path: '/host/c', title: 'Workspace c', sessionIds: [] }] },
  ])
  assert.equal(workspace.follows(), 1)
  assert.equal(workspace.disposed(), 1, 'the per-open stream is disposed exactly once')
  // The caller's own dispose is idempotent.
  handle.dispose()
  assert.equal(workspace.disposed(), 1)
})

test('environment increments and removals forward as detached environment facts beside Workspace updates', async () => {
  const envA = { environmentId: 'env-a', resources: [{ kind: 'dir' as const, path: '/host/a' }] }
  const envUpdated = { environmentId: 'env-a', resources: [{ kind: 'dir' as const, path: '/host/a' }, { kind: 'dir' as const, path: '/host/a-extra' }] }
  const workspace = workspaceNamespace([
    { type: 'baseline', value: { items: [{ ...workspaceView('a', ['s1']), defaultEnvironmentId: 'env-a' }], environments: [envA] } },
    { type: 'environment', environment: envUpdated },
    { type: 'upsert', workspace: { ...workspaceView('a', ['s1']), path: '/host/a-moved', defaultEnvironmentId: 'env-a' } },
    { type: 'environmentRemoved', environmentId: 'env-a' },
    { type: 'remove', workspaceId: 'a' },
  ])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  const got: WorkspaceFactsFrame[] = []
  for await (const frame of handle) got.push(frame)
  assert.deepEqual(got.map(frame => frame.type), ['baseline', 'environment', 'upsert', 'environmentRemoved', 'remove'])
  assert.deepEqual(got[0], {
    type: 'baseline',
    items: [{ workspaceId: 'a', path: '/host/a', title: 'Workspace a', sessionIds: ['s1'], defaultEnvironmentId: 'env-a' }],
    environments: [envA],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  })
  assert.deepEqual(got[1], { type: 'environment', environment: envUpdated })
  assert.deepEqual(got[2], {
    type: 'upsert',
    workspace: { workspaceId: 'a', path: '/host/a-moved', title: 'Workspace a', sessionIds: ['s1'], defaultEnvironmentId: 'env-a' },
  })
  assert.deepEqual(got[3], { type: 'environmentRemoved', environmentId: 'env-a' })
  assert.equal(workspace.disposed(), 1)
})

test('a pre-baseline environment frame is still a protocol failure, never a baseline', async () => {
  const workspace = workspaceNamespace([
    { type: 'environment', environment: { environmentId: 'env-a', resources: [{ kind: 'dir', path: '/host/a' }] } },
  ])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  await assert.rejects(async () => { for await (const _ of handle) { assert.fail('no frame may be published') } },
    /did not begin with a baseline/u)
  assert.equal(workspace.disposed(), 1)
})

test('a replacement generation cannot accept an environment frame as its opening baseline', async () => {
  const stream = scriptedWorkspaceStream(() => [
    { generation: 1, frame: { type: 'baseline', value: { items: [workspaceView('old')], archivedSessionIds: [], pinnedSessionIds: [] } } },
    { generation: 2, frame: { type: 'environment', environment: { environmentId: 'env-a', resources: [{ kind: 'dir', path: '/host/a' }] } } },
    { generation: 2, frame: { type: 'upsert', workspace: workspaceView('new') } },
  ], undefined, { emitCarrierFailure: false })
  const h = harness({ workspaceStream: stream.source })
  const handle = h.facts.followWorkspaces(undefined, 'recovering')
  const iterator = handle[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).done, false)
  await assert.rejects(() => iterator.next(), /did not begin with a baseline/u)
  assert.deepEqual(stream.accepted, [1], 'the environment frame never publishes or accepts the replacement generation')
})

test('baseline and replace forward complete environment lists and non-empty defaultEnvironmentId', async () => {
  const envA = { environmentId: 'env-a', resources: [{ kind: 'dir' as const, path: '/host/a' }] }
  const envB = { environmentId: 'env-b', resources: [{ kind: 'dir' as const, path: '/host/b' }] }
  const workspace = workspaceNamespace([
    {
      type: 'baseline',
      value: { items: [{ ...workspaceView('a'), defaultEnvironmentId: 'env-a' }, workspaceView('empty')], environments: [envA] },
    },
    {
      type: 'replace',
      value: { items: [{ ...workspaceView('b'), defaultEnvironmentId: 'env-b' }], environments: [envB] },
    },
  ])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  const got: WorkspaceFactsFrame[] = []
  for await (const frame of handle) got.push(frame)
  assert.deepEqual(got, [
    {
      type: 'baseline',
      items: [
        { workspaceId: 'a', path: '/host/a', title: 'Workspace a', sessionIds: [], defaultEnvironmentId: 'env-a' },
        { workspaceId: 'empty', path: '/host/empty', title: 'Workspace empty', sessionIds: [] },
      ],
      environments: [envA],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    {
      type: 'replace',
      items: [{ workspaceId: 'b', path: '/host/b', title: 'Workspace b', sessionIds: [], defaultEnvironmentId: 'env-b' }],
      environments: [envB],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  ])
})

test('recovering environment frames forward with transport provenance and a new baseline replaces the environment set', async () => {
  const envInitial = { environmentId: 'env-a', resources: [{ kind: 'dir' as const, path: '/host/a' }] }
  const envUpdated = { environmentId: 'env-a', resources: [{ kind: 'dir' as const, path: '/host/a' }, { kind: 'dir' as const, path: '/host/extra' }] }
  const envReplacement = { environmentId: 'env-a', resources: [{ kind: 'dir' as const, path: '/host/replacement' }] }
  const stream = scriptedWorkspaceStream(() => [
    {
      generation: 1,
      frame: {
        type: 'baseline',
        value: {
          items: [{ ...workspaceView('a'), defaultEnvironmentId: 'env-a' }],
          environments: [envInitial],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      },
    },
    { generation: 1, frame: { type: 'environment', environment: envUpdated } },
    { generation: 1, frame: { type: 'environmentRemoved', environmentId: 'env-a' } },
    {
      generation: 2,
      frame: {
        type: 'baseline',
        value: {
          items: [{ ...workspaceView('a'), defaultEnvironmentId: 'env-a' }],
          environments: [envReplacement],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      },
    },
  ])
  const h = harness({ workspaceStream: stream.source })
  const handle = h.facts.followWorkspaces(undefined, 'recovering')
  const iterator = handle[Symbol.asyncIterator]()
  const frames: WorkspaceFactsFrame[] = []
  for (let index = 0; index < 5; index += 1) frames.push((await iterator.next()).value)
  handle.dispose()
  await iterator.next()
  assert.deepEqual(frames[1], { type: 'environment', environment: envUpdated, transportGeneration: { id: 'gen-1' } })
  assert.deepEqual(frames[2], { type: 'environmentRemoved', environmentId: 'env-a', transportGeneration: { id: 'gen-1' } })
  assert.deepEqual(frames[3], { type: 'invalidated', reason: 'reconnecting' })
  assert.deepEqual(frames[4], {
    type: 'baseline',
    items: [{ workspaceId: 'a', path: '/host/a', title: 'Workspace a', sessionIds: [], defaultEnvironmentId: 'env-a' }],
    environments: [envReplacement],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    transportGeneration: { id: 'gen-1' },
  })
})

test('malformed and empty environment frames fail loud instead of fabricating an environment', async () => {
  const malformed: Array<{ readonly label: string; readonly pattern: RegExp; readonly environment: unknown }> = [
    { label: 'environment id', pattern: /environment id/u, environment: { environmentId: '', resources: [{ kind: 'dir', path: '/host/a' }] } },
    { label: 'empty resources', pattern: /resource list/u, environment: { environmentId: 'env-a', resources: [] } },
    { label: 'resource kind', pattern: /not a directory path/u, environment: { environmentId: 'env-a', resources: [{ kind: 'file', path: '/host/a' }] } },
    { label: 'resource path', pattern: /not a directory path/u, environment: { environmentId: 'env-a', resources: [{ kind: 'dir', path: '' }] } },
  ]
  for (const { label, pattern, environment } of malformed) {
    const workspace = workspaceNamespace([
      { type: 'baseline', value: { items: [workspaceView('a')], environments: [] } },
      { type: 'environment', environment: environment as never },
    ])
    const h = harness({ workspace: workspace.namespace })
    const handle = h.facts.followWorkspaces()
    await assert.rejects(async () => {
      for await (const _frame of handle) { /* consume */ }
    }, pattern)
    assert.equal(workspace.disposed(), 1, `${label}: the malformed frame disposes the stream`)
  }
})

test('a raw baseline without complete archive/pin sets is rejected, never an empty ready state', async () => {
  const workspace = workspaceNamespace([
    { type: 'baseline', value: { items: [workspaceView('a', ['s1'])] } },
  ], false)
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  await assert.rejects(async () => { for await (const _ of handle) { assert.fail('no frame may be published') } },
    /baseline archive set is not a complete id list/u)
  assert.equal(workspace.disposed(), 1, 'the raw incomplete baseline disposes the stream')
})

test('a stream without a baseline is an unknown Workspace state, never an empty one', async () => {
  const workspace = workspaceNamespace([{ type: 'upsert', workspace: workspaceView('a') }])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  await assert.rejects(async () => { for await (const _ of handle) { assert.fail('no frame may be published') } },
    /did not begin with a baseline/u)
  assert.equal(workspace.disposed(), 1)
})

test('a stream that ends before its baseline publishes nothing', async () => {
  const workspace = workspaceNamespace([])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  await assert.rejects(async () => { for await (const _ of handle) { assert.fail('no frame may be published') } },
    /ended before its baseline/u)
})

test('a generation replacement ends the open Workspace stream', async () => {
  const workspace = workspaceNamespace([
    { type: 'baseline', value: { items: [] } },
    { type: 'upsert', workspace: workspaceView('late') },
  ])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  workspace.onFrame(index => { if (index === 1) h.setGeneration('gen-2') })
  const iterator = handle[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.deepEqual(first, { done: false, value: { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], environments: [], items: [] } })
  await assert.rejects(() => iterator.next(), SupersededReadError)
  assert.equal(workspace.disposed(), 1)
})

test('the open Workspace handle becomes non-current after a generation replacement', () => {
  const workspace = workspaceNamespace([{ type: 'baseline', value: { items: [] } }])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  assert.equal(handle.isCurrent(), true, 'the freshly opened baseline is current')
  h.setGeneration('gen-2')
  assert.equal(handle.isCurrent(), false,
    'a replacement makes the baseline unusable for a paired roster read')
  handle.dispose()
})

test('a disposed Workspace handle is never current', () => {
  const workspace = workspaceNamespace([{ type: 'baseline', value: { items: [] } }])
  const h = harness({ workspace: workspace.namespace })
  const handle = h.facts.followWorkspaces()
  handle.dispose()
  assert.equal(handle.isCurrent(), false)
})

test('an already-aborted signal never opens a Workspace stream', () => {
  const controller = new AbortController()
  controller.abort()
  const workspace = workspaceNamespace([{ type: 'baseline', value: { items: [] } }])
  const h = harness({ workspace: workspace.namespace })
  assert.throws(() => h.facts.followWorkspaces(controller.signal),
    (error: unknown) => (error as Error).name === 'AbortError')
  assert.equal(workspace.follows(), 0, 'no official stream is opened for an aborted generation')
})

test('a Workspace stream cannot be opened without a current generation', () => {
  const h = harness({ noGeneration: true })
  assert.throws(() => h.facts.followWorkspaces(), SupersededReadError)
})

// ── L3: the per-open event-driven Activity observation ───────────────────────

async function withObservation(
  h: Harness,
  run: (observation: import('../../../src/runtime/session-workspace-facts-port.ts').ActivityObservation) => Promise<void>,
): Promise<void> {
  const controller = new AbortController()
  const observation = h.facts.observeActivity(controller.signal)
  try {
    await run(observation)
  } finally {
    observation.dispose()
    controller.abort()
  }
}

async function waitForActivity(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.fail(message)
}

function activityRow(id: string, updatedAt = 1): SessionSummary {
  return { id, updatedAt, live: false }
}

test('the root status source reads the official api-session/added summary DTO', () => {
  const generation = { id: 'gen-add-dto' }
  let added: ((summary: import('../../../src/runtime/remote/session-workspace-facts-remote.ts').RemoteSessionAddedSummary) => void) | undefined
  const list = {
    getSnapshot: () => ({ phase: 'pending' as const, ids: [], byId: {}, projectionsBySession: {} }),
    subscribe: () => () => {},
  }
  const view = createRemoteSessionBrowserStatus({
    sessions: { list } as unknown as RemoteSessionsReadSource,
    connection: { generation: { getSnapshot: () => generation, subscribe: () => () => {} } },
    initialGeneration: generation,
    events: {
      onSessionStatus: () => () => {},
      onSessionAdded: listener => { added = listener; return () => { added = undefined } },
      onSessionRemoved: () => () => {},
    },
  })
  added?.({ sessionId: 'child', origin: 'subagent', agentAvailable: true, running: true })
  assert.equal(view.runningOf('child'), true, 'official sessionId names the authorized child')
  assert.equal(view.isMain('child'), false)
  added?.({ sessionId: 'child', origin: 'subagent', agentAvailable: false, running: false })
  assert.equal(view.runningOf('child'), false, 'an availability-loss summary revokes the positive')
  assert.equal(view.getSnapshot().rows.get('child')?.completionUnread, false, 'revocation is not completion')
  view.dispose()
})

test('a live parent catalog in the normal idle store plus root child status proves Working without making the child a row', async () => {
  const parent = activityRow('parent', 10)
  const child: SessionSummary = { ...activityRow('child', 9), origin: 'subagent' }
  const statusView = {
    runningOf: (id: string) => id === 'child' ? true : false,
    subscribe: () => () => {},
  } as unknown as SessionBrowserStatusView
  const h = harness({
    listed: [parent, child],
    listedRunning: { parent: false, child: false },
    projectionsBySession: {
      parent: {
        state: 'idle',
        values: { subagentCatalog: [{ id: 'child', mode: 'continuable' }, { id: 'external', mode: 'external' }] },
      },
    },
    statusView,
  })
  await withObservation(h, async observation => {
    observation.setRoster([parent], 1, undefined)
    const fact = observation.getSnapshot().facts[0]!
    assert.equal(fact.running, false, 'child running never writes back into parent running')
    assert.equal(fact.runningChildren, 1)
    assert.deepEqual(observation.getSnapshot().facts.map(entry => entry.sessionId), ['parent'], 'no child top-level row')
    assert.deepEqual(h.stateCalls, [], 'no child state/retain read is added')
    assert.deepEqual(h.projectionCalls, [], 'no cold child projection refresh is added')
  })
})

const emptyQuestions = {
  kind: 'sequenced',
  values: { userQuestions: { active: [], settled: [] }, inbox: { 'next-step': [], 'next-turn': [] } },
}
const continuedQuestions = {
  kind: 'sequenced',
  values: {
    userQuestions: {
      active: [{ callId: 'call-1', state: 'continued', questions: [{ id: 'q1', question: 'Continue?' }] }],
      settled: [],
    },
    inbox: { 'next-step': [], 'next-turn': [] },
  },
}

function deferredActivity<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

function faceBinding(questions: unknown, inbox: unknown) {
  let questionValue = questions
  let inboxValue = inbox
  const questionListeners = new Set<() => void>()
  const inboxListeners = new Set<() => void>()
  const questionsFace = {
    getSnapshot: () => questionValue,
    subscribe: (listener: () => void) => {
      questionListeners.add(listener)
      return () => { questionListeners.delete(listener) }
    },
  }
  const inboxFace = {
    getSnapshot: () => inboxValue,
    subscribe: (listener: () => void) => {
      inboxListeners.add(listener)
      return () => { inboxListeners.delete(listener) }
    },
  }
  return {
    binding: {
      session: {
        projections: {
          faceOf: (key: string) => key === 'userQuestions' ? questionsFace : inboxFace,
        },
      },
    },
    setQuestions(value: unknown) {
      questionValue = value
      for (const listener of [...questionListeners]) listener()
    },
    setInbox(value: unknown) {
      inboxValue = value
      for (const listener of [...inboxListeners]) listener()
    },
    subscribers: () => ({ questions: questionListeners.size, inbox: inboxListeners.size }),
  }
}

test('cold ordinary rows dispatch no Activity unary or retain while one real binding remains a positive control', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const cold = Array.from({ length: 500 }, (_, index) => activityRow(`cold-${index}`))
  const faces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const h = harness({
    listed: [...cold, activityRow('bound')],
    bindings: { bound: faces.binding },
    projections: { bound: { result: continuedQuestions } },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([...cold, activityRow('bound')], 1, undefined)
    await waitForActivity(() => observation.getSnapshot().facts.at(-1)?.attention === 'question', 'the bound positive control lands')
    assert.deepEqual(h.projectionCalls, ['bound'])
    assert.deepEqual(h.stateCalls, [])
    assert.equal(h.otherCalls.filter(call => call === 'binding').length, 501, 'binding lookup borrows every authorized row without retaining it')
    vi.advanceTimersByTime(60_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    vi.advanceTimersByTime(60_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(h.projectionCalls, ['bound'], 'no periodic cold discovery exists')
    assert.deepEqual(h.stateCalls, [], 'no periodic cold state scan exists')
    assert.ok(observation.getSnapshot().facts.slice(0, -1).every(fact =>
      fact.running === false && fact.pendingKinds === undefined && fact.attention === 'unknown'))
  })
  assert.deepEqual(faces.subscribers(), { questions: 0, inbox: 0 }, 'close releases both borrowed face subscriptions')
})

test('a bound continued cut is revoked immediately on same-call queue and re-proved by the next exact response', async () => {
  const faces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const outcome = { result: continuedQuestions }
  const gate = deferredActivity()
  let hold = false
  const h = harness({
    listed: [activityRow('x')],
    bindings: { x: faces.binding },
    projections: { x: outcome },
    projectionGate: async () => { if (hold) await gate.promise },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    await waitForActivity(() => observation.getSnapshot().facts[0]?.attention === 'question', 'the first exact continued cut lands')
    assert.deepEqual(observation.getSnapshot().facts[0]?.continuedQuestionCallIds, ['call-1'])
    hold = true
    outcome.result = emptyQuestions
    faces.setInbox({ 'next-step': [{ source: { kind: 'user-question-reply', callId: 'call-1' } }], 'next-turn': [] })
    assert.equal(observation.getSnapshot().facts[0]?.attention, 'unknown', 'the stale positive is withdrawn before the network settles')
    assert.equal(observation.getSnapshot().facts[0]?.continuedQuestionCallIds, undefined)
    gate.resolve()
    await waitForActivity(() => observation.getSnapshot().facts[0]?.continuedQuestionCallIds?.length === 0, 'the queued exact cut lands')
    assert.equal(observation.getSnapshot().facts[0]?.attention, 'unknown', 'no continued candidate never fabricates Host none')
    assert.equal(observation.getSnapshot().facts[0]?.pendingKinds, undefined)
  })
})

test('a late response from a released binding cannot commit into a same-id rebound Session', async () => {
  const firstFaces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const secondFaces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const gate = deferredActivity()
  let calls = 0
  const h = harness({
    listed: [activityRow('x')],
    bindings: { x: firstFaces.binding },
    projections: { x: { result: continuedQuestions } },
    projectionGate: async () => { if (calls++ === 0) await gate.promise },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    await waitForActivity(() => h.projectionCalls.length === 1, 'the first binding read starts')
    h.setBindingFor('x', secondFaces.binding)
    h.notifyList()
    assert.equal(observation.getSnapshot().facts[0]?.attention, 'unknown')
    gate.resolve()
    await waitForActivity(() => h.projectionCalls.length === 2, 'the rebound binding gets its own exact read')
    await waitForActivity(() => observation.getSnapshot().facts[0]?.attention === 'question', 'only the rebound exact cut commits')
    assert.deepEqual(firstFaces.subscribers(), { questions: 0, inbox: 0 })
    assert.deepEqual(secondFaces.subscribers(), { questions: 1, inbox: 1 })
    h.setListed([])
    h.notifyList()
    assert.equal(observation.getSnapshot().facts[0]?.attention, 'unknown', 'official removal revokes before the shared roster accepts it')
    assert.equal(observation.getSnapshot().facts[0]?.continuedQuestionCallIds, undefined)
  })
})

for (const kind of ['projection', 'state'] as const) {
  test(`a removed/readded id hands pending ${kind} work from the old physical operation to the new row`, async () => {
    const firstFaces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
    const secondFaces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
    const gate = deferredActivity()
    const h = harness({
      listed: [activityRow('x')],
      listedRunning: { x: true },
      bindings: { x: firstFaces.binding },
      projections: { x: { result: continuedQuestions } },
      states: { x: { result: { running: true, pendingInput: [] } } },
      ...(kind === 'projection'
        ? { projectionGate: async () => { await gate.promise } }
        : { stateGate: async () => { await gate.promise } }),
    })
    await withObservation(h, async (observation) => {
      observation.setRoster([activityRow('x')], 1, undefined)
      if (kind === 'state') h.setGeneration('gen-2')
      const calls = kind === 'projection' ? h.projectionCalls : h.stateCalls
      await waitForActivity(() => calls.length === 1, 'the old physical operation is held')

      h.setListed([])
      h.notifyList()
      observation.setRoster([], 2, undefined)
      assert.equal(observation.getSnapshot().facts.length, 0, 'removal retires the old row object')

      h.setListed([activityRow('x')])
      h.setBindingFor('x', secondFaces.binding)
      h.notifyList()
      observation.setRoster([activityRow('x')], 3, undefined)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(calls.length, 1, 'the cancelled promise still owns the physical slot')

      gate.resolve()
      await waitForActivity(() => calls.length === 2, 'the current row pending intent gets one fresh dispatch')
      if (kind === 'projection') {
        await waitForActivity(() => observation.getSnapshot().facts[0]?.attention === 'question', 'the new row exact proof lands')
        assert.deepEqual(firstFaces.subscribers(), { questions: 0, inbox: 0 })
        assert.deepEqual(secondFaces.subscribers(), { questions: 1, inbox: 1 })
      } else {
        await waitForActivity(() => observation.getSnapshot().facts[0]?.running === true, 'the new row state proof lands')
      }
    })
  })
}

test('generation loss revokes positives and dispatches nothing; replacement recovers only a latest-known running row', async () => {
  const gate = deferredActivity()
  const h = harness({
    listed: [activityRow('running'), activityRow('cold')],
    listedRunning: { running: true, cold: false },
    states: { running: { result: { running: true, pendingInput: [] } } },
    stateGate: async () => { await gate.promise },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('running'), activityRow('cold')], 1, undefined)
    assert.deepEqual(observation.getSnapshot().facts.map(fact => fact.running), [true, false])
    h.setGeneration(undefined)
    assert.deepEqual(observation.getSnapshot().facts.map(fact => fact.running), [undefined, undefined])
    assert.deepEqual(h.stateCalls, [])
    assert.deepEqual(h.projectionCalls, [])
    h.setGeneration('gen-2')
    await waitForActivity(() => h.stateCalls.length === 1, 'one legal recovery starts')
    assert.deepEqual(h.stateCalls, ['running'])
    assert.deepEqual(h.projectionCalls, [], 'replayed ready and a cold hint never admit a projection read')
    // A current official status event wins while the exact state is held.
    h.emitStatus('running', false)
    assert.equal(observation.getSnapshot().facts[0]?.running, false)
    gate.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(observation.getSnapshot().facts[0]?.running, false, 'the late exact state cannot overwrite the current status event')
  })
})

test('generation loss drops borrowed binding authority and later list notifications cannot re-subscribe while disconnected', async () => {
  const faces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const h = harness({
    listed: [activityRow('x')],
    bindings: { x: faces.binding },
    projections: { x: { result: continuedQuestions } },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    await waitForActivity(() => observation.getSnapshot().facts[0]?.attention === 'question', 'the bound cut lands')
    assert.deepEqual(faces.subscribers(), { questions: 1, inbox: 1 })
    h.setGeneration(undefined)
    assert.deepEqual(faces.subscribers(), { questions: 0, inbox: 0 })
    h.notifyList()
    assert.deepEqual(faces.subscribers(), { questions: 0, inbox: 0 })
    assert.equal(h.projectionCalls.length, 1, 'disconnected list churn dispatches no exact read')
  })
})

test('a list callback that arrives before the generation listener cannot replay the old baseline as current', async () => {
  const h = harness({
    listed: [activityRow('running')],
    listedRunning: { running: true },
    states: { running: { result: { running: false, pendingInput: [] } } },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('running')], 1, undefined)
    assert.equal(observation.getSnapshot().facts[0]?.running, true)
    h.setGenerationSilently('gen-2')
    h.notifyList()
    assert.equal(observation.getSnapshot().facts[0]?.running, undefined,
      'the new live generation revokes the initial list proof before its own callback is delivered')
    await waitForActivity(() => h.stateCalls.length === 1, 'only the legal latest-known-running recovery starts')
  })
})

test('a current status transition advances the Activity revision seen by presenters', async () => {
  const h = harness({ listed: [activityRow('x')], listedRunning: { x: false } })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    const before = observation.getSnapshot().revision
    h.emitStatus('x', true)
    const snapshot = observation.getSnapshot()
    assert.equal(snapshot.facts[0]?.running, true)
    assert.equal(snapshot.revision, before + 1, 'the status publication is not dropped as a duplicate revision')
  })
})

test('a rising list transition during held rollover recovery queues the latest state read', async () => {
  const gate = deferredActivity()
  let calls = 0
  const h = harness({
    listed: [activityRow('x')],
    listedRunning: { x: true },
    states: { x: { result: { running: true, pendingInput: [] } } },
    stateGate: async () => { if (calls++ === 0) await gate.promise },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    h.setGeneration('gen-2')
    await waitForActivity(() => h.stateCalls.length === 1, 'the first recovery is held')
    h.setRunning('x', false)
    h.notifyList()
    h.setRunning('x', true)
    h.notifyList()
    gate.resolve()
    await waitForActivity(() => h.stateCalls.length === 2, 'the rising transition queues one trailing recovery')
    await waitForActivity(() => observation.getSnapshot().facts[0]?.running === true, 'the latest recovery commits')
  })
})

test('a falling replacement-generation list transition revokes a state-proved Working row', async () => {
  const h = harness({
    listed: [activityRow('x')],
    listedRunning: { x: true },
    states: { x: { result: { running: true, pendingInput: [] } } },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    h.setGeneration('gen-2')
    await waitForActivity(() => observation.getSnapshot().facts[0]?.running === true, 'state proves Working')
    const before = observation.getSnapshot().revision
    h.setRunning('x', false)
    h.notifyList()
    const snapshot = observation.getSnapshot()
    assert.equal(snapshot.facts[0]?.running, undefined)
    assert.equal(snapshot.revision, before + 1, 'the falling transition publishes the revocation')
  })
})

test('explicit refresh queues a retry after a failed state recovery', async () => {
  const h = harness({
    noGeneration: true,
    listed: [activityRow('x')],
    listedRunning: { x: true },
    states: { x: { failure: { code: 'remote-access/denied' } } },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    h.setGeneration('gen-2')
    await waitForActivity(() => h.stateCalls.length === 1, 'the first recovery fails')
    await new Promise<void>(resolve => setImmediate(resolve))
    observation.refresh?.()
    await waitForActivity(() => h.stateCalls.length === 2, 'explicit refresh queues the legal retry')
  })
})

test('relevant witness changes coalesce one trailing exact read, including W1 to W2 to W1; unrelated inbox churn is inert', async () => {
  const faces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const gate = deferredActivity()
  let hold = false
  const h = harness({
    listed: [activityRow('x')],
    bindings: { x: faces.binding },
    projections: { x: { result: continuedQuestions } },
    projectionGate: async () => { if (hold) await gate.promise },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    await waitForActivity(() => observation.getSnapshot().facts[0]?.attention === 'question', 'the first cut lands')
    hold = true
    faces.setInbox({ 'next-step': [{ source: { kind: 'unrelated-message' } }], 'next-turn': [] })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(h.projectionCalls.length, 1, 'unrelated inbox content does not dirty the continued cut')
    const changed = {
      ...continuedQuestions.values.userQuestions,
      active: [{ callId: 'call-2', state: 'continued', questions: [{ id: 'q1', question: 'Continue?' }] }],
    }
    faces.setQuestions(changed)
    faces.setQuestions(continuedQuestions.values.userQuestions)
    await waitForActivity(() => h.projectionCalls.length === 2, 'the reverted witness keeps one trailing read')
    assert.equal(h.projectionCalls.length, 2)
    gate.resolve()
  })
})

test('a denied bound projection stays unknown and only explicit refresh retries the same legal target', async () => {
  const faces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
  const h = harness({
    listed: [activityRow('x')],
    bindings: { x: faces.binding },
    projections: { x: { failure: { code: 'remote-access/denied' } } },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster([activityRow('x')], 1, undefined)
    await waitForActivity(() => h.projectionCalls.length === 1, 'the bound read starts')
    await waitForActivity(() => observation.getSnapshot().facts[0]?.attentionSourceState === 'denied', 'denial is truthful')
    h.notifyList()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(h.projectionCalls.length, 1, 'an unrelated list notification never retries a denied read')
    observation.refresh?.()
    await waitForActivity(() => h.projectionCalls.length === 2, 'explicit refresh retries the still-bound target')
  })
})

test('Activity unary work never exceeds four physical requests and cancelled work keeps its slot until settlement', async () => {
  const gates = Array.from({ length: 5 }, () => deferredActivity())
  const bindings: Record<string, unknown> = {}
  for (let index = 0; index < 5; index += 1) {
    const faces = faceBinding(continuedQuestions.values.userQuestions, continuedQuestions.values.inbox)
    bindings[`x-${index}`] = faces.binding
  }
  let started = 0
  const h = harness({
    listed: Array.from({ length: 5 }, (_, index) => activityRow(`x-${index}`)),
    bindings,
    projections: Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`x-${index}`, { result: continuedQuestions }])),
    projectionGate: async () => { await gates[started++]!.promise },
  })
  await withObservation(h, async (observation) => {
    observation.setRoster(Array.from({ length: 5 }, (_, index) => activityRow(`x-${index}`)), 1, undefined)
    await waitForActivity(() => started === 4, 'four physical requests occupy the budget')
    assert.equal(h.projectionCalls.length, 4)
    h.setBindingFor('x-0', undefined)
    h.notifyList()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(started, 4, 'cancelling queued work does not release an unsettled physical slot')
    gates[0]!.resolve()
    await waitForActivity(() => started === 5, 'the fifth request starts only after a physical settlement')
    for (const gate of gates.slice(1)) gate.resolve()
  })
})

// ── L3: the OFFICIAL reconnecting Workspace lifecycle ───────────────────────

/** Drive ONE structural `$stream` lifecycle the way the official supervisor
 *  does: the scripted physical generations, then a live wait until the handle
 *  is disposed (a real logical stream never ends on its own). */
function scriptedWorkspaceStream(
  script: (options: {
    readonly carrierFailed?: (error: Error) => void
  }) => readonly { readonly generation: number; readonly frame: RemoteWorkspaceFollowFrameLike }[],
  onItem?: (generation: number) => void,
  behaviour: { readonly emitCarrierFailure?: boolean; readonly stall?: boolean } = {},
): {
  readonly source: RemoteSessionWorkspaceFactsSource['workspaceStream']
  readonly accepted: number[]
  readonly lastOptions: () => Parameters<RemoteSessionWorkspaceFactsSource['workspaceStream']['stream']>[0] | undefined
  readonly carrierFailures: Error[]
  readonly disposed: () => number
} {
  const emitCarrierFailures = behaviour.emitCarrierFailure !== false
  const accepted: number[] = []
  const carrierFailures: Error[] = []
  let lastOptions: Parameters<RemoteSessionWorkspaceFactsSource['workspaceStream']['stream']>[0] | undefined
  let disposeCount = 0
  const source: RemoteSessionWorkspaceFactsSource['workspaceStream'] = {
    stream: (options) => {
      lastOptions = options
      let finish!: () => void
      const live = new Promise<void>(resolve => { finish = resolve })
      // The official supervisor opens ONE physical follow per physical
      // generation through the same `open` callback the adapter owns.
      const physical: unknown[] = []
      const iterator = (async function* (): AsyncGenerator<RemoteStreamItemLike<RemoteWorkspaceFollowFrameLike>> {
        let acceptedGeneration: number | undefined
        let openedGeneration: number | undefined
        for (const item of script(options)) {
          // The official wait-for-reconnect establishes the replacement
          // Connection BEFORE the new physical open runs.
          onItem?.(item.generation)
          if (item.generation !== openedGeneration) {
            openedGeneration = item.generation
            physical.push(options.open(new AbortController().signal))
          }
          const emitCarrierFailure = options.carrierFailed !== undefined && emitCarrierFailures
          if (item.generation !== acceptedGeneration && emitCarrierFailure && accepted.length > 0 && item.generation > 1) {
            const error = new TestRemoteStreamCarrierError('api gateway: Remote stream WebSocket closed')
            carrierFailures.push(error)
            options.carrierFailed(error)
          }
          yield {
            generation: item.generation,
            value: item.frame,
            signal: new AbortController().signal,
            accept: () => {
              if (acceptedGeneration === item.generation) return
              acceptedGeneration = item.generation
              accepted.push(item.generation)
            },
          }
        }
        if (behaviour.stall === true) {
          // The physical carrier is lost with NO further item: a real
          // reconnect delivers or a truthful terminal failure ends the follow.
          options.carrierFailed?.(new TestRemoteStreamCarrierError('api gateway: Remote stream WebSocket closed'))
        }
        await live
      })()
      return {
        [Symbol.asyncIterator]: () => iterator,
        dispose: async () => {
          disposeCount += 1
          for (const handle of physical) (handle as { dispose?(): void }).dispose?.()
          physical.length = 0
          finish()
        },
        restart: () => {},
      }
    },
    // A test-defined class: the adapter must construct ITS carrier error from
    // the exact constructor the source supplies.
    carrierError: TestRemoteStreamCarrierError,
  }
  return {
    source,
    accepted,
    lastOptions: () => lastOptions,
    carrierFailures,
    disposed: () => disposeCount,
  }
}

test('a recovering follow invalidates membership on a carrier failure and restores a fresh baseline in the SAME handle', async () => {
  const stream = scriptedWorkspaceStream(() => [
    { generation: 1, frame: { type: 'baseline', value: { items: [workspaceView('old')], archivedSessionIds: [], pinnedSessionIds: [] } } },
    { generation: 2, frame: { type: 'baseline', value: { items: [workspaceView('new')], archivedSessionIds: [], pinnedSessionIds: [] } } },
    { generation: 2, frame: { type: 'upsert', workspace: workspaceView('extra') } },
  ])
  const h = harness({ workspaceStream: stream.source })
  const handle = h.facts.followWorkspaces(undefined, 'recovering')
  const iterator = handle[Symbol.asyncIterator]()
  const frames: WorkspaceFactsFrame[] = []
  for (let index = 0; index < 4; index += 1) {
    const next = await iterator.next()
    assert.equal(next.done, false)
    frames.push(next.value)
  }
  // A same-Connection carrier retry keeps the SAME attempt identity (A/A
  // control): only a real Connection replacement makes it B.
  const attempted = handle.attemptedGeneration?.()
  assert.deepEqual(attempted, { id: 'gen-1' },
    'a same-Connection carrier retry keeps the attempt identity')
  handle.dispose()
  await iterator.next()
  assert.deepEqual(frames, [
    // SB-3: every fact frame carries the Connection generation of its own
    // physical attempt (captured at the yield, never re-read by the consumer).
    { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], transportGeneration: { id: 'gen-1' }, items: [{ workspaceId: 'old', path: '/host/old', title: 'Workspace old', sessionIds: [] }] },
    { type: 'invalidated', reason: 'reconnecting' },
    { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], transportGeneration: { id: 'gen-1' }, items: [{ workspaceId: 'new', path: '/host/new', title: 'Workspace new', sessionIds: [] }] },
    { type: 'upsert', workspace: { workspaceId: 'extra', path: '/host/extra', title: 'Workspace extra', sessionIds: [] }, transportGeneration: { id: 'gen-1' } },
  ])
  assert.equal(stream.carrierFailures.length, 1)
  assert.equal(stream.carrierFailures[0]!.constructor, TestRemoteStreamCarrierError,
    'the reported carrier loss is the official same-installation class')
  assert.deepEqual(stream.accepted, [1, 2], 'each physical generation accepts exactly ONE opening baseline')
})

test('the recovering ended() classification uses the SAME carrier-error constructor for an accepted generation', async () => {
  const stream = scriptedWorkspaceStream(() => [])
  const h = harness({ workspaceStream: stream.source })
  const handle = h.facts.followWorkspaces(undefined, 'recovering')
  const iterator = handle[Symbol.asyncIterator]()
  const pending = iterator.next()
  const options = stream.lastOptions()
  assert.ok(options !== undefined, 'the recovering handle opened the official stream factory')
  const acceptedEnd = options!.ended(true)
  assert.equal(acceptedEnd.constructor, TestRemoteStreamCarrierError,
    'an accepted baseline that then ends is a retryable carrier loss of the SAME installation class')
  const unopenedEnd = options!.ended(false)
  assert.notEqual(unopenedEnd.constructor, TestRemoteStreamCarrierError,
    'an end before the baseline is a real protocol/availability error, not a retryable carrier loss')
  handle.dispose()
  await pending
})

test('a terminal recovering failure ends the handle truthfully and never retries the same generation', async () => {
  let streams = 0
  const h = harness({
    workspaceStream: {
      carrierError: TestRemoteStreamCarrierError,
      stream: () => {
        streams += 1
        const iterator = (async function* (): AsyncGenerator<RemoteStreamItemLike<RemoteWorkspaceFollowFrameLike>> {
          yield {
            generation: 1,
            value: { type: 'baseline', value: { items: [] } },
            signal: new AbortController().signal,
            accept: () => {},
          }
          throw new Error('the Host denied the Workspace follow')
        })()
        return { [Symbol.asyncIterator]: () => iterator, dispose: async () => {}, restart: () => {} }
      },
    },
  })
  const handle = h.facts.followWorkspaces(undefined, 'recovering')
  await assert.rejects(async () => { for await (const _frame of handle) { /* consume */ } },
    /the Host denied the Workspace follow/u)
  assert.equal(streams, 1, 'no same-generation retry and no duplicate logical stream')
})

test('the one-shot follow never consumes the reconnecting stream source', async () => {
  let streams = 0
  const workspace = workspaceNamespace([{ type: 'baseline', value: { items: [workspaceView('only')] } }])
  const h = harness({
    workspace: workspace.namespace,
    workspaceStream: {
      carrierError: TestRemoteStreamCarrierError,
      stream: () => {
        streams += 1
        throw new Error('the one-shot contract must not open the reconnecting stream')
      },
    },
  })
  const handle = h.facts.followWorkspaces()
  const frames: WorkspaceFactsFrame[] = []
  for await (const frame of handle) frames.push(frame)
  assert.equal(streams, 0)
  assert.deepEqual(frames.map(frame => frame.type), ['baseline'], 'the raw one-shot baseline is preserved')
  assert.equal(workspace.disposed(), 1, 'the one-shot raw stream is disposed exactly once')
})

// ── L3: the per-selection Remote Inspector source ───────────────────────────

const INSPECTOR_SESSION = 'session-inspector-remote'
const INSPECTOR_OTHER = 'session-inspector-other'

function deferred<Value>(): { readonly promise: Promise<Value>; readonly resolve: (value: Value) => void } {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((done) => { resolve = done })
  return { promise, resolve }
}

async function until(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error(`${label}: timed out`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const inspectorStats = {
  turns: 2,
  steps: 3,
  llmMs: 3000,
  toolMs: 700,
  ttftMs: 600,
  ttftSteps: 2,
  decodeMs: 1500,
  decodeTokens: 120,
}

const inspectorSequenced = (values: Readonly<Record<string, unknown>>, asOfSeq = 3): { readonly result: unknown } => ({
  result: { kind: 'sequenced', asOfSeq, values },
})

test('ONE exact unary targets the selected Session and maps the sequenced envelope', async () => {
  const h = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: {
      [INSPECTOR_SESSION]: inspectorSequenced({
        sessionStats: inspectorStats,
        workingDirectory: '/host/project',
      }, 11),
    },
  })
  const source = h.facts.openInspector(INSPECTOR_SESSION, () => {
    throw new Error('an exact cut never invalidates itself')
  })
  const result = await source.read(new AbortController().signal)
  assert.equal(result.kind, 'ready')
  if (result.kind === 'ready') {
    assert.equal(result.data.sessionId, INSPECTOR_SESSION)
    assert.equal(result.data.asOfSeq, 11)
    assert.equal(result.data.stats?.decodeTokensPerSec, 80)
    assert.equal(result.data.effectiveCwd, '/host/project')
  }
  assert.deepEqual(h.projectionCalls, [INSPECTOR_SESSION], 'exactly one unary at the selected id')
  assert.equal(h.otherCalls.includes('refresh'), false, 'an exact read never refreshes the roster')
  source.dispose()
})

test('migration/cache/absent/denied/unavailable/error envelopes never become statistics', async () => {
  const migration = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: {
      [INSPECTOR_SESSION]: { result: { kind: 'migration-required', values: { sessionStats: inspectorStats } } },
    },
  })
  const migrationResult = await migration.facts.openInspector(INSPECTOR_SESSION, () => {})
    .read(new AbortController().signal)
  assert.deepEqual(migrationResult, { kind: 'migration-required', message: 'Session migration is required' },
    'migration-required wins and its cached values are ignored')

  const absent = harness({ listed: [row(INSPECTOR_SESSION)] })
  assert.equal((await absent.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable', 'a null envelope is unavailable, never an empty DTO')

  const cachedHint = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: { result: { kind: 'cached', asOfSeq: 1, values: { sessionStats: inspectorStats } } } },
  })
  assert.equal((await cachedHint.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable', 'a cached hint is never an exact cut')

  const badCut = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: inspectorSequenced({ sessionStats: inspectorStats }, 1.5) },
  })
  assert.equal((await badCut.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable', 'a non-integer cut cannot be presented as exact')

  const denied = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: { failure: { code: 'remote-access/denied' } } },
  })
  assert.equal((await denied.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'denied')

  const unavailable = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: { failure: { code: 'gateway/invocation-unavailable' } } },
  })
  assert.equal((await unavailable.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable')

  const unknown = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: { failure: { code: 'gateway/internal' } } },
  })
  const unknownResult = await unknown.facts.openInspector(INSPECTOR_SESSION, () => {})
    .read(new AbortController().signal)
  assert.equal(unknownResult.kind, 'error')
  if (unknownResult.kind === 'error') assert.ok(unknownResult.message !== '', 'a real failure keeps a safe message')

  const noGeneration = harness({ noGeneration: true, listed: [row(INSPECTOR_SESSION)] })
  assert.equal((await noGeneration.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable')
  assert.deepEqual(noGeneration.projectionCalls, [], 'a missing generation never sends an RPC')

  const missingTarget = harness({ listed: [row(INSPECTOR_OTHER)] })
  assert.equal((await missingTarget.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable')
  assert.deepEqual(missingTarget.projectionCalls, [], 'an unlisted target never sends an RPC')

  const subagentTarget = harness({ listed: [row(INSPECTOR_SESSION, { origin: 'subagent' })] })
  assert.equal((await subagentTarget.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal)).kind,
    'unavailable')
  assert.deepEqual(subagentTarget.projectionCalls, [], 'a subagent child is never an Inspector target')
})

test('generation/binding/removal changes during the unary supersede the result', async () => {
  const cases: Array<{
    readonly label: string
    readonly mutate: (h: Harness) => void
  }> = [
    { label: 'generation replacement', mutate: h => { h.setGeneration('gen-2') } },
    { label: 'binding identity replacement', mutate: h => { h.setBinding({}) } },
    { label: 'target removal', mutate: h => { h.setListed([]) } },
  ]
  for (const scenario of cases) {
    const gate = deferred<void>()
    const h = harness({
      listed: [row(INSPECTOR_SESSION)],
      projections: { [INSPECTOR_SESSION]: inspectorSequenced({ sessionStats: inspectorStats }) },
      projectionGate: async () => gate.promise,
    })
    const source = h.facts.openInspector(INSPECTOR_SESSION, () => {})
    const pending = source.read(new AbortController().signal)
    await until(() => h.projectionCalls.length === 1, `${scenario.label} started`)
    scenario.mutate(h)
    gate.resolve()
    await assert.rejects(pending, (error: unknown) => error instanceof SupersededReadError,
      `${scenario.label} must never commit the stale exact result`)
    source.dispose()
  }
})

test('only the selected relevant witness change/identity replacement notifies', () => {
  const reasons: Array<'changed' | 'source-replaced'> = []
  const h = harness({
    listed: [row(INSPECTOR_SESSION), row(INSPECTOR_OTHER)],
    listedRunning: { [INSPECTOR_SESSION]: false, [INSPECTOR_OTHER]: false },
    projectionsBySession: {
      [INSPECTOR_SESSION]: {
        values: { sessionStats: { turns: 1 }, title: 'before' } as unknown as RemoteProjectionValues,
        state: 'idle',
      },
      [INSPECTOR_OTHER]: {
        values: { sessionStats: { turns: 9 } } as unknown as RemoteProjectionValues,
        state: 'idle',
      },
    },
  })
  const source = h.facts.openInspector(INSPECTOR_SESSION, reason => { reasons.push(reason) })
  assert.deepEqual(h.subscribers(), { list: 1, generation: 1 }, 'the source subscribes once to each official source')
  h.notifyList()
  assert.deepEqual(reasons, [], 'an unchanged publication is inert')
  h.setProjectionValues(INSPECTOR_SESSION, { sessionStats: { turns: 2 }, title: 'before' } as unknown as RemoteProjectionValues)
  h.notifyList()
  assert.deepEqual(reasons, ['changed'], 'a relevant selected-key value change is a real change')
  h.setProjectionValues(INSPECTOR_OTHER, { sessionStats: { turns: 99 } } as unknown as RemoteProjectionValues)
  h.notifyList()
  assert.deepEqual(reasons, ['changed'], 'another row never notifies')
  h.setRunning(INSPECTOR_OTHER, true)
  h.notifyList()
  assert.deepEqual(reasons, ['changed'], 'another row running never notifies')
  h.setRunning(INSPECTOR_SESSION, true)
  h.notifyList()
  assert.deepEqual(reasons, ['changed', 'changed'], 'the selected official running bit is a real change')
  h.setBinding({ id: 'replacement' })
  h.notifyList()
  assert.deepEqual(reasons, ['changed', 'changed', 'source-replaced'], 'a binding identity change revokes the data')
  h.setGeneration('gen-2')
  assert.deepEqual(reasons, ['changed', 'changed', 'source-replaced', 'source-replaced'],
    'a generation change revokes the data')
  h.setListed([row(INSPECTOR_OTHER)])
  h.notifyList()
  assert.deepEqual(reasons, ['changed', 'changed', 'source-replaced', 'source-replaced', 'source-replaced'],
    'a removed selected target revokes the data')
  source.dispose()
  assert.deepEqual(h.subscribers(), { list: 0, generation: 0 }, 'dispose releases both per-selection subscriptions')
  h.notifyList()
  h.setGeneration('gen-3')
  assert.equal(reasons.length, 5, 'a disposed source never publishes a later callback')
})

test('a missing generation reads unavailable and a real arrival re-proves the same target', async () => {
  const reasons: Array<'changed' | 'source-replaced'> = []
  const h = harness({
    noGeneration: true,
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: inspectorSequenced({ sessionStats: inspectorStats }, 4) },
  })
  const source = h.facts.openInspector(INSPECTOR_SESSION, reason => { reasons.push(reason) })
  assert.equal((await source.read(new AbortController().signal)).kind, 'unavailable')
  assert.deepEqual(h.projectionCalls, [], 'no generation means no RPC')
  h.setGeneration('gen-1')
  assert.deepEqual(reasons, ['source-replaced'], 'the generation arrival revokes the old identity')
  const result = await source.read(new AbortController().signal)
  assert.equal(result.kind, 'ready')
  assert.deepEqual(h.projectionCalls, [INSPECTOR_SESSION])
  source.dispose()
})

test('a transport cancellation during the unary rejects as a superseded read, never as a statistic', async () => {
  const h = harness({
    listed: [row(INSPECTOR_SESSION)],
    projections: { [INSPECTOR_SESSION]: { failure: { code: 'gateway/cancelled' } } },
  })
  await assert.rejects(
    h.facts.openInspector(INSPECTOR_SESSION, () => {}).read(new AbortController().signal),
    (error: unknown) => error instanceof SupersededReadError,
  )
})
