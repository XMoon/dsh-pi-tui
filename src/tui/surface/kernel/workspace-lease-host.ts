/**
 * Workspace lease kernel: the single owner of the temporary fullscreen
 * workspace lease state (Job, Settings, Session, Schedule and Image screens)
 * and the shared freeze/close-hook lifecycle.
 *
 * The host consumes only a narrow injected runtime seam; it never imports the
 * TuiApp facade. The facade composes it and keeps thin public delegates so
 * callers observe the same methods as before the Phase 1B migration.
 * @module @xmoon76/dsh-pi-tui/tui/surface/kernel/workspace-lease-host
 */

import {
  TuiAltScreen,
  type Component,
  type ImageProtocol,
  type Terminal,
  type TuiInputListenerResult,
  type TuiMainScreen,
} from '@xmoon76/pi-tui'
import { runSyncDisposalSteps, runSyncDisposalStepsWithPrimary } from '../../../runtime/process/disposal.ts'
import { ENABLE_FOCUS_REPORTING } from '../../notification/terminal-focus.ts'
import type { DirectSixelScreenPort } from '../../graphics/sixel-image.ts'
import type {
  JobWorkspaceRecord,
  OwnedRunner,
  WorkspaceLeasePanel,
  WorkspaceLeaseRecord,
} from '../../app/types.ts'

/** Narrow runtime seam implemented by the TuiApp composition root. */
export interface WorkspaceLeaseHostDeps {
  readonly terminal: Terminal
  readonly tui: TuiMainScreen
  readonly fullscreen: () => TuiAltScreen | undefined
  readonly activeScreen: () => TuiMainScreen | TuiAltScreen
  readonly altScreenImageProtocol: () => ImageProtocol | 'sixel' | undefined
  readonly sixelScreenPort: () => DirectSixelScreenPort | undefined
  /** Read live: the clipboard strategy can be replaced at runtime. */
  readonly copySelection: () => ((text: string) => Promise<boolean>) | undefined
  readonly wheelScrollLines: () => number
  readonly isDisposed: () => boolean
  readonly blockingModalActive: () => boolean
  readonly taskQuick: {
    readonly focused: () => boolean
    readonly leave: () => void
  }
  readonly closeTransientOverlays: () => void
  readonly clearFullscreenPointerGestures: () => void
  readonly presentation: {
    readonly leave: () => void
    readonly enter: () => void
    readonly invalidateAutoThemeObservation: () => void
    readonly isTrackingTerminalTheme: () => boolean
    readonly completeScreenHandoff: () => void
    readonly refreshSchemeRegistrations: () => void
  }
  readonly requestRender: (force?: boolean) => void
  readonly routeInput: (data: string) => TuiInputListenerResult
  readonly protocolSinkFence: (data: string) => TuiInputListenerResult
  readonly routeTerminalSettlementFailure: (label: string, error: unknown) => void
  readonly currentNotice: () => { readonly text: string; readonly kind: 'info' | 'error' } | undefined
  readonly runOwned: () => OwnedRunner | undefined
  readonly notify: (text: string, kind?: 'info' | 'error') => void
}

/** Single owner of the temporary workspace screen lease and its lifecycle. */
export class WorkspaceLeaseHost {
  private readonly deps: WorkspaceLeaseHostDeps
  private workspaceLease: WorkspaceLeaseRecord | undefined
  private jobWorkspace: JobWorkspaceRecord | undefined
  private workspaceLeaseFreezeDepth = 0
  private readonly workspaceCloseHooks = new Set<() => void>()

  constructor(deps: WorkspaceLeaseHostDeps) {
    this.deps = deps
  }

  /** Enter one lease-freeze window (paired with unfreeze). */
  freezeWorkspaceLeases(): void {
    this.workspaceLeaseFreezeDepth += 1
  }

  /** Leave one lease-freeze window (paired with freeze). */
  unfreezeWorkspaceLeases(): void {
    this.workspaceLeaseFreezeDepth -= 1
  }

  currentWorkspaceLease(): WorkspaceLeaseRecord | undefined {
    return this.workspaceLease
  }

  currentJobWorkspace(): JobWorkspaceRecord | undefined {
    return this.jobWorkspace
  }

