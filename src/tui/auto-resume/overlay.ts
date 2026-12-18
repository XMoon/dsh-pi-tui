/**
 * The ONE PiTui decision overlay for optional official Host Session
 * auto-resume. It projects the latest whole view from the semantic port,
 * owns only local interaction state (cursor, scroll, unchecked set, in-flight
 * decision view) and never keeps a second Host state.
 *
 * Every painted action and every reachable session row is both keyboard- and
 * pointer-operable. All Host-provided strings pass the canonical display
 * sanitizers before styling; the press/release fence and painted geometry are
 * invalidated by any frame or size change.
 *
 * @module @xmoon76/dsh-pi-tui/tui/auto-resume/overlay
 */

import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import type { OwnedRunner } from '../../tui-app.ts'
import type {
  SessionAutoResumeDecision,
  SessionAutoResumeItem,
  SessionAutoResumePort,
  SessionAutoResumeReportItem,
  SessionAutoResumeStatus,
  SessionAutoResumeView,
} from '../../runtime/session-auto-resume-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { color } from '../theme/runtime.ts'
import {
  sanitizeDisplaySegment,
  sanitizeDisplayText,
} from '../presentation/terminal-text.ts'

export interface SessionAutoResumeOverlayOptions {
  readonly port: SessionAutoResumePort
  readonly openSession: (sessionId: string) => void
  readonly close: () => void
  readonly requestRender: () => void
  readonly runOwned: OwnedRunner
}

type EntryKind = 'awaiting' | 'progress' | 'earlier' | 'action'

interface PlacedEntry {
  readonly key: string
  readonly kind: EntryKind
  readonly sessionId?: string
  readonly action?: SessionAutoResumeDecision
}

type Draft =
  | { readonly kind: 'static'; readonly lines: readonly string[] }
  | {
      readonly kind: 'entry'
      readonly entry: PlacedEntry
      readonly paint: (focused: boolean) => readonly string[]
    }

interface PaintedLine {
  readonly text: string
  readonly entry?: PlacedEntry
}

type PaintedHit =
  | {
      readonly kind: 'esc'
      readonly row: number
      readonly startCol: number
      readonly endCol: number
      readonly identity: string
    }
  | {
      readonly kind: 'entry'
      readonly row: number
      readonly startCol: number
      readonly endCol: number
      readonly identity: string
      readonly entry: PlacedEntry
    }

interface PressedHit {
  readonly x: number
  readonly y: number
  readonly identity: string
}

interface OverlayLayout {
  readonly rows: string[]
  readonly hits: PaintedHit[]
  readonly entries: readonly PlacedEntry[]
  readonly bodyRows: number
  readonly maxScroll: number
}

const FAILURE_COPY: Readonly<Record<string, string>> = {
  'session/agent-busy': 'The session is busy. Try continuing it later.',
  'session/writer-held': 'Another instance of the app is using this session.',
  'SESSION_AUTO_RESUME_UNFLUSHED': 'The continuation message may not have been saved.',
}

const STATUS_LABEL: Readonly<Record<SessionAutoResumeStatus, string>> = {
  'awaiting-decision': 'Awaiting decision',
  'queued': 'Queued',
  'resuming': 'Resuming',
  'resumed': 'Resumed',
  'failed': 'Failed',
}

const RUN_TIME_FORMAT = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeStyle: 'short',
})

function clampIndex(index: number, length: number): number {
  return length <= 0 ? 0 : Math.max(0, Math.min(length - 1, index))
}

function displayName(item: { readonly title?: string; readonly sessionId: string }): string {
  const title = item.title === undefined ? '' : sanitizeDisplaySegment(item.title).trim()
  if (title !== '') return title
  const sessionId = sanitizeDisplaySegment(item.sessionId).trim()
  return sessionId !== '' ? sessionId : 'Untitled session'
}

