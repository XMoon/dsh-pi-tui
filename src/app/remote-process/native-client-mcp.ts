/**
 * Native Client Host MCP manager: one official `mcpManager.watch` roster
 * frame, an independent one-shot `probe`, and one-shot `restart` intent.
 *
 * The official Host manager owns entries, runtime states and retained cleanup
 * records. These DTOs are detached copies; no OAuth attempt, configuration
 * source, environment, header, command or URL crosses this boundary. Every
 * diagnostic string is sanitized and length-bounded before publication.
 */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeAdmissionResult,
  NativeCancellableReadResult,
  NativeClosedFailure,
  NativeNotDispatchedFailure,
  NativeReadFailure,
  NativeReadOptions,
  NativeReadResult,
  NativeRejectedFailure,
  NativeStaleFailure,
  NativeUnknownFailure,
  NativeUnavailableFailure,
  NativeUnsupportedFailure,
} from './native-client.ts'
import { abortable } from './native-client-operations.ts'
import { isRemoteCancellation, remoteFailureCode, remoteFailureMessage } from '../../runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../runtime/write-outcome.ts'

/** Transport closure and local cleanup reported independently. */
export interface NativeMcpCloseResult {
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}

export type NativeMcpAuthorizationReason = 'missing' | 'expired' | 'binding' | 'rejected' | 'scope'

export type NativeMcpServerStatus =
  | { readonly state: 'disabled' }
  | { readonly state: 'closed'; readonly result: NativeMcpCloseResult }
  | { readonly state: 'waiting-credentials'; readonly lastError: string }
  | { readonly state: 'waiting-authorization'; readonly reason: NativeMcpAuthorizationReason; readonly lastError: string }
  | { readonly state: 'connecting'; readonly attempt: number }
  | { readonly state: 'connected'; readonly toolCount: number; readonly connectedAt: number }
  | {
    readonly state: 'reconnecting'
    readonly attempt: number
    readonly maxAttempts: number
    readonly nextRetryAtMs: number
    readonly lastError: string
  }
  | { readonly state: 'failed'; readonly reason: 'load'; readonly lastError: string }
  | { readonly state: 'failed'; readonly reason: 'cleanup'; readonly result: NativeMcpCloseResult }
  | {
    readonly state: 'failed'
    readonly reason: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation'
    readonly lastError?: string
  }

/** Deliberately excludes OAuth authorization, configuration source, env, headers, command, URL and credentials. */
export interface NativeMcpServerView {
  readonly name: string
  readonly configured: boolean
  readonly status: NativeMcpServerStatus
}

export interface NativeMcpProbeSuccess {
  readonly ok: true
  readonly serverInfo?: { readonly name: string; readonly version: string }
  readonly toolNames: readonly string[]
  readonly truncated: boolean
  readonly durationMs: number
}

export interface NativeMcpProbeFailure {
  readonly ok: false
  readonly stage: 'connect' | 'list'
  readonly message: string
  readonly durationMs: number
}

export type NativeMcpProbeResult = (NativeMcpProbeSuccess | NativeMcpProbeFailure) & NativeMcpCloseResult

export type NativeMcpRestartResult = NativeAdmissionResult<undefined> | NativeNotDispatchedFailure

/** One official generated `mcpManager` stream handle (the consumed subset). */
export interface NativeMcpWatchHandle extends AsyncIterable<unknown> {
  dispose(): void
}

/** The official generated `mcpManager` namespace subset this Client consumes. */
export interface NativeMcpManagerNamespace {
  watch?(signal?: AbortSignal): NativeMcpWatchHandle
  probe?(name: string, signal?: AbortSignal): Promise<RemoteResult<unknown>>
  restart?(name: string): Promise<RemoteResult<void>>
}

/** The root read source one roster read or restart intent consumes. */
export interface NativeMcpSource {
  readonly mcpManager: NativeMcpManagerNamespace | undefined
  readonly generation: {
    getSnapshot(): object | undefined
    subscribe(listener: () => void): () => void
  }
  readonly lifetime: AbortSignal
  isClosed(): boolean
}

/** The captured root read admission, matching the owning read primitive. */
export interface NativeMcpProbeReadAdmission {
  readonly generation: object | undefined
  readonly signal: AbortSignal
  readonly callerAborted: () => boolean
  release(): void
}

export type NativeMcpProbeOutcome<T> = RemoteResult<T> | NativeReadFailure

