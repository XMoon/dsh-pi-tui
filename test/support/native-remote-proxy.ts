/**
 * One tracked loopback reverse proxy for installed Remote qualification.
 *
 * It forwards real HTTP and WebSocket traffic unchanged to one live Host
 * origin, optionally under a canonical reverse-proxy prefix, and observes only
 * non-secret routing and correlation facts. It never invents an identity or a
 * business response: every held request/response is the real upstream one.
 *
 * @module native-remote-proxy
 */

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { readFileSync } from 'node:fs'
import { constants as zlibConstants, createInflateRaw, type InflateRaw } from 'node:zlib'

export interface NativeRemoteRequestFacts {
  readonly seq: number
  readonly method: string
  readonly path: string
  readonly upstreamPath: string
  readonly queryKeys: readonly string[]
  readonly upstream: string
  readonly cookiePresent: boolean
  readonly result?: {
    readonly rpcId?: string
    readonly clientId?: string
    readonly eventId?: string
    readonly outcomeKind?: string
  }
}

export interface NativeRemoteObservation {
  readonly type: 'http_request' | 'http_response' | 'http_aborted' | 'ws_upgrade' | 'ws_closed' | 'ws_frame'
  readonly seq?: number
  readonly method?: string
  readonly path?: string
  readonly upstreamPath?: string
  readonly queryKeys?: readonly string[]
  readonly upstream?: string
  readonly cookiePresent?: boolean
  readonly status?: number
  readonly result?: NativeRemoteRequestFacts['result']
  readonly responseOk?: boolean
  readonly responseErrorCode?: string
  readonly responseErrorMessage?: string
  readonly elapsedMs?: number
  /** Client-to-server logical stream frame facts; payload bytes stay unlogged. */
  readonly endpoint?: string
  readonly streamId?: string
  readonly activate?: boolean
  readonly sessionId?: string
}

export interface NativeRemoteProxyHold {
  readonly whenHeld: Promise<void>
  release(): void
  /** Drop the held real upstream response before it reaches the client. */
  drop(): void
}

export interface NativeRemoteProxyOptions {
  readonly origin: string
  readonly prefix?: string
  readonly label?: string
  /** Preserve the Client-facing Host authority so BrowserAuth cookies stay valid across Host ports. */
  readonly preserveHost?: boolean
  readonly tls?: {
    readonly keyPath: string
    readonly certPath: string
  }
}

export interface NativeRemoteProxy {
  readonly port: number
  readonly prefix: string
  readonly baseUrl: string
  readonly observations: readonly NativeRemoteObservation[]
  setUpstream(origin: string, label?: string): void
  holdNext(
    predicate: (facts: Readonly<NativeRemoteRequestFacts>) => boolean,
    options?: { readonly phase?: 'request' | 'response' },
  ): NativeRemoteProxyHold
  holdNextIdentityResponse(): NativeRemoteProxyHold
  holdNextResultBeforeForward(eventId: string): NativeRemoteProxyHold
  holdNextMethod(method: string, upstreamPathSuffix: string, options?: { readonly phase?: 'request' | 'response' }): NativeRemoteProxyHold
  rewriteNextResponseHeader(
    predicate: (facts: Readonly<NativeRemoteRequestFacts>) => boolean,
    transform: (headers: Record<string, string | string[] | undefined>) => void,
  ): void
  suppressMuxDownlink(upgradeSeq?: number): number
  terminateMuxSockets(): number
  terminateMuxSocket(upgradeSeq: number): boolean
  close(): Promise<void>
}

