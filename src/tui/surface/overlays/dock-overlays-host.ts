/**
 * Hosted dock overlays: Delivered files, Queue manager/inspector, Worktree and
 * Timeline. Extracted from the TuiApp facade by Phase 1A.
 *
 * Delivered files, Queue Inspector, Worktree and Timeline use the standard
 * `HostedOverlaySlot` (single-instance, remountable, geometry-synced); the
 * Queue manager keeps its own remountable non-geometry-synced projection; the
 * Worktree/Timeline controllers attach through narrow presentation objects.
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays/dock-overlays-host
 */

import type { OverlayHandle, TUI } from '@xmoon76/pi-tui'
import type { TranscriptMessage } from '../../../transcript.ts'
import type { DeliveredFilesCapability, DeliveredFilesSnapshot } from '../../../domain/deliverables/catalog.ts'
import type { DeliveredFilePreviewCapability } from '../../../runtime/deliverables-port.ts'
import type { QueueManagerController, QueueManagerPresentation } from '../../../app/queue/manager.ts'
import type { QueueItem } from '../../../app/surface/pending-presentation.ts'
import type { WorktreeController, WorktreeDockPresentation, WorktreePresentation } from '../../../app/worktree/controller.ts'
import type { TimelineController, TimelinePresentation } from '../../../app/timeline/controller.ts'
import type {
  OwnedRunner,
  SubagentViewerTarget,
  WorktreeDockPressGesture,
} from '../../app/types.ts'
import type { DockWorktree, DockWorktreeAction } from '../../worktree/dock-worktree.ts'
import {
  DeliveredFilesPanel,
  type DeliveredFilesOpenIntent,
} from '../../deliverables/delivered-files-panel.ts'
import { deliveredFilesOverlayGeometry } from '../../deliverables/overlay-size.ts'
import { deliveredFilesOverlayOptions } from '../../app/overlay-input-helpers.ts'
import {
  QueuePanel,
  queueOverlayGeometry,
} from '../../queue/queue-panel.ts'
import {
  QueueInspectorPanel,
  type QueueInspectorModel,
} from '../../queue/queue-inspector-panel.ts'
import {
  WorktreePanel,
  worktreeOverlayGeometry,
} from '../../worktree/worktree-panel.ts'
import {
  TimelinePanel,
  timelineOverlayGeometry,
  type TimelinePanelTodoItem,
} from '../../timeline/timeline-panel.ts'
import { formatTimelineDockLine } from '../../timeline/format.ts'
import { peekTimelineHeadless } from '../../../runtime/timeline/loader.ts'
import { resolveViewerAccess } from '../../../domain/task/browser.ts'
import {
  ResponsiveOverlayFrame,
  type ResponsiveOverlayGeometry,
} from '../../components/frame.ts'
import {
  HostedOverlaySlot,
  type OverlayMountHost,
  type OverlayScreenLike,
} from '../kernel/hosted-overlay-registry.ts'

export type { DeliveredFilesOpenIntent } from '../../deliverables/delivered-files-panel.ts'

/** The painted Worktree Dock action hit committed at the frame boundary. */
export interface WorktreeDockPaint {
  readonly version: number
  readonly action: DockWorktreeAction
  readonly screen: OverlayScreenLike
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly columns: number
  readonly termRows: number
  readonly geometryRevision: number
}

/** Narrow per-domain callbacks for the dock overlay host. */
export interface DockOverlaysHostDeps {
  readonly host: OverlayMountHost
  readonly deliveredFiles: {
    readonly capability?: DeliveredFilesCapability
    readonly preview?: (snapshot: DeliveredFilesSnapshot) => DeliveredFilePreviewCapability | undefined
    readonly reportDiagnostic?: (message: string, error: unknown) => void
    readonly copySelection?: (text: string) => Promise<boolean>
    readonly runOwned?: () => OwnedRunner | undefined
    readonly isFullscreen: () => boolean
    readonly resetTextSelection: (options?: { readonly preserveClickHistory?: boolean }) => void
  }
  readonly queue: {
    readonly inspectorData: () => {
      readonly items: readonly QueueItem[]
      readonly running: boolean
      readonly subjectLabel: string
    }
    readonly viewer: () => SubagentViewerTarget | undefined
    readonly canInspectViewerQueue?: (childSessionId: string) => boolean
    readonly hasBlockingModalOrWorkspace: () => boolean
    readonly hasOpenModelPicker: () => boolean
    readonly onOpenQueue?: (initialItemId?: string) => void
    readonly matchesQueueToggle: (data: string) => boolean
  }
  readonly worktree: {
    readonly dock: DockWorktree
    readonly keyHint: () => string
    readonly refreshDock: () => void
    readonly fullscreenScreen: () => OverlayScreenLike | undefined
    readonly pointerGeometryRevision: () => number
    readonly lastPaintVersion: () => number
    readonly setPointerGesture: (gesture: WorktreeDockPressGesture) => void
    readonly takePointerGesture: () => WorktreeDockPressGesture | undefined
    readonly onOpenWorktree: () => (() => void) | undefined
  }
  readonly timeline: {
    readonly toggleKeyHint: () => string
    readonly matchesToggle: (data: string) => boolean
    readonly dismissTodoPanel: () => void
    readonly refreshChrome: () => void
    readonly renderDock: () => void
    readonly rebuildMessages: () => void
    readonly displayTodos: () => readonly TimelinePanelTodoItem[]
  }
  readonly notify: (text: string, kind?: 'info' | 'error') => void
}

