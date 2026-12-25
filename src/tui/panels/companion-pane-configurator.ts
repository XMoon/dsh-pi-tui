/**
 * The `/settings → Input & Terminal → Companion pane…` Detail page.
 *
 * It is one Detail TENANT inside the existing Settings Workspace lease: the
 * root owns the screen, the Categories/Rows panes, the physical last-row
 * Action Bar and the Esc target; this page owns only its body cells and the
 * transient edit/commit presentation state. Every persisted value is read
 * through the injected document closure and every write goes through the
 * command layer's existing `commitPersistedOnlyField` transaction.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/companion-pane-configurator
 */

import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import {
  COMPANION_HOST_SETTINGS,
  COMPANION_OPEN_MODES,
  isPanelSplitEnabled,
  parseCompanionSettings,
  serializeDisabledPanels,
  type CompanionHostSetting,
  type CompanionSettings,
} from '../../app/companion/settings.ts'
import type {
  CompanionPanelDescriptor,
  CompanionPaneSettingsPort,
} from '../../app/companion/panel-registry.ts'
import type { TuiSettingsDoc } from '../../runtime/config-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import { paintActionSpan } from '../presentation/action-ink.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'
import type {
  EmbeddedSpecialistPage,
  SettingsWorkspaceCommitOutcome,
  SpecialistParentLeaveTarget,
} from './settings-workspace-panel.ts'

export const COMPANION_PANE_PAGE_TITLE = 'Companion pane'

export type CompanionPaneField =
  | 'companion-open-mode'
  | 'companion-host'
  | 'companion-min-columns'
  | 'companion-split-percent'
  | 'companion-disabled-panels'

export interface CompanionPaneConfiguratorPageIntents {
  readonly companion: CompanionPaneSettingsPort
  /** The live settings document read (undefined when unavailable/unreadable). */
  readonly readDocument: () => TuiSettingsDoc | undefined
  /** The validated transaction writer owned by the command layer. */
  readonly commit: (field: CompanionPaneField, value: string) => Promise<SettingsWorkspaceCommitOutcome>
  readonly runOwned: (
    label: string,
    task: () => Promise<void>,
    onError?: (error: unknown) => void,
  ) => void
  readonly requestRender: () => void
  readonly done: () => void
  /** Ask the Settings root to refresh the L1 row summary after a settlement. */
  readonly onAuthoritativeChange: () => void
}

type InlineEditField = 'companion-min-columns' | 'companion-split-percent'

type BodyAction =
  | 'cycle-open-mode'
  | 'cycle-host'
  | 'edit-min'
  | 'edit-split'
  | 'step-min-down'
  | 'step-min-up'
  | 'step-split-down'
  | 'step-split-up'
  | `toggle-panel:${string}`
  | `remove-stale:${string}`

interface BodyTarget {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly action: BodyAction
}

interface LineTarget {
  readonly action: BodyAction
  readonly startCol: number
  readonly endCol: number
}

interface ContentLine {
  readonly text: string
  readonly rowId?: string
  readonly targets?: readonly LineTarget[]
}

interface PagePaint {
  readonly width: number
  readonly rows: number
  readonly identity: string
  readonly targets: readonly BodyTarget[]
  readonly scrollStart: number
  readonly scrollEnd: number
  readonly maxOffset: number
}

interface InlineEdit {
  readonly field: InlineEditField
  readonly buffer: string
}

type BarSegment = ActionBarSegment & { readonly action?: 'enable-all' | 'disable-all'; readonly escape?: boolean }

const LABEL_COLUMN = 14
const INDENT = '  '

function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const line = truncateToWidth(text, Math.max(0, width), '…', false)
  return line + ' '.repeat(Math.max(0, width - visibleWidth(line)))
}

function padRight(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - visibleWidth(text)))
}

function outcomeWord(outcome: SettingsWorkspaceCommitOutcome['outcome']): { readonly word: string; readonly ink: (text: string) => string } {
  switch (outcome) {
    case 'verified': return { word: 'Saved', ink: color.success }
    case 'unverified': return { word: 'Unverified', ink: color.warning }
    case 'not-saved': return { word: 'Not saved', ink: color.error }
    case 'indeterminate': return { word: 'Outcome unknown', ink: color.warning }
  }
}

