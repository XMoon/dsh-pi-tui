import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createNativeLiveInteractions,
  createNativeLiveInteractionWire,
  interactionRequestFingerprint,
  type NativeInteractionRef,
  type NativeLiveInteractionView,
  type NativeLiveInteractions,
  type NativeLiveInteractionWire,
  type NativeObservedApproval,
  type NativeObservedInteractionsSnapshot,
  type NativeObservedQuestion,
} from '../../src/app/remote-process/native-client-interactions.ts'
import { attachNativeClient, type NativeQuestionAnswer } from '../../src/app/remote-process/native-client.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'

type Listener = (event: { readonly data?: unknown }) => void

interface FakeSocket {
  readonly readyState: number
  readonly sent: string[]
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: Listener, options?: { readonly once?: boolean }): void
  removeEventListener(type: string, listener: Listener): void
  emit(type: string, event?: { readonly data?: unknown }): void
}

function fakeSocket(): FakeSocket {
  const listeners: Array<{ readonly type: string; readonly listener: Listener; readonly once: boolean }> = []
  const sent: string[] = []
  return {
    readyState: 1,
    sent,
    send(data: string): void { sent.push(data) },
    close(): void {},
    addEventListener(type, listener, options): void {
      listeners.push({ type, listener, once: options?.once === true })
    },
    removeEventListener(type, listener): void {
      for (let index = listeners.length - 1; index >= 0; index -= 1) {
        if (listeners[index]!.type === type && listeners[index]!.listener === listener) listeners.splice(index, 1)
      }
    },
    emit(type, event = {}): void {
      for (const entry of [...listeners]) {
        if (entry.type !== type) continue
        if (entry.once) {
          const index = listeners.indexOf(entry)
          if (index >= 0) listeners.splice(index, 1)
        }
        entry.listener(event)
      }
    },
  }
}

interface InteractionWireFacts {
  readonly socket: FakeSocket
  readonly streamId: string
  readonly clientId: string
}

function openEventsStream(wire: NativeLiveInteractionWire, streamId = 'stream-1', clientId = 'client-1'): InteractionWireFacts {
  const socket = fakeSocket()
  const wrapped = wire.observeWebSocket('ws://127.0.0.1:4000/api/remote.mux', socket)
  wrapped.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }))
  socket.emit('message', {
    data: JSON.stringify({ type: 'item', streamId, value: { type: 'ready', clientId, host: { home: '/host' } } }),
  })
  return { socket, streamId, clientId }
}

function pushWaterfall(
  facts: InteractionWireFacts,
  event: 'user-questions/request' | 'approval/request',
  eventId: string,
  agentId: string,
  request: Record<string, unknown>,
): void {
  facts.socket.emit('message', {
    data: JSON.stringify({
      type: 'item',
      streamId: facts.streamId,
      value: { type: 'waterfall', eventId, event, agentId, request },
    }),
  })
}

function questionRequest(question = 'Continue?'): Record<string, unknown> {
  return {
    questions: [{ id: 'q-1', question, options: [{ label: 'Proceed' }] }],
  }
}

function approvalRequest(): Record<string, unknown> {
  return { toolName: 'interaction_approval_probe', reason: 'Approve the harmless probe.' }
}

interface ScopeRecord {
  readonly sessionId: string
  readonly owner: object
  readonly session: object
  readonly binding: { readonly session: object }
}

function scope(sessionId: string): ScopeRecord {
  const session = { sessionId }
  const owner = {}
  return { sessionId, owner, session, binding: { session } }
}

interface Delivery {
  readonly promise: Promise<unknown>
  readonly controller: AbortController
}

interface LiveHarness {
  readonly wire: NativeLiveInteractionWire
  readonly manager: NativeLiveInteractions
  readonly target: ScopeRecord
  readonly other: ScopeRecord
  readonly view: NativeLiveInteractionView
  readonly viewState: {
    handleClosed: boolean
    rootClosed: boolean
    stale: ReturnType<NativeLiveInteractionView['staleFailure']>
  }
  readonly handleSignal: AbortController
  readonly rootSignal: AbortController
  nextCalls(): number
  notifyGeneration(): void
  deliver(
    event: 'user-questions/request' | 'approval/request',
    request: Record<string, unknown>,
    record?: ScopeRecord,
  ): Delivery
  dispose(): void
}

