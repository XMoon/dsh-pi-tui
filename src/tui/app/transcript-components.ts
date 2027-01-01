/**
 * Presentation-only components and helpers owned by the TUI surface: pending
 * user row, session-hub content proxy, inherited-history fold banner and the
 * expanded Thinking text constructor. Owned by the TUI surface (`src/tui-app.ts`
 * facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/transcript-components
 */

import { Container, Text, truncateToWidth, visibleWidth, type Component, type Focusable } from '@xmoon76/pi-tui'
import type { PendingUserRow } from '../../app/surface/pending-presentation.ts'
import type { IconStyle } from '../../domain/display/icons.ts'
import { layoutSelectionRowsForText, prefixedSelectionRows } from '../../tui/components/transcript/selection-provenance.ts'
import { UserBubbleComponent, type UserBubbleCompactOptions } from '../../tui/components/transcript-leaves.ts'
import type { SessionHubOverlay } from '../../tui/hub/session-hub-overlay.ts'
import { iconLead } from '../../tui/icons.ts'
import { sanitizedPhysicalLine } from '../../tui/presentation/lines.ts'
import { sanitizeDisplayText } from '../../tui/presentation/terminal-text.ts'
import { color } from '../../tui/theme/runtime.ts'
import type { TranscriptRenderBlock } from './types.ts'

/** The ONE expanded-Host-Thinking text constructor: the dim `Thinking` title
 * plus the sanitized reasoning body, each logical body line indented two cells.
 * The live card and the disposable search-cell witness both build through it,
 * so a probe can never drift from the painted layout. `undefined` keeps the
 * original no-body shape for an empty reasoning source. */
export function expandedThinkingTextComponent(safeBodyText: string | undefined, iconStyle: IconStyle): Text {
  const head = color.textDim(`${iconLead('thinking', iconStyle)}Thinking`)
  const bodyLines = safeBodyText === undefined ? [] : safeBodyText.split('\n')
  const plainLines = [head, ...bodyLines.map(line => `  ${line}`)]
  const body = bodyLines.length === 0 ? '' : color.textDimItalic(plainLines.slice(1).join('\n'))
  const text = body === '' ? head : `${head}\n${body}`
  const prefixes = plainLines.map((_line, index) => (index === 0 ? 0 : 2))
  return new Text(text, 0, 0, undefined, prefixedSelectionRows(plainLines, prefixes))
}

/**
 * The ephemeral pending user-input row: the SAME floating user bubble as a
 * durable human message, plus one dim pending-status line so it reads as
 * accepted-but-not-yet-materialized rather than as durable transcript content.
 * `PendingUserComponent` is presentation-only and is never inserted into the
 * transcript folder. It exposes the same disclosure geometry as the durable
 * bubble (the compact marker row, the expanded collapse-control eligibility,
 * and the bubble row count) so the row map shares ONE hit model for both —
 * with the pending status line explicitly OUTSIDE the bubble hit range.
 */
export class PendingUserComponent implements Component {
  private readonly container: Container
  private readonly bubble: UserBubbleComponent

  constructor(row: PendingUserRow, running: boolean, compactOptions?: UserBubbleCompactOptions) {
    this.bubble = new UserBubbleComponent(
      new Text(sanitizeDisplayText(row.text), 0, 0),
      `${color.roleUser('❯')} `,
      color.roleUserBg,
      compactOptions,
    )
    this.container = new Container()
    this.container.addChild(this.bubble)
    const status = `  ${pendingUserStatusText(row, running)}`
    this.container.addChild(new Text(color.textDim(status), 0, 0, undefined, layoutSelectionRowsForText(status)))
  }

  render(width: number): readonly string[] {
    return this.container.render(width)
  }

  invalidate(): void {
    this.container.invalidate?.()
  }

  dispose(): void {
    this.container.dispose?.()
  }

  compactMarkerRow(): number | undefined {
    return this.bubble.compactMarkerRow()
  }

  expandedBodyCollapsible(): boolean {
    return this.bubble.expandedBodyCollapsible()
  }

  disclosureBodyRowCount(): number {
    return this.bubble.disclosureBodyRowCount()
  }
}

