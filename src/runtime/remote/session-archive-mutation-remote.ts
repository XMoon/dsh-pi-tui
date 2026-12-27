/**
 * The Remote Workspace metadata mutation adapter (SB-3 archive, SB-4A pin).
 *
 * It addresses the official generated `remote.workspace` namespace over the
 * SAME authenticated Client Connection and reports the ONE detached outcome
 * taxonomy. The wire facts are preserved: `workspace/session-active` keeps its
 * real `details.activity`, `session/not-found` is a proven refusal, the pin
 * request rejection documented as `gateway/bad-request` is a proven refusal,
 * and every other failure of a DISPATCHED call is `indeterminate` — never
 * retried.
 *
 * A reply from a superseded Connection generation is not applied to the new
 * scope; it is `indeterminate` because the call was already dispatched.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-archive-mutation-remote
 */

import { safeErrorMessage } from '../process/errors.ts'
import { detachArchiveActivity } from '../session-archive-mutation-port.ts'
import { workspaceEnvironmentFactOf } from './session-workspace-facts-remote.ts'
import {
  remoteFailureCode,
  remoteFailureMessage,
} from './write-failure.ts'
import type {
  SessionArchiveMutationPort,
  SessionArchiveMutationResult,
  SessionArchiveOptions,
  SessionPinMutationResult,
  WorkspaceEnvironmentCheckResult,
  WorkspaceMutationResult,
} from '../session-archive-mutation-port.ts'
import type { WorkspaceEnvironmentResource } from '../session-workspace-facts-port.ts'
import type { RemoteConnectionGenerationSource } from './session-reader-remote.ts'
import type { RemoteReadResult } from './session-reader-remote.ts'
import type { RemoteConnectionGeneration } from './session-reader-remote.ts'
import type { RemoteWorkspaceEnvironmentViewLike } from './session-lifecycle-remote.ts'

/** The official generated `workspace` mutation face (`WorkspaceController`). */
export interface RemoteWorkspaceArchiveNamespaceLike {
  archiveSession(request: {
    readonly sessionId: string
    readonly stopActivity?: boolean
  }): Promise<RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>>
  unarchiveSession(request: {
    readonly sessionId: string
  }): Promise<RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>>
  pinSession(request: {
    readonly sessionId: string
  }): Promise<RemoteReadResult<{ readonly pinnedSessionIds: readonly string[] }>>
  unpinSession(request: {
    readonly sessionId: string
  }): Promise<RemoteReadResult<{ readonly pinnedSessionIds: readonly string[] }>>
  rename(request: {
    readonly workspaceId: string
    readonly title: string
  }): Promise<RemoteReadResult<{ readonly workspace: { readonly workspaceId: string; readonly title: string } }>>
  delete(request: {
    readonly workspaceId: string
  }): Promise<RemoteReadResult<{ readonly deleted: true }>>
  archiveAllSessions?(request: {
    readonly workspaceId: string
  }): Promise<RemoteReadResult<{
    readonly archivedSessionIds: readonly string[]
    readonly newlyArchivedSessionIds: readonly string[]
  }>>
  insertBefore(request: {
    readonly workspaceId: string
    readonly beforeWorkspaceId?: string
  }): Promise<RemoteReadResult<{ readonly workspaceIds: readonly string[] }>>
  updateEnvironment?(request: {
    readonly environmentId: string
    readonly resources: readonly WorkspaceEnvironmentResource[]
  }): Promise<RemoteReadResult<{ readonly environment: RemoteWorkspaceEnvironmentViewLike }>>
  checkResources?(request: {
    readonly resources: readonly WorkspaceEnvironmentResource[]
  }): Promise<RemoteReadResult<{ readonly unavailable: readonly WorkspaceEnvironmentResource[] }>>
}

/** Proved refusals that never dispatched a business write. */
const REMOTE_ARCHIVE_REFUSAL_CODES = new Set([
  'session/not-found',
  'workspace/not-found',
  'remote-access/denied',
  'gateway/invocation-unavailable',
])

/** Proved pin refusals: the official unknown/archived rejections plus the same
 *  pre-write denial/unavailable codes the archive mutation proves. */
const REMOTE_PIN_REFUSAL_CODES = new Set([
  'session/not-found',
  'gateway/bad-request',
  'remote-access/denied',
  'gateway/invocation-unavailable',
])

/** Proved registered-Workspace refusals: the official Controller's typed
 *  request rejections plus the same pre-write denial/unavailable codes. */
const REMOTE_WORKSPACE_REFUSAL_CODES = new Set([
  'workspace/not-found',
  'workspace/name-conflict',
  'workspace/environment-not-found',
  'workspace/environment-resources-invalid',
  'gateway/bad-request',
  'remote-access/denied',
  'gateway/invocation-unavailable',
])

/** One official failure detail record. */
function failureDetailsOf(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const details = (error as { readonly details?: unknown }).details
  return typeof details === 'object' && details !== null && !Array.isArray(details)
    ? details as Record<string, unknown>
    : undefined
}

