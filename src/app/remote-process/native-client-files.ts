import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeCancellableReadResult,
  NativeNotDispatchedFailure,
  NativeReadFailure,
  NativeReadResult,
  NativeUnsupportedFailure,
} from './native-client.ts'
import { recordOf } from './native-client-window.ts'
import { remoteFailureCode, remoteFailureMessage } from '../../runtime/remote/write-failure.ts'

/** One Host workspace location, never resolved against Client cwd. */
export interface NativeFileListInput {
  /** Non-local execution host identifier; omit for the local filesystem. */
  readonly hostId?: string
  /** Absolute Host directory path. */
  readonly path: string
  readonly signal?: AbortSignal
}

/** One direct child of the listed Host workspace directory. */
export interface NativeFileDirectoryEntry {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
}

/** One detached official directory listing sample. */
export interface NativeFileDirectoryListing {
  readonly path: string
  readonly entries: readonly NativeFileDirectoryEntry[]
  readonly truncated: boolean
}

/** The root read's actual admission capture, matching the owning read primitive. */
export interface NativeFileListReadAdmission {
  readonly generation: object | undefined
  readonly signal: AbortSignal
  readonly callerAborted: () => boolean
  release(): void
}

/** One already-awaited official unary result or its classified transport failure. */
export type NativeFileListReadOutcome<T> = RemoteResult<T> | NativeReadFailure

/** The existing root-read primitives, bound to this Client root by the caller. */
export interface NativeFileListReadDeps {
  admitRootRead(signal?: AbortSignal): NativeFileListReadAdmission | NativeReadFailure | NativeNotDispatchedFailure
  rootResourceTarget(sessionId: string): NativeReadFailure | undefined
  awaitRootRead<T>(
    admission: NativeFileListReadAdmission,
    call: () => Promise<RemoteResult<T>>,
  ): Promise<NativeFileListReadOutcome<T>>
  rootReadCandidate<T, U>(
    outcome: NativeFileListReadOutcome<T>,
    map: (value: T) => U,
  ): NativeReadResult<U>
  finalizeRootRead<T>(
    admission: NativeFileListReadAdmission,
    candidate: NativeReadResult<T>,
  ): NativeReadResult<T>
  hasList(): boolean
  list(
    sessionId: string,
    location: { readonly path: string; readonly hostId?: string },
    signal: AbortSignal,
  ): Promise<RemoteResult<unknown>>
}

function invalidInput(message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput(`${label} is required`)
  return value
}

const GATEWAY_LIST_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'gateway/method-unavailable',
  'gateway/invocation-unavailable',
])

/**
 * Validate and detach one official WorkspaceDirectoryListing. Every fresh
 * object leaves the wire value behind: entries and optional size are copied
 * into plain records, and Host order is preserved.
 */
export function directoryListingOf(value: unknown): NativeFileDirectoryListing {
  const record = recordOf(value, 'workspace directory listing')
  if (typeof record.path !== 'string') throw new TypeError('workspace directory listing: invalid path')
  if (typeof record.truncated !== 'boolean') throw new TypeError('workspace directory listing: invalid truncated')
  const rawEntries = record.entries
  if (!Array.isArray(rawEntries)) throw new TypeError('workspace directory listing: invalid entries')
  const entries: NativeFileDirectoryEntry[] = rawEntries.map(item => {
    const entry = recordOf(item, 'workspace directory entry')
    if (typeof entry.name !== 'string' || entry.name === '') {
      throw new TypeError('workspace directory entry: invalid name')
    }
    if (entry.type !== 'file' && entry.type !== 'directory' && entry.type !== 'other') {
      throw new TypeError('workspace directory entry: invalid type')
    }
    if (entry.size !== undefined
      && (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0)) {
      throw new TypeError('workspace directory entry: invalid size')
    }
    return {
      name: entry.name,
      type: entry.type,
      ...entry.size === undefined ? {} : { size: entry.size },
    }
  })
  return { path: record.path, entries, truncated: record.truncated }
}

function gatewayListUnavailableFailure(
  outcome: NativeFileListReadOutcome<unknown>,
): NativeUnsupportedFailure | undefined {
  if ('kind' in outcome) {
    return GATEWAY_LIST_UNAVAILABLE_CODES.has(outcome.code)
      ? { kind: 'unsupported', code: outcome.code, message: outcome.message }
      : undefined
  }
  if (outcome.ok) return undefined
  const code = remoteFailureCode(outcome.error)
  if (code === undefined || !GATEWAY_LIST_UNAVAILABLE_CODES.has(code)) return undefined
  return { kind: 'unsupported', code, message: remoteFailureMessage(outcome.error) }
}

/**
 * One passive Host workspace directory listing. The root read's admission,
 * target, await, detached map, finalization and release stay the shared
 * Native Client primitives; only the list input and official DTO are local.
 */
export async function listRootFiles(
  sessionId: string,
  input: NativeFileListInput,
  deps: NativeFileListReadDeps,
): Promise<NativeCancellableReadResult<NativeFileDirectoryListing>> {
  requireNonEmptyString(sessionId, 'sessionId')
  if (input === null || typeof input !== 'object') throw invalidInput('listFiles input is required')
  const path = requireNonEmptyString(input.path, 'path')
  const hostId = input.hostId
  const signal = input.signal
  const admission = deps.admitRootRead(signal)
  if ('kind' in admission) return admission
  const target = deps.rootResourceTarget(sessionId)
  if (target !== undefined) {
    admission.release()
    return target
  }
  try {
    if (!deps.hasList()) {
      return {
        kind: 'unsupported',
        code: 'NATIVE_WORKSPACE_FILES_LIST_UNSUPPORTED',
        message: 'The Host workspaceFiles namespace does not expose list.',
      }
    }
    const outcome = await deps.awaitRootRead(
      admission,
      () => deps.list(sessionId, { path, ...(hostId === undefined ? {} : { hostId }) }, admission.signal),
    )
    const unsupported = gatewayListUnavailableFailure(outcome)
    if (unsupported !== undefined) return deps.finalizeRootRead(admission, unsupported)
    return deps.finalizeRootRead(admission, deps.rootReadCandidate(outcome, directoryListingOf))
  } finally {
    admission.release()
  }
}
