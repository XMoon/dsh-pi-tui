/**
 * The managed PiTui Worktree overlay: ONE component whose body swaps between
 * Setup/Requested, Base, Name, progress, failed/stopped and missing pages —
 * never stacked modals.
 *
 * The application-level {@link WorktreeController} owns every state
 * transition and every Host action; this panel owns only the terminal
 * presentation, the local selection/scroll state, keyboard routing and the
 * painted hit map. All untrusted Host text is sanitized before styling.
 *
 * @module @xmoon76/dsh-pi-tui/tui/worktree/worktree-panel
 */

import { Input, matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { Component, Focusable, TUI, TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import { color } from '../theme/runtime.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { layoutActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import {
  worktreeBranchLabel,
  type WorktreeController,
  type WorktreePanelPage,
  type WorktreePanelView,
} from '../../app/worktree/controller.ts'
import type { WorktreeBases } from '../../runtime/worktree-port.ts'

/** The overlay geometry (D10): standard 72 → 64 → terminal width, height min(rows-2, 24). */
export interface WorktreeOverlayGeometry {
  readonly width: number
  readonly maxHeight: number
  readonly key: string
}

export function worktreeOverlayGeometry(columns: number, rows: number): WorktreeOverlayGeometry {
  const safeColumns = Math.max(1, Math.floor(columns))
  const safeRows = Math.max(1, Math.floor(rows))
  const width = safeColumns >= 72 ? 72 : safeColumns >= 64 ? 64 : safeColumns
  const maxHeight = Math.min(Math.max(1, safeRows - 2), 24)
  return { width, maxHeight, key: `${safeColumns}:${safeRows}:${width}:${maxHeight}` }
}

export interface WorktreePanelOptions {
  readonly controller: WorktreeController
  readonly requestRender: () => void
  readonly screen: () => TUI
  readonly close: () => void
}

type PanelActionId =
  | 'open-base'
  | 'open-name'
  | 'enable'
  | 'apply'
  | 'disable'
  | 'close'
  | 'retry-read'
  | 'back'
  | 'apply-name'
  | 'retry'
  | 'retry-no-fetch'
  | 'rename-retry'
  | 'continue-without-worktree'
  | 'stop-creation'
  | 'restore'
  | 'continue-in-project'

type PanelHit =
  | { readonly kind: 'inert' }
  | { readonly kind: 'row'; readonly id: PanelActionId }
  | { readonly kind: 'base'; readonly ref: string }
  | { readonly kind: 'input'; readonly field: 'base-search' | 'name' }
  | {
      readonly kind: 'action-bar'
      readonly ranges: readonly { readonly id: PanelActionId; readonly start: number; readonly end: number }[]
    }

type PanelTarget =
  | { readonly kind: 'row'; readonly id: PanelActionId }
  | { readonly kind: 'base'; readonly ref: string }
  | { readonly kind: 'input'; readonly field: 'base-search' | 'name' }
  | { readonly kind: 'action'; readonly id: PanelActionId; readonly start: number; readonly end: number }

interface PanelPress {
  readonly target: PanelTarget
  readonly row: number
  readonly page: WorktreePanelPage
  readonly viewKey: string
  readonly width: number
  readonly height: number
  readonly geometryRevision: number
}

interface BaseListRow {
  readonly kind: 'header' | 'branch'
  readonly label: string
  readonly ref?: string
}

interface RowSpec {
  readonly id: PanelActionId
  readonly text: string
  readonly emphasis?: 'primary'
}

interface DetailLine {
  readonly text: string
  readonly tone: 'text' | 'dim' | 'error' | 'warning'
}

function singleLine(text: string): string {
  return sanitizedPhysicalLine(text).replace(/\s+/gu, ' ').trim()
}

function branchRowsOf(bases: WorktreeBases | undefined): BaseListRow[] {
  if (bases === undefined) return []
  const rows: BaseListRow[] = []
  if (bases.current !== null) {
    rows.push({ kind: 'header', label: 'Current' })
    rows.push({ kind: 'branch', label: bases.current.name, ref: bases.current.ref })
  }
  if (bases.defaults.length > 0) {
    rows.push({ kind: 'header', label: 'Remote defaults' })
    for (const branch of bases.defaults) {
      rows.push({ kind: 'branch', label: branch.name, ref: branch.ref })
    }
  }
  if (bases.local.length > 0) {
    rows.push({ kind: 'header', label: 'Local branches' })
    for (const branch of bases.local) {
      rows.push({ kind: 'branch', label: branch.name, ref: branch.ref })
    }
  }
  for (const remote of bases.remotes) {
    if (remote.branches.length === 0) continue
    const repository = remote.repository === null ? '' : ` · ${remote.repository}`
    rows.push({ kind: 'header', label: `Remote ${remote.name}${repository}` })
    for (const branch of remote.branches) {
      rows.push({ kind: 'branch', label: branch.name, ref: branch.ref })
    }
  }
  return rows
}

function blockerNotice(blocker: string): string {
  switch (blocker) {
    case 'not-git':
      return 'Not inside a Git checkout'
    case 'read-only':
      return 'This session is read-only'
    case 'outside-writable-root':
      return 'The checkout is outside the writable workspace'
    default:
      return `Worktree blocked: ${blocker}`
  }
}

function wrapLines(text: string, width: number, rows: number): string[] {
  const clean = singleLine(text)
  if (rows <= 0) return []
  const out: string[] = []
  let current = ''
  for (const word of clean.split(' ').filter(word => word !== '')) {
    const candidate = current === '' ? word : `${current} ${word}`
    if (visibleWidth(candidate) <= width) {
      current = candidate
      continue
    }
    if (current !== '') out.push(current)
    current = word
    if (out.length === rows) break
  }
  if (out.length < rows && current !== '') out.push(current)
  if (out.length === 0) out.push('')
  const visible = out.slice(0, rows)
  if (out.length > rows || out.join(' ').length < clean.length) {
    visible[visible.length - 1] = truncateToWidth(`${visible[visible.length - 1]}…`, width, '…')
  }
  return visible.map(line => truncateToWidth(line, width, '…'))
}

function cursorRow(width: number, text: string, selected: boolean, emphasis = false): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const clean = singleLine(text)
  if (safeWidth <= 2) {
    const cut = truncateToWidth(clean, safeWidth, '…')
    return selected ? color.primary(cut) : (emphasis ? color.primary(cut) : color.text(cut))
  }
  const cut = truncateToWidth(clean, safeWidth - 2, '…')
  const prefix = selected ? color.primary('> ') : '  '
  const painted = selected ? color.textStrong(cut) : emphasis ? color.primary(cut) : color.text(cut)
  return `${prefix}${painted}`
}

