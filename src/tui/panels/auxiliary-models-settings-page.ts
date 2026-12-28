/** Auxiliary models presentation inside the existing Settings Detail lease.
 *  The controller owns every read/write orchestration; this page is the ONE
 *  Detail tenant for the shared default and the active task slots. */
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent, type TuiMouseEventResult } from '@xmoon76/pi-tui'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type {
  AuxiliaryModelRowStatus,
  AuxiliaryModelsSettingsController,
  AuxiliaryModelsSettingsSnapshot,
  AuxiliaryModelRowSnapshot,
} from '../../app/command/auxiliary-models-settings.ts'
import type { AuxiliaryDefaultModelChoice, AuxiliaryModelRoute, AuxiliaryTaskModelChoice } from '../../runtime/config-port.ts'
import type { ModelDirectoryDto } from '../../runtime/catalog-port.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import { paintActionSpan } from '../presentation/action-ink.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'
import type { EmbeddedSpecialistPage } from './settings-workspace-panel.ts'

export interface AuxiliaryModelsSettingsPageIntents {
  readonly controller: AuxiliaryModelsSettingsController
  readonly requestRender: () => void
  readonly done: () => void
}

type View = 'browse' | 'model-picker' | 'effort-picker'

type BodyAction =
  | { readonly kind: 'row'; readonly ns: string }
  | { readonly kind: 'model' }
  | { readonly kind: 'effort' }
  | { readonly kind: 'refresh' }
  | { readonly kind: 'pick'; readonly index: number }
  | { readonly kind: 'search' }

type BarAction = 'model' | 'effort' | 'refresh' | 'select'

type BarSegment = ActionBarSegment & { readonly action?: BarAction; readonly escape?: boolean }

interface Target {
  readonly id: string
  readonly action: BodyAction
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}
interface BodyTarget extends Omit<Target, 'row'> {}

interface ContentLine {
  readonly text: string
  readonly targets?: readonly BodyTarget[]
  readonly rowNs?: string
  readonly candidateIndex?: number
}

interface Paint {
  readonly width: number
  readonly rows: number
  readonly identity: string
  readonly targets: readonly Target[]
  readonly maxOffset: number
  readonly scrollStart: number
  readonly scrollEnd: number
}

interface ModelPickCandidate {
  readonly key: string
  readonly label: string
  readonly hint?: string
  readonly value: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice
  readonly disabled: boolean
  readonly current: boolean
  readonly group?: string
  readonly fuzzy: readonly string[]
}

interface EffortPickCandidate {
  readonly key: string
  readonly label: string
  readonly value: string | undefined
  readonly disabled: boolean
  readonly current: boolean
}

const SCOPE = 'DSH Host profile · auxiliary-model'

function fit(text: string, width: number): string {
  const line = truncateToWidth(text, Math.max(0, width), '…', false)
  return line + ' '.repeat(Math.max(0, width - visibleWidth(line)))
}

function sameModelChoice(
  left: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
  right: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
): boolean {
  if (typeof left === 'string' || left === undefined) return left === right
  if (typeof right === 'string' || right === undefined) return false
  return left.provider === right.provider && left.model === right.model
}

function modelChoiceLabel(choice: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined): string {
  if (choice === 'automatic') return 'Automatic'
  if (choice === 'auxiliary') return 'Use auxiliary model'
  if (choice === 'primary') return 'Use primary model'
  if (choice === undefined) return 'Unknown'
  return `${choice.provider}/${choice.model}`
}

function routeKey(route: AuxiliaryModelRoute): string {
  return `${route.provider}\u0000${route.model}`
}

function statusWord(status: AuxiliaryModelRowStatus | undefined): { readonly text: string; readonly ink: (text: string) => string } | undefined {
  switch (status?.kind) {
    case 'verified': return { text: 'Saved', ink: color.success }
    case 'saving': return { text: 'Saving…', ink: color.textDim }
    case 'not-saved': return { text: 'Could not save', ink: color.error }
    case 'unverified':
    case 'outcome-unconfirmed': return { text: 'Could not confirm save', ink: color.warning }
    default: return undefined
  }
}

export class AuxiliaryModelsSettingsPage implements EmbeddedSpecialistPage {
  readonly title = 'Auxiliary models'
  private readonly intents: AuxiliaryModelsSettingsPageIntents
  private readonly controller: AuxiliaryModelsSettingsController
  private _focused = false
  private disposed = false
  private rowGrant = 8
  private revision = 0
  private view: View = 'browse'
  private selectedRowNs: string | undefined
  private pickerTargetNs: string | undefined
  private pickerIndex = 0
  private pickerScroll = 0
  private browseOffset = 0
  private revealSelection = true
  private waitNotice = false
  private readonly searchInput = new Input({ prompt: 'Search: ', placeholder: 'Filter models…', placeholderStyle: color.textDim })
  private awaitingPaint = true
  private paint: Paint | undefined
  private pressed: { readonly paint: Paint; readonly target: Target } | undefined
  private escapeSpan: { readonly startCol: number; readonly endCol: number } | undefined
  private barSpans: readonly { readonly id: string; readonly action: BarAction; readonly startCol: number; readonly endCol: number }[] = []
  private readonly paintedActions = new Set<BarAction>()

