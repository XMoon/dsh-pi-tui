/**
 * Media viewers / image workspaces migrated from the TuiApp facade (Phase 1B).
 *
 * Owns the image picker/viewer/SVG-viewer launch paths and the SVG viewer
 * fence; every physical-screen lease (including close ordering and mutual
 * exclusion) stays in the injected L0 WorkspaceLeaseHost, and the Output
 * viewer mounts through the existing narrow OverlayMountHost seam.
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays/media-viewers-host
 */

import {
  TuiAltScreen,
  matchesKey,
} from '@xmoon76/pi-tui'
import type { ImageLoader } from '../../../client/media/image/loader.ts'
import type { SvgRasterLoader } from '../../../client/media/svg/raster-loader.ts'
import { runSyncDisposalSteps } from '../../../runtime/process/disposal.ts'
import type { TranscriptMessage } from '../../../transcript.ts'
import type {
  TranscriptImageOccurrence,
  TranscriptVisualHandle,
  WorkspaceLeaseRecord,
} from '../../app/types.ts'
import { ImageWorkspacePanel } from '../../components/media/image-workspace.ts'
import type { ImageThumbnailTheme } from '../../components/media/image-thumbnail.ts'
import type { SvgViewerSource } from '../../components/media/svg-viewer.ts'
import { ResponsiveOverlayFrame, type ResponsiveOverlayGeometry } from '../../components/frame.ts'
import type { ImageGraphics } from '../../graphics/native-image.ts'
import type { ImageProtocolPreference } from '../../graphics/image-protocol-preference.ts'
import { componentKeymap } from '../../keybindings/component-keymap.ts'
import {
  OUTPUT_VIEWER_MAX_HEIGHT,
  OUTPUT_VIEWER_WIDTH,
  OutputViewerPanel,
  type OutputViewerBar,
} from '../../panels/output-viewer-panel.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { color } from '../../theme/runtime.ts'
import type { OverlayMountHost } from '../kernel/hosted-overlay-registry.ts'
import type { WorkspaceLeaseHost } from '../kernel/workspace-lease-host.ts'

/** Narrow runtime seam implemented by the TuiApp composition root. */
export interface MediaViewersHostDeps {
  readonly workspaceHost: WorkspaceLeaseHost
  readonly mountedImageOccurrences: () => TranscriptImageOccurrence[]
  readonly mountedImageOccurrence: (message: TranscriptMessage, imageIndex: number) => TranscriptImageOccurrence | undefined
  readonly identityToken: (target: object) => number
  readonly imageLoader: ImageLoader | undefined
  readonly svgRasterLoader: SvgRasterLoader | undefined
  readonly graphics: ImageGraphics | undefined
  readonly imageProtocolPreference: ImageProtocolPreference
  readonly imageTheme: ImageThumbnailTheme | undefined
  readonly hasBlockingModal: () => boolean
  readonly visualSourceCurrent: (handle: TranscriptVisualHandle) => boolean
  readonly clearVisualSelection: () => void
  readonly copyVisualPayload: (handle: TranscriptVisualHandle) => void
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly requestRender: (force?: boolean) => void
  readonly taskStopKeyHint: () => string
}

/** Image / SVG / Output viewer hosts over the shared workspace lease. */
export class MediaViewersHost {
  private readonly host: OverlayMountHost
  private readonly deps: MediaViewersHostDeps
  private svgViewerFence: { readonly handle: TranscriptVisualHandle } | undefined

  constructor(host: OverlayMountHost, deps: MediaViewersHostDeps) {
    this.host = host
    this.deps = deps
  }

  /** A workspace lease must be idle and unclaimed (the shared lease primitive
   * re-asserts exactly these conditions before the physical switch). */
  canLeaseImageWorkspace(): boolean {
    return !this.host.isDisposed()
      && !this.deps.workspaceHost.isWorkspaceFreezeActive()
      && !this.deps.workspaceHost.hasActiveWorkspace()
      && !this.deps.hasBlockingModal()
  }

