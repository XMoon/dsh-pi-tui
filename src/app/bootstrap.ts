/**
 * The application composition root (plan §22/§23): the ONE place that reads
 * the process/Cordis startup prerequisites, creates the runner lifetime
 * controller and diagnostics, resolves the Host services, and connects the
 * application owners — Direct application runtime, session ownership/runtime,
 * submission runtime, the mounted surface runtime and the command facade —
 * then owns startup failure and teardown.
 *
 * It is composition, never a business domain: the algorithms, state machines
 * and presentation folds live in their owners (`app/direct`, `app/session`,
 * `app/submission`, `app/command`, `app/surface`) and the top-level
 * presentation modules. M3 starts here: replacing the Direct creation seam
 * below is a composition change, not a rewrite of those owners.
 *
 * The package entry calls {@link applyRunner} and keeps the Cordis contract,
 * so the dependency direction stays one-way (`index -> app/bootstrap`).
 * @module @xmoon76/dsh-pi-tui/app/bootstrap
 */

import { randomUUID } from 'node:crypto'
import type { RemoteRefoldReason } from './remote/live-ingress.ts'
import type { ContextMeasureReason } from '../domain/status/context-measurement.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import { TUI_STARTUP_SERVICE } from '../startup.ts'
import { createSessionPresentation } from './surface/session-presentation.ts'
import { createStatusRuntime, type StatusRuntime } from './surface/status-runtime.ts'
import {
  createSideSurfaceController,
  mapSideCommandResult,
  type SideOperationResult,
  type SideSurfaceController,
} from './surface/side-surface-runtime.ts'
import { stripActionCardFences } from '../tui/presentation/action-cards.ts'
import { createSessionPolicyObservation } from './command/session-policy-observation.ts'
import { createSettingsRuntime } from './surface/settings-runtime.ts'
import { QueueManagerController, queueManagerCommandResult } from './queue/manager.ts'
import { WorktreeController } from './worktree/controller.ts'
import { TimelineController } from './timeline/controller.ts'
import { createApplicationEvents, type ApplicationEventsOwner } from './surface/application-events.ts'
import { createPastedImageIntakeOwner } from './surface/pasted-image-intake.ts'
import { createClientActions } from './surface/client-actions.ts'
import { createCompanionPaneController, type CompanionPaneController } from './companion/pane-controller.ts'
import { createGatedCompanionRouter } from './companion/open-router.ts'
import {
  createCompanionPanelCatalog,
  createDynamicCompanionPanelPluginSource,
  type CompanionPaneSettingsPort,
} from './companion/panel-registry.ts'
import {
  COMPANION_SETTINGS_DEFAULTS,
  parseCompanionSettings,
  type CompanionHostSetting,
} from './companion/settings.ts'
import { runTerminalAttach } from '../tui/terminal/attach-session.ts'
import { createSessionHubTerminalAttach } from './bootstrap/companion-terminal-host.ts'
import { companionPanelSurfaceOptions } from './bootstrap/companion-panel-assembly.ts'
import { buildCompanionClientArgv } from './companion/launch-payload.ts'
import { createDefaultPaneHostAdapters } from '../client/companion-pane/registry.ts'
import { createPaneExecFile } from '../client/companion-pane/exec.ts'
import { createModelSelectionOwner } from './command/model-selection.ts'
import { createCommandSurface, type CommandSurface } from './command/surface.ts'
import { createClientReloadCommandRequest } from './command/client-reload.ts'
import { createArtifactSaveOwner } from './command/artifacts.ts'
import { createUserShell, type UserShellOwner } from './submission/user-shell.ts'
import { preparePrompt } from './submission/prepared-prompt.ts'
import { createSubmissionController } from './submission/controller.ts'
import { createViewerRuntime, type ViewerChildSource, type ViewerRuntime } from './surface/viewer-runtime.ts'
import { toolSummaryKeys } from '../tui/transcript/tool-presentation.ts'
import { setTerminalTitle, terminalTitleOf } from '../tui/terminal/title.ts'
import { createClientToolPresenter } from '../tui/transcript/client-tool-presenter.ts'
import { resolveDisplayPreset, type DisplayState } from '../domain/display/preset.ts'
import { guardedStreamWriter } from '../tui/notification/terminal-notifier.ts'
import { createTerminalNotificationPresentation } from '../tui/notification/runtime.ts'
import { isAssistantTokenDelta } from '../domain/transcript/usage.ts'
import { color } from '../tui/theme/runtime.ts'
import type { TuiApp } from '../tui-app.ts'
import { type PiTuiExtensionService } from '../extensions.ts'
import { type TuiCommandRunner } from '../commands.ts'
import { acquireDiagnosticScope, abandonDiagnosticScope, diagFromEnv, routeTerminalOutput, type Diag, type DiagRole } from '../runtime/process/diagnostics.ts'
import { runDetached, runOwned } from '../runtime/process/tasks.ts'
import { captureScheduleSessionSwitch, openScheduleWorkspace, prefillScheduleComposer } from './schedule/runtime.ts'
import { createSessionScheduleObserver, type SessionScheduleObserver } from './schedule/session-observer.ts'
import { observeAutoResumeNotices } from './auto-resume-notice.ts'
import { createHerdrReporter } from '../client/herdr/reporter.ts'
import { createProgramResumeReporter, createProgramResumeWithdrawalReporter, type ProgramResumeReporter } from '../client/program-resume/reporter.ts'
import {
  type ProgramResumeCapability,
  type ProgramResumeWithdrawal,
} from '../client/program-resume/target.ts'
import { herdrSessionProjection, type HerdrResumeTarget } from '../client/herdr/session.ts'
import { safeErrorMessage } from '../runtime/process/errors.ts'
import type { HistorySearchReadPort } from '../runtime/history-search-read-port.ts'
import { RemoteHistorySearchSupersededError } from '../runtime/remote/history-search-remote.ts'
import { DraftImageStore } from '../client/media/image/draft-store.ts'
import { DraftFileStore } from '../client/media/attachment/file-draft.ts'
import { openExternalUrl } from '../client/url/open.ts'
import { createStartupStatus } from '../tui/startup/status.ts'
import { iconStyleOf } from '../domain/display/icons.ts'
import { ImageLoadError } from '../domain/media/errors.ts'
import { consumeDraftAttachments } from '../client/media/draft-attachments.ts'
import { dshVersion } from '../client/launcher/version.ts'
import { createExitController, formatDaemonDetachHint } from './bootstrap/exit.ts'
import { bindSideExitRetirement, createExitIntentCoordinator, type ExitIntentCoordinator, type StopCurrentWorkOutcome } from './bootstrap/exit-intent.ts'
import { createExitIntentFacts, createRemoteSideExitFacts } from './bootstrap/exit-facts.ts'
import { createActiveSurfaceScope, resolveActiveSurfaceWriterTarget } from './bootstrap/active-surface-scope.ts'
import { type SessionRetirementReport } from '../app/session/owner-access.ts'
import { mergeDraft, refuseByTransitionFence } from './submission/steer.ts'
import type {
  RemoteApplicationOverride,
  RemoteTransportLifetime,
  RunnerStartupSettlement,
  ProfileDaemonAdminPort,
} from '../app/application-runtime.ts'
import { createPromptPresenceClient } from './remote/prompt-presence-client.ts'
import { startCompanionDraftWatcher } from './remote/companion-draft-client.ts'
import type { ModelSelectionDto } from '../runtime/catalog-port.ts'
import { SupersededReadError } from '../runtime/read-error.ts'
import { WorkspaceArchiveObservation } from './session/workspace-archive-observation.ts'
import { SessionBrowserViewOwner } from './command/session-browser-view-owner.ts'
import { SessionArchiveActionOwner } from './command/session-archive-action.ts'
import { createPresentationBridge } from './bootstrap/presentation-bridge.ts'
import { createTaskSource } from './bootstrap/task-source.ts'
import { installRuntimeEventWiring } from './bootstrap/event-wiring.ts'
import { armRemoteInitRetry } from './bootstrap/remote-init-retry.ts'
import { armRemoteProgressWatchGeneration } from './bootstrap/remote-progress-watch.ts'
import {
  IDLE_REMOTE_REFOLD_REQUEST,
  requestRemoteRefold,
  type RemoteRefoldRequestState,
} from './bootstrap/remote-refold-request.ts'
import { createFatalLifecycle, createSurfaceLifecycle } from './bootstrap/lifecycle.ts'
import { createSessionStartupHelpers, quiesceResumedOwner } from './bootstrap/session-startup.ts'
import { allContinueCandidatesArchived, canonicalFullSessionId, chooseContinueSession } from './bootstrap/session-launch-intent.ts'
import type { SessionSummary } from '../runtime/session-reader-port.ts'
import type { SessionWorkspaceFact, WorkspaceFactsHandle } from '../runtime/session-workspace-facts-port.ts'
import { createSessionOwnershipCore } from '../app/session/ownership-core.ts'
import { bindSessionRuntime } from '../app/session/runtime.ts'
import type { LaunchWorkspaceVerdict } from './remote-process/local-workspace-equivalence.ts'
import {
  clientReloadRefusal,
  type ClientRecoveryCapture,
  type ClientRecoveryTarget,
  type ClientReloadSafetyFacts,
} from './remote-process/client-reload-safety.ts'
import { createWorkspaceNextIntentOwner } from '../app/session/workspace-next-intent.ts'
import { bindWorkspaceRemovalToNextIntent } from '../app/session/workspace-removal-next-intent.ts'
import { createRemoteHistoryOpenScope } from './remote/history-scope.ts'
import { createSessionScopeAuthority, SessionScopeSupersededError, type LiveSessionScope, type SessionScope } from '../app/session/scope.ts'
import { SessionArchivedAdmissionError } from '../app/session/archive-admission.ts'
import { TransitionInProgressError } from '../app/session/operation-barrier.ts'
import type { SelectedSessionTitleAdmission } from '../runtime/selected-session-title-port.ts'
import type { SessionRenameStoredIntent } from './command/session-archive-action.ts'
import { bindSubmissionRuntime, type SubmissionRuntime } from '../app/submission/runtime.ts'
import type { SessionOwnerRef, SessionSubject } from '../app/session/subject.ts'
import { createSurfaceRuntime } from '../app/surface/runtime.ts'
import type { SurfaceRendererMount } from '../app/surface/runtime.ts'
import { productionTspConnector, selectRendererMount, tspRequested } from './bootstrap/renderer-selection.ts'
import { createTerminalOutputGate } from './bootstrap/terminal-output.ts'
import {
  createPluginManagerWorkspacePanel,
  type EmbeddedPluginPage,
} from '../tui/plugin-manager/workspace.ts'
import { type TuiSettingsDoc } from '../runtime/config-port.ts'
import { requireCreated, requireOpened, type SessionHandle } from '../runtime/session-lifecycle-port.ts'
import { parseCommand, type CommandResult } from '@deepseek-ai/dsh-commands'
import { createClientCommandRegistry } from './command/client-command-registry.ts'
import { composeRemoteSessionStats, composeRemoteLastAssistantText } from './remote/session-facts-compose.ts'
import { consumeRemoteTerminalProgress } from './remote/terminal-progress-source.ts'
import { dangerCommand } from '../domain/shell/danger.ts'
import { subagentJobTranscriptId, taskRowSelectionDisposition, subagentJobViewHint } from './surface/task-presentation.ts'
import { queueTextOf } from '../app/surface/pending-presentation.ts'
import { HostKeybindingManager } from '../tui/keybindings/manager.ts'
import { parseUserKeybindings } from '../tui/keybindings/config.ts'
import { bundleVersion } from '../client/launcher/version.ts'

import type { Config } from './config/schema.ts'

/**
 * The package entry re-exports the authoritative running-profile read through
 * this facade (`index -> facade -> helper`): `app/bootstrap/profile.ts` is a
 * composition helper, so the public root must not import it directly.
 */
export { hostRunningProfile, type ProfileContextReadLike } from './bootstrap/profile.ts'
export {
  runCompanionTerminalHost,
  type CompanionTerminalHostOptions,
} from './bootstrap/companion-terminal-host.ts'
export {
  runCompanionJobHost,
  type CompanionJobHostOptions,
} from './bootstrap/companion-job-host.ts'
export {
  runCompanionPluginPanelHost,
  type CompanionPluginPanelHostOptions,
} from './bootstrap/companion-plugin-panel-host.ts'

/** The launcher's bounded exit request; the TUI invokes it after keyboard
 * confirmation. */
interface AppExit {
  (code: number): void
}

/**
 * M6 compatible-cross-build UX: the ONE non-blocking notice shown when this
 * Client authenticated a Host under the same protocol/DSH runtime but a
 * different PiTui build. It never claims the Host is older, never blocks and
 * never changes the connection or Host lifecycle.
 */
const COMPATIBLE_OTHER_BUILD_NOTICE =
  'Connected to a compatible Host with a different PiTui build. To use the installed Host build, run `daemon restart` when work is idle.'

/** Read the official `RemoteError` code off a refused preset switch. */
function presetErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/**
 * The narrow Host-DTO -> Host `ModelSelection` mapping at the composition root
 * (M4-B2-S §7.3.3). The Remote branch's default comes from the official
 * Host-authoritative `catalog.models` directory read; the only structural
 * difference is the branded reasoning-effort id, whose wire value is the same
 * plain string. No fabricated default: an unavailable directory yields
 * `undefined` and the UI shows the truthful unavailable state.
 */
function detachedModelSelection(selection: ModelSelectionDto | undefined): ModelSelection | undefined {
  if (selection === undefined) return undefined
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  } as ModelSelection
}

/**
 * The internal Split-Client composition entry: adopts the pre-selected Remote
 * application runtime (`override`) and mounts the application owners over it.
 */