  constructor(intents: AuxiliaryModelsSettingsPageIntents) {
    this.intents = intents
    this.controller = intents.controller
    this.controller.start()
  }

  get focused(): boolean { return this._focused }
  set focused(value: boolean) {
    if (value !== this._focused) {
      this._focused = value
      this.revoke()
    }
    this.searchInput.focused = value && this.view === 'model-picker'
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
    return this.paint !== undefined && !this.awaitingPaint && this.paint.identity === this.gestureIdentity()
  }
  paintedEscapeSpan(): { readonly startCol: number; readonly endCol: number } | undefined { return this.escapeSpan }
  paintedBarSpans(): readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[] {
    return this.barSpans.map(span => ({ id: span.id, startCol: span.startCol, endCol: span.endCol }))
  }
  blocksParentNavigation(): boolean {
    const snapshot = this.controller.snapshot()
    return this.disposed || snapshot.loading || snapshot.saving || this.view !== 'browse'
  }
  requestParentLeave(_target: unknown, _leave: () => void): 'allow' | 'refuse' {
    const snapshot = this.controller.snapshot()
    if (this.disposed || snapshot.loading || snapshot.saving || this.view !== 'browse') return 'refuse'
    return 'allow'
  }
  gestureIdentity(): string {
    const snapshot = this.controller.snapshot()
    return `${this.revision}|${snapshot.revision}|${snapshot.loading}|${snapshot.saving}|${this._focused}`
      + `|${this.view}|${this.selectedRowNs ?? ''}|${this.pickerTargetNs ?? ''}|${this.pickerIndex}`
      + `|${this.searchInput.getValue()}|${this.disposed}`
  }
  private revoke(): void {
    this.revision += 1
    this.awaitingPaint = true
    this.pressed = undefined
    this.escapeSpan = undefined
    this.barSpans = []
    this.paintedActions.clear()
  }
  private changed(): void {
    this.revoke()
    this.intents.requestRender()
  }
  invalidate(): void { this.searchInput.invalidate() }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.revoke()
    this.paint = undefined
    this.searchInput.setValue('')
    this.searchInput.focused = false
    this.controller.dispose()
  }

  // ── selection helpers ────────────────────────────────────────────────────

  private selectedRow(snapshot: AuxiliaryModelsSettingsSnapshot): AuxiliaryModelRowSnapshot | undefined {
    return snapshot.rows.find(row => row.ns === this.selectedRowNs) ?? snapshot.rows[0]
  }

  private ensureSelection(snapshot: AuxiliaryModelsSettingsSnapshot): AuxiliaryModelRowSnapshot | undefined {
    if (this.selectedRowNs !== undefined && snapshot.rows.some(row => row.ns === this.selectedRowNs)) {
      return this.selectedRow(snapshot)
    }
    this.selectedRowNs = snapshot.rows[0]?.ns
    return snapshot.rows[0]
  }

  private moveRow(delta: number, wrap: boolean): void {
    const snapshot = this.controller.snapshot()
    const rows = snapshot.rows
    if (rows.length === 0) return
    const current = rows.findIndex(row => row.ns === this.selectedRowNs)
    let index = (current < 0 ? 0 : current) + delta
    if (wrap) index = ((index % rows.length) + rows.length) % rows.length
    else index = Math.max(0, Math.min(rows.length - 1, index))
    const next = rows[index]
    this.selectedRowNs = next?.ns
    this.revealSelection = true
    this.changed()
  }

  private moveRowToEdge(end: boolean): void {
    const rows = this.controller.snapshot().rows
    this.selectedRowNs = (end ? rows[rows.length - 1] : rows[0])?.ns
    this.revealSelection = true
    this.changed()
  }

  private openModelPicker(snapshot: AuxiliaryModelsSettingsSnapshot): void {
    const row = this.selectedRow(snapshot)
    if (row === undefined || !row.editable) return
    this.view = 'model-picker'
    this.pickerTargetNs = row.ns
    this.pickerIndex = 0
    this.pickerScroll = 0
    this.revealSelection = true
    this.waitNotice = false
    this.searchInput.setValue('')
    this.searchInput.focused = this._focused
    this.changed()
  }

  private openEffortPicker(snapshot: AuxiliaryModelsSettingsSnapshot): void {
    const row = this.selectedRow(snapshot)
    if (row === undefined || !row.editable || !row.canSelectEffort) return
    this.view = 'effort-picker'
    this.pickerTargetNs = row.ns
    this.pickerIndex = 0
    this.pickerScroll = 0
    this.revealSelection = true
    this.waitNotice = false
    this.changed()
  }

  private closePicker(): void {
    this.view = 'browse'
    this.pickerTargetNs = undefined
    this.pickerIndex = 0
    this.pickerScroll = 0
    this.revealSelection = true
    this.waitNotice = false
    this.searchInput.setValue('')
    this.searchInput.focused = false
    this.changed()
  }

  private doRefresh(): void {
    const snapshot = this.controller.snapshot()
    if (snapshot.loading || snapshot.saving) return
    this.controller.refresh()
    this.changed()
  }

  // ── picker candidates ────────────────────────────────────────────────────

  private modelPickCandidates(snapshot: AuxiliaryModelsSettingsSnapshot): readonly ModelPickCandidate[] {
    const row = snapshot.rows.find(entry => entry.ns === this.pickerTargetNs)
    if (row === undefined) return []
    const directory = snapshot.catalogState.kind === 'ready' ? snapshot.catalogState.directory : undefined
    const candidates: ModelPickCandidate[] = []
    if (row.kind === 'default') {
      candidates.push({
        key: 'automatic', label: 'Automatic', hint: 'Follows profile order, then primary model',
        value: 'automatic', disabled: false, current: row.effectiveModel === 'automatic',
        fuzzy: ['automatic', 'auto', 'default'],
      })
    } else {
      candidates.push({
        key: 'auxiliary', label: 'Use auxiliary model', value: 'auxiliary',
        disabled: false, current: row.effectiveModel === 'auxiliary', fuzzy: ['auxiliary', 'auxiliary model'],
      })
      candidates.push({
        key: 'primary', label: 'Use primary model', value: 'primary',
        disabled: false, current: row.effectiveModel === 'primary', fuzzy: ['primary', 'primary model'],
      })
    }
    const inCatalog = (route: AuxiliaryModelRoute): boolean =>
      directory?.groups.some(group => group.id === route.provider
        && group.models.some(model => model.id === route.model)) === true
    if (typeof row.effectiveModel === 'object' && row.effectiveModel !== null
      && !inCatalog(row.effectiveModel)) {
      const route = row.effectiveModel
      candidates.push({
        key: `saved:${routeKey(route)}`,
        label: `${route.provider}/${route.model} [unavailable]`,
        value: route,
        disabled: true,
        current: true,
        fuzzy: [route.provider, route.model],
      })
    }
    if (directory !== undefined) {
      for (const group of directory.groups) {
        for (const model of group.models) {
          const value: AuxiliaryModelRoute = { provider: group.id, model: model.id }
          candidates.push({
            key: `model:${routeKey(value)}`,
            label: `${model.name} · ${group.name}`,
            value,
            disabled: false,
            current: sameModelChoice(row.effectiveModel, value),
            group: group.id,
            fuzzy: [group.id, group.name, model.id, model.name],
          })
        }
      }
    }
    return candidates
  }

  private filteredModelCandidates(snapshot: AuxiliaryModelsSettingsSnapshot): readonly ModelPickCandidate[] {
    const candidates = this.modelPickCandidates(snapshot)
    const query = this.searchInput.getValue()
    if (query.trim() === '') return candidates
    return new TextSearchIndex(candidates, candidate => ({ fuzzy: candidate.fuzzy })).search(query)
  }

  private effortPickCandidates(snapshot: AuxiliaryModelsSettingsSnapshot): readonly EffortPickCandidate[] {
    const row = snapshot.rows.find(entry => entry.ns === this.pickerTargetNs)
    if (row === undefined) return []
    const candidates: EffortPickCandidate[] = [{
      key: '__default__',
      label: row.defaultEffortLabel,
      value: undefined,
      disabled: false,
      current: row.reasoningEffort === undefined,
    }]
    for (const effort of row.availableEfforts) {
      candidates.push({
        key: effort.id,
        label: effort.name,
        value: effort.id,
        disabled: false,
        current: row.reasoningEffort === effort.id,
      })
    }
    if (row.reasoningEffort !== undefined
      && !row.availableEfforts.some(effort => effort.id === row.reasoningEffort)) {
      candidates.push({
        key: `saved:${row.reasoningEffort}`,
        label: `${row.reasoningEffort} [unavailable]`,
        value: row.reasoningEffort,
        disabled: true,
        current: true,
      })
    }
    return candidates
  }

  private confirmModelPick(): void {
    const snapshot = this.controller.snapshot()
    const candidates = this.filteredModelCandidates(snapshot)
    const candidate = candidates[this.pickerIndex]
    if (candidate === undefined || this.pickerTargetNs === undefined) return
    if (candidate.disabled) {
      this.revealSelection = true
      this.changed()
      return
    }
    this.controller.commitModel(this.pickerTargetNs, candidate.value)
    this.closePicker()
  }

  private confirmEffortPick(): void {
    const snapshot = this.controller.snapshot()
    const candidates = this.effortPickCandidates(snapshot)
    const candidate = candidates[this.pickerIndex]
    if (candidate === undefined || this.pickerTargetNs === undefined) return
    if (candidate.disabled) {
      this.revealSelection = true
      this.changed()
      return
    }
    this.controller.commitEffort(this.pickerTargetNs, candidate.value)
    this.closePicker()
  }

  // ── keyboard ─────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    if (this.disposed) return
    const frameCurrent = this.pointerFrameCurrent()
    this.revision += 1
    this.pressed = undefined
    const snapshot = this.controller.snapshot()
    if (matchesKey(data, 'escape')) { this.back(); return }
    if (snapshot.saving) return
    const bodyRows = Math.max(0, this.rowGrant - 1)
    if (bodyRows < 1) return
    if (this.view === 'model-picker') { this.handleModelPickerInput(data, frameCurrent); return }
    if (this.view === 'effort-picker') { this.handleEffortPickerInput(data, frameCurrent); return }
    this.handleBrowseInput(data, snapshot, frameCurrent)
  }

  private handleBrowseInput(data: string, snapshot: AuxiliaryModelsSettingsSnapshot, frameCurrent: boolean): void {
    const row = this.ensureSelection(snapshot)
    if (matchesKey(data, 'up')) { this.moveRow(-1, false); return }
    if (matchesKey(data, 'down')) { this.moveRow(1, false); return }
    if (matchesKey(data, 'pageUp')) { this.moveRow(-Math.max(1, this.rowGrant - 2), false); return }
    if (matchesKey(data, 'pageDown')) { this.moveRow(Math.max(1, this.rowGrant - 2), false); return }
    if (matchesKey(data, 'home')) { this.moveRowToEdge(false); return }
    if (matchesKey(data, 'end')) { this.moveRowToEdge(true); return }
    if (matchesKey(data, 'enter') || data === 'm') {
      if (!frameCurrent || row === undefined || !row.editable) { this.changed(); return }
      this.openModelPicker(snapshot)
      return
    }
    if (data === 'e') {
      if (!frameCurrent || row === undefined || !row.editable || !row.canSelectEffort) { this.changed(); return }
      this.openEffortPicker(snapshot)
      return
    }
    if (data === 'r') {
      if (!frameCurrent || snapshot.loading || snapshot.saving) { this.changed(); return }
      this.doRefresh()
      return
    }
  }

  private handleModelPickerInput(data: string, frameCurrent: boolean): void {
    const snapshot = this.controller.snapshot()
    const candidates = this.filteredModelCandidates(snapshot)
    if (matchesKey(data, 'up')) { this.movePickerIndex(-1, candidates.length); return }
    if (matchesKey(data, 'down') || matchesKey(data, 'tab')) { this.movePickerIndex(1, candidates.length); return }
    if (matchesKey(data, 'shift+tab')) { this.movePickerIndex(-1, candidates.length); return }
    if (matchesKey(data, 'pageUp')) { this.movePickerIndex(-Math.max(1, this.rowGrant - 2), candidates.length); return }
    if (matchesKey(data, 'pageDown')) { this.movePickerIndex(Math.max(1, this.rowGrant - 2), candidates.length); return }
    if (matchesKey(data, 'home')) { this.movePickerIndex(-Number.MAX_SAFE_INTEGER, candidates.length); return }
    if (matchesKey(data, 'end')) { this.movePickerIndex(Number.MAX_SAFE_INTEGER, candidates.length); return }
    if (matchesKey(data, 'enter')) {
      if (!frameCurrent) { this.changed(); return }
      this.confirmModelPick()
      return
    }
    const before = this.searchInput.getValue()
    this.searchInput.handleInput(data)
    if (this.searchInput.getValue() !== before) {
      this.pickerIndex = 0
      this.pickerScroll = 0
    }
    this.changed()
  }

  private handleEffortPickerInput(data: string, frameCurrent: boolean): void {
    const snapshot = this.controller.snapshot()
    const candidates = this.effortPickCandidates(snapshot)
    if (matchesKey(data, 'up')) { this.movePickerIndex(-1, candidates.length); return }
    if (matchesKey(data, 'down') || matchesKey(data, 'tab')) { this.movePickerIndex(1, candidates.length); return }
    if (matchesKey(data, 'shift+tab')) { this.movePickerIndex(-1, candidates.length); return }
    if (matchesKey(data, 'pageUp')) { this.movePickerIndex(-Math.max(1, this.rowGrant - 2), candidates.length); return }
    if (matchesKey(data, 'pageDown')) { this.movePickerIndex(Math.max(1, this.rowGrant - 2), candidates.length); return }
    if (matchesKey(data, 'home')) { this.movePickerIndex(-Number.MAX_SAFE_INTEGER, candidates.length); return }
    if (matchesKey(data, 'end')) { this.movePickerIndex(Number.MAX_SAFE_INTEGER, candidates.length); return }
    if (matchesKey(data, 'enter')) {
      if (!frameCurrent) { this.changed(); return }
      this.confirmEffortPick()
      return
    }
    this.changed()
  }

  private movePickerIndex(delta: number, length: number): void {
    if (length === 0) return
    const index = Math.max(0, Math.min(length - 1, this.pickerIndex + delta))
    this.pickerIndex = index
    this.revealSelection = true
    this.changed()
  }

  private back(): void {
    const snapshot = this.controller.snapshot()
    if (snapshot.saving) { this.waitNotice = true; this.changed(); return }
    if (this.view === 'model-picker' || this.view === 'effort-picker') {
      this.closePicker()
      return
    }
    this.intents.done()
  }

  // ── pointer ──────────────────────────────────────────────────────────────

  activateBarSpan(id: string): void {
    if (this.disposed || this.awaitingPaint || this.paint?.identity !== this.gestureIdentity()) return
    const span = this.barSpans.find(entry => entry.id === id)
    if (span === undefined) return
    const snapshot = this.controller.snapshot()
    if (snapshot.saving) return
    switch (span.action) {
      case 'model': this.openModelPicker(snapshot); break
      case 'effort': this.openEffortPicker(snapshot); break
      case 'refresh': this.doRefresh(); break
      case 'select': if (this.view === 'model-picker') this.confirmModelPick(); else if (this.view === 'effort-picker') this.confirmEffortPick(); break
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const pressed = this.pressed
    if (event.type === 'press' || event.type === 'wheel') this.pressed = undefined
    const paint = this.paint
    const sizeOnlyDuplicate = event.type === 'click' && paint !== undefined
      && event.width === paint.width && event.height !== paint.rows && event.height !== paint.rows - 1
    if (this.disposed || this.awaitingPaint || paint === undefined || paint.identity !== this.gestureIdentity()
      || event.width !== paint.width || (event.height !== paint.rows && event.height !== paint.rows - 1)
      || event.y < 0 || event.y >= paint.rows - 1) {
      if (event.type === 'click' && !sizeOnlyDuplicate) this.pressed = undefined
      return undefined
    }
    if (event.type === 'wheel') {
      if (event.y < paint.scrollStart || event.y >= paint.scrollEnd || !event.wheelDelta) return undefined
      this.scrollBy(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true }
    }
    const target = paint.targets.find(entry => entry.row === event.y && event.x >= entry.startCol && event.x < entry.endCol)
    if (target === undefined || event.button !== 'left') {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    if (event.type === 'press') { this.pressed = { paint, target }; return { handled: true } }
    if (event.type !== 'click' || pressed === undefined
      || pressed.paint.identity !== paint.identity || pressed.paint.width !== paint.width || pressed.paint.rows !== paint.rows
      || pressed.target.id !== target.id || pressed.target.row !== target.row
      || pressed.target.startCol !== target.startCol || pressed.target.endCol !== target.endCol) {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    this.pressed = undefined
    this.activateTarget(target, event)
    return { handled: true }
  }

  private scrollBy(delta: number): void {
    if (this.view === 'browse') {
      this.browseOffset = Math.max(0, this.browseOffset + delta)
      this.revealSelection = false
    } else {
      this.pickerScroll = Math.max(0, this.pickerScroll + delta)
      this.revealSelection = false
    }
    this.changed()
  }

  private activateTarget(target: Target, event: TuiMouseEvent): void {
    const snapshot = this.controller.snapshot()
    if (snapshot.saving) return
    if (target.action.kind === 'row') {
      if (this.view !== 'browse') return
      const ns = target.action.ns
      if (this.selectedRowNs === ns) {
        const row = snapshot.rows.find(entry => entry.ns === ns)
        if (row?.editable === true) this.openModelPicker(snapshot)
      } else {
        this.selectedRowNs = ns
        this.revealSelection = true
        this.changed()
      }
      return
    }
    if (target.action.kind === 'model') { this.openModelPicker(snapshot); return }
    if (target.action.kind === 'effort') { this.openEffortPicker(snapshot); return }
    if (target.action.kind === 'refresh') { this.doRefresh(); return }
    if (target.action.kind === 'search') {
      if (this.view === 'model-picker') this.searchInput.handleMouse({ ...event, type: 'press', y: 0, height: 1 })
      this.changed()
      return
    }
    if (target.action.kind === 'pick') {
      if (this.view === 'model-picker') {
        this.pickerIndex = target.action.index
        this.confirmModelPick()
      } else if (this.view === 'effort-picker') {
        this.pickerIndex = target.action.index
        this.confirmEffortPick()
      }
    }
  }

  // ── render ───────────────────────────────────────────────────────────────

  render(width: number): string[] {
    if (this.disposed) return [fit('', width)]
    const snapshot = this.controller.snapshot()
    return this.renderTenant(width, snapshot)
  }

  private renderTenant(width: number, snapshot: AuxiliaryModelsSettingsSnapshot): string[] {
    const bodyRows = Math.max(0, this.rowGrant - 1)
    const lines: string[] = []
    const targets: Target[] = []
    this.escapeSpan = undefined
    this.barSpans = []
    this.paintedActions.clear()
    let content: ContentLine[]
    if (this.view === 'model-picker') content = this.modelPickerLines(width, snapshot)
    else if (this.view === 'effort-picker') content = this.effortPickerLines(width, snapshot)
    else content = this.browseLines(width, snapshot)
    const viewport = Math.max(0, bodyRows)
    const maxOffset = Math.max(0, content.length - viewport)
    let offset = Math.min(Math.max(0, this.view === 'browse' ? this.browseOffset : this.pickerScroll), maxOffset)
    if (this.revealSelection && viewport > 0) {
      const span = this.selectedSpan(content)
      if (span !== undefined) {
        if (span.start < offset) offset = span.start
        if (span.end > offset + viewport) offset = Math.max(span.start, span.end - viewport)
        offset = Math.min(Math.max(0, offset), maxOffset)
      }
    }
    this.revealSelection = false
    if (this.view === 'browse') this.browseOffset = offset
    else this.pickerScroll = offset
    for (let index = 0; index < viewport; index += 1) {
      const line = content[offset + index]
      lines.push(fit(line?.text ?? '', width))
      for (const target of line?.targets ?? []) targets.push({ ...target, row: index })
    }
    while (lines.length < bodyRows) lines.push(fit('', width))
    lines.push(this.renderBar(snapshot, width, bodyRows))
    this.awaitingPaint = false
    this.paint = {
      width, rows: this.rowGrant, identity: this.gestureIdentity(), targets, maxOffset,
      scrollStart: 0, scrollEnd: bodyRows,
    }
    return lines
  }

  private selectedSpan(content: readonly ContentLine[]): { readonly start: number; readonly end: number } | undefined {
    if (this.view === 'browse') {
      const ns = this.selectedRowNs
      let start = -1
      let end = -1
      content.forEach((line, index) => {
        if (line.rowNs !== ns) return
        if (start < 0) start = index
        end = index + 1
      })
      return start < 0 ? undefined : { start, end }
    }
    const index = content.findIndex(line => line.candidateIndex === this.pickerIndex)
    return index < 0 ? undefined : { start: index, end: index + 1 }
  }

  // ── content builders ──────────────────────────────────────────────────────

  private note(text: string, width: number, ink: (text: string) => string = color.textDim): ContentLine[] {
    return wrapTextWithAnsi(sanitizedPhysicalLine(text), Math.max(1, width)).map(line => ({ text: ink(line) }))
  }

  private browseLines(width: number, snapshot: AuxiliaryModelsSettingsSnapshot): ContentLine[] {
    const lines: ContentLine[] = []
    const copyWidth = Math.min(width, 72)
    lines.push({ text: color.textDim(SCOPE) })
    if (snapshot.loading) lines.push({ text: color.textDim('Loading Host settings…') })
    if (snapshot.refreshError !== undefined) lines.push(...this.note(snapshot.refreshError, copyWidth, color.error))
    if (snapshot.catalogState.kind === 'failed') {
      lines.push(...this.note(`Model list unavailable: ${snapshot.catalogState.reason}`, copyWidth, color.error))
    } else if (snapshot.catalogState.kind === 'ready' && snapshot.catalogState.directory.failures.length > 0) {
      const names = snapshot.catalogState.directory.failures.map(failure => failure.name).join(', ')
      lines.push(...this.note(`Some models are unavailable · ${names}`, copyWidth, color.warning))
    }
    const selectedRow = this.ensureSelection(snapshot)
    for (const row of snapshot.rows) {
      const selected = row.ns === this.selectedRowNs
      const marker = selected && this._focused ? color.primary('> ') : '  '
      const label = selected ? color.textStrong(sanitizedPhysicalLine(row.label)) : color.text(sanitizedPhysicalLine(row.label))
      const words: string[] = [modelChoiceLabel(row.effectiveModel), row.reasoningEffort ?? row.defaultEffortLabel]
      const text = `${marker}${label}  ${color.text(sanitizedPhysicalLine(words.join(' · ')))}`
      const rowTarget: BodyTarget = {
        id: `row:${row.ns}`, action: { kind: 'row', ns: row.ns },
        startCol: 0, endCol: Math.min(width, Math.max(1, visibleWidth(text))),
      }
      lines.push({ text, rowNs: row.ns, targets: [rowTarget] })
      const status = statusWord(row.status)
      if (status !== undefined) {
        lines.push({ text: `  ${status.ink(status.text)}`, rowNs: row.ns, targets: [rowTarget] })
      }
      if (row.source.kind !== 'ready') {
        lines.push({
          text: `  ${color.textDim(row.source.kind === 'unavailable' ? 'Unavailable' : 'Unreadable')}`,
          rowNs: row.ns, targets: [rowTarget],
        })
      } else if (!row.current) {
        lines.push({ text: `  ${color.textDim('Last-known · read-only')}`, rowNs: row.ns, targets: [rowTarget] })
      }
    }
    if (selectedRow !== undefined) {
      lines.push({ text: '' })
      lines.push({ text: `${color.textDim('Model')}  ${color.text(sanitizedPhysicalLine(modelChoiceLabel(selectedRow.effectiveModel)))}` })
      if (selectedRow.effectiveModel === 'automatic') {
        const directory = snapshot.catalogState.kind === 'ready' ? snapshot.catalogState.directory : undefined
        if (selectedRow.previewRoute !== undefined) {
          const kind = directory?.auxiliaryAutomatic === 'primary' ? 'primary model' : selectedRow.previewRoute.model
          lines.push({ text: color.textDim(sanitizedPhysicalLine(`Preview: ${kind}`)) })
        }
      } else if (selectedRow.effectiveModel === 'auxiliary') {
        const shared = snapshot.rows[0]?.effectiveModel
        lines.push({ text: color.textDim(sanitizedPhysicalLine(`Follows default: ${modelChoiceLabel(shared)}`)) })
      }
      lines.push({ text: `${color.textDim('Reasoning')}  ${color.text(sanitizedPhysicalLine(selectedRow.reasoningEffort ?? selectedRow.defaultEffortLabel))}` })
      if (selectedRow.noticeText !== undefined) lines.push(...this.note(selectedRow.noticeText, copyWidth, color.textDim))
      if (selectedRow.status !== undefined && selectedRow.status.kind !== 'verified' && selectedRow.status.kind !== 'saving') {
        const ink = selectedRow.status.kind === 'not-saved' ? color.error : color.warning
        lines.push(...this.note(selectedRow.status.text, copyWidth, ink))
      }
      if (this.waitNotice && snapshot.saving) lines.push({ text: color.textDim('Dispatched writes continue.') })
    }
    return lines
  }

  private modelPickerLines(width: number, snapshot: AuxiliaryModelsSettingsSnapshot): ContentLine[] {
    const lines: ContentLine[] = []
    const row = snapshot.rows.find(entry => entry.ns === this.pickerTargetNs)
    const title = `Model · ${sanitizedPhysicalLine(row?.label ?? '')}`
    lines.push({ text: color.textStrong(truncateToWidth(title, Math.max(1, width), '…', false)) })
    this.searchInput.focused = this._focused
    lines.push({
      text: this.searchInput.render(width)[0] ?? '',
      targets: [{ id: 'search', action: { kind: 'search' }, startCol: 0, endCol: width }],
    })
    const candidates = this.filteredModelCandidates(snapshot)
    if (this.pickerIndex >= candidates.length) this.pickerIndex = Math.max(0, candidates.length - 1)
    let lastGroup: string | undefined
    let candidateIndex = 0
    for (const candidate of candidates) {
      if (candidate.group !== undefined && candidate.group !== lastGroup) {
        lastGroup = candidate.group
        const groupName = snapshot.catalogState.kind === 'ready'
          ? snapshot.catalogState.directory.groups.find(group => group.id === candidate.group)?.name ?? candidate.group
          : candidate.group
        lines.push({ text: color.textDim(sanitizedPhysicalLine(groupName)) })
      }
      const selected = candidateIndex === this.pickerIndex
      const marker = selected && this._focused ? color.primary('> ') : '  '
      const chip = candidate.current ? ` ${color.textMuted('[current]')}` : ''
      const candidateLabel = sanitizedPhysicalLine(candidate.label)
      const base = candidate.disabled ? color.textDim(candidateLabel) : selected ? color.textStrong(candidateLabel) : color.text(candidateLabel)
      const text = `${marker}${base}${chip}${candidate.hint === undefined ? '' : `  ${color.textDim(candidate.hint)}`}`
      lines.push({
        text,
        candidateIndex,
        targets: [{
          id: `pick:${candidateIndex}`, action: { kind: 'pick', index: candidateIndex },
          startCol: 0, endCol: Math.min(width, Math.max(1, visibleWidth(text))),
        }],
      })
      candidateIndex += 1
    }
    return lines
  }

  private effortPickerLines(width: number, snapshot: AuxiliaryModelsSettingsSnapshot): ContentLine[] {
    const lines: ContentLine[] = []
    const row = snapshot.rows.find(entry => entry.ns === this.pickerTargetNs)
    const title = `Reasoning effort · ${sanitizedPhysicalLine(row?.label ?? '')}`
    lines.push({ text: color.textStrong(truncateToWidth(title, Math.max(1, width), '…', false)) })
    const candidates = this.effortPickCandidates(snapshot)
    if (this.pickerIndex >= candidates.length) this.pickerIndex = Math.max(0, candidates.length - 1)
    candidates.forEach((candidate, index) => {
      const selected = index === this.pickerIndex
      const marker = selected && this._focused ? color.primary('> ') : '  '
      const chip = candidate.current ? ` ${color.textMuted('[current]')}` : ''
      const candidateLabel = sanitizedPhysicalLine(candidate.label)
      const base = candidate.disabled ? color.textDim(candidateLabel) : selected ? color.textStrong(candidateLabel) : color.text(candidateLabel)
      const text = `${marker}${base}${chip}`
      lines.push({
        text,
        candidateIndex: index,
        targets: [{
          id: `pick:${index}`, action: { kind: 'pick', index },
          startCol: 0, endCol: Math.min(width, Math.max(1, visibleWidth(text))),
        }],
      })
    })
    return lines
  }

  // ── bar ───────────────────────────────────────────────────────────────────

  private renderBar(snapshot: AuxiliaryModelsSettingsSnapshot, width: number, bodyRows: number): string {
    let segments: BarSegment[]
    if (bodyRows < 1) {
      segments = [{ text: snapshot.saving ? 'Wait [Esc]' : 'Back [Esc]', priority: 1000, escape: true }]
    } else if (snapshot.saving) {
      segments = [{ text: 'Wait [Esc]', priority: 1000, escape: true }]
    } else if (this.view === 'model-picker' || this.view === 'effort-picker') {
      segments = [
        { text: 'Select [Enter]', priority: 900, action: 'select' },
        { text: 'Back [Esc]', priority: 1000, escape: true },
      ]
    } else {
      const row = this.selectedRow(snapshot)
      const editable = row?.editable === true
      segments = [
        ...editable ? [{ text: 'Model [Enter]', priority: 900, action: 'model' as const }] : [],
        ...editable && row!.canSelectEffort ? [{ text: 'Effort [e]', priority: 850, action: 'effort' as const }] : [],
        ...!snapshot.loading && !snapshot.saving ? [{ text: 'Refresh [r]', priority: 500, action: 'refresh' as const }] : [],
        { text: 'Back [Esc]', priority: 1000, escape: true as const },
      ]
    }
    const layout = layoutActionBarRow(segments, width)
    if (layout.truncated) {
      this.barSpans = []
      return fit(color.textMuted(layout.text), width)
    }
    const paintedSegments: string[] = []
    const spans: { id: string; action: BarAction; startCol: number; endCol: number }[] = []
    for (const span of layout.spans) {
      const segment = segments[span.inputIndex]!
      if (segment.escape) {
        paintedSegments.push(paintActionSpan(span.text, 'secondary'))
        if (!snapshot.saving) this.escapeSpan = { startCol: span.startCol, endCol: span.endCol }
        continue
      }
      if (segment.action === undefined) {
        paintedSegments.push(color.textMuted(span.text))
        continue
      }
      paintedSegments.push(paintActionSpan(span.text, 'primary'))
      spans.push({ id: `bar:${segment.action}`, action: segment.action, startCol: span.startCol, endCol: span.endCol })
      this.paintedActions.add(segment.action)
    }
    this.barSpans = spans
    return fit(paintedSegments.join(ACTION_BAR_SEPARATOR), width)
  }
}
