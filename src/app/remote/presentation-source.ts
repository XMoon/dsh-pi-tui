/**
 * M3-4 PR2 Remote application presentation source: the branch-specific
 * read/presentation bundle the bootstrap consumes when the internal selection
 * seam picked the Remote runtime — built from the SAME PR1 wire/client graph
 * (the aggregate), never from a second Connection or a reconstructed Client.
 *
 * Composition (plan §7.4 "preferred ownership"): the Remote application
 * aggregate constructs/exposes branch-specific application read sources;
 * the selection/composition seam presents only neutral application
 * interfaces to the surface/status owners. Concretely this bundle carries:
 *
 * - `presentationReader` — the EXISTING `RemoteSemantics.presentationReader`
 *   (identity reuse; this module never constructs a second adapter);
 * - `submissionPresentation` — the official `SessionSnapshot.pendingSubmissions`
 *   source (the ONLY optimistic identity on the Remote path);
 * - `liveIngress` — the eventSource subscription ingress factory that feeds
 *   the existing session-presentation pipeline (durable appends + transient
 *   assistant chunks + window replaces), fenced by the exact binding object
 *   and the Connection generation;
 * - `sessionFacts` — the official Session-scoped status projection read
 *   (`SessionReader.sessionStatus`) plus the `plan` projection the status
 *   surface needs, both off the exact retained binding.
 *
 * No public package export, no CLI/config/env switch, no static
 * bootstrap -> app/remote import (the aggregate reaches this module inside
 * `app/remote/**`; bootstrap receives the constructed bundle through the
 * selection composition input).
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/presentation-source
 */

import type {
  PresentationReader,
  PresentationWindowRefoldProof,
} from '../../runtime/presentation-read-port.ts'
import type { SessionReader } from '../../runtime/session-reader-port.ts'
import type { SubmissionPresentationSource } from '../submission/presentation.ts'
import { RemoteSubmissionPresentation } from './submission-presentation.ts'
import { RemoteTaskReader } from '../../runtime/remote/task-read-remote.ts'
import { CURRENT_STATUS_PROJECTION_KEYS } from '../../runtime/remote/session-reader-remote.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import { createRemoteLiveIngress, type RemoteLiveIngress } from './live-ingress.ts'
import { createRemoteChildViewSource } from './child-view.ts'
import { createRemoteSideViewSource } from './side-view.ts'
import { createRemoteTerminalProgressSource } from './terminal-progress-source.ts'
import {
  RemoteHistorySearchPort,
  type RemoteHistorySearchNamespace,
} from '../../runtime/remote/history-search-remote.ts'
import { createRemoteCommandSource, type RemoteCommandSource } from './command-source.ts'
import type { RemoteBackendRuntime } from './runtime.ts'
import type { RemoteRuntimeSource } from './semantics.ts'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IJobs } from '@deepseek-ai/dsh-api-job-controller/client'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteApplicationSources,
  RemoteTransportLifetime,
} from '../application-runtime.ts'
import type { ActionCardsPort } from '../../runtime/action-cards-port.ts'
import type { ActionCardView } from '@deepseek-ai/dsh-action-cards/types'
import type { ImageAttachmentRefLike } from '../../domain/media/types.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionPresentationEvent } from '../surface/session-presentation.ts'

/**
 * The neutral application presentation facts the Remote branch supplies to
 * the bootstrap's surface/status owners. Field shapes stay the shared
 * semantic ports — never a Client object, never an Agent-shaped wrapper.
 */
export interface RemoteApplicationSource extends RemoteApplicationSources {
  /** The ONE shared presentation reader (identity: the M3-3A adapter). */
  readonly presentationReader: PresentationReader
  /** The branch-specific command authority read (PR4 §D1): Host command +
   *  human-skill metadata behind one generation-fenced snapshot. */
  readonly commandSource: RemoteCommandSource
  /** The official pending-submissions optimistic echo source. */
  readonly submissionPresentation: SubmissionPresentationSource
  /** Subscribe the CURRENT binding's eventSource into the surface pipeline. */
  readonly liveIngress: RemoteLiveIngress
  /** The official Session-scoped status projection read (sessionStatus). */
  readonly sessionFacts: RemoteSessionFacts
  /** Official Action Cards user actions and plugin catalog reads. */
  readonly actionCards: ActionCardsPort
}