export class WorktreePanel implements Component, Focusable {
  private readonly controller: WorktreeController
  private readonly requestRender: () => void
  private readonly screen: () => TUI
  private readonly closePanel: () => void
  private readonly baseSearchInput = new Input({ prompt: 'Search: ', placeholder: 'Filter branches…', placeholderStyle: color.textDim })
  private readonly nameInput = new Input({ prompt: '' })
  private maxRows = 22
  private hits: PanelHit[] = []
  private lastRenderWidth = -1
  private pressed: PanelPress | undefined
  private geometryRevision = 0
  private paintedScreen: TUI | undefined
  private paintedGeometryKey = ''
  private focusedFlag = false
  private setupSelectedId: PanelActionId | undefined
  private actionSelectedId: PanelActionId | undefined
  private baseSelection: string | undefined
  private baseScroll = 0
  private lastBaseQuery = ''
  private lastBaseBases: WorktreeBases | undefined
  private lastInputQuery = ''
  private previousPage: WorktreePanelPage | undefined
  private lastControllerDraftName: string | null | undefined
  private lastRenderedViewKey = ''
  /** Selectable row ids actually painted by the last frame. */
  private paintedRowIds: PanelActionId[] = []
  /** Branch refs actually painted by the last Bases frame. */
  private paintedBaseRefs: string[] = []
  private lastBaseListRows = 0

  constructor(options: WorktreePanelOptions) {
    this.controller = options.controller
    this.requestRender = options.requestRender
    this.screen = options.screen
    this.closePanel = options.close
  }

  get focused(): boolean {
    return this.focusedFlag
  }

  set focused(value: boolean) {
    this.focusedFlag = value
    this.baseSearchInput.focused = value
    this.nameInput.focused = value
  }

  setMaxRows(rows: number): void {
    this.maxRows = Math.max(1, Math.floor(rows))
  }

  invalidate(): void {}

  dispose(): void {
    this.pressed = undefined
    this.hits = []
  }

  clearMousePress(): void {
    this.pressed = undefined
  }

