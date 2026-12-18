/**
 * Remote adapter for the official generated `terminal` namespace.
 *
 * Unary calls are fenced to the Connection generation captured before
 * dispatch and refuse to return a superseded reply. Every active `watch` /
 * `attach` stream is registered with its own abort controller, merged with the
 * caller signal through `AbortSignal.any`, and disposed immediately on a
 * generation change or port disposal so reconnects never leak Host streams.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/terminal-remote
 */

import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import type {
  TerminalCreateRequest,
  TerminalEnvironment,
  TerminalFrame,
  TerminalHandBackOutcome,
  TerminalInput,
  TerminalShell,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import { SupersededReadError } from '../read-error.ts'
import type { TerminalPort } from '../terminal-port.ts'
import type { RemoteConnectionGeneration, RemoteConnectionGenerationSource } from './session-reader-remote.ts'

type TerminalNamespace = ClientRemote['terminal']
type TerminalSessionId = Parameters<TerminalNamespace['watch']>[0]

interface ActiveStream {
  close(): void
}

export class RemoteTerminalPort implements TerminalPort {
  private readonly namespace: TerminalNamespace | undefined
  private readonly generation: RemoteConnectionGenerationSource
  private readonly active = new Set<ActiveStream>()
  private readonly unsubscribe: () => void
  private lastGeneration: RemoteConnectionGeneration | undefined
  private disposed = false

  constructor(
    namespace: TerminalNamespace | undefined,
    generation: RemoteConnectionGenerationSource,
  ) {
    this.namespace = namespace
    this.generation = generation
    this.lastGeneration = generation.getSnapshot()
    this.unsubscribe = generation.subscribe(() => {
      this.onGenerationChange()
    })
  }

  async environment(sessionId: string, signal?: AbortSignal): Promise<TerminalEnvironment> {
    return this.unary('environment', signal, namespace =>
      namespace.environment(sessionId as TerminalSessionId, signal))
  }

  async shells(sessionId: string, signal?: AbortSignal): Promise<readonly TerminalShell[]> {
    return this.unary('shells', signal, namespace =>
      namespace.shells(sessionId as TerminalSessionId, signal))
  }

  async list(sessionId: string, signal?: AbortSignal): Promise<readonly WebTerminalInfo[]> {
    return this.unary('list', signal, namespace =>
      namespace.list(sessionId as TerminalSessionId))
  }

  async create(
    sessionId: string,
    request: TerminalCreateRequest,
    signal?: AbortSignal,
  ): Promise<WebTerminalInfo> {
    return this.unary('create', signal, namespace =>
      namespace.create(sessionId as TerminalSessionId, request, signal))
  }

  watch(sessionId: string, signal: AbortSignal): AsyncIterable<readonly WebTerminalInfo[]> {
    const { handle, close } = this.openStream('watch', signal, (namespace, streamSignal) =>
      namespace.watch(sessionId as TerminalSessionId, streamSignal))
    return {
      [Symbol.asyncIterator]: async function* () {
        try {
          for await (const terminals of handle) yield terminals
        } finally {
          close()
        }
      },
    }
  }

  attach(
    sessionId: string,
    id: WebTerminalId,
    signal: AbortSignal,
  ): RemoteStreamHandle<TerminalFrame, TerminalInput> {
    const { handle, close } = this.openStream('attach', signal, (namespace, streamSignal) =>
      namespace.attach(sessionId as TerminalSessionId, id, streamSignal))
    const iterate = async function* (): AsyncGenerator<TerminalFrame> {
      try {
        for await (const frame of handle) yield frame
      } finally {
        close()
      }
    }
    return {
      send(item) {
        handle.send(item)
      },
      end() {
        handle.end()
      },
      dispose() {
        close()
      },
      [Symbol.asyncIterator]: () => iterate(),
    }
  }

  async handBack(
    sessionId: string,
    id: WebTerminalId,
    confirmed: boolean,
    signal?: AbortSignal,
  ): Promise<TerminalHandBackOutcome> {
    return this.unary('handBack', signal, namespace =>
      namespace.handBack(sessionId as TerminalSessionId, id, confirmed))
  }

  async close(sessionId: string, id: WebTerminalId, signal?: AbortSignal): Promise<void> {
    return this.unary('close', signal, namespace =>
      namespace.close(sessionId as TerminalSessionId, id))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortActive()
    this.unsubscribe()
  }

  private context(operation: string): { namespace: TerminalNamespace; captured: RemoteConnectionGeneration } {
    if (this.disposed) throw new Error(`terminal ${operation}: the adapter is disposed`)
    if (this.namespace === undefined) {
      throw new Error('terminal: the official terminal Remote namespace is not mounted')
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      throw new Error('terminal: the Client is not connected to a Host')
    }
    return { namespace: this.namespace, captured }
  }

  private isCurrent(captured: RemoteConnectionGeneration): boolean {
    return !this.disposed && Object.is(captured, this.generation.getSnapshot())
  }

  private async unary<T>(
    operation: string,
    signal: AbortSignal | undefined,
    call: (namespace: TerminalNamespace) => Promise<RemoteResult<T>>,
  ): Promise<T> {
    signal?.throwIfAborted()
    const { namespace, captured } = this.context(operation)
    let result: RemoteResult<T>
    try {
      result = await call(namespace)
    } catch (error) {
      if (!this.isCurrent(captured)) {
        throw new SupersededReadError(`terminal ${operation} superseded by a new Connection generation`)
      }
      throw error
    }
    if (!this.isCurrent(captured)) {
      throw new SupersededReadError(`terminal ${operation} superseded by a new Connection generation`)
    }
    signal?.throwIfAborted()
    if (!result.ok) throw result.error
    return result.value
  }

  private openStream<Out, In>(
    operation: string,
    signal: AbortSignal,
    open: (namespace: TerminalNamespace, streamSignal: AbortSignal) => RemoteStreamHandle<Out, In>,
  ): { handle: RemoteStreamHandle<Out, In>; close: () => void } {
    signal.throwIfAborted()
    const { namespace, captured } = this.context(operation)
    const abort = new AbortController()
    const streamSignal = AbortSignal.any([signal, abort.signal])
    let closed = false
    let handle: RemoteStreamHandle<Out, In> | undefined
    let onAbort: (() => void) | undefined
    const close = (): void => {
      if (closed) return
      closed = true
      this.active.delete(lease)
      if (onAbort !== undefined) streamSignal.removeEventListener('abort', onAbort)
      abort.abort()
      handle?.dispose()
    }
    const lease: ActiveStream = { close }
    this.active.add(lease)
    onAbort = (): void => { close() }
    streamSignal.addEventListener('abort', onAbort, { once: true })
    try {
      handle = open(namespace, streamSignal)
    } catch (error) {
      closed = true
      this.active.delete(lease)
      streamSignal.removeEventListener('abort', onAbort)
      abort.abort()
      throw error
    }
    if (!this.isCurrent(captured)) {
      lease.close()
      throw new SupersededReadError(`terminal ${operation} superseded by a new Connection generation`)
    }
    return { handle, close }
  }

  private onGenerationChange(): void {
    if (this.disposed) return
    const current = this.generation.getSnapshot()
    if (Object.is(current, this.lastGeneration)) return
    this.lastGeneration = current
    this.abortActive()
  }

  private abortActive(): void {
    for (const stream of [...this.active]) stream.close()
  }
}
