/**
 * Read-only Node inspector witness for the installed Host StateController.wait
 * cleanup. It is test-only instrumentation: no global listener retention, no
 * Host mutation, and it resumes every pause in a finally path.
 *
 * @module native-host-inspector
 */

import { setTimeout as sleep } from 'node:timers/promises'

export interface HostInspectEndpoint {
  readonly host: string
  readonly port: number
  readonly path: string
}

export interface HostWaitWitnessEvent {
  readonly at: number
  readonly functionName: string
  readonly frameUrl: string
  readonly sessionId: string | null
  readonly signalAborted: boolean
  readonly reasonName: string | null
  readonly listenerClosed: boolean
  readonly disposersLeft: number
  readonly listenerSignalAborted: boolean | null
  readonly timerSignalAborted: boolean | null
  readonly currentStateDefined: boolean
}

export interface HostWaitInspector {
  readonly events: readonly HostWaitWitnessEvent[]
  readonly diagnostics: {
    readonly scriptUrl: string
    readonly scriptUrls: readonly string[]
    readonly breakpointCount: number
    readonly waitLine: number
    readonly disposeLine: number
    readonly breakLine: number
    readonly breakLineText: string
    readonly locationCount: number
    readonly errors: readonly string[]
  }
  waitForEvent(predicate: (event: HostWaitWitnessEvent) => boolean, label: string, timeoutMs?: number): Promise<HostWaitWitnessEvent>
  close(): Promise<void>
}

interface Pending {
  readonly resolve: (value: any) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

class CdpConnection {
  readonly #socket: WebSocket
  readonly #pending = new Map<number, Pending>()
  readonly #listeners = new Map<string, Array<(params: any) => void>>()
  #nextId = 1
  #closed = false

  constructor(socket: WebSocket) {
    this.#socket = socket
    socket.addEventListener('message', event => {
      let message: any
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (typeof message.id === 'number') {
        const pending = this.#pending.get(message.id)
        if (pending === undefined) return
        this.#pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error !== undefined) pending.reject(new Error(JSON.stringify(message.error)))
        else pending.resolve(message.result)
        return
      }
      if (typeof message.method === 'string') {
        for (const listener of this.#listeners.get(message.method) ?? []) listener(message.params)
      }
    })
    socket.addEventListener('close', () => {
      this.#closed = true
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('Host inspector websocket closed'))
      }
      this.#pending.clear()
    })
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    if (this.#closed) return Promise.reject(new Error(`Host inspector ${method} called on a closed connection`))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`Host inspector ${method} timed out`))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method: string, listener: (params: any) => void): void {
    const list = this.#listeners.get(method) ?? []
    list.push(listener)
    this.#listeners.set(method, list)
  }

  close(): void {
    this.#closed = true
    try { this.#socket.close() } catch { /* already closed */ }
  }
}

async function connectInspector(endpoint: HostInspectEndpoint): Promise<CdpConnection> {
  const socket = new WebSocket(`ws://${endpoint.host}:${String(endpoint.port)}${endpoint.path}`)
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error('Host inspector websocket failed to open')), { once: true })
  })
  return new CdpConnection(socket)
}

