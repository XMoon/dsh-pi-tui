/**
 * M4-B1 official Client transport over the authenticated local Host.
 *
 * This module installs exactly the three DSH rc.4 Node Client halves on the
 * caller-owned A0 Client Context: the Typert registry, the official Connection
 * (explicit Cookie-bearing fetch/WebSocket carrier), and the API Gateway
 * Client. It never creates a second Context, never sets `ownsHost`, never uses
 * an in-process RPC bridge, and never owns a Host shutdown.
 *
 * @module app/remote-process/local-transport
 */

import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { mergeCause } from '../remote/dispose-cause.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { observeSettled, runDetached } from '../../runtime/process/tasks.ts'
import { readKernelProcess } from '../../runtime/native-process/identity.ts'
import { LocalScopeError } from './local-scope.ts'
import {
  assertRecordedHostKernelIdentityCurrent,
  connectForCookie,
  readLaunchMaterial,
  readLocalRecord,
  sameLocalInstanceRecord,
  type LocalDiscoveryScope,
  type LocalInstanceRecord,
  type VerifiedLocalHost,
} from './local-discovery.ts'
import {
  parseLocalRemoteHostIdentity,
  parseLocalRemoteHostIdentityV2,
  type LocalRemoteHostIdentity,
  type LocalRemoteHostIdentityV2,
  type RemoteHostIdentity,
} from './local-remote-host-route.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'

/** The three official Node Client module entry specifiers. */
const NODE_CLIENT_MODULES = [
  '@deepseek-ai/dsh-typert-registry/client',
  '@deepseek-ai/dsh-client-connection/client',
  '@deepseek-ai/dsh-api-gateway/client',
] as const

/** Bound on the first real Gateway generation after HTTP authentication. */
const GENERATION_READY_TIMEOUT_MS = 30_000
/** Bounded wait for the re-admitted generation after an expired operator. */
const OPERATOR_RECOVERY_TIMEOUT_MS = 30_000

/** Connection states the official handle publishes. */
export type ConnectionState = 'connected' | 'connecting' | 'disconnected'

/** Host facts carried by one ready generation. */
export interface ConnectionGeneration {
  readonly id: number
  readonly host: { readonly home: string }
}

/** The official Connection surface this transport derives status from. */
export interface LocalTransportConnection {
  readonly state: { getSnapshot(): ConnectionState | undefined }
  readonly generation: {
    getSnapshot(): ConnectionGeneration | undefined
    subscribe(listener: () => void): () => void
  }
  /** Reset retry progression and replace the current attempt immediately. */
  reconnect(): void
}

/** A status snapshot built at call time from the official Connection. */
export interface LocalTransportStatus {
  readonly transport: ConnectionState
  readonly generationId?: number
  readonly hostHome?: string
  /** Active lazy wrappers; qualification observes this stays bounded. */
  readonly activeWrappers: number
  /** Physical mux sockets still owned; one for a connected generation. */
  readonly liveSockets: number
}

/** One live official Client transport; the caller owns its disposal. */
export interface LocalClientTransport {
  readonly connection: LocalTransportConnection
  /** Native Remote's audited generation source; absent on Local and TUI transports. */
  readonly auditedGeneration?: RemoteConnectionGenerationSource
  status(): LocalTransportStatus
  /**
   * Borrow the SAME authenticated HTTP fetch the official Connection owns:
   * the verified Host origin, the live per-peer Cookie and the no-store /
   * manual-redirect policy from `cookieFetch`. It creates no second
   * Connection, Peer or persistent Cookie copy; before every call it refuses
   * when the transport was disposed/went fatal or has no current Host
   * generation, then refreshes the per-peer Cookie exactly like a later socket
   * attempt. A real HTTP/transport failure propagates unchanged.
   */
  authenticatedFetch(input: string | URL, init?: RequestInit): Promise<Response>
  /** Qualification-only physical carrier drop: closes the live mux socket. */
  dropWebSocketsForQualification(): void
  dispose(): Promise<void>
}

/** The installed-but-not-yet-ready official Client transport.
 *
 * `installLocalTransport` mounts the three official Node Client halves and
 * returns this handle BEFORE the first Connection generation exists. That is
 * what lets the surface composition mount the official Session resolver and
 * the root interaction listeners while the official Loader still holds the
 * Gateway's `connection.start()` back. The caller then releases the Loader
 * gate and awaits {@link InstalledLocalClientTransport.awaitReady}. */
export interface InstalledLocalClientTransport extends LocalClientTransport {
  /** Await the first real generation and the authenticated identity audit. */
  awaitReady(options?: { readonly signal?: AbortSignal }): Promise<LocalClientTransport>
}

/** One immutable remote Cookie snapshot captured by a single dispatch. */
export interface RemoteCookieSnapshot {
  readonly cookie: string
  readonly revision: number
}

/** The root-owned, read-only remote Cookie revision source. The transport
 *  never mutates it and keeps no second mutable Cookie copy. */
export interface RemoteCookieSource {
  current(): RemoteCookieSnapshot
  /** Optional synchronous notification when the current revision changes. */
  subscribe?(listener: () => void): () => void
}

/** Options shared by both transport modes. */
export interface StartLocalTransportOptionsBase {
  /** Installed `@deepseek-ai/dsh/package.json` anchor. */
  readonly dshAnchor: string
  /**
   * Test-only seam over the installed-module loader: a disposal-contract test
   * supplies the structural module set instead of a real DSH installation.
   * Production never passes this; the anchor path stays the only production
   * source of the official client modules.
   */
  readonly modulesOverride?: LoadedLocalTransportModules
  /** Optional lifecycle signal for the first-generation wait. */
  readonly signal?: AbortSignal
  /** Client entry diagnostics sink for the owned socket-opening task. */
  readonly diag: Diag
  /** Qualification-only read-only observer of the official WebSocket carrier.
   *  It never changes the socket or its frames; the Peer test uses it to
   *  capture the official `$events` clientId/eventId without patching Gateway
   *  internals. */
  readonly qualificationWebSocketObserver?: (url: string, socket: ConnectionWebSocketLike) => void
  /**
   * Optional per-instance read-only observer of the `$events` forwarded-event
   * stream and its `$events/result` outbound RPC. Only the Native
   * `interactionMode: 'live-query'` attach supplies it; callback mode, local
   * TUI composition and qualification never pass one.
   */
  readonly liveEventsObserver?: LocalTransportLiveEventsObserver
  /**
   * Qualification-only witness of the injected prompt ACK drop: fired ONCE,
   * synchronously, after the real `session/prompt` request reached the Host and
   * its response body was discarded, immediately before the injected transport
   * error. It proves the fault injection actually hit; it is never acceptance,
   * an RPC outcome or a UI fact. Production never sets the fault env, so this
   * observer does not exist on a production path.
   */
  readonly qualificationPromptAckDropped?: () => void
  /**
   * Terminal transport failure. The Client entry must stop and report this
   * error; the official Connection loop must not silently retry a replaced
   * Host identity.
   */
  readonly onFatal?: (error: unknown) => void
}

/** The local Host transport: 100% unchanged local semantics. */
export interface StartLocalTransportOptionsLocal extends StartLocalTransportOptionsBase {
  readonly mode?: 'local'
  /** Authenticated Host candidate and this Client process's Cookie. */
  readonly host: VerifiedLocalHost
  /** Client scope used to re-check the authenticated Host identity. */
  readonly scope: LocalDiscoveryScope
}

/** The remote Host transport: canonical base URL, read-only Cookie source. */
export interface StartLocalTransportOptionsRemote extends StartLocalTransportOptionsBase {
  readonly mode: 'remote'
  /** Canonical trailing-slash base URL (preserves a reverse-proxy subpath). */
  readonly baseUrl: string
  /** The root-owned read-only Cookie revision source. */
  readonly cookieSource: RemoteCookieSource
  /** The installed DSH runtime version this Client requires the Host to match. */
  readonly dshVersion: string
  /**
   * The authenticated identity pinned by the root before this transport mounts.
   * TUI accepts schema 2 or strict legacy schema 1; Native always schema 2.
   */
  readonly expectedIdentity: RemoteHostIdentity
  /**
   * Native Remote uses one audited generation source and the exact wait/result
   * carriers; TUI keeps the raw existing Remote behavior.
   */
  readonly admission?: 'raw' | 'audited'
  /** Native root lifetime merged into the exact renewal carrier abort. */
  readonly rootLifetime?: AbortSignal
}

export type StartLocalTransportOptions =
  | StartLocalTransportOptionsLocal
  | StartLocalTransportOptionsRemote

/** Why a remote authentication failure was reported (401 vs 403 copy). */
export type RemoteAuthFailureKind = 'expired' | 'access-denied'

/**
 * A CURRENT remote authentication failure (401 expired Cookie or 403 access
 * denied). It carries the stable `HOST_AUTH_FAILED` code and never any Cookie
 * or token value.
 */
export class RemoteAuthFailureError extends LocalScopeError {
  readonly kind: RemoteAuthFailureKind
  readonly status: 401 | 403

  constructor(kind: RemoteAuthFailureKind, status: 401 | 403, message: string) {
    super('HOST_AUTH_FAILED', message)
    this.name = 'RemoteAuthFailureError'
    this.kind = kind
    this.status = status
  }
}

/** A valid legacy schema-1 Host cannot serve the Native schema-2 contract. */
export class RemoteNativeUnsupportedError extends Error {
  readonly code = 'REMOTE_NATIVE_UNSUPPORTED' as const

  constructor(message: string) {
    super(message)
    this.name = 'RemoteNativeUnsupportedError'
  }
}

function parseAnyRemoteHostIdentity(value: unknown): RemoteHostIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('local remote host: the reply must be an object')
  }
  return (value as { readonly schema?: unknown }).schema === 2
    ? parseLocalRemoteHostIdentityV2(value)
    : parseLocalRemoteHostIdentity(value)
}

