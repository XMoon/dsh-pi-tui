/**
 * Built-in command definitions for the model/permission-preset domain
 * (/model, /yolo, /preset) plus the shipped-preset display copy.
 *
 * Registration is explicit: the coordinator (src/commands.ts) calls each
 * registrar at its frozen position and owns catalog/provenance/disposal state.
 * The /model operation/surface tokens and the /preset operation token live
 * here because they are per-registration-lifetime ownership state of these
 * handlers.
 * @module @xmoon76/dsh-pi-tui/tui/commands/models
 */

import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { TuiApp } from '../../tui-app.ts'
import type { SessionScope } from '../../app/session/scope.ts'
import { TransitionInProgressError } from '../../app/session/operation-barrier.ts'
import { SessionScopeSupersededError } from '../../app/session/scope.ts'
import { SessionArchivedAdmissionError, sessionArchivedAdmissionNotice, SESSION_ARCHIVED_NOTICE, SESSION_ARCHIVE_UNKNOWN_NOTICE } from '../../app/session/archive-admission.ts'
import { isCancellation, runOwned, type OwnedTaskOptions } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type {
  ModelApplyOutcome,
  ModelPickerRequest,
  ModelPickerTeamControl,
  ModelPresentation,
} from '../../app/command/model-presentation.ts'
import {
  TUI_PRESET_COMMAND_DEFINITION_ID,
  type PresetApplyOutcome,
  type PresetDefaultOutcome,
  type PresetDefaultSyncOutcome,
  type PresetPickerHandle,
  type PresetPresentation,
} from '../../app/command/preset-presentation.ts'
import { pituiModelPresentation } from '../pickers/model-presentation-pitui.ts'
import { pituiPresetPresentation } from '../pickers/preset-presentation-pitui.ts'
import { SupersededReadError } from '../../runtime/read-error.ts'
import type { OperationResult } from '../../runtime/write-outcome.ts'
import type { RegisterOne, TuiCommandRunner } from '../../commands.ts'

/** The runner operations the model/preset commands consume. */
type ModelCommandRunner = Pick<
  TuiCommandRunner,
  | 'captureLiveSessionScope'
  | 'captureSessionScope'
  | 'catalog'
  | 'config'
  | 'currentPreset'
  | 'currentSessionId'
  | 'defaultIntentRecord'
  | 'diag'
  | 'effectivePresetId'
  | 'isFirstActivationPending'
  | 'isSessionScopeCurrent'
  | 'applyPermissionPreset'
  | 'backendKind'
  | 'modelDefaultWritePending'
  | 'pendingPreset'
  | 'requireLiveSessionScope'
  | 'reconcileDefaultIntent'
  | 'refreshSessionCatalog'
  | 'refreshStandingCatalog'
  | 'refreshStatus'
  | 'sessionBlank'
  | 'sessionNavigationPending'
  | 'setDefaultIntent'
  | 'setModelSelectionPending'
  | 'settleIntent'
  | 'signal'
  | 'teamMode'
  | 'trackDefaultWrite'
  | 'updateWelcomeCard'
  | 'withSessionTransition'
  | 'withWriter'
  | 'workspaceArchive'
>

export interface ModelCommandDeps {
  runner: ModelCommandRunner
  app: TuiApp
  modelPresentation?: ModelPresentation
  presetPresentation?: PresetPresentation
  registerOne: RegisterOne
  recordCommandDraftDisposition: (commandId: string | undefined, disposition: 'restored' | 'suppressed') => void
  /**
   * PR4-B2-A: the card-less CONFIRMED-SUCCESS notice (a no-op beside a PiTui
   * command card). Refusal/cancellation/indeterminate outcomes keep their
   * existing owners, so no outcome is reported twice.
   */
  notifyOutcome: (text: string, kind?: 'info' | 'error') => void
}

export interface ModelCommandRegistrars {
  registerModel(): void
  registerYolo(): void
  registerPreset(): void
  /**
   * PR-C (TSP-7): the command-only UI entry into the SAME `/model` picker the
   * registered command opens — the high-frequency composer controls call this
   * instead of fabricating a submission or a second request owner. `entry`
   * only changes the panel's INITIAL presentation focus (`'effort'` lands the
   * first hydrated catalogue on its Reasoning Effort strip); every read,
   * scope, writer and outcome owner is the registered handler's own.
   */
  openModel(entry: 'models' | 'effort'): Promise<CommandResult>
  /**
   * TSP-7 PR-G: the composer's single combined Model/Effort control. It runs
   * the SAME handler body as `openModel` — the same scope capture, the same
   * directory reader, the same writer and the same presentation tokens — and
   * only asks for the QUICK presentation of the panel. A sessionless subject
   * is routed by THIS command to the full panel (the explicit `Save default`
   * contract), never to a quick selector that would write a global default.
   */
  openModelQuick(): Promise<CommandResult>
}

/**
 * Create the model/permission-preset registrars over the coordinator's
 * primitives. The factory only closes over its dependencies; it registers
 * nothing until one of the returned registrars is called at its frozen
 * position.
 */
