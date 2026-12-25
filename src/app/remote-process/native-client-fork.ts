/**
 * Native Client Session fork: one official generated `session.fork` dispatch
 * over the current authenticated connection and its detached settlement.
 *
 * The Host owns the cut and its validation: an omitted `atSeq` resolves to the
 * latest completed turn, while an explicit `atSeq` is sent verbatim. The root
 * supplies only its mounted remote and generation source; no ClientSessions,
 * title/selection or local history path participates.
 */
import type { SessionForkRequest, SessionForkValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  isRemoteCancellation,
  remoteFailureCode,
  remoteFailureMessage,
} from '../../runtime/remote/write-failure.ts'
import { GATEWAY_PRE_INVOCATION_CODES, isRemoteBusinessRefusalCode } from '../../runtime/write-outcome.ts'
import { abortable } from './native-client-operations.ts'
import { publishedSessionIdOfCreateError } from './session-create-facts.ts'
import type {
  NativeClosedFailure,
  NativeFailure,
  NativeNotDispatchedFailure,
  NativeRejectedFailure,
  NativeUnavailableFailure,
  NativeUnknownFailure,
  NativeUnsupportedFailure,
} from './native-client.ts'

export interface NativeForkSessionOptions {
  readonly atSeq?: number
  readonly signal?: AbortSignal
}

export interface NativeForkSessionValue {
  readonly sessionId: string
}

export type NativeForkResult =
  | { readonly kind: 'committed'; readonly value: NativeForkSessionValue }
  | {
    readonly kind: 'published-with-error'
    readonly sessionId: string
    readonly workspaceId?: string
    readonly code: string
    readonly message: string
  }
  | NativeNotDispatchedFailure
  | NativeRejectedFailure
  | NativeUnsupportedFailure
  | NativeUnavailableFailure
  | NativeClosedFailure
  | NativeUnknownFailure

/** The slice of the mounted Native root that one fork dispatch uses. */
export interface NativeForkSessionSource {
  readonly closed: boolean
  readonly lifetime: { readonly signal: AbortSignal }
  readonly remote: {
    readonly session: {
      readonly fork?: (request: SessionForkRequest) => Promise<RemoteResult<SessionForkValue>>
    }
  }
  readonly generation: { getSnapshot(): object | undefined }
}

function invalidInput(message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
}

function closedResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
}

function unavailableResult(code: string, message: string): NativeUnavailableFailure {
  return { kind: 'unavailable', code, message }
}

function notDispatchedResult(code: string, message: string): NativeNotDispatchedFailure {
  return { kind: 'not-dispatched', code, message }
}

function unsupportedResult(code: string, message: string): NativeUnsupportedFailure {
  return { kind: 'unsupported', code, message }
}

function rejectedResult(failure: NativeFailure): NativeRejectedFailure {
  return { kind: 'rejected', ...failure }
}

function unknownResult(failure: NativeFailure): NativeUnknownFailure {
  return { kind: 'unknown', ...failure }
}

function forkFailureOf(error: unknown): NativeFailure {
  const code = remoteFailureCode(error)
  return {
    code: code !== undefined && (isRemoteBusinessRefusalCode(code) || code.startsWith('gateway/'))
      ? code
      : 'NATIVE_FORK_UNKNOWN',
    message: 'The Session fork outcome could not be determined.',
  }
}

function publishedForkFailureOf(error: unknown): { readonly sessionId: string; readonly workspaceId?: string } | undefined {
  const details = (error as { readonly details?: unknown }).details
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  const sessionId = publishedSessionIdOfCreateError(error)
  if (sessionId === undefined) return undefined
  const workspaceId = (details as { readonly workspaceId?: unknown }).workspaceId
  return {
    sessionId,
    ...typeof workspaceId === 'string' && workspaceId !== '' ? { workspaceId } : {},
  }
}

/**
 * Dispatch exactly one official Session fork and classify its detached
 * settlement. An actual receipt stays truthful across a Connection generation
 * change; every post-dispatch or indeterminate outcome is `unknown` and is
 * never retried.
 */
export async function executeNativeForkSession(
  source: NativeForkSessionSource,
  sourceSessionId: string,
  options?: NativeForkSessionOptions,
): Promise<NativeForkResult> {
  if (typeof sourceSessionId !== 'string' || sourceSessionId.trim() === '') {
    throw invalidInput('sourceSessionId is required')
  }
  const atSeq = options?.atSeq
  if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) {
    throw invalidInput('atSeq must be a non-negative safe integer')
  }
  if (source.closed) return closedResult()
  if (options?.signal?.aborted === true) {
    return notDispatchedResult('NATIVE_FORK_NOT_DISPATCHED', 'The Session fork was cancelled before dispatch.')
  }
  if (source.generation.getSnapshot() === undefined) {
    return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
  }
  if (typeof source.remote.session.fork !== 'function') {
    return unsupportedResult('NATIVE_FORK_UNSUPPORTED', 'The Host session namespace does not expose fork.')
  }
  const waitSignal = options?.signal === undefined
    ? source.lifetime.signal
    : AbortSignal.any([source.lifetime.signal, options.signal])
  let result: RemoteResult<SessionForkValue>
  try {
    result = await abortable(source.remote.session.fork({
      sessionId: sourceSessionId as SessionForkRequest['sessionId'],
      ...atSeq === undefined ? {} : { atSeq },
      allowMigration: false,
    }), waitSignal)
  } catch (error) {
    if (waitSignal.aborted || isRemoteCancellation(error)) {
      return unknownResult({
        code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
        message: 'The official call was cancelled after it entered the dispatch path.',
      })
    }
    return unknownResult(forkFailureOf(error))
  }
  if (result.ok === true) {
    const value = result.value as { readonly sessionId?: unknown } | null | undefined
    if (typeof value?.sessionId === 'string' && value.sessionId !== '') {
      return { kind: 'committed', value: { sessionId: value.sessionId } }
    }
    return unknownResult({
      code: 'NATIVE_INVALID_RESPONSE',
      message: 'The official Session fork returned an unusable identity.',
    })
  }
  const error: unknown = result.error
  const code = remoteFailureCode(error)
  const message = remoteFailureMessage(error)
  if (code === 'session/workspace-attach-failed') {
    const published = publishedForkFailureOf(error)
    if (published !== undefined) {
      return { kind: 'published-with-error', ...published, code, message }
    }
    return unknownResult({ code, message })
  }
  if (code === 'gateway/method-unavailable' || code === 'gateway/invocation-unavailable') {
    return unsupportedResult(code, message)
  }
  if (code !== undefined && (
    code === 'gateway/bad-request'
    || GATEWAY_PRE_INVOCATION_CODES.has(code)
    || code === 'session/not-found'
    || code === 'session/migration-required'
    || code === 'session/fork-unavailable'
  )) {
    return rejectedResult({ code, message })
  }
  return unknownResult({ code: code ?? 'NATIVE_FORK_UNKNOWN', message })
}
