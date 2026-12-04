/**
 * Client-only pre-connection bootstrap for the M4-B1/B2-S process entries.
 *
 * The official Client runtime requires an explicit Host carrier; M4-B1 owns
 * the authenticated cross-process transport in `local-transport.ts`. This
 * module owns two precise modes on the caller's ONE Client Context:
 *
 * - `qualification` (the default, frozen B1 contract): mount only the A0
 *   Client-local subtree (TUI startup facts, extension host, first-party
 *   builtins) and project the official Connection state into a status
 *   snapshot. No official Client domains and no physical surface.
 * - `surface` (the internal M4-B2-S real Client): mount exactly one official
 *   Client Domain graph (the shared `mountRemoteClientDomains`), the one
 *   Client UI subtree, the one split-Client application runtime (Backend +
 *   owners + presentation), then the one real PiTui runner through the
 *   process composition root's lazy `mountRunner` callback. It never creates
 *   a Host handle, never fabricates a Host service, never copies connection
 *   state into a long-lived flag, and never calls a Host shutdown.
 *
 * The surface mode's disposal order is one reverse chain: runner surface
 * (TUI + owned `tuiMainView` + session retirement + the selected Remote
 * adapters), Client UI subtree, the memoized application transport disposer
 * (presentation/backend/domains), the borrowed official transport, then the
 * Client root. `LocalClientHandle.dispose()` is the ONE Client coordinator;
 * the runner's own earlier `selected.disposeTransport()` is the same memoized
 * release, never a second unmount.
 *
 * @module app/remote-process/client-bootstrap
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../extensions.ts'
import { createInputMemoryRecall } from '../../client/history/memory-recall.ts'
import type { RemoteApplicationOverride, RemotePromptPresenceCapability } from '../application-runtime.ts'
import { Config as TuiConfigSchema } from '../config/schema.ts'
import {
  createSessionAllocationClient,
  type SessionAllocationClientOptions,
} from '../remote/session-allocation.ts'
import {
  createRemoteApplicationRuntimeFromClient,
  type SplitRemoteApplicationRuntime,
} from '../remote/application-runtime.ts'
import {
  mountRemoteClientDomainPrerequisites,
  type MountedRemoteClientDomainPrerequisites,
  type MountedRemoteClientDomains,
} from '../remote/client-runtime.ts'
import { createRemoteClientUiRuntime, type RemoteClientUiRuntime } from '../remote/client-ui-runtime.ts'
import { mergeCause } from '../remote/dispose-cause.ts'
import type { RemoteBackendFetch } from '../remote/runtime.ts'
import type { RemotePromptSerializer } from '../../runtime/remote/session-writer-remote.ts'
import type { HostDirectoryBrowseOutcome } from '../../runtime/host-directory-browse-port.ts'
import type { WorkspaceFactsFrame } from '../../runtime/session-workspace-facts-port.ts'
import { RemotePromptSerializerProduction } from '../../runtime/remote/prompt-serializer-remote.ts'
import { createRemoteSessionBrowserStatus } from '../../runtime/remote/session-workspace-facts-remote.ts'
import { createDiag } from '../../runtime/process/diagnostics.ts'
import { WorkspaceArchiveObservation } from '../session/workspace-archive-observation.ts'
import { SessionBrowserViewOwner } from '../command/session-browser-view-owner.ts'
import type { RemoteSessionAddedSummary } from '../../runtime/remote/session-workspace-facts-remote.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import type { CliSessionLaunchIntent } from '../../startup.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { LocalInstanceRecord } from './local-discovery.ts'
import type { HostShellPathLiteralDialect } from '../../runtime/host-shell-completion-port.ts'
import type { LocalClientTransport } from './local-transport.ts'
import type { ProfileDaemonAdmin } from './local-profile-daemon-admin.ts'
import type { SplitClientInteractionDeliveryOwner } from './client-interaction-delivery.ts'
import {
  parseHistoryBlankDirectoryRecallRequest,
  parseHistoryReadTextRequest,
  parseHistorySessionRecallRequest,
  parseHistorySearchRequest,
} from '../../runtime/remote/pi-tui-history-search-contract.ts'

export type {
  MountedRemoteClientDomainPrerequisites,
  MountedRemoteClientDomains,
} from '../remote/client-runtime.ts'

/** Client-local startup facts handed to the pre-connection subtree. */
export interface LocalClientStartupFacts {
  readonly sessionId?: string
  readonly presetId?: string
  /**
   * The public CLI Session launch intent (M6-2A), forwarded single-path into
   * the Client-local `tuiStartup` so the existing `bootstrap.ts` runner resolves
   * browse/lookup/continue against the official Host roster. Mutually exclusive
   * with `sessionId` (the internal exact channel).
   */
  readonly sessionLaunch?: CliSessionLaunchIntent
  /** True ONLY for a real Client reexec child restoring the confirmed exact
   *  Session; selects the private handoff transfer in the lifecycle open. */
  readonly handoffRestore?: true
}

/** The authenticated Host facts projected into Client status. The schema
 *  discriminates the ONE kernel identity material; no field is borrowed from
 *  the other platform's representation. */
interface LocalClientHostFactsShared {
  readonly schema: 1 | 2 | 3
  readonly scopeId: string
  readonly instanceId: string
  readonly hostPid: number
  readonly origin: string
  readonly protocol: string
  readonly bundleVersion: string
  readonly dshVersion: string
  readonly buildId: string
}

export type LocalClientHostFacts =
  | (LocalClientHostFactsShared & { readonly schema: 1; readonly hostStarttime: string })
  | (LocalClientHostFactsShared & { readonly schema: 2; readonly hostKernelIdentity: import('../../runtime/native-process/identity.ts').DarwinKernelProcessIdentity })
  | (LocalClientHostFactsShared & { readonly schema: 3; readonly hostKernelIdentity: import('../../runtime/native-process/identity.ts').Win32KernelProcessIdentity })

/** A status snapshot built from the official Connection at call time. */
export interface LocalClientStatus {
  readonly processRole: 'client'
  readonly pid: number
  readonly processStartIdentity?: string
  readonly phase: 'client-local-ready'
  readonly transport: 'not-connected' | 'connecting' | 'connected' | 'disconnected'
  /**
   * Whether the TUI SessionRuntime currently holds the official
   * `tuiMainView` reference of a Session. Derived at call time from the
   * official `sessions.retainInfo` source — not from the Domain mount, not
   * from a launch `--session` intent, not from an optimistic flag.
   */
  readonly sessionOpen: boolean
  /** The Session whose `tuiMainView` reference is held (when open). */
  readonly openSessionId?: string
  /**
   * Whether the ONE physical PiTui surface is mounted. A sessionless surface
   * is legitimately `true` with `sessionOpen: false`; the two facts are never
   * merged into one `ready`.
   */
  readonly surfaceMounted: boolean
  /**
   * The current surface revision identity (qualification observation only).
   * A replacement creates a NEW number; it never grants Host authority.
   */
  readonly surfaceRevision?: number
  /** The mounted runner fiber's UID for the current revision. */
  readonly surfaceFiberUid?: number
  readonly fiberOwner: 'client-root'
  readonly rootFiberUid?: number
  readonly extensionService: { readonly present: true }
  readonly startupFacts: { readonly sessionId?: string; readonly presetId?: string; readonly sessionLaunch?: CliSessionLaunchIntent }
  readonly host?: LocalClientHostFacts
  readonly generationId?: number
  readonly hostHome?: string
  /** Active lazy WebSocket wrappers; one while connected. */
  readonly activeWrappers?: number
  /** Physical mux sockets still owned; one while connected. */
  readonly liveSockets?: number
  /**
   * Surface-mode owner inventory: one entry per official Client service the
   * split Client composition owns (0 after release). This is the composition's
   * real owner count, not a per-feature guess.
   */
  readonly owners?: Readonly<Record<'typert' | 'connection' | 'remote' | 'fileUpload' | 'sessions' | 'jobs', number>>
  /** The official Client Session-list arrival phase while the Domains are live. */
  readonly sessionsListPhase?: 'pending' | 'ready'
  /** Mounted private pi-tui Remote namespaces (2 while the Domains are live). */
  readonly privateNamespaces?: number
}

/** The ONE mounted split-Client TUI runner. */
export interface MountedLocalClientRunner {
  /** Resolves when the physical surface mounted; rejects on startup failure. */
  readonly ready: Promise<void>
  /** Resolves with the first exit code; a startup wait must not hang on it. */
  readonly stopped: Promise<number>
  /** Dispose the runner fiber (surface + session retirement + adapters). */
  dispose(): Promise<void>
  /** The runner fiber's Cordis UID (qualification observation only). */
  readonly fiberUid?: number
}

/** The inputs the process composition root's lazy runner mount receives. */
export interface LocalClientRunnerMountInput {
  /** The SAME Client Context the B1 transport and Domain graph live on. */
  readonly context: Context
  /** The Client-local TUI configuration (schema defaults + startup facts). */
  readonly config: ReturnType<typeof TuiConfigSchema>
  /** The pre-built Remote selection the runner adopts by identity. */
  readonly override: RemoteApplicationOverride
  /**
   * Which physical Surface mount this runner is: the first mount of the OS
   * Client or a same-process HMR replacement. The compatible-cross-build
   * notice is projected only from the initial mount; the runner itself owns
   * no "already shown" latch.
   */
  readonly mountKind: 'initial' | 'hmr'
}

/** The Client composition inputs that are not startup facts. */
export interface LocalClientComposition {
  /** Official transport installed on this same Client Context. */
  readonly transport?: LocalClientTransport
  /** Authenticated Host identity the transport was verified against. */
  readonly host?: LocalInstanceRecord
  /**
   * Internal mode selector: the frozen B1 `qualification` default (JSONL
   * stdin/stdout control, no Client domains, no surface) or the split
   * Client's `surface` mode. There is no public CLI/config selector.
   */
  readonly mode?: 'qualification' | 'surface'
  /** Installed DSH anchor; REQUIRED in surface mode (official module source). */
  readonly dshAnchor?: string
  /**
   * Surface mode: the ONE root official Client Domain graph mounted before the
   * Gateway's first generation. Every surface revision borrows it; an HMR
   * replacement never remounts the Session resolver or the root delivery.
   */
  readonly domains?: MountedRemoteClientDomains
  /**
   * Surface mode: the ONE root interaction delivery owner registered before
   * the official event pump starts. Every revision attaches its two providers
   * to it; an HMR replacement re-attaches without duplicating `$on`.
   */
  readonly interactionDelivery?: SplitClientInteractionDeliveryOwner
  /** The SAME B1 authenticated Cookie fetch; REQUIRED in surface mode. */
  readonly authenticatedFetch?: RemoteBackendFetch
  /**
   * The lazy runner mount supplied by the process composition root AFTER the
   * official `PluginPackages` resolution is live. It performs the ONE allowed
   * dynamic import of `app/bootstrap.ts` and mounts the runner fiber; it must
   * not construct a second Context/transport/Domain/surface.
   */
  readonly mountRunner?: (input: LocalClientRunnerMountInput) => Promise<MountedLocalClientRunner>
  /**
   * Split-Client only: the process-owned official Loader and `PluginPackages`
   * table plus the `file:` URL of this Client module. The Client UI subtree
   * uses them to mount external PiTui `./tui` packages on the SAME Context.
   * Never crossed over the wire and never a second Loader/resolver.
   */
  readonly clientExtensions?: {
    readonly loader: import('@deepseek-ai/cordis-plugin-loader').Loader
    readonly pluginPackages: import('../client-extensions/discovery.ts').CurrentClientPackageLookup
    readonly parentURL: string
  }
  /**
   * M6 UX PR2: the ONE process-local daemon administration capability built by
   * the real Client entry from its officially verified Profile facts. It is
   * only a value borrowed through this composition: the entry owns it, the
   * mounted runner consumes it (Settings follow-up install and the final exit
   * root's confirmed whole-Host stop), and an HMR/remount re-borrows the SAME
   * port instead of constructing a second lifecycle owner. Absent on every
   * composition that cannot prove the official local Profile identity.
   */
  readonly profileDaemonAdmin?: ProfileDaemonAdmin
  /**
   * Surface-mode qualification telemetry: one structured status record on every
   * change of the observable tuple (transport, generation, `tuiMainView`
   * ownership, open Session id). The Client entry routes it to its private
   * JSONL file; there is no global emitter and no publication on the tty.
   */
  readonly onStatus?: (status: LocalClientStatus) => void
  /**
   * Surface-mode qualification records that are NOT a status change (the T34
   * admission-stop notification, the T36 private-RPC proof). Routed to the same
   * private sink; production never emits them.
   */
  readonly onQualification?: (record: Record<string, unknown>) => void
  /** Client diagnostics sink for detached qualification work. */
  readonly diag?: Diag
  /**
   * Surface-mode startup cancellation. A process stop closes this signal; every
   * in-flight mount/readiness wait observes it and the ONE startup chain
   * unwinds what it created before the caller disposes the transport/root.
   */
  readonly signal?: AbortSignal
}