/** Read-only panel probe shape for the Delivered files lazy-wrap test. */
export interface DeliveredFilesPanelProbe {
  readonly wrappedSourceLines: number
  readonly wrappedPhysicalRows: number
}

/** Read-only overlay handle probe shape (bounds + focus only). */
export type DeliveredFilesOverlayProbe = Pick<OverlayHandle, 'getBounds' | 'isFocused'>

export class DockOverlaysHost {
  private readonly host: OverlayMountHost
  private readonly deps: DockOverlaysHostDeps
  private readonly deliveredFiles: DeliveredFilesCapability | undefined
  private readonly deliveredFilePreview: ((snapshot: DeliveredFilesSnapshot) => DeliveredFilePreviewCapability | undefined) | undefined
  private readonly deliveredFilesSlot: HostedOverlaySlot<DeliveredFilesPanel>
  private deliveredFilesSnapshot: DeliveredFilesSnapshot | undefined

  private queueManager: QueueManagerController | undefined
  private queueOverlay: OverlayHandle | undefined
  private queuePanel: QueuePanel | undefined
  private queueScreen: OverlayScreenLike | undefined
  private readonly queueInspectorSlot: HostedOverlaySlot<QueueInspectorPanel>

  private worktreeController: WorktreeController | undefined
  private worktreePresentationObject: WorktreePresentation | undefined
  private readonly worktreeSlot: HostedOverlaySlot<WorktreePanel>
  private worktreeDockPaint: WorktreeDockPaint | undefined

  private timelineController: TimelineController | undefined
  private timelinePresentationObject: TimelinePresentation | undefined
  private timelineReceiptRevisionValue = 0
  private timelineReceiptReady = false
  private timelineDecimals = 2
  private readonly timelineSlot: HostedOverlaySlot<TimelinePanel>

  constructor(deps: DockOverlaysHostDeps) {
    this.host = deps.host
    this.deps = deps
    this.deliveredFiles = deps.deliveredFiles.capability
    this.deliveredFilePreview = deps.deliveredFiles.preview
    this.deliveredFilesSlot = new HostedOverlaySlot<DeliveredFilesPanel>(this.host, {
      computeGeometry: () => this.deliveredFilesGeometry(),
      createFrame: panel => this.createDeliveredFilesFrame(panel),
      overlayOptions: geometry => deliveredFilesOverlayOptions({
        width: geometry.width,
        maxHeight: geometry.maxHeight,
        margin: undefined,
      }),
      disposeComponent: panel => panel.dispose(),
    })
    this.queueInspectorSlot = new HostedOverlaySlot<QueueInspectorPanel>(this.host, {
      computeGeometry: () => {
        const { columns, rows } = this.host.terminalSize()
        return queueOverlayGeometry(columns, rows)
      },
      createFrame: panel => this.createQueueInspectorFrame(panel),
      overlayOptions: geometry => ({ width: geometry.width, maxHeight: geometry.maxHeight }),
      disposeComponent: panel => panel.dispose(),
    })
    this.worktreeSlot = new HostedOverlaySlot<WorktreePanel>(this.host, {
      computeGeometry: () => {
        const { columns, rows } = this.host.terminalSize()
        return worktreeOverlayGeometry(columns, rows)
      },
      createFrame: panel => this.createWorktreeFrame(panel),
      overlayOptions: geometry => ({ width: geometry.width, maxHeight: geometry.maxHeight }),
      disposeComponent: panel => panel.dispose(),
    })
    this.timelineSlot = new HostedOverlaySlot<TimelinePanel>(this.host, {
      computeGeometry: () => {
        const { columns, rows } = this.host.terminalSize()
        return timelineOverlayGeometry(columns, rows)
      },
      createFrame: panel => this.createTimelineFrame(panel),
      overlayOptions: geometry => ({ width: geometry.width, maxHeight: geometry.maxHeight }),
      disposeComponent: panel => panel.dispose(),
    })
  }

  // ── Delivered files ─────────────────────────────────────────────────────

  hasDeliveredFilesCapability(): boolean {
    return this.deliveredFiles !== undefined
  }

  /** Controlled read-only handle view for the delivered-files regression suite. */
  deliveredFilesOverlayForTest(): DeliveredFilesOverlayProbe | undefined {
    const handle = this.deliveredFilesSlot.handle
    if (handle === undefined) return undefined
    return {
      getBounds: () => handle.getBounds(),
      isFocused: () => handle.isFocused(),
    }
  }

