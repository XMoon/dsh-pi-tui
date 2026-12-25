/**
 * The Tier-Conversation companion Client session: one locked Subagent viewer
 * or Side conversation over the official Client root, with no main-view
 * occupancy or extension activation.
 *
 * @module app/remote-process/companion-conversation-entry
 */

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Loader as CordisLoader } from '@deepseek-ai/cordis-plugin-loader'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { createInputMemoryRecall } from '../../client/history/memory-recall.ts'
import type {
  RemoteApplicationOverride,
  RemoteCompanionDraftCapability,
} from '../application-runtime.ts'
import { Config } from '../config/schema.ts'
import {
  createRemoteApplicationRuntimeFromClient,
  type SplitRemoteApplicationRuntime,
} from '../remote/application-runtime.ts'
import {
  createRemoteClientUiRuntime,
  type RemoteClientUiRuntime,
} from '../remote/client-ui-runtime.ts'
import type {
  MountedRemoteClientDomainPrerequisites,
  MountedRemoteClientDomains,
} from '../remote/client-runtime.ts'
import { WorkspaceArchiveObservation } from '../session/workspace-archive-observation.ts'
import type { CompanionLaunchPayloadV1 } from '../companion/launch-payload.ts'
import {
  combinePrimaryAndCleanup,
  disposeStepsWithinDeadline,
  isCompanionAbortCascade,
} from '../companion/teardown-deadline.ts'
import {
  hostShellPathLiteralDialectOf,
  mountSurfaceClientDomainPrerequisites,
} from './client-bootstrap.ts'
import {
  createSplitClientInteractionDelivery,
  type SplitClientInteractionDeliveryOwner,
  type SplitClientInteractionEventsSource,
} from './client-interaction-delivery.ts'
import {
  assertInteractionStartupReady,
  createInteractionStartupGate,
  INTERACTION_STARTUP_GATE,
  type InteractionStartupGate,
} from './interaction-startup-gate.ts'
import {
  createLocalClientSurfaceBridge,
  type LocalClientSurfaceBridge,
} from './local-client-surface.ts'
import type { VerifiedLocalHost } from './local-discovery.ts'
import type { LocalScopeIdentity } from './local-scope.ts'
import {
  awaitLocalTransportReady,
  installLocalTransport,
  type InstalledLocalClientTransport,
  type LocalClientTransport,
} from './local-transport.ts'
import type { CompanionHostRunners, CompanionSessionStdin } from './companion-client-entry.ts'

export interface CompanionConversationSessionOptions {
  readonly payload: CompanionLaunchPayloadV1
  readonly host: VerifiedLocalHost
  readonly scope: LocalScopeIdentity
  readonly context: Context
  readonly diag: Diag
  readonly startupAbort: AbortController
  readonly loadBootstrapModule: () => Promise<CompanionHostRunners>
  readonly profileDir?: string
  readonly Loader?: new (ctx: Context) => CordisLoader
  readonly stdin?: CompanionSessionStdin
  readonly stdout?: { readonly isTTY?: boolean }
  readonly stderr?: { write(text: string): unknown }
}