/** The existing root-read primitives, bound to this Client root by its caller. */
export interface NativeMcpProbeDeps {
  admitRootRead(signal?: AbortSignal): NativeMcpProbeReadAdmission | NativeReadFailure | NativeNotDispatchedFailure
  hasProbe(): boolean
  probe(name: string, signal: AbortSignal): Promise<RemoteResult<unknown>>
  awaitRootRead<T>(
    admission: NativeMcpProbeReadAdmission,
    call: () => Promise<RemoteResult<T>>,
  ): Promise<NativeMcpProbeOutcome<T>>
  rootReadCandidate<T, U>(
    outcome: NativeMcpProbeOutcome<T>,
    map: (value: T) => U,
  ): NativeReadResult<U>
  finalizeRootRead<T>(
    admission: NativeMcpProbeReadAdmission,
    candidate: NativeReadResult<T>,
  ): NativeReadResult<T>
}

const MAX_MCP_DIAGNOSTIC_LENGTH = 300

/**
 * Redact credential-shaped diagnostic text and bound its length to 300 chars.
 * This is the one boundary every MCP diagnostic string crosses.
 */
export function sanitizeMcpDiagnostic(text: string): string {
  const redacted = text
    .replace(/\bauthorization\s*:\s*[^\r\n]*/giu, 'Authorization: [REDACTED]')
    .replace(/\b(bearer|basic)\s+[^\s,;]+/giu, '$1 [REDACTED]')
    .replace(/(^|[^a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]*@)/gu, '$1$2[REDACTED]@')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]*/giu, '$1: [REDACTED]')
    .replace(
      /(?<![A-Za-z0-9_])(["']?(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|x[_-]?api[_-]?key|api[_-]?key|apikey|authorization|credentials?|passw(?:or)?d|token|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;)}\]\["']+)/giu,
      '$1[REDACTED]',
    )
  return redacted.length > MAX_MCP_DIAGNOSTIC_LENGTH
    ? `${redacted.slice(0, MAX_MCP_DIAGNOSTIC_LENGTH - 3)}...`
    : redacted
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** One detached, sanitized cleanup result. */
function mcpCloseResultOf(value: unknown): NativeMcpCloseResult {
  if (!isRecord(value) || typeof value.closeConfirmed !== 'boolean') {
    throw new TypeError('MCP cleanup result: invalid closeConfirmed')
  }
  if (value.cleanupError !== undefined && typeof value.cleanupError !== 'string') {
    throw new TypeError('MCP cleanup result: invalid cleanupError')
  }
  return Object.freeze({
    closeConfirmed: value.closeConfirmed,
    ...value.cleanupError === undefined ? {} : { cleanupError: sanitizeMcpDiagnostic(value.cleanupError) },
  })
}

/** Detach one official managed-server status; an unrecognized shape is refused. */
export function mcpServerStatusOf(value: unknown): NativeMcpServerStatus {
  if (!isRecord(value)) throw new TypeError('MCP server status: expected an object')
  switch (value.state) {
    case 'disabled':
      return Object.freeze({ state: 'disabled' as const })
    case 'closed':
      return Object.freeze({ state: 'closed' as const, result: mcpCloseResultOf(value.result) })
    case 'waiting-credentials':
      if (typeof value.lastError !== 'string') throw new TypeError('MCP server status: invalid lastError')
      return Object.freeze({ state: 'waiting-credentials' as const, lastError: sanitizeMcpDiagnostic(value.lastError) })
    case 'waiting-authorization': {
      const reason = value.reason
      if (
        (reason === 'missing' || reason === 'expired' || reason === 'binding' || reason === 'rejected' || reason === 'scope')
        && typeof value.lastError === 'string'
      ) {
        return Object.freeze({
          state: 'waiting-authorization' as const,
          reason,
          lastError: sanitizeMcpDiagnostic(value.lastError),
        })
      }
      throw new TypeError('MCP server status: invalid waiting-authorization')
    }
    case 'connecting':
      if (!isFiniteNumber(value.attempt) || value.attempt < 0) throw new TypeError('MCP server status: invalid attempt')
      return Object.freeze({ state: 'connecting' as const, attempt: value.attempt })
    case 'connected':
      if (!isFiniteNumber(value.toolCount) || value.toolCount < 0 || !isFiniteNumber(value.connectedAt)) {
        throw new TypeError('MCP server status: invalid connected fields')
      }
      return Object.freeze({ state: 'connected' as const, toolCount: value.toolCount, connectedAt: value.connectedAt })
    case 'reconnecting':
      if (
        !isFiniteNumber(value.attempt)
        || !isFiniteNumber(value.maxAttempts)
        || !isFiniteNumber(value.nextRetryAtMs)
        || typeof value.lastError !== 'string'
      ) {
        throw new TypeError('MCP server status: invalid reconnecting fields')
      }
      return Object.freeze({
        state: 'reconnecting' as const,
        attempt: value.attempt,
        maxAttempts: value.maxAttempts,
        nextRetryAtMs: value.nextRetryAtMs,
        lastError: sanitizeMcpDiagnostic(value.lastError),
      })
    case 'failed': {
      if (value.reason === 'load') {
        if (typeof value.lastError !== 'string') throw new TypeError('MCP server status: invalid load error')
        return Object.freeze({ state: 'failed' as const, reason: 'load' as const, lastError: sanitizeMcpDiagnostic(value.lastError) })
      }
      if (value.reason === 'cleanup') {
        return Object.freeze({ state: 'failed' as const, reason: 'cleanup' as const, result: mcpCloseResultOf(value.result) })
      }
      if (value.reason === 'gave-up' || value.reason === 'reconnect-disabled' || value.reason === 'unclosed-generation') {
        if (value.lastError !== undefined && typeof value.lastError !== 'string') {
          throw new TypeError('MCP server status: invalid terminal error')
        }
        return Object.freeze({
          state: 'failed' as const,
          reason: value.reason,
          ...value.lastError === undefined ? {} : { lastError: sanitizeMcpDiagnostic(value.lastError) },
        })
      }
      throw new TypeError('MCP server status: invalid failed reason')
    }
    default:
      throw new TypeError('MCP server status: unknown state')
  }
}

/** Detach one official managed server view, deliberately ignoring its OAuth attempt. */
export function mcpServerViewOf(value: unknown): NativeMcpServerView {
  if (!isRecord(value)) throw new TypeError('MCP server view: expected an object')
  if (typeof value.name !== 'string') throw new TypeError('MCP server view: invalid name')
  if (typeof value.configured !== 'boolean') throw new TypeError('MCP server view: invalid configured')
  return Object.freeze({
    name: value.name,
    configured: value.configured,
    status: mcpServerStatusOf(value.status),
  })
}

/** Detach the whole official watch frame; one unrecognized member refuses all. */
export function mcpServerRosterOf(value: unknown): readonly NativeMcpServerView[] {
  if (!Array.isArray(value)) throw new TypeError('MCP server roster: expected an array')
  return Object.freeze(value.map(mcpServerViewOf))
}

/** Detach one official probe result with independent closure/cleanup facts. */
export function mcpProbeResultOf(value: unknown): NativeMcpProbeResult {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    throw new TypeError('MCP probe result: invalid outcome')
  }
  const closure = mcpCloseResultOf(value)
  if (value.ok) {
    if (!isStringArray(value.toolNames) || typeof value.truncated !== 'boolean' || !isFiniteNumber(value.durationMs)) {
      throw new TypeError('MCP probe result: invalid success fields')
    }
    if (value.serverInfo !== undefined) {
      if (
        !isRecord(value.serverInfo)
        || typeof value.serverInfo.name !== 'string'
        || typeof value.serverInfo.version !== 'string'
      ) {
        throw new TypeError('MCP probe result: invalid serverInfo')
      }
    }
    return Object.freeze({
      ok: true as const,
      ...value.serverInfo === undefined
        ? {}
        : { serverInfo: Object.freeze({ name: value.serverInfo.name as string, version: value.serverInfo.version as string }) },
      toolNames: Object.freeze([...value.toolNames]),
      truncated: value.truncated,
      durationMs: value.durationMs,
      ...closure,
    })
  }
  if (value.stage !== 'connect' && value.stage !== 'list') {
    throw new TypeError('MCP probe result: invalid failure stage')
  }
  if (typeof value.message !== 'string' || !isFiniteNumber(value.durationMs)) {
    throw new TypeError('MCP probe result: invalid failure fields')
  }
  return Object.freeze({
    ok: false as const,
    stage: value.stage,
    message: sanitizeMcpDiagnostic(value.message),
    durationMs: value.durationMs,
    ...closure,
  })
}

function closedResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
}

