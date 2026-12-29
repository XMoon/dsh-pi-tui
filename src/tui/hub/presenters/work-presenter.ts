/**
 * Work tab presenter for the Session Hub.
 *
 * Owns Work page local presentation state only: search, explicit type filter,
 * tree disclosure, Finished folding, selection/scroll, marquee and the
 * inline Stop confirmation. Rows remain the runtime's stable DSH pre-order;
 * this presenter never re-sorts for runtime activity.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/presenters/work-presenter
 */

import { CURSOR_MARKER, Input, dispatchMouseEvent, matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import { componentKeymap } from '../../keybindings/component-keymap.ts'
import { formatKeyId } from '../../keybindings/hints.ts'
import { color } from '../../theme/runtime.ts'
import { SelectedMarquee } from '../../components/marquee.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { sanitizeDisplayLog } from '../../presentation/terminal-text.ts'
import { formatElapsed } from '../../presentation/format-elapsed.ts'
import { shortSessionId } from '../../../domain/session/browser.ts'
import {
  isTaskItemActive,
  isTaskItemFailure,
  projectTaskItems,
  type TaskPanelItem,
} from '../../../app/surface/task-presentation.ts'
import type { TaskBrowserViewState } from '../../../app/surface/task-runtime.ts'
import type { SessionHubJobPreviewState } from '../../../app/surface/session-hub-presentation-port.ts'
import type {
  HubActionBar,
  HubActionSegment,
  HubActionTarget,
  HubContentHit,
  HubPreview,
  HubPriorityRow,
  HubRenderResult,
  HubTabPresenter,
  HubWorkHost,
} from '../types.ts'
import { renderHubActionBar } from '../action-bar.ts'

export interface WorkPresenterInit {
  readonly items: readonly TaskPanelItem[]
  readonly header?: string
  readonly noMatchText?: string
  readonly enableSearch?: boolean
  readonly maxVisible?: number
  readonly scope?: 'active' | 'all'
  readonly typeFilter?: string | null
  readonly expandedIds?: readonly string[]
  readonly collapsedIds?: readonly string[]
  readonly selectedId?: string
  readonly preferredValue?: string
  readonly loading?: boolean
  readonly refreshError?: string
  readonly groupLabels?: boolean
  readonly onRefresh?: () => void
  readonly onStop?: (value: string) => void
  readonly canSplitRow?: (value: string) => boolean
  readonly onViewportExpose?: (ids: readonly string[]) => void
  readonly interactionCurrent?: () => boolean
  readonly marqueeNow?: () => number
}

const STATUS_MARKER = '‣'
const POINTER = '>'
const MIN_LABEL_BUDGET = 24
const META_STATUS_GAP = '  '

function statusWordOf(status: string): string {
  switch (status) {
    case 'running': return 'Running'
    case 'stopping': return 'Stopping'
    case 'completed': return 'Done'
    case 'failed':
    case 'timed_out':
    case 'lost':
    case 'killed': return 'Failed'
    case 'cancelled':
    case 'canceled': return 'Cancelled'
    case 'inactive': return 'Inactive'
    case 'awaiting answer': return 'Waiting'
    case 'answering': return 'Answering'
    case 'external': return 'External'
    default: return status.charAt(0).toUpperCase() + status.slice(1)
  }
}

function statusColorOf(status: string): (text: string) => string {
  switch (status) {
    case 'running':
    case 'stopping':
    case 'answering':
      return color.primary
    case 'awaiting answer':
      return color.warning
    case 'failed':
    case 'timed_out':
    case 'lost':
    case 'killed':
      return color.error
    case 'completed':
    case 'inactive':
    case 'cancelled':
    case 'canceled':
      return color.textDim
    default:
      return color.textMuted
  }
}

function elapsedText(item: TaskPanelItem, now: number): string {
  if (item.startedAt === undefined) return ''
  const end = item.finishedAt ?? now
  const seconds = Math.max(0, Math.floor((end - item.startedAt) / 1000))
  return formatElapsed(seconds)
}

function elapsedSeconds(item: TaskPanelItem, now: number): number | undefined {
  if (item.startedAt === undefined) return undefined
  const end = item.finishedAt ?? now
  return Math.max(0, Math.floor((end - item.startedAt) / 1000))
}

function stripAgentPrefix(id: string): string {
  return id.startsWith('agent:') ? id.slice('agent:'.length) : id
}

function inlineMetaParts(
  item: TaskPanelItem,
  rawLabel: string,
  statusWord: string,
  now: number,
): { readonly primary: readonly string[]; readonly elapsed: string } {
  const elapsed = elapsedText(item, now)
  if (item.source === 'subagent') {
    const mode = sanitizedPhysicalLine(item.suffix ?? item.mode ?? '')
    const primary = mode !== '' && mode.toLowerCase() !== statusWord.toLowerCase() ? [mode] : []
    return { primary, elapsed }
  }
  if (item.source === 'question') {
    return { primary: ['question'], elapsed }
  }
  const kind = item.type === undefined || item.type === '' ? '' : sanitizedPhysicalLine(item.type)
  const hasKindPrefix = kind !== '' && rawLabel.toLowerCase().startsWith(`${kind.toLowerCase()} · `)
  const primary: string[] = []
  if (kind !== '' && !hasKindPrefix) primary.push(kind)
  if (item.suffix !== undefined && item.suffix !== '') primary.push(sanitizedPhysicalLine(item.suffix))
  return { primary, elapsed }
}

function subagentAuthorityWords(
  item: TaskPanelItem,
  mode: string,
  level: string,
  depth: number,
): readonly string[] {
  if (item.access === undefined || item.access.trim() === '') return []
  const blocked = new Set(
    [mode, level, ...(depth > 1 ? ['nested'] : [])]
      .map(value => value.toLowerCase())
      .filter(value => value !== ''),
  )
  const seen = new Set<string>()
  const words: string[] = []
  for (const raw of sanitizedPhysicalLine(item.access).split(' · ')) {
    const word = raw.trim()
    if (word === '') continue
    const key = word.toLowerCase()
    if (blocked.has(key) || seen.has(key)) continue
    seen.add(key)
    words.push(word)
  }
  return words
}

export function formatPreviewFact(
  key: string,
  value: string,
  width: number,
  valueTone: (text: string) => string = color.text,
): string {
  const safeKey = sanitizedPhysicalLine(key)
  const safeValue = sanitizedPhysicalLine(value)
  const prefix = `${safeKey}: `
  const prefixWidth = visibleWidth(prefix)
  if (prefixWidth >= width) return color.textDim(truncateToWidth(prefix, width, '…'))
  return `${color.textDim(prefix)}${valueTone(truncateToWidth(safeValue, Math.max(1, width - prefixWidth), '…'))}`
}

export function formatStatusSummary(statusBadge: string, extras: readonly string[], width: number): string {
  const safeExtras = extras.filter(extra => extra !== '')
  if (safeExtras.length === 0) return truncateToWidth(statusBadge, width, '…')
  return truncateToWidth(
    `${statusBadge}${color.textMuted(' · ')}${color.textDim(safeExtras.map(sanitizedPhysicalLine).join(' · '))}`,
    width,
    '…',
  )
}

/** Input row rendered as `' ' + stripped Input render`. */
function searchRowText(input: Input, width: number): string {
  const rendered = input.render(Math.max(1, width - 2))[0] ?? ''
  const stripped = rendered.startsWith('> ') ? rendered.slice(2) : rendered
  return stripped
}

/** Resolve the parent id of one row against the raw catalogue (value ids). */
function rawParentId(item: TaskPanelItem): string | undefined {
  const parent = item.parentId
  if (parent === undefined || parent === '') return undefined
  return parent
}

export class WorkPresenter implements HubTabPresenter {
  readonly id = 'work' as const
  private items: TaskPanelItem[] = []
  /** Rows visible for the current state (active + optionally finished). */
  private filtered: TaskPanelItem[] = []
  private activeRows: TaskPanelItem[] = []
  private finishedRows: TaskPanelItem[] = []
  private allProjected: TaskPanelItem[] = []
  private selected = 0
  private scroll = 0
  private activeType: string | null
  private typeOrder: string[] = []
  private readonly scope: 'active' | 'all' = 'all'
  private searchMode = false
  private selectionTouched = false
  private readonly expandedIds: Set<string>
  private readonly collapsedIds: Set<string>
  private readonly configuredMaxVisible: number
  /** Total painted items in the last viewport (ack scope). */
  private lastPaintedItems: TaskPanelItem[] = []
  private lastRenderWidth = 0
  private hitMap: HubContentHit[] = []
  private historyLineIndex: number | undefined
  private searchLineIndex: number | undefined
  private mousePressedValue: string | undefined
  private mousePressedSelectionOnly = false
  private historyPressed: {
    readonly expanded: boolean
    readonly count: number
    readonly row: number
    readonly width: number
    readonly height: number
  } | undefined
  private filterPressed: {
    readonly token: string
    readonly row: number
    readonly width: number
    readonly height: number
  } | undefined
  private readonly searchInput = new Input()
  private readonly searchEnabled: boolean
  private filterOpen = false
  private filterSelected = 0
  private readonly filterLines: Array<{ readonly token: string; readonly y: number }> = []
  private now = Date.now()
  private readonly expandedAttention = new Set<string>()
  private pendingStopValue: string | undefined
  private loading: boolean
  private refreshError: string | undefined
  private preferredValue: string | undefined
  private jobHistoryExpanded = false
  private jobPreview: SessionHubJobPreviewState | undefined
  private disposed = false
  private readonly marquee: SelectedMarquee
  private _focused = false
  private readonly host: HubWorkHost
  private readonly options: WorkPresenterInit

  constructor(host: HubWorkHost, init: WorkPresenterInit, itemList?: readonly TaskPanelItem[]) {
    this.host = host
    this.options = init
    this.items = [...(itemList ?? init.items)]
    this.configuredMaxVisible = Math.max(1, Math.floor(init.maxVisible ?? 10))
    this.searchEnabled = init.enableSearch ?? false
    this.activeType = init.typeFilter ?? null
    this.expandedIds = new Set(init.expandedIds ?? [])
    this.collapsedIds = new Set(init.collapsedIds ?? [])
    this.loading = init.loading ?? false
    this.refreshError = init.refreshError
    this.preferredValue = init.preferredValue ?? init.selectedId
    this.marquee = new SelectedMarquee({
      requestRender: () => this.host.requestRender(),
      ...(init.marqueeNow === undefined ? {} : { now: init.marqueeNow }),
    })
    this.searchInput.onEscape = () => {
      if (this.searchMode) this.exitSearchMode()
      else this.host.requestRender()
    }
    this.searchInput.onSubmit = () => this.openSelected()
    this.rebuildTypeCycle()
    if (this.activeType !== null && !this.typeOrder.includes(this.activeType)) this.activeType = null
    this.reproject(false)
    if (!this.selectionTouched) this.selectPreferred()
  }

  setItems(items: readonly TaskPanelItem[], preferredValue?: string): void {
    this.mousePressedValue = undefined
    this.mousePressedSelectionOnly = false
    this.historyPressed = undefined
    this.filterPressed = undefined
    const previousValue = this.filtered[this.selected]?.value
    const previousIndex = this.selected
    const previousSource = this.filtered[this.selected]?.source
    this.items = [...items]
    this.loading = false
    if (this.expandedAttention.size > 0) {
      const currentAttention = new Set(this.items
        .filter(item => item.attention === true)
        .map(item => item.value))
      for (const id of [...this.expandedAttention]) {
        if (!currentAttention.has(id)) this.expandedAttention.delete(id)
      }
    }
    if (preferredValue !== undefined) this.preferredValue = preferredValue
    this.rebuildTypeCycle()
    if (this.activeType !== null && !this.typeOrder.includes(this.activeType)) this.activeType = null
    this.reproject(false)
    if (!this.hasAnyFinishedCandidates()) this.jobHistoryExpanded = false
    if (this.pendingStopValue !== undefined) {
      const pending = this.items.find(item => item.value === this.pendingStopValue)
      if (!this.canStop(pending)) this.pendingStopValue = undefined
    }
    const keptIndex = previousValue === undefined ? -1 : this.filtered.findIndex(item => item.value === previousValue)
    if (this.selectionTouched && keptIndex !== -1) {
      this.selected = keptIndex
      this.cancelPendingStopIfSelectionMoved()
      return
    }
    if (!this.selectionTouched) {
      this.selectPreferred()
      if (this.preferredValue !== undefined && this.filtered.some(item => item.value === this.preferredValue)) {
        this.cancelPendingStopIfSelectionMoved()
        return
      }
    }
    if (previousSource === 'job') {
      const activeJobIndex = this.filtered.findIndex(item => item.source === 'job' && isTaskItemActive(item))
      this.selected = activeJobIndex !== -1
        ? activeJobIndex
        : Math.max(0, Math.min(previousIndex, this.filtered.length - 1))
      this.cancelPendingStopIfSelectionMoved()
      return
    }
    if (!this.selectionTouched) this.selectPreferred()
    this.cancelPendingStopIfSelectionMoved()
  }

  setRefreshState(state: 'loading' | 'ready' | 'stale', error?: string): void {
    this.mousePressedValue = undefined
    this.historyPressed = undefined
    this.filterPressed = undefined
    this.loading = state === 'loading'
    this.refreshError = state === 'stale' ? error ?? 'Refresh failed' : undefined
    if (state === 'ready') this.loading = false
  }

  setJobPreview(state: SessionHubJobPreviewState | undefined): void {
    this.jobPreview = state
  }

  // ── Projection / Finished folding ────────────────────────────────────────

  private rawChildrenMap(): {
    readonly parentOf: ReadonlyMap<string, string | undefined>
    readonly childrenOf: ReadonlyMap<string, readonly string[]>
    readonly roots: readonly string[]
  } {
    const byId = new Map(this.items.map(item => [item.value, item]))
    const byChildId = new Map<string, string>()
    for (const item of this.items) {
      if (item.source === 'subagent' && item.value.startsWith('agent:')) {
        byChildId.set(item.value.slice('agent:'.length), item.value)
      }
    }
    const parentOf = new Map<string, string | undefined>()
    const childrenOf = new Map<string, string[]>()
    for (const item of this.items) {
      let parent = rawParentId(item)
      if (parent !== undefined && !byId.has(parent)) parent = byChildId.get(parent) ?? parent
      if (parent !== undefined && !byId.has(parent)) parent = undefined
      parentOf.set(item.value, parent)
      if (parent !== undefined) {
        const list = childrenOf.get(parent) ?? []
        list.push(item.value)
        childrenOf.set(parent, list)
      }
    }
    const roots: string[] = []
    for (const item of this.items) {
      if (parentOf.get(item.value) === undefined) roots.push(item.value)
    }
    return { parentOf, childrenOf, roots }
  }

  private isLiveRow(item: TaskPanelItem): boolean {
    return isTaskItemActive(item) || item.source === 'question' || item.status === 'awaiting answer'
  }

  /**
   * Classify projected rows into the active section and the bottom Finished
   * section. A nested tree branch stays whole in the active section whenever
   * any live/pending descendant exists; only fully terminal top-level
   * branches (or independent Jobs) fold into Finished.
   */
  private classifyRows(rows: readonly TaskPanelItem[]): {
    readonly active: TaskPanelItem[]
    readonly finished: TaskPanelItem[]
  } {
    const byId = new Map(this.items.map(item => [item.value, item]))
    const { parentOf, childrenOf } = this.rawChildrenMap()
    const liveCache = new Map<string, boolean>()
    const hasLive = (id: string, seen = new Set<string>()): boolean => {
      const cached = liveCache.get(id)
      if (cached !== undefined) return cached
      if (seen.has(id)) return false
      seen.add(id)
      const item = byId.get(id)
      let live = item !== undefined && this.isLiveRow(item)
      if (!live) {
        for (const child of childrenOf.get(id) ?? []) {
          if (hasLive(child, seen)) { live = true; break }
        }
      }
      liveCache.set(id, live)
      return live
    }
    const rootOf = (id: string): string => {
      let current = id
      const seen = new Set<string>()
      for (;;) {
        if (seen.has(current)) return current
        seen.add(current)
        const parent = parentOf.get(current)
        if (parent === undefined) return current
        current = parent
      }
    }
    const active: TaskPanelItem[] = []
    const finished: TaskPanelItem[] = []
    for (const row of rows) {
      if (row.source === 'question') {
        active.push(row)
        continue
      }
      if (row.source === 'subagent') {
        const root = rootOf(row.value)
        if (hasLive(root)) active.push(row)
        else finished.push(row)
        continue
      }
      if (isTaskItemActive(row)) active.push(row)
      else finished.push(row)
    }
    return { active, finished }
  }

  private hasAnyFinishedCandidates(): boolean {
    const projection = projectTaskItems(this.items, {
      scope: 'all',
      typeFilter: null,
      query: '',
      expandedIds: this.expandedIds,
      collapsedIds: this.collapsedIds,
      autoExpandRunning: true,
      includeAttentionInActive: false,
      hideInactiveJobs: false,
    })
    return this.classifyRows(projection.rows).finished.length > 0
  }

  private finishedCandidates(): TaskPanelItem[] {
    return this.finishedRows
  }

  private historyControlVisible(): boolean {
    return !this.disposed
      && !this.filterOpen
      && this.scope === 'all'
      && !this.searchMode
      && this.pendingStopValue === undefined
      && this.getFilter().trim() === ''
      && this.finishedCandidates().length > 0
  }

  private rebuildTypeCycle(): void {
    const seen: string[] = []
    for (const item of this.items) {
      if (item.type !== undefined && !seen.includes(item.type)) seen.push(item.type)
    }
    this.typeOrder = seen
  }

  private reproject(resetSelection: boolean): void {
    const query = this.getFilter()
    const projection = projectTaskItems(this.items, {
      scope: 'all',
      typeFilter: this.activeType,
      query,
      expandedIds: this.expandedIds,
      collapsedIds: this.collapsedIds,
      autoExpandRunning: true,
      includeAttentionInActive: false,
      hideInactiveJobs: false,
    })
    this.allProjected = [...projection.rows]
    const searching = query.trim() !== ''
    if (searching) {
      this.activeRows = this.allProjected
      this.finishedRows = []
      this.filtered = [...this.allProjected]
    } else {
      const classified = this.classifyRows(this.allProjected)
      this.activeRows = classified.active
      this.finishedRows = classified.finished
      this.filtered = this.jobHistoryExpanded
        ? [...classified.active, ...classified.finished]
        : [...classified.active]
    }
    if (resetSelection) {
      this.selected = 0
      this.scroll = 0
      this.marquee.reset()
    } else {
      this.selected = Math.min(this.selected, Math.max(0, this.filtered.length - 1))
    }
  }

  private selectPreferred(): void {
    const target = this.preferredValue
    if (target === undefined) return
    const index = this.filtered.findIndex(item => item.value === target)
    if (index === -1) return
    this.selected = index
  }

  private selectedItem(): TaskPanelItem | undefined {
    return this.filtered[this.selected]
  }

  private canStop(item: TaskPanelItem | undefined): boolean {
    return item !== undefined && item.canStop === true
  }

  private cancelPendingStopIfSelectionMoved(): void {
    if (this.pendingStopValue === undefined) return
    if (this.filtered[this.selected]?.value === this.pendingStopValue) return
    this.pendingStopValue = undefined
  }

  // ── Geometry / selection ─────────────────────────────────────────────────

  private itemRow(item: TaskPanelItem, selected: boolean, width: number): string {
    const depth = Math.max(1, item.depth ?? 1)
    const indent = item.treePrefix !== undefined && item.treePrefix !== ''
      ? sanitizedPhysicalLine(item.treePrefix)
      : '  '.repeat(depth - 1)
    const indentStyled = indent === '' ? '' : color.textDim(indent)
    const pointerPlain = selected ? `${POINTER} ` : '  '
    const pointerStyled = selected ? `${color.primary(POINTER)} ` : '  '
    const rawLabel = sanitizedPhysicalLine(item.label)
    const statusWord = statusWordOf(item.status)
    const statusPlain = `${STATUS_MARKER} ${sanitizedPhysicalLine(statusWord)}`
    const statusStyled = statusColorOf(item.status)(statusPlain)
    const prefixWidth = visibleWidth(pointerPlain) + visibleWidth(indent)
    const statusWidth = visibleWidth(statusPlain)
    const { primary, elapsed } = inlineMetaParts(item, rawLabel, statusWord, this.now)
    const fullMeta = [...primary, ...(elapsed === '' ? [] : [elapsed])].join(' · ')
    const noElapsedMeta = primary.join(' · ')
    const candidates: string[] = []
    if (fullMeta !== '') candidates.push(fullMeta)
    if (noElapsedMeta !== '' && noElapsedMeta !== fullMeta) candidates.push(noElapsedMeta)
    candidates.push('')
    const minLabelFloor = Math.min(visibleWidth(rawLabel), MIN_LABEL_BUDGET)
    const fits = (candidate: string): boolean => {
      const tail = candidate === ''
        ? statusWidth
        : visibleWidth(candidate) + visibleWidth(META_STATUS_GAP) + statusWidth
      return width - prefixWidth - tail - 1 >= minLabelFloor
    }
    const chosenMeta = candidates.find(fits) ?? ''
    const tailWidth = chosenMeta === ''
      ? statusWidth
      : visibleWidth(chosenMeta) + visibleWidth(META_STATUS_GAP) + statusWidth
    const tailStyled = chosenMeta === ''
      ? statusStyled
      : `${color.textDim(chosenMeta)}${META_STATUS_GAP}${statusStyled}`
    const labelBudget = Math.max(0, width - prefixWidth - tailWidth - 1)
    const label = this.marquee.render({
      key: item.value,
      text: rawLabel,
      maxWidth: labelBudget,
      selected,
    })
    const tone = item.ancestorContext === true && !selected
      ? color.textDim
      : selected ? color.textStrong : color.text
    const leftPlain = pointerPlain + indent + label
    const leftStyled = pointerStyled + indentStyled + tone(label)
    const leftWidth = visibleWidth(leftPlain)
    if (tailWidth + 1 <= width - leftWidth) {
      const pad = width - leftWidth - tailWidth
      return truncateToWidth(`${leftStyled}${' '.repeat(pad)}${tailStyled}`, width, '…')
    }
    if (labelBudget === 0) {
      return truncateToWidth(`${pointerStyled}${indentStyled}${statusStyled}`, width, '…')
    }
    return truncateToWidth(`${leftStyled} ${tailStyled}`, width, '…')
  }

  private historyControl(width: number): { line: string; plain: string } | undefined {
    if (!this.historyControlVisible()) return undefined
    const candidates = this.finishedCandidates()
    const count = candidates.length
    if (count === 0) return undefined
    const unreviewed = candidates.filter(item => item.attention === true).length
    const expanded = this.jobHistoryExpanded
    const glyph = expanded ? '▾' : '▸'
    const key = componentKeymap.keyHint('tasks.jobs.toggleHistory').toLowerCase()
    const label = `Finished (${count})`
    const keyCue = `${key} to ${expanded ? 'hide' : 'show'}`
    const unreviewedText = !expanded && unreviewed > 0 ? `!${unreviewed} unreviewed` : ''
    const fullPlain = `${glyph} ${label} · ${unreviewedText === '' ? '' : `${unreviewedText} · `}${keyCue}`
    const reducedPlain = `${glyph} ${label}${unreviewedText === '' ? '' : ` · ${unreviewedText}`}`
    const styled = (parts: readonly string[]): string => parts.join('')
    const paint = (labelText: string, unreviewedValue: string, cue: string, includeCue: boolean): string => styled([
      color.textMuted(glyph),
      ' ',
      color.text(labelText),
      unreviewedValue === '' ? '' : color.textMuted(' · '),
      unreviewedValue === '' ? '' : color.error(unreviewedValue),
      includeCue ? color.textMuted(' · ') : '',
      includeCue ? color.textMuted(cue) : '',
    ])
    if (visibleWidth(fullPlain) <= width) {
      return {
        line: paint(label, unreviewedText, keyCue, true),
        plain: fullPlain,
      }
    }
    if (visibleWidth(reducedPlain) <= width) {
      return {
        line: color.textMuted(glyph) + ' ' + color.text(truncateToWidth(`${label}${unreviewedText === '' ? '' : ` · `}`, width, '…')) + (unreviewedText === '' ? '' : color.error(unreviewedText)),
        plain: reducedPlain,
      }
    }
    const minimal = `${glyph} ${label}${unreviewedText === '' ? '' : ` · ${unreviewedText}`}`
    return {
      line: color.textMuted(glyph) + ' ' + color.text(truncateToWidth(minimal.slice(2), width - 2, '…')),
      plain: minimal,
    }
  }

  private renderSearchRow(width: number): { line: string; text: string } {
    const value = this.searchInput.getValue() ?? ''
    if (value === '') {
      const placeholder = ' / search…'
      return {
        line: this.searchInput.focused
          ? `${color.textDim(' ')}${CURSOR_MARKER}${color.textDim('/ search…')}`
          : color.textDim(placeholder),
        text: placeholder,
      }
    }
    const stripped = searchRowText(this.searchInput, width)
    return { line: ` ${stripped}`, text: ` ${stripped}` }
  }

  private filterCandidates(): Array<string | null> {
    return [null, ...this.typeOrder]
  }

  private decodeFilterToken(token: string): string | null {
    return token === 'filter:__ALL__' ? null : token.slice('filter:type:'.length)
  }

  private encodeFilterToken(chosen: string | null): string {
    return chosen === null ? 'filter:__ALL__' : `filter:type:${chosen}`
  }

  private openFilterList(): void {
    const candidates = this.filterCandidates()
    if (candidates.length === 0) return
    const current = this.activeType
    const index = candidates.findIndex(candidate => candidate === current)
    this.filterSelected = index < 0 ? 0 : index
    this.filterOpen = true
    this.marquee.reset()
  }

  private applyFilter(chosen: string | null): void {
    this.activeType = chosen
    this.filterOpen = false
    this.selectionTouched = true
    this.filterPressed = undefined
    this.marquee.reset()
    this.reproject(true)
  }

  private renderFilter(width: number, maxRows: number): HubRenderResult {
    const candidates = this.filterCandidates()
    this.filterSelected = Math.max(0, Math.min(candidates.length - 1, this.filterSelected))
    const lines: string[] = []
    const hits: HubContentHit[] = []
    this.filterLines.length = 0
    const title = color.textStrong(truncateToWidth('Type filter', width, '…'))
    const candidatesWindow = (budget: number): { lines: string[]; hits: HubContentHit[] } => {
      const out: string[] = []
      const outHits: HubContentHit[] = []
      if (budget <= 0) return { lines: out, hits: outHits }
      const hasIndicator = candidates.length > budget
      const listBudget = Math.max(1, budget - (hasIndicator ? 1 : 0))
      let start = 0
      if (candidates.length > listBudget) {
        start = Math.max(0, Math.min(this.filterSelected, candidates.length - listBudget))
      }
      const end = Math.min(candidates.length, start + listBudget)
      for (let index = start; index < end; index += 1) {
        const chosen = candidates[index]
        const label = chosen === null ? 'All' : sanitizedPhysicalLine(chosen)
        const safeLabel = truncateToWidth(label, Math.max(1, width - 2), '…')
        const selected = index === this.filterSelected
        const line = selected
          ? color.primary(`${POINTER} `) + color.textStrong(safeLabel)
          : `  ${color.text(safeLabel)}`
        out.push(line)
        outHits.push({ kind: 'item', value: this.encodeFilterToken(chosen) })
      }
      if (hasIndicator) {
        out.push(color.textMuted(`  ${this.filterSelected + 1}/${candidates.length}`))
        outHits.push({ kind: 'inert' })
      }
      return { lines: out, hits: outHits }
    }
    if (maxRows <= 1) {
      const chosen = candidates[this.filterSelected]
      const label = chosen === null ? 'All' : sanitizedPhysicalLine(chosen)
      const safeLabel = truncateToWidth(label, Math.max(1, width - 2), '…')
      const line = color.primary(`${POINTER} `) + color.textStrong(safeLabel)
      this.hitMap = [{ kind: 'item', value: this.encodeFilterToken(chosen) }]
      this.lastPaintedItems = []
      return { lines: [line], hits: this.hitMap }
    }
    const bodyBudget = Math.max(1, maxRows - 1)
    const body = maxRows >= 4 ? candidatesWindow(bodyBudget - 1) : candidatesWindow(bodyBudget)
    lines.push(title)
    hits.push({ kind: 'inert' })
    if (maxRows >= 4) {
      lines.push('')
      hits.push({ kind: 'inert' })
    }
    lines.push(...body.lines.slice(0, Math.max(0, maxRows - lines.length)))
    hits.push(...body.hits.slice(0, Math.max(0, maxRows - hits.length)))
    this.hitMap = hits
    this.filterLines.length = 0
    for (let index = 1; index < hits.length; index += 1) {
      const hit = hits[index]
      if (hit?.kind === 'item' && hit.value !== undefined) this.filterLines.push({ token: hit.value, y: index })
    }
    this.lastPaintedItems = []
    return { lines, hits }
  }

  private noticeLines(width: number): Array<{ line: string; hit: HubContentHit; priority: number }> {
    const out: Array<{ line: string; hit: HubContentHit; priority: number }> = []
    if (this.refreshError === undefined) return out
    const text = sanitizedPhysicalLine(this.refreshError)
    out.push({
      line: color.error(truncateToWidth(text, width, '…')),
      hit: { kind: 'inert' },
      priority: 3,
    })
    return out
  }

  private promptLine(width: number): { line: string; hit: HubContentHit } | undefined {
    if (this.pendingStopValue === undefined) return undefined
    const item = this.items.find(candidate => candidate.value === this.pendingStopValue)
    if (item === undefined) return undefined
    const label = sanitizedPhysicalLine(item.label)
    return {
      line: color.warning(truncateToWidth(`Stop ${label}?`, width, '…')),
      hit: { kind: 'inert' },
    }
  }

  private emptyMessage(width: number): { line: string; hit: HubContentHit } {
    const hasHistory = this.finishedRows.length > 0
    const text = this.refreshError === undefined
      ? (this.options.noMatchText ?? (hasHistory ? 'No active tasks in this view' : 'No matching tasks'))
      : 'Could not load tasks'
    return {
      line: color.textDim(truncateToWidth(sanitizedPhysicalLine(text), width, '…')),
      hit: { kind: 'inert' },
    }
  }

  private filterStateLine(width: number): { line: string; hit: HubContentHit; priority: number } | undefined {
    const query = this.getFilter().trim()
    const parts: string[] = []
    if (query !== '') parts.push(`[search: ${sanitizedPhysicalLine(query)}]`)
    if (this.activeType !== null) parts.push(`[${sanitizedPhysicalLine(this.activeType)}]`)
    if (parts.length === 0) return undefined
    return {
      line: color.textMuted(truncateToWidth(parts.join(' '), width, '…')),
      hit: { kind: 'inert' },
      priority: 4,
    }
  }

  private renderBody(width: number, maxRows: number): HubRenderResult {
    if (this.filterOpen) return this.renderFilter(width, maxRows)
    this.historyLineIndex = undefined
    this.searchLineIndex = undefined
    const lines: string[] = []
    const hits: HubContentHit[] = []
    const searchRow = this.searchMode ? this.renderSearchRow(width) : undefined
    const prompt = this.promptLine(width)
    const notices = this.noticeLines(width)
    const history = this.historyControl(width)
    const filterChrome = this.filterStateLine(width)
    const push = (line: string, hit: HubContentHit): void => {
      lines.push(line)
      hits.push(hit)
    }
    const chromeCount = (searchRow === undefined ? 0 : 1)
      + (prompt === undefined ? 0 : 1)
      + notices.length
      + (history === undefined ? 0 : 1)
      + (filterChrome === undefined ? 0 : 1)
    if (this.loading && this.items.length === 0) {
      if (searchRow !== undefined) { push(searchRow.line, { kind: 'search' }); this.searchLineIndex = lines.length - 1 }
      if (filterChrome !== undefined) push(filterChrome.line, filterChrome.hit)
      push(color.textDim('Loading tasks…'), { kind: 'inert' })
      for (const notice of notices) push(notice.line, notice.hit)
      if (history !== undefined) { push(history.line, { kind: 'history', value: 'finished' }); this.historyLineIndex = lines.length - 1 }
      if (prompt !== undefined) push(prompt.line, prompt.hit)
      this.lastPaintedItems = []
      const keep = Math.max(1, maxRows)
      const keptLines = lines.slice(0, keep)
      const keptHits = hits.slice(0, keep)
      this.hitMap = keptHits
      return { lines: keptLines, hits: keptHits }
    }
    if (this.filtered.length === 0) {
      const message = this.emptyMessage(width)
      const rows: Array<{ line: string; hit: HubContentHit; priority: number }> = [
        ...(searchRow === undefined ? [] : [{ line: searchRow.line, hit: { kind: 'search' as const }, priority: 1 }]),
        ...(filterChrome === undefined ? [] : [{ line: filterChrome.line, hit: filterChrome.hit, priority: filterChrome.priority }]),
        { line: message.line, hit: message.hit, priority: 2 },
        ...notices.map(notice => ({ line: notice.line, hit: notice.hit, priority: notice.priority })),
        ...(history === undefined ? [] : [{ line: history.line, hit: { kind: 'history' as const, value: 'finished' }, priority: 4 }]),
        ...(prompt === undefined ? [] : [{ line: prompt.line, hit: prompt.hit, priority: 1.5 }]),
      ]
      const kept = rows.length <= maxRows ? rows : selectPrioritized(rows, maxRows)
      for (const row of kept) {
        push(row.line, row.hit)
        if (searchRow !== undefined && row.line === searchRow.line) this.searchLineIndex = lines.length - 1
        if (history !== undefined && row.line === history.line) this.historyLineIndex = lines.length - 1
      }
      this.lastPaintedItems = []
      this.hitMap = hits
      return { lines, hits }
    }
    const available = maxRows - chromeCount
    if (available < 1) {
      const minimal = this.minimalRows(width, maxRows)
      const paintedValues = new Set<string>()
      for (const row of minimal) {
        push(row.line, row.hit ?? { kind: 'inert' })
        if (row.hit?.kind === 'item' && row.hit.value !== undefined) paintedValues.add(row.hit.value)
        if (row.hit?.kind === 'search') this.searchLineIndex = lines.length - 1
        if (row.hit?.kind === 'history') this.historyLineIndex = lines.length - 1
      }
      this.hitMap = hits
      this.commitPainted(this.filtered.filter(item => paintedValues.has(item.value)))
      return { lines, hits }
    }
    const itemCount = Math.min(this.filtered.length, this.configuredMaxVisible, available)
    if (this.selected < this.scroll) this.scroll = this.selected
    else if (this.selected >= this.scroll + itemCount) this.scroll = this.selected - itemCount + 1
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.filtered.length - itemCount)))
    const start = this.scroll
    const end = Math.min(this.filtered.length, start + itemCount)
    const activeCount = this.activeRows.length
    let historyPushed = false
    const pushHistory = (): void => {
      if (history === undefined || historyPushed) return
      push(history.line, { kind: 'history', value: 'finished' })
      this.historyLineIndex = lines.length - 1
      historyPushed = true
    }
    if (searchRow !== undefined) {
      push(searchRow.line, { kind: 'search' })
      this.searchLineIndex = lines.length - 1
    }
    if (filterChrome !== undefined) push(filterChrome.line, filterChrome.hit)
    if (this.jobHistoryExpanded && start >= activeCount) pushHistory()
    const paintedItems: TaskPanelItem[] = []
    for (let index = start; index < end; index += 1) {
      if (this.jobHistoryExpanded && index === activeCount) pushHistory()
      const item = this.filtered[index]!
      paintedItems.push(item)
      push(this.itemRow(item, index === this.selected, width), { kind: 'item', value: item.value })
    }
    if (prompt !== undefined) push(prompt.line, prompt.hit)
    pushHistory()
    for (const notice of notices) push(notice.line, notice.hit)
    // Trim to the actual grant (defensive; normally exact).
    while (lines.length > maxRows) { lines.pop(); hits.pop() }
    this.hitMap = hits
    this.commitPainted(paintedItems)
    return { lines, hits }
  }

  render(width: number, maxRows: number): HubRenderResult {
    const safeWidth = Math.max(1, Math.floor(width))
    this.now = Date.now()
    this.lastRenderWidth = safeWidth
    const result = this.renderBody(safeWidth, Math.max(1, Math.floor(maxRows)))
    // Remap indices for the exception cases that push a trimmed array.
    return result
  }

  minimalRows(width: number, maxRows?: number): readonly HubPriorityRow[] {
    const safeWidth = Math.max(1, Math.floor(width))
    this.now = Date.now()
    if (this.filterOpen) {
      const candidates = this.filterCandidates()
      const chosen = candidates[this.filterSelected]
      const label = chosen === null ? 'All' : sanitizedPhysicalLine(chosen)
      const safeLabel = truncateToWidth(label, Math.max(1, safeWidth - 2), '…')
      return [{
        line: color.primary(`${POINTER} `) + color.textStrong(safeLabel),
        priority: 2,
        hit: { kind: 'item', value: this.encodeFilterToken(chosen) },
      }]
    }
    const rows: HubPriorityRow[] = []
    if (this.searchMode) {
      const searchRow = this.renderSearchRow(safeWidth)
      rows.push({ line: searchRow.line, priority: 1, hit: { kind: 'search' } })
    }
    const filterChrome = this.filterStateLine(safeWidth)
    if (filterChrome !== undefined) rows.push({ line: filterChrome.line, priority: filterChrome.priority, hit: filterChrome.hit })
    const prompt = this.promptLine(safeWidth)
    if (prompt !== undefined) rows.push({ line: prompt.line, priority: 1.5, hit: prompt.hit })
    const selected = this.selectedItem()
    const history = this.historyControl(safeWidth)
    const historyAboveSelected = history !== undefined
      && this.jobHistoryExpanded
      && selected !== undefined
      && this.selected >= this.activeRows.length
    if (historyAboveSelected) {
      rows.push({ line: history.line, priority: 4, hit: { kind: 'history', value: 'finished' } })
    }
    if (selected !== undefined) {
      rows.push({ line: this.itemRow(selected, true, safeWidth), priority: 1, hit: { kind: 'item', value: selected.value } })
    } else if (this.filtered.length === 0) {
      const message = this.emptyMessage(safeWidth)
      rows.push({ line: message.line, priority: 2, hit: message.hit })
    }
    if (history !== undefined && !historyAboveSelected) {
      rows.push({ line: history.line, priority: 4, hit: { kind: 'history', value: 'finished' } })
    }
    for (const notice of this.noticeLines(safeWidth)) {
      rows.push({ line: notice.line, priority: notice.priority, hit: notice.hit })
    }
    if (maxRows !== undefined) return selectPrioritized(rows, maxRows)
    return rows
  }

  private exposePainted(paintedItems: readonly TaskPanelItem[]): void {
    const callback = this.options.onViewportExpose
    if (callback === undefined) return
    const fresh: string[] = []
    for (const item of paintedItems) {
      if (item.attention !== true || this.expandedAttention.has(item.value)) continue
      this.expandedAttention.add(item.value)
      fresh.push(item.value)
    }
    if (fresh.length > 0) callback(fresh)
  }

  private commitPainted(paintedItems: readonly TaskPanelItem[]): void {
    this.lastPaintedItems = [...paintedItems]
    this.exposePainted(paintedItems)
  }

  noteMinimalPainted(hits: readonly HubContentHit[]): void {
    this.mousePressedValue = undefined
    this.mousePressedSelectionOnly = false
    this.historyPressed = undefined
    this.filterPressed = undefined
    this.hitMap = []
    this.lastRenderWidth = 0
    const values = new Set(hits.filter(hit => hit.kind === 'item' && hit.value !== undefined).map(hit => hit.value!))
    const painted = this.filtered.filter(item => values.has(item.value))
    this.commitPainted(painted)
  }

  preview(width: number, maxRows: number): HubPreview | undefined {
    const item = this.selectedItem()
    if (item === undefined) return undefined
    const previewState = this.jobPreview
    const safeWidth = Math.max(1, Math.floor(width))
    const label = sanitizedPhysicalLine(item.label)
    const lines: string[] = [
      `${color.textDim('Preview · ')}${color.textStrong(truncateToWidth(label, Math.max(1, safeWidth - 10), '…'))}`,
    ]
    const pushFact = (key: string, value: string, valueTone: (v: string) => string = color.text): void => {
      lines.push(formatPreviewFact(key, value, safeWidth, valueTone))
    }
    const pushStatusSummary = (rawStatus: string, extras: readonly string[]): void => {
      const statusBadge = statusColorOf(rawStatus)(
        `${STATUS_MARKER} ${sanitizedPhysicalLine(statusWordOf(rawStatus))}`,
      )
      lines.push(formatStatusSummary(statusBadge, extras, safeWidth))
    }
    if (item.source === 'job' && item.value.startsWith('job:')) {
      const jobId = item.value.slice('job:'.length)
      const current = previewState !== undefined && previewState.jobId === jobId ? previewState : undefined
      const rawStatus = current?.status ?? item.status
      const elapsed = elapsedSeconds(item, this.now)
      pushStatusSummary(rawStatus, elapsed === undefined ? [] : [formatElapsed(elapsed)])
      const kindBase = current?.kind ?? item.type ?? 'job'
      const kindText = item.suffix !== undefined && item.suffix !== '' ? `${kindBase} · ${item.suffix}` : kindBase
      pushFact('Kind', kindText)
      const detail = current?.detail ?? item.detail
      if (detail !== undefined && detail !== '') pushFact('Detail', detail)
      if (current?.observationError !== undefined) {
        pushFact('Observation error', current.observationError, color.error)
      } else if (current?.observed !== undefined) {
        const sanitized = sanitizeDisplayLog(current.observed.text)
        const tail = sanitized.split('\n')
        if (maxRows - lines.length >= 2 && tail.length > 0) {
          lines.push(color.textDim('Latest'))
          const take = Math.min(8, Math.max(0, maxRows - lines.length), tail.length)
          for (const line of tail.slice(tail.length - take)) {
            lines.push(truncateToWidth(line, safeWidth, '…'))
          }
        }
      }
      return { lines: lines.slice(0, Math.max(1, maxRows)) }
    }
    if (item.source === 'subagent') {
      const depth = item.depth ?? 1
      const level = depth > 1 ? `nested (depth ${depth})` : 'direct child'
      const mode = sanitizedPhysicalLine(item.suffix ?? item.mode ?? '')
      const statusWord = statusWordOf(item.status)
      const isExternal = item.mode === 'external'
        || item.suffix === 'external'
        || item.type === 'external'
        || item.status.toLowerCase() === 'external'
      pushStatusSummary(item.status, [
        ...(mode !== '' && mode.toLowerCase() !== statusWord.toLowerCase() ? [mode] : []),
        level,
      ])
      if (isExternal) {
        pushFact('Access', 'no local session')
      } else {
        const authority = subagentAuthorityWords(item, mode, level, depth)
        if (authority.length > 0) pushFact('Access', authority.join(' · '))
      }
      if (item.parentLabel !== undefined && item.parentLabel.trim() !== '') {
        pushFact('Parent', item.parentLabel)
      } else if (depth > 1 && item.parentId !== undefined && item.parentId.trim() !== '') {
        pushFact('Parent', shortSessionId(stripAgentPrefix(item.parentId)))
      }
      if (!isExternal && item.value.startsWith('agent:')) {
        pushFact('Session', shortSessionId(stripAgentPrefix(item.value)))
      }
      if (isExternal && item.value.startsWith('agent:')) {
        pushFact('ID', shortSessionId(stripAgentPrefix(item.value)))
      }
      const elapsed = elapsedSeconds(item, this.now)
      if (elapsed !== undefined) pushFact('Elapsed', formatElapsed(elapsed))
      if (item.detail !== undefined && item.detail !== '') pushFact('Detail', item.detail)
      return { lines: lines.slice(0, Math.max(1, maxRows)) }
    }
    if (item.source === 'question') {
      pushStatusSummary(item.status, item.status === 'awaiting answer' ? ['needs answer'] : [])
      if (item.detail !== undefined && item.detail !== '') pushFact('Detail', item.detail)
      return { lines: lines.slice(0, Math.max(1, maxRows)) }
    }
    pushStatusSummary(item.status, [])
    if (item.detail !== undefined && item.detail !== '') pushFact('Detail', item.detail)
    return { lines: lines.slice(0, Math.max(1, maxRows)) }
  }

  // ── Action bar ───────────────────────────────────────────────────────────

  private openHint(action: 'tasks.open' | 'tasks.open.fullscreen'): string {
    return componentKeymap.keyHint(action)
  }

  private stopHint(): string {
    const key = componentKeymap.keysFor('tasks.stop')[0]
    if (key === undefined) return 's'
    const label = formatKeyId(key)
    return label.length === 1 ? label.toLowerCase() : label
  }

  actionBar(width: number, clickable: boolean): HubActionBar {
    const segments: HubActionSegment[] = []
    const add = (segment: HubActionSegment): void => { segments.push(segment) }
    if (this.filterOpen) {
      add({ text: '↑↓ select', priority: 80 })
      add({
        text: `${this.openHint('tasks.open')} apply`,
        priority: 90,
        target: { id: 'filter-apply', role: 'primary' },
      })
      add({ text: 'Esc cancel', priority: 1000, target: { id: 'filter-cancel', role: 'secondary' } })
      return renderHubActionBar(segments, width, clickable)
    }
    const selected = this.selectedItem()
    if (this.pendingStopValue !== undefined) {
      const value = this.pendingStopValue
      add({ text: 'y confirm stop', priority: 90, target: { id: 'confirm-stop', value, role: 'primary' } })
      add({ text: 'Esc cancel', priority: 1000, target: { id: 'cancel-stop', value, role: 'secondary' } })
      return renderHubActionBar(segments, width, clickable)
    }
    if (this.searchMode) {
      add({ text: `${this.openHint('tasks.open')} open`, priority: 90 })
      add({ text: '↑↓ select', priority: 80 })
      add({ text: 'left/right edit', priority: 70 })
      add({ text: 'type to filter', priority: 10 })
      add({ text: 'Esc back', priority: 1000, target: { id: 'search-back', role: 'secondary' } })
      return renderHubActionBar(segments, width, clickable)
    }
    const canSplit = selected !== undefined && this.options.canSplitRow?.(selected.value) === true
    if (canSplit) {
      add({
        text: `${this.openHint('tasks.open')} open right`,
        priority: 90,
        target: { id: 'open', value: selected.value, role: 'primary' },
      })
      add({
        text: `${this.openHint('tasks.open.fullscreen')} fullscreen`,
        priority: 65,
        target: { id: 'open-fullscreen', value: selected.value, role: 'secondary' },
      })
    } else {
      add({
        text: `${this.openHint('tasks.open')} open`,
        priority: 90,
        target: selected === undefined ? undefined : { id: 'open', value: selected.value, role: 'primary' },
      })
    }
    if (this.canStop(selected)) {
      add({
        text: `${this.stopHint()} stop`,
        priority: 95,
        target: { id: 'stop', value: selected!.value, role: 'secondary' },
      })
    }
    if (this.searchEnabled) {
      add({ text: `${componentKeymap.keyHint('tasks.search.enter')} search`, priority: 30, target: { id: 'search', role: 'secondary' } })
    }
    add({ text: `${componentKeymap.keyHint('tasks.type.filter').toLowerCase()} type`, priority: 10, target: { id: 'type-filter', role: 'secondary' } })
    if (this.finishedRows.length > 0 && this.historyControlVisible()) {
      const key = componentKeymap.keyHint('tasks.jobs.toggleHistory').toLowerCase()
      add({ text: `${key} finished`, priority: 20, target: { id: 'toggle-history', role: 'secondary' } })
    }
    if (this.host.tabSwitchAvailable?.() !== false) add({ text: 'Tab switch', priority: 15 })
    add({ text: 'Esc close', priority: 1000, target: { id: 'close', role: 'secondary' } })
    return renderHubActionBar(segments, width, clickable)
  }

  isActionCurrent(target: HubActionTarget): boolean {
    const selected = this.selectedItem()
    switch (target.id) {
      case 'open':
        return !this.filterOpen && !this.searchMode && this.pendingStopValue === undefined
          && selected !== undefined && selected.value === target.value
      case 'open-fullscreen':
        return !this.filterOpen && !this.searchMode && this.pendingStopValue === undefined
          && selected !== undefined && selected.value === target.value
          && this.options.canSplitRow?.(selected.value) === true
      case 'stop':
        return target.value !== undefined && this.pendingStopValue === undefined
          && selected?.value === target.value && this.canStop(selected)
      case 'confirm-stop':
        return target.value !== undefined && this.pendingStopValue === target.value
          && selected?.value === target.value && this.canStop(selected)
          && this.options.interactionCurrent?.() !== false
      case 'cancel-stop':
        return target.value !== undefined && this.pendingStopValue === target.value
          && this.options.interactionCurrent?.() !== false
      case 'search':
        return this.searchEnabled && !this.searchMode && !this.filterOpen && this.pendingStopValue === undefined
      case 'search-back':
        return this.searchMode && this.pendingStopValue === undefined
      case 'type-filter':
        return !this.filterOpen && !this.searchMode && this.pendingStopValue === undefined
      case 'filter-apply':
        return this.filterOpen && this.filterCandidates().length > 0
      case 'filter-cancel':
        return this.filterOpen
      case 'toggle-history':
        return this.historyControlVisible()
      case 'close':
        return !this.filterOpen && !this.searchMode && this.pendingStopValue === undefined
          && this.options.interactionCurrent?.() !== false
      default:
        return false
    }
  }

  activateAction(target: HubActionTarget): void {
    if (!this.isActionCurrent(target)) return
    switch (target.id) {
      case 'open':
        this.openSelected()
        break
      case 'open-fullscreen':
        this.openSelected({ forceFullscreen: true })
        break
      case 'stop':
        this.requestStop()
        break
      case 'confirm-stop':
        this.confirmStop()
        break
      case 'cancel-stop':
        this.clearPendingStop()
        break
      case 'search':
        this.enterSearchMode()
        break
      case 'search-back':
        this.exitSearchMode()
        break
      case 'type-filter':
        this.openFilterList()
        break
      case 'filter-apply': {
        const chosen = this.filterCandidates()[this.filterSelected]
        if (chosen !== undefined) this.applyFilter(chosen)
        break
      }
      case 'filter-cancel':
        this.filterOpen = false
        this.filterPressed = undefined
        break
      case 'toggle-history':
        this.toggleJobHistory()
        break
      case 'close':
        this.host.onCancel()
        break
      default:
        break
    }
  }

  // ── State transitions ───────────────────────────────────────────────────

  private enterSearchMode(): void {
    if (!this.searchEnabled || this.searchMode) return
    this.searchMode = true
    this.searchInput.focused = this._focused
    this.selectionTouched = true
    this.marquee.reset()
  }

  private exitSearchMode(): void {
    if (!this.searchMode) return
    this.searchMode = false
    this.searchInput.focused = false
    this.marquee.reset()
  }

  private openSelected(options?: { readonly forceFullscreen?: boolean }): void {
    const item = this.selectedItem()
    if (item === undefined) return
    this.host.onSelect(item.value, options)
  }

  private requestStop(): void {
    const item = this.selectedItem()
    if (!this.canStop(item)) return
    this.pendingStopValue = item!.value
  }

  private clearPendingStop(): void {
    if (this.pendingStopValue === undefined) return
    this.pendingStopValue = undefined
  }

  private confirmStop(): void {
    const value = this.pendingStopValue
    if (value === undefined) return
    const item = this.filtered.find(candidate => candidate.value === value)
    if (!this.canStop(item) || this.selectedItem()?.value !== value) return
    this.pendingStopValue = undefined
    this.options.onStop?.(value)
  }

  private treeExpand(): void {
    const item = this.selectedItem()
    if (item === undefined || !item.hasChildren) return
    if (!item.expanded) {
      this.collapsedIds.delete(item.value)
      this.expandedIds.add(item.value)
      this.reproject(false)
      this.marquee.reset()
      return
    }
    const child = this.filtered.find(candidate => candidate.parentId === item.value)
    if (child !== undefined) {
      this.selectionTouched = true
      this.selected = this.filtered.indexOf(child)
    }
  }

  private treeCollapse(): void {
    const item = this.selectedItem()
    if (item === undefined) return
    if (item.expanded) {
      this.expandedIds.delete(item.value)
      this.collapsedIds.add(item.value)
      this.reproject(false)
      this.marquee.reset()
      return
    }
    const parentId = item.parentId
    if (parentId === undefined) return
    const parentIndex = this.filtered.findIndex(candidate => candidate.value === parentId)
    if (parentIndex !== -1) {
      this.pendingStopValue = undefined
      this.selectionTouched = true
      this.selected = parentIndex
    }
  }

  private toggleJobHistory(): void {
    if (!this.historyControlVisible()) return
    const candidates = this.finishedCandidates()
    if (candidates.length === 0) return
    const previousValue = this.filtered[this.selected]?.value
    const previousIndex = this.selected
    this.jobHistoryExpanded = !this.jobHistoryExpanded
    this.selectionTouched = true
    this.reproject(false)
    if (this.jobHistoryExpanded) {
      const keptIndex = previousValue === undefined
        ? -1
        : this.filtered.findIndex(item => item.value === previousValue)
      this.selected = keptIndex !== -1
        ? keptIndex
        : Math.max(0, Math.min(this.selected, Math.max(0, this.filtered.length - 1)))
    } else {
      const keptIndex = previousValue === undefined ? -1 : this.filtered.findIndex(item => item.value === previousValue)
      if (keptIndex !== -1) this.selected = keptIndex
      else {
        const activeJobIndex = this.filtered.findIndex(item => item.source === 'job' && isTaskItemActive(item))
        this.selected = activeJobIndex !== -1
          ? activeJobIndex
          : Math.max(0, Math.min(previousIndex, this.filtered.length - 1))
      }
    }
    this.cancelPendingStopIfSelectionMoved()
    this.marquee.reset()
  }

  private move(delta: number): void {
    if (this.filtered.length === 0) return
    this.pendingStopValue = undefined
    this.selectionTouched = true
    this.selected = Math.max(0, Math.min(this.filtered.length - 1, this.selected + delta))
  }

  private page(direction: -1 | 1): void {
    if (this.filtered.length === 0) return
    this.pendingStopValue = undefined
    this.selectionTouched = true
    const step = Math.max(1, Math.floor(this.lastPaintedItems.length || 1))
    this.selected = Math.max(0, Math.min(this.filtered.length - 1, this.selected + direction * step))
  }

  private handleFilterInput(data: string): void {
    if (componentKeymap.matches(data, 'tasks.search.exit')) {
      this.filterOpen = false
      this.filterPressed = undefined
      return
    }
    if (componentKeymap.matches(data, 'tasks.tab.next') || componentKeymap.matches(data, 'tasks.tab.previous')) return
    const candidates = this.filterCandidates()
    if (componentKeymap.matches(data, 'tasks.cursorUp')) {
      this.filterSelected = Math.max(0, this.filterSelected - 1)
      return
    }
    if (componentKeymap.matches(data, 'tasks.cursorDown')) {
      this.filterSelected = Math.min(candidates.length - 1, this.filterSelected + 1)
      return
    }
    if (componentKeymap.matches(data, 'tasks.open')) {
      const chosen = candidates[this.filterSelected]
      if (chosen === undefined) {
        this.filterOpen = false
        return
      }
      this.applyFilter(chosen)
    }
  }

  handleInput(data: string): boolean {
    this.mousePressedValue = undefined
    this.mousePressedSelectionOnly = false
    this.historyPressed = undefined
    this.filterPressed = undefined
    if (this.disposed) return false
    if (this.filterOpen) {
      this.handleFilterInput(data)
      return true
    }
    if (this.pendingStopValue !== undefined) {
      if (componentKeymap.matches(data, 'tasks.search.exit')) {
        this.clearPendingStop()
        return true
      }
      if (matchesKey(data, 'y') || data === 'Y') {
        this.confirmStop()
        return true
      }
      if (componentKeymap.matches(data, 'tasks.tab.next') || componentKeymap.matches(data, 'tasks.tab.previous')) return true
      if (componentKeymap.matches(data, 'tasks.cursorUp')) this.move(-1)
      else if (componentKeymap.matches(data, 'tasks.cursorDown')) this.move(1)
      else if (componentKeymap.matches(data, 'tasks.pageUp')) this.page(-1)
      else if (componentKeymap.matches(data, 'tasks.pageDown')) this.page(1)
      return true
    }
    if (this.searchMode) {
      if (componentKeymap.matches(data, 'tasks.search.exit')) {
        this.exitSearchMode()
        return true
      }
      if (componentKeymap.matches(data, 'tasks.cursorUp')) { this.move(-1); return true }
      if (componentKeymap.matches(data, 'tasks.cursorDown')) { this.move(1); return true }
      if (componentKeymap.matches(data, 'tasks.pageUp')) { this.page(-1); return true }
      if (componentKeymap.matches(data, 'tasks.pageDown')) { this.page(1); return true }
      if (componentKeymap.matches(data, 'tasks.open')) { this.openSelected(); return true }
      this.selectionTouched = true
      this.searchInput.handleInput(data)
      this.marquee.reset()
      this.reproject(true)
      return true
    }
    if (componentKeymap.matches(data, 'tasks.search.exit')) return false
    if (componentKeymap.matches(data, 'tasks.search.enter')) {
      if (this.searchEnabled) this.enterSearchMode()
      return true
    }
    if (componentKeymap.matches(data, 'tasks.open.fullscreen')) {
      const selected = this.selectedItem()
      if (selected !== undefined && this.options.canSplitRow?.(selected.value) === true) {
        this.openSelected({ forceFullscreen: true })
      }
      return true
    }
    if (componentKeymap.matches(data, 'tasks.jobs.toggleHistory')) {
      this.toggleJobHistory()
      return true
    }
    if (componentKeymap.matches(data, 'tasks.tab.next') || componentKeymap.matches(data, 'tasks.tab.previous')) {
      return true
    }
    if (componentKeymap.matches(data, 'tasks.type.filter')) {
      this.openFilterList()
      return true
    }
    if (componentKeymap.matches(data, 'tasks.tree.expand')) { this.treeExpand(); return true }
    if (componentKeymap.matches(data, 'tasks.tree.collapse')) { this.treeCollapse(); return true }
    if (componentKeymap.matches(data, 'tasks.stop')) { this.requestStop(); return true }
    if (componentKeymap.matches(data, 'tasks.refresh')) { this.options.onRefresh?.(); return true }
    if (componentKeymap.matches(data, 'tasks.cursorUp')) { this.move(-1); return true }
    if (componentKeymap.matches(data, 'tasks.cursorDown')) { this.move(1); return true }
    if (componentKeymap.matches(data, 'tasks.pageUp')) { this.page(-1); return true }
    if (componentKeymap.matches(data, 'tasks.pageDown')) { this.page(1); return true }
    if (componentKeymap.matches(data, 'tasks.open')) { this.openSelected(); return true }
    return false
  }

  // ── Mouse ────────────────────────────────────────────────────────────────

  handleMouse(event: TuiMouseEvent, lineIndex: number): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (this.options.interactionCurrent?.() === false) return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    const hit = this.hitMap[lineIndex]
    if (hit === undefined) return undefined
    if (this.filterOpen) {
      if (hit.kind !== 'item') return undefined
      return this.handleFilterMouse(event, hit)
    }
    if (this.pendingStopValue !== undefined) {
      if (hit.kind !== 'item') return undefined
      return this.handleItemMouse(event, hit)
    }
    if (hit.kind === 'search') {
      if (event.type !== 'press') {
        if (event.type === 'click') return { handled: true }
        return undefined
      }
      // Search input begins 1 cell inside the row (mapping matches old TaskBrowserPanel).
      const dispatch = dispatchMouseEvent(this.searchInput, { ...event, x: event.x + 1, y: 0 })
      return dispatch ? { ...dispatch, focus: true } : undefined
    }
    if (hit.kind === 'history') return this.handleHistoryMouse(event, lineIndex)
    if (hit.kind === 'item') {
      return this.handleItemMouse(event, hit)
    }
    return undefined
  }

  private handleFilterMouse(event: TuiMouseEvent, hit: HubContentHit): TuiMouseEventResult | undefined {
    if (hit.value === undefined) return undefined
    if (event.type === 'wheel') {
      if (!event.wheelDelta) return undefined
      if (this.options.interactionCurrent?.() === false) return undefined
      const candidates = this.filterCandidates()
      const delta = event.wheelDelta < 0 ? -1 : 1
      this.filterSelected = Math.max(0, Math.min(candidates.length - 1, this.filterSelected + delta))
      return { handled: true, render: true }
    }
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    const current = { token: hit.value, row: event.y, width: event.width, height: event.height }
    if (event.type === 'press') {
      if (this.options.interactionCurrent?.() === false) return undefined
      this.filterPressed = current
      return { handled: true, focus: true }
    }
    const pressed = this.filterPressed
    if (pressed === undefined) return undefined
    if (pressed.token !== current.token || pressed.row !== current.row
      || pressed.width !== current.width || pressed.height !== current.height) return undefined
    if (this.options.interactionCurrent?.() === false) return undefined
    const chosen = this.decodeFilterToken(pressed.token)
    const candidates = this.filterCandidates()
    if (chosen !== null && !candidates.includes(chosen)) {
      this.filterOpen = false
      this.filterPressed = undefined
      return { handled: true }
    }
    this.filterSelected = chosen === null ? 0 : candidates.indexOf(chosen)
    this.applyFilter(chosen)
    return { handled: true }
  }

  private handleHistoryMouse(event: TuiMouseEvent, lineIndex: number): TuiMouseEventResult | undefined {
    if (event.type === 'wheel') {
      if (!event.wheelDelta) return undefined
      if (this.options.interactionCurrent?.() === false) return undefined
      this.wheelList(event.wheelDelta)
      return { handled: true, render: true }
    }
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    if (this.options.interactionCurrent?.() === false) return undefined
    const current = {
      expanded: this.jobHistoryExpanded,
      count: this.finishedCandidates().length,
      row: lineIndex,
      width: event.width,
      height: event.height,
    }
    if (event.type === 'press') {
      if (!this.historyControlVisible()) return undefined
      this.historyPressed = current
      return { handled: true, focus: true }
    }
    const pressed = this.historyPressed
    if (pressed === undefined) return undefined
    if (pressed.expanded !== current.expanded || pressed.count !== current.count
      || pressed.row !== current.row || pressed.width !== current.width || pressed.height !== current.height) {
      return undefined
    }
    this.toggleJobHistory()
    return { handled: true }
  }

  private wheelList(wheelDelta: number): void {
    if (this.filtered.length === 0) return
    const delta = wheelDelta < 0 ? -1 : 1
    this.pendingStopValue = undefined
    this.selectionTouched = true
    this.selected = Math.max(0, Math.min(this.filtered.length - 1, this.selected + delta))
  }

  private handleItemMouse(event: TuiMouseEvent, hit: HubContentHit): TuiMouseEventResult | undefined {
    if (hit.value === undefined) return undefined
    if (event.type === 'wheel') {
      if (!event.wheelDelta) return undefined
      if (this.pendingStopValue !== undefined || this.options.interactionCurrent?.() === false) return undefined
      this.wheelList(event.wheelDelta)
      return { handled: true, render: true }
    }
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    if (event.type === 'press') {
      const currentIndex = this.filtered.findIndex(candidate => candidate.value === hit.value)
      if (currentIndex === -1) return undefined
      const pendingAtPress = this.pendingStopValue
      this.mousePressedSelectionOnly = pendingAtPress !== undefined
      this.mousePressedValue = pendingAtPress === undefined ? hit.value : undefined
      if (this.selected !== currentIndex) {
        this.pendingStopValue = undefined
        this.selected = currentIndex
        this.selectionTouched = true
      }
      return { handled: true, focus: true }
    }
    const pressedValue = this.mousePressedValue
    const selectionOnly = this.mousePressedSelectionOnly
    this.mousePressedValue = undefined
    this.mousePressedSelectionOnly = false
    if (selectionOnly) return { handled: true }
    if (pressedValue !== hit.value) return undefined
    if (this.pendingStopValue !== undefined) return { handled: true }
    const item = this.filtered.find(candidate => candidate.value === hit.value)
    if (item !== undefined) this.host.onSelect(item.value)
    return { handled: true }
  }

  // ── Contract helpers ────────────────────────────────────────────────────

  getFilter(): string {
    return this.searchInput.getValue() ?? ''
  }

  getViewState(): TaskBrowserViewState {
    return {
      mode: 'full',
      openedFrom: 'command',
      scope: this.scope,
      typeFilter: this.activeType,
      searchMode: this.searchMode,
      searchQuery: this.getFilter(),
      selectedId: this.filtered[this.selected]?.value ?? null,
      expandedIds: new Set(this.expandedIds),
      collapsedIds: new Set(this.collapsedIds),
    }
  }

  visibleItems(): readonly TaskPanelItem[] {
    return this.filtered
  }

  viewportItems(): readonly TaskPanelItem[] {
    return this.lastPaintedItems
  }

  /** Tab badge count: active Work plus pending human-attention rows. */
  tabCount(): number {
    return this.items.filter(item => isTaskItemActive(item) || item.source === 'question').length
  }

  summaryCounts(): { readonly running: number; readonly waiting: number } {
    let running = 0
    let waiting = 0
    for (const item of this.items) {
      if (item.source === 'question' || item.status === 'awaiting answer') waiting += 1
      else if (isTaskItemActive(item)) running += 1
    }
    return { running, waiting }
  }

  hasLiveTick(): boolean {
    return this.items.some(item => isTaskItemActive(item) && item.startedAt !== undefined)
  }

  locksTab(): boolean {
    return this.searchMode || this.filterOpen || this.pendingStopValue !== undefined
  }

  blocksOutsideInput(): boolean {
    return this.pendingStopValue !== undefined || this.options.interactionCurrent?.() === false
  }

  invalidate(): void {
    this.mousePressedValue = undefined
    this.mousePressedSelectionOnly = false
    this.historyPressed = undefined
    this.filterPressed = undefined
    this.hitMap = []
    this.filterLines.length = 0
    this.searchInput.invalidate()
  }

  setFocused(value: boolean): void {
    this._focused = value
    this.searchInput.focused = value && this.searchMode
  }

  dispose(): void {
    this.disposed = true
    this.mousePressedValue = undefined
    this.mousePressedSelectionOnly = false
    this.historyPressed = undefined
    this.filterPressed = undefined
    this.marquee.dispose()
  }
}

/** Select the highest-priority rows while preserving the original visual order. */
export function selectPrioritized<T extends { readonly priority: number }>(rows: readonly T[], limit: number): T[] {
  if (limit <= 0) return []
  if (rows.length <= limit) return [...rows]
  const indexed = rows.map((row, index) => ({ row, index }))
  indexed.sort((left, right) => left.row.priority - right.row.priority || left.index - right.index)
  const kept = new Set(indexed.slice(0, limit).map(entry => entry.index))
  return rows.filter((_, index) => kept.has(index))
}