function createHarness(): LiveHarness {
  const diag = createDiag({ stderrLevel: 'off' })
  const wire = createNativeLiveInteractionWire(diag)
  const target = scope('session-1')
  const other = scope('session-2')
  const records = [target, other]
  const handlers = new Map<string, (this: unknown, request: unknown, next: () => Promise<unknown>) => Promise<unknown>>()
  const generationListeners = new Set<() => void>()
  const handleSignal = new AbortController()
  const rootSignal = new AbortController()
  let nextCalls = 0
  const viewState = {
    handleClosed: false,
    rootClosed: false,
    stale: undefined as ReturnType<NativeLiveInteractionView['staleFailure']>,
  }
  const view: NativeLiveInteractionView = {
    sessionId: target.sessionId,
    binding: target.binding,
    scopeId: 'scope-1',
    instanceId: 'instance-1',
    interactionMode: 'live-query',
    handleLifetime: handleSignal.signal,
    rootLifetime: rootSignal.signal,
    generation: {
      subscribe: listener => {
        generationListeners.add(listener)
        return () => { generationListeners.delete(listener) }
      },
    },
    isHandleClosed: () => viewState.handleClosed,
    isRootClosed: () => viewState.rootClosed,
    staleFailure: () => viewState.stale,
  }
  const manager = createNativeLiveInteractions({
    scopeId: 'scope-1',
    instanceId: 'instance-1',
    diag,
    sessions: {
      scopeOf: owner => records.find(record => record.owner === owner)?.sessionId,
      sessionOf: owner => records.find(record => record.owner === owner)?.session,
      binding: id => records.find(record => record.sessionId === id)?.binding,
    },
    notifyStatus: () => {},
    on: (event, listener) => {
      handlers.set(event, listener)
      return () => { handlers.delete(event) }
    },
    wire,
  })
  manager.installReceivers()
  return {
    wire,
    manager,
    target,
    other,
    view,
    viewState,
    handleSignal,
    rootSignal,
    nextCalls: () => nextCalls,
    notifyGeneration(): void { for (const listener of [...generationListeners]) listener() },
    deliver(event, request, record = target): Delivery {
      const handler = handlers.get(event)
      assert(handler !== undefined, `no receiver for ${event}`)
      const controller = new AbortController()
      const fullRequest = { ...request, agent: record.session, signal: controller.signal }
      const promise = handler.call(record.owner, fullRequest, async () => {
        nextCalls += 1
        throw new Error('the live-query receiver must never call next()')
      })
      return { promise, controller }
    },
    dispose(): void {
      manager.dispose()
      diag.dispose()
    },
  }
}

function expectInvalidInput(error: unknown): boolean {
  assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_INVALID_INPUT')
  return true
}

const answer: NativeQuestionAnswer = { answers: [{ id: 'q-1', selected: ['Proceed'] }] }

function refOf(eventId: string, overrides: Partial<NativeInteractionRef> = {}): NativeInteractionRef {
  return {
    scopeId: 'scope-1',
    instanceId: 'instance-1',
    sessionId: 'session-1',
    kind: 'question',
    eventId,
    ...overrides,
  }
}

function resultBody(rpcId: string, result: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function resultInit(rpcId: string, clientId: string, eventId: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId,
      method: '$events/result',
      payload: {
        args: {
          clientId,
          eventId,
          outcome: { kind: 'result', value: { answers: [{ id: 'q-1', selected: ['Proceed'] }] } },
        },
      },
    }),
  }
}

function expectObservedSnapshot(value: NativeObservedInteractionsSnapshot, count: number): void {
  assert.equal(value.completeness, 'observed-only')
  assert.equal(value.interactions.length, count)
}

async function questionDelivery(
  h: LiveHarness,
  facts: InteractionWireFacts,
  eventId: string,
): Promise<Delivery> {
  pushWaterfall(facts, 'user-questions/request', eventId, h.target.sessionId, questionRequest())
  const delivery = h.deliver('user-questions/request', questionRequest())
  delivery.promise.catch(() => {})
  return delivery
}

test('interactionMode rejects invalid values and is mutually exclusive with callbacks before attach', async () => {
  const base = { dshAnchor: '/nonexistent/package.json', profile: 'pi-tui' }
  await assert.rejects(attachNativeClient({ ...base, interactionMode: 'bogus' as never }), expectInvalidInput)
  await assert.rejects(attachNativeClient({
    ...base,
    interactionMode: 'live-query',
    onQuestion: async () => answer,
  }), expectInvalidInput)
  await assert.rejects(attachNativeClient({
    ...base,
    interactionMode: 'live-query',
    onApproval: async () => 'allowed-once',
  }), expectInvalidInput)
})

test('wire FIFO preserves identical keyless bursts and clears on stream cancel, end and socket close', () => {
  const wire = createNativeLiveInteractionWire()
  const facts = openEventsStream(wire)
  const request = questionRequest('identical')
  for (const eventId of ['evt-1', 'evt-2', 'evt-3']) pushWaterfall(facts, 'user-questions/request', eventId, 'session-1', request)
  assert.equal(wire.popWaterfall('user-questions/request')?.eventId, 'evt-1')
  assert.equal(wire.popWaterfall('user-questions/request')?.eventId, 'evt-2')
  assert.equal(wire.popWaterfall('user-questions/request')?.eventId, 'evt-3')
  assert.equal(wire.popWaterfall('user-questions/request'), undefined)

  pushWaterfall(facts, 'user-questions/request', 'evt-4', 'session-1', request)
  facts.socket.emit('message', {
    data: JSON.stringify({ type: 'item', streamId: facts.streamId, value: { type: 'cancel', eventId: 'evt-4' } }),
  })
  assert.equal(wire.popWaterfall('user-questions/request')?.eventId, 'evt-4', 'a trailing cancel item does not reorder the FIFO')

  pushWaterfall(facts, 'user-questions/request', 'evt-5', 'session-1', request)
  facts.socket.emit('message', {
    data: JSON.stringify({ type: 'item', streamId: facts.streamId, value: { type: 'cancel', eventId: 'evt-5' } }),
  })
  assert.equal(wire.popWaterfall('user-questions/request')?.eventId, 'evt-5')

  pushWaterfall(facts, 'user-questions/request', 'evt-6', 'session-1', request)
  facts.socket.emit('message', {
    data: JSON.stringify({ type: 'end', streamId: facts.streamId }),
  })
  assert.equal(wire.popWaterfall('user-questions/request'), undefined, 'a stream end clears the FIFO')

  const second = openEventsStream(wire, 'stream-2', 'client-2')
  pushWaterfall(second, 'user-questions/request', 'evt-7', 'session-1', request)
  second.socket.emit('close', {})
  assert.equal(wire.popWaterfall('user-questions/request'), undefined, 'socket close clears the FIFO')
})

