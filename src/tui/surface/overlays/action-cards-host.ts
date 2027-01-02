/**
 * Hosted Action Cards + Session auto-resume overlays.
 *
 * Owns the Action Card projection/lookup/pending/error/tail state, the
 * official Session Action Card overlay (`HostedOverlaySlot`) and the Session
 * auto-resume decision overlay (`HostedOverlaySlot`). State queries,
 * command execution and overlay lifecycle are the same as the TuiApp facade
 * before Phase 1A; the facade keeps thin public delegates.
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays/action-cards-host
 */

import { Container, Text, type Component } from '@xmoon76/pi-tui'
import type {
  ActionCardId,
  ActionCardProposal,
  ActionCardView,
} from '@deepseek-ai/dsh-action-cards/types'
import type { RecommendationDetails } from '@deepseek-ai/dsh-plugin-recommendations/types'
import { safeErrorMessage } from '../../../runtime/process/errors.ts'
import type { ActionCardsPort } from '../../../runtime/action-cards-port.ts'
import type { SessionAutoResumePort } from '../../../runtime/session-auto-resume-port.ts'
import type { TranscriptMessage, TurnActivity } from '../../../transcript.ts'
import type {
  ActionCardAction,
  ActionCardViewModel,
  AvailableRecommendation,
} from '../../presentation/action-cards.ts'
import { proposalForTurn, projectActionCardState } from '../../presentation/action-cards.ts'
import { ActionCardTailComponent } from '../../components/action-card-tail.ts'
import {
  ActionCardOverlay,
  type ActionCardOverlayEntry,
  type ActionCardOverlayInitial,
} from '../../commands/action-cards.ts'
import { SessionAutoResumeOverlay } from '../../auto-resume/overlay.ts'
import { ResponsiveOverlayFrame, type ResponsiveOverlayGeometry } from '../../components/frame.ts'
import type { OwnedRunner, TranscriptActionCardHit } from '../../app/types.ts'
import {
  actionCardMapFor,
  pureActionCardFenceMessage,
} from '../../app/transcript-hit-geometry.ts'
import { eligibleFinalAssistant } from '../../../domain/transcript/final-assistant.ts'
import {
  HostedOverlaySlot,
  type OverlayMountHost,
} from '../kernel/hosted-overlay-registry.ts'

/** Narrow live host queries + action-card domain callbacks. */
export interface ActionCardsHostDeps {
  readonly actionCardPort?: ActionCardsPort
  readonly mainSessionId: () => string | undefined
  /** True when neither a subagent viewer nor a side conversation is active. */
  readonly isMainSessionMode: () => boolean
  readonly isFullscreen: () => boolean
  readonly runOwned: () => OwnedRunner | undefined
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly rebuildMessages: () => void
  readonly clearFullscreenPointerGestures: () => void
  readonly resetTextSelection: () => void
  readonly transcript: {
    readonly messages: () => readonly TranscriptMessage[]
    readonly turnActivities: () => ReadonlyMap<number, TurnActivity>
    readonly identityToken: (target: object) => number
  }
}

export class ActionCardsHost {
  private readonly host: OverlayMountHost
  private readonly deps: ActionCardsHostDeps
  private readonly actionCardPort: ActionCardsPort | undefined
  private actionCardView: ActionCardView | undefined
  private actionCardSessionId: string | undefined
  private actionCardEpoch = 0
  private actionCardRevision = 0
  private readonly actionCardLookupCache = new Map<string, Map<string, RecommendationDetails | null | undefined>>()
  private readonly actionCardPending = new Map<string, Map<string, string>>()
  private readonly actionCardError = new Map<string, Map<string, string>>()
  private readonly pluginRecommendationCatalog = new Map<string, Map<string, AvailableRecommendation>>()
  private readonly actionCardTailComponents = new Map<TranscriptMessage, ActionCardTailComponent>()
  private actionCardFinalProposalMemo: {
    readonly messages: readonly TranscriptMessage[]
    readonly turnActivities: ReadonlyMap<number, TurnActivity>
    readonly view: ActionCardView | undefined
    readonly proposals: ReadonlyMap<TranscriptMessage, ActionCardProposal>
  } | undefined
  private actionCardPluginOpener: (() => { readonly kind: string; readonly text?: string } | void) | undefined
  private readonly actionCardSlot: HostedOverlaySlot<ActionCardOverlay>
  private readonly autoResumeSlot: HostedOverlaySlot<SessionAutoResumeOverlay>

