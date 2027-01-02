/**
 * Hosted Session Hub overlay host.
 *
 * The Session Hub is the one MULTI-INSTANCE hosted overlay (normally at most
 * one live record, but the record set is authoritative): each open creates its
 * own {@link SessionHubOverlayRecord} with a per-projection frame token and a
 * one-shot retirement latch. It deliberately does NOT use the single-instance
 * `HostedOverlaySlot`: a resize must invalidate the previous frame token
 * before mounting its replacement with `disposeOnHide: true`, so the old
 * frame's teardown can never retire the live record.
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays/session-hub-host
 */

import type { OverlayHandle } from '@xmoon76/pi-tui'
import { runSyncDisposalSteps } from '../../../runtime/process/disposal.ts'
import type {
  SessionHubHandle,
  SessionHubOpenOptions,
  SessionHubWorkOpenOptions,
} from '../../../app/surface/session-hub-presentation-port.ts'
import type { TaskPanelItem } from '../../../app/surface/task-presentation.ts'
import type { TaskBrowserViewState } from '../../../app/surface/task-runtime.ts'
import type {
  OwnedRunner,
  TaskBrowserCloseReason,
  TaskBrowserHandle,
  TaskBrowserOptions,
} from '../../app/types.ts'
import { SessionHubOverlay } from '../../hub/session-hub-overlay.ts'
import { ResponsiveOverlayFrame } from '../../components/frame.ts'
import { SessionHubOwnedContent } from '../../app/transcript-components.ts'
import {
  type OverlayMountHost,
  type OverlayScreenLike,
} from '../kernel/hosted-overlay-registry.ts'

/** Narrow live callbacks the Session Hub host needs from the TuiApp facade. */
export interface SessionHubOverlayHostDeps {
  readonly copySelection: () => ((text: string) => Promise<boolean>) | undefined
  readonly runOwned: () => OwnedRunner | undefined
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly isFullscreen: () => boolean
}

/** One live Session Hub projection record. */
export interface SessionHubOverlayRecord {
  readonly component: SessionHubOverlay
  frame: ResponsiveOverlayFrame
  frameToken: { active: boolean }
  readonly handle: OverlayHandle
  readonly screen: OverlayScreenLike
  readonly options: SessionHubOpenOptions
  geometryKey: string
  readonly retireOnce: (reason: TaskBrowserCloseReason) => void
}

export class SessionHubOverlayHost {
  private readonly host: OverlayMountHost
  private readonly deps: SessionHubOverlayHostDeps
  private readonly sessionHubRecords = new Set<SessionHubOverlayRecord>()

  constructor(host: OverlayMountHost, deps: SessionHubOverlayHostDeps) {
    this.host = host
    this.deps = deps
  }

