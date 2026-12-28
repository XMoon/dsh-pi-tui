/**
 * Native Client live interaction query/respond (X1-L).
 *
 * The official Gateway owns forwarded interaction admission, delivery and
 * settlement. This module only observes the per-instance wire identities (the
 * `$events` forwarded-event stream and the outbound `$events/result` RPC) so an
 * explicitly owned Session handle can query and answer a request it actually
 * observed. It never mutates a wire frame, never monkeypatches `globalThis`,
 * never adds another Host endpoint, stream or retry, and never calls `next()`
 * for a delivery this Client does not own.
 *
 * @module app/remote-process/native-client-interactions
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { GATEWAY_PRE_INVOCATION_CODES } from '../../runtime/write-outcome.ts'
import type {
  NativeCancellableReadResult,
  NativeClosedFailure,
  NativeNotDispatchedFailure,
  NativeQuestionAnswer,
  NativeQuestionItem,
  NativeRejectedFailure,
  NativeStaleFailure,
  NativeUnknownFailure,
  NativeUnavailableFailure,
  NativeUnsupportedFailure,
} from './native-client.ts'
import type { ConnectionWebSocketLike, LocalTransportLiveEventsObserver } from './local-transport.ts'
import { questionItemOf } from './native-client-window.ts'

export type NativeInteractionMode = 'callbacks' | 'live-query'

export interface NativeInteractionRef {
  readonly scopeId: string
  readonly instanceId: string
  readonly sessionId: string
  readonly kind: 'question' | 'approval'
  readonly eventId: string
  readonly callId?: string
}

export interface NativeObservedQuestion {
  readonly ref: NativeInteractionRef & { readonly kind: 'question' }
  readonly timed?: boolean
  readonly questions: readonly NativeQuestionItem[]
}

export interface NativeObservedApproval {
  readonly ref: NativeInteractionRef & { readonly kind: 'approval' }
  readonly toolName: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
}

export type NativeObservedInteraction = NativeObservedQuestion | NativeObservedApproval

export interface NativeReadPendingInteractionsOptions {
  readonly waitMs?: number
  readonly signal?: AbortSignal
}

export interface NativeObservedInteractionsSnapshot {
  readonly completeness: 'observed-only'
  readonly interactions: readonly NativeObservedInteraction[]
}

export type NativeLiveApprovalDecision = 'allowed-once' | 'rejected'

export interface NativeRespondInteractionOptions {
  readonly signal?: AbortSignal
}

export type NativeInteractionRespondResult =
  | { readonly kind: 'acknowledged-unconfirmed'; readonly eventId: string }
  | { readonly kind: 'not-observed'; readonly code: string; readonly message: string }
  | { readonly kind: 'revoked'; readonly code: string; readonly message: string }
  | NativeNotDispatchedFailure
  | NativeRejectedFailure
  | NativeUnsupportedFailure
  | NativeUnavailableFailure
  | NativeStaleFailure
  | NativeClosedFailure
  | NativeUnknownFailure

/** The two forwarded waterfall events this live-query mode can observe. */
export type NativeInteractionEvent = 'user-questions/request' | 'approval/request'

/** One queued wire correlation fact for a forwarded interaction waterfall. */
export interface NativeLiveInteractionWireMeta {
  readonly eventId: string
  readonly event: NativeInteractionEvent
  readonly agentId: string
  readonly clientId: string
  readonly streamId: string
  readonly requestFingerprint: string
}

/** The exact outbound `$events/result` identity parsed from the request body. */
export interface NativeLiveInteractionResultOutbound {
  readonly rpcId: string
  readonly clientId: string
  readonly eventId: string
  readonly outcome: unknown
}

/** One observation of the HTTP settlement of an outbound `$events/result`. */
export interface NativeLiveInteractionResultObservation {
  readonly outbound: NativeLiveInteractionResultOutbound
  readonly httpStatus?: number
  readonly acknowledged: boolean
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly failure?: unknown
}

export interface NativeLiveInteractionResultSink {
  onDispatched(outbound: NativeLiveInteractionResultOutbound): void
  onSettled(observation: NativeLiveInteractionResultObservation): void
  onDenied?(outbound: NativeLiveInteractionResultOutbound, reason: string): void
}

/** The exact generation/root facts a Native Remote handoff proof pins. */
export interface NativeHandoffGuardContext {
  readonly baseUrl: string
  readonly rawGeneration: { getSnapshot(): unknown }
  readonly auditedGeneration: { getSnapshot(): object | undefined }
  readonly isRootClosed: () => boolean
  readonly isRootFatal: () => boolean
}

/** Extra exact routing facts for one commitResponse handoff. */
export interface NativeApplicationDeliveryDetails {
  readonly eventId?: string
  readonly clientId?: string
  readonly streamId?: string
}

/** Per-instance read-only wire observer plus the live-query correlation FIFO. */
export interface NativeLiveInteractionWire extends LocalTransportLiveEventsObserver {
  configureHandoffGuard(context: NativeHandoffGuardContext): void
  applicationHandoffGuarded(): boolean
  markApplicationDelivery(signal: AbortSignal): void
  finalizeApplicationDelivery(signal: AbortSignal, details?: NativeApplicationDeliveryDetails): boolean
  isActiveStream(clientId: string, streamId: string): boolean
  setResultSink(sink: NativeLiveInteractionResultSink | undefined): void
  popWaterfall(event: NativeInteractionEvent): NativeLiveInteractionWireMeta | undefined
  dispose(): void
}

/** The one owned Session handle view a live-query operation is admitted for. */
export interface NativeLiveInteractionView {
  readonly sessionId: string
  readonly binding: object
  readonly scopeId: string
  readonly instanceId: string
  readonly interactionMode: NativeInteractionMode
  readonly handleLifetime: AbortSignal
  readonly rootLifetime: AbortSignal
  readonly generation: { subscribe(listener: () => void): () => void }
  isHandleClosed(): boolean
  isRootClosed(): boolean
  staleFailure(): NativeStaleFailure | undefined
}

