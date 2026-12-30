/**
 * ApplicationEvents (A5b-5, plan §A5b-5): the ONE owner of the TuiApp
 * application-event adapter. The composition root no longer implements
 * `TuiAppEvents`; it constructs this owner and hands the produced adapter to
 * `surface.start(...)`.
 *
 * Ownership (the plan's delegation shape):
 *
 * - `onSubmit` / `onSteer` / `onDequeue` / `onCancel` → the A5b-4
 *   {@link SubmissionController};
 * - `onSubagentSubmit` / `onSingleEscape` → the A5b-1 viewer owner (this module
 *   owns the prompt dispatch body because it spans the viewer state and the
 *   subagent Host ports);
 * - `onRewind` + the shared `/rewind` entry (`openRewindPicker`) → the
 *   session presentation/action owner;
 * - search/navigation, focus/input reports and the task browser → the
 *   {@link SurfaceRuntime} owner;
 * - settings/theme actions and extension health → the A5b-2
 *   {@link SettingsRuntime} owner;
 * - permission cycling → the A5b-2 {@link StatusRuntime} owner;
 * - the clipboard/external-editor policy → the A5b-5
 *   {@link ClientActions} owner.
 *
 * Dependency shape: a handful of OWNER OBJECTS (submission, viewer, surface,
 * status, settings, client) plus the few runner lifetime/identity callbacks and
 * the rewind/subagent Host-port groups that have no narrower owner today. It is
 * deliberately NOT a 40-field flattened reproduction of the old lexical scope.
 *
 * The module imports no Host session/agent package and performs no Host
 * service lookup; every late-rebound slot is read through `deps.*` at call
 * time.
 * @module @xmoon76/dsh-pi-tui/app/surface/application-events
 */

import type { DraftFileStore } from '../../client/media/attachment/file-draft.ts'
import type { OwnedTaskOptions } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { SessionArchivedAdmissionError } from '../session/archive-admission.ts'
import type { DraftImageStore } from '../../client/media/image/draft-store.ts'
import { checkImageLimits } from '../../client/media/image/intake.ts'
import {
  consumeDraftAttachments,
  draftHasAttachments,
  draftHasImages,
  pinDraftAttachments,
  pruneUnreferencedDraftAttachments,
} from '../../client/media/draft-attachments.ts'
import { expandImagePlaceholders } from '../../client/media/image/placeholder.ts'
import { clientTimeZone } from '../../client/time-zone.ts'
import { resolveComposerDelivery } from '../../commands.ts'
import { rewindCandidateOfLoadedWindow } from '../../domain/session/rewind.ts'
import { rewindOutlineRows } from './rewind-presentation.ts'
import type { HostFilePort } from '../../runtime/host-file-port.ts'
import type { PendingInputReader } from '../../runtime/pending-input-reader-port.ts'
import type { SessionWriter } from '../../runtime/session-writer-port.ts'
import type { SubagentPort } from '../../runtime/subagent-port.ts'
import type { RewindNavigationIdentity } from '../session/navigation-identity.ts'
import { mergeDraft, steerAll, type SteerSubjectLike } from '../submission/steer.ts'
import {
  isEmptyAcceleratedViewerSubmit,
  type TuiApp,
  type TuiAppEvents,
} from '../../tui-app.ts'
import { viewerActionCapability } from './viewer-policy.ts'
import { viewerCanonicalizeScope } from './viewer-submission.ts'
import type { SubagentPromptContentPart, SubagentPromptOutcome, SubagentViewerSubmitRequest } from '../../runtime/subagent-port.ts'
import type { SessionForkOutcome } from '../session/runtime.ts'
import type { SubmissionController } from '../submission/controller.ts'
import type { PastedImageIntakeOwner } from './pasted-image-intake.ts'
import type { SubmissionComposerPort } from '../submission/composer-port.ts'
import type { ClientActions } from './client-actions.ts'
import type { SettingsRuntime } from './settings-runtime.ts'
import type { StatusRuntime } from './status-runtime.ts'
import type { SideOperationResult } from './side-surface-runtime.ts'

/** The live-agent surface the event adapter reads (identity only; the
 *  whole-log rewind authorities live in the injected rewind reads). */
export interface ApplicationEventsAgent {
  readonly session: {
    readonly id: string
  }
}

/**
 * The subagent viewer STATE owner (the A5b-1 `ViewerRuntime`, narrowed to the
 * reads/writes this adapter performs so it never depends on the event generic).
 */
export interface ApplicationEventsViewer {
  isViewing(): boolean
  /** A2: whether the viewed child's read-only queue authority is current. */
  canInspectQueue?(childSessionId: string): boolean
  read(): {
    readonly id: string
    readonly parentSessionId: string
    readonly mode: 'one-shot' | 'continuable'
    readonly access: string
    readonly activity: string
    readonly cwd: string
  } | undefined
  exitView(): boolean
  followUpSignal(): AbortSignal | undefined
  settleSubmit(
    request: SubagentViewerSubmitRequest,
    text: string,
    outcome: SubagentPromptOutcome,
    viewerGeneration: number,
  ): void
}

/** The mounted-surface capabilities the event adapter drives. */
export interface ApplicationEventsSurface {
  readonly app: TuiApp
  /** Renderer-neutral viewer-generation read (both mounted renderers own a
   *  surface display seam; TSP has no `TuiApp`). */
  readonly display: {
    getViewerGeneration(): number
  }
  /**
   * PR3-B B2-6: the renderer-neutral composer projection. The MAIN composer
   * draft lives here (on the PiTui branch it is the same live `TuiApp`; on the
   * TSP branch it is the renderer's own composer), so the newly reachable
   * submission-path reads never touch a PiTui-only member. `app` stays for the
   * PiTui-only chrome (clipboard panels, plugin actions, viewer/child drafts),
   * which are NOT reachable on the TSP renderer in B2.
   */
  readonly composer: SubmissionComposerPort
  handleTerminalFocus(focused: boolean): void
  noteUserInput(): void
  /** Open the Full Task Center. The `quick` modal is retired (B4-B): the
   *  on-demand Task Quick accessory replaced it. */
  openTasksBrowser(viewMode: 'full'): void
}

