/**
 * Transcript disclosure store (Phase 2B): the single owner of the transcript
 * surface's disclosure state — message/pending/sub-call/Workflow overrides,
 * container (Focus turn, Work span, Context cluster) expansions, image
 * occurrence collapse, and Thinking detail. The facade keeps only read-only
 * accessors and delegates user actions here through a narrow host seam.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript/disclosure-store
 */

import { isFocusDisplayPreset, type DisplayPreset } from '../../../domain/display/preset.ts'
import { isSurfacedInteractionTool, transcriptTurnOf } from '../../../domain/transcript/semantics.ts'
import type { ScrollView } from '@xmoon76/pi-tui'
import type { TranscriptMessage, TurnActivity } from '../../../transcript.ts'
import type { PendingTailRow } from '../../../app/surface/pending-presentation.ts'
import {
  EXPAND_RECENT_TURNS,
  isDeliveredFilesDisclosureCandidate,
  isFocusSecondaryDisclosure,
  isFoldableMessageDisclosure,
  isStandaloneCompactionDisclosure,
  isUserMessageDisclosureCandidate,
} from '../../app/disclosure.ts'
import { pendingUserDisclosureKey } from '../../app/transcript-values.ts'
import type {
  CanonicalTranscriptIndex,
  ExpandHint,
  FocusFullscreenViewportIntent,
  FocusProjectionFacts,
  LocalShellEntry,
  TranscriptRebuildReason,
  TranscriptRenderBlock,
  TranscriptSearchPresentationTarget,
  TranscriptViewportAnchor,
  TranscriptViewportAnchorEdge,
  UserDisclosureHit,
} from '../../app/types.ts'
import { DELIVERED_FILES_FOLDED_LIMIT } from '../../components/transcript-leaves.ts'
import { isLocalShellCard } from '../../components/transcript/local-shell-card.ts'
import type { ContextCluster } from '../../transcript/context-structure.ts'
import { displayPolicyFor } from '../../transcript/display-policy.ts'
import { workContextCarriageOf, type TranscriptWorkSpan } from '../../transcript/structure.ts'
import {
  advanceWorkflowDisclosureState,
  effectiveWorkflowPhaseOpen,
  effectiveWorkflowRunOpen,
  type WorkflowRunDisclosureState,
} from '../../transcript/workflow-disclosure.ts'
import {
  workflowPhasePresentations,
  type WorkflowPhasePresentation,
} from '../../transcript/workflow-presentation.ts'
import type { TranscriptMessageRenderState } from './message-renderer.ts'

/** One-shot plan inspection source facts consumed by disclosure rules. */
export interface TranscriptPlanInspectionSnapshot {
  readonly message: TranscriptMessage
  readonly subCallId?: string
}

/** The narrow TuiApp composition seam the disclosure store reads and calls. */
export interface TranscriptDisclosureHost {
  // ── Projection / surface environment ───────────────────────────────────
  displayPreset(): DisplayPreset
  isFullscreen(): boolean
  fullscreenScroll(): ScrollView | undefined
  messages(): readonly TranscriptMessage[]
  turnActivities(): ReadonlyMap<number, TurnActivity>
  pendingTailRows(): readonly PendingTailRow[]
  localMessages(): readonly LocalShellEntry[]
  canonicalStructureIndex(): CanonicalTranscriptIndex
  focusProjectionFacts(): FocusProjectionFacts | undefined
  focusProjectionExpandedTurns(): ReadonlySet<number>
  focusProjectionExpandedTurnsBase(): ReadonlySet<number>
  openWorkRunMembers(): ReadonlySet<TranscriptMessage>
  workSpanExpanded(span: TranscriptWorkSpan): boolean
  workSpanTemporarilyRevealed(span: TranscriptWorkSpan): boolean
  contextClusterExpanded(cluster: ContextCluster): boolean
  contextClusterDefaultExpanded(): boolean
  localShellEntryInCurrentWindow(entry: LocalShellEntry): boolean

  // ── Search / plan presentation queries ─────────────────────────────────
  searchTarget(): TranscriptSearchPresentationTarget | undefined
  searchRevealedMessage(): TranscriptMessage | undefined
  searchTargetTurn(): number | undefined
  searchTargetPhaseKey(): string | undefined
  searchForcesWorkflowRunOpen(runId: string): boolean
  searchForcesWorkflowPhaseOpen(runId: string, phaseKey: string): boolean
  searchForcesMessageExpanded(message: TranscriptMessage): boolean
  searchForcesSubCall(subCallId: string): boolean
  searchRevealsWork(owner: TranscriptMessage): boolean
  searchRevealsCluster(owner: TranscriptMessage): boolean
  planInspection(): TranscriptPlanInspectionSnapshot | undefined
  planInspectionTurn(): number | undefined
  planRevealsWork(owner: TranscriptMessage): boolean
  planRevealsCluster(owner: TranscriptMessage): boolean
  suppressSearchReveal(): void
  suppressSearchSubCall(subCallId: string): void
  revokePlanInspectionLease(): void

  // ── Disclosure capability & fold predicates ────────────────────────────
  forcesMessageExpandedTemporarily(message: TranscriptMessage): boolean
  isHostUserDisclosure(message: TranscriptMessage): boolean
  userMessageCompactsAtCurrentWidth(message: Extract<TranscriptMessage, { kind: 'user' }>): boolean
  pendingUserCompactsAtCurrentWidth(row: Extract<PendingTailRow, { kind: 'user' }>['row']): boolean
  messageFoldDisclosureAvailable(): boolean
  thinkingDisclosureAvailable(): boolean
  userFoldHint(): ExpandHint
  ordinaryFoldHint(): ExpandHint
  deliveredFilesMasterOwned(): boolean
  deliveredFilesPointerOwned(): boolean
  deliveredFilesEntryAvailable(): boolean
  displayWorkspaceRoot(): string | undefined
  hasActionCardTail(message: TranscriptMessage): boolean
  hasActionCardPort(): boolean
  expandBoundary(): number
  userExpandBoundary(): number
  isInsideExpandedFocus(message: TranscriptMessage, boundary: number): boolean

  // ── Viewport / rebuild actions ─────────────────────────────────────────
  clearFocusLiveHeightState(): void
  rebuildMessages(
    reason?: TranscriptRebuildReason,
    projectionExpanded?: ReadonlySet<number>,
    blocks?: readonly TranscriptRenderBlock[],
  ): void
  applyFullscreenFollowEndViewport(): void
  applyFullscreenPreserveViewport(previousScrollTop: number): void
  applyFullscreenFocusTurnAnchor(turn: number | undefined): void
  captureTranscriptViewportAnchor(): TranscriptViewportAnchor | undefined
  restoreTranscriptViewportAnchor(
    anchor: TranscriptViewportAnchor,
    edge?: TranscriptViewportAnchorEdge,
  ): boolean
  topmostVisibleExpandedFocusTurn(): number | undefined
  requestRender(): void
}

interface WorkflowSeenSnapshot {
  members: Extract<TranscriptMessage, { kind: 'workflow' }>['members']
  status: Extract<TranscriptMessage, { kind: 'workflow' }>['status']
}

/**
 * Owns every transcript disclosure map/set and the disclosure transitions
 * that mutate them.
 */
export class TranscriptDisclosureStore {
  private readonly host: TranscriptDisclosureHost

