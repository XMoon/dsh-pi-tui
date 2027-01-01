/**
 * Theme and auto-theme controller: owns the TuiApp's selection/tenure/demand
 * and single-flight observation state (`autoThemeTenure`,
 * `autoThemePresentation*`, `autoThemeDemandRevision`, `themeSelectionRevision`,
 * `autoThemePending*`, `autoThemeFlight*`, `followingTerminalTheme`,
 * `themeRevision`, `themeChangeListeners`, `currentThemeId`,
 * `activePluginThemeName`, `themeIntent`) and the auto-observation logic.
 * Owned by the TUI surface (`src/tui-app.ts` facade).
 *
 * The host (TuiApp) keeps palette installation, repaint, screen/workspace
 * registration, event-task ownership and the environment/palette reads; this
 * controller reads those live through the narrow `ThemeAutoThemeHost` queries
 * and caches none of them. Construction stores the host reference and the
 * field defaults only: no host query, environment read, listener, timer or
 * terminal/screen callback runs here.
 * @module @xmoon76/dsh-pi-tui/tui/app/theme-auto-theme-controller
 */

import type { TuiAltScreen, TuiMainScreen } from '@xmoon76/pi-tui'
import { detectThemeFromBackground } from '../../domain/display/theme.ts'

/** The narrow read-only host facts the theme/auto-theme state machine needs.
 *  Every query is a live call: the controller caches none of them and never
 *  invokes one at construction time. */
export interface ThemeAutoThemeHost {
  /** Live disposal latch (`TuiApp.disposed`). Never cached. */
  isDisposed(): boolean
  /** Live stopped latch (`TuiApp.surfaceStopped`). Never cached. */
  isSurfaceStopped(): boolean
  /** Live physical screen (`TuiApp.activeScreen`: workspace lease, fullscreen
   *  or main). Never cached. */
  activeScreen(): TuiMainScreen | TuiAltScreen
  /** Exact baseline predicate: graphics is defined and its mode is `sixel` or
   *  `zellij-negotiated`. */
  usesSharedBackgroundProbe(): boolean
  /** Start the one follow-up observation through the app-owned task entry. */
  startOwnedAutoThemeFlight(): void
  /** Derived palette install with no deliberate selection (`applyTheme`). */
  applyDetectedTheme(theme: 'dark' | 'light'): void
  /** Live environment facts, evaluated on every call (NO caching): the
   *  opt-out gate and the COLORFGBG fallback family. */
  autoThemeEnvironment(): { readonly optOut: boolean; readonly colorFgBgTheme: 'dark' | 'light' | undefined }
  /** Live installed-palette identity, evaluated on every call (NO caching):
   *  `dark`/`light` for the builtin palettes, `undefined` for custom/unknown. */
  installedTheme(): 'dark' | 'light' | undefined
}