/** A live Client composition with its own disposal owner. */
export interface LocalClientHandle {
  /** Fresh snapshot from the official Connection on every read. */
  readonly status: LocalClientStatus
  /**
   * Qualification-only same-process surface replacement: retire the current
   * revision (runner -> UI -> memoized application/Domains) and mount a fresh
   * one on the SAME Client Context/transport. Never touches the Host. The
   * caller (local-client-entry's qualification signal path) owns the process
   * exit on failure; this method is not a public root export.
   */
  replaceSurfaceForQualification(): Promise<void>
  /**
   * One-shot Client-handoff restore proof. A Session-bearing handoff succeeds
   * only when the CURRENT official `tuiMainView` generation holds that exact
   * Session and its official history `openState` is `'open'`; a sessionless
   * handoff succeeds only with a mounted sessionless surface on the connected
   * transport. It creates no Session, retains no reference and never becomes a
   * second Session truth source. Bounded; used once before `handoff-restored`.
   */
  awaitHandoffOpen(sessionId?: string, signal?: AbortSignal): Promise<HandoffRestoreProof>
  /** Whether this Client root still holds a real (retained-reference-bound)
   *  main-surface claim for the exact Session. */
  hasMainSurfaceClaim(sessionId: string): boolean
  /** Keep the Session's real claims across an accepted Client reexec parent
   *  teardown. Returns false when no bound claim exists (the request must be
   *  refused instead of promising a transfer that cannot complete). */
  holdSessionForHandoff(sessionId: string): boolean
  /**
   * Dispose the Client composition, then the official Client transport, then
   * the Client root. The caller still owns the process seat.
   */
  dispose(): Promise<void>
}

/** The ONE split-Client Host shell dialect projection: the AUTHENTICATED Host
 *  publication schema decides the Host shell's literal grammar. Schema 3 is the
 *  Windows Host (PowerShell); schema 1/2 keep the POSIX Bash grammar. The Client
 *  OS never participates, and a missing authenticated publication has no
 *  dialect at all. */
export function hostShellPathLiteralDialectOf(host: Pick<LocalInstanceRecord, 'schema'>): HostShellPathLiteralDialect {
  return host.schema === 3 ? 'powershell' : 'bash'
}

/** Project the authenticated record without the profile path. */
function hostFacts(record: LocalInstanceRecord): LocalClientHostFacts {
  const shared = {
    schema: record.schema,
    scopeId: record.scopeId,
    instanceId: record.instanceId,
    hostPid: record.hostPid,
    origin: record.origin,
    protocol: record.protocol,
    bundleVersion: record.bundleVersion,
    dshVersion: record.dshVersion,
    buildId: record.buildId,
  }
  return record.schema === 1
    ? { ...shared, schema: 1, hostStarttime: record.hostStarttime }
    : record.schema === 2
      ? { ...shared, schema: 2, hostKernelIdentity: record.hostKernelIdentity }
      : { ...shared, schema: 3, hostKernelIdentity: record.hostKernelIdentity }
}

/** The exact Host startup facts object (never the Host-only readiness seam). */
function startupFactsOf(
  startup: LocalClientStartupFacts,
  includeLaunch = true,
): {
  readonly sessionId?: string
  readonly presetId?: string
  readonly sessionLaunch?: CliSessionLaunchIntent
  readonly handoffRestore?: true
} {
  return {
    ...(startup.sessionId === undefined ? {} : { sessionId: startup.sessionId }),
    ...(startup.presetId === undefined ? {} : { presetId: startup.presetId }),
    // The reexec transfer is consumed by the FIRST revision only: a same-PID
    // qualification revision is an ordinary re-open with its own reservation.
    ...(includeLaunch && startup.handoffRestore === true ? { handoffRestore: true as const } : {}),
    // The public launch intent is consumed by the FIRST revision only: an HMR
    // re-mount passes `includeLaunch: false` so an already-resolved lookup / `-c`
    // never re-runs and cannot open a second Session.
    ...(includeLaunch && startup.sessionLaunch !== undefined ? { sessionLaunch: startup.sessionLaunch } : {}),
  }
}

/**
 * Qualification-only assembly hold: pause ONE startup stage until a barrier
 * file is released OR the caller aborts the startup. It is the deterministic
 * seam for the "stop during Domain readiness / Surface mount" tests; production
 * never sets `SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY`.
 */