  private readonly expandedOverrideMap = new Map<TranscriptMessage, boolean>()
  private readonly pendingUserExpandedMap = new Map<string, boolean>()
  private readonly subCallExpandedSet = new Set<string>()
  private subCallExpandedRevisionValue = 0
  private transcriptDetailExpandedValue = false
  private thinkingExpandedValue = false
  private readonly workflowDisclosureMap = new Map<string, WorkflowRunDisclosureState>()
  private readonly workflowSeenMap = new Map<string, WorkflowSeenSnapshot>()
  private workflowDisclosureRevisionValue = 0
  private readonly collapsedOccurrencesMap = new Map<TranscriptMessage, Set<number>>()
  private readonly focusExpandedTurnsSet = new Set<number>()
  private readonly focusExpansionsStackList: Set<number>[] = []
  private readonly expandedWorkOwnersSet = new Set<TranscriptMessage>()
  private readonly expandedContextClusterOwnersSet = new Set<TranscriptMessage>()

  constructor(host: TranscriptDisclosureHost) {
    this.host = host
  }

  // ── Read-only state accessors (facade getters / renderer host) ──────────

  expandedOverrides(): Map<TranscriptMessage, boolean> {
    return this.expandedOverrideMap
  }

  subCallExpandedValues(): Set<string> {
    return this.subCallExpandedSet
  }

  subCallExpandedRevision(): number {
    return this.subCallExpandedRevisionValue
  }

  collapsedOccurrences(): Map<TranscriptMessage, Set<number>> {
    return this.collapsedOccurrencesMap
  }

  workflowDisclosures(): Map<string, WorkflowRunDisclosureState> {
    return this.workflowDisclosureMap
  }

  workflowDisclosureRevision(): number {
    return this.workflowDisclosureRevisionValue
  }

  focusExpandedTurns(): ReadonlySet<number> {
    return this.focusExpandedTurnsSet
  }

  expandedWorkOwners(): ReadonlySet<TranscriptMessage> {
    return this.expandedWorkOwnersSet
  }

  expandedContextClusterOwners(): ReadonlySet<TranscriptMessage> {
    return this.expandedContextClusterOwnersSet
  }

  isTranscriptDetailExpanded(): boolean {
    return this.transcriptDetailExpandedValue
  }

  isThinkingExpanded(): boolean {
    return this.thinkingExpandedValue
  }

  /** Read one durable message override WITHOUT exposing mutation to callers. */
  expandedOverrideOf(message: TranscriptMessage): boolean | undefined {
    return this.expandedOverrideMap.get(message)
  }

  /** Set (or clear) the Ctrl+O detail master value. Returns whether it changed. */
  setTranscriptDetailExpanded(expanded: boolean): boolean {
    if (this.transcriptDetailExpandedValue === expanded) return false
    this.transcriptDetailExpandedValue = expanded
    return true
  }

  // ── Thinking bulk preference ────────────────────────────────────────────

  /** Drop every per-message Thinking override. Returns whether any was removed. */
  clearThinkingExpansionOverrides(): boolean {
    let removed = false
    for (const message of this.expandedOverrideMap.keys()) {
      if (message.kind !== 'thinking') continue
      this.expandedOverrideMap.delete(message)
      removed = true
    }
    return removed
  }

  /** Set the Thinking bulk preference AFTER the caller cleared overrides. */
  setThinkingExpandedValue(expanded: boolean): void {
    this.thinkingExpandedValue = expanded
  }

  /** Flip the Thinking bulk preference and return the new value. */
  toggleThinkingExpandedValue(): boolean {
    this.thinkingExpandedValue = !this.thinkingExpandedValue
    return this.thinkingExpandedValue
  }

  // ── Disclosure transitions ─────────────────────────────────────────────

  /**
   * Toggle one turn's Thought disclosure (click on the header — plan §16.1).
   * Running turns are toggleable; turn/end never reverts the choice. Closing
   * is a COLLAPSE ALL: the turn's secondary expansions are cleared with it
   * (plan §6/§18), so reopening shows the process timeline compact again.
   */
  toggleFocusTurn(turn: number): void {
    // The EFFECTIVE open state includes a granted search-only reveal, which is
    // not written into `focusExpandedTurns`: the first explicit click on a
    // search-opened Thought must collapse it (and revoke the reveal), never
    // re-expand as a no-op.
    if (this.focusExpandedTurnsSet.has(turn)
      || this.host.searchTargetTurn() === turn
      || this.planInspectionOpensTurn(turn)) {
      this.collapseFocusTurn(turn, { fullscreenViewport: 'anchor-turn' })
      return
    }
    // Snapshot the scroll intent BEFORE the disclosure mutation / rebuild
    // (plan 2026-08-25 §23): after the layout changes the ScrollView no
    // longer reports the user's pre-click position.
    const scroll = this.host.fullscreenScroll()
    const previousScrollTop = scroll?.scrollTop ?? 0
    const wasFollowingEnd = scroll?.isFollowingEnd === true
    // Unknown activity state defaults to preserve — never steal the
    // viewport on incomplete information (plan §4.3: `turnActivities.get`
    // returning undefined is "cannot reliably judge running").
    const activity = this.host.turnActivities().get(turn)
    const shouldFollowEnd = wasFollowingEnd && activity !== undefined && !activity.completed
    this.setFocusTurnExpanded(turn, true, {
      fullscreenViewport: shouldFollowEnd ? 'follow-end' : 'preserve',
      previousScrollTop,
    })
  }

  /** Force one turn's Thought open (transcript-search jumps — plan §23:
   * the match must be visible without a second click). Deliberately NO
   * anchor: the search caller owns the jump target, and an unconditional
   * Thought-header anchor would fight the match's own position (plan §8.9). */
  expandFocusTurn(turn: number): void {
    this.setFocusTurnExpanded(turn, true)
  }

  /** Toggle one Compact Work span's disclosure (header click / Ctrl+O bulk).
   * The transition reuses the viewport-safe disclosure transaction. */
  toggleWorkSpan(owner: TranscriptMessage): void {
    // Per-REQUEST ownership, never the union: an explicit collapse revokes
    // ONLY the temporary request that actually opened this span or whose
    // target lives inside it.
    const searchRevealedThis = this.host.searchRevealsWork(owner)
    const planRevealedThis = this.host.planRevealsWork(owner)
    const searchTargetInside = this.searchTargetInsideWork(owner)
    const planTargetInside = this.planTargetInsideWork(owner)
    if (this.expandedWorkOwnersSet.has(owner) || searchRevealedThis || planRevealedThis) {
      this.mutateTranscriptDisclosure(() => {
        this.expandedWorkOwnersSet.delete(owner)
        if (searchRevealedThis || searchTargetInside) this.host.suppressSearchReveal()
        if (planRevealedThis || planTargetInside) this.host.revokePlanInspectionLease()
      })
      return
    }
    this.mutateTranscriptDisclosure(() => {
      this.expandedWorkOwnersSet.add(owner)
    })
  }

  /** Toggle one ambient Context cluster's disclosure (header click). */
  toggleContextCluster(owner: TranscriptMessage): void {
    const searchRevealedThis = this.host.searchRevealsCluster(owner)
    const planRevealedThis = this.host.planRevealsCluster(owner)
    const searchTargetInside = this.searchTargetInsideCluster(owner)
    const planTargetInside = this.planTargetInsideCluster(owner)
    if (this.expandedContextClusterOwnersSet.has(owner) || searchRevealedThis || planRevealedThis) {
      this.mutateTranscriptDisclosure(() => {
        this.expandedContextClusterOwnersSet.delete(owner)
        if (searchRevealedThis || searchTargetInside) this.host.suppressSearchReveal()
        if (planRevealedThis || planTargetInside) this.host.revokePlanInspectionLease()
      })
      return
    }
    this.mutateTranscriptDisclosure(() => {
      this.expandedContextClusterOwnersSet.add(owner)
    })
  }