test('wire FIFO keeps request fingerprints and ignores unrelated waterfall events', () => {
  const wire = createNativeLiveInteractionWire()
  const facts = openEventsStream(wire)
  const request = questionRequest('fingerprinted')
  pushWaterfall(facts, 'approval/request', 'evt-approval', 'session-1', approvalRequest())
  facts.socket.emit('message', {
    data: JSON.stringify({
      type: 'item',
      streamId: facts.streamId,
      value: { type: 'waterfall', eventId: 'evt-other', event: 'api-other/event', agentId: 'session-1', request },
    }),
  })
  const approval = wire.popWaterfall('approval/request')
  assert.equal(approval?.eventId, 'evt-approval')
  assert.equal(
    approval?.requestFingerprint,
    interactionRequestFingerprint({ ...approvalRequest(), agent: {}, signal: new AbortController().signal }),
  )
  assert.equal(wire.popWaterfall('user-questions/request'), undefined)
})

test('wire E2 handoff guard admits only the exact current application result and denies stale or disposed proofs', async () => {
  const wire = createNativeLiveInteractionWire(createDiag({ stderrLevel: 'off' }))
  const genA = { id: 'audited-A' }
  const genB = { id: 'audited-B' }
  const state = {
    audited: genA as object | undefined,
    raw: genA as object | undefined,
    rootClosed: false,
    rootFatal: false,
  }
  const denied: Array<{ readonly reason: string; readonly eventId: string }> = []
  const dispatched: string[] = []
  const settled: Array<{ readonly acknowledged: boolean; readonly httpStatus: number | undefined }> = []
  wire.configureHandoffGuard({
    baseUrl: 'https://host.example/ui/',
    rawGeneration: { getSnapshot: () => state.raw },
    auditedGeneration: { getSnapshot: () => state.audited },
    isRootClosed: () => state.rootClosed,
    isRootFatal: () => state.rootFatal,
  })
  wire.setResultSink({
    onDispatched: outbound => { dispatched.push(outbound.eventId) },
    onSettled: settledEvent => { settled.push({ acknowledged: settledEvent.acknowledged, httpStatus: settledEvent.httpStatus }) },
    onDenied: (outbound, reason) => { denied.push({ reason, eventId: outbound.eventId }) },
  })
  let sends = 0
  const sendOk = async (): Promise<Response> => {
    sends += 1
    return resultBody('rpc-1', { ok: true })
  }
  const facts = openEventsStream(wire, 'stream-1', 'client-1')
  const resultRoute = 'api/$events/result'
  const resultCall = (signal: AbortSignal, clientId = 'client-1', eventId = 'evt-1'): Promise<Response> =>
    wire.observeFetch(resultRoute, { ...resultInit('rpc-1', clientId, eventId), signal }, sendOk)

  // Successful exact final proof.
  const delivered = new AbortController()
  wire.markApplicationDelivery(delivered.signal)
  state.rootClosed = true
  assert.equal(wire.finalizeApplicationDelivery(delivered.signal, { eventId: 'evt-1' }), false)
  state.rootClosed = false
  assert.equal(wire.finalizeApplicationDelivery(delivered.signal, { eventId: 'evt-1' }), true)
  const response = await resultCall(delivered.signal)
  assert.equal(response.status, 200)
  assert.equal(sends, 1)
  assert.deepEqual(dispatched, ['evt-1'])
  assert.deepEqual(settled, [{ acknowledged: true, httpStatus: 200 }])
  assert.equal(denied.length, 0)

  // Unmarked official next/control result passes unchanged.
  const unmarked = new AbortController()
  const unmarkedResponse = await resultCall(unmarked.signal, 'other-client', 'evt-other')
  assert.equal(unmarkedResponse.status, 200)
  assert.equal(sends, 2)
  assert.deepEqual(dispatched, ['evt-1'])
  assert.equal(denied.length, 0)

  // Missing final proof, stream replacement and unadmitted generation refuse finalize.
  const missing = new AbortController()
  wire.markApplicationDelivery(missing.signal)
  await assert.rejects(resultCall(missing.signal), /missing-final-proof/u)
  assert.deepEqual(denied.at(-1), { reason: 'missing-final-proof', eventId: 'evt-1' })
  assert.equal(sends, 2)

  const replacedStream = new AbortController()
  wire.markApplicationDelivery(replacedStream.signal)
  openEventsStream(wire, 'stream-2', 'client-2')
  assert.equal(wire.finalizeApplicationDelivery(replacedStream.signal), false)
  assert.equal(wire.isActiveStream('client-1', 'stream-1'), false)
  assert.equal(wire.isActiveStream('client-2', 'stream-2'), true)
  // Restore the original ready stream for the remaining proofs.
  openEventsStream(wire, 'stream-1', 'client-1')

  const unadmitted = new AbortController()
  wire.markApplicationDelivery(unadmitted.signal)
  state.audited = undefined
  assert.equal(wire.finalizeApplicationDelivery(unadmitted.signal), false)
  state.audited = genA
  assert.equal(wire.finalizeApplicationDelivery(unadmitted.signal), true)

  // Final generation replacement and raw replacement both deny dispatch.
  const staleGen = new AbortController()
  wire.markApplicationDelivery(staleGen.signal)
  assert.equal(wire.finalizeApplicationDelivery(staleGen.signal), true)
  state.audited = genB
  state.raw = genB
  await assert.rejects(resultCall(staleGen.signal), /generation-not-current/u)
  assert.deepEqual(denied.at(-1), { reason: 'generation-not-current', eventId: 'evt-1' })
  state.audited = genA
  state.raw = genA

  // Root close/fatal, abort, client/event mismatch and observer disposal deny.
  const rootCases: Array<{ readonly label: string; readonly reason: string; readonly mutate: () => void; readonly restore: () => void }> = [
    {
      label: 'root closed',
      reason: 'root-closed',
      mutate: () => { state.rootClosed = true },
      restore: () => { state.rootClosed = false },
    },
    {
      label: 'root fatal',
      reason: 'root-fatal',
      mutate: () => { state.rootFatal = true },
      restore: () => { state.rootFatal = false },
    },
    {
      label: 'delivery aborted',
      reason: 'delivery-aborted',
      mutate: () => {},
      restore: () => {},
    },
  ]
  for (const testCase of rootCases) {
    const controller = new AbortController()
    wire.markApplicationDelivery(controller.signal)
    assert.equal(wire.finalizeApplicationDelivery(controller.signal, { eventId: 'evt-1' }), true)
    testCase.mutate()
    if (testCase.reason === 'delivery-aborted') controller.abort(new Error('delivery ended'))
    await assert.rejects(resultCall(controller.signal), new RegExp(testCase.reason, 'u'), testCase.label)
    assert.equal(denied.at(-1)?.reason, testCase.reason, testCase.label)
    testCase.restore()
  }
  const wrongClient = new AbortController()
  wire.markApplicationDelivery(wrongClient.signal)
  assert.equal(wire.finalizeApplicationDelivery(wrongClient.signal, { eventId: 'evt-1' }), true)
  await assert.rejects(resultCall(wrongClient.signal, 'client-x', 'evt-1'), /client-mismatch/u)
  assert.equal(denied.at(-1)?.reason, 'client-mismatch')
  const wrongEvent = new AbortController()
  wire.markApplicationDelivery(wrongEvent.signal)
  assert.equal(wire.finalizeApplicationDelivery(wrongEvent.signal, { eventId: 'evt-1' }), true)
  await assert.rejects(resultCall(wrongEvent.signal, 'client-1', 'evt-2'), /event-mismatch/u)
  assert.equal(denied.at(-1)?.reason, 'event-mismatch')
  const sendsBeforeDispose = sends
  const disposedProof = new AbortController()
  wire.markApplicationDelivery(disposedProof.signal)
  assert.equal(wire.finalizeApplicationDelivery(disposedProof.signal, { eventId: 'evt-1' }), true)
  wire.dispose()
  await assert.rejects(resultCall(disposedProof.signal), /observer-disposed/u)
  assert.equal(denied.at(-1)?.reason, 'event-mismatch')
  assert.equal(sends, sendsBeforeDispose)
  void facts
})

