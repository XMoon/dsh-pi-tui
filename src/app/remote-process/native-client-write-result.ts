import type { RemoteWriteFailure } from '../../runtime/remote/write-failure.ts'
import type {
  NativePromptResult,
  NativeRejectedFailure,
  NativeUnknownFailure,
  NativeUnknownRequestedFailure,
  NativeUnsupportedFailure,
} from './native-client.ts'

type NativeWriteFailure = NativeRejectedFailure | NativeUnknownFailure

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
