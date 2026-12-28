import type {
  SessionSearchFrame,
  SessionSearchStreamRequest,
} from '@deepseek-ai/dsh-api-session-controller/types'
import {
  collectSessionSearchStream,
  type CollectedSessionSearchPage,
} from '../../runtime/remote/session-reader-remote.ts'
import type {
  NativeCancellableReadResult,
  NativeNotDispatchedFailure,
  NativeReadFailure,
  NativeSessionSearchOptions,
  NativeSessionSearchResult,
} from './native-client.ts'

export interface NativeSessionSearchAdmission {
  readonly generation: object | undefined
  readonly signal: AbortSignal
  readonly callerAborted: () => boolean
  release(): void
}

export interface NativeSessionSearchDeps {
  readFailure(error: unknown, officialMessage: boolean): NativeReadFailure
  admitRootRead(
    signal?: AbortSignal,
  ): NativeSessionSearchAdmission | NativeReadFailure | NativeNotDispatchedFailure
  rootReadInterruption(admission: NativeSessionSearchAdmission): NativeReadFailure | undefined
  searchStream(
    request: SessionSearchStreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<SessionSearchFrame> & { dispose(): void }
}

function invalidInput(message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
}

export function buildNativeSessionSearchRequest(
  query: string,
  options?: NativeSessionSearchOptions,
): SessionSearchStreamRequest {
  if (typeof query !== 'string' || query.trim() === '') throw invalidInput('query is required')
  if (options !== undefined
    && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw invalidInput('search options must be an object')
  }
  const archived = options?.archived === undefined ? 'include' : options.archived
  if (archived !== 'exclude' && archived !== 'include' && archived !== 'only') {
    throw invalidInput("archived must be 'exclude', 'include' or 'only'")
  }
  if (options?.expanded !== undefined && typeof options.expanded !== 'boolean') {
    throw invalidInput('expanded must be a boolean')
  }
  if (options?.continuation !== undefined && typeof options.continuation !== 'boolean') {
    throw invalidInput('continuation must be a boolean')
  }
  let detachedSeen: string[] | undefined
  if (options?.seen !== undefined) {
    if (!Array.isArray(options.seen)
      || options.seen.some(id => typeof id !== 'string' || id.trim() === '')) {
      throw invalidInput('seen must be an array of non-empty Session ids')
    }
    detachedSeen = [...options.seen]
  }
  return {
    query,
    archived,
    ...(options?.expanded === true ? { expanded: true } : {}),
    ...(detachedSeen !== undefined && detachedSeen.length > 0
      ? { seen: detachedSeen as unknown as NonNullable<SessionSearchStreamRequest['seen']> }
      : {}),
    ...(options?.continuation === true ? { continuation: true } : {}),
  }
}

export function sessionSearchResultOf(value: CollectedSessionSearchPage): NativeSessionSearchResult {
  return {
    items: value.items.map(item => ({ sessionId: item.sessionId, snippet: item.snippet })),
    hasMore: value.hasMore,
    available: value.available,
    complete: value.complete,
    ...(value.progressState === undefined ? {} : { progressState: value.progressState }),
  }
}

export async function executeNativeSessionSearch(
  query: string,
  options: NativeSessionSearchOptions | undefined,
  deps: NativeSessionSearchDeps,
): Promise<NativeCancellableReadResult<NativeSessionSearchResult>> {
  const request = buildNativeSessionSearchRequest(query, options)
  const admission = deps.admitRootRead(options?.signal)
  if ('kind' in admission) return admission
  try {
    let stream: AsyncIterable<SessionSearchFrame> & { dispose(): void }
    try {
      stream = deps.searchStream(request, admission.signal)
    } catch (error) {
      return deps.rootReadInterruption(admission) ?? deps.readFailure(error, false)
    }
    let collected: CollectedSessionSearchPage
    try {
      collected = await collectSessionSearchStream(stream)
    } catch (error) {
      return deps.rootReadInterruption(admission) ?? deps.readFailure(error, true)
    } finally {
      stream.dispose()
    }
    let candidate: NativeCancellableReadResult<NativeSessionSearchResult>
    try {
      candidate = { kind: 'ok', value: sessionSearchResultOf(collected) }
    } catch {
      candidate = {
        kind: 'unavailable',
        code: 'NATIVE_INVALID_RESPONSE',
        message: 'The official service returned an unusable response.',
      }
    }
    return deps.rootReadInterruption(admission) ?? candidate
  } finally {
    admission.release()
  }
}
