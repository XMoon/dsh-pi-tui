/**
 * Hosted pickers + modal seats migrated from TuiApp Phase 1A.
 *
 * Owns the generic SearchablePicker overlays (flat + categorized), the
 * `/model` and `/preset` retained-component overlays (D0 pre-retire + D5
 * component disposal), the independent Team-disable confirmation seat and the
 * Client-local Exit Choice seat (resize action invalidation + Host-modal
 * preemption).
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays/pickers-host
 */

import {
  Input,
  truncateToWidth,
  visibleWidth,
  type Component,
  type OverlayHandle,
} from '@xmoon76/pi-tui'
import { runSyncDisposalSteps } from '../../../runtime/process/disposal.ts'
import type { ExitChoiceModel } from '../../../app/surface/exit-choice.ts'
import type {
  CategorizedPickerState,
  PickerCategory,
  PickerHandle,
  PickerItem,
  PickerOptions,
} from '../../app/types.ts'
import {
  SearchablePicker,
  type SearchablePickerTruncatePrimaryContext,
} from '../../pickers/searchable-picker.ts'
import { MarqueeFilterAdapter, ExternalSearchList } from '../../pickers/picker-adapters.ts'
import {
  TeamDisableConfirmation,
  type TeamDisableConfirmationRequest,
} from '../../pickers/team-disable-confirmation.ts'
import { ExitChoicePanel } from '../../interaction/exit-choice.ts'
import {
  FocusForwardingFrame,
  ResponsiveOverlayFrame,
  type ResponsiveOverlayGeometry,
  type RowBudgetAware,
} from '../../components/frame.ts'
import { SelectedMarquee } from '../../components/marquee.ts'
import { selectListTheme } from '../../theme/runtime.ts'
import {
  type OverlayMountHost,
} from '../kernel/hosted-overlay-registry.ts'

export type { TeamDisableConfirmationRequest } from '../../pickers/team-disable-confirmation.ts'

/** Narrow live callbacks the pickers host needs from the TuiApp facade. */
export interface PickersHostDeps {
  /** True while an Approval or Question modal owns the seat. */
  readonly hasActiveApprovalOrQuestion: () => boolean
  readonly routeTerminalSettlementFailure: (label: string, error: unknown) => void
}

type ModelPickerComponent = Component & RowBudgetAware & { retireIfStale?(): void }
type PresetPickerComponent = Component & RowBudgetAware

interface TeamConfirmationSeat {
  readonly handle: OverlayHandle
  readonly component: TeamDisableConfirmation
  close(): void
}

interface ClientExitChoiceSeat {
  readonly component: ExitChoicePanel
  model: ExitChoiceModel
  handle: OverlayHandle | undefined
  preempted: boolean
  close(): void
}

export class PickersHost {
  private readonly host: OverlayMountHost
  private readonly deps: PickersHostDeps
  private activeCategorizedPicker: CategorizedPickerState | undefined
  private modelPickerComponent: ModelPickerComponent | undefined
  private modelPickerOverlay: OverlayHandle | undefined
  private presetPickerComponent: PresetPickerComponent | undefined
  private presetPickerOverlay: OverlayHandle | undefined
  private teamConfirmationOverlay: TeamConfirmationSeat | undefined
  private clientExitChoiceOverlay: ClientExitChoiceSeat | undefined
  private disposeModelPickerComponent: ModelPickerComponent | undefined
  private disposePresetPickerComponent: PresetPickerComponent | undefined

  constructor(host: OverlayMountHost, deps: PickersHostDeps) {
    this.host = host
    this.deps = deps
  }

  hasCategorizedPicker(): boolean {
    return this.activeCategorizedPicker !== undefined
  }

  cycleCategorizedPicker(): void {
    this.activeCategorizedPicker?.cycle()
  }

  /** Whether the /model picker's physical overlay handle is currently live
   * (the queue-entry admission uses handle presence, never a panel open flag). */
  hasOpenModelPicker(): boolean {
    return this.modelPickerOverlay !== undefined
  }

  /** Resize-path invalidation of the Exit Choice's painted action set. */
  invalidateActionsOnResize(): void {
    this.clientExitChoiceOverlay?.component.invalidateActions()
  }