test('readPendingInteractions returns an observed-only snapshot without private wire identity', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    const delivery = await questionDelivery(h, facts, 'evt-1')
    const snapshot = await h.manager.readPendingInteractions(h.view)
    assert(snapshot.kind === 'ok')
    expectObservedSnapshot(snapshot.value, 1)
    const entry = snapshot.value.interactions[0]!
    assert.equal(entry.ref.kind, 'question')
    const question = entry as NativeObservedQuestion
    assert.equal(question.ref.eventId, 'evt-1')
    assert.equal(question.ref.scopeId, 'scope-1')
    assert.equal(question.ref.instanceId, 'instance-1')
    assert.equal(question.ref.sessionId, 'session-1')
    assert.equal(question.questions[0]?.question, 'Continue?')
    assert.equal('clientId' in question.ref, false)
    assert.equal(JSON.stringify(question).includes('client-1'), false)
    delivery.controller.abort(new Error('test cleanup'))
  } finally {
    h.dispose()
  }
})

test('readPendingInteractions waitMs waits for an arrival, expires observed-only, and reacts to cancellation and staleness', async () => {
  const h = createHarness()
  try {
    const waiting = h.manager.readPendingInteractions(h.view, { waitMs: 2_000 })
    const facts = openEventsStream(h.wire)
    const delivery = await questionDelivery(h, facts, 'evt-wait')
    const arrived = await waiting
    assert(arrived.kind === 'ok')
    expectObservedSnapshot(arrived.value, 1)
    assert.equal(arrived.value.interactions[0]!.ref.eventId, 'evt-wait')
    delivery.controller.abort(new Error('test cleanup'))

    const empty = await h.manager.readPendingInteractions(h.view, { waitMs: 20 })
    assert(empty.kind === 'ok')
    expectObservedSnapshot(empty.value, 0)

    const cancellation = new AbortController()
    const cancelled = h.manager.readPendingInteractions(h.view, { waitMs: 5_000, signal: cancellation.signal })
    cancellation.abort()
    const cancelledResult = await cancelled
    assert(cancelledResult.kind === 'unavailable')
    assert.equal(cancelledResult.code, 'NATIVE_READ_CANCELLED')

    const preAborted = new AbortController()
    preAborted.abort()
    const pre = await h.manager.readPendingInteractions(h.view, { signal: preAborted.signal })
    assert.equal(pre.kind, 'not-dispatched')

    const closeWait = h.manager.readPendingInteractions(h.view, { waitMs: 5_000 })
    h.viewState.handleClosed = true
    h.handleSignal.abort()
    const closed = await closeWait
    assert.equal(closed.kind, 'closed')
    h.viewState.handleClosed = false

    const staleWait = h.manager.readPendingInteractions(h.view, { waitMs: 5_000 })
    h.viewState.stale = { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'stale' }
    h.notifyGeneration()
    const stale = await staleWait
    assert.equal(stale.kind, 'stale')
    h.viewState.stale = undefined

    await assert.rejects(h.manager.readPendingInteractions(h.view, { waitMs: -1 }), expectInvalidInput)
    await assert.rejects(h.manager.readPendingInteractions(h.view, { waitMs: 1.5 }), expectInvalidInput)
  } finally {
    h.dispose()
  }
})

