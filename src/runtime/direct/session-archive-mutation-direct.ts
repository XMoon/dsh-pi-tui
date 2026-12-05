/**
 * The Direct Workspace metadata mutation adapter (SB-3 archive, SB-4A pin).
 *
 * It calls the official in-process `ctx.workspaceRegistry` metadata writes and
 * detaches their outcome. The registry serializes its operations, so:
 *
 * - a typed `WorkspaceActiveSessionError` is a proven refusal that wrote
 *   nothing, and its official `activity` is preserved verbatim;
 * - typed `WorkspaceUnknownSessionError` / `WorkspaceArchivedSessionPinError`
 *   are proven refusals that wrote nothing;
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
  SessionPinMutationResult,
  WorkspaceMutationResult,
} from '../session-archive-mutation-port.ts'

/** The minimal Host context surface this adapter needs (structural). */
export interface DirectArchiveMutationContextLike {
  get(name: string): unknown
}

/** The official registry subset the archive/pin mutation needs. */
export interface DirectWorkspaceArchiveRegistryLike {
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  pinSession(sessionId: string): Promise<void>
  unpinSession(sessionId: string): Promise<void>
}

/** The official `WorkspaceController` subset the registered-Workspace
 *  rename/remove/move need. It is the SAME in-process service a Remote caller
 *  reaches through the generated `workspace` namespace. */
export interface DirectWorkspaceControllerLike {
  rename(request: { readonly workspaceId: string; readonly title: string }): Promise<{ readonly workspace: { readonly workspaceId: string; readonly title: string } }>
  delete(request: { readonly workspaceId: string }): Promise<{ readonly deleted: true }>
  insertBefore(request: { readonly workspaceId: string; readonly beforeWorkspaceId?: string }): Promise<{ readonly workspaceIds: readonly string[] }>
}

const WORKSPACE_REGISTRY = 'workspaceRegistry'
const WORKSPACE_CONTROLLER = 'workspaceController'

/** Read the ONE official Host Workspace registry (the Direct archive authority). */
export function directArchiveRegistry(
  ctx: DirectArchiveMutationContextLike,
): DirectWorkspaceArchiveRegistryLike | undefined {
  return ctx.get(WORKSPACE_REGISTRY) as DirectWorkspaceArchiveRegistryLike | undefined
}

/** Read the ONE official in-process Workspace Controller (the Direct
 *  registered-Workspace mutation authority). */
export function directWorkspaceController(
  ctx: DirectArchiveMutationContextLike,
): DirectWorkspaceControllerLike | undefined {
  return ctx.get(WORKSPACE_CONTROLLER) as DirectWorkspaceControllerLike | undefined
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

/** Classify one pin/unpin rejection. The archived refusal is the official
 *  request rejection the Remote controller exposes as `gateway/bad-request`;
 *  this adapter keeps that SAME code instead of inventing a pin-only error. */
function pinFailureOf(error: unknown): SessionPinMutationResult {
  if (typeof error === 'object' && error !== null) {
    const name = (error as { readonly name?: unknown }).name
    if (name === 'WorkspaceUnknownSessionError') {
      return { kind: 'refused', code: 'session/not-found', message: safeErrorMessage(error) }
    }
    if (name === 'WorkspaceArchivedSessionPinError') {
      return { kind: 'refused', code: 'gateway/bad-request', message: safeErrorMessage(error) }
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

  async pin(sessionId: string): Promise<SessionPinMutationResult> {
    const registry = directArchiveRegistry(this.ctx)
    if (registry === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host Workspace registry is unavailable' }
    }
    try {
      await registry.pinSession(sessionId)
      return { kind: 'pinned' }
    } catch (error) {
      return pinFailureOf(error)
    }
  }

  async unpin(sessionId: string): Promise<SessionPinMutationResult> {
    const registry = directArchiveRegistry(this.ctx)
    if (registry === undefined) {
      return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host Workspace registry is unavailable' }
    }
    try {
      await registry.unpinSession(sessionId)
      return { kind: 'unpinned' }
    } catch (error) {
      return pinFailureOf(error)
    }
  }

  async renameWorkspace(workspaceId: string, title: string): Promise<WorkspaceMutationResult> {
    const controller = directWorkspaceController(this.ctx)
    if (controller === undefined) return controllerUnavailable()
    try {
      const { workspace } = await controller.rename({ workspaceId, title })
      return { kind: 'renamed', workspaceId: workspace.workspaceId, title: workspace.title }
    } catch (error) {
      return workspaceFailureOf(error)
    }
  }

  async removeWorkspace(workspaceId: string): Promise<WorkspaceMutationResult> {
    const controller = directWorkspaceController(this.ctx)
    if (controller === undefined) return controllerUnavailable()
    try {
      await controller.delete({ workspaceId })
      return { kind: 'removed', workspaceId }
    } catch (error) {
      return workspaceFailureOf(error)
    }
  }

  async moveWorkspace(workspaceId: string, beforeWorkspaceId?: string): Promise<WorkspaceMutationResult> {
    const controller = directWorkspaceController(this.ctx)
    if (controller === undefined) return controllerUnavailable()
    try {
      const { workspaceIds } = await controller.insertBefore({
        workspaceId,
        ...(beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId }),
      })
      return { kind: 'moved', workspaceIds }
    } catch (error) {
      return workspaceFailureOf(error)
    }
  }
}

function controllerUnavailable(): WorkspaceMutationResult {
  return { kind: 'refused', code: 'workspace/unavailable', message: 'the Host Workspace controller is unavailable' }
}

/** Classify one Controller rejection. The official typed request refusals
 *  (`gateway/bad-request`, `workspace/name-conflict`, `workspace/not-found`)
 *  prove no write happened; every other failure happened after the call was
 *  enqueued, so its durable result is unprovable. */
function workspaceFailureOf(error: unknown): WorkspaceMutationResult {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code
    if (code === 'gateway/bad-request' || code === 'workspace/name-conflict' || code === 'workspace/not-found') {
      return { kind: 'refused', code, message: safeErrorMessage(error) }
    }
  }
  return { kind: 'indeterminate', message: safeErrorMessage(error) }
}
