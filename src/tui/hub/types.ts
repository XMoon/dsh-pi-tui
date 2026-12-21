/**
 * Session Hub presentation contracts shared by the thin overlay shell and its
 * Work / Side / Team presenters.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/types
 */

import type { Component, TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { ActionBarSegment } from '../presentation/action-bar.ts'
import type { TaskPanelItem } from '../../app/surface/task-presentation.ts'
import type { TaskBrowserViewState } from '../../app/surface/task-runtime.ts'
import type {
  SessionHubJobPreviewState,
  SessionHubSideRenameStart,
  SessionHubSideViewState,
  SessionHubTabId,
  SessionHubTerminalsViewState,
  SessionHubWorkOpenOptions,
} from '../../app/surface/session-hub-presentation-port.ts'

export type HubTabId = SessionHubTabId

export interface HubActionTarget {
  readonly id: string
  readonly value?: string
  readonly pendingValue?: string
  readonly role: 'primary' | 'secondary'
}

export interface HubActionSegment extends ActionBarSegment {
  readonly target?: HubActionTarget
}

export interface HubActionHit {
  readonly target: HubActionTarget
  readonly startCol: number
  readonly endCol: number
}

export interface HubActionBar {
  readonly line: string
  readonly hits: readonly HubActionHit[]
}

export interface HubContentHit {
  readonly kind: 'item' | 'search' | 'history' | 'inert'
  readonly value?: string
}

export interface HubRenderResult {
  readonly lines: readonly string[]
  readonly hits: readonly HubContentHit[]
}

export interface HubPriorityRow {
  readonly line: string
  readonly priority: number
  readonly hit?: HubContentHit
}

export interface HubPreview {
  readonly lines: readonly string[]
}

export interface HubTabPresenter {
  readonly id: HubTabId
  /**
   * Render the tab body. The returned lines must fit within `maxRows`; chrome
   * (header, rules, action bar) is owned by the overlay shell.
   */
  render(width: number, maxRows: number): HubRenderResult
  /** Priority-tagged rows used only by the overlay's extreme-height fallback. */
  minimalRows(width: number, maxRows?: number): readonly HubPriorityRow[]
  /** Build the one-line action bar for this tab's current state. */
  actionBar(width: number, clickable: boolean): HubActionBar
  /** Right-hand read-only preview for the wide (>=108 terminal cols) layout. */
  preview(width: number, maxRows: number): HubPreview | undefined
  /** Tab-local key handling (global Tab/Esc ladder is owned by the overlay). */
  handleInput(data: string): boolean
  /** Tab-local pointer handling for body content rows. */
  handleMouse(event: TuiMouseEvent, lineIndex: number): TuiMouseEventResult | undefined
  /** Activate one painted Action Bar target (after overlay press/release parity). */
  isActionCurrent(target: HubActionTarget): boolean
  activateAction(target: HubActionTarget): void
  /** Whether search/confirmation/rename/filter state locks Tab and switching. */
  locksTab(): boolean
  /** Whether wheel navigation is masked (confirmation, rename, busy, or stale). */
  blocksOutsideInput(): boolean
  getViewState(): TaskBrowserViewState
  visibleItems(): readonly TaskPanelItem[]
  viewportItems(): readonly TaskPanelItem[]
  /** Commit the minimal rows kept by the extreme fallback for painted-item
   *  acknowledgement; the fallback's content rows are pointer-inert, so
   *  presenters retire their normal body hit maps instead of leaving stale
   *  entries addressable. */
  noteMinimalPainted?(hits: readonly HubContentHit[]): void
  invalidate(): void
  dispose(): void
}

/** Options accepted by the thin overlay shell. */
export interface SessionHubOverlayOptions {
  readonly requestRender: () => void
  readonly mouseActionsEnabled: () => boolean
  readonly onSelect: (value: string, options?: { readonly forceFullscreen?: boolean }) => void
  readonly onCancel: () => void
  readonly onTabChange?: (tab: HubTabId) => void
  readonly onViewContextChange?: (context: import('../../app/surface/session-hub-presentation-port.ts').SessionHubViewContext) => void
  readonly initialTab?: HubTabId
  readonly work?: SessionHubWorkOpenOptions
  readonly header?: string
  readonly singleTabWork?: boolean
  readonly sidechatAvailable?: boolean
  readonly onSideOpen?: (sessionId: string, options?: { readonly forceFullscreen?: boolean }) => void
  readonly canSplitSide?: () => boolean
  readonly onSideNew?: () => void
  readonly onSideRenameStart?: (sessionId: string) => SessionHubSideRenameStart
  readonly onSideRenameCommit?: (sessionId: string, title: string) => void
  readonly onSideRenameCancel?: (sessionId: string) => void
  readonly onSideArchive?: (sessionId: string, settled: (result: 'confirm' | 'handled') => void) => void
  readonly onSideArchiveConfirm?: (sessionId: string) => void
  readonly onSideArchiveCancel?: (sessionId: string) => void
  readonly onSideUndo?: () => void
  readonly onSideCopy?: (sessionId: string) => void
  readonly terminalsAvailable?: boolean
  readonly terminals?: SessionHubTerminalsViewState
  readonly canSplitRight?: () => boolean
  readonly onTerminalAttach?: (terminalId: WebTerminalId, options?: { readonly forceFullscreen?: boolean }) => void
  readonly onTerminalCreate?: () => void
  readonly onTerminalHandBack?: (terminalId: WebTerminalId, settled: (result: 'confirm' | 'handled') => void) => void
  readonly onTerminalHandBackConfirm?: (terminalId: WebTerminalId) => void
  readonly onTerminalClose?: (terminalId: WebTerminalId) => void
  readonly jobPreview?: SessionHubJobPreviewState
  readonly side?: SessionHubSideViewState
}

export type {
  SessionHubJobPreviewState,
  SessionHubSideRenameStart,
  SessionHubSideViewState,
  SessionHubTerminalsViewState,
}

export interface HubWorkHost {
  readonly requestRender: () => void
  readonly mouseActionsEnabled: () => boolean
  readonly tabSwitchAvailable?: () => boolean
  readonly onSelect: (value: string, options?: { readonly forceFullscreen?: boolean }) => void
  readonly onCancel: () => void
}

export interface HubSideHost {
  readonly requestRender: () => void
  readonly mouseActionsEnabled: () => boolean
  readonly tabSwitchAvailable?: () => boolean
  readonly onCancel: () => void
  readonly onOpen?: (sessionId: string, options?: { readonly forceFullscreen?: boolean }) => void
  readonly canSplitSide?: () => boolean
  readonly onNew?: () => void
  readonly onRenameStart?: (sessionId: string) => SessionHubSideRenameStart
  readonly onRenameCommit?: (sessionId: string, title: string) => void
  readonly onRenameCancel?: (sessionId: string) => void
  readonly onArchive?: (sessionId: string, settled: (result: 'confirm' | 'handled') => void) => void
  readonly onArchiveConfirm?: (sessionId: string) => void
  readonly onArchiveCancel?: (sessionId: string) => void
  readonly onUndo?: () => void
  readonly onCopy?: (sessionId: string) => void
}

export interface HubTeamHost {
  readonly requestRender: () => void
  readonly mouseActionsEnabled: () => boolean
  readonly tabSwitchAvailable?: () => boolean
  readonly onCancel: () => void
}

export interface HubTerminalsHost {
  readonly requestRender: () => void
  readonly mouseActionsEnabled: () => boolean
  readonly tabSwitchAvailable?: () => boolean
  readonly canSplitRight?: () => boolean
  readonly onCancel: () => void
  readonly onAttach?: (terminalId: WebTerminalId, options?: { readonly forceFullscreen?: boolean }) => void
  readonly onCreate?: () => void
  readonly onHandBack?: (terminalId: WebTerminalId, settled: (result: 'confirm' | 'handled') => void) => void
  readonly onHandBackConfirm?: (terminalId: WebTerminalId) => void
  readonly onClose?: (terminalId: WebTerminalId) => void
}

export type HubFocusableComponent = Component & { focused: boolean }