test('non-target deliveries stay parked and never leak into this handle snapshot', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    pushWaterfall(facts, 'approval/request', 'evt-other', h.other.sessionId, approvalRequest())
    const otherDelivery = h.deliver('approval/request', approvalRequest(), h.other)
    otherDelivery.promise.catch(() => {})
    const snapshot = await h.manager.readPendingInteractions(h.view)
    assert(snapshot.kind === 'ok')
    expectObservedSnapshot(snapshot.value, 0)
    const otherView: NativeLiveInteractionView = { ...h.view, sessionId: 'session-2', binding: h.other.binding }
    const otherSnapshot = await h.manager.readPendingInteractions(otherView)
    assert(otherSnapshot.kind === 'ok')
    expectObservedSnapshot(otherSnapshot.value, 1)
    assert.equal(h.nextCalls(), 0, 'a non-target delivery must never call next()')
    otherDelivery.controller.abort(new Error('test cleanup'))
  } finally {
    h.dispose()
  }
})

test('answerQuestion and respondApproval validate input and reject mismatched or unavailable references without dispatch', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    pushWaterfall(facts, 'user-questions/request', 'evt-q', h.target.sessionId, {
      ...questionRequest(),
      wait: { callId: 'call-1' },
    })
    const question = h.deliver('user-questions/request', {
      ...questionRequest(),
      wait: { callId: 'call-1' },
    })
    question.promise.catch(() => {})

    await assert.rejects(h.manager.answerQuestion(h.view, refOf('evt-q'), { answers: 'nope' } as never), expectInvalidInput)
    await assert.rejects(h.manager.answerQuestion(h.view, { ...refOf('evt-q'), kind: 'other' } as never, answer), expectInvalidInput)
    await assert.rejects(h.manager.respondApproval(h.view, refOf('evt-q', { kind: 'approval' }), 'always' as never), expectInvalidInput)

    const wrongEvent = await h.manager.answerQuestion(h.view, refOf('not-a-real-event'), answer)
    assert.equal(wrongEvent.kind, 'not-observed')
    const wrongCall = await h.manager.answerQuestion(h.view, refOf('evt-q', { callId: 'call-other' }), answer)
    assert.equal(wrongCall.kind, 'not-observed')
    const wrongKind = await h.manager.answerQuestion(h.view, refOf('evt-q', { kind: 'approval' }), answer)
    assert.equal(wrongKind.kind, 'rejected')
    assert.equal(wrongKind.kind === 'rejected' ? wrongKind.code : '', 'NATIVE_INTERACTION_REF_MISMATCH')
    const wrongScope = await h.manager.answerQuestion(h.view, refOf('evt-q', { scopeId: 'scope-2' }), answer)
    assert.equal(wrongScope.kind, 'rejected')
    const wrongInstance = await h.manager.respondApproval(h.view, refOf('evt-q', { kind: 'approval', instanceId: 'instance-2' }), 'rejected')
    assert.equal(wrongInstance.kind, 'rejected')
    const wrongSession = await h.manager.answerQuestion(h.view, refOf('evt-q', { sessionId: 'session-2' }), answer)
    assert.equal(wrongSession.kind, 'rejected')
    const approvalRef = await h.manager.respondApproval(h.view, refOf('evt-q', { kind: 'approval' }), 'rejected')
    assert.equal(approvalRef.kind, 'not-observed')
    assert.equal(h.nextCalls(), 0, 'rejected local references must never call next()')

    const first = h.manager.answerQuestion(h.view, refOf('evt-q', { callId: 'call-1' }), answer)
    const second = await h.manager.answerQuestion(h.view, refOf('evt-q', { callId: 'call-1' }), answer)
    assert.equal(second.kind, 'not-observed', 'an already-responding delivery is no longer observable')
    const whileResponding = await h.manager.readPendingInteractions(h.view)
    assert(whileResponding.kind === 'ok')
    expectObservedSnapshot(whileResponding.value, 0)
    question.controller.abort(new Error('test revoke before dispatch'))
    const firstResult = await first
    assert.equal(firstResult.kind, 'revoked')
    assert.equal(firstResult.kind === 'revoked' ? firstResult.code : '', 'NATIVE_INTERACTION_REVOKED')
  } finally {
    h.dispose()
  }
})