function reasonText(item: SessionAutoResumeItem | SessionAutoResumeReportItem): string | undefined {
  if (item.errorCode !== undefined) {
    const mapped = FAILURE_COPY[item.errorCode]
    if (mapped !== undefined) return mapped
  }
  if (item.error !== undefined && item.error !== '') return item.error
  return undefined
}

function statusInk(status: SessionAutoResumeStatus, text: string): string {
  switch (status) {
    case 'failed': return color.error(text)
    case 'resumed': return color.success(text)
    case 'resuming': return color.primary(text)
    case 'queued':
    case 'awaiting-decision': return color.textDim(text)
  }
}

function formatStartedAt(value: number): string {
  return Number.isFinite(value) ? RUN_TIME_FORMAT.format(new Date(value)) : 'unknown time'
}

function summaryText(items: readonly SessionAutoResumeReportItem[]): string {
  const resumed = items.filter(item => item.status === 'resumed').length
  const failed = items.filter(item => item.status === 'failed').length
  return `Resumed ${resumed} · Failed ${failed}`
}

function wrapParagraph(
  text: string,
  width: number,
  paint: (line: string) => string,
): string[] {
  const available = Math.max(1, Math.floor(width))
  return wrapTextWithAnsi(text, available).map(line =>
    paint(truncateToWidth(line, available, '…')))
}

export class SessionAutoResumeOverlay implements Component {
  /** PageUp/PageDown scroll this overlay's own body, never the transcript
   * viewport behind it. */
  readonly capturesViewportInput = true
  private readonly host: SessionAutoResumeOverlayOptions
  private readonly unsubscribe: () => void
  private view: SessionAutoResumeView | null
  private excluded = new Set<string>()
  private sentFromView: SessionAutoResumeView | null = null
  private failure: string | undefined
  private closing = false
  private disposed = false
  private maxRows = 1
  private scrollTop = 0
  private scrollToCursor = false
  private cursorKey: string | undefined
  private cursorIndex = 0
  private paintedWidth = 0
  private paintedRows = 0
  private paintedHits: readonly PaintedHit[] = []
  private paintedEntries: readonly PlacedEntry[] = []
  private entryByKey = new Map<string, PlacedEntry>()
  private paintedBodyRows = 0
  private paintedMaxScroll = 0
  private pressed: PressedHit | undefined

  constructor(options: SessionAutoResumeOverlayOptions) {
    this.host = options
    const snapshot = options.port.getSnapshot()
    this.view = snapshot.availability === 'available' ? snapshot.view : null
    this.unsubscribe = options.port.subscribe(() => {
      this.onPortChange()
    })
  }

  setMaxRows(rows: number): void {
    const next = Math.max(0, Math.floor(rows))
    if (next === this.maxRows) return
    this.maxRows = next
    this.invalidatePaint()
  }

  invalidate(): void {
    this.invalidatePaint()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.paintedHits = []
    this.paintedEntries = []
    this.entryByKey.clear()
    this.pressed = undefined
  }