  constructor(host: OverlayMountHost, deps: ActionCardsHostDeps) {
    this.host = host
    this.deps = deps
    this.actionCardPort = deps.actionCardPort
    this.actionCardSlot = new HostedOverlaySlot<ActionCardOverlay>(host, {
      computeGeometry: () => this.actionCardOverlayGeometry(),
      createFrame: component => this.createActionCardFrame(component),
      overlayOptions: geometry => ({ width: geometry.width, maxHeight: geometry.maxHeight }),
      disposeComponent: component => component.dispose(),
    })
    this.autoResumeSlot = new HostedOverlaySlot<SessionAutoResumeOverlay>(host, {
      computeGeometry: () => this.autoResumeOverlayGeometry(),
      createFrame: component => this.createAutoResumeFrame(component),
      overlayOptions: geometry => ({ width: geometry.width, maxHeight: geometry.maxHeight }),
      disposeComponent: component => component.dispose(),
    })
  }

  get revision(): number {
    return this.actionCardRevision
  }

  get hasActionCardPort(): boolean {
    return this.actionCardPort !== undefined
  }

  private actionCardSessionOf(): string | undefined {
    return this.actionCardSessionId ?? this.deps.mainSessionId()
  }

  /** Set the official Action Card projection for the current root Session. */
  setActionCardView(
    view: ActionCardView | undefined,
    sessionId: string | undefined = this.deps.mainSessionId(),
  ): void {
    if (this.host.isDisposed()) return
    const previousSession = this.actionCardSessionId
    if (previousSession !== undefined && sessionId !== undefined && previousSession !== sessionId) {
      this.actionCardEpoch += 1
      this.actionCardLookupCache.clear()
      this.actionCardPending.clear()
      this.actionCardError.clear()
      this.pluginRecommendationCatalog.clear()
      this.closeActionCardOverlay()
    }
    if (view === this.actionCardView && sessionId === this.actionCardSessionId) return
    this.actionCardView = view
    this.actionCardSessionId = sessionId
    this.applyActionCardStateChanged()
  }

  /** Disconnect / Host generation boundary: drop the projection, all local
   * lookups and pending UI state, and bump the epoch so in-flight callbacks
   * cannot land on a newer Host. */
  resetActionCards(): void {
    if (this.host.isDisposed()) return
    this.actionCardView = undefined
    this.actionCardSessionId = undefined
    this.clearActionCardLocalState()
    this.closeActionCardOverlay()
    this.applyActionCardStateChanged()
  }

  private clearActionCardLocalState(): void {
    this.actionCardEpoch += 1
    this.actionCardLookupCache.clear()
    this.actionCardPending.clear()
    this.actionCardError.clear()
    this.pluginRecommendationCatalog.clear()
  }

  clearActionCardSubjectState(preserveView: boolean): void {
    this.actionCardEpoch += 1
    this.actionCardLookupCache.clear()
    this.actionCardPending.clear()
    this.actionCardError.clear()
    this.pluginRecommendationCatalog.clear()
    this.actionCardTailComponents.clear()
    if (!preserveView) {
      this.actionCardView = undefined
      this.actionCardSessionId = undefined
    }
    this.actionCardRevision += 1
    this.closeActionCardOverlay()
  }

