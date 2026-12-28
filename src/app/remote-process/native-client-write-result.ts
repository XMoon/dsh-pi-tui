import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  classifyRemoteWriteFailure,
  isRemoteCancellation,
  remoteFailureCode,
  remoteFailureMessage,
} from '../../runtime/remote/write-failure.ts'
import type { RemoteWriteFailure } from '../../runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../runtime/write-outcome.ts'
import type {
  NativePromptResult,
  NativeRejectedFailure,
  NativeUnknownFailure,
  NativeUnknownRequestedFailure,
  NativeUnsupportedFailure,
} from './native-client.ts'
import { abortable } from './native-client-operations.ts'

type NativeWriteFailure = NativeRejectedFailure | NativeUnknownFailure

export interface NativeResumeQueueSource {
  readonly signal: AbortSignal
  readonly resumeQueue?: () => Promise<RemoteResult<{ readonly accepted?: unknown }>>
}

function unknownFailure(code: string, message: string): NativeUnknownFailure {
  return { kind: 'unknown', code, message }
}

/**
 * Native's public result taxonomy deliberately does not reuse the shared TUI
 * classifier's `cancelled => not-dispatched` shortcut. Native operations fence
 * genuinely pre-dispatch cancellation themselves; a cancellation reported by
 * the official service has already entered the call path.
 */
export function nativeWriteFailure(failure: RemoteWriteFailure): NativeWriteFailure {
  if (failure.kind === 'rejected') {
    return { kind: 'rejected', code: failure.error.code, message: failure.error.message }
  }
  if (failure.kind === 'cancelled') {
    return unknownFailure('NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH', 'The official call was cancelled after it entered the dispatch path.')
  }
  return unknownFailure(failure.error.code, failure.error.message)
}

export async function executeNativeResumeQueue(
  source: NativeResumeQueueSource,
): Promise<
  | { readonly kind: 'accepted'; readonly value: undefined }
  | NativeRejectedFailure
  | NativeUnsupportedFailure
  | NativeUnknownFailure
> {
  if (typeof source.resumeQueue !== 'function') {
    return {
      kind: 'unsupported',
      code: 'NATIVE_RESUME_QUEUE_UNSUPPORTED',
      message: 'The Host session handle does not expose resumeQueue.',
    }
  }
  let result: RemoteResult<{ readonly accepted?: unknown }>
  try {
    result = await abortable(source.resumeQueue(), source.signal)
  } catch (error) {
    if (source.signal.aborted || isRemoteCancellation(error)) {
      return {
        kind: 'unknown',
        code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
        message: 'The official call was cancelled after it entered the dispatch path.',
      }
    }
    const code = remoteFailureCode(error)
    return {
      kind: 'unknown',
      code: code !== undefined && (isRemoteBusinessRefusalCode(code) || code.startsWith('gateway/'))
        ? code
        : 'NATIVE_OPERATION_OUTCOME_UNKNOWN',
      message: 'The operation outcome could not be determined.',
    }
  }
  if (!result.ok) {
    const code = remoteFailureCode(result.error)
    if (code === 'gateway/method-unavailable' || code === 'gateway/invocation-unavailable') {
      return { kind: 'unsupported', code, message: remoteFailureMessage(result.error) }
    }
    return nativeWriteFailure(classifyRemoteWriteFailure(result.error))
  }
  if (result.value?.accepted !== true) {
    return {
      kind: 'unknown',
      code: 'NATIVE_INVALID_RESPONSE',
      message: 'The official service returned an unusable response.',
    }
  }
  return { kind: 'accepted', value: undefined }
}

export function nativePromptWriteFailure(failure: RemoteWriteFailure, requestId: string): NativePromptResult {
  if (failure.kind === 'rejected') {
    return { kind: 'rejected', code: failure.error.code, message: failure.error.message, requestId }
  }
  if (failure.kind === 'cancelled') {
    return { kind: 'unknown', code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH', message: 'The official prompt call was cancelled after it entered the dispatch path.', requestId }
  }
  return { kind: 'unknown', code: failure.error.code, message: failure.error.message, requestId }
}

/**
 * Classify a scoped contribution stream open failure from the official gateway
 * failure code without guessing support from network or service errors.
 */
export function nativeContributionOpenFailure(
  code: string | undefined,
  sessionId: string,
): NativeUnsupportedFailure | NativeUnknownRequestedFailure {
  if (code === 'gateway/invocation-unavailable') {
    return {
      kind: 'unsupported',
      code: 'NATIVE_CONTRIBUTION_UNSUPPORTED',
      message: 'The Host does not serve the requested scoped contribution.',
    }
  }
  return {
    kind: 'unknown',
    code: code ?? 'NATIVE_CONTRIBUTION_UNKNOWN',
    message: 'The scoped contribution outcome could not be determined.',
    requestedSessionId: sessionId,
  }
}