function summarizeClientWsFrame(text: string): {
  readonly endpoint?: string
  readonly streamId?: string
  readonly activate?: boolean
  readonly sessionId?: string
} | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const frame = parsed as Record<string, unknown>
  if (frame.type === 'cancel') return { streamId: typeof frame.streamId === 'string' ? frame.streamId : undefined }
  if (frame.type !== 'open' || typeof frame.endpoint !== 'string' || typeof frame.streamId !== 'string') return undefined
  let activate: boolean | undefined
  let sessionId: string | undefined
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || typeof value !== 'object' || value === null) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const record = value as Record<string, unknown>
    if (typeof record.activate === 'boolean' && activate === undefined) activate = record.activate
    if (sessionId === undefined && typeof record.sessionId === 'string') sessionId = record.sessionId
    const address = record.address
    if (sessionId === undefined && typeof address === 'object' && address !== null) {
      const addressRecord = address as Record<string, unknown>
      if (typeof addressRecord.sessionId === 'string') sessionId = addressRecord.sessionId
      if (typeof addressRecord.childSessionId === 'string') sessionId = addressRecord.childSessionId
    }
    for (const child of Object.values(record)) visit(child, depth + 1)
  }
  visit(frame.payload, 0)
  return {
    endpoint: frame.endpoint,
    streamId: frame.streamId,
    ...(activate === undefined ? {} : { activate }),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

function parseClientWsFrames(
  state: {
    buffer: Buffer
    onText: (text: string) => void
    inflate?: InflateRaw
    chain: Promise<void>
    closed: boolean
  },
  chunk: Buffer,
): void {
  state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk])
  for (;;) {
    if (state.buffer.length < 2) return
    const first = state.buffer[0]!
    const second = state.buffer[1]!
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let offset = 2
    if (length === 126) {
      if (state.buffer.length < offset + 2) return
      length = state.buffer.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (state.buffer.length < offset + 8) return
      const big = state.buffer.readBigUInt64BE(offset)
      if (big > BigInt(16 * 1024 * 1024)) {
        state.buffer = Buffer.alloc(0)
        return
      }
      length = Number(big)
      offset += 8
    }
    const maskOffset = offset
    if (masked) offset += 4
    if (state.buffer.length < offset + length) return
    const payload = Buffer.from(state.buffer.subarray(offset, offset + length))
    if (masked) {
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] = payload[index]! ^ state.buffer[maskOffset + (index % 4)]!
      }
    }
    state.buffer = state.buffer.subarray(offset + length)
    if (opcode === 1) {
      const compressed = (first & 0x40) !== 0
      if (!compressed) {
        state.onText(payload.toString('utf8'))
        continue
      }
      const inflate = state.inflate ??= createInflateRaw()
      const body = Buffer.concat([payload, Buffer.from([0x00, 0x00, 0xff, 0xff])])
      state.chain = state.chain.then(() => new Promise<void>((resolve) => {
        if (state.closed) { resolve(); return }
        const chunks: Buffer[] = []
        let finished = false
        const finish = (): void => {
          if (finished) return
          finished = true
          inflate.off('data', onData)
          inflate.off('error', onError)
          if (!state.closed) state.onText(Buffer.concat(chunks).toString('utf8'))
          resolve()
        }
        const onData = (data: Buffer): void => { chunks.push(data) }
        const onError = (): void => { finish() }
        inflate.on('data', onData)
        inflate.on('error', onError)
        inflate.write(body, () => {
          if (finished) return
          inflate.flush(zlibConstants.Z_SYNC_FLUSH, finish)
        })
      })).catch(() => undefined)
    }
  }
}

function parseResultFacts(body: Buffer): NativeRemoteRequestFacts['result'] | undefined {
  try {
    const message = JSON.parse(body.toString('utf8')) as {
      rpcId?: unknown
      method?: unknown
      payload?: { args?: { clientId?: unknown; eventId?: unknown; outcome?: unknown } }
    }
    if (message.method !== '$events/result') return undefined
    const args = message.payload?.args
    if (args === undefined || typeof args !== 'object' || args === null) return undefined
    const outcome = args.outcome as { readonly kind?: unknown } | undefined
    return {
      ...(typeof message.rpcId === 'string' ? { rpcId: message.rpcId } : {}),
      ...(typeof args.clientId === 'string' ? { clientId: args.clientId } : {}),
      ...(typeof args.eventId === 'string' ? { eventId: args.eventId } : {}),
      ...(outcome !== undefined && typeof outcome === 'object' && outcome !== null && typeof outcome.kind === 'string'
        ? { outcomeKind: outcome.kind }
        : {}),
    }
  } catch {
    return undefined
  }
}

function parseResultResponse(body: Buffer): { ok?: boolean; code?: string; message?: string } {
  try {
    const message = JSON.parse(body.toString('utf8')) as {
      type?: unknown
      result?: { ok?: unknown; error?: { code?: unknown; message?: unknown } }
    }
    if (message.type !== 'server-response' || typeof message.result !== 'object' || message.result === null) return {}
    return {
      ...(typeof message.result.ok === 'boolean' ? { ok: message.result.ok } : {}),
      ...(typeof message.result.error?.code === 'string' ? { code: message.result.error.code } : {}),
      ...(typeof message.result.error?.message === 'string' ? { message: message.result.error.message } : {}),
    }
  } catch {
    return {}
  }
}

