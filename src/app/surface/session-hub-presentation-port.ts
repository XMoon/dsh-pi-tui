/**
 * The renderer-neutral Session Hub presentation boundary (PR4).
 *
 * The application owner (`session-hub-coordinator.ts`) owns every business
 * decision and write fence; this port only carries the already-decided
 * presentation facts and the narrow user-intent callbacks to the mounted
 * renderer. The PiTui implementation delegates to `TuiApp.openSessionHub`.
 *
 * @module @xmoon76/dsh-pi-tui/app/surface/session-hub-presentation-port
 */

import type {
  SideConversationsAvailability,
  SideConversationSummary,
} from '../../runtime/sidechat-port.ts'
import type { JobObservedSnapshot } from '../../runtime/job-observation-port.ts'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { CompanionOpenResult } from '../companion/open-router.ts'
import type { TaskPanelItem } from './task-presentation.ts'
import type { TaskBrowserViewState } from './task-runtime.ts'
import type { TeamBrowserPresentation } from './task-presentation-port.ts'

export type SessionHubTabId = 'work' | 'side' | 'terminals' | 'team'

export type SessionHubTerminalAttachResult =
  | { readonly reason: 'not-tty' }
  | { readonly reason: 'detached'; readonly info?: WebTerminalInfo }
  | { readonly reason: 'exited'; readonly info?: WebTerminalInfo; readonly error?: string }
  | { readonly reason: 'carrier-lost'; readonly error?: string }
  | { readonly reason: 'input-overflow' }

export type SessionHubTerminalAttachOutcome =
  | {
      readonly kind: 'fullscreen'
      readonly outcome:
        | { readonly ok: true; readonly value: SessionHubTerminalAttachResult }
        | { readonly ok: false }
    }
  | { readonly kind: 'pane'; readonly result: CompanionOpenResult }

export interface SessionHubTerminalsViewState {
  readonly loading: boolean
  readonly items: readonly WebTerminalInfo[]
  readonly canSplitRight: boolean
  readonly busy: boolean
  readonly failure?: string
  readonly preferredTerminalId?: WebTerminalId
}

export interface SessionHubJobPreviewState {
  readonly jobId: string
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly detail?: string
  readonly observed?: JobObservedSnapshot
  readonly observationError?: string
}

export interface SessionHubSideViewState {
  readonly availability: SideConversationsAvailability
  readonly items: readonly SideConversationSummary[]
  readonly activeSideSessionId?: string
  readonly parentTitle?: string
  readonly renameAvailable: boolean
  readonly busySessionId?: string
  readonly lastArchived?: { readonly sessionId: string; readonly displayTitle: string }
  readonly errorMessage?: string
}

export interface SessionHubWorkOptions {
  readonly items: readonly TaskPanelItem[]
  readonly header?: string
  readonly noMatchText?: string
  readonly enableSearch?: boolean
  readonly maxVisible?: number
  readonly scope?: 'active' | 'all'
  readonly typeFilter?: string | null
  readonly expandedIds?: readonly string[]
  readonly collapsedIds?: readonly string[]
  readonly selectedId?: string
  readonly preferredValue?: string
  readonly loading?: boolean
  readonly refreshError?: string
  readonly groupLabels?: boolean
  readonly onRefresh?: () => void
  readonly onStop?: (value: string) => void
  readonly canSplitRow?: (value: string) => boolean
  readonly onViewportExpose?: (ids: readonly string[]) => void
  readonly team?: TeamBrowserPresentation
  readonly interactionCurrent?: () => boolean
  readonly marqueeNow?: () => number
}

export interface SessionHubViewContext {
  readonly activeTab: SessionHubTabId
  readonly selectedWorkValue?: string
  readonly wideLayout: boolean
  readonly previewVisible: boolean
  readonly workBlocksPreview: boolean
}

export type SessionHubSideRenameStart =
  | { readonly kind: 'edit'; readonly sessionId: string; readonly initialTitle: string }
  | { readonly kind: 'notice'; readonly notice: string }

export interface SessionHubWorkOpenOptions extends SessionHubWorkOptions {
  readonly singleTabWork?: boolean
}

export interface SessionHubOpenOptions {
  readonly initialTab?: SessionHubTabId
  readonly sidechatAvailable?: boolean
  readonly side?: SessionHubSideViewState
  readonly terminalsAvailable?: boolean
  readonly terminals?: SessionHubTerminalsViewState
  /** Live split capability; `terminals.canSplitRight` is the initial snapshot. */
  readonly canSplitRight?: () => boolean
  readonly work?: SessionHubWorkOpenOptions
  readonly width?: number | `${number}%`
  readonly maxHeight?: number | `${number}%`
  readonly onSelect: (
    value: string,
    options?: { readonly forceFullscreen?: boolean },
  ) => 'close' | 'keep-open'
  readonly onCancel: (state: TaskBrowserViewState) => void
  readonly onRetired?: (reason: 'cancel' | 'select' | 'external') => void
  readonly onViewContextChange?: (context: SessionHubViewContext) => void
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
  readonly onTerminalAttach?: (terminalId: WebTerminalId, options?: { readonly forceFullscreen?: boolean }) => void
  readonly onTerminalCreate?: () => void
  readonly onTerminalHandBack?: (terminalId: WebTerminalId, settled: (result: 'confirm' | 'handled') => void) => void
  readonly onTerminalHandBackConfirm?: (terminalId: WebTerminalId) => void
  readonly onTerminalClose?: (terminalId: WebTerminalId) => void
}

export interface SessionHubHandle {
  close(): void
  setItems(items: readonly TaskPanelItem[], preferredValue?: string): void
  setRefreshState(state: 'loading' | 'ready' | 'stale', error?: string): void
  setTeamPage(value: TeamBrowserPresentation | undefined): void
  setSideState(state: SessionHubSideViewState): void
  setTerminalsState(state: SessionHubTerminalsViewState): void
  setJobPreview(state: SessionHubJobPreviewState | undefined): void
  setActiveTab(tab: SessionHubTabId): void
  getActiveTab(): SessionHubTabId
  /** Attach (or replace) the Work binding after a Side-only mount. */
  setWorkBinding(options: SessionHubWorkOpenOptions): void
  /** Re-emit the current view context to the coordinator (preview scheduling). */
  refreshViewContext(): void
  getViewState(): TaskBrowserViewState
  visibleItems(): readonly TaskPanelItem[]
  viewportItems(): readonly TaskPanelItem[]
}

export interface SessionHubPresentationPort {
  openSessionHub(options: SessionHubOpenOptions): SessionHubHandle
}