export class ThemeAutoThemeController {
  /**
   * The continuous `auto` tenure's reliable facts. `background` is the family
   * of the last VALID OSC 11 observation (retained across an internal screen
   * hand-off); `hint` is the latest live scheme report of the CURRENT
   * presentation only. A manual selection retires the whole tenure.
   */
  private autoThemeTenure: { background?: 'dark' | 'light'; hint?: 'dark' | 'light' } | undefined
  /**
   * Presentation lifecycle epoch: bumped BEFORE every physical screen loss
   * (surface stop, fullscreen swap, workspace lease, $EDITOR suspend). An
   * observation captured under an older epoch is a CANCELLATION, never a
   * timeout, so it may never fall back to the environment.
   */
  private autoThemePresentationEpoch = 0
  /**
   * Whether a live SCREEN presentation actually owns the terminal input now.
   * A surface that is merely not `stop()`ed may still have handed the PTY to a
   * child (`$EDITOR`), or be between two screens of a hand-off: an observation
   * may neither start nor commit in that window. The flag is cleared at every
   * physical-loss seam and re-armed only by the hand-off completion point.
   */
  private autoThemePresentationReady = false
  /** The latest admitted observation demand (monotonic). Only the latest one
   *  is kept; a superseded flight drains and never commits. */
  private autoThemeDemandRevision = 0
  /** The latest deliberate-selection revision. A detection request is a FRESH
   *  demand only when a selection happened since the running flight started;
   *  ordinary concurrent samples (same selection) merge. */
  private themeSelectionRevision = 0
  /** A demand whose observation has not started yet (or was superseded). */
  private autoThemePending = false
  private autoThemePendingTrigger: 'report' | 'demand' | undefined
  /** The ONE app-owned in-flight observation, bound to the screen + lifecycle
   *  epoch + demand it was issued for. */
  private autoThemeFlight: {
    readonly revision: number
    readonly selectionRevision: number
    readonly screen: TuiMainScreen | TuiAltScreen
    readonly epoch: number
    readonly drain: boolean
  } | undefined
  private autoThemeFlightPromise: Promise<void> | undefined
  /** Whether the terminal's live scheme reports are being tracked. */
  private followingTerminalTheme = false
  /** Theme revision for render-cache invalidation; bumped on every switch. */
  private themeRevision = 0
  /** Live palette-switch observers. A component that PRE-PAINTS ANSI (a fork
   *  list item's `valueParts`, whose strings are baked at item creation) must
   *  rebuild them here: the theme contract is "read the palette at render
   *  time", and a cached string is not a render (S2/PR-B §4A.2). */
  private readonly themeChangeListeners = new Set<() => void>()
  /** Phase 4: the current theme id ('dark' | 'light' | 'custom'), tracked
   * by applyTheme/applyPalette (the advanced host-state getTheme). */
  private currentThemeId: string = 'dark'
  /** The plugin theme name currently applied (undefined when a builtin or
   * custom-file theme is live) — the unload-fallback hook consults it. */
  private activePluginThemeName: string | undefined
  /**
   * The latest DELIBERATE theme selection — `auto` or an explicit selectable value.
   * It answers exactly ONE question: may a pending terminal detection or a live scheme
   * report still colour the surface? It is never a persistence truth, and the runtime
   * owner keeps it because the persisted document lags a just-confirmed choice whose
   * write is still in flight. Every SELECTION site records it (the boot restore, the
   * `/settings` theme row, the Settings workspace, the reload re-apply and the
   * advanced host-state `setTheme`); DERIVED applies never do (a detection's own answer,
   * a scheme report, the plugin-unload fallback).
   */
  private themeIntent: string | undefined

  private readonly host: ThemeAutoThemeHost

  /** Stores the host reference only: construction precedes the host's
   *  status-store/tui assignments, so no host query, environment/palette
   *  read, listener, timer or terminal/screen callback may run here. */
  constructor(host: ThemeAutoThemeHost) {
    this.host = host
  }

  /**
   * A screen hand-off has COMPLETED — a fullscreen swap, a workspace open/close,
   * a surface stop/start or the external-editor resume. The observation that
   * belonged to the released presentation was invalidated synchronously at the
   * physical-loss seam (its epoch can never commit), so the surface that now
   * owns the terminal delivers the ONE still-current demand. No unfinished
   * demand means no lifecycle query.
   */
  completeScreenHandoff(): void {
    // The new presentation really owns the terminal again: only NOW may a parked
    // observation be admitted/committed.
    this.autoThemePresentationReady = true
    if (!this.autoThemeEligible()) {
      if (this.host.isDisposed() || !this.themeFollowsTerminal() || this.host.autoThemeEnvironment().optOut) {
        this.autoThemePending = false
        this.autoThemePendingTrigger = undefined
      }
      return
    }
    if (this.autoThemeFlight !== undefined) {
      // The released presentation's observation is still settling; its settle
      // point starts the ONE pending follow-up on the screen that owns input.
      this.autoThemePending = true
      this.autoThemePendingTrigger = 'demand'
      return
    }
    if (!this.autoThemePending) return
    this.host.startOwnedAutoThemeFlight()
  }

