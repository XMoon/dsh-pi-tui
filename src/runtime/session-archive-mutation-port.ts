/**
 * The semantic Workspace metadata mutation port (SB-3 archive, SB-4A pin).
 *
 * Archive/unarchive and pin/unpin are official Host Workspace-registry
 * metadata writes. This port is the ONE transport-neutral seam for them: the
 * Direct adapter calls `ctx.workspaceRegistry`, the Remote adapter calls the
 * generated `remote.workspace` namespace, and both report the SAME detached
 * outcome taxonomy. It is NOT the session-tree export (`SessionArchivePort`).
 *
 * The outcome taxonomy is deliberately narrow:
 *
 * - `archived` / `unarchived` — the durable write acknowledged. `stopRequested`
 *   is true only when `archive(..., {stopActivity: true})` resolved; an archive
 *   ACK is never a stop receipt.
 * - `active-refusal` — the Host proved running work and wrote nothing. The
 *   reported `activity` names the families, unchanged.
 * - `refused` — a known typed refusal that provably did not write.
 * - `indeterminate` — the call was dispatched but its durable result cannot be
 *   proved (transport/generation/unknown fault). Never retried.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/session-archive-mutation-port
 */

import type {
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
} from './session-workspace-facts-port.ts'

/** One detached activity family that blocks an ordinary archive. */
export interface SessionArchiveActivity {
  /** The official family key (`turn`, `subagent`, `job`, `schedule`, ...). */
  readonly kind: string
  /** Per-item identity for families that carry one. */
  readonly items?: readonly SessionArchiveActivityItem[]
}

/** One active item of an activity family. */
export interface SessionArchiveActivityItem {
  readonly id: string
  /** Display label when the family carries one. */
  readonly label?: string
}

/** Detach the official `SessionActivity` list into the port's display facts.
 *  Malformed entries are dropped; the families themselves are never renamed. */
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

/** The terminal answer of one archive/unarchive mutation. */
export type SessionArchiveMutationResult =
  | { readonly kind: 'archived'; readonly stopRequested: boolean }
  | { readonly kind: 'unarchived' }
  | { readonly kind: 'active-refusal'; readonly activity: readonly SessionArchiveActivity[] }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string }
  | { readonly kind: 'indeterminate'; readonly message: string }

/** The terminal answer of one pin/unpin mutation. An already-pinned pin and an
 *  already-absent unpin are the official no-op ACKs (`pinned` / `unpinned`). */
export type SessionPinMutationResult =
  | { readonly kind: 'pinned' }
  | { readonly kind: 'unpinned' }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string }
  | { readonly kind: 'indeterminate'; readonly message: string }

/** The terminal answer of one registered-Workspace rename/remove/move/archive-all
 *  (SB-5). `moved` carries the official complete order the ACK returned;
 *  `archived-all` carries both official archive id lists. */
export type WorkspaceMutationResult =
  | { readonly kind: 'renamed'; readonly workspaceId: string; readonly title: string }
  | { readonly kind: 'removed'; readonly workspaceId: string }
  | { readonly kind: 'moved'; readonly workspaceIds: readonly string[] }
  | { readonly kind: 'environment-updated'; readonly environment: WorkspaceEnvironmentFact }
  | {
    readonly kind: 'archived-all'
    readonly workspaceId: string
    readonly archivedSessionIds: readonly string[]
    readonly newlyArchivedSessionIds: readonly string[]
  }
  | {
    readonly kind: 'active-refusal'
    readonly activeSessionCount: number
    readonly message: string
  }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string }
  | { readonly kind: 'indeterminate'; readonly message: string }

/** The terminal answer of one read-only Workspace folder availability probe. */
export type WorkspaceEnvironmentCheckResult =
  | { readonly kind: 'ok'; readonly unavailablePaths: readonly string[] }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string }

/** One registered-Workspace target of a rename/move/remove gesture. */
export interface WorkspaceMutationTarget {
  readonly workspaceId: string
  /** The Client-root observation revision the painted Folder was admitted
   *  under; a newer accepted view makes the gesture stale (zero dispatch). */
  readonly viewRevision: number
}

/** Caller choices for one archive write. */
export interface SessionArchiveOptions {
  /**
   * Ask the Host to stop the Session's running work instead of refusing. The
   * archive is written first and the stops are requested, never awaited; the
   * acknowledged archive is not a stop receipt.
   */
  readonly stopActivity?: boolean
}

/** The ONE archive mutation seam both backends serve. */
export interface SessionArchiveMutationPort {
  /** Whether this backend supports archiving its ACTUAL current Session.
   *  Direct fixes this to false (leave the current Session first); Remote
   *  keeps the ordinary current-Session archive. */
  readonly archiveCurrentSupported: boolean
  /** Archive one Session. Callers dispatch this ONCE per gesture; a typed
   *  `active-refusal` is the only path that may lead to a deliberate second
   *  call with `stopActivity: true`. */
  archive(sessionId: string, options?: SessionArchiveOptions): Promise<SessionArchiveMutationResult>
  /** Restore one archived Session to the grouping surfaces. */
  unarchive(sessionId: string): Promise<SessionArchiveMutationResult>
  /** Pin one known unarchived Session ahead of its ordinary group order. An
   *  archived or unknown Session is a typed refusal; an existing pin is the
   *  official no-write `pinned` ACK. */
  pin(sessionId: string): Promise<SessionPinMutationResult>
  /** Drop one Session from the registry-global pin set. An absent pin is the
   *  official no-write `unpinned` ACK; unpinning never requires the Session to
   *  still exist. */
  unpin(sessionId: string): Promise<SessionPinMutationResult>
  /** Rename one registered Workspace through the official Controller (which
   *  owns trim, the blank check and the same-name refusal). */
  renameWorkspace(workspaceId: string, title: string): Promise<WorkspaceMutationResult>
  /** Remove one registered Workspace. Only the registration goes: the
   *  directory, its Session logs and the archive/pin sets are untouched. */
  removeWorkspace(workspaceId: string): Promise<WorkspaceMutationResult>
  /** Archive every unarchived Session of one registered Workspace, keeping
   *  the registration. A Host `workspace/sessions-active` refusal is the
   *  definite `active-refusal` (nothing was written). */
  archiveAllWorkspaceSessions(workspaceId: string): Promise<WorkspaceMutationResult>
  /** Move one registered Workspace before `beforeWorkspaceId` in the official
   *  registry order; an omitted anchor appends. */
  moveWorkspace(workspaceId: string, beforeWorkspaceId?: string): Promise<WorkspaceMutationResult>
  /** Replace the complete folder list of one Workspace default environment. */
  updateWorkspaceEnvironment?(
    environmentId: string,
    resources: readonly WorkspaceEnvironmentResource[],
  ): Promise<WorkspaceMutationResult>
  /** Ask the Host which folders are unavailable now; a pure read. */
  checkWorkspaceEnvironmentResources?(
    resources: readonly WorkspaceEnvironmentResource[],
    signal?: AbortSignal,
  ): Promise<WorkspaceEnvironmentCheckResult>
}