  setJobWorkspace(record: JobWorkspaceRecord | undefined): void {
    this.jobWorkspace = record
  }

  hasActiveWorkspace(): boolean {
    return this.jobWorkspace !== undefined || this.workspaceLease !== undefined
  }

  isWorkspaceFreezeActive(): boolean {
    return this.workspaceLeaseFreezeDepth > 0
  }

  /** Read-only seam for the migrated workspaceLease integration tests. */
  workspaceLeaseForTest(): WorkspaceLeaseRecord | undefined {
    return this.workspaceLease
  }

  /**
   * Refuse a workspace lease unless the surface is idle and unclaimed. A
   * lifecycle transition, a Job lease, a second workspace, or a blocking
   * Question/Approval/Save owner all refuse; a focused Task Quick is retired
   * and the decision is re-proved before returning focus is captured.
   */
  assertWorkspaceLeaseAvailable(which: string): void {
    if (this.deps.isDisposed()) throw new Error(`cannot lease a ${which} workspace screen on a disposed surface`)
    if (this.workspaceLeaseFreezeDepth > 0) {
      throw new Error(`cannot lease a ${which} workspace screen while the surface is completing a transition`)
    }
    if (this.jobWorkspace !== undefined || this.workspaceLease !== undefined) {
      throw new Error('a workspace screen is already leased')
    }
    if (this.deps.blockingModalActive()) {
      throw new Error('a blocking modal owns the surface')
    }
    if (!this.deps.taskQuick.focused()) return
    this.deps.taskQuick.leave()
    if (this.deps.isDisposed()) throw new Error(`cannot lease a ${which} workspace screen on a disposed surface`)
    if (this.workspaceLeaseFreezeDepth > 0) {
      throw new Error(`cannot lease a ${which} workspace screen while the surface is completing a transition`)
    }
    if (this.jobWorkspace !== undefined || this.workspaceLease !== undefined) {
      throw new Error('a workspace screen is already leased')
    }
    if (this.deps.blockingModalActive()) {
      throw new Error('a blocking modal owns the surface')
    }
  }