export async function attachHostWaitInspector(
  endpoint: HostInspectEndpoint,
  options: { readonly label?: string } = {},
): Promise<HostWaitInspector> {
  const label = options.label ?? 'host'
  const cdp = await connectInspector(endpoint)
  const events: HostWaitWitnessEvent[] = []
  const diagnosticsErrors: string[] = []
  const waiters: Array<{
    predicate: (event: HostWaitWitnessEvent) => boolean
    resolve: (event: HostWaitWitnessEvent) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []
  const scripts = new Map<string, { url: string; scriptId: string }>()
  cdp.on('Debugger.scriptParsed', params => {
    if (typeof params.scriptId === 'string' && typeof params.url === 'string' && params.url !== '') {
      scripts.set(params.scriptId, { scriptId: params.scriptId, url: params.url })
    }
  })
  let pauseChain = Promise.resolve()
  cdp.on('Debugger.paused', params => {
    pauseChain = pauseChain.then(async () => {
      const frame = params.callFrames?.[0]
      if (frame === undefined) {
        await cdp.send('Debugger.resume').catch(error => diagnosticsErrors.push(`resume ${String(error)}`))
        return
      }
      try {
        const expression = `(() => {
          try {
            return {
              sessionId: request && typeof request.sessionId === 'string' ? request.sessionId : null,
              signalAborted: signal.aborted === true,
              reasonName: signal.reason && typeof signal.reason.name === 'string' ? signal.reason.name : null,
              listenerClosed: listener.closed === true,
              disposersLeft: listener.disposes ? listener.disposes.length : -1,
              listenerSignalAborted: listener.signal ? listener.signal.aborted === true : null,
              timerSignalAborted: timer && timer.signal ? timer.signal.aborted === true : null,
              currentStateDefined: currentState !== undefined,
            }
          } catch (error) {
            return { evaluationError: String(error) }
          }
        })()`
        const evaluation = await cdp.send('Debugger.evaluateOnCallFrame', {
          callFrameId: frame.callFrameId,
          expression,
          returnByValue: true,
          generatePreview: false,
          silent: true,
        })
        const value = evaluation.result?.value
        if (value !== null && typeof value === 'object' && typeof value.evaluationError !== 'string') {
          const event: HostWaitWitnessEvent = {
            at: Date.now(),
            functionName: String(frame.functionName ?? ''),
            frameUrl: String(frame.url ?? ''),
            sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
            signalAborted: value.signalAborted === true,
            reasonName: typeof value.reasonName === 'string' ? value.reasonName : null,
            listenerClosed: value.listenerClosed === true,
            disposersLeft: typeof value.disposersLeft === 'number' ? value.disposersLeft : -1,
            listenerSignalAborted: typeof value.listenerSignalAborted === 'boolean' ? value.listenerSignalAborted : null,
            timerSignalAborted: typeof value.timerSignalAborted === 'boolean' ? value.timerSignalAborted : null,
            currentStateDefined: value.currentStateDefined === true,
          }
          events.push(event)
          const index = waiters.findIndex(waiter => waiter.predicate(event))
          if (index >= 0) {
            const [waiter] = waiters.splice(index, 1)
            clearTimeout(waiter!.timer)
            waiter!.resolve(event)
          }
        } else {
          diagnosticsErrors.push(`evaluation on ${label}: ${JSON.stringify(value)} exception=${String(evaluation.exceptionDetails?.text ?? '')}`)
        }
      } catch (error) {
        diagnosticsErrors.push(`paused ${String(error)}`)
      } finally {
        await cdp.send('Debugger.resume').catch(error => diagnosticsErrors.push(`resume ${String(error)}`))
      }
    }).catch(error => {
      diagnosticsErrors.push(`pauseChain ${String(error)}`)
    })
  })

  let diagnostics: HostWaitInspector['diagnostics']
  try {
    await cdp.send('Debugger.enable')
    await cdp.send('Runtime.enable')
    let matched: Array<{ url: string; scriptId: string }> = []
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      matched = [...scripts.values()].filter(candidate =>
        candidate.url.includes('dsh-api-session-controller') && candidate.url.endsWith('/lib/index.js'))
      if (matched.length > 0) break
      await sleep(50)
    }
    if (matched.length === 0) {
      throw new Error('Host inspector could not find the installed session-controller script')
    }
    let chosen: {
      readonly scriptUrl: string
      readonly waitLine: number
      readonly disposeLine: number
      readonly breakLine: number
      readonly breakLineText: string
    } | undefined
    let breakpointCount = 0
    for (const script of matched) {
      const source = (await cdp.send('Debugger.getScriptSource', { scriptId: script.scriptId })).scriptSource as string
      const lines = source.split('\n')
      const waitLines = lines
        .map((text, index) => ({ text, index }))
        .filter(entry => entry.text.includes('async wait(request, signal) {'))
      if (waitLines.length !== 1) {
        throw new Error(`Host inspector found ${String(waitLines.length)} StateController.wait definitions in ${script.url}`)
      }
      const waitLine = waitLines[0]!.index
      const disposeLines = lines
        .map((text, index) => ({ text, index }))
        .filter(entry => entry.index > waitLine && entry.text.includes('listener[Symbol.dispose]();'))
      if (disposeLines.length !== 1) {
        throw new Error(`Host inspector found ${String(disposeLines.length)} listener disposal lines in ${script.url}`)
      }
      const disposeLine = disposeLines[0]!.index
      const breakLines = lines
        .map((text, index) => ({ text, index }))
        .filter(entry => entry.index > disposeLine && entry.text.includes('await nextStatePromise.catch'))
      if (breakLines.length !== 1) {
        throw new Error(`Host inspector found ${String(breakLines.length)} post-dispose wait cleanup lines in ${script.url}`)
      }
      const breakLine = breakLines[0]!.index
      const breakpoint = await cdp.send('Debugger.setBreakpoint', {
        location: { scriptId: script.scriptId, lineNumber: breakLine, columnNumber: 0 },
      })
      const actual = breakpoint.actualLocation
      if (actual === undefined || actual.scriptId !== script.scriptId || actual.lineNumber !== breakLine) {
        throw new Error(`Host inspector breakpoint did not resolve uniquely at ${script.url}:${String(breakLine)}`)
      }
      breakpointCount += 1
      chosen = {
        scriptUrl: script.url,
        waitLine,
        disposeLine,
        breakLine,
        breakLineText: lines[breakLine]!.trim(),
      }
    }
    if (chosen === undefined) throw new Error('Host inspector set no wait cleanup breakpoint')
    diagnostics = {
      ...chosen,
      scriptUrls: matched.map(script => script.url),
      breakpointCount,
      locationCount: 1,
      errors: diagnosticsErrors,
    }
  } catch (error) {
    cdp.close()
    throw error
  }
  return {
    events,
    diagnostics,
    async waitForEvent(predicate, label, timeoutMs = 60_000) {
      const existing = events.find(predicate)
      if (existing !== undefined) return existing
      return await new Promise<HostWaitWitnessEvent>((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            reject(new Error(`${label}: no matching Host wait witness within ${String(timeoutMs)}ms; events=${JSON.stringify(events)}; errors=${diagnosticsErrors.join('; ')}`))
          }, timeoutMs),
        }
        waiters.push(waiter)
      })
    },
    async close() {
      await pauseChain.catch(() => undefined)
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('Host inspector closed before the expected pause'))
      }
      try { await cdp.send('Debugger.disable', {}, 5_000) } catch { /* best effort */ }
      cdp.close()
    },
  }
}