export class CompanionPaneConfiguratorPage implements EmbeddedSpecialistPage {
  readonly title: string = COMPANION_PANE_PAGE_TITLE
  private readonly intents: CompanionPaneConfiguratorPageIntents
  private _focused = false
  private disposed = false
  private rowGrant = 8
  private revision = 0
  private catalogEpoch = 0
  private selectedId = 'open-mode'
  private scrollOffset = 0
  private revealSelection = true
  private inlineEdit: InlineEdit | undefined
  private inlineError: string | undefined
  private savingInFlight = false
  private outcome: SettingsWorkspaceCommitOutcome | undefined
  private awaitingPaint = true
  private paint: PagePaint | undefined
  private pressed: { readonly paint: PagePaint; readonly target: BodyTarget } | undefined
  private escapeSpan: { readonly startCol: number; readonly endCol: number } | undefined
  private barSpans: readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[] = []
  private readonly unsubscribeProbe: () => void
  private readonly unsubscribeCatalog: () => void

  constructor(intents: CompanionPaneConfiguratorPageIntents) {
    this.intents = intents
    this.unsubscribeProbe = intents.companion.subscribeProbeChange(() => { this.onProbeChanged() })
    this.unsubscribeCatalog = intents.companion.catalog.subscribe(() => { this.onCatalogChanged() })
    this.maybeWarmProbeOnMount()
  }

  get focused(): boolean { return this._focused }
  set focused(value: boolean) {
    if (value === this._focused) return
    this._focused = value
    this.revoke()
  }

  setMaxRows(rows: number): void {
    const next = Math.max(1, Math.floor(rows))
    if (next === this.rowGrant) return
    this.rowGrant = next
    this.revealSelection = true
    this.revoke()
  }

  grantAwaitingPaint(): boolean { return this.awaitingPaint }

  pointerFrameCurrent(): boolean {
    return !this.awaitingPaint && this.paint !== undefined && this.paint.identity === this.gestureIdentity()
  }

  paintedEscapeSpan(): { readonly startCol: number; readonly endCol: number } | undefined {
    return this.escapeSpan
  }

  paintedBarSpans(): readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[] {
    return this.barSpans
  }

  gestureIdentity(): string {
    const edit = this.inlineEdit === undefined ? '' : `${this.inlineEdit.field}:${this.inlineEdit.buffer}`
    return `${this.revision}|${this._focused ? 'focused' : 'passive'}|${this.selectedId}`
      + `|${edit}|${this.savingInFlight ? 'saving' : 'browse'}|${this.catalogEpoch}`
  }

  requestParentLeave(_target: SpecialistParentLeaveTarget, _leave: () => void): 'allow' | 'refuse' {
    if (this.disposed) return 'refuse'
    if (this.savingInFlight || this.inlineEdit !== undefined) return 'refuse'
    return 'allow'
  }

  blocksParentNavigation(): boolean {
    return this.disposed || this.savingInFlight || this.inlineEdit !== undefined
  }

  cancelPointer(): void {
    this.pressed = undefined
  }

