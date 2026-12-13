import type {
  NativeClosedFailure,
  NativeReadFailure,
  NativeReadResult,
  NativeStaleFailure,
  NativeWorkspaceRoster,
  NativeWorkspaceSummary,
} from './native-client.ts'

/** The official generated `workspace.follow` face consumed for one baseline. */
export interface NativeWorkspaceFollowFrame {
  readonly type: string
  readonly value?: unknown
}

export interface NativeWorkspaceFollowHandle extends AsyncIterable<NativeWorkspaceFollowFrame> {
  dispose(): void
}

export interface NativeWorkspaceReadSource {
  readonly follow: (signal: AbortSignal) => NativeWorkspaceFollowHandle
  readonly generation: {
    getSnapshot(): object | undefined
    subscribe(listener: () => void): () => void
  }
  readonly lifetime: AbortSignal
  isClosed(): boolean
}

function closedResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
}

function staleResult(): NativeStaleFailure {
  return { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'The result belongs to a replaced Connection generation.' }
}

type WorkspaceReadCandidate =
  | { readonly kind: 'ok'; readonly value: NativeWorkspaceRoster }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'error'; readonly error: unknown }

function workspaceSummaryOf(value: unknown): NativeWorkspaceSummary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('workspace row: expected an object')
  }
  const row = value as Record<string, unknown>
  if (typeof row.workspaceId !== 'string' || row.workspaceId === ''
    || typeof row.path !== 'string' || row.path === ''
    || typeof row.title !== 'string'
    || !Array.isArray(row.sessionIds)
    || row.sessionIds.some(sessionId => typeof sessionId !== 'string' || sessionId === '')) {
    throw new TypeError('workspace row: incomplete official baseline')
  }
  return {
    workspaceId: row.workspaceId,
    path: row.path,
    title: row.title,
    sessionIds: [...row.sessionIds] as string[],
  }
}

/**
 * Validate and detach one official registry-global Session-id list. The same
 * official shape is used by the Workspace baseline sets and the archive result.
 */
export function nativeSessionIdListOf(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${label}: expected an array`)
  const ids = value as readonly unknown[]
  if (ids.some(sessionId => typeof sessionId !== 'string' || sessionId === '')) {
    throw new TypeError(`${label}: expected non-empty Session ids`)
  }
  return [...ids] as string[]
}

/** Read exactly one official baseline, including actual iterator teardown. */
export async function readNativeWorkspaceBaseline(
  source: NativeWorkspaceReadSource,
  classifyReadFailure: (error: unknown) => NativeReadFailure,
): Promise<NativeReadResult<NativeWorkspaceRoster>> {
  if (source.isClosed()) return closedResult()
  const captured = source.generation.getSnapshot()
  if (captured === undefined) {
    return { kind: 'unavailable', code: 'NATIVE_DISCONNECTED', message: 'No authenticated Host generation is current.' }
  }

  const controller = new AbortController()
  const signal = AbortSignal.any([source.lifetime, controller.signal])
  let invalidated = false
  const unsubscribe = source.generation.subscribe(() => {
    if (Object.is(captured, source.generation.getSnapshot())) return
    invalidated = true
    controller.abort(new Error('native-client: Workspace read generation changed'))
  })
  let candidate: WorkspaceReadCandidate = { kind: 'unavailable' }

  try {
    if (source.isClosed()) {
      candidate = { kind: 'closed' }
    } else if (!Object.is(captured, source.generation.getSnapshot())) {
      candidate = { kind: 'stale' }
    } else {
      let stream: NativeWorkspaceFollowHandle | undefined
      try {
        stream = source.follow(signal)
      } catch (error) {
        candidate = { kind: 'error', error }
      }
      if (stream !== undefined) {
        try {
          for await (const frame of stream) {
            if (source.isClosed()) {
              candidate = { kind: 'closed' }
              break
            }
            if (invalidated || !Object.is(captured, source.generation.getSnapshot())) {
              candidate = { kind: 'stale' }
              break
            }
            const baseline = frame?.value
            if (typeof frame !== 'object' || frame === null || frame.type !== 'baseline'
              || typeof baseline !== 'object' || baseline === null
              || !Array.isArray((baseline as Record<string, unknown>).items)) {
              candidate = { kind: 'invalid' }
              break
            }
            const record = baseline as Record<string, unknown>
            try {
              candidate = {
                kind: 'ok',
                value: {
                  items: (record.items as unknown[]).map(workspaceSummaryOf),
                  archivedSessionIds: nativeSessionIdListOf(record.archivedSessionIds, 'Workspace archive set'),
                  pinnedSessionIds: nativeSessionIdListOf(record.pinnedSessionIds, 'Workspace pin set'),
                },
              }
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
  if (candidate.kind === 'closed') return closedResult()
  if (candidate.kind === 'stale') return staleResult()
  if (candidate.kind === 'error') return classifyReadFailure(candidate.error)
  if (candidate.kind === 'invalid') {
    return { kind: 'unavailable', code: 'NATIVE_INVALID_RESPONSE', message: 'The official Workspace baseline is unusable.' }
  }
  if (candidate.kind === 'unavailable') {
    return { kind: 'unavailable', code: 'NATIVE_WORKSPACES_UNAVAILABLE', message: 'The official Workspace stream ended before its baseline.' }
  }
  return candidate
}