  handleInput(data: string): void {
    this.pressed = undefined
    const view = this.controller.panelView()
    if (view === undefined) return
    if (matchesKey(data, 'escape')) {
      if (view.page === 'bases' || view.page === 'name') this.controller.backSubpage()
      else this.closePanel()
      return
    }
    if (view.page === 'bases') {
      if (matchesKey(data, 'down') || matchesKey(data, 'up') || matchesKey(data, 'home') || matchesKey(data, 'end')
        || matchesKey(data, 'pageUp') || matchesKey(data, 'pageDown')) {
        this.moveBaseSelection(view, data)
        return
      }
      if (matchesKey(data, 'enter')) {
        if (view.pending) return
        const ref = this.selectedBaseRef(view)
        if (ref !== undefined) this.controller.selectBase(ref)
        return
      }
      const previousValue = this.baseSearchInput.getValue()
      this.baseSearchInput.handleInput(data)
      const value = this.baseSearchInput.getValue()
      this.lastInputQuery = value
      this.controller.setBaseQuery(value)
      if (value === previousValue) this.requestRender()
      return
    }
    if (view.page === 'name') {
      if (matchesKey(data, 'enter')) {
        if (!view.pending) this.controller.applyName(this.nameInput.getValue())
        return
      }
      this.nameInput.handleInput(data)
      this.requestRender()
      return
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'up')) {
      this.moveRowSelection(view, matchesKey(data, 'down') ? 1 : -1)
      return
    }
    if (matchesKey(data, 'enter')) {
      const selected = this.currentRowSelection(view)
      if (selected !== undefined) this.activate(selected, view)
      return
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'release') return undefined
    if (event.type === 'press' && event.button === 'left') {
      this.pressed = undefined
    }
    const clicked = event.type === 'click' ? this.pressed : undefined
    if (event.type === 'click') this.pressed = undefined
    if (event.type !== 'press' && event.type !== 'click' && event.type !== 'wheel') return undefined
    if (event.button !== 'left' && event.type !== 'wheel') return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    if (event.type === 'wheel') {
      this.pressed = undefined
      const view = this.controller.panelView()
      if (view === undefined || view.page !== 'bases') return undefined
      const delta = event.wheelDelta ?? 0
      if (delta === 0) return undefined
      const rows = branchRowsOf(view.baseBases)
      const step = delta > 0 ? Math.max(1, Math.min(3, Math.abs(delta))) : -Math.max(1, Math.min(3, Math.abs(delta)))
      this.baseScroll = Math.max(0, Math.min(Math.max(0, rows.length - 1), this.baseScroll + step))
      this.requestRender()
      return { handled: true }
    }
    const hit = this.hits[event.y]
    if (hit === undefined) return undefined
    if (event.type === 'press') {
      const view = this.controller.panelView()
      if (view === undefined) return undefined
      const target = this.targetFromHit(hit, event.x)
      if (target === undefined) return undefined
      this.pressed = {
        target,
        row: event.y,
        page: view.page,
        viewKey: this.viewKey(view),
        width: event.width,
        height: event.height,
        geometryRevision: this.geometryRevision,
      }
      return { handled: true }
    }
    const pressed = clicked
    if (pressed === undefined || pressed.geometryRevision !== this.geometryRevision) return undefined
    if (pressed.width !== event.width || pressed.height !== event.height || pressed.row !== event.y) return undefined
    const view = this.controller.panelView()
    if (view === undefined || view.page !== pressed.page || this.viewKey(view) !== pressed.viewKey) return undefined
    const currentHit = this.hits[event.y]
    if (currentHit === undefined || currentHit.kind === 'inert') return undefined
    const target = this.targetFromHit(currentHit, event.x)
    if (target === undefined || JSON.stringify(target) !== JSON.stringify(pressed.target)) return undefined
    if (target.kind === 'input') {
      const input = target.field === 'base-search' ? this.baseSearchInput : this.nameInput
      const result = input.handleMouse({ ...event, type: 'press', y: 0, width: this.lastRenderWidth, height: 1 })
      if (result === undefined) return undefined
      this.requestRender()
      return { handled: true, focus: true }
    }
    if (target.kind === 'action' || target.kind === 'row') {
      if (view.pending && target.id !== 'close' && target.id !== 'back') return undefined
      if (target.kind === 'row' && !this.paintedRowIds.includes(target.id)) return undefined
      this.activate(target.id, view)
      return { handled: true }
    }
    if (target.kind === 'base') {
      if (view.pending) return undefined
      this.controller.selectBase(target.ref)
      return { handled: true }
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
    this.paintedRowIds = []
    this.paintedBaseRefs = []
    const view = this.controller.panelView()
    if (view === undefined) return []
    const viewKey = this.viewKey(view)
    if (viewKey !== this.lastRenderedViewKey) {
      this.lastRenderedViewKey = viewKey
      this.pressed = undefined
    }
    this.syncLocalState(view)
    const lines: string[] = []
    const budget = Math.max(1, this.maxRows)
    const push = (line: string, hit: PanelHit): boolean => {
      if (lines.length >= budget) return false
      lines.push(line)
      this.hits.push(hit)
      return true
    }
    switch (view.page) {
      case 'setup':
        this.renderSetup(safeWidth, view, budget, push)
        break
      case 'bases':
        this.renderBases(safeWidth, view, budget, push)
        break
      case 'name':
        this.renderName(safeWidth, view, budget, push)
        break
      case 'progress':
        this.renderProgress(safeWidth, view, budget, push)
        break
      case 'failed':
        this.renderFailed(safeWidth, view, budget, push)
        break
      case 'stopped':
        this.renderStopped(safeWidth, view, budget, push)
        break
      case 'missing':
        this.renderMissing(safeWidth, view, budget, push)
        break
    }
    this.paintedRowIds = this.hits.flatMap(hit => hit.kind === 'row' ? [hit.id] : [])
    return lines
  }