function verifyPinnedRemoteIdentity(
  value: unknown,
  expected: RemoteHostIdentity,
  dshVersion: string,
  native: boolean,
): RemoteHostIdentity {
  let parsed: RemoteHostIdentity
  try {
    parsed = parseAnyRemoteHostIdentity(value)
  } catch (error) {
    throw new LocalScopeError(
      'HOST_PROTOCOL_INCOMPATIBLE',
      'remote transport: the Host identity reply is malformed',
      error,
    )
  }
  if (parsed.dshVersion !== dshVersion) {
    throw new LocalScopeError(
      'HOST_PROTOCOL_INCOMPATIBLE',
      'remote transport: the Host DSH runtime version does not match this Client',
    )
  }
  if (expected.schema === 2) {
    if (parsed.schema !== 2) {
      if (native) {
        throw new RemoteNativeUnsupportedError(
          'remote transport: the Host does not support the required schema-2 remote identity',
        )
      }
      throw new LocalScopeError(
        'HOST_PROTOCOL_INCOMPATIBLE',
        'remote transport: the Host identity schema changed after selection',
      )
    }
    if (
      parsed.protocol !== expected.protocol
      || parsed.instanceId !== expected.instanceId
      || parsed.bundleVersion !== expected.bundleVersion
      || parsed.dshVersion !== expected.dshVersion
      || parsed.buildId !== expected.buildId
      || parsed.hostPlatform !== expected.hostPlatform
      || parsed.advertisedBaseUrl !== expected.advertisedBaseUrl
      || parsed.scopeId !== expected.scopeId
    ) {
      throw new LocalScopeError(
        'HOST_IDENTITY_MISMATCH',
        'remote transport: the Host identity does not match the pinned identity',
      )
    }
    return parsed
  }
  if (parsed.schema !== 1) {
    throw new LocalScopeError(
      'HOST_PROTOCOL_INCOMPATIBLE',
      'remote transport: the Host identity schema changed after selection',
    )
  }
  if (parsed.protocol !== expected.protocol || parsed.instanceId !== expected.instanceId) {
    throw new LocalScopeError(
      'HOST_IDENTITY_MISMATCH',
      'remote transport: the Host instanceId changed across reconnect',
    )
  }
  return parsed
}

/** Validate and normalize a remote transport base URL. A trailing slash is
 *  mandatory and the subpath is preserved by every resolution below. */
function canonicalRemoteBaseUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('remote transport: baseUrl must be an absolute http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('remote transport: baseUrl must use http or https')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('remote transport: baseUrl must be a canonical URL without credentials, query or hash')
  }
  if (!url.pathname.endsWith('/')) {
    throw new Error('remote transport: baseUrl must be a canonical trailing-slash URL')
  }
  return url
}

/**
 * Resolve one logical request against the trailing-slash base and refuse any
 * escape: protocol-relative input, a cross-origin URL or a path outside the
 * base pathname prefix. A single leading `/` is stripped so the Host-root
 * adapters (`/api/...`) anchor cleanly under a reverse-proxy subpath.
 */
function resolveRemoteUrlUnderBase(base: URL, input: string | URL): URL {
  if (typeof input === 'string' && input.startsWith('//')) {
    throw new Error('remote transport: refusing a protocol-relative URL')
  }
  let url: URL
  if (typeof input === 'string' && input.startsWith('/')) {
    url = new URL(input.slice(1), base)
  } else if (typeof input === 'string') {
    url = new URL(input, base)
  } else {
    url = new URL(input.href)
  }
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
    throw new Error(`remote transport: refusing a URL outside the authenticated base path (${url.pathname})`)
  }
  return url
}

/** A closed-state error WebSocket wrapper used after dispose/fatal: no socket
 *  is ever created. Its error/close events fire in a microtask so a caller
 *  that attaches listeners synchronously still observes the termination. */
function closedWebSocket(error: Error): ConnectionWebSocketLike {
  type Listener = (event: { readonly data?: unknown }) => void
  const listeners = new Map<string, Set<Listener>>()
  let fired = false
  const fire = (): void => {
    if (fired) return
    fired = true
    for (const [type, set] of [...listeners]) {
      for (const listener of [...set]) {
        try { listener((type === 'error' ? { error } : {}) as { readonly data?: unknown }) } catch { /* isolated */ }
      }
    }
    listeners.clear()
  }
  queueMicrotask(fire)
  return {
    get readyState(): number { return WebSocket.CLOSED },
    send(): void { throw error },
    close(): void {},
    addEventListener(type, listener, options): void {
      let set = listeners.get(type)
      if (set === undefined) {
        set = new Set()
        listeners.set(type, set)
      }
      if (options?.once === true) {
        const once: Listener = event => {
          listeners.get(type)?.delete(once)
          listener(event)
        }
        set.add(once)
      } else {
        set.add(listener)
      }
    },
    removeEventListener(type, listener): void {
      listeners.get(type)?.delete(listener)
    },
  }
}

/** The loose carrier operations this transport uses; `ws` supplies them. */
interface RawSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate(): void
  addEventListener(type: string, listener: (event: unknown) => void, options?: { readonly once?: boolean }): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
  once(event: string, listener: (...args: never[]) => void): void
}

/** Structural WebSocket surface accepted by the official Connection client. */
export interface ConnectionWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(
    event: string,
    listener: (event: { readonly data?: unknown }) => void,
    options?: { readonly once?: boolean },
  ): void
  removeEventListener(event: string, listener: (event: { readonly data?: unknown }) => void): void
}

/**
 * Optional per-instance read-only observer of the official forwarded-event
 * wire, supplied only by a Native `live-query` attach. It wraps the carrier
 * the official Connection installs and never edits a frame, a Response, or a
 * `globalThis` primitive. Both hooks must forward the original operation
 * unchanged: `observeFetch` returns the untouched official Response.
 */
export interface LocalTransportLiveEventsObserver {
  observeWebSocket(url: string, socket: ConnectionWebSocketLike): ConnectionWebSocketLike
  observeFetch(
    input: string | URL,
    init: RequestInit | undefined,
    send: () => Promise<Response>,
  ): Promise<Response>
}

interface PluginModule {
  readonly apply: (ctx: Context) => void
  readonly inject?: readonly string[]
}

interface ConnectionClientModule extends PluginModule {
  readonly installConnection: (ctx: Context, options: {
    readonly interactions: 'answer'
    readonly transport: {
      readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>
      readonly createWebSocket: (url: string) => ConnectionWebSocketLike
      readonly streamBaseUrl: string
    }
  }) => void
}

interface GatewayClientModule extends PluginModule {}
interface TypertClientModule extends PluginModule {}

interface LoadedLocalTransportModules {
  readonly typert: TypertClientModule
  readonly connection: ConnectionClientModule
  readonly gateway: GatewayClientModule
}

/** Resolve and import the three Node Client halves from the installed DSH anchor. */
async function loadLocalTransportModules(dshAnchor: string): Promise<LoadedLocalTransportModules> {
  const requireFromDsh = createRequire(realpathSync(dshAnchor))
  const importResolved = async <T>(specifier: string): Promise<T> => {
    const resolved = requireFromDsh.resolve(specifier)
    if (!/client\.node\.js$/u.test(resolved)) {
      throw new Error(`local transport: ${specifier} did not resolve to the Node client entry (${resolved})`)
    }
    return await import(pathToFileURL(resolved).href) as T
  }
  const [typert, connection, gateway] = await Promise.all([
    importResolved<TypertClientModule>(NODE_CLIENT_MODULES[0]),
    importResolved<ConnectionClientModule>(NODE_CLIENT_MODULES[1]),
    importResolved<GatewayClientModule>(NODE_CLIENT_MODULES[2]),
  ])
  if (typeof typert.apply !== 'function') throw new Error('local transport: the installed Typert client has no apply')
  if (typeof connection.installConnection !== 'function' || typeof connection.apply !== 'function') {
    throw new Error('local transport: the installed Connection client has no installConnection/apply')
  }
  if (typeof gateway.apply !== 'function') throw new Error('local transport: the installed API Gateway client has no apply')
  return { typert, connection, gateway }
}

/** Node's `RequestInit` omits the cache mode; B1 requires `no-store` explicitly. */
type LocalRequestInit = RequestInit & { readonly cache?: 'no-store' }

/**
 * Complete ONE official Local `POST /api/session/wait` unary exchange on a
 * dedicated node:http request.
 *
 * The global fetch dispatcher applies its 300s headers timeout to this passive
 * wait. This carrier sets no deadline of its own; it owns the request, response
 * and socket through the whole unary body and destroys them on abort or a
 * non-final status. Normal `Response` semantics are rebuilt from the wire
 * bytes once the exchange is complete.
 */