  private ensureActionCardLookup(sessionId: string | undefined, proposal: ActionCardProposal): void {
    const port = this.actionCardPort
    if (port === undefined || sessionId === undefined) return
    if (!this.deps.isMainSessionMode() || this.actionCardView === undefined) return
    if (proposal.action !== 'enable_official_plugin') return
    const rawName = proposal.details['name']
    if (typeof rawName !== 'string' || rawName.trim() === '') return
    const name = rawName.trim()
    const map = actionCardMapFor(this.actionCardLookupCache, sessionId)
    if (map.has(proposal.cardId)) return
    map.set(proposal.cardId, undefined)
    const epoch = this.actionCardEpoch
    const cardId = proposal.cardId
    this.launchActionCardTask('action card lookup', async () => {
      let result: RecommendationDetails | null = null
      try {
        result = (await port.describePlugin(sessionId, cardId)) ?? null
      } catch {
        result = null
      }
      if (this.host.isDisposed() || epoch !== this.actionCardEpoch || this.actionCardSessionOf() !== sessionId) return
      if (!this.deps.isMainSessionMode()) return
      const current = this.actionCardLookupCache.get(sessionId)
      if (current === undefined || !current.has(cardId)) return
      current.set(cardId, result)
      if (result !== null && result.status === 'available') {
        actionCardMapFor(this.pluginRecommendationCatalog, sessionId).set(name, result)
      }
      this.applyActionCardStateChanged()
    })
  }

  private actionCardCatalogFor(sessionId: string | undefined, proposal: ActionCardProposal): AvailableRecommendation | undefined {
    if (sessionId === undefined) return undefined
    const name = proposal.details['name']
    if (typeof name !== 'string') return undefined
    return this.pluginRecommendationCatalog.get(sessionId)?.get(name.trim())
  }

  private actionCardViewModelFor(
    proposal: ActionCardProposal,
    sessionId: string | undefined,
  ): ActionCardViewModel {
    const view = this.actionCardView
    const decision = view !== undefined && Object.hasOwn(view.decisions, proposal.cardId)
      ? view.decisions[proposal.cardId]
      : undefined
    const lookupMap = sessionId === undefined ? undefined : this.actionCardLookupCache.get(sessionId)
    const lookup = lookupMap !== undefined && lookupMap.has(proposal.cardId)
      ? lookupMap.get(proposal.cardId)
      : undefined
    const pending = sessionId === undefined ? undefined : this.actionCardPending.get(sessionId)?.get(proposal.cardId)
    const error = sessionId === undefined ? undefined : this.actionCardError.get(sessionId)?.get(proposal.cardId)
    return projectActionCardState(
      proposal,
      decision,
      lookup,
      this.actionCardCatalogFor(sessionId, proposal),
      pending,
      error,
      !this.deps.isMainSessionMode(),
    )
  }

  private actionCardOverlayEntries(): readonly ActionCardOverlayEntry[] {
    const view = this.actionCardView
    if (view === undefined || !this.deps.isMainSessionMode()) return []
    const sessionId = this.actionCardSessionOf()
    const rows = Object.values(view.proposals).map(proposal => {
      this.ensureActionCardLookup(sessionId, proposal)
      return { proposal, viewModel: this.actionCardViewModelFor(proposal, sessionId) }
    })
    rows.sort((left, right) => {
      const unsettled = Number(left.viewModel.settled) - Number(right.viewModel.settled)
      if (unsettled !== 0) return unsettled
      if (left.proposal.turn !== right.proposal.turn) return right.proposal.turn - left.proposal.turn
      return left.proposal.cardId < right.proposal.cardId ? 1 : left.proposal.cardId > right.proposal.cardId ? -1 : 0
    })
    return rows.map(row => ({ cardId: row.proposal.cardId, viewModel: row.viewModel }))
  }

  actionCardTailProposal(message: TranscriptMessage): ActionCardProposal | undefined {
    if (this.actionCardView === undefined || !this.deps.isMainSessionMode()) return undefined
    if (message.kind !== 'assistant' || message.interrupted === true) return undefined
    const mainSessionId = this.deps.mainSessionId()
    if (this.actionCardSessionId !== undefined && mainSessionId !== undefined
      && this.actionCardSessionId !== mainSessionId) return undefined
    return this.actionCardFinalProposals().get(message)
  }