  private renderSetup(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const rows: RowSpec[] = []
    const leading: DetailLine[] = []
    let preferred: PanelActionId[]
    let hint: string | undefined
    const basesReady = view.basesState === 'ready'
    if (view.state.worktree.request !== null && view.state.worktree.blocker !== null) {
      const blocker = view.state.worktree.blocker
      leading.push({ text: blockerNotice(blocker), tone: 'warning' })
      rows.push({ id: 'disable', text: 'Disable Worktree', emphasis: 'primary' })
      rows.push({ id: 'close', text: 'Close' })
      preferred = ['disable', 'close']
    } else if (!basesReady) {
      const failed = view.basesState === 'failed'
      const placeholder = failed
        ? `Base branches unavailable: ${view.basesError ?? 'Unknown error'}`
        : 'Loading base branches…'
      leading.push({ text: placeholder, tone: failed ? 'error' : 'dim' })
      rows.push({ id: 'retry-read', text: 'Retry read', emphasis: 'primary' })
      if (view.state.worktree.request !== null) {
        rows.push({ id: 'disable', text: 'Disable Worktree' })
      }
      rows.push({ id: 'close', text: 'Close' })
      preferred = view.state.worktree.request !== null
        ? ['retry-read', 'disable', 'close']
        : ['retry-read', 'close']
    } else {
      const baseLabel = view.draftFrom === null ? 'HEAD' : worktreeBranchLabel(view.draftFrom)
      const nameLabel = view.draftName === null ? 'Automatic' : view.draftName
      rows.push({ id: 'open-base', text: `Base  ${baseLabel}` })
      rows.push({ id: 'open-name', text: `Name  ${nameLabel}` })
      const request = view.state.worktree.request
      let primaryId: PanelActionId | undefined
      if (request === null) {
        rows.push({ id: 'enable', text: 'Enable Worktree', emphasis: 'primary' })
        primaryId = 'enable'
      } else if (view.dirty) {
        rows.push({ id: 'apply', text: 'Apply changes', emphasis: 'primary' })
        primaryId = 'apply'
      }
      if (request !== null) rows.push({ id: 'disable', text: 'Disable Worktree' })
      rows.push({ id: 'close', text: 'Close' })
      preferred = primaryId === undefined
        ? ['open-base', 'open-name', 'disable', 'close']
        : [primaryId, 'open-base', 'open-name', 'disable', 'close']
      const prefix = singleLine(view.state.worktree.namePrefix)
      hint = view.state.worktree.blocker === null
        ? `  Automatic when blank (prefix: ${prefix})`
        : `  Prefix: ${prefix}`
    }
    const notice = view.notice !== undefined && singleLine(view.notice.text) !== '' ? view.notice : undefined
    const hasActionBar = budget >= 2
    const bodyBudget = budget - (hasActionBar ? 1 : 0)
    const preferredIds = preferred.filter(id => rows.some(row => row.id === id))
    const reserveNotice = notice !== undefined && bodyBudget >= 2
    let keptIds: PanelActionId[]
    if (reserveNotice) {
      const slots = bodyBudget - 1
      const primaryId = preferredIds[0]
      const ordered = primaryId === undefined
        ? preferredIds
        : [primaryId, ...preferredIds.filter(id => id !== primaryId)]
      keptIds = slots >= rows.length ? rows.map(row => row.id) : ordered.slice(0, slots)
    } else {
      keptIds = bodyBudget >= rows.length
        ? rows.map(row => row.id)
        : preferredIds.slice(0, bodyBudget)
    }
    const keptRows = rows.filter(row => keptIds.includes(row.id))
    let remaining = bodyBudget - keptRows.length - (reserveNotice ? 1 : 0)
    const keptLeading = leading.slice(0, Math.max(0, Math.min(leading.length, remaining)))
    remaining -= keptLeading.length
    const includeHeader = remaining >= 1
    if (includeHeader) remaining -= 1
    const includeHint = hint !== undefined
      && keptRows.some(row => row.id === 'open-name')
      && remaining >= 1
    if (includeHint) remaining -= 1
    this.setupSelectedId = this.pickSelection(
      this.setupSelectedId,
      keptRows.map(row => row.id),
      preferred,
    )
    if (includeHeader) push(color.textStrong(truncateToWidth('Worktree', width, '…')), { kind: 'inert' })
    for (const detail of keptLeading) push(this.detailLine(width, detail), { kind: 'inert' })
    for (const row of keptRows) {
      const selected = row.id === this.setupSelectedId
      push(cursorRow(width, row.text, selected, row.emphasis === 'primary'), { kind: 'row', id: row.id })
      if (includeHint && row.id === 'open-name') {
        push(color.textDim(truncateToWidth(hint!, width, '…')), { kind: 'inert' })
      }
    }
    if (hasActionBar) {
      this.pushActionBar(width, [{ id: 'close', text: 'Esc close', short: 'Esc', priority: 100 }], push)
    }
    if (notice !== undefined && reserveNotice) {
      push(this.noticeLine(width, notice), { kind: 'inert' })
    }
  }