/**
 * The subagent viewer's Host delivery ports. The viewer owner owns the viewer
 * STATE, but delivering a child-inbox prompt needs the exact Direct parent
 * resolution plus the Backend prompt/writer/host-file ports, which have no
 * narrower owner today. Injected as ONE domain group, never a flat bag.
 */
export interface ApplicationEventsSubagentDelivery {
  /** The exact writer subject of the viewed child (the steer-all target): the
   *  Direct child Agent object, or the viewer-owned token on Remote. */
  queueSubjectFor(childId: string): SteerSubjectLike | undefined
  /** The semantic pending-input read (the queue placement/running state). */
  readonly pendingInputReader: PendingInputReader
  /** The session WRITE delivery seams (ordinary prompt + queue mutation). */
  readonly writer: Pick<SessionWriter, 'prompt' | 'updateQueue'>
  /** The submission writer admission section (captures a fresh live scope). */
  writerSection<T>(task: () => Promise<T>): Promise<T>
  /** The official child-inbox human prompt port. */
  readonly subagent: Pick<SubagentPort, 'prompt'>
  /** The Host `@`-mention canonicalization port. */
  readonly hostFile: Pick<HostFilePort, 'canonicalizeMentions'>
}

/**
 * The runner lifetime/identity callbacks the composition root owns. These are
 * the "few lifetime callbacks" the plan allows; none is a business-domain
 * capability.
 */
export interface ApplicationEventsLifecycle {
  /** Run one owned task with the runner diag pre-attached (sessionId defaults
   *  to the live agent; the caller may override it). */
  runOwned<T>(label: string, task: () => T | Promise<T>, options?: Omit<OwnedTaskOptions<T>, 'diag'>): void
  isCleanedUp(): boolean
  requestExit(): void
  /** The live agent of the current owner, or undefined. */
  liveAgent(): ApplicationEventsAgent | undefined
  /** The current ownership generation. */
  generation(): number
  /** The current owner session id. */
  currentSessionId(): string | undefined
  /** The locked viewer's parent session id (companion Subagent only). */
  viewerParentSessionId?(): string | undefined
  /** The current navigation epoch (the rewind picker fence). */
  navigationEpoch(): number
  /** The runner lifetime signal (viewer prompt cancellation). */
  signal(): AbortSignal
}

/** The A5b-5 application-event owner. */
export interface ApplicationEventsOwner {
  /** The complete TuiApp event adapter (`surface.start` consumes it). */
  readonly events: TuiAppEvents
  /** The conversation rewind picker (the idle double-Esc AND `/rewind` entry). */
  openRewindPicker(): void
}