  private planTargetInsideWork(owner: TranscriptMessage): boolean {
    const target = this.host.planInspection()?.message
    return target !== undefined && this.host.canonicalStructureIndex().workByMember.get(target)?.owner === owner
  }

  private planTargetInsideCluster(owner: TranscriptMessage): boolean {
    const target = this.host.planInspection()?.message
    return target !== undefined && this.host.canonicalStructureIndex().clusterByMember.get(target)?.owner === owner
  }

  private planInspectionOpensTurn(turn: number): boolean {
    return this.host.planInspection() !== undefined && this.host.planInspectionTurn() === turn
  }

  private searchTargetInsideWork(owner: TranscriptMessage): boolean {
    const target = this.host.searchRevealedMessage()
    return target !== undefined && this.host.canonicalStructureIndex().workByMember.get(target)?.owner === owner
  }

  private searchTargetInsideCluster(owner: TranscriptMessage): boolean {
    const target = this.host.searchRevealedMessage()
    return target !== undefined && this.host.canonicalStructureIndex().clusterByMember.get(target)?.owner === owner
  }

  /** Ctrl+O under Compact: any visible open Work span → collapse them all
   * (revoking any temporary search reveal that opened one), otherwise expand
   * the recent spans. One mutation, one rebuild, one viewport pass. */
  toggleTranscriptWorkSpans(): void {
    const spans = [...this.host.canonicalStructureIndex().workSpans]
    const open = spans.filter(span => this.host.workSpanExpanded(span))
    if (open.length > 0) {
      this.mutateTranscriptDisclosure(() => {
        for (const span of open) this.expandedWorkOwnersSet.delete(span.owner)
        // A span open ONLY by a temporary reveal must actually close: revoke
        // the reveal with the manual owners in the SAME rebuild.
        const target = this.host.searchRevealedMessage()
        if (target !== undefined && open.some(span => span.members.includes(target))) this.host.suppressSearchReveal()
        const planTarget = this.host.planInspection()?.message
        if (planTarget !== undefined && open.some(span => span.members.includes(planTarget))) {
          this.host.revokePlanInspectionLease()
        }
      })
      return
    }
    const recent = spans.slice(-EXPAND_RECENT_TURNS)
    if (recent.length === 0) return
    this.mutateTranscriptDisclosure(() => {
      for (const span of recent) this.expandedWorkOwnersSet.add(span.owner)
    })
  }

  /** Clear every secondary expansion of one turn (the root Collapse All
   * reset — plan §16). */
  private clearFocusSecondaryExpansions(turn: number): void {
    for (const message of this.expandedOverrideMap.keys()) {
      if (!('turn' in message)) continue
      if (message.turn !== turn) continue
      if (!isFocusSecondaryDisclosure(message)) continue
      // A SETTLED surfaced-interaction card (question / Plan review) is
      // human-decision evidence, not a Thought-owned process detail.
      if (isSurfacedInteractionTool(message)) continue
      this.expandedOverrideMap.delete(message)
    }
    this.clearWorkExpansionsForTurns(new Set([turn]))
  }

  /** Clear the manual Work owners nested in the given Focus turns. */
  private clearWorkExpansionsForTurns(turns: ReadonlySet<number>): void {
    for (const span of this.host.canonicalStructureIndex().workSpans) {
      if (turns.has(span.turn)) this.expandedWorkOwnersSet.delete(span.owner)
    }
  }

  /** The explicit user-facing Collapse All: clear the turn's secondary
   * expansions, then close the root Thought (plan §16/§18). */
  collapseFocusTurn(turn: number, options: { fullscreenViewport?: FocusFullscreenViewportIntent } = {}): void {
    this.clearFocusSecondaryExpansions(turn)
    this.setFocusTurnExpanded(turn, false, options)
  }

  /** Fullscreen + Focus Ctrl+O: the Thought-root bulk disclosure (plan
   * §3/§20). Any VISIBLE expanded root → Collapse All; none → expand the
   * most recent `EXPAND_RECENT_TURNS` eligible roots. */
  toggleFullscreenFocusRoots(): void {
    if (this.hasVisibleExpandedFocusRoots()) {
      this.collapseAllFullscreenFocusRoots()
      return
    }
    this.expandRecentFullscreenFocusRoots(EXPAND_RECENT_TURNS)
  }

  /** Whether ANY expanded Focus root is currently PROJECTED (visible). */
  hasVisibleExpandedFocusRoots(): boolean {
    const searchTurn = this.host.searchTargetTurn()
    const planTurn = this.host.planInspectionTurn()
    for (const turn of this.eligibleFocusRootTurns()) {
      if (this.focusExpandedTurnsSet.has(turn) || turn === searchTurn || turn === planTurn) return true
    }
    return false
  }

  /** Whether the CURRENT projection shows a long user disclosure that is
   * ACTUALLY compacted and explicitly expanded (plan §6.4/§21.7). */
  hasVisibleExpandedUserDisclosure(): boolean {
    for (const message of this.host.messages()) {
      if (!isUserMessageDisclosureCandidate(message)) continue
      // The temporary search reveal counts as a VISIBLE expanded user
      // disclosure so one Ctrl+O press collapses it.
      if (this.expandedOverrideMap.get(message) !== true
        && !this.host.forcesMessageExpandedTemporarily(message)) continue
      if (!this.host.isHostUserDisclosure(message)) continue
      if (this.host.userMessageCompactsAtCurrentWidth(message)) return true
    }
    for (const item of this.host.pendingTailRows()) {
      if (item.kind !== 'user') continue
      const row = item.row
      if (row.foldableText !== true) continue
      if (this.pendingUserExpandedMap.get(pendingUserDisclosureKey(row)) !== true) continue
      if (this.host.pendingUserCompactsAtCurrentWidth(row)) return true
    }
    return false
  }

  /** Clear every long-user disclosure override (the Ctrl+O user-collapse
   * pass): durable message overrides AND ephemeral pending-row overrides. */
  clearUserDisclosureOverrides(): void {
    for (const message of [...this.expandedOverrideMap.keys()]) {
      if (!isUserMessageDisclosureCandidate(message)) continue
      this.expandedOverrideMap.delete(message)
    }
    this.pendingUserExpandedMap.clear()
  }

  /** Whether one Work owner is MATERIALIZED as a container on the current
   * preset/window. */
  private workOwnerMaterialized(owner: TranscriptMessage): boolean {
    const policy = displayPolicyFor(this.host.displayPreset())
    if (policy.turnLayer === 'open' && policy.processLayer === 'collapsed') {
      return this.host.canonicalStructureIndex().workByMember.get(owner)?.owner === owner
    }
    if (policy.focusBehavior) {
      // The actual emitted header is the authority: a later disjoint region of
      // the same expanded Turn may emit no Work header at all.
      return this.host.focusProjectionFacts()?.workOwners.has(owner) === true
    }
    return false
  }

  /** Whether one Context-cluster owner is MATERIALIZED (header-backed) on the
   * current surface. */
  private clusterOwnerMaterialized(owner: TranscriptMessage): boolean {
    if (this.host.contextClusterDefaultExpanded()) return false
    return this.host.canonicalStructureIndex().clusterByMember.has(owner)
  }