  private renderBases(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const inputLine = this.baseSearchInput.render(width)[0] ?? ''
    this.lastBaseListRows = 0
    if (budget === 1) {
      push(inputLine, { kind: 'input', field: 'base-search' })
      return
    }
    const notice = view.notice !== undefined && singleLine(view.notice.text) !== '' ? view.notice : undefined
    const bodyBudget = budget - 1
    const reserveNotice = notice !== undefined && bodyBudget >= 2
    const remaining = bodyBudget - 1 - (reserveNotice ? 1 : 0)
    const includeHeader = remaining >= 2
    const listRows = Math.max(0, remaining - (includeHeader ? 1 : 0))
    if (includeHeader) push(color.textStrong(truncateToWidth('Worktree', width, '…')), { kind: 'inert' })
    push(inputLine, { kind: 'input', field: 'base-search' })
    const rows = branchRowsOf(view.baseBases)
    const refs = rows.filter((row): row is BaseListRow & { ref: string } => row.kind === 'branch' && row.ref !== undefined)
    if (view.baseBases === undefined || (view.baseLoading && rows.length === 0)) {
      if (listRows > 0) {
        const text = view.baseError === undefined
          ? 'Loading branches…'
          : `Base branches unavailable: ${view.baseError}`
        push(view.baseError === undefined
          ? color.textDim(truncateToWidth(text, width, '…'))
          : color.error(truncateToWidth(singleLine(text), width, '…')), { kind: 'inert' })
      }
    } else if (view.baseError !== undefined && rows.length === 0) {
      if (listRows > 0) {
        push(color.error(truncateToWidth(singleLine(`Base branches unavailable: ${view.baseError}`), width, '…')), { kind: 'inert' })
      }
    } else if (rows.length === 0) {
      if (listRows > 0) {
        push(color.textDim(truncateToWidth('No matching branches', width, '…')), { kind: 'inert' })
      }
    } else {
      if (this.baseSelection !== undefined && !refs.some(row => row.ref === this.baseSelection)) {
        this.baseSelection = undefined
      }
      if (this.baseSelection === undefined && refs.length > 0) this.baseSelection = refs[0]!.ref
      const maxScroll = Math.max(0, rows.length - listRows)
      this.baseScroll = Math.max(0, Math.min(maxScroll, this.baseScroll))
      const visibleRefsOf = (visibleRows: readonly BaseListRow[]): string[] =>
        visibleRows.filter((row): row is BaseListRow & { ref: string } => row.kind === 'branch' && row.ref !== undefined)
          .map(row => row.ref)
      let visible = rows.slice(this.baseScroll, this.baseScroll + listRows)
      let visibleRefs = visibleRefsOf(visible)
      if (this.baseSelection !== undefined && !visibleRefs.includes(this.baseSelection)) {
        if (visibleRefs.length > 0) {
          this.baseSelection = visibleRefs[0]
        } else {
          const firstBranch = rows.findIndex(row => row.kind === 'branch' && row.ref !== undefined)
          if (firstBranch >= 0) {
            this.baseScroll = Math.max(0, Math.min(maxScroll, firstBranch))
            visible = rows.slice(this.baseScroll, this.baseScroll + listRows)
            visibleRefs = visibleRefsOf(visible)
          }
          this.baseSelection = visibleRefs[0]
        }
      }
      this.lastBaseListRows = listRows
      for (const row of visible) {
        if (row.kind === 'header') {
          push(color.textDim(truncateToWidth(singleLine(row.label), width, '…')), { kind: 'inert' })
        } else {
          const selected = row.ref !== undefined && row.ref === this.baseSelection
          push(cursorRow(width, row.label, selected), { kind: 'base', ref: row.ref ?? '' })
          if (row.ref !== undefined) this.paintedBaseRefs.push(row.ref)
        }
      }
    }
    this.pushActionBar(width, this.baseActions(view), push)
    if (notice !== undefined && reserveNotice) push(this.noticeLine(width, notice), { kind: 'inert' })
  }

  private baseActions(view: WorktreePanelView): { id: PanelActionId; text: string; short?: string; priority: number }[] {
    const actions: { id: PanelActionId; text: string; short?: string; priority: number }[] = []
    if (view.baseError !== undefined || view.baseLoading || view.baseBases === undefined) {
      actions.push({ id: 'retry-read', text: 'Retry read', short: 'Retry', priority: 20 })
    }
    actions.push({ id: 'back', text: 'Esc back', short: 'Esc', priority: 100 })
    return actions
  }

  private renderName(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const notice = view.notice !== undefined && singleLine(view.notice.text) !== '' ? view.notice : undefined
    const hasActionBar = budget >= 2
    const bodyBudget = budget - (hasActionBar ? 1 : 0)
    const reserveNotice = notice !== undefined && bodyBudget >= 2
    const remaining = bodyBudget - 1 - (reserveNotice ? 1 : 0)
    const includeHeader = remaining >= 1
    const includeHint = remaining - (includeHeader ? 1 : 0) >= 1
    if (includeHeader) push(color.textStrong(truncateToWidth('Worktree', width, '…')), { kind: 'inert' })
    push(this.nameInput.render(width)[0] ?? '', { kind: 'input', field: 'name' })
    if (includeHint) {
      const prefix = singleLine(view.state.worktree.namePrefix)
      push(color.textDim(truncateToWidth(`Automatic when blank (prefix: ${prefix})`, width, '…')), { kind: 'inert' })
    }
    if (hasActionBar) {
      this.pushActionBar(width, [
        { id: 'apply-name', text: 'Apply [Enter]', short: 'Apply', priority: 20 },
        { id: 'back', text: 'Esc back', short: 'Esc', priority: 100 },
      ], push)
    }
    if (notice !== undefined && reserveNotice) push(this.noticeLine(width, notice), { kind: 'inert' })
  }