function nodeHttpWait(url: URL, init: LocalRequestInit, label = 'Local'): Promise<Response> {
  const signal = init.signal ?? undefined
  if (signal?.aborted === true) return Promise.reject(abortReasonOf(signal, undefined))
  const body = init.body as string
  const headers = new Headers(init.headers)
  headers.set('accept-encoding', 'identity')
  if (!headers.has('content-length')) {
    headers.set('content-length', String(Buffer.byteLength(body, 'utf8')))
  }
  const requestHeaders: Record<string, string> = {}
  for (const [name, value] of headers) requestHeaders[name] = value

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let request: ReturnType<typeof httpRequest> | undefined
    let response: IncomingMessage | undefined
    const chunks: Buffer[] = []

    function cleanup(): void {
      signal?.removeEventListener('abort', onAbort)
      request?.off('response', onResponse)
      request?.off('error', onRequestError)
      request?.off('upgrade', onUpgrade)
      response?.off('data', onData)
      response?.off('end', onEnd)
      response?.off('close', onClose)
      response?.off('aborted', onAborted)
      response?.off('error', onResponseError)
    }

    function fail(error: unknown): void {
      if (settled) return
      settled = true
      // Socket teardown after this settlement can still emit an error event;
      // absorb that late event instead of turning the transport failure uncaught.
      response?.on('error', () => {})
      request?.on('error', () => {})
      cleanup()
      response?.destroy()
      request?.destroy()
      reject(error instanceof Error ? error : new Error(String(error)))
    }

    function succeed(result: Response): void {
      if (settled) return
      settled = true
      response?.on('error', () => {})
      request?.on('error', () => {})
      cleanup()
      response?.destroy()
      request?.destroy()
      resolve(result)
    }

    function onAbort(): void {
      fail(abortReasonOf(signal, undefined))
    }

    function onRequestError(error: Error): void {
      fail(error)
    }

    function onResponseError(error: Error): void {
      fail(error)
    }

    function onData(chunk: Buffer): void {
      chunks.push(chunk)
    }

    function onAborted(): void {
      fail(new Error(`local transport: the ${label} wait response was aborted before the complete body arrived`))
    }

    function onClose(): void {
      fail(new Error(`local transport: the ${label} wait response closed before the complete body arrived`))
    }

    function onEnd(): void {
      if (settled || response === undefined) return
      if (response.complete !== true) {
        fail(new Error(`local transport: the ${label} wait response ended before the complete body arrived`))
        return
      }
      const status = response.statusCode ?? 0
      const responseHeaders = new Headers()
      for (let index = 0; index + 1 < response.rawHeaders.length; index += 2) {
        responseHeaders.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!)
      }
      const nullBody = status === 204 || status === 205 || status === 304
      let result: Response
      try {
        result = new Response(nullBody ? null : Buffer.concat(chunks), {
          status,
          statusText: response.statusMessage ?? '',
          headers: responseHeaders,
        })
      } catch (error) {
        fail(error)
        return
      }
      succeed(result)
    }

    function onUpgrade(upgradeResponse: IncomingMessage, socket: Duplex): void {
      socket.destroy()
      upgradeResponse.destroy()
      fail(new Error(`local transport: the ${label} wait response must not change protocol`))
    }

    function onResponse(incoming: IncomingMessage): void {
      response = incoming
      const status = incoming.statusCode ?? 0
      if (status < 200 || status > 599) {
        fail(new Error(`local transport: the ${label} wait response has a non-final HTTP status ${String(status)}`))
        return
      }
      incoming.on('data', onData)
      incoming.on('end', onEnd)
      incoming.on('close', onClose)
      incoming.on('aborted', onAborted)
      incoming.on('error', onResponseError)
    }

    try {
      const requestImpl = url.protocol === 'https:' ? httpsRequest : httpRequest
      request = requestImpl(url, {
        method: 'POST',
        headers: requestHeaders,
        agent: false,
        timeout: 0,
      })
      request.on('response', onResponse)
      request.on('error', onRequestError)
      request.on('upgrade', onUpgrade)
      signal?.addEventListener('abort', onAbort, { once: true })
      request.end(body)
    } catch (error) {
      fail(error)
    }
  })
}

/** Resolve a relative logical route and require the authenticated Host origin. */
export function cookieFetch(
  origin: string,
  currentCookie: () => string,
  includeCookie: boolean,
  qualificationPromptAckDropped?: () => void,
  longWaitTransport = false,
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  // Qualification-only post-dispatch prompt ACK drop (T35): the request reaches
  // the Host, then the response is discarded so the caller observes a real
  // post-write transport failure. It fires exactly once and never replays the
  // write. Production never sets this variable.
  const dropPromptAck = process.env.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK === '1'
  let promptAckDropped = false
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href, `${origin}/`)
    if (url.origin !== origin) {
      throw new Error(`local transport: refusing a cross-origin request to ${url.origin}`)
    }
    const headers = new Headers(init.headers)
    if (includeCookie) headers.set('cookie', currentCookie())
    const request: LocalRequestInit = { ...init, headers, redirect: 'manual', cache: 'no-store' }
    if (dropPromptAck && !promptAckDropped && typeof init.body === 'string') {
      let method: unknown
      try {
        method = (JSON.parse(init.body) as { readonly method?: unknown }).method
      } catch {
        method = undefined
      }
      if (method === 'session/prompt') {
        promptAckDropped = true
        const response = await fetch(url, request)
        await response.body?.cancel()
        // The witness fires only after the real Host round trip completed and
        // the response was discarded: it is the qualification proof that the
        // fault injection hit, never an acceptance or RPC-outcome signal.
        qualificationPromptAckDropped?.()
        throw new Error('local transport: qualification dropped the session/prompt ACK after Host receipt')
      }
    }
    if (
      longWaitTransport
      && (request.method ?? 'GET').toUpperCase() === 'POST'
      && url.pathname === '/api/session/wait'
      && typeof request.body === 'string'
      && url.protocol === 'http:'
    ) {
      return await nodeHttpWait(url, request)
    }
    return await fetch(url, request)
  }
}

/**
 * A Connection-owned WebSocket whose real carrier starts after an optional
 * Cookie refresh. The official Connection client attaches its listeners
 * synchronously, so this wrapper buffers them until the real socket exists;
 * a failed refresh is delivered as the carrier's error/close pair.
 */
