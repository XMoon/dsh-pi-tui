/**
 * The lightweight companion Client session (Tier-Light terminal and
 * Tier-Inspector job).
 *
 * The caller (`local-client-entry.ts`) has already performed read-only Host
 * discovery/authentication and mounted `PluginPackages` over an isolated
 * Client `Context`. This module starts the unchanged `'answer'` local
 * transport with NO interaction listeners, mounts exactly one generated target
 * domain, lazily loads the composition-zone host runner, runs it, and releases
 * the target-owned resources in reverse order.
 *
 * @module app/remote-process/companion-client-entry
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Loader } from '@deepseek-ai/cordis-plugin-loader'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { IJobs } from '@deepseek-ai/dsh-api-job-controller/client'
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { JobObservationPort } from '../../runtime/job-observation-port.ts'
import { RemoteJobObservationPort } from '../../runtime/remote/job-observation-remote.ts'
import { RemoteTerminalPort } from '../../runtime/remote/terminal-remote.ts'
import type { VerifiedLocalHost } from './local-discovery.ts'
import type { LocalScopeIdentity } from './local-scope.ts'
import type { CompanionLaunchPayloadV1 } from '../companion/launch-payload.ts'
import {
  combinePrimaryAndCleanup,
  disposeStepsWithinDeadline,
  isCompanionAbortCascade,
} from '../companion/teardown-deadline.ts'
import type { RemoteApplicationOverride, RunnerStartupSettlement } from '../application-runtime.ts'
import type { RemoteCompanionPanelCapability } from '../application-runtime.ts'
import type { Config } from '../config/schema.ts'
import {
  loadInstalledCompanionJobModules,
  loadInstalledCompanionTerminalRemote,
} from '../remote/companion-client-runtime.ts'
import { startLocalTransport, type LocalClientTransport } from './local-transport.ts'
import { PI_TUI_COMPANION_PANEL_CLIENT_CONTRIBUTION } from '../../runtime/remote/pi-tui-companion-panel-contract.ts'

export interface CompanionTerminalHostRunOptions {
  readonly port: RemoteTerminalPort
  readonly sessionId: string
  readonly terminalId: WebTerminalId
  readonly signal?: AbortSignal
}

export interface CompanionJobHostRunOptions {
  readonly sessionId: string
  readonly jobId: string
  readonly opening?: {
    readonly kind: string
    readonly label: string
    readonly status: string
  }
  readonly theme?: 'dark' | 'light'
  readonly jobObservation: JobObservationPort
  readonly signal?: AbortSignal
}

export interface CompanionPluginPanelHostRunOptions {
  readonly channelId: string
  readonly panelId: string
  readonly title: string
  readonly slotClass: 'readonly-inspector' | 'interactive'
  readonly theme?: 'dark' | 'light'
  readonly capability: RemoteCompanionPanelCapability
  readonly signal?: AbortSignal
}

/** The narrow composition-zone host runners lazily loaded by the session. */
export interface CompanionHostRunners {
  readonly runCompanionTerminalHost: (options: CompanionTerminalHostRunOptions) => Promise<number>
  readonly runCompanionJobHost: (options: CompanionJobHostRunOptions) => Promise<number>
  readonly runCompanionPluginPanelHost: (options: CompanionPluginPanelHostRunOptions) => Promise<number>
  readonly applyRunnerWithRuntime: (
    ctx: Context,
    config: Config,
    override: RemoteApplicationOverride,
    startupSettlement?: RunnerStartupSettlement,
  ) => void
}

export interface CompanionSessionStdin {
  isTTY?: boolean
  on(event: 'end' | 'close', listener: () => void): unknown
  off(event: 'end' | 'close', listener: () => void): unknown
  pause(): void
}

export interface RunCompanionClientSessionOptions {
  readonly payload: CompanionLaunchPayloadV1
  readonly host: VerifiedLocalHost
  readonly scope: LocalScopeIdentity
  readonly context: Context
  readonly diag: Diag
  readonly startupAbort: AbortController
  /** Loaded lazily only AFTER transport and the target domain are mounted. */
  readonly loadBootstrapModule: () => Promise<CompanionHostRunners>
  readonly profileDir?: string
  readonly Loader?: new (ctx: Context) => Loader
  /** Composition seam over `process.stdin`; production omits it. */
  readonly stdin?: CompanionSessionStdin
}

/**
 * Run one authenticated companion session over `context`:
 * `startLocalTransport` → read `context.get('remote')` → mount the one target
 * domain → lazily load the host runner → run it → reverse teardown. Never
 * mounts an interaction listener and never disposes the caller-owned Context.
 */