  private renderProgress(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const worktree = view.state.worktree
    const actions: RowSpec[] = []
    if (worktree.creation?.held === true) actions.push({ id: 'stop-creation', text: 'Stop Creation', emphasis: 'primary' })
    actions.push({ id: 'close', text: 'Close' })
    const details: DetailLine[] = []
    const creation = worktree.creation
    const restoration = worktree.restoration
    if (creation !== null) {
      details.push({ text: `Phase  ${phaseText(creation.phase)}`, tone: 'text' })
      details.push({ text: `Branch  ${singleLine(creation.branch)}`, tone: 'dim' })
      details.push({ text: `Base  ${worktreeBranchLabel(creation.from)}`, tone: 'dim' })
    } else if (restoration !== null) {
      details.push({ text: `Restoring  ${phaseText(restoration.phase)}`, tone: 'text' })
      if (worktree.created !== null) {
        details.push({ text: `Branch  ${singleLine(worktree.created.branch)}`, tone: 'dim' })
        details.push({ text: `Base  ${worktreeBranchLabel(worktree.created.from)}`, tone: 'dim' })
      }
    }
    this.renderActionsPage(width, view, budget, push, {
      actions,
      details,
      preferred: worktree.creation?.held === true ? 'stop-creation' : 'close',
    })
  }

  private renderFailed(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const worktree = view.state.worktree
    const failure = worktree.failure
    const actions: RowSpec[] = [{ id: 'retry', text: 'Retry', emphasis: 'primary' }]
    if (failure !== null
      && failure.phase === 'fetch'
      && failure.from?.startsWith('refs/remotes/') === true) {
      actions.push({ id: 'retry-no-fetch', text: 'Retry without fetch' })
    }
    if (failure !== null
      && failure.exists
      && worktree.request !== null
      && worktree.request.name !== null) {
      actions.push({ id: 'rename-retry', text: 'Change name & retry' })
    }
    actions.push({ id: 'continue-without-worktree', text: 'Continue without Worktree' })
    actions.push({ id: 'close', text: 'Close' })
    const message = failure === null ? '' : singleLine(failure.message)
    const messageLines = message === '' ? [] : wrapLines(message, Math.max(1, width - 2), budget)
    const details: DetailLine[] = messageLines.map((line, index) => ({
      text: `${index === 0 ? '! ' : '  '}${line}`,
      tone: 'error',
    }))
    this.renderActionsPage(width, view, budget, push, { actions, details, preferred: 'retry' })
  }

  private renderStopped(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const actions: RowSpec[] = [
      { id: 'retry', text: 'Retry', emphasis: 'primary' },
      { id: 'continue-without-worktree', text: 'Continue without Worktree' },
      { id: 'close', text: 'Close' },
    ]
    this.renderActionsPage(width, view, budget, push, { actions, details: [], preferred: 'retry' })
  }

  private renderMissing(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const worktree = view.state.worktree
    const actions: RowSpec[] = [
      { id: 'restore', text: 'Restore Worktree', emphasis: 'primary' },
      { id: 'continue-in-project', text: 'Continue in Project' },
      { id: 'close', text: 'Close' },
    ]
    const details: DetailLine[] = []
    if (worktree.created !== null) {
      details.push({ text: `Branch  ${singleLine(worktree.created.branch)}`, tone: 'dim' })
      if (worktree.created.path !== '') details.push({ text: `Path  ${singleLine(worktree.created.path)}`, tone: 'dim' })
    }
    const branchExists = worktree.missing?.branchExists ?? null
    const status = branchExists === null
      ? 'Branch status unknown'
      : branchExists
        ? 'Branch exists'
        : 'Branch removed - will recreate at base commit'
    details.push({ text: status, tone: 'dim' })
    if (worktree.waiting === 'restoration') details.push({ text: 'Message waiting for worktree', tone: 'dim' })
    this.renderActionsPage(width, view, budget, push, { actions, details, preferred: 'restore' })
  }

  private renderActionsPage(
    width: number,
    view: WorktreePanelView,
    budget: number,
    push: (line: string, hit: PanelHit) => void,
    options: {
      readonly actions: readonly RowSpec[]
      readonly details: readonly DetailLine[]
      readonly preferred: PanelActionId
    },
  ): void {
    const notice = view.notice !== undefined && singleLine(view.notice.text) !== '' ? view.notice : undefined
    const hasActionBar = budget >= 2
    const bodyBudget = budget - (hasActionBar ? 1 : 0)
    const reserveNotice = notice !== undefined && bodyBudget >= 2
    let keptActions: RowSpec[]
    if (reserveNotice) {
      const slots = bodyBudget - 1
      const primary = options.actions.find(action => action.id === options.preferred) ?? options.actions[0]
      const ordered = primary === undefined
        ? options.actions
        : [primary, ...options.actions.filter(action => action.id !== primary.id)]
      keptActions = ordered.slice(0, Math.min(slots, ordered.length))
    } else {
      keptActions = options.actions.slice(0, Math.min(options.actions.length, bodyBudget))
    }
    const visibleIds = keptActions.map(action => action.id)
    this.actionSelectedId = this.pickSelection(
      this.actionSelectedId,
      visibleIds,
      [options.preferred, ...visibleIds],
    )
    let remaining = bodyBudget - keptActions.length - (reserveNotice ? 1 : 0)
    const includeHeader = remaining >= 1
    if (includeHeader) remaining -= 1
    const keptDetails = options.details.slice(0, Math.max(0, remaining))
    if (includeHeader) push(color.textStrong(truncateToWidth('Worktree', width, '…')), { kind: 'inert' })
    for (const detail of keptDetails) push(this.detailLine(width, detail), { kind: 'inert' })
    for (const action of keptActions) {
      push(cursorRow(width, action.text, action.id === this.actionSelectedId, action.emphasis === 'primary'), {
        kind: 'row',
        id: action.id,
      })
    }
    if (hasActionBar) {
      this.pushActionBar(width, [{ id: 'close', text: 'Esc close', short: 'Esc', priority: 100 }], push)
    }
    if (notice !== undefined && reserveNotice) push(this.noticeLine(width, notice), { kind: 'inert' })
  }

