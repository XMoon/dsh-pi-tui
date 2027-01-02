/**
 * Workspace launchers migrated from the TuiApp facade (Phase 1B).
 *
 * Owns the Job / Settings / Session / Schedule workspace open flows and the
 * tracked keybinding-editor panels; all screen-lease state and close ordering
 * stays in the injected L0 WorkspaceLeaseHost. The facade keeps the original
 * public signatures as thin delegates.
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays/workspace-launchers
 */

import {
  TuiAltScreen,
  type Component,
  type ImageProtocol,
  type KeyId,
  type Terminal,
  type TuiInputListenerResult,
  type TuiMainScreen,
} from '@xmoon76/pi-tui'
import { runSyncDisposalSteps, runSyncDisposalStepsWithPrimary } from '../../../runtime/process/disposal.ts'
import { safeErrorMessage } from '../../../runtime/process/errors.ts'
import type { SessionInspectorSelection } from '../../../app/command/session-browser-presentation.ts'
import type { ScheduleWorkspaceSnapshot } from '../../../app/schedule/presentation.ts'
import type { JobInspectorState } from '../../../app/surface/task-runtime.ts'
import { JOB_COPY_UNAVAILABLE_NOTICE, JOB_LOCAL_FIND_RESERVED_KEYS } from '../../app/transcript-format.ts'
import { formatKeyId, formatLeaderSequence } from '../../keybindings/hints.ts'
import type { AppKeybindingId, KeybindingResolution } from '../../keybindings/types.ts'
import type { DirectSixelScreenPort } from '../../graphics/sixel-image.ts'
import { JobInspectorPanel } from '../../panels/job-inspector-panel.ts'
import { ScheduleWorkspacePanel } from '../../schedule/workspace-panel.ts'
import {
  SettingsWorkspacePanel,
  type SettingsWorkspaceSource,
} from '../../panels/settings-workspace-panel.ts'
import {
  SessionWorkspacePanel,
  type SessionWorkspacePanelHost,
} from '../../panels/session-workspace-panel.ts'
import type {
  JobInspectorHandle,
  JobInspectorOpenOptions,
  JobWorkspaceRecord,
  OwnedRunner,
  ScheduleWorkspaceBindings,
  ScheduleWorkspaceHandle,
  SessionWorkspaceHandle,
  SessionWorkspaceOpenOptions,
  SettingsWorkspaceCloseReason,
  SettingsWorkspaceHandle,
  SettingsWorkspaceOpenOptions,
  WorkspaceLeaseRecord,
} from '../../app/types.ts'
import type { WorkspaceLeaseHost } from '../kernel/workspace-lease-host.ts'

/** Narrow runtime seam implemented by the TuiApp composition root. */
export interface WorkspaceLaunchersDeps {
  readonly workspaceHost: WorkspaceLeaseHost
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
  readonly runOwned: () => OwnedRunner | undefined
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly resolveKey: (data: string) => KeybindingResolution | undefined
  readonly keysFor: (action: AppKeybindingId) => readonly KeyId[]
  readonly leaderKeysFor: (action: AppKeybindingId) => readonly KeyId[]
  readonly leaderKey: () => KeyId | undefined
}

/** Job/Settings/Session/Schedule workspace launchers + tracked editor panels. */
export class WorkspaceLaunchers {
  private readonly deps: WorkspaceLaunchersDeps
  /** Client-local editor panels need explicit disposal when the physical
   *  overlay stack is torn down for a screen swap or final surface dispose. */
  private readonly keybindingEditorPanels = new Set<Component>()

  constructor(deps: WorkspaceLaunchersDeps) {
    this.deps = deps
  }