/** Classify one failed archive/unarchive reply. */
export function remoteArchiveFailureOf(error: unknown): SessionArchiveMutationResult {
  const code = remoteFailureCode(error)
  const message = remoteFailureMessage(error)
  if (code === 'workspace/session-active') {
    const details = failureDetailsOf(error)
    return { kind: 'active-refusal', activity: detachArchiveActivity(details?.activity) }
  }
  if (code !== undefined && REMOTE_ARCHIVE_REFUSAL_CODES.has(code)) {
    return { kind: 'refused', code, message }
  }
  return { kind: 'indeterminate', message }
}

/** Classify one failed pin/unpin reply. */
export function remotePinFailureOf(error: unknown): SessionPinMutationResult {
  const code = remoteFailureCode(error)
  const message = remoteFailureMessage(error)
  if (code !== undefined && REMOTE_PIN_REFUSAL_CODES.has(code)) {
    return { kind: 'refused', code, message }
  }
  return { kind: 'indeterminate', message }
}

/** Classify one failed rename/remove/move reply. */
export function remoteWorkspaceFailureOf(error: unknown): WorkspaceMutationResult {
  const code = remoteFailureCode(error)
  const message = remoteFailureMessage(error)
  if (code === 'workspace/sessions-active') {
    const details = failureDetailsOf(error)
    const activeSessionCount = Array.isArray(details?.sessions) ? details.sessions.length : 0
    return {
      kind: 'active-refusal',
      activeSessionCount,
      message: message || 'Active sessions are running in this workspace',
    }
  }
  if (code !== undefined && REMOTE_WORKSPACE_REFUSAL_CODES.has(code)) {
    return { kind: 'refused', code, message }
  }
  return { kind: 'indeterminate', message }
}

/** The Remote archive mutation adapter. */
export class RemoteSessionArchiveMutation implements SessionArchiveMutationPort {
  /** Remote keeps the ordinary current-Session archive; the archive fact can
   *  never stop or dispose the Host owner. */
  readonly archiveCurrentSupported = true
  private readonly workspace: RemoteWorkspaceArchiveNamespaceLike
  private readonly generation: RemoteConnectionGenerationSource

  constructor(workspace: RemoteWorkspaceArchiveNamespaceLike, generation: RemoteConnectionGenerationSource) {
    this.workspace = workspace
    this.generation = generation
  }