export function applyRunnerWithRuntime(
  ctx: Context,
  config: Config,
  override: RemoteApplicationOverride,
  startupSettlement?: RunnerStartupSettlement,
  launchWorkspace?: LaunchWorkspaceVerdict,
): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit') as AppExit | undefined
  if (exit === undefined) {
    throw new Error('tui-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const startup = ctx.get(TUI_STARTUP_SERVICE)
  if (startup === undefined) {
    throw new Error('tui-runner: the split Client runner requires the Client-local tuiStartup service')
  }
  const compatibleOtherBuild = startupSettlement?.authenticatedBuilds !== undefined
    && startupSettlement.authenticatedBuilds.clientBuildId !== startupSettlement.authenticatedBuilds.hostBuildId
  const configuredExactSessionId = config.sessionId !== undefined && config.sessionId !== '' ? config.sessionId : startup.sessionId
  if (startup.sessionLaunch !== undefined && configuredExactSessionId !== undefined) {
    throw new Error('tui-runner: an exact configured session cannot be combined with a CLI Session launch intent')
  }
  const diagRole: DiagRole = 'client'
  const diag: Diag = diagFromEnv(process.env, diagRole)
  const remoteLaunch = launchWorkspace?.kind === 'verified' && launchWorkspace.launchCwd !== undefined
    ? { path: launchWorkspace.launchCwd, provenance: 'auto' as const }
    : undefined
  const workspaceNextIntent = remoteLaunch === undefined
    ? createWorkspaceNextIntentOwner(undefined)
    : createWorkspaceNextIntentOwner(remoteLaunch.path, remoteLaunch.provenance)
  // The auto evidence must be re-observed at the first create boundary: a
  // Host restart / mount-view change between the mount and the create revokes
  // the automatic candidate instead of adopting a stale proof.
  const autoWorkspaceRevalidate: ((signal?: AbortSignal) => Promise<boolean>) | undefined = remoteLaunch?.provenance === 'auto' && launchWorkspace?.kind === 'verified'
    ? launchWorkspace.revalidate
    : undefined
  /** The one automatic Workspace-Browser opening of this mounted surface. */
  let workspaceChooserPrompted = false
  // Lifecycle cancellation: ONE controller owned by the runner fiber. It is
  // aborted by user exit, by the ctx.effect cleanup (loader hot-reload
  // unloads the row), and by startup failure. Every long-running load shares
  // its signal; per-action cancellation rides child controllers (the local
  // shell) or generation checks (menu latches).
  const lifecycleController = new AbortController()
  lifecycleController.signal.addEventListener('abort', () => workspaceNextIntent.dispose(), { once: true })
  // Register cancellation before entering the fire-and-forget startup root:
  // loader/HMR disposal can happen before the full TUI cleanup effect exists.
  // This disposer owns the runner lifetime signal ONLY — diag stays open so
  // the Direct owned-session retirement (which runs in the fiber disposer,
  // in PARALLEL with this disposer under Cordis unload) can record its
  // diagnostics; diag is closed by retireOwnedSession / the pre-mount abort
  // path / the fatal catch (all idempotent).
  ctx.effect(() => () => {
    lifecycleController.abort()
  }, 'tui-runner lifecycle cancellation')

  // The guarded notification writer is hoisted to the RUNNER scope: both
  // the startup body and the terminal-total fatal catch (which lives
  // OUTSIDE the IIFE) must be able to disable terminal focus reporting —
  // a startup failure after the TUI mount must never leak CSI ? 1004
  // into the shell. The guarded writer swallows broken-stream async
  // errors; every use is additionally wrapped for synchronous throws.
  const notificationWriter = guardedStreamWriter(process.stdout)
  // The ONE physical-terminal output gate: the application may only write terminal
  // control sequences while PiTui owns the tty (see `app/bootstrap/terminal-output`).
  const terminalOutput = createTerminalOutputGate()
  // The composition zone selects the concrete terminal notification
  // presentation (TS5 §14.3); the application surface consumes the structural
  // port and keeps the completion lifecycle. Its writer is ALSO the focus-reporting
  // path (the exit cleanup disables the mode through it), so gating it here covers
  // both — no unmanaged OSC 9/777 or CSI ?1004 while the SDK owns the tty.
  const notificationPresentation = createTerminalNotificationPresentation({
    writer: {
      write: (sequence: string) => {
        if (terminalOutput.applicationOwnsTerminal()) notificationWriter.write(sequence)
      },
    },
  })
  // A process-wide guarded stderr writer for user-visible warnings: the
  // error listener swallows async stream errors (EPIPE when the terminal
  // closed — a plain try/catch around write() cannot see those), and every
  // use is additionally wrapped for synchronous throws. A warning must
  // never crash the host, even during shutdown.
  const stderrWarningWriter = guardedStreamWriter(process.stderr)
  const safeTerminalWarning = (message: string): void => {
    try {
      // Necessary human warning: a legitimately redirected fd 2 keeps the
      // immediate writer; while a protected TTY exists it waits for the final
      // proven terminal release instead of polluting the live surface.
      routeTerminalOutput(2, message, text => { stderrWarningWriter.write(text) })
    } catch {
      // A throwing stderr write must not break the retirement.
    }
  }

  // Pre-mount startup status: ONE instance for the whole pre-mount barrier,
  // created in the RUNNER scope BEFORE the async startup root because the
  // FIRST thing the surface waits on is the Host Loader settling — the
  // global readiness barrier below. A stalled optional row (an MCP server
  // whose initial connect or `tools/list` never answers) otherwise leaves a
  // blank terminal that reads as a dead TUI. Pure presentation: it owns no
  // lifecycle state, never starts timers, and every teardown path (abort
  // signal, resume failure, success-before-mount, fatal catch) clears it —
  // see src/tui/startup/status.ts. The later `Resuming session…` /
  // `Preparing conversation…` stages reuse THIS object.
  const startupStatus = createStartupStatus(config.startupStatusOutput ?? {
    isTTY: process.stdout.isTTY === true,
    write: (text) => process.stdout.write(text),
  })
  lifecycleController.signal.addEventListener('abort', () => startupStatus.clear(), { once: true })

  // The Direct owner slots are hoisted to the RUNNER scope (outside the
  // startup IIFE) so the terminal-total fatal catch can see whether a
  // Direct owner exists; the memoized retirement coordinator itself stays
  // inside the IIFE (it needs the transition gate / barrier / sessions)
  // and is exposed to the fatal catch through a ref assigned once the
  // coordinator is defined. The fatal catch treats an unassigned slot as
  // "no owner".
  let retireOwnedSessionRef: (() => Promise<SessionRetirementReport>) | undefined
  /**
   * The selected runtime's transport disposer for the terminal-total fatal
   * catch (outside the startup IIFE); assigned once the selection seam ran.
   * Direct is a no-op, so on today's production path this is only ever the
   * inert slot.
   */
  let disposeSelectedTransportRef: (() => Promise<void>) | undefined
  /**
   * The shared surface-cleanup authority for the terminal-total fatal catch
   * (M3-6 PR3 plan D3): assigned immediately after `disposeSurface` is created
   * and before any later startup operation can fail with surface ownership
   * live. An undefined ref means the startup root never reached the surface
   * owner, so the pre-surface fatal path keeps its own minimal focus/abort
   * safety instead of fabricating a mounted-surface cleanup.
   */
  let disposeSurfaceRef: (() => void) | undefined
  let releaseRunnerScope: (() => void) | undefined
  let runnerDisposalRegistered = false

  const fatalLifecycle = createFatalLifecycle({
    diag,
    clearStartupStatus: () => startupStatus.clear(),
    logFatal: (message) => { ctx.logger.error(`tui-runner: ${message}`) },
    writeOutput: (text) => { notificationWriter.write(text) },
    abortLifecycle: () => lifecycleController.abort(),
    surfaceCleanup: () => disposeSurfaceRef,
    retireOwnedSession: () => retireOwnedSessionRef,
    disposeSelectedTransport: () => disposeSelectedTransportRef,
    terminalFatal: false,
    ownsDiagnosticScope: () => !runnerDisposalRegistered,
    releaseDiagnosticScope: () => { releaseRunnerScope?.() },
    exit,
  })

  const settleSurfaceCancelled = (stage: string): void => {
    startupSettlement?.surfaceFailed(new Error(`tui-runner: startup was cancelled before the surface mounted (${stage})`))
  }

  const startRunner = async (): Promise<void> => {
    const profileDaemonAdmin: ProfileDaemonAdminPort | undefined = override.profileDaemonAdmin
    if (lifecycleController.signal.aborted) {
      diag.dispose()
      settleSurfaceCancelled('pre-runner abort')
      return
    }
    const remoteSelection = override.selected
    if (remoteSelection.kind !== 'remote' || remoteSelection.backend.kind !== 'remote') {
      throw new Error('tui-runner: the split Client runner requires the selected Remote application runtime')
    }
    const companionSubagent = startupSettlement?.companionSubagent
    const companionSide = startupSettlement?.companionSide
    if (companionSubagent !== undefined && companionSide !== undefined) {
      throw new Error('tui-runner: a surface cannot be both a subagent companion and a side companion')
    }
    const companionMode = companionSubagent !== undefined || companionSide !== undefined
    const companionAccess = companionSubagent !== undefined
      ? companionSubagent.depth === 1 && companionSubagent.mode === 'continuable'
        ? 'interactive-direct-child' as const
        : 'readonly' as const
      : companionSide !== undefined
        ? 'side' as const
        : undefined
    // The transition gate / operation barrier are declared BEFORE the
    // first Agent can exist so the retirement coordinator below (and the
    // fatal catch through retireOwnedSessionRef) is installed before any
    // owner is created: a startup failure after the resume must join the
    // SAME memoized retirement, never a second direct teardown that could
    // race the DSH agent-loop owner disposer.
    const ownership = createSessionOwnershipCore({
      isSurfaceDisposed: () => cleanedUp,
      resetForGeneration: () => {
        presentation.resetForGeneration()
        // M3-4 PR4 §6.4: a session-generation bump RETIRES the old
        // subject's status sections (the session-lifecycle owner's
        // explicit reset — the ONLY writer that may clear them). The new
        // owner's projections re-derive access/composition/collaboration
        // from their own authorities, so the old permission preset can
        // never survive an identity change.
        surface.resetSubjectStatus()
        surface.setScheduledTaskCount(0)
        // Phase 3B / B3-B: a generation bump has ALREADY moved the authoritative
        // generation here (see `runGenerationBump`), so any History seat captured
        // against the old generation is stale — a same-owner bump included. This
        // closes the physical tenant through the app's ONE revalidation path
        // without changing the owner or fabricating a Session commit.
        surface.retireStaleHistorySeat()
        // The same synchronous owner/generation invalidation retires a mounted
        // PiTui /model panel whose captured subject is no longer current.
        surface.retireStaleModelPicker()
      },
    })
    // Split-Client only: bind the ROOT interaction delivery to this
    // application's ONE committed-Session authority. A forwarded request is
    // presented only while its own Session is the committed subject; the same
    // subscription wakes the root after a real publish (never a UI focus or
    // Job). A replacement surface revision replaces this binding.
    const interactionDelivery = override?.interactionDelivery
    // The A3 command/submission scope authority (plan A3 §1.1): ONE synchronous
    // capture of `{ owner subject, generation, sessionId }`, so no consumer can
    // rebuild an identity from separate reads. A sessionless capture is
    // meaningful: it pins "no owner + this generation" and fails once the first
    // Session is created (including the publish-before-bump window).
    const sessionScope = createSessionScopeAuthority({
      current: () => {
        const subject = ownership.captureSubject()
        if (subject === undefined) {
          return { subject: undefined, sessionId: undefined, generation: ownership.generation() }
        }
        const sessionId = ownership.currentSessionId()
        if (sessionId === undefined) throw new Error('a live ownership subject must carry a session id')
        return { subject, sessionId, generation: ownership.generation() }
      },
      isSubjectCurrent: (subject) => ownership.isSubjectCurrent(subject),
    })
    // The BOUND submission runtime (A3 §4.1/§4.3): it owns the plain-prompt
    // write orchestration and the deferred queue-recall state. It is BOUND
    // after the runner facade below (its surface reads the runner and the
    // SessionRuntime writer); the session runtime's settlement seam reaches it
    // through this closure, which only runs once a transition starts (after
    // binding).
    let submissionRuntime!: SubmissionRuntime
    /** SB-3: the submission controller's aggregate accepted-write read (its
     *  FIFO/prepare/hold responsibility OR the runtime writer). Late-bound: the
     *  controller is created after the archive posture subscription. */
    let commitSessionlessPresentation: (() => void) | undefined
    /** The synchronous live-scope capture for a site whose owner is already
     *  known (its `agentNow()` guard ran) — a missing owner is an invariant
     *  break, never a silent no-op. */
    const requireLiveScope = (): LiveSessionScope => {
      const scope = sessionScope.captureLive()
      if (scope === undefined) throw new Error('a live owner must carry a live session scope')
      return scope
    }
    // The abort-aware quiesce mechanism lives in the Direct owner retirement;
    // the runner only decides WHEN to quiesce.

    const tuiSettings = override.selected.backend.config.tuiSettings
    const persistedTuiSettings = tuiSettings?.get() as unknown as TuiSettingsDoc | undefined
    const displayResolution = resolveDisplayPreset({
      displayPreset: persistedTuiSettings?.displayPreset,
    })
    const displayState: DisplayState = { preset: displayResolution.preset }

    const promptPresence = override.promptPresence === undefined || companionMode
      ? undefined
      : createPromptPresenceClient({
        capability: override.promptPresence,
        localView: () => ({
          viewedSessionId: ownership.currentSessionId() ?? null,
          displayPreset: displayState.preset,
        }),
        signal: lifecycleController.signal,
        peerScope: startupSettlement?.presencePeerScope ?? ctx,
        ...(override.remoteLeaseSource === undefined ? {} : { leaseSource: override.remoteLeaseSource }),
        transport: {
          capture: (sessionId) => override.presentation.sessionFacts.captureTransportToken(sessionId) as
            | { readonly generation: unknown; readonly binding: unknown }
            | undefined,
          isCurrent: (sessionId, token) => override.presentation.sessionFacts.isTransportTokenCurrent(sessionId, token),
          mainViewRetained: (sessionId) => override.presentation.sessionFacts.mainViewRetained(sessionId),
        },
        diag,
      })
    if (promptPresence !== undefined) {
      const unsubscribePresence = ownership.subscribeScopeInvalidation(() => promptPresence.resample())
      lifecycleController.signal.addEventListener('abort', () => { unsubscribePresence() }, { once: true })
      promptPresence.resample()
    }

    // Completion notifications (plan: Client/TUI presentation capability —
    // settled detection, focus detection, terminal output and settings parsing
    // stay separate modules, never a blob in the runner). A4-4: the notification
    // controller, the focus tracker and the terminal notifier are surface-owned;
    // the runner feeds the exact owner identity, the authoritative
    // `agent/status` runtime fact and the focus/user-input reports through the
    // surface, and reads/writes the notification settings through it. The
    // guarded writer stays hoisted with the runner scope so the terminal-total
    // fatal catch (outside the startup IIFE) can disable focus reporting too.

    // A4: the mounted surface's ONE application owner. It owns the concrete
    // surface state (the opening journal + the unified status projection store,
    // the footer's single input) and the notification/focus presentation from
    // here on; `start()` below performs the mount once the startup composition
    // has resolved the surface capabilities. The mounted TuiApp is created and
    // released by this owner alone. Declared BEFORE the resume commit: the A2
    // commit seams reset the completion owner during startup, before the mount.
    /**
     * PR-C (TSP-7): the ONE late-bound `/model` UI entry. It is declared in
     * the same lexical scope as `surface` and `command`, assigned only after
     * the command registration succeeded and BEFORE `bindRendererInput()` can
     * deliver the first bound key/click — so a composer Model/Effort control
     * can never reach a half-registered command surface. The assigned function
     * only calls the registered entry through the SAME `runOwned`/diag wiring
     * the command itself uses; there is no second async owner here.
     */
    let openRegisteredModelPicker: ((entry: 'models' | 'effort') => void) | undefined
    /**
     * TSP-7 PR-G: the ONE late-bound QUICK `/model` UI entry, armed in exactly
     * the same window as {@link openRegisteredModelPicker} and through the same
     * `runOwned` seam. The composer's combined Model/Effort control is its only
     * consumer; the registered command owns every read, write and notice.
     */
    let openRegisteredModelQuick: (() => void) | undefined
    /** PR-F: the real `/model` picker business-entry availability (registration,
     *  not just painted chrome); late-bound with the picker opener below. */
    let modelPickerAvailableOwner: (() => boolean) | undefined
    /**
     * TSP-7 PR-E: the ONE late-bound Permission UI owner (the existing
     * StatusRuntime, assigned after it is constructed below). The surface is
     * created before the status owner, so the narrow read/action slot keeps
     * the same dependency direction and time order as the Model picker seam.
     */
    let permissionUiOwner: Pick<StatusRuntime, 'permissionOptions' | 'selectPermission'> | undefined
    /**
     * TSP-7 Welcome D: the ONE late-bound READ-ONLY blank authority the
     * Welcome eligibility consumes. Declared with the same lexical scope as
     * `surface` (which is created before the backend exists) and bound right
     * after `selectedRuntime.backend` below. An unbound read is a wrong
     * startup order, so it FAILS LOUDLY — it is never read as "blank".
     */
    let welcomeSessionBlankOwner: ((sessionId: string) => boolean | undefined) | undefined
    /**
     * TSP-7 Welcome D: the ONE late-bound `/sessions` UI entry (the Welcome's
     * Resume action), armed in exactly the same window as
     * {@link openRegisteredModelQuick} through the same `runOwned` seam. The
     * registered command owns every listing, switch, notice and settlement;
     * this slot only opens it.
     */
    let openRegisteredSessionBrowser: ((scope?: 'current' | 'all' | { readonly scope?: 'current' | 'all'; readonly addDirectory?: boolean }) => void) | undefined
    /** TSP-7 Welcome D: the real `/sessions` business-entry availability,
     *  late-bound with the opener above. */
    let sessionBrowserAvailableOwner: (() => boolean) | undefined
    /**
     * Mouse PR4: the ONE late-bound `/tasks` UI entry (the TSP native Tasks
     * status segment's pointer entry), armed in exactly the same window as
     * {@link openRegisteredModelQuick} and through the same `runOwned` seam.
     * The registered command owns every admission, scope and Task Runtime
     * call; this slot only opens it. An unbound slot is a startup-order bug
     * and reaches the surface runtime's loud placeholder.
     */
    let openRegisteredTasksBrowser: (() => void) | undefined
    /** Mouse PR4: the real `/tasks` business-entry availability (registration
     *  fact + live Task Center capability), late-bound with the opener above. */
    let tasksBrowserAvailableOwner: (() => boolean) | undefined
    /**
     * H1: the ONE Client-local Herdr Pane reporter of this process. Direct owns
     * its Pane immediately; the Remote branch starts UNqualified, and only a
     * valid Host progress snapshot/update can register this Pane. A process
     * outside a complete Herdr environment gets `undefined`, so no hook, no
     * timer and no child process exists at all.
     *
     * The composition root (this function) is the ONLY creator: the Split Host
     * never imports or constructs a reporter.
     */
    const herdrReporter = companionMode ? undefined : createHerdrReporter(process.env, false, diag)
    if (herdrReporter !== undefined) {
      const resumeTarget: HerdrResumeTarget | undefined = profileDaemonAdmin === undefined
        ? undefined
        : { profile: profileDaemonAdmin.profile }
      const observeCurrentSession = (): void => {
        herdrReporter.observeSession(herdrSessionProjection(ownership.currentSessionId(), resumeTarget))
      }
      const unsubscribe = ownership.subscribeScopeInvalidation(observeCurrentSession)
      let observing = true
      lifecycleController.signal.addEventListener('abort', () => {
        if (!observing) return
        observing = false
        unsubscribe()
      }, { once: true })
      observeCurrentSession()
    }
    const clientProgramResume = companionMode ? undefined : startupSettlement?.programResume
    const programResumeCapability: ProgramResumeCapability | undefined = clientProgramResume?.capability
    const programResumeWithdrawal: ProgramResumeWithdrawal | undefined = clientProgramResume?.withdrawal
    const programResumeReporter: ProgramResumeReporter | undefined = programResumeCapability !== undefined
      ? createProgramResumeReporter({
          capability: programResumeCapability,
          currentSessionId: () => ownership.currentSessionId(),
          canWrite: () => terminalOutput.applicationOwnsTerminal(),
          write: (frame, callback) => { notificationWriter.write(frame, callback) },
          diag,
        })
      : programResumeWithdrawal === undefined
        ? undefined
        : createProgramResumeWithdrawalReporter({
            withdrawal: programResumeWithdrawal,
            canWrite: () => terminalOutput.applicationOwnsTerminal(),
            write: (frame, callback) => { notificationWriter.write(frame, callback) },
            diag,
          })
  if (programResumeReporter !== undefined) clientProgramResume?.attach(programResumeReporter)
  const readClientReloadSafetyFacts = (): ClientReloadSafetyFacts => ({
    supported: process.platform !== 'win32',
    capable: startupSettlement?.requestClientReload !== undefined,
    ready: !cleanedUp && !lifecycleController.signal.aborted,
    draftText: surface.composer.getDraft(),
    stagedImageCount: draftImages.values().length,
    stagedFileCount: draftFiles.values().length,
    unsettledUserWrite:
      submission.hasUnsettledClientWrite() || backend.config.hasUnsettledWrites(),
    unsettledInteraction: surface.hasReloadBlockingInteraction(),
    unsettledTransition:
      ownership.gate.pending
      || ownership.barrier.inTransition
      || sessionRuntime.hasPendingForks(),
  })
  let companionController: CompanionPaneController | undefined
  /**
   * The one router injected into Surface/Command owners. It is constructed
   * eagerly (zero I/O) and dynamically gated on the live TSP renderer flag:
   * the TSP branch always falls back to the unchanged fullscreen-only router.
   */
  const companionRouter = createGatedCompanionRouter(() => companionController, () => tspRendererActive)
  const dynamicCompanionPluginSource = createDynamicCompanionPanelPluginSource()
  const companionCatalog = createCompanionPanelCatalog(dynamicCompanionPluginSource)
  const unavailableCompanionHostSetting = (): CompanionHostSetting => {
    try {
      return parseCompanionSettings(tuiSettings?.get()).host
    } catch {
      return COMPANION_SETTINGS_DEFAULTS.host
    }
  }
  const companionPaneSettings: CompanionPaneSettingsPort = {
    catalog: companionCatalog,
    isAvailable: () => !tspRendererActive && companionController !== undefined,
    probeStatus: () => !tspRendererActive && companionController !== undefined
      ? companionController.probeStatus()
      : { hostSetting: unavailableCompanionHostSetting(), state: 'unavailable' },
    warmProbe: hostOverride => !tspRendererActive && companionController !== undefined
      ? companionController.warmProbe(hostOverride)
      : Promise.resolve(undefined),
    subscribeProbeChange: listener => !tspRendererActive && companionController !== undefined
      ? companionController.subscribeProbeChange(listener)
      : () => {},
  }
  let companionCommittedSessionId: (() => string | undefined) | undefined
  let refreshAutoResumeAfterPluginChange: (() => void) | undefined
  let openScheduleWorkspaceForFooter: (() => void) | undefined
  let sessionScheduleObserver: SessionScheduleObserver | undefined
  const surface = createSurfaceRuntime<SessionEvent>({
      tuiVersion: bundleVersion(),
      // SB-3: late-bound Client-root archive fact (assigned right after the
      // selected runtime exists, before any interaction can be answered).
      archiveEligibility: (sessionId: string) => workspaceArchiveRef?.archiveState(sessionId) ?? 'current',
      notificationPresentation,
      notificationMode: tuiSettings?.get().notificationMode,
      notificationMethod: tuiSettings?.get().notificationMethod,
      terminalProgress: tuiSettings?.get().terminalProgress,
      // H1: the read-only logical-status sink of the MOUNTED PiTui surface.
      // Only the Client process has this surface; the TSP renderer branch
      // mounts no TuiApp and therefore never publishes through it.
      ...(herdrReporter === undefined ? {} : { onProgramStatus: status => herdrReporter.publish(status) }),
      mainProgressAuthority: 'host-snapshot',
      initialSearchCoverage: 'loaded-history',
      committedSessionId: () => companionMode
        ? companionCommittedSessionId?.()
        : ownership.currentSessionId(),
      companionRouter,
      ...companionPanelSurfaceOptions(override, companionMode),
      currentTheme: () => (app?.currentTheme() === 'light' ? 'light' : 'dark'),
      diag,
      createPluginManagerPanel: createPluginManagerWorkspacePanel,
      onPluginInventoryCommitted: snapshot => {
        refreshAutoResumeAfterPluginChange?.()
        const reconcile = override.reconcilePluginInventory
        if (reconcile === undefined) return
        runDetached('remote client extension inventory reconcile', () => reconcile(snapshot), { diag })
      },
      clientExtensionObservation: () => override.clientExtensionObservationSource?.(),
      // PR-C (TSP-7): the late-bound `/model` UI entry (see the
      // `openRegisteredModelPicker` declaration above). A click before the
      // assignment reaches the runtime's loud placeholder, never a fabricated
      // picker.
      openModelPicker: entry => {
        if (openRegisteredModelPicker === undefined) throw new Error('model picker command not registered')
        openRegisteredModelPicker(entry)
      },
      // TSP-7 PR-G: the quick entry of the SAME registered `/model` command. A
      // click before the assignment below reaches the loud placeholder, never a
      // fabricated request.
      openModelQuick: () => {
        if (openRegisteredModelQuick === undefined) throw new Error('model picker command not registered')
        openRegisteredModelQuick()
      },
      modelPickerAvailable: () => modelPickerAvailableOwner?.() ?? false,
      viewerTarget: () => viewerRef?.read(),
      sideTarget: () => {
        const side = sideSurfaceRef?.read()
        if (side === undefined) return undefined
        return {
          sessionId: side.id,
          current: workspaceArchiveRef?.archiveState(side.id) === 'current',
          hasMore: side.hasMore,
          ...(side.parentTitle === undefined ? {} : { parentTitle: side.parentTitle }),
        }
      },
      // TSP-7 PR-E: the LATE-BOUND narrow Permission UI seam (TSP only). A
      // click before the StatusRuntime assignment reaches the throwing
      // select placeholder; the catalog read returns empty until then.
      permissionUi: {
        options: () => permissionUiOwner?.permissionOptions() ?? [],
        select: id => {
          if (permissionUiOwner === undefined) throw new Error('permission UI owner not composed')
          permissionUiOwner.selectPermission(id)
        },
      },
      // TSP-7 Welcome D: the READ-ONLY blank authority (bound from the backend
      // below). The surface alone decides whether a commit needs it, so the
      // PiTui path performs no Host read here; an unbound slot is a startup
      // order bug and fails loudly rather than guessing `true`.
      welcomeSessionBlank: sessionId => {
        if (welcomeSessionBlankOwner === undefined) throw new Error('the welcome blank authority is not bound')
        return welcomeSessionBlankOwner(sessionId)
      },
      // TSP-7 Welcome D: the `/sessions` UI entry the Welcome's Resume action
      // calls. Before the arming below the slot is empty, so a click reaches
      // the loud placeholder and never a fabricated Browser request.
      openSessionBrowser: (request) => {
        if (openRegisteredSessionBrowser === undefined) throw new Error('session browser command not registered')
        openRegisteredSessionBrowser(request)
      },
      sessionBrowserAvailable: () => sessionBrowserAvailableOwner?.() ?? false,
      // Mouse PR4: the `/tasks` UI entry the TSP native Tasks status segment
      // calls. Before the arming below the slot is empty, so a click reaches
      // the loud placeholder and never a fabricated browser request; the
      // availability fact answers false until the registration really
      // installed the entry.
      openTasksBrowserUi: () => {
        if (openRegisteredTasksBrowser === undefined) throw new Error('tasks browser command not registered')
        openRegisteredTasksBrowser()
      },
      tasksBrowserUiAvailable: () => tasksBrowserAvailableOwner?.() ?? false,
      openScheduleWorkspace: () => { openScheduleWorkspaceForFooter?.() },
      openScheduleWorkspaceAvailable: () => openScheduleWorkspaceForFooter !== undefined,
    })
  if (startupSettlement?.companionLaunch !== undefined) {
    const companionLaunch = startupSettlement.companionLaunch
    companionController = createCompanionPaneController({
      adapters: createDefaultPaneHostAdapters({ env: process.env, exec: createPaneExecFile() }),
      env: process.env,
      columns: () => app?.getTerminalWidth() ?? process.stdout.columns ?? 80,
      tuiSettings,
      buildArgv: spec => buildCompanionClientArgv(companionLaunch, spec),
      diag,
      notify: (message, level) => surface.display.notify(message, level === 'warning' ? 'info' : level),
    })
  }

    // The live Agent is declared before the TUI-facing facade so every read
    // after a transition follows the current Session rather than a startup
    // snapshot. It remains undefined for deferred-start surfaces.
    //
    // The Direct application runtime owns the Direct-only composition: the ONE
    // per-Agent model-selection owner shared with the picker, the Direct
    // resolvers, the semantic Backend, and the Direct assistant-stream install.
    // It reads the live session authority through getters, so this runner keeps
    // the single `liveAgent` mutable truth (A2 relocates that authority into
    // `app/session`). The viewed-queue authority is VIEWER-owned (A5b-6): the
    // Direct queue resolver reads it through the late-bound `viewerRef` getter.
    //
    // M3-4 PR1: the construction itself lives INSIDE the selection seam's
    // Direct factory, so a Remote selection constructs NO Direct graph (plan
    // §10.2). Direct-only consumers below read it through the lazy
    // `directRuntime()` accessor; on the Direct branch the factory has already
    // run, so the accessor never constructs twice.
    let workspaceArchiveRef: WorkspaceArchiveObservation | undefined
    const selectedRuntime = remoteSelection
    const sessionBrowserView = override.sessionBrowserView ?? new SessionBrowserViewOwner()
    const workspaceArchive = override.workspaceArchive
      ?? new WorkspaceArchiveObservation({
        facts: selectedRuntime.backend.sessionWorkspaceFacts,
        signal: lifecycleController.signal,
        diag,
      })
    workspaceArchiveRef = workspaceArchive
    if (override.workspaceArchive === undefined) {
      workspaceArchive.start()
      lifecycleController.signal.addEventListener('abort', () => {
        workspaceArchive.dispose()
      }, { once: true })
    }
    lifecycleController.signal.addEventListener(
      'abort',
      bindWorkspaceRemovalToNextIntent(workspaceArchive, workspaceNextIntent),
      { once: true },
    )
    const remoteSources = override.presentation
    const inputRecall = override.inputRecall
    const rootStatus = override.sessionBrowserStatus
    const statusCurrentLease = rootStatus?.bindCurrent({
      getSessionId: () => ownership.currentSessionId(),
      subscribe: listener => ownership.subscribeScopeInvalidation(listener),
    })
    if (statusCurrentLease !== undefined) {
      lifecycleController.signal.addEventListener('abort', () => {
        statusCurrentLease.detach()
      }, { once: true })
    }
    const recallCarrierOf = (sessionId: string | undefined): { readonly connection: unknown; readonly binding: unknown } => {
      const token = sessionId === undefined
        ? undefined
        : remoteSources.sessionFacts.captureTransportToken(sessionId) as { readonly binding?: unknown } | undefined
      return {
        connection: remoteSources.commandSource.connectionGeneration(),
        binding: token?.binding,
      }
    }
    const bindRecallScope = (owner: string | undefined): boolean =>
      inputRecall?.bindScope({ sessionId: owner, carrier: recallCarrierOf(owner) }) ?? false
    const disposeSelectedTransport = (): Promise<void> => selectedRuntime.disposeTransport()
    disposeSelectedTransportRef = disposeSelectedTransport

    const presentationBridge = createPresentationBridge({
      remoteSources,
      currentSessionId: () => ownership.currentSessionId(),
    })
    const captureMatches = (subject: SessionSubject | undefined): boolean =>
      subject === undefined ? ownership.owner() === undefined : ownership.isSubjectCurrent(subject)
    const ownerWasReplaced = (subject: SessionSubject | undefined): boolean =>
      ownership.subjectAuthority.ownerReplaced(subject)
    const model = createModelSelectionOwner<ModelSelection>({
      liveAgent: () => undefined,
      generation: () => ownership.generation(),
      currentDefault: () => detachedModelSelection(backend.catalog.models.defaultSelection()),
      currentOf: () => undefined,
      setCurrentOf: () => {},
    })
    const sessionRuntime = bindSessionRuntime(ownership, {
      // M3-4 PR1: the common session-runtime inputs come from the selected
      // application runtime core (today always the Direct objects — the
      // selection seam above keeps the exact same instances).
      owners: selectedRuntime.owners,
      retirement: selectedRuntime.retirement,
      lifecycle: selectedRuntime.backend.sessionLifecycle,
      lifecycleSignal: lifecycleController.signal,
      archiveEligibility: sessionId => workspaceArchive.archiveState(sessionId),
      workspaceNextIntent,
      ...(autoWorkspaceRevalidate === undefined ? {} : { autoWorkspaceRevalidate }),
      isConnectionGenerationCurrent: (connectionGeneration: unknown) =>
        connectionGeneration !== undefined
        && Object.is(remoteSources.commandSource.connectionGeneration(), connectionGeneration),
      surface: {
        warnRetirement: (report) => {
          // The SEMANTIC outcome decides the wording; the backend's phase labels
          // are printed only as diagnostics.
          const durabilityFailure = report.durabilityFailure
          if (durabilityFailure?.phase === 'dispose') {
            // Shutdown-mode durability: a failed dispose means DSH's durable
            // close/drain could not be CONFIRMED — not that a flush ran and
            // failed, and not proof that data was lost.
            safeTerminalWarning(`\n${color.textDim('Warning:')} session close failed during retirement (${durabilityFailure.error}) — durability could not be confirmed\n`)
          } else if (durabilityFailure !== undefined) {
            safeTerminalWarning(`\n${color.textDim('Warning:')} session flush failed during retirement (${durabilityFailure.error}) — the latest events may not be persisted\n`)
          } else {
            const phases = report.failures.map(failure => failure.phase).join(', ')
            safeTerminalWarning(`\n${color.textDim('Warning:')} session retirement failed during ${phases}\n`)
          }
        },
        warnRetirementSkipped: (reason) => {
          safeTerminalWarning(`\n${color.textDim('Warning:')} session retirement was skipped (${reason}) — the session may not have been closed cleanly\n`)
        },
        isSurfaceDisposed: () => cleanedUp,
        beginOpening: (sessionId) => surface.openingJournal.begin(sessionId),
        clearOpening: (token) => {
          // The journal's own token identity contract is unchanged (a stale token
          // is still ignored).
          surface.openingJournal.clear(token as object)
          // PR3-B B3 (finding F14): ENDING an opening changes the presentation
          // authority — a rolled-back target's flow is no longer admissible — so
          // the FULL presentation pass runs HERE. Without this producer the
          // retired target's modal could survive on an idle surface: a rollback
          // need not publish anything and need not produce a later main-session
          // event, so no other trigger would ever reconcile it.
          surface.reconcileInteractionPresentation()
        },
        settlePendingQueueRecalls: (committed) => submissionRuntime.settleQueueRecalls(committed),
        settleLocalSubmitAck: (reason) => submission.settleLocalSubmitAck(reason),
        resetSubmitLatency: () => submission.resetSubmitLatency(),
        // Phase 3B / B3-B: the publication-commit History retirement (see the
        // three `publishOwner` seams in app/session/runtime.ts).
        retireStaleHistorySeat: () => surface.retireStaleHistorySeat(),
        // The same synchronous publication seam retires a stale PiTui /model
        // panel before the new owner's first editable frame.
        retireStaleModelPicker: () => surface.retireStaleModelPicker(),
        setCompletionOwner: (identity) => surface.setCompletionOwner(identity),
        initLiveSession: (owner, readiness) => {
          surface.reconcileInteractionPresentation()
          const sessionId = selectedRuntime.owners.sessionId(owner)
          return initRemoteLiveSurface(sessionId, readiness)
        },
        refreshLiveCatalog: (owner, readiness) => {
          const sessionId = selectedRuntime.owners.sessionId(owner)
          if (sessionId === undefined) {
            readiness?.notReady('committed Remote owner has no session id')
            return Promise.resolve()
          }
          return command.refreshLiveCatalogById(sessionId).then(outcome => {
            if (outcome === undefined) {
              readiness?.notReady('catalog refresh unavailable')
            } else if (outcome.kind !== 'applied') {
              readiness?.notReady(`catalog refresh ${outcome.kind}`)
            }
          })
        },
        reportSwitch: (from, to) => {
          diag.info('switch ok', {
            from: from ?? '(none)',
            to: selectedRuntime.owners.sessionId(to),
          })
        },
        clearUnpinnedDrafts: () => {
          draftImages.clearUnpinned()
          draftFiles.clearUnpinned()
        },
        commitSessionlessPresentation: () => {
          commitSessionlessPresentation?.()
        },
        withdrawReplacedPresentation: () => {
          // PR3-B B3 (external review P2-B): the SAME synchronous publication
          // commit as the draft drop — a replaced subject's modal must leave the
          // seat before any post-commit await (source retirement, quiesce,
          // hydration), never only at the later `initLiveSession` reconcile.
          surface.withdrawReplacedPresentation()
        },
        bindInputRecallScope: (owner) => {
          // PR2-C: bind the Split Client's ONE recall root to the exact
          // publication BEFORE any renderer projects it. Direct passes no root.
          bindRecallScope(owner)
        },
        beginInputHistoryScope: (owner) => {
          // The editor-recall projection of the owner this commit section
          // publishes or creates. On Direct the owner's hydration reseeds ↕
          // recall from its session-scoped disk rows afterwards, while a
          // submission accepted in between has its own append ordered behind the
          // transition (submit FIFO turn + ensureSession), so the row can land
          // after that read; recording the scope-bound temporary submissions
          // lets the reseed reconcile them instead of dropping them (PiTui
          // editor history). The Split Client's root scope was bound above; the
          // renderer only retires its outgoing browse bookmark and re-projects
          // the (already scoped) list.
          surface.display.beginInputHistoryScope(owner)
        },
        dropOutgoingActiveDraft: () => {
          // PR3-B §7.3: the committed cross-owner switch drops the outgoing
          // session's active editor draft through the renderer-neutral display
          // seam. The PiTui adapter is deliberately inert (its cross-session
          // main-draft retention is its own contract); the TSP renderer
          // clears. Reached ONLY from the session runtime's two committed
          // post-publication sites — never the generation reset.
          surface.display.clearActiveDraft()
        },
        reportSwitchFailure: (sessionId, message) => {
          ctx.logger.warn(`tui-runner: switch to ${sessionId} failed: ${message}`)
          diag.error('switch failed', { session: sessionId, error: message })
        },
        warnCommittedDurability: (_sessionId, error) => {
          // UI authority only: the diagnostic authority is the checkpoint's own
          // catch (it fires before any long await, so the evidence is fixed
          // even if the process is torn down mid-transition). Repeating the
          // same error here would report one failure twice.
          surface.display.notify(
            `session committed, but the durability checkpoint failed (${error}) — the new session may not be persisted`,
            'error',
          )
        },
        launchComposition: () => launchComposition(),
        setResumeFailure: (failure) => { resumeFailure = failure },
        clearResumeFailure: () => { resumeFailure = undefined },
        reportFirstSessionCreateFailure: (message) => {
          ctx.logger.warn(`tui-runner: failed to create the first session: ${message}`)
          diag.warn('first session creation failed', { error: message })
          resumeFailure = `could not create the first session: ${message}`
        },
        // M6-1/F5-B: an UNSELECTED sessionless surface routes the user to the
        // EXISTING Workspace Browser (/sessions chooser mode) exactly ONCE per
        // mount; a cancelled picker keeps the surface unselected and no render
        // or reload re-opens it.
        promptWorkspaceSelection: () => {
          if (workspaceChooserPrompted) return
          workspaceChooserPrompted = true
          openRegisteredSessionBrowser?.()
        },
         notifyResumeFailure: () => {
          if (resumeFailure !== undefined) {
            surface.display.notify(resumeFailure, 'error')
            resumeFailure = undefined
          }
        },
        newSessionId: () => String(SessionId(`session-${randomUUID()}`)),
        currentOpening: () => surface.openingJournal.current(),
        resetOpening: () => {
          // The whole journal is dropped (the first-session finally): the SAME
          // authority change, the SAME pass (F14).
          surface.openingJournal.reset()
          surface.reconcileInteractionPresentation()
        },
      },
      isScopeCurrent: (scope) => sessionScope.isCurrent(scope),
      captureScope: () => sessionScope.capture(),
      captureLiveScope: () => sessionScope.captureLive(),
      diag,
    })
    // The fatal startup catch reaches the ONE memoized retirement through this
    // ref (assigned only once the runtime exists; an earlier fatal error has no
    // owner to retire).
    retireOwnedSessionRef = sessionRuntime.retireOwnedSession
    // The semantic backend (server/client migration): the TUI consumes
    // Host domains through narrow ports, never ctx.* directly. The selected
    // application runtime core supplies the backend; this runner only consumes it.
    const backend = selectedRuntime.backend
    // ── PR2: the ONE CLI Session launch admission ───────────────────────────
    // `--session` (bare/query/full id) and `-c` are resolved HERE, after the
    // semantic backend exists and BEFORE the existing pre-mount
    // `open → preset → publication → quiesce` block. This admission performs
    // at most ONE official roster read and NEVER calls `open()` to discover or
    // validate a candidate: the only open is the real resume below.
    const sessionLaunch = startup.sessionLaunch
    let startupResumeSessionId: string | undefined = configuredExactSessionId
    /** The ONE runner-local startup Browser request, consumed after the command
     *  registration and before the first bound input. `directMatch` selects the
     *  strict CLI exact/unique-prefix policy; the read owner performs it after
     *  the roster lands through its existing guarded Resume. */
    let startupSessionBrowserRequest: { readonly initialQuery: string; readonly directMatch: boolean } | undefined
    /** The ONE sessionless launch notice (the launch could not pick a target),
     *  delivered once after the mount admission. */
    let startupLaunchNotice: { readonly text: string; readonly kind: 'error' | 'info' } | undefined
    /** Pre-mount cancellation unwinds exactly like the existing resume
     *  admission: no owner exists yet and the full fiber disposer is not
     *  registered, so the diagnostics handle is closed here. */
    const unwindLaunchResolution = (): void => {
      diag.dispose()
      settleSurfaceCancelled('session launch resolution')
    }
    /** The async Workspace proof must not let a newer launch intent inherit
     *  its result: revision, status and WorkspaceId all have to still name the
     *  launch this resolution captured. */
    const workspaceIntentStillCurrent = (revision: number, workspaceId: string): boolean => {
      const after = workspaceNextIntent.snapshot()
      return after.revision === revision
        && after.status === 'confirmed'
        && after.intent?.kind === 'workspace-id'
        && after.intent.workspaceId === workspaceId
    }
    /**
     * Resolve `-c` against the official authorities: the confirmed Host
     * WorkspaceId (the existing preflight), the official membership baseline
     * and the official main roster. Any unavailable authority fails closed
     * with one truthful notice; it is never read as "empty history".
     */
    const resolveContinueLaunchTarget = async (): Promise<
      | { readonly kind: 'resume'; readonly sessionId: string }
      | { readonly kind: 'stop'; readonly notice: { readonly text: string; readonly kind: 'error' | 'info' } }
      /** A newer Workspace revision / connection replaced this launch: publish
       *  nothing, open nothing and claim nothing. */
      | { readonly kind: 'superseded' }
      | 'aborted'
    > => {
      // `awaitWorkspacePreflight()` only waits for work that already started;
      // `-c` owns the ONE preflight that resolves an already-authorized launch
      // proposal through the existing Host Workspace lifecycle.
      await sessionRuntime.preflightWorkspace()
      if (lifecycleController.signal.aborted) return 'aborted'
      const workspace = workspaceNextIntent.snapshot()
      if (workspace.intent?.kind !== 'workspace-id' || workspace.status !== 'confirmed') {
        return {
          kind: 'stop',
          notice: { text: 'Cannot continue: the Host workspace is not confirmed for this launch', kind: 'info' },
        }
      }
      const workspaceId = workspace.intent.workspaceId
      const capturedRevision = workspace.revision
      const autoProvenance = workspace.provenance === 'auto'
      const autoProofCurrent = async (): Promise<boolean> =>
        !autoProvenance || (autoWorkspaceRevalidate !== undefined && await autoWorkspaceRevalidate(lifecycleController.signal) === true)
      const launchProofNotice = (): { readonly kind: 'stop'; readonly notice: { readonly text: string; readonly kind: 'info' } } => ({
        kind: 'stop',
        notice: { text: 'Cannot continue: the verified local workspace changed — choose a Host workspace', kind: 'info' },
      })
      const proofCurrent = await autoProofCurrent()
      // The proof is async: abort or a newer Workspace revision always wins
      // over a late result, including a late false that would otherwise publish
      // a stale "choose a workspace" notice against a replaced launch.
      if (lifecycleController.signal.aborted) return 'aborted'
      if (!workspaceIntentStillCurrent(capturedRevision, workspaceId)) return { kind: 'superseded' }
      if (!proofCurrent) return launchProofNotice()
      // ONE official membership baseline, released exactly once. A stream that
      // ends/fails before its baseline, or a baseline without the confirmed
      // WorkspaceId, is NOT an empty membership.
      let baseline: readonly SessionWorkspaceFact[] | undefined
      let archivedSessionIds: readonly string[] = []
      let facts: WorkspaceFactsHandle | undefined
      try {
        // The handle stays OPEN across the roster read. Its generation token is
        // the proof that the membership baseline and the roster came from the
        // same Remote Connection generation; a replacement in between makes the
        // paired decision unusable instead of stitching old membership onto a
        // new roster.
        try {
          // Opening the official stream can itself fail closed (for example a
          // replaced Remote Connection generation): that is an unavailable
          // membership, never a crash and never an empty Workspace.
          // The startup `-c` pairing is a ONE-SHOT decision: it must never adopt
        // a replacement generation's membership, so it requests the explicit
        // single-generation contract even though the Browser defaults to the
        // recovering one.
        facts = backend.sessionWorkspaceFacts.followWorkspaces(lifecycleController.signal, 'single-generation')
          const first = await facts[Symbol.asyncIterator]().next()
          if (first.done !== true && first.value.type === 'baseline') {
            baseline = first.value.items
            archivedSessionIds = first.value.archivedSessionIds
          }
        } catch (error) {
          if (lifecycleController.signal.aborted) return 'aborted'
          diag.warn('startup continue membership read failed', { error: safeErrorMessage(error) })
        }
        if (lifecycleController.signal.aborted) return 'aborted'
        if (baseline === undefined) {
          return {
            kind: 'stop',
            notice: { text: 'Cannot continue: Host workspace membership is unavailable', kind: 'error' },
          }
        }
        const membership = baseline.find(fact => fact.workspaceId === workspaceId)
        if (membership === undefined) {
          return {
            kind: 'stop',
            notice: { text: 'Cannot continue: the confirmed Host workspace is no longer reported', kind: 'info' },
          }
        }
        let rows: readonly SessionSummary[] | undefined
        try {
          rows = await backend.sessionReader.list(undefined, lifecycleController.signal)
        } catch (error) {
          if (lifecycleController.signal.aborted) return 'aborted'
          diag.warn('startup continue listing failed', { error: safeErrorMessage(error) })
          return {
            kind: 'stop',
            notice: { text: 'Cannot continue: session listing is unavailable', kind: 'error' },
          }
        }
        if (lifecycleController.signal.aborted) return 'aborted'
        if (rows === undefined) {
          return {
            kind: 'stop',
            notice: { text: 'Cannot continue: session listing is unavailable', kind: 'error' },
          }
        }
        // The membership observation must still be on the SAME Host/Connection
        // generation as the roster that just landed. A replacement here is a
        // real authority gap, never an empty or reusable membership.
        if (facts === undefined || !facts.isCurrent()) {
          diag.warn('startup continue membership generation changed', { workspace: workspaceId })
          return {
            kind: 'stop',
            notice: { text: 'Cannot continue: the Host connection changed while reading the workspace', kind: 'error' },
          }
        }
        // The Workspace proposal and the automatic proof are fenced AFTER every
        // await: a replaced A→B→A revision, a Host WorkspaceId change, a revoked
        // auto proof or a torn-down runner publishes no owner.
        const after = workspaceNextIntent.snapshot()
        if (after.revision !== capturedRevision
          || after.status !== 'confirmed'
          || after.intent?.kind !== 'workspace-id'
          || after.intent.workspaceId !== workspaceId) {
          diag.warn('startup continue target superseded', { workspace: workspaceId })
          return { kind: 'superseded' }
        }
        const proofCurrent = await autoProofCurrent()
        if (lifecycleController.signal.aborted) return 'aborted'
        if (!workspaceIntentStillCurrent(capturedRevision, workspaceId)) {
          diag.warn('startup continue target superseded after the workspace proof', { workspace: workspaceId })
          return { kind: 'superseded' }
        }
        if (!proofCurrent) return launchProofNotice()
        const continuedSessionId = chooseContinueSession(rows, membership.sessionIds, archivedSessionIds)
        if (continuedSessionId === undefined) {
          return {
            kind: 'stop',
            notice: {
              text: allContinueCandidatesArchived(rows, membership.sessionIds, archivedSessionIds)
                ? 'All sessions in this Host workspace are archived — open the Session Browser to unarchive'
                : 'No readable sessions in this Host workspace',
              kind: 'info',
            },
          }
        }
        return { kind: 'resume', sessionId: continuedSessionId }
      } finally {
        facts?.dispose()
      }
    }
    if (sessionLaunch?.kind === 'lookup') {
      if (canonicalFullSessionId(sessionLaunch.query)) {
        // ONLY the canonical full id keeps the original pre-mount Open
        // contract: no roster read is required and the id bytes pass through
        // unchanged.
        startupResumeSessionId = sessionLaunch.query
      } else {
        // Every other value is Browser-first. The Browser opens immediately
        // (input/Esc never wait for the Host roster); the SAME ReadOwner then
        // applies the strict CLI exact/unique-prefix policy and performs its
        // existing guarded Resume once the roster lands. A word-like or
        // ambiguous query remains one global search.
        startupSessionBrowserRequest = { initialQuery: sessionLaunch.query, directMatch: true }
      }
    } else if (sessionLaunch?.kind === 'browse') {
      // Bare / explicitly blank `--session`: one Browser on Browse All.
      startupSessionBrowserRequest = { initialQuery: '', directMatch: false }
    } else if (sessionLaunch?.kind === 'continue') {
      const target = await resolveContinueLaunchTarget()
      if (target === 'aborted') {
        unwindLaunchResolution()
        return
      }
      if (target.kind === 'resume') startupResumeSessionId = target.sessionId
      else if (target.kind === 'stop') startupLaunchNotice = target.notice
      // `superseded` keeps the sessionless surface without a notice.
    }
    // TSP-7 Welcome D: the Welcome eligibility's ONE blank authority is the
    // same semantic `SessionReader.blank` read the `/preset` affordance already
    // consumes (Direct: the official turn-boundary projection; Remote: the
    // official Client session-summary bit). Bound here, AFTER the backend
    // exists and BEFORE the surface can mount, so no repaint can read an
    // unbound slot; the surface alone decides whether a commit needs it.
    welcomeSessionBlankOwner = sessionId => backend.sessionReader.blank(sessionId)
    // A5b-2: the settings owner (footer settings + USER-layer trust, the
    // display-preset mutation/persistence, user keybindings and the boot
    // display/theme application).
    const settings = createSettingsRuntime({
      surface,
      get signal() { return lifecycleController.signal },
      tuiSettings,
      settingsForms: undefined,
      backend,
      diag,
      isCleanedUp: () => cleanedUp,
      status: { refresh: () => status.refresh() },
      extensions: () => extensionService,
    })

    const launchPreset = startup.presetId ?? (process.env.DSH_PI_TUI_PRESET?.trim() || undefined)
    diag.info('boot', {
      pid: process.pid,
      dsh: dshVersion() ?? 'unknown',
      bundle: bundleVersion(),
      cwd: process.cwd(),
      session: startupResumeSessionId ?? (sessionLaunch === undefined ? '(deferred)' : `(launch:${sessionLaunch.kind})`),
      preset: launchPreset ?? 'default',
      localCordisServices: [
        'sessionPersistence', 'agents', 'commands', 'tools', 'shell', 'llm',
        'settings', 'skills', 'userQuestions', 'approval', 'permissionPresets',
      ].filter(name => ctx.get(name as never) !== undefined).join(','),
    })
    const {
      launchComposition,
      currentPreset,
      sessionBlank,
      currentWorkingFromLog,
      observeWorkingTurnBoundary,
      seedWorkingFold,
      invalidateWorkingFold,
    } = createSessionStartupHelpers({
      launchPresetId: () => launchPreset,
      resolvePresetRoster: () => ctx.get('agentPresets') as { resolve(id?: string): Promise<{ broken?: string }> } | undefined,
      warn: (message) => { ctx.logger.warn(message) },
      diag,
      currentSessionId: () => ownership.currentSessionId(),
      sessionPresetProjectionOf: (id) => backend.sessionReader.sessionStatus(id)?.preset,
      sessionBlankOf: (id) => backend.sessionReader.blank(id),
      generation: () => ownership.generation(),
      remoteSources,
    })

    // A failed --session resume leaves the surface sessionless (the next
    // input creates a new session); the failure is surfaced as a notify
    // line. The DSH SessionWriteLease (kernel flock) is the ONLY
    // cross-process writer authority — the TUI's physical owner.lock /
    // lease / cooling stack is removed legacy.
    let resumeFailure: string | undefined
    // The explicit-resume stage reuses the RUNNER-scope `startupStatus`
    // created before the Loader barrier (see the top of applyRunner): the
    // status object is already armed with the abort clear, and the
    // `Starting DSH…` line was cleared as soon as the Loader settled.
    let handle: SessionHandle | undefined
    // The cancellation branch below belongs only to the pre-publication
    // lifecycle await. Once resume resolves, its creation-only signal no
    // longer owns the returned handle (DSH contract).
    let resumeResolved = false
    /** The recorded preset of the Session the publication actually committed. */
    let publishedPreset: string | undefined
    if (startupResumeSessionId !== undefined) {
      if (lifecycleController.signal.aborted) {
        diag.dispose()
        settleSurfaceCancelled('archive admission')
        return
      }
      startupStatus.show('Resuming session…')
      try {
        if (lifecycleController.signal.aborted) {
          diag.dispose()
          settleSurfaceCancelled('resume admission')
          return
        }
        handle = requireOpened(await backend.sessionLifecycle.open({
          sessionId: String(startupResumeSessionId),
          signal: lifecycleController.signal,
          ...(startup.handoffRestore === undefined ? {} : { handoffRestore: startup.handoffRestore }),
        }))
        resumeResolved = true
        startupStatus.clear()
        const startupArchiveState = handle === undefined
          ? undefined
          : workspaceArchive.archiveState(String(startupResumeSessionId))
        const presetArchiveAdmitted = handle !== undefined
          && startupArchiveState === 'current'
          && (handle.archiveCurrent === undefined || handle.archiveCurrent())
        if (handle !== undefined) {
          const sessionIdText = String(startupResumeSessionId)
          const recorded = backend.sessionReader.sessionStatus(sessionIdText)?.preset
          publishedPreset = recorded ?? 'default'
          if (launchPreset !== undefined && launchPreset !== recorded && !presetArchiveAdmitted) {
            const reason = startupArchiveState === 'archived'
              ? 'the Session is archived'
              : 'the Session archive state is unknown'
            const message = `--preset ${launchPreset} not applied on resume: ${reason}`
            ctx.logger.warn(`tui-runner: ${message}`)
            diag.warn('preset refused on remote resume by archive admission', {
              session: sessionIdText,
              preset: launchPreset,
              state: startupArchiveState,
            })
          } else if (launchPreset !== undefined && launchPreset !== recorded) {
            const outcome = await backend.catalog.presets.selectSessionPreset(
              sessionIdText,
              launchPreset,
              lifecycleController.signal,
            )
            startupStatus.clear()
            const settled = outcome.outcome
            if (settled.kind === 'committed') {
              if (outcome.ownership === 'current') {
                publishedPreset = launchPreset
                diag.info('preset applied on remote resume', { session: sessionIdText, preset: launchPreset })
              } else {
                diag.warn('preset applied on remote resume superseded', { session: sessionIdText, preset: launchPreset })
              }
            } else if (settled.kind === 'rejected' && settled.error.code === 'agent-preset/locked') {
              const message = `session ${sessionIdText} has started; its agent preset ${recorded ?? 'default'} is fixed, ignoring --preset ${launchPreset}`
              ctx.logger.warn(`tui-runner: ${message}`)
              diag.warn('preset ignored on remote resume', { session: sessionIdText, preset: launchPreset })
            } else if (settled.kind === 'rejected') {
              ctx.logger.warn(`tui-runner: --preset ${launchPreset} not applied on resume: ${settled.error.message}`)
              diag.warn('preset not applied on remote resume', { session: sessionIdText, preset: launchPreset, error: settled.error.message })
            } else if (settled.kind === 'cancelled') {
              diag.debug('preset write cancelled on remote resume', { session: sessionIdText, preset: launchPreset })
            } else if (settled.kind === 'indeterminate') {
              ctx.logger.warn(`tui-runner: --preset ${launchPreset} result on resume is indeterminate; not retrying`)
              diag.warn('preset write indeterminate on remote resume', { session: sessionIdText, preset: launchPreset, error: settled.error.message })
            } else {
              ctx.logger.warn(`tui-runner: --preset ${launchPreset} not applied on resume: ${settled.reason}`)
              diag.warn('preset write unsupported on remote resume', { session: sessionIdText, preset: launchPreset, reason: settled.reason })
            }
          }
        }
      } catch (error) {
        if (lifecycleController.signal.aborted && !resumeResolved) {
          startupStatus.clear()
          diag.debug('startup resume cancelled', { session: startupResumeSessionId })
          // No owner was published and the full fiber disposer is not
          // registered: close the diagnostics handle (idempotent).
          diag.dispose()
          settleSurfaceCancelled('resume cancelled')
          return
        }
        // Suspend the pre-mount status BEFORE the failure logs: the
        // status owns the current terminal line, and the logger/diag
        // writes below share the TTY cursor — without this clear the
        // warning would interleave with the status and the later
        // mount-time clear would erase the wrong line.
        startupStatus.clear()
        // A rejected resume (e.g. the DSH SessionWriteLease's
        // SessionAlreadyOwnedError) leaves the session untouched: no pin,
        // no fallback — the surface starts sessionless and the next user
        // input creates a new session; the failure is surfaced as a
        // notify line.
        const message = safeErrorMessage(error)
        ctx.logger.warn(`tui-runner: resume ${startupResumeSessionId} failed: ${message}`)
        diag.error('resume failed', { session: startupResumeSessionId, error: message })
        if (startup.handoffRestore !== undefined) {
          // A replacement Client may NEVER degrade a failed transfer/restore
          // into a sessionless surface: that would silently claim a reload
          // succeeded after the old parent already stopped. Fail the process
          // non-zero; the entry prints the fixed manual-recovery line.
          throw new Error(`the handoff Session ${String(startupResumeSessionId)} could not be restored: ${message}`, { cause: error })
        }
        resumeFailure = /already owned/i.test(message)
          ? `session ${startupResumeSessionId} is already owned by another DSH writer/process`
          : `session ${startupResumeSessionId} could not be resumed: ${message}`
        // A `--session` Open that really failed keeps the original Host error
        // visible and opens the SAME Browser once with the original query as a
        // MANUAL recovery entry. This is not a second automatic Resume: the
        // owner never existed, so nothing is covered up. `-c` never opens a
        // Browser and never retries another historical row.
        if (!resumeResolved && sessionLaunch?.kind === 'lookup') {
          startupSessionBrowserRequest = { initialQuery: sessionLaunch.query, directMatch: false }
        }
      }
    } else {
      // Deferred session creation: without --session the TUI opens with NO
      // session at all — zero agent, zero log, zero persistence — and the
      // first user message creates it (see ensureSession below).
    }
    // SB-3: the TRUE final canonical-startup cut — immediately before the
    // owner publication, after every startup preset write settled. A newer
    // archived fact refuses the publication; a preset write that already ran
    // keeps its real settlement and is never replayed.
    let resumePublicationRefused = false
    if (handle !== undefined && handle.archiveCurrent !== undefined && !handle.archiveCurrent()) {
      const refused = handle
      handle = undefined
      resumePublicationRefused = true
      resumeFailure = `session ${startupResumeSessionId} is archived or its archive state changed; unarchive it before opening`
      await sessionRuntime.releaseUnpublishedOwner(refused)
      if (startup.handoffRestore !== undefined) {
        throw new Error(`the handoff Session ${String(startupResumeSessionId)} could not be published: it is archived or its archive state became unknown`)
      }
      // The owner was never published: a lookup launch keeps its ONE manual
      // Browser recovery entry (the same settlement as a failed open), while
      // `-c` never retries another historical row.
      if (sessionLaunch?.kind === 'lookup') {
        startupSessionBrowserRequest = { initialQuery: sessionLaunch.query, directMatch: false }
      }
    }
    // The startup-resume publication ORDER is fixed by `runResumeCommit`
    // (A2 plan §4D) inside the runtime: publish owner → completion → pre-mount
    // quiesce. The publication itself stays SYNCHRONOUS; a sessionless
    // (deferred) startup has nothing to quiesce and must not gain a microtask
    // yield here.
    const resumeQuiesce = quiesceResumedOwner<SessionOwnerRef>(handle, {
      publishResumedOwner: (handle, preMountQuiesce) => sessionRuntime.publishResumedOwner(handle, preMountQuiesce),
      showPreparingStage: () => startupStatus.show('Preparing conversation…'),
      whenIdleOrAbort: () => Promise.resolve('unobservable' as const),
      signal: lifecycleController.signal,
    })
    if (resumeQuiesce !== undefined) await resumeQuiesce
    if (!resumePublicationRefused && handle !== undefined) {
      const effectivePreset = backend.sessionReader.sessionStatus(String(startupResumeSessionId))?.preset
      diag.info('resume ok', {
        session: startupResumeSessionId,
        preset: effectivePreset ?? publishedPreset ?? 'default',
      })
    }
    if (ownership.currentSessionId() === undefined) {
      try {
        const launched = await launchComposition()
        if (launched.failure !== undefined) resumeFailure = launched.failure
      } catch (error) {
        startupStatus.clear()
        diag.warn('preset resolution failed at startup', { error: safeErrorMessage(error) })
      }
    }
    let viewerRef: ViewerRuntime<SessionEvent> | undefined
    let sideSurfaceRef: SideSurfaceController<SessionEvent> | undefined
    const activeSurfaceScope = createActiveSurfaceScope({
      side: () => sideSurfaceRef,
      mainScope: sessionScope,
      requireMainLiveScope: requireLiveScope,
      main: {
        withWriter: (scope, task) => sessionRuntime.withWriter(scope, task),
        interrupt: scope => sessionRuntime.interrupt(scope),
      },
    })
    const presentation = createSessionPresentation<SessionEvent>({
      surface,
      diag,
      summaryKeys: toolSummaryKeys,
      isCleanedUp: () => cleanedUp,
      refreshStatusCheap: () => status.refresh(),
      status: {
        setGoalText: (text) => status.setGoal(text),
        refresh: () => status.refresh(),
        refreshTerminalTitle: () => status.refreshTerminalTitle(),
        refreshTerminalCwd: () => status.refreshTerminalCwd(),
        updateWelcomeCard: () => status.updateWelcomeCard(),
        scheduleInitialMeasurement: (sessionId) => status.scheduleInitialMeasurement(sessionId),
        markContextDirty: () => status.markContextDirty(),
        refreshContextMeasurement: (reason: ContextMeasureReason) => status.refreshContextMeasurement(reason),
      },
      commands: { register: () => command.register({}) },
      submission: { clearPending: () => submission.clearPending() },
      viewer: {
        resetAutoPop: () => viewerRef?.resetAutoPop(),
        teardownForSessionSwap: () => {
          viewerRef?.teardownForSessionSwap()
          sideSurfaceRef?.teardownForSessionSwap()
        },
      },
      remote: {
          read: (sessionId) => remoteSources.presentationReader.read(sessionId, lifecycleController.signal),
          running: (sessionId) => presentationBridge.remoteRunningOf(sessionId),
          plan: (sessionId) => remoteSources.sessionFacts.plan(sessionId),
          captureGeneration: () => ownership.generation(),
          isStillCurrent: (sessionId, generation) =>
            ownership.currentSessionId() === sessionId && ownership.generation() === generation,
          captureTransportToken: (sessionId) => remoteSources.sessionFacts.captureTransportToken(sessionId),
          isTransportTokenCurrent: (sessionId, token) =>
            remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, token),
          windowRefoldProof: (sessionId, revision) => {
            const handle = remoteIngressHandle
            if (handle !== undefined && !handle.refoldEligible(revision)) return undefined
            return remoteSources.sessionFacts.windowRefoldProof(sessionId, revision)
          },
          seedWindowWorkingFold: input => {
            seedWorkingFold({
              generation: ownership.generation(),
              sessionId: input.sessionId,
              transportToken: input.transportToken,
              fold: input.fold,
              proven: input.proven,
            })
          },
          facts: (sessionId) => {
            const status = remoteSources.sessionFacts.sessionStatus(sessionId)
            if (status === undefined) return {}
            return {
              ...status.title === undefined ? {} : { title: status.title },
              ...'goal' in status ? { goal: status.goal } : {},
              ...status.todos === undefined ? {} : { todos: status.todos },
            }
          },
      },
    })
    commitSessionlessPresentation = () => {
      command.clearSessionlessCatalog()
      presentation.commitSessionlessPresentation()
      // The replaced Remote live surface must stop owning the presentation
      // before the first editable none frame: its ingress, progress watch,
      // init retry and recall seed all address the retired A.
      disposeRemoteLiveSurface()
    }
    // presentation owner initialized above

    /**
     * The Remote branch's live ingress handle for the CURRENT session
     * (M3-4 PR2): re-created on every owner commit; disposed on rollover.
     * Identity is the exact binding object + Connection generation inside
     * the ingress itself — this slot only owns the handle's lifetime.
     */
    let remoteIngressHandle: ReturnType<RemoteApplicationOverride['presentation']['liveIngress']['subscribe']> | undefined
    /** The last-known Remote working fold for the CURRENT session's
     *  ownership generation AND the transport token it was captured under
     *  (the reader window's boundary proof; refreshed asynchronously by
     *  currentWorkingFromLog, seeded by the cold hydrate). Every read
     *  validates owner generation+session AND the token: a switch/new/fork
     *  or a same-owner Connection/binding rollover voids the entry. */
    /** The session id one Remote `loadOlder` extension is in flight for (the
     *  history boundary seam coalesces repeated gestures for the SAME subject
     *  into one official page; another subject pages independently). */
    let remoteHistoryLoadingFor: string | undefined
    /** R2 §7.1 + H1: the ONE Remote Host terminal-progress watch of the
     *  CURRENT main session owner. A Connection generation rollover voids the
     *  captured watch identity; the SAME owner re-establishes exactly one watch
     *  on the official new generation (never a second authority). */
    let remoteProgressHandle: { dispose(): void } | undefined
    /** H1: the official-generation subscription that re-establishes that ONE
     *  watch after a transport rollover. Owned by the live surface; disposed
     *  with it. No timer, no poll and no separate running/status owner. */
    let remoteProgressGenerationHandle: { dispose(): void } | undefined
    /** Retire that lifecycle without letting a throwing official unsubscribe
     *  escape an abort listener; the failure is still recorded through diag. */
    const retireRemoteProgressGeneration = (): void => {
      const handle = remoteProgressGenerationHandle
      remoteProgressGenerationHandle = undefined
      if (handle === undefined) return
      try {
        handle.dispose()
      } catch (error) {
        try {
          diag.error('remote progress generation unsubscribe failed', { error: safeErrorMessage(error) })
        } catch {
          // No lower sink.
        }
      }
    }
    /** S3-R0: the ONE pending re-init of a Remote live surface whose hydrate
     *  could not commit because the transport was unavailable. Driven by the
     *  OFFICIAL Connection generation channel — never a timer or a poll. */
    let remoteInitRetryHandle: { dispose(): void } | undefined
    const disposeRemoteInitRetry = (): void => {
      remoteInitRetryHandle?.dispose()
      remoteInitRetryHandle = undefined
    }
    /**
     * PR2-C: the ONE cancellable Host recall-seed flight of the current Remote
     * scope. A `loading` Host answer retries with 1s/2s/4s/8s… capped at 10s;
     * `ready` commits the merged projection, and any terminal/fault answer
     * stops the flight. The timer belongs to the same flight and is cancelled
     * with it by scope replacement, carrier rollover or disposal.
     */
    let recallSeedAbort: AbortController | undefined
    let recallSeedFlight = 0
    /** Optional Directory admission is fenced separately from the Session seed. */
    let recallBorrowAbort: AbortController | undefined
    let recallBorrowGeneration = 0
    let recallRecoveryPending = false
    /** One deferred reproof, consumed by the next seed admission. */
    let recallReseedAfterFlight = false
    let recallSeedGenerationUnsubscribe: (() => void) | undefined
    let remoteDirectoryPreference: {
      readonly capture: ReturnType<typeof createRemoteHistoryOpenScope>
      readonly unsubscribeCapture: () => void
      readonly unsubscribePreference: () => void
    } | undefined
    const retireRemoteDirectoryPreference = (reseat = true): void => {
      const lease = remoteDirectoryPreference
      if (lease === undefined) return
      remoteDirectoryPreference = undefined
      const revoked = inputRecall?.revokeDirectory(false) === true
      lease.unsubscribePreference()
      lease.unsubscribeCapture()
      lease.capture.dispose()
      if (revoked && reseat && !cleanedUp) surface.display.reseedInputRecall()
    }
    const cancelRemoteRecallSeed = (reseat = true): void => {
      retireRemoteDirectoryPreference(reseat)
      recallBorrowAbort?.abort()
      recallBorrowAbort = undefined
      recallSeedAbort?.abort()
      recallSeedAbort = undefined
    }
    /**
     * A measured recovery invalidates BOTH an installed borrow and an admission
     * still in flight, without cancelling the original Session seed. Only the
     * current ACK may admit one fresh reproof.
     */
    const invalidateRecallBorrowForRecovery = (): void => {
      recallBorrowGeneration += 1
      recallBorrowAbort?.abort()
      recallBorrowAbort = undefined
      retireRemoteDirectoryPreference()
      recallRecoveryPending = true
      recallReseedAfterFlight = true
    }
    const waitRecallRetry = async (delayMs: number, signal: AbortSignal): Promise<void> => {
      signal.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, delayMs)
        const onAbort = (): void => {
          clearTimeout(timer)
          reject(signal.reason instanceof Error ? signal.reason : new Error('session recall retry aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    const isAcceptedHostInput = (event: unknown): boolean => {
      if (typeof event !== 'object' || event === null) return false
      const record = event as { readonly type?: unknown; readonly data?: unknown }
      if (record.type === 'turn/start') return true
      if (record.type !== 'user/message' && record.type !== 'agent/inbox/spliced') return false
      if (typeof record.data !== 'object' || record.data === null) return false
      const data = record.data as { readonly source?: { readonly kind?: unknown }; readonly inserted?: unknown }
      if (record.type === 'user/message') return data.source?.kind === 'user'
      return Array.isArray(data.inserted) && data.inserted.some(item =>
        typeof item === 'object' && item !== null
        && (item as { readonly source?: { readonly kind?: unknown } }).source?.kind === 'user')
    }
    const scheduleRemoteRecallSeed = (sessionId: string): void => {
      const port = remoteSources?.historySearch as HistorySearchReadPort | undefined
      const sessionFacts = remoteSources?.sessionFacts
      if (inputRecall === undefined || port === undefined || sessionFacts === undefined
        || cleanedUp || lifecycleController.signal.aborted) return
      if (recallRecoveryPending) {
        recallReseedAfterFlight = true
        return
      }
      cancelRemoteRecallSeed()
      // A deferred reproof from a refold or an in-flight acceptance is consumed
      // by THIS admission, never scheduled again when the old flight settles.
      recallReseedAfterFlight = false
      const flight = ++recallSeedFlight
      const ownerGeneration = ownership.generation()
      const carrier = recallCarrierOf(sessionId)
      const borrowGeneration = recallBorrowGeneration
      const acceptedEpoch = inputRecall.hostAcceptanceEpoch()
      const controller = new AbortController()
      recallSeedAbort = controller
      const signal = AbortSignal.any([controller.signal, lifecycleController.signal])
      // The ORIGINAL Session seed keeps the existing same-scope merge contract:
      // owner/carrier currentness only. Acceptance disqualifies only the OPTIONAL
      // directory borrow below, never already-admitted Host history.
      const isOwnerCurrent = (): boolean => !cleanedUp
        && ownership.currentSessionId() === sessionId
        && ownership.generation() === ownerGeneration
        && Object.is(recallCarrierOf(sessionId).connection, carrier.connection)
        && Object.is(recallCarrierOf(sessionId).binding, carrier.binding)
      const isBorrowCurrent = (): boolean => isOwnerCurrent()
        && recallBorrowGeneration === borrowGeneration
        && acceptedEpoch === 0
        && inputRecall.hostAcceptanceEpoch() === acceptedEpoch
        && sessionFacts.mainViewRetained(sessionId)
      const isCurrent = (): boolean => isOwnerCurrent()
        && recallSeedAbort === controller
        && flight === recallSeedFlight
      runDetached('remote session recall seed', async () => {
        let retryMs = 1000
        let directoryCapture: ReturnType<typeof createRemoteHistoryOpenScope> | undefined
        let unsubscribeDirectory: (() => void) | undefined
        let borrowController: AbortController | undefined
        try {
          for (;;) {
            const answer = await port.readSessionRecall({ sessionId }, signal)
            signal.throwIfAborted()
            if (!isCurrent()) return
            if (answer.kind === 'ready') {
              // A ready answer that addresses another Session is never used.
              if (answer.sessionId !== sessionId) {
                diag.error('remote session recall answered for another Session', {})
                return
              }
              inputRecall.applySeed(answer.items, sessionId)
              surface.display.reseedInputRecall()
              if (answer.items.length === 0 && port.readBlankDirectoryRecall !== undefined && isBorrowCurrent()) {
                borrowController = new AbortController()
                recallBorrowAbort = borrowController
                const borrowSignal = AbortSignal.any([signal, borrowController.signal])
                directoryCapture = createRemoteHistoryOpenScope({
                  sessionId,
                  isScopeCurrent: isBorrowCurrent,
                  sessionFacts,
                  workspaceFacts: backend.sessionWorkspaceFacts,
                  workspaceIntent: undefined,
                  inputRecall,
                  diag,
                })
                const capture = directoryCapture
                await new Promise<void>((resolve, reject) => {
                  const cleanup = (): void => {
                    borrowSignal.removeEventListener('abort', onAbort)
                    unsubscribeDirectory?.()
                    unsubscribeDirectory = undefined
                  }
                  const onAbort = (): void => {
                    cleanup()
                    reject(borrowSignal.reason instanceof Error ? borrowSignal.reason : new Error('directory recall capture aborted'))
                  }
                  const settled = (): void => {
                    const state = capture.directory()
                    // Only `directory-checking` is a pending state. A terminal
                    // unavailable reason must settle the wait, not hold the
                    // flight and its observations until an unrelated abort.
                    if (!state.available && state.reason === 'directory-checking' && capture.isCurrent()) return
                    cleanup()
                    resolve()
                  }
                  borrowSignal.addEventListener('abort', onAbort, { once: true })
                  unsubscribeDirectory = capture.subscribe(settled)
                  settled()
                })
                if (!isCurrent() || !capture.isCurrent()) return
                const cwd = capture.directory().cwd
                if (cwd === undefined) return
                for (;;) {
                  const directory = await port.readBlankDirectoryRecall({ sessionId, cwd }, borrowSignal)
                  borrowSignal.throwIfAborted()
                  if (!isCurrent() || !capture.isCurrent()) return
                  if (directory.kind === 'ready') {
                    if (directory.sessionId !== sessionId || directory.cwd !== cwd) {
                      diag.error('remote blank directory recall answered for another scope', {})
                      return
                    }
                    const unsubscribeCapture = capture.subscribe(() => {
                      if (!capture.isCurrent() && inputRecall.revokeDirectory(false)) {
                        surface.display.reseedInputRecall()
                      }
                    })
                    const unsubscribePreference = inputRecall.subscribe(() => {
                      if (inputRecall.directoryPreference() === undefined) retireRemoteDirectoryPreference(false)
                    })
                    remoteDirectoryPreference = { capture, unsubscribeCapture, unsubscribePreference }
                    directoryCapture = undefined
                    if (!isCurrent() || !isBorrowCurrent() || !capture.isCurrent()) return
                    inputRecall.applyDirectory(directory.items, sessionId, cwd)
                    if (recallBorrowAbort === borrowController) recallBorrowAbort = undefined
                    surface.display.reseedInputRecall()
                    return
                  }
                  if (directory.kind !== 'loading') return
                  await waitRecallRetry(retryMs, borrowSignal)
                  retryMs = Math.min(retryMs * 2, 10_000)
                }
              }
              return
            }
            if (answer.kind !== 'loading') {
              // Terminal incomplete/unavailable/missing capability: stop
              // silently (an older Host is not an error-spam path).
              diag.debug('remote session recall stopped', { reason: answer.kind })
              return
            }
            await waitRecallRetry(retryMs, signal)
            retryMs = Math.min(retryMs * 2, 10_000)
          }
        } catch (error) {
          if (signal.aborted || error instanceof RemoteHistorySearchSupersededError
            || (borrowController?.signal.aborted && error === borrowController.signal.reason)) return
          diag.warn('remote session recall read failed', { session: sessionId, error: safeErrorMessage(error) })
        } finally {
          const reproofNeeded = recallReseedAfterFlight && recallSeedAbort === controller
          if (recallSeedAbort === controller) recallSeedAbort = undefined
          if (recallBorrowAbort === borrowController) recallBorrowAbort = undefined
          unsubscribeDirectory?.()
          directoryCapture?.dispose()
          if (reproofNeeded && !cleanedUp && ownership.currentSessionId() === sessionId
            && ownership.generation() === ownerGeneration) scheduleRemoteRecallSeed(sessionId)
        }
      }, { diag, sessionId: () => sessionId })
    }
    const ensureRemoteRecallGenerationWatch = (): void => {
      if (remoteSources === undefined || recallSeedGenerationUnsubscribe !== undefined) return
      recallSeedGenerationUnsubscribe = remoteSources.commandSource.subscribeConnectionGeneration(() => {
        const sessionId = ownership.currentSessionId()
        if (cleanedUp || lifecycleController.signal.aborted) return
        // A carrier rollover is a DIFFERENT scope even while sessionless: the
        // old carrier's local rows and the mounted mirror are discarded before
        // the new generation is read (never inferred same Host).
        const rebound = bindRecallScope(sessionId)
        surface.resetActionCards()
        if (sessionId !== undefined) {
          surface.setActionCardView(remoteSources?.sessionFacts.actionCards?.(sessionId), sessionId)
        }
        if (rebound) {
          recallBorrowGeneration += 1
          recallRecoveryPending = false
          surface.display.resetInputRecallScope()
        }
        if (sessionId !== undefined && remoteIngressHandle !== undefined) scheduleRemoteRecallSeed(sessionId)
      })
    }
    ensureRemoteRecallGenerationWatch()

    /** Release the recall generation subscription without letting a throwing
     *  surface disposer truncate the remaining owner teardown. */
    const retireRemoteRecallGenerationWatch = (): void => {
      const unsubscribe = recallSeedGenerationUnsubscribe
      recallSeedGenerationUnsubscribe = undefined
      if (unsubscribe === undefined) return
      try {
        unsubscribe()
      } catch (error) {
        try {
          diag.error('session recall generation unsubscribe failed', { error: safeErrorMessage(error) })
        } catch {
          // No lower sink.
        }
      }
    }
    const disposeRemoteLiveSurface = (): void => {
      surface.resetActionCards()
      // H1: a retired Remote live surface (owner switch, generation rollover,
      // watch re-init, teardown) no longer proves the Host Agent state. Stop
      // accepting it as this Pane's registered status FIRST; an already
      // registered Pane is withdrawn with an ordered `release-agent` while the
      // old watch is still the authority (never a fabricated `idle`).
      herdrReporter?.setQualified(false)
      disposeRemoteInitRetry()
      cancelRemoteRecallSeed()
      recallBorrowGeneration += 1
      recallRecoveryPending = false
      recallReseedAfterFlight = false
      // Keep the generation observer alive across owner/init replacement: it
      // IS the root's rollover signal. It is released only at the final
      // lifecycle abort, where the same disposal also runs.
      if (lifecycleController.signal.aborted) retireRemoteRecallGenerationWatch()
      retireRemoteProgressGeneration()
      remoteIngressHandle?.dispose()
      remoteIngressHandle = undefined
      remoteProgressHandle?.dispose()
      remoteProgressHandle = undefined
    }
    /** The ONE immediate init retry already granted to an attempt: keyed by the
     *  TUI owner generation AND the Connection generation, so a NEW owner init
     *  always gets its single retry while a repeat failure inside the same
     *  attempt falls back to the official channel (no recursion, no stale
     *  marker blocking a later attempt — the exact-binding transport identity is
     *  narrower than the Connection generation, so an owner attempt is the
     *  honest budget unit). */
    let lastInitRetry: { readonly ownerGeneration: number; readonly connectionGeneration: unknown } | undefined
    /** Arm the official-signal retry for one FAILED attempt (the production
     *  helper owns the attempt fence, the official-channel wakeup and the
     *  same-tick re-check; see `app/bootstrap/remote-init-retry.ts`). */
    const armInitRetry = (sessionId: string, failedAttemptGeneration: number): void => {
      if (remoteSources === undefined || remoteInitRetryHandle !== undefined) return
      const sources = remoteSources
      remoteInitRetryHandle = armRemoteInitRetry({
        isCleanedUp: () => cleanedUp,
        currentSessionId: () => ownership.currentSessionId(),
        ownerGeneration: () => ownership.generation(),
        connectionGeneration: () => sources.commandSource.connectionGeneration(),
        subscribeConnectionGeneration: listener => sources.commandSource.subscribeConnectionGeneration(listener),
        runInit: () => initRemoteLiveSurface(sessionId),
        runDetached: (name, run) => runDetached(name, run, { diag, sessionId: () => sessionId }),
      }, sessionId, failedAttemptGeneration)
    }
    lifecycleController.signal.addEventListener('abort', disposeRemoteLiveSurface, { once: true })

    /**
     * S3-R0: the ONE in-flight window re-fold of the current Remote main owner.
     * A recovery notification only marks INTENT: this pump serializes the async
     * re-folds, acknowledges the committed revision through the ingress handle,
     * and runs again when a newer official revision arrived while it folded (the
     * ingress re-fires on every revision, so this is never a busy loop). It
     * NEVER disposes or re-creates the ingress: reconciling a window is not an
     * owner replacement, and a second publisher must never appear.
     */
    let remoteRefoldInFlight = false
    let remoteRefoldPending = false
    /** The pending reconcile request (queued + whether it may re-measure the
     *  context); a paging wakeup must not, a recovery always does. */
    let remoteRefoldRequest: RemoteRefoldRequestState = IDLE_REMOTE_REFOLD_REQUEST
    const pumpRemoteWindowRefold = (): void => {
      if (remoteRefoldInFlight) return
      remoteRefoldInFlight = true
      runDetached('remote window refold', async () => {
        try {
          while (remoteRefoldPending) {
            remoteRefoldPending = false
            const handle = remoteIngressHandle
            const sessionId = ownership.currentSessionId()
            const refoldOwner = ownership.owner()
            const refoldGeneration = ownership.generation()
            if (cleanedUp || handle === undefined || sessionId === undefined || refoldOwner === undefined) return
            // A recovery reconcile can reveal facts the early Session seed
            // never saw. Invalidate an INSTALLED borrow and any pending borrow
            // admission now; the original Session seed merge stays intact.
            // A paging reconcile must not revoke a valid borrow.
            if (remoteRefoldRequest.measure) invalidateRecallBorrowForRecovery()
            // The old window's working-fold proof is VOID: rehydrateFromWindow
            // re-seeds it from the NEW window's fold.
            invalidateWorkingFold()
            // Consume the request BEFORE the read: a wakeup that lands during the
            // await must fold into a fresh state (a paging wakeup during an
            // in-flight recovery reconcile still keeps its no-measure decision).
            const measure = remoteRefoldRequest.measure
            remoteRefoldRequest = IDLE_REMOTE_REFOLD_REQUEST
            const outcome = await presentation.rehydrateFromWindow(sessionId, { measure })
            if (cleanedUp || remoteIngressHandle !== handle) return
            // An uncommitted re-fold (fence-dropped read) leaves the handle
            // recovering: the next official revision / open transition wakes us.
            if (outcome === undefined) continue
            if (handle.acknowledgeWindowRefold(outcome.proof)) {
              surface.setTranscriptSearchCoverage(outcome.hasMore ? 'loaded-history-with-more' : 'loaded-history')
              // R3-F2: a retained ingress recovers across a Connection rollover
              // via window refold ack rather than destructive re-init; hand the
              // exact acknowledged transport generation to first-owner readiness
              // (a no-op once the owner is already ready).
              if (ownership.owner() === refoldOwner
                && ownership.currentSessionId() === sessionId
                && ownership.generation() === refoldGeneration) {
                sessionRuntime.markLiveHydrateReady(refoldOwner, refoldGeneration, outcome.proof.generation)
                backend.catalog.models.markSessionCurrent?.(sessionId)
                recallRecoveryPending = false
                if (recallReseedAfterFlight) scheduleRemoteRecallSeed(sessionId)
              }
              return
            }
          }
        } finally {
          remoteRefoldInFlight = false
          // A wakeup that landed between the last check and this point must not
          // be lost (the notification is never a timer: the ingress re-fires it
          // on the next official revision).
          if (remoteRefoldPending) pumpRemoteWindowRefold()
        }
      }, { diag, sessionId: () => ownership.currentSessionId() })
    }
    const requestRemoteWindowRefold = (sessionId: string, reason?: RemoteRefoldReason): void => {
      if (cleanedUp || ownership.currentSessionId() !== sessionId) return
      remoteRefoldRequest = requestRemoteRefold(remoteRefoldRequest, reason)
      remoteRefoldPending = true
      pumpRemoteWindowRefold()
    }

    /**
     * Initialize the WHOLE Remote live surface for one session: hydrate
     * through the reader (the owner was proven current by the caller's
     * commit order), then subscribe the official eventSource ingress. The
     * ingress routes durable events through the SAME surface event routing
     * and transient chunks through the SAME assistant-input entry the
     * Direct branch uses — one canonical pipeline, two ingress owners.
     */
    /** The newest init attempt: an older in-flight init bails before it installs
     *  an ingress, so two attempts can never become two publishers. */
    let remoteInitAttempt = 0
    const initRemoteLiveSurface = async (
      sessionId: string,
      readiness?: { notReady(reason: string): void },
    ): Promise<void> => {
      if (remoteSources === undefined || cleanedUp) {
        readiness?.notReady(cleanedUp ? 'surface disposed before live hydration' : 'remote live surface sources are unavailable')
        return
      }
      const attempt = ++remoteInitAttempt
      disposeRemoteLiveSurface()
      // Re-bind the root scope with the CURRENT carrier (a reconnect may have
      // replaced it) before this init reads anything.
      ensureRemoteRecallGenerationWatch()
      if (bindRecallScope(sessionId)) surface.display.resetInputRecallScope()
      // §6.5 lifecycle fence (subscribe side): the token is captured BEFORE
      // the hydrate await; a superseded owner (switch/new/fork or a same-id
      // rollover — every commit shape bumps the generation) must not install
      // its ingress over the newer owner's surface.
      const initGeneration = ownership.generation()
      const hydrate = await presentation.initLiveRemoteSession(sessionId)
      if (cleanedUp) {
        readiness?.notReady('surface disposed during live hydration')
        return
      }
      // A newer attempt (a same-id owner commit, another retry) superseded this
      // one while it hydrated: it must not install anything.
      if (attempt !== remoteInitAttempt) {
        readiness?.notReady('live hydration attempt was superseded')
        return
      }
      if (ownership.currentSessionId() !== sessionId || ownership.generation() !== initGeneration) {
        readiness?.notReady('live owner changed during hydration')
        return
      }
      // An uncommitted hydrate means either a superseded owner (fenced above)
      // or an unavailable transport. The latter must NOT complete as a healthy
      // init: without a transcript and without an ingress, only an unrelated
      // owner commit could ever recover it. Arm the OFFICIAL generation-driven
      // retry instead (plan §2.2/§2.5: an explicit not-ready state completed by
      // a real signal, never a poll).
      if (hydrate === undefined) {
        readiness?.notReady('remote live hydration was not committed')
        const liveGeneration = remoteSources.commandSource.connectionGeneration()
        if (liveGeneration === undefined) {
          // The transport is absent right now: wait for the OFFICIAL generation.
          armInitRetry(sessionId, initGeneration)
        } else {
          const attempt = { ownerGeneration: initGeneration, connectionGeneration: liveGeneration }
          const alreadyRetried = lastInitRetry !== undefined
            && lastInitRetry.ownerGeneration === attempt.ownerGeneration
            && Object.is(lastInitRetry.connectionGeneration, attempt.connectionGeneration)
          if (!alreadyRetried) {
            // The generation is already live: the hydrate was dropped by a
            // transport IDENTITY change between its read and its commit (the
            // owner fences above passed). Re-run the init ONCE for THIS attempt
            // — never a loop (a repeat failure inside the attempt falls back to
            // the official channel) and never a stale marker for a later owner
            // attempt (a new owner commit grants its own retry).
            lastInitRetry = attempt
            runDetached('remote live surface retry', () => initRemoteLiveSurface(sessionId), {
              diag,
              sessionId: () => sessionId,
            })
          } else {
            armInitRetry(sessionId, initGeneration)
          }
        }
        return
      }
      // A committed init releases the attempt's retry budget.
      lastInitRetry = undefined
      surface.setTranscriptSearchCoverage(hydrate.hasMore ? 'loaded-history-with-more' : 'loaded-history')
      // Seed the compaction working-fold cache from the PROVEN cold-hydrate
      // fold (no first-use gap: the first settle reads the authoritative
      // complete-window answer, never the bare running bit).
      // Stamp the fold with the token the HYDRATE was fenced under (carried
      // on the outcome) — NOT a fresh capture here: a transport rollover
      // between the hydrate's inner check and this seed must leave the entry
      // non-current, so every later read misses it.
      seedWorkingFold({
        generation: initGeneration,
        sessionId,
        transportToken: hydrate.transportToken,
        fold: hydrate.working,
        proven: hydrate.proven,
      })
      remoteIngressHandle = remoteSources.liveIngress.subscribe(sessionId, {
        onDurableEvent: (id, event) => {
          if (id === sessionId && isAcceptedHostInput(event)) {
            if (inputRecall?.revokeDirectory() === true) surface.display.reseedInputRecall()
            if (inputRecall?.takeReseedNeeded() === true) {
              // Do not cancel an original Host seed just because acceptance
              // landed: it still owns legitimate older rows. Let it settle,
              // then run exactly one replacement read with the new facts.
              if (recallSeedAbort === undefined) scheduleRemoteRecallSeed(sessionId)
              else recallReseedAfterFlight = true
            }
          }
          // The discardable working fold advances FIRST: the SAME event's
          // matched compaction settle (inside routeSessionEvent) must observe
          // the live turn boundary synchronously, not a stale hydrate value.
          observeWorkingTurnBoundary(id, event)
          surface.routeSessionEvent({ id }, event as SessionEvent)
          // The live routing just handled (and measured) this event: record the
          // measure boundary so a later window reconcile never re-measures one
          // the live path already did.
          presentation.noteLiveMeasureEvent(id, event as { readonly type: unknown; readonly data?: unknown })
        },
        onLiveInput: (input) => {
          // Defense in depth: the ingress fences by exact binding + Connection
          // generation, and the handle is disposed on every rollover; a
          // residual stale input (session no longer current) must not reach
          // the presentation.
          if (input.sessionId !== ownership.currentSessionId()) return
          if (input.kind === 'chunk' && isAssistantTokenDelta(input.chunk)) {
            submission.markLatency(input.sessionId, 'assistant.first')
          }
          surface.applyAssistantInput(input)
        },
        onSessionSnapshotChanged: (id) => {
          // An official snapshot change (e.g. a beginSubmission echo or a
          // running flip) re-joins the pending pane from the official
          // sources — the same refresh the Direct event routing performs.
          if (id !== ownership.currentSessionId() || cleanedUp) return
          surface.refreshPendingInput()
        },
        onProjectionsChanged: (id, changedKeys) => {
          // The official projection faces carry current values the Session
          // snapshot NEVER does (the Session snapshot has no projection
          // values): a model/preset/title/goal/todos/usage/context change made
          // by the Host or another Client must reach this surface now, not at
          // the next unrelated refresh.
          if (id !== ownership.currentSessionId() || cleanedUp) return
          // Re-apply only the `title`/`goal`/`todos` current facts this path
          // owns. The commit writes `sessionTitle` through the app, whose
          // setter always fires the title-change callback; running it for
          // unrelated high-frequency projections (tokenUsage/context/...)
          // would rewrite OSC 0 on every such frame. `status.refresh()` below
          // still paints every other projection fact.
          if (changedKeys.includes('title') || changedKeys.includes('goal') || changedKeys.includes('todos')) {
            presentation.applySessionCurrentFacts(id)
          }
          if (changedKeys.includes('actionCards')) {
            surface.setActionCardView(remoteSources.sessionFacts.actionCards?.(id), id)
          }
          if (changedKeys.includes('modelSelection')) backend.catalog.models.markSessionCurrent?.(id)
          status.refresh()
          status.updateWelcomeCard()
          // The effective working directory owns the OSC 0 identity fallback:
          // refresh it only when THIS batch really carried the
          // `workingDirectory` projection. The projection notification cannot
          // assume the `working-directory/change` event has already routed
          // (the two channels publish independently), and unrelated
          // token/context updates must never rewrite the title. OSC 7 stays
          // Remote fail-closed: no `refreshTerminalCwd()` here.
          if (changedKeys.includes('workingDirectory')) status.refreshTerminalTitle()
          // The ingress also follows the official `inbox` projection: a queued
          // or steering occurrence written by ANOTHER Client reaches the ONE
          // pending pane only after that projection value lands, so re-join the
          // presentation here instead of guessing from the durable event.
          // Unrelated high-frequency projections only refresh status above.
          if (changedKeys.includes('inbox')) surface.refreshPendingInput()
        },
        onWindowRefoldRequired: (id, reason) => {
          // S3-R0: the incremental sequence is no longer trustworthy (generation
          // rollover, revision discontinuity, window replace/prepend, missing
          // change, hydrate gap). The fold OWNER re-folds the CURRENT official
          // window — never a destructive surface dispose/re-init (that path
          // releases the ONE live ingress before its ownership-fenced hydrate can
          // abort, which is how a reconnect used to leave the transcript on the
          // dead window). The ingress handle stays the SINGLE publisher.
          requestRemoteWindowRefold(id, reason)
        },
      }, { revision: hydrate.revision, transportToken: hydrate.transportToken })
      surface.setActionCardView(remoteSources.sessionFacts.actionCards?.(sessionId), sessionId)
      const hydratedOwner = ownership.owner()
      const hydratedConnGen = remoteSources.commandSource.connectionGeneration()
      if (hydratedOwner !== undefined
        && ownership.currentSessionId() === sessionId
        && ownership.generation() === initGeneration
        && hydratedConnGen !== undefined
        && remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, hydrate.transportToken)) {
        sessionRuntime.markLiveHydrateReady(hydratedOwner, initGeneration, hydratedConnGen)
        // Projection faces have no public generation watermark and can retain
        // pre-reset values during reconnect. This fenced official hydration is
        // the model catalog's proof that the current binding may answer again.
        backend.catalog.models.markSessionCurrent?.(sessionId)
      }
      // S3-R0: the Remote ingress now owns event delivery for this committed
      // owner (it is subscribed and its own hydrate→subscribe gap recovery is
      // armed), so the opening journal's pre-commit buffering window is OVER.
      // Without this, events arriving between the hydrate and the transition's
      // `clearOpening` are recorded and then DISCARDED at clear (the surface is
      // already live, so nothing merges the cut) — a real lost-event window that
      // a reconnect's fresh generation can land in.
      surface.openingJournal.close(sessionId)
      // PR2-C: the post-hydration detached recall-seed tail. Same-scope local
      // recall stays available while this read is in flight.
      scheduleRemoteRecallSeed(sessionId)
      // R2 §7.1/§7.2/§7.3: the Remote terminal-progress authority. The Host
      // evidence stream is the ONLY writer of the main interval on this branch
      // (the durable ingress above keeps feeding the transcript and is gated
      // out of the local fold by `mainProgressAuthority`). The completion owner
      // is re-committed to THIS session id here, so an owner switch, a
      // window/reconnect re-init and an Agent replacement all reset the
      // controller's `seenRunning` — an earlier running edge plus a later idle
      // can never fabricate a completion. The snapshot the watch opens with
      // re-asserts the Host's authoritative display state; a settled snapshot is
      // committed by `Surface.applyRemoteMainProgress` (never notified).
      surface.setCompletionOwner(sessionId)
      surface.setScheduledTaskCount(sessionScheduleObserver?.countForSession(sessionId) ?? 0)
      /** Whether this owner attempt's generation-lifecycle fail-closed has
       *  suspended background progress, so the next watch's start must
       *  re-hydrate the Task Center once. A stream failure recovers through
       *  the next generation change, whose fail-closed always runs first. */
      let progressFailedClosed = false
      /** Start the ONE progress watch pinned to one official generation. */
      const startProgressWatch = (watchedGeneration: unknown): void => {
        remoteProgressHandle?.dispose()
        remoteProgressHandle = undefined
        const progressController = new AbortController()
        remoteProgressHandle = {
          dispose: () => { progressController.abort(new Error('remote terminal progress watch disposed')) },
        }
        runDetached('remote terminal progress watch', async () => {
          let failed = true
          try {
            await consumeRemoteTerminalProgress(
              remoteSources.terminalProgress,
              sessionId,
              progressController.signal,
              {
                isCurrent: () => !cleanedUp
                  && ownership.currentSessionId() === sessionId
                  && ownership.generation() === initGeneration,
                onFact: fact => {
                  surface.applyRemoteMainProgress(fact, sessionId)
                  // H1: only a frame the existing currentness/binding fences
                  // accepted can qualify this Pane. The publish that follows reads
                  // the JUST-COMMITTED logical status, so a stale queued state from
                  // a previous qualification is never replayed.
                  herdrReporter?.setQualified(true)
                },
              },
            )
            failed = false
          } catch (error) {
            // A generation change voids the watch's captured identity: the
            // generation lifecycle owns the replacement, not the detached task.
            if (!Object.is(remoteSources.commandSource.connectionGeneration(), watchedGeneration)) {
              failed = false
              return
            }
            throw error
          } finally {
            // A real stream failure must not leave a stale `working` on the
            // terminal. A generation change is handled by the official
            // lifecycle above and never fabricates an idle completion.
            if (failed && !cleanedUp
              && ownership.currentSessionId() === sessionId
              && ownership.generation() === initGeneration
              && !progressController.signal.aborted
              && Object.is(remoteSources.commandSource.connectionGeneration(), watchedGeneration)) {
              herdrReporter?.setQualified(false)
              surface.failClosedRemoteProgress(sessionId)
            }
          }
        }, { diag, sessionId: () => sessionId })
      }
      /** The ONE generation lifecycle of this owner attempt: valid -> undefined
       *  releases immediately; undefined -> valid starts the first/next watch;
       *  a first arm that is already `undefined` keeps the official listener. */
      const progressGeneration = armRemoteProgressWatchGeneration({
        isCleanedUp: () => cleanedUp,
        currentSessionId: () => ownership.currentSessionId(),
        ownerGeneration: () => ownership.generation(),
        sessionId,
        ownerGenerationAtInit: initGeneration,
        connectionGeneration: () => remoteSources.commandSource.connectionGeneration(),
        subscribeConnectionGeneration: listener => remoteSources.commandSource.subscribeConnectionGeneration(listener),
        // H1 plan Step 4: revoke the external qualification FIRST, then run
        // the ORIGINAL terminal presentation fail-closed, so the conservative
        // idle can never be published to the Pane while the native OSC 9;4 /
        // 7501 state is still cleaned up. A new generation requalifies only
        // through the next watch's authoritative Host snapshot.
        revokeQualification: () => { herdrReporter?.setQualified(false) },
        failClosedPresentation: () => {
          progressFailedClosed = true
          surface.failClosedRemoteProgress(sessionId)
        },
        disposeWatch: () => {
          remoteProgressHandle?.dispose()
          remoteProgressHandle = undefined
        },
        startWatch: generation => {
          const recovering = progressFailedClosed
          progressFailedClosed = false
          startProgressWatch(generation)
          if (recovering) {
            surface.refreshTasks()
            surface.refreshAgents()
          }
        },
      })
      remoteProgressGenerationHandle = progressGeneration
      progressGeneration.observeCurrent()
    }

    /** The transition gate protects ordinary session surface changes — `/new`,
     * `/sessions` switch/open and first-session creation — from interleaving.
     * Fork dispatch is intentionally outside this destructive queue: Host
     * publication may outlive local navigation, while the visible adoption and
     * old-owner retirement use a short gated handoff.
     * @see SessionTransitionGate */
    // (The transition gate and operation barrier are constructed BEFORE the
    // first Agent can exist — see the hoisted declarations above — so the
    // retirement coordinator is fully wired before any owner is created.)

    /** The ordinary session-transition transaction. Its canonical ordering
     * lives in `runTransitionTo` (app/session/transition.ts — unit-tested): run
     * caller preflight, create/open the child, commit the visible handle
     * synchronously, then release the replaced Client reference and refresh the
     * child surface. Published children are never treated as if they did not
     * exist, and callers use this only inside the gate. */

/** Extract the live in-process agent from a transition next value: the
 * Direct SessionHandle carries it via direct.agent; an AgentHandle IS the
 * agent handle. A Remote handle carries no Direct agent: it carries exactly one
 * Client generation reference (`SessionHandle.client`), which a composing
 * Remote runner WILL release through `clientOwnerOf()`. This Direct runner does
 * not take that owner over yet — the Remote caller-side handoff is deferred to
 * Remote production composition (M2+/M3). */
// transition agent/handle extraction lives in runtime/session-lifecycle-port.ts
// (ownerHandleOf / directAgentOf) so the runner AND the contract tests share
// the exact extraction the transition commit uses.


    // Footer state: model label, cwd, git branch, turn/step counters, and
    // the stats line (LLM timing, tokens, context pressure).
    const cwd = process.cwd()
    // A5b-5: the client-local platform policy (clipboard + external editor).
    // Client-local by contract (no Host port); constructed before the command
    // owner because that owner consumes the copy policy.
    const clientActions = createClientActions()
    // A5b-5: the TuiApp application-event owner. Declared here (before the
    // command owner and the mount) so the command owner's `/rewind` seam can
    // reach it late-bound and the mount below can hand its adapter over. It is
    // ASSIGNED once every owner it depends on exists, before `surface.start`.
    let applicationEvents: ApplicationEventsOwner
    /**
     * PR-Q: the ONE application-level Queue manager. Declared before the
     * command surface (whose `/queue` seam reads it late-bound) and assigned
     * before `surface.start`, which attaches the mounted renderer's
     * presentation.
     */
    let queueManager: QueueManagerController | undefined
    /** Main-only Worktree controller: hoisted before the command surface and
     *  surface-lifecycle closures; instantiated after the submission runtime
     *  binds. */
    let worktreeController: WorktreeController | undefined
    /** Native Timeline controller: hoisted before the submission command hook. */
    let timelineController: TimelineController | undefined
    // A5b-3b-2: the command authority/state machine + the TuiCommandRunner
    // facade owner. Constructed before the surface cleanup closure can run; the
    // runner facade is built later, after the semantic command runtime binds.
    // Every owner below is read live (getter/closure), so this site's order is
    // irrelevant and no capability can go stale.
    // Explicit annotation: the Direct seams below read the owner back
    // (late-bound through `command`), so the initializer cannot drive inference.
    // M6-1 F8: the ONE per-runner session-policy observation owner, created
    // BEFORE both consumers (the command surface here, the status runtime
    // below) so they share the SAME object reference. Its invalidation
    // triggers: session-scope owner changes, Connection generation changes
    // (Remote), and the canonical session-event knob routing below. The
    // late-bound `statusRuntimeRef` lets the observation repaint the footer
    // without a creation-order cycle (the status runtime is constructed
    // after this block).
    let statusRuntimeRef: StatusRuntime | undefined
    const sideCommandResult = (result: SideOperationResult): import('@deepseek-ai/dsh-commands').CommandResult =>
      mapSideCommandResult(
        result,
        companionMode ? undefined : text => { surface.display.notify(text, 'info') },
      )
    const sessionPolicyObservation = createSessionPolicyObservation({
      read: (sessionId, signal) => backend.sessionPolicy.read(sessionId, signal),
      generation: (): object | undefined =>
        remoteSources.commandSource.connectionGeneration() as object | undefined,
      isSubjectCurrent: sessionId => ownership.currentSessionId() === sessionId
        || viewerRef?.read()?.id === sessionId
        || (sideSurfaceRef?.isActive() === true && sideSurfaceRef.activeSideSessionId() === sessionId),
      canStartRead: () => !ownership.gate.busy,
      diag,
    })
    // The status owner repaints only on COMMITTED reads. A revocation inside
    // an owner-commit callback must not trigger a full status refresh (it
    // could read the published-but-uninitialized owner's Host projections);
    // the status facts still leave the screen at the generation boundary via
    // the command surface's explicit `refresh()`, and every later display
    // refresh sees the revoked `checking` snapshot.
    const disposePolicyObservation = sessionPolicyObservation.subscribe(event => {
      if (event === 'committed') statusRuntimeRef?.refresh()
    })
    // Scope/generation changes revoke every committed snapshot WITHOUT a
    // synchronous re-read: the next display refresh starts the new subject's
    // controlled read (the subject-keyed lazy read). A refresh started inside
    // this owner-commit callback would otherwise read the published-but-not-
    // yet-initialized owner's Host projections during the transition window.
    const disposePolicyScopeInvalidation = ownership.subscribeScopeInvalidation(() => {
      // The owner commit's synchronous stack must never reach a Host
      // projection read: revoke the truth (the open Settings page repaints to
      // `checking`) and request ONE display refresh only AFTER the transition
      // settles, when the read-admission fence opens and the new subject's
      // controlled read may start.
      sessionPolicyObservation.invalidate()
      runDetached('session policy refresh', async () => {
        await ownership.gate.whenSettled()
        statusRuntimeRef?.refresh()
      }, { diag, sessionId: () => ownership.currentSessionId() })
    })
    lifecycleController.signal.addEventListener('abort', () => {
      disposePolicyObservation()
      disposePolicyScopeInvalidation()
      sessionPolicyObservation.dispose()
    }, { once: true })
    /** SB-3 §2.4: the ONE unresolved-content predicate of the current Session.
     *  It is read synchronously at dispatch and includes the undo-retention
     *  lease and uncommitted forwarded forms, so an archive gesture can never
     *  strand content that the composer string alone does not show.
     *
     *  The TEXT side is the MAIN draft OR the visible editor draft: while an
     *  interactive child viewer owns the editor, `getDraft()` is the CHILD's
     *  current draft and `mainDraft()` is the parked main A. Reading only one
     *  of them would call an editing Session "empty" (its own visible child
     *  draft is local content this Client still carries). A one-shot viewer
     *  reports the parked main draft through BOTH accessors, so its read-only
     *  placeholder never becomes content. */
    const hasUnresolvedCurrentContent = (sessionId: string): boolean => {
      if (ownership.currentSessionId() !== sessionId) return false
      const composer = surface.composer
      const mainDraft = composer.mainDraft?.() ?? composer.getDraft()
      const editorDraft = composer.getDraft()
      return mainDraft !== ''
        || editorDraft !== ''
        || draftImages.values().length > 0
        || draftFiles.values().length > 0
        || submissionRuntime.hasPendingQueueRecall()
        || surface.hasReloadBlockingInteraction()
    }
    // SB-3: the ONE archive/unarchive action owner. It is constructed before
    // the command surface so the runner can expose it to the Session Browser,
    // and its content predicate is late-bound to the runner's draft owners
    // (they are initialized later in this same composition).
    const selectedSessionTitle = backend.selectedSessionTitle
    interface CurrentRenameAuthority {
      readonly kind: 'current'
      readonly sessionId: string
      readonly scope: ReturnType<typeof sessionScope.captureLive>
      readonly backend: import('../runtime/selected-session-title-port.ts').SelectedSessionTitleAuthority
    }
    const admitCurrentRename = (sessionId: string): SelectedSessionTitleAdmission => {
      if (selectedSessionTitle === undefined) {
        return { kind: 'unavailable', message: 'Selected Session rename is unavailable' }
      }
      const scope = sessionScope.captureLive()
      if (scope === undefined || scope.sessionId !== sessionId) {
        return { kind: 'unavailable', message: 'Session scope changed before the title edit' }
      }
      const admission = selectedSessionTitle.admitCurrent(sessionId)
      if (admission.kind !== 'editable') return admission
      const authority: CurrentRenameAuthority = {
        kind: 'current',
        sessionId,
        scope,
        backend: admission.authority,
      }
      return { kind: 'editable', authority }
    }
    const currentRename = async (
      intent: SessionRenameStoredIntent,
      title: string,
      liveAdmission?: import('./command/session-archive-action.ts').SessionRenameLiveAdmission,
    ) => {
      if (selectedSessionTitle === undefined) {
        return { kind: 'unavailable' as const, message: 'Selected Session rename is unavailable' }
      }
      if (!intent.current) return { kind: 'stale' as const }
      const authority = intent.authority as Partial<CurrentRenameAuthority>
      const sessionId = intent.target.sessionId
      if (authority.kind !== 'current'
        || authority.sessionId !== sessionId
        || authority.scope === undefined
        || authority.scope.sessionId !== sessionId
        || authority.backend === undefined) {
        return { kind: 'stale' as const }
      }
      const scope = authority.scope
      if (scope === undefined) return { kind: 'stale' as const }
      try {
        return await sessionRuntime.withWriter(scope, () =>
          selectedSessionTitle.renameCurrent(sessionId, title, authority.backend!, liveAdmission))
      } catch (error) {
        if (error instanceof SessionScopeSupersededError || error instanceof SessionArchivedAdmissionError) {
          return { kind: 'stale' as const }
        }
        if (error instanceof TransitionInProgressError) return { kind: 'busy' as const }
        throw error
      }
    }
    const sessionArchiveAction = new SessionArchiveActionOwner({
      mutation: backend.sessionArchiveMutation,
      observation: workspaceArchive,
      hasUnresolvedContent: hasUnresolvedCurrentContent,
      currentSessionId: () => ownership.currentSessionId(),
      ...(selectedSessionTitle === undefined ? {} : { selectedTitle: selectedSessionTitle }),
      admitCurrent: admitCurrentRename,
      currentRename,
      // SB-4C: the publication-only runtime operation. The action owner supplies
      // the ONE combined gesture + live root-archive admission; the runtime adds
      // its own surface/lifecycle/navigation currentness at the real dispatch cut.
      onForkSession: (target, canDispatch) =>
        sessionRuntime.forkSelectedSession(target.sessionId, canDispatch),
      // SB-5: a proved delete ACK revokes the exact next-create selection, and
      // one dispatched Folder write holds the SAME reload gate the queue and
      // command writes already use, until its official settlement only.
      workspaceNextIntent,
      beginClientWrite: () => submission.beginClientWrite(),
      diag,
    })
    const openSchedule = (): CommandResult => openScheduleWorkspace({
      port: backend.schedule,
      sessionReader: backend.sessionReader,
      app: () => surface.app,
      runOwned: (label, task) => { runOwned(label, task, { diag }) },
      captureSessionSwitch: captureScheduleSessionSwitch(
        () => sessionScope.capture(),
        (sessionId, scope) => sessionRuntime.switchSessionOutcome(sessionId, scope),
      ),
      prefillComposer: (prompt) => { prefillScheduleComposer(surface.composer, prompt) },
    })
    const command: CommandSurface<ModelSelection, Agent> = createCommandSurface<ModelSelection, SessionId, Agent>({
      ctx,
      diag,
      signal: lifecycleController.signal,
      app: () => app,
      openTerminalsHub: () => surface.openSessionHub('terminals'),
      modelPresentation: () => surface.modelPresentation,
      // M5-W PR-C: the mounted native `/web` presenter (absent on PiTui and on
      // a TSP pane that did not negotiate its kinds).
      webPresentation: () => surface.webPresentation,
      // PO-5E: the mounted native `/acp` presenter, read through the SAME live
      // surface getter.
      acpPresentation: () => surface.acpPresentation,
      sessionBrowserPresentation: () => surface.sessionBrowserPresentation,
      sessionBrowserStatus: () => override.sessionBrowserStatus,
      worktreeCleanup: {
        available: () => worktreeController?.worktreeCleanupAvailable() === true,
        read: async (sessionId, revision) => {
          const controller = worktreeController
          if (controller === undefined) {
            return { kind: 'unavailable' as const, message: 'Worktree cleanup is unavailable' }
          }
          return await controller.worktreeCleanup(sessionId, revision)
        },
        subscribeInvalidation: listener =>
          worktreeController?.subscribeWorktreeCleanupInvalidation(listener) ?? (() => {}),
      },
      workspaceArchive: () => workspaceArchive,
      viewedSubagent: () => {
        const viewed = viewerRef?.read()
        if (viewed === undefined) return undefined
        return {
          parentSessionId: viewed.parentSessionId,
          childSessionId: viewed.id,
          mode: viewed.mode,
          access: viewed.access,
          viewerGeneration: surface.app.getViewerGeneration(),
        }
      },
      activeSide: () => sideSurfaceRef?.activeSideRef(),
      withSideWriter: (side, task) => {
        if (sideSurfaceRef === undefined) return Promise.resolve(undefined)
        return sideSurfaceRef.withSideWriter(side, task)
      },
      lastSideAssistantText: (side, offset) => sideSurfaceRef?.lastSideAssistantText(side, offset),
      sidechatAvailable: () => backend.sidechat.available(),
      sidechatControl: {
        openNewSide: async () => sideCommandResult(
          sideSurfaceRef === undefined
            ? { kind: 'error', text: 'Side conversations are unavailable.' }
            : await sideSurfaceRef.openNewSide(),
        ),
        openNewSideWithPrompt: async prompt => sideCommandResult(
          sideSurfaceRef === undefined
            ? { kind: 'error', text: 'Side conversations are unavailable.' }
            : await sideSurfaceRef.openNewSide(prompt),
        ),
        exitSideToMain: (options) => {
          if (options?.restoreMainDraft === false) {
            if (sideSurfaceRef?.isActive() === true) {
              sideSurfaceRef.exitToMain({ restoreMainDraft: false })
            }
            return { kind: 'success' }
          }
          if (viewerRef?.isViewing() === true) {
            viewerRef.exitView()
            return { kind: 'success' }
          }
          if (sideSurfaceRef?.isActive() === true) {
            sideSurfaceRef.exitToMain({ restoreMainDraft: true })
            return { kind: 'success' }
          }
          if (!companionMode) surface.display.notify('Already in the main conversation', 'info')
          return { kind: 'success', text: 'Already in the main conversation' }
        },
        quoteSideToMain: async () => sideCommandResult(
          sideSurfaceRef === undefined
            ? { kind: 'error', text: '/side quote can only be used inside a side conversation.' }
            : await sideSurfaceRef.quoteSideToMain(),
        ),
        toggleSide: async () => sideCommandResult(
          sideSurfaceRef === undefined
            ? { kind: 'error', text: 'Side conversations are unavailable.' }
            : await sideSurfaceRef.toggle(),
        ),
        openSideList: () => surface.openSessionHub('side'),
      },
      selectSubagentModel: (request, signal) => backend.subagent.selectModel(request, signal),
      sessionBrowserView: () => sessionBrowserView,
      sessionArchiveAction: () => sessionArchiveAction,
      archiveEligibility: (sessionId: string) => workspaceArchive.archiveState(sessionId),
      presetPresentation: () => surface.presetPresentation,
      notify: (text, kind) => surface.display.notify(text, kind),
      liveAgent: () => undefined,
      sessionScope,
      sideScope: {
        isActive: () => sideSurfaceRef?.isActive() === true,
        captureLive: () => sideSurfaceRef?.captureLiveScope(),
        ownsScope: scope => sideSurfaceRef?.ownsScope(scope as LiveSessionScope) === true,
        isScopeCurrent: scope => sideSurfaceRef?.isScopeCurrent(scope as LiveSessionScope) === true,
        withScopeWriter: (scope, task) => {
          if (sideSurfaceRef?.ownsScope(scope as LiveSessionScope) !== true) {
            return Promise.reject(new SessionScopeSupersededError())
          }
          return sideSurfaceRef.withScopeWriter(scope as LiveSessionScope, task)
        },
      },
      ownership,
      transition: {
        pending: () => ownership.gate.busy,
        run: <T>(task: () => Promise<T> | T, navigationScope?: SessionScope): Promise<T> =>
          navigationScope === undefined
            ? ownership.gate.run(() => ownership.barrier.runTransition(async () => task()))
            : sessionRuntime.withNavigation(navigationScope, task),
      },
      prepareTransportMessage: (text: string, requestId: string) => prepareRemotePrompt(undefined, text, requestId),
      prepareSideTransportMessage: (sideSessionId: string, text: string, requestId: string) =>
        prepareRemotePrompt(sideSessionId, text, requestId),
      clientCommands: createClientCommandRegistry(parseCommand),
      remoteCommandSource: {
        readCommands: (sessionId, signal) => remoteSources.commandSource.readCommands(sessionId, signal),
        captureTransportToken: (sessionId) => remoteSources.commandSource.captureTransportToken(sessionId),
        isTransportTokenCurrent: (sessionId, token) => remoteSources.commandSource.isTransportTokenCurrent(sessionId, token),
        connectionGeneration: () => remoteSources.commandSource.connectionGeneration(),
        subscribeConnectionGeneration: (listener: () => void) =>
          remoteSources.commandSource.subscribeConnectionGeneration(listener),
      },
      remoteFacts: {
        running: (sessionId) => remoteSources.sessionFacts.running(sessionId),
        sessionStatus: (sessionId) => remoteSources.sessionFacts.sessionStatus(sessionId),
      },
      catalog: backend.catalog,
      toCatalogAgent: (agent) => agent,
      presets: {
        launch: launchPreset,
        current: () => currentPreset(),
        blank: () => sessionBlank(),
      },
      clientCwd: cwd,
      surface: {
        setNotificationMode: (mode) => surface.setNotificationMode(mode),
        setNotificationMethod: (method) => surface.setNotificationMethod(method),
        currentNotificationMode: () => surface.currentNotificationMode(),
        currentNotificationMethod: () => surface.currentNotificationMethod(),
        setTerminalProgressMode: (mode) => surface.setTerminalProgressMode(mode),
        openJobView: (jobId) => surface.openJobView(jobId),
        openTasksBrowser: (viewMode) => surface.openTasksBrowser(viewMode),
        openScheduleWorkspace: openSchedule,
        // Image UX PR3-B: the LIVE composer of the mounted renderer. Command
        // registration runs AFTER the mount, so this getter (never an eagerly
        // captured value) is what the attachment intake reads.
        composer: () => surface.composer,
        // PR-Q: `/queue` forwards to the ONE application-level manager. The
        // command itself creates no Session and performs no Host write; the
        // manager re-reads the authoritative queued projection and states the
        // empty/unavailable state itself.
        openQueueManager: () => {
          const controller = queueManager
          if (controller === undefined) return { kind: 'error', text: 'Queue management is unavailable' }
          return queueManagerCommandResult(controller.open())
        },
        openWorktree: () => worktreeController?.openEntry()
          ?? { kind: 'error', text: 'Worktree is unavailable for the current session' },
        worktreeAvailable: () => worktreeController?.isAdvertisedAvailable() === true,
        // Delivered files (PR1 / M2): the surface's own display-subject
        // decision, exposed as a function-type read capability. The runner
        // forwards it to `/deliverables`; no Folder instance crosses the seam.
        deliveredFilesSnapshot: () => surface.deliveredFilesSnapshot(),
        // TSP I-C: the ONE catalog commit forwarded to the currently mounted TSP
        // renderer. No prefetch, no await, no second catalog: the surface keeps
        // only the mount's installer reference. The PiTui branch never reaches
        // this seam (its catalog keeps going through `app.setCommandCompletions`).
        installTspCommandCompletions: (installation) => {
          surface.installTspCommandCompletions(installation)
        },
        // TSP I-D: the ONE inline-attachment stager, forwarded to the CURRENT
        // mount through the same live surface read. No stager, stake, draft or
        // attachment state is kept here.
        installTspInlineAttachmentStager: (stager) => {
          surface.installTspInlineAttachmentStager(stager)
        },
        // TSP I-C: the SAME live capability reads the submission admission already
        // uses — the mounted presenters and the display seam's ONE Task Center
        // reachability truth — sampled per catalog commit, never cached and never
        // inferred from a Tern version or a command name.
        tspCommandPickerCapabilities: () => ({
          modelPicker: surface.modelPresentation !== undefined,
          presetPicker: surface.presetPresentation !== undefined,
          acpPicker: surface.acpPresentation !== undefined,
          sessionBrowser: surface.sessionBrowserPresentation !== undefined,
          queueManager: surface.queuePresentationAvailable(),
          taskCenter: surface.display.supportsTaskCenter,
        }),
      },
      backend: {
        kind: selectedRuntime.kind,
        sessionReader: backend.sessionReader,
        schedule: backend.schedule,
        // Session Workspace PR2: the SAME selected backend's official
        // committed-Markdown read port `/transcript` already consumes. The
        // read-only Reader never wraps, caches or re-formats it here.
        sessionMarkdown: backend.sessionMarkdown,
        // PR-5/MAC-09 v2: the official CUA access port and the official
        // Plugin Manager roster the Settings Computer Use page reuses.
        cuaAccess: backend.cuaAccess,
        pluginManager: backend.pluginManager,
        // M5-U-C: the SAME official Host read port the backend resolved; the
        // command runner forwards it unchanged to the PiTUI Session Workspace.
        sessionWorkspaceFacts: backend.sessionWorkspaceFacts,
        // Session Workspace PR3: the SAME read-only Host browse port. The
        // inline Add editor lists the Host home/levels; a listing never
        // registers a Workspace or reads a Client filesystem.
        hostDirectoryBrowse: backend.hostDirectoryBrowse,
        // M6-1 F8: the SAME exact-Session policy port both the observation
        // owner and the scope-bound approval write consume.
        sessionPolicy: backend.sessionPolicy,
        // The optional official Host Session auto-resume port: `/auto-resume`
        // and the surface-lifetime notice observer consume the SAME source.
        sessionAutoResume: backend.sessionAutoResume,
        // The shared Host terminal controller port: `/terminals` and its
        // PiTui overlay consume the SAME source.
        terminal: backend.terminal,
        // FR1: the SAME selected backend's exact-Root Team mode port. The
        // `/model` command owns the Team gesture admission and the independent
        // confirmation seat; no picker reaches the Host directly.
        teamMode: backend.teamMode,
        // Split-Client only: the Client-root forwarded-answer eligibility read
        // view. The Session Workspace uses it ONLY as the positive
        // answerability gate for `Needs attention`; a Direct/TSP composition
        // never installs the root delivery owner, so absence is the truthful
        // "no official answer composition here".
        ...(interactionDelivery === undefined
          ? {}
          : {
              forwardedAnswerEligibility: () => interactionDelivery.currentEligibleRequests(),
              subscribeForwardedAnswerEligibility: (listener: () => void) => interactionDelivery.subscribeEligibility(listener),
            }),
        sessionWriter: backend.sessionWriter,
        interaction: backend.interaction,
        catalog: backend.catalog,
        config: backend.config,
        hostFile: backend.hostFile,
        // M5-W PR-C: the Split-Client Web frontend control (`/web`).
        webAccess: backend.webAccess,
        remoteAccess: backend.remoteAccess,
        // PO-1B: the Split-Client local ACP listener control (Settings row).
        acpAccess: backend.acpAccess,
        // FR3: the ONE official Host MCP manager port for the Settings page.
        mcpServers: backend.mcpServers,
        hostShellCompletion: backend.hostShellCompletion,
        ...(profileDaemonAdmin === undefined ? {} : { profileDaemonAdmin }),
      },
      session: {
        workspaceNextIntent,
        ensureSession: () => sessionRuntime.ensureSession(),
        navigationPending: () => ownership.gate.pending || ownership.barrier.inTransition,
        activateFirstSession: (trigger) => sessionRuntime.activateFirstSession(trigger),
        supersedeFirstActivation: (reason) => sessionRuntime.supersedeFirstActivation(reason),
        isFirstActivationPending: () => sessionRuntime.isFirstActivationPending(),
        onLiveCatalogApplied: (generation, connectionGeneration) => {
          const owner = ownership.owner()
          if (owner !== undefined && ownership.generation() === generation && connectionGeneration !== undefined) {
            sessionRuntime.markLiveCatalogReady(owner, generation, connectionGeneration)
          }
        },
        awaitWorkspacePreflight: () => sessionRuntime.awaitWorkspacePreflight(),
        // M6-1/F5-B (review P2): the create-side AUTO evidence check the `/new`
        // path consults at its own consumption boundary.
        validateAutoWorkspace: () => sessionRuntime.isAutoWorkspaceCurrent(),
        withWriter: (scope, task) => sessionRuntime.withWriter(scope, task),
        switchSession: (sessionId, expectedScope) => sessionRuntime.switchSession(sessionId, expectedScope),
        switchSessionOutcome: (sessionId, expectedScope) => sessionRuntime.switchSessionOutcome(sessionId, expectedScope),
        forkSession: (sourceSessionId) => sessionRuntime.forkSession(sourceSessionId),
        // The `/fork` success notice's currentness fence: the command surface
        // reads the SAME navigation authority the fork adopted against, never a
        // second epoch counter.
        isNavigationCurrent: (expected) => sessionRuntime.isNavigationCurrent(expected),
        transitionTo: (steps) => sessionRuntime.transitionTo(steps),
        transitionToActualId: (steps) => sessionRuntime.transitionTo(steps),
      },
      status: {
        forceContextMeasurementResult: () => status.forceContextMeasurementResult(),
        sessionCwd: () => status.sessionCwd(),
        refresh: () => status.refresh(),
        updateWelcomeCard: () => status.updateWelcomeCard(),
        // C3 (owner ruling on RFL-A-017): the ONE session-scope invalidation
        // trigger — the SessionOwnershipCore's payload-less owner/generation
        // notification, forwarded strictly unchanged (no alternate observer,
        // no polling). This REPLACES the StatusStore subscription: the
        // store's content-equality suppression can never carry a scope-
        // identity signal.
        subscribeSessionScopeInvalidation: (listener) => ownership.subscribeScopeInvalidation(listener),
      },
      settings: {
        applyFooterSettings: (doc, saved) => settings.applyFooterSettings(doc, saved),
        setDisplayPreset: (preset) => {
          const result = settings.setDisplayPreset(preset)
          // M6 PR-C C3: `/display` and `/focus` mutate the shared DisplayState
          // synchronously through the unified seam; re-project the new view to
          // the Host right after (independent from the detached Profile save).
          promptPresence?.resample()
          return result
        },
        // M6 PR-C C3: the Settings workspace's display-preset commit applies
        // through the app DIRECTLY (its own persistence sequence), bypassing
        // the unified seam above — it re-projects through this notification.
        onDisplayPresetMutated: () => promptPresence?.resample(),
      },
      model,
      viewer: {
        enterView: (childId, label, mode, parentSessionId, activity) =>
          viewer.enterView(childId, label, mode, parentSessionId, activity),
      },
      drafts: {
        get images() { return draftImages },
        get files() { return draftFiles },
      },
      extensions: {
        current: () => {
          const service = extensionService
          return service === undefined ? undefined : {
            commands: service.commands,
            themes: service.themes,
            settings: service.settings,
            autocomplete: service.autocomplete,
            keybindings: service.keybindings,
            renderers: service.renderers,
            editors: service.editors,
            api: () => service.api(),
            health: () => service._ledger().healthSnapshot(),
            ownerEntryIds: () => service._ownerEntryIds(),
            clientObservations: () => override.clientExtensionObservationSource?.()?.observation() ?? [],
            refreshClientExtensions: () => {
              const reconcile = override.reconcilePluginInventory
              if (reconcile === undefined) return
              runDetached('client extension config re-read', async () => {
                await reconcile(await backend.pluginManager.readInventory())
              }, { diag })
            },
          }
        },
        recordError: (ref, error) => extensionService?._recordRegistryError(ref, error),
        clearError: (ref) => extensionService?._clearRegistryError(ref),
      },
      pluginManager: {
        // The composition zone KNOWS the concrete panel it injected below
        // (`createPluginManagerWorkspacePanel`): this is the ONE narrowing from
        // the UI-neutral `Component` the surface runtime hands back to the
        // Settings-only page contract. The application layer stays UI-neutral.
        page: (onYieldNavigation, onManageComputerUse) =>
          pluginManager.page(onYieldNavigation, onManageComputerUse) as EmbeddedPluginPage | undefined,
      },
      client: {
        get runCopyCommand() { return clientActions.runCopyCommand },
        get copyEnv() { return clientActions.copyEnv },
      },
      submission: {
        settleQueueRecalls: (committed) => submissionRuntime.settleQueueRecalls(committed),
        beginClientWrite: () => submission.beginClientWrite(),
      },
      tuiSettings,
      companionPaneSettings,
      displayState,
      get agents() { return lifecycleAgents },
      imageLimits: () => undefined,
      openRewindPicker: () => applicationEvents.openRewindPicker(),
      requestExit: () => exitIntent.request('slash'),
      requestClientReload: createClientReloadCommandRequest({
        facts: readClientReloadSafetyFacts,
        request: () => startupSettlement!.requestClientReload!(),
      }),
      exit,
      direct: {
        sessionStats: (sessionId, signal) => {
          const status = remoteSources.sessionFacts.sessionStatus(sessionId)
          return composeRemoteSessionStats({
            sessionId,
            fence: presentationBridge.remoteTransportFenceOf(sessionId),
            facts: {
              sessionStats: presentationBridge.sessionStatsProjectionOf(sessionId),
              usage: status?.usage,
              contextWindow: status?.context?.contextWindow,
              performance: status?.performance,
            },
            signal,
          })
        },
        lastAssistantText: (sessionId, signal, offset) =>
          composeRemoteLastAssistantText({
            sessionId,
            reader: remoteSources.presentationReader,
            fence: presentationBridge.remoteTransportFenceOf(sessionId),
            signal,
            offset,
          }),
        promptAdmission: <T>(_agent: unknown, _hasImages: boolean, task: () => Promise<T> | T): Promise<T> =>
          Promise.resolve(task()) as Promise<T>,
      },
      policy: sessionPolicyObservation,
      policyGeneration: () => remoteSources.commandSource.connectionGeneration(),
      logError: (message) => ctx.logger.error(message),
    })
    // A5b-2: the surface status owner (footer/status derivation, the context
    // measurement cache and its deferred initial measure). The Direct facts and
    // the official Host service values arrive as narrow capabilities; the
    // viewer owner is late-bound (it is constructed after the presentation).
    const status = createStatusRuntime({
      surface,
      diag,
      // M6-1 F8: the SAME session-policy observation object the command
      // surface holds — the footer's sandbox/approval facts and the Settings
      // approval row read ONE snapshot source.
      policyObservation: sessionPolicyObservation,
      // The composition owns the terminal policy: the status owner supplies
      // the semantic identity facts and this applies OSC 0 (width/ANSI
      // mechanics stay in `tui/terminal/title.ts`).
      updateTerminalTitle: (context) => {
        // The window title is terminal output too: while the SDK owns the tty the
        // session identity stays a display fact (the renderer's own status line).
        if (!terminalOutput.applicationOwnsTerminal()) return
        setTerminalTitle(terminalTitleOf(context))
      },
      isCleanedUp: () => cleanedUp,
      liveAgent: () => undefined,
      permissionCycle: {
        captureLiveScope: () => activeSurfaceScope.capture(),
        isScopeCurrent: (scope) => activeSurfaceScope.isCurrent(scope),
        captureTransportToken: () => {
          const side = sideSurfaceRef?.activeSideRef()
          if (side !== undefined) {
            return {
              kind: 'side' as const,
              ref: side,
              token: remoteSources.sessionFacts.captureTransportToken(side.sideSessionId),
            }
          }
          const sessionId = ownership.currentSessionId()
          return sessionId === undefined
            ? undefined
            : {
                kind: 'main' as const,
                token: remoteSources.sessionFacts.captureTransportToken(sessionId),
              }
        },
        isTransportTokenCurrent: (token) => {
          if (token === undefined) return true
          const captured = token as {
            readonly kind?: 'main' | 'side'
            readonly ref?: { readonly sideSessionId: string }
            readonly token?: unknown
          }
          if (captured.kind === 'side' && captured.ref !== undefined) {
            return sideSurfaceRef?.isRefCurrent(captured.ref as never) === true
              && remoteSources.sessionFacts.isTransportTokenCurrent(
                captured.ref.sideSessionId,
                captured.token,
              )
          }
          if (captured.kind === 'main') {
            if (sideSurfaceRef?.isActive() === true) return false
            return remoteSources.sessionFacts.isTransportTokenCurrent(
              ownership.currentSessionId() ?? '',
              captured.token,
            )
          }
          return false
        },
        currentPermission: () => {
          const sessionId = sideSurfaceRef?.activeSideSessionId() ?? ownership.currentSessionId()
          if (sessionId === undefined) return undefined
          return backend.sessionReader.sessionStatus(sessionId)?.permission
        },
        presetNames: () => {
          const permissions = backend.config.permissions
          if (permissions.catalogFailure?.() !== undefined) return undefined
          const names = permissions.presetNames()
          return names === undefined ? undefined : [...names]
        },
        apply: (sessionId, presetId, signal) => {
          const side = resolveActiveSurfaceWriterTarget(
            sideSurfaceRef?.activeSideRef(),
            sessionId,
            ownership.currentSessionId(),
          )
          if (side !== undefined) {
            return sideSurfaceRef!.withSideWriter(side, () =>
              backend.config.permissions.applyPermissionPreset(
                sessionId,
                presetId,
                signal ?? lifecycleController.signal,
              ))
          }
          return backend.config.permissions.applyPermissionPreset(
            sessionId,
            presetId,
            signal ?? lifecycleController.signal,
          )
        },
      },
      generation: () => ownership.generation(),
      currentSessionId: () => ownership.currentSessionId(),
      measureContext: (sessionId) => backend.sessionReader.measureContext(sessionId),
      sessionStatus: (sessionId) => backend.sessionReader.sessionStatus(sessionId),
      sessionStatusFailed: (sessionId) => backend.sessionReader.sessionStatusFailed?.(sessionId) === true,
      model: {
        selection: () => model.selected.current,
        currentOf: (agent) => model.currentOf(agent),
        effectiveSelection: (sessionId: string) => detachedModelSelection(
          backend.catalog.models.displaySessionSelection?.(sessionId),
        ),
        displayEffort: (selection) => backend.catalog.models.displayEffort?.(selection),
        defaultSelection: () => model.currentDefault(),
        marker: () => model.currentMarker(),
        preset: () => currentPreset(),
      },
      host: () => ({ planMode: undefined, sessionProjections: undefined }),
      presentation: {
        mainStats: () => presentation.mainStats(),
      },
      viewer: { read: () => viewerRef?.read() },
      side: { read: () => sideSurfaceRef?.read() },
      clientCwd: cwd,
      nextWorkspaceIntent: () => workspaceNextIntent.snapshot(),
      remote: {
        plan: (sessionId) => sessionId === undefined ? undefined : remoteSources.sessionFacts.plan(sessionId),
      },
    })
    // TSP-7 PR-E: arm the Permission UI owner BEFORE `bindRendererInput()`
    // can deliver the first click/key. The renderer only reaches this owner
    // through the narrow surface seam above.
    permissionUiOwner = status
    // M6-1 F8: the observation owner's repaint hook now points at the live
    // status runtime (declared late to avoid a creation-order cycle).
    statusRuntimeRef = status
    // Surface lifetime fence: every callback below can outlive the TUI
    // surface, so the guard is initialized before any refresh callback exists.
    let cleanedUp = false

    let app: TuiApp | undefined
    /**
     * PR3-B B2: whether the mounted surface is the experimental TSP renderer.
     * Settled when the renderer selection transfers ownership (before
     * `surface.start` returns) and read LIVE by the shell admission — a
     * pre-selection predicate would misreport the SDK-decline fallback,
     * where PiTui mounts and its shell CARDS ARE available.
     */
    let tspRendererActive = false
    const captureClientRecovery = (): ClientRecoveryCapture => {
      const sessionId = ownership.currentSessionId()
      let target: ClientRecoveryTarget
      if (sessionId === undefined) {
        target = { kind: 'sessionless' }
      } else if (!canonicalFullSessionId(sessionId)) {
        target = { kind: 'unknown' }
      } else {
        const title = backend.sessionReader.sessionStatus(sessionId)?.title
        target = {
          kind: 'committed',
          sessionId,
          ...(title === undefined || title.trim() === '' ? {} : { title }),
        }
      }
      const reloadRefusal = clientReloadRefusal(readClientReloadSafetyFacts())
      return {
        target,
        ...(reloadRefusal === undefined ? {} : { reloadRefusal }),
        tspRendererActive,
      }
    }
    /**
     * The stable display-subject lifetime tokens for image reads (M3-5 PR2): one
     * slot for the MAIN presentation (keyed by owner generation + session id) and
     * one for the VIEWED CHILD (keyed by viewer generation + child id). Each slot
     * returns the SAME object while its lifetime is unchanged, so the loader's
     * identity-keyed scope survives a child visit and is replaced only when that
     * exact lifetime ends.
     */
    let imageScopeMain: { readonly key: string; readonly sessionId: string; readonly transportToken: RemoteTransportLifetime | undefined } | undefined
    let imageScopeChild: { readonly key: string; readonly sessionId: string; readonly transportToken: RemoteTransportLifetime | undefined } | undefined
    // The extension service + surface host (M3 wiring); declared here so
    // the cleanup closure can detach them.
    let extensionService: (PiTuiExtensionService & {
      /** The CONCRETE registries (the runner's dispatch/pickers need the
       * full read methods — handlerFor, isSessionless, etc. — beyond the
       * public narrow views). */
      readonly commands: import('../extension/internal/command-bridge.ts').CommandBridge
      readonly themes: import('../extension/internal/theme-registry.ts').ThemeRegistry
      readonly autocomplete: import('../extension/internal/autocomplete-registry.ts').AutocompleteRegistry
      readonly settings: import('../extension/internal/settings-registry.ts').SettingsRegistry
      readonly keybindings: import('../extension/internal/keybinding-registry.ts').KeybindingRegistry
      readonly renderers: import('../extension/internal/renderer-registry.ts').RendererRegistry
      readonly editors: import('../extension/internal/editor-registry.ts').EditorRegistry
      readonly companionPanels: import('../extension/internal/companion-panel-registry.ts').CompanionPanelRegistry
      _ledger(): import('../extension/internal/ledger.ts').ExtensionLedger
      /** INTERNAL owner → owning Loader entry id projection (P1-A1.4). */
      _ownerEntryIds(): ReadonlyMap<string, string>
      // The REF protocol: capture the identity at INVOCATION START and
      // report settlements against the captured ref — never the live
      // registry (an HMR reload may replace the id with a new owner by
      // settle time; the review's P2 generation fence). This shape is the
      // authoritative bridge protocol — keep it in sync with the
      // service's implementations.
      // Theme-unload notification (the selected-plugin-theme fallback):
      // called with the SOURCE-QUALIFIED selectable value (+ display
      // name) of every theme that unloads. Returns the GENERATION-LEASED
      // release (the review's P2: an old runner's cleanup must never
      // clear a newer generation's hook).
      setThemeUnloadedHook(hook: (unloaded: { selectableValue: string; name: string }) => void): () => void
      _recordRegistryHealthRef(slot: string, id: string): { slot: string; id: string; owner: string } | undefined
      _recordRegistryError(ref: { slot: string; id: string; owner: string }, error: unknown): void
      _clearRegistryError(ref: { slot: string; id: string; owner: string }): void
      attachSurface(bridge: { subscribe(listener: (state: never) => void): () => void }, capabilities: ReadonlySet<string>, surfaceId: string, requestRender?: (force?: boolean) => void): void
      detachSurface(surfaceId?: string): void
      // Phase 2: the ADVANCED seam (the `extensions/advanced` facade's
      // internal surface — the runner wires the app's input path and the
      // interactive-overlay/editor-control seams through it).
      _advancedInputRoute(data: string): 'consumed' | 'passed'
      setAdvancedOverlayMount(
        surfaceId: string,
        mount: (component: import('../extension/advanced-types.ts').AdvancedInteractiveComponent, options?: import('../extension/public-types.ts').TuiOverlayOptions) => import('../extension/advanced-types.ts').AdvancedOverlayLease,
      ): void
      setAdvancedEditorSeam(surfaceId: string, controls: import('../extension/advanced-types.ts').AdvancedEditorControls): void
      // Phase 4: the ADVANCED imperative-UI + host-state seams.
      setAdvancedUiSeam(
        surfaceId: string,
        ui: {
          select(options: import('../extension/advanced-types.ts').AdvancedSelectOptions): Promise<string | undefined>
          confirm(options: import('../extension/advanced-types.ts').AdvancedConfirmOptions): Promise<boolean>
          input(options: import('../extension/advanced-types.ts').AdvancedInputOptions): Promise<string | undefined>
          notify(message: string, options?: import('../extension/advanced-types.ts').AdvancedNotifyOptions): void
          custom(factory: (host: import('../extension/advanced-types.ts').AdvancedCustomHost) => import('../extension/advanced-types.ts').AdvancedInteractiveComponent, options?: import('../extension/public-types.ts').TuiOverlayOptions, signal?: AbortSignal): Promise<unknown>
        },
      ): void
      setAdvancedHostSeam(surfaceId: string, state: import('../extension/advanced-types.ts').AdvancedHostState): void
      setCompanionPanelHost(
        surfaceId: string,
        seam: import('../extension/internal/companion-panel-registry.ts').CompanionPanelHostSeam,
      ): void
      // Phase 3: the UNSTABLE seam (the `extensions/unstable` facade's
      // internal surface — the runner wires the raw input route, the
      // fail-safe release and the low-level surface seam through it).
      _unstableInputRoute(data: string, surfaceId: string): import('../extension/internal/unstable-input.ts').UnstableRawRouteResult
      _unstableInputsLive(): boolean
      _unstableInputsRevision(): number
      _unstableEmergencyRelease(): void
      setUnstableSurfaceSeam(surfaceId: string, handle: import('../extension/unstable-types.ts').UnstableSurfaceHandle): void
    }) | undefined
    let releaseCompanionPluginSource: (() => void) | undefined
    // The extension surface host and the generation-LEASED theme-unload hook
    // release are A4-5 surface-owned resources (`surface.attachExtensionHost` /
    // `surface.dispose`); the runner no longer holds their slots.
    // Tool-card presentation bridge: the Web's render intents resolved from
    // the LIVE tool registry as the agent sees it (scoped lookup), so the
    // rendered card matches the definition that actually executed. The scope
    // must be the AGENT OBJECT — the agent's scope layer is keyed by it
    // (createScope(loopCtx, this)), exactly like the host apiproxy's
    // ctx.tools.get(name, ctx.agents.get(session.id)). Passing the agent's
    // CONTEXT instead misses the agent layer entirely: presentCall/
    // presentResult would return no views and every card would fall back to
    // raw text (read still works via its envelope fallback, edit loses its
    // diff). The registry is read through ctx.get: property access
    // (ctx.tools) trips cordis's inject guard, and an absent registry must
    // degrade to generic cards rather than fail the render.
    // PR4 §5.2 (review F7): the Host registry lookup itself is DIRECT-ONLY —
    // resolved lazily inside the Direct branch's lookup, never on the Remote
    // path (Step 5 forbids a Remote bootstrap tools lookup; the guard
    // asserts the lookup sits behind the branch discriminator).
    const present = createClientToolPresenter()
    const signal = lifecycleController.signal
    const draftImages = new DraftImageStore()
    const draftFiles = new DraftFileStore()
    const pastedImageIntake = createPastedImageIntakeOwner({
      drafts: { get images() { return draftImages }, get files() { return draftFiles } },
      composer: () => surface.composer,
      clientCwd: () => cwd,
      imageLimits: () => undefined,
      lifecycle: {
        generation: () => ownership.generation(),
        currentSessionId: () => ownership.currentSessionId(),
        isCleanedUp: () => cleanedUp,
        runOwned: (label, task, options) => runOwned(label, task, { ...options, diag }),
      },
    })
    // All command/fork/rewind lifecycle calls share this composition-root
    // bridge so no child-creation path can bypass the runner lifetime.
    const lifecycleAgents: TuiCommandRunner['agents'] = {
      // The /new pre-selection: the SAME backend lifecycle port resolves the
      // Host Workspace. This bridge adds no second Workspace owner and no
      // composition-root registry query.
      resolveWorkspace: (intent, signal, capture) => backend.sessionLifecycle.resolveWorkspace(intent, signal, capture),
      captureWorkspaceNewConversation: () => backend.sessionLifecycle.captureWorkspaceNewConversation?.(),
      create: async (options) => requireCreated(await backend.sessionLifecycle.create({ ...options, signal })),
      open: async (options) => requireOpened(await backend.sessionLifecycle.open({ ...options, signal })),
    }
    // Host execution stays behind the selected backend. Direct uses its
    // in-process adapter; Remote uses the authenticated one-shot Host stream.
    // Busy turn cancellation uses the shared exact-scope SessionRuntime port.
    const userShellPort = backend.hostUserShell
    const localShell: UserShellOwner = createUserShell<Agent>({
      app: () => app as TuiApp,
      // PR3-B §B0-7: failure/interrupt notices are renderer-neutral. The Esc
      // interrupt path can run under a non-PiTui renderer (the turn cancel is
      // renderer-independent), so its error notice must never touch PiTui
      // members; the local-card `app` above stays run()-only (PiTui).
      notify: (message, kind) => surface.display.notify(message, kind),
      diag,
      isCleanedUp: () => cleanedUp,
      liveAgent: () => undefined,
      ownership: { generation: () => ownership.generation() },
      session: {
        withWriter: (scope, task) => activeSurfaceScope.withWriter(scope, task),
        interrupt: scope => activeSurfaceScope.interrupt(scope),
      },
      requireLiveScope: () => activeSurfaceScope.require(),
      captureLiveScope: () => activeSurfaceScope.capture(),
      isLiveScopeCurrent: scope => activeSurfaceScope.isCurrent(scope),
      writerSection: (scope, task) => activeSurfaceScope.withWriter(
        scope,
        task,
        () => submission.withShellWriterSection(scope, task),
      ),
      writer: backend.sessionWriter,
      prepareTransportMessage: async (sessionId: string, text: string) => preparePrompt(sessionId, text, {
        images: { values: () => [] },
        files: { values: () => [] },
      }),
      status: {
        sessionCwd: () => sideSurfaceRef?.isActive() === true
          ? (sideSurfaceRef.read()?.cwd ?? status.sessionCwd())
          : status.sessionCwd(),
      },
      tuiSettings,
      archiveEligibility: (sessionId: string) => workspaceArchive.archiveState(sessionId),
      shell: userShellPort,
      submission: {
        settleAck: (reason, options) => submission.settleLocalSubmitAck(reason, options),
        markDispatch: (sessionId) => submission.markDispatch(sessionId),
      },
    })

    /** The last observed archive posture of the current owner. Only a REAL
     *  archived transition (or the initial observation) starts one attempt
     *  or paints the one Direct notice; a repeated fact frame does neither.
     *  A later archived phase after a non-archived one is a NEW legal attempt,
     *  even while an older attempt is still settling — the runtime's exact
     *  scope/owner gate decides whether that older task may still publish. */
    let observedArchivePosture: {
      readonly sessionId: string
      readonly generation: number
      readonly archived: boolean
    } | undefined
    const maybeDetachArchived = (currentId: string): boolean => {
      if (sideSurfaceRef?.isActive() === true) sideSurfaceRef.teardownForSessionSwap()
      ownership.gate.runOutside(() => {
        runDetached('session archive detach', async () => {
          const outcome = await sessionRuntime.detachArchivedCurrent(currentId)
          if (outcome.kind === 'released-with-failures') {
            for (const failure of outcome.failures) {
              diag.warn('archived Session reference release failed', {
                session: outcome.sessionId,
                phase: failure.phase,
                error: failure.error,
              })
            }
          }
        }, { diag, sessionId: () => ownership.currentSessionId() })
      })
      return true
    }
    /** SB-3 archive/current posture reconciliation: the SAME body the archive
     *  subscription runs. A confirmed archived Remote current owner publishes
     *  the ordinary none commit; Direct keeps its exact owner and states one
     *  truthful posture notice. No hold, draft/aggregate wait or re-drive. */
    const reconcileArchivePosture = (): void => {
      if (cleanedUp || lifecycleController.signal.aborted) return
      // The root archive fact is the delivery admission authority. Bind and
      // wake it on EVERY fact change, including a sessionless surface: a held
      // forwarded request must re-evaluate when the fact or scope recovers.
      interactionDelivery?.bindArchiveEligibility((sessionId) => workspaceArchive.archiveState(sessionId))
      const currentId = ownership.currentSessionId()
      if (currentId === undefined) {
        observedArchivePosture = undefined
        return
      }
      const generation = ownership.generation()
      const archived = workspaceArchive.archiveState(currentId) === 'archived'
      const previous = observedArchivePosture
      observedArchivePosture = { sessionId: currentId, generation, archived }
      if (!archived) return
      // A repeated frame of the SAME fact is not a new observation.
      if (previous !== undefined
        && previous.sessionId === currentId
        && previous.generation === generation
        && previous.archived) return
      if (maybeDetachArchived(currentId)) return
      surface.display.notify(hasUnresolvedCurrentContent(currentId)
        ? 'Archived · resolve draft'
        : 'Archived · resolve', 'info')
    }

    // PR3-A acquisition stage: the SDK renderer's tty lifetime STARTS when the
    // connector returns the mounted renderer and ENDS when the surface's ordered
    // teardown releases it. Between those two points the tty is OWNED but not
    // yet transferred, so the teardown transaction must AWAIT this stage — a
    // quit arriving during the SDK handshake would otherwise print the resume
    // hint and request `appExit` while the renderer still owned the terminal.
    // Settled on EVERY path: at the ownership transfer, or — when the runner was
    // disposed mid-flight — after the acquired renderer has been released.
    // The stage is INERT until the attempt actually starts (immediately before
    // the connector runs, below): an unexecuted phase must read as already
    // settled, or a startup failure BEFORE the attempt leaves the teardown
    // transaction waiting on a stage that no producer will ever settle.
    let rendererAcquisition: Promise<void> = Promise.resolve()
    let settleAcquisition: (() => void) | undefined
    let failAcquisition: ((error: unknown) => void) | undefined
    // The ONE idempotent client-surface teardown + fiber disposer (TS2
    // §11/§12): the orchestration is owned by `app/bootstrap/lifecycle.ts`;
    // every released resource is an already-owned callback. The frozen §12
    // relative order is preserved inside that module.
    /**
     * M6 UX PR1: late-bound disposal of the exit-intent coordinator (created
     * beside the exit controller below, after this lifecycle owner). A startup
     * failure before that assignment has nothing to retire.
     */
    let exitIntentDisposeRef: (() => void) | undefined
    /** Remote model-directory observer, installed only after the runner's
     *  surface wiring and released with that mounted surface. */
    let disposeModelDirectory: (() => void) | undefined
    const surfaceLifecycle = createSurfaceLifecycle({
      diag,
      isCleanedUp: () => cleanedUp,
      markCleanedUp: () => {
        cleanedUp = true
        // The surface-stop boundary is the ONE synchronous point where a
        // selected Remote runtime stops admitting pre-dispatch writes: a prompt
        // parked in serialization when the surface stopped is refused BEFORE
        // any Host dispatch, never sent silently after the stop.
        override?.selected.stopSurfaceAdmission?.()
      },
      whenRendererAcquired: () => rendererAcquisition,
      surface,
      abortLifecycle: () => lifecycleController.abort(),
      // Late-bound: the coordinator is created beside the exit controller
      // below; a startup failure before that assignment has nothing to retire.
      disposeExitIntent: () => exitIntentDisposeRef?.(),
      disposeModelDirectory: () => disposeModelDirectory?.(),
      disposeSessionScheduleObserver: () => sessionScheduleObserver?.dispose(),
      disposeWorktree: () => worktreeController?.dispose(),
      disposeTimeline: () => timelineController?.dispose(),
      disposeViewer: () => viewerRef?.dispose(),
      disposeSideSurface: () => sideSurfaceRef?.dispose(),
      cleanupBeforeRetirement: () => companionSide !== undefined
        ? sideSurfaceRef?.cleanupLockedCompanionOnExit() ?? Promise.resolve()
        : sideSurfaceRef?.cleanupCreatedSidesOnExit() ?? Promise.resolve(),
      clearDraftImages: () => draftImages.clear(),
      clearDraftFiles: () => draftFiles.clear(),
      disposeCommandCatalog: () => command.disposeCatalog(),
      cancelDeferredStatus: () => status.cancelDeferred(),
      disposeFooterCommand: () => settings.disposeFooterCommand(),
      disposeLocalShell: () => localShell.dispose(),
      disposePastedImageIntake: () => pastedImageIntake.dispose(),
      // H1: the ONE Client-local Pane reporter is released inside the same
      // ordered, non-truncating surface batch (before the mounted app dies).
      disposeHerdrReporter: () => { herdrReporter?.dispose() },
      disposeProgramResume: () => { programResumeReporter?.dispose() },
      disposeCompanionController: () => {
        const release = releaseCompanionPluginSource
        releaseCompanionPluginSource = undefined
        release?.()
        companionController?.dispose()
      },
      disposeRemoteProgressGeneration: retireRemoteProgressGeneration,
      retireOwnedSession: sessionRuntime.retireOwnedSession,
      disposeSelectedTransport,
      releaseDiagnosticScope: () => { releaseRunnerScope?.() },
      abandonDiagnosticScope,
      registerDisposal: (dispose) => { ctx.effect(function* () { yield dispose }) },
    })
    // The terminal-total fatal catch reaches the SAME surface cleanup authority
    // through this ref (M3-6 PR3 D3), assigned now — before `surface.start`
    // and any later startup operation can fail with the surface owner live.
    disposeSurfaceRef = surfaceLifecycle.disposeSurface
    /**
     * M6 UX PR1: the EXACT-owner daemon Stop used by the Busy Exit Choice.
     * The control admission wraps ONLY the official cancel request; the idle
     * proof then runs OUTSIDE that section on the SAME captured owner. An ACK
     * alone never means "stopped": only `whenIdleOrAbort === false` (the exact
     * generation observed idle) does, and every other settlement is reported
     * as unconfirmed with no automatic retry.
     */
    const stopDaemonWorkForExit = async (
      scope: LiveSessionScope,
      signal: AbortSignal,
    ): Promise<StopCurrentWorkOutcome> => {
      if (selectedRuntime.kind !== 'remote') {
        throw new Error('the daemon Stop is only reachable on the Remote backend')
      }
      const control = await sessionRuntime.withControl(scope, async owner => ({
        owner,
        outcome: await selectedRuntime.retirement.cancel(owner),
      })).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      if (!control.ok) {
        if (control.error instanceof SessionScopeSupersededError) {
          return { kind: 'unconfirmed', detail: 'The captured session is no longer current.' }
        }
        throw control.error
      }
      const { owner, outcome } = control.value
      if (outcome.kind !== 'committed') {
        const detail = outcome.kind === 'rejected'
          ? outcome.error.message
          : outcome.kind === 'unsupported'
            ? outcome.reason
            : outcome.kind === 'cancelled'
              ? 'The stop request was cancelled before the session confirmed it.'
              : 'The stop request was dispatched but its result could not be confirmed.'
        return { kind: 'unconfirmed', detail }
      }
      // The control admission is RELEASED before this wait: holding the
      // barrier across the idle proof would block the very transition that
      // settles the captured owner. `whenIdleOrAbort` fences the exact
      // Connection generation and binding identity internally.
      const idle = await selectedRuntime.retirement.whenIdleOrAbort(owner, signal)
      if (idle === false) return { kind: 'stopped' }
      return {
        kind: 'unconfirmed',
        detail: idle === 'unobservable'
          ? 'The captured session generation is no longer observable.'
          : 'The wait for the session to become idle was aborted.',
      }
    }
    let exitWorkStopped = false
    const { requestExit } = createExitController({
      diag,
      cleanup: surfaceLifecycle.disposeSurface,
      hint: (message) => routeTerminalOutput(1, `\n${message}\n`, text => { process.stdout.write(text) }),
      resumeHint: () => {
        if (companionMode) return undefined
        const sessionId = ownership.currentSessionId() ?? ''
        const profile = profileDaemonAdmin?.profile
        if (profile === undefined) {
          diag.warn('daemon resume hint: profile identity unavailable', {})
          return [
            'Disconnected from dsh-pi-tui (daemon client).',
            'Profile identity unavailable; resume and daemon management commands were not generated.',
          ].join('\n')
        }
        return formatDaemonDetachHint({
          profile,
          sessionId,
          workStopped: exitWorkStopped,
          compatibleOtherBuild,
        })
      },
      exit,
    })
    let exitIntent: ExitIntentCoordinator
    if (companionMode) {
      exitIntent = {
        request: () => { requestExit() },
        activity: () => 'idle',
        retireIfStale: () => {},
        dispose: () => {},
      }
    } else {
      const exitFacts = createExitIntentFacts({
        backend: () => 'daemon',
        scopes: sessionScope,
        admissionPending: () => submission.composerHoldActive(),
        shellRunning: () => localShell.isRunning(),
        remote: {
          running: (sessionId: string) => remoteSources.sessionFacts.running(sessionId),
          captureTransportToken: (sessionId: string) => remoteSources.sessionFacts.captureTransportToken(sessionId),
          isTransportTokenCurrent: (sessionId: string, token: unknown) =>
            remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, token) === true,
        },
        side: createRemoteSideExitFacts({
          activeRef: () => sideSurfaceRef?.activeSideRef(),
          running: sessionId => remoteSources.sessionFacts.running(sessionId),
          captureTransportToken: sessionId => remoteSources.sessionFacts.captureTransportToken(sessionId),
          isTransportTokenCurrent: (sessionId, token) =>
            remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, token) === true,
        }),
      })
      exitIntent = createExitIntentCoordinator({
        diag,
        facts: exitFacts,
        commit: ({ workStopped }) => {
          exitWorkStopped = workStopped
          programResumeReporter?.humanExit()
          requestExit()
        },
        presenter: () => surface.exitChoice,
        stopCurrentWork: async (scope, signal, side) => {
          const outcomes = await Promise.all([
            stopDaemonWorkForExit(scope, signal),
            ...(side === undefined
              ? []
              : [sideSurfaceRef!.stopForExit(side.ref, signal)]),
          ])
          return outcomes.find(outcome => outcome.kind !== 'stopped')
            ?? { kind: 'stopped' as const }
        },
      })
    }
    exitIntentDisposeRef = () => { exitIntent.dispose() }
    // M6 UX PR1: a committed Session switch (A→B, A→B→A) retires an open
    // Client choice immediately with zero business action — the selection can
    // never act on a subject the surface already left.
    if (!companionMode) {
      const unsubscribeExitIntent = ownership.subscribeScopeInvalidation(() => { exitIntent.retireIfStale() })
      if (lifecycleController.signal.aborted) {
        unsubscribeExitIntent()
      } else {
        ctx.effect(function* () {
          yield unsubscribeExitIntent
        })
      }
    }
    // A pre-mount unload can happen during the initial resume/catalog awaits;
    // never register a full effect on the already-disposed fiber or fall into
    // the fatal startup path.
    if (lifecycleController.signal.aborted) {
      startupStatus.clear()
      if (ownership.owner() !== undefined || sessionRuntime.hasPendingForks()) {
        await sessionRuntime.retireOwnedSession()
      } else {
        diag.dispose()
      }
      await disposeSelectedTransport()
      settleSurfaceCancelled('pre-mount unload')
      return
    }
    surfaceLifecycle.registerRunnerDisposal()
    runnerDisposalRegistered = true
    const childView: ViewerChildSource<SessionEvent> =
      remoteSources.childView as unknown as ViewerChildSource<SessionEvent>
    const viewerParentSessionId = companionSubagent === undefined
      ? undefined
      : () => companionSubagent.parentSessionId
    const viewer = createViewerRuntime<SessionEvent>({
      surface,
      isCleanedUp: () => cleanedUp,
      summaryKeys: toolSummaryKeys,
      currentSessionId: () => ownership.currentSessionId(),
      liveParentSessionId: viewerParentSessionId ?? (() => ownership.currentSessionId()),
      ...(viewerParentSessionId === undefined ? {} : { viewerParentSessionId }),
      childView,
      refreshStatus: () => status.refresh(),
      restoreMainTranscriptAnchor: () => presentation.restoreMainTranscriptAnchor(),
      runDetached: (label, task) => runDetached(label, task, {
        diag,
        sessionId: () => ownership.currentSessionId(),
      }),
      beforeEnterView: () => {
        if (sideSurfaceRef?.isActive() === true) sideSurfaceRef.exitToMain({ restoreMainDraft: true })
      },
    })
    viewerRef = viewer
    if (companionMode) {
      companionCommittedSessionId = companionSide !== undefined
        ? () => sideSurfaceRef?.activeSideSessionId()
        : companionAccess === 'interactive-direct-child'
          ? () => viewer.read()?.id
          : () => undefined
    }
    // A locked companion viewer owns no main or side conversation surface;
    // the Side companion creates the locked Side controller here.
    if (companionSubagent === undefined) {
    sideSurfaceRef = createSideSurfaceController<SessionEvent>({
      surface,
      diag,
      isCleanedUp: () => cleanedUp,
      signal,
      sidechat: backend.sidechat,
      sideView: remoteSources.sideView,
      sessionWriter: backend.sessionWriter,
      pendingInputReader: backend.pendingInputReader,
      summaryKeys: toolSummaryKeys,
      preparePrompt: async (sessionId, text, requestId) => preparePrompt(sessionId, text, {
        images: { values: () => [] },
        files: { values: () => [] },
      }, requestId),
      copyToClipboard: text => clientActions.copySelection(text),
      stripActionCardFences,
      workspaceArchive,
      viewer: {
        isViewing: () => viewer.isViewing(),
        exitView: () => viewer.exitView(),
      },
      parent: {
        captureScope: () => sessionScope.capture(),
        isScopeCurrent: scope => sessionScope.isCurrent(scope),
        currentSessionId: () => ownership.currentSessionId(),
        exists: sessionId => backend.sessionReader.sessionStatus(sessionId) !== undefined
          || remoteSources.sideView.sessionRow(sessionId) !== undefined,
      },
      refreshStatus: () => status.refresh(),
      restoreMainTranscriptAnchor: () => presentation.restoreMainTranscriptAnchor(),
      companionRouter,
      currentTheme: () => (app?.currentTheme() === 'light' ? 'light' : 'dark'),
      ...(companionSide === undefined ? {} : {
        lockedCompanion: {
          parentSessionId: companionSide.parentSessionId,
          sideSessionId: companionSide.sideSessionId,
          onRequestExit: () => { requestExit() },
        },
        ...(override.companionDraft === undefined ? {} : { companionDraft: override.companionDraft }),
      }),
      ...(interactionDelivery === undefined ? {} : {
        forwardedAnswerEligibility: () => interactionDelivery.currentEligibleRequests(),
        subscribeForwardedAnswerEligibility: (listener: () => void) => interactionDelivery.subscribeEligibility(listener),
      }),
      notify: (text, kind) => surface.display.notify(text, kind),
    })
    {
      const unsubscribeSideExitIntent = bindSideExitRetirement(sideSurfaceRef, exitIntent)
      if (lifecycleController.signal.aborted) {
        unsubscribeSideExitIntent()
      } else {
        ctx.effect(function* () {
          yield unsubscribeSideExitIntent
        })
      }
    }
    }
    const submission = createSubmissionController<Agent>({
      app: () => surface.composer,
      diag,
      signal,
      isCleanedUp: () => cleanedUp,
      logError: (message) => {
        try {
          ctx.logger.error(message)
        } catch {
          // The cordis logger must not block the notice.
        }
      },
      liveAgent: () => presentationBridge.remoteLiveSessionFacts() as Agent | undefined,
      ownership: {
        generation: () => ownership.generation(),
        captureSubject: () => ownership.captureSubject(),
        transitionPending: () => ownership.gate.pending || ownership.barrier.inTransition,
        awaitTransitionSettled: () => ownership.gate.whenSettled(),
        beginNavigationIntent: () => ownership.gate.beginIntent(),
        soleNavigationIntentPending: () => ownership.gate.canSettleIntentRecalls()
          && !ownership.barrier.inTransition,
      },
      scope: {
        captureLive: () => sessionScope.captureLive(),
        isCurrent: (scope) => sessionScope.isCurrent(scope),
        requireLive: requireLiveScope,
      },
      session: {
        ensureSession: () => sessionRuntime.ensureSession(),
        activateFirstSession: (trigger) => sessionRuntime.activateFirstSession(trigger),
        capturePendingFirstActivation: (options) => sessionRuntime.capturePendingFirstActivation(options),
        isFirstActivationPending: () => sessionRuntime.isFirstActivationPending(),
        isFirstOwnerDegraded: () => sessionRuntime.isFirstOwnerDegraded(),
        trackSettlementWork: (work) => sessionRuntime.trackSettlementWork(work),
      },
      submissionRuntime: {
        withWriter: (scope, task) => submissionRuntime.withWriter(scope, task),
        submitPrompt: (promptSubmission, options) => submissionRuntime.submitPrompt(promptSubmission, options),
        deferQueueRecall: (recall) => submissionRuntime.deferQueueRecall(recall),
        settleQueueRecalls: (committed) => submissionRuntime.settleQueueRecalls(committed),
        hasUnsettledClientWrite: () => submissionRuntime.hasUnsettledClientWrite(),
      },
      command,
      backend: {
        hostFile: backend.hostFile,
        pendingInputReader: backend.pendingInputReader,
        sessionWriter: backend.sessionWriter,
        hostCommand: backend.hostCommand,
      },
      submissionPresentation: remoteSources.submissionPresentation,
      prepareTransport: (text: string, requestId: string) => prepareRemotePrompt(undefined, text, requestId),
      prepareSideTransport: (sideSessionId: string, text: string, requestId: string) =>
        prepareRemotePrompt(sideSessionId, text, requestId),
      drafts: {
        get images() { return draftImages },
        get files() { return draftFiles },
      },
      pendingPastedPath: (text) => pastedImageIntake.blocksDelivery(text),
      status: { sessionCwd: () => status.sessionCwd() },
      surface: {
         refreshPendingInput: () => surface.refreshPendingInput(),
         openWorkspaceChooserAfterRestore: () => {
            status.updateWelcomeCard()
            return command.openSessionBrowser?.({
              addDirectory: true,
              initialDirectoryEntry: true,
              initialDirectoryPath: workspaceNextIntent.snapshot().displayPath,
            })
          },
         promptWorkspaceSelection: () => {
           if (workspaceChooserPrompted) return
           workspaceChooserPrompted = true
           openRegisteredSessionBrowser?.()
         },
       },
      viewer: { isViewing: () => viewer.isViewing() },
      sideSurface: sideSurfaceRef,
      extensions: {
        findContribution: (name) => extensionService?.commands.find(name),
        handlerFor: (name) => extensionService?.commands.handlerFor(name),
        commandIdFor: (name) => extensionService?.commands.idFor(name),
        recordHealthRef: (slot, id) => extensionService?._recordRegistryHealthRef(slot, id),
        recordError: (ref, error) => extensionService?._recordRegistryError(ref as { slot: string; id: string; owner: string }, error),
        clearError: (ref) => extensionService?._clearRegistryError(ref as { slot: string; id: string; owner: string }),
      },
      artifacts: { start: (name, agent) => artifacts.start(name, agent) },
      onHostCommandSucceeded: (name, commandScope) => {
        if (name === 'timeline') timelineController?.openFromCommand(commandScope)
      },
      shell: {
        isAvailable: () => localShell.isAvailable(),
        capturePlacement: () => localShell.capturePlacement(),
        run: (text, ackToken, endWrite, placement) => localShell.run(text, ackToken, endWrite, placement),
        interrupt: () => localShell.interrupt(),
        cancelRun: () => localShell.cancelRun(),
      },
      get supportsLocalShellCards() { return !tspRendererActive },
      get supportsTuiBuiltinUi() { return !tspRendererActive },
      supportsModelPickerUi: () => surface.modelPresentation !== undefined,
      supportsPresetPickerUi: () => surface.presetPresentation !== undefined,
      supportsAcpPickerUi: () => surface.acpPresentation !== undefined,
      supportsSessionBrowserUi: () => surface.sessionBrowserPresentation !== undefined,
      supportsTaskCenterUi: () => surface.display.supportsTaskCenter,
      get retainsStaleDraftRestore() { return !tspRendererActive },
      model: { selected: { get current() { return model.selected.current } } },
      image: {
        attachments: () => undefined,
        llm: () => undefined,
      },
      tuiSettings,
      captureMatches,
      ownerWasReplaced,
      direct: {
        withPromptAdmission: (_agent, _hasImages, task) => Promise.resolve(task()),
      },
      ...(promptPresence === undefined ? {} : { ackPromptView: () => promptPresence.ackCurrentView() }),
      requestExit: () => exitIntent.request('plain'),
      isPlanActive: () => false,
    })

    const artifacts = createArtifactSaveOwner<Agent>({
      app: () => app as TuiApp,
      isCleanedUp: () => cleanedUp,
      signal,
      diag,
      sessionArchive: backend.sessionArchive,
      sessionMarkdown: backend.sessionMarkdown,
      clientCwd: cwd,
    })
    extensionService = override.extensionService as typeof extensionService
    if (extensionService !== undefined) {
      releaseCompanionPluginSource?.()
      releaseCompanionPluginSource = dynamicCompanionPluginSource.attach(extensionService.companionPanels)
      surface.attachExtensionHost(extensionService)
    }
    // The TUI is about to mount: the pre-mount status line must be gone
    // before the first frame (no stale scrollback line after mount).
    if (lifecycleController.signal.aborted) {
      settleSurfaceCancelled('pre-mount abort')
      return
    }
    startupStatus.clear()
    // ── Plugin Manager (P1-A) ──────────────────────────────────────────────
    // ONE controller/panel for both entries (`/plugins` and
    // `/settings → Plugins`). A4-5: the controller, the token-owned host
    // registry and both entries are surface-owned; the runner resolves only the
    // semantic plugin-manager port and holds the returned entries for its
    // command layer.
    const pluginManager = surface.attachPluginManager({ port: backend.pluginManager, diag })
    // A4: the application input contract owned by the session/submission/
    // command layers. The surface owner (`surface.start` below) owns the mount
    // and the surface-local option wiring; the runner hands this table in
    // unchanged.
    // A5b-5: the application-event owner (the COMPLETE TuiAppEvents adapter).
    // Built from the A5b owner objects plus the narrow runner lifetime
    // callbacks and the rewind/subagent Host-port groups that have no narrower
    // owner today; the mount below receives the produced adapter.
    /**
     * PR-Q: the ONE Queue manager controller (shared by PiTui and TSP). Every
     * write it performs captures the owner/scope synchronously at the intent,
     * enters the existing `withWriter` admission and settles with the existing
     * WriteOutcome vocabulary. It owns no Host queue mirror and no renderer.
     */
    queueManager = new QueueManagerController({
      reader: backend.pendingInputReader,
      writer: backend.sessionWriter,
      captureSessionId: () => sideSurfaceRef?.activeSideSessionId() ?? ownership.currentSessionId(),
      captureSubject: () => sideSurfaceRef?.isActive() === true
        ? sideSurfaceRef.captureOwnerToken()
        : ownership.captureSubject(),
      isSubjectCurrent: token => {
        if (sideSurfaceRef?.isOwnerTokenCurrent(token) === true) return true
        if (sideSurfaceRef?.isActive() === true) return false
        return captureMatches(token as SessionSubject | undefined)
      },
      captureScope: () => activeSurfaceScope.capture(),
      isScopeCurrent: scope => activeSurfaceScope.isCurrent(scope),
      isViewing: () => viewer.isViewing(),
      withWriter: (scope, task) => activeSurfaceScope.withWriter(scope, task),
      beginClientWrite: () => submission.beginClientWrite(),
      runOwned: (label, task) => { runOwned(label, task, { diag }) },
      refreshPendingInput: () => surface.refreshPendingInput(),
      notify: (message, kind) => surface.display.notify(message, kind),
      textOf: content => queueTextOf(content as readonly import('@deepseek-ai/dsh-llm').ContentBlock[]),
    })
    surface.attachQueueManager(queueManager)
    applicationEvents = createApplicationEvents({
      ...(companionMode ? { lockedViewer: true } : {}),
      archiveEligibility: (sessionId: string) => workspaceArchive.archiveState(sessionId),
      submission,
      queueManager: {
        open: (options) => { queueManager?.open(options) },
      },
      worktree: {
        open: () => { worktreeController?.openEntry() },
        revisitIfFollowed: () => { worktreeController?.revisitIfFollowed() },
      },
      viewer: {
        isViewing: () => viewer.isViewing(),
        read: () => viewer.read(),
        exitView: () => viewer.exitView(),
        followUpSignal: () => viewer.followUpSignal(),
        settleSubmit: (request, text, outcome, viewerGeneration) =>
          viewer.settleSubmit(request, text, outcome, viewerGeneration),
        canInspectQueue: (childSessionId: string) =>
          viewer.viewedQueueAuthority()?.childSessionId === childSessionId,
      },
      sideSurface: sideSurfaceRef,
      surface,
      status,
      settings,
      client: clientActions,
      drafts: { get images() { return draftImages }, get files() { return draftFiles } },
      pastedImageIntake,
      imageLimits: () => undefined,
      rewind: {
        turnOutline: (sessionId) => backend.sessionReader.turnOutline(sessionId),
        loadThrough: async (sessionId, seq, signal) => {
          const snapshot = await presentationBridge.loadThrough(sessionId, seq, signal)
          return snapshot === undefined ? undefined : snapshot.durableEvents
        },
        captureSelectionIdentity: (sessionId) => remoteSources.sessionFacts.captureTransportToken(sessionId),
        isSelectionCurrent: (sessionId, identity) => identity === undefined
          ? true
          : remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, identity),
        forkSession: (sourceSessionId, atSeq, onAdopted, pickerIdentity) =>
          sessionRuntime.forkSession(sourceSessionId, atSeq, onAdopted, pickerIdentity),
        isNavigationCurrent: (expected) => sessionRuntime.isNavigationCurrent(expected),
      },
      subagentDelivery: {
        queueSubjectFor: (childId) => {
          const authority = viewer.viewedQueueAuthority()
          return authority !== undefined && authority.childSessionId === childId
            ? authority.subject
            : undefined
        },
        pendingInputReader: backend.pendingInputReader,
        writer: backend.sessionWriter,
        writerSection: companionMode ? async task => await task() : (task) => submission.withWriterSection(task),
        subagent: backend.subagent,
        hostFile: backend.hostFile,
      },
      lifecycle: {
        runOwned: (label, task, options) => runOwned(label, task, {
          ...options,
          diag,
          sessionId: options?.sessionId ?? (() => ownership.currentSessionId()),
        }),
        isCleanedUp: () => cleanedUp,
        requestExit: () => exitIntent.request('keyboard'),
        liveAgent: () => {
          const sessionId = ownership.currentSessionId()
          return sessionId === undefined ? undefined : { session: { id: sessionId } }
        },
        generation: () => ownership.generation(),
        currentSessionId: () => ownership.currentSessionId(),
        ...(viewerParentSessionId === undefined ? {} : { viewerParentSessionId }),
        navigationEpoch: () => ownership.navigationEpoch(),
        signal: () => lifecycleController.signal,
      },
    })
    // PR3-A (experimental): the ONE renderer selection, before the mount.
    // `DSH_PI_TUI_RENDERER=tsp` opts into the Tern TSP renderer: the official
    // SDK connects BEFORE PiTui could take stdin. `null` (no TSP in this
    // terminal) falls back to the unchanged PiTui mount below; a connect
    // FAILURE propagates to this root's fatal catch — never a silent
    // fallback. The import is lazy, so the default path never loads the SDK
    // (and `src/startup.ts` stays dependency-free). No `TERM_PROGRAM`
    // inference: the SDK's own probe is the only capability authority.
    // The mounted-renderer FATAL route (F6): an SDK input-loop failure after
    // mount goes through the runner's fatal lifecycle (error outcome, no
    // resume hint) — never a normal appExit(0).
    const rendererOnFatal = (error: unknown): void => {
      void fatalLifecycle.handleStartupFailure(error) // allowlist: fatal lifecycle root — see AGENTS.md
    }
    let rendererMount: SurfaceRendererMount | undefined
    let rendererTransferred = false
    /**
     * Release the ACQUIRED-but-not-transferred renderer, exactly once (inert
     * after the ownership transfer, where the surface's ordered teardown owns
     * it). Shared by the cancellation and the rejected-mount paths.
     */
    const releaseAcquiredRenderer = async (): Promise<void> => {
      const acquired = rendererMount
      rendererMount = undefined
      if (rendererTransferred || acquired === undefined) return
      await acquired.releaseUnmounted()
    }
    if (companionMode) {
      // A companion Subagent surface is PiTui-only and never selects TSP.
      if (cleanedUp) {
        settleSurfaceCancelled('cancelled before renderer acquisition')
        return
      }
    } else {
    // An accepted cancellation has ALREADY completed its teardown transaction
    // (against the inert acquisition stage): this boot must never acquire the
    // tty afterwards — that would hand the renderer to an already-finished exit.
    if (cleanedUp) {
      settleSurfaceCancelled('cancelled before renderer acquisition')
      return
    }
    // The attempt STARTS here: from this point the pending stage has a real
    // producer (the ownership transfer, the cancellation release, or a failure).
    rendererAcquisition = new Promise<void>((resolve, reject) => {
      settleAcquisition = resolve
      failAcquisition = reject
    })
    // The TSP attempt owns the tty from the moment the connector starts; an honest
    // decline hands it back to PiTui (the unchanged default). A boot that never
    // asked for TSP must NOT suspend: `selectRendererMount` returns undefined for
    // it after an `await`, and suspending would drop PiTui's own queued output.
    const tspAttempt = tspRequested(process.env)
    if (tspAttempt) terminalOutput.suspend()
    try {
      // PR-Q: ONE effective keymap instance for the TSP branch. It compiles the
      // SAME action table + safe mode + persisted user bindings the PiTui
      // manager uses, so conflicts, `false` and leader-only declarations are
      // decided by the shared resolver instead of by a raw config read. The TSP
      // renderer has no leader state machine, so a leader-only binding yields NO
      // direct key (`keysFor` is empty) and the Dock truthfully paints plain
      // `Manage` instead of a shortcut TSP cannot execute.
      const tspQueueKeybindings = new HostKeybindingManager()
      if (process.env.DSH_PI_TUI_SAFE_KEYBINDINGS === '1') {
        tspQueueKeybindings.setSafeMode(true)
      } else {
        tspQueueKeybindings.setUserConfiguration(parseUserKeybindings(tuiSettings?.get().keybindings))
      }
      const queueOpenKeys = (): readonly string[] => tspQueueKeybindings.keysFor('app.queue.open')
      rendererMount = await selectRendererMount({
        log: (message, fields) => diag.info(message, fields),
        // TSP-7 PR-D: the boot-time footer projection source. The resolver is
        // evaluated ONLY inside the TSP mount (never on the PiTui path or a
        // declined connect) — the settings owner performs the read-only
        // readiness-gated ConfigPort read.
        resolveFooterConfig: () => settings.resolveTspFooterConfig(),
        connectTsp: productionTspConnector({
          // R13: no boot-time cwd: the production renderer's tool-path root is
          // the CURRENT formally committed display-subject workspace, sampled
          // through its bound status reader — never this Client launch cwd.
          displayState,
          // PR-Q: the SAME effective `app.queue.open` action the PiTui keymap
          // compiles (definitions + persisted user overrides + safe mode). The
          // TSP renderer owns no keymap; this is the one live read its raw key
          // stream and its Dock label consume.
          queueOpenKeys,
          requestExit: () => exitIntent.request('keyboard'),
          // The pre-bind emergency Ctrl+C and the fatal fallback use the FINAL
          // exit controller directly: there is no mounted choice surface yet,
          // and a startup emergency must never wait for one.
          requestImmediateExit: () => requestExit(),
          onFatal: rendererOnFatal,
          log: (message, fields) => diag.info(message, fields),
          logError: (message, fields) => diag.error(message, fields),
          // PR-B1: the SAME bridge the PiTui renderer consumes. The TSP
          // renderer reads it ONLY to prove a tool row's target kind; the
          // Direct/Remote locality is the bridge's own (a Direct lookup of
          // the scoped registry, a Remote derivation from the raw args).
          toolPresenter: present,
          // PR3: the ONE Client-local clipboard callback for a published
          // visual's authoritative payload. Clipboard policy stays in
          // ClientActions; the renderer only forwards the exact payload.
          copyVisual: text => clientActions.copySelection(text),
          // Feature History PR2-A: the SAME process recall memory the PiTui
          // branch receives, injected before the renderer selection so the TSP
          // mount never creates a mount-local kernel on the Split Client.
          ...(inputRecall === undefined ? {} : { inputRecall }),
        }),
        env: process.env,
      })
    } catch (error) {
      // A REAL connect failure: the runner's fatal path owns it. The acquisition
      // stage is settled so the teardown transaction cannot wait on a renderer
      // that was never acquired.
      settleAcquisition?.()
      throw error
    }
    if (tspAttempt && rendererMount === undefined && !cleanedUp) terminalOutput.resume()
    if (cleanedUp) {
      // CANCELLED while the SDK handshake was in flight: release the acquired tty
      // owner (ONE close, raw restored), skip the mount AND the PiTui fallback,
      // and stop this boot — the exit already owns the resume hint and
      // `appExit`. The surface was correctly disposed, so `start` is NOT
      // attempted: nothing is resurrected and no hot fallback starts a second
      // renderer. A release failure is NOT a startup failure — but it must reach
      // the shared teardown OUTCOME (the published transaction rejects), never a
      // fulfilled teardown with a tty still held.
      let releaseFailed = false
      let releaseFailure: unknown
      try {
        await releaseAcquiredRenderer()
      } catch (releaseError) {
        releaseFailed = true
        releaseFailure = releaseError
      }
      if (releaseFailed) {
        try {
          diag.error('tsp renderer: release failed after a cancelled startup', {
            error: safeErrorMessage(releaseFailure),
          })
        } catch {
          // A throwing diagnostics channel must not block the exit.
        }
        failAcquisition?.(releaseFailure)
      } else {
        settleAcquisition?.()
      }
      settleSurfaceCancelled('cancelled during renderer acquisition')
      return
    }
    // PR3-B B2 (§3.3): the renderer CAPABILITY settles here, before the mount
    // and before any held input can be consumed — the surface's live getters
    // (`supportsLocalShellCards`, `supportsTuiBuiltinUi`) must report the TSP
    // renderer from the first bound key.
    tspRendererActive = rendererMount !== undefined
    }
    // Split-Client PiTUI ONLY: bind the ROOT interaction delivery to this
    // application's ONE committed-Session authority. `rendererMount !==
    // undefined` is the TSP branch, whose native modal seat keeps its own
    // admission and MUST NOT be upgraded by the new gate; the unbound delivery
    // therefore preserves its pre-G567 behavior. The binding is installed
    // before `surface.attachInteraction()` registers the providers.
    const interactionDeliveryBinding = rendererMount === undefined
      && interactionDelivery !== undefined
      ? interactionDelivery.bindCommittedSession(
          () => companionMode
            ? (companionAccess === 'interactive-direct-child'
                ? viewer.read()?.id
                : companionAccess === 'side'
                  ? sideSurfaceRef?.activeSideSessionId()
                  : undefined)
            : sideSurfaceRef?.activeSideSessionId() ?? ownership.currentSessionId(),
          listener => {
            if (companionMode) {
              if (companionAccess === 'side') {
                return sideSurfaceRef?.subscribeSubjectChange(listener) ?? (() => {})
              }
              return viewer.subscribeSubjectChange(listener)
            }
            const unsubscribeScope = ownership.subscribeScopeInvalidation(listener)
            const unsubscribeSide = sideSurfaceRef?.subscribeSubjectChange(listener)
            return () => {
              unsubscribeScope()
              unsubscribeSide?.()
            }
          },
        )
      : undefined
    if (interactionDeliveryBinding !== undefined) {
      ctx.effect(function* () { yield interactionDeliveryBinding })
    }
    const historySeatFactory = (await import('../runtime/history-search-seat.ts')).createRemoteHistorySeat
    try {
      surface.start({
      events: { ...applicationEvents.events, sessionActivity: () => exitIntent.activity() },
      onTerminalOwnership: (owned: boolean) => {
        if (owned) {
          if (cleanedUp || tspRendererActive) return
          terminalOutput.resume()
          programResumeReporter?.resume()
        } else {
          terminalOutput.suspend()
          programResumeReporter?.suspend()
        }
      },
      restoreTerminalTitle: () => { status.refreshTerminalTitle() },
      terminalPastedPath: pastedImageIntake,
      ...(remoteSources?.actionCards === undefined ? {} : { actionCards: remoteSources.actionCards }),
      ...(rendererMount === undefined ? {} : { renderer: rendererMount }),
      workspaceRoot: cwd,
      iconStyle: iconStyleOf(tuiSettings?.get().iconStyle),
      displayState,
      historySearchRead: remoteSources.historySearch,
      historySeatFactory,
      historySearchDiag: diag,
      ...(inputRecall === undefined ? {} : { inputRecall }),
      // The durable-image read (plan M8/M10): history images resolve through
      // `ctx.attachments.readImage` only — never the draft store. The read
      // callback is a late-bound service access (AGENTS.md: never a bare
      // property read of a non-injected service).
      //
      // M3-5 PR2 Step 9: the read AUTHORITY belongs to the attachment ref's OWNING
      // presentation, not to whichever Session is on screen when the read runs. The
      // renderer samples this scope ONCE per thumbnail construction, the component
      // keeps it immutably, and the image loader keys the bytes/in-flight/error
      // state AND its subscribers by it. On Remote the read then borrows the exact
      // retained binding of THAT Session. A mount without the seam fails closed
      // instead of late-selecting a subject. Direct keeps its in-process
      // `ctx.attachments.readImage`.
      //
      // The token is a display-subject LIFETIME, not the bare session id: the
      // official Client authorizes `session/attachment` per Session and a same-id
      // binding rollover is a NEW generation, so reusing one session id would let a
      // child's image ride the parent's authorization or inherit a retired
      // generation's entry. A plain re-render of the SAME lifetime reuses the same
      // token object.
      imageScope: () => {
        const side = sideSurfaceRef?.read()
        const child = viewer.read()
        const secondary = side ?? child
        const sessionId = secondary?.id ?? ownership.currentSessionId()
        if (sessionId === undefined) return undefined
        // ONE stable token per LIFETIME slot (main / viewed child). Comparing
        // against a single "previous" token would RE-MINT the main token after
        // every child visit (same key, new object), and because the loader keys
        // object scopes by identity that would silently drop the main
        // presentation's cached bytes/failures/subscribers on each viewer round
        // trip. The two slots are naturally bounded — a lifetime is identified by
        // its owner/viewer generation, and a replaced generation mints a new one.
        if (secondary === undefined) {
          const key = `main:${ownership.generation()}:${sessionId}`
          if (imageScopeMain !== undefined && imageScopeMain.key === key) return imageScopeMain
          // The transport token (Connection generation + EXACT binding identity) is
          // captured HERE, once per lifetime, and travels with the scope: the read
          // re-checks it before touching any Session, so a retired presentation can
          // never borrow a successor binding for the same Session id.
          imageScopeMain = {
            key,
            sessionId,
            transportToken: remoteSources?.sessionFacts.captureTransportToken(sessionId) as
              RemoteTransportLifetime | undefined,
          }
          return imageScopeMain
        }
        const key = `${side === undefined ? 'child' : 'side'}:${surface.display.getViewerGeneration()}:${sessionId}`
        if (imageScopeChild !== undefined && imageScopeChild.key === key) return imageScopeChild
        imageScopeChild = {
          key,
          sessionId,
          // The capture is the composition root's structural read of the official
          // transport identity (Connection generation + exact binding object).
          transportToken: remoteSources?.sessionFacts.captureTransportToken(sessionId) as
            RemoteTransportLifetime | undefined,
        }
        return imageScopeChild
      },
      readImage: (ref, context) => {
        const subject = context as
          { readonly sessionId?: unknown; readonly transportToken?: unknown } | undefined
        if (subject === undefined || typeof subject !== 'object' || typeof subject.sessionId !== 'string') {
          throw new ImageLoadError(
            'The image request carries no presentation scope — the Remote image read requires the owning presentation\'s subject.',
          )
        }
        if (subject.transportToken === undefined || typeof subject.transportToken !== 'object') {
          throw new ImageLoadError(
            'The image request carries no presentation lifetime — the Remote image read requires the exact binding the owning presentation was authorized under.',
          )
        }
        return remoteSources.attachments.readDurableImage(
          subject.sessionId,
          ref,
          subject.transportToken as RemoteTransportLifetime,
        )
      },
      present,
      captureHistoryScope: () => {
        const scope = sessionScope.capture()
        const remote = createRemoteHistoryOpenScope({
          sessionId: scope.sessionId,
          isScopeCurrent: () => sessionScope.isCurrent(scope),
          sessionFacts: remoteSources.sessionFacts,
          workspaceFacts: backend.sessionWorkspaceFacts,
          workspaceIntent: scope.sessionId === undefined ? workspaceNextIntent : undefined,
          inputRecall,
          diag,
        })
        return { sessionId: scope.sessionId, isCurrent: () => sessionScope.isCurrent(scope), remote }
      },
      // M5: a material width change refreshes the command surface (the runner
      // coalesces to its interval).
      onTerminalResize: () => settings.requestFooterCommandRefresh(),
      // Issue #7: the fullscreen drag selection and `/copy` are the SAME user
      // copy intent and share ONE clipboard policy. That policy delivers
      // through two independent legs (terminal-client OSC 52 + native/helper
      // compatibility) and never lets a host helper success suppress the OSC 52
      // leg — otherwise a remote host helper would strand the copy in the
      // remote clipboard.
      copySelection: (text) => clientActions.copySelection(text),
      // Delivered files (PR1): the surface's own display-subject decision,
      // exposed to the mounted renderer as the narrow two-function capability.
      // The TUI never sees the Folder or the runtime object.
      deliveredFiles: {
        snapshot: () => surface.deliveredFilesSnapshot(),
        isCurrent: (snapshot) => surface.isDeliveredFilesSnapshotCurrent(snapshot),
      },
      // Delivered files (PR2): the Host READ port, BOUND to the snapshot's own
      // display subject. The app reselects no session of its own and never
      // falls back to the Client filesystem; an assembly without the port gets
      // the definite unavailable state.
      deliveredFilePreview: (snapshot) => {
        const port = backend.deliveredFileRead
        return {
          stat: (path: string, signal: AbortSignal) => port.stat(snapshot.sessionId, path, signal),
          // The PORT owns the page size; the capability never passes one.
          read: (path: string, offset: number, signal: AbortSignal) =>
            port.read(snapshot.sessionId, path, offset, signal),
        }
      },
      reportDeliveredFileFailure: (message, error) => {
        // Structured, never a swallowed failure: the unclassified cause stays
        // readable in the diagnostics channel beside the message.
        diag.error(message, {
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        })
      },
      // Headless-test seam (M3-4 PR3 image L6): the live image draft store.
      // Production paths never read it.
      draftImageStoreForTest: draftImages,
      draftFileStoreForTest: draftFiles,
      // Image UX PR1: the composer preview reads the SAME store through a
      // READ-ONLY projection. The Store owns the bytes and the bounded
      // undo-retention budget; the host fork Editor owns the real Undo
      // history. The bridge reservation is scoped to one synchronous submit
      // dispatch. No second writer/table.
      draftImagePreviewSource: {
        values: () => draftImages.values(),
      },
      draftImagePreviewLiveDraft: (read) => draftImages.setLiveDraftTextSource(read),
      draftImagePreviewReserve: (text) => draftImages.pinReferenced(text),
      draftImagePreviewUndo: {
        registerUndoOwner: (owner, retireDraftImage) => draftImages.registerUndoOwner(owner, retireDraftImage),
        releaseUndoForOwner: (owner) => draftImages.releaseUndoForOwner(owner),
        reconcileUndoOwner: (owner, placeholders) => draftImages.reconcileUndoOwner(owner, placeholders),
      },
      // Fullscreen OSC 8 link clicks + the Windows right-click paste: the alt
      // screen's mouse capture swallows both native behaviors, so the host
      // opens http/https links itself and reads the clipboard through the same
      // platform-aware policy as the image paste probe.
      openExternalUrl: (url) => openExternalUrl(url),
      readClipboardText: () => clientActions.readClipboardText(),
      // TS8-E: the composition zone reads the live terminal palette here and
      // injects the image fallback colour, so `app/surface/**` never imports a
      // `tui/theme/**` path.
      imageFallbackColor: color.textDim,
      })
    } catch (error) {
      // PR3-A ownership handshake: the surface rejected the mount — most often
      // because a teardown disposed it while the SDK handshake was in flight.
      // The connected session is OWNED and must be closed before the error
      // reaches the fatal path (otherwise raw-mode stdin stays held with no
      // registered disposer) — and a rejection that coincides with an ALREADY
      // running teardown is the CANCELLATION of this startup, not a startup
      // failure: the exit transaction (which awaits the acquisition stage)
      // finishes with the tty restored and owns the hint/`appExit`. `start()`
      // keeps its disposed rejection: nothing is resurrected here.
      // R2-3: the PRIMARY startup error keeps propagating; a secondary release
      // failure is recorded (a silent `catch {}` would hide a tty that stayed in
      // raw mode). Its PRESENCE is tracked separately from its value: a release
      // that legally rejects `undefined` is still a failure.
      let releaseFailed = false
      let releaseFailure: unknown
      try {
        await releaseAcquiredRenderer()
      } catch (error_) {
        releaseFailed = true
        releaseFailure = error_
      }
      if (releaseFailed) {
        try {
          diag.error('tsp renderer: release failed after a rejected mount', {
            error: safeErrorMessage(releaseFailure),
            primary: safeErrorMessage(error),
          })
        } catch {
          // A throwing diagnostics channel must not replace the primary.
        }
        // The acquired tty owner was NOT released: the shared teardown outcome
        // must carry that failure too — never a fulfilled teardown.
        failAcquisition?.(releaseFailure)
      } else {
        settleAcquisition?.()
      }
      if (cleanedUp) return
      throw error
    }
    rendererTransferred = rendererMount !== undefined
    settleAcquisition?.()
    if (startupSettlement?.registerRecoveryFacts !== undefined) {
      const unregister = startupSettlement.registerRecoveryFacts(captureClientRecovery)
      ctx.effect(() => unregister, 'tui-runner recovery facts')
    }
    if (!companionMode) startupSettlement?.surfaceReady()
    // OSC 7577 starts only at the REAL mounted PiTUI boundary. The initial
    // sample covers a startup Resume that committed before this subscription;
    // the payload-less ownership notifications may be generation-only, so the
    // reporter re-reads the committed id every time.
    if (programResumeReporter !== undefined && rendererMount === undefined) {
      if (lifecycleController.signal.aborted) {
        programResumeReporter.dispose()
      } else {
        const unsubscribe = ownership.subscribeScopeInvalidation(() => { programResumeReporter.observe() })
        let observing = true
        lifecycleController.signal.addEventListener('abort', () => {
          if (!observing) return
          observing = false
          unsubscribe()
        }, { once: true })
        programResumeReporter.install()
      }
    }
    // The mounted surface is now live. On the PiTui branch the runner borrows
    // the TuiApp reference (the surface owner keeps the lifetime); the TSP
    // renderer branch has NO TuiApp (the slot stays undefined: command
    // registrations skip their completions install, input-gated execution
    // paths never run) — the PiTui-only steps in the block below (the
    // keymap/theme/footer boot application, the plugin-keybinding sync, the
    // extension chrome seams, focus reporting) are skipped for it, exactly as
    // the A0 audit classified them (display-preference chrome, never business
    // state: Tern owns its own theme, keymap and chrome).
    const tspRenderer = rendererMount !== undefined
    if (!tspRenderer && companionController !== undefined) {
      const controller = companionController
      runDetached('companion host warm probe', () => controller.warmProbe(), { diag })
    }
    if (!tspRenderer) {
      app = surface.app
      // Context identity (PiTui only): the readable display names of the
      // relay/settled Agent cards ride the EXISTING semantic SessionReader
      // port (official titles + projection batch); the Task Center's global
      // descendant rows stay the catalog-label authority. TSP is explicitly
      // out of this scope and presents its own transcript.
      surface.attachAgentContextIdentity({ sessionReader: backend.sessionReader })
      settings.applySafeKeybindingsMode()
      settings.applyUserKeybindings()
      // M3: the user keybindings reload seam is EXPLICIT — `/keybindings
      // reload` re-reads the settings document and re-validates/rebuilds the
      // keymap (plan §12/§16). There is deliberately NO automatic settings
      // watch here: a `watch(callback)` would be a Direct-only dependency —
      // the TuiSettingsConfig port is get/replace only, a future Remote
      // adapter cannot map a callback across the process boundary, and the
      // migration rule forbids callbacks across the wire (see
      // docs/architecture/host-client.md). A settings edit takes effect after
      // `/keybindings reload`; the fail-soft parser above keeps the keymap's
      // last-known-good state on any read/parse error.
      // M2: the plugin contributions compile into the effective keymap at the
      // LOWEST priority (a Host action always wins). A4-5: the sync and its
      // registry subscription are surface-owned (`surface.bindPluginKeybinds`);
      // the surface syncs on every invalidation (the manager skips unchanged
      // rules, so the rebuild is cheap) and releases the subscription with the
      // surface teardown.
      surface.bindPluginKeybinds()
      surface.attachSurfaceSeams({ refreshCommandCompletions: () => command.refreshCompletions() })
      // Terminal focus reporting (CSI ? 1004) for the completion notification
      // policy: enabled at TUI mount, disabled in cleanup so the mode never
      // leaks into the shell after exit. Skipped on TSP: the ANSI write would
      // fight the SDK-owned tty (Tern owns focus presentation).
      surface.enableFocusReporting()
      // A5b-2: the RESTORED display preferences (Home/End, wheel, fullscreen,
      // theme) are applied by their owner at this SAME startup position. They
      // are PiTui chrome; Tern owns the equivalent presentation natively.
      settings.applyBootDisplay()
      const companionTheme = companionSubagent?.theme ?? companionSide?.theme
      if (companionTheme === 'dark' || companionTheme === 'light') {
        app.trackTerminalTheme(false)
        app.applyTheme(companionTheme, { value: companionTheme })
      }
      settings.applyFooterSettings()
    }
    status.refreshTerminalTitle()
    status.refreshTerminalCwd()
    surface.attachEventRouting({
      isCleanedUp: () => cleanedUp,
      isAttachedSession: (session) =>
        ownership.currentSessionId() === session.id
        || viewer.read()?.id === session.id
        || sideSurfaceRef?.isAttachedSession(session.id) === true,
      currentSessionId: () => ownership.currentSessionId(),
      hasLiveAgent: () => ownership.currentSessionId() !== undefined || viewer.read()?.id !== undefined || sideSurfaceRef?.activeSideSessionId() !== undefined,
      completionOwnerId: () => undefined,
      observeMainEvent: (_sessionId, event) => {
        let settledViewChildId: string | undefined
        let refreshAgents = false
        if (event.type === 'tool/call') {
          presentation.setToolArgs(event.data.callId, typeof event.data.arguments === 'string'
            ? event.data.arguments
            : JSON.stringify(event.data.arguments))
          if (typeof event.data.name === 'string' && event.data.name.startsWith('subagent')) {
            refreshAgents = true
            let description = ''
            try {
              const parsed = JSON.parse(event.data.arguments)
              if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { description?: unknown }).description === 'string') {
                description = (parsed as { description: string }).description
              }
            } catch {
              // A non-JSON arguments payload carries no matchable description.
            }
            viewer.noteSubagentCall(event.data.callId, description)
          }
        } else if (event.type === 'tool/result') {
          const callId = event.data.message.toolCallId
          presentation.deleteToolArgs(callId)
          settledViewChildId = viewer.settleSubagentCall(callId)
        }
        return { settledViewChildId, refreshAgents }
      },
      // The opening viewer's buffer stays runner-owned (`openingViewer` /
      // `viewerOpen`); the surface owns the decision to route into it.
      appendOpeningViewerEvent: (sessionId, event) => {
        return viewer.appendOpeningEvent(sessionId, event)
      },
      main: () => presentation.main,
      viewedChildId: () => sideSurfaceRef?.activeSideSessionId() ?? viewer.read()?.id,
      viewedChild: () => sideSurfaceRef?.isActive() === true
        ? sideSurfaceRef.presentation()
        : viewer.presentation(),
      mainFolder: () => presentation.mainFolder(),
      viewedChildFolder: () => sideSurfaceRef?.isActive() === true
        ? sideSurfaceRef.read()!.folder
        : viewer.read()!.folder,
      // A4-4 pending-input capabilities: the semantic subject + snapshot read,
      // the client-local submission echoes and the text projection. The
      // presentation join/own-input/viewport policy is surface-owned.
      pendingSubjectId: () => sideSurfaceRef?.pendingSubjectId() ?? viewer.pendingSubjectId(),
      pendingSnapshot: (sessionId) => backend.pendingInputReader.snapshot(sessionId),
      submissionEchoes: (sessionId) => submission.snapshotEchoes(sessionId),
      queueTextOf: content => queueTextOf(content as readonly import('@deepseek-ai/dsh-llm').ContentBlock[]),
      exitView: () => { viewer.exitView() },
      refreshStatusCheap: () => status.refresh(),
      // M6-1 F8: a policy knob event revokes the observation's committed
      // snapshots and starts ONE controlled re-read of the official Host
      // store (never a local event-log fold).
      invalidateSessionPolicy: sessionId => {
        // Revoke only. The SAME event tick continues with the routing's cheap
        // status refresh, whose `readSnapshot` starts the one controlled read
        // (or an open Settings repaint already did) — an explicit refresh here
        // would double-read and supersede the caller's own read.
        sessionPolicyObservation.invalidate(sessionId)
      },
      refreshStatusAndWelcome: () => {
        status.refresh()
        status.updateWelcomeCard()
      },
      // The effective-directory projection changed: re-derive every
      // cwd-dependent presentation fact of THIS session (footer/welcome, the
      // OSC 0 identity fallback, the terminal-local OSC 7 write).
      refreshWorkspaceFacts: () => {
        status.refresh()
        status.updateWelcomeCard()
        status.refreshTerminalTitle()
        status.refreshTerminalCwd()
      },
      applyGoalChange: (event) => status.applyGoalChange(event),
      sessionTitleOf: (event) => foldSessionTitle([event])?.title,
      // M3-4 PR2 / M3-5 PR2 Step 7: the Remote bounded-window history
      // extension targets the ACTIVE DISPLAY SUBJECT — the viewed child
      // Session while its viewer is mounted, else the main Session. Direct
      // returns false (its fold already holds the complete log).
      extendLoadedHistory: () => {
        if (remoteSources === undefined) return false
        const sideId = sideSurfaceRef?.activeSideSessionId()
        const viewedChildId = sideId ?? viewer.read()?.id
        const sessionId = viewedChildId ?? ownership.currentSessionId()
        if (sessionId === undefined || cleanedUp) return false
        // The in-flight latch is SUBJECT-scoped: a page still loading for the
        // PREVIOUS subject must not swallow the new subject's first PageUp
        // (each subject owns its own official paging operation). A child page
        // that settles after the viewer switched/exited is dropped.
        if (remoteHistoryLoadingFor === sessionId) return true
        remoteHistoryLoadingFor = sessionId
        runOwned('remote loadOlder', async () => {
          try {
            if (sideId !== undefined) {
              if (sideSurfaceRef?.activeSideSessionId() !== sideId) return
              await sideSurfaceRef.extendHistory()
              return
            }
            if (viewedChildId !== undefined) {
              const child = viewer.read()
              if (child === undefined || child.id !== sessionId) return
              // The viewer owns the child's presentation: page the child's
              // exact retained generation. The official publication drives the
              // ONE refold pump; settlement alone never rebuilds the fold.
              await viewer.extendViewedChildHistory()
              return
            }
            const before = await remoteSources.presentationReader.read(sessionId)
            if (before === undefined || !before.hasMore || before.loadingOlder) return
            // HISTORY PAGING: `loadOlder` joins older events at the front and the
            // official publication then drives the ONE serialized reconcile pump
            // with the `paging` reason (a direct re-fold here would race the pump
            // and could baseline a boundary a recovery reconcile still has to
            // measure).
            await remoteSources.presentationReader.loadOlder(sessionId, lifecycleController.signal)
          } finally {
            if (remoteHistoryLoadingFor === sessionId) remoteHistoryLoadingFor = undefined
          }
        }, { diag, sessionId: () => sessionId })
        return true
      },
      settleLocalSubmitAck: (reason) => submission.settleLocalSubmitAck(reason),
      markSubmitLatency: (sessionId, phase) => { submission.markLatency(sessionId, phase) },
      markContextDirty: () => status.markContextDirty(),
      refreshContextMeasurement: (reason) => status.refreshContextMeasurement(reason),
      currentWorkingFromLog: () => currentWorkingFromLog(),
      flushTurn: () => {},
      registeredAgentIs: () => false,
      isCurrentOwnerAgent: () => false,
      viewedChildAgent: () => viewer.viewedChildAgent(),
      setViewedChildAgent: (agent) => viewer.setViewedChildAgent(agent),
      setViewedQueueAgent: (agent) => viewer.setViewedQueueAgent(agent),
      agentForSession: () => undefined,
      applyViewedChildAssistantInput: (input) => viewer.applyAssistantInput(input),
      applyMainAssistantInput: (input, sessionId) => {
        presentation.applyAssistantInput(input)
        if (input.kind === 'chunk' && isAssistantTokenDelta(input.chunk)) {
          submission.markLatency(sessionId, 'assistant.first')
        }
      },
    })
    const taskSource = createTaskSource({
      remoteSources,
      currentSessionId: () => ownership.currentSessionId(),
      generation: () => ownership.generation(),
      isCleanedUp: () => cleanedUp,
    })
    surface.attachTasks({
      sessionId: () => ownership.currentSessionId(),
      captureSubject: () => ownership.captureSubject(),
      subjectMatches: (subject) => captureMatches(subject),
      enterView: (childId: string, label: string | undefined, mode: 'one-shot' | 'continuable', parentSessionId: string, activity: 'running' | 'inactive', depth?: number) =>
        viewer.enterView(childId, label, mode, parentSessionId, activity, depth),
      interruptSubagent: (parentSessionId, childSessionId) =>
        sessionRuntime.withControl(requireLiveScope(), () => backend.subagent.interrupt({
          parentSessionId: parentSessionId as SessionId,
          childSessionId: childSessionId as SessionId,
          mode: 'continuable',
        })),
      rowSelectionDisposition: taskRowSelectionDisposition,
      subagentJobTranscriptId,
      subagentJobViewHint,
      jobObservation: backend.jobObservation,
      jobs: {
        list: (sessionId) => sessionId === undefined ? [] : remoteSources.task.jobs(sessionId),
        subscribe: (listener) => remoteSources.task.subscribeJobs(() => listener({ type: 'state' })),
      },
      taskRead: taskSource.taskRead,
      teamBoard: backend.teamBoard,
    }, {
      diag,
      isCleanedUp: () => cleanedUp,
    })
    if (!companionMode) {
      const activeParentSessionId = (): string | undefined =>
        sideSurfaceRef?.activeSideRef()?.parentSessionId ?? ownership.currentSessionId()
      surface.attachSessionHub({
        sidechat: backend.sidechat,
        sideSurface: () => sideSurfaceRef,
        sessionArchiveAction,
        workspaceArchive,
        jobObservation: backend.jobObservation,
        ownership,
        diag,
        terminal: backend.terminal,
        canSplitRight: () => companionRouter.canSplitRight('terminal'),
        attachTerminal: createSessionHubTerminalAttach({
          activeParentSessionId,
          runExclusive: run => surface.app.runExclusiveTerminal(run),
          runAttach: (sessionId, terminalId) => runTerminalAttach({
            port: backend.terminal,
            sessionId,
            terminalId,
          }),
          router: companionRouter,
        }),
      })
      const disposeTaskSessions = remoteSources.task.subscribeSessions(() => surface.refreshAgents())
      lifecycleController.signal.addEventListener('abort', () => {
        disposeTaskSessions()
      }, { once: true })
    }
    surface.refreshPendingInput()
    // A5b-3: the semantic command runtime binding AND the facade assembly are
    // command-owned; the composition root only triggers the wiring step.
    command.attachRuntime()
    /**
     * The Remote prepareMessage (M3-4 PR3 Step 7): the REMOTE application
     * preparation builder. The Direct/Remote builder selection happens HERE at
     * the application layer — `submission.prepareMessage()` creates the Direct
     * `UserMessage` (`direct-message-preparation.ts`), while this
     * `preparePrompt()` snapshots the drafts into the immutable `PreparedPrompt`
     * — and the two share only the mention canonicalization and the strict
     * combined placeholder-expansion semantics. The Remote serializer then owns
     * just the Remote preflight/encoding/wire mapping over the official Client
     * contract; the draft semantic layer is never branched by transport.
     */
    const prepareRemotePrompt = async (
      targetSessionId: string | undefined,
      text: string,
      requestId: string,
    ): Promise<unknown> => {
      // Mention canonicalization must match the Direct pipeline exactly: route
      // through the same Host-file port seam.
      const sessionId = targetSessionId ?? ownership.currentSessionId()
      if (sessionId === undefined) throw new Error('a Remote submission requires a live session scope')
      const canonical = await backend.hostFile.canonicalizeMentions(
        { kind: 'session', sessionId },
        text,
      )
      return preparePrompt(sessionId, canonical, { images: draftImages, files: draftFiles }, requestId)
    }
    /**
     * Bind the submission runtime (A3-3). Its surface is the runner's narrow
     * hooks; every write it performs enters through `SessionRuntime.withWriter`
     * and the owner-resolved prompt admission, so the writer-first contract and
     * the per-Agent image window are unchanged.
     */
    submissionRuntime = bindSubmissionRuntime({
      surface: {
        withWriter: <T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T> =>
          sessionRuntime.withWriter(scope, task),
        withSideWriter: <T>(
          side: { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number },
          task: () => Promise<T> | T,
        ): Promise<T> => {
          if (sideSurfaceRef === undefined) throw new SessionScopeSupersededError()
          return sideSurfaceRef.withSideWriter(side, task)
        },
        withPromptAdmission: <T>(scope: LiveSessionScope, line: string, task: () => Promise<T>): Promise<T> =>
          command.runner().withPromptAdmission(scope, line, task),
        // M6 PR-C C3: the Split-Client presence prerequisite (absent on
        // Direct) — every ordinary/queued prompt admission awaits the current
        // view's Host ACK before this Client starts its own new Turn.
        ...(promptPresence === undefined ? {} : { ackPromptView: () => promptPresence.ackCurrentView() }),
        isDisposed: () => cleanedUp,
        isScopeCurrent: (scope) => sessionScope.isCurrent(scope),
        isSideCurrent: side => sideSurfaceRef?.isRefCurrent(side) === true,
        // PR2: the live composer hold — every restore/merge of the hold's
        // own text is a no-op (the draft never left the editor).
        composerHoldActive: () => submission.composerHoldActive(),
        // PR3-B B2: the submission runtime's editor hooks are reachable on
        // BOTH renderers now that the TSP pane submits. They must go through the
        // renderer-neutral composer projection — the PiTui-only `app` binding is
        // undefined on the TSP branch (the B2 review's newly-reachable-consumer
        // requirement).
        restoreSubmissionDraft: (text, ownerRequestId, originSubject) => {
          submission.restoreSubmissionDraft(text, ownerRequestId, originSubject)
        },
        ownsComposerHold: (requestId) => submission.ownsComposerHold(requestId),
        mergeDraftIntoEditor: (text) => {
          const merged = mergeDraft(surface.composer.getDraft(), text)
          surface.composer.setEditorText(merged)
          return merged === text
        },
        restoreStaleDraftIntoEditor: (text, capturedSubject, ownerRequestId) => {
          // PR3-B §7.3 (F2) keeps the suppression policy; PR2/RFL015 adds the
          // owner proof: the owner-aware submission restore is the ONE seam —
          // a foreign live hold's document is never written or rewritten and
          // the restore is deferred to that hold's settlement.
          const sideOrigin = typeof capturedSubject === 'object' && capturedSubject !== null
            && typeof (capturedSubject as { readonly sideSessionId?: unknown }).sideSessionId === 'string'
          if (!sideOrigin
            && !surface.display.retainsStaleDraftRestore()
            && ownership.subjectAuthority.ownerReplaced(capturedSubject as SessionSubject | undefined)) {
            return 'dropped'
          }
          return submission.restoreStaleDraftIntoEditor(text, capturedSubject, ownerRequestId)
        },
        consumeDraftAttachments: (text) => consumeDraftAttachments(text, draftImages, draftFiles),
        markDispatch: (sessionId) => submission.markDispatch(sessionId),
        prepareSubmissionFeedback: ({ scope, ackToken }) => {
          if (sideSurfaceRef?.ownsScope(scope) === true) {
            submission.prepareSubmissionFeedback({
              running: sideSurfaceRef.read()?.activity === 'running',
              ackToken,
            })
            return
          }
          const agent = presentationBridge.liveSessionFactsFor(scope)
          if (agent === undefined) return
          submission.prepareSubmissionFeedback({ running: agent.status === 'running', ackToken })
        },
        settleLocalSubmission: () => submission.settleLocalSubmission(),
        settleSubmitAck: (reason, options) => submission.settleLocalSubmitAck(reason, options),
        notify: (message, kind) => surface.display.notify(message, kind),
        refuseByTransitionFence: (text) => refuseByTransitionFence(
          text,
          () => surface.composer.getDraft(),
          (t) => surface.composer.setEditorText(t),
          (m, k) => surface.display.notify(m, k),
        ),
        prepareMessage: (text, requestId) => prepareRemotePrompt(undefined, text, requestId),
        prepareSideMessage: (side, text, requestId) =>
          prepareRemotePrompt(side.sideSessionId, text, requestId),
        prompt: (sessionId, message, options) =>
          backend.sessionWriter.prompt(sessionId, message, 'queue', options),
      },
    })
    if (!companionMode && !tspRendererActive) {
      worktreeController = new WorktreeController({
        port: backend.worktree,
        pluginManager: backend.pluginManager,
        connectionGeneration: {
          getSnapshot: () => remoteSources.commandSource.connectionGeneration(),
          subscribe: listener => remoteSources.commandSource.subscribeConnectionGeneration(listener),
        },
        captureMainSessionId: () => ownership.currentSessionId(),
        observeMainBinding: (sessionId, listener) => remoteSources.sessionFacts.observeMainBinding(sessionId, listener),
        isMainBindingOpen: sessionId => remoteSources.sessionFacts.isMainBindingOpen(sessionId),
        captureScope: () => sessionScope.captureLive(),
        isScopeCurrent: scope => sessionScope.isCurrent(scope),
        captureTransportToken: sessionId => remoteSources.sessionFacts.captureTransportToken(sessionId),
        isTransportTokenCurrent: (sessionId, token) => remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, token),
        isViewing: () => viewer.isViewing(),
        isSideActive: () => sideSurfaceRef?.isActive() === true,
        subscribeOwnership: listener => ownership.subscribeScopeInvalidation(listener),
        subscribeViewer: listener => viewer.subscribeSubjectChange(listener),
        subscribeSide: listener => sideSurfaceRef?.subscribeSubjectChange(listener) ?? (() => {}),
        withWriter: (scope, task) => activeSurfaceScope.withWriter(scope, task),
        withOrderedSessionWrite: (scope, task) => submission.withOrderedSessionWrite(scope, task),
        beginClientWrite: () => submission.beginClientWrite(),
        runOwned: (label, task) => {
          runOwned(label, task, { diag, sessionId: () => ownership.currentSessionId() })
        },
        notify: (message, kind) => surface.display.notify(message, kind),
        refreshCompletions: () => command.refreshCompletions(),
        isCleanedUp: () => cleanedUp,
      })
      surface.attachWorktreeController(worktreeController)
    }
    if (!tspRendererActive) {
      timelineController = new TimelineController({
        port: backend.timeline,
        pluginManager: backend.pluginManager,
        connectionGeneration: {
          getSnapshot: () => remoteSources.commandSource.connectionGeneration(),
          subscribe: listener => remoteSources.commandSource.subscribeConnectionGeneration(listener),
        },
        resolveSubject: () => {
          if (sideSurfaceRef?.isActive() === true) {
            const sessionId = sideSurfaceRef.activeSideSessionId()
            if (sessionId !== undefined) {
              return { kind: 'side', sessionId, lockedCompanion: companionSide !== undefined }
            }
          }
          if (viewer.isViewing()) {
            const viewed = viewer.read()
            if (viewed !== undefined) return { kind: 'subagent', sessionId: viewed.id, lockedCompanion: false }
          }
          const sessionId = ownership.currentSessionId()
          return sessionId === undefined ? undefined : { kind: 'main', sessionId, lockedCompanion: false }
        },
        observeMainBinding: (sessionId, listener) => remoteSources.sessionFacts.observeMainBinding(sessionId, listener),
        captureTransportToken: sessionId => remoteSources.sessionFacts.captureTransportToken(sessionId),
        isTransportTokenCurrent: (sessionId, token) => remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, token),
        captureScope: () => activeSurfaceScope.capture(),
        isScopeCurrent: scope => activeSurfaceScope.isCurrent(scope),
        subscribeOwnership: listener => ownership.subscribeScopeInvalidation(listener),
        subscribeViewer: listener => viewer.subscribeSubjectChange(listener),
        subscribeSide: listener => sideSurfaceRef?.subscribeSubjectChange(listener) ?? (() => {}),
        withWriter: (scope, task) => activeSurfaceScope.withWriter(scope, task),
        runOwned: (label, task) => {
          runOwned(label, task, { diag, sessionId: () => ownership.currentSessionId() })
        },
        notify: (message, kind) => surface.display.notify(message, kind),
        isCleanedUp: () => cleanedUp,
      })
      surface.attachTimelineController(timelineController)
    }
    const normalRemoteActivationEligible = startupSettlement?.normalPublicLaunch === true
      && configuredExactSessionId === undefined
      && sessionLaunch === undefined
      && !companionMode
    const shouldActivateRemoteOnLaunch = normalRemoteActivationEligible
      && ownership.currentSessionId() === undefined
      && workspaceNextIntent.snapshot().intent !== undefined
    const startupSessionId = ownership.currentSessionId()
    if (startupSessionId !== undefined) {
      await initRemoteLiveSurface(startupSessionId)
    } else {
      if (!companionMode) surface.display.setWelcomeIdle(true)
      status.refresh()
      status.refreshTerminalTitle()
      status.refreshTerminalCwd()
      if (!shouldActivateRemoteOnLaunch && !companionMode) {
        runDetached('first workspace preflight', async () => {
          await sessionRuntime.preflightWorkspace()
          status.updateWelcomeCard()
        }, { diag, sessionId: () => ownership.currentSessionId() })
      }
    }
    if (!companionMode) {
      command.register({})
      disposeModelDirectory = backend.catalog.models.subscribeDirectoryChanges?.(() => {
        if (cleanedUp) return
        status.refresh()
        status.updateWelcomeCard()
      }, (label, task) => {
        runOwned(label, task, {
          diag,
          sessionId: () => ownership.currentSessionId(),
          isCancellation: error => error instanceof SupersededReadError || lifecycleController.signal.aborted,
          onResult: () => {},
        })
      })
      openScheduleWorkspaceForFooter = () => {
        const result = openSchedule()
        if (result.kind === 'error') surface.display.notify(result.text, 'error')
      }
      const observer = createSessionScheduleObserver({
        port: backend.schedule,
        runOwned: (label, task) => { runOwned(label, task, { diag }) },
        diag,
        onChange: () => {
          if (cleanedUp) return
          surface.setScheduledTaskCount(sessionScheduleObserver?.countForSession(ownership.currentSessionId()) ?? 0)
        },
      })
      sessionScheduleObserver = observer
      observer.start()
    } else if (companionAccess === 'interactive-direct-child') {
      command.registerCompanionModel()
    } else if (companionAccess === 'side') {
      command.registerCompanionSide()
    }
    // PR-C (TSP-7): the `/model` UI entry is armed the moment its registration
    // settled and BEFORE `bindRendererInput()` (the end of this startup) can
    // deliver the first bound input. The entry runs the SAME registered
    // handler body under the project's owned-task model (never a bare void
    // promise); its own outcome paths already own every notice.
    openRegisteredModelPicker = entry => {
      runOwned('model picker UI entry', () => command.openModelPicker(entry), {
        diag,
        sessionId: () => ownership.currentSessionId(),
      })
    }
    // TSP-7 PR-G: the quick entry rides the SAME registered command surface, the
    // SAME owned-task wiring and the same arming window (before
    // `bindRendererInput()` can deliver the first bound click).
    openRegisteredModelQuick = () => {
      runOwned('model quick UI entry', () => command.openModelQuick(), {
        diag,
        sessionId: () => ownership.currentSessionId(),
      })
    }
    modelPickerAvailableOwner = () => command.modelPickerAvailable()
    // TSP-7 Welcome D: the Welcome's Resume action rides the SAME registered
    // `/sessions` command surface, the SAME owned-task wiring and the same
    // arming window (before `bindRendererInput()` can deliver the first bound
    // click). The command owns the listing, the switch and every notice; this
    // entry only opens it.
    openRegisteredSessionBrowser = (request) => {
      runOwned('welcome session browser UI entry', () => command.openSessionBrowser(request), {
        diag,
        sessionId: () => ownership.currentSessionId(),
      })
    }
    sessionBrowserAvailableOwner = () => command.sessionBrowserAvailable()
    // Mouse PR4: the TSP native Tasks status segment's pointer entry rides the
    // SAME registered `/tasks` command surface and the SAME owned-task wiring,
    // armed in the same window (before `bindRendererInput()` can deliver the
    // first bound action). The command owns the Session admission, the
    // capability refusal and the Task Runtime opener; this entry only opens
    // it. It never injects a `/tasks` line into any editor.
    openRegisteredTasksBrowser = () => {
      runOwned('tasks browser UI entry', () => command.openTasksBrowserUi(), {
        diag,
        sessionId: () => ownership.currentSessionId(),
      })
    }
    tasksBrowserAvailableOwner = () => command.tasksBrowserUiAvailable()
    // The ONE archive subscription and the ONE scope-invalidation edge. The
    // accepted root fact itself is the only change source; there is no
    // archive-specific draft/write/input/eligibility re-drive. The immediate
    // call covers a fact accepted between startup publication and this install.
    const disposeArchiveSubscription = workspaceArchive.subscribe(reconcileArchivePosture)
    const disposeArchiveScopeEdge = ownership.subscribeScopeInvalidation(() => {
      reconcileArchivePosture()
    })
    lifecycleController.signal.addEventListener('abort', () => {
      disposeArchiveSubscription()
      disposeArchiveScopeEdge()
    }, { once: true })
    reconcileArchivePosture()
    // Split-Client only: the modal-safe Alt+W entry. It commits the root
    // presentation-only hold, withdraws the local modal seat, then opens the
    // EXISTING registered `/sessions` Browser through the SAME command action.
    // No second listing, no Host cancel/answer, no fallback when the Host owns
    // the name (the command's own availability answers false).
    if (interactionDelivery !== undefined && rendererMount === undefined && !companionMode) {
      const delivery = interactionDelivery
      surface.setNoAnswerNavigation({
        available: () => command.sessionBrowserAvailable(),
        begin: () => {
          const hold = delivery.beginNavigationHold()
          try {
            surface.withdrawPresentationForNavigation()
          } catch (error) {
            hold.release()
            throw error
          }
          return () => { hold.release() }
        },
        open: () => { command.openSessionBrowser() },
      })
    }
    // M5-U-E: the PiTUI Host Editor `←←` gesture's ONLY composition entry,
    // installed under the same post-registration window as the surfaces above.
    // The control carries no listing, Session identity or Screen: availability
    // is the registered `/sessions` entry's own fact, currentness is the A3
    // scope authority's synchronous capture, and `openAll` is the SAME
    // registered command body with the frozen All initial browse scope. A TSP
    // mount (`rendererMount !== undefined`) has no TuiApp and keeps its native
    // input untouched.
    if (rendererMount === undefined && !companionMode) {
      surface.setEditorWorkspaceEntry({
        available: () => command.sessionBrowserAvailable(),
        captureIsCurrent: () => {
          const token = sessionScope.capture()
          return () => sessionScope.isCurrent(token)
        },
        openAll: () => { command.openSessionBrowser('all') },
      })
    }
    // PR4 §2.2: the DIRECT branch's Host command catalog arrives through the
    // pre-mount prefetch above; the REMOTE branch has no Direct agent to
    // prefetch, so a RESUMED session installs its authoritative Host catalog
    // through the command source now (before the first input). Without this
    // the Host claims are unknown and a same-named Client contribution would
    // shadow a real Host command — the exact §D3 violation.
    {
      const resumedSessionId = ownership.currentSessionId()
      if (resumedSessionId !== undefined) {
        try {
          await command.refreshLiveCatalogById(resumedSessionId)
        } catch (error) {
          diag.warn('remote startup catalog refresh failed', { error: safeErrorMessage(error) })
        }
      }
    }
    if (compatibleOtherBuild && startupSettlement?.authenticatedBuilds?.initialSurface === true) {
      surface.display.notify(COMPATIBLE_OTHER_BUILD_NOTICE, 'info')
    }
    if (startupSessionBrowserRequest !== undefined) {
      const request = startupSessionBrowserRequest
      startupSessionBrowserRequest = undefined
      let refusal: string | undefined
      try {
        const opened = await command.openStartupSessionBrowser({ scope: 'all', initialQuery: request.initialQuery, directMatch: request.directMatch })
        if (opened.kind === 'error') refusal = opened.text
      } catch (error) {
        refusal = safeErrorMessage(error)
        diag.warn('startup session browser failed', { error: refusal })
      }
      if (refusal !== undefined && refusal !== '') {
        surface.display.notify(`session browser unavailable: ${refusal}`, 'error')
      }
    }
    if (startupLaunchNotice !== undefined) {
      surface.display.notify(startupLaunchNotice.text, startupLaunchNotice.kind)
      startupLaunchNotice = undefined
    }
    if (resumeFailure !== undefined) {
      surface.display.notify(resumeFailure, 'error')
      resumeFailure = undefined
    }
    installRuntimeEventWiring({ ctx, direct: false, surface })
    const disposeCredentialSubscription = backend.config.credentials.onChanged(() => surface.routeProviderRefresh())
    lifecycleController.signal.addEventListener('abort', disposeCredentialSubscription, { once: true })
    if (!companionMode) {
      refreshAutoResumeAfterPluginChange = () => {
        if (cleanedUp || lifecycleController.signal.aborted) return
        if (backend.sessionAutoResume.getSnapshot().availability !== 'unavailable') return
        runDetached('auto-resume plugin inventory refresh', async () => {
          await backend.sessionAutoResume.refresh(lifecycleController.signal)
        }, { diag })
      }
    }
    if (rendererMount === undefined && !lifecycleController.signal.aborted && !companionMode) {
      const disposeAutoResumeNotices = observeAutoResumeNotices(backend.sessionAutoResume, {
        isOverlayOpen: () => surface.app.isAutoResumeOverlayOpen(),
        notify: (text, kind) => { surface.display.notify(text, kind) },
      })
      lifecycleController.signal.addEventListener('abort', disposeAutoResumeNotices, { once: true })
    }
    if (shouldActivateRemoteOnLaunch
      && ownership.currentSessionId() === undefined
      && !lifecycleController.signal.aborted
      && !cleanedUp) {
      const launchActivation = sessionRuntime.activateFirstSession('launch')
      if (!(compatibleOtherBuild && startupSettlement?.authenticatedBuilds?.initialSurface === true)) {
        surface.display.notify('Preparing session…', 'info')
      }
      runOwned('first session activation', () => launchActivation.promise, {
        diag,
        sessionId: () => ownership.currentSessionId(),
        isCancellation: () => lifecycleController.signal.aborted,
        onResult: (settled) => {
          if (cleanedUp || lifecycleController.signal.aborted) return
          status.updateWelcomeCard()
          status.refresh()
          if (settled.kind === 'ready' || settled.kind === 'superseded') return
          if (settled.joinedByInput === true) return
          surface.display.notify(settled.message, 'error')
        },
        onError: (error) => {
          if (cleanedUp || lifecycleController.signal.aborted) return
          status.updateWelcomeCard()
          status.refresh()
          surface.display.notify(safeErrorMessage(error), 'error')
        },
      })
    }
    surface.bindRendererInput()
    if (!companionMode && rendererMount === undefined && override.companionDraft !== undefined) {
      const disposeCompanionDraftWatcher = startCompanionDraftWatcher({
        capability: override.companionDraft,
        generation: {
          getSnapshot: () => remoteSources.commandSource.connectionGeneration() as
            | import('../runtime/remote/session-reader-remote.ts').RemoteConnectionGeneration
            | undefined,
          subscribe: listener => remoteSources.commandSource.subscribeConnectionGeneration(listener),
        },
        currentSessionId: () => ownership.currentSessionId(),
        insertIntoLiveMainDraft: text => surface.app.insertIntoLiveMainDraft(text),
        ...(override.remoteLeaseSource === undefined ? {} : { leaseSource: override.remoteLeaseSource }),
        diag,
        signal: lifecycleController.signal,
      })
      lifecycleController.signal.addEventListener('abort', disposeCompanionDraftWatcher, { once: true })
    }
    surface.attachInteraction(backend.interaction, {
      lookupCallArgs: (callId) => presentation.toolArgs(callId),
      dangerCommand,
    })
    if (companionSubagent !== undefined) {
      await viewer.enterView(
        companionSubagent.childSessionId,
        companionSubagent.label,
        companionSubagent.mode,
        companionSubagent.parentSessionId,
        companionSubagent.activity ?? 'inactive',
        companionSubagent.depth,
      )
      if (cleanedUp || lifecycleController.signal.aborted) return
      if (viewer.read()?.id !== companionSubagent.childSessionId) {
        throw new Error(`tui-runner: companion subagent session ${companionSubagent.childSessionId} was not opened`)
      }
      startupSettlement?.surfaceReady()
    }
    if (companionSide !== undefined) {
      if (sideSurfaceRef === undefined) {
        throw new Error('tui-runner: the locked side surface is unavailable')
      }
      const opened = await sideSurfaceRef.openLockedCompanion(
        companionSide.parentSessionId,
        companionSide.sideSessionId,
      )
      if (cleanedUp || lifecycleController.signal.aborted) return
      if (opened.kind === 'error') {
        throw new Error(opened.text ?? 'The side conversation could not be opened.')
      }
      if (opened.kind !== 'success') {
        throw new Error('The side conversation could not be opened.')
      }
      if (sideSurfaceRef.activeSideSessionId() !== companionSide.sideSessionId) {
        throw new Error(`tui-runner: companion side session ${companionSide.sideSessionId} was not opened`)
      }
      startupSettlement?.surfaceReady()
    }
  }

  /** Report a startup-root failure before the fatal lifecycle owns it: the
   *  split Client composition owns the reverse unwind of its Domain/UI/
   *  transport graph and needs the ORIGINAL error for its bridge. */
  const failStartup = (error: unknown): Promise<void> => {
    startupSettlement?.surfaceFailed(error)
    return fatalLifecycle.handleStartupFailure(error)
  }
  // Claim the runner's ONE process-diagnostics lease BEFORE the async startup
  // root can touch the terminal/status. The lease is released by the registered
  // runner disposer after the proven teardown, by the fatal lifecycle after its
  // cleanup, or here when the root returns before ever registering a disposer.
  releaseRunnerScope = acquireDiagnosticScope(diagRole, process.env)
  const startupRoot = startRunner().catch(failStartup).finally(() => {
    if (!runnerDisposalRegistered) releaseRunnerScope?.()
  })
  void startupRoot // allowlist: startup lifecycle root — see AGENTS.md
}