/**
 * The Session-scoped official facts the status/presentation owners read.
 * `undefined` = the session is not materialized/retained to this backend;
 * an absent FIELD means the projection/capability is unavailable for the
 * session — never a parent/main-session fallback, never a zero-filled guess.
 */
export interface RemoteSessionFacts {
  /** The semantic session-status projection read (model/preset/cwd/todos/
   * usage/context of THIS session). */
  readonly sessionStatus: SessionReader['sessionStatus']
  /** The official `plan` projection wire view of THIS session
   * (`{ active, pending }`), or undefined when the projection/session is
   * unavailable. */
  plan(sessionId: string): { readonly active: boolean; readonly pending: boolean } | undefined
  /** Official Action Cards projection view of THIS retained Session binding. */
  actionCards?(sessionId: string): ActionCardView | undefined
  /** The official `running` bit of the exact retained binding
   *  (`SessionSnapshot.running`), or undefined when no binding is retained
   *  for the session / the generation is absent. */
  running(sessionId: string): boolean | undefined
  /**
   * The §6.5 transport identity token. For a REAL Session it carries the
   * Connection generation snapshot plus the exact binding object at capture
   * time. The empty Session id is the documented sessionless sentinel: such a
   * surface has no Session binding BY DEFINITION, so its token carries the
   * generation plus an explicit sessionless kind — never an absent binding that
   * a currentness check could mistake for a normal (or missing) binding.
   * `isTransportTokenCurrent` compares the exact identity either way: a
   * Connection rollover invalidates both kinds, and a real Session additionally
   * requires the same binding object. Current Session ownership is NOT inferred
   * from this sentinel: the application facts check the SessionScope authority
   * before this transport identity.
   */
  captureTransportToken(sessionId: string): unknown
  /** Whether the captured transport token still matches the live identity. */
  isTransportTokenCurrent(sessionId: string, token: unknown): boolean
  /** The exact current official main-view retain fact of one Session (its
   *  already-retained binding is held by the `tuiMainView` owner). A generic
   *  binding kept alive by another source is NOT a view. */
  mainViewRetained(sessionId: string): boolean
  /** Whether the live Main binding is retained by `tuiMainView` and its
   *  official history is open. */
  isMainBindingOpen(sessionId: string): boolean
  /**
   * Observe the official Main binding lifecycle without retaining a Session:
   * the retain counts, Connection generation and the current
   * `binding.session` snapshot are tracked, and the listener runs on each
   * change. Never calls `sessions.retain()`.
   */
  observeMainBinding(sessionId: string, listener: () => void): () => void
  /**
   * S3-R0 read→commit proof for one window re-fold. Returns the official
   * identity (Connection generation + exact retained binding) together with the
   * requested revision ONLY while that binding's eventSource STILL reports the
   * same revision — so the fold owner can neither overwrite a newer window with
   * an older async read nor acknowledge a superseded recovery. `undefined`
   * means "not current: re-read and try again".
   */
  windowRefoldProof(sessionId: string, revision: number): PresentationWindowRefoldProof | undefined
  /** The official whole-log `sessionStats` projection value (PR4 §3.3). */
  sessionStatsProjection(sessionId: string): unknown
  /**
   * Subscribe the exact retained binding's `workingDirectory` face. The
   * callback runs from the official projection store's own notification path,
   * BEFORE the coalesced live-ingress refresh, and carries no value: read
   * `sessionStatus` only after deciding what the change means. Undefined when
   * the Session has no binding.
   */
  subscribeWorkingDirectory(sessionId: string, listener: () => void): (() => void) | undefined
  /** The exact retained binding's current `workingDirectory` face value. */
  workingDirectory(sessionId: string): string | undefined
}

/**
 * The documented empty-Session sentinel used by the application facts that
 * describe a sessionless surface. It is never an official Session id; this
 * transport-identity owner maps it to an EXPLICIT sessionless token kind instead
 * of a token whose binding merely happens to be absent.
 */