export interface NativeLiveInteractionSessions {
  scopeOf(owner: unknown): string | undefined
  sessionOf(owner: unknown): unknown
  binding(sessionId: string): { readonly session: unknown } | undefined
}

export type NativeLiveInteractionListener = (
  this: unknown,
  request: unknown,
  next: () => Promise<unknown>,
) => Promise<unknown>

export interface NativeLiveInteractionDeps {
  readonly scopeId: string
  readonly instanceId: string
  readonly diag: Diag
  readonly sessions: NativeLiveInteractionSessions
  /** Native Remote's exact audited ingress/publication admission; absent on Local. */
  readonly auditedAdmission?: {
    readonly rawGeneration: { getSnapshot(): unknown }
    readonly generation: { getSnapshot(): object | undefined }
    readonly initialGeneration: () => object | undefined
    readonly isClosed: () => boolean
    readonly isFatal: () => boolean
    readonly wire: NativeLiveInteractionWire
  }
  readonly notifyStatus: () => void
  readonly on: (event: NativeInteractionEvent, listener: NativeLiveInteractionListener) => () => void
  readonly wire: NativeLiveInteractionWire
}

export interface NativeLiveInteractions {
  readonly pendingCount: number
  installReceivers(): void
  dispose(): void
  readPendingInteractions(
    view: NativeLiveInteractionView,
    options?: NativeReadPendingInteractionsOptions,
  ): Promise<NativeCancellableReadResult<NativeObservedInteractionsSnapshot>>
  answerQuestion(
    view: NativeLiveInteractionView,
    ref: NativeInteractionRef,
    answer: NativeQuestionAnswer,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult>
  respondApproval(
    view: NativeLiveInteractionView,
    ref: NativeInteractionRef,
    decision: NativeLiveApprovalDecision,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

function invalidInput(message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
}

function closedClientResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
}

function closedSessionResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_SESSION_CLOSED', message: 'The Native Session handle is closed.' }
}

function staleGenerationResult(): NativeStaleFailure {
  return { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'The result belongs to a replaced Connection generation.' }
}

function unsupportedModeResult(): NativeUnsupportedFailure {
  return {
    kind: 'unsupported',
    code: 'NATIVE_INTERACTION_MODE_REQUIRED',
    message: "Live interaction query/respond requires attaching with interactionMode: 'live-query'.",
  }
}

function notDispatchedResult(): NativeNotDispatchedFailure {
  return {
    kind: 'not-dispatched',
    code: 'NATIVE_OPERATION_CANCELLED',
    message: 'The interaction operation was cancelled before dispatch.',
  }
}

function readCancelledResult(): NativeUnavailableFailure {
  return {
    kind: 'unavailable',
    code: 'NATIVE_READ_CANCELLED',
    message: 'The pending-interaction read was cancelled.',
  }
}

function revokedResult(): NativeInteractionRespondResult {
  return {
    kind: 'revoked',
    code: 'NATIVE_INTERACTION_REVOKED',
    message: 'The Host revoked the interaction before the response was dispatched.',
  }
}

function notObservedResult(): NativeInteractionRespondResult {
  return {
    kind: 'not-observed',
    code: 'NATIVE_INTERACTION_NOT_OBSERVED',
    message: 'The interaction is not currently observed by this Session handle.',
  }
}

function refMismatchResult(): NativeInteractionRespondResult {
  return {
    kind: 'rejected',
    code: 'NATIVE_INTERACTION_REF_MISMATCH',
    message: 'The interaction reference does not belong to this Native Client scope, instance, Session or kind.',
  }
}

function unknownAfterDispatchResult(): NativeUnknownFailure {
  return {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The interaction response was dispatched, but its outcome could not be confirmed.',
  }
}

function unknownResult(code: string, message: string): NativeUnknownFailure {
  return { kind: 'unknown', code, message }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Deterministic JSON for an observed wire request. The wire frame and the
 * callback spread carry the same JSON values; sorting object keys makes the
 * fingerprint insensitive to property order, and `agent`/`signal` are removed
 * because the official dispatcher adds them after the wire frame.
 */
export function canonicalInteractionJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map(canonicalInteractionJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalInteractionJson(record[key])}`).join(',')}}`
}

export function interactionRequestFingerprint(request: Record<string, unknown>): string {
  const projected: Record<string, unknown> = {}
  for (const key of Object.keys(request)) {
    if (key === 'agent' || key === 'signal') continue
    projected[key] = request[key]
  }
  return canonicalInteractionJson(projected)
}

function parseResultOutbound(body: RequestInit['body']): NativeLiveInteractionResultOutbound | undefined {
  if (typeof body !== 'string') return undefined
  let message: unknown
  try { message = JSON.parse(body) } catch { return undefined }
  if (!isRecord(message) || message.type !== 'client-request' || message.method !== '$events/result'
    || typeof message.rpcId !== 'string' || !isRecord(message.payload)) return undefined
  const args = message.payload.args
  if (!isRecord(args) || typeof args.clientId !== 'string' || typeof args.eventId !== 'string') return undefined
  return {
    rpcId: message.rpcId,
    clientId: args.clientId,
    eventId: args.eventId,
    outcome: args.outcome,
  }
}

/** One JSON frame that is safe to inspect; malformed bytes are ignored. */
function parseFrame(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return undefined
  try {
    const value = JSON.parse(data) as unknown
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Create the per-instance read-only wire observer.
 *
 * Every WebSocket is wrapped before it is returned to the official Gateway's
 * mux client, so this observer's message listener runs BEFORE the official
 * frame consumer. The original message event/data and every outgoing frame
 * are passed through byte-for-byte. Only the two forwarded interaction
 * waterfall event names enter the per-event FIFO.
 */
export function createNativeLiveInteractionWire(
  diag?: Diag,
  options: { readonly collectWaterfall?: boolean } = {},
): NativeLiveInteractionWire {
  let nextSocketId = 0
  let active: { readonly socketId: number; readonly streamId: string; clientId?: string } | undefined
  const fifo = new Map<NativeInteractionEvent, NativeLiveInteractionWireMeta[]>()
  let sink: NativeLiveInteractionResultSink | undefined
  let disposed = false
  let guard: NativeHandoffGuardContext | undefined
  let guardBase: URL | undefined
  let guardResultPathname: string | undefined
  const collectWaterfall = options.collectWaterfall !== false
  interface HandoffStreamSnapshot {
    readonly socketId: number
    readonly streamId: string
    readonly clientId: string
  }
  interface HandoffProof {
    readonly signal: AbortSignal
    readonly ingressRaw: unknown
    readonly ingressStream: HandoffStreamSnapshot | undefined
    admittedGeneration?: object
    finalStream?: HandoffStreamSnapshot
    eventId?: string
  }
  const proofs = new WeakMap<AbortSignal, HandoffProof>()

  const reportObserverError = (error: unknown): void => {
    diag?.error('native-client: live interaction wire observer failed', { error: errorText(error) })
  }

  const notifySafely = (callback: () => void): void => {
    try { callback() } catch (error) { reportObserverError(error) }
  }

  const clearFifo = (): void => { fifo.clear() }
  const clearActive = (): void => { active = undefined; clearFifo() }
  const activeStreamSnapshot = (): HandoffStreamSnapshot | undefined => {
    if (active === undefined || active.clientId === undefined || active.clientId === '') return undefined
    return { socketId: active.socketId, streamId: active.streamId, clientId: active.clientId }
  }
  const sameStream = (
    left: HandoffStreamSnapshot | undefined,
    right: HandoffStreamSnapshot | undefined,
  ): boolean => left !== undefined && right !== undefined
    && left.socketId === right.socketId
    && left.streamId === right.streamId
    && left.clientId === right.clientId

  const handleSend = (socketId: number, data: string): void => {
    const frame = parseFrame(data)
    if (frame === undefined || typeof frame.streamId !== 'string') return
    if (frame.type === 'open' && frame.endpoint === '$events') {
      clearFifo()
      active = { socketId, streamId: frame.streamId }
      return
    }
    if (frame.type === 'cancel' && active !== undefined
      && active.socketId === socketId && active.streamId === frame.streamId) {
      clearActive()
    }
  }

  const handleMessage = (socketId: number, data: unknown): void => {
    if (active === undefined || active.socketId !== socketId) return
    const frame = parseFrame(data)
    if (frame === undefined || frame.streamId !== active.streamId) return
    if (frame.type === 'end' || frame.type === 'error') {
      clearActive()
      return
    }
    if (frame.type !== 'item' || !isRecord(frame.value)) return
    const value = frame.value
    if (value.type === 'ready' && typeof value.clientId === 'string') {
      active.clientId = value.clientId
      return
    }
    if (value.type !== 'waterfall' || typeof value.eventId !== 'string'
      || typeof value.event !== 'string' || typeof value.agentId !== 'string'
      || !isRecord(value.request)) return
    if (value.event !== 'user-questions/request' && value.event !== 'approval/request') return
    if (!collectWaterfall) return
    const meta: NativeLiveInteractionWireMeta = {
      eventId: value.eventId,
      event: value.event,
      agentId: value.agentId,
      clientId: active.clientId ?? '',
      streamId: active.streamId,
      requestFingerprint: canonicalInteractionJson(value.request),
    }
    const queue = fifo.get(value.event) ?? []
    queue.push(meta)
    fifo.set(value.event, queue)
  }

  const observeWebSocket = (_url: string, socket: ConnectionWebSocketLike): ConnectionWebSocketLike => {
    if (disposed) return socket
    const socketId = ++nextSocketId
    interface ListenerEntry {
      readonly type: string
      readonly listener: (event: { readonly data?: unknown }) => void
      readonly once: boolean
    }
    const listeners: ListenerEntry[] = []
    let closed = false
    const dispatch = (type: string, event: { readonly data?: unknown }): void => {
      for (const entry of [...listeners]) {
        if (entry.type !== type) continue
        if (entry.once) {
          const index = listeners.indexOf(entry)
          if (index >= 0) listeners.splice(index, 1)
        }
        entry.listener(event)
      }
    }
    const onClosed = (): void => {
      if (closed) return
      closed = true
      if (active?.socketId === socketId) clearActive()
    }
    socket.addEventListener('open', event => { dispatch('open', event) }, { once: true })
    socket.addEventListener('error', event => { onClosed(); dispatch('error', event) })
    socket.addEventListener('message', event => {
      try { handleMessage(socketId, event.data) } catch (error) { reportObserverError(error) }
      dispatch('message', event)
    })
    socket.addEventListener('close', event => { onClosed(); dispatch('close', event) }, { once: true })
    return {
      get readyState(): number { return socket.readyState },
      send(data: string): void {
        if (!disposed) {
          try { handleSend(socketId, data) } catch (error) { reportObserverError(error) }
        }
        socket.send(data)
      },
      close(code?: number, reason?: string): void { socket.close(code, reason) },
      addEventListener(type, listener, options): void {
        listeners.push({ type, listener, once: options?.once === true })
      },
      removeEventListener(type, listener): void {
        for (let index = listeners.length - 1; index >= 0; index -= 1) {
          if (listeners[index]!.type === type && listeners[index]!.listener === listener) listeners.splice(index, 1)
        }
      },
    }
  }

  const observeFetch = async (
    input: string | URL,
    init: RequestInit | undefined,
    send: () => Promise<Response>,
  ): Promise<Response> => {
    const matchesGuardRoute = (): boolean => {
      if (guardBase === undefined || guardResultPathname === undefined) return false
      if ((init?.method ?? 'GET').toUpperCase() !== 'POST') return false
      let resolved: URL
      try {
        if (typeof input === 'string') {
          if (input.startsWith('//')) return false
          const relative = input.startsWith('/') ? input.slice(1) : input
          resolved = new URL(relative, guardBase)
        } else {
          resolved = new URL(input.href)
        }
      } catch {
        return false
      }
      return resolved.origin === guardBase.origin
        && resolved.pathname === guardResultPathname
        && resolved.search === ''
        && resolved.hash === ''
    }
    const observeResponse = async (
      outbound: NativeLiveInteractionResultOutbound,
      response: Response,
    ): Promise<void> => {
      if (response.status === 200) {
        let acknowledged = false
        let errorCode: string | undefined
        let errorMessage: string | undefined
        try {
          const cloned = response.clone()
          const body: unknown = await cloned.json()
          if (isRecord(body) && body.type === 'server-response' && body.rpcId === outbound.rpcId && isRecord(body.result)) {
            if (body.result.ok === true) acknowledged = true
            else if (body.result.ok === false && isRecord(body.result.error)) {
              if (typeof body.result.error.code === 'string') errorCode = body.result.error.code
              if (typeof body.result.error.message === 'string') errorMessage = body.result.error.message
            }
          }
        } catch (error) {
          errorMessage = `response.clone().json() failed: ${errorText(error)}`
        }
        notifySafely(() => {
          sink?.onSettled({
            outbound,
            httpStatus: 200,
            acknowledged,
            ...errorCode === undefined ? {} : { errorCode },
            ...errorMessage === undefined ? {} : { errorMessage },
          })
        })
      } else {
        notifySafely(() => { sink?.onSettled({ outbound, httpStatus: response.status, acknowledged: false }) })
      }
    }
    const sendObserved = async (
      outbound: NativeLiveInteractionResultOutbound,
      markDispatched: boolean,
    ): Promise<Response> => {
      if (markDispatched) notifySafely(() => { sink?.onDispatched(outbound) })
      let response: Response
      try {
        response = await send()
      } catch (error) {
        notifySafely(() => { sink?.onSettled({ outbound, acknowledged: false, failure: error }) })
        throw error
      }
      await observeResponse(outbound, response)
      return response
    }
    // Guarded Native Remote handoff proof: exact resolved POST with empty
    // search/hash, keyed by the exact official delivery signal. Unmarked
    // official next/control results pass unchanged.
    if (guard !== undefined) {
      if (!matchesGuardRoute()) return await send()
      const candidateSignal = init?.signal
      if (!(candidateSignal instanceof AbortSignal)) return await send()
      const signal = candidateSignal
      const proof = proofs.get(signal)
      if (proof === undefined) return await send()
      const outbound = parseResultOutbound(init?.body)
      if (outbound === undefined) {
        notifySafely(() => { sink?.onDenied?.({ rpcId: '', clientId: '', eventId: '', outcome: undefined }, 'malformed-result-envelope') })
        throw new Error('native-client: denied malformed application event result')
      }
      const denial = ((): string | undefined => {
        if (disposed) return 'observer-disposed'
        if (proof.admittedGeneration === undefined || proof.finalStream === undefined) return 'missing-final-proof'
        if (signal.aborted) return 'delivery-aborted'
        if (guard.isRootClosed()) return 'root-closed'
        if (guard.isRootFatal()) return 'root-fatal'
        const admitted = guard.auditedGeneration.getSnapshot()
        if (admitted === undefined || !Object.is(admitted, proof.admittedGeneration)) return 'generation-not-current'
        const raw = guard.rawGeneration.getSnapshot()
        if (raw === undefined || !Object.is(raw, proof.admittedGeneration)) return 'raw-generation-not-current'
        const activeNow = activeStreamSnapshot()
        if (!sameStream(activeNow, proof.finalStream) || !sameStream(activeNow, proof.ingressStream)) return 'stream-not-current'
        if (activeNow === undefined) return 'stream-not-current'
        if (outbound.clientId !== activeNow.clientId) return 'client-mismatch'
        if (proof.eventId !== undefined && outbound.eventId !== proof.eventId) return 'event-mismatch'
        return undefined
      })()
      if (denial !== undefined) {
        notifySafely(() => { sink?.onDenied?.(outbound, denial) })
        throw new Error(`native-client: denied non-current application event result (${denial})`)
      }
      return await sendObserved(outbound, true)
    }
    // Only the official forwarded-event result RPC is observed. Avoiding a
    // JSON parse for every other request matters for large prompt uploads.
    const route = typeof input === 'string' ? input : input.href
    if (disposed || !route.includes('$events/result')) return await send()
    const outbound = parseResultOutbound(init?.body)
    if (outbound === undefined) return await send()
    return await sendObserved(outbound, true)
  }

  return {
    observeWebSocket,
    observeFetch,
    configureHandoffGuard(context): void {
      guard = context
      guardBase = new URL(context.baseUrl)
      guardResultPathname = new URL('api/$events/result', guardBase).pathname
    },
    applicationHandoffGuarded(): boolean { return guard !== undefined },
    markApplicationDelivery(signal): void {
      if (guard === undefined || disposed || proofs.has(signal)) return
      proofs.set(signal, {
        signal,
        ingressRaw: guard.rawGeneration.getSnapshot(),
        ingressStream: activeStreamSnapshot(),
      })
    },
    finalizeApplicationDelivery(signal, details): boolean {
      if (guard === undefined) return true
      const proof = proofs.get(signal)
      if (proof === undefined) return false
      if (proof.admittedGeneration !== undefined) {
        if (details?.eventId !== undefined && proof.eventId !== details.eventId) return false
        return proof.finalStream !== undefined
      }
      if (disposed || guard.isRootClosed() || guard.isRootFatal() || signal.aborted) return false
      const admitted = guard.auditedGeneration.getSnapshot()
      if (admitted === undefined) return false
      const raw = guard.rawGeneration.getSnapshot()
      if (raw === undefined || !Object.is(raw, admitted)) return false
      if (proof.ingressRaw !== undefined && !Object.is(proof.ingressRaw, admitted)) return false
      const currentStream = activeStreamSnapshot()
      if (!sameStream(currentStream, proof.ingressStream)) return false
      if (details !== undefined) {
        if (details.clientId !== undefined && details.clientId !== currentStream!.clientId) return false
        if (details.streamId !== undefined && details.streamId !== currentStream!.streamId) return false
        if (details.eventId !== undefined) proof.eventId = details.eventId
      }
      proof.admittedGeneration = admitted
      proof.finalStream = currentStream
      return true
    },
    isActiveStream(clientId, streamId): boolean {
      const current = activeStreamSnapshot()
      return current !== undefined && current.clientId === clientId && current.streamId === streamId
    },
    setResultSink(next): void { sink = next },
    popWaterfall(event): NativeLiveInteractionWireMeta | undefined {
      const queue = fifo.get(event)
      const meta = queue?.shift()
      if (queue !== undefined && queue.length === 0) fifo.delete(event)
      return meta
    },
    dispose(): void {
      disposed = true
      sink = undefined
      clearActive()
    },
  }
}

interface LiveEntry {
  readonly eventId: string
  readonly event: NativeInteractionEvent
  readonly kind: 'question' | 'approval'
  readonly scopeId: string
  readonly instanceId: string
  readonly sessionId: string
  readonly binding: object
  readonly callId?: string
  readonly clientId: string
  readonly streamId: string
  readonly official: AbortSignal
  readonly rawGeneration: unknown
  readonly deferred: PromiseWithResolvers<unknown>
  readonly timed?: boolean
  readonly questions?: readonly unknown[]
  readonly toolName?: string
  readonly reason?: string
  readonly displayReason?: Record<string, string>
  responding: boolean
  aborted: boolean
}

interface ActiveResponder {
  dispatched: boolean
  rpcId: string | undefined
  settle(result: NativeInteractionRespondResult): void
}

interface CapturedInteractionRef {
  readonly scopeId: string
  readonly instanceId: string
  readonly sessionId: string
  readonly eventId: string
  readonly kind: 'question' | 'approval'
  readonly callId?: string
}

/**
 * The one `officialQuestionAnswers` coercion shared with the callback receiver.
 * It remains a TypeError for the callback path; `answerQuestion` converts a
 * malformed public input into its documented INVALID_INPUT throw.
 */
export function officialQuestionAnswers(answer: NativeQuestionAnswer): { id: string; selected: string[]; custom?: string }[] {
  if (!isRecord(answer) || !Array.isArray(answer.answers)) throw new TypeError('question answer: answers must be an array')
  return answer.answers.map(item => {
    if (!isRecord(item) || typeof item.id !== 'string' || !Array.isArray(item.selected)
      || !item.selected.every((selected: unknown) => typeof selected === 'string')
      || (item.custom !== undefined && typeof item.custom !== 'string')) {
      throw new TypeError('question answer: invalid answer item')
    }
    return { id: item.id, selected: [...item.selected], ...item.custom === undefined ? {} : { custom: item.custom } }
  })
}

function captureInteractionRef(ref: unknown): CapturedInteractionRef {
  if (!isPlainRecord(ref)) throw invalidInput('interaction ref must be a plain record')
  const { scopeId, instanceId, sessionId, eventId, kind, callId } = ref
  if (typeof scopeId !== 'string' || scopeId.trim() === '') throw invalidInput('interaction ref scopeId is required')
  if (typeof instanceId !== 'string' || instanceId.trim() === '') throw invalidInput('interaction ref instanceId is required')
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw invalidInput('interaction ref sessionId is required')
  if (typeof eventId !== 'string' || eventId.trim() === '') throw invalidInput('interaction ref eventId is required')
  if (kind !== 'question' && kind !== 'approval') throw invalidInput('interaction ref kind must be question or approval')
  if (callId !== undefined && typeof callId !== 'string') throw invalidInput('interaction ref callId must be a string')
  return {
    scopeId,
    instanceId,
    sessionId,
    eventId,
    kind,
    ...callId === undefined ? {} : { callId },
  }
}

function validateWaitMs(options: NativeReadPendingInteractionsOptions | undefined): number | undefined {
  const waitMs = options?.waitMs
  if (waitMs !== undefined && (typeof waitMs !== 'number' || !Number.isSafeInteger(waitMs) || waitMs < 0)) {
    throw invalidInput('readPendingInteractions waitMs must be a non-negative safe integer')
  }
  return waitMs
}

function closedFailureOf(view: NativeLiveInteractionView): NativeClosedFailure | undefined {
  if (view.isHandleClosed()) return closedSessionResult()
  if (view.isRootClosed()) return closedClientResult()
  return undefined
}

function copyDisplayReason(value: unknown): { readonly en: string; readonly [locale: string]: string } | undefined {
  if (!isRecord(value) || typeof value.en !== 'string') return undefined
  const copy: Record<string, string> = {}
  for (const [locale, text] of Object.entries(value)) {
    if (typeof text === 'string') copy[locale] = text
  }
  return copy as { readonly en: string; readonly [locale: string]: string }
}

function observedInteractionOf(entry: LiveEntry): NativeObservedInteraction {
  const ref: NativeInteractionRef = {
    scopeId: entry.scopeId,
    instanceId: entry.instanceId,
    sessionId: entry.sessionId,
    eventId: entry.eventId,
    kind: entry.kind,
    ...entry.callId === undefined ? {} : { callId: entry.callId },
  }
  if (entry.kind === 'question') {
    return {
      ref: ref as NativeInteractionRef & { readonly kind: 'question' },
      timed: entry.timed === true,
      questions: (entry.questions ?? []).map(question => questionItemOf(question)),
    }
  }
  return {
    ref: ref as NativeInteractionRef & { readonly kind: 'approval' },
    toolName: entry.toolName ?? '',
    ...entry.reason === undefined ? {} : { reason: entry.reason },
    ...entry.displayReason === undefined ? {} : { displayReason: copyDisplayReason(entry.displayReason)! },
  }
}

function questionCallIdOf(request: Record<string, unknown>): string | undefined {
  const wait = isRecord(request.wait) ? request.wait : undefined
  const waitCallId = wait?.callId
  const questions = Array.isArray(request.questions) ? request.questions : []
  const planIntent = questions.map(question => isRecord(question) && isRecord(question.intent) ? question.intent : undefined)
    .find(intent => intent?.kind === 'plan-review')
  const planCallId = planIntent?.kind === 'plan-review' && typeof planIntent.callId === 'string' ? planIntent.callId : undefined
  return typeof waitCallId === 'string' ? waitCallId : planCallId
}

function settleObservation(observation: NativeLiveInteractionResultObservation): NativeInteractionRespondResult {
  if (observation.acknowledged) return { kind: 'acknowledged-unconfirmed', eventId: observation.outbound.eventId }
  const code = observation.errorCode
  if (code !== undefined && GATEWAY_PRE_INVOCATION_CODES.has(code)) {
    return {
      kind: 'rejected',
      code,
      message: observation.errorMessage ?? 'The Host refused the interaction response.',
    }
  }
  if (observation.failure !== undefined) {
    return unknownResult('NATIVE_INTERACTION_RESULT_UNKNOWN', `The interaction response failed: ${errorText(observation.failure)}`)
  }
  if (observation.httpStatus !== undefined && observation.httpStatus !== 200) {
    return unknownResult(
      'NATIVE_INTERACTION_RESULT_UNKNOWN',
      `The interaction response returned HTTP ${String(observation.httpStatus)} and its outcome could not be determined.`,
    )
  }
  if (code !== undefined) {
    return unknownResult(code, observation.errorMessage ?? 'The interaction response outcome could not be determined.')
  }
  return unknownResult('NATIVE_INTERACTION_RESULT_UNKNOWN', 'The interaction response outcome could not be determined.')
}

export function createNativeLiveInteractions(deps: NativeLiveInteractionDeps): NativeLiveInteractions {
  const entries = new Map<string, LiveEntry>()
  const waiters = new Set<() => void>()
  const responders = new Map<string, ActiveResponder>()
  const offs: Array<() => void> = []
  let installed = false
  let disposed = false
  const admission = deps.auditedAdmission

  const entryAdmitted = (entry: LiveEntry): boolean => {
    if (admission === undefined) return true
    if (admission.isClosed() || admission.isFatal()) return false
    const current = admission.generation.getSnapshot()
    const initial = admission.initialGeneration()
    if (current === undefined || initial === undefined || !Object.is(current, initial)) return false
    if (entry.rawGeneration !== undefined) return Object.is(entry.rawGeneration, initial)
    return admission.wire.isActiveStream(entry.clientId, entry.streamId)
  }

  deps.wire.setResultSink({
    onDispatched(outbound): void {
      const responder = responders.get(`${outbound.clientId}:${outbound.eventId}`)
      if (responder === undefined) return
      responder.dispatched = true
      responder.rpcId = outbound.rpcId
    },
    onSettled(observation): void {
      const responder = responders.get(`${observation.outbound.clientId}:${observation.outbound.eventId}`)
      if (responder === undefined) return
      if (responder.rpcId !== undefined && responder.rpcId !== observation.outbound.rpcId) return
      responder.settle(settleObservation(observation))
    },
    onDenied(outbound): void {
      const responder = responders.get(`${outbound.clientId}:${outbound.eventId}`)
      if (responder === undefined || responder.dispatched) return
      responder.settle(admission?.isClosed() === true
        ? closedClientResult()
        : staleGenerationResult())
    },
  })

  const notifyWaiters = (): void => {
    for (const waiter of [...waiters]) {
      try { waiter() } catch (error) { deps.diag.error('native-client: live interaction waiter failed', { error: errorText(error) }) }
    }
  }

  const changed = (): void => {
    notifyWaiters()
    deps.notifyStatus()
  }

  const removeEntry = (entry: LiveEntry): void => {
    if (entries.get(entry.eventId) !== entry) return
    entries.delete(entry.eventId)
    entry.responding = true
    changed()
  }

  const snapshotFor = (view: NativeLiveInteractionView): NativeObservedInteractionsSnapshot => {
    const interactions: NativeObservedInteraction[] = []
    for (const entry of entries.values()) {
      if (entry.sessionId !== view.sessionId) continue
      if (!Object.is(entry.binding, view.binding)) continue
      if (entry.responding || entry.aborted || entry.official.aborted) continue
      if (!entryAdmitted(entry)) continue
      interactions.push(observedInteractionOf(entry))
    }
    return { completeness: 'observed-only', interactions }
  }

  const parkUntilAbort = (official: AbortSignal): Promise<never> => new Promise<never>((_resolve, reject) => {
    const rejectNow = (): void => { reject(official.reason ?? new Error('native-client: the official interaction delivery ended')) }
    if (official.aborted) rejectNow()
    else official.addEventListener('abort', rejectNow, { once: true })
  })

  const handleDelivery = async (
    event: NativeInteractionEvent,
    owner: unknown,
    rawRequest: unknown,
  ): Promise<unknown> => {
    const request = isRecord(rawRequest) ? rawRequest : {}
    const official = request.signal
    if (!(official instanceof AbortSignal)) {
      throw new Error('native-client: official interaction delivery signal is missing')
    }
    const wireMeta = deps.wire.popWaterfall(event)
    const sessionId = deps.sessions.scopeOf(owner)
    const fingerprint = interactionRequestFingerprint(request)
    if (wireMeta === undefined || sessionId === undefined || wireMeta.event !== event
      || wireMeta.agentId !== sessionId || wireMeta.requestFingerprint !== fingerprint
      || wireMeta.clientId === '') {
      deps.diag.error('native-client: live interaction wire correlation failed', {
        event,
        reason: wireMeta === undefined ? 'missing-wire-meta' : 'wire-meta-mismatch',
      })
      return await parkUntilAbort(official)
    }
    const session = deps.sessions.sessionOf(owner)
    const binding = deps.sessions.binding(sessionId)
    if (session === undefined || binding === undefined || binding.session !== session) {
      // A delivery outside this Client's retained generation is parked; never
      // call next() and never answer for a non-target Session.
      return await parkUntilAbort(official)
    }
    if (official.aborted) throw official.reason ?? new Error('native-client: the official interaction delivery ended')
    const rawGeneration = admission?.rawGeneration.getSnapshot()

    let entry: LiveEntry
    try {
      if (event === 'user-questions/request') {
        if (!Array.isArray(request.questions)) throw new TypeError('question request: questions must be an array')
        const questions = [...request.questions]
        // Validate the observed payload once before publishing the entry.
        questions.map(question => questionItemOf(question))
        const callId = questionCallIdOf(request)
        entry = {
          eventId: wireMeta.eventId,
          event,
          kind: 'question',
          scopeId: deps.scopeId,
          instanceId: deps.instanceId,
          sessionId,
          binding,
          ...callId === undefined ? {} : { callId },
          clientId: wireMeta.clientId,
          streamId: wireMeta.streamId,
          official,
          rawGeneration,
          deferred: Promise.withResolvers<unknown>(),
          timed: isRecord(request.wait) ? request.wait.timed === true : false,
          questions,
          responding: false,
          aborted: false,
        }
      } else {
        if (typeof request.toolName !== 'string') throw new TypeError('approval request: toolName is required')
        const callId = typeof request.callId === 'string' ? request.callId : undefined
        const reason = typeof request.reason === 'string' ? request.reason : undefined
        const displayReason = copyDisplayReason(request.displayReason)
        entry = {
          eventId: wireMeta.eventId,
          event,
          kind: 'approval',
          scopeId: deps.scopeId,
          instanceId: deps.instanceId,
          sessionId,
          binding,
          ...callId === undefined ? {} : { callId },
          clientId: wireMeta.clientId,
          streamId: wireMeta.streamId,
          official,
          rawGeneration,
          deferred: Promise.withResolvers<unknown>(),
          toolName: request.toolName,
          ...reason === undefined ? {} : { reason },
          ...displayReason === undefined ? {} : { displayReason },
          responding: false,
          aborted: false,
        }
      }
    } catch (error) {
      deps.diag.error('native-client: live interaction delivery was unusable', { event, error: errorText(error) })
      return await parkUntilAbort(official)
    }

    if (entries.has(entry.eventId)) {
      deps.diag.error('native-client: duplicate live interaction eventId', { event })
      return await parkUntilAbort(official)
    }
    deps.wire.markApplicationDelivery(official)
    entries.set(entry.eventId, entry)
    changed()

    const onOfficialAbort = (): void => {
      if (entry.aborted) return
      entry.aborted = true
      removeEntry(entry)
      entry.deferred.reject(official.reason ?? new Error('native-client: the official interaction delivery ended'))
    }
    if (official.aborted) onOfficialAbort()
    else official.addEventListener('abort', onOfficialAbort, { once: true })
    try {
      return await entry.deferred.promise
    } finally {
      official.removeEventListener('abort', onOfficialAbort)
      removeEntry(entry)
    }
  }

  const installReceivers = (): void => {
    if (installed || disposed) return
    installed = true
    offs.push(deps.on('user-questions/request', async function (this: unknown, request) {
      return await handleDelivery('user-questions/request', this, request)
    }))
    offs.push(deps.on('approval/request', async function (this: unknown, request) {
      return await handleDelivery('approval/request', this, request)
    }))
  }

  const precheck = (
    view: NativeLiveInteractionView,
    signal: AbortSignal | undefined,
  ): NativeNotDispatchedFailure | NativeUnsupportedFailure | NativeClosedFailure | NativeStaleFailure | undefined => {
    const closed = closedFailureOf(view)
    if (closed !== undefined) return closed
    const stale = view.staleFailure()
    if (stale !== undefined) return stale
    if (view.interactionMode !== 'live-query') return unsupportedModeResult()
    if (signal?.aborted === true) return notDispatchedResult()
    return undefined
  }

  const readPendingInteractions = async (
    view: NativeLiveInteractionView,
    options?: NativeReadPendingInteractionsOptions,
  ): Promise<NativeCancellableReadResult<NativeObservedInteractionsSnapshot>> => {
    const waitMs = validateWaitMs(options)
    const rejected = precheck(view, options?.signal)
    if (rejected !== undefined) return rejected
    const immediate = snapshotFor(view)
    if (immediate.interactions.length > 0 || waitMs === undefined || waitMs === 0) {
      return { kind: 'ok', value: immediate }
    }
    const signal = options?.signal
    return await new Promise<NativeCancellableReadResult<NativeObservedInteractionsSnapshot>>(resolve => {
      let settled = false
      const cleanups: Array<() => void> = []
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (result: NativeCancellableReadResult<NativeObservedInteractionsSnapshot>): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        for (const cleanup of cleanups) cleanup()
        resolve(result)
      }
      const finishIfCurrent = (): boolean => {
        const closed = closedFailureOf(view)
        if (closed !== undefined) { finish(closed); return true }
        const stale = view.staleFailure()
        if (stale !== undefined) { finish(stale); return true }
        if (signal?.aborted === true) { finish(readCancelledResult()); return true }
        return false
      }
      const evaluate = (): void => {
        if (settled) return
        if (finishIfCurrent()) return
        const snapshot = snapshotFor(view)
        if (snapshot.interactions.length > 0) finish({ kind: 'ok', value: snapshot })
      }
      const wake = (): void => { evaluate() }
      waiters.add(wake)
      cleanups.push(() => { waiters.delete(wake) })
      for (const currentSignal of [view.handleLifetime, view.rootLifetime, signal]) {
        if (currentSignal === undefined) continue
        if (currentSignal.aborted) {
          evaluate()
          break
        }
        currentSignal.addEventListener('abort', wake, { once: true })
        cleanups.push(() => { currentSignal.removeEventListener('abort', wake) })
      }
      if (!settled) {
        cleanups.push(view.generation.subscribe(wake))
      }
      if (!settled) {
        // Node clamps a timeout above 2^31-1 ms to 1 ms. Preserve the
        // caller's safe-integer wait by chaining bounded timer steps.
        let remaining = waitMs
        const armTimer = (): void => {
          const step = Math.min(remaining, 2_147_483_647)
          timer = setTimeout(() => {
            if (settled) return
            remaining -= step
            if (remaining > 0) {
              armTimer()
              return
            }
            if (finishIfCurrent()) return
            finish({ kind: 'ok', value: snapshotFor(view) })
          }, step)
        }
        armTimer()
      }
      if (!settled) evaluate()
    })
  }

  const commitResponse = async (
    view: NativeLiveInteractionView,
    entry: LiveEntry,
    payload: unknown,
    options: NativeRespondInteractionOptions | undefined,
  ): Promise<NativeInteractionRespondResult> => {
    entry.responding = true
    const key = `${entry.clientId}:${entry.eventId}`
    let resolveResult!: (result: NativeInteractionRespondResult) => void
    const result = new Promise<NativeInteractionRespondResult>(resolve => { resolveResult = resolve })
    let done = false
    let handedOff = false
    const cleanups: Array<() => void> = []
    const responder: ActiveResponder = {
      dispatched: false,
      rpcId: undefined,
      settle(value: NativeInteractionRespondResult): void { finish(value) },
    }
    const finish = (value: NativeInteractionRespondResult): void => {
      if (done) return
      done = true
      for (const cleanup of cleanups.splice(0)) cleanup()
      if (responders.get(key) === responder) responders.delete(key)
      resolveResult(value)
    }
    responders.set(key, responder)

    const onOfficialAbort = (): void => {
      finish(responder.dispatched ? unknownAfterDispatchResult() : revokedResult())
    }
    /**
     * Once the payload is handed to the official waterfall, only
     * `entry.official` can stop `ClientRemoteEvents.answer()` before its
     * `$events/result` POST. Every other interruption may still dispatch, so
     * it can never claim a pre-dispatch cancellation.
     */
    const postHandoffInterruption = (): NativeInteractionRespondResult => {
      if (!responder.dispatched && entry.official.aborted) return revokedResult()
      return unknownAfterDispatchResult()
    }
    const guardedPostHandoffInterruption = (
      deniedResult: NativeInteractionRespondResult,
    ): NativeInteractionRespondResult => {
      if (responder.dispatched) return unknownAfterDispatchResult()
      if (entry.official.aborted) return revokedResult()
      return deps.wire.applicationHandoffGuarded() ? deniedResult : unknownAfterDispatchResult()
    }
    const onCallerAbort = (): void => {
      finish(handedOff ? postHandoffInterruption() : notDispatchedResult())
    }
    const onHandleAbort = (): void => {
      if (handedOff) {
        finish(postHandoffInterruption())
        return
      }
      const failure = view.isHandleClosed()
        ? closedSessionResult()
        : view.isRootClosed()
          ? closedClientResult()
          : view.staleFailure()
      finish(failure ?? staleGenerationResult())
    }
    const onRootAbort = (): void => {
      if (!handedOff) { onHandleAbort(); return }
      finish(guardedPostHandoffInterruption(closedClientResult()))
    }
    const onGenerationChange = (): void => {
      if (!handedOff) { onHandleAbort(); return }
      finish(guardedPostHandoffInterruption(staleGenerationResult()))
    }

    const addAbortListener = (signal: AbortSignal | undefined, listener: () => void): void => {
      if (signal === undefined) return
      if (signal.aborted) { listener(); return }
      signal.addEventListener('abort', listener, { once: true })
      cleanups.push(() => { signal.removeEventListener('abort', listener) })
    }

    addAbortListener(entry.official, onOfficialAbort)
    addAbortListener(options?.signal, onCallerAbort)
    addAbortListener(view.handleLifetime, onHandleAbort)
    addAbortListener(view.rootLifetime, onRootAbort)
    if (done) return await result
    cleanups.push(view.generation.subscribe(onGenerationChange))
    if (done) return await result

    const finalized = deps.wire.finalizeApplicationDelivery(entry.official, {
      eventId: entry.eventId,
      clientId: entry.clientId,
      streamId: entry.streamId,
    })
    if (!finalized) {
      finish(view.isHandleClosed()
        ? closedSessionResult()
        : view.isRootClosed()
          ? closedClientResult()
          : view.staleFailure() ?? staleGenerationResult())
      return await result
    }
    handedOff = true
    entry.deferred.resolve(payload)
    return await result
  }

  const respond = async (
    view: NativeLiveInteractionView,
    captured: CapturedInteractionRef,
    expectedKind: 'question' | 'approval',
    payload: unknown,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult> => {
    const rejected = precheck(view, options?.signal)
    if (rejected !== undefined) return rejected
    if (captured.kind !== expectedKind || captured.scopeId !== deps.scopeId
      || captured.instanceId !== deps.instanceId || captured.sessionId !== view.sessionId) {
      return refMismatchResult()
    }
    const entry = entries.get(captured.eventId)
    if (entry === undefined || entry.kind !== expectedKind || entry.sessionId !== view.sessionId
      || !Object.is(entry.binding, view.binding) || entry.responding || entry.aborted || entry.official.aborted
      || !entryAdmitted(entry)
      || (captured.callId !== undefined && entry.callId !== captured.callId)) {
      return notObservedResult()
    }
    return await commitResponse(view, entry, payload, options)
  }

  return {
    get pendingCount(): number {
      if (admission === undefined) return entries.size
      let count = 0
      for (const entry of entries.values()) {
        if (!entry.responding && !entry.aborted && !entry.official.aborted && entryAdmitted(entry)) count += 1
      }
      return count
    },
    installReceivers,
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const off of offs.splice(0)) {
        try { off() } catch (error) { deps.diag.error('native-client: live interaction receiver disposal failed', { error: errorText(error) }) }
      }
      notifyWaiters()
      waiters.clear()
      entries.clear()
      responders.clear()
      deps.wire.dispose()
    },
    readPendingInteractions,
    async answerQuestion(view, ref, answer, options): Promise<NativeInteractionRespondResult> {
      const captured = captureInteractionRef(ref)
      let answers: { id: string; selected: string[]; custom?: string }[]
      try {
        answers = officialQuestionAnswers(answer)
      } catch {
        throw invalidInput('question answer is invalid')
      }
      return await respond(view, captured, 'question', { answers }, options)
    },
    async respondApproval(view, ref, decision, options): Promise<NativeInteractionRespondResult> {
      const captured = captureInteractionRef(ref)
      if (decision !== 'allowed-once' && decision !== 'rejected') {
        throw invalidInput("approval decision must be 'allowed-once' or 'rejected'")
      }
      return await respond(view, captured, 'approval', decision, options)
    },
  }
}
