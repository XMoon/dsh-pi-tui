import type { WorkspaceArchiveObservation } from './workspace-archive-observation.ts'
import type { WorkspaceNextIntentOwner } from './workspace-next-intent.ts'

/**
 * The ONE root→next-intent consumer (SB-5). A real committed `remove` of the
 * confirmed next-create Workspace revokes that selection even when no Browser
 * is open. It must be wired once per runner lifetime, before the first
 * preflight/activation, and disposed with the runner.
 *
 * What is deliberately NOT a deletion: a same-generation `replace`/`order`
 * that omits the id (a pending delete can roll its order back), an unknown
 * view, a carrier loss or an unclear permission. Only after an invalidation is
 * the previously PROVEN confirmed selection remembered, so a later COMPLETE
 * baseline that really no longer lists that same id/revision may revoke it —
 * never claiming the directory was deleted, only that its create authority
 * is gone. Without an old proof nothing is guessed from absence.
 *
 * @returns the disposer that detaches the consumer from the observation.
 */
export function bindWorkspaceRemovalToNextIntent(
  observation: Pick<WorkspaceArchiveObservation, 'subscribe' | 'snapshot'>,
  nextIntent: Pick<WorkspaceNextIntentOwner, 'revokeRemovedWorkspace' | 'snapshot'>,
): () => void {
  let rootProvedReady = observation.snapshot().state === 'ready'
  let provenSelection: { readonly workspaceId: string; readonly revision: number } | undefined
  const rememberProvenSelection = (): void => {
    const confirmed = nextIntent.snapshot()
    provenSelection = rootProvedReady && confirmed.intent?.kind === 'workspace-id'
      ? { workspaceId: confirmed.intent.workspaceId, revision: confirmed.revision }
      : undefined
  }
  // The subscription is silent on attach: a view the root already proved is
  // read once now so the starting point has no gap.
  rememberProvenSelection()
  return observation.subscribe((frame) => {
    if (frame?.type === 'remove') {
      provenSelection = undefined
      nextIntent.revokeRemovedWorkspace(frame.workspaceId)
      return
    }
    if (frame === undefined || frame.type === 'invalidated') {
      // The proof is being withdrawn: remember only what the root PROVED.
      rememberProvenSelection()
      rootProvedReady = false
      return
    }
    if (frame.type === 'baseline' || frame.type === 'replace') rootProvedReady = true
    if (frame.type !== 'baseline') return
    const witness = provenSelection
    provenSelection = undefined
    if (witness === undefined) return
    const confirmed = nextIntent.snapshot()
    if (confirmed.intent?.kind !== 'workspace-id'
      || confirmed.intent.workspaceId !== witness.workspaceId
      || confirmed.revision !== witness.revision) return
    if (frame.items.some(item => item.workspaceId === witness.workspaceId)) return
    nextIntent.revokeRemovedWorkspace(witness.workspaceId)
  })
}
