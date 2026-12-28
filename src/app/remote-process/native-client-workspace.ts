import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  isRemoteCancellation,
  remoteFailureCode,
  remoteFailureMessage,
} from '../../runtime/remote/write-failure.ts'
import { GATEWAY_PRE_INVOCATION_CODES, isRemoteBusinessRefusalCode } from '../../runtime/write-outcome.ts'
import type {
  NativeCancellableReadResult,
  NativeClosedFailure,
  NativeMutationResult,
  NativeNotDispatchedFailure,
  NativeReadFailure,
  NativeRejectedFailure,
  NativeReadResult,
  NativeStaleFailure,
  NativeUnknownFailure,
  NativeUnavailableFailure,
  NativeUnsupportedFailure,
  NativeWorkspaceCreateResult,
  NativeWorkspaceEnvironment,
  NativeWorkspaceEnvironmentCheckResult,
  NativeWorkspaceEnvironmentResource,
  NativeWorkspaceRoster,
  NativeWorkspaceSummary,
} from './native-client.ts'
import { abortable } from './native-client-operations.ts'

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

function invalidInput(message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
}

function unsupportedResult(code: string, message: string): NativeUnsupportedFailure {
  return { kind: 'unsupported', code, message }
}

function unavailableResult(code: string, message: string): NativeUnavailableFailure {
  return { kind: 'unavailable', code, message }
}

function rejectedResult(code: string, message: string): NativeRejectedFailure {
  return { kind: 'rejected', code, message }
}

function unknownResult(code: string, message: string): NativeUnknownFailure {
  return { kind: 'unknown', code, message }
}

type WorkspaceReadCandidate =
  | { readonly kind: 'ok'; readonly value: NativeWorkspaceRoster }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'error'; readonly error: unknown }

function workspaceEnvironmentOf(value: unknown): NativeWorkspaceEnvironment {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('workspace environment: expected an object')
  }
  const environment = value as Record<string, unknown>
  if (typeof environment.environmentId !== 'string' || environment.environmentId === '') {
    throw new TypeError('workspace environment: invalid environmentId')
  }
  if (!Array.isArray(environment.resources) || environment.resources.length === 0) {
    throw new TypeError('workspace environment: invalid resources')
  }
  const resources = environment.resources.map((entry): NativeWorkspaceEnvironmentResource => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new TypeError('workspace environment resource: expected an object')
    }
    const resource = entry as Record<string, unknown>
    if (resource.kind !== 'dir' || typeof resource.path !== 'string' || resource.path === '') {
      throw new TypeError('workspace environment resource: invalid directory')
    }
    return { kind: 'dir', path: resource.path }
  })
  return { environmentId: environment.environmentId, resources }
}

function workspaceEnvironmentsByIdOf(value: unknown): ReadonlyMap<string, NativeWorkspaceEnvironment> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('workspace baseline: invalid environments')
  const environments = new Map<string, NativeWorkspaceEnvironment>()
  for (const entry of value) {
    const environment = workspaceEnvironmentOf(entry)
    if (environments.has(environment.environmentId)) {
      throw new TypeError('workspace baseline: duplicate environmentId')
    }
    environments.set(environment.environmentId, environment)
  }
  return environments
}

function workspaceSummaryOf(
  value: unknown,
  environmentsById?: ReadonlyMap<string, NativeWorkspaceEnvironment>,
): NativeWorkspaceSummary {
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
  const summary: NativeWorkspaceSummary = {
    workspaceId: row.workspaceId,
    path: row.path,
    title: row.title,
    sessionIds: [...row.sessionIds] as string[],
  }
  if (row.defaultEnvironmentId !== undefined) {
    if (typeof row.defaultEnvironmentId !== 'string' || row.defaultEnvironmentId === '') {
      throw new TypeError('workspace row: invalid defaultEnvironmentId')
    }
    const environmentId = row.defaultEnvironmentId
    if (environmentsById === undefined) return { ...summary, environmentId }
    const environment = environmentsById.get(environmentId)
    if (environment === undefined) {
      throw new TypeError('workspace row: defaultEnvironmentId is missing from environments')
    }
    return {
      ...summary,
      environmentId,
      additionalPaths: environment.resources.slice(1).map(entry => entry.path),
    }
  }
  return summary
}