  /** Whether one per-card override row is MATERIALIZED on the current
   * projection. */
  private messageRowMaterialized(message: TranscriptMessage, projectionExpanded: ReadonlySet<number>): boolean {
    const localEntry = this.host.localMessages().find(entry => entry.message === message)
    if (localEntry !== undefined) return this.host.localShellEntryInCurrentWindow(localEntry)
    if (!this.host.messages().includes(message)) return false
    const index = this.host.canonicalStructureIndex()
    const policy = displayPolicyFor(this.host.displayPreset())
    // The Focus projection can emit a row DIRECTLY even when its canonical Work
    // span is not materialized.
    if (policy.focusBehavior && this.host.focusProjectionFacts()?.messages.has(message) === true) return true
    const workIsContainer = policy.focusBehavior
      || (policy.turnLayer === 'open' && policy.processLayer === 'collapsed')
    const span = index.workByMember.get(message)
    if (workIsContainer && span !== undefined
      && (!this.workOwnerMaterialized(span.owner) || !this.host.workSpanExpanded(span))) {
      return false
    }
    const cluster = index.clusterByMember.get(message)
    if (cluster !== undefined
      && (!this.clusterOwnerMaterialized(cluster.owner) || !this.host.contextClusterExpanded(cluster))) {
      return false
    }
    if ((workIsContainer && span !== undefined) || cluster !== undefined) return true
    if (policy.focusBehavior && 'turn' in message) {
      // Compaction cards are emitted by BOTH Focus branches (collapsed and
      // expanded), so they are always materialized in the current window.
      if (message.kind === 'compaction') return true
      // A Thought-only carried Context row (foldable Snapshot / proven
      // Working tool-jobs Notice) with a real Thought owner lives INSIDE the
      // collapsed Thought; its own card override only materializes once the
      // root is expanded.
      if (workContextCarriageOf(message, index.clusterByMember) === 'thought'
        && this.host.turnActivities().has(message.turn)) {
        return projectionExpanded.has(message.turn)
      }
      if (isFocusSecondaryDisclosure(message)) return projectionExpanded.has(message.turn)
    }
    return true
  }

  /** The granted search target when it is a message-local foldable the REGULAR
   * transcript-detail master owns. */
  private revealedRegularMasterFold(projectionExpanded: ReadonlySet<number>): TranscriptMessage | undefined {
    const target = this.host.searchRevealedMessage()
    if (target === undefined) return undefined
    if (!isFoldableMessageDisclosure(target) || target.kind === 'thinking') return undefined
    if (this.surfacedInteractionFailsOpen(target)) return undefined
    if (!this.host.forcesMessageExpandedTemporarily(target)) return undefined
    return this.messageRowMaterialized(target, projectionExpanded) ? target : undefined
  }

  /** Whether the regular-master collapse transaction would leave the CURRENT
   * granted search target HIDDEN. */
  private regularMasterCollapseRevokesReveal(): boolean {
    const target = this.host.searchRevealedMessage()
    if (target === undefined) return false
    const index = this.host.canonicalStructureIndex()
    // A MATERIALIZED cluster is closed by this transaction.
    const cluster = index.clusterByMember.get(target)
    if (cluster !== undefined && this.clusterOwnerMaterialized(cluster.owner)) return true
    const facts = this.host.focusProjectionFacts()
    if (facts !== undefined) {
      const rootTurn = facts.rootTurnByMessage.get(target)
      const workOwner = facts.workOwnerByMessage.get(target)
      // Only a MANUAL Focus root survives this collapse.
      const rootKeepsOpen = rootTurn !== undefined && this.focusExpandedTurnsSet.has(rootTurn)
      if (workOwner !== undefined) {
        return !rootKeepsOpen
      }
      if (facts.rootOwned.has(target)) return !rootKeepsOpen
      if (facts.independent.has(target)) {
        if (target.kind === 'thinking') return false
        if (isDeliveredFilesDisclosureCandidate(target)) return this.deliveredFilesMasterCollapseHidesSearchTarget()
        return isFoldableMessageDisclosure(target) ? this.host.messageFoldDisclosureAvailable() : false
      }
    }
    const span = index.workByMember.get(target)
    if (span !== undefined) {
      const rootKeepsOpen = isFocusDisplayPreset(this.host.displayPreset())
        && this.focusExpandedTurnsSet.has(span.turn)
      return !rootKeepsOpen
    }
    if (isDeliveredFilesDisclosureCandidate(target)) return this.deliveredFilesMasterCollapseHidesSearchTarget()
    // Thinking is Alt+T-owned: the master collapse does not change its state.
    if (target.kind === 'thinking') return false
    if (isFoldableMessageDisclosure(target)) return this.host.messageFoldDisclosureAvailable()
    const turn = this.host.searchTargetTurn()
    return turn !== undefined && !this.focusExpandedTurnsSet.has(turn)
  }

  /** Whether the delivered-files master collapse hides a matched hidden file
   * (index beyond the folded limit) on a surface that owns the tail. */
  private deliveredFilesMasterCollapseHidesSearchTarget(): boolean {
    if (!this.host.deliveredFilesMasterOwned()) return false
    const target = this.host.searchRevealedMessage()
    if (target === undefined || !isDeliveredFilesDisclosureCandidate(target)) return false
    const source = this.host.searchTarget()?.match.source
    return source?.kind === 'assistant-deliverable' && source.index >= DELIVERED_FILES_FOLDED_LIMIT
  }

  /** Whether a VISIBLE disclosure owned by the REGULAR transcript-detail master
   * is currently open. */
  hasVisibleRegularMasterOwnedDisclosure(): boolean {
    if (this.host.isFullscreen()) return false
    const projectionExpanded = this.host.focusProjectionExpandedTurns()
    for (const span of this.host.canonicalStructureIndex().workSpans) {
      if (!this.workOwnerMaterialized(span.owner)) continue
      if (this.host.workSpanTemporarilyRevealed(span) || this.workManualOwnerContributes(span)) return true
    }
    if (!this.host.contextClusterDefaultExpanded()) {
      for (const cluster of new Set(this.host.canonicalStructureIndex().clusterByMember.values())) {
        if (this.clusterOwnerMaterialized(cluster.owner) && this.host.contextClusterExpanded(cluster)) return true
      }
    }
    for (const [message, expanded] of this.expandedOverrideMap) {
      if (expanded !== true || message.kind === 'thinking') continue
      if (isUserMessageDisclosureCandidate(message)) continue
      if (this.surfacedInteractionFailsOpen(message)) continue
      if (!isFoldableMessageDisclosure(message)) continue
      if (!this.messageRowMaterialized(message, projectionExpanded)) continue
      if (!this.messageOverrideContributes(message)) continue
      return true
    }
    // A granted reveal can be the ONLY opener of a master-owned foldable.
    if (this.revealedRegularMasterFold(projectionExpanded) !== undefined) return true
    return false
  }

  /** Whether one Work's MANUAL owner still contributes to the current effective
   * presentation. */
  private workManualOwnerContributes(span: TranscriptWorkSpan): boolean {
    if (!this.expandedWorkOwnersSet.has(span.owner)) return false
    if (!this.host.isFullscreen() && isFocusDisplayPreset(this.host.displayPreset())
      && this.host.focusProjectionExpandedTurnsBase().has(span.turn)) return false
    return true
  }

  /** Whether one per-card override still contributes to the current effective
   * disclosure. */
  private messageOverrideContributes(message: TranscriptMessage): boolean {
    if (this.host.openWorkRunMembers().has(message)) return false
    const turn = transcriptTurnOf(message)
    if (turn !== undefined && isFocusDisplayPreset(this.host.displayPreset())
      && isFocusSecondaryDisclosure(message)
      && this.host.focusProjectionExpandedTurnsBase().has(turn)) return false
    return true
  }