  private detailLine(width: number, detail: DetailLine): string {
    const clean = singleLine(detail.text)
    const text = truncateToWidth(clean, width, '…')
    switch (detail.tone) {
      case 'error': return color.error(text)
      case 'warning': return color.warning(text)
      case 'text': return color.text(text)
      case 'dim': return color.textDim(text)
    }
  }

  private pickSelection(
    current: PanelActionId | undefined,
    painted: readonly PanelActionId[],
    preferred: readonly PanelActionId[],
  ): PanelActionId | undefined {
    if (current !== undefined && painted.includes(current)) return current
    return preferred.find(id => painted.includes(id)) ?? painted[0]
  }

  private pushActionBar(
    width: number,
    segments: readonly { id: PanelActionId; text: string; short?: string; priority: number }[],
    push: (line: string, hit: PanelHit) => void,
  ): void {
    const barSegments: ActionBarSegment[] = segments.map(segment => ({
      text: segment.text,
      priority: segment.priority,
      ...(segment.short === undefined ? {} : { short: segment.short }),
    }))
    const layout = layoutActionBarRow(barSegments, width)
    const ranges = layout.spans.map(span => ({
      id: segments[span.inputIndex]!.id,
      start: span.startCol,
      end: span.endCol,
    }))
    const line = layout.text === '' ? '' : color.textDim(layout.text)
    push(line, ranges.length === 0 ? { kind: 'inert' } : { kind: 'action-bar', ranges })
  }

  private noticeLine(width: number, notice: { readonly text: string; readonly kind: 'info' | 'error' }): string {
    const clean = singleLine(notice.text)
    const text = notice.kind === 'error' ? `! ${clean}` : clean
    return notice.kind === 'error'
      ? color.error(truncateToWidth(text, width, '…'))
      : color.textMuted(truncateToWidth(text, width, '…'))
  }

  private syncLocalState(view: WorktreePanelView): void {
    if (view.page !== this.previousPage) {
      if (view.page === 'bases') {
        this.baseSearchInput.setValue(view.baseQuery)
        this.lastInputQuery = view.baseQuery
        this.baseSelection = undefined
        this.baseScroll = 0
        this.lastBaseQuery = view.baseQuery
        this.lastBaseBases = view.baseBases
      }
      if (view.page === 'name') {
        const seeded = singleLine(view.draftName ?? '')
        this.nameInput.setValue(seeded)
        this.lastControllerDraftName = view.draftName
      }
      if (view.page !== 'setup') this.setupSelectedId = undefined
      if (view.page === 'setup') this.actionSelectedId = undefined
      this.previousPage = view.page
    }
    if (view.page === 'bases') {
      if (view.baseQuery !== this.lastInputQuery) {
        this.baseSearchInput.setValue(view.baseQuery)
        this.lastInputQuery = view.baseQuery
      }
      if (view.baseQuery !== this.lastBaseQuery) {
        this.lastBaseQuery = view.baseQuery
        this.baseSelection = undefined
        this.baseScroll = 0
      }
      if (view.baseBases !== this.lastBaseBases) {
        this.lastBaseBases = view.baseBases
        this.baseScroll = 0
        const refs = branchRowsOf(view.baseBases).filter(row => row.kind === 'branch' && row.ref !== undefined)
        this.baseSelection = view.baseQuery === ''
          ? refs[0]?.ref
          : this.baseSelection !== undefined && refs.some(row => row.ref === this.baseSelection)
            ? this.baseSelection
            : refs[0]?.ref
      }
      const refs = branchRowsOf(view.baseBases).filter(row => row.kind === 'branch' && row.ref !== undefined)
      if (this.baseSelection !== undefined && !refs.some(row => row.ref === this.baseSelection)) {
        this.baseSelection = refs[0]?.ref
      }
    }
    if (view.page === 'name') {
      if (view.draftName !== this.lastControllerDraftName) {
        this.nameInput.setValue(singleLine(view.draftName ?? ''))
        this.lastControllerDraftName = view.draftName
      }
    }
  }

