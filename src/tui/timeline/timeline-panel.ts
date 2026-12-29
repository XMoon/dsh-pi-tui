/**
 * The managed PiTUI Timeline overlay: Tasks, Reports and a conditional
 * read-only Todo snapshot. The controller owns Host reads/writes; this panel
 * owns presentation, deterministic keyboard routing, AltScreen mouse hit maps
 * and ephemeral selection/scroll/annotation-draft state.
 * @module @xmoon76/dsh-pi-tui/tui/timeline/timeline-panel
 */

import { Input, matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { Component, Focusable, TUI, TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import type { TimelineController, TimelineOverlayState } from '../../app/timeline/controller.ts'
import type {
  TimelineAnnotationTargetView,
  TimelineAnnotationView,
  TimelinePriority,
  TimelineReportView,
  TimelineStatus,
  TimelineTaskView,
  TimelineTreeView,
} from '../../domain/timeline/types.ts'
import { peekTimelineHeadless } from '../../runtime/timeline/loader.ts'
import { layoutActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'
import { formatTimelineProgress, formatTimelineWeight, renderSegmentedProgressBar } from './format.ts'

/** Overlay geometry: 80% width clamped to 72–120, height ≤ 38 or rows-2. */
export interface TimelineOverlayGeometry {
  readonly width: number
  readonly maxHeight: number
  readonly key: string
}

export function timelineOverlayGeometry(columns: number, rows: number): TimelineOverlayGeometry {
  const safeColumns = Math.max(1, Math.floor(columns))
  const safeRows = Math.max(1, Math.floor(rows))
  const width = safeColumns < 80
    ? safeColumns
    : Math.min(120, Math.max(72, Math.floor(safeColumns * 0.8)))
  const maxHeight = safeRows < 20
    ? Math.max(1, safeRows - 2)
    : Math.min(38, Math.max(1, Math.floor(safeRows * 0.75)))
  return { width, maxHeight, key: `${safeColumns}:${safeRows}:${width}:${maxHeight}` }
}

export interface TimelinePanelTodoItem {
  readonly content: string
  readonly status: string
}

export interface TimelinePanelOptions {
  readonly controller: TimelineController
  readonly requestRender: () => void
  readonly screen: () => TUI
  readonly close: () => void
  readonly isToggleAction: (data: string) => boolean
  readonly displayTodos: () => readonly TimelinePanelTodoItem[]
}

type PanelTab = 'tasks' | 'reports' | 'todo'

type DetailAction =
  | { readonly kind: 'send'; readonly action: 'pause' | 'resume'; readonly tree: { readonly id: string; readonly title: string }; readonly task?: { readonly id: string; readonly title: string } }
  | { readonly kind: 'priority'; readonly tree: string; readonly task: string; readonly priority: TimelinePriority }
  | { readonly kind: 'annotation-start'; readonly target: TimelineAnnotationTargetView }
  | { readonly kind: 'annotation-submit' }
  | { readonly kind: 'annotation-cancel' }

type PanelTarget =
  | { readonly kind: 'tab'; readonly tab: PanelTab }
  | { readonly kind: 'tree-prev' }
  | { readonly kind: 'tree-next' }
  | { readonly kind: 'task-disclosure'; readonly treeId: string; readonly taskId: string }
  | { readonly kind: 'task-row'; readonly treeId: string; readonly taskId: string }
  | { readonly kind: 'report-row'; readonly reportId: string }
  | { readonly kind: 'action'; readonly action: DetailAction }
  | { readonly kind: 'annotation-input' }
  | { readonly kind: 'action-bar'; readonly action: 'close' | 'back' | 'save' | 'cancel' }

interface HitRegion {
  readonly start: number
  readonly end: number
  readonly target: PanelTarget
}

interface RowHit {
  readonly regions: readonly HitRegion[]
  readonly wheelArea?: 'list' | 'detail'
  readonly wheelAreas?: readonly { readonly start: number; readonly end: number; readonly area: 'list' | 'detail' }[]
}

interface Press {
  readonly target: PanelTarget
  readonly row: number
  readonly viewKey: string
  readonly width: number
  readonly height: number
  readonly geometryRevision: number
}

interface DetailRow {
  readonly text: string
  readonly target?: PanelTarget
}

interface TaskRow {
  readonly task: TimelineTaskView
  readonly depth: number
  readonly hasChildren: boolean
  readonly collapsed: boolean
}

type LayoutMode = 'wide' | 'stacked' | 'narrow'

const TABS: readonly PanelTab[] = ['tasks', 'reports', 'todo']

function singleLine(text: string): string {
  return sanitizedPhysicalLine(text).replace(/\s+/gu, ' ').trim()
}

function wrapLines(text: string, width: number): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const out: string[] = []
  for (const raw of text.replace(/\r\n?/gu, '\n').split('\n')) {
    const clean = singleLine(raw)
    if (clean === '') {
      out.push('')
      continue
    }
    let current = ''
    for (const word of clean.split(' ').filter(part => part !== '')) {
      const candidate = current === '' ? word : `${current} ${word}`
      if (visibleWidth(candidate) <= safeWidth) {
        current = candidate
        continue
      }
      if (current !== '') out.push(current)
      current = truncateToWidth(word, safeWidth, '…')
    }
    if (current !== '') out.push(current)
  }
  return out.length === 0 ? [''] : out
}

function timestamp(ms: number): string {
  try {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ')
  } catch {
    return String(ms)
  }
}

function statusWord(status: TimelineStatus): string {
  switch (status) {
    case 'pending': return 'Pending'
    case 'active': return 'Active'
    case 'paused': return 'Paused'
    case 'blocked': return 'Blocked'
    case 'done': return 'Done'
    case 'retired': return 'Removed from plan'
  }
}

function statusGlyph(status: TimelineStatus): string {
  switch (status) {
    case 'done': return color.success('✓')
    case 'active': return color.primary('●')
    case 'blocked': return color.error('!')
    case 'paused': return color.textDim('~')
    case 'retired': return color.textDim('×')
    default: return color.textDim('○')
  }
}

function priorityText(priority: TimelinePriority): string {
  return priority === null ? 'None' : priority
}

function annotationMatchesTarget(annotation: TimelineAnnotationView, target: TimelineAnnotationTargetView): boolean {
  if (target.kind === 'report') {
    return annotation.target.kind === 'report' && annotation.target.report === target.report
  }
  if (target.kind === 'tree') {
    return annotation.target.kind === 'tree' && annotation.target.tree === target.tree
  }
  return (annotation.target.kind === 'task'
    && annotation.target.tree === target.tree
    && annotation.target.task === target.task)
    || (annotation.target.kind === 'tree' && annotation.target.tree === target.tree)
}

function sortReports(reports: readonly TimelineReportView[]): readonly TimelineReportView[] {
  return [...reports].sort((left, right) => right.end - left.end || right.start - left.start)
}

export class TimelinePanel implements Component, Focusable {
  private readonly controller: TimelineController
  private readonly requestRender: () => void
  private readonly screen: () => TUI
  private readonly closePanel: () => void
  private readonly isToggleAction: (data: string) => boolean
  private readonly displayTodos: () => readonly TimelinePanelTodoItem[]
  private readonly annotationInput = new Input({ prompt: '› ', placeholder: 'Write a discussion note…', placeholderStyle: color.textDim })

  private maxRows = 20
  private hits: RowHit[] = []
  private lastRenderWidth = -1
  private lastRenderHeight = -1
  private geometryRevision = 0
  private paintedScreen: TUI | undefined
  private paintedGeometryKey = ''
  private lastRenderedViewKey = ''
  private pressed: Press | undefined
  private lastLayout: LayoutMode = 'narrow'
  private focusedFlag = false
  private activeTab: PanelTab = 'tasks'
  private focusArea: 'tabs' | 'list' | 'treeSelector' | 'detail' = 'list'
  private selectedTreeId: string | undefined
  private selectedTaskId: string | undefined
  private selectedReportId: string | undefined
  private readonly collapsed = new Map<string, Set<string>>()
  private listScroll = 0
  private detailScroll = 0
  private detailActionIndex = 0
  private detailActions: DetailAction[] = []
  private retainSelectionVisible = true
  private drillDown = false
  private annotating = false
  private annotationText = ''
  private annotationId: string | null = null
  private annotationTarget: TimelineAnnotationTargetView | undefined
  private ensureActionVisible = false

  constructor(options: TimelinePanelOptions) {
    this.controller = options.controller
    this.requestRender = options.requestRender
    this.screen = options.screen
    this.closePanel = options.close
    this.isToggleAction = options.isToggleAction
    this.displayTodos = options.displayTodos
  }

  get focused(): boolean {
    return this.focusedFlag
  }

  set focused(value: boolean) {
    this.focusedFlag = value
    this.annotationInput.focused = value && this.annotating
  }

  setMaxRows(rows: number): void {
    this.maxRows = Math.max(1, Math.floor(rows))
  }

  invalidate(): void {}

  dispose(): void {
    this.pressed = undefined
    this.hits = []
    this.annotationInput.focused = false
  }

  clearMousePress(): void {
    this.pressed = undefined
  }

  private state(): TimelineOverlayState {
    return this.controller.overlayState()
  }

  private viewKeyOf(state: TimelineOverlayState): string {
    return JSON.stringify([
      state.status,
      state.view?.activeTreeId ?? null,
      state.view?.trees.length ?? 0,
      state.view?.reports.length ?? 0,
      state.view?.annotations.length ?? 0,
      this.activeTab,
      this.selectedTreeId ?? null,
      this.selectedTaskId ?? null,
      this.selectedReportId ?? null,
      this.annotating,
      state.actionInFlight,
      this.drillDown,
    ])
  }

  private availableTabs(): readonly PanelTab[] {
    const tabs: PanelTab[] = ['tasks', 'reports']
    if (this.displayTodos().length > 0) tabs.push('todo')
    return tabs
  }

  private syncSelection(state: TimelineOverlayState): void {
    const tabs = this.availableTabs()
    if (!tabs.includes(this.activeTab)) this.activeTab = 'tasks'
    const view = state.view
    if (this.focusArea === 'treeSelector'
      && (this.activeTab !== 'tasks' || (view?.trees.length ?? 0) <= 1)) {
      this.focusArea = 'list'
    }
    if (view === undefined) {
      this.detailActions = []
      return
    }
    if (view.trees.length === 0) {
      this.selectedTreeId = undefined
      this.selectedTaskId = undefined
    } else {
      if (this.selectedTreeId === undefined || !view.trees.some(tree => tree.id === this.selectedTreeId)) {
        this.selectedTreeId = view.activeTreeId !== null && view.trees.some(tree => tree.id === view.activeTreeId)
          ? view.activeTreeId
          : view.trees[0]!.id
      }
      const tree = view.trees.find(item => item.id === this.selectedTreeId)!
      if (this.selectedTaskId === undefined || !tree.tasks.some(task => task.id === this.selectedTaskId)) {
        const rows = this.flattenTasks(tree)
        const previous = this.selectedTaskId
        this.selectedTaskId = rows[0]?.task.id
        if (this.selectedTaskId !== previous) this.retainSelectionVisible = true
      }
    }
    const reports = sortReports(view.reports)
    if (this.selectedReportId === undefined || !reports.some(report => report.id === this.selectedReportId)) {
      const previous = this.selectedReportId
      this.selectedReportId = reports[0]?.id
      if (this.selectedReportId !== previous) this.retainSelectionVisible = true
    }
    if (this.detailActionIndex >= this.detailActions.length) {
      this.detailActionIndex = Math.max(0, this.detailActions.length - 1)
    }
  }

  private selectedTree(state: TimelineOverlayState): TimelineTreeView | undefined {
    return state.view?.trees.find(tree => tree.id === this.selectedTreeId)
  }

  private selectedTask(state: TimelineOverlayState): TimelineTaskView | undefined {
    const tree = this.selectedTree(state)
    return tree?.tasks.find(task => task.id === this.selectedTaskId)
  }

  private selectedReport(state: TimelineOverlayState): TimelineReportView | undefined {
    return state.view?.reports.find(report => report.id === this.selectedReportId)
  }

  private collapsedSet(treeId: string): Set<string> {
    let set = this.collapsed.get(treeId)
    if (set === undefined) {
      set = new Set()
      this.collapsed.set(treeId, set)
    }
    return set
  }

  private flattenTasks(tree: TimelineTreeView): TaskRow[] {
    const children = new Map<string | null, TimelineTaskView[]>()
    const ids = new Set(tree.tasks.map(task => task.id))
    for (const task of tree.tasks) {
      const parent = task.parent !== null && ids.has(task.parent) ? task.parent : null
      const list = children.get(parent)
      if (list === undefined) children.set(parent, [task])
      else list.push(task)
    }
    const collapsed = this.collapsedSet(tree.id)
    const rows: TaskRow[] = []
    const seen = new Set<string>()
    const visit = (parent: string | null, depth: number): void => {
      for (const task of children.get(parent) ?? []) {
        if (seen.has(task.id)) continue
        seen.add(task.id)
        const kids = children.get(task.id) ?? []
        const isCollapsed = collapsed.has(task.id)
        rows.push({ task, depth, hasChildren: kids.length > 0, collapsed: isCollapsed })
        if (!isCollapsed) visit(task.id, depth + 1)
      }
    }
    visit(null, 0)
    for (const task of tree.tasks) {
      if (seen.has(task.id)) continue
      seen.add(task.id)
      const kids = children.get(task.id) ?? []
      rows.push({ task, depth: 0, hasChildren: kids.length > 0, collapsed: collapsed.has(task.id) })
    }
    return rows
  }

  private visibleTaskRows(tree: TimelineTreeView): TaskRow[] {
    return this.flattenTasks(tree)
  }

  handleInput(data: string): void {
    this.pressed = undefined
    const state = this.state()
    if (state.status === 'absent') return
    if (this.annotating) {
      if (matchesKey(data, 'escape')) {
        this.cancelAnnotation()
        return
      }
      if (matchesKey(data, 'enter')) {
        this.submitAnnotation()
        return
      }
      const previous = this.annotationInput.getValue()
      this.annotationInput.handleInput(data)
      const next = this.annotationInput.getValue()
      if (next !== previous) {
        this.annotationText = next
        this.annotationId = null
      }
      this.requestRender()
      return
    }
    if (this.isToggleAction(data)) {
      this.closePanel()
      return
    }
    if (matchesKey(data, 'escape')) {
      if (this.drillDown) {
        this.drillDown = false
        this.focusArea = 'list'
        this.detailScroll = 0
        this.requestRender()
      } else {
        this.closePanel()
      }
      return
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab')) {
      const delta = matchesKey(data, 'shift+tab') ? -1 : 1
      const treeSelector = this.activeTab === 'tasks' && (state.view?.trees.length ?? 0) > 1
      const order: readonly ('tabs' | 'treeSelector' | 'list' | 'detail')[] = treeSelector
        ? ['tabs', 'treeSelector', 'list', 'detail']
        : ['tabs', 'list', 'detail']
      const current = this.focusArea === 'treeSelector' && !treeSelector ? 'list' : this.focusArea
      const index = order.indexOf(current)
      this.focusArea = order[(index + delta + order.length) % order.length]!
      this.requestRender()
      return
    }
    if (this.focusArea === 'tabs') {
      if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
        const tabs = this.availableTabs()
        const index = tabs.indexOf(this.activeTab)
        const delta = matchesKey(data, 'right') ? 1 : -1
        this.activeTab = tabs[(index + delta + tabs.length) % tabs.length]!
        this.resetDetailTransient()
        this.requestRender()
        return
      }
      if (matchesKey(data, 'enter')) {
        this.focusArea = 'list'
        this.requestRender()
      }
      return
    }
    if (this.focusArea === 'treeSelector') {
      if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
        this.cycleTree(matchesKey(data, 'left') ? -1 : 1, state)
      }
      if (matchesKey(data, 'down') || matchesKey(data, 'enter')) {
        this.focusArea = 'list'
        this.requestRender()
      }
      return
    }
    if (this.focusArea === 'list') {
      this.handleListInput(data, state)
      return
    }
    this.handleDetailInput(data, state)
  }

  private handleListInput(data: string, state: TimelineOverlayState): void {
    if (this.activeTab === 'todo') return
    if (this.activeTab === 'reports') {
      const reports = sortReports(state.view?.reports ?? [])
      if (reports.length === 0) {
        if (matchesKey(data, 'enter')) this.openDetailInLayout()
        return
      }
      let index = reports.findIndex(report => report.id === this.selectedReportId)
      if (index < 0) index = 0
      if (matchesKey(data, 'down')) index = Math.min(reports.length - 1, index + 1)
      else if (matchesKey(data, 'up')) index = Math.max(0, index - 1)
      else if (matchesKey(data, 'home')) index = 0
      else if (matchesKey(data, 'end')) index = reports.length - 1
      else if (matchesKey(data, 'pageDown')) index = Math.min(reports.length - 1, index + 5)
      else if (matchesKey(data, 'pageUp')) index = Math.max(0, index - 5)
      else if (matchesKey(data, 'enter')) {
        this.openDetailInLayout()
        return
      } else {
        return
      }
      if (this.selectedReportId !== reports[index]?.id) {
        this.selectedReportId = reports[index]?.id
        this.detailScroll = 0
        this.detailActionIndex = 0
        this.retainSelectionVisible = true
        this.requestRender()
      }
      return
    }
    const tree = this.selectedTree(state)
    if (tree === undefined) return
    const rows = this.visibleTaskRows(tree)
    if (this.selectedTaskId === undefined && rows.length > 0) this.selectedTaskId = rows[0]!.task.id
    let index = rows.findIndex(row => row.task.id === this.selectedTaskId)
    if (matchesKey(data, 'down')) index = Math.min(rows.length - 1, Math.max(0, index) + 1)
    else if (matchesKey(data, 'up')) index = Math.max(0, index - 1)
    else if (matchesKey(data, 'home')) index = 0
    else if (matchesKey(data, 'end')) index = rows.length - 1
    else if (matchesKey(data, 'pageDown')) index = Math.min(rows.length - 1, Math.max(0, index) + 5)
    else if (matchesKey(data, 'pageUp')) index = Math.max(0, index - 5)
    else if (matchesKey(data, 'enter')) {
      this.openDetailInLayout()
      return
    } else if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
      const row = rows[index]
      if (row === undefined) return
      const collapsed = this.collapsedSet(tree.id)
      if (matchesKey(data, 'right')) {
        if (row.hasChildren && row.collapsed) collapsed.delete(row.task.id)
        else {
          const next = rows[index + 1]
          if (next !== undefined && next.depth > row.depth) {
            this.selectedTaskId = next.task.id
            this.retainSelectionVisible = true
          }
        }
      } else {
        if (row.hasChildren && !row.collapsed) collapsed.add(row.task.id)
        else if (row.task.parent !== null) {
          const parent = rows.find(candidate => candidate.task.id === row.task.parent)
          if (parent !== undefined) {
            this.selectedTaskId = parent.task.id
            this.retainSelectionVisible = true
          }
        }
      }
      this.detailScroll = 0
      this.detailActionIndex = 0
      this.requestRender()
      return
    } else {
      return
    }
    if (rows[index] === undefined) return
    if (this.selectedTaskId !== rows[index]!.task.id) {
      this.selectedTaskId = rows[index]!.task.id
      this.detailScroll = 0
      this.detailActionIndex = 0
      this.retainSelectionVisible = true
    }
    this.requestRender()
  }

  private handleDetailInput(data: string, state: TimelineOverlayState): void {
    if (matchesKey(data, 'pageDown')) this.detailScroll += 4
    else if (matchesKey(data, 'pageUp')) this.detailScroll = Math.max(0, this.detailScroll - 4)
    else if (matchesKey(data, 'down')) this.detailScroll += 1
    else if (matchesKey(data, 'up')) this.detailScroll = Math.max(0, this.detailScroll - 1)
    else if (matchesKey(data, 'home')) this.detailScroll = 0
    else if (matchesKey(data, 'end')) this.detailScroll = Number.MAX_SAFE_INTEGER
    else if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
      if (this.detailActions.length > 0) {
        const delta = matchesKey(data, 'right') ? 1 : -1
        this.detailActionIndex = (this.detailActionIndex + delta + this.detailActions.length) % this.detailActions.length
        this.detailScroll = 0
        this.ensureActionVisible = true
      }
    } else if (matchesKey(data, 'enter')) {
      if (this.activeTab === 'tasks' && this.focusArea === 'detail' && this.detailActions.length === 0) {
        const task = this.selectedTask(state)
        if (task !== undefined && this.lastLayout === 'narrow') {
          this.drillDown = false
          this.focusArea = 'list'
          this.requestRender()
          return
        }
      }
      const action = this.detailActions[this.detailActionIndex]
      if (action !== undefined && !state.actionInFlight) this.executeDetailAction(action)
      return
    }
    this.requestRender()
  }

  private openDetailInLayout(): void {
    this.focusArea = 'detail'
    if (this.lastLayout !== 'wide') this.drillDown = true
    this.detailScroll = 0
    this.detailActionIndex = 0
    this.ensureActionVisible = true
    this.requestRender()
  }

  private resetDetailTransient(): void {
    this.detailScroll = 0
    this.detailActionIndex = 0
    this.retainSelectionVisible = true
    this.drillDown = false
  }

  private cycleTree(delta: number, state: TimelineOverlayState): void {
    const trees = state.view?.trees ?? []
    if (trees.length <= 1) return
    const index = trees.findIndex(tree => tree.id === this.selectedTreeId)
    const next = trees[(Math.max(0, index) + delta + trees.length) % trees.length]!
    this.selectedTreeId = next.id
    this.selectedTaskId = this.flattenTasks(next)[0]?.task.id
    this.retainSelectionVisible = true
    this.listScroll = 0
    this.detailScroll = 0
    this.detailActionIndex = 0
    this.requestRender()
  }

  private toggleDisclosure(treeId: string, taskId: string): void {
    const set = this.collapsedSet(treeId)
    if (set.has(taskId)) set.delete(taskId)
    else set.add(taskId)
    this.requestRender()
  }

  private cancelAnnotation(): void {
    this.annotating = false
    this.annotationText = ''
    this.annotationId = null
    this.annotationTarget = undefined
    this.annotationInput.setValue('')
    this.annotationInput.focused = false
    this.requestRender()
  }

  private submitAnnotation(): void {
    if (this.state().actionInFlight) return
    const text = this.annotationText.trim()
    const target = this.annotationTarget
    if (text === '' || target === undefined) return
    const headless = peekTimelineHeadless()
    if (headless === undefined) return
    const id = this.annotationId ?? headless.newId('note')
    this.annotationId = id
    this.controller.requestAnnotation(id, target, text, (saved) => {
      if (saved) {
        this.annotating = false
        this.annotationText = ''
        this.annotationId = null
        this.annotationTarget = undefined
        this.annotationInput.setValue('')
        this.annotationInput.focused = false
      }
      this.requestRender()
    })
    this.requestRender()
  }

  private executeDetailAction(action: DetailAction): void {
    const state = this.state()
    switch (action.kind) {
      case 'send':
        if (state.actionInFlight) return
        this.controller.requestSend(action.action, action.tree, action.task)
        this.requestRender()
        return
      case 'priority':
        if (state.actionInFlight) return
        this.controller.requestPriority(action.tree, action.task, action.priority)
        this.requestRender()
        return
      case 'annotation-start':
        if (state.actionInFlight) return
        this.annotating = true
        this.annotationText = ''
        this.annotationId = null
        this.annotationTarget = action.target
        this.annotationInput.setValue('')
        this.annotationInput.focused = this.focusedFlag
    this.focusArea = 'detail'
    if (this.lastLayout !== 'wide') this.drillDown = true
    this.ensureActionVisible = true
    this.requestRender()
        return
      case 'annotation-submit':
        this.submitAnnotation()
        return
      case 'annotation-cancel':
        this.cancelAnnotation()
        return
    }
  }

  private activateTarget(target: PanelTarget): void {
    if (this.annotating
      && target.kind !== 'annotation-input'
      && !(target.kind === 'action-bar' && (target.action === 'save' || target.action === 'cancel'))) {
      return
    }
    switch (target.kind) {
      case 'tab':
        if (this.annotating) return
        this.activeTab = target.tab
        this.resetDetailTransient()
        this.focusArea = 'list'
        this.requestRender()
        return
      case 'tree-prev':
        this.cycleTree(-1, this.state())
        this.focusArea = 'treeSelector'
        return
      case 'tree-next':
        this.cycleTree(1, this.state())
        this.focusArea = 'treeSelector'
        return
      case 'task-disclosure':
        this.toggleDisclosure(target.treeId, target.taskId)
        return
      case 'task-row': {
        this.selectedTreeId = target.treeId
        this.selectedTaskId = target.taskId
        this.retainSelectionVisible = true
        this.activeTab = 'tasks'
        this.detailScroll = 0
        this.detailActionIndex = 0
        if (this.lastLayout !== 'wide') {
          this.drillDown = true
          this.focusArea = 'detail'
        } else {
          this.focusArea = 'list'
        }
        this.requestRender()
        return
      }
      case 'report-row':
        this.selectedReportId = target.reportId
        this.retainSelectionVisible = true
        this.activeTab = 'reports'
        this.detailScroll = 0
        this.detailActionIndex = 0
        if (this.lastLayout !== 'wide') {
          this.drillDown = true
          this.focusArea = 'detail'
        } else {
          this.focusArea = 'list'
        }
        this.requestRender()
        return
      case 'action':
        this.executeDetailAction(target.action)
        return
      case 'annotation-input':
        this.focusArea = 'detail'
        this.annotationInput.focused = this.focusedFlag
        this.requestRender()
        return
      case 'action-bar':
        if (target.action === 'close') this.closePanel()
        else if (target.action === 'back') {
          this.drillDown = false
          this.focusArea = 'list'
          this.detailScroll = 0
          this.requestRender()
        } else if (target.action === 'save') this.submitAnnotation()
        else this.cancelAnnotation()
        return
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'release') return undefined
    if (event.type === 'press' && event.button === 'left') this.pressed = undefined
    const clicked = event.type === 'click' ? this.pressed : undefined
    if (event.type === 'click') this.pressed = undefined
    if (event.type !== 'press' && event.type !== 'click' && event.type !== 'wheel') return undefined
    if (event.button !== 'left' && event.type !== 'wheel') return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    if (event.type === 'wheel') {
      this.pressed = undefined
      const delta = event.wheelDelta ?? 0
      if (delta === 0) return undefined
      const hit = this.hits[event.y]
      const area = hit?.wheelArea
        ?? hit?.wheelAreas?.find(span => event.x >= span.start && event.x < span.end)?.area
      if (area === 'list') {
        this.retainSelectionVisible = false
        this.listScroll = Math.max(0, this.listScroll + (delta > 0 ? 3 : -3))
      } else if (area === 'detail') {
        this.detailScroll = Math.max(0, this.detailScroll + (delta > 0 ? 3 : -3))
      } else {
        return undefined
      }
      this.requestRender()
      return { handled: true }
    }
    const hit = this.hits[event.y]
    if (hit === undefined) return undefined
    const target = this.targetAt(hit, event.x)
    if (event.type === 'press') {
      if (target === undefined) return undefined
      this.pressed = {
        target,
        row: event.y,
        viewKey: this.viewKeyOf(this.state()),
        width: event.width,
        height: event.height,
        geometryRevision: this.geometryRevision,
      }
      return { handled: true }
    }
    const pressed = clicked
    if (pressed === undefined || pressed.geometryRevision !== this.geometryRevision) return undefined
    if (pressed.width !== event.width || pressed.height !== event.height || pressed.row !== event.y) return undefined
    if (this.viewKeyOf(this.state()) !== pressed.viewKey) return undefined
    const current = this.hits[event.y]
    if (current === undefined) return undefined
    const currentTarget = this.targetAt(current, event.x)
    if (currentTarget === undefined || JSON.stringify(currentTarget) !== JSON.stringify(pressed.target)) return undefined
    this.activateTarget(currentTarget)
    return { handled: true }
  }

  private targetAt(hit: RowHit, x: number): PanelTarget | undefined {
    for (const region of hit.regions) {
      if (x >= region.start && x < region.end) return region.target
    }
    return undefined
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const screen = this.screen()
    const geometryKey = `${screen.terminal.columns}:${screen.terminal.rows}:${safeWidth}:${this.maxRows}`
    if (screen !== this.paintedScreen || geometryKey !== this.paintedGeometryKey) {
      this.paintedScreen = screen
      this.paintedGeometryKey = geometryKey
      this.geometryRevision += 1
      this.pressed = undefined
    }
    this.lastRenderWidth = safeWidth
    this.hits = []
    this.detailActions = []

    const state = this.state()
    if (state.status === 'absent') return []
    this.syncSelection(state)
    const key = this.viewKeyOf(state)
    if (key !== this.lastRenderedViewKey) {
      this.lastRenderedViewKey = key
      this.pressed = undefined
    }
    const maxRows = Math.max(1, this.maxRows)
    const notice = state.notice
    const hasRule = maxRows >= 3
    const hasActionBar = maxRows >= 4
    const reserveNotice = notice !== undefined && maxRows >= 6
    const contentBudget = Math.max(1, maxRows - 1 - (hasRule ? 1 : 0) - (hasActionBar ? 1 : 0) - (reserveNotice ? 1 : 0))

    const lines: string[] = []
    const hits: RowHit[] = []
    const push = (text: string, hit: RowHit = { regions: [] }): void => {
      if (lines.length >= maxRows) return
      lines.push(truncateToWidth(text, safeWidth, '…'))
      hits.push(hit)
    }

    // Header + tabs.
    const views = state.view
    const reportsCount = (views?.reports ?? []).filter(report => report.source !== 'no-activity').length
    const todos = this.displayTodos()
    const tabs = this.availableTabs()
    const headerRegions: HitRegion[] = []
    const headerParts: string[] = []
    let headerCol = 0
    const appendHeader = (text: string, target?: PanelTarget, paint?: (value: string) => string): void => {
      const plain = text
      const start = headerCol
      headerParts.push(paint === undefined ? plain : paint(plain))
      headerCol += visibleWidth(plain)
      if (target !== undefined) headerRegions.push({ start, end: headerCol, target })
    }
    appendHeader('Timeline', undefined, color.textStrong)
    appendHeader('  ')
    for (const tab of tabs) {
      if (tab === 'todo' && todos.length === 0) continue
      const label = tab === 'tasks' ? 'Tasks' : tab === 'reports' ? `Reports (${reportsCount})` : `Todo (${todos.length})`
      const text = `[${label}]`
      const active = this.activeTab === tab
      appendHeader(text, { kind: 'tab', tab }, active ? value => color.textStrong(value, 'primary') : color.textDim)
      appendHeader(' ')
    }
    push(headerParts.join('').trimEnd(), { regions: headerRegions })

    if (hasRule) push(color.border('─'.repeat(safeWidth)), { regions: [] })

    const bodyRows: string[] = []
    const bodyHits: RowHit[] = []
    const pushBody = (text: string, hit: RowHit = { regions: [] }): void => {
      if (bodyRows.length >= contentBudget) return
      bodyRows.push(truncateToWidth(text, safeWidth, '…'))
      bodyHits.push(hit)
    }

    if (this.annotating && this.lastLayout !== 'wide') this.drillDown = true
    const layout: LayoutMode = safeWidth >= 100 && contentBudget >= 6
      ? 'wide'
      : contentBudget >= 8 && safeWidth < 100
        ? 'stacked'
        : 'narrow'
    this.lastLayout = layout

    if (this.activeTab === 'todo') {
      this.renderTodoList(safeWidth, contentBudget, state, pushBody)
    } else if (layout === 'wide') {
      const leftWidth = Math.max(16, Math.floor((safeWidth - 2) * 0.52))
      const rightWidth = Math.max(1, safeWidth - 2 - leftWidth)
      const left = this.renderListPane(leftWidth, contentBudget, state)
      const right = this.renderDetailPane(rightWidth, contentBudget, state)
      for (let index = 0; index < contentBudget; index += 1) {
        const leftLine = left.lines[index] ?? ''
        const rightLine = right.lines[index] ?? ''
        const paddedLeft = `${leftLine}${' '.repeat(Math.max(0, leftWidth - visibleWidth(leftLine)))}`
        bodyRows.push(truncateToWidth(`${paddedLeft}  ${rightLine}`, safeWidth, '…'))
        const regions: HitRegion[] = []
        const leftHit = left.hits[index]
        if (leftHit !== undefined) regions.push(...leftHit.regions)
        const rightHit = right.hits[index]
        if (rightHit !== undefined) {
          for (const region of rightHit.regions) {
            regions.push({ start: region.start + leftWidth + 2, end: region.end + leftWidth + 2, target: region.target })
          }
        }
        bodyHits.push({
          regions,
          ...(leftHit?.wheelArea !== undefined || rightHit?.wheelArea !== undefined
            ? {
                wheelAreas: [
                  ...(leftHit?.wheelArea === undefined ? [] : [{ start: 0, end: leftWidth, area: leftHit.wheelArea }]),
                  ...(rightHit?.wheelArea === undefined
                    ? []
                    : [{ start: leftWidth + 2, end: safeWidth, area: rightHit.wheelArea }]),
                ],
              }
            : {}),
        })
      }
    } else if (layout === 'stacked' && !this.drillDown) {
      const listBudget = Math.max(2, Math.floor(contentBudget * 0.45))
      const detailBudget = contentBudget - listBudget - 1
      if (detailBudget >= 1) {
        const list = this.renderListPane(safeWidth, listBudget, state)
        for (const line of list.lines) bodyRows.push(truncateToWidth(line, safeWidth, '…'))
        for (const hit of list.hits) bodyHits.push(hit)
        bodyRows.push(color.border('─'.repeat(safeWidth)))
        bodyHits.push({ regions: [] })
        const detail = this.renderDetailPane(safeWidth, detailBudget, state)
        for (const line of detail.lines) bodyRows.push(truncateToWidth(line, safeWidth, '…'))
        for (const hit of detail.hits) bodyHits.push(hit)
      } else {
        const list = this.renderListPane(safeWidth, contentBudget, state)
        for (const line of list.lines) bodyRows.push(truncateToWidth(line, safeWidth, '…'))
        for (const hit of list.hits) bodyHits.push(hit)
      }
    } else if (this.drillDown) {
      const detail = this.renderDetailPane(safeWidth, contentBudget, state)
      for (const line of detail.lines) bodyRows.push(truncateToWidth(line, safeWidth, '…'))
      for (const hit of detail.hits) bodyHits.push(hit)
    } else {
      const list = this.renderListPane(safeWidth, contentBudget, state)
      for (const line of list.lines) bodyRows.push(truncateToWidth(line, safeWidth, '…'))
      for (const hit of list.hits) bodyHits.push(hit)
    }

    for (let index = 0; index < bodyRows.length && lines.length < maxRows; index += 1) {
      lines.push(bodyRows[index]!)
      hits.push(bodyHits[index] ?? { regions: [] })
    }
    while (lines.length < maxRows - (hasActionBar ? 1 : 0) - (reserveNotice ? 1 : 0)) {
      lines.push('')
      hits.push({ regions: [] })
    }
    if (reserveNotice) {
      push(notice.kind === 'error'
        ? color.error(truncateToWidth(`! ${singleLine(notice.text)}`, safeWidth, '…'))
        : color.textMuted(truncateToWidth(singleLine(notice.text), safeWidth, '…')), { regions: [] })
    }
    if (hasActionBar) {
      const segments: ActionBarSegment[] = []
      const actions: ('close' | 'back' | 'save' | 'cancel')[] = []
      if (this.annotating) {
        segments.push({ text: 'Enter save', short: 'Save', priority: 20 })
        actions.push('save')
        segments.push({ text: 'Esc cancel', short: 'Esc', priority: 100 })
        actions.push('cancel')
      } else if (this.drillDown) {
        segments.push({ text: 'Esc back', short: 'Esc', priority: 100 })
        actions.push('back')
      } else {
        segments.push({ text: 'Esc close', short: 'Esc', priority: 100 })
        actions.push('close')
      }
      const bar = layoutActionBarRow(segments, safeWidth)
      const regions: HitRegion[] = bar.spans.map(span => ({
        start: span.startCol,
        end: span.endCol,
        target: { kind: 'action-bar', action: actions[span.inputIndex]! },
      }))
      push(color.textDim(bar.text), { regions })
    }
    this.hits = hits
    this.lastRenderHeight = lines.length
    return lines
  }

  private renderTodoList(
    width: number,
    budget: number,
    state: TimelineOverlayState,
    push: (text: string, hit?: RowHit) => void,
  ): void {
    push(color.textDim(truncateToWidth('Saved Todo items · read-only snapshot', width, '…')), { regions: [] })
    const todos = this.displayTodos()
    const remaining = Math.max(0, budget - 1)
    for (const todo of todos.slice(0, remaining)) {
      const mark = todo.status === 'in_progress'
        ? color.primary('●')
        : todo.status === 'completed' ? color.success('✓') : color.textDim('○')
      const content = singleLine(todo.content)
      push(`${mark} ${content}`, { regions: [] })
    }
  }

  private renderListPane(width: number, budget: number, state: TimelineOverlayState): { lines: string[]; hits: RowHit[] } {
    if (this.activeTab === 'reports') return this.renderReportsList(width, budget, state)
    if (this.activeTab === 'todo') {
      const lines: string[] = []
      const hits: RowHit[] = []
      this.renderTodoList(width, budget, state, (text, hit = { regions: [] }) => {
        if (lines.length < budget) {
          lines.push(text)
          hits.push(hit)
        }
      })
      return { lines, hits }
    }
    return this.renderTasksList(width, budget, state)
  }

  private renderTasksList(width: number, budget: number, state: TimelineOverlayState): { lines: string[]; hits: RowHit[] } {
    const lines: string[] = []
    const hits: RowHit[] = []
    const push = (text: string, hit: RowHit = { regions: [] }): void => {
      if (lines.length >= budget) return
      lines.push(truncateToWidth(text, width, '…'))
      hits.push(hit)
    }
    const view = state.view
    if (view === undefined) {
      push(color.textDim('Loading Timeline…'), { regions: [], wheelArea: 'list' })
      return { lines, hits }
    }
    if (view.trees.length === 0) {
      push(color.textDim('The agent has not created a task tree.'), { regions: [], wheelArea: 'list' })
      return { lines, hits }
    }
    const tree = this.selectedTree(state)
    if (tree === undefined) return { lines, hits }
    const treeIndex = view.trees.findIndex(item => item.id === tree.id)
    const canPrev = view.trees.length > 1
    const canNext = view.trees.length > 1
    // Tree selector strip (only meaningful with multiple trees).
    if (view.trees.length > 1) {
      const plainBefore = `${canPrev ? '<' : ' '} `
      const current = `${tree.title} (${treeIndex + 1}/${view.trees.length})`
      const label = truncateToWidth(singleLine(current), Math.max(1, width - 4), '…')
      const regions: HitRegion[] = []
      if (canPrev) regions.push({ start: 0, end: 1, target: { kind: 'tree-prev' } })
      if (canNext) {
        const nextStart = visibleWidth(plainBefore) + visibleWidth(label) + 1
        regions.push({ start: nextStart, end: nextStart + 1, target: { kind: 'tree-next' } })
      }
      const selectorText = `${canPrev ? '<' : ' '} ${label} ${canNext ? '>' : ' '}`
      const painted = this.focusArea === 'treeSelector'
        ? color.textStrong(selectorText, 'primary')
        : `${canPrev ? color.primary('<') : ' '} ${color.text(color.textStrong(label))} ${canNext ? color.primary('>') : ' '}`
      push(painted, { regions, wheelArea: 'list' })
    } else {
      push(color.textStrong(truncateToWidth(singleLine(tree.title), width, '…')), { regions: [], wheelArea: 'list' })
    }
    const headless = peekTimelineHeadless()
    const measures = headless?.measureAll(tree.tasks, state.settings.segmentedProgress)
    const overall = measures?.get(null)
    const progress = overall?.progress ?? 0
    const overallStatus = overall?.status ?? 'pending'
    const bar = renderSegmentedProgressBar(
      progress,
      overall?.parts,
      state.settings.segmentedProgress,
      overallStatus,
    )
    const percent = `${formatTimelineProgress(progress, state.settings.progressDecimals)}%`
    push(`${bar}  ${color.textStrong(percent)}  ${color.textDim(`‣ ${statusWord(overallStatus)}`)}`, { regions: [], wheelArea: 'list' })
    const remaining = Math.max(0, budget - lines.length)
    const rows = this.visibleTaskRows(tree)
    if (rows.length === 0) {
      if (remaining > 0) push(color.textDim('No tasks in this tree yet.'), { regions: [], wheelArea: 'list' })
      return { lines, hits }
    }
    let selectedIndex = rows.findIndex(row => row.task.id === this.selectedTaskId)
    if (selectedIndex < 0) selectedIndex = 0
    if (this.retainSelectionVisible) {
      if (selectedIndex < this.listScroll) this.listScroll = selectedIndex
      if (selectedIndex >= this.listScroll + remaining) this.listScroll = Math.max(0, selectedIndex - remaining + 1)
      this.retainSelectionVisible = false
    }
    const maxScroll = Math.max(0, rows.length - remaining)
    this.listScroll = Math.max(0, Math.min(maxScroll, this.listScroll))
    const visible = rows.slice(this.listScroll, this.listScroll + remaining)
    const priorities = headless?.prioritiesOf(tree.tasks)
    for (const row of visible) {
      const task = row.task
      const measure = measures?.get(task.id)
      const displayStatus = measure?.status ?? task.status
      const selected = task.id === this.selectedTaskId
      const indent = '  '.repeat(row.depth)
      const disclosure = row.hasChildren ? (row.collapsed ? '▸' : '▾') : statusGlyph(displayStatus)
      const cursor = selected ? color.primary('>') : ' '
      const title = singleLine(task.title)
      const titleText = selected ? color.textStrong(title) : task.status === 'retired' ? color.textDim(title) : title
      const priority = priorities?.get(task.id) ?? task.priority
      const badge = priority === null || priority === undefined ? '' : ` ${color.textDim(`[${priority}]`)}`
      const progressText = task.status === 'retired'
        ? ` ${color.textDim('Removed from plan')}`
        : measure === undefined
          ? ''
          : ` ${color.textDim(`${formatTimelineProgress(measure.progress, state.settings.progressDecimals)}%`)}`
      const prefixPlain = `${cursor}${indent}${disclosure} `
      const regions: HitRegion[] = []
      const indentCols = visibleWidth(` ${indent}`)
      const disclosureStart = indentCols
      const disclosureEnd = disclosureStart + visibleWidth(disclosure)
      if (row.hasChildren) {
        regions.push({
          start: disclosureStart,
          end: Math.min(width, disclosureEnd + 1),
          target: { kind: 'task-disclosure', treeId: tree.id, taskId: task.id },
        })
      }
      regions.push({ start: Math.min(width - 1, visibleWidth(prefixPlain)), end: width, target: { kind: 'task-row', treeId: tree.id, taskId: task.id } })
      push(`${cursor}${indent}${disclosure} ${titleText}${badge}${progressText}`, { regions, wheelArea: 'list' })
    }
    return { lines, hits }
  }

  private renderReportsList(width: number, budget: number, state: TimelineOverlayState): { lines: string[]; hits: RowHit[] } {
    const lines: string[] = []
    const hits: RowHit[] = []
    const push = (text: string, hit: RowHit = { regions: [] }): void => {
      if (lines.length >= budget) return
      lines.push(truncateToWidth(text, width, '…'))
      hits.push(hit)
    }
    const view = state.view
    if (view === undefined) {
      push(color.textDim('Loading Timeline…'), { regions: [], wheelArea: 'list' })
      return { lines, hits }
    }
    if (state.settings.reportsEnabled === false) {
      push(color.textDim('Timed reports are off. Saved reports remain available.'), { regions: [], wheelArea: 'list' })
    }
    if (view.error !== null) {
      push(color.error(`Report failed: ${singleLine(view.error)}`), { regions: [], wheelArea: 'list' })
    }
    const reports = sortReports(view.reports)
    if (reports.length === 0) {
      if (lines.length < budget) push(color.textDim('No reports yet.'), { regions: [], wheelArea: 'list' })
      return { lines, hits }
    }
    const remaining = Math.max(0, budget - lines.length)
    let selectedIndex = reports.findIndex(report => report.id === this.selectedReportId)
    if (selectedIndex < 0) selectedIndex = 0
    if (this.retainSelectionVisible) {
      if (selectedIndex < this.listScroll) this.listScroll = selectedIndex
      if (selectedIndex >= this.listScroll + remaining) this.listScroll = Math.max(0, selectedIndex - remaining + 1)
      this.retainSelectionVisible = false
    }
    const maxScroll = Math.max(0, reports.length - remaining)
    this.listScroll = Math.max(0, Math.min(maxScroll, this.listScroll))
    for (const report of reports.slice(this.listScroll, this.listScroll + remaining)) {
      const selected = report.id === this.selectedReportId
      const cursor = selected ? color.primary('>') : ' '
      const level = `L${report.level + 1}`
      const range = `${timestamp(report.start)} – ${timestamp(report.end)}`
      const meta = `${report.source} · ${report.toolCount} tools`
      const plain = `${cursor}${level} · ${range} · ${meta}`
      const text = selected ? color.textStrong(plain).replace('>', color.primary('>')) : plain
      push(text, {
        regions: [{ start: 0, end: width, target: { kind: 'report-row', reportId: report.id } }],
        wheelArea: 'list',
      })
    }
    return { lines, hits }
  }

  private renderDetailPane(width: number, budget: number, state: TimelineOverlayState): { lines: string[]; hits: RowHit[] } {
    const rows: DetailRow[] = []
    const push = (text: string, target?: PanelTarget): void => {
      rows.push({ text, ...(target === undefined ? {} : { target }) })
    }
    const pushPlain = (text: string, tone: 'text' | 'dim' | 'strong' | 'error' | 'warning' = 'text'): void => {
      for (const line of wrapLines(text, width)) {
        if (line === '') {
          push('')
          continue
        }
        const painted = tone === 'dim'
          ? color.textDim(line)
          : tone === 'strong'
            ? color.textStrong(line)
            : tone === 'error'
              ? color.error(line)
              : tone === 'warning'
                ? color.warning(line)
                : line
        push(truncateToWidth(painted, width, '…'))
      }
    }
    const pushLabel = (label: string): void => {
      push(color.textDim(label))
    }
    const actions: DetailAction[] = []
    const addAction = (action: DetailAction, label: string): void => {
      const index = actions.length
      actions.push(action)
      const selected = this.focusArea === 'detail' && index === this.detailActionIndex
      const prefix = selected ? color.primary('> ') : '  '
      const painted = selected ? color.textStrong(label, 'primary') : label
      push(`${prefix}${painted}`, { kind: 'action', action })
    }

    const view = state.view
    if (view === undefined) {
      const message = state.errorMessage ?? 'Timeline is unavailable for this session.'
      pushPlain(message, 'error')
    } else if (this.activeTab === 'tasks') {
      const tree = this.selectedTree(state)
      const task = this.selectedTask(state)
      const headless = peekTimelineHeadless()
      if (tree === undefined) {
        pushPlain(view.trees.length === 0 ? 'The agent has not created a task tree.' : 'Select a task.', 'dim')
      } else if (task === undefined) {
        pushPlain(tree.title, 'strong')
        if (tree.description !== '') pushPlain(tree.description, 'dim')
        const measures = headless?.measureAll(tree.tasks, state.settings.segmentedProgress)
        const overall = measures?.get(null)
        if (overall !== undefined) {
          pushPlain(`Progress: ${formatTimelineProgress(overall.progress, state.settings.progressDecimals)}%`)
          pushPlain(`Status: ‣ ${statusWord(overall.status)}`)
        }
        const target: TimelineAnnotationTargetView = { kind: 'tree', tree: tree.id }
        this.pushDiscussions(rows, view.annotations, target, width)
        const writable = state.writable && !state.actionInFlight
        if (writable) {
          const targetControl = { kind: 'tree' as const, tree: tree.id }
          const sendAction = this.controlActionFor(view, tree, undefined, overall?.status ?? 'pending', targetControl)
          if (sendAction !== undefined) addAction(sendAction.action, sendAction.label)
          addAction({ kind: 'annotation-start', target }, 'Add Discussion…')
        }
      } else {
        const measures = headless?.measureAll(tree.tasks, state.settings.segmentedProgress)
        const measure = measures?.get(task.id)
        const displayStatus = measure?.status ?? task.status
        const priorities = headless?.prioritiesOf(tree.tasks)
        const effectivePriority = priorities?.get(task.id) ?? task.priority
        pushPlain(task.title, 'strong')
        pushPlain(`Status: ‣ ${statusWord(displayStatus)}`)
        if (measure !== undefined) {
          pushPlain(`Progress: ${formatTimelineProgress(measure.progress, state.settings.progressDecimals)}%`)
        }
        const hasChildren = tree.tasks.some(child => child.parent === task.id)
        if (!hasChildren && task.status !== 'retired') {
          pushPlain(`Completed steps: ${task.done[0]} / ${task.done[1]}`)
        }
        pushPlain(`Weight: ${formatTimelineWeight(task.timeShare)}`)
        if (task.priority !== null) pushPlain(`Priority: ${priorityText(task.priority)}`)
        else if (effectivePriority !== null) pushPlain(`Priority: ${priorityText(effectivePriority)} (inherited)`)
        else pushPlain('Priority: None')
        if (task.description !== '') {
          pushLabel('Description')
          pushPlain(task.description)
        }
        if (task.note !== '') {
          pushLabel('Latest note')
          pushPlain(task.note)
        }
        if (task.details !== '') {
          pushLabel('Details')
          pushPlain(task.details)
        }
        if (task.history.length > 0) {
          pushLabel(`History (${task.history.length})`)
          for (const revision of task.history.slice(-5).reverse()) {
            pushPlain(`  ${timestamp(revision.at)} · ${statusWord(revision.status)} · ${formatTimelineProgress(revision.progress, state.settings.progressDecimals)}% · weight ${formatTimelineWeight(revision.weight)}`, 'dim')
          }
        }
        const target: TimelineAnnotationTargetView = { kind: 'task', tree: tree.id, task: task.id }
        this.pushDiscussions(rows, view.annotations, target, width)
        const targetExists = tree.tasks.some(candidate => candidate.id === task.id)
        const writable = state.writable && targetExists && !state.actionInFlight && task.status !== 'retired'
        if (writable) {
          const targetControl = { kind: 'task' as const, tree: tree.id, task: task.id }
          const sendAction = this.controlActionFor(view, tree, task, displayStatus, targetControl)
          if (sendAction !== undefined) addAction(sendAction.action, sendAction.label)
          for (const priority of ['P0', 'P1', 'P2', 'P3', null] as const) {
            addAction({ kind: 'priority', tree: tree.id, task: task.id, priority }, `Priority: ${priorityText(priority)}`)
          }
          addAction({ kind: 'annotation-start', target }, 'Add Discussion…')
        } else if (state.actionInFlight) {
          pushPlain('Sending request…', 'dim')
        }
      }
    } else if (this.activeTab === 'reports') {
      const report = this.selectedReport(state)
      if (report === undefined) {
        pushPlain(view.reports.length === 0 ? 'No reports yet.' : 'Select a report.', 'dim')
      } else {
        pushPlain(`Report · Level ${report.level + 1}`, 'strong')
        pushPlain(`${timestamp(report.start)} – ${timestamp(report.end)}`, 'dim')
        pushPlain(`Source: ${report.source} · ${report.toolCount} tool calls`)
        if (report.children.length > 0) pushPlain(`Included reports: ${report.children.length}`)
        if (report.summary.progress.length > 0) {
          pushLabel('Progress')
          for (const line of report.summary.progress) pushPlain(`  ${line}`)
        }
        if (report.summary.uncertainties.length > 0) {
          pushLabel('Open questions')
          for (const line of report.summary.uncertainties) pushPlain(`  ${line}`)
        }
        if (report.summary.userActions.length > 0) {
          pushLabel('Things you can do')
          for (const line of report.summary.userActions) pushPlain(`  ${line}`)
        }
        const target: TimelineAnnotationTargetView = { kind: 'report', report: report.id }
        this.pushDiscussions(rows, view.annotations, target, width)
        const targetExists = view.reports.some(candidate => candidate.id === report.id)
        if (state.writable && targetExists && !state.actionInFlight) {
          addAction({ kind: 'annotation-start', target }, 'Add Discussion…')
        } else if (state.actionInFlight) {
          pushPlain('Sending request…', 'dim')
        }
      }
    } else {
      pushPlain('Saved Todo items', 'strong')
      pushPlain('Read-only snapshot of the current Todo list.', 'dim')
    }
    if (state.errorMessage !== undefined && view !== undefined) {
      pushPlain(state.errorMessage, 'error')
    }
    if (view !== undefined && view.error !== null) {
      pushPlain(`Report failed: ${view.error}`, 'error')
    }
    if (this.annotating) {
      const inputRow = this.annotationInput.render(width)[0] ?? ''
      push(inputRow, { kind: 'annotation-input' })
      push(color.textDim('Enter save · Esc cancel'))
    } else if (state.actionInFlight) {
      // actions already hidden; keep an explicit pending line when needed
    }
    this.detailActions = actions
    if (this.detailActionIndex >= actions.length) this.detailActionIndex = Math.max(0, actions.length - 1)
    // Ensure the annotation input and its hint are visible when composing.
    if (this.annotating) {
      if (this.ensureActionVisible) {
        const inputRow = rows.findIndex(row => row.target?.kind === 'annotation-input')
        if (inputRow >= 0) {
          const hintRow = Math.min(rows.length - 1, inputRow + 1)
          if (inputRow < this.detailScroll) this.detailScroll = inputRow
          if (hintRow >= this.detailScroll + budget) {
            this.detailScroll = Math.max(0, hintRow - budget + 1)
          }
        }
        this.ensureActionVisible = false
      }
    } else if (this.focusArea === 'detail' && actions.length > 0 && this.ensureActionVisible) {
      const actionRowIndices: number[] = []
      rows.forEach((row, index) => {
        if (row.target?.kind === 'action') actionRowIndices.push(index)
      })
      const selectedRow = actionRowIndices[this.detailActionIndex]
      if (selectedRow !== undefined) {
        if (selectedRow < this.detailScroll) this.detailScroll = selectedRow
        if (selectedRow >= this.detailScroll + budget) this.detailScroll = Math.max(0, selectedRow - budget + 1)
      }
      this.ensureActionVisible = false
    }
    const maxScroll = Math.max(0, rows.length - budget)
    this.detailScroll = Math.max(0, Math.min(maxScroll, this.detailScroll))
    const visible = rows.slice(this.detailScroll, this.detailScroll + budget)
    const lines: string[] = []
    const hits: RowHit[] = []
    for (const row of visible) {
      lines.push(row.text)
      hits.push({
        regions: row.target === undefined ? [] : [{ start: 0, end: width, target: row.target }],
        wheelArea: 'detail',
      })
    }
    return { lines, hits }
  }

  private pushDiscussions(
    rows: DetailRow[],
    annotations: readonly TimelineAnnotationView[],
    target: TimelineAnnotationTargetView,
    width: number,
  ): void {
    const relevant = annotations.filter(annotation => annotationMatchesTarget(annotation, target))
    rows.push({ text: color.textDim(`Discussions (${relevant.length})`) })
    if (relevant.length === 0) {
      rows.push({ text: color.textDim('No discussions yet.') })
      return
    }
    for (const annotation of relevant) {
      const control = annotation.control
      const heading = control === undefined
        ? 'You'
        : `Request ${control.action} · delivery=${control.delivery} · outcome=${control.outcome?.status ?? 'pending'}`
      rows.push({ text: `• ${singleLine(heading)}` })
      for (const line of wrapLines(annotation.text, Math.max(1, width - 2))) {
        rows.push({ text: color.textDim(`  ${line}`) })
      }
      if (annotation.reply !== null) {
        rows.push({ text: color.textDim('  Agent:') })
        for (const line of wrapLines(annotation.reply.text, Math.max(1, width - 4))) {
          rows.push({ text: color.textDim(`    ${line}`) })
        }
      }
    }
  }

  private controlActionFor(
    view: TimelineOverlayState['view'],
    tree: TimelineTreeView,
    task: TimelineTaskView | undefined,
    status: TimelineStatus,
    target: { readonly kind: 'tree'; readonly tree: string } | { readonly kind: 'task'; readonly tree: string; readonly task: string },
  ): { readonly action: DetailAction; readonly label: string } | undefined {
    if (view === undefined) return undefined
    if (status === 'done' || status === 'retired') return undefined
    if (!tree.tasks.some(item => item.status !== 'retired')) return undefined
    const headless = peekTimelineHeadless()
    const now = Date.now()
    const receipt = headless?.pendingControl(view.annotations, target, view.trees, now)
      ?? headless?.latestControl(view.annotations, target)
    const control = receipt?.control
    const unconfirmed = control?.outcome === null
    const waitMs = headless?.CONTROL_WAIT_MS ?? 120_000
    const waiting = receipt !== undefined && unconfirmed && now - receipt.createdAt < waitMs
    const retry = unconfirmed || control?.outcome?.status === 'answered'
    const preferred = retry && control !== undefined
      ? control.action
      : status === 'active' ? 'pause' : 'resume'
    if (waiting) return undefined
    const label = retry
      ? preferred === 'pause' ? 'Request Pause Again' : 'Request Continue Again'
      : preferred === 'pause' ? 'Request Pause' : 'Request Continue'
    return {
      action: {
        kind: 'send',
        action: preferred,
        tree: { id: tree.id, title: tree.title },
        ...(task === undefined ? {} : { task: { id: task.id, title: task.title } }),
      },
      label,
    }
  }
}
