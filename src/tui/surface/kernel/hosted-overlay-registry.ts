/**
 * Hosted-overlay kernel: the narrow mounting seam and the two standard
 * ownership primitives for the TuiApp-hosted overlays migrated under
 * `src/tui/surface/overlays/**`.
 *
 * - {@link OverlayMountHost} is the only host surface the slots and overlay
 *   hosts receive: live disposal/screen/geometry/broker reads plus the four
 *   mount primitives TuiApp already owns. TuiApp never passes itself.
 * - {@link HostedOverlaySlot} encapsulates the standard single-instance
 *   remountable + geometry-synced overlay lifecycle (explicit mounted
 *   identity + committed geometry key, never derived from a frame render
 *   cache).
 * - {@link HostedOverlayRegistry} keeps the seven geometry-sync hooks in
 *   their fixed production order so `syncSurfaceGeometry()` and the broker's
 *   `reconcileFocusSeat` share one traversal.
 * @module @xmoon76/dsh-pi-tui/tui/surface/kernel/hosted-overlay-registry
 */

import type { Component, OverlayHandle, OverlayOptions } from '@xmoon76/pi-tui'
import type { ResponsiveOverlayFrame, ResponsiveOverlayGeometry } from '../../components/frame.ts'
import type { OverlayBroker } from '../../interaction/overlay-broker.ts'

/** Narrow screen face the kernel needs: mounting a physical overlay entry. */
export interface OverlayScreenLike {
  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle
}

/** Narrow host contract implemented by a thin TuiApp adapter. */
export interface OverlayMountHost {
  isDisposed(): boolean
  activeScreen(): OverlayScreenLike
  terminalSize(): { readonly columns: number; readonly rows: number }
  overlayBroker(): OverlayBroker
  showOverlayOnHost(
    component: Component,
    options: OverlayOptions,
    ownership?: { remountable?: boolean; remount?: (handle: OverlayHandle) => void },
  ): OverlayHandle
  rebindOverlayRaw(handle: OverlayHandle, component: Component, options: OverlayOptions): void
  deleteOverlayRemount(handle: OverlayHandle): void
  requestRender(force?: boolean): void
}

/** Construction contract of one standard hosted overlay slot. */
export interface HostedOverlaySlotSpec<TComponent extends Component> {
  readonly computeGeometry: () => ResponsiveOverlayGeometry
  readonly createFrame: (component: TComponent, geometry: ResponsiveOverlayGeometry) => ResponsiveOverlayFrame<TComponent>
  readonly overlayOptions: (geometry: ResponsiveOverlayGeometry) => OverlayOptions
  readonly disposeComponent?: (component: TComponent) => void
}

/**
 * One standard single-instance remountable hosted overlay. The slot owns the
 * mounted identity explicitly (component + handle + screen + committed
 * geometry key). The committed key is the last key this slot actually applied
 * (mount / remount / rebind), never a value derived from the frame's render
 * cache: a covered resize leaves it stale so the reveal rebinds.
 */
export class HostedOverlaySlot<TComponent extends Component> {
  private handleValue: OverlayHandle | undefined
  private componentValue: TComponent | undefined
  private screenValue: OverlayScreenLike | undefined
  private committedGeometryKeyValue: string | undefined
  private readonly host: OverlayMountHost
  private readonly spec: HostedOverlaySlotSpec<TComponent>

  constructor(host: OverlayMountHost, spec: HostedOverlaySlotSpec<TComponent>) {
    this.host = host
    this.spec = spec
  }

  get handle(): OverlayHandle | undefined {
    return this.handleValue
  }

  get component(): TComponent | undefined {
    return this.componentValue
  }

  get screen(): OverlayScreenLike | undefined {
    return this.screenValue
  }

  get committedGeometryKey(): string | undefined {
    return this.committedGeometryKeyValue
  }

