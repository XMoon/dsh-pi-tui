/**
 * Worker-side ACP raw driver over the Supervisor-owned carrier.
 *
 * This module owns only the ACP line framing and JSON-RPC request correlation
 * for the raw listener tests. The real socket bytes, public child process and
 * terminal facts stay with the Scene Supervisor; this driver never opens a
 * socket, spawns a process or chooses an endpoint.
 */

import { Buffer } from 'node:buffer'

import type { AcpCarrier, AcpCarrierTerminal } from './split-process-fixture.ts'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

interface PendingRequest {
  resolve(message: Record<string, any>): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

/**
 * One raw ACP v1 peer over a Supervisor-owned carrier.
 *
 * A complete malformed line fails the peer; an unmatched legal notification is
 * retained for `nextMessage`; every pending request is rejected with the
 * carrier failure instead of hanging.
 */
export class AcpRawPeer {
  readonly carrier: AcpCarrier
  readonly #pending = new Map<number, PendingRequest>()
  readonly #queue: Record<string, any>[] = []
  #waiter: PendingRequest | undefined
  #buffer = ''
  #decoder = new TextDecoder('utf-8', { fatal: true })
  #sequence = 1
  #closed = false
  #failure: Error | undefined
  readonly #readerDone: Promise<void>

  constructor(carrier: AcpCarrier) {
    this.carrier = carrier
    this.#readerDone = this.#readLoop()
  }

  async #readLoop(): Promise<void> {
    const reader = this.carrier.readable.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          this.#buffer += this.#decoder.decode()
          if (this.#buffer.trim() !== '') this.#fail(new Error('ACP raw peer: the carrier ended with an incomplete frame'))
          break
        }
        this.#buffer += this.#decoder.decode(value, { stream: true })
        this.#drainLines()
      }
    } catch (error) {
      this.#fail(asError(error))
    } finally {
      try { reader.releaseLock() } catch { /* already released */ }
      this.#fail(new Error('ACP raw peer: the carrier reached EOF'))
    }
  }

  #drainLines(): void {
    for (;;) {
      const newline = this.#buffer.indexOf('\n')
      if (newline < 0) return
      const line = this.#buffer.slice(0, newline)
      this.#buffer = this.#buffer.slice(newline + 1)
      if (line === '') {
        this.#fail(new Error('ACP raw peer: the carrier emitted an empty NDJSON line'))
        return
      }
      let message: Record<string, any>
      try {
        message = JSON.parse(line) as Record<string, any>
      } catch {
        this.#fail(new Error(`ACP raw peer: malformed complete line ${JSON.stringify(line.slice(0, 200))}`))
        return
      }
      if (message === null || typeof message !== 'object' || Array.isArray(message)
        || message.jsonrpc !== '2.0'
        || (!Object.prototype.hasOwnProperty.call(message, 'id') && typeof message.method !== 'string')
        || (Object.prototype.hasOwnProperty.call(message, 'id')
          && (message.id !== null && typeof message.id !== 'number'
            || (!Object.prototype.hasOwnProperty.call(message, 'result')
              && !Object.prototype.hasOwnProperty.call(message, 'error'))))
        || (message.id === null && !Object.prototype.hasOwnProperty.call(message, 'error'))) {
        this.#fail(new Error('ACP raw peer: malformed JSON-RPC line'))
        return
      }
      this.#dispatch(message)
    }
  }

  #dispatch(message: Record<string, any>): void {
    const id = message.id
    if (typeof id === 'number' && this.#pending.has(id)) {
      const pending = this.#pending.get(id)!
      this.#pending.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(message)
      return
    }
    const waiter = this.#waiter
    if (waiter !== undefined) {
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve(message)
      return
    }
    this.#queue.push(message)
  }

  #fail(error: Error): void {
    if (this.#failure === undefined) this.#failure = error
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
    const waiter = this.#waiter
    if (waiter !== undefined) {
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  async write(text: string): Promise<void> {
    const writer = this.carrier.writable.getWriter()
    try {
      await writer.write(Buffer.from(text, 'utf8'))
    } finally {
      writer.releaseLock()
    }
  }

  async request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<Record<string, any>> {
    if (this.#failure !== undefined) throw this.#failure
    const id = this.#sequence++
    let timer: NodeJS.Timeout | undefined
    let rejectResponse: ((error: Error) => void) | undefined
    const response = new Promise<Record<string, any>>((resolve, reject) => {
      rejectResponse = reject
      timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`ACP raw peer: ${method} timed out`))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
    })
    try {
      await this.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    } catch (error) {
      this.#pending.delete(id)
      if (timer !== undefined) clearTimeout(timer)
      rejectResponse?.(error instanceof Error ? error : new Error(String(error)))
    }
    return await response
  }

  async initialize(): Promise<Record<string, any>> {
    return await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 30_000)
  }

  async nextMessage(timeoutMs = 30_000): Promise<Record<string, any>> {
    const queued = this.#queue.shift()
    if (queued !== undefined) return queued
    if (this.#failure !== undefined) throw this.#failure
    return await new Promise<Record<string, any>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiter = undefined
        reject(new Error('ACP raw peer: no message'))
      }, timeoutMs)
      this.#waiter = { resolve, reject, timer }
    })
  }

  async waitTerminal(timeoutMs = 120_000): Promise<AcpCarrierTerminal> {
    return await this.carrier.waitTerminal(timeoutMs)
  }

  async close(): Promise<void> {
    if (this.#closed) return
    await this.carrier.close()
    this.#closed = true
    await this.#readerDone.catch(() => undefined)
  }
}