function lazyWebSocket(
  open: () => Promise<RawSocket>,
  adopt: (socket: RawSocket) => void,
  diag: Diag,
  release: () => void,
): ConnectionWebSocketLike {
  interface Buffered {
    readonly type: string
    readonly listener: (event: { readonly data?: unknown }) => void
    readonly once: boolean
  }
  const buffered: Buffered[] = []
  let real: RawSocket | undefined
  let closed = false
  let failed = false
  const notify = (type: string, event: unknown): void => {
    for (const entry of [...buffered]) {
      if (entry.type !== type) continue
      if (entry.once) {
        const index = buffered.indexOf(entry)
        if (index >= 0) buffered.splice(index, 1)
      }
      entry.listener(event as { readonly data?: unknown })
    }
  }
  const fail = (error: Error): void => {
    if (closed || failed) return
    failed = true
    closed = true
    notify('error', { error })
    notify('close', {})
    release()
  }
  const start = async (): Promise<void> => {
    try {
      const socket = await open()
      if (closed) {
        // A CONNECTING ws socket emits 'error' from terminate(); consume it
        // here because the real carrier was never adopted by the gateway.
        socket.addEventListener('error', () => {})
        socket.terminate()
        release()
        return
      }
      real = socket
      adopt(socket)
      socket.addEventListener('open', event => { notify('open', event) }, { once: true })
      socket.addEventListener('error', event => { notify('error', event) })
      socket.addEventListener('message', event => { notify('message', event) })
      socket.addEventListener('close', event => { closed = true; notify('close', event); release() }, { once: true })
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }
  runDetached('local transport: open authenticated socket', () => start(), { diag })
  return {
    get readyState(): number {
      if (real !== undefined) return real.readyState
      return closed ? WebSocket.CLOSED : WebSocket.CONNECTING
    },
    send(data: string): void {
      if (real === undefined || real.readyState !== WebSocket.OPEN) {
        throw new Error('local transport: the physical WebSocket is not open')
      }
      real.send(data)
    },
    close(code?: number, reason?: string): void {
      if (closed) return
      if (real !== undefined) {
        real.close(code, reason)
        return
      }
      closed = true
      notify('close', {})
      release()
    },
    addEventListener(type, listener, options): void {
      buffered.push({ type, listener, once: options?.once === true })
    },
    removeEventListener(type, listener): void {
      for (let index = buffered.length - 1; index >= 0; index -= 1) {
        if (buffered[index].type === type && buffered[index].listener === listener) buffered.splice(index, 1)
      }
    },
  }
}

/**
 * Create one Cookie-bearing physical mux socket on the authenticated origin.
 * The first socket uses the Cookie verified by the identity probe; every later
 * attempt refreshes the per-peer API Cookie first, because the Host releases
 * that Peer when its mux socket closes.
 */
export function isBoundHostWebSocketUrl(origin: string, url: string): boolean {
  let bound: URL
  let parsed: URL
  try {
    bound = new URL(origin)
    parsed = new URL(url)
  } catch {
    return false
  }
  return parsed.protocol === 'ws:'
    && parsed.username === ''
    && parsed.password === ''
    && parsed.hostname === bound.hostname
    && parsed.port === bound.port
}

function cookieWebSocketFactory(
  origin: string,
  currentCookie: () => string,
  refreshCookie: () => Promise<void>,
  sockets: Set<RawSocket>,
  wrappers: Set<ConnectionWebSocketLike>,
  diag: Diag,
  includeCookie: boolean,
): (url: string) => ConnectionWebSocketLike {
  let created = 0
  return url => {
    if (!isBoundHostWebSocketUrl(origin, url)) {
      throw new Error(`local transport: refusing a WebSocket outside the authenticated Host origin (${url})`)
    }
    const attempt = created
    created += 1
    const wrapper = lazyWebSocket(async () => {
      if (attempt > 0) await refreshCookie()
      return new WebSocket(url, includeCookie ? { headers: { Cookie: currentCookie() } } : {}) as unknown as RawSocket
    }, socket => {
      sockets.add(socket)
      socket.once('close', () => { sockets.delete(socket) })
    }, diag, () => { wrappers.delete(wrapper) })
    wrappers.add(wrapper)
    return wrapper
  }
}

/**
 * Wait until the official Connection publishes a generation OTHER than the one
 * an expired operator belonged to. The recovery below must never retry a
 * request before the re-admitted generation exists: the retried request has to
 * arrive as the operator that owns the NEW stream, and the old generation must
 * already be unable to commit further event results.
 */
function waitForReplacementGeneration(
  connection: LocalTransportConnection,
  previousId: number | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolveWait, rejectWait) => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const current = (): ConnectionGeneration | undefined => connection.generation.getSnapshot()
    const cleanup = (): void => {
      settled = true
      unsubscribe?.()
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (error?: Error): void => {
      if (settled) return
      cleanup()
      if (error === undefined) resolveWait()
      else rejectWait(error)
    }
    const onAbort = (): void => finish(signal?.reason instanceof Error
      ? signal.reason
      : new Error('local transport: operator recovery aborted'))
    const timer = setTimeout(() => finish(new LocalScopeError(
      'HOST_UNRESPONSIVE',
      `local transport: no replacement Connection generation within ${String(timeoutMs / 1000)}s`,
    )), timeoutMs)
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    unsubscribe = connection.generation.subscribe(() => {
      const generation = current()
      if (generation !== undefined && generation.id !== previousId) finish()
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    const afterSubscribe = current()
    if (afterSubscribe !== undefined && afterSubscribe.id !== previousId) finish()
  })
}

/**
 * Await one shared operation but let THIS caller stop waiting when its own
 * request is cancelled. The shared operation itself keeps running for the other
 * waiters; only this caller's await is released.
 */
export function settleWithOwnSignal(operation: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return operation
  return new Promise<void>((resolveWait, rejectWait) => {
    if (signal.aborted) {
      operation.catch(() => {})
      rejectWait(signal.reason instanceof Error ? signal.reason : new Error('local transport: request aborted'))
      return
    }
    const onAbort = (): void => {
      operation.catch(() => {})
      rejectWait(signal.reason instanceof Error ? signal.reason : new Error('local transport: request aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      () => { signal.removeEventListener('abort', onAbort); resolveWait() },
      error => { signal.removeEventListener('abort', onAbort); rejectWait(error) },
    )
  })
}

/**
 * Whether one 401 answer may be retried after the operator was rebuilt. The two
 * hard rules live here, not in the caller:
 *
 * - a forwarded-event RESULT belongs to the stream (and Peer) that received the
 *   invocation; replaying it with the replacement operator would answer as
 *   "another Peer", so the official generation abort + Host re-delivery is the
 *   ONLY recovery for `$events/result`;
 * - a body this transport cannot replay (a stream/FormData upload) is not
 *   re-sent, because the first attempt may have consumed it.
 */
export function operatorRecoveryMayRetry(
  input: string | URL,
  init: RequestInit | undefined,
  origin: string,
): boolean {
  return operatorRecoveryDecision(input, init, origin).retry
}

/**
 * Whether this request signal is aborted right now. A function call keeps the
 * check honest across an `await`: narrowing a property read would make the
 * compiler treat a later abort as unreachable.
 */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** The truthful cancellation reason of one request signal. */
export function abortReasonOf(signal: AbortSignal | undefined, fallback: unknown): Error {
  if (signal?.reason instanceof Error) return signal.reason
  if (fallback instanceof Error) return fallback
  return new Error('local transport: request aborted')
}

/**
 * The ONE auth-recovery wrapper for the official unary carrier and every
 * borrowed authenticated route.
 *
 * Two DIFFERENT questions are kept apart:
 *
 * 1. Must the connection be rebuilt? YES for every 401 except a forwarded event
 *    RESULT, whose payload belongs to the stream and Peer that received the
 *    invocation — there the Gateway's own generation abort + Host re-delivery
 *    is the only correct recovery. A dead operator affects EVERY route, so a
 *    non-replayable request (a stream/FormData upload) still triggers the
 *    rebuild even though it cannot be re-sent; otherwise that upload would
 *    leave every later request on the expired operator.
 * 2. May THIS payload be re-sent? Only a replayable body, only once, and only
 *    after the re-admitted generation is ready. A 401 is rejected before Host
 *    dispatch, so this retry cannot duplicate a write.
 *
 * A caller cancellation is ALWAYS reported as cancellation, never as an HTTP
 * auth failure: the official rpc caller throws on `!response.ok` before it
 * re-checks the abort signal, so a 401 returned to a cancelled caller would
 * surface as an authentication error. A genuine re-admit failure still returns
 * the original 401.
 */
export async function sendWithOperatorRecovery(
  deps: OperatorRecoveryDeps,
  input: string | URL,
  init?: RequestInit,
): Promise<Response> {
  const signal = init?.signal ?? undefined
  const response = await deps.send(input, init)
  if (response.status !== 401) return response
  // Cancelled while the HTTP answer was settling: the 401 is not this caller's
  // answer to act on (and it must not be mistaken for auth failure). No
  // recovery is started on a cancelled caller's behalf either.
  if (isSignalAborted(signal)) throw abortReasonOf(signal, undefined)
  // Read the flags before awaiting: they describe THIS 401 and this payload.
  const { rebuild, retry } = operatorRecoveryDecision(input, init, deps.origin)
  if (!rebuild) return response
  try {
    await settleWithOwnSignal(deps.recoverOperator(signal), signal)
  } catch (error) {
    if (isSignalAborted(signal)) throw abortReasonOf(signal, error)
    // A recovery that cannot re-admit leaves the original 401 with the caller:
    // the authentication failure is never hidden.
    return response
  }
  // A request cancelled while the re-admit was running is not re-sent.
  if (isSignalAborted(signal)) throw abortReasonOf(signal, undefined)
  if (!retry) return response
  return await deps.send(input, init)
}

/** What the recovery wrapper needs beyond the request itself. */
export interface OperatorRecoveryDeps {
  readonly send: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly recoverOperator: (signal: AbortSignal | undefined) => Promise<void>
  readonly origin: string
}

/** The two independent decisions one 401 requires. */
export interface OperatorRecoveryDecision {
  /** Rebuild the connection and its operator? (A dead operator affects every route.) */
  readonly rebuild: boolean
  /** Re-send THIS request once after the rebuild completed? */
  readonly retry: boolean
}

/**
 * Decide what one 401 requires. Rebuilding and re-sending are separate facts:
 * a forwarded event RESULT is owned by the Gateway's generation abort + Host
 * re-delivery (neither), while a non-replayable upload must still rebuild the
 * connection (otherwise every later request keeps using the expired operator)
 * even though the upload itself cannot be re-sent.
 */
export function operatorRecoveryDecision(
  input: string | URL,
  init: RequestInit | undefined,
  origin: string,
): OperatorRecoveryDecision {
  const route = new URL(typeof input === 'string' ? input : input.href, `${origin}/`)
  if (route.pathname.includes('$events/result')) return { rebuild: false, retry: false }
  // A caller that already cancelled needs no connection rebuilt on ITS behalf;
  // any other 401 waiter drives the shared re-admit.
  if (init?.signal?.aborted === true) return { rebuild: false, retry: false }
  const retry = init?.body === undefined || typeof init.body === 'string'
  return { rebuild: true, retry }
}

/**
 * The ONE production recovery for an expired/invalidated operator Cookie.
 *
 * The official Connection is told to replace its attempt; that closes the
 * current mux socket (its generation's tasks stop committing) BEFORE the socket
 * factory mints the replacement operator for the RE-open. The caller then waits
 * for the replacement generation so a retried request can only arrive on the new
 * operator that owns the new stream. A request whose invocation was already
 * dispatched to the old stream (`$events/result`) is NEVER retried: its clientId
 * belongs to the old Peer and the official generation abort + Host re-delivery
 * is the only correct recovery.
 */
function createOperatorRecovery(
  current: () => LocalTransportConnection | undefined,
  lifetime: AbortSignal,
): (signal: AbortSignal | undefined) => Promise<void> {
  let inflight: Promise<void> | undefined
  return async signal => {
    inflight ??= (async () => {
      const connection = current()
      if (connection === undefined) {
        throw new LocalScopeError('HOST_UNRESPONSIVE', 'local transport: no Connection to re-admit')
      }
      const previousId = connection.generation.getSnapshot()?.id
      connection.reconnect()
      // The SHARED re-admit is bounded by the transport lifetime only. A
      // caller's own signal is usually generation-bound: `reconnect()` aborts
      // it immediately, so joining it here would cancel the recovery for every
      // other waiter the moment the first caller's generation closed.
      await waitForReplacementGeneration(connection, previousId, lifetime, OPERATOR_RECOVERY_TIMEOUT_MS)
    })().finally(() => { inflight = undefined })
    await inflight
  }
}

/**
 * Wait for the first real `$events` generation, bounded so a Client without a
 * serving Host fails instead of spinning forever. Generation identity comes
 * only from the official Connection handle.
 */
function waitForFirstGeneration(
  connection: LocalTransportConnection,
  signal?: AbortSignal,
): Promise<ConnectionGeneration> {
  const current = connection.generation.getSnapshot()
  if (current !== undefined) return Promise.resolve(current)
  return new Promise<ConnectionGeneration>((resolve, reject) => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const cleanup = (): void => {
      clearTimeout(timer)
      unsubscribe?.()
      signal?.removeEventListener('abort', aborted)
    }
    const aborted = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(signal?.reason ?? new Error('local transport: startup generation wait aborted'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new LocalScopeError(
        'HOST_UNRESPONSIVE',
        `local transport: no official Connection generation within ${String(GENERATION_READY_TIMEOUT_MS / 1000)}s`,
      ))
    }, GENERATION_READY_TIMEOUT_MS)
    const finish = (generation: ConnectionGeneration): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(generation)
    }
    unsubscribe = connection.generation.subscribe(() => {
      const generation = connection.generation.getSnapshot()
      if (generation !== undefined) finish(generation)
    })
    if (signal !== undefined) {
      if (signal.aborted) {
        aborted()
        return
      }
      signal.addEventListener('abort', aborted, { once: true })
    }
    const afterSubscribe = connection.generation.getSnapshot()
    if (afterSubscribe !== undefined) finish(afterSubscribe)
  })
}

/**
 * Re-read the private registry and current kernel starttime after the
 * generation is ready. A Host replacement between authentication and
 * `connected` is terminal; no operation is replayed.
 */
function assertIdentityStillCurrent(scope: LocalDiscoveryScope, expected: LocalInstanceRecord, dshAnchor: string): void {
  const current = readLocalRecord(scope, dshAnchor)
  if (current === undefined) {
    throw new LocalScopeError('HOST_IDENTITY_MISMATCH', 'local transport: the Host registry disappeared before connected')
  }
  if (!sameLocalInstanceRecord(current, expected)) {
    throw new LocalScopeError('HOST_IDENTITY_MISMATCH', 'local transport: the Host identity changed before connected')
  }
  assertRecordedHostKernelIdentityCurrent(expected, pid => readKernelProcess(pid, dshAnchor))
}

/**
 * Wait for a set of sockets to close, bounded so disposal cannot park forever.
 * The timeout is a HANG PROTECTION, not a second socket owner: the losing timer
 * is cancelled on every path so a normally closed socket leaves no referenced
 * Node handle behind disposal.
 */