  /** Whether a MATERIALIZED delivered-files disclosure is currently open under
   * the CURRENT surface's Ctrl+O master. */
  hasVisibleDeliveredFilesMasterDisclosure(): boolean {
    if (!this.host.deliveredFilesMasterOwned()) return false
    const projectionExpanded = this.host.focusProjectionExpandedTurns()
    for (const [message, expanded] of this.expandedOverrideMap) {
      if (expanded !== true || !isDeliveredFilesDisclosureCandidate(message)) continue
      if (!this.messageRowMaterialized(message, projectionExpanded)) continue
      return true
    }
    const target = this.host.searchRevealedMessage()
    return target !== undefined && isDeliveredFilesDisclosureCandidate(target)
      && this.host.forcesMessageExpandedTemporarily(target)
      && this.messageRowMaterialized(target, projectionExpanded)
  }

  /** Clear the delivered-files overrides the current surface's Ctrl+O master
   * owns (materialized only). */
  clearDeliveredFilesMasterDisclosure(): void {
    if (!this.host.deliveredFilesMasterOwned()) return
    const projectionExpanded = this.host.focusProjectionExpandedTurns()
    for (const message of [...this.expandedOverrideMap.keys()]) {
      if (!isDeliveredFilesDisclosureCandidate(message)) continue
      if (!this.messageRowMaterialized(message, projectionExpanded)) continue
      this.expandedOverrideMap.delete(message)
    }
    if (this.deliveredFilesMasterCollapseHidesSearchTarget()) this.host.suppressSearchReveal()
  }

  /** Normalize the owners the regular transcript-detail master controls
   * (plan §43). */
  clearRegularMasterOwnedDisclosures(): void {
    if (this.host.isFullscreen()) return
    const projectionExpanded = this.host.focusProjectionExpandedTurns()
    const revokesReveal = this.regularMasterCollapseRevokesReveal()
    for (const owner of [...this.expandedWorkOwnersSet]) {
      if (!this.workOwnerMaterialized(owner)) continue
      const span = this.host.canonicalStructureIndex().workByMember.get(owner)
      if (span !== undefined && !this.workManualOwnerContributes(span)) continue
      this.expandedWorkOwnersSet.delete(owner)
    }
    for (const owner of [...this.expandedContextClusterOwnersSet]) {
      if (this.clusterOwnerMaterialized(owner)) this.expandedContextClusterOwnersSet.delete(owner)
    }
    for (const message of [...this.expandedOverrideMap.keys()]) {
      if (message.kind === 'thinking') continue
      if (isUserMessageDisclosureCandidate(message)) continue
      if (this.surfacedInteractionFailsOpen(message)) continue
      if (!isFoldableMessageDisclosure(message)) continue
      if (!this.messageRowMaterialized(message, projectionExpanded)) continue
      if (!this.messageOverrideContributes(message)) continue
      this.expandedOverrideMap.delete(message)
    }
    if (revokesReveal) this.host.suppressSearchReveal()
  }

  /** The eligible Focus roots for Ctrl+O bulk expansion. */
  private eligibleFocusRootTurns(): number[] {
    const projected = new Set<number>()
    for (const message of this.host.messages()) {
      const turn = transcriptTurnOf(message)
      if (turn !== undefined) projected.add(turn)
    }
    const turns: number[] = []
    for (const activity of this.host.turnActivities().values()) {
      if (projected.has(activity.turn)) turns.push(activity.turn)
    }
    return turns.sort((a, b) => b - a)
  }

  /** Ctrl+O Expand Recent (fullscreen + Focus): ONE mutation, ONE rebuild,
   * ONE viewport pass (plan §19). */
  private expandRecentFullscreenFocusRoots(count: number): void {
    const recent = this.eligibleFocusRootTurns().slice(0, count)
    if (recent.length === 0) return
    const scroll = this.host.fullscreenScroll()
    const previousScrollTop = scroll?.scrollTop ?? 0
    const wasFollowingEnd = scroll?.isFollowingEnd === true
    const containsRunning = recent.some(turn => {
      const activity = this.host.turnActivities().get(turn)
      return activity !== undefined && !activity.completed
    })
    for (const turn of recent) this.focusExpandedTurnsSet.add(turn)
    this.host.rebuildMessages('focus-disclosure')
    if (wasFollowingEnd && containsRunning) {
      this.host.applyFullscreenFollowEndViewport()
    } else {
      this.host.applyFullscreenPreserveViewport(previousScrollTop)
    }
    this.host.requestRender()
  }

  /** Ctrl+O Collapse All (fullscreen + Focus): ONE mutation pass, ONE
   * rebuild, ONE viewport adjustment (plan §19). */
  collapseAllFullscreenFocusRoots(): void {
    const anchorTurn = this.host.topmostVisibleExpandedFocusTurn()
    const searchTurn = this.host.searchTargetTurn()
    const planTurn = this.host.planInspectionTurn()
    const expandedTurns = new Set(this.focusExpandedTurnsSet)
    if (searchTurn !== undefined) expandedTurns.add(searchTurn)
    if (planTurn !== undefined) expandedTurns.add(planTurn)
    this.focusExpandedTurnsSet.clear()
    this.clearFocusSecondaryExpansionsForTurns(expandedTurns)
    if (searchTurn !== undefined) this.host.suppressSearchReveal()
    if (planTurn !== undefined) this.host.revokePlanInspectionLease()
    this.transcriptDetailExpandedValue = false
    this.host.rebuildMessages('focus-disclosure')
    this.host.applyFullscreenFocusTurnAnchor(anchorTurn)
    this.host.requestRender()
  }

  /** Clear every Focus-secondary local override of the given root TURNS. */
  private clearFocusSecondaryExpansionsForTurns(turns: ReadonlySet<number>): void {
    for (const message of this.expandedOverrideMap.keys()) {
      const turn = transcriptTurnOf(message)
      if (turn === undefined) continue
      if (!turns.has(turn)) continue
      if (!isFocusSecondaryDisclosure(message)) continue
      // The settled surfaced-interaction card keeps its own override across a
      // root collapse.
      if (isSurfacedInteractionTool(message)) continue
      this.expandedOverrideMap.delete(message)
    }
    this.clearWorkExpansionsForTurns(turns)
  }

  /** The unified Focus disclosure transition (plan §8.4). */
  private setFocusTurnExpanded(
    turn: number,
    expanded: boolean,
    options: {
      fullscreenViewport?: FocusFullscreenViewportIntent
      previousScrollTop?: number
    } = {},
  ): void {
    const manualChanged = this.focusExpandedTurnsSet.has(turn) !== expanded
    // A granted search-only reveal is not in `focusExpandedTurns`, so a
    // collapse request on it would otherwise early-return without revoking the
    // reveal.
    const searchCollapse = !expanded && this.host.searchTargetTurn() === turn
    const planCollapse = !expanded && this.planInspectionOpensTurn(turn)
    if (!manualChanged && !searchCollapse && !planCollapse) return
    if (manualChanged) {
      if (expanded) this.focusExpandedTurnsSet.add(turn)
      else this.focusExpandedTurnsSet.delete(turn)
    }
    if (searchCollapse) this.host.suppressSearchReveal()
    if (planCollapse) this.host.revokePlanInspectionLease()
    this.host.rebuildMessages('focus-disclosure')
    if (options.fullscreenViewport !== undefined && this.host.fullscreenScroll() !== undefined) {
      switch (options.fullscreenViewport) {
        case 'follow-end':
          this.host.applyFullscreenFollowEndViewport()
          break
        case 'preserve':
          this.host.applyFullscreenPreserveViewport(options.previousScrollTop ?? 0)
          break
        case 'anchor-turn':
          this.host.applyFullscreenFocusTurnAnchor(turn)
          break
      }
    }
    this.host.requestRender()
  }

