/**
 * Side tab presenter for the Session Hub.
 *
 * Consumes the authoritative `SidechatPort.readSideConversations()` ordering
 * verbatim (never re-sorts); owns only per-tab presentation state: selection,
 * search, inline rename, the 2-line archive confirmation and notices.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/presenters/side-presenter
 */

import { CURSOR_MARKER, Input, dispatchMouseEvent, matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import { componentKeymap } from '../../keybindings/component-keymap.ts'
import { color } from '../../theme/runtime.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { shortSessionId } from '../../../domain/session/browser.ts'
import type { SideConversationSummary } from '../../../runtime/sidechat-port.ts'
import type {
  SessionHubSideRenameStart,
  SessionHubSideViewState,
} from '../../../app/surface/session-hub-presentation-port.ts'
import type { TaskBrowserViewState } from '../../../app/surface/task-runtime.ts'
import type { TaskPanelItem } from '../../../app/surface/task-presentation.ts'
import type {
  HubActionBar,
  HubActionSegment,
  HubActionTarget,
  HubContentHit,
  HubPreview,
  HubPriorityRow,
  HubRenderResult,
  HubSideHost,
  HubTabPresenter,
} from '../types.ts'
import { renderHubActionBar } from '../action-bar.ts'
import { formatPreviewFact, formatStatusSummary, selectPrioritized } from './work-presenter.ts'

const POINTER = '>'
const STATUS_MARKER = '‣'
const MIN_LABEL_BUDGET = 24
const META_STATUS_GAP = '  '

function relativeTime(updatedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function sideStatusWord(row: SideConversationSummary): string {
  switch (row.status) {
    case 'attention': return 'Waiting'
    case 'running': return 'Running'
    case 'idle': return 'Idle'
  }
}

function sideStatusPhrase(row: SideConversationSummary): string {
  switch (row.status) {
    case 'attention':
      switch (row.attentionKind) {
        case 'approval': return 'Waiting approval'
        case 'plan-review': return 'Waiting plan review'
        case 'question':
        default:
          return 'Waiting answer'
      }
    case 'running': return 'Running'
    case 'idle': return 'Idle'
  }
}

function sideStatusColor(row: SideConversationSummary): (text: string) => string {
  switch (row.status) {
    case 'attention': return color.warning
    case 'running': return color.primary
    case 'idle': return color.textDim
  }
}

function sideSearchText(row: SideConversationSummary, parentTitle: string | undefined): string {
  return `${row.displayTitle} ${row.title ?? ''} ${row.sessionId} ${parentTitle ?? ''} ${sideStatusPhrase(row)}`.toLowerCase()
}

function availabilityMessage(state: SessionHubSideViewState): string | undefined {
  switch (state.availability) {
    case 'unavailable': return 'Side conversations are unavailable.'
    case 'disconnected': return 'Side conversations are disconnected.'
    case 'loading': return 'Loading side conversations…'
    case 'projection-missing': return 'Side conversations are not available for this session yet.'
    case 'ready': return undefined
  }
}

export class SidePresenter implements HubTabPresenter {
  readonly id = 'side' as const
  private state: SessionHubSideViewState
  private selected = 0
  private scroll = 0
  private filtered: SideConversationSummary[] = []
  private searchMode = false
  private readonly searchInput = new Input()
  private renameMode = false
  private renameSessionId: string | undefined
  private renameInitialTitle = ''
  private readonly renameInput = new Input()
  private pendingArchiveSessionId: string | undefined
  private localNotice: string | undefined
  private lastRenderWidth = 0
  private hitMap: HubContentHit[] = []
  private lastPainted: SideConversationSummary[] = []
  private itemPressed:
    | { readonly value: string; readonly row: number; readonly width: number; readonly height: number }
    | undefined
  private disposed = false
  private _focused = false
  private splitActionPainted = false
  private now = Date.now()
  private readonly host: HubSideHost

  constructor(host: HubSideHost, state?: SessionHubSideViewState) {
    this.host = host
    this.state = state ?? { availability: 'unavailable', items: [], renameAvailable: false }
    this.searchInput.onEscape = () => {
      if (this.searchMode) this.exitSearch()
      else this.host.requestRender()
    }
    this.searchInput.onSubmit = () => this.openSelected()
    this.rebuildFilter()
  }

  setState(state: SessionHubSideViewState): void {
    const previousId = this.filtered[this.selected]?.sessionId
    this.state = state
    if (this.pendingArchiveSessionId !== undefined
      && !state.items.some(row => row.sessionId === this.pendingArchiveSessionId)) {
      const pending = this.pendingArchiveSessionId
      this.pendingArchiveSessionId = undefined
      this.host.onArchiveCancel?.(pending)
    }
    if (this.renameMode && (state.busySessionId !== undefined || !state.renameAvailable)) {
      // The authoritative state revoked editing; discard the local draft.
      this.cancelRename()
    }
    if (state.errorMessage === undefined) this.localNotice = undefined
    this.rebuildFilter(previousId)
  }

  private rebuildFilter(preferredId?: string): void {
    const query = this.searchQuery().toLowerCase()
    const items = this.state.items
    this.filtered = query === ''
      ? [...items]
      : items.filter(row => sideSearchText(row, this.state.parentTitle).includes(query))
    if (preferredId !== undefined) {
      const kept = this.filtered.findIndex(row => row.sessionId === preferredId)
      if (kept !== -1) {
        this.selected = kept
        return
      }
    }
    this.selected = Math.max(0, Math.min(this.selected, Math.max(0, this.filtered.length - 1)))
  }

  private searchQuery(): string {
    return this.searchInput.getValue() ?? ''
  }

  private selectedRow(): SideConversationSummary | undefined {
    return this.filtered[this.selected]
  }

  private noticeText(): string | undefined {
    return this.state.errorMessage === undefined ? this.localNotice : undefined
  }

  private busy(): boolean {
    return this.state.busySessionId !== undefined
  }

  private canSplitSide(): boolean {
    return this.host.canSplitSide?.() === true
  }

  private itemRow(row: SideConversationSummary, selected: boolean, width: number, now: number): string {
    const pointerStyled = selected ? `${color.primary(POINTER)} ` : '  '
    const rawLabel = sanitizedPhysicalLine(row.displayTitle)
    const statusPlain = `${STATUS_MARKER} ${sideStatusWord(row)}`
    const statusStyled = sideStatusColor(row)(statusPlain)
    const timeStyled = color.textDim(relativeTime(row.updatedAt, now))
    const tiers = [`${timeStyled}${META_STATUS_GAP}${statusStyled}`, statusStyled]
    const minLabelFloor = Math.min(visibleWidth(rawLabel), MIN_LABEL_BUDGET)
    const tail = tiers.find(candidate => width - 2 - visibleWidth(candidate) - 1 >= minLabelFloor) ?? statusStyled
    const tailWidth = visibleWidth(tail)
    const rawLabelWidth = visibleWidth(rawLabel)
    const tone = selected ? color.textStrong : color.text
    if (tailWidth + 1 <= width - 2 - rawLabelWidth) {
      const pad = ' '.repeat(Math.max(0, width - 2 - rawLabelWidth - tailWidth))
      return truncateToWidth(`${pointerStyled}${tone(rawLabel)}${pad}${tail}`, width, '…')
    }
    const labelBudget = Math.max(0, width - 2 - tailWidth - 1)
    if (labelBudget === 0) return truncateToWidth(`${pointerStyled}${tail}`, width, '…')
    const label = truncateToWidth(rawLabel, labelBudget, '…')
    const labelWidth = visibleWidth(label)
    const pad = ' '.repeat(Math.max(1, width - 2 - labelWidth - tailWidth))
    return truncateToWidth(`${pointerStyled}${tone(label)}${pad}${tail}`, width, '…')
  }

  private renderSearchRow(width: number): string {
    const value = this.searchQuery()
    if (value === '') {
      return this.searchInput.focused
        ? `${color.textDim(' ')}${CURSOR_MARKER}${color.textDim('/ search…')}`
        : color.textDim(' / search…')
    }
    const rendered = this.searchInput.render(Math.max(1, width - 2))[0] ?? ''
    const stripped = rendered.startsWith('> ') ? rendered.slice(2) : rendered
    return ` ${stripped}`
  }

  private renderRenameRow(width: number): string {
    const rendered = this.renameInput.render(Math.max(1, width - 10))[0] ?? ''
    const stripped = rendered.startsWith('> ') ? rendered.slice(2) : rendered
    return color.textMuted('  Rename: ') + color.text(truncateToWidth(stripped, Math.max(1, width - 10), '…'))
  }

  private renderBody(width: number, maxRows: number): HubRenderResult {
    const now = this.now
    this.hitMap = []
    const lines: string[] = []
    const hits: HubContentHit[] = []
    if (this.renameMode) {
      lines.push(this.renderRenameRow(width))
      hits.push({ kind: 'inert' })
      this.lastPainted = []
      this.hitMap = hits
      return { lines, hits }
    }
    const searchRow = this.searchMode ? { line: this.renderSearchRow(width) } : undefined
    const notice = this.noticeText()
    const noticeLine = notice === undefined ? undefined : color.error(truncateToWidth(sanitizedPhysicalLine(notice), width, '…'))
    const confirmPrompt = this.pendingArchiveSessionId === undefined
      ? undefined
      : (() => {
          const pending = this.state.items.find(row => row.sessionId === this.pendingArchiveSessionId)
          const label = pending === undefined ? 'this side conversation' : sanitizedPhysicalLine(pending.displayTitle)
          return color.warning(truncateToWidth(`Archive ${label}?`, width, '…'))
        })()
    const availableRows = maxRows
      - (searchRow === undefined ? 0 : 1)
      - (noticeLine === undefined ? 0 : 1)
      - (confirmPrompt === undefined ? 0 : 1)
    const availabilityText = availabilityMessage(this.state)
    if (this.filtered.length === 0) {
      const message = availabilityText ?? (this.searchQuery() !== '' ? 'No matching side conversations' : 'No side conversations')
      const rows: HubPriorityRow[] = []
      if (searchRow !== undefined) rows.push({ line: searchRow.line, priority: 1, hit: { kind: 'search' } })
      rows.push({ line: color.textDim(truncateToWidth(message, width, '…')), priority: 2 })
      if (noticeLine !== undefined) rows.push({ line: noticeLine, priority: 2.5 })
      if (confirmPrompt !== undefined) rows.push({ line: confirmPrompt, priority: 1.5 })
      const kept = selectPrioritized(rows, Math.max(1, maxRows))
      for (const row of kept) {
        lines.push(row.line)
        hits.push(row.hit ?? { kind: 'inert' })
      }
      this.lastPainted = []
      this.hitMap = hits
      return { lines, hits }
    }
    if (availableRows < 1) {
      const minimal = this.minimalRows(width, maxRows)
      for (const row of minimal) {
        lines.push(row.line)
        hits.push(row.hit ?? { kind: 'inert' })
      }
      this.lastPainted = []
      this.hitMap = hits
      return { lines, hits }
    }
    if (searchRow !== undefined) {
      lines.push(searchRow.line)
      hits.push({ kind: 'search' })
    }
    if (noticeLine !== undefined) {
      lines.push(noticeLine)
      hits.push({ kind: 'inert' })
    }
    const itemCount = Math.max(1, Math.min(this.filtered.length, availableRows))
    if (this.selected < this.scroll) this.scroll = this.selected
    else if (this.selected >= this.scroll + itemCount) this.scroll = this.selected - itemCount + 1
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.filtered.length - itemCount)))
    const start = this.scroll
    const end = Math.min(this.filtered.length, start + itemCount)
    const painted: SideConversationSummary[] = []
    for (let index = start; index < end; index += 1) {
      const row = this.filtered[index]!
      painted.push(row)
      lines.push(this.itemRow(row, index === this.selected, width, now))
      hits.push({ kind: 'item', value: row.sessionId })
    }
    if (confirmPrompt !== undefined) {
      lines.push(confirmPrompt)
      hits.push({ kind: 'inert' })
    }
    while (lines.length > maxRows) { lines.pop(); hits.pop() }
    this.lastPainted = painted
    this.hitMap = hits
    return { lines, hits }
  }

  render(width: number, maxRows: number): HubRenderResult {
    const safeWidth = Math.max(1, Math.floor(width))
    this.lastRenderWidth = safeWidth
    this.now = Date.now()
    return this.renderBody(safeWidth, Math.max(1, Math.floor(maxRows)))
  }

  minimalRows(width: number, maxRows?: number): readonly HubPriorityRow[] {
    const safeWidth = Math.max(1, Math.floor(width))
    this.now = Date.now()
    if (this.renameMode) {
      return [{ line: this.renderRenameRow(safeWidth), priority: 1, hit: { kind: 'inert' } }]
    }
    const rows: HubPriorityRow[] = []
    if (this.searchMode) {
      rows.push({ line: this.renderSearchRow(safeWidth), priority: 1, hit: { kind: 'search' } })
    }
    const notice = this.noticeText()
    if (notice !== undefined) {
      rows.push({
        line: color.error(truncateToWidth(sanitizedPhysicalLine(notice), safeWidth, '…')),
        priority: 2.5,
        hit: { kind: 'inert' },
      })
    }
    if (this.pendingArchiveSessionId !== undefined) {
      const pending = this.state.items.find(row => row.sessionId === this.pendingArchiveSessionId)
      const label = pending === undefined ? 'this side conversation' : sanitizedPhysicalLine(pending.displayTitle)
      rows.push({
        line: color.warning(truncateToWidth(`Archive ${label}?`, safeWidth, '…')),
        priority: 1.5,
        hit: { kind: 'inert' },
      })
    }
    const selected = this.selectedRow()
    if (selected !== undefined) {
      rows.push({
        line: this.itemRow(selected, true, safeWidth, this.now),
        priority: 1,
        hit: { kind: 'item', value: selected.sessionId },
      })
    } else {
      const message = availabilityMessage(this.state)
        ?? (this.searchQuery() !== '' ? 'No matching side conversations' : 'No side conversations')
      rows.push({ line: color.textDim(truncateToWidth(message, safeWidth, '…')), priority: 2 })
    }
    return maxRows === undefined ? rows : selectPrioritized(rows, maxRows)
  }

  preview(width: number, maxRows: number): HubPreview | undefined {
    const row = this.selectedRow()
    if (row === undefined) return undefined
    const safeWidth = Math.max(1, Math.floor(width))
    const lines: string[] = [
      `${color.textDim('Preview · ')}${color.textStrong(truncateToWidth(sanitizedPhysicalLine(row.displayTitle), Math.max(1, safeWidth - 10), '…'))}`,
    ]
    const statusBadge = sideStatusColor(row)(`${STATUS_MARKER} ${sideStatusPhrase(row)}`)
    lines.push(formatStatusSummary(statusBadge, [relativeTime(row.updatedAt, this.now)], safeWidth))
    lines.push(formatPreviewFact(
      'Source',
      this.state.parentTitle ?? shortSessionId(row.parentSessionId),
      safeWidth,
    ))
    lines.push(formatPreviewFact('Session', shortSessionId(row.sessionId), safeWidth))
    return { lines: lines.slice(0, Math.max(1, maxRows)) }
  }

  noteMinimalPainted(_hits: readonly HubContentHit[]): void {
    this.itemPressed = undefined
    this.hitMap = []
    this.lastRenderWidth = 0
  }

  private searchBarSegments(): HubActionSegment[] {
    return [
      { text: 'Enter open', priority: 90 },
      { text: '↑↓ select', priority: 80 },
      { text: 'left/right edit', priority: 70 },
      { text: 'type to filter', priority: 10 },
      { text: 'Esc back', priority: 1000, target: { id: 'search-back', role: 'secondary' } },
    ]
  }

  actionBar(width: number, clickable: boolean): HubActionBar {
    if (this.renameMode) {
      const value = (this.renameInput.getValue() ?? '').trim()
      const changed = value !== '' && value !== this.renameInitialTitle.trim()
      return renderHubActionBar([
        {
          text: 'Enter save',
          priority: 900,
          ...(changed ? { target: { id: 'rename-save', role: 'primary' as const } } : {}),
        },
        { text: 'Esc cancel', priority: 1000, target: { id: 'rename-cancel', role: 'secondary' } },
      ], width, clickable)
    }
    if (this.searchMode) return renderHubActionBar(this.searchBarSegments(), width, clickable)
    if (this.pendingArchiveSessionId !== undefined) {
      return renderHubActionBar([
        { text: 'y confirm archive', priority: 900, target: { id: 'archive-confirm', role: 'primary' } },
        { text: 'n keep side', priority: 800, target: { id: 'archive-cancel', role: 'secondary' } },
        { text: 'Esc cancel', priority: 1000, target: { id: 'archive-cancel-esc', role: 'secondary' } },
      ], width, clickable)
    }
    if (this.busy()) {
      return renderHubActionBar([
        { text: 'Esc close', priority: 1000 },
      ], width, clickable)
    }
    const selected = this.selectedRow()
    this.splitActionPainted = selected !== undefined && this.canSplitSide()
    const openKey = componentKeymap.keyHint('tasks.open')
    const fullscreenKey = componentKeymap.keyHint('tasks.open.fullscreen')
    const segments: HubActionSegment[] = [
      {
        text: this.splitActionPainted ? `${openKey} open right` : `${openKey} open`,
        priority: 90,
        ...(selected === undefined ? {} : { target: { id: 'open', value: selected.sessionId, role: 'primary' as const } }),
      },
      ...(this.splitActionPainted ? [{
        text: `${fullscreenKey} fullscreen`,
        priority: 85,
        target: { id: 'open-fullscreen', value: selected!.sessionId, role: 'secondary' as const },
      }] : []),
      {
        text: 'n new',
        priority: 85,
        target: { id: 'new', role: 'primary' as const },
      },
    ]
    if (selected !== undefined && this.state.renameAvailable) {
      segments.push({ text: 'r rename', priority: 70, target: { id: 'rename', value: selected.sessionId, role: 'secondary' } })
    }
    if (selected !== undefined) {
      segments.push({ text: 'a archive', priority: 60, target: { id: 'archive', value: selected.sessionId, role: 'secondary' } })
    }
    if (this.state.lastArchived !== undefined) {
      segments.push({ text: 'u undo', priority: 55, target: { id: 'undo', role: 'secondary' } })
    }
    if (selected !== undefined) {
      segments.push({ text: 'c copy ID', priority: 50, target: { id: 'copy', value: selected.sessionId, role: 'secondary' } })
    }
    segments.push({ text: '/ search', priority: 40, target: { id: 'search', role: 'secondary' } })
    segments.push({ text: '↑↓ select', priority: 30 })
    if (this.host.tabSwitchAvailable?.() !== false) segments.push({ text: 'Tab switch', priority: 15 })
    segments.push({
      text: 'Esc close',
      priority: 1000,
      target: { id: 'close', role: 'secondary' as const },
    })
    return renderHubActionBar(segments, width, clickable)
  }

  isActionCurrent(target: HubActionTarget): boolean {
    const selected = this.selectedRow()
    switch (target.id) {
      case 'open':
        return !this.modal() && !this.busy() && selected !== undefined && selected.sessionId === target.value
          && (!this.splitActionPainted || this.canSplitSide())
      case 'open-fullscreen':
        return !this.modal() && !this.busy() && selected !== undefined && selected.sessionId === target.value
          && this.canSplitSide()
      case 'new':
      case 'search':
      case 'close':
        return !this.modal() && !this.busy()
      case 'rename':
        return !this.modal() && !this.busy() && this.state.renameAvailable
          && selected !== undefined && selected.sessionId === target.value
      case 'archive':
        return !this.modal() && !this.busy() && selected !== undefined && selected.sessionId === target.value
      case 'undo':
        return !this.modal() && !this.busy() && this.state.lastArchived !== undefined
      case 'copy':
        return !this.modal() && !this.busy() && selected !== undefined && selected.sessionId === target.value
      case 'search-back':
        return this.searchMode
      case 'archive-confirm':
      case 'archive-cancel':
      case 'archive-cancel-esc':
        return this.pendingArchiveSessionId !== undefined
      case 'rename-save': {
        if (!this.renameMode) return false
        const value = (this.renameInput.getValue() ?? '').trim()
        return value !== '' && value !== this.renameInitialTitle.trim()
      }
      case 'rename-cancel':
        return this.renameMode
      default:
        return false
    }
  }

  activateAction(target: HubActionTarget): void {
    if (!this.isActionCurrent(target)) return
    switch (target.id) {
      case 'open':
        if (target.value !== undefined) this.host.onOpen?.(target.value)
        break
      case 'open-fullscreen':
        if (target.value !== undefined) this.host.onOpen?.(target.value, { forceFullscreen: true })
        break
      case 'new':
        this.host.onNew?.()
        break
      case 'rename':
        if (target.value !== undefined) this.beginRename(target.value)
        break
      case 'archive':
        if (target.value !== undefined) this.requestArchive(target.value)
        break
      case 'undo':
        this.host.onUndo?.()
        break
      case 'copy':
        if (target.value !== undefined) this.host.onCopy?.(target.value)
        break
      case 'search':
        this.enterSearch()
        break
      case 'search-back':
        this.exitSearch()
        break
      case 'archive-confirm':
        this.confirmArchive()
        break
      case 'archive-cancel':
      case 'archive-cancel-esc':
        this.cancelArchive()
        break
      case 'rename-save':
        this.commitRename()
        break
      case 'rename-cancel':
        this.cancelRename()
        break
      case 'close':
        this.host.onCancel()
        break
      default:
        break
    }
  }

  private modal(): boolean {
    return this.searchMode || this.renameMode || this.pendingArchiveSessionId !== undefined
  }

  locksTab(): boolean {
    return this.modal() || this.busy()
  }

  blocksOutsideInput(): boolean {
    return this.renameMode || this.pendingArchiveSessionId !== undefined || this.busy()
  }

  private openSelected(): void {
    const row = this.selectedRow()
    if (row === undefined) return
    this.host.onOpen?.(row.sessionId)
  }

  private enterSearch(): void {
    if (this.searchMode) return
    this.searchMode = true
    this.searchInput.focused = this._focused
  }

  private exitSearch(): void {
    if (!this.searchMode) return
    this.searchMode = false
    this.searchInput.focused = false
    this.rebuildFilter(this.filtered[this.selected]?.sessionId)
  }

  private beginRename(sessionId: string): void {
    const result: SessionHubSideRenameStart | undefined = this.host.onRenameStart?.(sessionId)
    if (result === undefined) {
      if (this.host.onRenameStart === undefined) return
      return
    }
    if (result.kind === 'notice') {
      this.localNotice = this.state.errorMessage === undefined ? result.notice : undefined
      this.host.requestRender()
      return
    }
    this.localNotice = undefined
    this.renameMode = true
    this.renameSessionId = result.sessionId
    this.renameInitialTitle = result.initialTitle
    this.renameInput.setValue(result.initialTitle)
    this.renameInput.focused = this._focused
  }

  private commitRename(): void {
    if (!this.renameMode || this.renameSessionId === undefined) return
    const value = (this.renameInput.getValue() ?? '').trim()
    const sessionId = this.renameSessionId
    if (value === '' || value === this.renameInitialTitle.trim()) {
      this.cancelRename()
      return
    }
    this.renameMode = false
    this.renameSessionId = undefined
    this.renameInput.focused = false
    this.host.onRenameCommit?.(sessionId, value)
  }

  private cancelRename(): void {
    if (!this.renameMode) return
    const sessionId = this.renameSessionId
    this.renameMode = false
    this.renameSessionId = undefined
    this.renameInput.focused = false
    if (sessionId !== undefined) this.host.onRenameCancel?.(sessionId)
  }

  private requestArchive(sessionId: string): void {
    if (this.busy() || this.modal()) return
    this.localNotice = undefined
    const host = this.host.onArchive
    if (host === undefined) return
    host(sessionId, (result) => {
      if (this.disposed) return
      if (result === 'confirm') {
        if (!this.state.items.some(row => row.sessionId === sessionId)) return
        this.pendingArchiveSessionId = sessionId
        this.host.requestRender()
      }
    })
  }

  private confirmArchive(): void {
    const sessionId = this.pendingArchiveSessionId
    if (sessionId === undefined) return
    this.pendingArchiveSessionId = undefined
    this.host.onArchiveConfirm?.(sessionId)
  }

  private cancelArchive(): void {
    const sessionId = this.pendingArchiveSessionId
    if (sessionId === undefined) return
    this.pendingArchiveSessionId = undefined
    this.host.onArchiveCancel?.(sessionId)
  }

  private move(delta: number): void {
    if (this.filtered.length === 0) return
    this.selected = Math.max(0, Math.min(this.filtered.length - 1, this.selected + delta))
  }

  private page(direction: -1 | 1): void {
    if (this.filtered.length === 0) return
    const step = Math.max(1, this.lastPainted.length || 1)
    this.selected = Math.max(0, Math.min(this.filtered.length - 1, this.selected + direction * step))
  }

  handleInput(data: string): boolean {
    this.itemPressed = undefined
    if (this.disposed) return false
    if (this.renameMode) {
      if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) {
        this.cancelRename()
        return true
      }
      if (componentKeymap.matches(data, 'tasks.open')) {
        this.commitRename()
        return true
      }
      if (componentKeymap.matches(data, 'tasks.tab.next') || componentKeymap.matches(data, 'tasks.tab.previous')) return true
      this.renameInput.handleInput(data)
      return true
    }
    if (this.pendingArchiveSessionId !== undefined) {
      if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape') || matchesKey(data, 'n') || data === 'N') {
        this.cancelArchive()
        return true
      }
      if (matchesKey(data, 'y') || data === 'Y') {
        this.confirmArchive()
        return true
      }
      return true
    }
    if (this.searchMode) {
      if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) {
        this.exitSearch()
        return true
      }
      if (componentKeymap.matches(data, 'tasks.cursorUp')) { this.move(-1); return true }
      if (componentKeymap.matches(data, 'tasks.cursorDown')) { this.move(1); return true }
      if (componentKeymap.matches(data, 'tasks.pageUp')) { this.page(-1); return true }
      if (componentKeymap.matches(data, 'tasks.pageDown')) { this.page(1); return true }
      if (componentKeymap.matches(data, 'tasks.open')) { this.openSelected(); return true }
      this.searchInput.handleInput(data)
      this.rebuildFilter(this.filtered[this.selected]?.sessionId)
      return true
    }
    if (this.busy()) {
      // Busy locks Tab/wheel; Esc still follows the global close ladder.
      if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) return false
      return true
    }
    if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) return false
    if (componentKeymap.matches(data, 'tasks.search.enter')) { this.enterSearch(); return true }
    if (componentKeymap.matches(data, 'tasks.open.fullscreen')) {
      const row = this.selectedRow()
      if (row !== undefined && this.canSplitSide()) {
        this.host.onOpen?.(row.sessionId, { forceFullscreen: true })
      }
      return true
    }
    if (componentKeymap.matches(data, 'tasks.open')) { this.openSelected(); return true }
    if (componentKeymap.matches(data, 'tasks.cursorUp')) { this.move(-1); return true }
    if (componentKeymap.matches(data, 'tasks.cursorDown')) { this.move(1); return true }
    if (componentKeymap.matches(data, 'tasks.pageUp')) { this.page(-1); return true }
    if (componentKeymap.matches(data, 'tasks.pageDown')) { this.page(1); return true }
    if (matchesKey(data, 'n') || data === 'N') { this.host.onNew?.(); return true }
    if (matchesKey(data, 'r') || data === 'R') {
      const row = this.selectedRow()
      if (row !== undefined && this.state.renameAvailable) this.beginRename(row.sessionId)
      return true
    }
    if (matchesKey(data, 'a') || data === 'A') {
      const row = this.selectedRow()
      if (row !== undefined) this.requestArchive(row.sessionId)
      return true
    }
    if (matchesKey(data, 'u') || data === 'U') {
      if (this.state.lastArchived !== undefined) this.host.onUndo?.()
      return true
    }
    if (matchesKey(data, 'c') || data === 'C') {
      const row = this.selectedRow()
      if (row !== undefined) this.host.onCopy?.(row.sessionId)
      return true
    }
    return true
  }

  handleMouse(event: TuiMouseEvent, lineIndex: number): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    const hit = this.hitMap[lineIndex]
    if (hit === undefined) return undefined
    if (hit.kind === 'search') {
      if (this.renameMode || this.pendingArchiveSessionId !== undefined || this.busy()) return undefined
      if (event.type !== 'press') return event.type === 'click' ? { handled: true } : undefined
      if (!this.searchMode) return undefined
      const dispatch = dispatchMouseEvent(this.searchInput, { ...event, x: event.x + 1, y: 0 })
      return dispatch ? { ...dispatch, focus: true } : undefined
    }
    if (hit.kind !== 'item' || hit.value === undefined) return undefined
    if (this.renameMode || this.pendingArchiveSessionId !== undefined || this.busy()) return undefined
    if (event.type === 'wheel') {
      if (!event.wheelDelta) return undefined
      this.move(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true, render: true }
    }
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    const current = { value: hit.value, row: lineIndex, width: event.width, height: event.height }
    if (event.type === 'press') {
      const index = this.filtered.findIndex(row => row.sessionId === hit.value)
      if (index === -1) return undefined
      this.selected = index
      this.itemPressed = current
      return { handled: true, focus: true }
    }
    const pressed = this.itemPressed
    this.itemPressed = undefined
    if (pressed === undefined) return undefined
    if (pressed.value !== current.value || pressed.row !== current.row
      || pressed.width !== current.width || pressed.height !== current.height) return undefined
    this.host.onOpen?.(pressed.value)
    return { handled: true }
  }

  getViewState(): TaskBrowserViewState {
    return {
      mode: 'full',
      openedFrom: 'command',
      scope: 'all',
      typeFilter: null,
      searchMode: this.searchMode,
      searchQuery: this.searchQuery(),
      selectedId: this.selectedRow()?.sessionId ?? null,
      expandedIds: new Set(),
      collapsedIds: new Set(),
    }
  }

  visibleItems(): readonly TaskPanelItem[] {
    return []
  }

  viewportItems(): readonly TaskPanelItem[] {
    return []
  }

  invalidate(): void {
    this.itemPressed = undefined
    this.hitMap = []
    this.searchInput.invalidate()
    this.renameInput.invalidate()
  }

  setFocused(value: boolean): void {
    this._focused = value
    this.searchInput.focused = value && this.searchMode
    this.renameInput.focused = value && this.renameMode
  }

  dispose(): void {
    this.disposed = true
    this.itemPressed = undefined
    this.pendingArchiveSessionId = undefined
  }
}
