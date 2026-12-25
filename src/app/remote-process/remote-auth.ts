/**
 * Interactive remote TUI authentication and background credential renewal.
 *
 * This module owns the ONE in-memory Cookie authority (`RemoteCookieAuthority`
 * implements PR-1B's read-only `RemoteCookieSource`) and the `< 15 day`
 * single-flight renewal controller. The persistent cache lives in
 * `remote-credential-store.ts`; network waits never hold its file lock.
 *
 * The interactive prompt reads credentials in non-echo raw TTY mode, clears
 * the prompt line and restores the terminal on success, Ctrl+C, SIGTERM and
 * failure. A login link must belong to the target base URL's exact origin and
 * entry path before any token exchange is sent. Set-Cookie parsing accepts
 * multiple headers, ignores deletion cookies, persists `Max-Age`/`Expires`
 * lifetimes and never requires the `Secure` attribute.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote-process/remote-auth
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import {
  isLoopbackHostname,
} from '../../runtime/remote/network-policy.ts'
import {
  parseLocalRemoteHostIdentity,
  type LocalRemoteHostIdentity,
} from './local-remote-host-route.ts'
import { readInstalledDshVersion } from './local-scope.ts'
import {
  RemoteAuthFailureError,
  type RemoteCookieSnapshot,
  type RemoteCookieSource,
} from './local-transport.ts'
import {
  canonicalRemoteBaseUrl,
  createRemoteCredentialStore,
  type RemoteCredentialFields,
  type RemoteCredentialStore,
} from './remote-credential-store.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
} from '../../runtime/remote/session-reader-remote.ts'
import type { RemoteResultLike } from '../../runtime/remote/session-writer-remote.ts'

export { RemoteAuthFailureError } from './local-transport.ts'
export type { RemoteCookieSnapshot, RemoteCookieSource } from './local-transport.ts'

/** Node's maximum single `setTimeout` delay (2^31 - 1 ms). */
const MAX_TIMER_DELAY_MS = 2_147_483_647
/** Default network timeout for one background renewal exchange. */
const DEFAULT_RENEWAL_TIMEOUT_MS = 10_000
const PROMPT_CLEAR_LINE = '\r\x1b[2K'
const PROMPT_TEXT = 'Paste the Host login link or token (input hidden): '
const MAX_TOKEN_CHARS = 16 * 1024

const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

type RemoteFetchInit = RequestInit & { readonly cache?: 'no-store' }

/** The controlled failure of an interactive remote login. */
export class RemoteLoginError extends Error {
  readonly code: string

  constructor(message: string, code = 'REMOTE_LOGIN_FAILED') {
    super(message)
    this.name = 'RemoteLoginError'
    this.code = code
  }
}

/** The user cancelled interactive credential input (Ctrl+C or termination). */
export class RemoteLoginCancelledError extends RemoteLoginError {
  constructor(message = 'remote login cancelled') {
    super(message, 'REMOTE_LOGIN_CANCELLED')
    this.name = 'RemoteLoginCancelledError'
  }
}

/** The pasted credential is malformed or does not belong to the target Host. */
export class RemoteCredentialInputError extends RemoteLoginError {
  constructor(message: string) {
    super(message, 'REMOTE_CREDENTIAL_INPUT_INVALID')
    this.name = 'RemoteCredentialInputError'
  }
}

/** The installed DSH runtime version this Client requires the Host to match. */
export interface RemoteIdentityExpectation {
  readonly dshVersion: string
}

/** A structural non-echo TTY input accepted by the interactive prompt. */
export interface HiddenTtyInput {
  readonly isTTY?: boolean
  readonly isRaw?: boolean
  setRawMode?(mode: boolean): unknown
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
  pause(): unknown
  resume?(): unknown
}

/** A structural output sink for prompts and warnings. */
export interface RemoteTextSink {
  write(text: string): unknown
}

/**
 * The plaintext non-loopback HTTP warning shown on the login prompt. The text
 * is deliberately color-free and actionable; it never includes a token.
 */
