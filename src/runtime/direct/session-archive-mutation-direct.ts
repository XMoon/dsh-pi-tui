/**
 * The Direct Workspace archive mutation adapter (SB-3).
 *
 * It calls the official in-process `ctx.workspaceRegistry.archiveSession` /
 * `unarchiveSession` and detaches their outcome. The registry serializes its
 * operations, so:
 *
 * - a typed `WorkspaceActiveSessionError` is a proven refusal that wrote
 *   nothing, and its official `activity` is preserved verbatim;
 * - a typed `WorkspaceUnknownSessionError` is a proven `session/not-found`
 *   refusal;
 * - any other failure happened AFTER the call was enqueued, so the durable
 *   result is unprovable and the outcome is `indeterminate` (never retried).
 *
 * No stop is dispatched locally: `stopActivity` is the official registry
 * option, and the archive ACK is not a stop receipt.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/direct/session-archive-mutation-direct
 */

import { safeErrorMessage } from '../process/errors.ts'
import { detachArchiveActivity } from '../session-archive-mutation-port.ts'
import type {
  SessionArchiveMutationPort,
  SessionArchiveMutationResult,
  SessionArchiveOptions,
} from '../session-archive-mutation-port.ts'

/** The minimal Host context surface this adapter needs (structural). */
export interface DirectArchiveMutationContextLike {
  get(name: string): unknown
}

/** The official registry subset the mutation needs. */
export interface DirectWorkspaceArchiveRegistryLike {
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
}

const WORKSPACE_REGISTRY = 'workspaceRegistry'

/** Read the ONE official Host Workspace registry (the Direct archive authority). */
export function directArchiveRegistry(
  ctx: DirectArchiveMutationContextLike,
): DirectWorkspaceArchiveRegistryLike | undefined {
  return ctx.get(WORKSPACE_REGISTRY) as DirectWorkspaceArchiveRegistryLike | undefined
}

/** Classify one registry rejection into the port's taxonomy. */
function archiveFailureOf(error: unknown): SessionArchiveMutationResult {
  if (typeof error === 'object' && error !== null) {
    const name = (error as { readonly name?: unknown }).name
    if (name === 'WorkspaceActiveSessionError') {
      return {
        kind: 'active-refusal',
        activity: detachArchiveActivity((error as { readonly activity?: unknown }).activity),
      }
    }
    if (name === 'WorkspaceUnknownSessionError') {
      return { kind: 'refused', code: 'session/not-found', message: safeErrorMessage(error) }
    }
  }
  return { kind: 'indeterminate', message: safeErrorMessage(error) }
}

/** The Direct archive mutation adapter. */
export class DirectSessionArchiveMutation implements SessionArchiveMutationPort {
  /** Direct cannot archive the ACTUAL current Session: leaving it is the
   *  existing explicit navigation, not a second retirement path. */
  readonly archiveCurrentSupported = false
  private readonly ctx: DirectArchiveMutationContextLike

  constructor(ctx: DirectArchiveMutationContextLike) {
    this.ctx = ctx
  }

  async archive(sessionId: string, options?: SessionArchiveOptions): Promise<SessionArchiveMutationResult> {
    const registry = directArchiveRegistry(this.ctx)
    if (registry === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host Workspace registry is unavailable' }
    }
    try {
      await registry.archiveSession(
        sessionId,
        options?.stopActivity === true ? { stopActivity: true } : undefined,
      )
      return { kind: 'archived', stopRequested: options?.stopActivity === true }
    } catch (error) {
      return archiveFailureOf(error)
    }
  }

  async unarchive(sessionId: string): Promise<SessionArchiveMutationResult> {
    const registry = directArchiveRegistry(this.ctx)
    if (registry === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host Workspace registry is unavailable' }
    }
    try {
      await registry.unarchiveSession(sessionId)
      return { kind: 'unarchived' }
    } catch (error) {
      return archiveFailureOf(error)
    }
  }
}
