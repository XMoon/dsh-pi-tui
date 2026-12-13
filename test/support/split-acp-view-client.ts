/**
 * Worker-side ACP v1 View client over a Supervisor-owned carrier.
 *
 * This module owns only the official SDK connection, the ordered observation of
 * standard `session/update` notifications and the deferred settlement of the
 * standard reverse requests. The real socket/public-stdio bytes, the endpoint
 * and every terminal fact stay with the Scene Supervisor; this helper never
 * opens a socket, spawns a process or chooses an endpoint on its own.
 *
 * A reverse request is retained with the exact Session/tool-call/timeout facts
 * it arrived with and answered only when the test explicitly settles it. There
 * is no automatic allow, no default answer and no retry: an unregistered or
 * unexpected request stays pending and is visible to the test.
 */

import * as acp from '@agentclientprotocol/sdk'
import type { CreateElicitationResponse, RequestPermissionResponse } from '@agentclientprotocol/sdk'

import type { AcpCarrier } from './split-process-fixture.ts'

export interface AcpViewUpdate {
  readonly sessionId: string
  readonly update: Record<string, any>
  /** Monotonic inbound ordinal shared with the reverse requests. */
  readonly ordinal: number
}

export type AcpPermissionSettlement = 'allow-once' | 'reject-once' | 'cancelled'

export interface AcpViewPermissionRequest {
  readonly sessionId: string
  readonly toolCallId: string | null
  readonly toolCall: Record<string, any>
  readonly options: ReadonlyArray<Record<string, any>>
  readonly ordinal: number
  readonly settled: boolean
  settle(settlement: AcpPermissionSettlement): void
}

export type AcpFormSettlement =
  | {
      readonly action: 'accept'
      readonly content: Record<string, string | number | boolean | string[]>
    }
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' }

export interface AcpViewFormRequest {
  readonly sessionId: string
  readonly toolCallId: string | null
  readonly message: string
  readonly requestedSchema: Record<string, any>
  readonly ordinal: number
  readonly settled: boolean
  settle(response: AcpFormSettlement): void
}

function permissionResponse(
  settlement: AcpPermissionSettlement,
  options: ReadonlyArray<Record<string, any>>,
): RequestPermissionResponse {
  if (settlement === 'cancelled') return { outcome: { outcome: 'cancelled' } }
  const kind = settlement === 'allow-once' ? 'allow_once' : 'reject_once'
  const option = options.find(candidate => candidate.kind === kind)
  if (option === undefined) {
    throw new Error(`ACP View client: the Host advertised no ${kind} permission option`)
  }
  return { outcome: { outcome: 'selected', optionId: option.optionId } }
}

class PermissionRequest implements AcpViewPermissionRequest {
  readonly sessionId: string
  readonly toolCallId: string | null
  readonly toolCall: Record<string, any>
  readonly options: ReadonlyArray<Record<string, any>>
  readonly ordinal: number
  #settled = false
  readonly #resolve: (response: RequestPermissionResponse) => void

  constructor(
    params: Record<string, any>,
    ordinal: number,
    resolve: (response: RequestPermissionResponse) => void,
  ) {
    this.sessionId = String(params.sessionId)
    this.toolCall = params.toolCall ?? {}
    this.toolCallId = typeof this.toolCall.toolCallId === 'string' ? this.toolCall.toolCallId : null
    this.options = Array.isArray(params.options) ? params.options : []
    this.ordinal = ordinal
    this.#resolve = resolve
  }

  get settled(): boolean {
    return this.#settled
  }

  settle(settlement: AcpPermissionSettlement): void {
    if (this.#settled) throw new Error('ACP View client: this permission request was already settled')
    const response = permissionResponse(settlement, this.options)
    this.#settled = true
    this.#resolve(response)
  }
}

class FormRequest implements AcpViewFormRequest {
  readonly sessionId: string
  readonly toolCallId: string | null
  readonly message: string
  readonly requestedSchema: Record<string, any>
  readonly ordinal: number
  #settled = false
  readonly #resolve: (response: CreateElicitationResponse) => void