test('answerQuestion reports acknowledged-unconfirmed for a matched HTTP 200 result and leaves the official Response untouched', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    const delivery = await questionDelivery(h, facts, 'evt-ack')
    const response = h.manager.answerQuestion(h.view, refOf('evt-ack'), answer)
    assert.deepEqual(await delivery.promise, { answers: [{ id: 'q-1', selected: ['Proceed'] }] })
    let sent = 0
    let responseObject: Response | undefined
    const fetchPromise = h.wire.observeFetch('api/$events/result', resultInit('rpc-1', facts.clientId, 'evt-ack'), async () => {
      sent += 1
      responseObject = resultBody('rpc-1', { ok: true })
      return responseObject
    })
    const result = await response
    assert.deepEqual(result, { kind: 'acknowledged-unconfirmed', eventId: 'evt-ack' })
    await fetchPromise
    assert.equal(sent, 1)
    assert.deepEqual(await responseObject!.json(), {
      type: 'server-response',
      rpcId: 'rpc-1',
      result: { ok: true },
    })
  } finally {
    h.dispose()
  }
})

test('an official abort after the response was handed over but before dispatch settles revoked without hanging', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    const delivery = await questionDelivery(h, facts, 'evt-revoked')
    const response = h.manager.answerQuestion(h.view, refOf('evt-revoked'), answer)
    await delivery.promise
    delivery.controller.abort(new Error('Host revoked'))
    const result = await response
    assert.equal(result.kind, 'revoked')
    assert.equal(result.kind === 'revoked' ? result.code : '', 'NATIVE_INTERACTION_REVOKED')
  } finally {
    h.dispose()
  }
})

test('an in-flight $events/result abort after dispatch is unknown and never retried', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    const delivery = await questionDelivery(h, facts, 'evt-unknown')
    const response = h.manager.answerQuestion(h.view, refOf('evt-unknown'), answer)
    await delivery.promise
    const gate = Promise.withResolvers<Response>()
    let sent = 0
    const fetchPromise = h.wire.observeFetch('api/$events/result', resultInit('rpc-2', facts.clientId, 'evt-unknown'), async () => {
      sent += 1
      return await gate.promise
    })
    delivery.controller.abort(new Error('Host cancelled in flight'))
    const result = await response
    assert.equal(result.kind, 'unknown')
    assert.equal(result.kind === 'unknown' ? result.code : '', 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH')
    gate.resolve(resultBody('rpc-2', { ok: true }))
    await fetchPromise
    assert.equal(sent, 1)
  } finally {
    h.dispose()
  }
})

test('HTTP 401, transport failure, malformed response and server refusal classify honestly without retry', async () => {
  const cases: Array<{
    readonly name: string
    readonly send: (rpcId: string) => Promise<Response>
    readonly expectedKind: string
    readonly expectedCode?: string
  }> = [
    {
      name: 'HTTP 401',
      send: async () => new Response('unauthorized', { status: 401 }),
      expectedKind: 'unknown',
    },
    {
      name: 'transport failure',
      send: async () => { throw new Error('fetch failed') },
      expectedKind: 'unknown',
    },
    {
      name: 'malformed response',
      send: async rpcId => new Response(JSON.stringify({
        type: 'server-response', rpcId, result: { ok: false },
      }), { status: 200 }),
      expectedKind: 'unknown',
    },
    {
      name: 'wrong rpcId',
      send: async () => resultBody('some-other-rpc', { ok: true }),
      expectedKind: 'unknown',
    },
    {
      name: 'pre-invocation refusal',
      send: async rpcId => resultBody(rpcId, {
        ok: false,
        error: { code: 'gateway/interactions-forbidden', message: 'not your peer', details: {} },
      }),
      expectedKind: 'rejected',
      expectedCode: 'gateway/interactions-forbidden',
    },
    {
      name: 'non-refusal server error',
      send: async rpcId => resultBody(rpcId, {
        ok: false,
        error: { code: 'gateway/internal', message: 'internal', details: {} },
      }),
      expectedKind: 'unknown',
      expectedCode: 'gateway/internal',
    },
  ]
  for (const [index, testCase] of cases.entries()) {
    const h = createHarness()
    try {
      const facts = openEventsStream(h.wire)
      const eventId = `evt-error-${String(index)}`
      const delivery = await questionDelivery(h, facts, eventId)
      const response = h.manager.answerQuestion(h.view, refOf(eventId), answer)
      await delivery.promise
      let sent = 0
      const rpcId = `rpc-${String(index)}`
      const fetchPromise = h.wire.observeFetch('api/$events/result', resultInit(rpcId, facts.clientId, eventId), async () => {
        sent += 1
        return await testCase.send(rpcId)
      })
      const result = await response
      assert.equal(result.kind, testCase.expectedKind, testCase.name)
      if (testCase.expectedCode !== undefined) {
        assert.equal(result.kind === 'rejected' || result.kind === 'unknown' ? result.code : '', testCase.expectedCode, testCase.name)
      }
      if (testCase.name === 'transport failure') await assert.rejects(fetchPromise, /fetch failed/)
      else await fetchPromise
      assert.equal(sent, 1, `${testCase.name}: no retry`)
    } finally {
      h.dispose()
    }
  }
})