  /**
   * `/view-image` (Image UX PR2): open the LEAASED image workspace in its list
   * state. The list is the CURRENT mounted transcript window's occurrence
   * snapshot (`SearchablePicker`, no full-text search); Enter opens the Viewer
   * as the same screen's second internal state, Esc returns to the list and a
   * second Esc closes the workspace, restoring the original transcript screen
   * untouched. No occurrence → a notice, never a screen, never a read.
   *
   * ARCHITECTURE (Owner decision, 2026-10-24): this is a temporary physical
   * screen lease (like the Settings/Job workspaces), not a capturing overlay:
   * the pinned pi-tui overlay compositor drops any row whose BASE is an inline
   * image line, so a framed overlay cannot reliably paint the transcript
   * image or cover the rows behind it. A leased screen renders the image as a
   * normal BASE line of its own screen — the proven path.
   */
  openTranscriptImagePicker(): void {
    if (!this.canLeaseImageWorkspace()) return
    const occurrences = this.deps.mountedImageOccurrences()
    if (occurrences.length === 0) {
      this.deps.notify('No images in the current transcript window', 'info')
      return
    }
    const byValue = new Map<string, TranscriptImageOccurrence>()
    const candidates = occurrences.map((occurrence, index) => {
      const value = `${this.deps.identityToken(occurrence.message)}:${occurrence.imageIndex}`
      byValue.set(value, occurrence)
      // The attachment name is UNTRUSTED and it lands on a terminal row. The
      // picker only folds line breaks (`singlePhysicalLine`) — it is NOT a
      // terminal-control filter — so the projection belongs HERE, at the
      // presentation boundary that owns this label
      // (`docs/architecture/terminal-output.md`). The durable ref, scope,
      // candidate identity and loader path keep the ORIGINAL name.
      const name = sanitizedPhysicalLine(occurrence.ref.name ?? 'image')
      return {
        value,
        label: `#${index + 1} · ${name} · ${occurrence.ref.width}×${occurrence.ref.height} · ${occurrence.ref.mediaType}`,
      }
    })
    let record: WorkspaceLeaseRecord | undefined
    const panel = new ImageWorkspacePanel({
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      requestRender: () => this.deps.requestRender(),
      ...(this.deps.imageLoader === undefined ? {} : { loader: this.deps.imageLoader }),
      ...(this.deps.graphics === undefined ? {} : { graphics: this.deps.graphics }),
      imageProtocolPreference: this.deps.imageProtocolPreference,
      theme: this.deps.imageTheme ?? { fallbackColor: (text: string) => text },
      candidates,
      // Currentness at SELECTION time: a candidate that left the mounted
      // window (a page change, a folded Tool card, a session switch already
      // closes the screen) never authorizes a read of a retired scope.
      resolve: (value) => {
        const snapshot = byValue.get(value)
        if (snapshot === undefined) return undefined
        const current = this.deps.mountedImageOccurrence(snapshot.message, snapshot.imageIndex)
        return current === undefined ? undefined : { ref: current.ref, scope: current.scope }
      },
      onStale: () => {
        record?.close()
        this.deps.notify('the image left the current transcript window', 'info')
      },
      onClose: () => record?.close(),
      initial: { kind: 'list' },
    })
    record = this.deps.workspaceHost.leaseWorkspaceScreen('image', panel)
  }

  /**
   * Open the image workspace DIRECTLY in its Viewer state (a fullscreen image
   * body click): the same leased screen and Viewer panel, without the list
   * below, so Esc closes the workspace and restores the transcript exactly.
   * The occurrence must still belong to the current mounted batch; it reads
   * through the immutable captured scope and never rebuilds/scrolls the
   * transcript.
   */
  openImageViewer(occurrence: TranscriptImageOccurrence): void {
    if (!this.canLeaseImageWorkspace()) return
    const current = this.deps.mountedImageOccurrence(occurrence.message, occurrence.imageIndex)
    if (current === undefined) {
      this.deps.notify('the image left the current transcript window', 'info')
      return
    }
    let record: WorkspaceLeaseRecord | undefined
    const panel = new ImageWorkspacePanel({
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      requestRender: () => this.deps.requestRender(),
      ...(this.deps.imageLoader === undefined ? {} : { loader: this.deps.imageLoader }),
      ...(this.deps.graphics === undefined ? {} : { graphics: this.deps.graphics }),
      imageProtocolPreference: this.deps.imageProtocolPreference,
      theme: this.deps.imageTheme ?? { fallbackColor: (text: string) => text },
      candidates: [],
      resolve: () => undefined,
      onStale: () => {
        record?.close()
        this.deps.notify('the image left the current transcript window', 'info')
      },
      onClose: () => record?.close(),
      initial: { kind: 'viewer', source: { ref: current.ref, scope: current.scope } },
    })
    record = this.deps.workspaceHost.leaseWorkspaceScreen('image', panel)
  }