const SESSIONLESS_TRANSPORT_ID = ''

/** The explicit sessionless transport identity: the Connection generation and
 *  the sessionless sentinel kind. Current Session ownership is fenced by the
 *  separate SessionScope authority and is never inferred from this token. */
interface SessionlessTransportToken {
  readonly generation: unknown
  readonly sessionless: true
}

/** The structural binding face the projection/running reads borrow. */
interface RemotePlanBindingSource {
  binding(id: string): {
    readonly session: {
      readonly projections: {
        faceOf(key: string): {
          getSnapshot(): unknown
          subscribe(listener: () => void): () => void
        }
      }
      getSnapshot(): { readonly running: boolean; readonly openState?: string }
      subscribe(listener: () => void): () => void
    }
  } | undefined
}

/** Narrow the official `plan` projection wire view (a foreign shape reads
 *  unknown — never a guessed active/pending). */
function detachedPlan(value: unknown): { readonly active: boolean; readonly pending: boolean } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const plan = value as { readonly active?: unknown; readonly pending?: unknown }
  if (typeof plan.active !== 'boolean') return undefined
  if (plan.pending !== undefined && typeof plan.pending !== 'boolean') return undefined
  return { active: plan.active, pending: plan.pending === true }
}

/**
 * The shared Client runtime source PLUS the full official Client faces this
 * presentation bundle borrows (the exact `ISessions` binding/eventSource,
 * the official Jobs state, and the generated Remote namespaces). Both the M3
 * in-process Client runtime and the real split Client's mounted Domain object
 * satisfy it structurally — there is no proxy graph here.
 */
export interface RemotePresentationClientSource extends RemoteRuntimeSource {
  readonly sessions: ISessions
  readonly jobs: IJobs
  readonly remote: ClientRemote
}

/**
 * Convert the neutral full reference into the official `ImageAttachmentRef`
 * the Client Session face declares. `attachmentId` is the ONLY branded field
 * and the brand is compile-time-only: the exact opaque id (and every optional
 * metadata field) is passed through unchanged. This is an explicit typed
 * boundary assertion — never a reconstruction, never a partial object, never a
 * `never` cast that hides a real signature/wire mismatch.
 */
function officialAttachmentRef(attachment: ImageAttachmentRefLike): ImageAttachmentRef {
  return attachment as ImageAttachmentRef
}

/**
 * Assemble the Remote application presentation source from the ONE shared
 * Client runtime source (the M3-1 Client runtime or the real split Client's
 * mounted official Domains). Every member reuses a face that source already
 * owns: `semantics.presentationReader` by identity, its
 * `sessions`/`connection.generation` for the official projection/echo reads,
 * and the eventSource borrow for the live ingress. Constructing this bundle
 * installs exactly ONE watch — the ingress factory's process-lifetime
 * Connection-generation listener, whose lifetime is this bundle and the Client
 * context the generation source belongs to (there is no separate disposer for
 * it; see `live-ingress.ts`) — and no other subscription. The per-session
 * ingress subscription is created lazily by the bootstrap and disposed through
 * its own handle.
 */