  constructor(
    params: Record<string, any>,
    ordinal: number,
    resolve: (response: CreateElicitationResponse) => void,
  ) {
    this.sessionId = String(params.sessionId)
    this.message = typeof params.message === 'string' ? params.message : ''
    this.toolCallId = typeof params.toolCallId === 'string' ? params.toolCallId : null
    this.requestedSchema = params.requestedSchema ?? {}
    this.ordinal = ordinal
    this.#resolve = resolve
  }

  get settled(): boolean {
    return this.#settled
  }

  settle(response: AcpFormSettlement): void {
    if (this.#settled) throw new Error('ACP View client: this form request was already settled')
    this.#settled = true
    this.#resolve(response)
  }
}

async function sleep(milliseconds: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, milliseconds))
}

/** Optional narrow observations of the ONE SDK carrier; no second transport. */
export interface SplitAcpViewClientOptions {
  name?: string
  /**
   * Receive every message the official SDK decoder produced, in wire order,
   * before the typed SDK application consumes it. Used by ACP-C to prove no
   * unexpected/private method crossed the connection.
   */
  observeIncoming?: (message: Record<string, any>) => void
  /**
   * Receive the exact UTF-8 byte length (including LF) of every complete
   * inbound NDJSON line. Used by ACP-C capacity assertions; the original bytes
   * remain the only parser input.
   */
  observeFrameBytes?: (lineBytes: number) => void
  /**
   * Await this before each inbound carrier chunk is handed to the SDK parser.
   * Defaults to no gate; ACP-C pressure arms one releasable promise to stop
   * the single real reader.
   */
  beforeReadChunk?: () => Promise<void>
}

/** One real official SDK client over a Scene-owned ACP carrier. */
export class SplitAcpViewClient {
  readonly carrier: AcpCarrier
  readonly connection: acp.ClientConnection
  readonly #updates: AcpViewUpdate[] = []
  readonly #permissions: AcpViewPermissionRequest[] = []
  readonly #forms: AcpViewFormRequest[] = []
  #ordinal = 0