test('a mismatched payload fingerprint fails closed and never associates a wrong eventId', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    pushWaterfall(facts, 'user-questions/request', 'evt-mismatch', h.target.sessionId, questionRequest('wire wording'))
    const delivery = h.deliver('user-questions/request', questionRequest('callback wording'))
    delivery.promise.catch(() => {})
    const snapshot = await h.manager.readPendingInteractions(h.view)
    assert(snapshot.kind === 'ok')
    expectObservedSnapshot(snapshot.value, 0)
    const respond = await h.manager.answerQuestion(h.view, refOf('evt-mismatch'), answer)
    assert.equal(respond.kind, 'not-observed')
    assert.equal(h.nextCalls(), 0, 'a correlation mismatch must fail closed without next()')
    delivery.controller.abort(new Error('test cleanup'))
  } finally {
    h.dispose()
  }
})

test('non-live-query views return the mode-required unsupported result and closed/stale still take precedence', async () => {
  const h = createHarness()
  try {
    const callbackView: NativeLiveInteractionView = { ...h.view, interactionMode: 'callbacks' }
    const read = await h.manager.readPendingInteractions(callbackView)
    assert.equal(read.kind, 'unsupported')
    assert.equal(read.kind === 'unsupported' ? read.code : '', 'NATIVE_INTERACTION_MODE_REQUIRED')
    const responded = await h.manager.answerQuestion(callbackView, refOf('evt-none'), answer)
    assert.equal(responded.kind, 'unsupported')
    const approval = await h.manager.respondApproval(callbackView, refOf('evt-none', { kind: 'approval' }), 'rejected')
    assert.equal(approval.kind, 'unsupported')

    h.viewState.handleClosed = true
    const closed = await h.manager.readPendingInteractions(callbackView)
    assert.equal(closed.kind, 'closed')
    h.viewState.handleClosed = false
    h.viewState.stale = { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'stale' }
    const stale = await h.manager.readPendingInteractions(callbackView)
    assert.equal(stale.kind, 'stale')
    h.viewState.stale = undefined

    await assert.rejects(h.manager.answerQuestion(callbackView, refOf(''), answer), expectInvalidInput)
  } finally {
    h.dispose()
  }
})

test('respondApproval accepts only allowed-once or rejected and settles acknowledged-unconfirmed', async () => {
  const h = createHarness()
  try {
    const facts = openEventsStream(h.wire)
    pushWaterfall(facts, 'approval/request', 'evt-approval', h.target.sessionId, approvalRequest())
    const delivery = h.deliver('approval/request', approvalRequest())
    delivery.promise.catch(() => {})
    const snapshot = await h.manager.readPendingInteractions(h.view)
    assert(snapshot.kind === 'ok')
    expectObservedSnapshot(snapshot.value, 1)
    const observed = snapshot.value.interactions[0]!
    assert.equal(observed.ref.kind, 'approval')
    const approvalObserved = observed as NativeObservedApproval
    assert.equal(approvalObserved.toolName, 'interaction_approval_probe')
    assert.equal(approvalObserved.reason, 'Approve the harmless probe.')
    const response = h.manager.respondApproval(h.view, approvalObserved.ref, 'rejected')
    assert.equal(await delivery.promise, 'rejected')
    let sent = 0
    const fetchPromise = h.wire.observeFetch('api/$events/result', resultInit('rpc-approval', facts.clientId, 'evt-approval'), async () => {
      sent += 1
      return resultBody('rpc-approval', { ok: true })
    })
    const result = await response
    assert.deepEqual(result, { kind: 'acknowledged-unconfirmed', eventId: 'evt-approval' })
    await fetchPromise
    assert.equal(sent, 1)
  } finally {
    h.dispose()
  }
})