  handleInput(data: string): void {
    if (this.disposed) return
    if (matchesKey(data, 'escape')) {
      this.host.close()
      return
    }
    if (matchesKey(data, 'up')) {
      this.moveCursor(-1)
      return
    }
    if (matchesKey(data, 'down')) {
      this.moveCursor(1)
      return
    }
    const page = Math.max(1, this.paintedBodyRows)
    if (matchesKey(data, 'pageUp')) {
      this.moveCursor(-page)
      return
    }
    if (matchesKey(data, 'pageDown')) {
      this.moveCursor(page)
      return
    }
    if (matchesKey(data, 'home')) {
      this.moveCursor(-this.paintedEntries.length)
      return
    }
    if (matchesKey(data, 'end')) {
      this.moveCursor(this.paintedEntries.length)
      return
    }
    const entry = this.currentEntry()
    if (entry === undefined) return
    if (matchesKey(data, 'space')) {
      if (!this.isPending() && entry.kind === 'awaiting' && entry.sessionId !== undefined) {
        this.toggleAwaiting(entry.sessionId)
      }
      return
    }
    if (matchesKey(data, 'a')) {
      const view = this.view
      if (view !== null && !this.isPending()) {
        const awaiting = this.awaitingItems(view)
        if (awaiting.length > 0 && awaiting.length <= view.selectionLimit) {
          if (this.excluded.size === 0) {
            this.excluded = new Set(awaiting.map(item => item.sessionId))
          } else {
            this.excluded = new Set()
          }
          this.commit()
        }
      }
      return
    }
    if (!matchesKey(data, 'enter')) return
    if (entry.kind === 'action' && entry.action !== undefined) {
      if (!this.isPending()) this.submitDecision(entry.action)
      return
    }
    if ((entry.kind === 'progress' || entry.kind === 'earlier') && entry.sessionId !== undefined) {
      this.host.openSession(entry.sessionId)
      return
    }
    if (entry.kind === 'awaiting' && entry.sessionId !== undefined && !this.isPending()) {
      this.toggleAwaiting(entry.sessionId)
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (event.type === 'drag') {
      this.pressed = undefined
      return undefined
    }
    if (Math.floor(event.width) !== this.paintedWidth || Math.floor(event.height) !== this.paintedRows) {
      this.pressed = undefined
      return { handled: true }
    }
    if (event.type === 'wheel') {
      this.pressed = undefined
      const step = this.wheelDelta(event)
      if (step !== 0) this.scrollBy(step, this.paintedMaxScroll)
      return { handled: true, render: true }
    }
    if (event.type !== 'press' && event.type !== 'click') return undefined
    if (event.button !== 'left') {
      this.pressed = undefined
      return { handled: true }
    }
    const hit = this.resolveHit(event.x, event.y)
    if (event.type === 'press') {
      this.pressed = hit === undefined ? undefined : { x: event.x, y: event.y, identity: hit.identity }
      return { handled: true }
    }
    const pressed = this.pressed
    this.pressed = undefined
    if (pressed === undefined || hit === undefined
      || pressed.x !== event.x || pressed.y !== event.y
      || pressed.identity !== hit.identity) {
      return { handled: true }
    }
    if (hit.kind === 'esc') {
      this.host.close()
      return { handled: true, render: true }
    }
    this.activateEntry(hit.entry)
    return { handled: true, render: true }
  }

  render(width: number): string[] {
    if (this.disposed) return []
    const available = Math.max(1, Math.floor(width))
    const layout = this.layout(available)
    if (available !== this.paintedWidth || layout.rows.length !== this.paintedRows) {
      this.pressed = undefined
    }
    this.paintedWidth = available
    this.paintedRows = layout.rows.length
    this.paintedHits = layout.hits
    this.paintedEntries = layout.entries
    this.entryByKey = new Map(layout.entries.map(entry => [entry.key, entry]))
    this.paintedBodyRows = layout.bodyRows
    this.paintedMaxScroll = layout.maxScroll
    return layout.rows
  }

  private invalidatePaint(): void {
    this.paintedWidth = 0
    this.paintedRows = 0
    this.paintedHits = []
    this.paintedBodyRows = 0
    this.paintedMaxScroll = 0
    this.pressed = undefined
  }

  private commit(): void {
    this.invalidatePaint()
    this.host.requestRender()
  }

  private onPortChange(): void {
    if (this.disposed) return
    const snapshot = this.host.port.getSnapshot()
    const view = snapshot.availability === 'available' ? snapshot.view : null
    if (view === null || (view.items.length === 0 && view.earlierRuns.length === 0)) {
      if (!this.closing) {
        this.closing = true
        this.host.close()
      }
      return
    }
    const changed = this.view !== view
    this.view = view
    if (changed) {
      const awaitingIds = new Set(this.awaitingItems(view).map(item => item.sessionId))
      for (const sessionId of [...this.excluded]) {
        if (!awaitingIds.has(sessionId)) this.excluded.delete(sessionId)
      }
      this.failure = undefined
      this.scrollToCursor = true
      this.paintedEntries = []
      this.entryByKey.clear()
    }
    this.invalidatePaint()
    this.host.requestRender()
  }

  private awaitingItems(view: SessionAutoResumeView): readonly SessionAutoResumeItem[] {
    return view.items.filter(item => item.status === 'awaiting-decision')
  }

  private isPending(): boolean {
    return this.view !== null && this.sentFromView === this.view
  }

  private currentEntry(): PlacedEntry | undefined {
    if (this.cursorKey === undefined) return undefined
    return this.entryByKey.get(this.cursorKey)
  }

  private moveCursor(delta: number): void {
    if (this.paintedEntries.length === 0) return
    const current = this.paintedEntries.findIndex(entry => entry.key === this.cursorKey)
    const base = current < 0 ? clampIndex(this.cursorIndex, this.paintedEntries.length) : current
    const next = clampIndex(base + delta, this.paintedEntries.length)
    const entry = this.paintedEntries[next]
    if (entry === undefined) return
    this.cursorIndex = next
    this.cursorKey = entry.key
    this.scrollToCursor = true
    this.commit()
  }

  private toggleAwaiting(sessionId: string): void {
    const next = new Set(this.excluded)
    if (next.has(sessionId)) next.delete(sessionId)
    else next.add(sessionId)
    this.excluded = next
    this.commit()
  }

  private submitDecision(decision: SessionAutoResumeDecision): void {
    if (this.disposed || this.view === null || this.isPending()) return
    const decisionView = this.view
    this.sentFromView = decisionView
    this.failure = undefined
    this.commit()
    this.host.runOwned('auto-resume decision', () => this.host.port.decide(decision), {
      onResult: (accepted) => {
        if (this.disposed || accepted) return
        this.finishFailedDecision(decisionView, 'The Host did not accept the decision.')
      },
      onError: (error) => {
        if (this.disposed) return
        this.finishFailedDecision(decisionView, `Auto-resume failed: ${safeErrorMessage(error)}`)
      },
      onCancel: () => {
        if (this.disposed) return
        this.finishFailedDecision(decisionView, 'Auto-resume was cancelled.')
      },
    })
  }

  private finishFailedDecision(decisionView: SessionAutoResumeView, message: string): void {
    if (this.sentFromView !== decisionView) return
    this.sentFromView = null
    this.failure = message
    this.commit()
  }

  private activateEntry(entry: PlacedEntry): void {
    switch (entry.kind) {
      case 'awaiting':
        if (!this.isPending() && entry.sessionId !== undefined) this.toggleAwaiting(entry.sessionId)
        return
      case 'progress':
      case 'earlier':
        if (entry.sessionId !== undefined) this.host.openSession(entry.sessionId)
        return
      case 'action':
        if (!this.isPending() && entry.action !== undefined) this.submitDecision(entry.action)
        return
    }
  }

  private resolveHit(x: number, y: number): PaintedHit | undefined {
    return this.paintedHits.find(hit => hit.row === y && x >= hit.startCol && x < hit.endCol)
  }

  private wheelDelta(event: TuiMouseEvent): number {
    const delta = event.wheelDelta ?? 0
    if (!Number.isFinite(delta) || delta === 0) return 0
    return Math.sign(delta) * Math.min(Math.ceil(Math.abs(delta)), Math.max(1, this.paintedBodyRows))
  }

  private scrollBy(delta: number, limit: number): void {
    const next = Math.max(0, Math.min(limit, this.scrollTop + delta))
    if (next === this.scrollTop) return
    this.scrollTop = next
    this.scrollToCursor = false
    this.commit()
  }

  private addParagraph(
    drafts: Draft[],
    text: string,
    width: number,
    paint: (line: string) => string,
  ): void {
    for (const line of wrapParagraph(text, width, paint)) {
      drafts.push({ kind: 'static', lines: [line] })
    }
  }

  private addAction(
    drafts: Draft[],
    width: number,
    key: string,
    label: string,
    action: SessionAutoResumeDecision,
    enabled: boolean,
    disabledReason: string | undefined,
  ): void {
    if (!enabled) {
      const text = disabledReason === undefined ? label : `${label} · ${disabledReason}`
      drafts.push({
        kind: 'static',
        lines: [truncateToWidth(color.textDim(text), width, '…')],
      })
      return
    }
    const entry: PlacedEntry = { key, kind: 'action', action }
    drafts.push({
      kind: 'entry',
      entry,
      paint: (focused) => {
        if (focused) {
          return [truncateToWidth(`${color.primary('> ')}${color.textStrong(label)}`, width, '…')]
        }
        return [truncateToWidth(color.primary(label), width, '…')]
      },
    })
  }

  private itemDraft(
    width: number,
    key: string,
    kind: 'progress' | 'earlier',
    sessionId: string,
    name: string,
    status: SessionAutoResumeStatus,
    reason: string | undefined,
  ): Draft {
    const entry: PlacedEntry = { key, kind, sessionId }
    const statusLabel = STATUS_LABEL[status]
    return {
      kind: 'entry',
      entry,
      paint: (focused) => {
        const prefix = focused ? color.primary('> ') : '  '
        const nameWidth = Math.max(1, width - visibleWidth(statusLabel) - 6)
        const shownName = truncateToWidth(name, nameWidth, '…')
        const paintedName = focused ? color.textStrong(shownName) : color.text(shownName)
        const line = `${prefix}${paintedName}  ${statusInk(status, statusLabel)}`
        const lines = [truncateToWidth(line, width, '…')]
        if (reason !== undefined) {
          const text = sanitizeDisplayText(reason)
          const indent = '  '
          const contentWidth = Math.max(1, width - indent.length)
          for (const wrapped of wrapTextWithAnsi(text, contentWidth)) {
            lines.push(truncateToWidth(`${indent}${color.textDim(wrapped)}`, width, '…'))
          }
        }
        return lines
      },
    }
  }

  private buildDrafts(width: number): Draft[] {
    const drafts: Draft[] = []
    const view = this.view
    if (view === null) {
      this.addParagraph(drafts, 'Session auto-resume state is unavailable.', width, color.textDim)
      return drafts
    }
    const pending = this.isPending()
    if (this.failure !== undefined) {
      this.addParagraph(drafts, `✗ ${sanitizeDisplayText(this.failure)}`, width, color.error)
    }
    const awaiting = this.awaitingItems(view)
    const progress = view.items.filter(item => item.status !== 'awaiting-decision')
    const earlierRuns = view.earlierRuns

    if (awaiting.length > 0) {
      drafts.push({
        kind: 'static',
        lines: [truncateToWidth(color.textStrong(`Awaiting decision (${awaiting.length})`), width, '…')],
      })
      this.addParagraph(
        drafts,
        view.previousRun === 'unsettled'
          ? 'The Host quit soon after starting; choose which sessions to resume.'
          : 'The model is told about the restart in each session you resume.',
        width,
        color.textDim,
      )
      const bulk = awaiting.length > view.selectionLimit
      if (bulk) {
        this.addParagraph(
          drafts,
          `Bulk mode: ${awaiting.length} sessions exceed the selection limit ${view.selectionLimit}; resume all or dismiss all.`,
          width,
          color.textDim,
        )
        const allIds = awaiting.map(item => item.sessionId)
        this.addAction(
          drafts,
          width,
          'action:resume-all',
          `Resume all (${allIds.length})`,
          { resume: allIds, dismiss: [] },
          !pending,
          pending ? 'sending' : undefined,
        )
        this.addAction(
          drafts,
          width,
          'action:dismiss-all',
          'Dismiss all',
          { resume: [], dismiss: allIds },
          !pending,
          pending ? 'sending' : undefined,
        )
      } else {
        for (const item of awaiting) {
          const key = `awaiting:${item.sessionId}`
          const entry: PlacedEntry = { key, kind: 'awaiting', sessionId: item.sessionId }
          const checked = !this.excluded.has(item.sessionId)
          const name = displayName(item)
          drafts.push({
            kind: 'entry',
            entry,
            paint: (focused) => {
              const prefix = focused ? color.primary('> ') : '  '
              const box = checked ? color.primary('[x]') : color.textDim('[ ]')
              const shownName = truncateToWidth(name, Math.max(1, width - 7), '…')
              const paintedName = focused ? color.textStrong(shownName) : color.text(shownName)
              return [truncateToWidth(`${prefix}${box} ${paintedName}`, width, '…')]
            },
          })
        }
        const selected = awaiting
          .filter(item => !this.excluded.has(item.sessionId))
          .map(item => item.sessionId)
        const dismissed = awaiting
          .filter(item => this.excluded.has(item.sessionId))
          .map(item => item.sessionId)
        this.addAction(
          drafts,
          width,
          'action:resume-selected',
          `Resume selected (${selected.length})`,
          { resume: selected, dismiss: dismissed },
          !pending && selected.length > 0,
          pending ? 'sending' : selected.length === 0 ? 'select a session' : undefined,
        )
        this.addAction(
          drafts,
          width,
          'action:dismiss-all',
          'Dismiss all',
          { resume: [], dismiss: awaiting.map(item => item.sessionId) },
          !pending,
          pending ? 'sending' : undefined,
        )
      }
    }

    if (progress.length > 0) {
      const done = progress.filter(item => item.status === 'resumed' || item.status === 'failed').length
      drafts.push({
        kind: 'static',
        lines: [truncateToWidth(color.textStrong(`Progress (${done}/${progress.length})`), width, '…')],
      })
      for (const item of progress) {
        drafts.push(this.itemDraft(
          width,
          `progress:${item.sessionId}`,
          'progress',
          item.sessionId,
          displayName(item),
          item.status,
          reasonText(item),
        ))
      }
      if (done === progress.length) {
        this.addAction(
          drafts,
          width,
          'action:close-report',
          'Close report',
          { resume: [], dismiss: progress.map(item => item.sessionId) },
          !pending,
          pending ? 'sending' : undefined,
        )
      }
    }

    if (earlierRuns.length > 0) {
      drafts.push({
        kind: 'static',
        lines: [truncateToWidth(color.textStrong(`Earlier runs (${earlierRuns.length})`), width, '…')],
      })
      for (const run of earlierRuns) {
        drafts.push({
          kind: 'static',
          lines: [truncateToWidth(color.text(`Restart at ${formatStartedAt(run.startedAt)}`), width, '…')],
        })
        this.addParagraph(drafts, summaryText(run.items), width, color.textDim)
        for (const item of run.items) {
          drafts.push(this.itemDraft(
            width,
            `earlier:${run.runId}:${item.sessionId}`,
            'earlier',
            item.sessionId,
            displayName(item),
            item.status,
            reasonText(item),
          ))
        }
        this.addAction(
          drafts,
          width,
          `action:acknowledge:${run.runId}`,
          'Acknowledge',
          { resume: [], dismiss: [], acknowledge: [run.runId] },
          !pending,
          pending ? 'sending' : undefined,
        )
      }
    }
    return drafts
  }

  private footerHints(entries: readonly PlacedEntry[]): string[] {
    const hints: string[] = []
    if (entries.length > 0) hints.push('↑↓ move')
    const view = this.view
    if (view !== null) {
      const awaiting = this.awaitingItems(view)
      if (awaiting.length > 0 && awaiting.length <= view.selectionLimit) {
        hints.push('Space toggle')
        hints.push('a all')
      }
    }
    if (entries.some(entry => entry.kind === 'action')) hints.push('Enter select')
    if (entries.some(entry => entry.kind === 'progress' || entry.kind === 'earlier')) {
      hints.push('Enter open')
    }
    return hints
  }

  private renderFooter(
    width: number,
    hints: readonly string[],
  ): { readonly text: string; readonly esc?: { readonly startCol: number; readonly endCol: number } } {
    const escLabel = 'Esc close'
    const chosen = [...hints]
    while (chosen.length > 0) {
      const plain = [...chosen, escLabel].join(' · ')
      if (visibleWidth(plain) <= width) break
      chosen.pop()
    }
    const prefix = chosen.length === 0 ? '' : `${chosen.join(' · ')} · `
    const start = visibleWidth(prefix)
    const end = start + visibleWidth(escLabel)
    if (end > width) {
      return { text: truncateToWidth(color.primary(escLabel), width, '…') }
    }
    return {
      text: `${color.textMuted(prefix)}${color.primary(escLabel)}`,
      esc: { startCol: start, endCol: end },
    }
  }

  private layout(width: number): OverlayLayout {
    const drafts = this.buildDrafts(width)
    const entries = drafts.flatMap(draft => draft.kind === 'entry' ? [draft.entry] : [])
    const keys = entries.map(entry => entry.key)
    let nextIndex = this.cursorKey === undefined ? -1 : keys.indexOf(this.cursorKey)
    if (nextIndex < 0) nextIndex = clampIndex(this.cursorIndex, keys.length)
    const focusedKey = keys[nextIndex]
    this.cursorKey = focusedKey
    this.cursorIndex = keys.length === 0 ? 0 : nextIndex

    const lines: PaintedLine[] = []
    for (const draft of drafts) {
      if (draft.kind === 'static') {
        for (const text of draft.lines) {
          lines.push({ text: truncateToWidth(text, width, '…') })
        }
        continue
      }
      const focused = draft.entry.key === focusedKey
      draft.paint(focused).forEach((text, index) => {
        lines.push({
          text: truncateToWidth(text, width, '…'),
          ...(index === 0 ? { entry: draft.entry } : {}),
        })
      })
    }

    const hints = this.footerHints(entries)
    const footer = this.renderFooter(width, hints)
    if (this.maxRows <= 0) {
      return { rows: [], hits: [], entries, bodyRows: 0, maxScroll: 0 }
    }
    if (this.maxRows === 1) {
      const hits: PaintedHit[] = []
      if (footer.esc !== undefined) {
        hits.push({
          kind: 'esc',
          row: 0,
          startCol: footer.esc.startCol,
          endCol: footer.esc.endCol,
          identity: `esc:0:${footer.esc.startCol}:${footer.esc.endCol}`,
        })
      }
      return { rows: [footer.text], hits, entries, bodyRows: 0, maxScroll: 0 }
    }

    const visibleRows = Math.max(0, this.maxRows - 2)
    const focusedLine = lines.findIndex(line => line.entry?.key === focusedKey)
    if (visibleRows > 0 && focusedLine >= 0 && this.scrollToCursor) {
      if (focusedLine < this.scrollTop) {
        this.scrollTop = focusedLine
      } else if (focusedLine >= this.scrollTop + visibleRows) {
        this.scrollTop = focusedLine - visibleRows + 1
      }
    }
    const maxScroll = Math.max(0, lines.length - visibleRows)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))
    this.scrollToCursor = false

    const rows: string[] = [truncateToWidth(color.textStrong('Session auto-resume'), width, '…')]
    const hits: PaintedHit[] = []
    const visible = lines.slice(this.scrollTop, this.scrollTop + visibleRows)
    for (const line of visible) {
      const row = rows.length
      rows.push(line.text)
      if (line.entry !== undefined) {
        hits.push({
          kind: 'entry',
          row,
          startCol: 0,
          endCol: Math.max(1, visibleWidth(line.text)),
          identity: line.entry.key,
          entry: line.entry,
        })
      }
    }
    const footerRow = rows.length
    rows.push(footer.text)
    if (footer.esc !== undefined) {
      hits.push({
        kind: 'esc',
        row: footerRow,
        startCol: footer.esc.startCol,
        endCol: footer.esc.endCol,
        identity: `esc:${footerRow}:${footer.esc.startCol}:${footer.esc.endCol}`,
      })
    }
    return { rows, hits, entries, bodyRows: visible.length, maxScroll }
  }
}
