/**
 * Session Hub thin overlay shell.
 *
 * Owns only the shared frame chrome and routing: the tab header, the two
 * boundary rules, the responsive wide/compact geometry, the shared Action Bar
 * hit map, pointer press/release parity, the 1s tick and focus forwarding.
 * Work / Side / Team local state lives in their presenters.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/session-hub-overlay
 */

import { matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { Component, Focusable, TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import { componentKeymap } from '../keybindings/component-keymap.ts'
import { color } from '../theme/runtime.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import type { TaskPanelItem } from '../../app/surface/task-presentation.ts'
import type { TeamBrowserPresentation } from '../../app/surface/task-presentation-port.ts'
import type { TaskBrowserViewState } from '../../app/surface/task-runtime.ts'
import type {
  SessionHubHandle,
  SessionHubJobPreviewState,
  SessionHubSideViewState,
  SessionHubTabId,
  SessionHubTerminalsViewState,
  SessionHubViewContext,
  SessionHubWorkOpenOptions,
} from '../../app/surface/session-hub-presentation-port.ts'
import type {
  HubActionHit,
  HubActionTarget,
  HubContentHit,
  HubPriorityRow,
  HubTabPresenter,
  HubTeamHost,
  HubTerminalsHost,
  HubWorkHost,
  HubSideHost,
  SessionHubOverlayOptions,
} from './types.ts'
import { WorkPresenter } from './presenters/work-presenter.ts'
import { SidePresenter } from './presenters/side-presenter.ts'
import { TeamPresenter } from './presenters/team-presenter.ts'
import { TerminalsPresenter } from './presenters/terminals-presenter.ts'

type RowHit =
  | { readonly kind: 'header'; readonly spans: readonly { readonly tab: SessionHubTabId; readonly startCol: number; readonly endCol: number }[] }
  | { readonly kind: 'rule' }
  | { readonly kind: 'inert' }
  | { readonly kind: 'content'; readonly hit: HubContentHit; readonly listWidth: number }
  | { readonly kind: 'action'; readonly hits: readonly HubActionHit[] }

interface TabHeaderLayout {
  readonly line: string
  readonly spans: readonly { readonly tab: SessionHubTabId; readonly startCol: number; readonly endCol: number }[]
}

interface TabSpec {
  readonly id: SessionHubTabId
  readonly label: string
  readonly count: number
}

type HubLayoutMode = 'wide' | 'stacked' | 'list-only' | 'minimal'

const WIDE_MIN_INNER_WIDTH = 100
const STACKED_MIN_CONTENT_BUDGET = 7
const STACKED_MIN_LIST_ROWS = 3
const STACKED_MIN_PREVIEW_ROWS = 3
const STACKED_PREVIEW_RATIO = 0.40

function resolveHubLayoutMode(innerWidth: number, maxRows: number, noticeRows: number): HubLayoutMode {
  if (maxRows < 5) return 'minimal'
  if (!Number.isFinite(maxRows)) return 'list-only'
  const contentBudget = maxRows - 4 - noticeRows
  if (contentBudget < 1) return 'minimal'
  if (innerWidth >= WIDE_MIN_INNER_WIDTH) return 'wide'
  if (contentBudget >= STACKED_MIN_CONTENT_BUDGET) return 'stacked'
  return 'list-only'
}

function stackedBudgets(contentBudget: number): { readonly listBudget: number; readonly previewBudget: number } {
  const previewBudget = Math.min(
    contentBudget - 1 - STACKED_MIN_LIST_ROWS,
    Math.max(STACKED_MIN_PREVIEW_ROWS, Math.floor((contentBudget - 1) * STACKED_PREVIEW_RATIO)),
  )
  const listBudget = contentBudget - 1 - previewBudget
  return { listBudget, previewBudget }
}

function styledActive(label: string): string {
  return color.textStrong(label, 'primary')
}

export class SessionHubOverlay implements Component, Focusable {
  private readonly options: SessionHubOverlayOptions
  private sidePresenter!: SidePresenter
  private workPresenter: WorkPresenter | undefined
  private teamPresenter: TeamPresenter
  private activeTab: SessionHubTabId
  private workOptions: SessionHubWorkOpenOptions | undefined = undefined
  private teamValue: TeamBrowserPresentation | undefined = undefined
  private sideState: SessionHubSideViewState
  private sideChatAvailable: boolean
  private terminalsState: SessionHubTerminalsViewState
  private terminalsAvailable: boolean
  private terminalsPresenter: TerminalsPresenter
  private singleTabWork: boolean
  private layoutWidth = 0
  private layoutMaxRows = Number.POSITIVE_INFINITY
  private terminalCols = 0
  private wideLayout = false
  private previewVisible = false
  private lastRenderedWidth = 0
  private lastRenderedHeight = 0
  private headerLine = ''
  private headerSpans: readonly { readonly tab: SessionHubTabId; readonly startCol: number; readonly endCol: number }[] = []
  private rowHits: RowHit[] = []
  private contentTop = 0
  private contentListWidth = 0
  private actionBarRow = -1
  private actionHits: readonly HubActionHit[] = []
  private tabPressed:
    | { readonly tab: SessionHubTabId; readonly startCol: number; readonly endCol: number; readonly row: number; readonly width: number; readonly height: number }
    | undefined
  private actionPressed:
    | { readonly target: HubActionTarget; readonly startCol: number; readonly endCol: number; readonly row: number; readonly width: number; readonly height: number }
    | undefined
  private lastPreviewContext = ''
  private tickTimer: NodeJS.Timeout | undefined
  private disposed = false
  private _focused = false

  constructor(options: SessionHubOverlayOptions) {
    this.options = options
    this.singleTabWork = options.singleTabWork === true || options.work?.singleTabWork === true
    this.sideState = options.side ?? { availability: 'unavailable', items: [], renameAvailable: false }
    this.sideChatAvailable = options.sidechatAvailable ?? this.sideState.availability !== 'unavailable'
    this.terminalsAvailable = !this.singleTabWork && (options.terminalsAvailable ?? options.terminals !== undefined)
    this.terminalsState = options.terminals ?? { loading: true, items: [], canSplitRight: false, busy: false }
    this.activeTab = options.initialTab ?? 'work'

    const sideHost: HubSideHost = {
      requestRender: () => this.requestRender(),
      mouseActionsEnabled: () => this.options.mouseActionsEnabled(),
      tabSwitchAvailable: () => this.visibleTabs().length > 1,
      onCancel: () => this.options.onCancel(),
      ...(this.options.onSideOpen === undefined ? {} : { onOpen: this.options.onSideOpen }),
      ...(this.options.canSplitSide === undefined ? {} : { canSplitSide: this.options.canSplitSide }),
      ...(this.options.onSideNew === undefined ? {} : { onNew: this.options.onSideNew }),
      ...(this.options.onSideRenameStart === undefined ? {} : { onRenameStart: this.options.onSideRenameStart }),
      ...(this.options.onSideRenameCommit === undefined ? {} : { onRenameCommit: this.options.onSideRenameCommit }),
      ...(this.options.onSideRenameCancel === undefined ? {} : { onRenameCancel: this.options.onSideRenameCancel }),
      ...(this.options.onSideArchive === undefined ? {} : { onArchive: this.options.onSideArchive }),
      ...(this.options.onSideArchiveConfirm === undefined ? {} : { onArchiveConfirm: this.options.onSideArchiveConfirm }),
      ...(this.options.onSideArchiveCancel === undefined ? {} : { onArchiveCancel: this.options.onSideArchiveCancel }),
      ...(this.options.onSideUndo === undefined ? {} : { onUndo: this.options.onSideUndo }),
      ...(this.options.onSideCopy === undefined ? {} : { onCopy: this.options.onSideCopy }),
    }
    this.sidePresenter = new SidePresenter(sideHost, this.sideState)
    const teamHost: HubTeamHost = {
      requestRender: () => this.requestRender(),
      mouseActionsEnabled: () => this.options.mouseActionsEnabled(),
      tabSwitchAvailable: () => this.visibleTabs().length > 1,
      onCancel: () => this.options.onCancel(),
    }
    this.teamPresenter = new TeamPresenter(teamHost, undefined, {
      interactionCurrent: () => this.interactionsCurrent(),
    })
    const terminalsHost: HubTerminalsHost = {
      requestRender: () => this.requestRender(),
      mouseActionsEnabled: () => this.options.mouseActionsEnabled(),
      tabSwitchAvailable: () => this.visibleTabs().length > 1,
      ...(this.options.canSplitRight === undefined ? {} : { canSplitRight: this.options.canSplitRight }),
      onCancel: () => this.options.onCancel(),
      ...(this.options.onTerminalAttach === undefined ? {} : { onAttach: this.options.onTerminalAttach }),
      ...(this.options.onTerminalCreate === undefined ? {} : { onCreate: this.options.onTerminalCreate }),
      ...(this.options.onTerminalHandBack === undefined ? {} : { onHandBack: this.options.onTerminalHandBack }),
      ...(this.options.onTerminalHandBackConfirm === undefined ? {} : { onHandBackConfirm: this.options.onTerminalHandBackConfirm }),
      ...(this.options.onTerminalClose === undefined ? {} : { onClose: this.options.onTerminalClose }),
    }
    this.terminalsPresenter = new TerminalsPresenter(terminalsHost, this.terminalsState)
    if (options.work !== undefined) this.installWork(options.work)
    if (options.side !== undefined) this.sidePresenter.setState(options.side)
    if (this.options.jobPreview !== undefined) this.workPresenter?.setJobPreview(this.options.jobPreview)
    // Initial tab must be visible; fall back to Work (or Side if Work hidden).
    if (!this.visibleTabs().some(tab => tab.id === this.activeTab)) {
      const fallback = this.visibleTabs()[0]?.id ?? 'work'
      this.activeTab = fallback
    }
    this.tickTimer = setInterval(() => {
      if (this.disposed) return
      if (this.needsTick()) this.requestRender()
    }, 1000)
    this.tickTimer.unref()
  }

  private installWork(options: SessionHubWorkOpenOptions): void {
    this.workOptions = options
    this.teamValue = options.team
    const host: HubWorkHost = {
      requestRender: () => this.requestRender(),
      mouseActionsEnabled: () => this.options.mouseActionsEnabled(),
      tabSwitchAvailable: () => this.visibleTabs().length > 1,
      onSelect: (value, selectOptions) => this.options.onSelect(value, selectOptions),
      onCancel: () => this.options.onCancel(),
    }
    this.workPresenter?.dispose()
    this.workPresenter = new WorkPresenter(host, options, options.items)
    this.workPresenter.setJobPreview(this.options.jobPreview)
    this.workPresenter.setFocused(this._focused)
    this.teamPresenter.setTeamPage(options.team)
  }

  private requestRender(): void {
    if (this.disposed) return
    this.options.requestRender()
  }

  private interactionsCurrent(): boolean {
    return this.workOptions?.interactionCurrent?.() !== false
  }

  // ── Public handle surface ───────────────────────────────────────────────

  getActiveTab(): SessionHubTabId {
    return this.activeTab
  }

  setActiveTab(tab: SessionHubTabId): void {
    if (this.disposed || tab === this.activeTab) return
    if (this.singleTabWork) return
    if (!this.visibleTabs().some(candidate => candidate.id === tab)) return
    this.switchTab(tab, false)
  }

  setWorkBinding(options: SessionHubWorkOpenOptions): void {
    if (this.disposed) return
    this.installWork(options)
    if (this.activeTab === 'team' && this.teamValue === undefined) this.activeTab = 'work'
    if (!this.visibleTabs().some(tab => tab.id === this.activeTab)) this.activeTab = 'work'
    this.syncLayoutProjection()
    this.invalidatePointer()
    this.requestRender()
    this.emitViewContext(true)
  }

  setItems(items: readonly TaskPanelItem[], preferredValue?: string): void {
    if (this.disposed) return
    if (this.workPresenter === undefined) {
      if (this.workOptions !== undefined) this.installWork({ ...this.workOptions, items })
    } else {
      this.workPresenter.setItems(items, preferredValue)
    }
    this.requestRender()
    this.emitViewContext(true)
  }

  setRefreshState(state: 'loading' | 'ready' | 'stale', error?: string): void {
    if (this.disposed) return
    this.workPresenter?.setRefreshState(state, error)
    this.requestRender()
  }

  setTeamPage(value: TeamBrowserPresentation | undefined): void {
    if (this.disposed) return
    this.teamValue = value
    this.teamPresenter.setTeamPage(value)
    if (value === undefined && this.activeTab === 'team') {
      this.activeTab = 'work'
      this.notifyTabChange()
    }
    this.syncLayoutProjection()
    this.requestRender()
    this.emitViewContext(true)
  }

  setSideState(state: SessionHubSideViewState): void {
    if (this.disposed) return
    this.sideState = state
    this.sideChatAvailable = state.availability !== 'unavailable'
    if (!this.visibleTabs().some(tab => tab.id === this.activeTab)) {
      this.activeTab = 'work'
      this.notifyTabChange()
    }
    this.sidePresenter.setState(state)
    this.syncLayoutProjection()
    this.requestRender()
    this.emitViewContext(true)
  }

  setTerminalsState(state: SessionHubTerminalsViewState): void {
    if (this.disposed) return
    this.terminalsState = state
    this.terminalsPresenter.setState(state)
    this.requestRender()
    this.emitViewContext(true)
  }

  setJobPreview(state: SessionHubJobPreviewState | undefined): void {
    if (this.disposed) return
    this.workPresenter?.setJobPreview(state)
    this.requestRender()
  }

  setMaxRows(rows: number): void {
    if (this.disposed) return
    const knownWidth = this.layoutWidth > 0 ? this.layoutWidth : this.lastRenderedWidth
    if (knownWidth > 0) {
      this.setLayout(knownWidth, rows, this.terminalCols)
      return
    }
    this.layoutMaxRows = Math.max(1, Math.floor(rows))
    this.invalidatePointer()
    this.workPresenter?.invalidate()
    this.sidePresenter.invalidate()
    this.terminalsPresenter.invalidate()
    this.teamPresenter.invalidate()
    this.syncLayoutProjection()
    this.emitViewContext(false)
  }

  setLayout(width: number, maxRows: number, terminalCols: number): void {
    if (this.disposed) return
    const safeWidth = Math.max(1, Math.floor(width))
    const safeRows = Math.max(1, Math.floor(maxRows))
    const safeCols = Math.max(1, Math.floor(terminalCols))
    const changed = safeWidth !== this.layoutWidth || safeRows !== this.layoutMaxRows || safeCols !== this.terminalCols
    this.layoutWidth = safeWidth
    this.layoutMaxRows = safeRows
    this.terminalCols = safeCols
    this.syncLayoutProjection()
    if (changed) {
      this.invalidatePointer()
      this.workPresenter?.invalidate()
      this.sidePresenter.invalidate()
      this.terminalsPresenter.invalidate()
      this.teamPresenter.invalidate()
      this.emitViewContext(false)
    }
  }

  getViewState(): TaskBrowserViewState {
    return this.workPresenter?.getViewState() ?? {
      mode: 'full',
      openedFrom: 'command',
      scope: 'all',
      typeFilter: null,
      searchMode: false,
      searchQuery: '',
      selectedId: null,
      expandedIds: new Set(),
      collapsedIds: new Set(),
    }
  }

  refreshViewContext(): void {
    if (this.disposed) return
    this.emitViewContext(true)
  }

  private syncLayoutProjection(): void {
    const noticeRows = this.layoutWidth > 0 ? this.sideNoticeLines(this.layoutWidth).length : 0
    const mode = this.layoutWidth > 0
      ? resolveHubLayoutMode(this.layoutWidth, this.layoutMaxRows, noticeRows)
      : 'list-only'
    this.wideLayout = mode === 'wide'
    this.previewVisible = mode === 'wide' || mode === 'stacked'
    this.teamPresenter.setPreviewVisible(this.previewVisible)
  }

  visibleItems(): readonly TaskPanelItem[] {
    return this.workPresenter?.visibleItems() ?? []
  }

  viewportItems(): readonly TaskPanelItem[] {
    return this.workPresenter?.viewportItems() ?? []
  }

  getFilter(): string {
    return this.workPresenter?.getFilter() ?? ''
  }

  // ── Tab model ───────────────────────────────────────────────────────────

  private sideVisible(): boolean {
    return !this.singleTabWork && this.sideChatAvailable
  }

  private visibleTabs(): TabSpec[] {
    const tabs: TabSpec[] = [
      { id: 'work', label: 'Work', count: this.workPresenter?.tabCount() ?? 0 },
    ]
    if (this.sideVisible()) {
      tabs.push({ id: 'side', label: 'Side', count: this.sideState.items.length })
    }
    if (!this.singleTabWork && this.terminalsAvailable) {
      tabs.push({ id: 'terminals', label: 'Terminals', count: this.terminalsState.items.length })
    }
    if (!this.singleTabWork && this.teamValue !== undefined) {
      const snapshot = this.teamValue.snapshot
      const count = this.teamValue.members.length + (snapshot.kind === 'ready' ? snapshot.tasks.length : 0)
      tabs.push({ id: 'team', label: 'Team', count })
    }
    return tabs
  }

  private activePresenter(): HubTabPresenter {
    if (this.activeTab === 'side') return this.sidePresenter
    if (this.activeTab === 'terminals') return this.terminalsPresenter
    if (this.activeTab === 'team') return this.teamPresenter
    return this.workPresenter ?? this.sidePresenter
  }

  private notifyTabChange(): void {
    this.options.onTabChange?.(this.activeTab)
  }

  private switchTab(tab: SessionHubTabId, relative: boolean): void {
    void relative
    if (tab === this.activeTab) return
    this.invalidatePointer()
    this.activeTab = tab
    this.syncLayoutProjection()
    const presenter = this.activePresenter()
    presenter.invalidate()
    const focusable = presenter as unknown as { setFocused?: (value: boolean) => void }
    focusable.setFocused?.(this._focused)
    this.notifyTabChange()
    this.requestRender()
    this.emitViewContext(true)
  }

  private switchRelative(direction: 'next' | 'prev'): void {
    const tabs = this.visibleTabs()
    if (tabs.length <= 1) return
    const index = tabs.findIndex(tab => tab.id === this.activeTab)
    if (index === -1) {
      this.switchTab(tabs[0]!.id, true)
      return
    }
    const delta = direction === 'next' ? 1 : -1
    const next = tabs[(index + delta + tabs.length) % tabs.length]!
    this.switchTab(next.id, true)
  }

  private emitViewContext(force: boolean): void {
    if (this.disposed) return
    const presenter = this.activePresenter()
    const work = this.workPresenter
    const selected = work?.getViewState().selectedId ?? undefined
    const context: SessionHubViewContext = {
      activeTab: this.activeTab,
      ...(selected === undefined || selected === null ? {} : { selectedWorkValue: selected }),
      wideLayout: this.wideLayout,
      previewVisible: this.previewVisible,
      workBlocksPreview: this.activeTab === 'work' && presenter.locksTab(),
    }
    const key = `${context.activeTab}\u0000${context.selectedWorkValue ?? ''}\u0000${context.wideLayout}\u0000${context.previewVisible}\u0000${context.workBlocksPreview}`
    if (!force && key === this.lastPreviewContext) return
    this.lastPreviewContext = key
    this.options.onViewContextChange?.(context)
  }

  // ── Header ──────────────────────────────────────────────────────────────

  private headerSummary(): string | undefined {
    const counts = this.workPresenter?.summaryCounts() ?? { running: 0, waiting: 0 }
    const sideRunning = this.sideState.items.filter(row => row.status === 'running').length
    const sideWaiting = this.sideState.items.filter(row => row.status === 'attention').length
    const running = counts.running + sideRunning
    const waiting = counts.waiting + sideWaiting
    const parts: string[] = []
    if (running > 0) parts.push(`${running} running`)
    if (waiting > 0) parts.push(`${waiting} waiting`)
    return parts.length === 0 ? undefined : parts.join(' · ')
  }

  private buildHeader(width: number): TabHeaderLayout {
    if (this.singleTabWork) {
      const title = sanitizedPhysicalLine(this.options.header ?? this.workOptions?.header ?? 'Tasks')
      const line = color.textStrong(truncateToWidth(title, width, '…'))
      return { line, spans: [] }
    }
    const tabs = this.visibleTabs()
    const counts = tabs.map(tab => tab.count)
    const stage1 = width >= 80
    const stage2 = width >= 52
    const sep = stage1 ? '  ' : ' '
    const spaceBeforeCount = stage2
    const tabLabel = (tab: TabSpec): string => (!stage2 && tab.id === 'terminals' ? 'Term' : tab.label)
    const fullLabel = (tab: TabSpec, active: boolean): string => {
      const label = tabLabel(tab)
      const countPart = tab.count > 0
        ? `${spaceBeforeCount ? ' ' : ''}(${tab.count})`
        : ''
      return active ? `[${label}${countPart}]` : `${label}${countPart}`
    }
    const activeTabIndex = Math.max(0, tabs.findIndex(tab => tab.id === this.activeTab))
    const omitInactiveCounts = (): string[] => tabs.map((tab, index) => {
      const label = tabLabel(tab)
      if (index !== activeTabIndex) return label
      return tab.count > 0 ? `[${label}(${tab.count})]` : `[${label}]`
    })
    const activeIndex = Math.max(0, tabs.findIndex(tab => tab.id === this.activeTab))
    const plainLabels = tabs.map((tab, index) => fullLabel(tab, index === activeIndex))
    const summary = stage1 ? this.headerSummary() : undefined
    const buildPlain = (labels: string[], addSummary: boolean): string => {
      const base = labels.join(sep)
      if (!addSummary || summary === undefined) return base
      return `${base}${' '.repeat(Math.max(2, width - visibleWidth(base) - visibleWidth(summary)))}${summary}`
    }
    let labels = plainLabels
    let plain = buildPlain(labels, true)
    if (visibleWidth(plain) > width) {
      labels = omitInactiveCounts()
      plain = buildPlain(labels, false)
    }
    if (visibleWidth(plain) > width) {
      // Only inactive tab labels may be truncated; the active label stays whole.
      const activeLabel = labels[activeIndex] ?? ''
      const activeWidth = visibleWidth(activeLabel)
      const sepWidth = visibleWidth(sep) * Math.max(0, labels.length - 1)
      const others = labels.filter((_, index) => index !== activeIndex)
      let budget = width - activeWidth - sepWidth
      if (budget < others.length) {
        plain = truncateToWidth(activeLabel + sep + others.join(sep), width, '…')
        labels = tabs.map((_, index) => index === activeIndex ? activeLabel : '')
      } else {
        const truncated = others.map(() => '')
        const full = others.map(label => label)
        for (;;) {
          let used = full.reduce((sum, label, index) => sum + visibleWidth(truncated[index] || label), 0)
          if (used <= budget) break
          let changed = false
          for (let index = 0; index < full.length && used > budget; index += 1) {
            const current = truncated[index] || full[index]!
            if (visibleWidth(current) <= 1) continue
            truncated[index] = truncateToWidth(current, visibleWidth(current) - 1, '…')
            used -= 1
            changed = true
          }
          if (!changed) break
        }
        const finalOthers = truncated.map((value, index) => value === '' ? full[index]! : value)
        labels = []
        let otherIndex = 0
        for (let index = 0; index < tabs.length; index += 1) {
          if (index === activeIndex) labels.push(activeLabel)
          else labels.push(finalOthers[otherIndex++]!)
        }
        plain = labels.join(sep)
        if (visibleWidth(plain) > width) plain = truncateToWidth(plain, width, '…')
        budget = 0
        void budget
      }
    }
    const truncatedFlags = labels.map((label, index) => {
      if (index === activeIndex) return false
      const tab = tabs[index]!
      const original = fullLabel(tab, false)
      return label !== original && label !== tabLabel(tab)
    })
    // Build styled line and exact painted spans from the surviving plain text.
    let cursor = 0
    const spans: Array<{ readonly tab: SessionHubTabId; readonly startCol: number; readonly endCol: number }> = []
    const segments: string[] = []
    for (let index = 0; index < tabs.length; index += 1) {
      const tab = tabs[index]!
      const label = labels[index] ?? ''
      if (label === '') continue
      if (index > 0 && segments.length > 0) {
        segments.push(sep)
        cursor += visibleWidth(sep)
      }
      const start = cursor
      const widthOfLabel = visibleWidth(label)
      if (index === activeIndex) segments.push(styledActive(label))
      else segments.push(color.textDim(label))
      cursor += widthOfLabel
      spans.push({ tab: tab.id, startCol: start, endCol: cursor })
      if (truncatedFlags[index] === true) spans.pop()
    }
    let styledLine = segments.join('')
    if (summary !== undefined && stage1 && labels === plainLabels) {
      const basePlain = labels.join(sep)
      const pad = Math.max(2, width - visibleWidth(basePlain) - visibleWidth(summary))
      styledLine += `${' '.repeat(pad)}${color.textMuted(summary)}`
    }
    if (visibleWidth(styledLine) > width) styledLine = truncateToWidth(styledLine, width, '…')
    return { line: styledLine, spans }
  }

  // ── Render ──────────────────────────────────────────────────────────────

  private needsTick(): boolean {
    if (this.workPresenter?.hasLiveTick() === true) return true
    return this.sideState.items.some(row => row.status === 'running' || row.status === 'attention')
  }

  private sideNoticeLines(width: number): string[] {
    if (this.activeTab !== 'side' || this.sideState.errorMessage === undefined) return []
    const text = sanitizedPhysicalLine(this.sideState.errorMessage)
    const lines: string[] = []
    const wrapWords = (segment: string): string[] => {
      const out: string[] = []
      let current = ''
      for (const word of segment.split(' ')) {
        const candidate = current === '' ? word : `${current} ${word}`
        if (visibleWidth(candidate) <= width) {
          current = candidate
          continue
        }
        if (current !== '') out.push(current)
        if (visibleWidth(word) <= width) current = word
        else {
          out.push(truncateToWidth(word, width, '…'))
          current = ''
        }
      }
      if (current !== '') out.push(current)
      return out
    }
    const sentences = text.split(/(?<=[.;])\s+/u)
    let current = ''
    const flush = (): void => {
      if (current !== '') {
        lines.push(...wrapWords(current))
        current = ''
      }
    }
    for (const sentence of sentences) {
      const candidate = current === '' ? sentence : `${current} ${sentence}`
      if (visibleWidth(candidate) <= width) current = candidate
      else {
        flush()
        if (visibleWidth(sentence) <= width) current = sentence
        else lines.push(...wrapWords(sentence))
      }
    }
    flush()
    return lines.map(line => color.error(line))
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    this.lastRenderedWidth = safeWidth
    const maxRows = Number.isFinite(this.layoutMaxRows)
      ? Math.max(1, Math.floor(this.layoutMaxRows))
      : Number.POSITIVE_INFINITY
    if (this.layoutWidth === 0) this.layoutWidth = safeWidth
    const header = this.buildHeader(safeWidth)
    this.headerLine = header.line
    this.headerSpans = header.spans
    const presenter = this.activePresenter()
    const clickable = this.options.mouseActionsEnabled()
    const noticeLines = this.sideNoticeLines(safeWidth)
    const mode = resolveHubLayoutMode(safeWidth, maxRows, noticeLines.length)
    if (mode === 'minimal') return this.renderMinimal(safeWidth, maxRows, header, presenter, clickable)
    const contentBudget = maxRows - 4 - noticeLines.length
    const contentLines: string[] = []
    const contentHits: RowHit[] = []
    if (mode === 'wide') {
      const leftWidth = Math.min(safeWidth - 2, Math.max(1, Math.floor((safeWidth - 2) * 0.56)))
      const rightWidth = Math.max(1, safeWidth - 2 - leftWidth)
      this.contentListWidth = leftWidth
      const body = presenter.render(leftWidth, contentBudget)
      const preview = presenter.preview(rightWidth, contentBudget)
      const maxContent = Math.max(body.lines.length, preview?.lines.length ?? 0, 1)
      for (let index = 0; index < Math.min(maxContent, contentBudget); index += 1) {
        const leftLine = body.lines[index] ?? ''
        const leftHit = body.hits[index]
        const clippedLeft = truncateToWidth(leftLine, leftWidth, '…')
        const leftPad = ' '.repeat(Math.max(0, leftWidth - visibleWidth(clippedLeft)))
        const rightLine = truncateToWidth(preview?.lines[index] ?? '', rightWidth, '…')
        contentLines.push(`${clippedLeft}${leftPad}  ${rightLine}`)
        contentHits.push(leftHit === undefined || leftHit.kind === 'inert'
          ? { kind: 'inert' }
          : { kind: 'content', hit: leftHit, listWidth: leftWidth })
      }
    } else if (mode === 'stacked') {
      this.contentListWidth = safeWidth
      const { listBudget, previewBudget } = stackedBudgets(contentBudget)
      const body = presenter.render(safeWidth, listBudget)
      const preview = presenter.preview(safeWidth, previewBudget)
      const bodyLines = body.lines.slice(0, listBudget)
      for (let index = 0; index < bodyLines.length; index += 1) {
        contentLines.push(truncateToWidth(bodyLines[index]!, safeWidth, '…'))
        const leftHit = body.hits[index]
        contentHits.push(leftHit === undefined || leftHit.kind === 'inert'
          ? { kind: 'inert' }
          : { kind: 'content', hit: leftHit, listWidth: safeWidth })
      }
      if (preview !== undefined && preview.lines.length > 0) {
        contentLines.push(color.border('─'.repeat(safeWidth)))
        contentHits.push({ kind: 'rule' })
        for (const line of preview.lines.slice(0, previewBudget)) {
          contentLines.push(truncateToWidth(line, safeWidth, '…'))
          contentHits.push({ kind: 'inert' })
        }
      }
    } else {
      this.contentListWidth = safeWidth
      const body = presenter.render(safeWidth, contentBudget)
      const bodyLines = body.lines.slice(0, contentBudget)
      for (let index = 0; index < bodyLines.length; index += 1) {
        contentLines.push(truncateToWidth(bodyLines[index]!, safeWidth, '…'))
        const leftHit = body.hits[index]
        contentHits.push(leftHit === undefined || leftHit.kind === 'inert'
          ? { kind: 'inert' }
          : { kind: 'content', hit: leftHit, listWidth: safeWidth })
      }
    }
    const bar = presenter.actionBar(safeWidth, clickable)
    const lines: string[] = [
      header.line,
      color.border('─'.repeat(safeWidth)),
      ...noticeLines,
      ...contentLines,
      color.border('─'.repeat(safeWidth)),
      bar.line,
    ]
    const hits: RowHit[] = [
      { kind: 'header', spans: header.spans },
      { kind: 'rule' },
      ...noticeLines.map((): RowHit => ({ kind: 'inert' })),
      ...contentHits,
      { kind: 'rule' },
      { kind: 'action', hits: bar.hits },
    ]
    this.contentTop = 2 + noticeLines.length
    this.actionBarRow = lines.length - 1
    this.actionHits = bar.hits
    this.rowHits = hits
    this.lastRenderedHeight = lines.length
    return lines
  }

  private renderMinimal(
    width: number,
    maxRows: number,
    header: TabHeaderLayout,
    presenter: HubTabPresenter,
    clickable: boolean,
  ): string[] {
    const rows: Array<{ line: string; priority: number; hit: RowHit }> = []
    rows.push({ line: header.line, priority: 5, hit: { kind: 'header', spans: header.spans } })
    for (const notice of this.sideNoticeLines(width)) {
      rows.push({ line: notice, priority: 2.5, hit: { kind: 'inert' } })
    }
    for (const row of presenter.minimalRows(width)) {
      rows.push({
        line: row.line,
        priority: row.priority,
        hit: row.hit === undefined || row.hit.kind === 'inert'
          ? { kind: 'inert' }
          : { kind: 'content', hit: row.hit, listWidth: width },
      })
    }
    const bar = presenter.actionBar(width, clickable)
    rows.push({ line: bar.line, priority: maxRows >= 2 ? 0.5 : 3, hit: { kind: 'action', hits: bar.hits } })
    const indexed = rows.map((row, index) => ({ row, index }))
    indexed.sort((left, right) => left.row.priority - right.row.priority || left.index - right.index)
    const kept = new Set(indexed.slice(0, Math.max(1, maxRows)).map(entry => entry.index))
    const finalRows = rows.filter((_, index) => kept.has(index))
    const lines = finalRows.map(row => truncateToWidth(row.line, width, '…'))
    // The extreme fallback paints stand-alone rows without a presenter body
    // render/hit map. Its content rows are keyboard-only; only header and
    // Action Bar targets stay pointer-addressable.
    this.rowHits = finalRows.map(row => row.hit.kind === 'content' ? { kind: 'inert' } : row.hit)
    this.contentTop = 0
    this.contentListWidth = width
    const actionIndex = finalRows.findIndex(row => row.hit.kind === 'action')
    this.actionBarRow = actionIndex
    this.actionHits = actionIndex === -1 ? [] : (finalRows[actionIndex]!.hit as { hits: readonly HubActionHit[] }).hits
    const paintedHits: HubContentHit[] = []
    for (const row of finalRows) {
      if (row.hit.kind === 'content') paintedHits.push(row.hit.hit)
    }
    presenter.noteMinimalPainted?.(paintedHits)
    this.lastRenderedHeight = lines.length
    return lines
  }

  invalidate(): void {
    this.invalidatePointer()
    this.workPresenter?.invalidate()
    this.sidePresenter.invalidate()
    this.terminalsPresenter.invalidate()
    this.teamPresenter.invalidate()
  }

  private invalidatePointer(): void {
    this.tabPressed = undefined
    this.actionPressed = undefined
    this.rowHits = []
    this.headerSpans = []
    this.actionHits = []
    this.actionBarRow = -1
    this.lastRenderedWidth = 0
  }

  // ── Input ───────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    if (this.disposed) return
    this.tabPressed = undefined
    this.actionPressed = undefined
    const next = componentKeymap.matches(data, 'tasks.tab.next')
    const prev = componentKeymap.matches(data, 'tasks.tab.previous')
    const presenter = this.activePresenter()
    if (next || prev) {
      if (this.singleTabWork || presenter.locksTab()) return
      this.switchRelative(next ? 'next' : 'prev')
      return
    }
    const escape = componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')
    if (escape) {
      if (presenter.handleInput(data)) {
        this.emitViewContext(false)
        this.requestRender()
        return
      }
      this.options.onCancel()
      return
    }
    presenter.handleInput(data)
    this.emitViewContext(false)
    this.requestRender()
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (!this.interactionsCurrent()) return undefined
    if (this.lastRenderedWidth === 0 || event.width !== this.lastRenderedWidth) return undefined
    const hit = this.rowHits[event.y]
    if (hit === undefined) return undefined
    if (event.type === 'click' || (event.type === 'press' && event.button === 'left') || event.type === 'wheel') {
      // A fresh press/click/wheel begins a new overlay gesture.
      if (event.type !== 'click') {
        this.tabPressed = undefined
        this.actionPressed = undefined
      }
    }
    if (hit.kind === 'header') return this.handleHeaderMouse(event, hit.spans)
    if (hit.kind === 'action') return this.handleActionMouse(event, hit.hits)
    if (hit.kind !== 'content') return undefined
    if (event.x >= hit.listWidth) return undefined
    const presenter = this.activePresenter()
    if (event.type === 'wheel' && presenter.blocksOutsideInput()) return undefined
    const width = hit.listWidth
    const local: TuiMouseEvent = {
      ...event,
      x: event.x,
      y: event.y - this.contentTop,
      width,
    }
    const result = presenter.handleMouse(local, local.y)
    if (result?.handled === true || result?.render === true) {
      this.emitViewContext(false)
      this.requestRender()
    }
    return result
  }

  private handleHeaderMouse(
    event: TuiMouseEvent,
    spans: readonly { readonly tab: SessionHubTabId; readonly startCol: number; readonly endCol: number }[],
  ): TuiMouseEventResult | undefined {
    if (this.singleTabWork) return undefined
    if (event.type === 'wheel') return undefined
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    const presenter = this.activePresenter()
    if (presenter.locksTab()) return undefined
    const span = spans.find(candidate => event.x >= candidate.startCol && event.x < candidate.endCol)
    if (span === undefined) return undefined
    if (event.type === 'press') {
      this.tabPressed = {
        tab: span.tab,
        startCol: span.startCol,
        endCol: span.endCol,
        row: event.y,
        width: event.width,
        height: event.height,
      }
      return { handled: true, focus: true }
    }
    const pressed = this.tabPressed
    this.tabPressed = undefined
    if (pressed === undefined) return undefined
    if (pressed.tab !== span.tab || pressed.startCol !== span.startCol || pressed.endCol !== span.endCol
      || pressed.row !== event.y || pressed.width !== event.width || pressed.height !== event.height) return undefined
    if (span.tab !== this.activeTab) this.switchTab(span.tab, false)
    else this.emitViewContext(false)
    return { handled: true }
  }

  private handleActionMouse(
    event: TuiMouseEvent,
    hits: readonly HubActionHit[],
  ): TuiMouseEventResult | undefined {
    if (event.type === 'wheel') return undefined
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    const hit = hits.find(candidate => event.x >= candidate.startCol && event.x < candidate.endCol)
    if (hit === undefined) return undefined
    const presenter = this.activePresenter()
    if (event.type === 'press') {
      if (!presenter.isActionCurrent(hit.target)) return undefined
      this.actionPressed = {
        target: hit.target,
        startCol: hit.startCol,
        endCol: hit.endCol,
        row: event.y,
        width: event.width,
        height: event.height,
      }
      return { handled: true, focus: true }
    }
    const pressed = this.actionPressed
    this.actionPressed = undefined
    if (pressed === undefined) return undefined
    if (pressed.target.id !== hit.target.id || pressed.target.value !== hit.target.value
      || pressed.target.pendingValue !== hit.target.pendingValue
      || pressed.startCol !== hit.startCol || pressed.endCol !== hit.endCol
      || pressed.row !== event.y || pressed.width !== event.width || pressed.height !== event.height) return undefined
    if (!presenter.isActionCurrent(hit.target)) return undefined
    presenter.activateAction(hit.target)
    this.emitViewContext(false)
    this.requestRender()
    return { handled: true }
  }

  // ── Focus / lifecycle ───────────────────────────────────────────────────

  get focused(): boolean {
    return this._focused
  }

  set focused(value: boolean) {
    this._focused = value
    const focusable = (presenter: HubTabPresenter) => (presenter as unknown as { setFocused?: (value: boolean) => void }).setFocused?.(value)
    if (this.workPresenter !== undefined) focusable(this.workPresenter)
    focusable(this.sidePresenter)
    focusable(this.terminalsPresenter)
    focusable(this.teamPresenter)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.tickTimer !== undefined) clearInterval(this.tickTimer)
    this.tickTimer = undefined
    this.invalidatePointer()
    this.workPresenter?.dispose()
    this.sidePresenter?.dispose()
    this.terminalsPresenter?.dispose()
    this.teamPresenter?.dispose()
  }
}
