/**
 * Frameless transcript Pane for one Action Card below a completed answer.
 *
 * The component owns only presentation geometry: it paints the card's header,
 * title/package, description, status, blocked install scripts and (on a real
 * pointer surface) exact action hit ranges. State, decisions and Host actions
 * belong to the pure projection and the TuiApp integration.
 *
 * @module @xmoon76/dsh-pi-tui/tui/components/action-card-tail
 */

import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@xmoon76/pi-tui'
import { color } from '../theme/runtime.ts'
import {
  sanitizeDisplaySegment,
  sanitizeDisplayText,
} from '../presentation/terminal-text.ts'
import type {
  ActionCardAction,
  ActionCardTone,
  ActionCardViewModel,
} from '../presentation/action-cards.ts'

/** One painted action cell of an Action Card tail, in component coordinates. */
export interface ActionCardActionHit {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly cardId: ActionCardViewModel['cardId']
  readonly actionId: string
}

/** Minimum transcript content width at which Fullscreen paints header Details. */
export const ACTION_CARD_ACTION_MIN_WIDTH = 56

const ACTION_INDENT = 2
const ACTION_SEPARATOR = ' · '
const SLASH_HINT = ' · /card'

interface ActionCardFrame {
  readonly rows: string[]
  readonly hits: readonly ActionCardActionHit[]
}

function paintStatus(status: string, tone: ActionCardTone): string {
  switch (tone) {
    case 'warning': return color.warning(status)
    case 'error': return color.error(status)
    case 'textMuted': return color.textMuted(status)
    case 'textDim': return color.textDim(status)
  }
}

function indentOf(width: number): number {
  return Math.min(ACTION_INDENT, Math.max(0, width - 1))
}

function fitActionLine(
  actions: readonly ActionCardAction[],
  width: number,
  indent: number,
): ActionCardAction[] {
  const room = Math.max(1, width - indent)
  for (const candidate of [actions, actions.slice(0, 1)]) {
    if (candidate.length === 0) continue
    const total = candidate.reduce((sum, action, index) =>
      sum + visibleWidth(sanitizeDisplaySegment(action.label)) + (index === 0 ? 0 : visibleWidth(ACTION_SEPARATOR)), 0)
    if (total <= room) return [...candidate]
  }
  return []
}

function wrapRows(text: string, width: number, paint: (line: string) => string): string[] {
  const lines = wrapTextWithAnsi(text, Math.max(1, width))
  return lines.map(line => paint(truncateToWidth(line, Math.max(1, width), '…')))
}

/**
 * Render one Action Card Pane at its transcript content width (the right
 * gutter is already removed by the transcript wrapper; never subtract it
 * again).
 */
export class ActionCardTailComponent implements Component {
  private readonly viewModel: ActionCardViewModel
  private readonly pointerActions: boolean
  private readonly cached = new Map<number, ActionCardFrame>()
  private paintedWidth = 0
  private paintedHits: readonly ActionCardActionHit[] = []

  constructor(
    viewModel: ActionCardViewModel,
    options: { readonly pointerActions?: boolean } = {},
  ) {
    this.viewModel = viewModel
    this.pointerActions = options.pointerActions === true
  }

  invalidate(): void {
    this.cached.clear()
    this.paintedWidth = 0
    this.paintedHits = []
  }