  private targetFromHit(hit: PanelHit, x: number): PanelTarget | undefined {
    switch (hit.kind) {
      case 'inert':
        return undefined
      case 'row':
        return { kind: 'row', id: hit.id }
      case 'base':
        return { kind: 'base', ref: hit.ref }
      case 'input':
        return { kind: 'input', field: hit.field }
      case 'action-bar': {
        const range = hit.ranges.find(candidate => x >= candidate.start && x < candidate.end)
        if (range === undefined) return undefined
        return { kind: 'action', id: range.id, start: range.start, end: range.end }
      }
    }
  }

  private viewKey(view: WorktreePanelView): string {
    return JSON.stringify({
      page: view.page,
      pending: view.pending,
      notice: view.notice,
      state: view.state,
      draftFrom: view.draftFrom,
      draftName: view.draftName,
      dirty: view.dirty,
      basesState: view.basesState,
      basesError: view.basesError,
      baseQuery: view.baseQuery,
      baseBases: view.baseBases,
      baseLoading: view.baseLoading,
      baseError: view.baseError,
      renameRetry: view.renameRetry,
    })
  }

  private currentRowSelection(view: WorktreePanelView): PanelActionId | undefined {
    if (view.page === 'bases' || view.page === 'name') return undefined
    const selected = view.page === 'setup' ? this.setupSelectedId : this.actionSelectedId
    return selected !== undefined && this.paintedRowIds.includes(selected) ? selected : undefined
  }

  private moveRowSelection(view: WorktreePanelView, delta: number): void {
    const ids = this.paintedRowIds
    if (ids.length === 0) return
    const current = view.page === 'setup' ? this.setupSelectedId : this.actionSelectedId
    const index = current === undefined ? -1 : ids.indexOf(current)
    const next = Math.max(0, Math.min(ids.length - 1, (index === -1 ? 0 : index) + delta))
    if (view.page === 'setup') this.setupSelectedId = ids[next]
    else this.actionSelectedId = ids[next]
    this.requestRender()
  }

  private selectedBaseRef(view: WorktreePanelView): string | undefined {
    void view
    if (this.paintedBaseRefs.length === 0) return undefined
    if (this.baseSelection !== undefined && this.paintedBaseRefs.includes(this.baseSelection)) return this.baseSelection
    return this.paintedBaseRefs[0]
  }

  private moveBaseSelection(view: WorktreePanelView, data: string): void {
    if (this.paintedBaseRefs.length === 0) return
    const rows = branchRowsOf(view.baseBases)
    const selectableIndices = rows
      .map((row, index) => row.kind === 'branch' && row.ref !== undefined ? index : -1)
      .filter(index => index >= 0)
    if (selectableIndices.length === 0) return
    const currentRef = this.selectedBaseRef(view)
    let position = selectableIndices.findIndex(index => rows[index]!.ref === currentRef)
    if (position === -1) position = 0
    if (matchesKey(data, 'down')) position = Math.min(selectableIndices.length - 1, position + 1)
    else if (matchesKey(data, 'up')) position = Math.max(0, position - 1)
    else if (matchesKey(data, 'home')) position = 0
    else if (matchesKey(data, 'end')) position = selectableIndices.length - 1
    else if (matchesKey(data, 'pageDown')) position = Math.min(selectableIndices.length - 1, position + 5)
    else if (matchesKey(data, 'pageUp')) position = Math.max(0, position - 5)
    const rowIndex = selectableIndices[position]!
    this.baseSelection = rows[rowIndex]!.ref
    const visibleRows = Math.max(1, this.lastBaseListRows)
    if (rowIndex < this.baseScroll) this.baseScroll = rowIndex
    else if (rowIndex >= this.baseScroll + visibleRows) this.baseScroll = rowIndex - visibleRows + 1
    this.requestRender()
  }

  private activate(id: PanelActionId, view: WorktreePanelView): void {
    if (view.pending && id !== 'close' && id !== 'back') return
    switch (id) {
      case 'open-base':
        this.controller.openBasePage()
        return
      case 'open-name':
        this.controller.openNamePage(false)
        return
      case 'enable':
      case 'apply':
        this.controller.enableOrApply()
        return
      case 'disable':
        this.controller.disableWorktree()
        return
      case 'close':
        this.controller.closeOverlay()
        return
      case 'retry-read':
        if (view.page === 'bases') this.controller.retryBaseRead()
        else this.controller.retrySetupBases()
        return
      case 'back':
        this.controller.backSubpage()
        return
      case 'apply-name':
        this.controller.applyName(this.nameInput.getValue())
        return
      case 'retry':
        this.controller.retryWorktree(true)
        return
      case 'retry-no-fetch':
        this.controller.retryWorktree(false)
        return
      case 'rename-retry':
        this.controller.openNamePage(true)
        return
      case 'continue-without-worktree':
        this.controller.cancelWorktree()
        return
      case 'stop-creation':
        this.controller.stopCreation()
        return
      case 'restore':
        this.controller.restoreWorktree()
        return
      case 'continue-in-project':
        this.controller.continueInProject()
        return
    }
  }
}

function phaseText(phase: 'fetch' | 'prepare' | 'checkout'): string {
  switch (phase) {
    case 'fetch':
      return 'Fetching'
    case 'prepare':
      return 'Preparing'
    case 'checkout':
      return 'Checking out'
  }
}