export async function runCompanionConversationSession(options: CompanionConversationSessionOptions): Promise<number> {
  const { payload, host, scope, context, diag, startupAbort } = options
  const target = payload.target
  if (target.kind !== 'subagent' && target.kind !== 'side') {
    throw new Error('companion conversation session: expected a subagent or side target')
  }
  const stdin = options.stdin ?? (process.stdin as unknown as CompanionSessionStdin)
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  if (stdin.isTTY !== true || stdout.isTTY !== true) {
    stderr.write(`companion ${target.kind} view requires an interactive TTY\n`)
    return 1
  }

  const hostAbort = new AbortController()
  let fatalError: unknown
  let primaryError: unknown
  let exitCode = 1
  let loaderFiber: Fiber | undefined
  let startupGate: InteractionStartupGate | undefined
  let installedTransport: InstalledLocalClientTransport | undefined
  let transport: LocalClientTransport | undefined
  let domainPrerequisites: MountedRemoteClientDomainPrerequisites | undefined
  let mountedDomains: MountedRemoteClientDomains | undefined
  let ui: RemoteClientUiRuntime | undefined
  let application: SplitRemoteApplicationRuntime | undefined
  let interactionDelivery: SplitClientInteractionDeliveryOwner | undefined
  let workspaceArchive: WorkspaceArchiveObservation | undefined
  const workspaceArchiveLifetime = new AbortController()
  let bridge: LocalClientSurfaceBridge | undefined
  let runnerFiber: Fiber | undefined

  const abortAll = (reason?: unknown): void => {
    if (!hostAbort.signal.aborted) hostAbort.abort(reason)
    if (!startupAbort.signal.aborted) startupAbort.abort(reason)
  }
  const onStartupAbort = (): void => {
    if (!hostAbort.signal.aborted) hostAbort.abort(startupAbort.signal.reason)
  }
  startupAbort.signal.addEventListener('abort', onStartupAbort, { once: true })
  if (startupAbort.signal.aborted) onStartupAbort()
  const aborted = new Promise<'aborted'>(resolve => {
    if (hostAbort.signal.aborted) resolve('aborted')
    else hostAbort.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
  })

  const onProcessSignal = (): void => { abortAll() }
  process.on('SIGTERM', onProcessSignal)
  process.on('SIGINT', onProcessSignal)
  process.on('SIGHUP', onProcessSignal)
  const onStdinEnd = (): void => { abortAll() }
  stdin.on('end', onStdinEnd)
  stdin.on('close', onStdinEnd)

  try {
    if (options.profileDir === undefined || options.Loader === undefined) {
      throw new Error(`companion ${target.kind} session: profileDir and Loader are required`)
    }
    const profileDir = options.profileDir
    const Loader = options.Loader
    // 1. Install the official Loader and hold the Gateway interaction pump
    // behind the single startup gate until the Session resolver and root
    // delivery listeners exist.
    loaderFiber = context.plugin(Loader as never, {
      baseUrl: pathToFileURL(join(profileDir, 'package.json')).href,
    } as never)
    await loaderFiber
    const loader = context.get('loader') as CordisLoader | undefined
    if (loader === undefined) throw new Error(`companion ${target.kind} session: the official Cordis Loader did not install`)
    startupGate = createInteractionStartupGate()
    loader.builtins[INTERACTION_STARTUP_GATE] = startupGate.plugin as never
    await loader.create({ name: `cordis:${INTERACTION_STARTUP_GATE}` })
    startupAbort.signal.throwIfAborted()
    if (!startupGate.pending) throw new Error(`companion ${target.kind} session: the interaction startup gate failed before the transport install`)

    // 2. Install typert/connection/gateway with the event pump gated.
    installedTransport = await installLocalTransport(context, {
      dshAnchor: payload.dshAnchor,
      host,
      scope,
      diag,
      signal: startupAbort.signal,
      onFatal: (error) => {
        fatalError = error
        abortAll(error)
      },
    })
    startupAbort.signal.throwIfAborted()

    // 3. Mount the official Client Domain prerequisites (including the Agent
    // scope resolver) while the Gateway pump is still gated.
    domainPrerequisites = await mountSurfaceClientDomainPrerequisites(context, {
      dshAnchor: payload.dshAnchor,
      profileDir,
    })
    const admitSession = target.kind === 'side'
      ? (sessionId: string): boolean => sessionId === target.sideSessionId
      : (() => {
          const interactive = target.depth === 1 && target.mode === 'continuable'
          return (sessionId: string): boolean => interactive && sessionId === target.childSessionId
        })()
    // 4. Register the root delivery listener pair with hard target-Session
    // admission before releasing the gate.
    interactionDelivery = createSplitClientInteractionDelivery({
      remote: domainPrerequisites.remote as unknown as SplitClientInteractionEventsSource,
      sessions: domainPrerequisites.sessions,
      generation: installedTransport.connection.generation,
      admitSession,
    })
    const typert = context.get('typert') as unknown as {
      contexts: { getClient(name: string): unknown }
    } | undefined
    assertInteractionStartupReady(startupGate, typert?.contexts.getClient('agent'))
    startupGate.release()

    // 5. Await the first real authenticated generation.
    transport = await awaitLocalTransportReady(installedTransport, { signal: startupAbort.signal })

    // 6. Complete the root Domain graph and initial readiness.
    mountedDomains = await domainPrerequisites.complete({ signal: startupAbort.signal })
    domainPrerequisites = undefined
    startupAbort.signal.throwIfAborted()

    ui = await createRemoteClientUiRuntime({ context, startup: {} })
    application = await createRemoteApplicationRuntimeFromClient({
      domains: mountedDomains,
      fetch: transport.authenticatedFetch,
      trustedHostOrigin: host.identity.origin,
      hostShellPathLiteralDialect: hostShellPathLiteralDialectOf({ kind: 'local', record: host.identity }),
      clientUi: ui,
      delivery: interactionDelivery,
      surfaceRevision: 1,
      archiveEligibility: sessionId => workspaceArchive?.archiveState(sessionId) ?? 'unknown',
      archiveSubscribe: listener => workspaceArchive?.subscribe(listener) ?? (() => {}),
      archiveTerminal: () => workspaceArchive?.isTerminal() ?? true,
    })
    workspaceArchive = new WorkspaceArchiveObservation({
      facts: application.selected.backend.sessionWorkspaceFacts,
      signal: workspaceArchiveLifetime.signal,
      diag,
    })
    workspaceArchive.start()
    interactionDelivery.bindArchiveEligibility(sessionId => workspaceArchive!.archiveState(sessionId))
    const archive = workspaceArchive
    const delivery = interactionDelivery
    const companionDraft = target.kind === 'side'
      ? (mountedDomains.remote as unknown as {
          readonly piTuiCompanionDraft?: RemoteCompanionDraftCapability
        }).piTuiCompanionDraft
      : undefined

    bridge = createLocalClientSurfaceBridge(() => {})
    context.provide('appExit', (code: number) => { bridge!.requestStop(code) })
    const runners = await options.loadBootstrapModule()
    if (typeof runners.applyRunnerWithRuntime !== 'function') {
      throw new Error(`companion ${target.kind} session: the composition bootstrap runner is unavailable`)
    }
    const override: RemoteApplicationOverride = {
      selected: application.selected,
      presentation: application.presentation,
      extensionService: application.extensionService,
      inputRecall: createInputMemoryRecall(),
      workspaceArchive: archive,
      interactionDelivery: delivery,
      ...(companionDraft === undefined ? {} : { companionDraft }),
    }
    const settlement = target.kind === 'side'
      ? {
          surfaceReady: () => { bridge!.markMounted() },
          surfaceFailed: (error: unknown) => { bridge!.fail(error) },
          companionSide: target,
        }
      : {
          surfaceReady: () => { bridge!.markMounted() },
          surfaceFailed: (error: unknown) => { bridge!.fail(error) },
          companionSubagent: target,
        }
    runnerFiber = context.plugin(pluginContext => {
      runners.applyRunnerWithRuntime(pluginContext, Config({} as never), override, settlement)
    })
    await runnerFiber

    const mounted = await Promise.race([
      bridge.ready.then(() => ({ kind: 'ready' as const })),
      bridge.stopped.then(code => ({ kind: 'stopped' as const, code })),
      aborted.then(() => ({ kind: 'aborted' as const })),
    ])
    if (mounted.kind === 'ready') {
      const settled = await Promise.race([
        bridge.stopped.then(code => ({ kind: 'stopped' as const, code })),
        aborted.then(() => ({ kind: 'aborted' as const })),
      ])
      exitCode = settled.kind === 'stopped' ? settled.code : 0
    } else if (mounted.kind === 'stopped') {
      exitCode = mounted.code
    } else {
      exitCode = 0
    }
    if (fatalError !== undefined) throw fatalError
  } catch (error) {
    if (fatalError !== undefined) primaryError = fatalError
    else if (hostAbort.signal.aborted
      && isCompanionAbortCascade(error, [hostAbort.signal, startupAbort.signal])) exitCode = 0
    else primaryError = error
  } finally {
    const steps: Array<() => Promise<void> | void> = []
    if (runnerFiber !== undefined) steps.push(() => runnerFiber!.dispose())
    if (ui !== undefined) steps.push(() => ui!.dispose())
    if (application !== undefined) steps.push(() => application!.selected.disposeTransport())
    if (interactionDelivery !== undefined) steps.push(() => { interactionDelivery!.dispose() })
    steps.push(() => {
      workspaceArchiveLifetime.abort()
      workspaceArchive?.dispose()
    })
    if (transport !== undefined) steps.push(() => transport!.dispose())
    else if (installedTransport !== undefined) steps.push(() => installedTransport!.dispose())
    if (mountedDomains !== undefined) steps.push(() => mountedDomains!.dispose())
    else if (domainPrerequisites !== undefined) steps.push(() => domainPrerequisites!.dispose())
    if (startupGate !== undefined) {
      steps.push(() => {
        startupGate!.cancel(primaryError ?? new Error(`companion ${target.kind} startup cancelled`))
      })
    }
    if (loaderFiber !== undefined) steps.push(() => loaderFiber!.dispose())
    const cleanupFailure = await disposeStepsWithinDeadline(steps, diag)
    process.off('SIGTERM', onProcessSignal)
    process.off('SIGINT', onProcessSignal)
    process.off('SIGHUP', onProcessSignal)
    startupAbort.signal.removeEventListener('abort', onStartupAbort)
    stdin.off('end', onStdinEnd)
    stdin.off('close', onStdinEnd)
    stdin.pause()
    if (cleanupFailure !== undefined) {
      if (primaryError !== undefined) throw combinePrimaryAndCleanup(primaryError, cleanupFailure)
      throw cleanupFailure
    }
    if (primaryError !== undefined) throw primaryError
  }
  return exitCode
}