  invalidate(): void {}

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.revoke()
    this.paint = undefined
    this.unsubscribeProbe()
    this.unsubscribeCatalog()
  }

  activateBarSpan(id: string): void {
    if (this.disposed || this.savingInFlight || this.awaitingPaint) return
    if (this.paint?.identity !== this.gestureIdentity()) return
    if (this.inlineEdit !== undefined) return
    if (!this.barSpans.some(span => span.id === id)) return
    if (id === 'enable-all') this.enableAll()
    else if (id === 'disable-all') this.disableAll()
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const pressed = this.pressed
    if (event.type === 'press' || event.type === 'wheel') this.pressed = undefined
    const paint = this.paint
    const sizeOnlyDuplicate = event.type === 'click' && paint !== undefined
      && event.width === paint.width && event.height !== paint.rows && event.height !== paint.rows - 1
    if (this.disposed || this.savingInFlight || this.awaitingPaint || paint === undefined
      || paint.identity !== this.gestureIdentity()
      || event.width !== paint.width || (event.height !== paint.rows && event.height !== paint.rows - 1)
      || event.y < 0 || event.y >= paint.rows - 1) {
      if (event.type === 'click' && !sizeOnlyDuplicate) this.pressed = undefined
      return undefined
    }
    if (event.type === 'wheel') {
      if (!event.wheelDelta || event.y < paint.scrollStart || event.y >= paint.scrollEnd) return undefined
      this.scrollBy(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true }
    }
    if (this.inlineEdit !== undefined) {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    const target = paint.targets.find(candidate => candidate.row === event.y
      && event.x >= candidate.startCol && event.x < candidate.endCol)
    if (target === undefined || event.button !== 'left') {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    if (event.type === 'press') {
      this.pressed = { paint, target }
      return { handled: true }
    }
    if (event.type !== 'click' || pressed === undefined
      || pressed.paint.identity !== paint.identity
      || pressed.paint.width !== paint.width || pressed.paint.rows !== paint.rows
      || pressed.target.row !== target.row
      || pressed.target.startCol !== target.startCol || pressed.target.endCol !== target.endCol
      || pressed.target.action !== target.action) {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    this.pressed = undefined
    this.activateBodyAction(target.action)
    return { handled: true }
  }

  handleInput(data: string): void {
    if (this.disposed) return
    this.revision += 1
    this.pressed = undefined
    if (this.savingInFlight) return
    if (this.inlineEdit !== undefined) {
      this.handleInlineEditInput(data)
      return
    }
    if (matchesKey(data, 'escape')) {
      this.intents.done()
      return
    }
    if (data === 'a' || data === 'A') {
      this.enableAll()
      return
    }
    if (data === 'n' || data === 'N') {
      this.disableAll()
      return
    }
    if (matchesKey(data, 'up')) { this.moveSelection(-1); return }
    if (matchesKey(data, 'down')) { this.moveSelection(1); return }
    if (matchesKey(data, 'pageUp')) { this.scrollBy(-Math.max(1, this.rowGrant - 2)); return }
    if (matchesKey(data, 'pageDown')) { this.scrollBy(Math.max(1, this.rowGrant - 2)); return }
    if (matchesKey(data, 'home')) { this.scrollBy(-Number.MAX_SAFE_INTEGER); return }
    if (matchesKey(data, 'end')) { this.scrollBy(Number.MAX_SAFE_INTEGER); return }
    const selected = this.selectedId
    if (matchesKey(data, 'enter')) {
      this.activateSelected(selected)
      return
    }
    if (matchesKey(data, 'left')) {
      this.stepSelected(selected, -1)
      return
    }
    if (matchesKey(data, 'right')) {
      this.stepSelected(selected, 1)
      return
    }
    if (matchesKey(data, 'space')) {
      if (selected.startsWith('panel:')) this.togglePanel(selected.slice('panel:'.length))
      else if (selected.startsWith('stale:')) this.removeStale(selected.slice('stale:'.length))
    }
  }

  render(width: number): string[] {
    if (this.disposed) return [fit('', width)]
    const doc = this.intents.readDocument()
    const settings = parseCompanionSettings(doc)
    const available = this.intents.companion.isAvailable()
    const probe = this.intents.companion.probeStatus()
    const catalog = this.intents.companion.catalog.list()
    const stale = [...settings.disabledPanels]
      .filter(id => id.startsWith('ext:') && !catalog.some(panel => panel.panelId === id))
      .sort()
    this.ensureSelection(catalog, stale)
    const bodyRows = Math.max(0, this.rowGrant - 1)
    const content = this.buildContent({ settings, available, probe, catalog, stale }, width)
    const maxOffset = Math.max(0, content.length - bodyRows)
    let offset = Math.min(Math.max(0, this.scrollOffset), maxOffset)
    if (this.revealSelection && bodyRows > 0) {
      const indexes: number[] = []
      content.forEach((line, index) => { if (line.rowId === this.selectedId) indexes.push(index) })
      if (indexes.length > 0) {
        const start = indexes[0]!
        const end = indexes[indexes.length - 1]!
        if (start < offset) offset = start
        if (end >= offset + bodyRows) offset = end - bodyRows + 1
        if (start < offset) offset = start
        offset = Math.min(Math.max(0, offset), maxOffset)
      }
    }
    this.scrollOffset = offset
    this.revealSelection = false
    const lines: string[] = []
    const targets: BodyTarget[] = []
    this.escapeSpan = undefined
    this.barSpans = []
    for (let index = 0; index < bodyRows; index += 1) {
      const line = content[offset + index]
      lines.push(fit(line?.text ?? '', width))
      if (line?.targets !== undefined && this.inlineEdit === undefined && !this.savingInFlight) {
        for (const target of line.targets) {
          if (target.startCol >= width) continue
          const endCol = Math.min(target.endCol, width)
          if (endCol > target.startCol) targets.push({ row: index, startCol: target.startCol, endCol, action: target.action })
        }
      }
    }
    while (lines.length < bodyRows) lines.push(fit('', width))
    const bar = this.renderBar(width)
    lines.push(bar.text)
    this.escapeSpan = bar.escapeSpan
    this.barSpans = bar.spans
    this.paint = {
      width,
      rows: this.rowGrant,
      identity: this.gestureIdentity(),
      targets,
      scrollStart: 0,
      scrollEnd: bodyRows,
      maxOffset,
    }
    this.awaitingPaint = false
    return lines
  }

  // ── state helpers ────────────────────────────────────────────────────────

  private revoke(): void {
    this.revision += 1
    this.awaitingPaint = true
    this.paint = undefined
    this.pressed = undefined
    this.escapeSpan = undefined
    this.barSpans = []
  }

  private changed(): void {
    if (this.disposed) return
    this.revoke()
    this.intents.requestRender()
  }

  private onProbeChanged(): void {
    if (this.disposed) return
    this.changed()
  }

  private onCatalogChanged(): void {
    if (this.disposed) return
    this.catalogEpoch += 1
    this.changed()
  }

  private maybeWarmProbeOnMount(): void {
    if (!this.intents.companion.isAvailable()) return
    if (this.intents.companion.probeStatus().state !== 'idle') return
    this.intents.runOwned('companion pane host probe', async () => {
      if (this.disposed) return
      await this.intents.companion.warmProbe()
    })
  }

  private selectableIds(catalog: readonly CompanionPanelDescriptor[], stale: readonly string[]): string[] {
    return [
      'open-mode',
      'pane-host',
      'min-columns',
      'split-percent',
      ...catalog.map(panel => `panel:${panel.panelId}`),
      ...stale.map(id => `stale:${id}`),
    ]
  }

  private ensureSelection(catalog: readonly CompanionPanelDescriptor[], stale: readonly string[]): void {
    const ids = this.selectableIds(catalog, stale)
    if (ids.includes(this.selectedId)) return
    this.selectedId = ids[0] ?? 'open-mode'
    this.revealSelection = true
  }

  private moveSelection(delta: number): void {
    const doc = this.intents.readDocument()
    const settings = parseCompanionSettings(doc)
    const catalog = this.intents.companion.catalog.list()
    const stale = [...settings.disabledPanels]
      .filter(id => id.startsWith('ext:') && !catalog.some(panel => panel.panelId === id))
      .sort()
    const ids = this.selectableIds(catalog, stale)
    if (ids.length === 0) return
    const current = ids.indexOf(this.selectedId)
    const nextIndex = current < 0 ? 0 : (current + delta + ids.length) % ids.length
    const next = ids[nextIndex]!
    if (next === this.selectedId) return
    this.selectedId = next
    this.revealSelection = true
    this.changed()
  }

  private scrollBy(delta: number): void {
    const max = this.paint?.maxOffset ?? 0
    const next = Math.min(Math.max(0, this.scrollOffset + delta), max)
    if (next === this.scrollOffset) return
    this.scrollOffset = next
    this.revealSelection = false
    this.changed()
  }

  // ── actions ──────────────────────────────────────────────────────────────

  private activateSelected(id: string): void {
    if (id === 'open-mode') this.cycleOpenMode(1)
    else if (id === 'pane-host') this.cycleHost(1)
    else if (id === 'min-columns') this.beginInlineEdit('companion-min-columns')
    else if (id === 'split-percent') this.beginInlineEdit('companion-split-percent')
    else if (id.startsWith('panel:')) this.togglePanel(id.slice('panel:'.length))
    else if (id.startsWith('stale:')) this.removeStale(id.slice('stale:'.length))
  }

  private stepSelected(id: string, direction: 1 | -1): void {
    if (id === 'open-mode') this.cycleOpenMode(direction)
    else if (id === 'pane-host') this.cycleHost(direction)
    else if (id === 'min-columns') this.stepNumber('companion-min-columns', direction * 10)
    else if (id === 'split-percent') this.stepNumber('companion-split-percent', direction * 5)
  }

  private activateBodyAction(action: BodyAction): void {
    if (action === 'cycle-open-mode') { this.selectedId = 'open-mode'; this.cycleOpenMode(1); return }
    if (action === 'cycle-host') { this.selectedId = 'pane-host'; this.cycleHost(1); return }
    if (action === 'edit-min') { this.selectedId = 'min-columns'; this.beginInlineEdit('companion-min-columns'); return }
    if (action === 'edit-split') { this.selectedId = 'split-percent'; this.beginInlineEdit('companion-split-percent'); return }
    if (action === 'step-min-down') { this.selectedId = 'min-columns'; this.stepNumber('companion-min-columns', -10); return }
    if (action === 'step-min-up') { this.selectedId = 'min-columns'; this.stepNumber('companion-min-columns', 10); return }
    if (action === 'step-split-down') { this.selectedId = 'split-percent'; this.stepNumber('companion-split-percent', -5); return }
    if (action === 'step-split-up') { this.selectedId = 'split-percent'; this.stepNumber('companion-split-percent', 5); return }
    if (action.startsWith('toggle-panel:')) {
      const panelId = action.slice('toggle-panel:'.length)
      this.selectedId = `panel:${panelId}`
      this.togglePanel(panelId)
      return
    }
    if (action.startsWith('remove-stale:')) {
      const panelId = action.slice('remove-stale:'.length)
      this.selectedId = `stale:${panelId}`
      this.removeStale(panelId)
    }
  }

  private cycleOpenMode(direction: 1 | -1): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    const index = COMPANION_OPEN_MODES.indexOf(settings.openMode)
    const next = COMPANION_OPEN_MODES[(index + direction + COMPANION_OPEN_MODES.length) % COMPANION_OPEN_MODES.length]!
    this.dispatchCommit('companion-open-mode', next)
  }

  private cycleHost(direction: 1 | -1): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    const index = (COMPANION_HOST_SETTINGS as readonly CompanionHostSetting[]).indexOf(settings.host)
    const next = COMPANION_HOST_SETTINGS[(index + direction + COMPANION_HOST_SETTINGS.length) % COMPANION_HOST_SETTINGS.length]!
    this.dispatchCommit('companion-host', next)
  }

  private stepNumber(field: InlineEditField, delta: number): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    const min = field === 'companion-min-columns' ? 80 : 25
    const max = field === 'companion-min-columns' ? 300 : 65
    const current = field === 'companion-min-columns' ? settings.minColumns : settings.splitPercent
    const next = Math.min(Math.max(current + delta, min), max)
    if (next === current) return
    this.dispatchCommit(field, String(next))
  }

  private beginInlineEdit(field: InlineEditField): void {
    if (this.disposed || this.savingInFlight || this.inlineEdit !== undefined) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    this.inlineEdit = {
      field,
      buffer: String(field === 'companion-min-columns' ? settings.minColumns : settings.splitPercent),
    }
    this.inlineError = undefined
    this.revealSelection = true
    this.changed()
  }

  private cancelInlineEdit(): void {
    if (this.inlineEdit === undefined) return
    this.inlineEdit = undefined
    this.inlineError = undefined
    this.changed()
  }

  private handleInlineEditInput(data: string): void {
    const edit = this.inlineEdit
    if (edit === undefined) return
    if (matchesKey(data, 'escape')) { this.cancelInlineEdit(); return }
    if (matchesKey(data, 'enter')) { this.submitInlineEdit(); return }
    if (matchesKey(data, 'backspace')) {
      if (edit.buffer.length === 0) return
      this.inlineEdit = { field: edit.field, buffer: edit.buffer.slice(0, -1) }
      this.inlineError = undefined
      this.changed()
      return
    }
    if (/^\d$/u.test(data)) {
      if (edit.buffer.length >= 6) return
      this.inlineEdit = { field: edit.field, buffer: `${edit.buffer}${data}` }
      this.inlineError = undefined
      this.changed()
    }
  }

  private submitInlineEdit(): void {
    const edit = this.inlineEdit
    if (edit === undefined || this.disposed || this.savingInFlight) return
    const raw = edit.buffer.trim()
    const min = edit.field === 'companion-min-columns' ? 80 : 25
    const max = edit.field === 'companion-min-columns' ? 300 : 65
    if (!/^\d+$/u.test(raw)) {
      this.inlineError = `Enter a whole number from ${min} to ${max}.`
      this.changed()
      return
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < min || value > max) {
      this.inlineError = `Enter a whole number from ${min} to ${max}.`
      this.changed()
      return
    }
    this.inlineEdit = undefined
    this.inlineError = undefined
    this.dispatchCommit(edit.field, String(value))
  }

  private togglePanel(panelId: string): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    const next = new Set(settings.disabledPanels)
    if (next.has(panelId)) next.delete(panelId)
    else next.add(panelId)
    this.commitDisabledPanels(next)
  }

  private enableAll(): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    const next = new Set(settings.disabledPanels)
    for (const panel of this.intents.companion.catalog.list()) next.delete(panel.panelId)
    this.commitDisabledPanels(next)
  }

  private disableAll(): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    const next = new Set(settings.disabledPanels)
    for (const panel of this.intents.companion.catalog.list()) next.add(panel.panelId)
    this.commitDisabledPanels(next)
  }

  private removeStale(panelId: string): void {
    if (this.disposed || this.savingInFlight) return
    const settings = parseCompanionSettings(this.intents.readDocument())
    if (!settings.disabledPanels.has(panelId)) return
    const next = new Set(settings.disabledPanels)
    next.delete(panelId)
    this.commitDisabledPanels(next)
  }

  private commitDisabledPanels(nextIds: ReadonlySet<string>): void {
    let serialized: string
    try {
      serialized = serializeDisabledPanels(nextIds)
    } catch (error) {
      this.outcome = { outcome: 'not-saved', reason: safeErrorMessage(error) }
      this.changed()
      return
    }
    this.dispatchCommit('companion-disabled-panels', serialized)
  }

  private dispatchCommit(field: CompanionPaneField, value: string): void {
    if (this.disposed || this.savingInFlight) return
    this.savingInFlight = true
    this.outcome = undefined
    this.changed()
    this.intents.runOwned('companion pane settings commit', async () => {
      const result = await this.intents.commit(field, value)
      this.settleCommit(field, value, result)
    }, (error) => {
      if (this.disposed) return
      this.savingInFlight = false
      this.outcome = { outcome: 'indeterminate', reason: safeErrorMessage(error) }
      this.changed()
    })
  }

  private settleCommit(field: CompanionPaneField, value: string, outcome: SettingsWorkspaceCommitOutcome): void {
    if (this.disposed) return
    this.savingInFlight = false
    this.outcome = outcome
    this.changed()
    if (outcome.outcome === 'verified' || outcome.outcome === 'unverified') {
      this.intents.onAuthoritativeChange()
    }
    if (this.disposed) return
    if (field === 'companion-host' && outcome.outcome === 'verified' && this.intents.companion.isAvailable()) {
      const nextHost = value as CompanionHostSetting
      this.intents.runOwned('companion pane host probe', async () => {
        if (this.disposed) return
        await this.intents.companion.warmProbe(nextHost)
      })
    }
    this.intents.requestRender()
  }

  // ── projection ───────────────────────────────────────────────────────────

  private buildContent(
    context: {
      readonly settings: CompanionSettings
      readonly available: boolean
      readonly probe: ReturnType<CompanionPaneSettingsPort['probeStatus']>
      readonly catalog: readonly CompanionPanelDescriptor[]
      readonly stale: readonly string[]
    },
    width: number,
  ): ContentLine[] {
    const { settings, available, probe, catalog, stale } = context
    const lines: ContentLine[] = []
    const notice = (text: string): void => {
      const room = Math.max(1, width - 2)
      const wrapped = wrapTextWithAnsi(text, room)
      wrapped.forEach((line, index) => {
        lines.push({ text: color.textMuted(`${index === 0 ? 'ℹ ' : '  '}${line}`) })
      })
    }
    if (settings.openMode === 'fullscreen') {
      notice('Global Open Mode is fullscreen; per-panel toggles are inactive until switched to auto or split.')
    }
    if (!available) {
      notice('Companion pane is unavailable in this session; stored preferences remain editable.')
    }
    lines.push({ text: color.textDim('Global Companion Settings') })
    lines.push(...this.globalRowLines('open-mode', 'Open Mode', settings.openMode, 'cycle-open-mode', width))
    const probeFact = probe.state === 'probing'
      ? 'probing…'
      : probe.state === 'ready'
        ? `detected: ${probe.hostId ?? 'unknown'}`
        : probe.state === 'unavailable' ? 'unavailable' : 'not probed'
    lines.push(...this.globalRowLines('pane-host', 'Pane Host', settings.host, 'cycle-host', width, probeFact))
    const editingMin = this.inlineEdit?.field === 'companion-min-columns'
    const editingSplit = this.inlineEdit?.field === 'companion-split-percent'
    lines.push(...this.globalRowLines(
      'min-columns',
      'Min Columns',
      editingMin ? `${this.inlineEdit!.buffer}_` : String(settings.minColumns),
      editingMin ? undefined : 'edit-min',
      width,
      undefined,
      editingMin ? undefined : { down: 'step-min-down', up: 'step-min-up' },
    ))
    lines.push(...this.globalRowLines(
      'split-percent',
      'Split Width %',
      editingSplit ? `${this.inlineEdit!.buffer}_` : String(settings.splitPercent),
      editingSplit ? undefined : 'edit-split',
      width,
      undefined,
      editingSplit ? undefined : { down: 'step-split-down', up: 'step-split-up' },
    ))
    lines.push({ text: color.textDim('Panels') })
    for (const panel of catalog) {
      lines.push(...this.panelLines(panel, settings, width))
    }
    if (stale.length > 0) {
      lines.push({ text: color.textDim('Unavailable (unloaded plugin)') })
      for (const id of stale) lines.push(...this.staleLines(id, width))
    }
    if (this.savingInFlight) {
      lines.push({ text: color.textMuted('Saving…') })
    } else if (this.inlineEdit !== undefined && this.inlineError !== undefined) {
      lines.push({ text: color.error(this.inlineError) })
    } else if (this.outcome !== undefined) {
      const { word, ink } = outcomeWord(this.outcome.outcome)
      const reason = this.outcome.reason === undefined ? '' : sanitizedPhysicalLine(this.outcome.reason)
      const room = Math.max(0, width - visibleWidth(word) - 2)
      const reasonPart = reason === '' || room === 0 ? '' : `: ${truncateToWidth(reason, room, '…', false)}`
      lines.push({ text: `${ink(word)}${reasonPart === '' ? '' : color.textMuted(reasonPart)}` })
    }
    return lines
  }

  private globalRowLines(
    rowId: string,
    label: string,
    value: string,
    action: BodyAction | undefined,
    width: number,
    inlineFact?: string,
    steppers?: { readonly down: BodyAction; readonly up: BodyAction },
  ): ContentLine[] {
    const selected = this.selectedId === rowId
    const markerPlain = selected ? '> ' : '  '
    const marker = selected ? color.primary('> ') : '  '
    const labelPlain = padRight(label, LABEL_COLUMN)
    const labelPainted = selected ? color.textStrong(labelPlain) : color.text(labelPlain)
    const prefixPlain = `${markerPlain}${labelPlain} `
    const prefixPainted = `${marker}${labelPainted} `
    const valuePlain = sanitizedPhysicalLine(value)
    const editingThisRow = (this.inlineEdit?.field === 'companion-min-columns' && rowId === 'min-columns')
      || (this.inlineEdit?.field === 'companion-split-percent' && rowId === 'split-percent')
    const paintedValue = editingThisRow
      ? color.primary(valuePlain)
      : color.text(valuePlain)
    const suffixPlain = inlineFact === undefined ? '' : ` · ${sanitizedPhysicalLine(inlineFact)}`
    const preferred = `${prefixPlain}${valuePlain}${suffixPlain}`
    if (visibleWidth(preferred) > width) {
      // At widths below the 44-column floor the row splits into a label line
      // and an indented value line instead of overflowing or going negative.
      const labelLineText = `${marker}${selected ? color.textStrong(label) : color.text(label)}`
      const result: ContentLine[] = [{
        text: labelLineText,
        rowId,
        ...(action === undefined ? {} : {
          targets: [{
            action,
            startCol: 0,
            endCol: Math.min(width, 2 + visibleWidth(label)),
          }],
        }),
      }]
      const valueRoom = Math.max(1, width - INDENT.length)
      const valueText = truncateToWidth(valuePlain, valueRoom, '…', false)
      const target: LineTarget | undefined = action === undefined
        ? undefined
        : { action, startCol: INDENT.length, endCol: Math.min(width, INDENT.length + visibleWidth(valueText)) }
      result.push({
        text: `${INDENT}${paintedValue}${suffixPlain === '' ? '' : color.textDim(suffixPlain)}`,
        ...(target === undefined ? {} : { targets: [target] }),
      })
      if (steppers !== undefined) {
        const stepLine = this.stepperLine(steppers, width)
        if (stepLine !== undefined) result.push(stepLine)
      }
      return result
    }
    const valueEndCol = visibleWidth(prefixPlain) + visibleWidth(valuePlain)
    let col = valueEndCol
    let text = `${prefixPainted}${paintedValue}`
    if (suffixPlain !== '') {
      text += color.textDim(suffixPlain)
      col += visibleWidth(suffixPlain)
    }
    const targets: LineTarget[] = []
    if (action !== undefined && width > 0) {
      targets.push({
        action,
        startCol: 0,
        endCol: Math.min(width, valueEndCol),
      })
    }
    if (steppers !== undefined) {
      const reduced = this.appendSteppers(text, col, steppers, width)
      if (reduced !== undefined) {
        text = reduced.text
        targets.push(...reduced.targets)
      }
    }
    return [{ text, rowId, ...(targets.length === 0 ? {} : { targets }) }]
  }

  private appendSteppers(
    text: string,
    col: number,
    steppers: { readonly down: BodyAction; readonly up: BodyAction },
    width: number,
  ): { readonly text: string; readonly targets: readonly LineTarget[] } | undefined {
    if (col + 5 > width) return undefined
    const downCol = col + 2
    const upCol = downCol + 2
    return {
      text: `${text}  ${color.primary('−')} ${color.primary('+')}`,
      targets: [
        { action: steppers.down, startCol: downCol, endCol: downCol + 1 },
        { action: steppers.up, startCol: upCol, endCol: upCol + 1 },
      ],
    }
  }

  private stepperLine(
    steppers: { readonly down: BodyAction; readonly up: BodyAction },
    width: number,
  ): ContentLine | undefined {
    if (INDENT.length + 3 > width) return undefined
    const downCol = INDENT.length
    const upCol = downCol + 2
    return {
      text: `${INDENT}${color.primary('−')} ${color.primary('+')}`,
      targets: [
        { action: steppers.down, startCol: downCol, endCol: downCol + 1 },
        { action: steppers.up, startCol: upCol, endCol: upCol + 1 },
      ],
    }
  }

  private panelLines(
    panel: CompanionPanelDescriptor,
    settings: CompanionSettings,
    width: number,
  ): ContentLine[] {
    const rowId = `panel:${panel.panelId}`
    const selected = this.selectedId === rowId
    const enabled = isPanelSplitEnabled(settings, panel.panelId)
    const marker = selected ? color.primary('> ') : '  '
    const checkboxPlain = enabled ? '[x]' : '[ ]'
    const checkbox = enabled ? color.primary(checkboxPlain) : color.textDim(checkboxPlain)
    const labelPlain = sanitizedPhysicalLine(panel.label)
    const labelRoom = Math.max(1, width - 2 - checkboxPlain.length - 1)
    const labelText = truncateToWidth(labelPlain, labelRoom, '…', false)
    const labelPainted = selected ? color.textStrong(labelText) : color.text(labelText)
    const sourceLabel = panel.source === 'builtin'
      ? 'Built-in'
      : panel.owner === undefined || panel.owner === ''
        ? 'Plugin'
        : `Plugin: ${sanitizedPhysicalLine(panel.owner)}`
    const slotLabel = panel.slotClass === 'readonly-inspector' ? 'inspector' : 'interactive'
    const metadata = `${sourceLabel} · ${slotLabel}`
    const labelRowPrefix = `${marker}${checkbox} ${labelPainted}`
    const labelCells = 2 + checkboxPlain.length + 1 + visibleWidth(labelText)
    const lines: ContentLine[] = []
    const targets: LineTarget[] = [{
      action: `toggle-panel:${panel.panelId}`,
      startCol: 2,
      endCol: Math.min(width, labelCells),
    }]
    if (labelCells + 3 + visibleWidth(metadata) <= width) {
      lines.push({
        text: `${labelRowPrefix}${color.textDim(` · ${metadata}`)}`,
        rowId,
        targets,
      })
    } else {
      lines.push({ text: labelRowPrefix, rowId, targets })
      const metadataRoom = Math.max(1, width - 2 * INDENT.length)
      for (const line of wrapTextWithAnsi(metadata, metadataRoom)) {
        lines.push({ text: `${' '.repeat(INDENT.length * 2)}${color.textDim(line)}` })
      }
    }
    if (panel.description !== undefined && panel.description !== '') {
      const description = sanitizedPhysicalLine(panel.description)
      const room = Math.max(1, width - INDENT.length * 2)
      for (const line of wrapTextWithAnsi(description, room)) {
        lines.push({ text: `${' '.repeat(INDENT.length * 2)}${color.textDim(line)}` })
      }
    }
    return lines
  }

  private staleLines(id: string, width: number): ContentLine[] {
    const rowId = `stale:${id}`
    const selected = this.selectedId === rowId
    const marker = selected ? color.primary('> ') : '  '
    const safeId = sanitizedPhysicalLine(id)
    const label = truncateToWidth(safeId, Math.max(1, width - 2), '…', false)
    const actionText = 'Remove stale override'
    const actionStart = INDENT.length * 2
    const lines: ContentLine[] = [
      { text: `${marker}${selected ? color.textStrong(label) : color.textDim(label)}`, rowId },
    ]
    if (actionStart + visibleWidth(actionText) <= width) {
      lines.push({
        text: `${' '.repeat(actionStart)}${color.primary(actionText)}`,
        rowId,
        targets: [{ action: `remove-stale:${id}`, startCol: actionStart, endCol: actionStart + visibleWidth(actionText) }],
      })
    }
    return lines
  }

  private renderBar(width: number): {
    readonly text: string
    readonly escapeSpan?: { readonly startCol: number; readonly endCol: number }
    readonly spans: readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[]
  } {
    const editing = this.inlineEdit !== undefined
    const segments: BarSegment[] = []
    if (!editing) {
      segments.push({ text: 'Enable all', priority: 100, action: 'enable-all' })
      segments.push({ text: 'Disable all', priority: 100, action: 'disable-all' })
    }
    segments.push({ text: editing ? 'Cancel [Esc]' : 'Back [Esc]', priority: 1000, escape: true })
    const layout = layoutActionBarRow(segments, width)
    if (layout.truncated) return { text: fit(color.textMuted(layout.text), width), spans: [] }
    const painted: string[] = []
    const spans: { readonly id: string; readonly startCol: number; readonly endCol: number }[] = []
    let escapeSpan: { readonly startCol: number; readonly endCol: number } | undefined
    for (const span of layout.spans) {
      const segment = segments[span.inputIndex]!
      painted.push(paintActionSpan(span.text, segment.escape === true ? 'secondary' : 'primary'))
      if (segment.escape === true) escapeSpan = { startCol: span.startCol, endCol: span.endCol }
      else if (segment.action !== undefined) {
        spans.push({ id: segment.action, startCol: span.startCol, endCol: span.endCol })
      }
    }
    return {
      text: fit(painted.join(ACTION_BAR_SEPARATOR), width),
      ...(escapeSpan === undefined ? {} : { escapeSpan }),
      spans,
    }
  }
}
