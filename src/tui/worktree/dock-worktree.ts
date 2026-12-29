/**
 * The Main-only Worktree Dock strip (0–2 rows), placed above the extension
 * Dock. It renders from the Worktree controller's presentation model and
 * exposes the exact painted action span for fullscreen pointer handling.
 *
 * The layout is pure and render-cache safe: `layout(width)` mutates no hit
 * state, `render(width)` returns those lines, and setModel bumps the model
 * version and retires any pending press token synchronously.
 *
 * @module @xmoon76/dsh-pi-tui/tui/worktree/dock-worktree
 */

import type { Component } from '@xmoon76/pi-tui'
import { sliceByColumn, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import { color } from '../theme/runtime.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'

export interface DockWorktreeModel {
  readonly visible: boolean
  readonly title: string
  readonly subtitle?: string
  readonly action: 'none' | 'new' | 'manage' | 'requested'
  readonly hint: string
  readonly tone?: 'normal' | 'error'
}

export interface DockWorktreeActionSpan {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

export interface DockWorktreeLayout {
  readonly lines: readonly string[]
  readonly actionSpan?: DockWorktreeActionSpan
}

export interface DockWorktreeOptions {
  readonly requestRender: () => void
}

export type DockWorktreeAction = 'new' | 'manage'

const EMPTY_MODEL: DockWorktreeModel = {
  visible: false,
  title: '',
  action: 'none',
  hint: '',
}

const MIN_SUBTITLE_WIDTH = 24

function clean(text: string): string {
  return sanitizedPhysicalLine(text).replace(/\s+/gu, ' ').trim()
}

function elideMiddle(text: string, maxWidth: number): string {
  const width = visibleWidth(text)
  if (width <= maxWidth) return text
  if (maxWidth <= 0) return ''
  if (maxWidth === 1) return '…'
  const target = maxWidth - 1
  const leftBudget = Math.ceil(target / 2)
  const rightBudget = target - leftBudget
  const left = sliceByColumn(text, 0, leftBudget, true)
  const right = rightBudget <= 0 ? '' : sliceByColumn(text, width - rightBudget, rightBudget, true)
  return `${left}…${right}`
}

export class DockWorktree implements Component {
  private model: DockWorktreeModel = EMPTY_MODEL
  private readonly options: DockWorktreeOptions
  private version = 0
  private pressed: {
    readonly action: DockWorktreeAction
    readonly version: number
    readonly geometryRevision: number
  } | undefined

  constructor(options: DockWorktreeOptions) {
    this.options = options
  }

  setModel(next: DockWorktreeModel): void {
    this.model = next
    this.version += 1
    this.pressed = undefined
    this.options.requestRender()
  }

  modelVersion(): number {
    return this.version
  }

  actionKind(): DockWorktreeAction | undefined {
    if (!this.model.visible) return undefined
    if (this.model.action === 'new') return 'new'
    if (this.model.action === 'manage' || this.model.action === 'requested') return 'manage'
    return undefined
  }

  clearPointerGesture(): void {
    this.pressed = undefined
  }

  press(action: DockWorktreeAction, geometryRevision: number): void {
    this.pressed = { action, version: this.version, geometryRevision }
  }

  consumeClick(action: DockWorktreeAction, geometryRevision: number): boolean {
    const pressed = this.pressed
    this.pressed = undefined
    return pressed !== undefined
      && pressed.action === action
      && pressed.version === this.version
      && pressed.geometryRevision === geometryRevision
  }

  invalidate(): void {}

  layout(width: number): DockWorktreeLayout {
    const safeWidth = Math.max(1, Math.floor(width))
    const model = this.model
    if (!model.visible) return { lines: [] }
    const title = clean(model.title)
    const tone = model.tone === 'error' ? color.error : color.textStrong
    const actionText = model.action === 'new'
      ? model.hint === '' ? 'New Worktree' : `New Worktree [${model.hint}]`
      : model.action === 'requested'
        ? model.hint === '' ? 'Manage' : `[${model.hint}]`
        : model.action === 'manage'
          ? 'Manage'
          : ''
    const action = clean(actionText)
    const actionWidth = visibleWidth(action)
    const lines: string[] = []
    let actionSpan: DockWorktreeActionSpan | undefined
    if (model.action === 'new') {
      if (actionWidth <= safeWidth) {
        lines.push(color.primary(action))
        actionSpan = { row: 0, startCol: 0, endCol: actionWidth }
      } else {
        lines.push(color.primary(truncateToWidth(action, safeWidth, '…')))
      }
    } else if (model.action === 'none') {
      lines.push(tone(truncateToWidth(title, safeWidth, '…')))
    } else if (actionWidth <= safeWidth) {
      if (safeWidth === actionWidth) {
        lines.push(color.primary(action))
        actionSpan = { row: 0, startCol: 0, endCol: actionWidth }
      } else {
        const leftBudget = safeWidth - actionWidth - 1
        const left = leftBudget <= 0 ? '' : elideMiddle(title, leftBudget)
        const leftWidth = visibleWidth(left)
        if (leftWidth === 0) {
          const pad = safeWidth - actionWidth
          lines.push(`${' '.repeat(pad)}${color.primary(action)}`)
          actionSpan = { row: 0, startCol: pad, endCol: safeWidth }
        } else {
          const gap = Math.max(1, safeWidth - leftWidth - actionWidth)
          lines.push(`${tone(left)}${' '.repeat(gap)}${color.primary(action)}`)
          actionSpan = { row: 0, startCol: leftWidth + gap, endCol: leftWidth + gap + actionWidth }
        }
      }
    } else {
      lines.push(color.primary(truncateToWidth(action, safeWidth, '…')))
    }
    const subtitleRaw = model.subtitle === undefined ? '' : clean(model.subtitle)
    if (subtitleRaw !== '' && safeWidth >= MIN_SUBTITLE_WIDTH) {
      const subtitle = model.subtitle!.startsWith('  ') ? `  ${subtitleRaw}` : subtitleRaw
      lines.push(color.textDim(truncateToWidth(subtitle, safeWidth, '…')))
    }
    return actionSpan === undefined ? { lines } : { lines, actionSpan }
  }

  render(width: number): string[] {
    return [...this.layout(width).lines]
  }
}