  /** Geometry of one Session Hub projection (centered percentage window aligned with Delivered files). */
  private sessionHubGeometry(options: SessionHubOpenOptions): { readonly width: number; readonly maxHeight: number; readonly key: string } {
    const { columns: rawColumns, rows: rawRows } = this.host.terminalSize()
    const columns = Math.max(1, Math.floor(rawColumns))
    const rows = Math.max(1, Math.floor(rawRows))
    const resolve = (value: number | `${number}%` | undefined, dimension: number, fallback: () => number): number => {
      if (value === undefined) return Math.max(1, fallback())
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) return Math.max(1, fallback())
        return Math.max(1, Math.min(dimension, Math.floor(value)))
      }
      const percentage = parseFloat(value)
      if (!Number.isFinite(percentage)) return Math.max(1, fallback())
      return Math.max(1, Math.min(dimension, Math.floor((dimension * percentage) / 100)))
    }
    const widthAvail = options.width === undefined ? columns : Math.max(1, columns - 2)
    const maxHeightAvail = options.maxHeight === undefined ? rows : Math.max(1, rows - 2)
    const width = resolve(options.width, widthAvail, () =>
      columns < 80 ? columns : Math.min(120, Math.max(72, Math.floor(columns * 0.80))))
    const maxHeight = resolve(options.maxHeight, maxHeightAvail, () =>
      rows < 20 ? Math.max(1, rows - 2) : Math.min(38, Math.max(1, Math.floor(rows * 0.75))))
    return { width, maxHeight, key: `${width}:${maxHeight}` }
  }

  private createSessionHubFrame(
    overlay: SessionHubOverlay,
    options: SessionHubOpenOptions,
    token: { active: boolean },
    onDispose: () => void,
  ): ResponsiveOverlayFrame {
    const content = new SessionHubOwnedContent(overlay, token)
    return new ResponsiveOverlayFrame(
      content,
      () => {
        const geometry = this.sessionHubGeometry(options)
        const { columns, rows } = this.host.terminalSize()
        return {
          width: geometry.width,
          maxHeight: geometry.maxHeight,
          key: `${columns}:${rows}:${geometry.width}:${geometry.maxHeight}`,
        }
      },
      (geometry) => {
        const { columns } = this.host.terminalSize()
        overlay.setLayout(
          Math.max(1, Math.floor(geometry.width) - 4),
          Math.max(1, Math.floor(geometry.maxHeight) - 2),
          Math.max(1, Math.floor(columns)),
        )
      },
      () => { if (token.active) onDispose() },
    )
  }

  /**
   * Rebuild every live projection whose window changed. The old frame token is
   * invalidated BEFORE the replacement frame is mounted, and the replacement
   * keeps `disposeOnHide: true`; the previous raw is hidden only AFTER the
   * broker rebind (and after the replacement's token is active), so its
   * teardown can neither dispose the new frame nor fire the record's external
   * retirement.
   */
  syncSessionHubOverlayGeometry(): void {
    const broker = this.host.overlayBroker()
    for (const record of [...this.sessionHubRecords]) {
      if (record.screen !== this.host.activeScreen()) continue
      const geometry = this.sessionHubGeometry(record.options)
      if (geometry.key === record.geometryKey) continue
      if (record.handle.isHidden() || !broker.isFrontmostVisible(record.handle)) continue
      record.geometryKey = geometry.key
      record.frameToken.active = false
      const token = { active: true }
      const frame = this.createSessionHubFrame(record.component, record.options, token, () => record.retireOnce('external'))
      record.frame = frame
      record.frameToken = token
      const wasFocused = record.handle.isFocused()
      const previous = broker.rawOf(record.handle)
      const raw = record.screen.showOverlay(frame, {
        width: geometry.width,
        maxHeight: geometry.maxHeight,
        disposeOnHide: true,
        initialFocus: false,
      })
      broker.rebind(record.handle, raw)
      if (wasFocused) raw.focus({ preserveOrder: true })
      previous?.hide()
    }
  }

  /**
   * Open the Session Hub overlay (PR4). `openTaskBrowser` remains the thin
   * legacy forwarding wrapper (`initialTab: 'work'`, `sidechatAvailable: false`).
   */
  openSessionHub(options: SessionHubOpenOptions): SessionHubHandle {
    if (this.host.isDisposed()) {
      const work = options.work
      const fallbackState = (): TaskBrowserViewState => ({
        mode: 'full',
        openedFrom: 'command',
        scope: work?.scope ?? 'all',
        typeFilter: work?.typeFilter ?? null,
        searchMode: false,
        searchQuery: '',
        selectedId: work?.selectedId ?? work?.preferredValue ?? null,
        expandedIds: new Set(work?.expandedIds ?? []),
        collapsedIds: new Set(work?.collapsedIds ?? []),
      })
      return {
        close: () => {},
        setItems: () => {},
        setRefreshState: () => {},
        setTeamPage: () => {},
        setSideState: () => {},
        setTerminalsState: () => {},
        setJobPreview: () => {},
        setActiveTab: () => {},
        getActiveTab: () => options.initialTab ?? 'work',
        setWorkBinding: () => {},
        refreshViewContext: () => {},
        getViewState: fallbackState,
        visibleItems: () => [],
        viewportItems: () => [],
      }
    }
    const geometry = this.sessionHubGeometry(options)
    const screen = this.host.activeScreen()
    let overlay!: SessionHubOverlay
    let handle: OverlayHandle | undefined
    let closing = false
    let retired = false
    const recordHolder: { record?: SessionHubOverlayRecord } = {}
    const retireOnce = (reason: TaskBrowserCloseReason): void => {
      if (retired) return
      retired = true
      const record = recordHolder.record
      if (record !== undefined) {
        this.sessionHubRecords.delete(record)
        this.host.deleteOverlayRemount(record.handle)
      }
      options.onRetired?.(reason)
    }
    let requestClose: (reason: TaskBrowserCloseReason) => void = () => {}
    const copySessionId = (sessionId: string): void => {
      const copy = this.deps.copySelection()
      const runner = this.deps.runOwned()
      if (copy === undefined || runner === undefined || retired || this.host.isDisposed()) {
        if (!retired && !this.host.isDisposed()) this.deps.notify('Copy failed', 'error')
        return
      }
      runner('session id copy', () => copy(sessionId), {
        onResult: (ok) => {
          if (retired || this.host.isDisposed()) return
          this.deps.notify(ok ? 'Session ID copied' : 'Copy failed', ok ? 'info' : 'error')
        },
        onError: () => {
          if (retired || this.host.isDisposed()) return
          this.deps.notify('Copy failed', 'error')
        },
      })
    }
    const overlayOptions = {
      requestRender: () => this.host.requestRender(),
      mouseActionsEnabled: () => this.deps.isFullscreen(),
      onSelect: (value: string, selectOptions?: { readonly forceFullscreen?: boolean }): void => {
        const disposition = options.onSelect(value, selectOptions)
        if (disposition === 'close') requestClose('select')
      },
      onCancel: (): void => {
        const state = overlay.getViewState()
        requestClose('cancel')
        options.onCancel(state)
      },
      ...(options.initialTab === undefined ? {} : { initialTab: options.initialTab }),
      ...(options.work === undefined ? {} : { work: options.work }),
      ...(options.work?.header === undefined ? {} : { header: options.work.header }),
      ...(options.work?.singleTabWork === true ? { singleTabWork: true } : {}),
      ...(options.sidechatAvailable === undefined ? {} : { sidechatAvailable: options.sidechatAvailable }),
      ...(options.side === undefined ? {} : { side: options.side }),
      ...(options.terminalsAvailable === undefined ? {} : { terminalsAvailable: options.terminalsAvailable }),
      ...(options.terminals === undefined ? {} : { terminals: options.terminals }),
      ...(options.canSplitRight === undefined ? {} : { canSplitRight: options.canSplitRight }),
      ...(options.onViewContextChange === undefined ? {} : { onViewContextChange: options.onViewContextChange }),
      ...(options.onSideOpen === undefined ? {} : {
        onSideOpen: (sessionId: string, selectOptions?: { readonly forceFullscreen?: boolean }) => {
          options.onSideOpen?.(sessionId, selectOptions)
        },
      }),
      ...(options.canSplitSide === undefined ? {} : { canSplitSide: options.canSplitSide }),
      ...(options.onSideNew === undefined ? {} : { onSideNew: options.onSideNew }),
      ...(options.onSideRenameStart === undefined ? {} : { onSideRenameStart: options.onSideRenameStart }),
      ...(options.onSideRenameCommit === undefined ? {} : { onSideRenameCommit: options.onSideRenameCommit }),
      ...(options.onSideRenameCancel === undefined ? {} : { onSideRenameCancel: options.onSideRenameCancel }),
      ...(options.onSideArchive === undefined ? {} : { onSideArchive: options.onSideArchive }),
      ...(options.onSideArchiveConfirm === undefined ? {} : { onSideArchiveConfirm: options.onSideArchiveConfirm }),
      ...(options.onSideArchiveCancel === undefined ? {} : { onSideArchiveCancel: options.onSideArchiveCancel }),
      ...(options.onSideUndo === undefined ? {} : { onSideUndo: options.onSideUndo }),
      onSideCopy: copySessionId,
      ...(options.onTerminalAttach === undefined ? {} : { onTerminalAttach: options.onTerminalAttach }),
      ...(options.onTerminalCreate === undefined ? {} : { onTerminalCreate: options.onTerminalCreate }),
      ...(options.onTerminalHandBack === undefined ? {} : { onTerminalHandBack: options.onTerminalHandBack }),
      ...(options.onTerminalHandBackConfirm === undefined ? {} : { onTerminalHandBackConfirm: options.onTerminalHandBackConfirm }),
      ...(options.onTerminalClose === undefined ? {} : { onTerminalClose: options.onTerminalClose }),
    }
    overlay = new SessionHubOverlay(overlayOptions)
    const frameToken = { active: true }
    const frame = this.createSessionHubFrame(overlay, options, frameToken, () => retireOnce('external'))
    requestClose = (reason: TaskBrowserCloseReason): void => {
      if (closing || retired) return
      closing = true
      runSyncDisposalSteps('session hub close', [
        () => retireOnce(reason),
        () => handle?.hide(),
      ])
    }
    handle = this.host.showOverlayOnHost(frame, { width: geometry.width, maxHeight: geometry.maxHeight })
    const record: SessionHubOverlayRecord = {
      component: overlay,
      frame,
      frameToken,
      handle,
      screen,
      options,
      geometryKey: geometry.key,
      retireOnce,
    }
    recordHolder.record = record
    if (retired) {
      handle.hide()
    } else {
      this.sessionHubRecords.add(record)
      this.host.requestRender()
    }
    return {
      close: () => requestClose('external'),
      setItems: (items, preferredValue) => overlay.setItems(items, preferredValue),
      setRefreshState: (state, error) => overlay.setRefreshState(state, error),
      setTeamPage: value => overlay.setTeamPage(value),
      setSideState: state => overlay.setSideState(state),
      setTerminalsState: state => overlay.setTerminalsState(state),
      setJobPreview: state => overlay.setJobPreview(state),
      setActiveTab: tab => overlay.setActiveTab(tab),
      getActiveTab: () => overlay.getActiveTab(),
      setWorkBinding: work => overlay.setWorkBinding(work),
      refreshViewContext: () => overlay.refreshViewContext(),
      getViewState: () => overlay.getViewState(),
      visibleItems: () => overlay.visibleItems(),
      viewportItems: () => overlay.viewportItems(),
    }
  }

  /**
   * Legacy Task Center entry: a thin forwarding wrapper over `openSessionHub`
   * with `initialTab: 'work'` and `sidechatAvailable: false`.
   */
  openTaskBrowser(
    items: readonly TaskPanelItem[],
    onSelect: (
      value: string,
      options?: { readonly forceFullscreen?: boolean },
    ) => 'close' | 'keep-open',
    onCancel: (state: TaskBrowserViewState) => void,
    options: TaskBrowserOptions,
  ): TaskBrowserHandle {
    const work: SessionHubWorkOpenOptions = {
      items,
      ...(options.header === undefined ? {} : { header: options.header }),
      ...(options.noMatchText === undefined ? {} : { noMatchText: options.noMatchText }),
      ...(options.enableSearch === undefined ? {} : { enableSearch: options.enableSearch }),
      ...(options.maxVisible === undefined ? {} : { maxVisible: options.maxVisible }),
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.typeFilter === undefined ? {} : { typeFilter: options.typeFilter }),
      ...(options.expandedIds === undefined ? {} : { expandedIds: options.expandedIds }),
      ...(options.collapsedIds === undefined ? {} : { collapsedIds: options.collapsedIds }),
      ...(options.selectedId === undefined ? {} : { selectedId: options.selectedId }),
      ...(options.preferredValue === undefined ? {} : { preferredValue: options.preferredValue }),
      ...(options.loading === undefined ? {} : { loading: options.loading }),
      ...(options.refreshError === undefined ? {} : { refreshError: options.refreshError }),
      ...(options.groupLabels === undefined ? {} : { groupLabels: options.groupLabels }),
      ...(options.onRefresh === undefined ? {} : { onRefresh: options.onRefresh }),
      ...(options.onStop === undefined ? {} : { onStop: options.onStop }),
      ...(options.canSplitRow === undefined ? {} : { canSplitRow: options.canSplitRow }),
      ...(options.onViewportExpose === undefined ? {} : { onViewportExpose: options.onViewportExpose }),
      ...(options.team === undefined ? {} : { team: options.team }),
      ...(options.interactionCurrent === undefined ? {} : { interactionCurrent: options.interactionCurrent }),
      singleTabWork: options.singleTabWork === true,
    }
    return this.openSessionHub({
      initialTab: 'work',
      sidechatAvailable: false,
      terminalsAvailable: false,
      work,
      ...(options.width === undefined ? {} : { width: options.width }),
      ...(options.maxHeight === undefined ? {} : { maxHeight: options.maxHeight }),
      onSelect,
      onCancel,
      ...(options.onRetired === undefined ? {} : { onRetired: options.onRetired }),
    })
  }
}
