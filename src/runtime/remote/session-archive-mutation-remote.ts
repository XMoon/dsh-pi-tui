/**
 * The Remote Workspace archive mutation adapter (SB-3).
 *
 * It addresses the official generated `remote.workspace` namespace over the
 * SAME authenticated Client Connection and reports the ONE detached outcome
 * taxonomy. The wire facts are preserved: `workspace/session-active` keeps its
 * real `details.activity`, `session/not-found` is a proven refusal, and every
 * other failure of a DISPATCHED call is `indeterminate` — never retried.
 *
 * A reply from a superseded Connection generation is not applied to the new
 * scope; it is `indeterminate` because the call was already dispatched.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-archive-mutation-remote
 */

import { safeErrorMessage } from '../process/errors.ts'
import { detachArchiveActivity } from '../session-archive-mutation-port.ts'
import {
  remoteFailureCode,
  remoteFailureMessage,
} from './write-failure.ts'
import type {
  SessionArchiveMutationPort,
  SessionArchiveMutationResult,
  SessionArchiveOptions,
} from '../session-archive-mutation-port.ts'
import type { RemoteConnectionGenerationSource } from './session-reader-remote.ts'
import type { RemoteReadResult } from './session-reader-remote.ts'

/** The official generated `workspace` mutation face (`WorkspaceController`). */
export interface RemoteWorkspaceArchiveNamespaceLike {
  archiveSession(request: {
    readonly sessionId: string
    readonly stopActivity?: boolean
  }): Promise<RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>>
  unarchiveSession(request: {
    readonly sessionId: string
  }): Promise<RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>>
}

/** Proved refusals that never dispatched a business write. */
const REMOTE_ARCHIVE_REFUSAL_CODES = new Set([
  'session/not-found',
  'workspace/not-found',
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
    }), captured, { kind: 'archived', stopRequested: stopActivity })
  }

  async unarchive(sessionId: string): Promise<SessionArchiveMutationResult> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host connection is not ready' }
    }
    return this.settle(async () => await this.workspace.unarchiveSession({ sessionId }), captured, { kind: 'unarchived' })
  }

  private async settle(
    dispatch: () => Promise<RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>>,
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    success: SessionArchiveMutationResult,
  ): Promise<SessionArchiveMutationResult> {
    let result: RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>
    try {
      result = await dispatch()
    } catch (error) {
      // The call was dispatched: a thrown carrier failure leaves the durable
      // result unprovable. It is never a definite refusal.
      return { kind: 'indeterminate', message: safeErrorMessage(error) }
    }
    // The dispatched call belongs to the captured generation even when the
    // reply reports a typed failure: an old-carrier refusal must not become a
    // definite refusal for the new generation.
    const current = this.generation.getSnapshot()
    if (current === undefined || !Object.is(current, captured)) {
      return {
        kind: 'indeterminate',
        message: 'the Host connection changed while the Workspace write settled',
      }
    }
    if (!result.ok) return remoteArchiveFailureOf(result.error)
    return success
  }
}
