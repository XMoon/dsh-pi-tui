import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type Focusable, type TuiMouseEvent, type TuiMouseEventResult } from '@xmoon76/pi-tui'
import type { OnboardingIntent } from '../../runtime/config-port.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow } from '../presentation/action-bar.ts'
import { daemonSetupResultLines, type DaemonSetupAction, type DaemonSetupCapability, type DaemonSetupChoice, type DaemonSetupStep } from '../presentation/daemon-setup.ts'
import { sanitizeDisplayText } from '../presentation/terminal-text.ts'
import { color } from '../theme/runtime.ts'

/** Detached choice capture; the command owner re-proves this authority. */
export interface BackendOnboardingStage {
  readonly kind: 'runtime-direct' | 'runtime-daemon' | 'service'
  readonly revision: number
  readonly generation: object
}

export type OnboardingSaveResult =
  | { readonly kind: 'service'; readonly stage: BackendOnboardingStage }
  | { readonly kind: 'failed'; readonly reason: string }

export interface BackendOnboardingOptions {
  readonly stage: BackendOnboardingStage
  readonly setup: Extract<DaemonSetupCapability, { profile: string }>
  save(stage: BackendOnboardingStage, intent: OnboardingIntent, settle: (result: OnboardingSaveResult) => void): void
  install(stage: BackendOnboardingStage, choice: DaemonSetupAction, settle: (steps: readonly DaemonSetupStep[], reason?: string) => void): void
}

type Choice = DaemonSetupChoice | 'choose-daemon' | 'choose-direct' | 'keep-direct'
type Phase =
  | { kind: 'choosing'; selected: Choice }
  | { kind: 'pending'; saving: boolean; steps?: readonly DaemonSetupStep[] }
  | { kind: 'result'; steps?: readonly DaemonSetupStep[]; failure?: string }
type Hit = { id: Choice | 'confirm' | 'cancel'; row: number; start: number; end: number }
type ChoiceRange = { id: Choice; start: number; end: number }

/** One capturing Overlay. Only the command owner can mutate Config or call
 * native administration. The panel grants intent from a real painted frame. */
export class BackendOnboardingPanel implements Component, Focusable {
  private stage: BackendOnboardingStage
  private phase: Phase = { kind: 'choosing', selected: 'later' }
  private offset = 0
  private rows = 1
  private width = 0
  private bodyRows = 0
  private bodyLength = 0
  private ranges: ChoiceRange[] = []
  private riskSeen = new Set<number>()
  private hits: Hit[] = []
  private pressed: Hit | undefined
  private painted = false
  private disposed = false
  private hasFocus = false
  readonly capturesViewportInput = true
  private readonly options: BackendOnboardingOptions
  private readonly requestRender: () => void
  private readonly close: () => void

  constructor(
    options: BackendOnboardingOptions,
    requestRender: () => void,
    close: () => void,
  ) {
    this.options = options
    this.requestRender = requestRender
    this.close = close
    this.stage = options.stage
  }

  get focused(): boolean { return this.hasFocus }
  set focused(value: boolean) {
    const lost = this.hasFocus && !value
    this.hasFocus = value
    if (lost) this.close()
  }

  setMaxRows(rows: number): void {
    this.rows = Math.max(1, rows)
    this.invalidateActions()
  }

  invalidateActions(): void {
    this.painted = false
    this.hits = []
    this.pressed = undefined
  }

  invalidate(): void { this.invalidateActions() }
  dispose(): void { this.disposed = true; this.invalidateActions() }

  private repaint(): void {
    this.invalidateActions()
    this.requestRender()
  }

  private choices(): readonly { id: Choice; label: string }[] {
    if (this.stage.kind === 'service') return this.options.setup.choices
    return this.stage.kind === 'runtime-direct'
      ? [{ id: 'choose-daemon', label: 'Switch to Daemon (Recommended)' }, { id: 'keep-direct', label: 'Keep Direct for now' }, { id: 'later', label: 'Later' }]
      : [{ id: 'choose-daemon', label: 'Daemon (Recommended)' }, { id: 'choose-direct', label: 'Direct' }, { id: 'later', label: 'Later' }]
  }

  private select(id: Choice): void {
    if (this.phase.kind !== 'choosing') return
    this.phase.selected = id
    const range = this.ranges.find(value => value.id === id)
    if (range && this.bodyRows > 0) {
      if (range.start < this.offset) this.offset = range.start
      else if (range.end > this.offset + this.bodyRows) this.offset = Math.max(range.start, range.end - this.bodyRows)
    }
    this.repaint()
  }