  /** The single long-user disclosure transition (plan §10): capture the
   * fullscreen viewport intent, mutate, rebuild once, and restore the SAME
   * visual intent. */
  mutateTranscriptDisclosure(mutate: () => void): void {
    const scroll = this.host.fullscreenScroll()
    const wasFollowingEnd = scroll?.isFollowingEnd === true
    const anchor = scroll === undefined || wasFollowingEnd
      ? undefined
      : this.host.captureTranscriptViewportAnchor()
    mutate()
    this.host.clearFocusLiveHeightState()
    this.host.rebuildMessages('focus-disclosure')
    if (scroll !== undefined) {
      if (wasFollowingEnd) this.host.applyFullscreenFollowEndViewport()
      else if (anchor !== undefined) this.host.restoreTranscriptViewportAnchor(anchor, 'top')
    }
    this.host.requestRender()
  }

  /** Enter the subagent-viewer scope: preserve the parent's turn disclosures
   * by copy and start the child from a clean set. */
  enterFocusViewerScope(): void {
    this.host.clearFocusLiveHeightState()
    this.focusExpansionsStackList.push(new Set(this.focusExpandedTurnsSet))
    this.focusExpandedTurnsSet.clear()
    this.host.rebuildMessages('focus-disclosure')
  }

  /** Leave the subagent-viewer scope, restoring the parent's disclosures. */
  exitFocusViewerScope(): void {
    const restored = this.focusExpansionsStackList.pop()
    if (restored === undefined) return
    this.host.clearFocusLiveHeightState()
    this.focusExpandedTurnsSet.clear()
    for (const turn of restored) this.focusExpandedTurnsSet.add(turn)
    this.host.rebuildMessages('focus-disclosure')
  }

  /** Leave the subagent-viewer scope WITHOUT restoring (session swap). */
  discardFocusViewerScope(): void {
    this.host.clearFocusLiveHeightState()
    this.focusExpansionsStackList.pop()
  }

  /** Drop the Work/Context-cluster disclosure owners the CURRENT window no
   * longer projects (the window-epoch reset). */
  pruneTranscriptContainerDisclosuresToWindow(): void {
    const index = this.host.canonicalStructureIndex()
    const liveWork = new Set<TranscriptMessage>()
    for (const span of index.workSpans) liveWork.add(span.owner)
    const liveClusters = new Set<TranscriptMessage>()
    for (const cluster of index.clusterByMember.values()) liveClusters.add(cluster.owner)
    for (const owner of [...this.expandedWorkOwnersSet]) {
      if (!liveWork.has(owner)) this.expandedWorkOwnersSet.delete(owner)
    }
    for (const owner of [...this.expandedContextClusterOwnersSet]) {
      if (!liveClusters.has(owner)) this.expandedContextClusterOwnersSet.delete(owner)
    }
  }

  /** Toggle one collapsible message's individual expansion (mouse click). */
  toggleMessageExpanded(message: TranscriptMessage): void {
    if (!isFoldableMessageDisclosure(message)) return
    const revokesSearchReveal = this.host.searchTarget()?.message === message
    if (message.kind === 'thinking') {
      if (this.effectiveThinkingExpanded(message)) {
        if (this.thinkingExpandedValue) this.expandedOverrideMap.set(message, false)
        else if (this.host.forcesMessageExpandedTemporarily(message)) this.expandedOverrideMap.set(message, false)
        else this.expandedOverrideMap.delete(message)
        if (revokesSearchReveal) this.host.suppressSearchReveal()
      } else {
        this.expandedOverrideMap.set(message, true)
      }
    } else if (message.kind === 'command') {
      const expanded = this.effectiveMessageExpanded(message, this.host.expandBoundary(), this.host.userExpandBoundary())
      if (expanded) {
        this.expandedOverrideMap.set(message, false)
        if (revokesSearchReveal) this.host.suppressSearchReveal()
      } else {
        this.expandedOverrideMap.set(message, true)
      }
    } else if (isStandaloneCompactionDisclosure(message)) {
      const expanded = this.effectiveMessageExpanded(message, this.host.expandBoundary(), this.host.userExpandBoundary())
      if (expanded) {
        this.expandedOverrideMap.set(message, false)
        if (revokesSearchReveal) this.host.suppressSearchReveal()
      } else {
        this.expandedOverrideMap.set(message, true)
      }
    } else if (this.expandedOverrideMap.get(message) === true) {
      this.expandedOverrideMap.delete(message)
      if (revokesSearchReveal) this.host.suppressSearchReveal()
      if (this.host.planInspection()?.message === message) this.host.revokePlanInspectionLease()
    } else if (this.host.forcesMessageExpandedTemporarily(message)) {
      this.expandedOverrideMap.set(message, false)
      if (this.host.searchForcesMessageExpanded(message)) this.host.suppressSearchReveal()
      if (this.host.planInspection()?.message === message) this.host.revokePlanInspectionLease()
    } else {
      this.expandedOverrideMap.set(message, true)
    }
    this.host.clearFocusLiveHeightState()
    this.host.rebuildMessages()
  }

  /** The effective Run disclosure of one Workflow card. */
  workflowRunOpen(message: Extract<TranscriptMessage, { kind: 'workflow' }>): boolean {
    if (this.host.searchForcesWorkflowRunOpen(message.runId)) return true
    return effectiveWorkflowRunOpen(this.workflowDisclosureMap.get(message.runId), message)
  }

  /** The effective Phase disclosure; the PiTui search reveal still wins. */
  workflowPhaseOpen(runId: string, phaseKey: string, phase: WorkflowPhasePresentation): boolean {
    if (this.host.searchForcesWorkflowPhaseOpen(runId, phaseKey)) return true
    return effectiveWorkflowPhaseOpen(this.workflowDisclosureMap.get(runId), phase)
  }

  /** Toggle one Workflow Run disclosure (click on the run header). */
  toggleWorkflowRun(runId: string): void {
    const state = this.workflowDisclosureMap.get(runId)
    if (state === undefined) return
    const message = this.workflowMessageOf(runId)
    if (message === undefined) return
    state.userOpen = !(state.userOpen ?? this.workflowRunOpen(message))
    if (this.host.searchTarget()?.message === message) this.host.suppressSearchReveal()
    this.workflowDisclosureRevisionValue += 1
    this.host.clearFocusLiveHeightState()
    this.host.rebuildMessages()
  }

  /** Toggle one Workflow Phase disclosure (click on the phase header). */
  toggleWorkflowPhase(runId: string, phaseKey: string): void {
    const state = this.workflowDisclosureMap.get(runId)?.phases.get(phaseKey)
    if (state === undefined) return
    const message = this.workflowMessageOf(runId)
    if (message === undefined) return
    const phase = workflowPhasePresentations(message.members).find(candidate => candidate.key === phaseKey)
    if (phase === undefined) return
    state.userOpen = !(state.userOpen ?? this.workflowPhaseOpen(runId, phaseKey, phase))
    if (this.host.searchTarget()?.message === message && this.host.searchTargetPhaseKey() === phaseKey) {
      this.host.suppressSearchReveal()
    }
    this.workflowDisclosureRevisionValue += 1
    this.host.clearFocusLiveHeightState()
    this.host.rebuildMessages()
  }

  /** Advance one Workflow run's presentation disclosure state. */
  private advanceWorkflowDisclosure(
    message: Extract<TranscriptMessage, { kind: 'workflow' }>,
  ): void {
    const result = advanceWorkflowDisclosureState(this.workflowDisclosureMap.get(message.runId), message)
    this.workflowDisclosureMap.set(message.runId, result.state)
    if (result.choiceChanged) this.workflowDisclosureRevisionValue += 1
  }