  /**
   * The ONE temporary fullscreen lease primitive shared by the Settings
   * workspace and the Image UX picker/Viewer: same Alt Screen start/stop,
   * return-focus restore, re-entrant cleanup and mutual exclusion. It commits
   * the record to `workspaceLease` BEFORE the physical switch, so every
   * render request, input route and closer observes the same current owner.
   * The Plugin Manager is a CHILD of the Settings lease and never takes a
   * workspace screen of its own.
   */
  leaseWorkspaceScreen(
    kind: 'settings' | 'image' | 'sessions' | 'schedule',
    panel: WorkspaceLeasePanel,
    onClose?: () => void,
  ): WorkspaceLeaseRecord {
    this.assertWorkspaceLeaseAvailable(kind === 'settings' ? 'Settings' : kind === 'sessions' ? 'Sessions' : kind === 'image' ? 'Image' : 'Schedule')
    this.deps.closeTransientOverlays()
    this.deps.clearFullscreenPointerGestures()
    const returnScreen: TuiMainScreen | TuiAltScreen = this.deps.fullscreen() ?? this.deps.tui
    const returnFocus = returnScreen.getFocusedComponent()
    // A same-process temporary screen (the Session Workspace) never hands the
    // PTY to another owner: the progress presentation must stay authoritative
    // across the lease rather than churn clear -> settled-record (which would
    // resurrect a settled `done` the current owner already reported). Settings
    // and Image keep their historical leave/enter handoff unchanged.
    const preserveTerminalPresentation = kind === 'sessions'
    const token: object = {}
    const sixelScreen = this.deps.sixelScreenPort()
    const screen = new TuiAltScreen(this.deps.terminal, undefined, undefined, {
      imageProtocolOverride: this.deps.altScreenImageProtocol(),
      ...(sixelScreen === undefined ? {} : { sixelScreen }),
      deferViewportListener: true,
      copySelection: this.deps.copySelection(),
      wheelScrollLines: this.deps.wheelScrollLines(),
      onCellPress: (x, y) => panel.onCellPress?.(x, y),
      onCellClick: (x, y) => panel.onCellClick?.(x, y),
    })
    screen.setLayoutRoot(panel)
    screen.setCopyOnSelect(false)
    screen.addInputListener((data) => this.deps.routeInput(data))
    screen.installViewportListener()
    screen.addInputListener((data) => this.deps.protocolSinkFence(data))

    let finalized = false
    let record!: WorkspaceLeaseRecord
    /** The instance latch + detach: idempotent and non-throwing, committed
     *  BEFORE any callback of this workspace, so a re-entrant closer can never
     *  act twice and a stale record can never be treated as the owner. */
    const finalizeOnce = (): void => {
      if (finalized) return
      finalized = true
      if (this.workspaceLease === record) this.workspaceLease = undefined
    }
    const close = (): void => {
      if (finalized) return
      runSyncDisposalSteps('workspace close', [
        finalizeOnce,
        () => this.deps.presentation.invalidateAutoThemeObservation(),
        () => screen.stop({ preserveScreen: true }),
        () => panel.dispose?.(),
        () => {
          // Restore ONLY while no newer physical owner exists.
          if (!this.deps.isDisposed() && this.workspaceLease === undefined && this.deps.activeScreen() === returnScreen) {
            this.resumeReturnSurface(returnScreen, returnFocus, preserveTerminalPresentation)
          }
        },
        () => { onClose?.() },
        // The split Client's Alt+W hold is released by the physical close of
        // the Browser lease (including a blocking-owner pre-emption), never by
        // the mere key press. One-shot: the hooks clear themselves.
        () => {
          for (const hook of [...this.workspaceCloseHooks]) hook()
          this.workspaceCloseHooks.clear()
        },
      ])
    }
    /** A synchronous callback during ANY physical step of the open sequence may
     *  close or replace THIS workspace. The stale opener then abandons its own
     *  sequence instead of starting a screen for a record that is already gone. */
    const assertStillOpening = (): void => {
      if (this.workspaceLease !== record) throw new Error(`the ${kind} workspace was superseded while it was opening`)
    }
    record = { kind, token, screen, panel, returnScreen, returnFocus, finalizeOnce, close }
    this.workspaceLease = record
    try {
      this.deps.presentation.invalidateAutoThemeObservation()
      if (!preserveTerminalPresentation) this.deps.presentation.leave()
      assertStillOpening()
      returnScreen.stop({ preserveScreen: true })
      assertStillOpening()
      screen.start()
      assertStillOpening()
      screen.setTerminalColorSchemeNotifications(this.deps.presentation.isTrackingTerminalTheme())
      if (!preserveTerminalPresentation) this.deps.presentation.enter()
      assertStillOpening()
      this.deps.presentation.refreshSchemeRegistrations()
      screen.setFocus(panel)
      this.deps.presentation.completeScreenHandoff()
    } catch (error) {
      const alreadyClosed = this.workspaceLease !== record
      runSyncDisposalStepsWithPrimary(`${kind} workspace open unwind`, error, [
        finalizeOnce,
        () => { if (!alreadyClosed) screen.stop({ preserveScreen: true }) },
        () => { if (!alreadyClosed) panel.dispose?.() },
        () => {
          if (!alreadyClosed && !this.deps.isDisposed() && this.workspaceLease === undefined && this.deps.activeScreen() === returnScreen) {
            this.resumeReturnSurface(returnScreen, returnFocus, preserveTerminalPresentation)
          }
        },
      ])
      throw error
    }
    return record
  }

  /** The live terminal row budget for a fullscreen workspace panel. */
  workspaceRows(): number {
    return this.deps.terminal.rows
  }

  /** The live terminal column budget for a fullscreen workspace panel. */
  workspaceColumns(): number {
    return this.deps.terminal.columns
  }

  /** The ONE app-owned transient notice (a workspace paints it, never owns it). */
  workspaceNotice(): { readonly text: string; readonly kind: 'info' | 'error' } | undefined {
    return this.deps.currentNotice()
  }