  private actionCardFinalProposals(): ReadonlyMap<TranscriptMessage, ActionCardProposal> {
    const messages = this.deps.transcript.messages()
    const turnActivities = this.deps.transcript.turnActivities()
    const memo = this.actionCardFinalProposalMemo
    if (
      memo !== undefined
      && memo.messages === messages
      && memo.turnActivities === turnActivities
      && memo.view === this.actionCardView
    ) return memo.proposals
    const groups = new Map<number, TranscriptMessage[]>()
    for (const message of messages) {
      if (!('turn' in message) || typeof message.turn !== 'number') continue
      const group = groups.get(message.turn)
      if (group === undefined) groups.set(message.turn, [message])
      else group.push(message)
    }
    const proposals = new Map<TranscriptMessage, ActionCardProposal>()
    const view = this.actionCardView
    if (view !== undefined) {
      for (const [turn, group] of groups) {
        const final = eligibleFinalAssistant(turnActivities.get(turn), group)?.message
        if (final === undefined) continue
        const proposal = proposalForTurn(view, turn)
        if (proposal !== undefined) proposals.set(final, proposal)
      }
    }
    this.actionCardFinalProposalMemo = {
      messages,
      turnActivities,
      view,
      proposals,
    }
    return proposals
  }

  withActionCardTail(body: Component, message: TranscriptMessage, _width: number): Component {
    if (message.kind !== 'assistant') return body
    const proposal = this.actionCardTailProposal(message)
    if (proposal === undefined) {
      this.actionCardTailComponents.delete(message)
      return body
    }
    const sessionId = this.actionCardSessionOf()
    this.ensureActionCardLookup(sessionId, proposal)
    const viewModel = this.actionCardViewModelFor(proposal, sessionId)
    const tail = new ActionCardTailComponent(viewModel, { pointerActions: this.deps.isFullscreen() })
    this.actionCardTailComponents.set(message, tail)
    const result = new Container()
    if (!pureActionCardFenceMessage(message)) {
      result.addChild(body)
      result.addChild(new Text('', 0, 0))
    }
    result.addChild(tail)
    return result
  }

  private applyActionCardStateChanged(): void {
    this.actionCardRevision += 1
    this.actionCardTailComponents.clear()
    this.deps.clearFullscreenPointerGestures()
    this.actionCardSlot.component?.refresh()
    if (this.host.isDisposed()) return
    this.deps.rebuildMessages()
  }

  private launchActionCardTask(label: string, task: () => Promise<void>): void {
    const runner = this.deps.runOwned()
    if (runner === undefined) return
    runner(label, task, {})
  }