export function createRemotePresentationSource(
  client: RemotePresentationClientSource,
  backendRuntime: RemoteBackendRuntime,
): RemoteApplicationSource {
  const sessions = client.sessions
  const generation = client.connection.generation as RemoteConnectionGenerationSource
  const sessionReader = backendRuntime.semantics.sessionReader
  const planSource = sessions as RemotePlanBindingSource
  // The ONE shared live-ingress factory, referenced by both the main-surface
  // bundle member and the child-view source (never a second instance). It
  // follows the status keys PLUS the official `inbox` projection: another
  // Client's queued/steering occurrence is Host-owned pending input whose
  // projection value must re-join the pending pane after it lands (the durable
  // event and the projection value travel on different streams, so the event
  // alone cannot order the read). `inbox` stays OUT of the status-key contract:
  // `CURRENT_STATUS_PROJECTION_KEYS` remains exactly what `sessionStatus` reads.
  const liveIngress = createRemoteLiveIngress(sessions, generation, [...CURRENT_STATUS_PROJECTION_KEYS, 'inbox', 'actionCards'])
  // The ONE semantic Task read over the SAME Client faces. It retains the root
  // Job roster watch for the session it last read.
  const taskReader = new RemoteTaskReader(sessions, client.jobs, generation)
  return {
    presentationReader: backendRuntime.semantics.presentationReader,
    // The private Host accepted-history read: the SAME mounted namespace and
    // Connection generation this bundle already owns. A missing optional
    // namespace is the adapter's typed `service-missing`, never a second mount.
    historySearch: new RemoteHistorySearchPort(
      () => (client.remote as unknown as { readonly piTuiHistorySearch?: RemoteHistorySearchNamespace })
        .piTuiHistorySearch,
      generation,
    ),
    // PR4 §D1: the branch-specific command authority read, assembled from the
    // SAME wire face (the generated commands namespace + the ONE Connection
    // generation) — never a second graph.
    commandSource: createRemoteCommandSource({
      // The generated commands namespace exists because the Client runtime
      // mounted its /remote contribution; the structural source face is the
      // same one remote-official-contract.test.ts proves.
      authority: client.remote,
      generation,
      // §16: the SAME shared sessions service is the exact-binding fence
      // source (a same-id release/re-retain invalidates a settled read).
      bindings: sessions,
    }),
    submissionPresentation: new RemoteSubmissionPresentation(sessions, generation),
    // R2 §7.1: the ONE Host evidence stream, over the SAME wire faces and the
    // SAME retained-binding accessor every other Remote read borrows.
    terminalProgress: createRemoteTerminalProgressSource({
      remote: client.remote,
      generation,
      binding: sessionId => sessions.binding(sessionId as never) as object | undefined,
    }),
    liveIngress,
    actionCards: {
      async act(sessionId, cardId, verb, payload) {
        const result = await client.remote.actionCards.act(sessionId as never, cardId, verb, payload)
        return result.ok ? result.value : undefined
      },
      async describePlugin(sessionId, cardId) {
        const result = await client.remote.pluginRecommendations.describe(sessionId as never, cardId)
        return result.ok ? result.value : undefined
      },
    },
    sessionFacts: {
      sessionStatus: sessionId => sessionReader.sessionStatus(sessionId),
      plan(sessionId: string) {
        if (generation.getSnapshot() === undefined) return undefined
        const binding = planSource.binding(sessionId)
        if (binding === undefined) return undefined
        return detachedPlan(binding.session.projections.faceOf('plan').getSnapshot())
      },
      actionCards(sessionId: string) {
        if (generation.getSnapshot() === undefined) return undefined
        const binding = planSource.binding(sessionId)
        if (binding === undefined) return undefined
        const value = binding.session.projections.faceOf('actionCards').getSnapshot()
        if (typeof value !== 'object' || value === null) return undefined
        const view = value as { readonly proposals?: unknown; readonly decisions?: unknown }
        if (typeof view.proposals !== 'object' || view.proposals === null
          || typeof view.decisions !== 'object' || view.decisions === null) return undefined
        return value as ActionCardView
      },
      running(sessionId: string) {
        if (generation.getSnapshot() === undefined) return undefined
        const captured = generation.getSnapshot()
        const binding = planSource.binding(sessionId)
        if (binding === undefined) return undefined
        const running = binding.session.getSnapshot().running
        if (!Object.is(captured, generation.getSnapshot())) return undefined
        return running
      },
      captureTransportToken: (sessionId: string): unknown => sessionId === SESSIONLESS_TRANSPORT_ID
        // A sessionless surface is a REAL identity state: no Session is bound
        // by definition. The explicit kind keeps "nothing is bound" distinct
        // from a real Session whose binding is currently missing.
        ? { generation: generation.getSnapshot(), sessionless: true } satisfies SessionlessTransportToken
        : {
            generation: generation.getSnapshot(),
            binding: sessions.binding(sessionId as never) as object | undefined,
          },
      sessionStatsProjection(sessionId: string): unknown {
        if (generation.getSnapshot() === undefined) return undefined
        const binding = planSource.binding(sessionId)
        if (binding === undefined) return undefined
        return binding.session.projections.faceOf('sessionStats').getSnapshot()
      },
      isTransportTokenCurrent(sessionId: string, token: unknown): boolean {
        const captured = token as (RemoteTransportLifetime & { readonly sessionless?: unknown }) | undefined
        if (captured === undefined || typeof captured !== 'object') return false
        // The Connection generation fences BOTH identity kinds. A missing
        // generation is never a current transport.
        if (captured.generation === undefined) return false
        if (!Object.is(captured.generation, generation.getSnapshot())) return false
        if (captured.sessionless === true) {
          // The sessionless kind proves the transport generation and the
          // sentinel identity. It does NOT prove current Surface Session
          // ownership: the application facts check the SessionScope authority
          // first and refuse a captured sessionless scope once a subject
          // appears.
          return sessionId === SESSIONLESS_TRANSPORT_ID
        }
        // A REAL Session identity requires the exact binding object; a missing
        // binding is NOT a current transport (the pre-fix fallback).
        if (captured.binding === undefined) return false
        return sessions.binding(sessionId as never) === captured.binding
      },
      mainViewRetained(sessionId: string): boolean {
        // The EXACT current main-view retain fact: a binding kept alive by
        // another source (operation/child) is not a view, and a released
        // main-view reference is not a view either.
        if (sessions.binding(sessionId as never) === undefined) return false
        return (sessions.retainInfo(sessionId as never).getSnapshot().retainedBy.tuiMainView ?? 0) > 0
      },
      isMainBindingOpen(sessionId: string): boolean {
        if (generation.getSnapshot() === undefined) return false
        if ((sessions.retainInfo(sessionId as never).getSnapshot().retainedBy.tuiMainView ?? 0) <= 0) return false
        return planSource.binding(sessionId)?.session.getSnapshot().openState === 'open'
      },
      observeMainBinding(sessionId: string, listener: () => void): () => void {
        type Binding = NonNullable<ReturnType<RemotePlanBindingSource['binding']>>
        let tracked: Binding | undefined
        let offBinding: (() => void) | undefined
        let disposed = false
        const sync = (): void => {
          if (disposed) return
          const binding = planSource.binding(sessionId)
          if (binding !== tracked) {
            offBinding?.()
            offBinding = undefined
            tracked = binding
            if (binding !== undefined) offBinding = binding.session.subscribe(listener)
          }
          listener()
        }
        const offRetain = sessions.retainInfo(sessionId as never).subscribe(sync)
        const offGeneration = generation.subscribe(sync)
        sync()
        return () => {
          if (disposed) return
          disposed = true
          offRetain()
          offGeneration()
          offBinding?.()
          offBinding = undefined
          tracked = undefined
        }
      },
      subscribeWorkingDirectory(sessionId: string, listener: () => void): (() => void) | undefined {
        const binding = planSource.binding(sessionId)
        if (binding === undefined) return undefined
        return binding.session.projections.faceOf('workingDirectory').subscribe(listener)
      },
      workingDirectory(sessionId: string): string | undefined {
        const binding = planSource.binding(sessionId)
        if (binding === undefined) return undefined
        const value = binding.session.projections.faceOf('workingDirectory').getSnapshot()
        return typeof value === 'string' && value !== '' ? value : undefined
      },
      windowRefoldProof(sessionId: string, revision: number): PresentationWindowRefoldProof | undefined {
        const current = generation.getSnapshot()
        if (current === undefined) return undefined
        const binding = sessions.binding(sessionId as never)
        if (binding === undefined) return undefined
        const window = (binding as { readonly eventSource?: { getSnapshot(): { readonly revision: number } } }).eventSource
        if (window?.getSnapshot().revision !== revision) return undefined
        return { generation: current, binding, revision }
      },
    },
    // M3-5 PR2 Step 1/2: the ONE semantic Task read (descendant catalog + root
    // Job roster) plus the official Client model's roster/activity reads and
    // invalidation subscriptions. The reader owns its retained root `watchRows`
    // lease; the two subscriptions are plain observable hints whose
    // authoritative answer is always the next semantic read.
    task: {
      readDescendants: (parentSessionId, signal) => taskReader.readDescendants(parentSessionId, signal),
      jobs: sessionId => client.jobs.state.getSnapshot().rows[sessionId] ?? [],
      // The commit-time activity read: the official Session-LIST fact, never a
      // borrowed binding (the listing retains no descendant).
      activityOf: childSessionId => {
        const byId = sessions.list.getSnapshot().byId as Readonly<
          Record<string, { readonly running: boolean } | undefined>
        >
        const entry = byId[childSessionId]
        return entry === undefined ? undefined : entry.running ? 'running' : 'inactive'
      },
      subscribeJobs: listener => client.jobs.state.subscribe(listener),
      subscribeSessions: listener => sessions.list.subscribe(listener),
      // The reader owns the retained root roster watch: release it through this
      // owner before the Client Context goes away.
      dispose: () => taskReader.dispose(),
    },
    // M3-5 PR2 Step 4/5: the child viewer's exact retained generation, hydrated
    // through the SAME presentation reader and live ingress (no child-specific
    // transport).
    childView: createRemoteChildViewSource<SessionPresentationEvent>({
      sessions,
      reader: backendRuntime.semantics.presentationReader,
      liveIngress,
      // S3-R0: the child re-fold fences its async read against the official
      // Connection generation (a transport rollover invalidates a pending child
      // read exactly like it invalidates the main one).
      generation,
      childCwd: sessionId => {
        const cwd = sessionReader.sessionStatus(sessionId)?.cwd
        return typeof cwd === 'string' ? cwd : ''
      },
      asEvent: event => event as unknown as SessionPresentationEvent,
    }),
    // PR2: the side conversation's companion reference, hydrated through the
    // SAME reader and live ingress as every other Remote surface.
    sideView: createRemoteSideViewSource<SessionPresentationEvent>({
      sessions,
      reader: backendRuntime.semantics.presentationReader,
      liveIngress,
      generation,
      sideCwd: sessionId => {
        const cwd = sessionReader.sessionStatus(sessionId)?.cwd
        return typeof cwd === 'string' ? cwd : ''
      },
      asEvent: event => event as unknown as SessionPresentationEvent,
    }),
    // M3-5 PR2 Step 9: the durable image read of the OWNING presentation's
    // retained Session. `expectedLifetime` is REQUIRED and carries the EXACT binding
    // the presentation was created with. The PRE-dispatch fence compares the BINDING
    // IDENTITY only: a same-binding Connection generation rollover is the official
    // ADOPTION (the retained binding survives a rollover — see `RemoteLiveIngress`),
    // while a DIFFERENT binding, a MISSING binding or a malformed/missing lifetime
    // retires the presentation and fails closed BEFORE any Session is touched. The
    // read's own Connection generation + binding identity are then re-checked before
    // the bytes are committed, so bytes obtained across a rollover are still dropped.
    // No cold retain, no Host attachment access.
    attachments: {
      async readDurableImage(
        sessionId: string,
        attachment: ImageAttachmentRefLike,
        expectedLifetime: RemoteTransportLifetime,
      ): Promise<{ ref: unknown; data: Uint8Array }> {
        const capturedGeneration = generation.getSnapshot()
        if (capturedGeneration === undefined) {
          throw new Error(`the Remote connection is not ready to read an attachment of ${sessionId}`)
        }
        if (expectedLifetime === undefined || typeof expectedLifetime !== 'object') {
          throw new Error(`the attachment read of ${sessionId} carries no presentation lifetime`)
        }
        const binding = sessions.binding(sessionId as never)
        if (binding === undefined) {
          throw new Error(`no retained Session binding for ${sessionId}`)
        }
        if (binding !== expectedLifetime.binding) {
          throw new Error(`the presentation's Session binding for ${sessionId} is retired`)
        }
        const result = await binding.session.readAttachment(officialAttachmentRef(attachment))
        if (!Object.is(capturedGeneration, generation.getSnapshot())
          || sessions.binding(sessionId as never) !== binding) {
          throw new Error(`the Session binding for ${sessionId} changed while the attachment was read`)
        }
        if (!result.ok) throw result.error
        return { ref: result.value.attachment, data: result.value.data }
      },
    },
  }
}