  /** Deliver exact text through the SAME Client-local clipboard owner the rest
   * of the surface uses (OSC52 emits bytes; it never claims a system-clipboard
   * acknowledgement). */
  copyWorkspaceText(text: string): void {
    const copy = this.deps.copySelection()
    const runner = this.deps.runOwned()
    if (copy === undefined || runner === undefined) {
      this.deps.notify('Copy failed', 'error')
      return
    }
    runner('workspace copy', () => copy(text), {
      onResult: (ok) => {
        if (this.deps.isDisposed()) return
        this.deps.notify(ok ? 'Copy sent' : 'Copy failed', ok ? 'info' : 'error')
      },
      onError: () => {
        if (this.deps.isDisposed()) return
        this.deps.notify('Copy failed', 'error')
      },
    })
  }

  /**
   * Re-enter the surface a workspace paused: start the SAME screen object
   * (`preserveScreen` kept its renderer identity), re-assert terminal
   * presentation and the scheme fan-out, and repaint from row 0. Focus is only
   * re-assigned when the paused screen has NO focused component left — its own
   * focus survived the pause, and the workspace never forces the editor back.
   */
  resumeReturnSurface(
    screen: TuiMainScreen | TuiAltScreen,
    returnFocus: Component | null,
    preserveTerminalPresentation = false,
  ): void {
    screen.start()
    if (screen === this.deps.tui) {
      // The alt screen's stop disabled focus reporting (?1004l rides the
      // mouse-disable sequence) and the regular screen keeps needing focus
      // events (the host's completion-notification tracker observes them) — the
      // same re-assert setFullscreen(false) performs on a swap back to regular.
      try {
        this.deps.terminal.write(ENABLE_FOCUS_REPORTING)
      } catch {
        // A broken stdout degrades focus reporting silently.
      }
    }
    if (screen.getFocusedComponent() === null) screen.setFocus(returnFocus)
    if (!preserveTerminalPresentation) this.deps.presentation.enter()
    this.deps.presentation.refreshSchemeRegistrations()
    // A detection issued from the temporary workspace screen died with it; when the latest
    // DELIBERATE selection still follows the terminal, the restored screen re-samples, so
    // the runtime palette cannot stay stale until some later report that a terminal may
    // never send.
    this.deps.presentation.completeScreenHandoff()
    this.deps.requestRender(true)
  }

  /**
   * Abandon a leased workspace (Job OR Settings) because a BLOCKING owner
   * (Question/Approval/Save Location) is arriving. NEW workspace leases are
   * refused across the whole abandonment, so a synchronous callback it runs can
   * never lease a workspace that would then coexist with the blocking owner (a
   * workspace itself refuses to lease while a blocking modal is active). The
   * abandonment failure is REPORTED through the failure channel instead of
   * propagating: the blocking owner's own commit is an independent obligation
   * and must never be stranded by a throwing close (a failing screen stop, panel
   * release or owner notification). A no-op when nothing is leased.
   */
  abandonWorkspaceForBlockingOwner(): void {
    this.closeLeasedWorkspaces('blocking owner')
  }

  /**
   * Release EVERY leased workspace screen (Job OR Settings) through its own
   * close path under ONE lease-freeze window: a synchronous callback the close
   * runs can never lease a replacement that would then coexist with whatever
   * caused the release. Each failure is reported through the failure channel
   * instead of propagating, so one throwing close can never strand its sibling.
   * A no-op when nothing is leased.
   */
  closeLeasedWorkspaces(context: string): void {
    if (this.jobWorkspace === undefined && this.workspaceLease === undefined) return
    this.freezeWorkspaceLeases()
    try {
      try {
        this.jobWorkspace?.close()
      } catch (error) {
        this.deps.routeTerminalSettlementFailure(`job workspace abandonment (${context})`, error)
      }
      const lease = this.workspaceLease
      try {
        lease?.close()
      } catch (error) {
        this.deps.routeTerminalSettlementFailure(`${lease?.kind ?? 'workspace'} workspace abandonment (${context})`, error)
      }
    } finally {
      this.unfreezeWorkspaceLeases()
    }
  }

  /** Arm ONE one-shot callback for the next physical workspace close. */
  armWorkspaceCloseHook(hook: () => void): () => void {
    const entry = (): void => { hook() }
    this.workspaceCloseHooks.add(entry)
    return () => { this.workspaceCloseHooks.delete(entry) }
  }
}