  /**
   * Mount `component` as the slot's one live overlay. A previous instance is
   * closed first. The logical identity is published BEFORE the fork mount so
   * synchronous focus/remount callbacks observe it; a mount-time reentrant
   * replacement releases this stale projection after the mount returns.
   */
  mount(component: TComponent): OverlayHandle | undefined {
    if (this.componentValue !== undefined) this.close()
    const geometry = this.spec.computeGeometry()
    const frame = this.spec.createFrame(component, geometry)
    const screen = this.host.activeScreen()
    this.componentValue = component
    this.screenValue = screen
    this.committedGeometryKeyValue = geometry.key
    let logical: OverlayHandle
    try {
      logical = this.host.showOverlayOnHost(frame, this.spec.overlayOptions(geometry), {
        remountable: true,
        remount: (handle) => {
          if (this.componentValue !== component) return
          const live = this.spec.computeGeometry()
          this.screenValue = this.host.activeScreen()
          this.committedGeometryKeyValue = live.key
          this.host.rebindOverlayRaw(
            handle,
            this.spec.createFrame(component, live),
            this.spec.overlayOptions(live),
          )
        },
      })
    } catch (error) {
      // Clear only the identity this mount still owns: a callback inside the
      // failing mount may already have closed or replaced this slot.
      if (this.componentValue === component) {
        this.handleValue = undefined
        this.componentValue = undefined
        this.screenValue = undefined
        this.committedGeometryKeyValue = undefined
      }
      throw error
    }
    if (this.componentValue !== component) {
      this.host.deleteOverlayRemount(logical)
      logical.hide()
      return undefined
    }
    this.handleValue = logical
    return logical
  }

  /**
   * Rebind the live projection when the terminal geometry changed, the slot
   * still owns the same screen and its projection is frontmost + visible. A
   * covered or hidden projection keeps its stale committed key; the reveal's
   * broker reconciliation lands here and applies the fresh geometry.
   */
  syncGeometry(): void {
    const component = this.componentValue
    const handle = this.handleValue
    const screen = this.screenValue
    if (component === undefined || handle === undefined || screen === undefined) return
    if (this.host.activeScreen() !== screen) return
    const live = this.spec.computeGeometry()
    if (live.key === this.committedGeometryKeyValue) return
    if (handle.isHidden()) return
    const broker = this.host.overlayBroker()
    if (!broker.isFrontmostVisible(handle)) return
    this.committedGeometryKeyValue = live.key
    const wasFocused = handle.isFocused()
    const previous = broker.rawOf(handle)
    const raw = screen.showOverlay(this.spec.createFrame(component, live), {
      ...this.spec.overlayOptions(live),
      disposeOnHide: false,
      initialFocus: false,
    })
    broker.rebind(handle, raw)
    if (wasFocused) raw.focus({ preserveOrder: true })
    previous?.hide()
  }

  /**
   * Close the live overlay: snapshot the owned identity, clear all four
   * fields FIRST (a synchronous hide/remount callback must observe that this
   * slot no longer owns anything), then drop the remount registration, hide
   * the handle and dispose the component.
   */
  close(): void {
    const handle = this.handleValue
    const component = this.componentValue
    this.handleValue = undefined
    this.componentValue = undefined
    this.screenValue = undefined
    this.committedGeometryKeyValue = undefined
    if (handle !== undefined) this.host.deleteOverlayRemount(handle)
    handle?.hide()
    if (component !== undefined) this.spec.disposeComponent?.(component)
  }
}

/**
 * Ordered geometry-sync hook registry. Registration order is the production
 * traversal order: deliveredFiles -> actionCard -> autoResume -> sessionHub ->
 * worktree -> timeline -> queueInspector.
 */
export class HostedOverlayRegistry {
  private readonly geometrySyncs = new Map<string, () => void>()

  registerGeometrySync(id: string, sync: () => void): void {
    this.geometrySyncs.set(id, sync)
  }

  syncAllGeometries(): void {
    for (const sync of this.geometrySyncs.values()) sync()
  }
}