export async function closeRemainingSockets(
  sockets: Set<RawSocket>,
  diag: Diag,
  timeoutMs = 2_000,
): Promise<void> {
  if (sockets.size === 0) return
  const closures: Promise<void>[] = []
  for (const socket of sockets) {
    if (socket.readyState < WebSocket.CLOSED) socket.terminate()
    if (socket.readyState >= WebSocket.CLOSED) continue
    closures.push(new Promise<void>(resolve => {
      socket.once('close', () => resolve())
    }))
  }
  if (closures.length === 0) return
  const startedAt = performance.now()
  // The timeout is a BOUND on a genuinely hung close, not a second owner of
  // the socket lifecycle: once the close promise wins, the losing timer must
  // be cancelled or it keeps a referenced Node handle alive past disposal.
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(resolve, timeoutMs)
  })
  try {
    await Promise.race([Promise.all(closures), deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  diag.debug('local transport: remaining sockets settled', {
    sockets: sockets.size,
    durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
  })
}

/**
 * Dispose ONE official Fiber under its ORIGINAL hang budget. This is a fault
 * bound, never a second completion path: the timer is cancelled when the Fiber
 * settles or rejects so a normal disposal cannot leave a referenced 5s handle
 * keeping the Client process alive.
 */
export async function disposeFiberWithinDeadline(
  fiber: { dispose(): Promise<unknown> },
  label: string,
  diag: Diag,
  timeoutMs = 5_000,
): Promise<void> {
  const startedAt = performance.now()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error(`local transport: ${label} disposal timed out`))
    }, timeoutMs)
  })
  try {
    await Promise.race([fiber.dispose(), deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    diag.debug('local transport: fiber disposal settled', {
      fiber: label,
      timedOut,
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    })
  }
}

/**
 * Install the official three-layer Client transport on the caller's Client
 * Context. Each fiber is recorded before it is awaited; a construction failure
 * unwinds the recorded fibers in reverse order while the root stays with the
 * caller.
 */
export async function installLocalTransport(
  context: Context,
  options: StartLocalTransportOptions,
): Promise<InstalledLocalClientTransport> {
  if (options.mode === 'remote') return await installRemoteTransport(context, options)
  return await installLocalTransportLocal(context, options)
}

/** The local Host transport (unchanged local semantics). */
async function installLocalTransportLocal(
  context: Context,
  options: StartLocalTransportOptionsLocal,
): Promise<InstalledLocalClientTransport> {
  const { dshAnchor, host, scope, diag } = options
  const modules = options.modulesOverride ?? await loadLocalTransportModules(dshAnchor)
  const origin = host.record.origin
  let disposed = false
  /**
   * The ONE in-flight/completed disposal. Every caller of `dispose()` — the
   * exit root's early release, the surface handle teardown, the startup
   * failure unwind — awaits the SAME settlement and observes the SAME failure:
   * a later call must never return success over an unwind that already failed
   * (the release's `cleanupFailed` would otherwise be silently lost).
   */
  let disposalPromise: Promise<void> | undefined
  const disposal = new AbortController()
  let fatalReported = false
  let live = false
  let fatalError: unknown
  let rejectFatal: ((error: unknown) => void) | undefined
  const fatal = new Promise<never>((_, reject) => { rejectFatal = reject })
  // A fatal that arrives after the startup already passed is delivered through
  // onFatal; the startup promise's unused rejection branch must not be orphaned.
  fatal.catch(() => {})
  let cookie = host.cookie
  let refreshPromise: Promise<void> | undefined
  let forcedRetryableRefresh = false
  const reportFatal = (error: unknown): void => {
    if (disposed || fatalReported) return
    fatalReported = true
    fatalError = error
    if (live) {
      options.onFatal?.(error)
      return
    }
    rejectFatal?.(error)
  }
  const isTerminalRefreshFailure = (error: unknown): boolean =>
    !(error instanceof LocalScopeError && error.code === 'HOST_UNRESPONSIVE')
  const refreshCookie = async (signal?: AbortSignal): Promise<void> => {
    if (process.env.SPLIT_PROCESS_CLIENT_FORCE_REFRESH_UNRESPONSIVE_ONCE === '1' && !forcedRetryableRefresh) {
      // Qualification-only probe: a transient refresh failure must remain an
      // ordinary carrier loss for the official same-Host retry, not a fatal.
      forcedRetryableRefresh = true
      throw new LocalScopeError('HOST_UNRESPONSIVE', 'local transport: qualification forced retryable refresh failure')
    }
    if (refreshPromise === undefined) {
      refreshPromise = (async () => {
        try {
          const launch = readLaunchMaterial(scope, host.identity, dshAnchor)
          cookie = await connectForCookie(host.identity, launch, signal)
        } catch (error) {
          // Identity/auth/file/build failures are terminal. A transient
          // transport-level HOST_UNRESPONSIVE remains an ordinary carrier loss
          // for the official Connection retry.
          if (isTerminalRefreshFailure(error)) reportFatal(error)
          throw error
        }
      })().finally(() => { refreshPromise = undefined })
    }
    await refreshPromise
  }
  const sockets = new Set<RawSocket>()
  const wrappers = new Set<ConnectionWebSocketLike>()
  // Qualification-only mutation control for the T02 negative: the Client still
  // performs the discovery identity probe, then omits its Cookie from the
  // official transport carrier.
  const includeCookie = process.env.SPLIT_PROCESS_CLIENT_OMIT_COOKIE !== '1'
  // The borrowed HTTP fetch for the Remote archive adapter: the SAME origin
  // and Cookie policy the official Connection's unary carrier uses.
  const fetchAuthenticated = cookieFetch(
    origin,
    () => cookie,
    includeCookie,
    options.qualificationPromptAckDropped,
  )
  // The official unary carrier is ONE installation-lifetime object, exactly
  // like `fetchAuthenticated`: its once-only qualification injection (the
  // prompt ACK drop) is factory-local state. Constructing it per request
  // would reset that flag on every RPC.
  const fetchOfficial = cookieFetch(
    origin,
    () => cookie,
    includeCookie,
    options.qualificationPromptAckDropped,
    true,
  )
  /** Borrowed-route send; re-assigned below once the Connection exists. */
  let sendAuthenticated: (input: string | URL, init?: RequestInit) => Promise<Response> = fetchAuthenticated

  let typertFiber: Fiber | undefined
  let connectionFiber: Fiber | undefined
  let gatewayFiber: Fiber | undefined
  let connection: LocalTransportConnection | undefined

  const unwind = async (): Promise<unknown[]> => {
    disposed = true
    disposal.abort(new Error('local transport: disposed'))
    const errors: unknown[] = []
    // Close the carrier before the official fibers: a fiber disposing while a
    // lazy socket is still connecting can otherwise wait on a close event that
    // only this transport can produce.
    for (const wrapper of wrappers) {
      try {
        wrapper.close()
      } catch (error) {
        errors.push(error)
      }
    }
    try {
      await closeRemainingSockets(sockets, diag)
    } catch (error) {
      errors.push(error)
    }
    for (const [label, fiber] of [
      ['gateway', gatewayFiber],
      ['connection', connectionFiber],
      ['typert', typertFiber],
    ] as const) {
      if (fiber === undefined) continue
      try {
        await disposeFiberWithinDeadline(fiber, label, diag)
      } catch (error) {
        errors.push(error)
      }
    }
    return errors
  }

  try {
    options.signal?.throwIfAborted()
    typertFiber = context.plugin(modules.typert)
    await typertFiber
    options.signal?.throwIfAborted()

    const createWebSocket = cookieWebSocketFactory(origin, () => cookie, refreshCookie, sockets, wrappers, diag, includeCookie)
    const recoverOperator = createOperatorRecovery(() => connection, disposal.signal)
    /**
     * The ONE auth-recovery wrapper for the official unary carrier and every
     * borrowed authenticated route. Two DIFFERENT questions are kept apart:
     *
     * 1. Must the connection be rebuilt? YES for every 401 except a forwarded
     *    event RESULT, whose payload belongs to the stream and Peer that
     *    received the invocation — there the Gateway's own generation abort +
     *    Host re-delivery is the only correct recovery. A dead operator affects
     *    EVERY route, so a non-replayable request (a stream/FormData upload)
     *    still triggers the rebuild even though it cannot be re-sent; otherwise
     *    that upload would leave every later request on the expired operator.
     * 2. May THIS payload be re-sent? Only a replayable body, only once, and
     *    only after the re-admitted generation is ready. A 401 is rejected
     *    before Host dispatch, so this retry cannot duplicate a write.
     */
    sendAuthenticated = (input, init) => sendWithOperatorRecovery(
      { send: fetchAuthenticated, recoverOperator, origin },
      input,
      init,
    )
    const liveEventsObserver = options.liveEventsObserver
    connectionFiber = context.plugin(connectionContext => {
      modules.connection.installConnection(connectionContext, {
        interactions: 'answer',
        transport: {
          fetch: (input, init) => {
            const send = () => sendWithOperatorRecovery(
              { send: fetchOfficial, recoverOperator, origin },
              input,
              init,
            )
            return liveEventsObserver === undefined ? send() : liveEventsObserver.observeFetch(input, init, send)
          },
          createWebSocket: url => {
            const socket = createWebSocket(url)
            options.qualificationWebSocketObserver?.(url, socket)
            return liveEventsObserver === undefined ? socket : liveEventsObserver.observeWebSocket(url, socket)
          },
          streamBaseUrl: origin,
        },
      })
    })
    await connectionFiber
    options.signal?.throwIfAborted()

    gatewayFiber = context.plugin(modules.gateway)
    await gatewayFiber
    options.signal?.throwIfAborted()

    const installed = context.get('connection') as LocalTransportConnection | undefined
    if (installed === undefined) {
      throw new Error('local transport: the official Connection service did not install')
    }
    connection = installed
    if (process.env.SPLIT_PROCESS_CLIENT_FORCE_STARTUP_FATAL === '1') {
      // Qualification-only probe: exercise a fatal that arrives before the
      // startup wait returns. It must reject this startup exactly once.
      reportFatal(new LocalScopeError('HOST_IDENTITY_MISMATCH', 'local transport: qualification forced startup identity failure'))
    }
    let readyPromise: Promise<LocalClientTransport> | undefined

    const handle: InstalledLocalClientTransport = {
      connection: installed,
      status(): LocalTransportStatus {
        const state = installed.state.getSnapshot()
        const generation = installed.generation.getSnapshot()
        const transport: ConnectionState = state === 'disconnected'
          ? 'disconnected'
          : state === 'connected' && generation !== undefined
            ? 'connected'
            : 'connecting'
        return {
          transport,
          ...(transport === 'connected' && generation !== undefined
            ? { generationId: generation.id, hostHome: generation.host.home }
            : {}),
          activeWrappers: wrappers.size,
          liveSockets: sockets.size,
        }
      },
      async awaitReady(readyOptions: { readonly signal?: AbortSignal } = {}): Promise<LocalClientTransport> {
        readyPromise ??= (async () => {
          if (disposed) throw new Error('local transport: disposed before readiness')
          const startupLifetime = new AbortController()
          const aborted = (): void => { startupLifetime.abort(readyOptions.signal?.reason) }
          if (readyOptions.signal?.aborted === true) aborted()
          else readyOptions.signal?.addEventListener('abort', aborted, { once: true })
          const readySignal = readyOptions.signal === undefined
            ? AbortSignal.any([startupLifetime.signal, disposal.signal])
            : AbortSignal.any([startupLifetime.signal, disposal.signal, readyOptions.signal])
          try {
            await Promise.race([waitForFirstGeneration(installed, readySignal), fatal])
          } finally {
            readyOptions.signal?.removeEventListener('abort', aborted)
            startupLifetime.abort()
          }
          if (fatalError !== undefined) throw fatalError
          assertIdentityStillCurrent(scope, host.identity, dshAnchor)
          if (fatalError !== undefined) throw fatalError
          live = true
          return handle
        })()
        return await readyPromise
      },
      async authenticatedFetch(input: string | URL, init?: RequestInit): Promise<Response> {
        if (disposed || !live) {
          throw new Error('local transport: the authenticated fetch is unavailable before connection or after disposal')
        }
        if (fatalError !== undefined) throw fatalError
        // The generation gate: a rolled-over/absent generation means this
        // borrowed origin/Cookie pair no longer speaks for the current Host.
        if (installed.generation.getSnapshot() === undefined) {
          throw new LocalScopeError('HOST_UNRESPONSIVE', 'local transport: no current authenticated Host generation')
        }
        // The borrowed fetch speaks with the SAME operator Cookie as the live
        // connection: minting a second operator here would make this request
        // arrive as a different Peer than the one that owns the open
        // forwarded-event stream, and the Gateway refuses that Peer's answer
        // ("$events/result: Remote event result belongs to another Peer").
        // The connection's own re-admit is the ONLY Cookie rotation point (the
        // socket factory refreshes before every RE-open), so a reconnect
        // carries the new operator and this fetch simply follows it.
        if (disposed) throw new Error('local transport: the authenticated fetch is unavailable after disposal')
        if (fatalError !== undefined) throw fatalError
        return await sendAuthenticated(input, init)
      },
      dropWebSocketsForQualification(): void {
        for (const socket of [...sockets]) {
          if (socket.readyState < WebSocket.CLOSED) socket.terminate()
        }
      },
      async dispose(): Promise<void> {
        if (disposalPromise !== undefined) return await disposalPromise
        disposed = true
        disposalPromise = (async () => {
          const errors = await unwind()
          if (errors.length === 0) return
          const primary = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]))
          for (const secondary of errors.slice(1)) mergeCause(primary, secondary)
          ;(primary as Error & { cleanupFailed?: boolean }).cleanupFailed = true
          throw primary
        })()
        // A later caller awaiting the same disposal must not swallow the
        // unhandled-rejection contract of the first caller's race slot.
        disposalPromise.catch(() => {})
        return await disposalPromise
      },
    }
    return handle
  } catch (error) {
    const cleanupErrors = await unwind()
    const primary = error instanceof Error ? error : new Error(String(error))
    for (const cleanupError of cleanupErrors) mergeCause(primary, cleanupError)
    if (cleanupErrors.length > 0) (primary as Error & { cleanupFailed?: boolean }).cleanupFailed = true
    throw primary
  }
}

