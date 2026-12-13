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
 * view, a carrier loss or an unclear permission. Only at the ready→unknown
 * boundary is the selection the root had REALLY listed in its last accepted
 * membership remembered, so a later COMPLETE baseline that no longer lists
 * that same id/revision may revoke it — never claiming the directory was
 * deleted, only that its create authority is gone. A ready view that never
 * listed the selection (e.g. a Verify ACK whose upsert has not landed yet) is
 * no proof, and nothing is guessed from absence.
 *
 * @returns the disposer that detaches the consumer from the observation.
 */
export function bindWorkspaceRemovalToNextIntent(
  observation: Pick<WorkspaceArchiveObservation, 'subscribe' | 'snapshot'>,
  nextIntent: Pick<WorkspaceNextIntentOwner, 'revokeRemovedWorkspace' | 'snapshot' | 'subscribe'>,
): () => void {
  /** The selection the root's LAST ACCEPTED READY membership REALLY listed,
   *  captured whenever a ready view names the confirmed selection (on every
   *  accepted membership frame and every selection change; never a second
   *  roster — one id/revision witness). A same-generation `replace`/`order`
   *  that merely omits the id does NOT clear it: that omission may be a
   *  pending delete rolling back, or a real delete whose proof is still
   *  owed; only a real `remove`, a consumed baseline or a different selection
   *  retires it. */
  let provenSelection: { readonly workspaceId: string; readonly revision: number } | undefined
  const rememberProvenSelection = (): void => {
    const view = observation.snapshot()
    const confirmed = nextIntent.snapshot()
    const intent = confirmed.intent
    if (view.state !== 'ready' || intent?.kind !== 'workspace-id') {
      // A different (or no) selection owns the surface: the old proof is
      // nobody's and must never revoke the newer choice.
      if (intent?.kind !== 'workspace-id' || provenSelection?.workspaceId !== intent.workspaceId) {
        provenSelection = undefined
      }
      return
    }
    if (provenSelection?.workspaceId !== intent.workspaceId) provenSelection = undefined
    if (view.items.some(item => item.workspaceId === intent.workspaceId)) {
      provenSelection = { workspaceId: intent.workspaceId, revision: confirmed.revision }
    }
    // else: the ready view omits the current selection — keep any proof of
    // that SAME selection (an omission is not a deletion) and never invent one.
  }
  // The subscription is silent on attach: a view the root already proved is
  // read once now so the starting point has no gap.
  rememberProvenSelection()
  const offIntent = nextIntent.subscribe(rememberProvenSelection)
  const offObservation = observation.subscribe((frame) => {
    if (frame?.type === 'remove') {
      // A real remove reaches the ONE next-intent owner (exact id, idempotent).
      // It retires the witness ONLY when it names the witnessed selection: an
      // unrelated remove must not throw away the proof that B is still listed,
      // which a later loss + complete baseline still needs.
      if (provenSelection?.workspaceId === frame.workspaceId) provenSelection = undefined
      nextIntent.revokeRemovedWorkspace(frame.workspaceId)
      return
    }
    // The generation replacement and the recovering stream both report the
    // loss; neither carries a membership, so the last accepted proof stands.
    if (frame === undefined || frame.type === 'invalidated') return
    if (frame.type === 'baseline') {
      // A COMPLETE baseline consumes the proof BEFORE it is re-derived from
      // the new view: the same selection still being current and really absent
      // from the complete list loses its create authority.
      const witness = provenSelection
      provenSelection = undefined
      const confirmed = nextIntent.snapshot()
      if (witness !== undefined && confirmed.intent?.kind === 'workspace-id'
        && confirmed.intent.workspaceId === witness.workspaceId
        && confirmed.revision === witness.revision
        && !frame.items.some(item => item.workspaceId === witness.workspaceId)) {
        nextIntent.revokeRemovedWorkspace(witness.workspaceId)
        return
      }
    }
    if (frame.type === 'baseline' || frame.type === 'replace' || frame.type === 'upsert') {
      // Every accepted membership frame re-derives the proof from the view it
      // produced; a confirmed selection the view does not list is no proof.
      rememberProvenSelection()
    }
  })
  return () => {
    offObservation()
    offIntent()
  }
}