  /** The painted action cells of the LAST `render(width)`; stale widths
   * return no hit ranges. */
  paintedActionHits(width: number): readonly ActionCardActionHit[] {
    if (Math.max(1, Math.floor(width)) !== this.paintedWidth) return []
    return this.paintedHits
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const previous = this.cached.get(safeWidth)
    if (previous !== undefined) {
      this.paintedWidth = safeWidth
      this.paintedHits = previous.hits
      return previous.rows
    }
    const vm = this.viewModel
    const indent = indentOf(safeWidth)
    const indentText = ' '.repeat(indent)
    const inner = Math.max(1, safeWidth - indent)
    const pointer = this.pointerActions

    const hasExecutable = vm.actions.length > 0 || vm.headerAction !== undefined
    const actionCandidates = pointer && vm.actions.length > 0
      ? fitActionLine(vm.actions, safeWidth, indent)
      : []
    const headerHint = pointer
      ? (vm.actions.length > 0 && actionCandidates.length === 0 ? SLASH_HINT : '')
      : (hasExecutable ? SLASH_HINT : '')
    const headerBase = sanitizeDisplaySegment(vm.headerContext)
    let headerLeft = `${headerBase}${headerHint}`
    if (headerHint !== '' && visibleWidth(headerLeft) > safeWidth) {
      const compactBase = headerBase.replace(/ · official$/u, '')
      const compactLeft = `${compactBase}${headerHint}`
      headerLeft = visibleWidth(compactLeft) <= safeWidth ? compactLeft : '/card'
    }

    const rows: string[] = []
    const hits: ActionCardActionHit[] = []

    // Header row: quiet context ink; Details is a right-aligned affordance
    // only when the whole left text and verb fit, and only in Fullscreen.
    const details = pointer && safeWidth >= ACTION_CARD_ACTION_MIN_WIDTH
      && vm.headerAction?.id === 'details'
      ? vm.headerAction
      : undefined
    const detailsLabel = details === undefined ? '' : sanitizeDisplaySegment(details.label)
    if (details !== undefined
      && visibleWidth(headerLeft) + 2 + visibleWidth(detailsLabel) <= safeWidth) {
      const gap = Math.max(2, safeWidth - visibleWidth(headerLeft) - visibleWidth(detailsLabel))
      const startCol = visibleWidth(headerLeft) + gap
      rows.push(`${color.textDim(headerLeft)}${' '.repeat(gap)}${color.primary(detailsLabel)}`)
      hits.push({ row: 0, startCol, endCol: startCol + visibleWidth(detailsLabel), cardId: vm.cardId, actionId: details.id })
    } else {
      rows.push(truncateToWidth(color.textDim(headerLeft), safeWidth, '…'))
    }
    const compact = vm.kind === 'plugin' && (vm.settled || vm.readOnly)
    const paintActions = (): void => {
      if (!pointer || actionCandidates.length === 0) return
      const row = rows.length
      let line = indentText
      let col = indent
      actionCandidates.forEach((action, index) => {
        if (index > 0) {
          line += color.textMuted(ACTION_SEPARATOR)
          col += visibleWidth(ACTION_SEPARATOR)
        }
        const label = sanitizeDisplaySegment(action.label)
        const startCol = col
        col += visibleWidth(label)
        line += color.primary(label)
        hits.push({ row, startCol, endCol: col, cardId: vm.cardId, actionId: action.id })
      })
      rows.push(truncateToWidth(line, safeWidth, '…'))
    }

    if (compact) {
      const title = sanitizeDisplaySegment(vm.title)
      const titleText = `${indentText}${color.textDim(title)}`
      const status = vm.status === undefined ? '' : `  ${paintStatus(vm.status, vm.statusTone)}`
      rows.push(truncateToWidth(`${titleText}${status}`, safeWidth, '…'))
      paintActions()
    } else {
      // Title row; truncate the package first, then drop it on narrow widths.
      const title = sanitizeDisplaySegment(vm.title)
      const packageName = vm.packageName === undefined ? undefined : sanitizeDisplaySegment(vm.packageName)
      let titleLine: string
      if (packageName !== undefined && packageName !== '') {
        const full = `${title}  (${packageName})`
        if (visibleWidth(full) <= inner) {
          titleLine = `${color.textStrong(title)}${color.textDim(`  (${packageName})`)}`
        } else {
          const packageRoom = inner - visibleWidth(title) - 4
          if (packageRoom >= 1) {
            const fittedPackage = truncateToWidth(packageName, packageRoom, '…')
            titleLine = `${color.textStrong(title)}${color.textDim(`  (${fittedPackage})`)}`
          } else {
            titleLine = color.textStrong(truncateToWidth(title, inner, '…'))
          }
        }
      } else {
        titleLine = color.textStrong(truncateToWidth(title, inner, '…'))
      }
      rows.push(`${indentText}${titleLine}`)

      const description = sanitizeDisplayText(vm.description).replace(/\s+/g, ' ').trim()
      if (description !== '' && vm.pendingBuilds.length === 0) {
        const wrapped = wrapTextWithAnsi(description, inner)
        if (wrapped.length > 0) {
          rows.push(`${indentText}${color.textDim(truncateToWidth(wrapped[0]!, inner, '…'))}`)
        }
        if (wrapped.length > 1) {
          const rest = wrapped.slice(1).join(' ')
          rows.push(`${indentText}${color.textDim(truncateToWidth(rest, inner, '…'))}`)
        }
      }
      if (vm.status !== undefined) {
        rows.push(truncateToWidth(`${indentText}${paintStatus(vm.status, vm.statusTone)}`, safeWidth, '…'))
      }
      if (vm.error !== undefined) {
        const error = sanitizeDisplayText(vm.error).replace(/\s+/g, ' ').trim()
        if (error !== '') {
          for (const line of wrapRows(error, inner, color.error)) rows.push(`${indentText}${line}`)
        }
      }
      if (vm.pendingBuilds.length > 0) {
        const names = vm.pendingBuilds.map(build => sanitizeDisplaySegment(build)).join(', ')
        const blocked = `Blocked scripts: ${names}`
        for (const line of wrapRows(blocked, inner, color.textDim)) rows.push(`${indentText}${line}`)
      }
      paintActions()
    }

    const frame: ActionCardFrame = { rows, hits }
    this.cached.set(safeWidth, frame)
    this.paintedWidth = safeWidth
    this.paintedHits = hits
    return rows
  }
}
