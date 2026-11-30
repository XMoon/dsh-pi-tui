/**
 * Native-local correction of official subagent activity facts.
 *
 * Membership, order, parent edges and branch diagnostics stay owned by the
 * shared RemoteTaskReader. Preparation converts the reader's display-level
 * `activity` into a detached Native sample: an actual Session-list row is
 * authoritative; a known native child missing that row gets one passive
 * `session.state` read. Synchronous settlement then rechecks the sample-local
 * roster witnesses at the Native publication boundary.
 */

export interface NativeSubagentActivityRoster {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, { readonly running: boolean } | undefined>>
}

export type NativeSubagentStateResult =
  | { readonly ok: true; readonly value: { readonly running: unknown } }
  | { readonly ok: false; readonly error: unknown }

export type NativeSubagentActivityEntry =
  | {
    readonly kind: 'child'
    readonly id: string
    readonly label?: string
    readonly mode: 'one-shot' | 'continuable' | 'external'
    readonly activity: 'running' | 'inactive'
    readonly hasChildren: boolean
    readonly parentId: string
    readonly depth: number
    readonly path?: string
  }
  | {
    readonly kind: 'diagnostic'
    readonly id: string
    readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    readonly parentId: string
    readonly depth: number
  }

export interface NativeSubagentSnapshotFacts {
  readonly parentSessionId: string
  readonly parentAvailable: boolean
  readonly descendants: readonly NativeSubagentActivityEntry[]
}

export type NativeSubagentActivityOutcome =
  | { readonly kind: 'ok'; readonly value: NativeSubagentSnapshotFacts }
  | { readonly kind: 'abandoned' }

export interface PreparedNativeSubagentActivity {
  readonly parentSessionId: string
  readonly descendants: readonly NativeSubagentActivityEntry[]
  readonly actualWitnesses: readonly { readonly id: string; readonly running: boolean | undefined }[]
}

export interface NativeSubagentActivityDeps {
  readonly roster: () => NativeSubagentActivityRoster
  /** Official presence evidence for the requested parent beyond the shared roster. */
  readonly parentEvidence: () => boolean
  readonly state: (sessionId: string, signal: AbortSignal) => Promise<NativeSubagentStateResult>
  /** The caller's original capture: generation, binding, close and release. */
  readonly isCurrent: () => boolean
}

function unavailableDiagnostic(
  entry: { readonly id: string; readonly parentId: string; readonly depth: number },
): NativeSubagentActivityEntry {
  return { kind: 'diagnostic', id: entry.id, reason: 'unavailable', parentId: entry.parentId, depth: entry.depth }
}

/** Prepare one detached sample without owning subscriptions, retry or cache. */
export async function prepareNativeSubagentActivity(
  snapshot: NativeSubagentSnapshotFacts,
  deps: NativeSubagentActivityDeps,
  signal: AbortSignal,
): Promise<PreparedNativeSubagentActivity | undefined> {
  if (signal.aborted || !deps.isCurrent()) return undefined

  const roster = deps.roster()
  const actualIds = new Set(roster.ids)
  const descendants: NativeSubagentActivityEntry[] = []
  const actualWitnesses: Array<{ readonly id: string; readonly running: boolean | undefined }> = []
  for (const entry of snapshot.descendants) {
    if (entry.kind !== 'child') {
      descendants.push(entry)
      continue
    }
    if (entry.mode === 'external') {
      descendants.push({
        kind: 'diagnostic',
        id: entry.id,
        reason: 'unsupported',
        parentId: entry.parentId,
        depth: entry.depth,
      })
      continue
    }
    if (entry.mode !== 'one-shot' && entry.mode !== 'continuable') {
      descendants.push(unavailableDiagnostic(entry))
      continue
    }
    const row = actualIds.has(entry.id) ? roster.byId[entry.id] : undefined
    if (row !== undefined && typeof row.running === 'boolean') {
      actualWitnesses.push({ id: entry.id, running: row.running })
      descendants.push({ ...entry, activity: row.running ? 'running' : 'inactive' })
      continue
    }
    if (signal.aborted || !deps.isCurrent()) return undefined
    actualWitnesses.push({ id: entry.id, running: undefined })
    let result: NativeSubagentStateResult
    try {
      result = await deps.state(entry.id, signal)
    } catch {
      if (signal.aborted || !deps.isCurrent()) return undefined
      descendants.push(unavailableDiagnostic(entry))
      continue
    }
    if (signal.aborted || !deps.isCurrent()) return undefined
    if (!result.ok || typeof result.value.running !== 'boolean') {
      descendants.push(unavailableDiagnostic(entry))
      continue
    }
    descendants.push({ ...entry, activity: result.value.running ? 'running' : 'inactive' })
  }
  if (signal.aborted || !deps.isCurrent()) return undefined
  return {
    parentSessionId: snapshot.parentSessionId,
    descendants,
    actualWitnesses,
  }
}

/**
 * Finalize a prepared sample synchronously at the public publication boundary.
 * No await may separate this authority check from the Native listener call.
 */
export function settleNativeSubagentActivity(
  prepared: PreparedNativeSubagentActivity,
  deps: NativeSubagentActivityDeps,
  signal: AbortSignal,
): NativeSubagentActivityOutcome {
  if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
  const currentRoster = deps.roster()
  const currentIds = new Set(currentRoster.ids)
  for (const witness of prepared.actualWitnesses) {
    const row = currentIds.has(witness.id) ? currentRoster.byId[witness.id] : undefined
    const running = typeof row?.running === 'boolean' ? row.running : undefined
    if (running !== witness.running) return { kind: 'abandoned' }
  }
  const parentAvailable = currentRoster.byId[prepared.parentSessionId] !== undefined || deps.parentEvidence()
  if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
  return {
    kind: 'ok',
    value: {
      parentSessionId: prepared.parentSessionId,
      parentAvailable,
      descendants: prepared.descendants,
    },
  }
}