/**
 * The presentation-only pending status label. An accepted steer whose subject
 * is RUNNING reads `steering…`. When an AUTHORITATIVE steering occurrence's
 * turn is no longer running (an Interrupted turn) the Host leaves it PARKED in
 * the inbox until the next wake, so `steering…` would misreport an active
 * turn: it reads `waiting for next turn…` instead. A client-local steering
 * echo is never parked — it has no Host occurrence yet — so it keeps
 * `steering…` while its submission is in flight. The semantic row itself is
 * never modified — only this label.
 */
function pendingUserStatusText(row: PendingUserRow, running: boolean): string {
  if (row.status === 'sending') return 'sending…'
  if (!row.local && row.status === 'steering' && !running) return 'waiting for next turn…'
  return 'steering…'
}

/** Frame-owned content proxy: a suppressed geometry rebind disposes the old
 *  frame without releasing the shared overlay the new frame still owns. */
export class SessionHubOwnedContent implements Component, Focusable {
  private disposed = false
  private readonly overlay: SessionHubOverlay
  private readonly token: { active: boolean }

  constructor(overlay: SessionHubOverlay, token: { active: boolean }) {
    this.overlay = overlay
    this.token = token
  }

  dispose(): void {
    if (!this.token.active || this.disposed) return
    this.disposed = true
    this.overlay.dispose()
  }

  render(width: number): string[] {
    return this.overlay.render(width)
  }

  invalidate(): void {
    this.overlay.invalidate()
  }

  handleInput(data: string): void {
    this.overlay.handleInput(data)
  }

  handleMouse(event: Parameters<SessionHubOverlay['handleMouse']>[0]): ReturnType<SessionHubOverlay['handleMouse']> {
    return this.overlay.handleMouse(event)
  }

  get focused(): boolean {
    return this.overlay.focused
  }

  set focused(value: boolean) {
    this.overlay.focused = value
  }

  get wantsKeyRelease(): boolean | undefined {
    return undefined
  }

  get capturesViewportInput(): boolean | undefined {
    return undefined
  }
}

/** The single-line inherited-history fold banner for the active Side. */
export class InheritedHistoryFoldComponent implements Component {
  private readonly block: Extract<TranscriptRenderBlock, { kind: 'inherited-history-fold' }>
  private readonly keyHint: () => string

  constructor(
    block: Extract<TranscriptRenderBlock, { kind: 'inherited-history-fold' }>,
    keyHint: () => string,
  ) {
    this.block = block
    this.keyHint = keyHint
  }

  invalidate(): void {}

  render(width: number): string[] {
    const parentLabel = sanitizedPhysicalLine(this.block.parentTitle?.trim() || 'main')
    const base = this.block.folded
      ? this.block.hasUnloadedOlder
        ? `▸ Forked from ${parentLabel} · earlier history hidden`
        : `▸ Forked from ${parentLabel} · ${this.block.inheritedCount} inherited ${this.block.inheritedCount === 1 ? 'message' : 'messages'} hidden`
      : `▾ Forked from ${parentLabel} · inherited history shown`
    // The transcript width contract already delivered the usable content width
    // (terminal columns minus the single right gutter).
    const maxWidth = Math.max(1, width)
    const hint = this.keyHint()
    let text = base
    if (hint !== '') {
      const withHint = `${base} · ${hint}`
      if (visibleWidth(withHint) <= maxWidth) text = withHint
    }
    return [color.textDim(truncateToWidth(text, maxWidth, '…'))]
  }
}

/** The Host-owned long-user disclosure geometry. Only the two Host bubbles
 * implement it, and the row map never reaches into their children. The brand
 * is EXPLICIT (`instanceof`): a plugin renderer that happens to expose
 * same-named methods must never be mistaken for a Host disclosure component
 * (the M7 plugin-owned `kind: 'user'` contract). */
export function userDisclosureComponentOf(
  component: Component,
): UserBubbleComponent | PendingUserComponent | undefined {
  if (component instanceof UserBubbleComponent || component instanceof PendingUserComponent) {
    return component
  }
  return undefined
}