test('pre-handoff refusals keep the delivery parked and post-handoff interruptions never claim pre-dispatch cancellation', async () => {
  type RespondResult = Awaited<ReturnType<NativeLiveInteractions['answerQuestion']>>
  // Before the payload is handed to the official waterfall, a local refusal
  // leaves the parked delivery unresolved.
  for (const mode of ['signal', 'handle', 'root', 'stale'] as const) {
    const h = createHarness()
    try {
      const facts = openEventsStream(h.wire)
      const eventId = `evt-pre-${mode}`
      pushWaterfall(facts, 'user-questions/request', eventId, h.target.sessionId, questionRequest())
      const delivery = h.deliver('user-questions/request', questionRequest())
      let settled = false
      delivery.promise.then(() => { settled = true }, () => { settled = true })
      const preAborted = new AbortController()
      preAborted.abort()
      const call = (): Promise<RespondResult> => {
        if (mode === 'signal') {
          return h.manager.answerQuestion(h.view, refOf(eventId), answer, { signal: preAborted.signal })
        }
        if (mode === 'handle') h.viewState.handleClosed = true
        if (mode === 'root') h.viewState.rootClosed = true
        if (mode === 'stale') {
          h.viewState.stale = { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'stale' }
        }
        return h.manager.answerQuestion(h.view, refOf(eventId), answer)
      }
      const result = await call()
      if (mode === 'signal') {
        assert.equal(result.kind, 'not-dispatched')
        assert.equal(result.kind === 'not-dispatched' ? result.code : '', 'NATIVE_OPERATION_CANCELLED')
      }
      if (mode === 'handle') {
        assert.equal(result.kind, 'closed')
        assert.equal(result.kind === 'closed' ? result.code : '', 'NATIVE_SESSION_CLOSED')
      }
      if (mode === 'root') {
        assert.equal(result.kind, 'closed')
        assert.equal(result.kind === 'closed' ? result.code : '', 'NATIVE_CLIENT_CLOSED')
      }
      if (mode === 'stale') assert.equal(result.kind, 'stale')
      await Promise.resolve()
      assert.equal(settled, false, `${mode}: a pre-handoff refusal must leave the parked delivery pending`)
      delivery.controller.abort(new Error('test cleanup'))
      await assert.rejects(delivery.promise, /test cleanup/)
    } finally {
      h.dispose()
    }
  }
  // After entry.deferred.resolve(payload), only entry.official can stop the
  // official answer before its $events/result POST. Any other interruption may
  // still dispatch, so it must be unknown after dispatch, never a
  // pre-dispatch failure claim.
  for (const mode of ['caller', 'handle', 'root', 'generation', 'generation-official-aborted'] as const) {
    const h = createHarness()
    try {
      const facts = openEventsStream(h.wire)
      const eventId = `evt-post-${mode}`
      pushWaterfall(facts, 'user-questions/request', eventId, h.target.sessionId, questionRequest())
      const delivery = h.deliver('user-questions/request', questionRequest())
      delivery.promise.catch(() => {})
      const caller = new AbortController()
      const response = h.manager.answerQuestion(h.view, refOf(eventId), answer,
        mode === 'caller' ? { signal: caller.signal } : undefined)
      await delivery.promise
      if (mode === 'caller') caller.abort()
      if (mode === 'handle') {
        h.viewState.handleClosed = true
        h.handleSignal.abort()
      }
      if (mode === 'root') {
        h.viewState.rootClosed = true
        h.rootSignal.abort()
      }
      if (mode === 'generation' || mode === 'generation-official-aborted') {
        if (mode === 'generation-official-aborted') delivery.controller.abort(new Error('Host revoked'))
        h.viewState.stale = { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'stale' }
        h.notifyGeneration()
      }
      const result = await response
      if (mode === 'generation-official-aborted') {
        assert.equal(result.kind, 'revoked')
        assert.equal(result.kind === 'revoked' ? result.code : '', 'NATIVE_INTERACTION_REVOKED')
      } else {
        assert.equal(result.kind, 'unknown', mode)
        assert.equal(result.kind === 'unknown' ? result.code : '', 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH', mode)
      }
      assert.equal(h.nextCalls(), 0)
    } finally {
      h.dispose()
    }
  }
})

test('guarded Remote post-handoff root and generation retirement settle before dispatch', async () => {
  for (const mode of ['root', 'generation'] as const) {
    const h = createHarness()
    try {
      const generation = { id: 'guarded-generation' }
      h.wire.configureHandoffGuard({
        baseUrl: 'https://host.example/ui/',
        rawGeneration: { getSnapshot: () => generation },
        auditedGeneration: { getSnapshot: () => generation },
        isRootClosed: () => h.viewState.rootClosed,
        isRootFatal: () => false,
      })
      const facts = openEventsStream(h.wire)
      const eventId = `evt-guarded-${mode}`
      pushWaterfall(facts, 'user-questions/request', eventId, h.target.sessionId, questionRequest())
      const delivery = h.deliver('user-questions/request', questionRequest())
      delivery.promise.catch(() => {})
      const answerPromise = h.manager.answerQuestion(h.view, refOf(eventId), answer)
      await delivery.promise
      if (mode === 'root') {
        h.viewState.rootClosed = true
        h.rootSignal.abort(new Error('root closed after handoff'))
      } else {
        h.viewState.stale = { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'stale' }
        h.notifyGeneration()
      }
      const result = await answerPromise
      if (mode === 'root') {
        assert.equal(result.kind, 'closed')
        assert.equal(result.kind === 'closed' ? result.code : '', 'NATIVE_CLIENT_CLOSED')
      } else {
        assert.equal(result.kind, 'stale')
        assert.equal(result.kind === 'stale' ? result.code : '', 'NATIVE_GENERATION_STALE')
      }
      delivery.controller.abort(new Error('test cleanup'))
    } finally {
      h.dispose()
    }
  }
})