  async archive(sessionId: string, options?: SessionArchiveOptions): Promise<SessionArchiveMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    const stopActivity = options?.stopActivity === true
    return this.settle(async () => await this.workspace.archiveSession({
      sessionId,
      ...(stopActivity ? { stopActivity: true } : {}),
    }), captured, () => ({ kind: 'archived', stopRequested: stopActivity }), remoteArchiveFailureOf,
    message => ({ kind: 'indeterminate', message }))
  }

  async unarchive(sessionId: string): Promise<SessionArchiveMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.unarchiveSession({ sessionId }),
      captured, () => ({ kind: 'unarchived' }), remoteArchiveFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async pin(sessionId: string): Promise<SessionPinMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.pinSession({ sessionId }),
      captured, () => ({ kind: 'pinned' }), remotePinFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async unpin(sessionId: string): Promise<SessionPinMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.unpinSession({ sessionId }),
      captured, () => ({ kind: 'unpinned' }), remotePinFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async renameWorkspace(workspaceId: string, title: string): Promise<WorkspaceMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.rename({ workspaceId, title }),
      captured,
      value => ({ kind: 'renamed', workspaceId: value.workspace.workspaceId, title: value.workspace.title }),
      remoteWorkspaceFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async removeWorkspace(workspaceId: string): Promise<WorkspaceMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.delete({ workspaceId }),
      captured,
      () => ({ kind: 'removed', workspaceId }),
      remoteWorkspaceFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async archiveAllWorkspaceSessions(workspaceId: string): Promise<WorkspaceMutationResult> {
    if (workspaceId === '') {
      return { kind: 'refused', code: 'gateway/bad-request', message: 'workspace id is required' }
    }
    if (typeof this.workspace.archiveAllSessions !== 'function') {
      return {
        kind: 'refused',
        code: 'gateway/invocation-unavailable',
        message: 'Host does not support workspace batch archive',
      }
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.archiveAllSessions!({ workspaceId }),
      captured,
      value => ({
        kind: 'archived-all',
        workspaceId,
        archivedSessionIds: value.archivedSessionIds,
        newlyArchivedSessionIds: value.newlyArchivedSessionIds,
      }),
      remoteWorkspaceFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async moveWorkspace(workspaceId: string, beforeWorkspaceId?: string): Promise<WorkspaceMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.insertBefore({
      workspaceId,
      ...(beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId }),
    }),
      captured,
      value => ({ kind: 'moved', workspaceIds: value.workspaceIds }),
      remoteWorkspaceFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async updateWorkspaceEnvironment(
    environmentId: string,
    resources: readonly WorkspaceEnvironmentResource[],
  ): Promise<WorkspaceMutationResult> {
    if (environmentId === '') {
      return { kind: 'refused', code: 'gateway/bad-request', message: 'environment id is required' }
    }
    if (resources.length === 0) {
      return {
        kind: 'refused',
        code: 'workspace/environment-resources-invalid',
        message: 'At least one folder is required',
      }
    }
    if (typeof this.workspace.updateEnvironment !== 'function') {
      return {
        kind: 'refused',
        code: 'gateway/invocation-unavailable',
        message: 'Host does not support workspace folder updates',
      }
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.updateEnvironment!({ environmentId, resources }),
      captured,
      (value) => {
        try {
          return { kind: 'environment-updated', environment: workspaceEnvironmentFactOf(value.environment) }
        } catch (error) {
          return { kind: 'indeterminate', message: safeErrorMessage(error) }
        }
      },
      remoteWorkspaceFailureOf,
      message => ({ kind: 'indeterminate', message }))
  }

  async checkWorkspaceEnvironmentResources(
    resources: readonly WorkspaceEnvironmentResource[],
    signal?: AbortSignal,
  ): Promise<WorkspaceEnvironmentCheckResult> {
    if (signal?.aborted === true) {
      return { kind: 'unavailable', message: 'Workspace folder check cancelled' }
    }
    if (resources.length === 0) return { kind: 'ok', unavailablePaths: [] }
    if (typeof this.workspace.checkResources !== 'function') {
      return { kind: 'unavailable', message: 'Host does not support workspace folder checks' }
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'unavailable', message: 'the Host connection is not ready' }
    }
    const dispatched = this.workspace.checkResources({ resources }).then(
      result => ({ kind: 'settled' as const, result }),
      error => ({ kind: 'threw' as const, error }),
    )
    if (signal === undefined) {
      return this.settleEnvironmentCheck(await dispatched, captured, signal)
    }
    let onAbort: (() => void) | undefined
    const aborted = new Promise<{ readonly kind: 'aborted' }>((resolve) => {
      onAbort = () => resolve({ kind: 'aborted' })
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      if (signal.aborted) return { kind: 'unavailable', message: 'Workspace folder check cancelled' }
      const outcome = await Promise.race([
        dispatched,
        aborted,
      ])
      if (outcome.kind === 'aborted') {
        return { kind: 'unavailable', message: 'Workspace folder check cancelled' }
      }
      return this.settleEnvironmentCheck(outcome, captured, signal)
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  private settleEnvironmentCheck(
    outcome:
      | { readonly kind: 'settled'; readonly result: RemoteReadResult<{ readonly unavailable: readonly WorkspaceEnvironmentResource[] }> }
      | { readonly kind: 'threw'; readonly error: unknown },
    captured: RemoteConnectionGeneration,
    signal: AbortSignal | undefined,
  ): WorkspaceEnvironmentCheckResult {
    if (signal?.aborted === true) {
      return { kind: 'unavailable', message: 'Workspace folder check cancelled' }
    }
    const current = this.generation.getSnapshot()
    if (current === undefined || !Object.is(current, captured)) {
      return { kind: 'unavailable', message: 'the Host connection changed while the Workspace folders were checked' }
    }
    if (outcome.kind === 'threw') {
      return { kind: 'unavailable', message: safeErrorMessage(outcome.error) }
    }
    if (!outcome.result.ok) {
      const code = remoteFailureCode(outcome.result.error)
      const message = remoteFailureMessage(outcome.result.error)
      if (code === 'remote-access/denied' || code === 'gateway/invocation-unavailable') {
        return { kind: 'refused', code, message }
      }
      return { kind: 'unavailable', message }
    }
    return {
      kind: 'ok',
      unavailablePaths: outcome.result.value.unavailable.map(entry => entry.path),
    }
  }

  private async settle<T, Result>(
    dispatch: () => Promise<RemoteReadResult<T>>,
    captured: RemoteConnectionGeneration,
    success: (value: T) => Result,
    failure: (error: unknown) => Result,
    indeterminate: (message: string) => Result,
  ): Promise<Result> {
    let result: RemoteReadResult<T>
    try {
      result = await dispatch()
    } catch (error) {
      // The call was dispatched: a thrown carrier failure leaves the durable
      // result unprovable. It is never a definite refusal.
      return indeterminate(safeErrorMessage(error))
    }
    // The dispatched call belongs to the captured generation even when the
    // reply reports a typed failure: an old-carrier refusal must not become a
    // definite refusal for the new generation.
    const current = this.generation.getSnapshot()
    if (current === undefined || !Object.is(current, captured)) {
      return indeterminate('the Host connection changed while the Workspace write settled')
    }
    if (!result.ok) return failure(result.error)
    return success(result.value)
  }
}