  /** Track an action-first editor even when it is mounted inside the Settings
   * workspace rather than as a standalone overlay. The returned unregister
   * callback is idempotent. */
  trackKeybindingEditor(panel: Component): () => void {
    this.keybindingEditorPanels.add(panel)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.keybindingEditorPanels.delete(panel)
    }
  }

  disposeTrackedKeybindingEditors(): void {
    // The owning FocusForwardingFrame + disposeOnHide dispose a MOUNTED
    // panel on overlay hide (X007), but a tracked panel may have NO owning
    // overlay (trackKeybindingEditor also covers panels hosted inside the
    // Settings workspace) — so the tracking set disposes here, and the
    // panel's own disposed guard makes the later frame-dispose a no-op.
    // M3-6 PR3: each panel is an INDEPENDENT step — one panel's throwing
    // dispose cannot strand its siblings.
    const panels = [...this.keybindingEditorPanels]
    this.keybindingEditorPanels.clear()
    runSyncDisposalSteps('keybinding editor disposal', panels.map(panel => () => panel.dispose?.()))
  }

  /** The standalone content-row cap of the Keyboard shortcuts page (the
   *  same-lease Settings body lowers it through `setMaxRows`). */
  keybindingEditorMaxRows(): number {
    return Math.max(1, this.deps.terminal.rows - 4)
  }

  /**
   * Open the selected-Job fullscreen workspace (Phase 3B / B1-A): a temporary
   * `TuiAltScreen` whose layout root AND keyboard focus target is the Job
   * `JobInspectorPanel`. The screen that opened it (the regular surface or the
   * transcript alt screen) is only STOPPED with `preserveScreen` — its object
   * tree, focus, draft and scroll state survive the round trip, nothing is
   * disposed or rebuilt, and `TuiApp.fullscreen` (the USER's transcript display
   * mode) is never touched, so no `onFullscreenChange` is emitted.
   *
   * The lease is committed to the WorkspaceLeaseHost BEFORE the physical
   * switch, so every render request, input route and re-entrant closer observes
   * the same current owner. Exactly ONE `TuiBase` owns the shared terminal at
   * any time.
   * @param options - the captured Job state plus the opener's intents.
   * @returns the instance-fenced handle of THIS workspace.
   */
  openJobInspector(options: JobInspectorOpenOptions): JobInspectorHandle {
    if (this.deps.isDisposed()) throw new Error('cannot lease a Job workspace screen on a disposed surface')
    // A lifecycle transition (stop/suspend) or a blocking owner's commit window
    // owns the surface right now: a lease opened here would outlive the stop or
    // coexist with the blocking owner, so it is refused.
    if (this.deps.workspaceHost.isWorkspaceFreezeActive()) {
      throw new Error('cannot lease a Job workspace screen while the surface is completing a transition')
    }
    if (this.deps.workspaceHost.currentJobWorkspace() !== undefined) throw new Error('a Job workspace screen is already leased')
    if (this.deps.workspaceHost.currentWorkspaceLease() !== undefined) throw new Error('another workspace screen is already leased')
    // A blocking owner outranks the Job view: refuse the lease and leave the
    // current keyboard owner untouched (the opener releases its observation).
    if (this.deps.blockingModalActive()) {
      throw new Error('a blocking modal owns the surface')
    }
    if (this.deps.taskQuick.focused()) {
      // A workspace lease retires the transient Quick owner instead of restoring
      // it after close. Focus changes are synchronous callback boundaries, so
      // re-prove that no newer owner took the surface before capturing return focus.
      this.deps.taskQuick.leave()
      if (this.deps.isDisposed()) throw new Error('cannot lease a Job workspace screen on a disposed surface')
      if (this.deps.workspaceHost.isWorkspaceFreezeActive()) {
        throw new Error('cannot lease a Job workspace screen while the surface is completing a transition')
      }
      if (this.deps.workspaceHost.currentJobWorkspace() !== undefined) throw new Error('a Job workspace screen is already leased')
      if (this.deps.workspaceHost.currentWorkspaceLease() !== undefined) throw new Error('another workspace screen is already leased')
      if (this.deps.blockingModalActive()) {
        throw new Error('a blocking modal owns the surface')
      }
    }
    this.deps.closeTransientOverlays()
    this.deps.clearFullscreenPointerGestures()
    const returnScreen: TuiMainScreen | TuiAltScreen = this.deps.fullscreen() ?? this.deps.tui
    const returnFocus = returnScreen.getFocusedComponent()
    const token: object = {}
    let record: JobWorkspaceRecord
    const panel = new JobInspectorPanel(options.initial, {
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      requestRender: () => this.deps.requestRender(),
      notice: () => this.deps.workspaceHost.workspaceNotice(),
      onClose: () => record.close(),
      canStop: options.canStop,
      onStop: options.onStop,
      // Phase 3B / B1-C: the panel captures the payload SYNCHRONOUSLY and this
      // app owns only the delivery. The clipboard capability stays the SAME
      // Client-local `copySelection` the rest of the surface already uses (no
      // Host port, no new clipboard service, no remote OS clipboard), and the
      // settlement re-proves THIS workspace record before it may notify: a
      // stale copy that lands after the user left Job A can neither repaint nor
      // address a replacement viewer.
      onCopy: (request) => {
        // An intent with no payload is a real answer, not a failure: report the
        // named reason the panel captured and write nothing (plan §3).
        const unavailable = request.unavailable
        if (unavailable !== undefined) {
          if (this.deps.workspaceHost.currentJobWorkspace() === record) this.deps.notify(JOB_COPY_UNAVAILABLE_NOTICE[unavailable], 'info')
          return
        }
        const copy = this.deps.copySelection()
        const runner = this.deps.runOwned()
        // A missing capability is reported, never silently swallowed: the copy
        // verb must not look inert when the composition is incomplete.
        if (copy === undefined || runner === undefined || finalized || this.deps.workspaceHost.currentJobWorkspace() !== record) {
          if (this.deps.workspaceHost.currentJobWorkspace() === record) this.deps.notify('Copy failed', 'error')
          return
        }
        // Fire-and-forget through the owned-task entry (AGENTS.md hard rule —
        // never a bare `void promise`): a rejection is classified, never an
        // unhandled rejection.
        runner('job copy', () => copy(request.text), {
          onResult: (ok) => {
            if (this.deps.isDisposed() || this.deps.workspaceHost.currentJobWorkspace() !== record) return
            // `true` only proves the strategy EMITTED the bytes (OSC52 has no
            // clipboard ACK), so the wording never claims the system clipboard
            // received them.
            this.deps.notify(ok ? 'Copy sent' : 'Copy failed', ok ? 'info' : 'error')
          },
          onError: () => {
            if (this.deps.isDisposed() || this.deps.workspaceHost.currentJobWorkspace() !== record) return
            this.deps.notify('Copy failed', 'error')
          },
        })
      },
      // The alt screen's OWN last-painted geometry (X054): the Command reader
      // resolves a drag against the frame the user really saw.
      paintedBox: (component) => screen.getPaintedBox(component),
      // The Command page suspends the fork's own copy-on-select so a rapid
      // second click on its exact-copy button cannot be re-read as a word
      // selection; the Output page restores whatever this screen started with.
      setNativeCopyOnSelect: (enabled) => screen.setCopyOnSelect(enabled ? nativeCopyOnSelect : false),
      // Phase 3B / B1-B: the EFFECTIVE Find binding is scoped to the Job's own
      // Output. The panel decides from the LIVE resolution, so a remap, a
      // disable or a conflict moves the key for the Job too — never a static
      // `Ctrl+F` string and never the Transcript's search handler.
      isFindKey: (data) => {
        const resolution = this.deps.resolveKey(data)
        return resolution !== undefined && (resolution.action === 'app.transcript.search' || resolution.action === 'app.transcript.search.view')
      },
      // One action advertises ONE key (design language §7.1): the keymap's primary
      // effective binding. The Job reserves the physical Home/End viewport keys
      // (plan §5.1) AND `Tab` (the workspace's own page toggle), so a Find binding
      // remapped onto one of them can never act in the Job and must never be
      // advertised as if it could — the next live binding, then a leader sequence,
      // takes its place. `/` stays the always-available Job-local alias, advertised
      // when nothing is left to name.
      findHint: () => {
        const direct = [
          ...this.deps.keysFor('app.transcript.search.view'),
          ...this.deps.keysFor('app.transcript.search'),
        ]
          .filter(key => !JOB_LOCAL_FIND_RESERVED_KEYS.has(key))
        const first = direct[0]
        if (first !== undefined) return formatKeyId(first)
        const leader = [
          ...this.deps.leaderKeysFor('app.transcript.search.view'),
          ...this.deps.leaderKeysFor('app.transcript.search'),
        ].find(key => !JOB_LOCAL_FIND_RESERVED_KEYS.has(key))
        return leader === undefined ? '' : formatLeaderSequence(leader)
      },
      isLocalKeyPreempted: (key) =>
        this.deps.keysFor('app.exit.request').includes(key)
        || this.deps.leaderKey() === key,
      focusComponent: (component) => screen.setFocus(component),
    })
    const sixelScreen = this.deps.sixelScreenPort()
    const screen = new TuiAltScreen(this.deps.terminal, undefined, undefined, {
      imageProtocolOverride: this.deps.altScreenImageProtocol(),
      ...(sixelScreen === undefined ? {} : { sixelScreen }),
      deferViewportListener: true,
      copySelection: this.deps.copySelection(),
      wheelScrollLines: this.deps.wheelScrollLines(),
      // The frame-completion boundary consumes the ONE pending Job search
      // reveal (and leaves a search whose row the frame could not show), so no
      // layout is ever mutated from inside `render()`.
      onFramePainted: () => panel.onFramePainted(),
    })
    const nativeCopyOnSelect = screen.getCopyOnSelect()
    screen.setLayoutRoot(panel)
    // Registration order IS dispatch order (X043): the host router first, then
    // the viewport listener (wheel/selection), then the protocol sink fence —
    // the same order the transcript alt screen installs. This screen owns NO
    // transcript boundary: its wheel can only move the Job body, never the main
    // transcript.
    screen.addInputListener((data) => this.deps.routeInput(data))
    // A terminal focus-out can never be followed by the release of an in-flight
    // Command drag, so the workspace releases that gesture (and its temporary
    // edge timer) here, BEFORE the viewport listener drops the fork's own
    // capture. The report is not consumed: the host focus tracker still sees it.
    screen.addInputListener((data) => {
      if (data === '\x1b[O') panel.onTerminalBlur()
      return undefined
    })
    screen.installViewportListener()
    screen.addInputListener((data) => this.deps.protocolSinkFence(data))

    let finalized = false
    /** The instance latch + detach: idempotent and non-throwing, committed
     *  BEFORE any callback of this workspace, so a re-entrant closer can never
     *  act twice and a stale record can never be treated as the owner. */
    const finalizeOnce = (): void => {
      if (finalized) return
      finalized = true
      if (this.deps.workspaceHost.currentJobWorkspace() === record) this.deps.workspaceHost.setJobWorkspace(undefined)
    }
    const close = (): void => {
      if (finalized) return
      // ONE ordered non-truncating batch: the latch first, then the screen and
      // panel release, the return-surface restore and the exactly-once owner
      // notification — a throwing sibling never strands another obligation.
      // The restore runs BEFORE the notification, so a synchronously leased
      // newer workspace observes (and may legitimately replace) the restored
      // physical state.
      runSyncDisposalSteps('job workspace close', [
        finalizeOnce,
        () => this.deps.presentation.invalidateAutoThemeObservation(),
        () => screen.stop({ preserveScreen: true }),
        () => panel.dispose(),
        () => {
          // Restore ONLY while no newer physical owner exists: a callback during
          // the release above may have leased a newer workspace or legitimately
          // swapped the surface, and a stale workspace never overwrites it.
          if (!this.deps.isDisposed() && this.deps.workspaceHost.currentJobWorkspace() === undefined && this.deps.activeScreen() === returnScreen) {
            this.deps.workspaceHost.resumeReturnSurface(returnScreen, returnFocus)
          }
        },
        () => { options.onClose?.() },
      ])
    }
    /** A synchronous callback during ANY physical step of the open sequence may
     *  close or replace THIS workspace. The stale opener must then abandon its
     *  own sequence (the catch below rethrows) instead of starting a screen for
     *  a record that is already gone. */
    const assertStillOpening = (): void => {
      if (finalized) throw new Error('the Job workspace was superseded while it was opening')
    }
    record = { token, screen, panel, returnScreen, returnFocus, finalizeOnce, close }
    this.deps.workspaceHost.setJobWorkspace(record)
    try {
      this.deps.presentation.invalidateAutoThemeObservation()
      this.deps.presentation.leave()
      assertStillOpening()
      returnScreen.stop({ preserveScreen: true })
      assertStillOpening()
      screen.start()
      assertStillOpening()
      // Mode 2031 is per screen: the freshly started screen syncs the CURRENT
      // tracking choice now that it owns the terminal.
      screen.setTerminalColorSchemeNotifications(this.deps.presentation.isTrackingTerminalTheme())
      // The stopped screen cleared the physical progress indicator; re-assert
      // the desired state on the new owner and let it hear scheme reports.
      this.deps.presentation.enter()
      assertStillOpening()
      this.deps.presentation.refreshSchemeRegistrations()
      screen.setFocus(panel)
      this.deps.presentation.completeScreenHandoff()
    } catch (error) {
      // A failed mount must never leave half a surface: latch/detach THIS record,
      // release its screen and panel, restore the surface that opened it, and
      // rethrow the real failure (the opener releases its observation lease on
      // the same path). A re-entrant closer that already handled this record left
      // `finalized` set, so every step below is skipped.
      const alreadyClosed = finalized
      runSyncDisposalStepsWithPrimary('job workspace open unwind', error, [
        finalizeOnce,
        () => { if (!alreadyClosed) screen.stop({ preserveScreen: true }) },
        () => { if (!alreadyClosed) panel.dispose() },
        () => {
          if (!alreadyClosed && !this.deps.isDisposed() && this.deps.workspaceHost.currentJobWorkspace() === undefined && this.deps.activeScreen() === returnScreen) {
            this.deps.workspaceHost.resumeReturnSurface(returnScreen, returnFocus)
          }
        },
      ])
    }
    return {
      update: (state: JobInspectorState): void => {
        // Instance fence: a stale handle can neither repaint nor notify a newer
        // workspace.
        if (finalized || this.deps.workspaceHost.currentJobWorkspace()?.token !== token) return
        panel.update(state)
      },
      close: () => close(),
    }
  }

  /**
   * Open the fullscreen Settings workspace (Phase 3B / B2-A): a temporary
   * `TuiAltScreen` whose layout root AND keyboard focus target is the
   * `SettingsWorkspacePanel`. The screen that opened it (the regular surface or
   * the transcript alt screen) is only STOPPED with `preserveScreen` — its
   * object tree, focus, draft and scroll state survive the round trip, nothing
   * is disposed or rebuilt, and `TuiApp.fullscreen` (the USER's transcript
   * display mode) is never touched, so no `onFullscreenChange` is emitted.
   *
   * The lease is committed to the WorkspaceLeaseHost BEFORE the physical
   * switch, so every render request, input route and re-entrant closer observes
   * the same current owner. It is MUTUALLY EXCLUSIVE with the Job lease: at most
   * ONE workspace screen owns the terminal, and a blocking Question/Approval/Save
   * owner refuses the lease entirely.
   * @param source - the readonly read projection of the `/settings` command.
   * @param options - the pages, the write channel and the teardown notification.
   * @returns the instance-fenced handle of THIS workspace.
   */
  openSettingsWorkspace(
    source: SettingsWorkspaceSource,
    options: SettingsWorkspaceOpenOptions,
  ): SettingsWorkspaceHandle {
    this.deps.workspaceHost.assertWorkspaceLeaseAvailable('Settings')
    let record: WorkspaceLeaseRecord
    // The ONE close reason of THIS open (C2-R2): the panel's own L0 gesture
    // sets `user-exit`, and every other teardown keeps the conservative
    // `forced`.
    let closeReason: SettingsWorkspaceCloseReason = 'forced'
    const panel = new SettingsWorkspacePanel(source, {
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      requestRender: () => this.deps.requestRender(),
      notice: () => this.deps.workspaceHost.workspaceNotice(),
      aboutVersionFacts: options.aboutVersionFacts,
      ...(options.aboutStatusSource === undefined ? {} : { aboutStatusSource: options.aboutStatusSource }),
      ...(options.onAboutEnter === undefined ? {} : { onAboutEnter: options.onAboutEnter }),
      ...(options.onAboutLeave === undefined ? {} : { onAboutLeave: options.onAboutLeave }),
      onClose: () => {
        // The user's OWN close gesture (L0 Esc / Close): record it BEFORE the
        // lease is retired, so the notification that follows the restore sees
        // the real reason.
        closeReason = 'user-exit'
        record.close()
      },
      ...(options.onOpenPlugins === undefined ? {} : { onOpenPlugins: options.onOpenPlugins }),
      ...(options.createModelsPage === undefined ? {} : { createModelsPage: options.createModelsPage }),
      ...(options.createAccountPage === undefined ? {} : { createAccountPage: options.createAccountPage }),
      ...(options.createSubagentSettingsPage === undefined
        ? {}
        : { createSubagentSettingsPage: options.createSubagentSettingsPage }),
      ...(options.createAuxiliaryModelsPage === undefined
        ? {}
        : { createAuxiliaryModelsPage: options.createAuxiliaryModelsPage }),
      ...(options.createHostNumericSettingsPage === undefined
        ? {}
        : { createHostNumericSettingsPage: options.createHostNumericSettingsPage }),
      ...(options.createWebSettingsPage === undefined
        ? {}
        : { createWebSettingsPage: options.createWebSettingsPage }),
      ...(options.createFooterConfiguratorPage === undefined
        ? {}
        : { createFooterConfiguratorPage: options.createFooterConfiguratorPage }),
      ...(options.createKeybindingsPage === undefined
        ? {}
        : { createKeybindingsPage: options.createKeybindingsPage }),
      ...(options.createMcpServersPage === undefined
        ? {}
        : { createMcpServersPage: options.createMcpServersPage }),
      ...(options.createComputerUsePage === undefined
        ? {}
        : { createComputerUsePage: options.createComputerUsePage }),
      ...(options.createWebUiPage === undefined
        ? {}
        : { createWebUiPage: options.createWebUiPage }),
      ...(options.createAcpAccessPage === undefined
        ? {}
        : { createAcpAccessPage: options.createAcpAccessPage }),
      ...(options.createRemoteAccessPage === undefined
        ? {}
        : { createRemoteAccessPage: options.createRemoteAccessPage }),
      ...(options.createCompanionPanePage === undefined
        ? {}
        : { createCompanionPanePage: options.createCompanionPanePage }),
      // The clipboard capability stays the SAME Client-local `copySelection` the
      // rest of the surface already uses; the settlement re-proves THIS workspace
      // record before it may notify.
      onCopy: (text) => {
        const copy = this.deps.copySelection()
        const runner = this.deps.runOwned()
        if (copy === undefined || runner === undefined || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
          if (this.deps.workspaceHost.currentWorkspaceLease() === record) this.deps.notify('Copy failed', 'error')
          return
        }
        runner('settings copy', () => copy(text), {
          onResult: (ok) => {
            if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
            // `true` only proves the strategy EMITTED the bytes (OSC52 has no
            // clipboard ACK), so the wording never claims the system clipboard
            // received them.
            this.deps.notify(ok ? 'Copy sent' : 'Copy failed', ok ? 'info' : 'error')
          },
          onError: () => {
            if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
            this.deps.notify('Copy failed', 'error')
          },
        })
      },
      // The ONE owned write channel of a writable row (B2-B). The command owns
      // the Host semantics; this surface only runs it through its owned task
      // entry and re-proves THIS workspace record before the settlement may
      // repaint.
      onCommit: (request, settle) => {
        const commit = options.onCommit
        const runner = this.deps.runOwned()
        if (commit === undefined || runner === undefined) {
          settle({ outcome: 'not-saved', reason: 'the settings writer is unavailable' })
          return
        }
        runner('settings field write', () => commit(request), {
          onResult: (outcome) => {
            if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
            settle(outcome)
          },
          onError: (error) => {
            if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
            settle({ outcome: 'not-saved', reason: safeErrorMessage(error) })
          },
        })
      },
      daemonSetup: options.daemonSetup,
      ...(options.onDaemonSetupStatus === undefined ? {} : {
        onDaemonSetupStatus: (settle) => options.onDaemonSetupStatus!(outcome => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
          settle(outcome)
        }),
      }),
      ...(options.onDaemonSetupConfirm === undefined ? {} : {
        onDaemonSetupConfirm: (choice, settle) => options.onDaemonSetupConfirm!(choice, result => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
          settle(result)
        }),
      }),
    }, {
      // A typed row deeplink restores ITS row: a re-entry from a specialist
      // page (or the Web page) never lands the user on the default theme row.
      ...options.initialRowId === undefined ? {} : { initialRowId: options.initialRowId },
      ...options.initialSpecialist === undefined ? {} : { initialSpecialist: options.initialSpecialist },
      ...options.initialCategory === undefined ? {} : { initialCategory: options.initialCategory },
      ...options.initialModelsView === undefined ? {} : { initialModelsView: options.initialModelsView },
      ...options.initialAccountView === undefined ? {} : { initialAccountView: options.initialAccountView },
    })
    record = this.deps.workspaceHost.leaseWorkspaceScreen('settings', panel, () => options.onClose?.(closeReason))
    const close = (): void => record.close()
    return {
      close,
      refreshRow: (rowId, facts) => {
        if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record || record.kind !== 'settings') return
        ;(record.panel as SettingsWorkspacePanel).refreshRow(rowId, facts)
        this.deps.requestRender()
      },
      invalidateChoice: (field) => {
        if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record || record.kind !== 'settings') return
        ;(record.panel as SettingsWorkspacePanel).invalidateChoice(field)
        this.deps.requestRender()
      },
      whenInitialSpecialistSettled: () => {
        if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record || record.kind !== 'settings') {
          return Promise.resolve({ ok: false, reason: 'the Settings workspace was superseded before the page opened' })
        }
        return (record.panel as SettingsWorkspacePanel).whenInitialSpecialistSettled()
      },
    }
  }

  /**
   * M5-U-C: open the ONE PiTUI fullscreen Session Workspace on the SAME
   * temporary physical-screen lease as Settings/Image. The lease is latched
   * before anything else happens: a refused lease (blocking Question/Approval/
   * Save, another workspace, a transition freeze or a disposed surface) throws
   * synchronously, and the command layer is the ONE owner of the resulting
   * error. A successful open does NOT start any Host read; the caller starts
   * the per-open Workspace follow only after this method returns.
   * @param options - the captured subject, callbacks and the command intent.
   * @returns the instance-fenced handle of THIS workspace.
   */
  openSessionWorkspace(options: SessionWorkspaceOpenOptions): SessionWorkspaceHandle {
    this.deps.workspaceHost.assertWorkspaceLeaseAvailable('Sessions')
    let record!: WorkspaceLeaseRecord
    // An owner-origin close (the command/presenter retired this open) must not
    // re-enter the owner's `onClose`; a user Esc, modal pre-emption or teardown
    // still notifies it exactly once through the lease's close path.
    let closingFromOwner = false
    let disposed = false
    const panelHost: SessionWorkspacePanelHost = {
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      requestRender: () => this.deps.requestRender(),
      notice: () => this.deps.workspaceHost.workspaceNotice(),
      onQueryChange: (raw) => {
        if (this.deps.workspaceHost.currentWorkspaceLease() === record) options.onQueryChange(raw)
      },
      ...(options.onLoadMoreSearch === undefined ? {} : {
        onLoadMoreSearch: () => {
          if (!this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record) options.onLoadMoreSearch!()
        },
      }),
      onResume: (sessionId) => {
        if (this.deps.workspaceHost.currentWorkspaceLease() === record) options.onResume(sessionId)
      },
      ...(options.onInspectorSelection === undefined ? {} : {
        onInspectorSelection: (selection: SessionInspectorSelection | undefined) => {
          if (this.deps.workspaceHost.currentWorkspaceLease() === record) options.onInspectorSelection?.(selection)
        },
      }),
      readMarkdown: (sessionId, signal) => {
        if (this.deps.isDisposed() || record === undefined || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
          return Promise.reject(new Error('the Session Workspace lease is no longer current'))
        }
        return options.readMarkdown(sessionId, signal)
      },
      onClose: () => {
        record.close()
      },
      // Optional capabilities stay OPTIONAL all the way to the panel: an
      // always-present wrapper would paint an action whose owner can never
      // settle it (a permanently pending Add/New).
      ...(options.onUseDirectory === undefined ? {} : {
        onUseDirectory: (workspaceId: string, canonicalPath: string) => {
          if (this.deps.workspaceHost.currentWorkspaceLease() === record) options.onUseDirectory?.(workspaceId, canonicalPath)
        },
      }),
      ...(options.onNewSession === undefined ? {} : {
        onNewSession: (workspaceId: string, settle?: Parameters<NonNullable<SessionWorkspacePanelHost['onNewSession']>>[1]) => {
          if (this.deps.workspaceHost.currentWorkspaceLease() === record) options.onNewSession?.(workspaceId, settle)
        },
      }),
      ...(options.onAddDirectory === undefined ? {} : {
        onAddDirectory: (
          path: string,
          settle: (outcome: import('../../../app/command/session-browser-presentation.ts').SessionBrowserDirectorySettlement) => void,
          addOptions?: import('../../../app/command/session-browser-presentation.ts').SessionBrowserAddDirectoryOptions,
        ) => {
          if (this.deps.workspaceHost.currentWorkspaceLease() === record) options.onAddDirectory?.(path, settle, addOptions)
        },
      }),
      // PR3: an absent browse capability stays absent — never a fabricated
      // always-ready reader. A read started during panel construction belongs
      // to the open that is still committing; once the record exists any
      // other lease is stale and refuses the read.
      ...(options.onListDirectory === undefined ? {} : {
        onListDirectory: (path: string | undefined, signal: AbortSignal) => {
          const lease = this.deps.workspaceHost.currentWorkspaceLease()
          if (record !== undefined && lease !== record) {
            return Promise.reject(new Error('the Session Workspace lease was released'))
          }
          return options.onListDirectory!(path, signal)
        },
      }),
      ...(options.onArchiveSession === undefined ? {} : {
        onArchiveSession: (sessionId: string, viewRevision: number) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Archive unavailable' } as const)
          }
          return options.onArchiveSession!(sessionId, viewRevision)
        },
      }),
      ...(options.archiveCurrentSupported === undefined ? {} : { archiveCurrentSupported: options.archiveCurrentSupported }),
      ...(options.onConfirmArchiveStop === undefined ? {} : {
        onConfirmArchiveStop: (sessionId: string, viewRevision: number) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Archive unavailable' } as const)
          }
          return options.onConfirmArchiveStop!(sessionId, viewRevision)
        },
      }),
      ...(options.onUnarchiveSession === undefined ? {} : {
        onUnarchiveSession: (sessionId: string, viewRevision: number) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Archive unavailable' } as const)
          }
          return options.onUnarchiveSession!(sessionId, viewRevision)
        },
      }),
      ...(options.onPinSession === undefined ? {} : {
        onPinSession: (sessionId: string, viewRevision: number) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Pin unavailable' } as const)
          }
          return options.onPinSession!(sessionId, viewRevision)
        },
      }),
      ...(options.onUnpinSession === undefined ? {} : {
        onUnpinSession: (sessionId: string, viewRevision: number) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Pin unavailable' } as const)
          }
          return options.onUnpinSession!(sessionId, viewRevision)
        },
      }),
      ...(options.onRenameSession === undefined ? {} : {
        onRenameSession: (target, rawTitle, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Rename unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat())
            && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          if (!live()) return Promise.resolve({ kind: 'stale' } as const)
          return options.onRenameSession!(target, rawTitle, live)
        },
      }),
      ...(options.onRenameAdmission === undefined ? {} : {
        onRenameAdmission: (target) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return { kind: 'unavailable', notice: 'Rename unavailable' } as const
          return options.onRenameAdmission!(target)
        },
      }),
      ...(options.onForkSession === undefined ? {} : {
        onForkSession: (target, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Fork unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat())
            && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          return options.onForkSession!(target, live)
        },
      }),
      ...(options.onCopySessionId === undefined ? {} : {
        onCopySessionId: (sessionId: string) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return Promise.resolve(false)
          return options.onCopySessionId!(sessionId)
        },
      }),
      ...(options.onRenameWorkspace === undefined ? {} : {
        onRenameWorkspace: (target, rawTitle, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Workspace action unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat()) && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          return options.onRenameWorkspace!(target, rawTitle, live)
        },
      }),
      ...(options.onMoveWorkspace === undefined ? {} : {
        onMoveWorkspace: (target, direction, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Workspace action unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat()) && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          return options.onMoveWorkspace!(target, direction, live)
        },
      }),
      ...(options.onRemoveWorkspace === undefined ? {} : {
        onRemoveWorkspace: (target, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Workspace action unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat()) && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          return options.onRemoveWorkspace!(target, live)
        },
      }),
      ...(options.onArchiveAllWorkspaceSessions === undefined ? {} : {
        onArchiveAllWorkspaceSessions: (target, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Workspace action unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat()) && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          return options.onArchiveAllWorkspaceSessions!(target, live)
        },
      }),
      ...(options.workspaceMoveAnchor === undefined ? {} : { workspaceMoveAnchor: options.workspaceMoveAnchor }),
      ...(options.workspaceOrderPosition === undefined ? {} : { workspaceOrderPosition: options.workspaceOrderPosition }),
      ...(options.onUpdateWorkspaceEnvironment === undefined ? {} : {
        onUpdateWorkspaceEnvironment: (target, environmentId, resources, liveSeat) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', notice: 'Workspace action unavailable' } as const)
          }
          const live = (): boolean => (liveSeat === undefined || liveSeat())
            && !this.deps.isDisposed() && this.deps.workspaceHost.currentWorkspaceLease() === record
          return options.onUpdateWorkspaceEnvironment!(target, environmentId, resources, live)
        },
      }),
      ...(options.onCheckWorkspaceEnvironmentResources === undefined ? {} : {
        onCheckWorkspaceEnvironmentResources: (resources, signal) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) {
            return Promise.resolve({ kind: 'unavailable', message: 'Workspace folder check unavailable' } as const)
          }
          return options.onCheckWorkspaceEnvironmentResources!(resources, signal)
        },
      }),
      ...(options.onSetViewOption === undefined ? {} : {
        onSetViewOption: (option) => {
          if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record) return
          options.onSetViewOption!(option)
        },
      }),
    }
    const panel = new SessionWorkspacePanel(panelHost, {
      initialMode: options.initialMode,
      initialBrowseScope: options.initialBrowseScope,
      initialDirectoryChooser: options.initialDirectoryChooser,
      currentWorkspaceId: options.currentWorkspaceId,
      initialDirectoryEntry: options.initialDirectoryEntry,
      initialDirectoryPath: options.initialDirectoryPath,
      currentSessionId: options.subject.currentSessionId,
    })
    record = this.deps.workspaceHost.leaseWorkspaceScreen('sessions', panel, () => {
      if (!closingFromOwner) options.onClose()
    })
    const owns = (): boolean => !this.deps.isDisposed() && !disposed && this.deps.workspaceHost.currentWorkspaceLease() === record
    return {
      setSnapshot: (snapshot, options) => {
        if (!owns()) return
        const normalized = typeof options === 'string' ? { initialQuery: options } : options
        panel.setSnapshot(snapshot, normalized === undefined ? undefined : {
          ...(normalized.initialQuery === undefined ? {} : { initialQuery: normalized.initialQuery }),
          ...(normalized.inspectorOnly === true ? { inspectorOnly: true } : {}),
        })
      },
      workspaceUnavailable: (message) => {
        if (!owns()) return
        panel.workspaceUnavailable(message)
      },
      setActivityFacts: (facts) => {
        if (!owns()) return
        panel.setActivityFacts(facts)
      },
      activityUnavailable: (message) => {
        if (!owns()) return
        panel.activityUnavailable(message)
      },
      close: () => {
        if (disposed) return
        disposed = true
        closingFromOwner = true
        record.close()
      },
      isDisposed: () => disposed || this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record,
    }
  }

  /**
   * Open the fullscreen Schedule workspace (S5-PR4): the SAME ONE temporary
   * `TuiAltScreen` lease primitive as Settings/Image, with the bundle's single
   * `ScheduleWorkspacePanel` as layout root, keyboard focus target and mouse
   * hitmap owner. The screen that opened it is only STOPPED with
   * `preserveScreen` — its tree, draft, focus and scroll survive the round trip.
   *
   * The lease is committed BEFORE the physical switch, and it is mutually
   * exclusive with the Job, Settings and Image workspaces: at most ONE
   * workspace owns the terminal. A blocking Question/Approval/Save owner still
   * refuses the lease outright.
   * @param bindings - the controller-backed snapshot source, the ONE intent
   *   dispatch and the teardown notification of THIS open.
   * @returns the instance-fenced handle of THIS workspace.
   */
  openScheduleWorkspace(bindings: ScheduleWorkspaceBindings): ScheduleWorkspaceHandle {
    this.deps.workspaceHost.assertWorkspaceLeaseAvailable('Schedule')
    // The lease record exists only after the panel is constructed; a close
    // request can only arrive from input, so the thunk is never called during
    // construction and the binding is resolved by then.
    let record: WorkspaceLeaseRecord | undefined
    const panel = new ScheduleWorkspacePanel({
      snapshot: bindings.snapshot,
      dispatch: bindings.dispatch,
      requestRender: () => this.deps.requestRender(),
      rows: () => this.deps.workspaceHost.workspaceRows(),
      columns: () => this.deps.workspaceHost.workspaceColumns(),
      close: () => record?.close(),
      ...(bindings.onUseRecommendation === undefined ? {} : { onUseRecommendation: bindings.onUseRecommendation }),
    })
    record = this.deps.workspaceHost.leaseWorkspaceScreen('schedule', panel, () => bindings.onClose?.())
    const close = (): void => record.close()
    return {
      close,
      update: (snapshot: ScheduleWorkspaceSnapshot) => {
        if (this.deps.isDisposed() || this.deps.workspaceHost.currentWorkspaceLease() !== record || record.kind !== 'schedule') return
        panel.setSnapshot(snapshot)
        this.deps.requestRender()
      },
    }
  }

  /** Push the runtime facts of an open Settings workspace back through its pull
   *  projection: the Detail's `Runtime` row is the LIVE fact, so it must follow every
   *  runtime change — including one the workspace's own pending commit applied before
   *  its write settled. */
  refreshSettingsWorkspaceFacts(): void {
    const workspace = this.deps.workspaceHost.currentWorkspaceLease()
    if (workspace === undefined || workspace.kind !== 'settings') return
    ;(workspace.panel as SettingsWorkspacePanel).rereadFacts()
  }
}