export function workspaceCreateResultOf(value: unknown): NativeWorkspaceCreateResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('workspace create result: expected an object')
  }
  const result = value as Record<string, unknown>
  if (typeof result.created !== 'boolean'
    || typeof result.workspace !== 'object' || result.workspace === null || Array.isArray(result.workspace)) {
    throw new TypeError('workspace create result: incomplete official response')
  }
  const workspace = result.workspace as Record<string, unknown>
  if (typeof workspace.workspaceId !== 'string' || workspace.workspaceId === ''
    || typeof workspace.path !== 'string' || workspace.path === ''
    || typeof workspace.title !== 'string') {
    throw new TypeError('workspace create result: invalid workspace')
  }
  if (workspace.defaultEnvironmentId !== undefined
    && (typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId === '')) {
    throw new TypeError('workspace create result: invalid defaultEnvironmentId')
  }
  return {
    workspace: {
      workspaceId: workspace.workspaceId,
      path: workspace.path,
      title: workspace.title,
      ...workspace.defaultEnvironmentId === undefined ? {} : { environmentId: workspace.defaultEnvironmentId },
    },
    created: result.created,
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
              const environmentsById = workspaceEnvironmentsByIdOf(record.environments)
              candidate = {
                kind: 'ok',
                value: {
                  items: (record.items as unknown[]).map(row => workspaceSummaryOf(row, environmentsById)),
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

export interface NativeWorkspaceEnvironmentUpdateSource {
  readonly closed: boolean
  readonly lifetime: { readonly signal: AbortSignal }
  readonly generation: { getSnapshot(): object | undefined }
  readonly isValidWorkspacePath: (path: string) => boolean
  readonly updateEnvironment?: (request: {
    readonly environmentId: string
    readonly resources: readonly NativeWorkspaceEnvironmentResource[]
  }) => Promise<RemoteResult<{ readonly environment: unknown }>>
}

function detachEnvironmentResources(
  resources: unknown,
  acceptEmpty: boolean,
  isValidWorkspacePath?: (path: string) => boolean,
): NativeWorkspaceEnvironmentResource[] {
  if (!Array.isArray(resources) || (!acceptEmpty && resources.length === 0)) {
    throw invalidInput(acceptEmpty
      ? 'resources must be an array'
      : 'resources must be a non-empty array')
  }
  return resources.map((entry): NativeWorkspaceEnvironmentResource => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw invalidInput('resources must contain directory resources')
    }
    const resource = entry as Record<string, unknown>
    if (resource.kind !== 'dir'
      || typeof resource.path !== 'string'
      || resource.path.trim() === ''
      || resource.path.includes('\0')) {
      throw invalidInput('resources must contain non-empty Host directory paths')
    }
    if (isValidWorkspacePath !== undefined && !isValidWorkspacePath(resource.path)) {
      throw invalidInput('workspace environment directory paths must be fully qualified Host paths')
    }
    return { kind: 'dir', path: resource.path }
  })
}

const WORKSPACE_ENVIRONMENT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'workspace/environment-not-found',
  'workspace/environment-resources-invalid',
  'workspace/invalid-path',
  'remote-access/denied',
  'gateway/bad-request',
])

export async function updateNativeWorkspaceEnvironment(
  environmentId: string,
  resources: readonly NativeWorkspaceEnvironmentResource[],
  source: NativeWorkspaceEnvironmentUpdateSource,
): Promise<NativeMutationResult<NativeWorkspaceEnvironment>> {
  if (typeof environmentId !== 'string' || environmentId.trim() === '') {
    throw invalidInput('environmentId is required')
  }
  const detached = detachEnvironmentResources(resources, false, source.isValidWorkspacePath)
  if (source.closed) return closedResult()
  if (source.generation.getSnapshot() === undefined) {
    return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
  }
  if (typeof source.updateEnvironment !== 'function') {
    return unsupportedResult(
      'NATIVE_WORKSPACE_ENVIRONMENT_UNSUPPORTED',
      'The Host workspace namespace does not expose updateEnvironment.',
    )
  }
  let result: RemoteResult<{ readonly environment: unknown }>
  try {
    result = await abortable(source.updateEnvironment({ environmentId, resources: detached }), source.lifetime.signal)
  } catch (error) {
    if (source.lifetime.signal.aborted || isRemoteCancellation(error)) {
      return unknownResult(
        'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
        'The official call was cancelled after it entered the dispatch path.',
      )
    }
    const code = remoteFailureCode(error)
    return unknownResult(
      code !== undefined && (isRemoteBusinessRefusalCode(code) || code.startsWith('gateway/'))
        ? code
        : 'NATIVE_WORKSPACE_ENVIRONMENT_UNKNOWN',
      'The Workspace environment update outcome could not be determined.',
    )
  }
  if (result.ok === true) {
    try {
      return {
        kind: 'committed',
        value: workspaceEnvironmentOf(result.value?.environment),
      }
    } catch {
      return unknownResult(
        'NATIVE_INVALID_RESPONSE',
        'The official Workspace environment update returned an unusable response.',
      )
    }
  }
  const code = remoteFailureCode(result.error)
  const message = remoteFailureMessage(result.error)
  if (code === 'gateway/method-unavailable' || code === 'gateway/invocation-unavailable') {
    return unsupportedResult(code, message)
  }
  if (code !== undefined && (
    WORKSPACE_ENVIRONMENT_REFUSAL_CODES.has(code) || GATEWAY_PRE_INVOCATION_CODES.has(code)
  )) {
    return rejectedResult(code, message)
  }
  return unknownResult(code ?? 'NATIVE_WORKSPACE_ENVIRONMENT_UNKNOWN', message)
}