  private async executeActionCardAct(
    cardId: ActionCardId,
    verb: string,
    payload?: Record<string, string | number | boolean | null | readonly unknown[] | object>,
  ): Promise<{ readonly ok: boolean; readonly text?: string }> {
    if (this.host.isDisposed()) return { ok: false, text: 'The surface is disposed.' }
    if (!this.deps.isMainSessionMode()) return { ok: false, text: 'Action Cards are available only in the main Session.' }
    const port = this.actionCardPort
    const view = this.actionCardView
    const sessionId = this.actionCardSessionOf()
    if (port === undefined || view === undefined || sessionId === undefined) {
      return { ok: false, text: 'Action Cards are not available in this Session.' }
    }
    if (!Object.hasOwn(view.proposals, cardId)) {
      return { ok: false, text: 'This action card is no longer available.' }
    }
    const proposal = view.proposals[cardId]!
    const pendingMap = actionCardMapFor(this.actionCardPending, sessionId)
    if (pendingMap.has(cardId)) {
      return { ok: false, text: 'An action is already in progress for this card.' }
    }
    const errorMap = actionCardMapFor(this.actionCardError, sessionId)
    const vm = projectActionCardState(
      proposal,
      Object.hasOwn(view.decisions, cardId) ? view.decisions[cardId] : undefined,
      this.actionCardLookupCache.get(sessionId)?.get(cardId),
      this.actionCardCatalogFor(sessionId, proposal),
      undefined,
      undefined,
      false,
    )
    if (vm.settled) return { ok: false, text: 'This action card is already settled.' }
    if (vm.readOnly) return { ok: false, text: 'This action card is read-only in the current Session.' }
    if (verb === 'approve') {
      if (vm.kind !== 'plugin' || vm.pendingBuilds.length === 0 || !vm.actions.some(action => action.id === 'approve')) {
        return { ok: false, text: 'This card has no blocked install scripts to approve.' }
      }
    } else if (verb === 'enable') {
      if (vm.kind !== 'plugin') return { ok: false, text: 'This action card cannot be enabled.' }
      if (vm.pendingBuilds.length > 0) {
        return { ok: false, text: 'Install scripts require explicit confirmation. Use /card approve to confirm.' }
      }
      const lookupMap = this.actionCardLookupCache.get(sessionId)
      const lookupReady = lookupMap !== undefined && lookupMap.has(cardId) && lookupMap.get(cardId) !== undefined
      if (!lookupReady && this.actionCardCatalogFor(sessionId, proposal) === undefined) {
        return { ok: false, text: 'Plugin details are not ready yet. Retry lookup before enabling.' }
      }
      if (vm.lookupProblem !== undefined) {
        return { ok: false, text: `Plugin details are unavailable (${vm.lookupProblem}).` }
      }
      if (!vm.actions.some(action => action.id === 'enable' && action.verb === 'enable')) {
        return { ok: false, text: 'This card cannot be enabled now.' }
      }
    } else if (verb === 'dismiss') {
      if (!vm.actions.some(action => action.verb === 'dismiss')) {
        return { ok: false, text: 'This card cannot be dismissed now.' }
      }
    } else {
      return { ok: false, text: `Unsupported Action Card action "${verb}".` }
    }
    const epoch = this.actionCardEpoch
    pendingMap.set(cardId, verb)
    errorMap.delete(cardId)
    this.applyActionCardStateChanged()
    let result: Awaited<ReturnType<ActionCardsPort['act']>>
    try {
      result = await port.act(sessionId, cardId, verb, payload as never)
    } catch {
      result = undefined
    }
    if (this.host.isDisposed() || epoch !== this.actionCardEpoch || this.actionCardSessionOf() !== sessionId) {
      return { ok: false, text: 'The conversation changed before the action settled.' }
    }
    const activePending = this.actionCardPending.get(sessionId)
    if (activePending?.get(cardId) === verb) activePending.delete(cardId)
    let failure: string | undefined
    if (result === undefined) {
      failure = 'Could not confirm the action result. Check the card before retrying.'
    } else if (result.status === 'refused') {
      failure = `Action refused: ${result.reason}`
    } else if (result.status === 'unconfirmed') {
      failure = 'Could not confirm whether the action completed. Check the card before retrying.'
    }
    if (failure !== undefined) actionCardMapFor(this.actionCardError, sessionId).set(cardId, failure)
    else this.actionCardError.get(sessionId)?.delete(cardId)
    if (result !== undefined) {
      // Re-read the real catalog/state once after every settled act.
      this.actionCardLookupCache.get(sessionId)?.delete(cardId)
    }
    this.applyActionCardStateChanged()
    return failure === undefined ? { ok: true } : { ok: false, text: failure }
  }

  private startActionCardAct(cardId: ActionCardId, verb: string): void {
    this.launchActionCardTask('action card action', async () => {
      await this.executeActionCardAct(cardId, verb)
    })
  }

  private retryActionCardLookup(cardId: ActionCardId): void {
    const sessionId = this.actionCardSessionOf()
    if (sessionId === undefined || this.actionCardView === undefined || !this.deps.isMainSessionMode()) return
    if (this.actionCardPending.get(sessionId)?.has(cardId) === true) return
    this.actionCardLookupCache.get(sessionId)?.delete(cardId)
    this.actionCardError.get(sessionId)?.delete(cardId)
    this.applyActionCardStateChanged()
  }

