import type { NativeResult, NativeWorkspaceSummary } from './native-client.ts'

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

const CLOSED = {
  kind: 'closed',
  code: 'NATIVE_CLIENT_CLOSED',
  message: 'The Native Client is closed.',
} as const

const STALE = {
  kind: 'stale',
  code: 'NATIVE_GENERATION_STALE',
  message: 'The result belongs to a replaced Connection generation.',
} as const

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

/** Read exactly one official baseline, including actual iterator teardown. */
export async function readNativeWorkspaceBaseline(
  source: NativeWorkspaceReadSource,
  classifyReadFailure: (error: unknown) => NativeResult<never>,
): Promise<NativeResult<readonly NativeWorkspaceSummary[]>> {
  if (source.isClosed()) return CLOSED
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
  const settledFailure = (error: unknown): NativeResult<never> => {
    if (source.isClosed()) return CLOSED
    if (invalidated || !Object.is(captured, source.generation.getSnapshot())) return STALE
    return classifyReadFailure(error)
  }

  try {
    if (source.isClosed()) return CLOSED
    if (!Object.is(captured, source.generation.getSnapshot())) return STALE

    let stream: NativeWorkspaceFollowHandle
    try {
      stream = source.follow(signal)
    } catch (error) {
      return settledFailure(error)
    }
    try {
      for await (const frame of stream) {
        if (source.isClosed()) return CLOSED
        if (invalidated || !Object.is(captured, source.generation.getSnapshot())) return STALE
        const baseline = frame.value
        if (frame.type !== 'baseline' || typeof baseline !== 'object' || baseline === null
          || !Array.isArray((baseline as Record<string, unknown>).items)) {
          return { kind: 'unavailable', code: 'NATIVE_INVALID_RESPONSE', message: 'The official Workspace baseline is unusable.' }
        }
        let items: readonly NativeWorkspaceSummary[]
        try {
          items = ((baseline as Record<string, unknown>).items as unknown[]).map(workspaceSummaryOf)
        } catch {
          return { kind: 'unavailable', code: 'NATIVE_INVALID_RESPONSE', message: 'The official Workspace baseline is unusable.' }
        }
        if (source.isClosed()) return CLOSED
        if (invalidated || !Object.is(captured, source.generation.getSnapshot())) return STALE
        return { kind: 'ok', value: items }
      }
      if (source.isClosed()) return CLOSED
      if (invalidated || !Object.is(captured, source.generation.getSnapshot())) return STALE
      return { kind: 'unavailable', code: 'NATIVE_WORKSPACES_UNAVAILABLE', message: 'The official Workspace stream ended before its baseline.' }
    } catch (error) {
      return settledFailure(error)
    } finally {
      stream.dispose()
    }
  } finally {
    unsubscribe()
  }
}