  /** Commit one deliberate selection. The intent and the tenure are ONE runtime
   *  fact: leaving `auto` retires the tenure's background/hint evidence and any
   *  uncommitted detection immediately; re-entering it starts a fresh tenure.
   *  Repeated `auto` confirmations stay in the SAME tenure (the confirmed
   *  background is a retention basis for a later timeout), while the selection
   *  revision bump makes the next detection a fresh demand. */
  commitThemeSelection(value: string): void {
    this.themeSelectionRevision += 1
    const wasAuto = this.themeIntent === 'auto'
    this.themeIntent = value
    if (value === 'auto') {
      if (!wasAuto || this.autoThemeTenure === undefined) this.autoThemeTenure = {}
      return
    }
    this.autoThemeTenure = undefined
    this.autoThemePending = false
    this.autoThemePendingTrigger = undefined
    // Any flight still running now belongs to a tenure that no longer exists.
    this.autoThemeDemandRevision += 1
  }

  /** Record one deliberate theme selection (see {@link themeFollowsTerminal}). */
  noteThemeSelection(value: string): void {
    this.commitThemeSelection(value)
  }

  /** Whether the latest deliberate selection still follows the terminal (`auto`). */
  themeFollowsTerminal(): boolean {
    return this.themeIntent === 'auto'
  }

  /** Whether an automatic observation may be admitted at all: the live selection
   *  still follows the terminal, the environment did not opt out, and the surface
   *  actually owns a live presentation. */
  private autoThemeEligible(): boolean {
    return !this.host.isDisposed() && !this.host.isSurfaceStopped() && this.autoThemePresentationReady
      && this.themeFollowsTerminal() && !this.host.autoThemeEnvironment().optOut
  }

  /** Register the ONE latest admitted demand. A superseded flight is detected by
   *  the revision mismatch at its settle point; no per-event queue is kept. */
  private registerAutoThemeDemand(trigger: 'report' | 'demand'): void {
    if (!this.autoThemeEligible()) return
    this.autoThemeDemandRevision += 1
    if (trigger === 'report' || this.autoThemePendingTrigger === undefined) {
      this.autoThemePendingTrigger = trigger
    }
    this.autoThemePending = true
  }

  /** Invalidate the observation that belonged to a presentation that is being
   *  released. It can never commit (a newer epoch), while the still-current
   *  demand is delivered at the hand-off completion point. */
  invalidateAutoThemeObservation(): void {
    this.autoThemePresentationReady = false
    this.autoThemePresentationEpoch += 1
    if (this.autoThemeTenure !== undefined) this.autoThemeTenure.hint = undefined
    if (this.autoThemeFlight !== undefined || this.autoThemePending) {
      if (this.themeFollowsTerminal()) {
        this.autoThemePending = true
        this.autoThemePendingTrigger = 'demand'
      }
    }
  }

  /** Whether the managed graphics handle can hold the SAME per-screen OSC 11
   *  probe (SIXEL / Zellij negotiated): a live report's first narrow call is then
   *  only a drain of that possibly-shared old probe. */
  private autoThemeUsesSharedBackgroundProbe(): boolean {
    return this.host.usesSharedBackgroundProbe()
  }

  private autoThemeObservationCurrent(flight: {
    readonly revision: number
    readonly screen: TuiMainScreen | TuiAltScreen
    readonly epoch: number
  }): boolean {
    return !this.host.isDisposed()
      && this.themeFollowsTerminal()
      && !this.host.autoThemeEnvironment().optOut
      && this.host.activeScreen() === flight.screen
      && this.autoThemePresentationEpoch === flight.epoch
      && this.autoThemeDemandRevision === flight.revision
  }

  /** Start the ONE app-owned observation for the latest demand. The factory is
   *  invoked synchronously so the owner slot is established before any await. */
  startAutoThemeFlight(): Promise<void> {
    if (!this.autoThemeEligible()) {
      // A temporary presentation loss parks the still-valid demand; only a
      // retired intent (manual/opt-out/dispose) discards it.
      if (this.host.isDisposed() || !this.themeFollowsTerminal() || this.host.autoThemeEnvironment().optOut) {
        this.autoThemePending = false
        this.autoThemePendingTrigger = undefined
      }
      return Promise.resolve()
    }
    const flight = {
      revision: this.autoThemeDemandRevision,
      selectionRevision: this.themeSelectionRevision,
      screen: this.host.activeScreen(),
      epoch: this.autoThemePresentationEpoch,
      drain: this.autoThemePendingTrigger === 'report' && this.autoThemeUsesSharedBackgroundProbe(),
    }
    this.autoThemePending = false
    this.autoThemePendingTrigger = undefined
    this.autoThemeFlight = flight
    const promise = this.runAutoThemeFlight(flight)
    if (this.autoThemeFlight === flight) this.autoThemeFlightPromise = promise
    return promise
  }