function staleResult(): NativeStaleFailure {
  return { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'The result belongs to a replaced Connection generation.' }
}

function notDispatchedResult(code: string, message: string): NativeNotDispatchedFailure {
  return { kind: 'not-dispatched', code, message }
}

function unavailableResult(code: string, message: string): NativeUnavailableFailure {
  return { kind: 'unavailable', code, message }
}

function unsupportedResult(code: string, message: string): NativeUnsupportedFailure {
  return { kind: 'unsupported', code, message }
}

function rejectedResult(failure: { readonly code: string; readonly message: string }): NativeRejectedFailure {
  return { kind: 'rejected', ...failure }
}

function unknownResult(failure: { readonly code: string; readonly message: string }): NativeUnknownFailure {
  return { kind: 'unknown', ...failure }
}

function isGatewayUnavailable(
  code: string | undefined,
): code is 'gateway/method-unavailable' | 'gateway/invocation-unavailable' {
  return code === 'gateway/method-unavailable' || code === 'gateway/invocation-unavailable'
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function sanitizedFailure(failure: NativeReadFailure): NativeReadFailure {
  return { ...failure, message: sanitizeMcpDiagnostic(failure.message) }
}

function sanitizedReadResult<T>(result: NativeReadResult<T>): NativeReadResult<T> {
  return result.kind === 'ok' ? result : sanitizedFailure(result)
}

function classifyListFailure(error: unknown): NativeReadFailure {
  const code = remoteFailureCode(error)
  const message = sanitizeMcpDiagnostic(remoteFailureMessage(error))
  if (isGatewayUnavailable(code)) return unsupportedResult(code, message)
  if (isRemoteBusinessRefusalCode(code)) return rejectedResult({ code: code as string, message })
  return unavailableResult(
    code !== undefined && code.startsWith('gateway/') ? code : 'NATIVE_READ_UNAVAILABLE',
    message,
  )
}

function requireMcpServerName(name: string): void {
  if (typeof name !== 'string' || name.trim() === '') {
    throw Object.assign(new Error('native-client: name is required'), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
  }
}

type McpRosterCandidate =
  | { readonly kind: 'ok'; readonly value: readonly NativeMcpServerView[] }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'no-frame' }
  | { readonly kind: 'error'; readonly error: unknown }

/**
 * Read exactly one official `mcpManager.watch` roster frame and dispose the
 * stream immediately. No frame, a generation change or a close never becomes
 * an empty roster.
 */
export async function listMcpServers(
  source: NativeMcpSource,
  options?: NativeReadOptions,
): Promise<NativeCancellableReadResult<readonly NativeMcpServerView[]>> {
  const callerSignal = options?.signal
  if (source.isClosed()) return closedResult()
  if (isAborted(callerSignal)) {
    return notDispatchedResult('NATIVE_READ_NOT_DISPATCHED', 'The read was cancelled before dispatch.')
  }
  const captured = source.generation.getSnapshot()
  if (captured === undefined) {
    return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
  }
  const namespace = source.mcpManager
  if (typeof namespace?.watch !== 'function') {
    return unsupportedResult('NATIVE_MCP_LIST_UNSUPPORTED', 'The Host mcpManager namespace does not expose watch.')
  }

  const invalidation = new AbortController()
  const combined = callerSignal === undefined
    ? AbortSignal.any([source.lifetime, invalidation.signal])
    : AbortSignal.any([source.lifetime, callerSignal, invalidation.signal])
  let invalidated = false
  const unsubscribe = source.generation.subscribe(() => {
    if (Object.is(captured, source.generation.getSnapshot())) return
    invalidated = true
    invalidation.abort(new Error('native-client: MCP roster read generation changed'))
  })
  let candidate: McpRosterCandidate = { kind: 'no-frame' }
  try {
    if (source.isClosed()) {
      candidate = { kind: 'no-frame' }
    } else if (invalidated || !Object.is(captured, source.generation.getSnapshot())) {
      candidate = { kind: 'no-frame' }
    } else {
      let stream: NativeMcpWatchHandle | undefined
      try {
        stream = namespace.watch(combined)
      } catch (error) {
        candidate = { kind: 'error', error }
      }
      if (stream !== undefined) {
        try {
          for await (const frame of stream) {
            if (source.isClosed()) break
            if (invalidated || !Object.is(captured, source.generation.getSnapshot())) break
            try {
              candidate = { kind: 'ok', value: mcpServerRosterOf(frame) }
            } catch {
              candidate = { kind: 'invalid' }
            }
            break
          }
        } catch (error) {
          candidate = { kind: 'error', error }
        } finally {
          stream.dispose()
        }
      }
    }
  } finally {
    unsubscribe()
  }

  if (source.isClosed()) return closedResult()
  if (invalidated || !Object.is(captured, source.generation.getSnapshot())) return staleResult()
  if (isAborted(callerSignal)) {
    return unavailableResult('NATIVE_READ_CANCELLED', 'The read was cancelled by the caller.')
  }
  if (candidate.kind === 'ok') return candidate
  if (candidate.kind === 'invalid') {
    return unavailableResult('NATIVE_INVALID_RESPONSE', 'The official MCP server roster is unusable.')
  }
  if (candidate.kind === 'error') return classifyListFailure(candidate.error)
  return unavailableResult(
    'NATIVE_MCP_LIST_UNAVAILABLE',
    'The official MCP server watch stream ended before its first roster.',
  )
}

/**
 * Probe one Host-managed MCP server independently of its live instance. The
 * Host judges the name directly; no roster pre-read or cached health exists.
 */
export async function probeMcpServer(
  name: string,
  options: NativeReadOptions | undefined,
  deps: NativeMcpProbeDeps,
): Promise<NativeCancellableReadResult<NativeMcpProbeResult>> {
  requireMcpServerName(name)
  const admission = deps.admitRootRead(options?.signal)
  if ('kind' in admission) return admission
  try {
    if (!deps.hasProbe()) {
      return deps.finalizeRootRead(admission, unsupportedResult(
        'NATIVE_MCP_PROBE_UNSUPPORTED',
        'The Host mcpManager namespace does not expose probe.',
      ))
    }
    const outcome = await deps.awaitRootRead(admission, () => deps.probe(name, admission.signal))
    if ('kind' in outcome) {
      if (isGatewayUnavailable(outcome.code)) {
        return deps.finalizeRootRead(admission, unsupportedResult(outcome.code, sanitizeMcpDiagnostic(outcome.message)))
      }
      return deps.finalizeRootRead(admission, sanitizedFailure(outcome))
    }
    if (!outcome.ok) {
      const code = remoteFailureCode(outcome.error)
      if (isGatewayUnavailable(code)) {
        return deps.finalizeRootRead(
          admission,
          unsupportedResult(code, sanitizeMcpDiagnostic(remoteFailureMessage(outcome.error))),
        )
      }
    }
    return deps.finalizeRootRead(
      admission,
      sanitizedReadResult(deps.rootReadCandidate(outcome, value => mcpProbeResultOf(value))),
    )
  } finally {
    admission.release()
  }
}

/**
 * Dispatch exactly one official Host manager restart intent. A settled Host
 * intent is `accepted`, never `connected`; a post-dispatch failure is
 * `unknown` and is never retried.
 */
export async function restartMcpServer(
  name: string,
  options: NativeReadOptions | undefined,
  source: NativeMcpSource,
): Promise<NativeMcpRestartResult> {
  requireMcpServerName(name)
  const callerSignal = options?.signal
  if (source.isClosed()) return closedResult()
  if (isAborted(callerSignal)) {
    return notDispatchedResult('NATIVE_MCP_RESTART_NOT_DISPATCHED', 'The MCP server restart was cancelled before dispatch.')
  }
  if (source.generation.getSnapshot() === undefined) {
    return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
  }
  const namespace = source.mcpManager
  if (typeof namespace?.restart !== 'function') {
    return unsupportedResult('NATIVE_MCP_RESTART_UNSUPPORTED', 'The Host mcpManager namespace does not expose restart.')
  }
  const waitSignal = callerSignal === undefined
    ? source.lifetime
    : AbortSignal.any([source.lifetime, callerSignal])
  let result: RemoteResult<void>
  try {
    result = await abortable(namespace.restart(name), waitSignal)
  } catch (error) {
    if (waitSignal.aborted || isRemoteCancellation(error)) {
      return unknownResult({
        code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
        message: 'The official call was cancelled after it entered the dispatch path.',
      })
    }
    return unknownResult({
      code: remoteFailureCode(error) ?? 'NATIVE_MCP_RESTART_UNKNOWN',
      message: sanitizeMcpDiagnostic(remoteFailureMessage(error)),
    })
  }
  if (result.ok === true) return { kind: 'accepted', value: undefined }
  const error: unknown = result.error
  const code = remoteFailureCode(error)
  const message = sanitizeMcpDiagnostic(remoteFailureMessage(error))
  if (isGatewayUnavailable(code)) return unsupportedResult(code, message)
  if (code !== undefined && !isRemoteCancellation(error) && isRemoteBusinessRefusalCode(code)) {
    return rejectedResult({ code, message })
  }
  return unknownResult({ code: code ?? 'NATIVE_MCP_RESTART_UNKNOWN', message })
}