  /**
   * Open a searchable picker overlay. Selection confirms with the item value
   * and closes; Esc calls `onCancel`.
   * @param items - choice rows.
   * @param onSelect - confirmed choice.
   * @param onCancel - dismissed without a choice.
   * @param options - search/hint/group configuration for the picker.
   * @returns a handle to close the picker or replace its rows (e.g. when
   * background data such as session titles arrives while it is open).
   */
  openPicker(
    items: readonly PickerItem[],
    onSelect: (value: string) => void,
    onCancel: () => void,
    options: PickerOptions = {},
  ): PickerHandle {
    if (options.categories !== undefined && options.categories.length > 0) {
      return this.openCategorizedPicker(items, onSelect, onCancel,
        options as PickerOptions & { categories: readonly PickerCategory[] })
    }
    // Selected-row label marquee (plan §7): ONE driver per picker, armed
    // only while the SELECTED row overflows, disposed on close. The
    // truncatePrimary seam keeps the tree connector / current marker as a
    // fixed prefix — only the title scrolls (plan §7.7).
    const marquee = options.marquee === undefined ? undefined : new SelectedMarquee({
      requestRender: () => this.host.requestRender(),
      now: options.marquee.now,
    })
    const layout = marquee === undefined ? {} : {
      truncatePrimary: (ctx: SearchablePickerTruncatePrimaryContext) => {
        if (!ctx.isSelected) return truncateToWidth(ctx.text, ctx.maxWidth, '')
        const parts = options.marquee!.labelPartsOf?.(ctx.text) ?? { prefix: '', title: ctx.text }
        const prefixWidth = visibleWidth(parts.prefix)
        const window = marquee.render({
          key: ctx.item.value,
          text: parts.title,
          maxWidth: Math.max(1, ctx.maxWidth - prefixWidth),
          selected: true,
        })
        return parts.prefix + window
      },
    }
    const list = new SearchablePicker(
      items.map(item => ({ ...item })),
      10,
      selectListTheme,
      layout,
      {
        enableSearch: options.enableSearch,
        header: options.header,
        noMatchText: options.noMatchText,
        showHint: options.showHint,
        initialQuery: options.initialQuery,
      },
    )
    if (marquee !== undefined) {
      // A selection move re-anchors the marquee cycle (fresh pause).
      list.onSelectionChange = () => marquee.reset()
    }
    // The marquee wraps the list in the filter adapter (search edits must
    // restart the cycle even without a selection move — review P2); the
    // adapter also reports typed filter changes to the caller's
    // `onFilterChange` (the Session Browser's debounced content search).
    // With no marquee the adapter still mounts: the filter-change report
    // is a picker-wide capability, not a marquee side effect.
    const mounted = new MarqueeFilterAdapter(list, () => {
      marquee?.reset()
      options.onFilterChange?.(list.getFilter())
    })
    const configuredWidth = Number.isFinite(options.width) ? Math.max(1, Math.floor(options.width!)) : 64
    const configuredMaxHeight = Number.isFinite(options.maxHeight) ? Math.max(1, Math.floor(options.maxHeight!)) : 24
    const geometryOf = (): ResponsiveOverlayGeometry => {
      const { columns, rows } = this.host.terminalSize()
      const width = Math.max(1, Math.min(columns, configuredWidth))
      const maxHeight = Math.max(1, Math.min(rows, configuredMaxHeight))
      return { width, maxHeight, key: `${columns}:${rows}:${width}:${maxHeight}` }
    }
    const frame = new ResponsiveOverlayFrame(mounted, geometryOf, geometry => {
      list.setMaxRows(Math.max(1, geometry.maxHeight - 2))
    })
    const handle = this.host.showOverlayOnHost(frame, { width: configuredWidth, maxHeight: configuredMaxHeight })
    // Phase 4: an abort signal closes the picker and fires onCancel (the
    // imperative select broker's fiber-cancellation path). The listener
    // is removed on a normal select/cancel AND on the handle's close
    // (round-1 finding 4 + round-5 asymmetry: a settled promise must not
    // retain the listener on the caller's signal).
    let onAbort: (() => void) | undefined
    const removeAbortListener = (): void => {
      if (onAbort !== undefined && options.signal !== undefined) {
        options.signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
    }
    // A closed picker never reports filter changes (a late programmatic
    // setFilter on the handle must not wake a dead picker's caller). Set
    // BEFORE the abort handling: a pre-aborted signal closes the picker
    // synchronously, and the returned handle must already be inert.
    let closed = false
    const markClosed = (): void => { closed = true }
    if (options.signal !== undefined) {
      onAbort = (): void => {
        markClosed()
        handle.hide()
        onCancel()
      }
      if (options.signal.aborted) {
        onAbort()
        onAbort = undefined
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    list.onSelect = (item) => {
      removeAbortListener()
      marquee?.dispose()
      handle.hide()
      markClosed()
      onSelect(item.value)
    }
    list.onCancel = () => {
      removeAbortListener()
      marquee?.dispose()
      handle.hide()
      markClosed()
      onCancel()
    }
    return {
      close: () => {
        removeAbortListener()
        marquee?.dispose()
        handle.hide()
        markClosed()
      },
      setItems: (next) => {
        list.setItems(next.map(item => ({ ...item })))
        this.host.requestRender()
      },
      getFilter: () => list.getFilter(),
      setFilter: (filter) => {
        const before = list.getFilter()
        list.setFilter(filter)
        this.host.requestRender()
        // Programmatic filters report exactly like typed ones (same value
        // → no callback; closed OR disposed picker → no callback — the
        // app's final dispose hides overlays without the handle's close
        // path, so the disposal fence is checked explicitly).
        if (!closed && !this.host.isDisposed() && list.getFilter() !== before) {
          options.onFilterChange?.(list.getFilter())
        }
      },
      _removeAbortListener: removeAbortListener,
    }
  }

  /**
   * Open a CATEGORIZED picker: the overlay opens on `categories[0]` and Tab
   * cycles the tabs (each category re-runs its `items` factory and re-titles
   * the picker with its own header; the live search query is carried across
   * the switch). All close paths (select, cancel, handle.close, signal
   * abort) clear the Tab-cycling state. Consumer-side only — the Host
   * SearchablePicker keeps its header baked into the constructor, so a
   * category switch rebuilds the overlay rather than mutating it.
   */
  private openCategorizedPicker(
    items: readonly PickerItem[],
    onSelect: (value: string) => void,
    onCancel: () => void,
    options: PickerOptions & { categories: readonly PickerCategory[] },
  ): PickerHandle {
    const categories = options.categories
    let currentIndex = 0
    let overlay: OverlayHandle | undefined
    let list: SearchablePicker | undefined
    // Selected-row label marquee (plan §7): ONE driver for the whole
    // categorized picker (a category switch rebuilds the picker, the
    // marquee survives — the fresh list re-anchors it), disposed on close.
    const marquee = options.marquee === undefined ? undefined : new SelectedMarquee({
      requestRender: () => this.host.requestRender(),
      now: options.marquee.now,
    })
    const layout = marquee === undefined ? {} : {
      truncatePrimary: (ctx: SearchablePickerTruncatePrimaryContext) => {
        if (!ctx.isSelected) return truncateToWidth(ctx.text, ctx.maxWidth, '')
        const parts = options.marquee!.labelPartsOf?.(ctx.text) ?? { prefix: '', title: ctx.text }
        const prefixWidth = visibleWidth(parts.prefix)
        const window = marquee.render({
          key: ctx.item.value,
          text: parts.title,
          maxWidth: Math.max(1, ctx.maxWidth - prefixWidth),
          selected: true,
        })
        return parts.prefix + window
      },
    }
    // The live search query, carried across category switches (the rebuilt
    // picker re-applies it via initialQuery). `initialQuery` is CONSUMED
    // ONLY here, at lifecycle creation: from this point every change
    // (typed input, programmatic setFilter, setItems refresh, category
    // cycle, setCategory) reads and writes this one live query, so a
    // cleared query (an empty string) is a valid canonical state and never
    // falls back to the initial value (X041).
    let query = options.initialQuery ?? ''
    // The externally-filtered mode state (review P1): the active category
    // declares `externalFilter`, the separate search Input owns the query,
    // and the picker never filters internally.
    let externalMode = false
    let searchInput: Input | undefined
    // A closed picker never reports filter changes (a late programmatic
    // setFilter on the handle must not wake a dead picker's caller).
    let closed = false
    // ONE filter-notification state for the whole categorized picker: the
    // initial seed, typed edits, and programmatic setFilter (internal and
    // external) all report through it, so a value is never notified twice
    // and a stale seed can never override a newer report (the X041
    // canonical-query contract). `undefined` means "nothing reported yet",
    // so the first report of any value (including an empty string) passes.
    let lastNotifiedFilter: string | undefined
    const notifyFilterChange = (value: string): void => {
      if (closed || this.host.isDisposed()) return
      if (value === lastNotifiedFilter) return
      lastNotifiedFilter = value
      marquee?.reset()
      options.onFilterChange?.(value)
    }
    let onAbort: (() => void) | undefined
    const state: CategorizedPickerState = {
      categories,
      index: 0,
      close: () => {
        closed = true
        if (this.activeCategorizedPicker === state) this.activeCategorizedPicker = undefined
        if (onAbort !== undefined && options.signal !== undefined) {
          options.signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
        marquee?.dispose()
        overlay?.hide()
      },
      cycle: () => {
        // Carry the CURRENT search query into the rebuilt category (the
        // external search Input owns it in the externally-filtered mode).
        query = externalMode ? searchInput?.getValue() ?? query : list?.getFilter() ?? query
        // A non-cyclable category (the search projection) is entered only
        // programmatically: Tab never leaves it while a query is active
        // (the browse tabs must not wrap global search results), and the
        // cycle skips it in browse mode.
        if (categories[currentIndex]!.cyclable === false && query.trim() !== '') return
        let next = (currentIndex + 1) % categories.length
        while (next !== currentIndex && categories[next]!.cyclable === false) next = (next + 1) % categories.length
        currentIndex = next
        state.index = currentIndex
        activate()
      },
    }
    const activate = (): void => {
      // A category switch is a NEW view: the marquee must restart from the
      // fresh anchor even when the same row (same value/label/width)
      // survives the switch — the identity check alone would let it
      // continue mid-cycle (review round 3).
      marquee?.reset()
      const category = categories[currentIndex]!
      // The externally-filtered mode (review P1): the caller's items are
      // the membership authority — the picker renders WITHOUT its
      // internal substring filter, and a separate search Input feeds
      // `onFilterChange`. A Host-authoritative hit must never be dropped
      // by a substring re-filter.
      externalMode = category.externalFilter === true
      const next = new SearchablePicker(
        category.items().map(item => ({ ...item })),
        10,
        selectListTheme,
        layout,
        {
          enableSearch: externalMode ? false : options.enableSearch,
          header: category.header,
          noMatchText: options.noMatchText,
          showHint: options.showHint,
          // The LIVE query only: initialQuery was consumed once at
          // lifecycle creation and must never resurrect after a clear
          // (X041). In the externally-filtered mode the separate Host
          // Input owns the query, so the internal search stays off.
          initialQuery: externalMode ? '' : query,
        },
      )
      if (marquee !== undefined) next.onSelectionChange = () => marquee.reset()
      next.onSelect = (item) => {
        query = externalMode ? searchInput?.getValue() ?? query : next.getFilter()
        state.close()
        onSelect(item.value)
      }
      next.onCancel = () => {
        query = externalMode ? searchInput?.getValue() ?? query : next.getFilter()
        state.close()
        onCancel()
      }
      overlay?.hide()
      list = next
      // Search edits inside a category must restart the marquee too (the
      // picker fires no selection change for query edits); the adapter
      // also reports typed filter changes to the caller's `onFilterChange`
      // (the Session Browser's debounced content search). In the
      // externally-filtered mode the separate search Input reports
      // instead, and the picker never filters internally.
      let mounted: Component
      if (externalMode) {
        const input = new Input()
        if (query !== '') {
          const seeded = query
          // The input ALWAYS shows the live query (a harvested/known
          // query must not vanish from the rebuilt category); only the
          // NOTIFICATION is conditional — a query the caller has never
          // seen (the initialQuery seed, or a query harvested from a
          // category whose filter never notified the caller) must reach
          // it through onFilterChange, because the Input would otherwise
          // display it while category.items() computed membership without
          // it. The notification is deferred so the caller may use the
          // picker handle, and doubly fenced at drain time: reported only
          // while THIS input is still the ACTIVE external input AND still
          // holds the seeded value — a synchronous setCategory/setFilter
          // after open replaces the active input or its value, so a stale
          // seed can never override the newer state.
          input.setValue(seeded)
          if (seeded !== lastNotifiedFilter) {
            queueMicrotask(() => {
              if (closed || this.host.isDisposed()) return
              if (searchInput !== input) return
              if (input.getValue() !== seeded) return
              notifyFilterChange(seeded)
            })
          }
        }
        searchInput = input
        mounted = new ExternalSearchList(input, next, (value) => {
          notifyFilterChange(value)
        })
      } else {
        searchInput = undefined
        mounted = new MarqueeFilterAdapter(next, () => {
          notifyFilterChange(next.getFilter())
        })
      }
      const configuredWidth = Number.isFinite(options.width) ? Math.max(1, Math.floor(options.width!)) : 64
      const configuredMaxHeight = Number.isFinite(options.maxHeight) ? Math.max(1, Math.floor(options.maxHeight!)) : 24
      const geometryOf = (): ResponsiveOverlayGeometry => {
        const { columns, rows } = this.host.terminalSize()
        const width = Math.max(1, Math.min(columns, configuredWidth))
        const maxHeight = Math.max(1, Math.min(rows, configuredMaxHeight))
        return { width, maxHeight, key: `${columns}:${rows}:${width}:${maxHeight}` }
      }
      const frame = new ResponsiveOverlayFrame(mounted, geometryOf, geometry => {
        // The externally-filtered composite renders the search Input +
        // blank ABOVE the picker, OUTSIDE its maxRows budget — reserve
        // those 2 rows so the frame never overflows the terminal (review
        // round 6: the normal mode's input lives INSIDE the picker).
        next.setMaxRows(Math.max(1, geometry.maxHeight - (externalMode ? 4 : 2)))
      })
      overlay = this.host.showOverlayOnHost(frame, { width: configuredWidth, maxHeight: configuredMaxHeight })
    }
    // Phase 4 parity: an abort signal closes the CURRENT overlay and fires
    // onCancel. The listener lives once on the signal — category switches
    // replace the overlay, never the listener. An ALREADY-aborted signal
    // settles synchronously: the picker must never mount (activate) after
    // its own cancellation.
    let aborted = false
    if (options.signal !== undefined) {
      onAbort = (): void => {
        aborted = true
        state.close()
        onCancel()
      }
      if (options.signal.aborted) {
        onAbort()
        onAbort = undefined
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    // The caller's items are the initial rows; the first category's factory
    // re-runs on activation and wins. A pre-aborted signal never mounts.
    void items
    if (!aborted) {
      activate()
      this.activeCategorizedPicker = state
    }
    return {
      close: () => state.close(),
      setItems: () => {
        // Categorized: re-run the ACTIVE category's items factory (the
        // factory reads live state); the argument is a compatibility no-op.
        if (list === undefined) return
        list.setItems(categories[currentIndex]!.items().map(item => ({ ...item })))
        this.host.requestRender()
      },
      refresh: () => {
        if (list === undefined) return
        list.setItems(categories[currentIndex]!.items().map(item => ({ ...item })))
        this.host.requestRender()
      },
      setCategory: (id) => {
        const index = categories.findIndex(category => category.id === id)
        if (index === -1) return
        // Carry the CURRENT search query into the rebuilt category (the
        // external search Input owns it in the externally-filtered mode).
        query = externalMode ? searchInput?.getValue() ?? query : list?.getFilter() ?? query
        currentIndex = index
        state.index = index
        activate()
      },
      getCategory: () => categories[currentIndex]!.id,
      getFilter: () => externalMode ? searchInput?.getValue() ?? '' : list?.getFilter() ?? '',
      setFilter: (filter) => {
        if (externalMode) {
          if (searchInput === undefined) return
          const before = searchInput.getValue()
          searchInput.setValue(filter)
          this.host.requestRender()
          // Programmatic filters report exactly like typed ones (same
          // value → no callback; closed OR disposed picker → no callback)
          // through the single notification state.
          if (searchInput.getValue() !== before) {
            notifyFilterChange(searchInput.getValue())
          }
          return
        }
        if (list === undefined) return
        // The internal `query` mirrors the edit so a later category switch
        // carries the PROGRAMMATIC filter exactly like a typed one.
        const before = list.getFilter()
        query = filter
        list.setFilter(filter)
        this.host.requestRender()
        // Programmatic filters report exactly like typed ones (same value
        // → no callback; closed OR disposed picker → no callback — the
        // app's final dispose hides overlays without the state close path,
        // so the disposal fence is checked explicitly, mirroring the plain
        // picker).
        if (list.getFilter() !== before) {
          notifyFilterChange(list.getFilter())
        }
      },
      _removeAbortListener: () => {
        if (onAbort !== undefined && options.signal !== undefined) {
          options.signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      },
    }
  }

  /**
   * Mount the `/model` picker as a root-owned responsive capturing overlay.
   * A narrow seam: the component owns every picker state (the single model list
   * with its inline per-model effort); the host owns only the responsive frame,
   * the row-budget grant and the OverlayBroker registration/ownership. Returns
   * a closer.
   *
   * There is exactly ONE `/model` picker slot: mounting a new picker SUPERSEDES
   * the previous one (close + dispose it) so a repeated `/model` can never leave
   * an older loading/completed panel hidden beneath the new one waiting to
   * reappear.
   */
  openModelPicker(component: ModelPickerComponent): () => void {
    if (this.host.isDisposed()) {
      component.dispose?.()
      return () => {}
    }
    // A new `/model` interaction retires any previous Team-disable confirmation
    // seat: that seat belongs to the previous interaction's exact capture.
    this.closeTeamDisableConfirmation()
    if (this.modelPickerComponent !== undefined) this.closeModelPicker()
    // Retiring the previous panel can synchronously run a hide/dispose callback
    // that mounts a NEWER panel. That newer owner already published its slot;
    // this invocation must retire itself instead of overwriting it.
    if (this.modelPickerComponent !== undefined) {
      component.dispose?.()
      return () => {}
    }
    this.modelPickerComponent = component
    try {
      this.mountModelPickerOverlay(component)
    } catch (error) {
      // A synchronous focus/blur callback inside the mount may already have
      // superseded this component with a newer panel. Only clear the slot this
      // mount still owns; never retire the newer owner.
      if (this.modelPickerComponent === component) {
        this.modelPickerComponent = undefined
        this.modelPickerOverlay = undefined
      }
      component.dispose?.()
      throw error
    }
    // EXACT component closure: a fullscreen screen swap remounts the SAME
    // component behind a fresh handle (the user's close must still reach it),
    // while a stale closer from a replaced panel must never close panel B.
    return () => {
      if (this.modelPickerComponent !== component) return
      this.closeModelPicker()
    }
  }

  /**
   * Retire the mounted `/model` panel when its captured Session subject (owner
   * or generation) is no longer current. Called from the SAME synchronous
   * publication-commit seams and generation reset as the History seat: before
   * the new owner's first editable frame, not after an async notification.
   * Presentation only — it closes THIS panel's input/mouse/mount/close
   * eligibility and never cancels an admitted write, clears a business marker
   * or touches a successor. Strictly non-throwing.
   */
  retireStaleModelPicker(): void {
    if (this.host.isDisposed()) return
    const component = this.modelPickerComponent
    if (component === undefined || component.retireIfStale === undefined) return
    try {
      component.retireIfStale()
    } catch (error) {
      this.deps.routeTerminalSettlementFailure('model picker publication retirement', error)
    }
  }

  /**
   * Mount the independent `TeamDisableConfirmation` seat. It is a sibling
   * overlay, NOT part of the `/model` picker: closing `/model` leaves it alive
   * with its captured Session scope, and its Confirm performs the one Host
   * write. Returns the closer; the seat never changes the Host on Cancel/Esc.
   */
  openTeamDisableConfirmation(request: TeamDisableConfirmationRequest): () => void {
    this.closeTeamDisableConfirmation()
    let handle: OverlayHandle | undefined
    // The hide latch is INDEPENDENT of the component's teardown notification:
    // the component commits `closed` before it asks the owner to hide, and the
    // owner must still perform the ONE hide.
    let hidden = false
    let closeHandle: () => void = () => {}
    const component = new TeamDisableConfirmation({
      ...request,
      requestRender: () => { this.host.requestRender() },
      close: () => { closeHandle() },
      onClosed: () => {
        if (this.teamConfirmationOverlay?.handle === handle) this.teamConfirmationOverlay = undefined
        request.onClosed?.()
      },
    })
    const frame = new FocusForwardingFrame(component, true)
    handle = this.host.showOverlayOnHost(frame, { width: 64, maxHeight: 14 })
    closeHandle = (): void => {
      if (hidden) return
      hidden = true
      if (this.teamConfirmationOverlay?.handle === handle) this.teamConfirmationOverlay = undefined
      handle?.hide()
    }
    this.teamConfirmationOverlay = { handle, component, close: closeHandle }
    return closeHandle
  }

  /**
   * M6 UX PR1: present the ONE Client-local Exit Choice. The coordinator owns
   * the model (title/copy/options and the ONE select callback); this host owns
   * only the overlay lifetime. The seat is REMOUNTABLE across a fullscreen
   * screen swap and is published before its physical mount, so a blur/focus
   * callback that runs inside that mount can preempt it without leaving a
   * hidden ghost the coordinator still believes is open.
   * @param model - the coordinator's frozen choice model.
   */
  openExitChoice(model: ExitChoiceModel): void {
    // A real Host Question/Approval owns the seat. The Client choice must
    // never stack above it; it is withdrawn with ZERO business action.
    if (this.deps.hasActiveApprovalOrQuestion()) {
      model.dismiss()
      return
    }
    this.closeExitChoice()
    const component = new ExitChoicePanel({
      model,
      requestRender: () => { this.host.requestRender() },
      onClosed: () => {
        if (this.clientExitChoiceOverlay?.component === component) this.clientExitChoiceOverlay = undefined
      },
    })
    const seat: ClientExitChoiceSeat = {
      component,
      model,
      handle: undefined,
      preempted: false,
      close: () => {},
    }
    // Publish the logical seat BEFORE the mount: showOverlayOnHost can
    // synchronously run another overlay's blur/focus callbacks, whose Host
    // modal must be able to withdraw this seat while it is mounting.
    this.clientExitChoiceOverlay = seat
    const geometryOptions = { width: 64, maxHeight: 20 }
    const geometryOf = (): ResponsiveOverlayGeometry => {
      const { columns, rows } = this.host.terminalSize()
      const width = Math.max(1, Math.min(columns, geometryOptions.width))
      const maxHeight = Math.max(1, Math.min(rows, geometryOptions.maxHeight))
      return { width, maxHeight, key: `${columns}:${rows}:${width}:${maxHeight}` }
    }
    const createFrame = (): ResponsiveOverlayFrame => new ResponsiveOverlayFrame(
      component,
      geometryOf,
      geometry => { component.setMaxRows(Math.max(1, geometry.maxHeight - 2)) },
    )
    let handle: OverlayHandle | undefined
    handle = this.host.showOverlayOnHost(createFrame(), { width: geometryOptions.width, maxHeight: geometryOptions.maxHeight }, {
      remountable: true,
      // A fullscreen screen swap REBINDS the same seat: destroying the only
      // projection while the coordinator still owns an open choice would leave
      // an invisible decision that blocks every later exit intent.
      remount: (logical) => {
        if (this.clientExitChoiceOverlay !== seat) return
        this.host.rebindOverlayRaw(logical, createFrame(), { width: geometryOptions.width, maxHeight: geometryOptions.maxHeight })
      },
    })
    seat.handle = handle
    let hidden = false
    seat.close = (): void => {
      if (hidden) return
      hidden = true
      if (this.clientExitChoiceOverlay === seat) this.clientExitChoiceOverlay = undefined
      if (seat.handle !== undefined) this.host.deleteOverlayRemount(seat.handle)
      seat.handle?.hide()
      // A remountable overlay opts out of disposeOnHide: the final close owns
      // the component's lifecycle explicitly.
      component.dispose()
    }
    if (seat.preempted) {
      // A mount-time callback already withdrew the seat: never publish a
      // visible ghost after it.
      seat.close()
    }
  }

  /** Replace the painted model of the OPEN Exit Choice (a phase transition). */
  updateExitChoice(model: ExitChoiceModel): void {
    const seat = this.clientExitChoiceOverlay
    if (seat === undefined) return
    seat.model = model
    seat.component.setModel(model)
    this.host.requestRender()
  }

  /** Hide the open Exit Choice. Never a business action. */
  closeExitChoice(): void {
    const seat = this.clientExitChoiceOverlay
    if (seat === undefined) return
    this.clientExitChoiceOverlay = undefined
    seat.close()
  }

  /**
   * Withdraw the open Exit Choice because a real Host modal took the seat.
   * The model's dismiss() reaches the coordinator with ZERO business action
   * (no Host write, no exit); a later user intent opens a fresh choice. Safe
   * during the synchronous mount window: the seat is already published, and
   * the pending physical handle is hidden as soon as it exists.
   */
  preemptClientExitChoice(): void {
    const seat = this.clientExitChoiceOverlay
    if (seat === undefined) return
    seat.preempted = true
    this.clientExitChoiceOverlay = undefined
    seat.model.dismiss()
    seat.close()
  }

  /** Close the Team-disable confirmation seat, if one is open and not
   *  mid-write. An in-flight write owns the seat until settlement; a new
   *  `/model` must not tear it down (the command's shared Team latch also
   *  refuses a second write while it is unsettled). */
  private closeTeamDisableConfirmation(): void {
    const seat = this.teamConfirmationOverlay
    if (seat === undefined) return
    if (!seat.component.requestClose()) return
    seat.close()
  }

  /** Mount the `/model` picker frame around its (retained) component. The
   *  overlay is REMOUNTABLE: a fullscreen screen swap rebinds it without
   *  disposing the component, so query/view/selection/effort cursor are
   *  preserved (plan §9.3/§19.6). */
  private mountModelPickerOverlay(component: ModelPickerComponent): void {
    const frame = this.createModelPickerFrame(component)
    const handle = this.host.showOverlayOnHost(
      frame,
      { width: 88, maxHeight: 28 },
      {
        remountable: true,
        remount: (logical) => {
          if (this.modelPickerComponent !== component) return
          const next = this.createModelPickerFrame(component)
          this.host.rebindOverlayRaw(logical, next, { width: 88, maxHeight: 28 })
        },
      },
    )
    if (this.modelPickerComponent !== component) {
      // A synchronous focus/blur callback during the physical mount started a
      // newer model panel. This raw handle belongs to the retired one: drop its
      // remount registration and hide it, but NEVER overwrite the newer
      // owner's slot/close handle.
      this.host.deleteOverlayRemount(handle)
      handle.hide()
      return
    }
    this.modelPickerOverlay = handle
  }

  private createModelPickerFrame(component: ModelPickerComponent): ResponsiveOverlayFrame {
    const configuredWidth = 88
    const configuredMaxHeight = 28
    const geometryOf = (): ResponsiveOverlayGeometry => {
      const { columns, rows } = this.host.terminalSize()
      const width = Math.max(1, Math.min(columns, configuredWidth))
      const maxHeight = Math.max(1, Math.min(rows, configuredMaxHeight))
      return { width, maxHeight, key: `${columns}:${rows}:${width}:${maxHeight}` }
    }
    return new ResponsiveOverlayFrame(component, geometryOf, geometry => {
      component.setMaxRows?.(Math.max(1, geometry.maxHeight - 2))
    })
  }

  /** Close the /model picker for good: drop the handle and dispose the
   *  retained component explicitly (a remountable overlay opts out of
   *  disposeOnHide, so the final close owns the component lifecycle). */
  private closeModelPicker(): void {
    const overlay = this.modelPickerOverlay
    const component = this.modelPickerComponent
    this.modelPickerOverlay = undefined
    this.modelPickerComponent = undefined
    if (overlay !== undefined) this.host.deleteOverlayRemount(overlay)
    overlay?.hide()
    component?.dispose?.()
  }

  /**
   * Mount the `/preset` picker as a root-owned responsive capturing overlay.
   * This is the panel's OWN slot beside `/model`: the host owns the responsive
   * frame, the row-budget grant and the OverlayBroker registration/ownership;
   * the component owns every local page/zone/scroll state and all business
   * authority stays in the command.
   *
   * ONE logical overlay: mounting a new picker SUPERSEDES the previous one, and
   * the returned closer is IDENTITY-SAFE — a stale adapter/async callback that
   * still holds the old closer can never retire a later panel. A mount that
   * throws releases the slot and the component before rethrowing, so the
   * command can report a real error instead of leaving a ghost overlay.
   */
  openPresetPicker(component: PresetPickerComponent): () => void {
    if (this.host.isDisposed()) {
      component.dispose?.()
      return () => {}
    }
    if (this.presetPickerComponent !== undefined) this.closePresetPicker()
    // Retiring the previous panel can synchronously run a hide/dispose callback
    // that mounts a NEWER panel. That newer owner already published its slot;
    // this invocation must retire itself instead of overwriting it.
    if (this.presetPickerComponent !== undefined) {
      component.dispose?.()
      return () => {}
    }
    this.presetPickerComponent = component
    try {
      this.mountPresetPickerOverlay(component)
    } catch (error) {
      // A synchronous focus/blur callback inside the mount may already have
      // superseded this component with a newer panel. Only clear the slot this
      // mount still owns; never retire the newer owner.
      if (this.presetPickerComponent === component) {
        this.presetPickerComponent = undefined
        this.presetPickerOverlay = undefined
      }
      component.dispose?.()
      throw error
    }
    return () => {
      if (this.presetPickerComponent !== component) return
      this.closePresetPicker()
    }
  }

  /** Mount the `/preset` picker frame around its (retained) component. The
   *  overlay is REMOUNTABLE: a fullscreen screen swap rebinds it without
   *  disposing the component, so the query/page/selection/reading position are
   *  preserved while the PHYSICAL frame is recreated at the live geometry. */
  private mountPresetPickerOverlay(component: PresetPickerComponent): void {
    const frame = this.createPresetPickerFrame(component)
    if (this.presetPickerComponent !== component) {
      // A synchronous setMaxRows/mount callback already superseded this panel
      // before the physical mount: release the frame instead of stacking it
      // over the newer owner.
      frame.dispose?.()
      return
    }
    const handle = this.host.showOverlayOnHost(
      frame,
      { width: 88, maxHeight: 28 },
      {
        remountable: true,
        remount: (logical) => {
          if (this.presetPickerComponent !== component) return
          const next = this.createPresetPickerFrame(component)
          this.host.rebindOverlayRaw(logical, next, { width: 88, maxHeight: 28 })
        },
      },
    )
    if (this.presetPickerComponent !== component) {
      // A synchronous focus/blur callback during the physical mount started a
      // newer Preset panel. This raw handle belongs to the retired one: drop its
      // remount registration and hide it, but NEVER overwrite the newer
      // owner's slot/close handle.
      this.host.deleteOverlayRemount(handle)
      handle.hide()
      return
    }
    this.presetPickerOverlay = handle
  }

  private createPresetPickerFrame(component: PresetPickerComponent): ResponsiveOverlayFrame {
    // The design-language wide overlay step (long values/badges/detail column):
    // min(terminal, 88×28), with the panel's own row-budget ladder below it.
    const configuredWidth = 88
    const configuredMaxHeight = 28
    const geometryOf = (): ResponsiveOverlayGeometry => {
      const { columns, rows } = this.host.terminalSize()
      const width = Math.max(1, Math.min(columns, configuredWidth))
      const maxHeight = Math.max(1, Math.min(rows, configuredMaxHeight))
      return { width, maxHeight, key: `${columns}:${rows}:${width}:${maxHeight}` }
    }
    return new ResponsiveOverlayFrame(component, geometryOf, geometry => {
      component.setMaxRows?.(Math.max(1, geometry.maxHeight - 2))
    })
  }

  /** Close the `/preset` picker for good: clear the slot and its remount
   *  registration FIRST (a synchronous hide/teardown callback must already see
   *  no owner), then hide the overlay and dispose the retained component once. */
  private closePresetPicker(): void {
    const overlay = this.presetPickerOverlay
    const component = this.presetPickerComponent
    this.presetPickerOverlay = undefined
    this.presetPickerComponent = undefined
    if (overlay !== undefined) this.host.deleteOverlayRemount(overlay)
    overlay?.hide()
    component?.dispose?.()
  }

  /**
   * D0 pre-retire: snapshot the retained model/preset picker components and
   * clear the live slots BEFORE the final disposal batch runs, so no late
   * callback can focus/repaint a dying surface.
   */
  preRetireForDispose(): void {
    this.disposeModelPickerComponent = this.modelPickerComponent
    this.modelPickerComponent = undefined
    this.modelPickerOverlay = undefined
    this.disposePresetPickerComponent = this.presetPickerComponent
    this.presetPickerComponent = undefined
    this.presetPickerOverlay = undefined
  }

  /**
   * D5 component disposal: release both retained picker components once,
   * each attempt independent of the other's throw (matching the two separate
   * disposal steps of the facade's final batch).
   */
  disposeComponents(): void {
    const model = this.disposeModelPickerComponent
    const preset = this.disposePresetPickerComponent
    this.disposeModelPickerComponent = undefined
    this.disposePresetPickerComponent = undefined
    runSyncDisposalSteps('picker component disposal', [
      () => model?.dispose?.(),
      () => preset?.dispose?.(),
    ])
  }
}