  constructor(carrier: AcpCarrier, options: SplitAcpViewClientOptions = {}) {
    this.carrier = carrier
    const app = acp.client({ name: options.name ?? 'dsh-pi-tui-acp-view' })
    app.onNotification(acp.methods.client.session.update, ({ params }) => {
      this.#updates.push({
        sessionId: String(params.sessionId),
        update: params.update,
        ordinal: ++this.#ordinal,
      })
    })
    app.onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      const pending = Promise.withResolvers<RequestPermissionResponse>()
      this.#permissions.push(new PermissionRequest(params, ++this.#ordinal, pending.resolve))
      return pending.promise
    })
    app.onRequest(acp.methods.client.elicitation.create, ({ params }) => {
      const pending = Promise.withResolvers<CreateElicitationResponse>()
      this.#forms.push(new FormRequest(params, ++this.#ordinal, pending.resolve))
      return pending.promise
    })
    const observedReadable = this.#observeCarrierReads(carrier.readable, options)
    let stream = acp.ndJsonStream(carrier.writable, observedReadable)
    if (options.observeIncoming !== undefined) {
      const observeIncoming = options.observeIncoming
      // The official public stream transform used by the existing SDK
      // qualification: observe the already-decoded message, then hand the
      // SAME message to the typed SDK application. No second decoder exists.
      stream = {
        ...stream,
        readable: stream.readable.pipeThrough(new TransformStream({
          transform(message, controller) {
            observeIncoming(message as Record<string, any>)
            controller.enqueue(message)
          },
        })),
      }
    }
    this.connection = app.connect(stream)
  }

  #observeCarrierReads(
    readable: ReadableStream<Uint8Array>,
    options: SplitAcpViewClientOptions,
  ): ReadableStream<Uint8Array> {
    if (options.beforeReadChunk === undefined && options.observeFrameBytes === undefined) return readable
    const gate = options.beforeReadChunk
    const observeFrameBytes = options.observeFrameBytes
    let lineBytes = 0
    return readable.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        if (gate !== undefined) await gate()
        if (observeFrameBytes !== undefined) {
          for (const byte of chunk) {
            if (byte === 0x0a) {
              observeFrameBytes(lineBytes + 1)
              lineBytes = 0
            } else {
              lineBytes += 1
            }
          }
        }
        controller.enqueue(chunk)
      },
    }))
  }

  /** Perform the ACP v1 initialize handshake with the exact declared capabilities. */
  async initialize(clientCapabilities: Record<string, unknown> = {}): Promise<Record<string, any>> {
    return await this.connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities,
    }) as Record<string, any>
  }

  async request(method: string, params?: Record<string, unknown>): Promise<Record<string, any>> {
    return await this.connection.agent.request(method, params) as Record<string, any>
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.connection.agent.notify(method, params)
  }

  updates(sessionId?: string): readonly AcpViewUpdate[] {
    return sessionId === undefined
      ? this.#updates
      : this.#updates.filter(update => update.sessionId === sessionId)
  }

  permissionRequests(sessionId?: string): readonly AcpViewPermissionRequest[] {
    return sessionId === undefined
      ? this.#permissions
      : this.#permissions.filter(request => request.sessionId === sessionId)
  }

  formRequests(sessionId?: string): readonly AcpViewFormRequest[] {
    return sessionId === undefined
      ? this.#forms
      : this.#forms.filter(request => request.sessionId === sessionId)
  }

  async waitForUpdate(
    sessionId: string | undefined,
    predicate: (update: AcpViewUpdate) => boolean,
    label: string,
    timeoutMs = 120_000,
  ): Promise<AcpViewUpdate> {
    const started = Date.now()
    for (;;) {
      const match = (sessionId === undefined ? this.#updates : this.updates(sessionId)).find(predicate)
      if (match !== undefined) return match
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`${label}: no matching ACP session/update within ${String(timeoutMs)}ms; `
          + `updates=${JSON.stringify((sessionId === undefined ? this.#updates : this.updates(sessionId))
            .map(update => update.update?.sessionUpdate ?? null))}`)
      }
      await sleep(20)
    }
  }

  async waitForPermission(
    sessionId: string,
    predicate: (request: AcpViewPermissionRequest) => boolean,
    label: string,
    timeoutMs = 120_000,
  ): Promise<AcpViewPermissionRequest> {
    const started = Date.now()
    for (;;) {
      const match = this.permissionRequests(sessionId).find(predicate)
      if (match !== undefined) return match
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`${label}: no matching session/request_permission within ${String(timeoutMs)}ms`)
      }
      await sleep(20)
    }
  }

  async waitForForm(
    sessionId: string,
    predicate: (request: AcpViewFormRequest) => boolean,
    label: string,
    timeoutMs = 120_000,
  ): Promise<AcpViewFormRequest> {
    const started = Date.now()
    for (;;) {
      const match = this.formRequests(sessionId).find(predicate)
      if (match !== undefined) return match
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`${label}: no matching elicitation/create within ${String(timeoutMs)}ms`)
      }
      await sleep(20)
    }
  }

  /**
   * Release every still-held reverse request, close the SDK connection and join
   * its terminal. The carrier itself stays Scene-owned so the caller can still
   * observe its real process/socket terminal before closing it.
   */
  async close(): Promise<void> {
    for (const permission of this.#permissions) {
      if (!permission.settled) permission.settle('cancelled')
    }
    for (const form of this.#forms) {
      if (!form.settled) form.settle({ action: 'cancel' })
    }
    this.connection.close()
    await this.connection.closed.catch(() => undefined)
  }
}
