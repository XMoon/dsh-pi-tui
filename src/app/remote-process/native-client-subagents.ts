/**
 * Native-local correction of official subagent activity facts.
 *
 * Membership, order, parent edges and branch diagnostics stay owned by the
 * shared RemoteTaskReader. This mapper only converts the reader's display-level
 * `activity` into a truthful Native sample: an actual Session-list row is
 * authoritative; a known native child missing that row gets one passive
 * `session.state` read. A failed sample stays a branch-local diagnostic, never
 * a fabricated `inactive`.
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

export interface NativeSubagentActivityFailure {
  readonly kind: 'unavailable'
  readonly code: string
  readonly message: string
}

export type NativeSubagentActivityOutcome =
  | { readonly kind: 'ok'; readonly value: NativeSubagentSnapshotFacts }
  | { readonly kind: 'abandoned' }
  | NativeSubagentActivityFailure

export interface NativeSubagentActivityDeps {
  readonly roster: () => NativeSubagentActivityRoster | undefined
  /** Official presence evidence for the requested parent beyond the shared roster. */
  readonly parentEvidence: () => boolean
  readonly state: (sessionId: string, signal: AbortSignal) => Promise<NativeSubagentStateResult>
  /** The caller's original capture: generation, binding, close and release. */
  readonly isCurrent: () => boolean
}

function unavailable(code: string, message: string): NativeSubagentActivityFailure {
  return { kind: 'unavailable', code, message }
}

function unavailableDiagnostic(
  entry: { readonly id: string; readonly parentId: string; readonly depth: number },
): NativeSubagentActivityEntry {
  return { kind: 'diagnostic', id: entry.id, reason: 'unavailable', parentId: entry.parentId, depth: entry.depth }
}

/**
 * Correct one reader sample without owning subscriptions, retry, cache or a
 * second descendant tree. `abandoned` means the caller's currentness changed
 * and no result from this sample may be published.
 */
export async function mapNativeSubagentActivity(
  snapshot: NativeSubagentSnapshotFacts | undefined,
  deps: NativeSubagentActivityDeps,
  signal: AbortSignal,
): Promise<NativeSubagentActivityOutcome> {
  if (snapshot === undefined) {
    return unavailable('NATIVE_SUBAGENTS_UNAVAILABLE', 'The official subagent catalog is unavailable.')
  }
  if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }

  const roster = deps.roster()
  const actualIds = new Set(roster?.ids ?? [])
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
    const row = actualIds.has(entry.id) ? roster?.byId[entry.id] : undefined
    if (row !== undefined && typeof row.running === 'boolean') {
      actualWitnesses.push({ id: entry.id, running: row.running })
      descendants.push({ ...entry, activity: row.running ? 'running' : 'inactive' })
      continue
    }
    if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
    actualWitnesses.push({ id: entry.id, running: undefined })
    let result: NativeSubagentStateResult
    try {
      result = await deps.state(entry.id, signal)
    } catch {
      if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
      descendants.push(unavailableDiagnostic(entry))
      continue
    }
    if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
    if (!result.ok || typeof result.value.running !== 'boolean') {
      descendants.push(unavailableDiagnostic(entry))
      continue
    }
    descendants.push({ ...entry, activity: result.value.running ? 'running' : 'inactive' })
  }
  if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
  const currentRoster = deps.roster()
  if (currentRoster === undefined || signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
  const currentIds = new Set(currentRoster.ids)
  for (const witness of actualWitnesses) {
    const row = currentIds.has(witness.id) ? currentRoster.byId[witness.id] : undefined
    const running = typeof row?.running === 'boolean' ? row.running : undefined
    if (running !== witness.running) return { kind: 'abandoned' }
  }
  const parentAvailable = currentRoster.byId[snapshot.parentSessionId] !== undefined || deps.parentEvidence()
  if (signal.aborted || !deps.isCurrent()) return { kind: 'abandoned' }
  return {
    kind: 'ok',
    value: {
      parentSessionId: snapshot.parentSessionId,
      parentAvailable,
      descendants,
    },
  }
}