export function createModelCommands(deps: ModelCommandDeps): ModelCommandRegistrars {
  const { runner, app, registerOne, recordCommandDraftDisposition, notifyOutcome } = deps
  const { signal } = runner

  // Operation ownership for `/model` (shared across handler invocations): a
  // newer selection supersedes an older one's pending-marker clear and error
  // notice even on the SAME Session generation (v2 §0.2.5).
  let modelOperationToken = 0
  // ONE shared Team-write latch across every `/model` invocation in this TUI:
  // while a Team gesture is admitted (confirmation pending) or writing, no
  // second invocation may dispatch another Team write for the same surface.
  let teamWriteInFlight = false
  // PRESENTATION ownership for `/model`: a newer invocation supersedes the
  // previous (loading or loaded) panel. It is DISTINCT from
  // modelOperationToken (which owns the WRITE): the surface token decides
  // which picker is allowed to hydrate/repaint/close.
  let modelSurfaceToken = 0

  // `/preset` IS TUI-owned: the base composes no roster and registers no
  // preset command, so this cannot collide (P5.7 lesson, positive case).
  //
  // Sessionless by design (deferred start): typing /preset before any
  // session exists used to CREATE one (dispatchViaSession calls
  // ensureSession() for anything outside SESSIONLESS_COMMANDS), and the
  // roster's rows were inert — SettingsList only fires onChange for rows
  // with values or a submenu, and /preset rows had neither, so the switch
  // the picker promised was impossible. The handler captures a
  // sessionless-capable scope and never creates a session itself.
  // Operation ownership for `/preset` is SHARED across handler invocations: a
  // newer pick supersedes an older one's notification/repaint even on the SAME
  // Session generation.
  let presetOperationToken = 0
  // PRESENTATION ownership for `/preset`: a newer invocation supersedes the
  // previous (loading or loaded) panel, exactly like `/model`'s surface token.
  // It is DISTINCT from `presetOperationToken` (which owns the WRITE): the
  // surface token decides which picker is allowed to hydrate/repaint/close.
  let presetSurfaceToken = 0
  // The latest `/preset default` operation: a NEWER default save owns the
  // optional blank-Session synchronization, so an older save that settles
  // later must never switch the Session to its superseded id.
  let presetDefaultOperationToken = 0
  // The ONE mounted `/preset` panel handle of this registration lifetime. It
  // records the presentation slot only — never a second read/write owner — so
  // a newer invocation (typed included) can retire the previous panel while an
  // already-admitted write keeps settling through its own operation token.
  let activePresetPicker: PresetPickerHandle | undefined

  /** The shared `/model` body: ONE handler closure per registration lifetime,
   *  serving the registered command, the command-only UI entry (`openModel`)
   *  and the quick UI entry (`openModelQuick`) — never two catalog readers or
   *  two writer owners. `presentationMode` selects WHICH presenter renders the
   *  one request; it is not a second command and never a second writer. */
  const openModel = (
    entry: 'models' | 'effort',
    presentationMode: 'full' | 'quick' = 'full',
  ): Promise<CommandResult> => (async (): Promise<CommandResult> => {
        const presentation = deps.modelPresentation ?? pituiModelPresentation(app)
        // The SHARED command admission (typed and UI entries alike): a model
        // picker never opens while the ONE Remote first-owner activation is in
        // flight, nor while a session transition is replacing a sessionless
        // surface. The activation fact is the runtime's own synchronous pending
        // owner — never a `Preparing session` string, the Footer model, a
        // catalog read or the absence of a session id. The transition fact is
        // the complete navigation observation (accepted intent + queued/
        // executing task + in-transition barrier); a live picker keeps its
        // writer-barrier admission. The typed route already waits on the exact
        // activation/transition settlement; this guard is the UI entry's
        // synchronous refusal, stated ONCE and followed by a real re-trigger.
        const activationPending = runner.isFirstActivationPending?.() === true
        // The COMPLETE navigation-pending observation, not the executing-only
        // gate: an accepted sessionless /new can be held at Workspace resolution
        // before any transition task starts, and that interval must already
        // refuse the UI entry. A live picker keeps its writer-barrier admission.
        const navigationPending = runner.sessionNavigationPending?.() === true
        if (activationPending || (runner.currentSessionId === undefined && navigationPending)) {
          presentation.notify('Preparing session… — open model selection again when ready', 'info')
          return { kind: 'success' }
        }
        const models = runner.catalog.models
        if (!models.available()) return { kind: 'error', text: 'model service unavailable' }
        // The picker belongs to the Session that opened it: capture BOTH the
        // generation and the identity before the catalog read, then bail
        // silently if either moved (v2 §0.2.5/§0.3.1) — never hydrate a picker
        // with another Session's catalog.
        const scope = runner.captureSessionScope()
        // The SAME synchronous capture for the live write path: a live picker's
        // model write enters the writer section through the exact owner scope,
        // never a bare session id re-resolved after an await.
        const liveScope = runner.captureLiveSessionScope()
        const ownerCurrent = (): boolean => runner.isSessionScopeCurrent(scope)
        /** Close the mounted presentation of THIS request (assigned right after
         *  the presenter opens it). A refusal that keeps the overlay covering the
         *  notice would hide the explanation; closing is presentation-only and
         *  never cancels/retries an admitted write. */
        let closeOwnedPicker: () => void = () => {}
        /** Commit a selection (model, optional effort) and resolve with its
         *  semantic settlement so the picker stays truthful: a rejected write
         *  keeps the picker usable, a committed/indeterminate one dismisses. */
        const apply = async (next: NonNullable<TuiCommandRunner['defaultIntent']>): Promise<ModelApplyOutcome> => {
          // A sessionless apply is the ONE global-default write: it must be
          // refused BEFORE any operation token/intent/marker/dispatch when a
          // newer activation/transition is replacing the surface (the captured
          // scope can still be current) or when THIS Remote runner already
          // holds an unsettled raw default write. Refusing never bumps the
          // write token, so an older admitted operation keeps its settlement.
          if (scope.sessionId === undefined) {
            if (runner.isFirstActivationPending?.() === true || runner.sessionNavigationPending?.() === true) {
              presentation.notify('Preparing session… — the default was not saved; try again when ready', 'info')
              closeOwnedPicker()
              return 'cancelled'
            }
            if (runner.backendKind === 'remote' && runner.modelDefaultWritePending?.() === true) {
              presentation.notify('A model default save is still pending — wait for the Host to confirm it', 'info')
              closeOwnedPicker()
              return 'cancelled'
            }
          }
          // This operation owns its footer pending marker and notices; a newer
          // selection invalidates that ownership even on the same generation.
          const token = ++modelOperationToken
          // The submitted value must belong to the Session (generation + identity)
          // that OPENED the picker: a switch after the overlay opened must never
          // apply the old operation to the new Session (v2 §0.2.5/§0.3.1).
          if (!runner.isSessionScopeCurrent(scope)) {
            return 'superseded'
          }
          // The captured scope's session id is the admission identity for the
          // write below (the fence above already proved it current).
          const liveSessionId = scope.sessionId
          if (liveSessionId === undefined) {
            // Before a Session exists, `/model` is a global-default intent. It
            // must not create a Session, but it becomes the dynamic creation
            // fallback and is persisted as the global default. The intent is
            // TRANSIENT: a committed save clears it (the next /new reads the
            // persisted default dynamically), a failed save walks the operation
            // ancestry back to the nearest still-pending operation. The save is
            // AWAITED so the picker reports a truthful settlement (a failed or
            // unsupported default write keeps the picker usable).
            // ONE authoritative directory re-read owned by THIS operation:
            // after a committed/indeterminate sessionless save the cached Host
            // directory is invalidated, so the sessionless footer would read an
            // empty cache as `no model` right after a CONFIRMED save. The
            // re-read goes through the official `session.modelCatalog()` port
            // (never the requested value), lets the tracker reconcile an
            // UNRESOLVED indeterminate intent against the Host truth, and
            // repaints only while this operation still owns the surface. A
            // failed re-read is recorded in the diagnostics and never
            // downgrades the settled write (the next authoritative read —
            // reopening /model — repairs the display).
            const reconcileDefaultDirectory = (): void => {
              runOwned('model default reconcile', () => models.loadDirectory(runner.signal), {
                diag: runner.diag,
                sessionId: () => runner.currentSessionId,
                isCancellation: (error) => token !== modelOperationToken
                  || !runner.isSessionScopeCurrent(scope)
                  || runner.signal.aborted
                  || error instanceof SupersededReadError,
                onCancel: () => {},
                onResult: (directory) => {
                  if (token !== modelOperationToken) return
                  if (!runner.isSessionScopeCurrent(scope)) return
                  // The ONE reconciliation entry point owns the rule: only a
                  // MATCHING authoritative read confirms the unresolved intent;
                  // an older snapshot must never fail an in-flight write. This
                  // caller, the /model panel load and every Retry share it.
                  runner.reconcileDefaultIntent(directory.default)
                  runner.refreshStatus()
                  runner.updateWelcomeCard()
                },
              })
            }
            runner.setDefaultIntent(next)
            const intentId = runner.defaultIntentRecord?.id
            // Register the admitted raw write BEFORE any state notification:
            // a reentrant second apply in the same stack must observe it and
            // refuse, instead of dispatching over the first write. The
            // sessionless footer marker is DERIVED from the tracker (see the
            // runner), so recording the intent is enough to show `(selecting…)`.
            const write = models.saveDefaultSelection(next)
            runner.trackDefaultWrite(write)
            runner.refreshStatus()
            runner.updateWelcomeCard()
            const outcome = await write
            // Settle the transient intent BEFORE the ownership check: a stale
            // operation must never leak a pending tracker entry (which a later
            // failure of the newer op would resurrect as an active ancestor).
            if (intentId !== undefined) {
              runner.settleIntent(intentId, outcome.kind === 'committed'
                ? 'committed'
                : outcome.kind === 'indeterminate' ? 'unresolved' : 'failed')
            }
            // A newer `/model` — or a Session that appeared while the write was in
            // flight — owns the surface: no repaint/notice for a stale operation.
            if (token !== modelOperationToken) return 'superseded'
            if (!runner.isSessionScopeCurrent(scope)) {
              return 'superseded'
            }
            if (outcome.kind !== 'committed') {
              runner.refreshStatus()
              runner.updateWelcomeCard()
              const detail = outcome.kind === 'rejected'
                ? outcome.error.message
                : outcome.kind === 'indeterminate'
                  ? `${outcome.error.message} — the default may still land; the display reconciles from the Host`
                  : outcome.kind === 'unsupported'
                    ? outcome.reason
                    : 'the default model save was cancelled'
              presentation.notify(`model default save: ${detail}`, 'error')
              // An indeterminate write may still have committed: the SAME
              // authoritative re-read below reconciles the unresolved intent
              // (a rejected/cancelled/unsupported outcome invalidated nothing,
              // so there is nothing to reconcile).
              if (outcome.kind === 'indeterminate') reconcileDefaultDirectory()
              // An unsupported backend and a proven refusal keep the picker
              // usable; an indeterminate settle dismisses with the notice.
              return outcome.kind
            }
            runner.refreshStatus()
            runner.updateWelcomeCard()
            // The committed write invalidated the cached model directory: the
            // sessionless footer would read the EMPTY cache as `no model` even
            // though the Host just confirmed the save. ONE owned authoritative
            // re-read repopulates it from the official `session.modelCatalog()`
            // and repaints; a failed re-read never downgrades the settled save.
            reconcileDefaultDirectory()
            return 'committed'
          }
          // A live Session model write is NOT a sessionless global-default intent:
          // the official `session.selectModel` best-effort default save is a Host
          // side effect, so the runner's DefaultIntentTracker is reserved for the
          // sessionless path only. Here the Session write settlement plus the
          // pending marker are the whole owned state.
          // The picker-open subject; re-fenced after EVERY await.
          const ownerLost = (): boolean => !runner.isSessionScopeCurrent(scope)
          // The live picker's ONE captured owner scope (the same synchronous
          // capture as `scope`, which was live because `liveSessionId` is).
          if (liveScope === undefined) return 'superseded'
          runner.setModelSelectionPending(next, token)
          let result: Awaited<ReturnType<typeof models.selectSessionModel>>
          try {
            // The whole semantic write runs inside the writer barrier: a
            // transition that started first refuses it before dispatch, and a
            // transition that starts after must wait for it (plan §11.1).
            result = await runner.withWriter(
              liveScope,
              () => models.selectSessionModel(liveSessionId, next, runner.signal),
            )
          } catch (error) {
            // A refused/aborted writer never crossed admission.
            // A newer `/model` owns the marker and the notices.
            if (token !== modelOperationToken) return 'superseded'
            // The subject moved while the write was in flight (writer release vs
            // transition commit): this operation no longer owns the surface, so
            // the command emits NO notice and NO repaint (v2 §0.3.1). The
            // presenter retires its exact panel instead of stranding it.
            if (ownerLost()) return 'superseded'
            runner.setModelSelectionPending(undefined, token)
            if (error instanceof SessionArchivedAdmissionError) {
              // SB-3: a proven pre-dispatch archive refusal. Nothing was
              // written; the notice states the archive fact and no retry is
              // scheduled.
              presentation.notify(sessionArchivedAdmissionNotice(error), 'info')
              runner.refreshStatus()
              runner.updateWelcomeCard()
              return 'cancelled'
            }
            // A transition fence is a proven pre-dispatch refusal; the write
            // may still be retried, so it must not surface as a failure.
            if (!(error instanceof TransitionInProgressError)) {
              presentation.notify(`model selection save: ${safeErrorMessage(error)}`, 'error')
            }
            runner.refreshStatus()
            runner.updateWelcomeCard()
            return error instanceof TransitionInProgressError ? 'cancelled' : 'indeterminate'
          }
          const outcome = result.outcome
          // A newer `/model` owns the footer marker and the notices (v2 §0.2.5).
          if (token !== modelOperationToken) return 'superseded'
          // Ownership is superseded either by the port's own fence OR by the
          // subject moving while the write was in flight. Both mean this result
          // no longer owns the overlay or the footer marker: v2 §0.3.1 requires
          // NO notice, NO repaint (even clearing the in-flight marker repaints a
          // surface this operation no longer owns) and NO business outcome. The
          // presenter retires the exact stale panel through its own handle.
          if (ownerLost() || result.ownership === 'superseded') return 'superseded'
          runner.setModelSelectionPending(undefined, token)
          if (outcome.kind === 'rejected') presentation.notify(`model selection: ${outcome.error.message}`, 'error')
          else if (outcome.kind === 'indeterminate') presentation.notify('model selection is indeterminate — the display reconciles from the Session; do not retry', 'error')
          else if (outcome.kind === 'unsupported') presentation.notify(`model selection unsupported: ${outcome.reason}`, 'error')
          // The authoritative Session projection decides the display in
          // every case: a rejected/indeterminate outcome never paints the
          // requested choice as committed.
          runner.refreshStatus()
          runner.updateWelcomeCard()
          return outcome.kind
        }
        // The write subject is captured BEFORE the first read (v2 §4.1/UX-D15)
        // and is fixed for the panel's whole life: the read never re-derives the
        // subject from a later, possibly different Session.
        const subject = { sessionless: runner.currentSessionId === undefined }
        // ONE decision, made by THIS command on the subject it captured: before
        // a Session exists the quick selector would have nothing to write to, so
        // a sessionless request gets the full panel with its explicit
        // `Save default` — the product contract, not a capability fallback. A
        // renderer without a quick presenter is a loud refusal, never a silent
        // substitution of another presentation and never an accepted write.
        const effectiveMode = subject.sessionless ? 'full' : presentationMode
        if (effectiveMode === 'quick' && presentation.openQuick === undefined) {
          return {
            kind: 'error',
            text: 'the quick model selector is not available in this session (the mounted renderer presents only the full /model panel)',
          }
        }
        // A newer `/model` owns the SURFACE: bump the presentation token and
        // mount the loading panel IMMEDIATELY. The directory read runs as owned
        // background work, so the user gets instant feedback and may type a
        // query while it loads. A quick → full handoff takes the SAME token, so
        // the retired quick panel can never be hydrated or written back.
        const surfaceToken = ++modelSurfaceToken
        // ONE directory-read owner for the FIRST read and every Retry. The
        // single `reading` latch is the read epoch: a retry while a read is in
        // flight is refused (RETRY LOADING admits no second read), and a
        // settled response can only belong to the latest token+scope read.
        let reading = false
        // The ONE Team gesture admission for this `/model` surface. Every
        // read/write re-verifies the scope captured at OPEN, so a moved Session
        // can never read or write another owner; the Team write is admitted
        // through the SAME Session writer barrier as the model write and never
        // rides on a model `apply()`.
        const teamModePort = runner.teamMode
        const teamControl: ModelPickerTeamControl | undefined = teamModePort === undefined ? undefined : {
          read: () => {
            if (!runner.isSessionScopeCurrent(scope)) {
              return { kind: 'stale', reason: 'the Session changed since /model opened' }
            }
            const sessionId = scope.sessionId
            if (sessionId === undefined) {
              return { kind: 'unavailable', reason: 'open a Session to change Agent Team mode' }
            }
            return teamModePort.read(sessionId)
          },
          subscribe: (listener) => {
            const sessionId = scope.sessionId
            if (sessionId === undefined) return () => {}
            return teamModePort.subscribe(sessionId, listener)
          },
          begin: () => {
            if (!runner.isSessionScopeCurrent(scope)) {
              return { kind: 'refused', reason: 'the Session changed since /model opened' }
            }
            const sessionId = scope.sessionId
            if (sessionId === undefined || liveScope === undefined) {
              return { kind: 'refused', reason: 'open a Session to change Agent Team mode' }
            }
            const snapshot = teamModePort.read(sessionId)
            if (snapshot.kind !== 'ready') return { kind: 'refused', reason: snapshot.reason }
            // A Team write already owns the surface: never admit a second one
            // while a confirmation is pending or a write is unsettled.
            if (teamWriteInFlight) {
              return { kind: 'refused', reason: 'a Team write is already in progress' }
            }
            const enabled = !snapshot.enabled
            // The latch is owned for the WHOLE admitted gesture, not one run:
            // a confirmation Retry reuses this same attempt and must stay
            // inside the same single-writer admission. It is released only by
            // an explicit `abandon()` once no run is executing.
            let released = false
            let state: 'admitted' | 'running' | 'settled' = 'admitted'
            let abandonRequested = false
            const release = (): void => {
              if (released) return
              released = true
              teamWriteInFlight = false
            }
            const abandon = (): void => {
              if (released) return
              // Never relinquish the latch while a Host request is executing;
              // defer the release until the in-flight run settles.
              if (state === 'running') {
                abandonRequested = true
                return
              }
              release()
            }
            teamWriteInFlight = true
            return {
              kind: 'admitted',
              attempt: {
                enabled,
                // OFF may touch a Session whose model request history is
                // recorded; that fact comes ONLY from the official projection.
                confirmRequired: enabled === false && snapshot.modelRequestHistory === 'recorded',
                abandon,
                run: async () => {
                  if (released) {
                    return { kind: 'cancelled', reason: 'the Team gesture was already released; start a new one' }
                  }
                  state = 'running'
                  try {
                    if (!runner.isSessionScopeCurrent(scope)) {
                      return { kind: 'cancelled', reason: 'the Session changed; no Team write was sent' }
                    }
                    const fresh = teamModePort.read(sessionId)
                    if (fresh.kind !== 'ready') return { kind: 'rejected', reason: fresh.reason }
                    // A fresh official read already proving the target is the
                    // settlement: never append a duplicate `team/mode` event.
                    if (fresh.enabled === enabled) return { kind: 'committed' }
                    try {
                      // The SAME Session writer barrier the model write uses.
                      return await runner.withWriter(
                        liveScope,
                        () => teamModePort.setEnabled(sessionId, enabled, runner.signal),
                      )
                    } catch (error) {
                      // All three refusals are proven pre-dispatch: nothing was sent.
                      if (error instanceof SessionArchivedAdmissionError) {
                        return { kind: 'cancelled', reason: sessionArchivedAdmissionNotice(error) }
                      }
                      if (error instanceof TransitionInProgressError) {
                        return { kind: 'cancelled', reason: 'another Session operation is in progress; try again' }
                      }
                      if (error instanceof SessionScopeSupersededError) {
                        return { kind: 'cancelled', reason: 'the Session changed before the Team write' }
                      }
                      return {
                        kind: 'indeterminate',
                        reason: `the Team write could not be dispatched: ${safeErrorMessage(error)}`,
                      }
                    }
                  } finally {
                    state = 'settled'
                    if (abandonRequested) release()
                  }
                },
              },
            }
          },
        }
        // ONE request object for BOTH presentations: the quick menu and the full
        // catalogue share the same subject, entry hint, read owner, writer and
        // currentness fence, so no quick path can grow a second authority.
        const request: ModelPickerRequest = {
          subject,
          entry,
          ...(teamControl === undefined ? {} : { team: teamControl }),
          isCurrent: () => surfaceToken === modelSurfaceToken && ownerCurrent(),
          retry: () => loadOnce(),
          // The picker owns presentation only: brand the effort id here so the
          // official session/global-default write semantics stay untouched.
          apply: (next) => apply(next.reasoningEffort === undefined
            ? { provider: next.provider, model: next.model }
            : { provider: next.provider, model: next.model, reasoningEffort: ReasoningEffortId(next.reasoningEffort) }),
          // The owned-task entry for the semantic write: runOwned with the
          // runner's diag pre-attached (AGENTS.md — never a bare void).
          runOwned: <T>(label: string, task: () => T | Promise<T>, options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>) => {
            runOwned(label, task, { ...options, diag: runner.diag, sessionId: () => runner.currentSessionId })
          },
        }
        const picker = effectiveMode === 'quick'
          ? presentation.openQuick!(request)
          : presentation.open(request)
        closeOwnedPicker = () => { if (!picker.isDisposed()) picker.close() }
        const closer = () => { if (surfaceToken === modelSurfaceToken) picker.close() }
        /** Read (or re-read) the directory through the original owner. Never a
         *  second catalog read: the same `loadDirectory`, scope, signal, token
         *  and supersession semantics serve the first read and every Retry. */
        const loadOnce = (): void => {
          if (surfaceToken !== modelSurfaceToken || picker.isDisposed() || reading) return
          reading = true
          picker.setLoading()
          runOwned('model directory', () => models.loadDirectory(runner.signal), {
            diag: runner.diag,
            sessionId: () => runner.currentSessionId,
            // An abort or a typed read supersession is a cancellation, not a
            // failure: the port honors the signal / connection generation, so a
            // rejection that races either must land in the debug channel, never an
            // ERROR diagnostic.
            isCancellation: (error) => picker.isDisposed()
              || surfaceToken !== modelSurfaceToken
              || runner.signal.aborted
              || error instanceof SupersededReadError,
            // A cancelled read (abort / typed supersession) leaves NO trustworthy
            // catalog: close THIS loading panel silently rather than leaving it
            // stuck on Loading… forever. Never close a newer surface (the token
            // guard) and never a panel the user already closed.
            onCancel: () => {
              reading = false
              if (surfaceToken === modelSurfaceToken && !picker.isDisposed()) closer()
            },
            onResult: (directory) => {
              reading = false
              // A newer `/model` owns the surface now.
              if (surfaceToken !== modelSurfaceToken) return
              if (!ownerCurrent()) {
                // The Session moved while loading: this panel belongs to the old
                // subject — close it silently (no hydrate, no notice).
                if (!picker.isDisposed()) closer()
                return
              }
              if (picker.isDisposed()) return
              // An authoritative Host read reconciles a lingering UNRESOLVED
              // sessionless default intent (v2 §0.3.2) through the ONE shared
              // confirm-only rule; a matching snapshot may have just cleared a
              // stale marker, so the status bar is refreshed here too — the
              // picker paint alone never recomputes the footer.
              runner.reconcileDefaultIntent(directory.default)
              runner.refreshStatus()
              const sessionId = runner.currentSessionId
              picker.setDirectory({
                directory,
                // PR5 (plan §3.3): a live Session's current value comes from the
                // TRANSPORT-NEUTRAL semantic read `ModelCatalog.sessionSelection`
                // (Direct: the live Agent's selection owner; Remote: the official
                // `modelSelection` projection of the retained binding) — never
                // the Direct-oriented `selected.current` facade, which answers
                // `undefined` on the Remote branch. A sessionless surface
                // highlights the directory default and never fabricates a
                // `current` model. The SUBJECT is the one captured at open: the
                // scope fence above already proved it did not move.
                current: subject.sessionless || sessionId === undefined
                  ? directory.default
                  : models.sessionSelection(sessionId),
              })
            },
            onError: (error) => {
              reading = false
              if (surfaceToken !== modelSurfaceToken) return
              if (!ownerCurrent()) {
                if (!picker.isDisposed()) closer()
                return
              }
              if (picker.isDisposed()) return
              picker.setLoadError(safeErrorMessage(error))
            },
          })
        }
        loadOnce()
        return { kind: 'success' }
  })()

  const registerModel = (): void => {
    registerOne({
      name: 'model',
      description: 'Switch the model (and reasoning effort) for this session; before a session exists, change the default when supported',
      // The registered command and the command-only UI entries (`openModel`,
      // `openModelQuick`) share ONE body: the same scope capture, the same
      // catalog reader, the same writer and the same presentation tokens.
      handler: () => openModel('models'),
    })
  }

  const registerYolo = (): void => {
    registerOne({
      name: 'yolo',
      description: 'Switch to danger-full-access (alias of /permission danger-full-access)',
      handler: async () => {
        const scope = await runner.requireLiveSessionScope()
        // SB-3: the permission switch is a targeted Host write; an archived or
        // unprovable Session refuses it before any dispatch.
        const archive = runner.workspaceArchive?.archiveState(scope.sessionId) ?? 'current'
        if (archive !== 'current') {
          return {
            kind: 'error' as const,
            text: archive === 'archived'
              ? 'Session archived — resolve or unarchive'
              : 'Session archive state is unknown — reopen the Session to continue',
          }
        }
        // The permission switch is a CONFIG semantic operation (migration
        // M1.9): the Direct adapter still executes the OFFICIAL command line
        // (sandbox + live approval writer + the injected policy-change model
        // message + the preset log) — the raw commands service never crosses
        // into the command surface.
        const outcome = await runner.applyPermissionPreset(scope, 'danger-full-access', signal)
        // PR4-B2-A: every terminal branch keeps its ORIGINAL message — a
        // refused/superseded/unavailable/indeterminate result is never upgraded
        // to success and never triggers an automatic retry. Only the CONFIRMED
        // apply is supplemented below through the card-less outcome notice; the
        // error branches keep their existing owner (the Direct command card)
        // and add no second Dock line.
        if (outcome.ownership === 'refused') {
          // The pre-dispatch refusal carries its REAL reason: an archive
          // admission refusal must not be reported as a moved Session.
          if (outcome.reason === 'archived') return { kind: 'error', text: SESSION_ARCHIVED_NOTICE }
          if (outcome.reason === 'archive-unknown') return { kind: 'error', text: SESSION_ARCHIVE_UNKNOWN_NOTICE }
          return { kind: 'error', text: 'the session changed before the permission preset could be applied — try again' }
        }
        if (outcome.ownership === 'superseded') {
          // The operation WAS dispatched (and may already have applied to the
          // previous owner): never claim it did not run and never invite a blind
          // retry — this preset disables approvals, and the retry would target the
          // replacement owner.
          return {
            kind: 'error',
            text: 'the session changed after the permission operation was dispatched — do not retry blindly',
          }
        }
        if (outcome.outcome.kind === 'unavailable') {
          return { kind: 'error', text: outcome.outcome.cause === 'commands'
            ? 'commands service unavailable'
            : '/permission unavailable (permission presets not composed)' }
        }
        if (outcome.outcome.kind === 'indeterminate') {
          // §6.3: dispatched but unobservable — never claim failure, never
          // invite a retry (this preset disables approvals).
          return {
            kind: 'error',
            text: 'the permission switch was dispatched but its result is unknown — check the footer before relying on it; do not retry blindly',
          }
        }
        // F5: the official writer settles under the session barrier, but the
        // Session can still be replaced before this line is published; the
        // confirmation must not land on the replacement owner's surface.
        if (runner.isSessionScopeCurrent(scope) && !signal.aborted) {
          notifyOutcome('danger-full-access — approvals off')
        }
        return { kind: 'success', text: 'danger-full-access — approvals off' }
      },
    })
  }

  const registerPreset = (): void => {
    registerOne({
      name: 'preset',
      definitionId: TUI_PRESET_COMMAND_DEFINITION_ID,
      description: 'Show or switch the session agent preset',
      input: { hint: '[status|<id>|default [<id>]]' },
      handler: async (invocation) => {
        const presets = runner.catalog.presets
        // The ONE presentation seam: the native TSP preset picker when the
        // mounted renderer installed one, otherwise the original PiTui overlay.
        // It is resolved per invocation and never dereferences an `app` on the
        // TSP branch (no `TuiApp` exists there; the post-classification
        // capability admission refuses `/preset` before this handler).
        const native = deps.presetPresentation
        const presentation = native ?? pituiPresetPresentation(app)
        const notify = presentation.notify
        const cardless = invocation.agent === undefined
        if (!presets.available()) {
          const text = 'agent presets unavailable in this deployment'
          if (cardless && !invocation.signal.aborted && !runner.signal.aborted) notify(text, 'error')
          return { kind: 'error', text }
        }
        // EVERY `/preset` invocation owns the presentation surface: a newer one
        // retires whatever panel the previous invocation opened, while an
        // already-admitted Host write still settles through its own owner. The
        // bare `/preset` below reuses this one token for its whole panel life.
        const surfaceToken = ++presetSurfaceToken
        // A newer invocation owns the surface: retire the PREVIOUS panel (a
        // typed verb included) BEFORE any read/write of this one. The token is
        // re-proven afterwards because `close()` can synchronously run a
        // callback that starts yet another invocation.
        const previousPicker = activePresetPicker
        activePresetPicker = undefined
        if (previousPicker !== undefined && !previousPicker.isDisposed()) previousPicker.close()
        if (surfaceToken !== presetSurfaceToken) return { kind: 'success' }
        /**
         * A notice is owned by BOTH markers: the operation token fences the
         * WRITE's settlement (inside `applyPresetSelection`) and this fences the
         * DISPLAY. A newer `/preset` invocation takes a new surface token, so an
         * operation it did not start can never write a line onto its panel or
         * dock — while the already-admitted Host write still settles through its
         * own owner (closing a panel never cancels a write).
         */
        const notifyOwned = (text: string, kind: 'info' | 'error'): void => {
          if (surfaceToken === presetSurfaceToken) notify(text, kind)
        }
        const invocationScope = runner.captureSessionScope()
        const current = (): boolean => surfaceToken === presetSurfaceToken
          && !invocation.signal.aborted && !runner.signal.aborted
          && runner.isSessionScopeCurrent(invocationScope)
        const matched = invocation.rawInput.trim().match(/^(\S+)(?:\s+(.*))?$/)
        const verb = matched?.[1] ?? ''
        const rest = matched?.[2]?.trim() ?? ''
        let standingNotice: string | undefined
        const reportStandingNotice = (text: string): void => {
          if (cardless && verb !== '') standingNotice = text
          else notifyOwned(text, 'error')
        }
        const finish = (result: CommandResult): CommandResult => {
          if (cardless && current() && result.text) {
            notify(standingNotice === undefined ? result.text : `${result.text}; ${standingNotice}`,
              result.kind === 'error' || standingNotice !== undefined ? 'error' : 'info')
          }
          return result
        }
        const refuse = (text: string, directNotice = false): CommandResult => {
          if (!cardless && directNotice) notifyOwned(text, 'error')
          return finish({ kind: 'error', text })
        }
        // The live composition is the runner's own read (Direct ownership);
        // the roster catalog the command surface needs is the port's. Every
        // session-dependent decision re-fences against the captured scope at
        // its own operation boundary so an await cannot apply a stale Session.
        const displayedDefault = async (): Promise<string | undefined> =>
          runner.config.presetDefault.get() ?? presets.defaultId()
        const presetErrorText = (error: unknown): string => safeErrorMessage(error)
        /**
         * The ONE shared `Set default` writer used by the typed verb, the PiTui
         * panel and the TSP native presenter. It validates through the roster,
         * persists the Config default, and only then — with the Config write
         * CONFIRMED — attempts ONE bounded switch of the exact Session captured
         * at operation start when that Session is still blank/current and no
         * newer operation won. A sync failure never rolls back or reclassifies
         * the saved default.
         */
        const setPresetDefault = async (id: string): Promise<PresetDefaultSyncOutcome> => {
          const syncScope = runner.captureSessionScope()
          const syncEligible = syncScope.sessionId !== undefined && runner.sessionBlank() === true
          const defaultToken = ++presetDefaultOperationToken
          const useTokenAtStart = presetOperationToken
          // Validate before writing settings. `code` is legal when the current
          // DSH roster contains a custom preset with that id; an unknown code
          // remains an ordinary unknown-preset failure and is never aliased.
          await presets.resolve(id, runner.signal)
          await runner.config.presetDefault.set(id)
          let sync: PresetDefaultSyncOutcome = { kind: 'not-applicable' }
          if (syncEligible) {
            const stillEligible = (): boolean => defaultToken === presetDefaultOperationToken
              && useTokenAtStart === presetOperationToken
              && runner.isSessionScopeCurrent(syncScope)
              && runner.sessionBlank() === true
            if (!stillEligible()) {
              sync = { kind: 'skipped-stale', reason: 'the session changed while the default was being saved' }
            } else {
              // A process-local token cannot fence another Client. After the
              // Config save is confirmed, re-read the Host-authoritative
              // effective default and synchronize only that exact effective
              // id; never blindly project the requested id over a newer
              // default written elsewhere.
              let effectiveDefault: string | undefined
              let readbackFailed = false
              try {
                effectiveDefault = (await presets.roster(runner.signal)).defaultId
              } catch (error) {
                readbackFailed = true
                sync = {
                  kind: 'skipped-stale',
                  reason: `the effective default could not be verified (${presetErrorText(error)})`,
                }
              }
              if (!readbackFailed) {
                if (effectiveDefault !== id) {
                  sync = { kind: 'overridden', effectiveDefault }
                } else if (!stillEligible()) {
                  sync = { kind: 'skipped-stale', reason: 'the session changed while the effective default was being read' }
                } else {
                  try {
                    // The ORIGINAL session-selection writer and Host transition
                    // gate; no second select path and no Session creation here.
                    const outcome = await applyPresetSelection(id, syncScope)
                    if (outcome.kind === 'switched') {
                      sync = outcome.refreshError === undefined
                        ? { kind: 'applied', preset: outcome.preset }
                        : { kind: 'applied-unrefreshed', preset: outcome.preset, message: outcome.refreshError }
                    } else if (outcome.kind === 'superseded') {
                      sync = outcome.postDispatch === true
                        ? {
                            kind: 'uncertain',
                            message: 'a newer operation replaced the display after the Host switch was dispatched',
                          }
                        : { kind: 'skipped-stale', reason: 'a newer selection won' }
                    } else if (outcome.kind === 'locked') {
                      sync = { kind: 'skipped-stale', reason: 'the session had already started' }
                    } else if (outcome.kind === 'rejected') {
                      sync = { kind: 'failed', message: outcome.message }
                    } else if (outcome.kind === 'indeterminate') {
                      sync = { kind: 'uncertain', message: outcome.message }
                    } else {
                      sync = { kind: 'skipped-stale', reason: 'the session was no longer switchable' }
                    }
                  } catch (error) {
                    // A thrown dispatch is ambiguous; never label it as a
                    // proven no-switch. (Returned rejections stay `failed`.)
                    sync = { kind: 'uncertain', message: presetErrorText(error) }
                  }
                }
              }
            }
          }
          // The saved default only affects sessions created from now on. A
          // standing catalog refresh follows ONLY when no higher-precedence
          // override (run-local pending or launch-time --preset) masks the
          // new default. Its failure cannot unsave the confirmed Config fact.
          if (runner.effectivePresetId === undefined) {
            try {
              const outcome = await runner.refreshStandingCatalog(id, 'preset')
              if (outcome.kind === 'applied' && outcome.notice !== undefined) reportStandingNotice(outcome.notice)
            } catch (error) {
              reportStandingNotice(`standing catalog refresh: ${presetErrorText(error)}`)
            }
          }
          return sync
        }
        const defaultSyncSuffix = (sync: PresetDefaultSyncOutcome): string => {
          if (sync.kind === 'applied') return `; current blank session switched to ${sync.preset}`
          if (sync.kind === 'applied-unrefreshed') {
            return `; current blank session switched to ${sync.preset}, but the catalog refresh failed: ${sync.message}`
          }
          if (sync.kind === 'uncertain') {
            return `; the current blank session switch is uncertain (it may have committed): ${sync.message} — do not retry`
          }
          if (sync.kind === 'overridden') {
            return `; the effective default is now ${sync.effectiveDefault ?? 'unset'}, so this session was not switched`
          }
          if (sync.kind === 'skipped-stale') return `; current session was not switched (${sync.reason})`
          if (sync.kind === 'failed') return `; current blank session was not switched: ${sync.message}`
          return ''
        }
        if (verb === 'status' || (verb === 'default' && rest === '')) {
          if (verb === 'default' && !runner.config.presetDefault.available()) return refuse('settings service unavailable')
          try {
            const defaultId = await displayedDefault()
            if (!current()) return { kind: 'success' }
            return finish({ kind: 'success', text: verb === 'status'
              ? `preset: ${runner.currentPreset() ?? 'none'} · default: ${defaultId}`
              : `default preset: ${defaultId}` })
          } catch (error) {
            if (!current() || error instanceof SupersededReadError) return { kind: 'success' }
            throw error
          }
        }
        // Selecting swaps the composition; only a blank session may do so — a
        // started conversation's history was produced under its preset's tools.
        // The Host owns the blank check, the recompose transaction and the
        // durable `agent-preset/selected` commit (official `agentPresets.select`);
        // the TUI transition gate only prevents local interleaving with /new,
        // /fork, rewind or a Session switch. With no session at all the choice
        // lands on the run-local pending preset the next session composes on
        // (nothing is created here).
        // Operation ownership for `/preset` (shared across invocations, declared
        // beside the registration): a newer pick supersedes an older one's
        // notification/repaint even on the SAME Session generation.
        const applyPresetSelection = async (id: string, pickerOwner?: SessionScope):
          Promise<
            | { kind: 'pending'; preset: string }
            | { kind: 'switched'; preset: string; refreshError?: string }
            | { kind: 'superseded'; postDispatch?: boolean }
            | { kind: 'locked'; sessionId: string }
            | { kind: 'rejected'; message: string }
            | { kind: 'indeterminate'; message: string }
          > => {
          const token = ++presetOperationToken
          // The semantic subject is captured ONCE, when the operation starts: a
          // picker passes the scope it was opened on; the typed verb path captures
          // the CURRENT subject here. Every await below re-fences it, so the
          // subject can never drift onto a Session that appeared later.
          const owner = pickerOwner ?? runner.captureSessionScope()
          const ownerCurrent = (): boolean => runner.isSessionScopeCurrent(owner)
          let dispatched = false
          const superseded = (): { kind: 'superseded'; postDispatch?: boolean } => dispatched
            ? { kind: 'superseded', postDispatch: true }
            : { kind: 'superseded' }
          try {
          const sessionId = owner.sessionId
          if (sessionId === undefined) {
            const resolved = await presets.resolve(id, runner.signal)
            // A roster that vanished between the availability check and the
            // resolve is a hard failure (the old compose path threw too) —
            // never a "preset undefined" success.
            if (resolved.id === undefined) throw new Error('agent presets unavailable in this deployment')
            // A Session (or a newer pick) appeared while the resolve awaited: the
            // sessionless subject is gone — superseded, never staged onto the
            // now-live surface (v2 §0.2.5).
            if (token !== presetOperationToken) return superseded()
            if (!ownerCurrent()) return superseded()
            runner.pendingPreset = resolved.id
            // The sessionless catalog follows the choice through the STANDING
            // scope of the new preset (no Agent, no session — composition
            // probes are disabled in this deployment, see
            // docs/architecture/surface-catalog.md). A failed read degrades inside the
            // coordinator: the choice itself still applies.
            const outcome = await runner.refreshStandingCatalog(resolved.id, 'preset')
            if (token !== presetOperationToken) return superseded()
            if (!ownerCurrent()) return superseded()
            if (outcome.kind === 'applied' && outcome.notice !== undefined) reportStandingNotice(outcome.notice)
            return { kind: 'pending', preset: resolved.id }
          }
          // The live-session preset swap runs INSIDE the session-transition
          // gate: the official recompose + `agent-preset/selected` append must
          // never interleave with a concurrent /new, /fork, rewind or switch.
          // The subject is revalidated INSIDE the gate, so a transition during
          // the roster read can never switch the OLD Session (Direct) or dispatch
          // a stale id (Remote).
          const result = await runner.withSessionTransition(() => {
            if (!ownerCurrent()) {
              // The subject changed before dispatch: nothing was sent, and this
              // operation no longer owns the surface — superseded, never a
              // user-visible rejection (§0.2.1).
              return Promise.resolve<OperationResult<{ readonly preset: string }>>({
                ownership: 'superseded',
                outcome: { kind: 'cancelled' },
              })
            }
            // SB-3: the preset switch is a targeted Host write, so the archive
            // fact is re-read INSIDE the transition gate and in the SAME
            // synchronous stack as the real select dispatch. The gate may wait
            // behind a transition, during which an exact-scope archive arrives
            // (Direct especially); a pre-gate read would admit the dispatch to
            // an archived owner. A refusal is a PROVEN no-dispatch, so it is
            // not marked dispatched.
            const archive = runner.workspaceArchive?.archiveState(sessionId) ?? 'current'
            if (archive !== 'current') {
              return Promise.resolve<OperationResult<{ readonly preset: string }>>({
                ownership: 'current',
                outcome: {
                  kind: 'rejected',
                  error: {
                    code: 'session/archive-admission',
                    message: sessionArchivedAdmissionNotice(new SessionArchivedAdmissionError(sessionId, archive)),
                  },
                },
              })
            }
            dispatched = true
            return presets.selectSessionPreset(sessionId, id, runner.signal)
          })
          // Fence BEFORE classification: if the subject or operation ownership
          // moved while the Host transition was in flight, this operation no
          // longer owns the surface — it must not surface a stale rejection or
          // notice (v2 §0.2.5/§0.3.1).
          if (token !== presetOperationToken) return superseded()
          if (!ownerCurrent()) return superseded()
          // A superseded operation owns nothing: no notice, no repaint.
          if (result.ownership === 'superseded') return superseded()
          const outcome = result.outcome
          if (outcome.kind === 'rejected') {
            if (outcome.error.code === 'agent-preset/locked') return { kind: 'locked', sessionId }
            return { kind: 'rejected', message: outcome.error.message }
          }
          if (outcome.kind === 'indeterminate') {
            return { kind: 'indeterminate', message: outcome.error.message }
          }
          if (outcome.kind !== 'committed') {
            return { kind: 'rejected', message: 'preset switch was cancelled' }
          }
          // The still-blank session's agent layer changed: refresh the live
          // catalog for the SAME owner (no transition — the old scoped
          // previews are being replaced by the new composition's). A late
          // commit from a replaced surface must not repaint it.
          // The Host selection is COMMITTED. A post-commit catalog refresh
          // failure must stay beside that fact, never turn the write into a
          // refusal or a "not switched" claim.
          let refreshError: string | undefined
          try {
            const refreshed = await runner.refreshSessionCatalog(owner, 'preset')
            // Fence after the refresh await: a newer operation or a moved
            // subject owns the surface, and a superseded refresh must not repaint.
            if (token !== presetOperationToken) return superseded()
            if (!ownerCurrent()) return superseded()
            // The coordinator returns a settled failure instead of throwing;
            // the Host switch stays committed and the refresh problem is
            // carried beside it, never swallowed as a clean success.
            if (refreshed.kind === 'failed') refreshError = refreshed.error
            else if (refreshed.kind === 'applied') runner.updateWelcomeCard()
          } catch (error) {
            if (token !== presetOperationToken) return superseded()
            if (!ownerCurrent()) return superseded()
            refreshError = presetErrorText(error)
          }
          return {
            kind: 'switched',
            preset: outcome.value.preset,
            ...(refreshError === undefined ? {} : { refreshError }),
          }
          } catch (error) {
            // A newer `/preset` operation — or a superseded/aborted read — owns
            // the surface: an error from this stale operation must not surface a
            // stale notice (v2 §0.2.1/§0.2.3).
            if (token !== presetOperationToken) return superseded()
            if (error instanceof SupersededReadError || !ownerCurrent() || runner.signal.aborted) {
              return superseded()
            }
            // A throw after the Host dispatch may have committed: never let
            // the caller turn it into a proven "not switched" refusal.
            if (dispatched) return { kind: 'indeterminate', message: presetErrorText(error) }
            throw error
          }
        }
        const lockedPresetMessage = (sessionId: string): string =>
          `session "${sessionId}" has already started; its agent preset is fixed — preset switching is only available in a new session`
        /**
         * The picker's explicit `Use`: the ORIGINAL session-preset write plus the
         * ORIGINAL outcome notices, resolved with the semantic settlement so the
         * presenter stays truthful — a rejected/locked write keeps the picker
         * usable, a pending/switched/indeterminate one dismisses it.
         */
        const pickPreset = async (id: string, owner?: SessionScope): Promise<PresetApplyOutcome> => {
          let outcome: Awaited<ReturnType<typeof applyPresetSelection>>
          try {
            outcome = await applyPresetSelection(id, owner)
          } catch (error) {
            const message = presetErrorText(error)
            notifyOwned(message, 'error')
            return { kind: 'rejected', message }
          }
          if (outcome.kind === 'pending') {
            notifyOwned(`new sessions will start on preset ${outcome.preset}`, 'info')
          } else if (outcome.kind === 'switched') {
            notifyOwned(
              `session preset switched to ${outcome.preset}${outcome.refreshError === undefined
                ? ''
                : `; catalog refresh failed: ${outcome.refreshError}`}`,
              'info',
            )
          } else if (outcome.kind === 'superseded') {
            // A newer pick owns the surface: the notice would only describe an
            // already-superseded switch.
          } else if (outcome.kind === 'locked') {
            notifyOwned(lockedPresetMessage(outcome.sessionId), 'error')
          } else if (outcome.kind === 'indeterminate') {
            notifyOwned(`${outcome.message} — the displayed preset reconciles from the Session; do not retry`, 'error')
          } else {
            notifyOwned(outcome.message, 'error')
          }
          return outcome
        }
        if (verb === 'default') {
          if (!runner.config.presetDefault.available()) return refuse('settings service unavailable')
          let sync: PresetDefaultSyncOutcome
          try {
            sync = await setPresetDefault(rest)
          } catch (error) {
            return refuse(presetErrorText(error))
          }
          // The Config save is authoritative even when the optional blank-
          // Session switch fails; the typed result states both facts.
          return finish({ kind: 'success', text: `default preset set: ${rest}${defaultSyncSuffix(sync)}` })
        }
        if (verb !== '') {
          try {
            const outcome = await applyPresetSelection(verb, invocationScope)
            if (outcome.kind === 'pending') {
              return finish({ kind: 'success', text: `new sessions will start on preset ${outcome.preset}` })
            }
            if (outcome.kind === 'switched') {
              return finish({
                kind: 'success',
                text: `session preset switched to ${outcome.preset}${outcome.refreshError === undefined
                  ? ''
                  : `; catalog refresh failed: ${outcome.refreshError}`}`,
              })
            }
            if (outcome.kind === 'superseded') {
              // v2 §0.2.1: a superseded operation owns nothing — no notice, no
              // repaint, no close decision, and no success text.
              return { kind: 'success' }
            }
            if (outcome.kind === 'locked') {
              const message = lockedPresetMessage(outcome.sessionId)
              return refuse(message, true)
            }
            if (outcome.kind === 'indeterminate') {
              // True indeterminate: the Host may have committed the switch, so
              // restoring the typed command would arm an implicit retry. Suppress
              // it; a KNOWN rejection (writer-held included) settles through
              // `outcome.kind === 'rejected'` below and is restored.
              recordCommandDraftDisposition(invocation.commandId, 'suppressed')
              const message = `${outcome.message} — the displayed preset reconciles from the Session; do not retry`
              return refuse(message, true)
            }
            return refuse(outcome.message, true)
          } catch (error) {
            return refuse(presetErrorText(error))
          }
        }
        // The picker belongs to the EXACT Session that opened it (the captured
        // scope pins the owner and the session id — a sessionless capture
        // included): a switch during the roster read must not paint the old
        // current preset (or the old blankness) onto the new Session's picker.
        const pickerScope = invocationScope
        const pickerOwnerCurrent = (): boolean => runner.isSessionScopeCurrent(pickerScope)
        // A started conversation's history was produced under its preset's
        // tools: `Use preset` is impossible, so no selectable picker opens at
        // all (the typed /preset <id> path above refuses the same way and keeps
        // its message). Blankness comes from the Host turn-boundary authority,
        // never from the TUI transcript; an unknown blank state opens the
        // picker and lets the Host be the final authority.
        if (pickerScope.sessionId !== undefined && runner.sessionBlank() === false) {
          const message = `preset switching is only available in a new session — session "${pickerScope.sessionId}" has already started; its preset is fixed (use /new for a fresh session, or /preset default <id> for future sessions)`
          return refuse(message, true)
        }
        // The surface token was taken at the top of this invocation. BOTH
        // presentations mount their surface in the LOADING state IMMEDIATELY
        // and run the roster read as owned background work through the ONE
        // `loadOnce` owner below, so the user gets instant feedback and may
        // type a query while it loads.
        // The write subject is captured BEFORE the first read and is fixed for
        // the panel's whole life: the read never re-derives the subject from a
        // later, possibly different Session.
        const subject = { sessionless: pickerScope.sessionId === undefined }
        // ONE roster-read owner for the FIRST read and every Retry. The single
        // `reading` latch is the read epoch: a retry while a read is in flight
        // is refused, and a settled response can only belong to the latest
        // token+scope read.
        let reading = false
        /**
         * Open the ONE presentation surface. A synchronous mount failure is a
         * REAL command error (never a success without an overlay): the adapter
         * has already released its half-mounted panel, and this invocation owns
         * no picker slot.
         */
        let picker: PresetPickerHandle
        try {
          picker = presentation.open({
            subject,
            isCurrent: () => surfaceToken === presetSurfaceToken && pickerOwnerCurrent(),
            retry: () => loadOnce(),
            apply: (id) => pickPreset(id, pickerScope),
            setDefault: (id) => savePresetDefault(id),
            // The owned-task entry for the semantic writes: runOwned with the
            // runner's diag pre-attached (AGENTS.md — never a bare void).
            runOwned: <T>(label: string, task: () => T | Promise<T>, options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>) => {
              runOwned(label, task, { ...options, diag: runner.diag, sessionId: () => runner.currentSessionId })
            },
          })
        } catch (error) {
          if (surfaceToken === presetSurfaceToken) activePresetPicker = undefined
          return refuse(`preset picker failed to open: ${presetErrorText(error)}`)
        }
        if (surfaceToken !== presetSurfaceToken) {
          // A synchronous mount callback (focus/blur) started a NEWER
          // invocation that already owns the surface. Release this stale handle
          // and never adopt it into the slot or start its read.
          picker.close()
          return { kind: 'success' }
        }
        activePresetPicker = picker
        const closer = () => {
          if (activePresetPicker === picker) activePresetPicker = undefined
          if (surfaceToken === presetSurfaceToken) picker.close()
        }
        /**
         * The picker's explicit `Set as default for new sessions` row: the SAME writer the
         * typed `/preset default <id>` verb calls. The settings write raises
         * instead of returning a `WriteOutcome`, so a failure is reported as
         * `unconfirmed` — never as a proven rollback, and never retried.
         */
        const savePresetDefault = async (id: string): Promise<PresetDefaultOutcome> => {
          if (!runner.config.presetDefault.available()) {
            return { kind: 'unconfirmed', message: 'settings service unavailable' }
          }
          let sync: PresetDefaultSyncOutcome
          try {
            sync = await setPresetDefault(id)
          } catch (error) {
            // A newer `/preset` owns the surface: its notice describes a
            // different invocation.
            if (surfaceToken !== presetSurfaceToken) return { kind: 'superseded' }
            const message = presetErrorText(error)
            notifyOwned(`default preset save: ${message}`, 'error')
            return { kind: 'unconfirmed', message }
          }
          if (surfaceToken !== presetSurfaceToken) return { kind: 'superseded' }
          notifyOwned(
            `new-session default set: ${id}${defaultSyncSuffix(sync)}`,
            sync.kind === 'failed' || sync.kind === 'uncertain' ? 'error' : 'info',
          )
          return { kind: 'saved', preset: id, sync }
        }
        /** Read (or re-read) the roster through the original owner. Never a
         *  second catalog read: the same scope, signal, token and supersession
         *  semantics serve the first read and every Retry. */
        const loadOnce = (): void => {
          if (surfaceToken !== presetSurfaceToken || picker.isDisposed() || reading) return
          reading = true
          picker.setLoading()
          runOwned('preset roster', async () => {
            const roster = await presets.roster(runner.signal)
            // The effective default needs BOTH the roster and the config
            // read; the caller paints nothing until the fence below re-proves
            // the subject.
            return { roster, defaultId: roster.defaultId ?? await displayedDefault() }
          }, {
            diag: runner.diag,
            sessionId: () => runner.currentSessionId,
            // An abort or a typed read supersession is a cancellation, not a
            // failure: the port honors the signal / connection generation, so a
            // rejection that races either must land in the debug channel, never
            // an ERROR diagnostic.
            isCancellation: (error) => picker.isDisposed()
              || surfaceToken !== presetSurfaceToken
              || runner.signal.aborted
              || error instanceof SupersededReadError,
            // A cancelled read (abort / typed supersession) leaves NO
            // trustworthy roster: close THIS loading panel silently rather than
            // leaving it stuck on Loading… forever. Never close a newer surface
            // (the token guard) and never a panel the user already closed.
            onCancel: () => {
              reading = false
              if (surfaceToken === presetSurfaceToken && !picker.isDisposed()) closer()
              else if (activePresetPicker === picker) activePresetPicker = undefined
            },
            onResult: (read) => {
              reading = false
              // A newer `/preset` owns the surface now.
              if (surfaceToken !== presetSurfaceToken) return
              if (!pickerOwnerCurrent()) {
                // The Session moved while loading: this panel belongs to the old
                // subject — close it silently (no hydrate, no notice).
                if (!picker.isDisposed()) closer()
                return
              }
              if (picker.isDisposed()) {
                if (activePresetPicker === picker) activePresetPicker = undefined
                return
              }
              // Re-read the live facts AFTER the awaits: never mark a stale
              // `current`, a stale pending or a stale default. The SUBJECT is
              // the one captured at open — the fence above proved it did not
              // move — so a sessionless panel never fabricates a Current and a
              // live panel never invents a Next-session pending.
              picker.setRoster({
                roster: read.roster,
                currentId: subject.sessionless ? undefined : runner.currentPreset(),
                pendingId: subject.sessionless ? runner.pendingPreset : undefined,
                defaultId: read.defaultId,
                canSetDefault: runner.config.presetDefault.available(),
              })
            },
            onError: (error) => {
              reading = false
              if (surfaceToken !== presetSurfaceToken) return
              if (!pickerOwnerCurrent()) {
                if (!picker.isDisposed()) closer()
                return
              }
              if (picker.isDisposed()) {
                if (activePresetPicker === picker) activePresetPicker = undefined
                return
              }
              picker.setLoadError(safeErrorMessage(error))
            },
          })
        }
        // BOTH presentations mount their surface in the LOADING state
        // immediately and hydrate through the SAME single read owner: the
        // native TSP panel and the PiTui Catalog both consume
        // `setLoading`/`setRoster`/`setLoadError`. There is no second awaited
        // roster read and no command-level empty/error text anymore — the
        // retired PiTui-only branch was the duplicate read owner.
        loadOnce()
        return { kind: 'success' }
      },
    })
  }

  return {
    registerModel,
    registerYolo,
    registerPreset,
    openModel,
    openModelQuick: () => openModel('models', 'quick'),
  }
}