  /**
   * Open one published SVG in the EXISTING leased image workspace, as its
   * `svg-viewer` variant: the same physical screen lease, the same
   * `preserveScreen` return stack and the same close owner as `/view-image`.
   * The source string is captured immutably here; the viewer never re-derives
   * publication authority and never starts a rasterizer of its own.
   */
  openSvgViewer(handle: TranscriptVisualHandle): void {
    const source = handle.publication.source
    if (source.svg === undefined || source.svgSource === undefined) {
      this.deps.notify('Chart has no viewer', 'info')
      return
    }
    if (!this.deps.visualSourceCurrent(handle)) return
    if (!this.canLeaseImageWorkspace()) return
    const viewerSource: SvgViewerSource = {
      title: source.svg.title,
      svgSource: source.svgSource,
      digest: source.svg.digest,
      onCopy: () => this.deps.copyVisualPayload(handle),
    }
    let record: WorkspaceLeaseRecord | undefined
    const panel = new ImageWorkspacePanel({
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      requestRender: () => this.deps.requestRender(),
      ...(this.deps.imageLoader === undefined ? {} : { loader: this.deps.imageLoader }),
      ...(this.deps.svgRasterLoader === undefined ? {} : { svgLoader: this.deps.svgRasterLoader }),
      ...(this.deps.graphics === undefined ? {} : { graphics: this.deps.graphics }),
      imageProtocolPreference: this.deps.imageProtocolPreference,
      theme: this.deps.imageTheme ?? { fallbackColor: (text: string) => text },
      candidates: [],
      resolve: () => undefined,
      onStale: () => {
        record?.close()
        this.deps.notify('the visual left the current transcript window', 'info')
      },
      onClose: () => record?.close(),
      initial: { kind: 'svg-viewer', source: viewerSource },
    })
    this.svgViewerFence = { handle }
    record = this.deps.workspaceHost.leaseWorkspaceScreen('image', panel, () => {
      if (this.svgViewerFence?.handle === handle) this.svgViewerFence = undefined
    })
  }

  /**
   * Retire the SVG viewer when its source is no longer the current legit
   * occurrence (a session switch, a newer final Assistant row, a replaced
   * publication or a window change). The selection is display-only and dies
   * with it; the raster subscription dies with the viewer's own dispose and
   * the loader aborts only that variant's unused request.
   */
  reconcileVisualViewerFence(): void {
    const fence = this.svgViewerFence
    if (fence === undefined) return
    if (this.deps.visualSourceCurrent(fence.handle)) return
    this.svgViewerFence = undefined
    this.deps.clearVisualSelection()
    this.deps.workspaceHost.closeLeasedWorkspaces('visual source changed')
  }