  private async runAutoThemeFlight(flight: {
    readonly revision: number
    readonly screen: TuiMainScreen | TuiAltScreen
    readonly epoch: number
    readonly drain: boolean
  }): Promise<void> {
    try {
      // §4.4: on a live report the graphics owner may already hold the same
      // per-screen probe; the first call only drains it and its colour is never
      // a palette decision. The one committable sample follows on the now-
      // current screen.
      if (flight.drain) {
        await flight.screen.queryTerminalBackgroundColor({ timeoutMs: 800 })
        if (!this.autoThemeObservationCurrent(flight)) return
      }
      const background = await flight.screen.queryTerminalBackgroundColor({ timeoutMs: 800 })
      if (!this.autoThemeObservationCurrent(flight)) return
      this.commitAutoThemeObservation(background)
    } finally {
      if (this.autoThemeFlight === flight) {
        this.autoThemeFlight = undefined
        this.autoThemeFlightPromise = undefined
        this.followUpAutoThemeObservation()
      }
    }
  }

  /** Apply the §4.2 decision table to ONE current observation. A cancelled or
   *  superseded observation never reaches this method, so `undefined` here is a
   *  real timeout. */
  private commitAutoThemeObservation(background: { r: number; g: number; b: number } | undefined): void {
    if (!this.autoThemeEligible()) return
    const tenure = this.autoThemeTenure ?? (this.autoThemeTenure = {})
    let family: 'dark' | 'light' | undefined
    if (background !== undefined) {
      family = detectThemeFromBackground(background)
      tenure.background = family
    } else {
      // A confirmed background outranks a contradicting hint/environment; a
      // scheme-only terminal falls back to its latest live report.
      family = tenure.background ?? tenure.hint ?? this.host.autoThemeEnvironment().colorFgBgTheme
    }
    if (family === undefined) return
    // The live palette owner is the REAL installed fact: a matching app id is
    // not enough (another surface/test may have changed the process palette),
    // and a custom palette must be replaced by the detected family.
    const installed = this.host.installedTheme()
    if (this.currentThemeId === family && installed === family) return
    this.host.applyDetectedTheme(family)
  }

  /** Queue the ONE follow-up observation for a demand that arrived while a
   *  flight was running (or whose flight was released). A microtask is a
   *  scheduling boundary, not a retry timer: no new event means no new flight. */
  private followUpAutoThemeObservation(): void {
    if (!this.autoThemePending) return
    queueMicrotask(() => {
      if (!this.autoThemePending || this.autoThemeFlight !== undefined) return
      if (!this.autoThemeEligible()) return
      this.host.startOwnedAutoThemeFlight()
    })
  }

  /** A live scheme report is a change HINT, never a palette decision. It records
   *  the current presentation's hint and makes the latest demand supersede any
   *  uncommitted observation. A fixed theme/opt-out admits nothing. */
  handleTerminalColorSchemeReport(scheme: 'dark' | 'light'): void {
    if (!this.autoThemeEligible()) return
    const tenure = this.autoThemeTenure ?? (this.autoThemeTenure = {})
    tenure.hint = scheme
    this.registerAutoThemeDemand('report')
    if (this.autoThemeFlight === undefined) this.host.startOwnedAutoThemeFlight()
  }

  /** The theme identity the surface is currently painted with (`dark`, `light`
   *  or `custom`). This is the RUNTIME palette fact — the persisted configured
   *  theme is the settings document's, and the two are deliberately kept apart
   *  by the Settings workspace's Detail. */
  currentTheme(): string {
    return this.currentThemeId
  }

