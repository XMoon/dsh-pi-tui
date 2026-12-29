/**
 * Read-only Team board presenter for the Session Hub.
 *
 * Owns only per-tab presentation state: selection, search, scroll and the
 * single expanded task disclosure on narrow/single-column layouts. All board
 * facts stay the runtime-provided read-only DTO; no write route exists here.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/presenters/team-presenter
 */

import { CURSOR_MARKER, Input, dispatchMouseEvent, matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import { componentKeymap } from '../../keybindings/component-keymap.ts'
import { color } from '../../theme/runtime.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { shortSessionId } from '../../../domain/session/browser.ts'
import type {
  TeamBrowserPresentation,
  TeamMemberPresentation,
} from '../../../app/surface/task-presentation-port.ts'
import type { TaskPanelItem } from '../../../app/surface/task-presentation.ts'
import type { TaskBrowserViewState } from '../../../app/surface/task-runtime.ts'
import type { TeamBoardTask } from '../../../runtime/team-board-read-port.ts'
import type {
  HubActionBar,
  HubActionSegment,
  HubActionTarget,
  HubContentHit,
  HubPreview,
  HubPriorityRow,
  HubRenderResult,
  HubTabPresenter,
  HubTeamHost,
} from '../types.ts'
import { renderHubActionBar } from '../action-bar.ts'
import { formatPreviewFact, formatStatusSummary, selectPrioritized } from './work-presenter.ts'

const POINTER = '>'
const STATUS_MARKER = '‣'
const MIN_LABEL_BUDGET = 24
const META_STATUS_GAP = '  '

type TeamViewRow =
  | { readonly kind: 'member'; readonly value: string; readonly member: TeamMemberPresentation }
  | { readonly kind: 'task'; readonly value: string; readonly task: TeamBoardTask }

function memberActivityWord(activity: TeamMemberPresentation['activity']): string {
  switch (activity) {
    case 'running': return 'Running'
    case 'inactive': return 'Inactive'
    case 'idle': return 'Idle'
    case 'unknown': return 'Unknown'
  }
}

function memberActivityColor(activity: TeamMemberPresentation['activity']): (text: string) => string {
  switch (activity) {
    case 'running': return color.primary
    case 'inactive':
    case 'idle': return color.textDim
    case 'unknown': return color.textMuted
  }
}

function taskStatusWord(task: TeamBoardTask): string {
  if (task.status === 'completed') return 'Completed'
  if (task.status === 'in_progress') return 'In Progress'
  return task.ready ? 'Ready' : 'Blocked'
}

function taskStatusColor(task: TeamBoardTask): (text: string) => string {
  if (task.status === 'completed') return color.textDim
  if (task.status === 'in_progress') return color.primary
  return task.ready ? color.success : color.warning
}

export class TeamPresenter implements HubTabPresenter {
  readonly id = 'team' as const
  private team: TeamBrowserPresentation | undefined
  private selectedValue: string | undefined
  private scroll = 0
  private searchMode = false
  private readonly searchInput = new Input()
  private expandedTaskId: string | undefined
  private previewVisible = false
  private lastRenderWidth = 0
  private hitMap: HubContentHit[] = []
  private pressed:
    | { readonly value: string; readonly row: number; readonly width: number; readonly height: number }
    | undefined
  private disposed = false
  private _focused = false
  private readonly host: HubTeamHost
  private readonly interactionCurrent: (() => boolean) | undefined

  constructor(
    host: HubTeamHost,
    team?: TeamBrowserPresentation,
    options?: { readonly interactionCurrent?: () => boolean },
  ) {
    this.host = host
    this.team = team
    this.interactionCurrent = options?.interactionCurrent
    this.searchInput.onEscape = () => {
      if (this.searchMode) this.exitSearch()
      else this.host.onCancel()
    }
    this.searchInput.onSubmit = () => this.toggleSelected()
    if (team !== undefined) this.selectedValue = this.viewRows()[0]?.value
  }

  setTeamPage(value: TeamBrowserPresentation | undefined): void {
    this.pressed = undefined
    this.team = value
    if (value === undefined) {
      this.selectedValue = undefined
      this.scroll = 0
      this.expandedTaskId = undefined
      this.searchMode = false
      this.searchInput.focused = false
      return
    }
    if (this.expandedTaskId !== undefined) {
      const snapshot = value.snapshot
      const exists = snapshot.kind === 'ready' && snapshot.tasks.some(task => task.id === this.expandedTaskId)
      if (!exists) this.expandedTaskId = undefined
    }
    const values = this.viewRows().map(row => row.value)
    if (this.selectedValue === undefined || !values.includes(this.selectedValue)) {
      this.selectedValue = values[0]
    }
  }

  setPreviewVisible(visible: boolean): void {
    this.previewVisible = visible
  }

  private query(): string {
    return (this.searchInput.getValue() ?? '').trim().toLowerCase()
  }

  private viewRows(): TeamViewRow[] {
    const team = this.team
    if (team === undefined) return []
    const query = this.query()
    const rows: TeamViewRow[] = []
    for (const member of team.members) {
      if (query !== '' && !`${member.name} ${member.id} ${member.kind}`.toLowerCase().includes(query)) continue
      rows.push({ kind: 'member', value: member.value, member })
    }
    const snapshot = team.snapshot
    if (snapshot.kind === 'ready') {
      for (const task of snapshot.tasks) {
        const haystack = `${task.subject} ${task.description} ${task.ownerName ?? ''} ${task.ownerId ?? ''} ${task.id}`.toLowerCase()
        if (query !== '' && !haystack.includes(query)) continue
        rows.push({ kind: 'task', value: `task:${task.id}`, task })
      }
    }
    return rows
  }

  private errorLine(): string | undefined {
    const team = this.team
    if (team === undefined) return undefined
    const snapshot = team.snapshot
    if (snapshot.kind === 'stale') return `stale: ${snapshot.reason}`
    if (snapshot.kind === 'unavailable') return `unavailable: ${snapshot.reason}`
    if (snapshot.failure !== undefined) return `warning: ${snapshot.failure}`
    if (!snapshot.enabled) return 'Team is Off · Enable it from /model'
    return undefined
  }

  private emptyText(): string {
    const snapshot = this.team?.snapshot
    if (snapshot?.kind === 'ready') return 'No shared tasks'
    return 'Team board unavailable'
  }

  private inlineTaskDetail(task: TeamBoardTask): string[] {
    const lines: string[] = []
    if (task.description !== '') lines.push(`desc: ${task.description}`)
    if (task.blockedBy.length > 0) lines.push(`blocked by: ${task.blockedBy.join(', ')}`)
    if (task.writeScopes.length > 0) lines.push(`scopes: ${task.writeScopes.join(', ')}`)
    for (const warning of task.writeScopeWarnings) lines.push(`warning: ${warning}`)
    if (lines.length === 0) lines.push('no extra details')
    return lines.map(sanitizedPhysicalLine)
  }

  private rowLine(row: TeamViewRow, selected: boolean, width: number): string {
    const pointerStyled = selected ? `${color.primary(POINTER)} ` : '  '
    if (row.kind === 'member') {
      const indent = '  '.repeat(Math.max(0, row.member.depth))
      const rawName = sanitizedPhysicalLine(row.member.name)
      const statusPlain = `${STATUS_MARKER} ${memberActivityWord(row.member.activity)}`
      const statusStyled = memberActivityColor(row.member.activity)(statusPlain)
      const tailWidth = visibleWidth(statusPlain)
      const tone = selected ? color.textStrong : row.member.activity === 'running' ? color.text : color.textDim
      const rawLabelWidth = visibleWidth(indent) + visibleWidth(rawName)
      if (tailWidth + 1 <= width - 2 - rawLabelWidth) {
        const pad = ' '.repeat(Math.max(0, width - 2 - rawLabelWidth - tailWidth))
        return truncateToWidth(`${pointerStyled}${indent}${tone(rawName)}${pad}${statusStyled}`, width, '…')
      }
      const labelBudget = Math.max(0, width - 2 - visibleWidth(indent) - tailWidth - 1)
      if (labelBudget === 0) return truncateToWidth(`${pointerStyled}${indent}${statusStyled}`, width, '…')
      const label = truncateToWidth(rawName, labelBudget, '…')
      const labelWidth = visibleWidth(indent) + visibleWidth(label)
      const pad = ' '.repeat(Math.max(1, width - 2 - labelWidth - tailWidth))
      return truncateToWidth(`${pointerStyled}${indent}${tone(label)}${pad}${statusStyled}`, width, '…')
    }
    const task = row.task
    const rawLabel = sanitizedPhysicalLine(task.subject)
    const statusPlain = `${STATUS_MARKER} ${taskStatusWord(task)}`
    const statusStyled = taskStatusColor(task)(statusPlain)
    const owner = task.ownerName ?? task.ownerId
    const tiers: string[] = []
    if (owner !== undefined && owner !== '') {
      tiers.push(`${color.textDim(sanitizedPhysicalLine(owner))}${META_STATUS_GAP}${statusStyled}`)
    }
    tiers.push(statusStyled)
    const minLabelFloor = Math.min(visibleWidth(rawLabel), MIN_LABEL_BUDGET)
    const tail = tiers.find(candidate => width - 2 - visibleWidth(candidate) - 1 >= minLabelFloor)
      ?? statusStyled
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
    const value = this.searchInput.getValue() ?? ''
    if (value === '') {
      return this.searchInput.focused
        ? `${color.textDim(' ')}${CURSOR_MARKER}${color.textDim('/ search…')}`
        : color.textDim(' / search…')
    }
    const rendered = this.searchInput.render(Math.max(1, width - 2))[0] ?? ''
    const stripped = rendered.startsWith('> ') ? rendered.slice(2) : rendered
    return ` ${stripped}`
  }

  private renderBody(width: number, maxRows: number): HubRenderResult {
    this.hitMap = []
    const lines: string[] = []
    const hits: HubContentHit[] = []
    const team = this.team
    if (team === undefined) {
      lines.push(color.textDim(truncateToWidth('Team board unavailable', width, '…')))
      hits.push({ kind: 'inert' })
      this.hitMap = hits
      return { lines, hits }
    }
    const rows = this.viewRows()
    if (this.selectedValue === undefined || !rows.some(row => row.value === this.selectedValue)) {
      this.selectedValue = rows[0]?.value
    }
    const selectedIndex = rows.findIndex(row => row.value === this.selectedValue)
    const searchRow = this.searchMode ? this.renderSearchRow(width) : undefined
    const error = this.errorLine()
    const errorLine = error === undefined ? undefined : color.warning(truncateToWidth(sanitizedPhysicalLine(error), width, '…'))
    const push = (line: string, hit: HubContentHit): void => {
      lines.push(line)
      hits.push(hit)
    }
    const chrome = (searchRow === undefined ? 0 : 1) + (errorLine === undefined ? 0 : 1)
    const available = maxRows - chrome
    if (available < 1) {
      const kept = this.minimalRows(width, maxRows)
      for (const row of kept) {
        lines.push(row.line)
        hits.push(row.hit ?? { kind: 'inert' })
      }
      this.hitMap = hits
      return { lines, hits }
    }
    const inlineDetail = !this.previewVisible && selectedIndex !== -1
      ? (() => {
          const row = rows[selectedIndex]!
          return row.kind === 'task' && this.expandedTaskId === row.task.id
            ? this.inlineTaskDetail(row.task).map(detail => color.textDim(truncateToWidth(`    ${detail}`, width, '…')))
            : []
        })()
      : []
    const itemCount = Math.max(1, Math.min(rows.length, available))
    const windowStart = (count: number): number => {
      if (selectedIndex < 0) return 0
      const desired = Math.max(0, selectedIndex - Math.floor(count / 2))
      return Math.min(desired, Math.max(0, rows.length - count))
    }
    const build = (count: number): { lines: string[]; hits: HubContentHit[] } => {
      const out: string[] = []
      const outHits: HubContentHit[] = []
      if (searchRow !== undefined) {
        out.push(searchRow)
        outHits.push({ kind: 'search' })
      }
      if (errorLine !== undefined) {
        out.push(errorLine)
        outHits.push({ kind: 'inert' })
      }
      const start = windowStart(count)
      const end = Math.min(rows.length, start + count)
      let lastKind: TeamViewRow['kind'] | undefined
      for (let index = start; index < end; index += 1) {
        const row = rows[index]!
        if (row.kind !== lastKind) {
          out.push(color.textMuted(row.kind === 'member' ? 'Members' : 'Shared Tasks'))
          outHits.push({ kind: 'inert' })
          lastKind = row.kind
        }
        const selected = index === selectedIndex
        out.push(this.rowLine(row, selected, width))
        outHits.push({ kind: 'item', value: row.value })
        if (selected && inlineDetail.length > 0) {
          for (const detail of inlineDetail) {
            out.push(detail)
            outHits.push({ kind: 'inert' })
          }
        }
      }
      if (rows.length === 0) {
        out.push(color.textDim(truncateToWidth(this.emptyText(), width, '…')))
        outHits.push({ kind: 'inert' })
      } else if (this.team?.snapshot.kind === 'ready' && this.team.snapshot.enabled
        && this.team.snapshot.tasks.length === 0 && this.query() === '') {
        out.push(color.textMuted('Shared Tasks'))
        outHits.push({ kind: 'inert' })
        out.push(color.textDim(truncateToWidth('No shared tasks', width, '…')))
        outHits.push({ kind: 'inert' })
      }
      this.scroll = start
      return { lines: out, hits: outHits }
    }
    let count = itemCount
    let candidate = build(count)
    while (candidate.lines.length > maxRows && count > 1) {
      count -= 1
      candidate = build(count)
    }
    if (candidate.lines.length > maxRows) {
      const kept = this.minimalRows(width, maxRows)
      for (const row of kept) {
        lines.push(row.line)
        hits.push(row.hit ?? { kind: 'inert' })
      }
      this.hitMap = hits
      return { lines, hits }
    }
    lines.push(...candidate.lines)
    hits.push(...candidate.hits)
    this.hitMap = hits
    return { lines, hits }
  }

  render(width: number, maxRows: number): HubRenderResult {
    const safeWidth = Math.max(1, Math.floor(width))
    this.lastRenderWidth = safeWidth
    const result = this.renderBody(safeWidth, Math.max(1, Math.floor(maxRows)))
    return result
  }

  minimalRows(width: number, maxRows?: number): readonly HubPriorityRow[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rows: HubPriorityRow[] = []
    if (this.searchMode) rows.push({ line: this.renderSearchRow(safeWidth), priority: 1, hit: { kind: 'search' } })
    const error = this.errorLine()
    if (error !== undefined) {
      rows.push({
        line: color.warning(truncateToWidth(sanitizedPhysicalLine(error), safeWidth, '…')),
        priority: 2.5,
        hit: { kind: 'inert' },
      })
    }
    const teamRows = this.viewRows()
    const selected = teamRows.find(row => row.value === this.selectedValue)
    if (selected !== undefined) {
      rows.push({
        line: this.rowLine(selected, true, safeWidth),
        priority: 1,
        hit: { kind: 'item', value: selected.value },
      })
    } else {
      rows.push({ line: color.textDim(truncateToWidth(this.emptyText(), safeWidth, '…')), priority: 2 })
    }
    return maxRows === undefined ? rows : selectPrioritized(rows, maxRows)
  }

  preview(width: number, maxRows: number): HubPreview | undefined {
    const selected = this.viewRows().find(row => row.value === this.selectedValue)
    if (selected === undefined) return undefined
    const safeWidth = Math.max(1, Math.floor(width))
    const lines: string[] = [
      `${color.textDim('Preview · ')}${color.textStrong(truncateToWidth(sanitizedPhysicalLine(selected.kind === 'member' ? selected.member.name : selected.task.subject), Math.max(1, safeWidth - 10), '…'))}`,
    ]
    if (selected.kind === 'member') {
      const member = selected.member
      const badge = memberActivityColor(member.activity)(`${STATUS_MARKER} ${memberActivityWord(member.activity)}`)
      const extras = [member.kind, ...(member.depth > 0 ? [`depth ${member.depth}`] : [])]
      lines.push(formatStatusSummary(badge, extras, safeWidth))
      lines.push(formatPreviewFact('Session', shortSessionId(member.id), safeWidth))
    } else {
      const task = selected.task
      const badge = taskStatusColor(task)(`${STATUS_MARKER} ${taskStatusWord(task)}`)
      lines.push(formatStatusSummary(badge, [task.ownerName ?? task.ownerId ?? 'unowned'], safeWidth))
      if (task.blockedBy.length > 0) {
        lines.push(formatPreviewFact('Blocked by', task.blockedBy.join(', '), safeWidth))
      }
      if (task.writeScopes.length > 0) {
        lines.push(formatPreviewFact('Scopes', task.writeScopes.join(', '), safeWidth))
      }
      for (const warning of task.writeScopeWarnings) {
        lines.push(formatPreviewFact('Warning', warning, safeWidth, color.warning))
      }
      if (task.description !== '') {
        lines.push(formatPreviewFact('Description', task.description, safeWidth))
      }
    }
    return { lines: lines.slice(0, Math.max(1, maxRows)) }
  }

  noteMinimalPainted(_hits: readonly HubContentHit[]): void {
    this.pressed = undefined
    this.hitMap = []
    this.lastRenderWidth = 0
  }

  actionBar(width: number, clickable: boolean): HubActionBar {
    if (this.searchMode) {
      return renderHubActionBar([
        { text: '↑↓ select', priority: 80 },
        { text: 'type to filter', priority: 10 },
        { text: 'Esc back', priority: 1000, target: { id: 'search-back', role: 'secondary' } },
      ], width, clickable)
    }
    const segments: HubActionSegment[] = [{ text: '↑↓ select', priority: 80 }]
    if (!this.previewVisible) segments.push({ text: 'Enter details', priority: 90 })
    if (this.host.tabSwitchAvailable?.() !== false) segments.push({ text: 'Tab switch', priority: 15 })
    segments.push({ text: 'Esc close', priority: 1000, target: { id: 'close', role: 'secondary' } })
    return renderHubActionBar(segments, width, clickable)
  }

  isActionCurrent(target: HubActionTarget): boolean {
    if (this.interactionCurrent?.() === false) return false
    if (target.id === 'close') return !this.searchMode && !this.disposed
    if (target.id === 'search-back') return this.searchMode
    return false
  }

  activateAction(target: HubActionTarget): void {
    if (!this.isActionCurrent(target)) return
    if (target.id === 'close') this.host.onCancel()
    else if (target.id === 'search-back') this.exitSearch()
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
    const values = this.viewRows().map(row => row.value)
    if (this.selectedValue === undefined || !values.includes(this.selectedValue)) this.selectedValue = values[0]
  }

  private toggleSelected(): void {
    if (this.previewVisible) return
    const row = this.viewRows().find(candidate => candidate.value === this.selectedValue)
    if (row === undefined || row.kind !== 'task') return
    this.expandedTaskId = this.expandedTaskId === row.task.id ? undefined : row.task.id
  }

  private move(delta: number): void {
    const values = this.viewRows().map(row => row.value)
    if (values.length === 0) return
    const index = this.selectedValue === undefined ? -1 : values.indexOf(this.selectedValue)
    const next = index < 0 ? 0 : Math.max(0, Math.min(values.length - 1, index + delta))
    this.selectedValue = values[next]
  }

  private page(direction: -1 | 1): void {
    const values = this.viewRows().map(row => row.value)
    if (values.length === 0) return
    const index = this.selectedValue === undefined ? -1 : values.indexOf(this.selectedValue)
    const step = Math.max(1, Math.floor(visibleItemsInViewport(this.hitMap)))
    const next = index < 0 ? 0 : Math.max(0, Math.min(values.length - 1, index + direction * step))
    this.selectedValue = values[next]
  }

  handleInput(data: string): boolean {
    this.pressed = undefined
    if (this.disposed) return false
    if (this.searchMode) {
      if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) {
        this.exitSearch()
        return true
      }
      if (componentKeymap.matches(data, 'tasks.tab.next') || componentKeymap.matches(data, 'tasks.tab.previous')) return true
      if (componentKeymap.matches(data, 'tasks.cursorUp')) { this.move(-1); return true }
      if (componentKeymap.matches(data, 'tasks.cursorDown')) { this.move(1); return true }
      if (componentKeymap.matches(data, 'tasks.pageUp')) { this.page(-1); return true }
      if (componentKeymap.matches(data, 'tasks.pageDown')) { this.page(1); return true }
      if (componentKeymap.matches(data, 'tasks.open')) { this.toggleSelected(); return true }
      this.searchInput.handleInput(data)
      return true
    }
    if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) return false
    if (componentKeymap.matches(data, 'tasks.search.enter')) { this.enterSearch(); return true }
    if (componentKeymap.matches(data, 'tasks.cursorUp')) { this.move(-1); return true }
    if (componentKeymap.matches(data, 'tasks.cursorDown')) { this.move(1); return true }
    if (componentKeymap.matches(data, 'tasks.pageUp')) { this.page(-1); return true }
    if (componentKeymap.matches(data, 'tasks.pageDown')) { this.page(1); return true }
    if (componentKeymap.matches(data, 'tasks.open')) { this.toggleSelected(); return true }
    return true
  }

  handleMouse(event: TuiMouseEvent, lineIndex: number): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (this.interactionCurrent?.() === false) return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    const hit = this.hitMap[lineIndex]
    if (hit === undefined) return undefined
    if (hit.kind === 'search') {
      if (!this.searchMode) return undefined
      if (event.type !== 'press') return event.type === 'click' ? { handled: true } : undefined
      const dispatch = dispatchMouseEvent(this.searchInput, { ...event, x: event.x + 1, y: 0 })
      return dispatch ? { ...dispatch, focus: true } : undefined
    }
    if (hit.kind !== 'item' || hit.value === undefined) return undefined
    if (this.interactionCurrent?.() === false) return undefined
    if (event.type === 'wheel') {
      if (!event.wheelDelta) return undefined
      this.move(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true, render: true }
    }
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    const current = { value: hit.value, row: lineIndex, width: event.width, height: event.height }
    if (event.type === 'press') {
      if (!this.viewRows().some(row => row.value === hit.value)) return undefined
      this.selectedValue = hit.value
      this.pressed = current
      return { handled: true, focus: true }
    }
    const pressed = this.pressed
    this.pressed = undefined
    if (pressed === undefined || pressed.value !== current.value || pressed.row !== current.row
      || pressed.width !== current.width || pressed.height !== current.height) return undefined
    this.selectedValue = pressed.value
    const row = this.viewRows().find(candidate => candidate.value === pressed.value)
    if (row?.kind === 'task') this.toggleSelected()
    return { handled: true }
  }

  getViewState(): TaskBrowserViewState {
    return {
      mode: 'full',
      openedFrom: 'command',
      scope: 'all',
      typeFilter: null,
      searchMode: this.searchMode,
      searchQuery: this.searchInput.getValue() ?? '',
      selectedId: this.selectedValue ?? null,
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

  locksTab(): boolean {
    return this.searchMode
  }

  blocksOutsideInput(): boolean {
    return this.interactionCurrent?.() === false
  }

  invalidate(): void {
    this.pressed = undefined
    this.hitMap = []
    this.searchInput.invalidate()
  }

  setFocused(value: boolean): void {
    this._focused = value
    this.searchInput.focused = value && this.searchMode
  }

  dispose(): void {
    this.disposed = true
    this.pressed = undefined
  }
}

function visibleItemsInViewport(hitMap: readonly HubContentHit[]): number {
  let count = 0
  let previous: string | undefined
  for (const hit of hitMap) {
    if (hit.kind !== 'item' || hit.value === undefined) continue
    if (hit.value !== previous) {
      count += 1
      previous = hit.value
    }
  }
  return count
}