  /** Fold the Workflow disclosure transitions for the CURRENT transcript
   * snapshot (called from setTranscript). */
  updateWorkflowDisclosure(messages: readonly TranscriptMessage[]): boolean {
    let snapshotChanged = false
    for (const message of messages) {
      if (message.kind !== 'workflow') continue
      const previous = this.workflowSeenMap.get(message.runId)
      if (previous !== undefined && previous.members === message.members && previous.status === message.status) continue
      snapshotChanged = true
      this.workflowSeenMap.set(message.runId, { members: message.members, status: message.status })
      this.advanceWorkflowDisclosure(message)
    }
    return snapshotChanged
  }

  private workflowMessageOf(runId: string): Extract<TranscriptMessage, { kind: 'workflow' }> | undefined {
    for (const message of this.host.messages()) {
      if (message.kind === 'workflow' && message.runId === runId) return message
    }
    return undefined
  }

  /** Apply one bidirectional long-user disclosure hit. */
  applyUserDisclosureHit(hit: UserDisclosureHit): void {
    const expanded = hit.action === 'expand'
    this.mutateTranscriptDisclosure(() => {
      if (hit.target.kind === 'durable') {
        if (this.expandedOverrideMap.get(hit.target.message) === expanded) return
        this.expandedOverrideMap.set(hit.target.message, expanded)
      } else {
        if (this.pendingUserExpandedMap.get(hit.target.key) === expanded) return
        this.pendingUserExpandedMap.set(hit.target.key, expanded)
      }
      // An explicit collapse of the SEARCH TARGET revokes the temporary reveal
      // so the collapsed card stays collapsed until the next navigation.
      if (!expanded && hit.target.kind === 'durable'
        && hit.target.message === this.host.searchTarget()?.message) {
        this.host.suppressSearchReveal()
      }
    })
  }

  /** Toggle one image occurrence's display (fullscreen click). */
  toggleAttachmentCollapsed(message: TranscriptMessage, imageIndex: number): void {
    let indices = this.collapsedOccurrencesMap.get(message)
    if (indices === undefined) {
      indices = new Set()
      this.collapsedOccurrencesMap.set(message, indices)
    }
    if (indices.has(imageIndex)) indices.delete(imageIndex)
    else indices.add(imageIndex)
    this.host.clearFocusLiveHeightState()
    this.host.rebuildMessages('transcript-structure')
  }

  /** The live collapse flag for ONE image-block occurrence. */
  occurrenceCollapsed(message: TranscriptMessage, imageIndex: number): boolean {
    return this.collapsedOccurrencesMap.get(message)?.has(imageIndex) ?? false
  }