function normalizedPrefix(value: string | undefined): string {
  const prefix = value ?? '/'
  if (!prefix.startsWith('/') || !prefix.endsWith('/')) {
    throw new Error('native remote proxy: prefix must be a canonical pathname ending in /')
  }
  return prefix
}

export async function startNativeRemoteProxy(options: NativeRemoteProxyOptions): Promise<NativeRemoteProxy> {
  let currentOrigin = new URL(options.origin)
  let currentLabel = options.label ?? 'H1'
  const prefix = normalizedPrefix(options.prefix)
  const observations: NativeRemoteObservation[] = []
  const record = (observation: NativeRemoteObservation): void => { observations.push(observation) }
  const upstreamPathOf = (incomingPath: string): string | undefined => {
    if (prefix === '/') return incomingPath
    const base = prefix.slice(0, -1)
    if (!incomingPath.startsWith(base)) return undefined
    const rest = incomingPath.slice(base.length)
    if (rest === '') return '/'
    if (!rest.startsWith('/')) return undefined
    return rest
  }
  let seq = 0
  interface PendingHold {
    readonly predicate: (facts: Readonly<NativeRemoteRequestFacts>) => boolean
    readonly phase: 'request' | 'response'
    readonly id: number
    readonly whenHeld: PromiseWithResolvers<void>
    readonly release: PromiseWithResolvers<void>
    released: boolean
    dropped: boolean
  }
  const pendingHolds: PendingHold[] = []
  const pendingResponseRewrites: Array<{
    readonly predicate: (facts: Readonly<NativeRemoteRequestFacts>) => boolean
    readonly transform: (headers: Record<string, string | string[] | undefined>) => void
  }> = []
  let holdSequence = 0
  interface HeldResponse {
    readonly hold: PendingHold
    readonly res: ServerResponse
    readonly status: number
    readonly headers: IncomingMessage['headers']
    readonly headersRaw?: string[]
    readonly body: Buffer
    readonly facts: NativeRemoteRequestFacts
    readonly upstreamLabel: string
    readonly receivedAt: number
    readonly result: NativeRemoteRequestFacts['result']
  }
  const heldResponses = new Map<number, HeldResponse>()
  const muxSockets = new Map<Duplex, { readonly seq: number; suppressed: boolean }>()
  const allSockets = new Set<Duplex>()

  const findHold = (facts: NativeRemoteRequestFacts, phase: 'request' | 'response'): PendingHold | undefined => {
    const index = pendingHolds.findIndex(hold => hold.phase === phase && hold.predicate(facts))
    if (index < 0) return undefined
    return pendingHolds.splice(index, 1)[0]
  }
  const forwardHeldResponse = (held: HeldResponse): void => {
    try {
      held.res.writeHead(held.status, held.headers)
      held.res.end(held.body)
    } catch { /* client may be gone */ }
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const parsed = new URL(req.url ?? '/', 'http://proxy.invalid')
      const upstreamPath = upstreamPathOf(parsed.pathname)
      const method = req.method ?? 'GET'
      const requestSeq = ++seq
      const upstreamSnapshot = currentOrigin
      const labelSnapshot = currentLabel
      const cookiePresent = typeof req.headers.cookie === 'string' && req.headers.cookie.length > 0
      if (upstreamPath === undefined) {
        record({
          type: 'http_request', seq: requestSeq, method, path: parsed.pathname,
          queryKeys: [...parsed.searchParams.keys()], upstream: labelSnapshot, cookiePresent,
        })
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('outside proxy prefix')
        record({ type: 'http_response', seq: requestSeq, method, path: parsed.pathname, status: 404, upstream: labelSnapshot })
        return
      }
      const isResult = upstreamPath.endsWith('/api/$events/result') || upstreamPath === '/api/$events/result'
      let body: Buffer | undefined
      if (isResult) {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        body = Buffer.concat(chunks)
      }
      const result = body === undefined ? undefined : parseResultFacts(body)
      const facts: NativeRemoteRequestFacts = {
        seq: requestSeq,
        method,
        path: parsed.pathname,
        upstreamPath,
        queryKeys: [...parsed.searchParams.keys()],
        upstream: labelSnapshot,
        cookiePresent,
        ...(result === undefined ? {} : { result }),
      }
      record({ type: 'http_request', seq: requestSeq, method, path: parsed.pathname, upstreamPath, queryKeys: facts.queryKeys, upstream: labelSnapshot, cookiePresent, ...(result === undefined ? {} : { result }) })
      const requestHold = findHold(facts, 'request')
      if (requestHold !== undefined) {
        requestHold.whenHeld.resolve()
        await requestHold.release.promise
      }
      const responseHold = findHold(facts, 'response')
      const receivedAt = Date.now()
      const headers: Record<string, string | string[] | undefined> = { ...req.headers }
      if (options.preserveHost !== true) headers.host = upstreamSnapshot.host
      if (body !== undefined) headers['content-length'] = String(body.byteLength)
      const upstreamRequest = httpRequest({
        protocol: upstreamSnapshot.protocol,
        hostname: upstreamSnapshot.hostname,
        port: upstreamSnapshot.port === '' ? undefined : Number(upstreamSnapshot.port),
        method,
        path: `${upstreamPath}${parsed.search}`,
        headers,
      }, (upstreamResponse) => {
        const status = upstreamResponse.statusCode ?? 0
        if (responseHold !== undefined) {
          responseHold.whenHeld.resolve()
        }
        let responseHeaders: IncomingMessage['headers'] = upstreamResponse.headers
        const rewriteIndex = pendingResponseRewrites.findIndex(rewrite => rewrite.predicate(facts))
        if (rewriteIndex >= 0) {
          const [rewrite] = pendingResponseRewrites.splice(rewriteIndex, 1)
          const clone: Record<string, string | string[] | undefined> = { ...upstreamResponse.headers }
          rewrite!.transform(clone)
          responseHeaders = clone
        }
        const finishResponse = (responseBody: Buffer): void => {
          if (responseHold?.dropped === true) {
            record({ type: 'http_aborted', seq: requestSeq, method, path: parsed.pathname, upstream: labelSnapshot, ...(result === undefined ? {} : { result }) })
            try { res.destroy() } catch { /* client may be gone */ }
            return
          }
          if (responseHold !== undefined && !responseHold.released) {
            heldResponses.set(requestSeq, {
              hold: responseHold, res, status, headers: responseHeaders,
              body: responseBody, facts, upstreamLabel: labelSnapshot, receivedAt, result,
            })
            record({ type: 'http_response', seq: requestSeq, method, path: parsed.pathname, status, upstream: labelSnapshot, elapsedMs: Date.now() - receivedAt, ...(result === undefined ? {} : { result }) })
            return
          }
          if (isResult) {
            const response = parseResultResponse(responseBody)
            record({
              type: 'http_response', seq: requestSeq, method, path: parsed.pathname, status,
              upstream: labelSnapshot, elapsedMs: Date.now() - receivedAt,
              ...(result === undefined ? {} : { result }),
              ...(response.ok === undefined ? {} : { responseOk: response.ok }),
              ...(response.code === undefined ? {} : { responseErrorCode: response.code }),
              ...(response.message === undefined ? {} : { responseErrorMessage: response.message }),
            })
          } else {
            record({ type: 'http_response', seq: requestSeq, method, path: parsed.pathname, status, upstream: labelSnapshot, elapsedMs: Date.now() - receivedAt })
          }
          try {
            res.writeHead(status, responseHeaders)
            res.end(responseBody)
          } catch { /* client may be gone */ }
        }
        if ((responseHold !== undefined && !responseHold.released) || isResult) {
          const chunks: Buffer[] = []
          upstreamResponse.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          upstreamResponse.on('end', () => { finishResponse(Buffer.concat(chunks)) })
          upstreamResponse.on('error', () => { try { res.destroy() } catch { /* closed */ } })
          return
        }
        // Streaming path: headers/body stay byte-for-byte upstream, including long waits.
        record({ type: 'http_response', seq: requestSeq, method, path: parsed.pathname, status, upstream: labelSnapshot, elapsedMs: Date.now() - receivedAt })
        try {
          res.writeHead(status, responseHeaders)
          upstreamResponse.pipe(res)
        } catch { upstreamResponse.destroy() }
      })
      upstreamRequest.on('error', () => {
        record({ type: 'http_aborted', seq: requestSeq, method, path: parsed.pathname, upstream: labelSnapshot })
        try {
          if (!res.headersSent) res.writeHead(502)
          res.end()
        } catch { /* client may be gone */ }
      })
      res.on('close', () => {
        if (!res.writableEnded) {
          record({ type: 'http_aborted', seq: requestSeq, method, path: parsed.pathname, upstream: labelSnapshot })
          upstreamRequest.destroy()
        }
      })
      if (body !== undefined) upstreamRequest.end(body)
      else req.pipe(upstreamRequest)
    })().catch(() => {
      try { res.destroy() } catch { /* closed */ }
    })
  }

  const server = options.tls === undefined
    ? createServer(handler)
    : createHttpsServer({
        key: readFileSync(options.tls.keyPath),
        cert: readFileSync(options.tls.certPath),
      }, handler)
  server.on('connection', (socket: Duplex) => {
    allSockets.add(socket)
    socket.on('close', () => { allSockets.delete(socket) })
  })
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const parsed = new URL(req.url ?? '/', 'http://proxy.invalid')
    const upstreamPath = upstreamPathOf(parsed.pathname)
    const upgradeSeq = ++seq
    const labelSnapshot = currentLabel
    const upstreamSnapshot = currentOrigin
    if (upstreamPath === undefined) {
      socket.destroy()
      return
    }
    allSockets.add(socket)
    const muxState = { seq: upgradeSeq, suppressed: false }
    muxSockets.set(socket, muxState)
    socket.on('close', () => {
      clientFrames.closed = true
      clientFrames.inflate?.destroy()
      allSockets.delete(socket)
      muxSockets.delete(socket)
      record({ type: 'ws_closed', seq: upgradeSeq, path: parsed.pathname, upstream: labelSnapshot })
    })
    record({
      type: 'ws_upgrade', seq: upgradeSeq, path: parsed.pathname, upstreamPath,
      queryKeys: [...parsed.searchParams.keys()], upstream: labelSnapshot,
      cookiePresent: typeof req.headers.cookie === 'string' && req.headers.cookie.length > 0,
    })
    const clientFrames: {
      buffer: Buffer
      onText: (text: string) => void
      inflate?: InflateRaw
      chain: Promise<void>
      closed: boolean
    } = {
      buffer: Buffer.alloc(0),
      chain: Promise.resolve(),
      closed: false,
      onText: (text: string): void => {
        const summary = summarizeClientWsFrame(text)
        if (summary === undefined) return
        record({
          type: 'ws_frame',
          seq: upgradeSeq,
          path: parsed.pathname,
          upstream: labelSnapshot,
          ...summary,
        })
      },
    }
    if (head.length > 0) parseClientWsFrames(clientFrames, head)
    const upstream = connect(upstreamSnapshot.port === '' ? 80 : Number(upstreamSnapshot.port), upstreamSnapshot.hostname, () => {
      const lines = [`${req.method ?? 'GET'} ${upstreamPath}${parsed.search} HTTP/${req.httpVersion}`]
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index]!
        const value = req.rawHeaders[index + 1]!
        lines.push(`${name}: ${name.toLowerCase() === 'host' && options.preserveHost !== true ? upstreamSnapshot.host : value}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      socket.on('data', (chunk: Buffer) => {
        parseClientWsFrames(clientFrames, chunk)
        if (!upstream.destroyed) upstream.write(chunk)
      })
      socket.on('end', () => { upstream.end() })
      upstream.on('data', (chunk: Buffer) => {
        if (muxState.suppressed || socket.destroyed) return
        socket.write(chunk)
      })
      upstream.on('end', () => { socket.end() })
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
    socket.on('close', () => { upstream.destroy() })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    if (options.tls !== undefined) {
      server.listen(0, '127.0.0.1', () => resolve())
    } else {
      server.listen(0, '127.0.0.1', () => resolve())
    }
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('native remote proxy: did not bind')
  const port = address.port
  const scheme = options.tls === undefined ? 'http' : 'https'
  const baseUrl = `${scheme}://127.0.0.1:${String(port)}${prefix}`

  const holdNext = (
    predicate: (facts: Readonly<NativeRemoteRequestFacts>) => boolean,
    holdOptions: { readonly phase?: 'request' | 'response' } = {},
  ): NativeRemoteProxyHold => {
    const hold: PendingHold = {
      predicate,
      phase: holdOptions.phase ?? 'request',
      id: ++holdSequence,
      whenHeld: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
      released: false,
      dropped: false,
    }
    pendingHolds.push(hold)
    return {
      whenHeld: hold.whenHeld.promise,
      release: () => {
        if (hold.released) return
        hold.released = true
        hold.release.resolve()
        for (const [requestSeq, held] of [...heldResponses]) {
          if (held.hold.id !== hold.id) continue
          heldResponses.delete(requestSeq)
          forwardHeldResponse(held)
        }
      },
      drop: () => {
        if (hold.dropped) return
        hold.dropped = true
        hold.release.resolve()
        for (const [requestSeq, held] of [...heldResponses]) {
          if (held.hold.id !== hold.id) continue
          heldResponses.delete(requestSeq)
          record({ type: 'http_aborted', seq: requestSeq, method: held.facts.method, path: held.facts.path, upstream: held.upstreamLabel, ...(held.result === undefined ? {} : { result: held.result }) })
          try { held.res.destroy() } catch { /* client may be gone */ }
        }
      },
    }
  }

  return {
    port,
    prefix,
    baseUrl,
    observations,
    setUpstream(origin, label = 'H2') {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('native remote proxy: upstream must be http(s)')
      }
      currentOrigin = parsed
      currentLabel = label
    },
    holdNext,
    holdNextIdentityResponse() {
      return holdNext(facts => facts.method === 'GET' && facts.upstreamPath === '/api/pi-tui.remote-host', { phase: 'response' })
    },
    holdNextResultBeforeForward(eventId) {
      return holdNext(facts => facts.result?.eventId === eventId, { phase: 'request' })
    },
    holdNextMethod(method, upstreamPathSuffix, holdOptions = {}) {
      return holdNext(facts => facts.method === method && facts.upstreamPath.endsWith(upstreamPathSuffix), holdOptions)
    },
    rewriteNextResponseHeader(predicate, transform) {
      pendingResponseRewrites.push({ predicate, transform })
    },
    suppressMuxDownlink(upgradeSeq) {
      let count = 0
      for (const [, state] of muxSockets) {
        if (upgradeSeq !== undefined && state.seq !== upgradeSeq) continue
        if (state.suppressed) continue
        state.suppressed = true
        count += 1
      }
      return count
    },
    terminateMuxSockets() {
      let count = 0
      for (const socket of [...muxSockets.keys()]) {
        count += 1
        socket.destroy()
      }
      return count
    },
    terminateMuxSocket(upgradeSeq) {
      for (const [socket, state] of muxSockets) {
        if (state.seq !== upgradeSeq) continue
        socket.destroy()
        return true
      }
      return false
    },
    async close() {
      for (const hold of pendingHolds.splice(0)) {
        hold.released = true
        hold.release.resolve()
      }
      for (const held of heldResponses.values()) {
        forwardHeldResponse(held)
      }
      heldResponses.clear()
      for (const socket of allSockets) socket.destroy()
      allSockets.clear()
      muxSockets.clear()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

export async function generateNativeRemoteTls(directory: string): Promise<{
  readonly caPath: string
  readonly certPath: string
  readonly keyPath: string
}> {
  const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const config = join(directory, 'server.cnf')
  writeFileSync(config, [
    '[req]',
    'distinguished_name=dn',
    'req_extensions=req_ext',
    'prompt=no',
    '[dn]',
    'CN=127.0.0.1',
    'O=Native Remote isolated loopback test',
    '[req_ext]',
    'subjectAltName=@alt',
    'extendedKeyUsage=serverAuth',
    '[alt]',
    'IP.1=127.0.0.1',
    'DNS.1=localhost',
    '',
  ].join('\n'), { mode: 0o600 })
  const caKey = join(directory, 'ca.key')
  const caPath = join(directory, 'ca.crt')
  const keyPath = join(directory, 'server.key')
  const certPath = join(directory, 'server.crt')
  const csr = join(directory, 'server.csr')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', '/CN=Native Remote isolated test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout', caKey, '-out', caPath], { stdio: 'pipe' })
  execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-config', config, '-keyout', keyPath, '-out', csr], { stdio: 'pipe' })
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', caPath, '-CAkey', caKey, '-CAcreateserial',
    '-out', certPath, '-days', '2', '-sha256', '-extfile', config, '-extensions', 'req_ext'], { stdio: 'pipe' })
  chmodSync(caKey, 0o600)
  chmodSync(keyPath, 0o600)
  chmodSync(caPath, 0o644)
  chmodSync(certPath, 0o644)
  return { caPath, certPath, keyPath }
}