/** The narrow capabilities the A5b-5 application-event owner consumes. */
export interface ApplicationEventsDeps {
  /** Locked companion viewer: Esc/back exit the process; parent actions are inert. */
  readonly lockedViewer?: boolean
  /** SB-3: the Client-root archive fact for the viewer child dispatch, which
   *  bypasses the ordinary session writer barrier. Production supplies it. */
  readonly archiveEligibility?: (sessionId: string) => import('../../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility
  /** A5b-4: the user-input workflow owner. */
  readonly submission: SubmissionController
  /** PR-Q: the application-level queued-message manager opener. The events
   *  owner carries only the entry; the manager owns every read and write. */
  readonly queueManager: {
    open(options?: { readonly initialItemId?: string }): void
  }
  /** Main Session Worktree entries (controller-owned; read late-bound). */
  readonly worktree?: {
    open(): void
    revisitIfFollowed(): void
  }
  /** A5b-1: the interactive subagent viewer owner. */
  readonly viewer: ApplicationEventsViewer
  /** The fullscreen side-conversation owner (strictly exclusive with viewer). */
  readonly sideSurface?: {
    isActive(): boolean
    activeSideSessionId(): string | undefined
    exitToMain(options?: { readonly restoreMainDraft?: boolean }): boolean
    toggle(): Promise<SideOperationResult>
  }
  /** The mounted surface owner (app + focus/input reports + task browser). */
  readonly surface: ApplicationEventsSurface
  /** A5b-2: the status owner (footer/title refresh + permission cycle). */
  readonly status: StatusRuntime
  /** A5b-2: the settings/extension owner (fullscreen + advanced theme + health). */
  readonly settings: SettingsRuntime
  /** A5b-5: the client-local clipboard/external-editor policy. */
  readonly client: ClientActions
  /** The per-TUI draft stores (the image/file draft emptiness gates). */
  readonly drafts: {
    readonly images: DraftImageStore
    readonly files: DraftFileStore
  }
  /** The ONE intake owner of a terminal bracketed pasted image file path
   *  (the real paste entry, distinct from the Ctrl+V clipboard entry). */
  readonly pastedImageIntake: PastedImageIntakeOwner
  /** The deployment image policy (the Host attachments service `imageLimits`),
   *  re-read per paste. Direct only: on Remote this is `undefined`, so the
   *  paste intake uses the Client's own caps and the exact Session's official
   *  projection is re-applied later by the Remote serializer. */
  readonly imageLimits: () => Parameters<typeof checkImageLimits>[2] | undefined
  /** The rewind whole-log reads + the fork action (idle double-Esc /
   *  `/rewind`). M3-4 PR4 §4: the picker enumerates the official
   *  `turnOutline` projection (whole-log — old turns outside the bounded
   *  presentation window included); the selection jumps the window with
   *  `loadThrough(seq)` and derives the EXACT material from the loaded
   *  durable events. Both branches share this owner. */
  readonly rewind: {
    /** The whole-log turn outline (the picker authority). */
    turnOutline(sessionId: string): readonly import('../../runtime/presentation-read-port.ts').TurnOutlineEntryDto[] | undefined
    /** Jump the window backwards through the OFFICIAL loadThrough loop and
     *  return the loaded durable events (undefined = no materialized
     *  binding / superseded settle — never a guessed boundary). */
    loadThrough(sessionId: string, seq: number, signal?: AbortSignal): Promise<readonly import('../../runtime/presentation-read-port.ts').PresentationDurableEvent[] | undefined>
    /** Capture the transport identity the selection was admitted under
     *  (Remote: Connection generation + exact binding; Direct reads
     *  `undefined`). Captured ONCE at picker open — the check below only
     *  ever COMPARES this frozen identity. */
    captureSelectionIdentity(sessionId: string): unknown
    /** Whether the captured selection identity is still the live transport
     *  for this session (the §6.5 re-check after every await; a
     *  same-session-id binding rollover reads stale). `identity ===
     *  undefined` (the Direct branch) is always current. */
    isSelectionCurrent(sessionId: string, identity: unknown): boolean
    forkSession(
      sourceSessionId: string,
      atSeq: number,
      onAdopted: () => void,
      pickerIdentity: RewindNavigationIdentity,
    ): Promise<SessionForkOutcome>
    /** PR5 v2 §3C: whether one navigation identity (the picker's, or the
     *  runtime-minted post-adoption identity carried on a success outcome)
     *  is still the live navigation subject. */
    isNavigationCurrent(expected: RewindNavigationIdentity): boolean
  }
  /** The subagent viewer's Host delivery ports. */
  readonly subagentDelivery: ApplicationEventsSubagentDelivery
  /** The runner lifetime/identity callbacks. */
  readonly lifecycle: ApplicationEventsLifecycle
}

/** Create the TuiApp application-event owner (plan §A5b-5). */
export function createApplicationEvents(deps: ApplicationEventsDeps): ApplicationEventsOwner {
  /**
   * The conversation rewind picker (the ONE entry shared by the idle
   * empty-editor double-Esc and `/rewind` — plan §22). Lists the completed
   * user turns of the live session; a selection dispatches the semantic Host
   * fork with the candidate's predecessor boundary as an OWNED task with the
   * navigation identity gates. Sessionless (deferred start) it notifies and
   * never creates a session.
   */
  /**
   * PR5 v2 §3C-4 (plan-owner ruling C): publish one PRE-ADMISSION
   * cancellation/error under the navigation identity observed WHEN IT BECOMES
   * AUTHORITATIVE.
   *
   * The picker identity is deliberately NOT reused here: it answers a different
   * question ("is the original picker action still the same action"), and a
   * cancellation detected after the surface moved is truthful against the state
   * observed AT DETECTION (A→B→A lands on A/N+2) — the picker-open identity would
   * already be stale and would swallow it.
   *
   * The three call sites below publish synchronously with detection, so the
   * fence cannot fire today; it exists so the OWNER of the publication is
   * explicit and so any future await before the notify can never leak a stale
   * notice onto a replacement surface.
   */
  const publishDetectionNotice = (publish: () => void): void => {
    const notificationNavigation: RewindNavigationIdentity = {
      sessionId: deps.lifecycle.currentSessionId(),
      navigationEpoch: deps.lifecycle.navigationEpoch(),
    }
    if (!deps.rewind.isNavigationCurrent(notificationNavigation)) return
    publish()
  }

  const openRewindPicker = (): void => {
    const app = deps.surface.app
    if (deps.sideSurface?.isActive()) {
      app.notify('Rewind is unavailable in a side conversation — return to the main conversation first.', 'info')
      return
    }
    const source = deps.lifecycle.liveAgent()
    if (source === undefined) {
      app.notify('no conversation to rewind', 'info')
      return
    }
    // Rewind only from an EMPTY editor: the restored prompt must be a
    // deliberate, clean draft — never merged into (or over) the user's current
    // draft. The `/rewind` command gets the same guard, so both entries can
    // never drop staged input (plan §30).
    if (app.getDraft().trim() !== '') {
      app.notify('clear the current draft before rewinding', 'info')
      return
    }
    // Capture the picker-open identity, not only the Session id. A switch away
    // and back to the same id must still supersede the old candidate — and the
    // REMOTE transport identity (Connection generation + exact binding) is
    // captured here ONCE: a same-id binding rollover while the picker is open
    // must invalidate the pending selection (§2.2/§16).
    const sourceId = source.session.id
    const selectionIdentity = deps.rewind.captureSelectionIdentity(sourceId)
    const pickerIdentity: RewindNavigationIdentity = {
      sessionId: sourceId,
      navigationEpoch: deps.lifecycle.navigationEpoch(),
    }
    // §4.1/§4.2: the picker authority is the whole-log turnOutline
    // projection — never a full-log page scan, never the bounded window.
    const outline = deps.rewind.turnOutline(sourceId)
    const rows = outline === undefined ? [] : rewindOutlineRows(outline)
    if (rows.length === 0) {
      // Distinguish the two honest empties: an UNAVAILABLE outline (no
      // whole-log authority reachable for this session — a projection
      // capability gap on the Remote branch, or an unreadable one) never
      // masquerades as "history has no turns" (§19.3 truthful-unavailable).
      app.notify(outline === undefined
        ? 'rewind history is unavailable right now'
        : 'no completed user turn to rewind', 'info')
      return
    }
    app.openPicker(
      rows,
      (value) => {
        const selectedSeq = Number(value)
        let adopted = false
        // M4 PR4 (RFL-007): the accepted rewind selection owns the ONE
        // accepted-write lifetime from this synchronous adoption point; it
        // covers the pre-fork loadThrough read, the candidate resolution and
        // the fork settlement. hasPendingForks remains the second layer for
        // the fork itself; the same finally releases on every exit.
        const endClientWrite = deps.submission.beginClientWrite()
        deps.lifecycle.runOwned('conversation rewind', async () => {
          try {
            // §4.3: capture the identities, jump the window through the
            // OFFICIAL loadThrough loop, re-check, derive the EXACT material
            // from the loaded durable events (the full editor text, never the
            // outline's bounded preview), then dispatch the existing fork.
            const loaded = await deps.rewind.loadThrough(sourceId, selectedSeq, deps.lifecycle.signal())
            if (deps.lifecycle.isCleanedUp()) return
            if (loaded === undefined) {
              // The cancellation becomes authoritative HERE (the official Remote
              // read settles `undefined` on supersession): its owner is the
              // navigation state observed at this point.
              publishDetectionNotice(() => {
                app.notify('the session changed while rewinding — try again', 'info')
              })
              return
            }
            if (!deps.rewind.isSelectionCurrent(sourceId, selectionIdentity)) {
              // The TRANSPORT/selection supersession becomes authoritative here
              // (its own `selectionIdentity` stays the binding owner; the
              // NAVIGATION owner of the publication is the detection state).
              publishDetectionNotice(() => {
                app.notify('the session changed while rewinding — try again', 'info')
              })
              return
            }
            const candidate = rewindCandidateOfLoadedWindow(loaded as never, selectedSeq)
            if (candidate === undefined) {
              // The resolution failure becomes authoritative here.
              publishDetectionNotice(() => {
                app.notify('the selected turn could not be resolved — try again', 'error')
              })
              return
            }
            // RFL-007: the fork's promise MUST be awaited INSIDE the try — a
            // bare `return promise` runs the finally at the return statement,
            // before the fork settles, and would release the reload gate while
            // the accepted rewind is still in flight.
            return await deps.rewind.forkSession(
              sourceId,
              candidate.forkAtSeq,
              () => {
                adopted = true
                app.setDraft(candidate.editorText)
              },
              pickerIdentity,
            ).then(outcome => ({ outcome, candidate }))
          } finally {
            endClientWrite()
          }
        }, {
          sessionId: () => sourceId,
          onResult: (result) => {
            // A pre-fork settle (a loadThrough drop / an unresolved
            // selection) already notified; nothing further here.
            if (result === undefined) return
            const { outcome, candidate } = result
            if (outcome.kind === 'success' && adopted) {
              // §3C: the success toast belongs to the identity THIS
              // operation's own adoption minted (the runtime's
              // post-adoption navigation). A later external navigation
              // (including A→B→A) must not receive the stale toast; the
              // operation's own adoption is not supersession.
              const owned = outcome.adoptedNavigation
              if (owned !== undefined && !deps.rewind.isNavigationCurrent(owned)) return
              if (candidate.hasNonTextContent) {
                app.notify(`rewound to turn ${candidate.turn}; original non-text content was not re-staged — review it before sending`, 'error')
              } else {
                app.notify(`rewound to turn ${candidate.turn}`, 'info')
              }
              return
            }
            if (outcome.kind === 'error') {
              // PR5 v2 §3C (plan-owner amendment): each error settles
              // against ITS OWN notification fence. A runtime-DETECTED
              // supersession carries the live identity observed at the
              // detection moment (`notificationNavigation`) — A → B → A
              // lands on A/N+2 and the cancellation is publishable while
              // THAT identity is current; any later advance suppresses it.
              // Every other pre-adoption failure belongs to the ORIGINAL
              // picker identity. No error-text string matching.
              if (!deps.rewind.isNavigationCurrent(outcome.notificationNavigation)) return
              if (outcome.reason === 'navigation-changed-before-dispatch') {
                app.notify('session changed — rewind cancelled', 'info')
              } else {
                app.notify(outcome.text, 'error')
              }
            }
          },
          onError: (error) => {
            // §3C-4 (review R7-4/R8): this is NOT a stage classifier — it is a
            // conservative FAIL-CLOSED publication fence for an UNEXPECTED owned
            // task failure. `runOwned` routes BOTH a task rejection and an async
            // `onResult` failure here (src/runtime/process/tasks.ts `handlerFailure`), so a
            // post-adoption consumer bug can reach this callback too; such a
            // failure naturally fails the fence, because the rewind's own
            // adoption advances the navigation epoch. That is exactly right:
            // an old operation's error must never surface on a replacement
            // surface. The ordinary pre-admission `loadThrough` read failure
            // (the common case) is owned by the picker identity, which is still
            // current at that point. `runOwned` has already reported the throw to
            // diagnostics before this callback, so suppressing the VISIBLE
            // notice once the surface moved neither hides nor loses it.
            if (deps.lifecycle.isCleanedUp()) return
            if (!deps.rewind.isNavigationCurrent(pickerIdentity)) return
            app.notify(safeErrorMessage(error), 'error')
          },
        })
      },
      () => {},
      {
        header: 'Rewind conversation · workspace unchanged',
        enableSearch: true,
        noMatchText: 'No matching turn',
        width: 72,
        maxHeight: 24,
        showHint: true,
      },
    )
  }

  /**
   * Image UX PR3-A: the ONE clipboard-paste FIFO of this application-events
   * instance. Ctrl+V intents are chained here so a slow OS probe (A) settles
   * read+commit BEFORE a later intent (B) even starts its probe; the tail is
   * always resolved, so a failed A never blocks B (ownership of each intent's
   * failure stays with its own `runOwned`).
   */
  let clipboardPasteTail: Promise<void> = Promise.resolve()

  const surfaceEvents: TuiAppEvents = {
    ...(deps.lockedViewer === true ? { lockedViewer: true } : {}),
    // ONE submission entry: the request (the Enter gesture, the accelerated
    // chord, or the explicit queue action) rides along — the boundary resolves
    // its delivery mode.
    onSubmit: (text, request) => deps.submission.submit(text, request),
    // PR2/R5-1: the surface presents again after a stop() window that parked a
    // draft-restore obligation — the owner replays it on the writable composer.
    onDeferredDraftRestore: () => deps.submission.replayDeferredDraftRestores(),
    // PR2: the renderer's synchronous submit admission — ONE classification
    // shared with the dispatch. `'held'` proves the attempt was registered
    // and its delivery started; the renderer must not clear/submit itself.
    beginComposerSubmission: (text, request) =>
      deps.submission.beginComposerSubmission(text, request),
    // The image-only submit gate (plan §11.1): an empty-text draft with staged
    // images is a real submission.
    isImageDraft: () => draftHasImages(deps.surface.composer.getDraft(), deps.drafts.images),
    cancelLocalShellIfRunning: () => deps.submission.cancelLocalShellIfRunning(),
    // The in-process EDITOR history must never recall a multimodal line after
    // its drafts were consumed — the placeholders would re-send as plain text
    // (the persisted JSONL history has the same guard; review finding: the
    // memory side was missing it). A path whose attachment read is still in
    // flight is equally transient: recalling it would later re-send the raw
    // local path as ordinary text.
    shouldRememberInput: (text) => !draftHasAttachments(text, deps.drafts.images, deps.drafts.files)
      && !deps.pastedImageIntake.blocksDelivery(text),
    // A REAL terminal bracketed paste (a different input source from Ctrl+V):
    // the renderer proved the pasted span; the ONE intake owner decides
    // whether it is an image file path, reads/stages it and replaces exactly
    // that span.
    onTerminalPastedPath: (receipt) => deps.pastedImageIntake.accept(receipt),
    // Ctrl+V (plan M3): probe the clipboard ONCE per paste — an image lands as
    // a draft placeholder, plain text as an editor insert, unsupported/empty
    // silently (a text paste must never error).
    //
    // Image UX PR3-A: every intent is queued on the ONE per-instance FIFO tail
    // and commits into the composer it captured. The intent capture below is
    // SYNCHRONOUS: the exact composer OBJECT (never a re-read seat), the
    // ownership generation and the session id at trigger time. `generation` is
    // the ownership fence — the session id only rides along as the owned-task
    // diagnostic identity, so a same-id NEW generation is still rejected.
    onClipboardPaste: () => {
      const composer = deps.surface.composer
      const generation = deps.lifecycle.generation()
      const sessionId = deps.lifecycle.currentSessionId()
      const viewerGeneration = deps.surface.display.getViewerGeneration()
      const viewingChildId = deps.viewer.read()?.id
      const activeSideId = deps.sideSurface?.activeSideSessionId()
      // The ownership generation is the AUTHORITY of this intent's currency;
      // the exact composer object pins the seat it may write. The session id is
      // a supplementary fence (never a substitute for the generation): a
      // same-id NEW generation is rejected by the generation check alone.
      const current = (): boolean => !deps.lifecycle.isCleanedUp()
        && deps.lifecycle.generation() === generation
        && deps.lifecycle.currentSessionId() === sessionId
        && deps.surface.composer === composer
        && deps.surface.display.getViewerGeneration() === viewerGeneration
        && deps.viewer.read()?.id === viewingChildId
        && deps.sideSurface?.activeSideSessionId() === activeSideId
        && (viewingChildId === undefined
          || (deps.viewer.read()?.mode === 'continuable'
            && deps.viewer.read()?.access === 'interactive-direct-child'))
        // PR2/F2: a held Composer owns its document. The clipboard read is
        // asynchronous, so this is re-read at BOTH the trigger and the commit:
        // a gesture started before the hold and settling after it must not
        // create an un-placeholdered image draft or announce one.
        && !deps.submission.composerHoldActive()
      const work = clipboardPasteTail.then(async () => {
        // A paste whose ownership already moved (or whose surface died) never
        // probes the OS clipboard at all.
        if (!current()) return
        const result = await deps.client.readClipboardImage()
        if (!current()) return
        if (result.kind === 'text') {
          // An empty clipboard is not an error: nothing is inserted, nothing is
          // announced. Text goes in at the CURRENT caret — the probe took real
          // time and the user may have typed or moved meanwhile.
          if (result.text !== '') composer.insertIntoEditor(result.text)
          return
        }
        if (result.kind === 'unsupported') return
        // The commit segment below is fully SYNCHRONOUS (no await), so this one
        // currency read governs the prune, the policy check, the store add and
        // the editor insert together.
        //
        // Attach-time prune (review finding 2): placeholders deleted or
        // Ctrl+C-cleared since the last attach must not hold their bytes until
        // the store fills up. The draft comes from the LIVE composer seat.
        pruneUnreferencedDraftAttachments(composer.getAllLiveDrafts(), deps.drafts.images, deps.drafts.files)
        const limits = deps.imageLimits()
        if (limits !== undefined) {
          checkImageLimits(
            { mediaType: result.mediaType, width: result.width, height: result.height },
            result.bytes.byteLength,
            limits,
          )
        }
        const draft = deps.drafts.images.add({
          bytes: result.bytes,
          mediaType: result.mediaType,
          width: result.width,
          height: result.height,
          source: { type: 'clipboard' },
        })
        try {
          composer.insertIntoEditor(`${draft.placeholder} `)
        } catch (error) {
          // The add succeeded but the editor refused the token: drop the bytes
          // ONLY when the live draft really lacks the token, otherwise the
          // rollback would strand a visible placeholder. The failure itself
          // keeps its ordinary owned-task classification below.
          if (!composer.getDraft().includes(draft.placeholder)) deps.drafts.images.remove(draft.id)
          throw error
        }
        composer.notify(`attached ${draft.placeholder} — Enter to send`)
      })
      // The FIFO barrier: a failed intent settles its OWN failure through
      // `runOwned` below and the tail always continues, so B still runs after A.
      clipboardPasteTail = work.then(() => undefined, () => undefined)
      deps.lifecycle.runOwned('clipboard paste', () => work, {
        sessionId: () => sessionId,
        onError: (error) => {
          // The failure is announced only on the seat that started it.
          if (!current()) return
          composer.notify(safeErrorMessage(error), 'error')
        },
      })
    },
    // The owned-task entry for UI-layer one-shot flows (the external editor):
    // runOwned with the runner's diag pre-attached.
    runOwned: (label, task, options) => deps.lifecycle.runOwned(label, task, options),
    onExit: () => {
      // Keyboard exit requests route through the SAME exit orchestration as
      // /exit and /quit: latch once, dispose the Client surface, resume hint,
      // process exit.
      deps.lifecycle.requestExit()
    },
    onCancel: () => {
      // Esc cancel: abort a running `!` shell command. The session control
      // interrupt PRESERVES the pending queue (web Stop parity) — an interrupt
      // stops the current thinking, never the queued input.
      deps.submission.abortLocalShell()
    },
    // Conversation rewind: the TuiApp fires this only when IDLE with an EMPTY
    // editor and a fast second Esc (busy stays a cancel; overlays, autocomplete
    // and replacement editors keep their own Esc). The SAME surface as
    // `/rewind` — one implementation, two entries.
    onRewind: () => openRewindPicker(),
    // M6: execute a plugin keybinding's SEMANTIC action through the host's own
    // paths (plan §2.2 — the host never lets a plugin bypass submission/session
    // safety).
    onExtensionAction: (action) => {
      if (deps.lifecycle.isCleanedUp()) return
      // VIEWER CAPABILITY GATE: while a subagent viewer is open (either mode),
      // semantic actions with PARENT-session side effects are blocked — the
      // viewer's input must never interrupt/steer/queue/reconfigure the parent
      // (a plugin keybinding reaching this runner is the ONLY path that could,
      // since the raw-key viewer guard already consumes the parent chords).
      // submit-draft/queue-draft route to the CHILD through the viewer-aware
      // submitDraft (a one-shot viewer hard-rejects them); toggle-fullscreen
      // and open-search are surface-local; every other action is consumed as
      // a no-op.
      if (deps.viewer.isViewing() && !viewerActionCapability(action, { mode: deps.viewer.read()!.mode })) {
        return
      }
      switch (action) {
        case 'submit-draft': {
          // Host-owned submit path: history + notify clear + draft clear,
          // exactly like a normal Enter (round-1 P2).
          deps.surface.app.submitDraft('enter')
          break
        }
        case 'queue-draft': {
          // The PUBLIC queue action: an explicit delivery command, never a
          // gesture — it queues regardless of the busy-Enter preference (the
          // accelerated CHORD is the preference's opposite).
          deps.surface.app.submitDraft('explicit-queue')
          break
        }
        case 'steer-draft': {
          // The steered draft is an agent-facing submission: the OWNER snapshots
          // the persist facts (ts + image check) BEFORE consuming the draft, and
          // the row is written after the session exists (the deferred-start
          // gate) with the FINAL session id. This action shares the SAME
          // synchronous Composer admission as Ctrl+S (PR2/F4): 'held' has
          // already opened the attempt, frozen the renderer and started the
          // steer — the draft stays until the Host accepts it; 'refused' is a
          // silent no-op (no second request id, no writer call);
          // only 'legacy' keeps the pre-PR2 clear-then-steer contract.
          const text = deps.surface.app.getDraft()
          const admission = deps.submission.beginComposerSubmission(text, 'steer')
          if (admission === 'legacy') deps.submission.steer(text, { consumeDraft: true })
          break
        }
        case 'cancel-activity': {
          deps.submission.abortLocalShell()
          break
        }
        case 'open-search': {
          deps.surface.app.startTranscriptSearch('full')
          break
        }
        case 'toggle-fullscreen': {
          deps.surface.app.setFullscreen(!deps.surface.app.isFullscreen())
          break
        }
        case 'cycle-permission': {
          deps.status.cyclePermission()
          break
        }
      }
    },
    onSteer: (text) => {
      // Ctrl+S: the steered draft is an agent-facing submission — TuiApp has
      // ALREADY cleared and notified the editor seat before this callback, so
      // the owner must not consume (clear) the draft a second time; the
      // snapshot happens now and the row is written inside steerNow AFTER the
      // session exists (the deferred-start gate) with the FINAL session id.
      deps.submission.steer(text)
    },
    onExtensionError: ({ slot, id, error }) => {
      deps.settings.recordExtensionError(slot, id, error)
    },
    onExtensionRecovered: ({ slot, id }) => {
      deps.settings.clearExtensionError(slot, id)
    },
    // The session presentation title changed (advanced ui.host.setTitle,
    // session/title events — the app fires it for EVERY setSessionTitle): the
    // terminal window title policy follows, so a rename/regenerate refreshes
    // the OSC title immediately.
    onTitleChanged: () => {
      if (deps.lifecycle.isCleanedUp()) return
      deps.status.refreshTerminalTitle()
    },
    // Terminal focus reports (CSI ? 1004): the completion-notification focus
    // tracker observes them. The report is consumed host-side in regular mode
    // and passes through in fullscreen (the viewport listener owns FOCUS_OUT's
    // selection cleanup), so the tracker only records state.
    onTerminalFocus: (focused) => {
      deps.surface.handleTerminalFocus(focused)
      if (focused) deps.worktree?.revisitIfFollowed()
    },
    // Any REAL input (not a focus report) proves the user is operating the
    // terminal: restore the tracker to 'focused' (a missed FOCUS_IN must never
    // leave an 'unfocused' tracker that would falsely notify while the user
    // watches).
    onUserInput: () => {
      deps.surface.noteUserInput()
    },
    // Phase 4: the advanced host-state setTheme for a NON-built-in name (a
    // registered plugin theme). The settings owner resolves the palette through
    // the theme registry; unknown names are a no-op; a throwing palette is
    // recorded in the theme health slot.
    onAdvancedSetTheme: (name) => {
      deps.settings.applyAdvancedTheme(name)
    },
    openExternalEditor: (draft) => deps.client.openExternalEditor(draft),
    // The transcript navigation callbacks (MoveOlder/TurnOlder/TurnNewer/
    // MoveNewer/JumpLatest) are surface-owned wiring (A4-8, plan §17); the
    // surface overlays them in `SurfaceRuntime.start`.
    onFullscreenChange: (fullscreen) => {
      deps.settings.setFullscreen(fullscreen)
    },
    // The Ctrl+R search presentation callbacks (Open/Query/Next/Prev/Close) are
    // surface-owned wiring (A4-8, plan §17); the surface overlays them in
    // `SurfaceRuntime.start`. The matching/index algorithm stays in
    // transcript.ts and the stepping policy in search-overlay.ts.
    // P7d: a single Esc with no overlay up exits the subagent viewer instead of
    // arming the double-Esc cancel.
    onSingleEscape: () => deps.lockedViewer === true
      ? (deps.lifecycle.requestExit(), true)
      : deps.viewer.exitView(),
    onViewerBack: () => {
      if (deps.lockedViewer === true) {
        deps.lifecycle.requestExit()
        return
      }
      if (deps.viewer.isViewing()) deps.viewer.exitView()
      else if (deps.sideSurface?.isActive()) deps.sideSurface.exitToMain()
    },
    onSideToggle: () => {
      if (deps.lockedViewer === true) return
      if (deps.lifecycle.isCleanedUp() || deps.sideSurface === undefined) return
      deps.lifecycle.runOwned('side toggle', async () => {
        const result = await deps.sideSurface!.toggle()
        if (result.text !== undefined && result.text !== '' && result.kind !== 'cancelled') {
          deps.surface.app.notify(result.text, result.kind === 'error' ? 'error' : 'info')
        }
      })
    },
    // Shift+Tab: cycle the permission preset through the composed table
    // (read-only → workspace-write → danger-full-access); the status owner owns
    // the switch + footer refresh.
    onCyclePermission: () => {
      if (deps.lockedViewer === true) return
      deps.status.cyclePermission()
    },
    // Alt+↑: on the main surface, run the TUI-only recall-all extension: remove
    // every semantic `queued` occurrence and pull its content back into the
    // editor draft. The gesture is disabled in every viewer so it cannot mutate
    // a hidden main or child queue.
    onDequeue: () => deps.submission.dequeue(),
    // PR-Q: the ONE queue manager entry shared by the Dock `Manage`
    // affordance, a Dock row click and the `app.queue.open` action. A row
    // click passes its Host occurrence id as a PRESELECTION hint only.
    onOpenQueue: (initialItemId?: string) => {
      deps.queueManager.open(initialItemId === undefined ? {} : { initialItemId })
    },
    // A2: the interactive direct-child viewer's read-only Queue Inspector
    // admission — delegated to the viewer's verified queue authority, absent
    // (and refused) when the subject is unavailable.
    canInspectViewerQueue: (childSessionId: string) =>
      deps.viewer.canInspectQueue?.(childSessionId) === true,
    onOpenWorktree: () => {
      deps.worktree?.open()
    },
    // B4-B retired the old modal-Quick event route: the on-demand Task Quick
    // opens through the app's own `enterTaskQuick()` (the keymap's
    // `app.tasks.open` action), NOT through this event surface.
    // A submit gesture in an INTERACTIVE (continuable) subagent viewer: resolve
    // queue/steer delivery, then deliver the human prompt through the OFFICIAL
    // `subagents.prompt` control API — the child inbox (a distinct FIFO turn:
    // enqueue while running, wake while waiting, cold resume when absent), with
    // Host authority over the exact live parent and official user
    // provenance/requestId. NEVER `subagents.sendMessage` (the Agent-authored
    // Steer path) and never the parent's submit/steer/queue path. The app
    // already cleared the child draft; a rejection restores it (merged) into
    // the child's own draft slot.
    onSubagentSubmit: (submit) => {
      if (deps.lifecycle.isCleanedUp()) return
      const app = deps.surface.app
      const viewerGeneration = app.getViewerGeneration()
      // SB-3 authority: only a depth-1 interactive DIRECT child may submit a
      // human prompt. Nested descendants are `readonly-nested` by the viewer
      // admission (plan §6.10), so the prompt route cannot reach a deeper
      // ancestor chain; the port's child+parent check therefore covers every
      // reachable human prompt. Keep the restore path for a forged/stale submit.
      const submittedView = deps.viewer.read()
      if (submittedView === undefined
        || submittedView.id !== submit.childSessionId
        || submittedView.parentSessionId !== submit.parentSessionId
        || submittedView.access !== 'interactive-direct-child'
        || (deps.lifecycle.viewerParentSessionId?.() ?? deps.lifecycle.currentSessionId()) !== submit.parentSessionId) {
        app.restoreSubagentDraft(submit.childSessionId, submit.text)
        return
      }
      // The viewer editor's text becomes the prompt's content parts at the
      // client boundary (text and staged image parts). Resolve the Web
      // composer policy against the CHILD's activity; the parent status is
      // irrelevant while viewing.
      const delivery = submit.gesture === 'explicit-queue'
        ? 'queue'
        : resolveComposerDelivery(
          deps.viewer.read()?.id === submit.childSessionId
            && deps.viewer.read()?.parentSessionId === submit.parentSessionId
            && deps.viewer.read()?.activity === 'running',
          submit.gesture,
          deps.settings.busyEnter(),
        )
      // Empty accelerated input is the child-scoped Ctrl+S steer-all gesture.
      // It must operate on the live child inbox, never call the ordinary human
      // prompt API, and never manufacture an empty prompt.
      const viewerTarget = deps.viewer.read()
      if (isEmptyAcceleratedViewerSubmit(submit.text, submit.gesture)) {
        if (viewerTarget === undefined
          || viewerTarget.id !== submit.childSessionId
          || viewerTarget.parentSessionId !== submit.parentSessionId
          || viewerTarget.mode !== 'continuable'
          || viewerTarget.access !== 'interactive-direct-child') return
        const childViewerGeneration = viewerGeneration
        let childDraftRestored = false
        const restoreChildDraft = (text: string): boolean => {
          if (text === '' || childDraftRestored) return true
          childDraftRestored = true
          const current = deps.viewer.read()
          if (!deps.lifecycle.isCleanedUp()
            && app.getViewerGeneration() === childViewerGeneration
            && current?.id === submit.childSessionId
            && current.parentSessionId === submit.parentSessionId
            && current.mode === 'continuable'
            && current.access === 'interactive-direct-child'
            && (deps.lifecycle.viewerParentSessionId?.() ?? deps.lifecycle.currentSessionId()) === submit.parentSessionId) {
            const merged = mergeDraft(app.getDraft(), text)
            app.setEditorText(merged)
            return merged === text
          }
          if (!deps.lifecycle.isCleanedUp()) app.restoreSubagentDraft(submit.childSessionId, text)
          return false
        }
        // SB-3: the child steer-all mutates the CHILD's inbox, so the child's
        // own archive admission (plus the committed parent) must hold at the
        // writer admission — the main-surface writer section only proves the
        // parent. The dispatch thunk below re-proves it in the same synchronous
        // stack as each write, after all async preparation.
        const childArchiveAdmission = (): void => {
          const child = deps.archiveEligibility?.(submit.childSessionId) ?? 'current'
          const parent = deps.archiveEligibility?.(submit.parentSessionId) ?? 'current'
          const blocking = child !== 'current' ? child : parent
          if (blocking === 'current') return
          throw new SessionArchivedAdmissionError(
            child === 'current' ? submit.parentSessionId : submit.childSessionId,
            blocking,
          )
        }
        // SB-3 C3: a child steer is accepted LOCAL WRITE responsibility. Take
        // the ONE submission lease synchronously, at the same point the local
        // submission is accepted, so an archive/detach final cut can never read
        // "empty draft + zero outer work" while the steer is preparing or
        // waiting for its Host settlement. It is released AFTER the real steer
        // terminal state and its draft restore (onResult/onError), never on a
        // timer.
        const endClientWrite = deps.submission.beginClientWrite()
        deps.lifecycle.runOwned('subagent queue steer', () => steerAll({
          currentSubject: () => deps.subagentDelivery.queueSubjectFor(submit.childSessionId),
          currentGeneration: () => app.getViewerGeneration(),
          notify: (message, kind) => {
            if (deps.lifecycle.isCleanedUp() || app.getViewerGeneration() !== childViewerGeneration) return
            const read = deps.viewer.read()
            if (read?.id !== submit.childSessionId || read.parentSessionId !== submit.parentSessionId) return
            app.notify(message, kind)
          },
          restoreDraft: restoreChildDraft,
          createDraft: () => ({}),
          staleNotice: () => 'the child viewer changed while steering — try again',
          mergedNotice: () => 'the child viewer changed while steering — try again',
          fence: () => deps.lifecycle.isCleanedUp() || app.getViewerGeneration() !== childViewerGeneration,
          fenceNotice: () => 'the child viewer changed while steering — try again',
          pendingInputReader: deps.subagentDelivery.pendingInputReader,
          writer: deps.subagentDelivery.writer,
          writerSection: deps.subagentDelivery.writerSection,
          dispatchAdmission: childArchiveAdmission,
        }, submit.text, { draftHasPayload: false }), {
          sessionId: () => deps.subagentDelivery.queueSubjectFor(submit.childSessionId)?.session.id,
          onResult: () => { endClientWrite() },
          onError: (error) => {
            try {
              restoreChildDraft(submit.text)
              if (deps.lifecycle.isCleanedUp() || app.getViewerGeneration() !== childViewerGeneration) return
              app.notify(safeErrorMessage(error), 'error')
            } finally {
              // The restore above IS part of this write's settlement: release
              // only after it, so the detach final cut can never overtake it.
              endClientWrite()
            }
          },
          // runOwned routes a real cancellation EXCLUSIVELY here. The steer's
          // cancelled branch already restored the draft; the latch keeps this
          // idempotent. Release after the restore for the same final-cut order.
          onCancel: () => {
            try {
              restoreChildDraft(submit.text)
            } finally {
              endClientWrite()
            }
          },
        })
        return
      }
      const content: SubagentPromptContentPart[] = []
      for (const segment of expandImagePlaceholders(submit.text, deps.drafts.images)) {
        if (segment.type === 'text') {
          if (segment.text !== '') content.push({ type: 'text', text: segment.text })
        } else {
          content.push({
            type: 'image',
            mediaType: segment.image.mediaType,
            data: Buffer.from(segment.image.bytes).toString('base64'),
            ...segment.image.name === undefined ? {} : { name: segment.image.name },
          })
        }
      }
      const request: SubagentViewerSubmitRequest = {
        parentSessionId: submit.parentSessionId,
        childSessionId: submit.childSessionId,
        delivery,
        content,
      }
      const releasePin = pinDraftAttachments(submit.text, deps.drafts.images)
      // SB-3: the viewed child's own archive posture (and its real immediate
      // ancestor) gates this dispatch; an archived/unknown target keeps the
      // exact child draft and dispatches nothing. The rejection carries the
      // REAL archive view so the ONE settlement notice never reports an
      // unprovable state as archived.
      const childArchive = deps.archiveEligibility?.(submit.childSessionId) ?? 'current'
      const parentArchive = deps.archiveEligibility?.(submit.parentSessionId) ?? 'current'
      const blockingArchive = childArchive !== 'current' ? childArchive : parentArchive
      if (blockingArchive !== 'current') {
        try {
          deps.viewer.settleSubmit(
            request,
            submit.text,
            { kind: 'rejected', reason: { kind: 'archived', reason: blockingArchive } },
            viewerGeneration,
          )
        } finally {
          releasePin()
        }
        return
      }
      const promptViewerAbort = deps.viewer.followUpSignal()
      // SB-3 C3: the follow-up is accepted LOCAL WRITE responsibility. The
      // lease is taken synchronously here and released only AFTER the official
      // prompt settlement AND its draft restore/settlement (onResult), or after
      // the failure restore (onError) — never when the editor happens to look
      // empty. The adapter keeps its own child+parent archive admission at the
      // dispatch cut; this lease covers the async prepare/hold window.
      const endClientWrite = deps.submission.beginClientWrite()
      deps.lifecycle.runOwned('subagent prompt', () => deps.subagentDelivery.subagent.prompt(request, {
        // The caller signal owns lookup/materialization/admission only until
        // inbox acceptance (the official prompt contract): a TUI cleanup / exit,
        // OR the viewer session ending (Esc / child switch / session swap —
        // viewerSessionAbort) cancels a send that has NOT been accepted yet;
        // once accepted the child owns the message and no restore happens.
        makeSignal: () => promptViewerAbort === undefined
          ? deps.lifecycle.signal()
          : AbortSignal.any([deps.lifecycle.signal(), promptViewerAbort]),
        // Same `@`-mention send seam as the main session's submissions
        // (the official semantics keep the text literal; the seam remains
        // the one routing point). The scope is the VIEWED CHILD's Session
        // identity; a cold child without an identity falls back to the live
        // parent. No cwd participates.
        canonicalizeText: (text) => deps.subagentDelivery.hostFile.canonicalizeMentions(
          viewerCanonicalizeScope(request.childSessionId, request.parentSessionId),
          text,
        ),
        // The Client-local request zone of THIS follow-up, sampled by the
        // adapter once, immediately before its dispatch (never the Host's
        // zone, never a cached session fact).
        clientTimeZone: () => clientTimeZone(),
      }), {
        sessionId: () => deps.lifecycle.liveAgent()?.session.id,
        onResult: (outcome) => {
          try {
            try {
              deps.viewer.settleSubmit(request, submit.text, outcome, viewerGeneration)
            } finally {
              releasePin()
            }
            if (outcome.kind === 'ok') consumeDraftAttachments(submit.text, deps.drafts.images)
          } finally {
            endClientWrite()
          }
        },
        onError: (error) => {
          try {
            try {
              deps.viewer.settleSubmit(
                request,
                submit.text,
                { kind: 'rejected', reason: { kind: 'error', message: safeErrorMessage(error) } },
                viewerGeneration,
              )
            } finally {
              releasePin()
            }
          } finally {
            endClientWrite()
          }
        },
        // The same terminal ownership for a real cancellation: the viewer
        // follow-up never reached acceptance, so settle the pending submit
        // and only then release the local-write lease.
        onCancel: (error) => {
          try {
            try {
              deps.viewer.settleSubmit(
                request,
                submit.text,
                { kind: 'rejected', reason: { kind: 'error', message: safeErrorMessage(error) } },
                viewerGeneration,
              )
            } finally {
              releasePin()
            }
          } finally {
            endClientWrite()
          }
        },
      })
    },
  }
  return { events: surfaceEvents, openRewindPicker }
}