/**
 * Install the REMOTE transport over the same three official Node Client
 * halves. The local Host semantics stay in `installLocalTransportLocal` and are
 * untouched; this path:
 *
 * - resolves every logical URL against the canonical trailing-slash base URL
 *   (a reverse-proxy subpath such as `/ui/` is preserved and escapes refused);
 * - captures ONE immutable `RemoteCookieSource` snapshot per dispatch and
 *   attaches it to both the HTTP Cookie header and the WebSocket upgrade;
 * - never retries/replays: a CURRENT 401/403 is a synchronous fatal that
 *   closes all wrappers and terminates all sockets; a stale-revision or
 *   stale-generation failure only fails its own call;
 * - drains and terminates an unexpected WS upgrade response;
 * - verifies the `/api/pi-tui.remote-host` identity on first generation and
 *   fails closed when the instanceId drifts across reconnect.
 */
async function installRemoteTransport(
  context: Context,
  options: StartLocalTransportOptionsRemote,
): Promise<InstalledLocalClientTransport> {
  const { dshAnchor, diag } = options
  const base = canonicalRemoteBaseUrl(options.baseUrl)
  const cookieSource = options.cookieSource
  const expectedIdentity = options.expectedIdentity
  const audited = options.admission === 'audited'
  if (audited && expectedIdentity.schema !== 2) {
    throw new Error('remote transport: audited admission requires a schema-2 expected identity')
  }
  const modules = options.modulesOverride ?? await loadLocalTransportModules(dshAnchor)
  const waitPathname = new URL('api/session/wait', base).pathname
  const renewalPathname = new URL('api/piTuiRemoteAccess/getLoginUrl', base).pathname

  let disposed = false
  let disposalPromise: Promise<void> | undefined
  const disposal = new AbortController()
  let fatalReported = false
  let live = false
  let fatalError: unknown
  let rejectFatal: ((error: unknown) => void) | undefined
  const fatal = new Promise<never>((_, reject) => { rejectFatal = reject })
  fatal.catch(() => {})
  const sockets = new Set<RawSocket>()
  const wrappers = new Set<ConnectionWebSocketLike>()
  let connection: LocalTransportConnection | undefined
  let connectionEpoch = 0
  let observedGeneration: unknown
  let unsubscribeRemoteGeneration: (() => void) | undefined
  let unsubscribeCookieRevision: (() => void) | undefined
  let identityVerified = false
  let identityCheckSeq = 0
  let auditedRaw: ConnectionGeneration | undefined
  let auditedController: AbortController | undefined
  const auditedListeners = new Set<() => void>()
  interface AuditRecord {
    readonly attempt: number
    readonly raw: ConnectionGeneration
    readonly revision: number
    readonly controller: AbortController
  }
  let auditAttemptSeq = 0
  let auditInFlight: AuditRecord | undefined
  const auditTasks = new Set<Promise<void>>()

  const auditedSnapshot = (): ConnectionGeneration | undefined => {
    if (disposed || fatalReported || auditedRaw === undefined) return undefined
    const raw = connection?.generation.getSnapshot()
    if (raw === undefined || !Object.is(raw, auditedRaw)) return undefined
    return auditedRaw
  }
  const auditedGeneration: RemoteConnectionGenerationSource = {
    getSnapshot: auditedSnapshot,
    subscribe: listener => {
      auditedListeners.add(listener)
      return () => { auditedListeners.delete(listener) }
    },
  }
  const notifyAudited = (): void => {
    for (const listener of [...auditedListeners]) {
      try {
        listener()
      } catch (error) {
        diag.error('remote transport: audited generation listener failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  const waitForAuditedReady = (signal: AbortSignal): Promise<ConnectionGeneration> => {
    const current = auditedSnapshot()
    if (current !== undefined) return Promise.resolve(current)
    return new Promise<ConnectionGeneration>((resolve, reject) => {
      let settled = false
      let unsubscribe: (() => void) | undefined
      const cleanup = (): void => {
        settled = true
        unsubscribe?.()
        unsubscribe = undefined
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        if (settled) return
        cleanup()
        reject(signal.reason ?? new Error('remote transport: audited readiness wait aborted'))
      }
      const inspect = (): void => {
        if (settled || signal.aborted) return
        const generation = auditedSnapshot()
        if (generation === undefined) return
        cleanup()
        resolve(generation)
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      unsubscribe = auditedGeneration.subscribe(inspect)
      signal.addEventListener('abort', onAbort, { once: true })
      inspect()
    })
  }
  const invalidateAudited = (reason: string, notify: boolean): void => {
    let changed = false
    if (auditInFlight !== undefined) {
      const record = auditInFlight
      auditInFlight = undefined
      record.controller.abort(new Error(reason))
    }
    if (auditedRaw !== undefined) {
      auditedRaw = undefined
      changed = true
    }
    if (auditedController !== undefined) {
      const controller = auditedController
      auditedController = undefined
      controller.abort(new Error(reason))
    }
    if (notify && changed) notifyAudited()
  }

  const startAudit = (raw: ConnectionGeneration): void => {
    if (disposed || fatalReported) return
    if (auditInFlight !== undefined) {
      const previous = auditInFlight
      auditInFlight = undefined
      previous.controller.abort(new Error('remote transport: superseded identity audit'))
    }
    const attempt = ++auditAttemptSeq
    const snapshot = cookieSource.current()
    const controller = new AbortController()
    const record: AuditRecord = { attempt, raw, revision: snapshot.revision, controller }
    auditInFlight = record
    const restartForRevision = (): void => {
      if (disposed || fatalReported || auditInFlight !== record) return
      const rawNow = connection?.generation.getSnapshot()
      if (rawNow === undefined || !Object.is(rawNow, record.raw)) return
      startAudit(rawNow)
    }
    const isStale = (): boolean => disposed || fatalReported || auditInFlight !== record
      || !Object.is(connection?.generation.getSnapshot(), record.raw)
    const run = async (): Promise<void> => {
      const failed = (error: unknown): void => {
        if (isStale() || record.controller.signal.aborted) return
        if (snapshot.revision !== cookieSource.current().revision) {
          restartForRevision()
          return
        }
        reportFatal(error)
      }
      const revisionChanged = (): boolean => {
        if (isStale() || record.controller.signal.aborted) return false
        if (snapshot.revision === cookieSource.current().revision) return false
        restartForRevision()
        return true
      }
      let response: Response
      try {
        const url = new URL('api/pi-tui.remote-host', base)
        url.searchParams.set('schema', '2')
        const request: LocalRequestInit = {
          method: 'GET',
          headers: { accept: 'application/json', cookie: snapshot.cookie },
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.any([disposal.signal, record.controller.signal]),
        }
        response = await fetch(url, request)
      } catch (error) {
        if (isStale() || record.controller.signal.aborted) return
        if (revisionChanged()) return
        failed(new LocalScopeError('HOST_UNRESPONSIVE', 'remote transport: the Host identity probe request failed', error))
        return
      }
      if (isStale() || record.controller.signal.aborted || revisionChanged()) {
        try { await response.body?.cancel() } catch { /* body already consumed */ }
        return
      }
      if (response.status === 401 || response.status === 403) {
        try { await response.body?.cancel() } catch { /* body already consumed */ }
        if (!isStale() && !record.controller.signal.aborted
          && snapshot.revision === cookieSource.current().revision) {
          reportRemoteAuthFailure(response.status)
        }
        return
      }
      if (response.status !== 200) {
        const status = response.status
        try { await response.body?.cancel() } catch { /* body already consumed */ }
        failed(new LocalScopeError(
          'HOST_UNRESPONSIVE',
          `remote transport: the Host identity probe answered HTTP ${String(status)}`,
        ))
        return
      }
      let body: unknown
      try {
        body = await response.json() as unknown
      } catch (error) {
        failed(new LocalScopeError(
          'HOST_PROTOCOL_INCOMPATIBLE',
          'remote transport: the Host identity reply is not valid JSON',
          error,
        ))
        return
      }
      if (isStale() || record.controller.signal.aborted || revisionChanged()) return
      try {
        verifyPinnedRemoteIdentity(body, expectedIdentity, options.dshVersion, true)
      } catch (error) {
        failed(error)
        return
      }
      if (isStale() || record.controller.signal.aborted || revisionChanged()) return
      auditedRaw = record.raw
      auditedController = new AbortController()
      auditInFlight = undefined
      notifyAudited()
    }
    const task = run().catch((error: unknown) => {
      if (!disposed && !fatalReported) {
        diag.error('remote transport: identity audit task failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
    auditTasks.add(task)
    observeSettled(task, () => {
      auditTasks.delete(task)
      if (auditInFlight === record) auditInFlight = undefined
    })
  }

  const reportFatal = (error: unknown): void => {
    if (disposed || fatalReported) return
    fatalReported = true
    fatalError = error
    if (audited) {
      if (auditInFlight !== undefined) {
        const record = auditInFlight
        auditInFlight = undefined
        record.controller.abort(new Error('remote transport: identity audit invalidated by fatal'))
      }
      if (auditedRaw !== undefined) {
        auditedRaw = undefined
        notifyAudited()
      }
      const controller = auditedController
      auditedController = undefined
      controller?.abort(error instanceof Error ? error : new Error(String(error)))
    }
    // Synchronous close of every live handle, never waiting for the async
    // outer stop(): no later request or socket may slip through this window.
    for (const wrapper of [...wrappers]) {
      try { wrapper.close() } catch { /* isolated */ }
    }
    for (const socket of [...sockets]) {
      try { socket.terminate() } catch { /* isolated */ }
    }
    if (live) {
      options.onFatal?.(error)
      return
    }
    rejectFatal?.(error)
  }

  const reportRemoteAuthFailure = (status: 401 | 403): void => {
    if (disposed || fatalReported) return
    reportFatal(status === 401
      ? new RemoteAuthFailureError('expired', 401, 'remote transport: authentication expired — sign in again with --relogin')
      : new RemoteAuthFailureError('access-denied', 403, 'remote transport: access denied — this Host does not allow this client'))
  }

  const authDispatchIsCurrent = (revision: number, epochAtDispatch: number): boolean =>
    cookieSource.current().revision === revision && connectionEpoch === epochAtDispatch

  const fetchRemote = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    if (disposed || fatalReported) {
      throw fatalError ?? new Error('remote transport: the transport is disposed or has failed')
    }
    const url = resolveRemoteUrlUnderBase(base, input)
    const snapshot = cookieSource.current()
    const epochAtDispatch = connectionEpoch
    let requestInit = init
    if (audited) {
      const method = (init.method ?? 'GET').toUpperCase()
      if (method === 'POST' && url.pathname === renewalPathname && url.search === '' && url.hash === '') {
        if (auditedSnapshot() === undefined || auditedController === undefined) {
          throw new LocalScopeError(
            'HOST_UNRESPONSIVE',
            'remote transport: no audited Host generation is current for renewal',
          )
        }
        const signals: AbortSignal[] = [auditedController.signal]
        if (init.signal !== undefined && init.signal !== null) signals.push(init.signal)
        if (options.rootLifetime !== undefined) signals.push(options.rootLifetime)
        requestInit = { ...init, signal: AbortSignal.any(signals) }
      }
    }
    const headers = new Headers(requestInit.headers)
    headers.set('cookie', snapshot.cookie)
    const request: LocalRequestInit = { ...requestInit, headers, redirect: 'manual', cache: 'no-store' }
    const method = (request.method ?? 'GET').toUpperCase()
    const nativeWait = audited
      && method === 'POST'
      && url.pathname === waitPathname
      && url.search === ''
      && url.hash === ''
      && typeof request.body === 'string'
    let response: Response
    if (nativeWait) {
      response = await nodeHttpWait(url, request, 'remote')
    } else {
      response = await fetch(url, request)
    }
    if (response.status === 401 || response.status === 403) {
      if (request.signal?.aborted !== true
        && !disposed && !fatalReported
        && authDispatchIsCurrent(snapshot.revision, epochAtDispatch)) {
        reportRemoteAuthFailure(response.status)
      }
    }
    return response
  }

  const createWebSocket = (url: string): ConnectionWebSocketLike => {
    if (disposed || fatalReported) {
      return closedWebSocket(fatalError instanceof Error
        ? fatalError
        : new Error('remote transport: the transport is disposed or has failed'))
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('remote transport: refused a malformed WebSocket URL')
    }
    const expectedProtocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
    if (parsed.protocol !== expectedProtocol
      || parsed.username !== '' || parsed.password !== ''
      || parsed.hostname !== base.hostname || parsed.port !== base.port
      || !parsed.pathname.startsWith(base.pathname)) {
      throw new Error(`remote transport: refusing a WebSocket outside the authenticated base (${url})`)
    }
    const snapshot = cookieSource.current()
    const epochAtDispatch = connectionEpoch
    const wrapper = lazyWebSocket(async () => {
      const socket = new WebSocket(url, { headers: { Cookie: snapshot.cookie } }) as unknown as RawSocket
      ;(socket as unknown as { on(event: string, listener: (...args: unknown[]) => void): void }).on(
        'unexpected-response',
        (_request: unknown, response: unknown) => {
          const res = response as { statusCode?: number; resume?(): void }
          const status = res.statusCode
          const shouldFatal = (status === 401 || status === 403)
            && !disposed && !fatalReported
            && authDispatchIsCurrent(snapshot.revision, epochAtDispatch)
          try { res.resume?.() } catch { /* drain best-effort */ }
          try { socket.terminate() } catch { /* already closed */ }
          if (shouldFatal) reportRemoteAuthFailure(status as 401 | 403)
        },
      )
      return socket
    }, socket => {
      sockets.add(socket)
      socket.once('close', () => { sockets.delete(socket) })
    }, diag, () => { wrappers.delete(wrapper) })
    wrappers.add(wrapper)
    return wrapper
  }

  const readRemoteIdentity = async (signal?: AbortSignal): Promise<RemoteHostIdentity> => {
    const url = new URL('api/pi-tui.remote-host', base)
    url.searchParams.set('schema', '2')
    const response = await fetchRemote(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      try { await response.body?.cancel() } catch { /* body already consumed */ }
      throw new LocalScopeError(
        'HOST_IDENTITY_MISMATCH',
        `remote transport: the Host identity probe answered HTTP ${response.status}`,
      )
    }
    let body: unknown
    try {
      body = await response.json() as unknown
    } catch (error) {
      throw new LocalScopeError('HOST_PROTOCOL_INCOMPATIBLE', 'remote transport: the Host identity reply is not valid JSON', error)
    }
    return verifyPinnedRemoteIdentity(body, expectedIdentity, options.dshVersion, false)
  }

  const verifyRemoteIdentity = async (signal?: AbortSignal): Promise<void> => {
    await readRemoteIdentity(signal)
  }

  let typertFiber: Fiber | undefined
  let connectionFiber: Fiber | undefined
  let gatewayFiber: Fiber | undefined

  const unwind = async (): Promise<unknown[]> => {
    disposed = true
    disposal.abort(new Error('remote transport: disposed'))
    unsubscribeRemoteGeneration?.()
    unsubscribeRemoteGeneration = undefined
    unsubscribeCookieRevision?.()
    unsubscribeCookieRevision = undefined
    if (auditInFlight !== undefined) {
      const record = auditInFlight
      auditInFlight = undefined
      record.controller.abort(new Error('remote transport: disposed'))
    }
    if (auditedRaw !== undefined) auditedRaw = undefined
    const auditedAbort = auditedController
    auditedController = undefined
    auditedAbort?.abort(new Error('remote transport: disposed'))
    const errors: unknown[] = []
    for (const wrapper of wrappers) {
      try { wrapper.close() } catch (error) { errors.push(error) }
    }
    try { await closeRemainingSockets(sockets, diag) } catch (error) { errors.push(error) }
    for (const [label, fiber] of [
      ['gateway', gatewayFiber],
      ['connection', connectionFiber],
      ['typert', typertFiber],
    ] as const) {
      if (fiber === undefined) continue
      try { await disposeFiberWithinDeadline(fiber, label, diag) } catch (error) { errors.push(error) }
    }
    await Promise.allSettled([...auditTasks])
    return errors
  }

  try {
    options.signal?.throwIfAborted()
    typertFiber = context.plugin(modules.typert)
    await typertFiber
    options.signal?.throwIfAborted()

    connectionFiber = context.plugin(connectionContext => {
      modules.connection.installConnection(connectionContext, {
        interactions: 'answer',
        transport: {
          fetch: (input, init) => {
            const send = () => fetchRemote(input, init)
            return options.liveEventsObserver === undefined
              ? send()
              : options.liveEventsObserver.observeFetch(input, init, send)
          },
          createWebSocket: url => {
            const socket = createWebSocket(url)
            options.qualificationWebSocketObserver?.(url, socket)
            return options.liveEventsObserver === undefined
              ? socket
              : options.liveEventsObserver.observeWebSocket(url, socket)
          },
          streamBaseUrl: options.baseUrl,
        },
      })
    })
    await connectionFiber
    options.signal?.throwIfAborted()

    gatewayFiber = context.plugin(modules.gateway)
    await gatewayFiber
    options.signal?.throwIfAborted()

    const installed = context.get('connection') as LocalTransportConnection | undefined
    if (installed === undefined) throw new Error('remote transport: the official Connection service did not install')
    connection = installed
    observedGeneration = installed.generation.getSnapshot()
    unsubscribeRemoteGeneration = installed.generation.subscribe(() => {
      const next = installed.generation.getSnapshot()
      if (Object.is(next, observedGeneration)) return
      observedGeneration = next
      if (audited) {
        if (next !== undefined) connectionEpoch += 1
        invalidateAudited(
          next === undefined
            ? 'remote transport: raw generation lost'
            : 'remote transport: raw generation replaced',
          true,
        )
        if (next !== undefined) startAudit(next)
        return
      }
      if (next === undefined) return
      if (!identityVerified) return
      // Only a NEW CONNECTED generation after initial verification invalidates
      // prior dispatch fences: a plain disconnect must not silently swallow a
      // CURRENT 401/403 that is still answering an in-flight request.
      connectionEpoch += 1
      const seq = ++identityCheckSeq
      void (async () => { // allowlist: identity verify on reconnect — every rejection is caught and routed to reportFatal, never unhandled
        try {
          await verifyRemoteIdentity()
          if (seq !== identityCheckSeq) return
        } catch (error) {
          if (disposed || seq !== identityCheckSeq) return
          reportFatal(error instanceof Error ? error : new Error(String(error)))
        }
      })()
    })
    if (audited) {
      if (typeof cookieSource.subscribe === 'function') {
        unsubscribeCookieRevision = cookieSource.subscribe(() => {
          if (disposed || fatalReported || auditedRaw !== undefined) return
          const rawNow = installed.generation.getSnapshot()
          if (rawNow === undefined) return
          if (auditInFlight === undefined || !Object.is(auditInFlight.raw, rawNow)) {
            startAudit(rawNow)
          } else if (auditInFlight.revision !== cookieSource.current().revision) {
            startAudit(rawNow)
          }
        })
      }
      const initialRaw = installed.generation.getSnapshot()
      if (initialRaw !== undefined) startAudit(initialRaw)
    }

    let readyPromise: Promise<LocalClientTransport> | undefined
    const handle: InstalledLocalClientTransport = {
      connection: installed,
      ...(audited ? { auditedGeneration } : {}),
      status(): LocalTransportStatus {
        const state = installed.state.getSnapshot()
        if (audited) {
          const currentAudited = auditedSnapshot()
          if (state === 'disconnected') {
            return { transport: 'disconnected', activeWrappers: wrappers.size, liveSockets: sockets.size }
          }
          if (state === 'connected' && currentAudited !== undefined) {
            return {
              transport: 'connected',
              generationId: currentAudited.id,
              hostHome: currentAudited.host.home,
              activeWrappers: wrappers.size,
              liveSockets: sockets.size,
            }
          }
          return { transport: 'connecting', activeWrappers: wrappers.size, liveSockets: sockets.size }
        }
        const generation = installed.generation.getSnapshot()
        const transport: ConnectionState = state === 'disconnected'
          ? 'disconnected'
          : state === 'connected' && generation !== undefined
            ? 'connected'
            : 'connecting'
        return {
          transport,
          ...(transport === 'connected' && generation !== undefined
            ? { generationId: generation.id, hostHome: generation.host.home }
            : {}),
          activeWrappers: wrappers.size,
          liveSockets: sockets.size,
        }
      },
      async awaitReady(readyOptions: { readonly signal?: AbortSignal } = {}): Promise<LocalClientTransport> {
        readyPromise ??= (async () => {
          if (disposed) throw new Error('remote transport: disposed before readiness')
          const startupLifetime = new AbortController()
          const aborted = (): void => { startupLifetime.abort(readyOptions.signal?.reason) }
          if (readyOptions.signal?.aborted === true) aborted()
          else readyOptions.signal?.addEventListener('abort', aborted, { once: true })
          const readySignal = readyOptions.signal === undefined
            ? AbortSignal.any([startupLifetime.signal, disposal.signal])
            : AbortSignal.any([startupLifetime.signal, disposal.signal, readyOptions.signal])
          try {
            if (audited) {
              await Promise.race([waitForAuditedReady(readySignal), fatal])
            } else {
              for (;;) {
                await Promise.race([waitForFirstGeneration(installed, readySignal), fatal])
                const raw = installed.generation.getSnapshot()
                if (raw === undefined) continue
                try {
                  await verifyRemoteIdentity(readySignal)
                } catch (error) {
                  if (readySignal.aborted) throw error
                  reportFatal(error)
                  throw fatalError ?? error
                }
                if (fatalError !== undefined) throw fatalError
                if (Object.is(installed.generation.getSnapshot(), raw)) break
              }
            }
            if (fatalError !== undefined) throw fatalError
            identityVerified = true
            live = true
            return handle
          } finally {
            readyOptions.signal?.removeEventListener('abort', aborted)
            startupLifetime.abort()
          }
        })()
        return await readyPromise
      },
      async authenticatedFetch(input: string | URL, init?: RequestInit): Promise<Response> {
        if (disposed || !live) {
          throw new Error('remote transport: the authenticated fetch is unavailable before connection or after disposal')
        }
        if (fatalError !== undefined) throw fatalError
        if (audited) {
          const current = auditedSnapshot()
          if (current === undefined || auditedController === undefined) {
            throw new LocalScopeError('HOST_UNRESPONSIVE', 'remote transport: no current audited Host generation')
          }
          const signals: AbortSignal[] = [auditedController.signal]
          if (init?.signal !== undefined && init.signal !== null) signals.push(init.signal)
          if (options.rootLifetime !== undefined) signals.push(options.rootLifetime)
          if (!Object.is(auditedSnapshot(), current)) {
            throw new LocalScopeError('HOST_UNRESPONSIVE', 'remote transport: the audited Host generation changed')
          }
          return await fetchRemote(input, { ...init, signal: AbortSignal.any(signals) })
        }
        if (installed.generation.getSnapshot() === undefined) {
          throw new LocalScopeError('HOST_UNRESPONSIVE', 'remote transport: no current authenticated Host generation')
        }
        return await fetchRemote(input, init)
      },
      dropWebSocketsForQualification(): void {
        for (const socket of [...sockets]) {
          if (socket.readyState < WebSocket.CLOSED) socket.terminate()
        }
      },
      async dispose(): Promise<void> {
        if (disposalPromise !== undefined) return await disposalPromise
        disposed = true
        disposalPromise = (async () => {
          const errors = await unwind()
          if (errors.length === 0) return
          const primary = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]))
          for (const secondary of errors.slice(1)) mergeCause(primary, secondary)
          ;(primary as Error & { cleanupFailed?: boolean }).cleanupFailed = true
          throw primary
        })()
        disposalPromise.catch(() => {})
        return await disposalPromise
      },
    }
    return handle
  } catch (error) {
    const cleanupErrors = await unwind()
    const primary = error instanceof Error ? error : new Error(String(error))
    for (const cleanupError of cleanupErrors) mergeCause(primary, cleanupError)
    if (cleanupErrors.length > 0) (primary as Error & { cleanupFailed?: boolean }).cleanupFailed = true
    throw primary
  }
}

/**
 * Wait for the installed transport's first real generation and identity audit.
 * The official Gateway may only start after the interaction-owner Loader gate
 * has been released; this is the caller's second startup stage.
 */
export async function awaitLocalTransportReady(
  transport: InstalledLocalClientTransport,
  options: { readonly signal?: AbortSignal } = {},
): Promise<LocalClientTransport> {
  return await transport.awaitReady(options)
}

/**
 * The frozen B1/qualification convenience wrapper: install the official
 * transport and immediately await its first generation. The staged surface
 * composition uses {@link installLocalTransport} + {@link awaitLocalTransportReady}
 * so the Domain prerequisites and interaction listeners exist first.
 */
export async function startLocalTransport(
  context: Context,
  options: StartLocalTransportOptions,
): Promise<LocalClientTransport> {
  const installed = await installLocalTransport(context, options)
  try {
    return await awaitLocalTransportReady(installed, options.signal === undefined ? {} : { signal: options.signal })
  } catch (error) {
    // The caller assigns this transport only after the wrapper resolves. A
    // readiness/fatal/identity failure therefore still belongs to THIS
    // function: release the installed carrier and fibers here, preserving the
    // original failure and attaching cleanup failures to its cause chain.
    const cleanupErrors: unknown[] = []
    try { await installed.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    const primary = error instanceof Error ? error : new Error(String(error))
    for (const cleanupError of cleanupErrors) mergeCause(primary, cleanupError)
    if (cleanupErrors.length > 0) (primary as Error & { cleanupFailed?: boolean }).cleanupFailed = true
    throw primary
  }
}