export function remotePlaintextHttpWarning(baseUrl: string | URL): string | undefined {
  let url: URL
  try {
    url = baseUrl instanceof URL ? baseUrl : new URL(baseUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' || isLoopbackHostname(url.hostname)) return undefined
  return `Warning: this remote connection uses plaintext HTTP to ${url.host} (not loopback); login links, tokens and cookies can be observed on the network. Put the Host behind an HTTPS reverse proxy, Tailscale Serve, or a tunnel.`
}

/** Redact credential carriers and URLs from warning/diagnostic text. */
export function sanitizeRemoteAuthText(text: string): string {
  return text
    .replace(/\b(Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]*/giu, '$1: <redacted>')
    .replace(/https?:\/\/[^\s'"]+/giu, '<url>')
    .replace(/([?&](?:token|cookie|access_token)=)[^&#\s]+/giu, '$1<redacted>')
}

function safeText(value: unknown): string {
  return sanitizeRemoteAuthText(safeErrorMessage(value)).replace(/[\r\n]+/gu, ' ').trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cancelledOrLoginError(error: unknown, fallback: string): Error {
  if (error instanceof RemoteLoginError || error instanceof RemoteAuthFailureError) return error
  return new RemoteLoginError(fallback)
}

function authFailureFor(status: 401 | 403, context: string): RemoteAuthFailureError {
  if (status === 401) {
    return new RemoteAuthFailureError(
      'expired',
      401,
      `remote authentication expired (HTTP 401) during ${context}; run with --relogin to sign in again`,
    )
  }
  return new RemoteAuthFailureError(
    'access-denied',
    403,
    `remote access denied (HTTP 403) during ${context}; check trustedHosts, the Host binding and Origin trust fence or access permissions, then retry with --relogin`,
  )
}

/**
 * Validate one non-echo response line into a token. A pasted login URL must
 * belong to the exact target origin and entry path and carry exactly one
 * non-empty `token` query parameter; a bare token is accepted.
 */
export function parseRemoteCredentialInput(input: string, baseUrl: string): { readonly token: string } {
  const base = new URL(canonicalRemoteBaseUrl(baseUrl))
  const trimmed = input.trim()
  if (trimmed === '') {
    throw new RemoteCredentialInputError('no login link or token was provided')
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new RemoteCredentialInputError('the pasted credential contains control characters')
  }
  if (/^https?:\/\//iu.test(trimmed) || trimmed.includes('://')) {
    if (!/^https?:\/\//iu.test(trimmed)) {
      throw new RemoteCredentialInputError('the pasted credential is not an http(s) login link')
    }
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new RemoteCredentialInputError('the pasted login link is malformed')
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username !== ''
      || parsed.password !== ''
      || parsed.hash !== ''
      || parsed.origin !== base.origin
      || parsed.pathname !== base.pathname) {
      throw new RemoteCredentialInputError(
        'the pasted login link does not belong to the target Host URL; nothing was sent',
      )
    }
    const keys = [...parsed.searchParams.keys()]
    const tokens = parsed.searchParams.getAll('token')
    if (keys.length !== 1 || keys[0] !== 'token' || tokens.length !== 1) {
      throw new RemoteCredentialInputError(
        'the pasted login link must carry exactly one token parameter; nothing was sent',
      )
    }
    const token = tokens[0] ?? ''
    if (token === '' || token.length > MAX_TOKEN_CHARS || /[\s\u0000-\u001f\u007f]/u.test(token)) {
      throw new RemoteCredentialInputError('the pasted login link token is malformed; nothing was sent')
    }
    return { token }
  }
  if (/\s/u.test(trimmed) || trimmed.length > MAX_TOKEN_CHARS) {
    throw new RemoteCredentialInputError('the pasted token is malformed; nothing was sent')
  }
  return { token: trimmed }
}

/**
 * Validate the login-link URL returned by the Host renewal provider: same
 * origin, under the canonical base path, and exactly one `token` parameter.
 */
export function parseRenewalLoginUrl(returnedUrl: unknown, baseUrl: string): { readonly url: string; readonly token: string } {
  const base = new URL(canonicalRemoteBaseUrl(baseUrl))
  if (typeof returnedUrl !== 'string' || returnedUrl === '' || /[\u0000-\u0020\u007f]/u.test(returnedUrl)) {
    throw new RemoteLoginError('the Host returned a malformed renewal URL')
  }
  let parsed: URL
  try {
    parsed = new URL(returnedUrl)
  } catch {
    throw new RemoteLoginError('the Host returned a malformed renewal URL')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.hash !== ''
    || parsed.origin !== base.origin
    || !parsed.pathname.startsWith(base.pathname)) {
    throw new RemoteLoginError('the Host returned a renewal URL outside the authenticated base')
  }
  const keys = [...parsed.searchParams.keys()]
  const tokens = parsed.searchParams.getAll('token')
  if (keys.length !== 1 || keys[0] !== 'token' || tokens.length !== 1) {
    throw new RemoteLoginError('the Host returned a renewal URL without exactly one token parameter')
  }
  const token = tokens[0] ?? ''
  if (token === '' || token.length > MAX_TOKEN_CHARS || /[\s\u0000-\u001f\u007f]/u.test(token)) {
    throw new RemoteLoginError('the Host returned a renewal URL with a malformed token')
  }
  return { url: parsed.href, token }
}

function hasNoStore(headers: Headers): boolean {
  const value = headers.get('cache-control')
  if (value === null) return false
  return value.split(',').some(token => token.trim().toLowerCase() === 'no-store')
}

/**
 * Parse the minted login cookie from response headers. Multiple Set-Cookie
 * headers are accepted; empty values and `Max-Age=0`/negative deletions are
 * skipped. `Secure` is never required. The chosen cookie is the first valid
 * persistent cookie with a positive lifetime.
 */
export function extractRemoteLoginCookie(
  headers: Headers,
  nowMs: number = Date.now(),
): RemoteCredentialFields | undefined {
  let setCookies: readonly string[]
  try {
    setCookies = headers.getSetCookie()
  } catch {
    return undefined
  }
  for (const header of setCookies) {
    const parts = header.split(';')
    const pair = (parts[0] ?? '').trim()
    const at = pair.indexOf('=')
    if (at <= 0) continue
    const name = pair.slice(0, at).trim()
    const value = pair.slice(at + 1).trim()
    if (name === '' || value === '' || /[\u0000-\u001f\u007f;]/u.test(name + value)) continue
    if (/[=;]/u.test(name) || /\s/u.test(name)) continue
    let maxAgeSeconds: number | undefined
    let expiresMs: number | undefined
    let deletion = false
    for (const rawAttribute of parts.slice(1)) {
      const attribute = rawAttribute.trim()
      const eq = attribute.indexOf('=')
      const key = (eq === -1 ? attribute : attribute.slice(0, eq)).trim().toLowerCase()
      const rawValue = eq === -1 ? '' : attribute.slice(eq + 1).trim()
      if (key === 'max-age') {
        if (!/^[+-]?\d+$/u.test(rawValue)) {
          deletion = true
          break
        }
        const seconds = Number(rawValue)
        if (!Number.isSafeInteger(seconds) || seconds <= 0) {
          deletion = true
          break
        }
        maxAgeSeconds = seconds
      } else if (key === 'expires') {
        const parsed = Date.parse(rawValue)
        if (Number.isFinite(parsed)) expiresMs = parsed
      }
    }
    if (deletion) continue
    let expiresAtMs: number
    let maxAgeMs: number
    if (maxAgeSeconds !== undefined) {
      maxAgeMs = maxAgeSeconds * 1000
      if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) continue
      expiresAtMs = nowMs + maxAgeMs
    } else if (expiresMs !== undefined) {
      expiresAtMs = expiresMs
      maxAgeMs = expiresAtMs - nowMs
      if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) continue
    } else {
      continue
    }
    return {
      cookie: `${name}=${value}`,
      expiresAtMs,
      maxAgeMs,
      updatedAtMs: nowMs,
    }
  }
  return undefined
}

/** Validate one strict Host identity reply against the Client's DSH version. */
export function validateRemoteHostIdentity(
  value: unknown,
  expectedDshVersion: string,
): LocalRemoteHostIdentity {
  let identity: LocalRemoteHostIdentity
  try {
    identity = parseLocalRemoteHostIdentity(value)
  } catch {
    throw new RemoteLoginError('the Host identity reply is malformed or incompatible')
  }
  if (identity.dshVersion !== expectedDshVersion) {
    throw new RemoteLoginError('the Host DSH runtime version does not match this Client')
  }
  return identity
}

/**
 * Read one line from a non-echo raw TTY. The prompt line is cleared when the
 * read ends and the terminal's previous raw mode is restored on every path.
 */
export function readHiddenTerminalLine(options: {
  readonly stdin?: HiddenTtyInput
  readonly stderr?: RemoteTextSink
  readonly signal?: AbortSignal
  readonly prompt: string
}): Promise<string> {
  const stdin = (options.stdin ?? process.stdin) as unknown as HiddenTtyInput
  const stderr = options.stderr ?? process.stderr
  if (stdin.isTTY !== true || typeof stdin.setRawMode !== 'function') {
    return Promise.reject(new RemoteLoginError('interactive remote login requires a TTY on stdin'))
  }
  if (options.signal?.aborted === true) {
    return Promise.reject(new RemoteLoginCancelledError())
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false
    const setRawMode = stdin.setRawMode
    let previousRaw: boolean = stdin.isRaw === true
    let line = ''
    let cleaned = false
    const onData = (chunk: unknown): void => {
      if (settled) return
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      for (const character of text) {
        if (character === '\u0003') {
          finishReject(new RemoteLoginCancelledError())
          return
        }
        if (character === '\r' || character === '\n') {
          finishResolve(line)
          return
        }
        if (character === '\u007f' || character === '\b') {
          line = line.slice(0, -1)
          continue
        }
        if (character === '\u0015') {
          line = ''
          continue
        }
        if (character < ' ') continue
        line += character
      }
    }
    const onAbort = (): void => { finishReject(new RemoteLoginCancelledError()) }
    const onEnd = (): void => { finishReject(new RemoteLoginCancelledError()) }
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      stdin.removeListener('data', onData)
      stdin.removeListener('error', onEnd)
      stdin.removeListener('end', onEnd)
      stdin.removeListener('close', onEnd)
      options.signal?.removeEventListener('abort', onAbort)
      try { stderr.write(PROMPT_CLEAR_LINE) } catch { /* terminal cleanup is best-effort */ }
      try { setRawMode?.call(stdin, previousRaw) } catch { /* terminal cleanup is best-effort */ }
      try { stdin.pause() } catch { /* terminal cleanup is best-effort */ }
    }
    const finishResolve = (value: string): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    try {
      setRawMode!.call(stdin, true)
    } catch {
      finishReject(new RemoteLoginError('interactive remote login could not disable terminal echo'))
      return
    }
    stdin.on('data', onData)
    stdin.on('error', onEnd)
    stdin.on('end', onEnd)
    stdin.on('close', onEnd)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      stderr.write(options.prompt)
      if (typeof stdin.resume === 'function') stdin.resume()
    } catch {
      finishReject(new RemoteLoginError('interactive remote login could not write the prompt'))
    }
  })
}

/** Prompt for one remote login credential with the plaintext HTTP warning. */
export async function promptRemoteLoginCredential(options: {
  readonly baseUrl: string
  readonly stdin?: HiddenTtyInput
  readonly stderr?: RemoteTextSink
  readonly signal?: AbortSignal
}): Promise<{ readonly token: string }> {
  const stderr = options.stderr ?? process.stderr
  const warning = remotePlaintextHttpWarning(options.baseUrl)
  if (warning !== undefined) {
    try { stderr.write(`${warning}\n`) } catch { /* prompt write failure is handled below */ }
  }
  const line = await readHiddenTerminalLine({
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    stderr,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    prompt: PROMPT_TEXT,
  })
  return parseRemoteCredentialInput(line, options.baseUrl)
}

/** One immutable in-memory Cookie authority implementing `RemoteCookieSource`. */
export interface RemoteCookieMemoryState {
  readonly cookie: string
  readonly revision: number
  readonly expiresAtMs: number
  readonly maxAgeMs: number
  readonly updatedAtMs: number
}

/**
 * The ONE in-memory Cookie authority of this Client process. Transport reads
 * `current()` once per dispatch; renewal advances this authority atomically
 * only after checking the session is still current.
 */
export class RemoteCookieAuthority implements RemoteCookieSource {
  private cookie: string
  private revision: number
  private expiresAtMs: number
  private maxAgeMs: number
  private updatedAtMs: number
  private snapshot: Readonly<RemoteCookieSnapshot>

  constructor(initial: RemoteCredentialFields, revision = 1) {
    this.cookie = initial.cookie
    this.revision = revision
    this.expiresAtMs = initial.expiresAtMs
    this.maxAgeMs = initial.maxAgeMs
    this.updatedAtMs = initial.updatedAtMs
    this.snapshot = Object.freeze({ cookie: this.cookie, revision: this.revision })
  }

  current(): RemoteCookieSnapshot {
    return this.snapshot
  }

  inspect(): RemoteCookieMemoryState {
    return Object.freeze({
      cookie: this.cookie,
      revision: this.revision,
      expiresAtMs: this.expiresAtMs,
      maxAgeMs: this.maxAgeMs,
      updatedAtMs: this.updatedAtMs,
    })
  }

  matches(revision: number): boolean {
    return this.revision === revision
  }

  /** Atomically advance the memory authority; returns the new revision state. */
  advance(next: {
    readonly cookie: string
    readonly expiresAtMs: number
    readonly maxAgeMs: number
    readonly updatedAtMs?: number
  }): RemoteCookieMemoryState {
    this.cookie = next.cookie
    this.revision += 1
    this.expiresAtMs = next.expiresAtMs
    this.maxAgeMs = next.maxAgeMs
    this.updatedAtMs = next.updatedAtMs ?? Date.now()
    this.snapshot = Object.freeze({ cookie: this.cookie, revision: this.revision })
    return this.inspect()
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try { await response.body?.cancel() } catch { /* body already consumed/closed */ }
}

interface IdentityProbeResult {
  readonly kind: 'ok'
  readonly identity: LocalRemoteHostIdentity
}

async function probeRemoteIdentity(options: {
  readonly baseUrl: string
  readonly cookie: string | undefined
  readonly dshVersion: string
  readonly fetchImpl: typeof fetch
  readonly signal?: AbortSignal
  readonly context: string
}): Promise<{ readonly kind: 'ok'; readonly identity: LocalRemoteHostIdentity } | { readonly kind: 'expired' | 'denied' }> {
  const url = new URL('api/pi-tui.remote-host', options.baseUrl)
  let response: Response
  try {
    const init: RemoteFetchInit = {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      },
      redirect: 'manual',
      cache: 'no-store',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
    response = await options.fetchImpl(url, init)
  } catch (error) {
    if (options.signal?.aborted === true) throw new RemoteLoginCancelledError()
    throw cancelledOrLoginError(error, `could not reach the remote Host during ${options.context}`)
  }
  if (response.status === 401) {
    await cancelResponseBody(response)
    return { kind: 'expired' }
  }
  if (response.status === 403) {
    await cancelResponseBody(response)
    return { kind: 'denied' }
  }
  if (response.status !== 200) {
    const status = response.status
    await cancelResponseBody(response)
    throw new RemoteLoginError(`the remote Host identity probe failed (HTTP ${String(status)})`)
  }
  let body: unknown
  try {
    body = await response.json() as unknown
  } catch {
    throw new RemoteLoginError('the remote Host identity reply is not valid JSON')
  }
  return { kind: 'ok', identity: validateRemoteHostIdentity(body, options.dshVersion) }
}

async function exchangeRemoteLogin(options: {
  readonly baseUrl: string
  readonly token: string
  readonly fetchImpl: typeof fetch
  readonly signal?: AbortSignal
  readonly now: () => number
}): Promise<RemoteCredentialFields> {
  const url = new URL(options.baseUrl)
  url.searchParams.set('token', options.token)
  let response: Response
  try {
    const init: RemoteFetchInit = {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      headers: { accept: 'text/html' },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
    response = await options.fetchImpl(url, init)
  } catch {
    if (options.signal?.aborted === true) throw new RemoteLoginCancelledError()
    throw new RemoteLoginError('the remote login exchange request failed')
  }
  if (response.status === 401 || response.status === 403) {
    await cancelResponseBody(response)
    throw authFailureFor(response.status, 'login exchange')
  }
  if (response.status !== 303) {
    const status = response.status
    await cancelResponseBody(response)
    throw new RemoteLoginError(`the remote login exchange failed (HTTP ${String(status)})`)
  }
  const noStore = hasNoStore(response.headers)
  const nowMs = options.now()
  const fields = extractRemoteLoginCookie(response.headers, nowMs)
  await cancelResponseBody(response)
  if (!noStore) {
    throw new RemoteLoginError('the remote login exchange response did not declare cache-control: no-store')
  }
  if (fields === undefined) {
    throw new RemoteLoginError('the remote login exchange did not return a valid persistent login cookie')
  }
  return fields
}

/** One live renewal schedule; dispose cancels its timer and in-flight wait. */
export interface RemoteRenewalController {
  /** Begin (idempotently) scheduling the background renewal timer. */
  start(): void
  /** Cancel the timer and in-flight renewal; never reopens or mutates memory. */
  dispose(): Promise<void>
}

/** The mutable cache-revision ownership this Client process holds. */
export interface RemoteRenewalCacheState {
  ownedRevision: string | undefined
}

export interface RemoteRenewalControllerOptions {
  readonly baseUrl: string
  readonly store: RemoteCredentialStore
  readonly cookieSource: RemoteCookieAuthority
  readonly getLoginUrl: (request: { readonly baseUrl: string }) => Promise<RemoteResultLike<{ readonly url: string }>>
  readonly generation: RemoteConnectionGenerationSource
  readonly onAuthFailure: (error: RemoteAuthFailureError) => void
  readonly state: RemoteRenewalCacheState
  readonly diag?: Diag
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
}

type RenewalOutcome = 'renewed' | 'auth-failed' | 'stale' | 'failed'

interface InflightRenewal {
  readonly generation: RemoteConnectionGeneration
  readonly memoryRevision: number
  readonly ownedRevision: string | undefined
  readonly controller: AbortController
  promise?: Promise<void>
}

/**
 * Create the ONE `< 15 day` background renewal controller. Its root timer is
 * a single one-shot timer at `expiresAtMs - maxAgeMs / 2`; lifetimes above
 * 49 days are segmented at the 32-bit timer ceiling so a segment wake never
 * renews early. Renewal is single-flight and every memory/cache update is
 * fenced on the captured generation and Cookie revision.
 */
export function createRemoteRenewalController(
  options: RemoteRenewalControllerOptions,
): RemoteRenewalController {
  const baseUrl = canonicalRemoteBaseUrl(options.baseUrl)
  const store = options.store
  const authority = options.cookieSource
  const generation = options.generation
  const diag = options.diag ?? QUIET_DIAG
  const now = options.now ?? (() => Date.now())
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_RENEWAL_TIMEOUT_MS
  const state = options.state
  const lifetime = options.signal
  let disposed = false
  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribeGeneration: (() => void) | undefined
  let onLifetimeAbort: (() => void) | undefined
  let inflight: InflightRenewal | undefined
  let lastGeneration: RemoteConnectionGeneration | undefined

  const warnSanitized = (message: string): void => {
    const sanitized = sanitizeRemoteAuthText(message)
    try { diag.warn('remote auth: background credential renewal', { message: sanitized }) } catch { /* diagnostics never throw */ }
  }
  const warnCacheNotSaved = (): void => {
    warnSanitized('the renewed credential was not saved to the local cache (the cached entry changed or is no longer owned by this process); this session continues in memory')
  }

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const renewAtOf = (memory: RemoteCookieMemoryState): number => memory.expiresAtMs - memory.maxAgeMs / 2

  const scheduleFromMemory = (): void => {
    clearTimer()
    if (disposed || !started || inflight !== undefined) return
    if (generation.getSnapshot() === undefined) return
    const memory = authority.inspect()
    const remaining = renewAtOf(memory) - now()
    const delay = Math.min(Math.max(remaining, 0), MAX_TIMER_DELAY_MS)
    timer = setTimeout(onTimer, delay)
    timer.unref?.()
  }

  const performRenewal = async (
    record: InflightRenewal,
    memory: RemoteCookieMemoryState,
  ): Promise<RenewalOutcome> => {
    const isCurrent = (): boolean => !disposed
      && !record.controller.signal.aborted
      && Object.is(generation.getSnapshot(), record.generation)
      && authority.matches(record.memoryRevision)
    if (!isCurrent()) return 'stale'
    let loginResult: RemoteResultLike<{ readonly url: string }>
    try {
      loginResult = await options.getLoginUrl({ baseUrl })
    } catch {
      if (!isCurrent()) return 'stale'
      warnSanitized('the Host login-link provider refused the renewal request')
      return 'failed'
    }
    if (!isCurrent()) return 'stale'
    if (!isRecord(loginResult) || loginResult.ok !== true || !isRecord(loginResult.value) || typeof loginResult.value.url !== 'string') {
      warnSanitized('the Host renewal response did not contain a usable login URL')
      return 'failed'
    }
    let renewalUrl: string
    try {
      renewalUrl = parseRenewalLoginUrl(loginResult.value.url, baseUrl).url
    } catch (error) {
      if (!isCurrent()) return 'stale'
      warnSanitized(error instanceof Error ? error.message : 'the Host returned an invalid renewal URL')
      return 'failed'
    }
    if (!isCurrent()) return 'stale'
    const requestController = new AbortController()
    const abortFromRecord = (): void => { requestController.abort(record.controller.signal.reason) }
    record.controller.signal.addEventListener('abort', abortFromRecord, { once: true })
    if (record.controller.signal.aborted) requestController.abort(record.controller.signal.reason)
    const timeout = setTimeout(() => {
      requestController.abort(new Error('remote credential renewal timed out'))
    }, timeoutMs)
    timeout.unref?.()
    let response: Response
    try {
      const init: RemoteFetchInit = {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        headers: { cookie: memory.cookie, accept: 'text/html' },
        signal: requestController.signal,
      }
      response = await fetchImpl(renewalUrl, init)
    } catch {
      if (requestController.signal.aborted && record.controller.signal.aborted) return 'stale'
      if (!isCurrent()) return 'stale'
      warnSanitized('a background credential renewal request failed; retrying on a later authenticated connection')
      return 'failed'
    } finally {
      clearTimeout(timeout)
      record.controller.signal.removeEventListener('abort', abortFromRecord)
    }
    if (response.status === 401 || response.status === 403) {
      await cancelResponseBody(response)
      if (!isCurrent()) return 'stale'
      try {
        options.onAuthFailure(authFailureFor(response.status, 'background renewal'))
      } catch {
        warnSanitized('the remote authentication failure could not be reported')
      }
      return 'auth-failed'
    }
    if (response.status !== 303) {
      const status = response.status
      await cancelResponseBody(response)
      if (!isCurrent()) return 'stale'
      warnSanitized(`the background credential renewal exchange failed (HTTP ${String(status)}); retrying on a later authenticated connection`)
      return 'failed'
    }
    const noStore = hasNoStore(response.headers)
    const receivedAt = now()
    const fields = extractRemoteLoginCookie(response.headers, receivedAt)
    await cancelResponseBody(response)
    if (!noStore || fields === undefined) {
      if (!isCurrent()) return 'stale'
      warnSanitized('the background credential renewal returned an invalid cache or cookie response; retrying on a later authenticated connection')
      return 'failed'
    }
    if (!isCurrent()) return 'stale'
    // The session is still the exact current generation/cookie: atomically
    // advance the in-memory authority before updating the persistent cache.
    authority.advance({
      cookie: fields.cookie,
      expiresAtMs: fields.expiresAtMs,
      maxAgeMs: fields.maxAgeMs,
      updatedAtMs: fields.updatedAtMs,
    })
    const ownedRevision = record.ownedRevision
    if (ownedRevision === undefined) {
      warnCacheNotSaved()
      return 'renewed'
    }
    try {
      const commit = await store.commit({
        baseUrl,
        expected: { kind: 'revision', revision: ownedRevision },
        fields,
      })
      if (commit.saved) state.ownedRevision = commit.entry.revision
      else warnCacheNotSaved()
    } catch {
      if (disposed || record.controller.signal.aborted) return 'renewed'
      warnCacheNotSaved()
    }
    return 'renewed'
  }

  const beginRenewal = (): void => {
    if (disposed || inflight !== undefined) return
    const capturedGeneration = generation.getSnapshot()
    if (capturedGeneration === undefined) return
    const memory = authority.inspect()
    const controller = new AbortController()
    const record: InflightRenewal = {
      generation: capturedGeneration,
      memoryRevision: memory.revision,
      ownedRevision: state.ownedRevision,
      controller,
    }
    inflight = record
    const abortRoot = (): void => { controller.abort(lifetime?.reason) }
    lifetime?.addEventListener('abort', abortRoot, { once: true })
    if (lifetime?.aborted === true) controller.abort(lifetime.reason)
    const label = 'remote auth: background credential renewal'
    runDetached(label, async () => {
      let outcome: RenewalOutcome = 'failed'
      const task = (async () => {
        try {
          outcome = await performRenewal(record, memory)
        } catch (error) {
          if (!controller.signal.aborted && !disposed) {
            warnSanitized(`background credential renewal failed unexpectedly: ${safeText(error)}`)
          }
          outcome = 'failed'
        } finally {
          lifetime?.removeEventListener('abort', abortRoot)
          if (inflight === record) inflight = undefined
          if (!disposed) {
            const currentGeneration = generation.getSnapshot()
            if (outcome === 'renewed') scheduleFromMemory()
            else if (outcome === 'stale' && currentGeneration !== undefined
              && !Object.is(currentGeneration, record.generation)) scheduleFromMemory()
          }
        }
      })()
      record.promise = task
      await task
    }, { diag })
  }

  function onTimer(): void {
    timer = undefined
    if (disposed || !started || inflight !== undefined) return
    if (generation.getSnapshot() === undefined) return
    const memory = authority.inspect()
    const remaining = renewAtOf(memory) - now()
    if (remaining > 0) {
      // A segment wake only recomputes the deadline; it never fires early.
      scheduleFromMemory()
      return
    }
    beginRenewal()
  }

  const onGeneration = (): void => {
    const next = generation.getSnapshot()
    if (Object.is(next, lastGeneration)) return
    lastGeneration = next
    if (disposed) return
    if (next === undefined) {
      clearTimer()
      return
    }
    if (inflight !== undefined) return
    scheduleFromMemory()
  }

  const dispose = async (): Promise<void> => {
    if (disposed) {
      await inflight?.promise?.catch(() => {})
      return
    }
    disposed = true
    clearTimer()
    unsubscribeGeneration?.()
    unsubscribeGeneration = undefined
    if (onLifetimeAbort !== undefined) lifetime?.removeEventListener('abort', onLifetimeAbort)
    onLifetimeAbort = undefined
    lifetime?.removeEventListener('abort', dispose)
    const record = inflight
    if (record !== undefined) {
      record.controller.abort(new Error('remote credential renewal disposed'))
      await record.promise?.catch(() => {})
    }
  }

  const start = (): void => {
    if (started || disposed) return
    started = true
    lastGeneration = generation.getSnapshot()
    unsubscribeGeneration = generation.subscribe(onGeneration)
    if (lifetime?.aborted === true) {
      // The owner already cancelled; leave a single cleanup path to dispose.
      return
    }
    onLifetimeAbort = () => {
      runDetached('remote auth: dispose renewal on lifetime abort', () => dispose(), { diag })
    }
    lifetime?.addEventListener('abort', onLifetimeAbort, { once: true })
    scheduleFromMemory()
  }

  start()
  return { start, dispose }
}

/** Options for one interactive remote authentication. */
export interface RemoteAuthenticateOptions {
  readonly dshAnchor: string
  readonly dshVersion?: string
  readonly baseUrl: string
  readonly relogin?: boolean
  readonly store?: RemoteCredentialStore
  readonly dshHome?: string
  readonly fetch?: typeof fetch
  readonly stdin?: HiddenTtyInput
  readonly stderr?: RemoteTextSink
  readonly diag?: Diag
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly warn?: (message: string) => void
}

/** Options to start the root-owned background renewal schedule. */
export interface RemoteRenewalStartOptions {
  readonly getLoginUrl: (request: { readonly baseUrl: string }) => Promise<RemoteResultLike<{ readonly url: string }>>
  readonly generation: RemoteConnectionGenerationSource
  readonly onAuthFailure: (error: RemoteAuthFailureError) => void
  readonly diag?: Diag
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly timeoutMs?: number
}

/** The one authenticated remote Client session root. */
export interface RemoteAuthSession {
  readonly baseUrl: string
  readonly identity: LocalRemoteHostIdentity
  readonly cookieSource: RemoteCookieAuthority
  readonly store: RemoteCredentialStore
  readonly ownedCacheRevision: string | undefined
  readonly expiresAtMs: number
  readonly maxAgeMs: number
  startRenewal(options: RemoteRenewalStartOptions): RemoteRenewalController
  dispose(): Promise<void>
}

/**
 * Authenticate one remote TUI Client: precheck a cached Cookie if fresh,
 * otherwise run the non-echo interactive login exchange and strict identity
 * verification, persist under the store's conditional lock and return the
 * single memory authority plus the renewal factory.
 */
export async function authenticateRemoteClient(
  options: RemoteAuthenticateOptions,
): Promise<RemoteAuthSession> {
  const baseUrl = canonicalRemoteBaseUrl(options.baseUrl)
  const dshVersion = options.dshVersion ?? readInstalledDshVersion(options.dshAnchor)
  const now = options.now ?? (() => Date.now())
  const fetchImpl = options.fetch ?? fetch
  const diag = options.diag ?? QUIET_DIAG
  const stderr = options.stderr ?? process.stderr
  const store = options.store ?? await createRemoteCredentialStore({
    dshAnchor: options.dshAnchor,
    ...(options.dshHome === undefined ? {} : { dshHome: options.dshHome }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const warn = options.warn ?? ((message: string): void => {
    try { stderr.write(`dsh-pi-tui remote: ${sanitizeRemoteAuthText(message)}\n`) } catch { /* best-effort warning */ }
  })
  const initial = await store.read(baseUrl)
  let identity: LocalRemoteHostIdentity | undefined
  let memory: RemoteCredentialFields | undefined
  let ownedRevision: string | undefined
  const fresh = initial !== undefined && initial.expiresAtMs > now()
  if (fresh && options.relogin !== true) {
    const probe = await probeRemoteIdentity({
      baseUrl,
      cookie: initial.cookie,
      dshVersion,
      fetchImpl,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      context: 'credential precheck',
    })
    if (probe.kind === 'ok') {
      identity = probe.identity
      memory = {
        cookie: initial.cookie,
        expiresAtMs: initial.expiresAtMs,
        maxAgeMs: initial.maxAgeMs,
        updatedAtMs: initial.updatedAtMs,
      }
      ownedRevision = initial.revision
    } else if (probe.kind === 'denied') {
      throw authFailureFor(403, 'credential precheck')
    }
    // `expired` (401) falls through to the interactive login below.
  }
  if (identity === undefined || memory === undefined) {
    const credential = await promptRemoteLoginCredential({
      baseUrl,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      stderr,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const exchanged = await exchangeRemoteLogin({
      baseUrl,
      token: credential.token,
      fetchImpl,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      now,
    })
    const verified = await probeRemoteIdentity({
      baseUrl,
      cookie: exchanged.cookie,
      dshVersion,
      fetchImpl,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      context: 'post-login identity verification',
    })
    if (verified.kind !== 'ok') {
      throw authFailureFor(verified.kind === 'expired' ? 401 : 403, 'post-login identity verification')
    }
    identity = verified.identity
    const expected = initial === undefined
      ? { kind: 'absent' as const }
      : { kind: 'revision' as const, revision: initial.revision }
    let saved: Awaited<ReturnType<RemoteCredentialStore['commit']>> | undefined
    let cacheWriteFailed = false
    try {
      saved = await store.commit({ baseUrl, expected, fields: exchanged })
    } catch {
      cacheWriteFailed = true
    }
    if (saved?.saved === true) {
      memory = {
        cookie: saved.entry.cookie,
        expiresAtMs: saved.entry.expiresAtMs,
        maxAgeMs: saved.entry.maxAgeMs,
        updatedAtMs: saved.entry.updatedAtMs,
      }
      ownedRevision = saved.entry.revision
    } else {
      memory = exchanged
      ownedRevision = undefined
      warn(cacheWriteFailed
        ? 'login succeeded, but the local credential cache could not be updated; this session will continue without saving'
        : 'login succeeded, but the local credential cache was not updated because another process changed or removed it; this session will continue without saving')
    }
  }
  const cookieSource = new RemoteCookieAuthority(memory)
  const cacheState: RemoteRenewalCacheState = { ownedRevision }
  let renewal: RemoteRenewalController | undefined
  const session: RemoteAuthSession = {
    baseUrl,
    identity,
    cookieSource,
    store,
    get ownedCacheRevision(): string | undefined {
      return cacheState.ownedRevision
    },
    get expiresAtMs(): number {
      return cookieSource.inspect().expiresAtMs
    },
    get maxAgeMs(): number {
      return cookieSource.inspect().maxAgeMs
    },
    startRenewal(renewalOptions: RemoteRenewalStartOptions): RemoteRenewalController {
      if (renewal !== undefined) throw new Error('remote auth: background renewal is already started')
      renewal = createRemoteRenewalController({
        baseUrl,
        store,
        cookieSource,
        getLoginUrl: renewalOptions.getLoginUrl,
        generation: renewalOptions.generation,
        onAuthFailure: renewalOptions.onAuthFailure,
        state: cacheState,
        diag: renewalOptions.diag ?? diag,
        ...(renewalOptions.signal === undefined ? {} : { signal: renewalOptions.signal }),
        ...(renewalOptions.fetch === undefined ? {} : { fetch: renewalOptions.fetch }),
        ...(renewalOptions.now === undefined ? {} : { now: renewalOptions.now }),
        ...(renewalOptions.timeoutMs === undefined ? {} : { timeoutMs: renewalOptions.timeoutMs }),
      })
      return renewal
    },
    async dispose(): Promise<void> {
      await renewal?.dispose()
    },
  }
  return session
}