  /** The effective expansion of one Thinking block (plan §6/§7). */
  effectiveThinkingExpanded(
    message: Extract<TranscriptMessage, { kind: 'thinking' }>,
    ignoreSearch = false,
  ): boolean {
    if (!this.host.thinkingDisclosureAvailable()) return true
    if (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message)) return true
    const override = this.expandedOverrideMap.get(message)
    if (override !== undefined) return override
    return this.thinkingExpandedValue
  }

  /** Whether a settled surfaced-interaction card must fail open/full on THIS
   * surface. */
  private surfacedInteractionFailsOpen(message: TranscriptMessage): boolean {
    return !this.host.isFullscreen()
      && isFocusDisplayPreset(this.host.displayPreset())
      && isSurfacedInteractionTool(message)
  }

  /** The effective expansion of one foldable message (plan §9/§33),
   * SURFACE-ADAPTIVE. */
  effectiveMessageExpanded(
    message: TranscriptMessage,
    boundary: number,
    userBoundary: number,
    ignoreSearch = false,
  ): boolean {
    if (message.kind === 'thinking') {
      return this.effectiveThinkingExpanded(message, ignoreSearch)
    }
    // DELIVERED FILES own their disclosure through a SEPARATE capability.
    if (isDeliveredFilesDisclosureCandidate(message)) {
      const masterOwned = this.host.deliveredFilesMasterOwned()
      const commandOwned = this.host.deliveredFilesEntryAvailable()
      if (!masterOwned && !commandOwned) return true
      if (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message)) return true
      if (masterOwned) {
        const override = this.expandedOverrideMap.get(message)
        if (override !== undefined) return override
        return message.turn >= boundary
      }
      return false
    }
    if (!this.host.messageFoldDisclosureAvailable()) return true
    if (this.surfacedInteractionFailsOpen(message)) return true
    if (isUserMessageDisclosureCandidate(message)) {
      if (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message)) return true
      const override = this.expandedOverrideMap.get(message)
      if (override !== undefined) return override
      if (this.host.isFullscreen() && isFocusDisplayPreset(this.host.displayPreset())) return false
      return message.turn >= userBoundary
    }
    if ('turn' in message && this.host.openWorkRunMembers().has(message)) {
      if (this.host.isFullscreen()) {
        return this.expandedOverrideMap.get(message) === true
          || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
      }
      return true
    }
    if ('turn' in message && this.host.isInsideExpandedFocus(message, boundary) && isFocusSecondaryDisclosure(message)) {
      if (this.host.isFullscreen()) {
        return this.expandedOverrideMap.get(message) === true
          || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
      }
      return true
    }
    return this.existingMessageExpandedRule(message, boundary, ignoreSearch)
  }

  /** The pre-secondary expansion rule. */
  private existingMessageExpandedRule(message: TranscriptMessage, boundary: number, ignoreSearch = false): boolean {
    if (isLocalShellCard(message)) {
      if (this.host.isFullscreen() && isFocusDisplayPreset(this.host.displayPreset())) {
        return this.expandedOverrideMap.get(message) === true
          || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
      }
      return this.transcriptDetailExpandedValue
        || this.expandedOverrideMap.get(message) === true
        || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
    }
    if (message.kind === 'command') {
      if (this.host.isFullscreen() && isFocusDisplayPreset(this.host.displayPreset())) {
        return this.expandedOverrideMap.get(message) === true
          || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
      }
      return this.transcriptDetailExpandedValue
        || this.expandedOverrideMap.get(message) === true
        || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
    }
    if (isStandaloneCompactionDisclosure(message)) {
      if (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message)) return true
      const override = this.expandedOverrideMap.get(message)
      if (this.host.isFullscreen()) {
        if (override !== undefined) return override
        return this.transcriptDetailExpandedValue
          && this.host.displayPreset() !== 'compact'
          && !isFocusDisplayPreset(this.host.displayPreset())
      }
      return this.transcriptDetailExpandedValue || override === true
    }
    if (message.kind === 'compaction' && message.turn !== undefined) {
      return message.turn >= boundary
        || this.expandedOverrideMap.get(message) === true
        || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message))
    }
    return (message.kind === 'system' || message.kind === 'tool')
      && (message.turn >= boundary
        || this.expandedOverrideMap.get(message) === true
        || (!ignoreSearch && this.host.forcesMessageExpandedTemporarily(message)))
  }

  /** The surface-adaptive render state of one foldable message. */
  messageRenderState(
    message: TranscriptMessage,
    boundary: number,
    userBoundary: number,
  ): TranscriptMessageRenderState {
    const expanded = this.effectiveMessageExpanded(message, boundary, userBoundary)
    const insideFocusSecondary = 'turn' in message
      && this.host.isInsideExpandedFocus(message, boundary)
      && isFocusSecondaryDisclosure(message)
    const insideOpenWorkRun = message.kind !== 'thinking'
      && 'turn' in message
      && this.host.openWorkRunMembers().has(message)
    const expandHint: ExpandHint = message.kind === 'thinking'
      ? (this.host.isFullscreen() ? 'click' : (this.host.thinkingDisclosureAvailable() ? 'thinking' : undefined))
      : isUserMessageDisclosureCandidate(message)
        ? this.host.userFoldHint()
        : this.surfacedInteractionFailsOpen(message)
          ? undefined
          : insideFocusSecondary || insideOpenWorkRun
            ? (this.host.isFullscreen() ? 'click' : undefined)
            : isStandaloneCompactionDisclosure(message) && this.host.isFullscreen()
              ? 'click'
              : isFoldableMessageDisclosure(message) ? this.host.ordinaryFoldHint() : undefined
    const fullReveal = this.expandedOverrideMap.get(message) === true
      || this.host.forcesMessageExpandedTemporarily(message)
      || !this.host.messageFoldDisclosureAvailable()
      || this.surfacedInteractionFailsOpen(message)
      || (!this.host.isFullscreen() && (insideFocusSecondary || insideOpenWorkRun))
    const deliverableSurface = (message.kind === 'assistant' && (message.deliverables?.length ?? 0) > 0)
      ? `${this.host.deliveredFilesPointerOwned() ? 'pointer' : 'plain'}:${this.host.deliveredFilesEntryAvailable() ? 'command' : 'none'}:${this.host.displayWorkspaceRoot() ?? ''}`
      : ''
    const actionCardSurface = message.kind === 'assistant' && this.host.hasActionCardTail(message)
      ? `${this.host.isFullscreen() ? 'fullscreen' : 'regular'}:${this.host.hasActionCardPort() ? 'live' : 'readonly'}`
      : ''
    return { expanded, fullReveal, expandHint, deliverableSurface, actionCardSurface }
  }

  /** Toggle one PTC sub-call body's disclosure (mouse click on its header
   * row). The state is keyed by the durable subCallId. */
  toggleSubCallExpanded(subCallId: string): void {
    const planForced = this.host.planInspection()?.subCallId === subCallId
    const searchForced = this.host.searchForcesSubCall(subCallId)
    if (this.subCallExpandedSet.has(subCallId)) {
      this.subCallExpandedSet.delete(subCallId)
      if (searchForced) this.host.suppressSearchSubCall(subCallId)
      if (planForced) this.host.revokePlanInspectionLease()
    } else if (planForced) {
      if (searchForced) this.host.suppressSearchSubCall(subCallId)
      this.host.revokePlanInspectionLease()
    } else if (searchForced) {
      // The body is open only because of the search navigation: an explicit
      // click collapses just that sub-call for the rest of that search.
      this.host.suppressSearchSubCall(subCallId)
    } else {
      this.subCallExpandedSet.add(subCallId)
    }
    this.subCallExpandedRevisionValue += 1
    this.host.clearFocusLiveHeightState()
    this.host.rebuildMessages()
  }

  // ── Search-promotion write seams (search state itself stays in TuiApp) ──

  /** Promote one durable message override for the current search reveal. */
  promoteExpandedOverride(message: TranscriptMessage): boolean {
    if (this.expandedOverrideMap.get(message) === true) return false
    this.expandedOverrideMap.set(message, true)
    return true
  }

  promoteWorkOwner(owner: TranscriptMessage): boolean {
    if (this.expandedWorkOwnersSet.has(owner)) return false
    this.expandedWorkOwnersSet.add(owner)
    return true
  }

  promoteContextClusterOwner(owner: TranscriptMessage): boolean {
    if (this.expandedContextClusterOwnersSet.has(owner)) return false
    this.expandedContextClusterOwnersSet.add(owner)
    return true
  }

  promoteFocusTurn(turn: number): boolean {
    if (this.focusExpandedTurnsSet.has(turn)) return false
    this.focusExpandedTurnsSet.add(turn)
    return true
  }

  /** Promote every forced sub-call id atomically; bumps the revision once. */
  promoteSubCalls(subCallIds: readonly string[]): boolean {
    let changed = false
    for (const subCallId of subCallIds) {
      if (this.subCallExpandedSet.has(subCallId)) continue
      this.subCallExpandedSet.add(subCallId)
      changed = true
    }
    if (changed) this.subCallExpandedRevisionValue += 1
    return changed
  }

  /** Promote one forced sub-call into the durable set; bumps its revision. */
  promoteSubCall(subCallId: string): boolean {
    if (this.subCallExpandedSet.has(subCallId)) return false
    this.subCallExpandedSet.add(subCallId)
    this.subCallExpandedRevisionValue += 1
    return true
  }

  promoteWorkflowRun(runId: string): boolean {
    const state = this.workflowDisclosureMap.get(runId)
    if (state === undefined || !this.host.searchForcesWorkflowRunOpen(runId) || state.userOpen === true) return false
    state.userOpen = true
    return true
  }

  promoteWorkflowPhase(runId: string, phaseKey: string): boolean {
    const state = this.workflowDisclosureMap.get(runId)
    const phase = state?.phases.get(phaseKey)
    if (state === undefined || phase === undefined
      || !this.host.searchForcesWorkflowPhaseOpen(runId, phaseKey) || phase.userOpen === true) return false
    phase.userOpen = true
    return true
  }

  bumpWorkflowDisclosureRevision(): void {
    this.workflowDisclosureRevisionValue += 1
  }

  // ── Disposal / session cleanup / pending-input pruning ─────────────────

  /** Read one pending-row disclosure override (presentation-only state). */
  pendingUserExpandedOf(key: string): boolean | undefined {
    return this.pendingUserExpandedMap.get(key)
  }

  /** Prune pending-row disclosure overrides to the live pending keys. */
  prunePendingUserExpanded(tail: readonly PendingTailRow[]): void {
    if (this.pendingUserExpandedMap.size === 0) return
    const liveKeys = new Set(
      tail
        .filter(item => item.kind === 'user')
        .map(item => pendingUserDisclosureKey(item.row)),
    )
    for (const key of [...this.pendingUserExpandedMap.keys()]) {
      if (!liveKeys.has(key)) this.pendingUserExpandedMap.delete(key)
    }
  }

  /** D5 dispose step: clear message overrides (preserves exact teardown order). */
  clearExpandedOverridesForDispose(): void {
    this.expandedOverrideMap.clear()
  }

  /** D5 dispose step: clear pending-row overrides. */
  clearPendingUserExpandedForDispose(): void {
    this.pendingUserExpandedMap.clear()
  }

  /** Clear all session-scoped disclosure state (called by TuiApp
   * clearSessionOverrides at the same synchronous boundary). */
  clearSessionOverrides(): void {
    this.expandedOverrideMap.clear()
    this.pendingUserExpandedMap.clear()
    this.focusExpandedTurnsSet.clear()
    this.focusExpansionsStackList.length = 0
    this.expandedWorkOwnersSet.clear()
    this.expandedContextClusterOwnersSet.clear()
    this.collapsedOccurrencesMap.clear()
    this.subCallExpandedSet.clear()
    this.subCallExpandedRevisionValue += 1
    this.workflowDisclosureMap.clear()
    this.workflowSeenMap.clear()
    this.workflowDisclosureRevisionValue += 1
  }

  /** Test hook: open every canonical Work span. */
  expandAllWorkSpansForTest(): void {
    for (const span of this.host.canonicalStructureIndex().workSpans) this.expandedWorkOwnersSet.add(span.owner)
  }

  /** Test hook: re-key a durable override when a local card object changes. */
  rekeyExpandedOverride(previous: TranscriptMessage, next: TranscriptMessage): void {
    const override = this.expandedOverrideMap.get(previous)
    if (override === undefined) return
    this.expandedOverrideMap.delete(previous)
    this.expandedOverrideMap.set(next, override)
  }

  /** Drop one message's durable override (local-card teardown). */
  deleteExpandedOverride(message: TranscriptMessage): void {
    this.expandedOverrideMap.delete(message)
  }
}