export async function runCompanionClientSession(options: RunCompanionClientSessionOptions): Promise<number> {
  const { payload, host, scope, context, diag, startupAbort } = options
  if (payload.target.kind === 'subagent' || payload.target.kind === 'side') {
    return await (await import('./companion-conversation-entry.ts')).runCompanionConversationSession(options)
  }
  const stdin = options.stdin ?? (process.stdin as unknown as CompanionSessionStdin)
  const hostAbort = new AbortController()
  let fatalError: unknown
  let primaryError: unknown
  let exitCode = 1
  let transport: LocalClientTransport | undefined
  let terminalPort: RemoteTerminalPort | undefined
  let jobsFiber: Fiber | undefined
  const disposers: Array<() => Promise<void> | void> = []

  const abortAll = (reason?: unknown): void => {
    if (!hostAbort.signal.aborted) hostAbort.abort(reason)
    if (!startupAbort.signal.aborted) startupAbort.abort(reason)
  }
  const onStartupAbort = (): void => {
    if (!hostAbort.signal.aborted) hostAbort.abort(startupAbort.signal.reason)
  }
  startupAbort.signal.addEventListener('abort', onStartupAbort, { once: true })
  if (startupAbort.signal.aborted) onStartupAbort()

  const onProcessSignal = (): void => { abortAll() }
  process.on('SIGTERM', onProcessSignal)
  process.on('SIGINT', onProcessSignal)
  process.on('SIGHUP', onProcessSignal)
  const onStdinEnd = (): void => { abortAll() }
  stdin.on('end', onStdinEnd)
  stdin.on('close', onStdinEnd)

  try {
    transport = await startLocalTransport(context, {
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
    const remote = context.get('remote') as unknown as ClientRemote | undefined
    if (remote === undefined) {
      throw new Error('companion client: the official Client Remote service is not installed')
    }
    if (payload.target.kind === 'terminal') {
      const contribution = await loadInstalledCompanionTerminalRemote(payload.dshAnchor)
      disposers.push(await remote.$mount(contribution))
      terminalPort = new RemoteTerminalPort(remote.terminal, transport.connection.generation)
      const { runCompanionTerminalHost } = await options.loadBootstrapModule()
      exitCode = await runCompanionTerminalHost({
        port: terminalPort,
        sessionId: payload.target.sessionId,
        terminalId: payload.target.terminalId as WebTerminalId,
        signal: hostAbort.signal,
      })
    } else if (payload.target.kind === 'plugin-panel') {
      disposers.push(await remote.$mount(PI_TUI_COMPANION_PANEL_CLIENT_CONTRIBUTION))
      const panel = (remote as unknown as {
        readonly piTuiCompanionPanel?: RemoteCompanionPanelCapability
      }).piTuiCompanionPanel
      if (panel === undefined) {
        throw new Error('companion client: the private companion panel service did not mount')
      }
      const { runCompanionPluginPanelHost } = await options.loadBootstrapModule()
      exitCode = await runCompanionPluginPanelHost({
        channelId: payload.target.channelId,
        panelId: payload.target.panelId,
        title: payload.target.title,
        slotClass: payload.target.slotClass,
        ...(payload.target.theme === undefined ? {} : { theme: payload.target.theme }),
        capability: panel,
        signal: hostAbort.signal,
      })
    } else {
      const jobModules = await loadInstalledCompanionJobModules(payload.dshAnchor)
      disposers.push(await remote.$mount(jobModules.remote))
      jobsFiber = context.plugin(jobModules.client)
      await jobsFiber
      const jobs = context.get('jobs') as unknown as IJobs | undefined
      if (jobs === undefined) {
        throw new Error('companion client: the official Jobs Client did not install')
      }
      const { runCompanionJobHost } = await options.loadBootstrapModule()
      exitCode = await runCompanionJobHost({
        sessionId: payload.target.sessionId,
        jobId: payload.target.jobId,
        ...(payload.target.opening === undefined ? {} : { opening: payload.target.opening }),
        ...(payload.target.theme === undefined ? {} : { theme: payload.target.theme }),
        jobObservation: new RemoteJobObservationPort(jobs),
        signal: hostAbort.signal,
      })
    }
    if (fatalError !== undefined) throw fatalError
  } catch (error) {
    if (hostAbort.signal.aborted
      && fatalError === undefined
      && isCompanionAbortCascade(error, [hostAbort.signal, startupAbort.signal])) {
      exitCode = 0
    } else {
      primaryError = fatalError ?? error
      throw primaryError
    }
  } finally {
    const steps: Array<() => Promise<void> | void> = []
    if (jobsFiber !== undefined) steps.push(() => jobsFiber!.dispose())
    if (terminalPort !== undefined) steps.push(() => { terminalPort!.dispose() })
    for (let index = disposers.length - 1; index >= 0; index -= 1) steps.push(disposers[index]!)
    if (transport !== undefined) steps.push(() => transport!.dispose())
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
  }
  return exitCode
}