  private scroll(delta: number): void {
    this.offset = Math.max(0, Math.min(this.offset + delta, Math.max(0, this.bodyLength - this.bodyRows)))
    this.repaint()
  }

  private save(intent: OnboardingIntent): void {
    const steps = this.phase.kind === 'result' ? this.phase.steps : undefined
    const pending: Phase = { kind: 'pending', saving: true, ...(steps === undefined ? {} : { steps }) }
    this.phase = pending
    this.repaint()
    this.options.save(this.stage, intent, result => {
      if (this.disposed || this.phase !== pending) return
      if (result.kind === 'service') {
        this.stage = result.stage
        this.phase = { kind: 'choosing', selected: 'later' }
        this.riskSeen.clear()
        this.offset = 0
      } else {
        this.phase = { kind: 'result', ...(steps === undefined ? {} : { steps }), failure: result.reason }
        this.offset = 0
      }
      this.repaint()
    })
  }

  private confirm(): void {
    if (!this.painted || !this.hits.some(hit => hit.id === 'confirm')) return
    const phase = this.phase
    if (phase.kind === 'result') {
      this.save({ kind: 'daemon-choice-complete' })
      return
    }
    if (phase.kind !== 'choosing') return
    const choice = phase.selected
    switch (choice) {
      case 'later': this.close(); return
      case 'choose-daemon': this.save({ kind: 'backend', backend: 'daemon' }); return
      case 'choose-direct': this.save({ kind: 'backend', backend: 'direct' }); return
      case 'keep-direct': this.save({ kind: 'keep-direct' }); return
      case 'keep': this.save({ kind: 'daemon-choice-complete' }); return
    }
    const pending: Phase = { kind: 'pending', saving: false }
    this.phase = pending
    this.offset = 0
    this.repaint()
    this.options.install(this.stage, choice, (steps, reason) => {
      if (this.disposed || this.phase !== pending) return
      this.phase = { kind: 'result', steps, ...(reason === undefined ? {} : { failure: reason }) }
      this.offset = 0
      this.repaint()
    })
  }