  /** Observe a live palette switch. The returned release is idempotent; a
   *  listener runs AFTER the new palette is installed and BEFORE the repaint,
   *  so rebuilding pre-painted ANSI in it paints the new skin on this frame. */
  onThemeChanged(listener: () => void): () => void {
    this.themeChangeListeners.add(listener)
    return () => { this.themeChangeListeners.delete(listener) }
  }

  /** Run every live palette observer. A throwing observer must not abort the
   *  switch itself: the first failure is reported after every observer ran. */
  notifyThemeChanged(): void {
    let failure: unknown
    let failed = false
    for (const listener of [...this.themeChangeListeners]) {
      try {
        listener()
      } catch (error) {
        if (!failed) {
          failed = true
          failure = error
        }
      }
    }
    if (failed) throw failure
  }

  /** The plugin theme name currently applied, if any. */
  activePluginTheme(): string | undefined {
    return this.activePluginThemeName
  }

  /**
   * Request the terminal-background observation for the CURRENT Auto intent.
   * This is the ONE entry every production selection uses (boot restore, the
   * Settings theme row, the reload re-apply and the hand-off completion point).
   *
   * A call merges onto the running observation when no new deliberate selection
   * happened since it started (ordinary concurrent sampling never issues a
   * second OSC 11). A selection revision change — or any live report — makes the
   * previous observation non-current: it drains without committing and exactly
   * one follow-up observation reads the latest screen/intent/hint. Boot/settings
   * callers keep their existing `runDetached`/`detach` boundary; report/hand-off
   * follow-ups use the app-owned task entry.
   */
  async autoDetectTheme(): Promise<void> {
    if (!this.autoThemeEligible()) {
      // Park a real demand while the screen presentation is unavailable; the
      // hand-off completion point delivers it exactly once. A retired intent is
      // never revived.
      if (!this.host.isDisposed() && this.themeFollowsTerminal() && !this.host.autoThemeEnvironment().optOut) {
        this.autoThemeDemandRevision += 1
        this.autoThemePendingTrigger = 'demand'
        this.autoThemePending = true
      }
      return
    }
    const running = this.autoThemeFlight
    if (running !== undefined && running.selectionRevision === this.themeSelectionRevision && !this.autoThemePending) {
      await this.autoThemeFlightPromise ?? Promise.resolve()
      return
    }
    this.registerAutoThemeDemand('demand')
    if (running !== undefined) {
      // A newer demand supersedes it; its settle starts the ONE follow-up.
      await this.autoThemeFlightPromise ?? Promise.resolve()
      return
    }
    await this.startAutoThemeFlight()
  }

  /** Track the current theme id and bump the render-cache revision, returning
   *  the new revision so the host can publish the extension surface identity
   *  before notifying observers. */
  setCurrentTheme(theme: string): number {
    this.currentThemeId = theme
    this.themeRevision += 1
    return this.themeRevision
  }

  /** Record/clear the applied plugin theme name at the transaction point. */
  setActivePluginThemeName(name: string | undefined): void {
    this.activePluginThemeName = name
  }

  /** Commit a Mode 2031 tracking change; returns false when unchanged so the
   *  host writes no screen notifications. */
  setSchemeTracking(following: boolean): boolean {
    if (following === this.followingTerminalTheme) return false
    this.followingTerminalTheme = following
    return true
  }

  /** Live tracking query for newly started screens. */
  isTrackingTerminalTheme(): boolean {
    return this.followingTerminalTheme
  }

  /** Live render-cache revision query (named distinctly from the owned
   *  `themeRevision` field). */
  currentThemeRevision(): number {
    return this.themeRevision
  }

  /** Retire observation state for final disposal: no automatic observation
   *  survives the surface. */
  retireForDispose(): void {
    this.autoThemePresentationReady = false
    this.autoThemePresentationEpoch += 1
    this.autoThemeDemandRevision += 1
    this.autoThemePending = false
    this.autoThemePendingTrigger = undefined
    this.autoThemeTenure = undefined
  }
}