async function waitForAssemblyHold(
  stage: 'domain' | 'surface',
  signal: AbortSignal | undefined,
  onHold: ((record: Record<string, unknown>) => void) | undefined,
  envName = 'SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY',
): Promise<void> {
  const spec = process.env[envName]
  if (spec === undefined || spec === '') return
  const [name, path] = spec.split('@')
  if (name !== stage || path === undefined || path === '') return
  onHold?.({ op: 'assembly-hold', stage, barrier: path })
  const deadline = Date.now() + 60_000
  while (!existsSync(path)) {
    signal?.throwIfAborted()
    if (Date.now() > deadline) {
      throw new Error(`local client entry: the ${stage} assembly barrier was not released`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  signal?.throwIfAborted()
}

/** A never-resolving promise that rejects on abort, plus its listener cleanup. */
function abortable(signal: AbortSignal | undefined): { promise: Promise<never>; cancel(): void } {
  let listener: (() => void) | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return
    const abort = (): void => { reject(signal.reason ?? new Error('local client entry: startup aborted')) }
    if (signal.aborted) {
      abort()
      return
    }
    listener = abort
    signal.addEventListener('abort', abort, { once: true })
  })
  return {
    promise,
    cancel: () => {
      if (listener !== undefined) signal?.removeEventListener('abort', listener)
    },
  }
}

/** Wait for the qualification barrier file; a bounded wait, never a timer. */
async function waitForQualificationBarrier(path: string): Promise<void> {
  const deadline = Date.now() + 60_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`local client entry: the qualification barrier was not released: ${path}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** Throw the collected disposal errors with the first one primary. */
function throwDisposalErrors(errors: readonly unknown[], label: string): void {
  if (errors.length === 0) return
  const primary = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]))
  for (const secondary of errors.slice(1)) mergeCause(primary, secondary)
  throw Object.assign(primary, { cleanupFailed: true })
}

/**
 * The ONE serial surface-revision task slot. Revision mounts and the final
 * Client disposal chain through it, so an HMR replacement can never overlap
 * another replacement, a stop, or the root release. A failed task settles the
 * slot and the next task still runs (the caller owns the failure decision).
 */
export class SurfaceRevisionTasks {
  private tail: Promise<void> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => {}, () => {})
    return run
  }

  /** Resolve after every task queued SO FAR has settled. */
  drain(): Promise<void> {
    return this.tail
  }
}

/** One mounted surface revision: the complete graph one runner owns. */
interface SurfaceRevision {
  readonly id: number
  ui?: RemoteClientUiRuntime
  application?: SplitRemoteApplicationRuntime
  runner?: MountedLocalClientRunner
  surfaceMounted: boolean
  statusCleanup?: () => void
}

/**
 * The live official sources ONE handoff restore proof observes. Structural so
 * the proof never becomes a second Session owner: it only reads the catalog,
 * the `tuiMainView` reference count and the already-retained binding.
 */
export interface HandoffOpenSessions<Id> {
  readonly list: {
    getSnapshot(): { readonly ids: readonly Id[] }
    subscribe(listener: () => void): () => void
  }
  retainInfo(id: Id): {
    getSnapshot(): { readonly retainedBy: { readonly tuiMainView?: number } }
    subscribe(listener: () => void): () => void
  }
  binding(id: Id): {
    readonly session: {
      getSnapshot(): { readonly openState: string }
      subscribe(listener: () => void): () => void
    }
  } | undefined
}

/** The current official `tuiMainView` Session id, derived from live sources. */
function mainViewSessionId<Id>(sessions: HandoffOpenSessions<Id>): string | undefined {
  for (const id of sessions.list.getSnapshot().ids) {
    if ((sessions.retainInfo(id).getSnapshot().retainedBy.tuiMainView ?? 0) > 0) return String(id)
  }
  return undefined
}

/** The official `tuiMainView` reference one mounted Domain graph holds. */
function openSessionIdFor(domains: MountedRemoteClientDomains): string | undefined {
  return mainViewSessionId(domains.sessions)
}

/** Borrow the CURRENT official binding of one listed Session id (no retain). */
function bindingOfListedSession<Id>(
  sessions: HandoffOpenSessions<Id>,
  sessionId: string,
): ReturnType<HandoffOpenSessions<Id>['binding']> {
  for (const id of sessions.list.getSnapshot().ids) {
    if (String(id) === sessionId) return sessions.binding(id)
  }
  return undefined
}

/** Bound on one handoff restore observation (not a business timeout). */
const HANDOFF_OPEN_TIMEOUT_MS = 30_000

export interface HandoffOpenSources<Id> {
  readonly sessions: HandoffOpenSessions<Id>
  readonly transport: {
    status(): { readonly transport: string; readonly generationId?: number }
    readonly connection: { readonly generation: { subscribe(listener: () => void): () => void } }
  }
  /** Whether the ONE physical surface of THIS Client is mounted. */
  surfaceMounted(): boolean
}

/**
 * The exact generation, Session and binding identity ONE handoff proof settled
 * on. `verify()` is the synchronous final currentness fence: it re-reads the
 * SAME live sources and refuses a rollover, a changed Session owner OR a
 * replacement binding under the same id, a no-longer open history, a
 * sessionless proof whose `tuiMainView` owner has since opened a Session, or a
 * retired physical surface. The binding is held only as an identity token for
 * this one synchronous fence; it owns no lifetime and is not a second
 * reference. Sessionless is defined by the official `tuiMainView` authority:
 * other reference sources may legitimately retain a binding without making the
 * TUI non-sessionless.
 */
export interface HandoffRestoreProof {
  readonly generationId: number
  readonly sessionId?: string
  /** The exact official binding identity settled on; absent = sessionless. */
  readonly bindingIdentity?: object
  verify(): void
}

/** Re-validate ONE settled handoff proof synchronously, before claiming success. */
function verifyHandoffRestoreProof<Id>(
  sources: HandoffOpenSources<Id>,
  generationId: number,
  sessionId: string | undefined,
  bindingIdentity: object | undefined,
): void {
  const current = sources.transport.status()
  if (current.transport !== 'connected' || current.generationId !== generationId) {
    throw new Error('local client entry: the official transport generation changed after the handoff restore proof')
  }
  if (sources.surfaceMounted() !== true) {
    throw new Error('local client entry: the handoff Client surface is no longer mounted')
  }
  const open = mainViewSessionId(sources.sessions)
  if (sessionId === undefined) {
    if (open !== undefined) {
      throw new Error('local client entry: a Session opened after the sessionless handoff restore proof')
    }
    return
  }
  if (bindingIdentity === undefined) {
    throw new Error('local client entry: the handoff restore proof has no settled Session binding')
  }
  if (open !== sessionId) {
    throw new Error('local client entry: the handoff Client no longer owns the restored Session')
  }
  const binding = bindingOfListedSession(sources.sessions, sessionId)
  if (binding === undefined || !Object.is(binding, bindingIdentity)) {
    throw new Error('local client entry: the restored Session binding changed after the handoff restore proof')
  }
  if (binding.session.getSnapshot().openState !== 'open') {
    throw new Error('local client entry: the official Session history is no longer open')
  }
}

/**
 * One-shot Client-handoff restore proof over the LIVE official sources.
 *
 * A Session-bearing handoff succeeds only when the current official
 * `tuiMainView` owner still holds that exact Session and its official history
 * state is terminal `'open'`; `cold`/`loading` keep waiting and `error` fails
 * closed. A sessionless handoff succeeds only with a mounted sessionless
 * surface on the connected transport and NEVER creates a Session. The initial
 * transport generation is captured first: a rollover invalidates the proof.
 * The observation is bounded and holds no reference and no long-lived state;
 * the returned proof must be verified synchronously immediately before the
 * final `handoff-restored` claim.
 */
export async function observeHandoffOpen<Id>(
  sources: HandoffOpenSources<Id>,
  sessionId?: string,
  signal?: AbortSignal,
): Promise<HandoffRestoreProof> {
  const initial = sources.transport.status()
  if (initial.transport !== 'connected' || initial.generationId === undefined) {
    throw new Error('local client entry: the handoff Client has no connected official transport generation')
  }
  const capturedGeneration = initial.generationId
  return await new Promise<HandoffRestoreProof>((resolve, reject) => {
    const unsubscribers: Array<() => void> = []
    let settled = false
    let retainSubscribed = false
    /** The binding generation this proof first observed; it may never change. */
    let observedBinding: object | undefined
    let sessionUnsubscribe: (() => void) | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (deadline !== undefined) clearTimeout(deadline)
      sessionUnsubscribe?.()
      sessionUnsubscribe = undefined
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
      signal?.removeEventListener('abort', onAbort)
    }
    const succeed = (): void => {
      if (settled) return
      const settledBinding = observedBinding
      if (sessionId !== undefined && settledBinding === undefined) {
        settled = true
        cleanup()
        reject(new Error('local client entry: the handoff restore proof lost its settled Session binding'))
        return
      }
      settled = true
      cleanup()
      resolve({
        generationId: capturedGeneration,
        ...(sessionId === undefined
          ? {}
          : { sessionId, bindingIdentity: settledBinding }),
        verify: () => {
          verifyHandoffRestoreProof(sources, capturedGeneration, sessionId, settledBinding)
        },
      })
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    function onAbort(): void {
      fail(new Error('local client entry: the handoff restore observation was aborted'))
    }
    const evaluate = (): void => {
      if (settled) return
      const current = sources.transport.status()
      if (current.transport !== 'connected' || current.generationId !== capturedGeneration) {
        fail(new Error('local client entry: the official transport generation changed during the handoff restore'))
        return
      }
      if (sources.surfaceMounted() !== true) {
        fail(new Error('local client entry: the handoff Client surface is not mounted'))
        return
      }
      const open = mainViewSessionId(sources.sessions)
      if (sessionId === undefined) {
        if (open !== undefined) {
          fail(new Error('local client entry: a sessionless Client handoff opened a new Session'))
          return
        }
        succeed()
        return
      }
      if (!retainSubscribed) {
        for (const id of sources.sessions.list.getSnapshot().ids) {
          if (String(id) !== sessionId) continue
          unsubscribers.push(sources.sessions.retainInfo(id).subscribe(evaluate))
          retainSubscribed = true
          break
        }
      }
      if (open === undefined) return
      if (open !== sessionId) {
        fail(new Error('local client entry: the handoff Client opened a different Session'))
        return
      }
      const binding = bindingOfListedSession(sources.sessions, sessionId)
      if (binding === undefined) return
      if (observedBinding === undefined) {
        observedBinding = binding
        sessionUnsubscribe = binding.session.subscribe(evaluate)
      } else if (!Object.is(observedBinding, binding)) {
        fail(new Error('local client entry: the handoff Session ownership changed during the restore'))
        return
      }
      const snapshot = binding.session.getSnapshot()
      if (snapshot.openState === 'open') {
        // A generation replacement between the read and this proof is not a
        // restore: refuse rather than reporting a stale binding.
        if (mainViewSessionId(sources.sessions) !== sessionId
          || !Object.is(bindingOfListedSession(sources.sessions, sessionId), observedBinding)) {
          fail(new Error('local client entry: the handoff Session ownership changed during the restore'))
          return
        }
        succeed()
        return
      }
      if (snapshot.openState === 'error') {
        fail(new Error('local client entry: the official Session history open failed'))
      }
    }
    // Attach every live source before the first evaluation so no transition
    // between the initial read and the subscriptions is lost.
    unsubscribers.push(sources.sessions.list.subscribe(evaluate))
    unsubscribers.push(sources.transport.connection.generation.subscribe(evaluate))
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    deadline = setTimeout(() => {
      fail(new Error(`local client entry: the handoff Session open did not settle within ${String(HANDOFF_OPEN_TIMEOUT_MS / 1000)}s`))
    }, HANDOFF_OPEN_TIMEOUT_MS)
    evaluate()
  })
}

/**
 * The ONE split-Client surface composition: Domain graph -> Client UI
 * subtree -> Remote application runtime -> real runner. Every stage is
 * recorded the instant it exists, so a failure at any later stage unwinds the
 * whole partial composition in reverse and the original error stays primary.
 *
 * The composition is a sequence of SURFACE REVISIONS over the SAME Client
 * Context and B1 transport. A normal Client process mounts exactly one
 * revision; the qualification-only replacement path retires the current
 * revision (runner -> Client UI -> the memoized application/Domain release)
 * and mounts a fresh one on the same Context. The host is never involved:
 * its `runProfile`, Agent, Job and service fibers stay owned by the Host
 * process.
 */
async function startSurfaceLocalClient(
  context: Context,
  startup: LocalClientStartupFacts,
  processStartIdentity: string | undefined,
  composition: LocalClientComposition,
): Promise<LocalClientHandle> {
  const { transport, host, dshAnchor, authenticatedFetch, mountRunner } = composition
  const signal = composition.signal
  if (transport === undefined || host === undefined) {
    throw new Error('local client entry: surface mode requires the official transport and the authenticated Host')
  }
  if (dshAnchor === undefined || dshAnchor === '') {
    throw new Error('local client entry: surface mode requires the installed DSH anchor')
  }
  if (authenticatedFetch === undefined) {
    throw new Error('local client entry: surface mode requires the authenticated Host fetch')
  }
  if (mountRunner === undefined) {
    throw new Error('local client entry: surface mode requires the process composition runner mount')
  }
  if (composition.domains === undefined) {
    throw new Error('local client entry: surface mode requires the mounted official Client Domain graph')
  }
  if (composition.interactionDelivery === undefined) {
    throw new Error('local client entry: surface mode requires the root interaction delivery owner')
  }
  const domains = composition.domains
  const delivery = composition.interactionDelivery
  /**
   * RBS daemon blank allocation: the ONE process-lifetime Client-root
   * occupancy adapter. It lives OUTSIDE the per-revision loop (a same-PID
   * surface revision and a transport reconnect re-borrow the SAME identity,
   * revision and exact claims); a missing generated private namespace is a
   * composition defect and fails closed — there is no shared-create fallback.
   */
  const sessionAllocationRemote = domains.remote.piTuiSessionAllocation
  if (sessionAllocationRemote === undefined) {
    throw new Error('local client entry: the Host does not provide the required piTuiSessionAllocation namespace')
  }
  const allocation = createSessionAllocationClient({
    remote: sessionAllocationRemote,
    generation: transport.connection.generation,
    ...(composition.diag === undefined ? {} : { diag: composition.diag }),
  } satisfies SessionAllocationClientOptions)
  /**
   * Feature History PR2-A/PR2-C: the ONE process-lifetime input-recall memory
   * of this Client root. It lives OUTSIDE the per-revision loop: a same-PID HMR
   * replacement re-borrows this SAME object (never a fresh mount-local one, and
   * never disposed by the revision cleanup), while a new OS process naturally
   * starts empty. It holds plain display strings plus the minimal local/Host
   * provenance of the current carrier+Session scope; no Client file, cwd,
   * durable cache or mirrored Host index.
   */
  const inputRecall = createInputMemoryRecall()

  /**
   * SB-2 (PR2): the ONE process-lifetime root status view. It lives OUTSIDE the
   * per-revision loop: an HMR replacement borrows the SAME object, while an
   * actual Client process starts a fresh view. Its only sources are the already
   * mounted official Session list, Connection generation and method-bound
   * `api-session/*` events; it performs no RPC and owns no Session state.
   */
  const browserStatusEvents = domains.remote.$on.bind(domains.remote) as unknown as {
    (event: 'api-session/status', listener: (sessionId: string, running: boolean) => void): () => void
    (event: 'api-session/added', listener: (summary: RemoteSessionAddedSummary) => void): () => void
    (event: 'api-session/removed', listener: (sessionId: string) => void): () => void
  }
  const sessionBrowserStatus = createRemoteSessionBrowserStatus({
    sessions: domains.sessions,
    connection: { generation: transport.connection.generation },
    initialGeneration: domains.initialGeneration,
    events: {
      onSessionStatus: listener => browserStatusEvents('api-session/status', listener),
      onSessionAdded: listener => browserStatusEvents('api-session/added', listener),
      onSessionRemoved: listener => browserStatusEvents('api-session/removed', listener),
    },
  })

  /**
   * SB-3: the ONE process-lifetime archive/membership observation. It lives
   * OUTSIDE the per-revision loop (an HMR replacement re-borrows the SAME
   * fact), starts before the first guarded open and is released only by the
   * whole-Client teardown. Its facts port is the official Domain graph's
   * stateless read adapter; the observation owns its own follow handle.
   */
  const sessionBrowserView = new SessionBrowserViewOwner()
  const workspaceArchiveLifetime = new AbortController()
  const archiveDiag = composition.diag ?? createDiag({ stderrLevel: 'off' })
  let workspaceArchive: WorkspaceArchiveObservation | undefined

  let currentRevision: SurfaceRevision | undefined
  let revisionSequence = 0
  let disposed = false
  const revisionTasks = new SurfaceRevisionTasks()
  const enqueueRevision = <T>(task: () => Promise<T>): Promise<T> => revisionTasks.run(task)
  const base = {
    processRole: 'client' as const,
    pid: process.pid,
    ...(processStartIdentity === undefined ? {} : { processStartIdentity }),
    phase: 'client-local-ready' as const,
    fiberOwner: 'client-root' as const,
    ...(context.fiber.uid == null ? {} : { rootFiberUid: context.fiber.uid }),
    extensionService: { present: true as const },
    startupFacts: startupFactsOf(startup),
    host: hostFacts(host),
  }
  const status = (): LocalClientStatus => {
    const observed = transport.status()
    const revision = currentRevision
    const domainsOpen = revision !== undefined
    const current = domainsOpen ? openSessionIdFor(domains) : undefined
    const privateRemote = domains.remote as unknown as {
      readonly piTuiFileReferences?: unknown
      readonly piTuiTerminalProgress?: unknown
      readonly piTuiSkills?: unknown
    } | undefined
    return {
      ...base,
      transport: observed.transport,
      sessionOpen: current !== undefined,
      ...(current === undefined ? {} : { openSessionId: current }),
      surfaceMounted: revision?.surfaceMounted === true,
      ...(revision === undefined ? {} : { surfaceRevision: revision.id }),
      ...(revision?.runner?.fiberUid === undefined ? {} : { surfaceFiberUid: revision.runner.fiberUid }),
      ...(observed.generationId === undefined ? {} : { generationId: observed.generationId }),
      ...(observed.hostHome === undefined ? {} : { hostHome: observed.hostHome }),
      activeWrappers: observed.activeWrappers,
      liveSockets: observed.liveSockets,
      owners: {
        typert: context.reflect.get('typert') === undefined ? 0 : 1,
        connection: context.reflect.get('connection') === undefined ? 0 : 1,
        remote: context.reflect.get('remote') === undefined ? 0 : 1,
        fileUpload: context.reflect.get('fileUpload') === undefined ? 0 : 1,
        sessions: context.reflect.get('sessions') === undefined ? 0 : 1,
        jobs: context.reflect.get('jobs') === undefined ? 0 : 1,
      },
      ...(domainsOpen ? { sessionsListPhase: domains.sessions.list.getSnapshot().phase } : {}),
      privateNamespaces: domainsOpen
        && privateRemote?.piTuiFileReferences !== undefined
        && privateRemote.piTuiTerminalProgress !== undefined
        && privateRemote.piTuiSkills !== undefined
        ? 3
        : 0,
    }
  }

  let lastStatusKey = ''
  const emitStatus = (): void => {
    if (composition.onStatus === undefined) return
    const current = status()
    const key = JSON.stringify([
      current.transport,
      current.generationId,
      current.sessionOpen,
      current.openSessionId,
      current.surfaceMounted,
      current.surfaceRevision,
      current.surfaceFiberUid,
    ])
    if (key === lastStatusKey) return
    lastStatusKey = key
    composition.onStatus(current)
  }

  /** Attach the revision-local official status subscriptions. */
  const subscribeRevisionStatus = (revision: SurfaceRevision): void => {
    const watched = new Map<string, () => void>()
    const watchListedSessions = (): void => {
      for (const id of domains.sessions.list.getSnapshot().ids) {
        const key = String(id)
        if (watched.has(key)) continue
        watched.set(key, domains.sessions.retainInfo(id).subscribe(emitStatus))
      }
    }
    const unsubscribeList = domains.sessions.list.subscribe(() => {
      watchListedSessions()
      emitStatus()
    })
    // The transport identity is part of the observable tuple: a physical mux
    // drop/reconnect changes the official Connection generation and must emit
    // a new record. The retained `tuiMainView` reference is re-adopted by the
    // official service; this record proves the Client observed the rollover.
    const unsubscribeGeneration = transport.connection.generation.subscribe(emitStatus)
    revision.statusCleanup = (): void => {
      unsubscribeList()
      unsubscribeGeneration()
      for (const unsubscribe of watched.values()) unsubscribe()
      watched.clear()
    }
    watchListedSessions()
  }

  /** Mount one fresh revision on the SAME Client Context/transport. */
  const mountRevision = async (kind: 'initial' | 'hmr', sessionIdOverride?: string): Promise<SurfaceRevision> => {
    signal?.throwIfAborted()
    const revision: SurfaceRevision = { id: ++revisionSequence, surfaceMounted: false }
    currentRevision = revision
    await waitForAssemblyHold('domain', signal, composition.onQualification)
    signal?.throwIfAborted()
    const revisionStartup = {
      ...startupFactsOf(startup, kind === 'initial'),
      ...(sessionIdOverride === undefined ? {} : { sessionId: sessionIdOverride }),
    }
    revision.ui = await createRemoteClientUiRuntime({
      context,
      startup: revisionStartup,
      ...(composition.clientExtensions === undefined
        ? {}
        : {
            clientExtensions: {
              ...composition.clientExtensions,
              ...(signal === undefined ? {} : { signal }),
              ...(composition.diag === undefined ? {} : { diag: composition.diag }),
            },
          }),
    })
    composition.onQualification?.({ op: 'startup-stage', stage: 'ui-mounted', revision: revision.id })
    signal?.throwIfAborted()
    // T34 qualification input: hold ONE write between its real serialization
    // and the writer's dispatch-admission check. Production never sets this
    // variable; the production serializer stays the default.
    const holdPath = process.env.SPLIT_PROCESS_CLIENT_HOLD_SERIALIZE
    let promptSerializer: RemotePromptSerializer | undefined
    if (holdPath !== undefined && holdPath !== '') {
      const production = RemotePromptSerializerProduction.overSessions(domains.sessions)
      promptSerializer = {
        preflight: message => production.preflight(message),
        async serialize(message) {
          const serialized = await production.serialize(message)
          // Qualification observation of the ONE hold point: a lane must know
          // the write really reached the serializer instead of sleeping on the
          // keystroke. Test-only — emitted only while the hold is configured.
          composition.onQualification?.({ op: 'serialize-held', revision: revision.id })
          await waitForQualificationBarrier(holdPath)
          return serialized
        },
      }
    }
    revision.application = await createRemoteApplicationRuntimeFromClient({
      domains,
      allocation,
      fetch: authenticatedFetch,
      trustedHostOrigin: host.origin,
      // The AUTHENTICATED Host publication's schema is the ONLY dialect source.
      hostShellPathLiteralDialect: hostShellPathLiteralDialectOf(host),
      clientUi: revision.ui,
      delivery,
      surfaceRevision: revision.id,
      sessionBrowserStatus,
      // SB-3: late-bound because the root observation is constructed from this
      // revision's assembled backend right after this call. No open runs
      // before that assignment.
      archiveEligibility: (sessionId: string) => workspaceArchive?.archiveState(sessionId) ?? 'unknown',
      archiveSubscribe: listener => workspaceArchive?.subscribe(listener) ?? (() => {}),
      archiveTerminal: () => workspaceArchive?.isTerminal() ?? true,
      ...(composition.onQualification === undefined ? {} : { onQualification: composition.onQualification }),
      ...(signal === undefined ? {} : { signal }),
      ...(promptSerializer === undefined ? {} : { promptSerializer }),
    })
    // SB-3: start the root archive observation BEFORE the runner can perform
    // its first guarded open. The adapter itself is a stateless read seam over
    // the root Domain graph.
    if (workspaceArchive === undefined) {
      workspaceArchive = new WorkspaceArchiveObservation({
        facts: revision.application.selected.backend.sessionWorkspaceFacts,
        signal: workspaceArchiveLifetime.signal,
        diag: archiveDiag,
      })
      workspaceArchive.start()
    }
    composition.onQualification?.({ op: 'startup-stage', stage: 'application-ready', revision: revision.id })
    // The application runtime's official PluginManager/Config ports are live:
    // activate the external PiTui packages on THIS Client revision before the
    // runner (and therefore the first physical surface) attaches. A failing
    // inventory read is logged inside the UI owner and never blocks the
    // already-composed Client surface.
    if (composition.clientExtensions !== undefined) {
      await revision.ui.activateClientExtensions({
        pluginManager: revision.application.selected.backend.pluginManager,
        config: revision.application.selected.backend.config,
      })
      composition.onQualification?.({ op: 'startup-stage', stage: 'client-extensions-ready', revision: revision.id })
      // Qualification-only: drive the official PM disable/re-enable path on
      // the REAL Client revision and record the owner's observations.
      if (process.env.SPLIT_PROCESS_CLIENT_EXTENSION_LOADER_PROBE === '1') {
        const { runClientExtensionLoaderProbe } = await import('./client-extension-loader-probe.ts')
        composition.onQualification?.(await runClientExtensionLoaderProbe({
          pluginManager: revision.application.selected.backend.pluginManager,
          ui: revision.ui,
          pluginPackages: composition.clientExtensions.pluginPackages,
          parentURL: composition.clientExtensions.parentURL,
        }))
      }
    }
    // Qualification-only: exercise the per-package extension-config port on
    // THIS revision's production application. Production never sets the env.
    if (process.env.SPLIT_PROCESS_CLIENT_EXTENSION_CONFIG_PROBE === '1') {
      const { runExtensionConfigProbe } = await import('./extension-config-probe.ts')
      composition.onQualification?.(await runExtensionConfigProbe(revision.application.selected.backend.config))
    }
    // Qualification-only: exercise the persisted extension-setting writer on
    // THIS revision's production ConfigPort with a second real Client. Production
    // never sets the env.
    if (process.env.SPLIT_PROCESS_CLIENT_PERSISTED_SETTING_PROBE === '1') {
      const { runPersistedSettingProbe } = await import('./persisted-setting-probe.ts')
      composition.onQualification?.(await runPersistedSettingProbe(
        revision.application.selected.backend.config,
        () => revision.ui?.clientExtensionObservation() ?? [],
      ))
    }
    signal?.throwIfAborted()
    // T59 qualification input: force the NEW revision's UI mount to fail after
    // the old revision was already retired. Production never sets this.
    if (kind === 'hmr' && process.env.SPLIT_PROCESS_CLIENT_HMR_FAIL === '1') {
      throw new Error('local client entry: qualification forced HMR surface mount failure')
    }
    // M6 PR-C C3: the mounted private session-view presence capability, if the
    // Host serves it. It crosses the composition seam as the ONE narrow
    // structural capability (no transport, no Cookie, no extra Remote mount —
    // the descriptor rides the existing single `PI_TUI_CLIENT_CONTRIBUTION`).
    const promptPresence = (domains.remote as unknown as {
      readonly piTuiPromptPresence?: RemotePromptPresenceCapability
    } | undefined)?.piTuiPromptPresence
    const override: RemoteApplicationOverride = {
      selected: revision.application.selected,
      presentation: revision.application.presentation,
      extensionService: revision.application.extensionService,
      // Feature History PR2-A: the SAME Client-root memory across revisions.
      inputRecall,
      // SB-2: the SAME process-lifetime root status view across revisions.
      sessionBrowserStatus,
      // SB-3: the SAME process-lifetime archive/membership observation and
      // Client-local view preference.
      ...(workspaceArchive === undefined ? {} : { workspaceArchive }),
      sessionBrowserView,
      // Client-local only: the Plugin Manager controller's committed inventory
      // callback lands on THIS revision's live mount owner. A superseded or
      // disposed revision is ignored instead of publishing stale state.
      ...(composition.clientExtensions === undefined
        ? {}
        : {
            reconcilePluginInventory: async snapshot => {
              if (currentRevision !== revision) return
              await revision.ui?.reconcileClientExtensions(snapshot)
            },
            clientExtensionObservationSource: () => currentRevision === revision
              ? revision.ui?.clientExtensionObservationSource()
              : undefined,
          }),
      // The SAME root delivery owner the revision's Remote interaction adapter
      // attaches its two providers to. The runner binds the application's ONE
      // committed-Session authority to it and the modal-safe navigation entry
      // opens the existing Sessions Workspace through it.
      interactionDelivery: delivery,
      ...(promptPresence === undefined ? {} : { promptPresence }),
      // M6 UX PR2: the SAME process-local daemon administration capability the
      // Client entry built; every surface revision re-borrows the SAME value.
      ...(composition.profileDaemonAdmin === undefined
        ? {}
        : { profileDaemonAdmin: composition.profileDaemonAdmin }),
      // M6 UX PR2 (F3): the SAME B1 transport the Client root owns. The exit
      // root releases it only on the explicit whole-Host Stop path.
      ...(composition.transport === undefined
        ? {}
        : { releaseTransport: () => composition.transport!.dispose() }),
    }
    // Schema defaults + the explicit Client-local startup facts. No fabricated
    // profile document: a preference's absence resolves to its schema default.
    const activeSessionId = sessionIdOverride ?? startup.sessionId
    const config = TuiConfigSchema({
      ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
    } as never)
    signal?.throwIfAborted()
    revision.runner = await mountRunner({ context, config, override, mountKind: kind })
    composition.onQualification?.({ op: 'startup-stage', stage: 'runner-fiber-mounted', revision: revision.id })
    // T59 mid-HMR hold: a replacement-only barrier between the new runner
    // fiber mount and its physical surface readiness. Production never sets it.
    await waitForAssemblyHold(
      'surface',
      signal,
      composition.onQualification,
      kind === 'hmr' ? 'SPLIT_PROCESS_CLIENT_HMR_HOLD' : 'SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY',
    )
    signal?.throwIfAborted()
    // Wait for the physical surface, not merely the mounted runner fiber. An
    // exit request raised during startup is CANCELLATION, never a silent hang.
    const abortReady = abortable(signal)
    try {
      await Promise.race([
        revision.runner.ready,
        revision.runner.stopped.then(code => {
          throw new Error(`local client entry: the surface startup was cancelled by exit request ${String(code)}`)
        }),
        abortReady.promise,
      ])
    } finally {
      abortReady.cancel()
    }
    // Qualification-only: drive the REAL notification seam after the surface
    // is physically ready. Production never sets this env.
    if (process.env.SPLIT_PROCESS_CLIENT_EXTENSION_LOADER_NOTICE_PROBE === '1'
      && composition.clientExtensions !== undefined) {
      const { runClientExtensionReloadNoticeProbe } = await import('./client-extension-loader-probe.ts')
      composition.onQualification?.(await runClientExtensionReloadNoticeProbe({
        pluginManager: revision.application.selected.backend.pluginManager,
        ui: revision.ui,
        pluginPackages: composition.clientExtensions.pluginPackages,
        parentURL: composition.clientExtensions.parentURL,
      }))
    }
    composition.onQualification?.({ op: 'startup-stage', stage: 'surface-ready', revision: revision.id })
    revision.surfaceMounted = true
    subscribeRevisionStatus(revision)
    emitStatus()
    return revision
  }

  /** Reverse-dispose exactly one revision: runner -> UI -> application adapters. */
  const disposeRevision = async (revision: SurfaceRevision): Promise<void> => {
    const startedAt = performance.now()
    const stage = (name: string, stageStartedAt: number): void => {
      composition.onQualification?.({ op: 'dispose-stage', stage: `revision-${name}`, revision: revision.id, durationMs: Math.round((performance.now() - stageStartedAt) * 10) / 10 })
    }
    revision.surfaceMounted = false
    emitStatus()
    revision.statusCleanup?.()
    revision.statusCleanup = undefined
    const errors: unknown[] = []
    if (revision.runner !== undefined) {
      const runnerAt = performance.now()
      try { await revision.runner.dispose() } catch (error) { errors.push(error) }
      stage('runner', runnerAt)
    }
    if (revision.ui !== undefined) {
      const uiAt = performance.now()
      try { await revision.ui.dispose() } catch (error) { errors.push(error) }
      stage('ui', uiAt)
    }
    // The runner may already have released the selected adapters; this is the
    // SAME memoized release. When the runner never mounted, this is the first
    // release. The root Domain graph and B1 transport stay root-owned.
    if (revision.application !== undefined) {
      const adaptersAt = performance.now()
      try { await revision.application.selected.disposeTransport() } catch (error) { errors.push(error) }
      stage('adapters', adaptersAt)
    }
    revision.runner = undefined
    revision.ui = undefined
    revision.application = undefined
    composition.onQualification?.({ op: 'dispose-stage', stage: 'revision-total', revision: revision.id, durationMs: Math.round((performance.now() - startedAt) * 10) / 10 })
    throwDisposalErrors(errors, 'local client surface revision')
  }

  // T36 qualification input: probe the private Host RPCs through the ALREADY
  // mounted Domain namespaces (no second private contribution). Registered
  // ONCE on the process: a revision replacement must not duplicate listeners.
  if (process.env.SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF === '1') {
    if (composition.diag === undefined) {
      throw new Error('local client entry: the private RPC qualification requires the Client diagnostics sink')
    }
    const diag = composition.diag
    process.on('SIGUSR2', () => {
      if (currentRevision === undefined) {
        composition.onQualification?.({ op: 'private-rpc-proof', error: 'no retained Session' })
        return
      }
      const target = openSessionIdFor(domains) ?? domains.sessions.list.getSnapshot().ids[0]
      if (target === undefined) {
        composition.onQualification?.({ op: 'private-rpc-proof', error: 'no retained Session' })
        return
      }
      const currentDomains = domains
      runDetached('surface private RPC proof', async () => {
        const remote = currentDomains.remote as unknown as {
          readonly piTuiFileReferences: {
            list(sessionId: string, query: string): Promise<{ readonly ok: boolean; readonly value?: { readonly kind?: unknown } }>
          }
          readonly piTuiTerminalProgress: {
            watch(sessionId: string): {
              dispose(): void
              [Symbol.asyncIterator](): AsyncIterator<{ readonly kind?: unknown }>
            }
          }
        }
        const sessionId = String(target)
        // The private Host workspace semantics, driven through the ONE
        // authenticated Client contribution (never a shadow RPC/scanner):
        //   bare     -> the official provider's order
        //   empty    -> an authoritative official [] stays empty
        //   scoped   -> the Host scanner for an explicit path scope
        //   home     -> ABSOLUTE Host paths
        type FileListAnswer = { readonly ok: boolean; readonly value?: { readonly kind?: unknown, readonly items?: readonly { readonly path?: unknown }[] } }
        /**
         * A business `ok` answer with a REAL array, or `undefined` for anything
         * else. A transport success whose business result is `unavailable` or an
         * error must never be read as "the authority answered with an empty
         * list": that is exactly the false-green this probe has to exclude.
         */
        const answerItems = (answer: FileListAnswer): readonly { readonly path?: unknown }[] | undefined =>
          answer.ok && answer.value?.kind === 'ok' && Array.isArray(answer.value.items)
            ? answer.value.items
            : undefined
        const file = await remote.piTuiFileReferences.list(sessionId, 't36notes')
        const bareItems = answerItems(file) ?? []
        const empty = await remote.piTuiFileReferences.list(sessionId, 't36-definitely-no-such-name')
        const emptyItems = answerItems(empty)
        // The retired built-bundle smoke's discriminator, migrated: the OFFICIAL
        // provider excludes `dist`, so the SAME file the scoped route finds must be
        // invisible to the official bare route.
        const officialExcludesDist = await remote.piTuiFileReferences.list(sessionId, 't36only')
        const officialExcludesDistItems = answerItems(officialExcludesDist)
        const scoped = await remote.piTuiFileReferences.list(sessionId, 'dist/t36only')
        const scopedItems = answerItems(scoped) ?? []
        const homeQuery = await remote.piTuiFileReferences.list(sessionId, '~/')
        const homeItems = answerItems(homeQuery) ?? []
        const watch = remote.piTuiTerminalProgress.watch(sessionId)
        const iterator = watch[Symbol.asyncIterator]()
        let terminalKind: unknown
        try {
          const first = await iterator.next()
          terminalKind = first.done === true ? 'ended' : first.value?.kind
        } finally {
          watch.dispose()
        }
        // WS-2: the SAME official Client Domain reads the Host Workspace
        // authority (its baseline) and the Host's own Workspace file read. The
        // record carries bounded facts only: digests, counts and predicates —
        // never a raw path.
        const digest = (value: unknown): string =>
          createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
        const wsRemote = currentDomains.remote as unknown as {
          readonly workspace?: {
            follow(signal?: AbortSignal): AsyncIterable<{
              readonly type: string
              readonly value?: {
                readonly items?: readonly {
                  readonly workspaceId?: unknown
                  readonly path?: unknown
                  readonly sessionIds?: readonly unknown[]
                }[]
              }
            }> & { dispose(): void }
          }
          readonly workspaceFiles?: {
            read(
              sessionId: string,
              path: string,
              range: { readonly offset?: number; readonly limit?: number },
            ): Promise<{ readonly ok: boolean; readonly value?: { readonly text?: unknown } }>
          }
        }
        let workspaceCount = 0
        let workspacePathDigest: string | undefined
        let workspaceMatchesClientCwd = false
        let workspaceSessionDigests: string[] = []
        let workspaceRows: { readonly pathDigest: string; readonly sessionDigests: string[] }[] = []
        if (wsRemote.workspace !== undefined) {
          const stream = wsRemote.workspace.follow()
          try {
            for await (const frame of stream) {
              if (frame.type !== 'baseline') break
              const items = frame.value?.items ?? []
              workspaceCount = items.length
              // Bounded per-Workspace facts (digests only): a multi-Client
              // proof needs to see that each Session stayed in ITS Workspace.
              workspaceRows = items.map(item => ({
                pathDigest: digest(item.path),
                sessionDigests: (item.sessionIds ?? []).map(digest),
              }))
              const member = items.find(item =>
                Array.isArray(item.sessionIds) && item.sessionIds.map(String).includes(sessionId))
              if (member !== undefined) {
                workspacePathDigest = digest(member.path)
                // The Client's launch directory reaching the Host canonical
                // Workspace path is the whole intent→authority chain.
                workspaceMatchesClientCwd = member.path === process.cwd()
                workspaceSessionDigests = (member.sessionIds ?? []).map(digest)
              }
              break
            }
          } finally {
            stream.dispose()
          }
        }
        // The Host's OWN read: a relative path resolved from the durable header
        // cwd (the Workspace). A different Workspace must not answer it.
        let workspaceMarkerText: unknown
        if (wsRemote.workspaceFiles !== undefined) {
          const marker = await wsRemote.workspaceFiles.read(sessionId, 'ws2-host-marker.txt', {})
            .catch(() => ({ ok: false as const }))
          workspaceMarkerText = marker.ok ? marker.value?.text : undefined
        }
        const listRows = currentDomains.sessions.list.getSnapshot().byId as unknown as
          Readonly<Record<string, { readonly cwd?: string } | undefined>>
        const listRow = listRows[sessionId]
        composition.onQualification?.({
          op: 'private-rpc-proof',
          sessionId,
          fileOk: file.ok === true,
          fileKind: file.ok ? file.value?.kind : undefined,
          // Bounded facts only: counts and fixed predicates, never paths or
          // user text.
          bareOfficial: bareItems.some(item => item.path === 't36notes.md'),
          bareCount: bareItems.length,
          // BOTH halves must be a real `ok` answer with a real array: a business
          // error or `unavailable` is not an empty authoritative result.
          // Bounded diagnostics: the business kind and the ok flag make a future
          // failure decidable without another run (never paths or user text).
          emptyOk: empty.ok === true,
          emptyKind: empty.ok ? empty.value?.kind : undefined,
          officialEmpty: emptyItems !== undefined && emptyItems.length === 0,
          officialExcludesDist: officialExcludesDistItems !== undefined
            && officialExcludesDistItems.length === 0,
          officialExcludesDistKind: officialExcludesDist.ok ? officialExcludesDist.value?.kind : undefined,
          scopedOk: scoped.ok === true && answerItems(scoped) !== undefined,
          // The scoped route materializes the candidate against the resolved
          // display base, so the accepted value may be scope-relative
          // (`dist/x`) or base-anchored (`/abs/.../dist/x`). The SINK is the file
          // the Host scanner reached, expressed by its path suffix.
          scopedHostScanner: scopedItems.some(item =>
            typeof item.path === 'string'
            && (item.path === 'dist/t36only-scoped.js' || item.path.endsWith('/dist/t36only-scoped.js'))),
          scopedCount: scopedItems.length,
          homeAbsolute: homeQuery.ok === true
            && homeItems.length > 0
            && homeItems.every(item => typeof item.path === 'string' && item.path.startsWith('/'))
            && homeItems.some(item => typeof item.path === 'string' && item.path.endsWith('/t36home-note.md')),
          terminalKind,
          // WS-2 Host Workspace facts (bounded): the active Session's Workspace
          // path digest, its full membership digests, whether the Client launch
          // directory IS that Host path, the Host list-row cwd digest (the
          // durable header fact) and the marker text the HOST read.
          workspaceCount,
          workspacePathDigest,
          workspaceMatchesClientCwd,
          workspaceSessionDigests,
          workspaceRows,
          workspaceListCwdDigest: listRow?.cwd === undefined ? undefined : digest(listRow.cwd),
          workspaceMarkerText,
          owners: status().owners,
          privateNamespaces: status().privateNamespaces,
        })
      }, { diag })
    })
  }
  // M5-U-A qualification input: exercise the ONE read-authority Backend port
  // (`SessionWorkspaceFactsPort`) in the REAL Client composition against the
  // REAL Host. The request is a small JSON operation file under the isolated
  // qualification work root (never a product input); the result is one
  // structured telemetry record. This is an observation seam, not a second
  // read implementation: every fact comes from the mounted Backend port.
  const readAuthorityRequestPath = process.env.SPLIT_PROCESS_CLIENT_READ_AUTHORITY_PROOF
  if (readAuthorityRequestPath !== undefined && readAuthorityRequestPath !== '') {
    const readAuthorityDiag = composition.diag
    if (readAuthorityDiag === undefined) {
      throw new Error('local client entry: the read-authority qualification requires the Client diagnostics sink')
    }
    process.on('SIGUSR2', () => {
      // Each SIGUSR2 opens ONE owned detached task: a throwing telemetry sink
      // or probe body is classified by the failure model instead of becoming an
      // unhandled rejection. The request file is read synchronously at the task
      // start, so overlapping triggers stay nonce-correlated (no serialization
      // is claimed: an overlapping read is a distinct sample, not a queued one).
      runDetached('read-authority qualification probe', async () => {
        /** Echoes the caller's correlation nonce on every record of ONE op. */
        let nonce: unknown
        const emit = (record: Record<string, unknown>): void => {
          composition.onQualification?.({
            op: 'read-authority-proof',
            ...(nonce === undefined ? {} : { nonce }),
            ...record,
          })
        }
        try {
          const request = JSON.parse(readFileSync(readAuthorityRequestPath, 'utf8')) as {
            readonly nonce?: unknown
            readonly op?: unknown
            readonly sessionId?: unknown
            readonly callId?: unknown
            readonly answers?: unknown
            readonly windowMs?: unknown
            readonly maxFrames?: unknown
            readonly path?: unknown
            readonly abort?: unknown
            readonly namespace?: unknown
            readonly mode?: unknown
          }
          nonce = request.nonce
          const backend = currentRevision?.application?.selected.backend
          if (backend === undefined) throw new Error('read-authority probe: no mounted surface revision')
          /** The REAL generated Client `settings` namespace (the same face the
           *  ConfigPort mirror consumes), as the qualification probes address it. */
          const officialSettingsFace = (): {
            describe(): Promise<{
              readonly ok: boolean
              readonly value?: { readonly namespaces?: readonly { readonly ns?: unknown; readonly revision?: unknown }[] }
            }>
            mutate(
              ns: string,
              ops: readonly { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }[],
              expectedRevision: number | undefined,
            ): Promise<{ readonly ok: boolean; readonly error?: { readonly code?: unknown; readonly message?: unknown } }>
          } | undefined => (domains.remote as unknown as {
            readonly settings?: {
              describe(): Promise<{
                readonly ok: boolean
                readonly value?: { readonly namespaces?: readonly { readonly ns?: unknown; readonly revision?: unknown }[] }
              }>
              mutate(
                ns: string,
                ops: readonly { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }[],
                expectedRevision: number | undefined,
              ): Promise<{ readonly ok: boolean; readonly error?: { readonly code?: unknown; readonly message?: unknown } }>
            }
          }).settings
          if (request.op === 'read') {
            const rows = await backend.sessionReader.list(undefined)
            if (rows === undefined) throw new Error('read-authority probe: the Host Session list is unavailable')
            const facts = await backend.sessionWorkspaceFacts.readActivity(rows)
            const current = status()
            const listedIds = domains.sessions.list.getSnapshot().ids
            /** The official listed identity of one plain id (never a re-mint). */
            const officialIdOf = (id: unknown): (typeof listedIds)[number] | undefined =>
              listedIds.find(listedId => String(listedId) === String(id))
            emit({
              phase: 'facts',
              openSessionId: current.openSessionId ?? null,
              sessionOpen: current.sessionOpen,
              generationId: current.generationId,
              rows: rows.map(row => ({
                id: row.id,
                live: row.live,
                ...(row.origin === undefined ? {} : { origin: row.origin }),
                // The official `tuiMainView`/child reference counts: a read must
                // never be satisfied by retaining the Session it reports on.
                retainedBy: (() => {
                  const listedId = officialIdOf(row.id)
                  return listedId === undefined
                    ? undefined
                    : domains.sessions.retainInfo(listedId).getSnapshot().retainedBy
                })(),
              })),
              facts: facts.map(fact => ({
                sessionId: fact.sessionId,
                running: fact.running,
                pendingKinds: fact.pendingKinds,
                continuedQuestionCallIds: fact.continuedQuestionCallIds,
                attention: fact.attention,
                attentionSourceState: fact.attentionSourceState,
              })),
            })
            return
          }
          if (request.op === 'workspaces') {
            // The explicit one-shot probe keeps the historical default; a
            // requested `recovering` mode consumes the official reconnecting
            // stream lifecycle (physical carrier replacement + fresh baseline)
            // and mirrors the Browser owner's ONE-legal-rebind rule after a
            // terminal failure: the failed handle's generation is gone, so a
            // generation change that already landed since it opened (or the
            // NEXT one) may establish ONE new logical handle.
            const mode = request.mode === 'recovering' ? 'recovering' as const : 'single-generation' as const
            const windowMs = typeof request.windowMs === 'number' ? request.windowMs : 30_000
            const maxFrames = typeof request.maxFrames === 'number' ? request.maxFrames : Number.POSITIVE_INFINITY
            const deadlineAt = Date.now() + windowMs
            const generation = domains.connection.generation
            let handle = backend.sessionWorkspaceFacts.followWorkspaces(undefined, mode)
            const expiry = setTimeout(() => { handle.dispose() }, windowMs)
            let frames = 0
            let frameSeq = 0
            let failed: string | undefined
            // The LOGICAL handle sequence: a replacement constructed below is
            // the only increment, so evidence can distinguish one-handle
            // carrier recovery from a new logical handle.
            let logicalHandle = 1
            /** The first generation DIFFERENT from the failed handle's opening
             *  one; a change already present resolves immediately. */
            const waitForNewGeneration = async (baseline: unknown): Promise<boolean> => {
              const current = generation.getSnapshot()
              if (current !== undefined && !Object.is(current, baseline)) return true
              return await new Promise<boolean>((resolve) => {
                let off: (() => void) | undefined
                const timer = setTimeout(() => { off?.(); resolve(false) }, Math.max(0, deadlineAt - Date.now()))
                off = generation.subscribe(() => {
                  const next = generation.getSnapshot()
                  if (next === undefined || Object.is(next, baseline)) return
                  clearTimeout(timer)
                  off?.()
                  resolve(true)
                })
              })
            }
            const emitFrame = (frame: WorkspaceFactsFrame): void => {
              frames += 1
              frameSeq += 1
              switch (frame.type) {
                case 'invalidated':
                  emit({ phase: 'workspaces-frame', handle: logicalHandle, seq: frameSeq, type: frame.type, reason: frame.reason })
                  break
                case 'baseline':
                case 'replace':
                  emit({ phase: 'workspaces-frame', handle: logicalHandle, seq: frameSeq, type: frame.type, items: frame.items })
                  break
                case 'upsert':
                  emit({ phase: 'workspaces-frame', handle: logicalHandle, seq: frameSeq, type: frame.type, workspace: frame.workspace })
                  break
                case 'remove':
                  emit({ phase: 'workspaces-frame', handle: logicalHandle, seq: frameSeq, type: frame.type, workspaceId: frame.workspaceId })
                  break
                case 'order':
                  emit({ phase: 'workspaces-frame', handle: logicalHandle, seq: frameSeq, type: frame.type, workspaceIds: frame.workspaceIds })
                  break
              }
            }
            emit({ phase: 'workspaces-open', handle: logicalHandle, mode, windowMs, maxFrames })
            try {
              consume: for (;;) {
                try {
                  for await (const frame of handle) {
                    emitFrame(frame)
                    if (frames >= maxFrames || Date.now() >= deadlineAt) break consume
                  }
                  break
                } catch (error) {
                  if (mode !== 'recovering') {
                    failed = error instanceof Error ? error.message : String(error)
                    break
                  }
                  // The failure belongs to the Connection that owned the real
                  // physical attempt: only a defined live generation DIFFERENT
                  // from it is a legal replacement trigger. Emit the actual
                  // terminal provenance BEFORE any replacement decision.
                  const attempted = handle.attemptedGeneration?.()
                  const liveAtFailure = generation.getSnapshot()
                  const startedWaiting = Date.now()
                  const replacedInTime = await waitForNewGeneration(attempted)
                  emit({
                    phase: 'workspaces-terminal',
                    handle: logicalHandle,
                    errorClass: error instanceof Error ? (error.constructor?.name ?? 'Error') : typeof error,
                    errorName: error instanceof Error ? error.name : undefined,
                    errorCode: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined,
                    message: String(error instanceof Error ? error.message : error).slice(0, 240),
                    attemptKnown: attempted !== undefined,
                    liveDefined: liveAtFailure !== undefined,
                    attemptIsLive: attempted !== undefined && liveAtFailure !== undefined && Object.is(attempted, liveAtFailure),
                    waitedMs: Date.now() - startedWaiting,
                    replacedInTime,
                    frames,
                    deadlineReached: Date.now() >= deadlineAt,
                  })
                  if (!replacedInTime) {
                    failed = error instanceof Error ? error.message : String(error)
                    break
                  }
                  if (frames >= maxFrames || Date.now() >= deadlineAt) break
                  // The failed logical handle is settled BEFORE the ONE legal
                  // replacement is constructed (no duplicate physical streams).
                  handle.dispose()
                  logicalHandle += 1
                  emit({ phase: 'workspaces-handle', handle: logicalHandle })
                  handle = backend.sessionWorkspaceFacts.followWorkspaces(undefined, 'recovering')
                }
              }
            } finally {
              clearTimeout(expiry)
              handle.dispose()
            }
            if (failed === undefined) emit({ phase: 'workspaces-ended' })
            else emit({ phase: 'workspaces-failed', error: failed })
            return
          }
          if (request.op === 'activity') {
            // Session Workspace PR1 qualification: drive the PRODUCTION
            // incremental Activity observation over the REAL generated Client
            // faces and count the ACTUAL unary requests it issues (peak
            // in-flight and totals per endpoint). This is a test-only probe —
            // the production adapter owns the same scheduling internally.
            const rows = await backend.sessionReader.list(undefined)
            if (rows === undefined) throw new Error('activity probe: the Host Session list is unavailable')
            const windowMs = typeof request.windowMs === 'number' ? request.windowMs : 5_000
            const target = domains.remote.session as unknown as {
              state: (...args: never[]) => unknown
              projections: (...args: never[]) => unknown
            }
            // The generated namespace installs each method as a GETTER
            // (`configurable: true`), so a plain assignment throws. The probe
            // swaps the descriptors and restores the ORIGINAL descriptors.
            const stateDescriptor = Object.getOwnPropertyDescriptor(target, 'state')
            const projectionsDescriptor = Object.getOwnPropertyDescriptor(target, 'projections')
            const originalState = target.state
            const originalProjections = target.projections
            const counters = {
              state: 0,
              projections: 0,
              inFlight: 0,
              peak: 0,
              targets: { state: [] as string[], projections: [] as string[] },
            }
            const counted = (name: 'state' | 'projections', original: (...args: never[]) => unknown) =>
              async (...args: never[]): Promise<unknown> => {
                counters[name] += 1
                const target = (args[0] as { readonly sessionId?: unknown } | undefined)?.sessionId
                if (typeof target === 'string') counters.targets[name].push(target)
                counters.inFlight += 1
                counters.peak = Math.max(counters.peak, counters.inFlight)
                try {
                  return await original.apply(target, args)
                } finally {
                  counters.inFlight -= 1
                }
              }
            const observation = backend.sessionWorkspaceFacts.observeActivity(new AbortController().signal)
            const snapshots: unknown[] = []
            const record = (): void => {
              const snapshot = observation.getSnapshot()
              snapshots.push({
                rosterRevision: snapshot.rosterRevision,
                revision: snapshot.revision,
                facts: snapshot.facts.map(fact => ({
                  sessionId: fact.sessionId,
                  running: fact.running,
                  pendingKinds: fact.pendingKinds,
                  continuedQuestionCallIds: fact.continuedQuestionCallIds,
                  attention: fact.attention,
                  attentionSourceState: fact.attentionSourceState,
                })),
                ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
                counters: { ...counters },
              })
              emit({ phase: 'activity-snapshot', revision: snapshot.revision, rosterRevision: snapshot.rosterRevision })
            }
            const unsubscribe = observation.subscribe(record)
            Object.defineProperty(target, 'state', {
              configurable: true,
              enumerable: true,
              value: counted('state', originalState),
            })
            Object.defineProperty(target, 'projections', {
              configurable: true,
              enumerable: true,
              value: counted('projections', originalProjections),
            })
            try {
              // The qualification probe composes no root interaction delivery,
              // so only the current Session is a legal running-recovery target.
              const probeStatus = status()
              observation.setRoster(rows, 1, probeStatus.openSessionId ?? undefined)
              await new Promise<void>(resolve => setTimeout(resolve, windowMs))
              record()
            } finally {
              unsubscribe()
              observation.dispose()
              if (stateDescriptor !== undefined) Object.defineProperty(target, 'state', stateDescriptor)
              if (projectionsDescriptor !== undefined) Object.defineProperty(target, 'projections', projectionsDescriptor)
            }
            emit({
              phase: 'activity-result',
              rows: rows.length,
              counters: { ...counters },
              snapshots,
            })
            return
          }
          if (request.op === 'directory-browse') {
            // Session Workspace PR1: exercise the mounted Backend's read-only
            // `HostDirectoryBrowsePort` in the REAL Client composition against
            // the REAL Host. Three modes share ONE dispatch: an ordinary read,
            // a caller abort raised right after dispatch, and a physical mux
            // drop raised while the read is in flight. Every emitted fact comes
            // from the production port (never a raw namespace shortcut).
            const path = typeof request.path === 'string' ? request.path : undefined
            const mode = request.abort === true
              ? 'abort-after-dispatch'
              : request.abort === 'drop' ? 'drop-during-read' : 'read'
            const controller = new AbortController()
            const listing = (outcome: HostDirectoryBrowseOutcome): Record<string, unknown> =>
              outcome.kind === 'ready'
                ? {
                    kind: outcome.kind,
                    path: outcome.listing.path,
                    home: outcome.listing.home,
                    crumbs: outcome.listing.crumbs.map(crumb => ({ path: crumb.path, hidden: crumb.hidden })),
                    entries: outcome.listing.entries.map(entry => ({
                      name: entry.name,
                      path: entry.path,
                      hidden: entry.hidden,
                    })),
                    truncated: outcome.listing.truncated,
                  }
                : { kind: outcome.kind, reason: outcome.reason, ...(outcome.code === undefined ? {} : { code: outcome.code }) }
            const record = (outcome: HostDirectoryBrowseOutcome, generationAtDispatch: number | null): void => {
              const current = status()
              emit({
                phase: 'directory-browse',
                mode,
                outcome: listing(outcome),
                // The real Connection generation at dispatch and at delivery:
                // a ready listing whose delivery generation differs from its
                // dispatch generation is a stale-generation delivery.
                generationAtDispatch,
                generationAtDelivery: current.generationId ?? null,
                sessionOpen: current.sessionOpen,
                openSessionId: current.openSessionId ?? null,
                listedSessions: domains.sessions.list.getSnapshot().ids.length,
              })
            }
            const rejected = (error: unknown, generationAtDispatch: number | null): void => {
              emit({
                phase: 'directory-browse-rejected',
                mode,
                rejected: true,
                generationAtDispatch,
                generationAtDelivery: status().generationId ?? null,
                errorName: error instanceof Error ? error.name : typeof error,
              })
            }
            if (request.abort === true) {
              const generationAtDispatch = status().generationId ?? null
              const pending = backend.hostDirectoryBrowse.list(path, controller.signal)
              controller.abort()
              try {
                record(await pending, generationAtDispatch)
              } catch (error) {
                rejected(error, generationAtDispatch)
              }
              return
            }
            if (request.abort === 'drop') {
              // The carrier drop is dispatched SYNCHRONOUSLY after the read
              // is created: the RPC response cannot have been delivered in the
              // same task, so this read is provably in flight when the mux
              // socket is dropped.
              const generationAtDispatch = status().generationId ?? null
              const pending = backend.hostDirectoryBrowse.list(path, controller.signal)
              composition.transport?.dropWebSocketsForQualification()
              try {
                record(await pending, generationAtDispatch)
              } catch (error) {
                rejected(error, generationAtDispatch)
              }
              return
            }
            const generationAtDispatch = status().generationId ?? null
            record(await backend.hostDirectoryBrowse.list(path, controller.signal), generationAtDispatch)
            return
          }
          if (request.op === 'answer-continued') {
            if (typeof request.sessionId !== 'string' || typeof request.callId !== 'string') {
              throw new Error('read-authority probe: answer-continued requires sessionId and callId')
            }
            const outcome = await backend.interaction.questions.answerContinued(
              request.sessionId,
              request.callId,
              request.answers as Parameters<typeof backend.interaction.questions.answerContinued>[2],
            )
            emit({ phase: 'continued-answer', sessionId: request.sessionId, callId: request.callId, outcome })
            return
          }
          if (request.op === 'settings-stale-cas') {
            // L5 official Settings CAS proof through the REAL generated Client
            // `settings` namespace (the SAME face the ConfigPort mirror uses).
            // This is the ONLY deterministic stale-revision witness: the TUI /
            // ConfigPort always fresh-reads before dispatch, so a single Client
            // can never SEND a stale revision. Two literal mutations against the
            // one revision `describe()` returned prove the Host accepted the
            // first and rejected the second with the official conflict.
            const settings = officialSettingsFace()
            if (settings === undefined) throw new Error('settings-stale-cas probe: the official settings namespace is not mounted')
            const ns = typeof request.namespace === 'string' ? request.namespace : 'web-deepseek-api'
            const described = await settings.describe()
            if (described.ok !== true) throw new Error('settings-stale-cas probe: settings.describe failed')
            const view = described.value?.namespaces?.find(entry => entry.ns === ns)
            if (typeof view?.revision !== 'number') throw new Error(`settings-stale-cas probe: no revision for ${ns}`)
            const expectedRevision = view.revision
            const first = await settings.mutate(ns, [{ op: 'set', path: ['count'], value: 11 }], expectedRevision)
            const second = await settings.mutate(ns, [{ op: 'set', path: ['count'], value: 12 }], expectedRevision)
            emit({
              phase: 'settings-stale-cas',
              namespace: ns,
              expectedRevision,
              firstOk: first.ok === true,
              secondOk: second.ok === true,
              secondCode: second.ok === true ? undefined : String(second.error?.code ?? ''),
              secondMessage: second.ok === true ? undefined : String(second.error?.message ?? ''),
            })
            return
          }
          if (request.op === 'settings-negative-writes') {
            // L5 real-path negative controls for the Web provider Settings: the
            // MOUNTED Remote ConfigPort must refuse an invalid provider id / an
            // out-of-range count BEFORE any Host dispatch, and must refuse to
            // replace a CUSTOM provider route. The custom route itself is seeded
            // through the real official `settings` namespace (the same write path
            // the Host serves); when that schema refuses the custom value the
            // probe records the official refusal instead of claiming the guard.
            const web = backend.config.web
            const attempts: { readonly attempt: string; readonly rejected: boolean; readonly message?: string }[] = []
            const attempt = async (label: string, operation: () => Promise<unknown>): Promise<void> => {
              try {
                const outcome = await operation()
                const typed = typeof outcome === 'object' && outcome !== null
                  ? outcome as { readonly kind?: unknown; readonly reason?: unknown }
                  : undefined
                if (typed?.kind === 'rejected' || typed?.kind === 'conflict') {
                  attempts.push({ attempt: label, rejected: true, message: String(typed.reason ?? '') })
                  return
                }
                attempts.push({ attempt: label, rejected: false })
              } catch (error) {
                attempts.push({
                  attempt: label,
                  rejected: true,
                  message: error instanceof Error ? error.message : String(error),
                })
              }
            }
            // Every typed write is bound to the ORIGINAL read capture. The
            // mounted port refuses invalid input before consulting it, and the
            // custom-route guard re-proves it at the actual dispatch boundary.
            let capture = await web.readFresh()
            if (capture === undefined) {
              emit({ phase: 'failed', error: 'the mounted Remote ConfigPort could not read a Web capture' })
              return
            }
            {
              await attempt('invalid-search-provider', () => web.setSearchProvider('legacy-custom-search' as never, capture!))
              await attempt('invalid-fetch-provider', () => web.setFetchProvider('legacy-custom-fetch' as never, capture!))
              await attempt('count-zero', () => web.setSearchApiCount(0, capture!))
              await attempt('count-51', () => web.setSearchApiCount(51, capture!))
            }
            const settings = officialSettingsFace()
            let customRouteSeeded = false
            let customRouteSeedMessage: string | undefined
            let customRouteRefusal: { readonly rejected: boolean; readonly message?: string } | undefined
            if (settings !== undefined) {
              const seed = await settings.mutate('web', [{ op: 'set', path: ['fetchProvider'], value: 'legacy-custom-fetch' }], undefined)
              customRouteSeeded = seed.ok === true
              if (!seed.ok) customRouteSeedMessage = String(seed.error?.message ?? '')
              if (customRouteSeeded) {
                // Wait until the mounted port's own authoritative read sees the
                // custom value, or the guard would be probed against the old one.
                let visible = false
                for (let attempt = 0; attempt < 40; attempt += 1) {
                  const facts = await web.read()
                  visible = facts?.fetchProvider === 'legacy-custom-fetch'
                  if (visible) {
                    capture = facts
                    break
                  }
                  await new Promise(resolve => setTimeout(resolve, 50))
                }
                if (visible) {
                  const outcome = await web.setFetchProvider('http', capture!)
                  customRouteRefusal = outcome.kind === 'rejected'
                    ? { rejected: true, message: outcome.reason }
                    : { rejected: false }
                } else {
                  customRouteRefusal = { rejected: false, message: 'the mounted port never observed the seeded custom route' }
                }
                await settings.mutate('web', [{ op: 'set', path: ['fetchProvider'], value: 'http' }], undefined)
                await web.read()
              }
            }
            emit({
              phase: 'settings-negative-writes',
              attempts,
              customRouteSeeded,
              ...(customRouteSeedMessage === undefined ? {} : { customRouteSeedMessage }),
              ...(customRouteRefusal === undefined ? {} : { customRouteRefusal }),
            })
            return
          }
          throw new Error(`read-authority probe: unsupported op ${JSON.stringify(request.op)}`)
        } catch (error) {
          emit({
            phase: 'failed',
            error: error instanceof Error ? error.message : String(error),
            ...(typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
              ? { errorCode: (error as { code: string }).code }
              : {}),
          })
        }
      }, { diag: readAuthorityDiag })
    })
  }
  // Host accepted-input history search qualification input: exercise the
  // private `piTuiHistorySearch` methods on the REAL mounted Client namespace.
  // The request is a small JSON operation file under the isolated qualification
  // work root, and every answer is one structured telemetry record. This is an
  // observation seam only: it creates no Client Context, mounts nothing and
  // never reads a Host file directly.
  const historySearchRequestPath = process.env.SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST
  if (historySearchRequestPath !== undefined && historySearchRequestPath !== '') {
    const historySearchDiag = composition.diag
    if (historySearchDiag === undefined) {
      throw new Error('local client entry: the history-search qualification requires the Client diagnostics sink')
    }
    process.on('SIGUSR2', () => {
      runDetached('history-search qualification', async () => {
        let nonce: unknown
        const emit = (record: Record<string, unknown>): void => {
          composition.onQualification?.({
            op: 'history-search-proof',
            ...(nonce === undefined ? {} : { nonce }),
            ...record,
          })
        }
        try {
          const request = JSON.parse(readFileSync(historySearchRequestPath, 'utf8')) as Record<string, unknown>
          nonce = request.nonce
          const { nonce: _nonce, op, ...input } = request
          if (op === 'search') {
            const exact = parseHistorySearchRequest(input)
            const result = await domains.remote.piTuiHistorySearch.search(exact)
            if (!result.ok) {
              emit({ phase: 'failed', errorCode: result.error.code, error: 'the Host refused the history-search request' })
              return
            }
            emit({ phase: 'result', answer: result.value })
            return
          }
          if (op === 'readText') {
            const exact = parseHistoryReadTextRequest(input)
            const result = await domains.remote.piTuiHistorySearch.readText(exact)
            if (!result.ok) {
              emit({ phase: 'failed', errorCode: result.error.code, error: 'the Host refused the history-read request' })
              return
            }
            emit({ phase: 'result', answer: result.value })
            return
          }
          if (op === 'readBlankDirectoryRecall') {
            const exact = parseHistoryBlankDirectoryRecallRequest(input)
            const result = await domains.remote.piTuiHistorySearch.readBlankDirectoryRecall(exact)
            if (!result.ok) {
              emit({ phase: 'failed', errorCode: result.error.code, error: 'the Host refused the blank-directory recall request' })
              return
            }
            emit({ phase: 'result', answer: result.value })
            return
          }
          if (op === 'readSessionRecall') {
            const { abort, ...recallInput } = input
            const exact = parseHistorySessionRecallRequest(recallInput)
            if (abort === true) {
              // Qualification-only cancellation control: the REAL generated
              // namespace method observed against an already-aborted signal.
              const controller = new AbortController()
              controller.abort(new Error('history session recall qualification abort'))
              try {
                await domains.remote.piTuiHistorySearch.readSessionRecall(exact, controller.signal)
              } catch (error) {
                emit({
                  phase: 'failed',
                  errorCode: 'aborted',
                  error: error instanceof Error ? error.message : String(error),
                })
                return
              }
              emit({ phase: 'failed', error: 'an aborted session-recall read unexpectedly resolved' })
              return
            }
            const result = await domains.remote.piTuiHistorySearch.readSessionRecall(exact)
            if (!result.ok) {
              emit({ phase: 'failed', errorCode: result.error.code, error: 'the Host refused the session-recall request' })
              return
            }
            emit({ phase: 'result', answer: result.value })
            return
          }
          throw new Error(`history-search probe: unsupported op ${JSON.stringify(op)}`)
        } catch (error) {
          emit({
            phase: 'failed',
            error: error instanceof Error ? error.message : String(error),
            ...(typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
              ? { errorCode: (error as { code: string }).code }
              : {}),
          })
        }
      }, { diag: historySearchDiag })
    })
  }
  // T34 qualification input: close the writer's pre-dispatch admission while
  // the serializer barrier holds the write; the surface stays mounted so the
  // restored draft is observable. Registered ONCE for the process.
  if (process.env.SPLIT_PROCESS_CLIENT_HOLD_SERIALIZE !== undefined
    && process.env.SPLIT_PROCESS_CLIENT_HOLD_SERIALIZE !== '') {
    process.on('SIGUSR2', () => {
      currentRevision?.application?.selected.stopSurfaceAdmission?.()
      composition.onQualification?.({ op: 'stop-surface-admission' })
    })
  }

  try {
    await enqueueRevision(async () => { await mountRevision('initial') })
  } catch (error) {
    const partial = currentRevision
    currentRevision = undefined
    const cleanupErrors: unknown[] = []
    if (partial !== undefined) {
      try { await disposeRevision(partial) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    }
    try { delivery.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    try { sessionBrowserStatus.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    try { workspaceArchiveLifetime.abort(); workspaceArchive?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    try { await allocation.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    let primary = error instanceof Error ? error : new Error(String(error))
    for (const cleanupError of cleanupErrors) primary = mergeCause(primary, cleanupError)
    throw primary
  }

  return {
    get status(): LocalClientStatus {
      return status()
    },
    async awaitHandoffOpen(sessionId?: string, abort?: AbortSignal): Promise<HandoffRestoreProof> {
      if (disposed) throw new Error('local client entry: the surface revision owner is already disposed')
      return await observeHandoffOpen({
        sessions: domains.sessions,
        transport,
        surfaceMounted: () => status().surfaceMounted === true,
      }, sessionId, abort)
    },
    hasMainSurfaceClaim(sessionId: string): boolean {
      return allocation.hasBoundClaim(sessionId)
    },
    holdSessionForHandoff(sessionId: string): boolean {
      return allocation.holdForHandoff(sessionId)
    },
    async replaceSurfaceForQualification(): Promise<void> {
      await enqueueRevision(async () => {
        if (disposed) throw new Error('local client entry: the surface revision owner is already disposed')
        const previous = currentRevision
        if (previous === undefined) throw new Error('local client entry: no mounted surface revision to replace')
        const previousSessionId = openSessionIdFor(domains)
        composition.onQualification?.({ op: 'hmr-revision-start', revision: revisionSequence + 1 })
        previous.surfaceMounted = false
        emitStatus()
        // Keep the current Session's real claims across the revision gap: the
        // new revision's ordinary reserve gets its own token, then the gap hold
        // is released. A failed mount releases the gap too (no owner remains).
        allocation.beginRevisionGap(previousSessionId)
        try {
          await disposeRevision(previous)
        } catch (error) {
          composition.onQualification?.({
            op: 'hmr-revision-failure',
            phase: 'retire',
            revision: previous.id,
            error: error instanceof Error ? error.message : String(error),
          })
          allocation.endRevisionGap()
          throw error
        }
        composition.onQualification?.({ op: 'hmr-revision-retired', revision: previous.id })
        try {
          const next = await mountRevision('hmr', previousSessionId)
          composition.onQualification?.({
            op: 'hmr-revision-ready',
            revision: next.id,
            pid: process.pid,
            ...(next.runner?.fiberUid === undefined ? {} : { fiberUid: next.runner.fiberUid }),
            ...(status().generationId === undefined ? {} : { generationId: status().generationId }),
          })
        } catch (error) {
          const partial = currentRevision
          currentRevision = undefined
          const cleanupErrors: unknown[] = []
          if (partial !== undefined) {
            try { await disposeRevision(partial) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
          }
          composition.onQualification?.({
            op: 'hmr-revision-failure',
            phase: 'mount',
            revision: revisionSequence,
            error: error instanceof Error ? error.message : String(error),
          })
          let primary = error instanceof Error ? error : new Error(String(error))
          for (const cleanupError of cleanupErrors) primary = mergeCause(primary, cleanupError)
          throw primary
        } finally {
          allocation.endRevisionGap()
        }
      })
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      const startedAt = performance.now()
      const stage = (name: string, stageStartedAt: number): void => {
        composition.onQualification?.({ op: 'dispose-stage', stage: name, durationMs: Math.round((performance.now() - stageStartedAt) * 10) / 10 })
      }
      // Stop is the ONE outer coordinator: it first aborts the in-flight
      // revision through `signal`, then waits for that revision task before
      // releasing the Context. Never release the root underneath a mount.
      const drainAt = performance.now()
      await revisionTasks.drain()
      stage('revision-drain', drainAt)
      const errors: unknown[] = []
      const revision = currentRevision
      currentRevision = undefined
      if (revision !== undefined) {
        try { await disposeRevision(revision) } catch (error) { errors.push(error) }
      }
      // Root order: revoke the interaction token/listeners, release the
      // Domain graph, then the official transport (which aborts any remaining
      // forwarded invocation through its generation signal), then the root.
      try { delivery.dispose() } catch (error) { errors.push(error) }
      // Root-only: a revision replacement re-borrows the status view; only this
      // whole-Client teardown releases its subscriptions.
      try { sessionBrowserStatus.dispose() } catch (error) { errors.push(error) }
      try { workspaceArchiveLifetime.abort(); workspaceArchive?.dispose() } catch (error) { errors.push(error) }
      try { archiveDiag.dispose() } catch (error) { errors.push(error) }
      // The Client-root occupancy adapter dispatches ONE final held cut while
      // the transport is still legal; an unconfirmed release never blocks exit
      // (represented process death remains the Host's lazy reclaim path).
      try { await allocation.dispose() } catch (error) { errors.push(error) }
      // Stop the official Gateway/Connection BEFORE the Session Client goes
      // away: while the pump is live its Agent resolver must stay mounted; the
      // transport disposal is what aborts any remaining delivery task.
      const transportAt = performance.now()
      try { await transport.dispose() } catch (error) { errors.push(error) }
      stage('transport-dispose', transportAt)
      const domainsAt = performance.now()
      try { await domains.dispose() } catch (error) { errors.push(error) }
      stage('domains-dispose', domainsAt)
      const rootAt = performance.now()
      try { await context.fiber.dispose() } catch (error) { errors.push(error) }
      stage('root-dispose', rootAt)
      stage('total', startedAt)
      throwDisposalErrors(errors, 'local client surface')
    },
  }
}

/**
 * Mount the split surface's official Client Domain prerequisites on the root
 * `Context` BEFORE the Gateway's first generation: the generated `/remote`
 * contributions, the private pi-tui contribution, fileUpload and the official
 * Session Client (the Agent scope resolver). The caller then registers the
 * root interaction listeners, releases the official Loader gate, awaits the
 * first generation and calls `complete()`.
 */
export async function mountSurfaceClientDomainPrerequisites(
  context: Context,
  options: { readonly dshAnchor: string },
): Promise<MountedRemoteClientDomainPrerequisites> {
  return await mountRemoteClientDomainPrerequisites({ context, dshAnchor: options.dshAnchor })
}

/**
 * Mount the Client-local subtree on the supplied Client `Context` and report
 * the live status. The caller owns the Context and must dispose this handle
 * before the root; a construction failure unwinds exactly what this call
 * mounted and never disposes the root twice.
 */
export async function startLocalClient(
  context: Context,
  startup: LocalClientStartupFacts,
  processStartIdentity?: string,
  composition: LocalClientComposition = {},
): Promise<LocalClientHandle> {
  if ((composition.transport === undefined) !== (composition.host === undefined)) {
    throw new Error('local client entry: the official transport and the authenticated Host must be supplied together')
  }
  if (composition.mode === 'surface') {
    return await startSurfaceLocalClient(context, startup, processStartIdentity, composition)
  }
  if (composition.mode !== undefined && composition.mode !== 'qualification') {
    throw new Error(`local client entry: unknown Client mode ${JSON.stringify(composition.mode)}`)
  }
  let ui: RemoteClientUiRuntime
  try {
    ui = await createRemoteClientUiRuntime({ context, startup })
  } catch (error) {
    // The UI runtime already unwound the fibers it mounted. The Client root and
    // the official transport belong to the caller.
    throw error
  }
  const extensionService = context.get(PI_TUI_EXTENSIONS_SERVICE)
  if (extensionService === undefined) {
    await ui.dispose()
    throw new Error('local client entry: the Client-local extension host did not publish piTuiExtensions')
  }
  const { transport, host } = composition
  let disposed = false
  const startupFacts = startupFactsOf(startup)
  return {
    get status(): LocalClientStatus {
      const base = {
        processRole: 'client' as const,
        pid: process.pid,
        ...(processStartIdentity === undefined ? {} : { processStartIdentity }),
        phase: 'client-local-ready' as const,
        sessionOpen: false as const,
        surfaceMounted: false as const,
        fiberOwner: 'client-root' as const,
        ...(context.fiber.uid == null ? {} : { rootFiberUid: context.fiber.uid }),
        extensionService: { present: true as const },
        startupFacts,
        ...(host === undefined ? {} : { host: hostFacts(host) }),
      }
      if (transport === undefined) {
        return { ...base, transport: 'not-connected' as const }
      }
      const observed = transport.status()
      return {
        ...base,
        transport: observed.transport,
        ...(observed.generationId === undefined ? {} : { generationId: observed.generationId }),
        ...(observed.hostHome === undefined ? {} : { hostHome: observed.hostHome }),
        activeWrappers: observed.activeWrappers,
        liveSockets: observed.liveSockets,
      }
    },
    async replaceSurfaceForQualification(): Promise<void> {
      throw new Error('local client entry: surface replacement requires the internal surface mode')
    },
    hasMainSurfaceClaim(): boolean {
      return false
    },
    holdSessionForHandoff(): boolean {
      return false
    },
    async awaitHandoffOpen(): Promise<HandoffRestoreProof> {
      throw new Error('local client entry: the handoff restore proof requires the internal surface mode')
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      const errors: unknown[] = []
      try {
        await ui.dispose()
      } catch (error) {
        errors.push(error)
      }
      try {
        await transport?.dispose()
      } catch (error) {
        errors.push(error)
      }
      try {
        await context.fiber.dispose()
      } catch (error) {
        errors.push(error)
      }
      throwDisposalErrors(errors, 'local client')
    },
  }
}