  handleInput(data: string): void {
    if (this.disposed || !this.hasFocus) return
    this.pressed = undefined
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) { this.close(); return }
    if (!this.painted) return
    if (matchesKey(data, 'enter')) { this.confirm(); return }
    if (matchesKey(data, 'pageUp')) { this.scroll(-Math.max(1, this.bodyRows - 1)); return }
    if (matchesKey(data, 'pageDown')) { this.scroll(Math.max(1, this.bodyRows - 1)); return }
    if (matchesKey(data, 'home')) { this.scroll(-this.bodyLength); return }
    if (matchesKey(data, 'end')) { this.scroll(this.bodyLength); return }
    const delta = matchesKey(data, 'up') || matchesKey(data, 'shift+tab') ? -1
      : matchesKey(data, 'down') || matchesKey(data, 'tab') ? 1 : 0
    if (delta === 0) return
    if (this.phase.kind !== 'choosing') { this.scroll(delta); return }
    const phase = this.phase
    const choices = this.choices()
    const index = choices.findIndex(choice => choice.id === phase.selected)
    this.select(choices[Math.max(0, Math.min(choices.length - 1, index + delta))]!.id)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed || !this.hasFocus || !this.painted) return undefined
    const pressed = this.pressed
    if (event.type === 'press' || event.type === 'click' || event.type === 'wheel') this.pressed = undefined
    if (event.width !== this.width) return undefined
    if (event.type === 'wheel' && event.wheelDelta) {
      this.scroll(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true }
    }
    if (event.button !== 'left') return undefined
    const hit = this.hits.find(value => value.row === event.y && event.x >= value.start && event.x < value.end)
    if (event.type === 'press' && hit) {
      this.pressed = hit
      return { handled: true }
    }
    if (event.type !== 'click' || !hit || !pressed || hit.id !== pressed.id
      || hit.row !== pressed.row || hit.start !== pressed.start || hit.end !== pressed.end) return undefined
    if (hit.id === 'cancel') this.close()
    else if (hit.id === 'confirm') this.confirm()
    else this.select(hit.id)
    return { handled: true }
  }

  render(width: number): string[] {
    if (width !== this.width) {
      this.riskSeen.clear()
      this.invalidateActions()
      this.width = width
    }
    this.hits = []
    const phase = this.phase
    const service = this.stage.kind === 'service'
    const direct = this.stage.kind === 'runtime-direct'
    const title = service ? 'Daemon setup' : direct ? 'Switch to Daemon' : 'Choose your runtime'
    const cancel = phase.kind === 'choosing' ? 'Later [Esc]' : 'Back [Esc]'
    if (this.rows < 3 || width < 3) {
      this.painted = true
      this.pressed = undefined
      if (visibleWidth(cancel) <= width) this.hits.push({ id: 'cancel', row: 0, start: 0, end: visibleWidth(cancel) })
      return [truncateToWidth(color.textDim(cancel), width, '')]
    }
    const body: string[] = []
    const line = (text: string, paint = color.text) => {
      for (const record of sanitizeDisplayText(text).split('\n')) {
        for (const part of wrapTextWithAnsi(record, width)) body.push(paint(part))
      }
    }
    let riskStart = 0
    let riskEnd = 0
    this.ranges = []
    if (phase.kind === 'choosing') {
      line(service ? `Profile: ${this.options.setup.profile}` : `Current and next launch: ${direct ? 'Direct' : 'Daemon'}`, color.textDim)
      riskStart = body.length
      for (const risk of service ? this.options.setup.risk : [
        'Daemon keeps work available after closing the terminal.',
        'Direct runs in this process and may be removed in the next release.',
        'Switching saves the next launch and exits; relaunch to apply.',
      ]) line(risk)
      riskEnd = body.length
      body.push('')
      for (const choice of this.choices()) {
        const start = body.length
        for (const [index, part] of wrapTextWithAnsi(choice.label, Math.max(1, width - 2)).entries()) {
          const selected = phase.selected === choice.id
          body.push((index === 0 && selected ? color.primary('> ') : '  ') + (selected ? color.textStrong(part) : color.text(part)))
        }
        this.ranges.push({ id: choice.id, start, end: body.length })
      }
    } else {
      if (phase.steps !== undefined) body.push(...daemonSetupResultLines(phase.steps, width))
      if (phase.kind === 'pending') line(phase.saving ? 'Saving your choice…' : 'Applying daemon setup…', color.textDim)
      else if (phase.failure !== undefined) line(phase.failure, color.warning)
    }
    this.bodyRows = this.rows - 2
    this.bodyLength = body.length
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, body.length - this.bodyRows)))
    const visibleEnd = this.offset + this.bodyRows
    const lines = [truncateToWidth(color.textStrong(phase.kind === 'result' ? title + ' · Result' : title), width, '…')]
    lines.push(...body.slice(this.offset, visibleEnd))
    let confirm: string | undefined
    if (phase.kind === 'choosing') {
      for (let i = Math.max(this.offset, riskStart); i < Math.min(visibleEnd, riskEnd); i++) this.riskSeen.add(i)
      for (const range of this.ranges) {
        if (range.start < this.offset || range.end > visibleEnd) continue
        for (let i = range.start; i < range.end; i++) this.hits.push({ id: range.id, row: i - this.offset + 1, start: 0, end: visibleWidth(body[i]!) })
        if (range.id === phase.selected && (range.id === 'later' || this.riskSeen.size === riskEnd - riskStart)) {
          const migration = direct ? range.id === 'choose-daemon' : !service && range.id === 'choose-direct'
          confirm = migration ? 'Save and exit [Enter]' : 'Confirm [Enter]'
        }
      }
    } else if (phase.kind === 'result' && phase.failure === undefined) confirm = 'Done [Enter]'
    const segments = [
      ...(confirm === undefined ? [] : [{ text: confirm, priority: 7, id: 'confirm' as const }]),
      ...(phase.kind === 'choosing' ? [{ text: 'Up/Down choose', priority: 3 }] : []),
      ...(body.length > this.bodyRows ? [{ text: 'PgUp/PgDn scroll', priority: 4 }] : []),
      { text: cancel, priority: 8, id: 'cancel' as const },
    ]
    const bar = layoutActionBarRow(segments, width)
    lines.push(bar.truncated ? color.textDim(bar.text) : bar.spans.map(span => {
      const segment = segments[span.inputIndex]!
      if ('id' in segment && segment.id !== undefined) {
        this.hits.push({ id: segment.id, row: lines.length, start: span.startCol, end: span.endCol })
        return color.primary(span.text)
      }
      return color.textDim(span.text)
    }).join(color.textMuted(ACTION_BAR_SEPARATOR)))
    this.painted = true
    return lines
  }
}