  /** Controlled read-only panel probe for the lazy-wrap performance invariant. */
  deliveredFilesPanelForTest(): DeliveredFilesPanelProbe | undefined {
    const panel = this.deliveredFilesSlot.component
    if (panel === undefined) return undefined
    const probe = panel as unknown as DeliveredFilesPanelProbe
    return {
      get wrappedSourceLines() { return probe.wrappedSourceLines },
      get wrappedPhysicalRows() { return probe.wrappedPhysicalRows },
    }
  }

  private deliveredFilesGeometry(): ResponsiveOverlayGeometry {
    const { columns, rows } = this.host.terminalSize()
    const safeColumns = Math.max(1, Math.floor(columns))
    const safeRows = Math.max(1, Math.floor(rows))
    const size = deliveredFilesOverlayGeometry(safeColumns, safeRows)
    return {
      width: size.width,
      maxHeight: size.maxHeight,
      key: `${safeColumns}:${safeRows}:${size.width}:${size.maxHeight}`,
    }
  }

  private createDeliveredFilesFrame(panel: DeliveredFilesPanel): ResponsiveOverlayFrame<DeliveredFilesPanel> {
    return new ResponsiveOverlayFrame(
      panel,
      () => {
        const geometry = this.deliveredFilesGeometry()
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => panel.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  private deliverablePreviewFailure(message: string, error: unknown): void {
    this.deps.deliveredFiles.reportDiagnostic?.(message, error)
  }

  /**
   * Open the ONE delivered-files browser (Delivered files PR1 / M6).
   *
   * NOT a second public extension API: `/deliverables` and the fullscreen
   * transcript's painted `Browse all` / `Details` verbs are its only callers,
   * and both pass the catalog the application owner just derived.
   *
   * The captured catalog is re-validated against the LIVE display subject
   * before mounting (a session/child/Fold replacement between capture and
   * mount must never show another subject's files), and a repeated open reuses
   * the ONE live lease instead of stacking a second overlay.
   */
  openDeliveredFiles(snapshot: DeliveredFilesSnapshot, intent?: DeliveredFilesOpenIntent): void {
    if (this.host.isDisposed()) return
    const capability = this.deliveredFiles
    if (capability === undefined) return
    if (!capability.isCurrent(snapshot)) return
    // The PANEL is the lease identity, not the raw handle: a repeated open
    // issued from a callback inside the mount must coalesce even though the
    // handle does not exist yet.
    if (this.deliveredFilesSlot.component !== undefined) {
      this.deliveredFilesSlot.handle?.focus()
      return
    }
    const preview = this.deliveredFilePreview?.(snapshot)
    const panel = new DeliveredFilesPanel({
      snapshot,
      ...(intent === undefined ? {} : { initial: intent }),
      // The panel repaints for ITS OWN content changes (filter, page, Turn,
      // selection, copy/preview state). A painted text selection names cells of
      // the frame being replaced, so it is dropped BEFORE that frame is
      // repainted (dsh-pi-tui divergence X068). The fork's own drag-highlight
      // repaint never runs through this callback, so an in-flight gesture
      // survives it.
      requestRender: () => {
        // `preserveClickHistory`: repainting the panel's own content is not a
        // corpus replacement, and dropping the fork's multi-click window here
        // would turn every double-click into two single clicks (the first
        // click's own disclosure repaint runs through this callback).
        this.deps.deliveredFiles.resetTextSelection({ preserveClickHistory: true })
        this.host.requestRender()
      },
      close: () => this.closeDeliveredFiles(),
      copyPath: (path, settle) => this.copyDeliveredFilePath(snapshot, path, settle),
      // Delivered files PR2: the Host read capability BOUND to this snapshot's
      // subject, resolved once per open. The panel never chooses a Session.
      ...(preview === undefined ? {} : { preview }),
      // A per-row verb / footer action is painted only where a pointer can
      // reach it: PiTui enables terminal mouse reporting on the fullscreen alt
      // screen alone. LIVE, not captured: the SAME panel survives a fullscreen
      // screen swap, so the answer must follow the surface it is painted on.
      // This is the OVERLAY's own pointer ownership and deliberately ignores
      // the DisplayPreset (the overlay is not the transcript click ladder).
      pointerActions: () => this.deps.deliveredFiles.isFullscreen(),
      // The ONE owned-task entry (AGENTS.md): every preview request is an owned
      // workflow, so its failure reaches diagnostics instead of escaping.
      ...(() => {
        const runOwned = this.deps.deliveredFiles.runOwned?.()
        return runOwned === undefined
          ? {}
          : {
              runOwned: (label: string, task: () => Promise<void>) => {
                runOwned(label, () => task(), {})
              },
            }
      })(),
      reportUnclassifiedFailure: (message, error) => this.deliverablePreviewFailure(message, error),
    })
    // PUBLISH THE LEASE BEFORE THE MOUNT. `showOverlayOnHost` can synchronously
    // run a plugin onFocus callback or start a fullscreen swap whose remount
    // pass re-creates this node's projection, and BOTH must observe the
    // committed panel: the remount checks this identity, and a reentrant open
    // must coalesce instead of stacking a second overlay.
    this.deliveredFilesSnapshot = snapshot
    try {
      const handle = this.deliveredFilesSlot.mount(panel)
      if (handle === undefined) return
    } catch (error) {
      // Release the precommit ONLY while THIS mount still owns it. A callback
      // inside a failing mount may already have closed this lease and installed
      // a NEWER one (close -> open B -> A throws): erasing B's fields here would
      // leave its broker node live with no app lease identity.
      if (this.deliveredFilesSlot.component === undefined) this.deliveredFilesSnapshot = undefined
      panel.dispose()
      throw error
    }
  }

  /** Close the live delivered-files browser (idempotent). The lease identity is
   *  dropped BEFORE the broker close can run focus callbacks, so a callback
   *  that re-opens the browser mounts a NEW lease instead of writing into the
   *  retired one. */
  closeDeliveredFiles(): void {
    const screen = this.deliveredFilesSlot.screen
    // The selection lives on the SCREEN, not in the panel: closing the modal
    // must drop it before the frame disappears, so a stale highlight or a
    // later release can never copy text from this overlay. (dsh-pi-tui
    // divergence X068.)
    if (screen !== undefined && screen === this.host.activeScreen()) {
      this.deps.deliveredFiles.resetTextSelection()
    }
    this.deliveredFilesSnapshot = undefined
    this.deliveredFilesSlot.close()
  }

  /** Retire a live delivered-files browser whose captured catalog no longer
   *  describes the CURRENT display subject/projection. */
  retireStaleDeliveredFiles(): void {
    const snapshot = this.deliveredFilesSnapshot
    if (snapshot === undefined) return
    if (this.deliveredFiles?.isCurrent(snapshot) === true) return
    this.closeDeliveredFiles()
  }

  syncDeliveredFilesOverlayGeometry(): void {
    this.deliveredFilesSlot.syncGeometry()
  }

  /** Copy the RAW declared Host path through the ONE Client clipboard owner,
   *  gated on the SAME currentness as the panel's data. */
  private copyDeliveredFilePath(
    snapshot: DeliveredFilesSnapshot,
    path: string,
    settle: (ok: boolean) => void,
  ): void {
    if (this.deliveredFiles?.isCurrent(snapshot) !== true) return
    const copy = this.deps.deliveredFiles.copySelection
    const runner = this.deps.deliveredFiles.runOwned?.()
    if (copy === undefined || runner === undefined) {
      settle(false)
      return
    }
    runner('delivered path copy', () => copy(path), {
      onResult: ok => settle(ok),
      onError: () => settle(false),
    })
  }

  /**
   * The delivered-files action of one PAINTED transcript tail cell
   * (Delivered files PR1): the list verb opens THIS message's Turn, the
   * per-file verb opens that exact file's Details. The catalog is captured
   * fresh HERE, so the opener never reuses a stale projection, and it is
   * always the SAME opener `/deliverables` uses.
   */
  activateDeliveredFiles(
    message: TranscriptMessage,
    action: 'browse' | 'details',
    fileIndex: number | undefined,
  ): void {
    if (message.kind !== 'assistant') return
    const capability = this.deliveredFiles
    if (capability === undefined) return
    const snapshot = capability.snapshot()
    if (snapshot === undefined) return
    if (action === 'browse') {
      this.openDeliveredFiles(snapshot, { turn: message.turn, page: 'files' })
      return
    }
    const files = message.deliverables ?? []
    const file = fileIndex === undefined ? undefined : files[fileIndex]
    if (file === undefined) return
    this.openDeliveredFiles(snapshot, { turn: message.turn, path: file.path, page: 'details' })
  }

  // ── Queue manager + Queue inspector ────────────────────────────────────

  /** Install the ONE application-level Queue manager on this mounted surface. */
  attachQueueManager(controller: QueueManagerController): void {
    this.queueManager = controller
    const presentation: QueueManagerPresentation = {
      present: () => this.presentQueueManager(),
      retire: () => this.closeQueueManager(),
    }
    controller.attach(presentation)
  }

  retireStaleQueueManager(): void {
    this.queueManager?.retireIfStale()
  }

  /** The active viewer target's exact read-only queue authority check. */
  viewerQueueInspectAllowed(target: SubagentViewerTarget | undefined = this.deps.queue.viewer()): boolean {
    if (target === undefined) return false
    if (target.mode !== 'continuable') return false
    if (resolveViewerAccess(target.mode, target.access) !== 'interactive-direct-child') return false
    return this.deps.queue.canInspectViewerQueue?.(target.childSessionId) === true
  }

  /** The Queue entry's shared admission: no blocking modal or workspace lease
   *  owns the surface, and no other managed overlay holds the keyboard (the live
   *  Queue/Inspector overlay itself may toggle closed). */
  queueEntryAllowed(): boolean {
    if (this.host.isDisposed()) return false
    if (this.deps.queue.hasBlockingModalOrWorkspace()) return false
    if (this.deliveredFilesSlot.component !== undefined || this.deps.queue.hasOpenModelPicker()) return false
    if (this.queueOverlay === undefined && this.queueInspectorSlot.handle === undefined
      && this.host.overlayBroker().hasFocusedOverlay()) return false
    return true
  }

  hasQueueInspector(): boolean {
    return this.queueInspectorSlot.component !== undefined
  }

  /** The inspector's live read model: the full pending presentation for the
   * viewed child, with local echoes separated from Host occurrences. */
  private queueInspectorModel(): QueueInspectorModel {
    const data = this.deps.queue.inspectorData()
    return {
      items: data.items.map(item => ({
        key: item.local === true ? `local:${item.id}` : `occ:${item.id}`,
        ...(item.local === true ? {} : { id: item.id }),
        text: item.text,
        local: item.local === true,
      })),
      running: data.running,
      subjectLabel: data.subjectLabel,
    }
  }

  private createQueueInspectorFrame(panel: QueueInspectorPanel): ResponsiveOverlayFrame<QueueInspectorPanel> {
    return new ResponsiveOverlayFrame(
      panel,
      () => {
        const { columns, rows } = this.host.terminalSize()
        const geometry = queueOverlayGeometry(columns, rows)
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => panel.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  /** Mount (or update) the read-only Queue Inspector overlay for the verified
   * interactive direct-child viewer. */
  openQueueInspector(initialItemId?: string): void {
    if (this.host.isDisposed()) return
    const existing = this.queueInspectorSlot.component
    if (existing !== undefined) {
      if (initialItemId === undefined) this.closeQueueInspector()
      else existing.selectOccurrence(initialItemId)
      return
    }
    const panel = new QueueInspectorPanel({
      readModel: () => this.queueInspectorModel(),
      ...(initialItemId === undefined ? {} : { initialItemId }),
      requestRender: () => this.host.requestRender(),
      screen: () => this.host.activeScreen() as TUI,
      close: () => { this.closeQueueInspector() },
      isToggleAction: (data) => this.deps.queue.matchesQueueToggle(data),
    })
    try {
      const handle = this.queueInspectorSlot.mount(panel)
      if (handle === undefined) return
    } catch (error) {
      panel.dispose()
      throw error
    }
    this.host.requestRender()
  }

  /** Close the live read-only Queue Inspector overlay (idempotent). */
  closeQueueInspector(): void {
    this.queueInspectorSlot.close()
  }

  /** Keep the mounted Inspector's physical geometry aligned with the live
   * terminal/screen. */
  syncQueueInspectorOverlayGeometry(): void {
    this.queueInspectorSlot.syncGeometry()
  }

  /** The ONE entry shared by the Dock header/rows and `app.queue.open`. */
  openQueueEntry(initialItemId?: string): void {
    if (!this.queueEntryAllowed()) return
    const viewer = this.deps.queue.viewer()
    if (viewer !== undefined) {
      if (!this.viewerQueueInspectAllowed(viewer)) {
        this.deps.notify('Queue management is unavailable in a subagent viewer', 'info')
        return
      }
      const existing = this.queueInspectorSlot.component
      if (existing !== undefined) {
        if (initialItemId === undefined) this.closeQueueInspector()
        else existing.selectOccurrence(initialItemId)
        return
      }
      this.openQueueInspector(initialItemId)
      return
    }
    this.deps.queue.onOpenQueue?.(initialItemId)
  }

  /**
   * The controller's presentation commit: mount the panel on first open,
   * repaint it afterwards, and close the physical overlay when the controller
   * is closed (Esc, a session switch or an owner change).
   */
  private presentQueueManager(): void {
    if (this.host.isDisposed()) return
    const controller = this.queueManager
    if (controller === undefined) return
    if (!controller.isOpen()) {
      this.closeQueueManager()
      return
    }
    if (this.queuePanel === undefined) {
      this.mountQueueManagerPanel(controller)
      return
    }
    if (this.queueScreen !== this.host.activeScreen()) {
      // A workspace lease owns the visible screen: the projection stays parked
      // on its return screen and resumes with the ordinary repaint funnel.
      return
    }
    this.host.requestRender()
  }

  private mountQueueManagerPanel(controller: QueueManagerController): void {
    const panel = new QueuePanel({
      controller,
      requestRender: () => this.host.requestRender(),
      screen: () => this.host.activeScreen() as TUI,
      close: () => { controller.close() },
    })
    const frame = this.createQueueManagerFrame(panel)
    const { columns, rows } = this.host.terminalSize()
    const geometry = queueOverlayGeometry(columns, rows)
    // Publish the lease BEFORE the mount: a focus callback inside the mount may
    // synchronously re-enter this presentation.
    this.queuePanel = panel
    this.queueScreen = this.host.activeScreen()
    let handle: OverlayHandle
    try {
      handle = this.host.showOverlayOnHost(
        frame,
        { width: geometry.width, maxHeight: geometry.maxHeight },
        {
          // REMOUNTABLE: a fullscreen screen swap keeps the SAME panel (edit
          // draft, selection, scroll) behind a fresh physical projection.
          remountable: true,
          remount: (logical) => {
            if (this.queuePanel !== panel) return
            const next = this.createQueueManagerFrame(panel)
            this.queueScreen = this.host.activeScreen()
            const { columns: liveColumns, rows: liveRows } = this.host.terminalSize()
            const live = queueOverlayGeometry(liveColumns, liveRows)
            this.host.rebindOverlayRaw(logical, next, { width: live.width, maxHeight: live.maxHeight })
          },
        },
      )
    } catch (error) {
      if (this.queuePanel === panel) {
        this.queuePanel = undefined
        this.queueScreen = undefined
      }
      panel.dispose()
      throw error
    }
    if (this.queuePanel !== panel) {
      // A focus callback inside the mount already closed/replaced this lease:
      // the fresh projection is orphaned and must not survive.
      this.host.deleteOverlayRemount(handle)
      handle.hide()
      return
    }
    this.queueOverlay = handle
  }

  /** The frame's geometry callback, the host options and the panel's row grant
   *  all read ONE live geometry result (D10 snap-down ladder). */
  private createQueueManagerFrame(panel: QueuePanel): ResponsiveOverlayFrame<QueuePanel> {
    return new ResponsiveOverlayFrame(
      panel,
      () => {
        const { columns, rows } = this.host.terminalSize()
        const geometry = queueOverlayGeometry(columns, rows)
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => panel.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  /** Close the live Queue manager overlay (idempotent). The lease identity is
   *  dropped BEFORE the broker close can run focus callbacks. */
  closeQueueManager(): void {
    const overlay = this.queueOverlay
    const panel = this.queuePanel
    this.queueOverlay = undefined
    this.queuePanel = undefined
    this.queueScreen = undefined
    if (overlay !== undefined) this.host.deleteOverlayRemount(overlay)
    overlay?.hide()
    panel?.dispose()
  }

  // ── Worktree ────────────────────────────────────────────────────────────

  /** Install the application-level Worktree controller on this surface. */
  attachWorktreeController(controller: WorktreeController): void {
    const previous = this.worktreeController
    const previousPresentation = this.worktreePresentationObject
    if (previous !== undefined && previousPresentation !== undefined && previous !== controller) {
      previous.detach(previousPresentation)
    }
    this.worktreeController = controller
    const presentation: WorktreePresentation = {
      present: () => this.presentWorktree(),
      retire: () => {
        this.closeWorktreeOverlay()
        this.deps.worktree.refreshDock()
      },
      entryAllowed: () => this.worktreeEntryAllowed(),
    }
    this.worktreePresentationObject = presentation
    controller.attach(presentation)
    this.deps.worktree.refreshDock()
    this.presentWorktreeOverlay()
  }

  detachWorktreeController(): void {
    const controller = this.worktreeController
    const presentation = this.worktreePresentationObject
    this.worktreeController = undefined
    this.worktreePresentationObject = undefined
    this.closeWorktreeOverlay()
    if (controller !== undefined && presentation !== undefined) controller.detach(presentation)
  }

  worktreeDockPresentation(): WorktreeDockPresentation | undefined {
    return this.worktreeController?.dockPresentation()
  }

  retireStaleWorktreeController(): void {
    this.worktreeController?.retireIfStale()
  }

  closeWorktreeControllerOverlay(): void {
    this.worktreeController?.closeOverlay()
  }

  /** The shared Worktree entry used by the Dock, `app.worktree.open` and `/worktree`. */
  openWorktreeEntry(): void {
    if (this.host.isDisposed()) return
    const handler = this.deps.worktree.onOpenWorktree()
    if (handler !== undefined) handler()
    else this.worktreeController?.openEntry()
  }

  /** Whether the Worktree overlay may open over the current surface chrome. */
  private worktreeEntryAllowed(): boolean {
    if (this.host.isDisposed()) return false
    if (this.worktreeSlot.handle !== undefined || this.worktreeSlot.component !== undefined) return false
    if (this.host.overlayBroker().hasFocusedOverlay()) return false
    if (this.deps.queue.hasBlockingModalOrWorkspace()) return false
    return true
  }

  private presentWorktree(): void {
    if (this.host.isDisposed()) return
    this.deps.worktree.refreshDock()
    this.presentWorktreeOverlay()
  }

  private presentWorktreeOverlay(): void {
    if (this.host.isDisposed()) return
    const controller = this.worktreeController
    if (controller === undefined || !controller.isOverlayOpen()) {
      this.closeWorktreeOverlay()
      return
    }
    if (this.worktreeSlot.component === undefined) {
      this.mountWorktreePanel(controller)
      return
    }
    if (this.worktreeSlot.screen !== this.host.activeScreen()) return
    this.host.requestRender()
  }

  private mountWorktreePanel(controller: WorktreeController): void {
    const panel = new WorktreePanel({
      controller,
      requestRender: () => this.host.requestRender(),
      screen: () => this.host.activeScreen() as TUI,
      close: () => { controller.closeOverlay() },
    })
    try {
      const handle = this.worktreeSlot.mount(panel)
      if (handle === undefined) return
    } catch (error) {
      panel.dispose()
      throw error
    }
  }

  private createWorktreeFrame(panel: WorktreePanel): ResponsiveOverlayFrame<WorktreePanel> {
    return new ResponsiveOverlayFrame(
      panel,
      () => {
        const { columns, rows } = this.host.terminalSize()
        const geometry = worktreeOverlayGeometry(columns, rows)
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => panel.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  syncWorktreeOverlayGeometry(): void {
    this.worktreeSlot.syncGeometry()
  }

  /** Close the live Worktree overlay (idempotent). */
  closeWorktreeOverlay(): void {
    this.worktreeSlot.close()
  }

  /** Controlled read-only panel focus view for the worktree fullscreen mouse test. */
  worktreePanelForTest(): { readonly focused: boolean } | undefined {
    const panel = this.worktreeSlot.component
    if (panel === undefined) return undefined
    return {
      get focused() { return panel.focused },
    }
  }

  setWorktreeDockPaint(paint: WorktreeDockPaint | undefined): void {
    this.worktreeDockPaint = paint
  }

  private worktreeDockPaintAllowsPress(x: number, y: number): boolean {
    const paint = this.worktreeDockPaint
    const fullscreen = this.deps.worktree.fullscreenScreen()
    if (paint === undefined || fullscreen === undefined) return false
    if (paint.screen !== fullscreen) return false
    const { columns, rows } = this.host.terminalSize()
    if (columns !== paint.columns || rows !== paint.termRows) return false
    if (paint.geometryRevision !== this.deps.worktree.pointerGeometryRevision()) return false
    if (paint.version !== this.deps.worktree.dock.modelVersion() || this.deps.worktree.lastPaintVersion() !== paint.version) return false
    if (y !== paint.row || x < paint.startCol || x >= paint.endCol) return false
    if (this.worktreeController?.isAdvertisedAvailable() !== true) return false
    return this.worktreeEntryAllowed()
  }

  /** Resolve a fullscreen press against the last-painted Worktree Dock box.
   * Returns true for every cell inside the painted Dock box (action or
   * inert), false outside it. */
  handleWorktreeDockPress(x: number, y: number): boolean {
    const paint = this.worktreeDockPaint
    if (paint === undefined) return false
    if (paint.screen !== this.deps.worktree.fullscreenScreen()) return false
    const box = paint.box
    if (y < box.y || y >= box.y + box.height || x < box.x || x >= box.x + box.width) return false
    this.deps.worktree.dock.clearPointerGesture()
    if (!this.worktreeDockPaintAllowsPress(x, y)) return true
    this.deps.worktree.dock.press(paint.action, paint.geometryRevision)
    this.deps.worktree.setPointerGesture({
      version: paint.version,
      geometryRevision: paint.geometryRevision,
      action: paint.action,
      columns: paint.columns,
      termRows: paint.termRows,
    })
    return true
  }

  /** Complete or reject the Worktree Dock click inside its painted box.
   * Every cell inside the box is consumed (inert when no valid action span). */
  completeWorktreeDockClick(x: number, y: number): boolean {
    const paint = this.worktreeDockPaint
    if (paint === undefined) return false
    if (paint.screen !== this.deps.worktree.fullscreenScreen()) return false
    const box = paint.box
    if (y < box.y || y >= box.y + box.height || x < box.x || x >= box.x + box.width) return false
    const pressed = this.deps.worktree.takePointerGesture()
    if (pressed === undefined) {
      this.deps.worktree.dock.clearPointerGesture()
      return true
    }
    const { columns, rows } = this.host.terminalSize()
    const valid = this.worktreeDockPaintAllowsPress(x, y)
      && pressed.version === paint.version
      && pressed.geometryRevision === paint.geometryRevision
      && pressed.action === paint.action
      && pressed.columns === columns
      && pressed.termRows === rows
    if (!valid) {
      this.deps.worktree.dock.clearPointerGesture()
      return true
    }
    if (this.deps.worktree.dock.consumeClick(pressed.action, pressed.geometryRevision)) {
      this.openWorktreeEntry()
    }
    return true
  }

  // ── Timeline ────────────────────────────────────────────────────────────

  /** Current Timeline display precision for historical receipt presentation. */
  timelineReceiptDecimals(): number {
    return this.timelineController?.settingsSnapshot().progressDecimals ?? 2
  }

  get timelineReceiptRevision(): number {
    return this.timelineReceiptRevisionValue
  }

  /** Rebuild cached tool cards after lazy Timeline receipt support/settings change. */
  invalidateTimelineReceipts(): void {
    this.timelineReceiptRevisionValue += 1
    if (this.host.isDisposed()) return
    this.deps.timeline.rebuildMessages()
  }

  /** Install the application-level native Timeline controller on this surface. */
  attachTimelineController(controller: TimelineController): void {
    const previous = this.timelineController
    const previousPresentation = this.timelinePresentationObject
    if (previous !== undefined && previousPresentation !== undefined && previous !== controller) {
      previous.detach(previousPresentation)
    }
    this.timelineController = controller
    const presentation: TimelinePresentation = {
      present: () => this.presentTimeline(),
      retire: () => {
        this.closeTimelineOverlay()
        this.deps.timeline.renderDock()
      },
      entryAllowed: () => this.timelineEntryAllowed(),
    }
    this.timelinePresentationObject = presentation
    controller.attach(presentation)
  }

  detachTimelineController(): void {
    const controller = this.timelineController
    const presentation = this.timelinePresentationObject
    this.timelineController = undefined
    this.timelinePresentationObject = undefined
    this.closeTimelineOverlay()
    if (controller !== undefined && presentation !== undefined) controller.detach(presentation)
    this.deps.timeline.renderDock()
  }

  closeTimelineControllerOverlay(): void {
    this.timelineController?.closeOverlay()
  }

  /** Whether the active Timeline tree currently owns the single dock row. */
  timelineOwnsDock(): boolean {
    return this.timelineController?.hasActiveTree() === true
  }

  /** Whether an active Timeline tree or its open overlay owns the dock row. */
  timelineOwnsDockOrOverlay(): boolean {
    return this.timelineController?.hasActiveTree() === true
      || this.timelineController?.isOverlayOpen() === true
  }

  /** Whether the Timeline overlay may open over the current surface chrome. */
  timelineEntryAllowed(): boolean {
    if (this.host.isDisposed()) return false
    if (this.timelineSlot.handle !== undefined || this.timelineSlot.component !== undefined) return false
    if (this.host.overlayBroker().hasFocusedOverlay()) return false
    if (this.deps.queue.hasBlockingModalOrWorkspace()) return false
    return true
  }

  /**
   * The todo-toggle route: an open Timeline overlay closes; an active Timeline
   * tree opens its overlay from the dock when allowed. Returns true when the
   * Timeline owned the toggle (the caller must not toggle the todo panel).
   */
  toggleTimelineFromDock(): boolean {
    const controller = this.timelineController
    if (controller?.isOverlayOpen() === true) {
      controller.closeOverlay()
      return true
    }
    if (controller?.hasActiveTree() === true) {
      if (!this.timelineEntryAllowed()) return true
      controller.openFromDock()
      return true
    }
    return false
  }

  /** Current Timeline dock line (empty when no active tree owns the dock). */
  timelineDockLine(width: number): string {
    const controller = this.timelineController
    if (controller === undefined) return ''
    const summary = controller.dockSummary()
    if (summary === undefined) return ''
    return formatTimelineDockLine(
      summary,
      controller.settingsSnapshot(),
      width,
      this.deps.timeline.toggleKeyHint(),
    )
  }

  /** Commit controller state to the dock, chrome and mounted overlay. */
  private presentTimeline(): void {
    if (this.host.isDisposed()) return
    const controller = this.timelineController
    if (controller === undefined) {
      this.closeTimelineOverlay()
      return
    }
    if (controller.hasActiveTree()) {
      this.deps.timeline.dismissTodoPanel()
    }
    const headlessReady = peekTimelineHeadless() !== undefined
    const decimals = controller.settingsSnapshot().progressDecimals
    if (headlessReady !== this.timelineReceiptReady || decimals !== this.timelineDecimals) {
      this.timelineReceiptReady = headlessReady
      this.timelineDecimals = decimals
      this.invalidateTimelineReceipts()
    }
    this.deps.timeline.refreshChrome()
    this.host.requestRender()
    if (controller.isOverlayOpen()) this.presentTimelineOverlay()
    else this.closeTimelineOverlay()
  }

  private presentTimelineOverlay(): void {
    if (this.host.isDisposed()) return
    const controller = this.timelineController
    if (controller === undefined || !controller.isOverlayOpen()) {
      this.closeTimelineOverlay()
      return
    }
    if (this.timelineSlot.component === undefined) {
      this.mountTimelinePanel(controller)
      return
    }
    if (this.timelineSlot.screen !== this.host.activeScreen()) return
    this.host.requestRender()
  }

  private mountTimelinePanel(controller: TimelineController): void {
    const panel = new TimelinePanel({
      controller,
      requestRender: () => this.host.requestRender(),
      screen: () => this.host.activeScreen() as TUI,
      close: () => { controller.closeOverlay() },
      isToggleAction: data => this.deps.timeline.matchesToggle(data),
      displayTodos: () => this.deps.timeline.displayTodos(),
    })
    try {
      const handle = this.timelineSlot.mount(panel)
      if (handle === undefined) return
    } catch (error) {
      panel.dispose()
      throw error
    }
  }

  private createTimelineFrame(panel: TimelinePanel): ResponsiveOverlayFrame<TimelinePanel> {
    return new ResponsiveOverlayFrame(
      panel,
      () => {
        const { columns, rows } = this.host.terminalSize()
        const geometry = timelineOverlayGeometry(columns, rows)
        return { width: geometry.width, maxHeight: geometry.maxHeight, key: geometry.key }
      },
      (geometry) => panel.setMaxRows(Math.max(1, geometry.maxHeight - 2)),
    )
  }

  syncTimelineOverlayGeometry(): void {
    this.timelineSlot.syncGeometry()
  }

  /** Close the live Timeline overlay (idempotent). */
  closeTimelineOverlay(): void {
    this.timelineSlot.close()
  }
}
