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
import type {
  SessionArchiveActivity,
  SessionArchiveActivityItem,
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

/** Detach the official `SessionActivity` list into the port's display facts. */
export function detachArchiveActivity(activity: unknown): readonly SessionArchiveActivity[] {
  if (!Array.isArray(activity)) return []
  const facts: SessionArchiveActivity[] = []
  for (const entry of activity) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { readonly kind?: unknown; readonly items?: unknown }
    if (typeof record.kind !== 'string') continue
    const items: SessionArchiveActivityItem[] = []
    if (Array.isArray(record.items)) {
      for (const item of record.items) {
        if (typeof item !== 'object' || item === null) continue
        const itemRecord = item as { readonly id?: unknown; readonly label?: unknown }
        if (typeof itemRecord.id !== 'string') continue
        items.push({
          id: itemRecord.id,
          ...(typeof itemRecord.label === 'string' ? { label: itemRecord.label } : {}),
        })
      }
    }
    facts.push({ kind: record.kind, ...(items.length === 0 ? {} : { items }) })
  }
  return facts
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