  /**
   * Open the live output viewer: a titled text panel with a fixed bottom
   * action hint, refreshed by a timer while open (the caller returns the
   * accumulated output each tick; a terminal job's final read is
   * idempotent). Esc closes; the `tasks.stop` semantic key fires `onStop`
   * while `canStop()` is live (a settled job stops advertising/handling
   * Stop). Returns a closer (also invoked on Esc).
   *
   * Height contract: the body absorbs the row budget and shrinks (to zero)
   * before the bottom hint, so `Esc back/close` survives a long body or a
   * short terminal — down to a TWO-row terminal (top border + hint). A
   * ONE-row terminal is below the bordered-overlay floor and can only paint
   * the frame's top border (see the OutputViewerPanel notes).
   * @param options - title, initial body, refresh callback, stop/close hooks.
   *   `closeHint: 'back'` renders `Esc back` for a viewer that returns to a
   *   parent overlay (Job View); the default `'close'` is for standalone
   *   notices (e.g. the authorization notice).
   */
  openOutputViewer(options: {
    title: string
    initial: string
    refresh: () => string
    onStop?: () => void
    canStop?: () => boolean
    closeHint?: 'back' | 'close'
    onClose?: () => void
    intervalMs?: number
  }): () => void {
    // A finally-disposed surface must not mint a live refresh timer: the
    // inert overlay handle would never dispose the panel, so the unref'd
    // interval would keep calling options.refresh() forever.
    if (this.host.isDisposed()) return () => {}
    // The overlay mounts on the CURRENT active screen; the panel's pointer route
    // exists only while THAT screen is still the active fullscreen surface, so a
    // Regular/Main viewer never gains an application mouse path.
    const hostScreen = this.host.activeScreen()
    // ONE live capability source for both the chrome and the key handler: a
    // job that settles (or leaves the registry) while the viewer is open
    // stops offering Stop on the next tick and its key becomes a no-op.
    const stopAvailable = (): boolean => options.onStop !== undefined && (options.canStop?.() ?? true)
    const closeVerb = options.closeHint === 'back' ? 'Back' : 'Close'
    const hintOf = (): OutputViewerBar => {
      const close = options.closeHint === 'back' ? 'Esc back' : 'Esc close'
      const closeHint = color.textDim(close)
      const stopKey = this.deps.taskStopKeyHint()
      const stop = stopAvailable() && stopKey !== ''
      return {
        // The historical keyboard-only forms (the Regular/Main surface).
        legacy: stop
          ? { hint: color.textDim(`${stopKey} stop · ${close}`), fallback: closeHint }
          : { hint: closeHint, fallback: closeHint },
        // The ONE fullscreen bar: the same live truth as complete affordances;
        // the keycap is the SAME effective binding the key handler matches.
        actions: [
          ...(stop ? [{ action: 'stop' as const, text: `Stop [${stopKey.length === 1 ? stopKey.toUpperCase() : stopKey}]`, priority: 2, role: 'secondary' as const }] : []),
          { action: 'close' as const, text: `${closeVerb} [Esc]`, priority: 8, role: 'secondary' as const },
        ],
      }
    }
    const initialHint = hintOf().legacy
    const panel = new OutputViewerPanel(options.title, options.initial, initialHint.hint, initialHint.fallback)
    // ONE per-open finalizer is the ONLY notification owner: Esc, the returned
    // closer and the frame's physical `onDispose` all funnel here, so
    // `onClose` fires exactly once however the overlay died (including a
    // fullscreen screen swap / final teardown that never called the closer).
    let finalized = false
    const finalizeOnce = (): void => {
      if (finalized) return
      finalized = true                 // precommit BEFORE the user callback
      options.onClose?.()
    }
    let closeRequested = false
    const requestClose = (): void => {
      if (closeRequested || finalized) return
      closeRequested = true            // precommit BEFORE hide/onDispose
      // The panel OWNS the refresh interval: hide() runs the disposeOnHide
      // chain (FocusForwardingFrame.dispose → OutputViewerPanel.dispose →
      // clearInterval), so a final surface teardown that never calls this
      // closer still stops the timer. The finalizer is an INDEPENDENT
      // obligation: a throwing hide must not strand the observer release.
      runSyncDisposalSteps('output viewer close', [
        () => handle.hide(),
        () => finalizeOnce(),
      ])
    }
    panel.handleInput = (data: string): void => {
      if (matchesKey(data, 'escape')) {
        requestClose()
        return
      }
      // The tasks.* actions are CAPTURING-scope component actions: the host
      // keymap excludes them, so the semantic match goes through the
      // component keymap (the same seam TaskBrowserPanel uses).
      if (componentKeymap.matches(data, 'tasks.stop') && stopAvailable()) options.onStop?.()
    }
    const geometryOf = (): ResponsiveOverlayGeometry => {
      const { columns, rows } = this.host.terminalSize()
      const width = Math.max(1, Math.min(columns, OUTPUT_VIEWER_WIDTH))
      const maxHeight = Math.max(1, Math.min(rows, OUTPUT_VIEWER_MAX_HEIGHT))
      // Raw terminal dims keep the key resize-sensitive once the viewer's
      // caps are reached (the shared last-painted-geometry mouse fence).
      return { width, maxHeight, key: `${columns}:${rows}:${width}:${maxHeight}` }
    }
    // The panel paints the live fullscreen bar from the SAME capability source,
    // and the pointer route is gated on the REAL mount screen: while a fullscreen
    // swap rebinds the overlay elsewhere the captured identity stops matching and
    // the route fails closed. The two sinks are the existing close-once intent
    // and the existing tasks.stop semantic.
    panel.setBar(hintOf)
    panel.setMouseRoute({
      enabled: () => hostScreen === this.host.activeScreen() && hostScreen instanceof TuiAltScreen,
      stopAvailable,
      onStop: () => options.onStop?.(),
      onClose: () => requestClose(),
    })
    // The responsive shell mirrors the fork's clamped overlay budget into
    // the panel, so the body row budget (and the bottom hint) match the
    // physically granted box on resize and short terminals. The -2 drops
    // the frame's own top/bottom border rows (the panel budgets its
    // CONTENT, exactly like the picker/task-browser shells).
    const frame = new ResponsiveOverlayFrame(panel, geometryOf, geometry =>
      panel.setMaxRows(Math.max(1, geometry.maxHeight - 2)), finalizeOnce)
    const handle = this.host.showOverlayOnHost(frame, {
      width: OUTPUT_VIEWER_WIDTH,
      maxHeight: OUTPUT_VIEWER_MAX_HEIGHT,
    })
    // Mounting is not a callback-free atomic step: the focus transition can
    // synchronously run an existing plugin's onBlur, which may swap the screen
    // (or tear the surface down) and thereby dispose THIS viewer while the
    // mount call is still returning. The finalizer has already run, so the
    // owned panel is disposed and an interval started here would never be
    // cleared — arm the timer only while the viewer is still live.
    if (!finalized) {
      panel.startRefreshing(options.refresh, () => this.deps.requestRender(), options.intervalMs ?? 1000)
    }
    return requestClose
  }

  /** Read-only seam for the migrated SVG-viewer fence integration tests. */
  svgViewerFenceForTest(): { readonly handle: TranscriptVisualHandle } | undefined {
    return this.svgViewerFence
  }
}