  setActionCardPluginOpener(opener: () => { readonly kind: string; readonly text?: string } | void): void {
    this.actionCardPluginOpener = opener
  }

  private openActionCardPlugins(): void {
    const opener = this.actionCardPluginOpener
    this.closeActionCardOverlay()
    if (opener === undefined) {
      this.deps.notify('Settings → Plugins is not available in this renderer.', 'error')
      return
    }
    const outcome = opener()
    if (outcome !== undefined && outcome.kind === 'error') {
      this.deps.notify(outcome.text ?? 'Could not open Settings → Plugins.', 'error')
    }
  }

  private actionCardOverlayGeometry(): ResponsiveOverlayGeometry {
    const { columns, rows } = this.host.terminalSize()
    const safeColumns = Math.max(1, Math.floor(columns))
    const safeRows = Math.max(1, Math.floor(rows))
    const width = safeColumns >= 72 ? 72 : safeColumns >= 64 ? 64 : safeColumns
    const maxHeight = Math.min(24, Math.max(1, safeRows - 2))
    return { width, maxHeight, key: `${safeColumns}:${safeRows}:${width}:${maxHeight}` }
  }

  private createActionCardFrame(component: ActionCardOverlay): ResponsiveOverlayFrame<ActionCardOverlay> {
    return new ResponsiveOverlayFrame(
      component,
      () => {
        const geometry = this.actionCardOverlayGeometry()
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => component.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  syncActionCardOverlayGeometry(): void {
    this.actionCardSlot.syncGeometry()
  }

  openActionCardOverlay(initial: ActionCardOverlayInitial = { view: 'cards' }): { readonly kind: 'success' } | { readonly kind: 'error'; readonly text: string } {
    if (this.host.isDisposed()) return { kind: 'error', text: 'The surface is disposed.' }
    if (!this.deps.isMainSessionMode()) {
      return { kind: 'error', text: 'Action Cards are available only in the main Session.' }
    }
    if (this.actionCardSlot.component !== undefined) this.closeActionCardOverlay()
    const component = new ActionCardOverlay({
      initial,
      entries: () => this.actionCardOverlayEntries(),
      act: (cardId, verb) => { this.startActionCardAct(cardId, verb) },
      retryLookup: (cardId) => { this.retryActionCardLookup(cardId) },
      openPlugins: () => { this.openActionCardPlugins() },
      close: () => { this.closeActionCardOverlay() },
      requestRender: () => { this.host.requestRender() },
    })
    try {
      const handle = this.actionCardSlot.mount(component)
      if (handle === undefined) return { kind: 'success' }
    } catch (error) {
      component.dispose()
      return { kind: 'error', text: `Could not open Action Cards: ${safeErrorMessage(error)}` }
    }
    this.host.requestRender()
    return { kind: 'success' }
  }

  private closeActionCardOverlay(): void {
    const screen = this.actionCardSlot.screen
    if (screen !== undefined && screen === this.host.activeScreen()) {
      this.deps.resetTextSelection()
    }
    this.actionCardSlot.close()
  }

  // ── Session auto-resume overlay (Phase 3B PR2) ──────────────────────────

  isAutoResumeOverlayOpen(): boolean {
    return this.autoResumeSlot.component !== undefined
  }

  private autoResumeOverlayGeometry(): ResponsiveOverlayGeometry {
    const { columns, rows } = this.host.terminalSize()
    const safeColumns = Math.max(1, Math.floor(columns))
    const safeRows = Math.max(1, Math.floor(rows))
    const width = safeColumns >= 72 ? 72 : safeColumns >= 64 ? 64 : safeColumns
    const maxHeight = Math.min(24, Math.max(1, safeRows - 2))
    return { width, maxHeight, key: `${safeColumns}:${safeRows}:${width}:${maxHeight}` }
  }

  private createAutoResumeFrame(component: SessionAutoResumeOverlay): ResponsiveOverlayFrame<SessionAutoResumeOverlay> {
    return new ResponsiveOverlayFrame(
      component,
      () => {
        const geometry = this.autoResumeOverlayGeometry()
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => component.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  syncAutoResumeOverlayGeometry(): void {
    this.autoResumeSlot.syncGeometry()
  }

  openAutoResumeOverlay(options: {
    readonly port: SessionAutoResumePort
    readonly openSession: (sessionId: string) => void
  }): { readonly kind: 'success' } | { readonly kind: 'error'; readonly text: string } {
    if (this.host.isDisposed()) return { kind: 'error', text: 'The surface is disposed.' }
    const runOwned = this.deps.runOwned()
    if (runOwned === undefined) {
      return { kind: 'error', text: 'Session auto-resume is unavailable: the owned-task runner is not wired.' }
    }
    if (this.autoResumeSlot.component !== undefined) this.closeAutoResumeOverlay()
    const component = new SessionAutoResumeOverlay({
      port: options.port,
      openSession: options.openSession,
      close: () => { this.closeAutoResumeOverlay() },
      requestRender: () => { this.host.requestRender() },
      runOwned,
    })
    try {
      const handle = this.autoResumeSlot.mount(component)
      if (handle === undefined) return { kind: 'success' }
    } catch (error) {
      component.dispose()
      return { kind: 'error', text: `Could not open Session auto-resume: ${safeErrorMessage(error)}` }
    }
    this.host.requestRender()
    return { kind: 'success' }
  }

  closeAutoResumeOverlay(): void {
    const screen = this.autoResumeSlot.screen
    if (screen !== undefined && screen === this.host.activeScreen()) {
      this.deps.resetTextSelection()
    }
    this.autoResumeSlot.close()
  }

  private resolveActionCardCommandTarget(cardId?: string): {
    readonly entries: readonly ActionCardOverlayEntry[]
    readonly entry?: ActionCardOverlayEntry
    readonly error?: string
  } {
    const entries = this.actionCardOverlayEntries()
    if (entries.length === 0) return { entries, error: 'No action cards in this session.' }
    if (cardId !== undefined) {
      const exact = entries.find(entry => entry.cardId === cardId)
      return exact === undefined
        ? { entries, error: `Action card "${cardId}" was not found in this session.` }
        : { entries, entry: exact }
    }
    if (entries.length === 1) return { entries, entry: entries[0]! }
    const active = entries.filter(entry => !entry.viewModel.settled)
    if (active.length === 1) return { entries, entry: active[0]! }
    if (active.length === 0) return { entries, error: 'All action cards in this session are already settled.' }
    return { entries, error: 'Multiple action cards are active; specify a cardId.' }
  }

  async runActionCardCommand(command: {
    readonly kind: 'details' | 'enable' | 'approve' | 'dismiss'
    readonly cardId?: string
  }): Promise<{ readonly kind: 'success'; readonly text?: string } | { readonly kind: 'error'; readonly text: string }> {
    if (this.host.isDisposed()) return { kind: 'error', text: 'The surface is disposed.' }
    if (!this.deps.isMainSessionMode()) {
      return { kind: 'error', text: 'Action Cards are available only in the main Session.' }
    }
    const resolved = this.resolveActionCardCommandTarget(command.cardId)
    if (resolved.error !== undefined || resolved.entry === undefined) {
      return { kind: 'error', text: resolved.error ?? 'No action cards in this session.' }
    }
    const entry = resolved.entry
    if (command.kind === 'details') {
      return this.openActionCardOverlay({ view: 'details', cardId: entry.cardId })
    }
    if (command.kind === 'approve') {
      if (entry.viewModel.kind !== 'plugin' || entry.viewModel.pendingBuilds.length === 0
        || !entry.viewModel.actions.some(action => action.id === 'approve' && action.verb === 'approve')) {
        return { kind: 'error', text: 'This card has no install scripts awaiting approval.' }
      }
      return this.openActionCardOverlay({ view: 'approve', cardId: entry.cardId })
    }
    if (command.kind === 'enable') {
      if (entry.viewModel.kind !== 'plugin') return { kind: 'error', text: 'This action card cannot be enabled.' }
      if (entry.viewModel.settled) return { kind: 'error', text: 'This action card is already settled.' }
      if (entry.viewModel.readOnly) return { kind: 'error', text: 'This action card is read-only in the current Session.' }
      if (entry.viewModel.pendingBuilds.length > 0) {
        return this.openActionCardOverlay({ view: 'approve', cardId: entry.cardId })
      }
      const sessionId = this.actionCardSessionOf()
      const lookup = sessionId === undefined ? undefined : this.actionCardLookupCache.get(sessionId)?.get(entry.cardId)
      if (lookup === undefined || entry.viewModel.lookupProblem !== undefined) {
        return { kind: 'error', text: 'Plugin details are unavailable; retry lookup before enabling.' }
      }
      const outcome = await this.executeActionCardAct(entry.cardId, 'enable')
      return outcome.ok ? { kind: 'success' } : { kind: 'error', text: outcome.text ?? 'Could not enable this plugin.' }
    }
    const outcome = await this.executeActionCardAct(entry.cardId, 'dismiss')
    return outcome.ok ? { kind: 'success' } : { kind: 'error', text: outcome.text ?? 'Could not dismiss this card.' }
  }

  // ── Action Card painted-hit helpers ─────────────────────────────────────

  /** The painted Action Card action cells of the current message build. */
  actionCardActionHitsOf(
    component: Component,
    width: number,
    message: TranscriptMessage,
  ): ReadonlyArray<TranscriptActionCardHit> {
    if (message.kind !== 'assistant') return []
    const tail = this.actionCardTailComponents.get(message)
    if (tail === undefined) return []
    const hits = tail.paintedActionHits(width)
    if (hits.length === 0) return []
    const tailRows = tail.render(width).length
    const rowOffset = component.render(width).length - tailRows
    if (rowOffset < 0) return []
    const token = this.deps.transcript.identityToken(message)
    return hits.map(hit => ({
      row: rowOffset + hit.row,
      startCol: hit.startCol,
      endCol: hit.endCol,
      cardId: hit.cardId,
      actionId: hit.actionId,
      hitId: `action-card:${token}:${hit.cardId}:${hit.actionId}`,
    }))
  }

  private triggerActionCardAction(cardId: ActionCardId, action: ActionCardAction): void {
    if (this.host.isDisposed() || !this.deps.isMainSessionMode()) return
    const entry = this.actionCardOverlayEntries().find(candidate => candidate.cardId === cardId)
    if (entry === undefined || entry.viewModel.inFlight) return
    switch (action.kind) {
      case 'details':
        this.openActionCardOverlay({ view: 'details', cardId })
        return
      case 'retry-lookup':
        this.retryActionCardLookup(cardId)
        return
      case 'connect':
        this.openActionCardPlugins()
        return
      case 'act':
        if (action.verb === undefined) return
        if (action.verb === 'approve' || (action.verb === 'enable' && entry.viewModel.pendingBuilds.length > 0)) {
          this.openActionCardOverlay({ view: 'approve', cardId })
          return
        }
        this.startActionCardAct(cardId, action.verb)
        return
    }
  }

  activateActionCardHit(cardId: ActionCardId, actionId: string): void {
    const entry = this.actionCardOverlayEntries().find(candidate => candidate.cardId === cardId)
    if (entry === undefined) return
    const action = entry.viewModel.headerAction?.id === actionId
      ? entry.viewModel.headerAction
      : entry.viewModel.actions.find(candidate => candidate.id === actionId)
    if (action !== undefined) this.triggerActionCardAction(cardId, action)
  }
}