export interface NativeWorkspaceCheckReadAdmission {
  readonly generation: object | undefined
  readonly signal: AbortSignal
  readonly callerAborted: () => boolean
  release(): void
}

export type NativeWorkspaceEnvironmentCheckOutcome<T> = RemoteResult<T> | NativeReadFailure

export interface NativeWorkspaceEnvironmentCheckDeps {
  admitRootRead(
    signal?: AbortSignal,
  ): NativeWorkspaceCheckReadAdmission | NativeReadFailure | NativeNotDispatchedFailure
  awaitRootRead<T>(
    admission: NativeWorkspaceCheckReadAdmission,
    call: () => Promise<RemoteResult<T>>,
  ): Promise<NativeWorkspaceEnvironmentCheckOutcome<T>>
  rootReadCandidate<T, U>(
    outcome: NativeWorkspaceEnvironmentCheckOutcome<T>,
    map: (value: T) => U,
  ): NativeReadResult<U>
  finalizeRootRead<T>(
    admission: NativeWorkspaceCheckReadAdmission,
    candidate: NativeReadResult<T>,
  ): NativeReadResult<T>
  hasCheckResources(): boolean
  checkResources(request: {
    readonly resources: readonly NativeWorkspaceEnvironmentResource[]
  }): Promise<RemoteResult<unknown>>
}

function workspaceEnvironmentCheckResultOf(value: unknown): NativeWorkspaceEnvironmentCheckResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('workspace environment check: expected an object')
  }
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.unavailable)) {
    throw new TypeError('workspace environment check: invalid unavailable list')
  }
  const unavailable = record.unavailable.map((entry): NativeWorkspaceEnvironmentResource => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new TypeError('workspace environment check resource: expected an object')
    }
    const resource = entry as Record<string, unknown>
    if (resource.kind !== 'dir' || typeof resource.path !== 'string' || resource.path === '') {
      throw new TypeError('workspace environment check resource: invalid directory')
    }
    return { kind: 'dir', path: resource.path }
  })
  return { unavailable }
}

function gatewayCheckUnavailableFailure(
  outcome: NativeWorkspaceEnvironmentCheckOutcome<unknown>,
): NativeUnsupportedFailure | undefined {
  if ('kind' in outcome) {
    return outcome.code === 'gateway/method-unavailable' || outcome.code === 'gateway/invocation-unavailable'
      ? unsupportedResult(outcome.code, outcome.message)
      : undefined
  }
  if (outcome.ok) return undefined
  const code = remoteFailureCode(outcome.error)
  if (code !== 'gateway/method-unavailable' && code !== 'gateway/invocation-unavailable') return undefined
  return unsupportedResult(code, remoteFailureMessage(outcome.error))
}

export async function checkNativeWorkspaceEnvironmentResources(
  resources: readonly NativeWorkspaceEnvironmentResource[],
  options: { readonly signal?: AbortSignal } | undefined,
  deps: NativeWorkspaceEnvironmentCheckDeps,
): Promise<NativeCancellableReadResult<NativeWorkspaceEnvironmentCheckResult>> {
  const detached = detachEnvironmentResources(resources, true)
  const admission = deps.admitRootRead(options?.signal)
  if ('kind' in admission) return admission
  try {
    if (!deps.hasCheckResources()) {
      return unsupportedResult(
        'NATIVE_WORKSPACE_ENVIRONMENT_CHECK_UNSUPPORTED',
        'The Host workspace namespace does not expose checkResources.',
      )
    }
    const outcome = await deps.awaitRootRead(
      admission,
      () => abortable(deps.checkResources({ resources: detached }), admission.signal),
    )
    const unavailable = gatewayCheckUnavailableFailure(outcome)
    if (unavailable !== undefined) return deps.finalizeRootRead(admission, unavailable)
    return deps.finalizeRootRead(
      admission,
      deps.rootReadCandidate(outcome, workspaceEnvironmentCheckResultOf),
    )
  } finally {
    admission.release()
  }
}
