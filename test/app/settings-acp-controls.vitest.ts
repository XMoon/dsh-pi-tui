/**
 * PR-B — the ONE `Settings · Host · ACP access` surface through the REAL
 * `/settings` composition on a `VirtualTerminal`.
 *
 * The cases prove the USER paths, not an isolated page: `Host` owns the frozen
 * row order; `/acp` and the row mount the SAME page in the SAME lease; the
 * runtime toggle reaches the ONE `AcpAccessPort` Host controller with the
 * painted generation and repaints the authoritative read-back; the next-start
 * preference reaches the EXISTING revision-checked `acp-autostart` writer; the
 * Copy action is the proven Profile's exact stdio command and never touches the
 * Host. Direct still opens the truthful page.
 *
 * FIXTURE: the real command registration + TuiApp + VirtualTerminal.
 * STAND-IN: the Host `acpAccess` port, the ConfigPort ACP preference and the
 * Client clipboard.
 *
 * SUX #885 SCF: this file is also the single application-level REAL-queue proof
 * for the three same-root scalar Config decisions (Web next-start, startup
 * backend and Visual tools). They run over the SAME production RemoteConfigPort
 * mirror/queue as the ACP preference above, so the queue-head fence, the
 * accepted/unknown settlement and the Backend side-effect attribution are
 * proved end to end instead of through a precomputed outcome.
 *
 * @module @xmoon76/dsh-pi-tui/settings-acp-controls.test
 */

import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { visibleWidth } from '@xmoon76/pi-tui'
import { createProfileDaemonAdmin } from '../../src/app/remote-process/local-profile-daemon-admin.ts'
import { inspectInstalledProfileScope } from '../../src/app/remote-process/local-scope.ts'
import { buildUnitName, inspectOwnedProfileUnit, type SystemctlResult } from '../../src/app/remote-process/local-host-manager.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { test, afterEach, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import type { ProfileDaemonAdminPort, ProfileDaemonAdminIntent } from '../../src/app/application-runtime.ts'
import type { DaemonControlProfile, DaemonControlResult } from '../../src/app/remote-process/local-daemon-control.ts'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { TuiApp, type OwnedRunner, type TuiAppEvents } from '../../src/tui-app.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { AcpAccessPort, AcpAccessStatus } from '../../src/runtime/acp-access-port.ts'
import type { WebAccessStatus } from '../../src/runtime/web-access-port.ts'
import type { RemoteAccessStatus } from '../../src/runtime/remote-access-port.ts'
import type {
  AcpStartupPreferenceState,
  RemoteNetworkPreferenceUpdate,
  SectionMutationOutcome,
  TuiSettingsDoc,
  VisualToolsConfig,
  WebStartupPreferenceConfig,
  WebStartupPreferenceState,
} from '../../src/runtime/config-port.ts'
import { RemoteConfigPort, type RemoteConfigRuntimeSource, type RemoteSettingsPathOp } from '../../src/runtime/remote/config-remote.ts'
import { waitForFrame } from '../support/frame-wait.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { unconfiguredPolicyObservation } from '../support/session-policy-fake.ts'
import { unavailableSessionAutoResumePort } from '../support/session-auto-resume-fake.ts'

const DOWN = '\x1b[B'
const UP = '\x1b[A'
const ENTER = '\r'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => disposeStartedApps())

const DEFAULT_DOC: TuiSettingsDoc = {
  theme: 'dark',
  iconStyle: 'unicode',
  footer: 'default',
  fullscreen: 'off',
  busyEnter: 'queue',
  localShellSandbox: 'bypass',
  homeEndKeys: 'app',
  notificationMode: 'off',
  notificationMethod: 'auto',
  terminalProgress: 'off',
  wheelScrollLines: '3',
}

function daemonStatusStdout(
  platform: 'linux' | 'darwin' | 'win32',
  overrides: Readonly<Record<string, string>> = {},
): string {
  const fields: Record<string, string> = {
    profile: 'profile-a',
    manager: 'process',
    'user-manager': platform === 'win32' ? 'not-checked' : 'available',
    host: 'stopped',
    unit: 'none',
    'unit-state': 'not-found',
    ...(platform === 'linux' ? { 'unit-file-state': 'not-found' } : {}),
    compatibility: 'none',
    ...overrides,
  }
  return Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n') + '\n'
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly view: () => string
  readonly invoke: (name: string) => unknown
  readonly acp: {
    status: AcpAccessStatus
    reads: number
    setEnabledCalls: boolean[]
    setEnabledGenerations: unknown[]
    gate: Promise<void> | undefined
    release: (() => void) | undefined
  }
  readonly pref: {
    state: AcpStartupPreferenceState | undefined
    writes: boolean[]
    revisions: number[]
    generations: object[]
    failNext: string | undefined
    /** Synthetic port settlement for the next write (default accepted). */
    outcome: SectionMutationOutcome | undefined
  }
  readonly copied: string[]
  readonly setReadiness: (readiness: 'ready' | 'stale' | 'unavailable') => void
  /** Simulate a Connection generation change or loss of the connection. */
  readonly bumpGeneration: (connected?: boolean) => void
  /** Release every held status read (the preflight and the new Host's read). */
  readonly releaseAcpReads: () => void
  /** Release one held `setEnabled` call (the real Host write). */
  readonly releaseAcpWrite: () => void
  readonly dispose: () => void
  readonly remote: RemoteConfigFixture | undefined
  /** PR-3A: the RemoteAccessPort + next-start network state the harness owns. */
  readonly remoteAccessState?: {
    status: RemoteAccessStatus
    loginGenerations: unknown[]
    networkWrites: RemoteNetworkPreferenceUpdate[]
    revisions: number[]
    generations: object[]
    network: { bindHost: string; port: 'auto' | number; publicUrl: string; trustedHosts: string[] }
    revision: number
    authority: object
  }
  /** The process-lifetime Backend exit-transition intents this Client recorded. */
  readonly backendTransitions: () => readonly ('daemon-to-direct' | undefined)[]
  readonly migrationExits: () => readonly string[]
  readonly diagnostics: string[]
  readonly settleOwned: () => Promise<void>
}

interface RemoteConfigFixture {
  readonly ready: Promise<void>
  readonly configAcp: {
    readonly read: () => AcpStartupPreferenceState | undefined
    readonly setAutoStart: (value: boolean, revision: number, generation: object) => Promise<SectionMutationOutcome>
  }
  /** The three scalar Config sub-domains over the SAME real mirror/queue: the
   *  Remote adapters' own typed setters, never a second writer. */
  readonly configWeb: WebStartupPreferenceConfig
  readonly configVisual: VisualToolsConfig
  readonly forwarded: () => readonly { value: boolean; revision: number; generation: object }[]
  readonly scalarForwarded: () => readonly { ns: string; value: unknown; revision: number; generation: object }[]
  readonly nextForwarded: () => Promise<void>
  readonly calls: () => readonly { ns: string; ops: readonly RemoteSettingsPathOp[]; revision: number | undefined; destination: 'A' | 'B' }[]
  readonly holdPredecessor: () => Promise<void>
  readonly submitSibling: () => Promise<SectionMutationOutcome>
  readonly releasePredecessor: () => void
  readonly advanceB: (
    autoStart: boolean,
    revision: number,
    overrides?: {
      readonly web?: { readonly autoStart: boolean; readonly revision: number }
      readonly backend?: { readonly backend: 'direct' | 'daemon'; readonly revision: number }
      readonly visual?: { readonly enabled: boolean; readonly revision: number }
    },
  ) => void
  readonly holdReceipt: (fail?: boolean) => Promise<void>
  readonly releaseReceipt: () => void
  readonly acceptWithoutApply: () => void
  readonly currentGeneration: () => object | undefined
  readonly readiness: () => 'ready' | 'stale' | 'unavailable'
  readonly siblingValue: (destination: 'A' | 'B') => number | undefined
  readonly lastWrite: () => Promise<SectionMutationOutcome> | undefined
  readonly dispose: () => void
}

/**
 * A narrow real-Remote-Config fixture: the production `RemoteConfigPort`
 * mirror/queue/writer run against structural remotes, and the ACP runtime and
 * Config share the caller's ONE generation source. It exists only to hold the
 * actual queue/receipt boundaries; it is not a second runtime/harness.
 */
function makeRemoteConfig(
  connection: { readonly getSnapshot: () => object | undefined; readonly subscribe: (listener: () => void) => () => void },
  advanceRuntime: () => void,
  initial: { readonly backend?: 'direct' | 'daemon'; readonly onboarding?: 'pending' | 'backend-confirmed' | 'complete'; readonly inheritedBackend?: boolean } = {},
): RemoteConfigFixture {
  const ACP = 'pi-tui-acp-preferences'
  const SIBLING = 'subagent'
  const WEB = 'pi-tui-web-preferences'
  const STARTUP = 'tui-startup'
  const VISUAL = 'pi-tui-visual-tools'
  let phase: 'A' | 'B' = 'A'
  const aNamespaces: Array<{ ns: string; value?: unknown; base?: unknown; user?: unknown; revision?: number }> = [
    { ns: ACP, base: { autoStart: false }, user: {}, value: { autoStart: false }, revision: 7 },
    { ns: SIBLING, base: { maxDepth: 1, maxActiveSubagents: 8 }, user: {}, value: { maxDepth: 1, maxActiveSubagents: 8 }, revision: 5 },
    { ns: WEB, base: { autoStart: false }, user: { autoStart: false }, value: { autoStart: false }, revision: 4 },
    { ns: STARTUP,
      base: { backend: initial.inheritedBackend ? initial.backend : 'direct', ...(initial.onboarding === undefined ? {} : { onboarding: 'pending' }) },
      user: { ...(initial.inheritedBackend ? {} : { backend: initial.backend ?? 'direct' }) },
      value: { backend: initial.backend ?? 'direct', ...(initial.onboarding === undefined ? {} : { onboarding: initial.onboarding }) },
      revision: 6 },
    { ns: VISUAL, base: { enabled: true }, user: { enabled: true }, value: { enabled: true }, revision: 3 },
  ]
  let namespaces = aNamespaces
  const calls: Array<{ ns: string; ops: readonly RemoteSettingsPathOp[]; revision: number | undefined; destination: 'A' | 'B' }> = []
  const forwarded: Array<{ value: boolean; revision: number; generation: object }> = []
  const scalarForwarded: Array<{ ns: string; value: unknown; revision: number; generation: object }> = []
  let notifyForwarded: (() => void) | undefined
  let holdMutation: { entered: () => void; released: Promise<void> } | undefined
  let holdReceipt: { entered: () => void; released: Promise<void> } | undefined
  let releasePredecessorFn: (() => void) | undefined
  let releaseReceiptFn: (() => void) | undefined
  let failReceipt = false
  let skipApply = false
  let lastWrite: Promise<SectionMutationOutcome> | undefined

  const settings = {
    describe: async () => ({ ok: true as const, value: { writable: true, hasDocument: true, namespaces: structuredClone(namespaces) } }),
    update: async () => ({ ok: true as const, value: {} }),
    replace: async () => ({ ok: true as const, value: {} }),
    mutate: async (ns: string, ops: readonly RemoteSettingsPathOp[], revision: number | undefined) => {
      // Capture the destination synchronously at invocation. A held A request
      // must apply to A's own arrays even after B replaces the live snapshot.
      const destination = phase
      const target = namespaces.find(item => item.ns === ns)
      calls.push({ ns, ops: structuredClone(ops), revision, destination })
      if (holdMutation !== undefined) {
        const held = holdMutation
        holdMutation = undefined
        held.entered()
        await held.released
      }
      if (target === undefined) return { ok: false as const, error: { code: 'settings/absent', message: 'no section' } }
      if (revision !== target.revision) {
        return { ok: false as const, error: { code: 'settings/conflict', message: 'revision changed since it was read' } }
      }
      if (!skipApply) {
        const user = { ...(target.user as Record<string, unknown> | undefined) }
        const base = target.base as Record<string, unknown>
        for (const op of ops) {
          const field = op.path[0]!
          if (op.op === 'set') user[field] = structuredClone(op.value)
          else if (Object.hasOwn(base, field)) user[field] = structuredClone(base[field])
          else Reflect.deleteProperty(user, field)
        }
        target.user = user
        target.value = { ...base, ...user }
        target.revision = (target.revision ?? 0) + 1
      }
      skipApply = false
      if (holdReceipt !== undefined) {
        const held = holdReceipt
        holdReceipt = undefined
        held.entered()
        await held.released
      }
      if (failReceipt) {
        failReceipt = false
        return { ok: false as const, error: { code: 'gateway/internal', message: 'the mutation receipt was lost' } }
      }
      return { ok: true as const, value: {} }
    },
  }
  const remote = {
    settings,
    credentials: {
      describe: async () => ({ ok: true as const, value: {} }),
      set: async () => ({ ok: true as const, value: undefined }),
      unset: async () => ({ ok: true as const, value: undefined }),
    },
    commands: { execute: async () => ({ ok: true as const, value: undefined }) },
    permissionPresets: { catalog: async () => ({ ok: true as const, value: { options: [] } }) },
    agentPresets: { list: async () => ({ ok: true as const, value: { presets: [] } }) },
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
    $on: (_event: string, _listener: (...args: unknown[]) => void) => () => {},
  }
  const port = new RemoteConfigPort({ remote, connection: { generation: connection } } as unknown as RemoteConfigRuntimeSource)
  const real = port.acpStartupPreference
  const configAcp = {
    read: () => real.read(),
    setAutoStart: (value: boolean, revision: number, generation: object) => {
      forwarded.push({ value, revision, generation })
      notifyForwarded?.()
      notifyForwarded = undefined
      const write = real.setAutoStart(value, revision, generation)
      lastWrite = write
      return write
    },
  }
  const realWeb = port.webStartupPreference
  const realVisual = port.visualTools
  const configWeb: WebStartupPreferenceConfig = {
    read: () => realWeb.read(),
    setAutoStart: (value, revision, generation) => {
      scalarForwarded.push({ ns: WEB, value, revision, generation })
      notifyForwarded?.(); notifyForwarded = undefined
      const write = realWeb.setAutoStart(value, revision, generation)
      lastWrite = write
      return write
    },
  }
  const configVisual: VisualToolsConfig = {
    read: () => realVisual.read(),
    setEnabled: (enabled, revision, generation) => {
      scalarForwarded.push({ ns: VISUAL, value: enabled, revision, generation })
      notifyForwarded?.(); notifyForwarded = undefined
      const write = realVisual.setEnabled(enabled, revision, generation)
      lastWrite = write
      return write
    },
  }
  return {
    ready: port.describe(),
    configAcp,
    configWeb,
    configVisual,
    forwarded: () => forwarded,
    scalarForwarded: () => scalarForwarded,
    nextForwarded: () => new Promise<void>(resolve => { notifyForwarded = resolve }),
    calls: () => calls,
    holdPredecessor: () => new Promise<void>(resolve => {
      let release!: () => void
      const released = new Promise<void>(done => { release = done })
      releasePredecessorFn = release
      holdMutation = { entered: resolve, released }
    }),
    submitSibling: async () => port.subagentLimits.mutate(
      { maxActiveSubagents: { kind: 'set', value: 9 } },
      5,
      connection.getSnapshot()!,
    ),
    releasePredecessor: () => {
      releasePredecessorFn?.()
      releasePredecessorFn = undefined
    },
    advanceB: (autoStart, revision, overrides = {}) => {
      phase = 'B'
      const web = overrides.web ?? { autoStart: false, revision: 4 }
      const backend = overrides.backend ?? { backend: 'direct' as const, revision: 6 }
      const visual = overrides.visual ?? { enabled: true, revision: 3 }
      namespaces = [
        { ns: ACP, base: { autoStart: false }, user: { autoStart }, value: { autoStart }, revision },
        { ns: SIBLING, base: { maxDepth: 1, maxActiveSubagents: 8 }, user: {}, value: { maxDepth: 1, maxActiveSubagents: 8 }, revision: 5 },
        { ns: WEB, base: { autoStart: false }, user: { autoStart: web.autoStart }, value: { autoStart: web.autoStart }, revision: web.revision },
        { ns: STARTUP, base: { backend: 'direct' }, user: { backend: backend.backend }, value: { backend: backend.backend }, revision: backend.revision },
        { ns: VISUAL, base: { enabled: true }, user: { enabled: visual.enabled }, value: { enabled: visual.enabled }, revision: visual.revision },
      ]
      advanceRuntime()
    },
    holdReceipt: (fail = false) => new Promise<void>(resolve => {
      let release!: () => void
      const released = new Promise<void>(done => { release = done })
      failReceipt = fail
      releaseReceiptFn = release
      holdReceipt = { entered: resolve, released }
    }),
    releaseReceipt: () => {
      releaseReceiptFn?.()
      releaseReceiptFn = undefined
    },
    acceptWithoutApply: () => { skipApply = true },
    currentGeneration: () => connection.getSnapshot(),
    readiness: () => port.configReadiness(),
    siblingValue: destination => {
      const source = destination === 'A' ? aNamespaces : namespaces
      const value = source.find(item => item.ns === SIBLING)?.value as { maxActiveSubagents?: number } | undefined
      return value?.maxActiveSubagents
    },
    lastWrite: () => lastWrite,
    dispose: () => { releasePredecessorFn?.(); releaseReceiptFn?.(); port.dispose() },
  }
}

function setup(options: {
  readonly columns?: number
  readonly rows?: number
  readonly backendKind?: 'direct' | 'remote'
  readonly status?: AcpAccessStatus
  readonly pref?: AcpStartupPreferenceState | undefined
  readonly readiness?: 'ready' | 'stale' | 'unavailable'
  readonly profile?: string | undefined
  readonly daemonAdmin?: ProfileDaemonAdminPort
  readonly signal?: AbortSignal
  readonly fullscreen?: boolean
  /** Hold every `getStatus` after the page-entry read (the live preflight). */
  readonly holdSecondAcpRead?: boolean
  /** Hold the real `setEnabled` call after it is invoked. */
  readonly holdAcpWrite?: boolean
  /** Compose the REAL RemoteConfigPort for the scalar Config paths. */
  readonly remoteConfig?: boolean
  /** The startup backend Host A starts with (default `direct`). */
  readonly remoteInitialBackend?: 'direct' | 'daemon'
  readonly onboarding?: 'pending' | 'backend-confirmed' | 'complete'
  readonly inheritedBackend?: boolean
  readonly backendLaunchSource?: 'env' | 'profile'
  /** PR-3A: expose the RemoteAccessPort and the next-start network preference. */
  readonly remoteAccess?: boolean
  /** PR-3A: emulate an older Host whose projected preference omits the writer. */
  readonly remoteAccessWithoutSetNetwork?: boolean
} = {}): Harness {
  const columns = options.columns ?? 200
  const rows = options.rows ?? 44
  const vt = new VirtualTerminal(columns, rows)
  const doc: TuiSettingsDoc = { ...DEFAULT_DOC }
  // A real owned runner: a Confirm write travels the production `runOwned`
  // path instead of a stubbed promise (the workspace `onCommit` requires it).
  const ownedTasks: Promise<void>[] = []
  const owned: OwnedRunner = (_label, task, runOptions) => {
    const result = Promise.resolve()
      .then(() => task())
      .then(
        result => runOptions.onResult?.(result),
        error => runOptions.onError?.(error),
      )
    ownedTasks.push(result)
  }
  const events: TuiAppEvents = { onSubmit: () => {}, onExit: () => {}, runOwned: owned }
  const app = new TuiApp(vt, events)
  app.start()
  if (options.fullscreen === true) app.setFullscreen(true)
  startedApps.add(app)
    let readiness: 'ready' | 'stale' | 'unavailable' = options.readiness ?? 'ready'
  const acp = {
    status: options.status ?? { state: 'disabled' as const },
    setEnabledCalls: [] as boolean[],
    setEnabledGenerations: [] as unknown[],
    gate: undefined as Promise<void> | undefined,
    release: undefined as (() => void) | undefined,
    reads: 0,
    readGate: undefined as Promise<void> | undefined,
    releaseRead: undefined as (() => void) | undefined,
  }
  const settingsAuthority: object = {}
  const pref = {
    state: ('pref' in options
      ? options.pref
      : { autoStart: false, revision: 1, userOverridden: false, generation: settingsAuthority }) as AcpStartupPreferenceState | undefined,
    writes: [] as boolean[],
    revisions: [] as number[],
    generations: [] as object[],
    failNext: undefined as string | undefined,
    outcome: undefined as SectionMutationOutcome | undefined,
  }
  const copied: string[] = []
  const remoteAccessState = {
    status: {
      bindHost: '192.168.1.5',
      port: 3081,
      listenOrigin: 'http://192.168.1.5:3081',
      publicUrl: '',
      trustedHosts: [] as string[],
      advertisedBaseUrl: 'http://192.168.1.5:3081/',
      reachability: 'lan-direct' as const,
      webserverOverridden: false,
    },
    loginGenerations: [] as unknown[],
    networkWrites: [] as RemoteNetworkPreferenceUpdate[],
    revisions: [] as number[],
    generations: [] as object[],
    network: { bindHost: '192.168.1.5', port: 'auto' as 'auto' | number, publicUrl: '', trustedHosts: [] as string[] },
    revision: 4,
    authority: settingsAuthority,
  }
  /**
   * A production-shaped receiver: its state is instance state and its
   * prototype methods read `this` — exactly like the real
   * RemoteWebStartupPreferenceConfig (`this.mirror.namespace(...)`). A bare
   * method extraction (`setNetwork: preference.setNetwork`) fails here.
   */
  class RemoteAccessNetworkPreferenceFixture implements WebStartupPreferenceConfig {
    private readonly state = remoteAccessState
    read(): WebStartupPreferenceState {
      return {
        autoStart: false,
        revision: this.state.revision,
        generation: this.state.authority,
        userOverridden: false,
        network: {
          ...this.state.network,
          trustedHosts: [...this.state.network.trustedHosts],
          userOverridden: { bindHost: true, port: true, publicUrl: false, trustedHosts: false },
        },
      }
    }
    async setAutoStart(): Promise<SectionMutationOutcome> { return { kind: 'accepted' } }
    async setNetwork(
      value: RemoteNetworkPreferenceUpdate,
      revision: number,
      generation: object,
    ): Promise<SectionMutationOutcome> {
      this.state.networkWrites.push({ ...value, trustedHosts: [...value.trustedHosts] })
      this.state.revisions.push(revision)
      this.state.generations.push(generation)
      if (!Object.is(generation, this.state.authority) || revision !== this.state.revision) {
        return { kind: 'conflict', reason: 'stale remote network revision' }
      }
      this.state.network = { ...value, trustedHosts: [...value.trustedHosts] }
      this.state.revision += 1
      return { kind: 'accepted' }
    }
  }
  const remoteAccessNetworkPreference = new RemoteAccessNetworkPreferenceFixture()
  if (options.remoteAccessWithoutSetNetwork === true) {
    Object.defineProperty(remoteAccessNetworkPreference, 'setNetwork', { value: undefined })
  }
  // `settingsDirectPageConfig` merges its own stubs through object spread, which
  // would copy own fields only and drop this class instance's prototype methods.
  // Install the instance after the merge so the test exercises the REAL
  // receiver-bound prototype method (like RemoteWebStartupPreferenceConfig).
  const configWithRemoteAccess = (own: Record<string, unknown>): Record<string, unknown> => {
    const config = settingsDirectPageConfig(own)
    if (options.remoteAccess === true) config.webStartupPreference = remoteAccessNetworkPreference
    return config
  }
  const diagnostics: string[] = []
  const backendTransitions: ('daemon-to-direct' | undefined)[] = []
  const migrationExits: string[] = []
  let webStatus: WebAccessStatus = { state: 'enabled' }
  // The opaque Connection generation identity (object) the ACP observation binds
  // to; a reconnect (Host A -> Host B) replaces it and notifies subscribers.
  let generation: object | undefined = { id: 1 }
  const generationListeners = new Set<() => void>()
  const remote = options.remoteConfig === true
    ? makeRemoteConfig(
        {
          getSnapshot: () => generation,
          subscribe: listener => {
            generationListeners.add(listener)
            return () => { generationListeners.delete(listener) }
          },
        },
        () => {
          generation = { id: ((generation as { id?: number } | undefined)?.id ?? 0) + 1 }
          for (const listener of [...generationListeners]) listener()
        },
        { backend: options.remoteInitialBackend, onboarding: options.onboarding, inheritedBackend: options.inheritedBackend },
      )
    : undefined
  const acpAccess: AcpAccessPort = {
    getStatus: async () => {
      acp.reads += 1
      if (options.holdSecondAcpRead === true && acp.reads >= 2) {
        acp.readGate ??= new Promise<void>(resolve => { acp.releaseRead = resolve })
        await acp.readGate
      }
      return acp.status
    },
    setEnabled: async (enabled: boolean, expectedGeneration?: unknown) => {
      if (expectedGeneration !== undefined && !Object.is(generation, expectedGeneration)) {
        throw new Error('superseded: the Host generation changed before dispatch')
      }
      acp.setEnabledCalls.push(enabled)
      acp.setEnabledGenerations.push(expectedGeneration)
      if (options.holdAcpWrite === true) {
        acp.gate ??= new Promise<void>(resolve => { acp.release = resolve })
        await acp.gate
      }
      acp.status = enabled ? { state: 'enabled' } : { state: 'disabled' }
      return acp.status
    },
    currentGeneration: () => generation,
    subscribeGeneration: listener => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  }
  const ctx = new Context()
  const base: Record<string, unknown> = {
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off', sinks: [{ write: line => { diagnostics.push(line) } }] }),
    cwd: '/ws',
    sessionCwd: () => '/ws',
    signal: options.signal ?? new AbortController().signal,
    clientCommands: createClientCommandRegistry(parseCommand),
    recordExtensionError: () => {},
    clearExtensionError: () => {},
    captureExtensionHealthRef: () => () => {},
    currentSessionId: undefined,
    policy: unconfiguredPolicyObservation(),
    sessionAutoResume: unavailableSessionAutoResumePort(),
    captureLiveSessionScope: () => undefined,
    isSessionScopeCurrent: (scope: unknown) => scope === generation,
    currentSessionStats: async () => undefined,
    sessionReader: { measureContext: () => undefined, sessionStatus: () => undefined },
    forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
    backendKind: options.backendKind ?? 'remote',
    backendLaunchSource: options.backendLaunchSource ?? 'profile',
    captureSessionScope: () => generation,
    requestExit: (entry: string) => migrationExits.push(entry),
    subscribeSessionScopeInvalidation: () => () => {},
    displayPreset: () => app.displayPreset(),
    setDisplayPreset: () => ({ kind: 'unchanged' }),
    refreshStatus: () => {},
    tuiSettings: { get: () => doc, replace: (next: TuiSettingsDoc) => { Object.assign(doc, next) } },
    extensions: undefined,
    createPluginManagerPage: () => undefined,
    progressUpdatesState: { mode: 'milestones' },
    responseStyleState: { style: 'default' },
    gitAttributionState: { mode: 'off' },
    setNotificationMethod: () => {},
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {},
    setSessionApprovalPolicy: () => 'applied',
    currentApprovalOverride: () => undefined,
    applyFooterSettings: () => {},
    // The Client-local clipboard of the Copy action (never a Host call).
    copyToClipboard: async (text: string) => { copied.push(text); return true },
    // The official Profile identity the composition proved for THIS launch.
    profileDaemonAdmin: options.daemonAdmin ?? ('profile' in options && options.profile === undefined
      ? undefined
      : {
          profile: options.profile ?? 'pi-tui',
          platform: process.platform,
          run: async () => ({ code: 0, stdout: '', stderr: '' }),
        }),
    acpAccess,
    // The Split Host's live Web frontend: only the Web UI page reads it, and
    // the scalar cases never toggle it.
    webAccess: {
      getStatus: async () => webStatus,
      setEnabled: async (enabled: boolean) => {
        webStatus = enabled ? { state: 'enabled' } : { state: 'disabled' }
        return webStatus
      },
      getAuthenticatedUrl: async () => ({ url: 'http://127.0.0.1:1/?token=TEST' }),
      currentGeneration: () => generation,
      subscribeGeneration: (listener: () => void) => {
        generationListeners.add(listener)
        return () => { generationListeners.delete(listener) }
      },
    },
    ...(options.remoteAccess === true ? {
      remoteAccess: {
        getStatus: async () => remoteAccessState.status,
        getLoginUrl: async (_request?: unknown, expectedGeneration?: unknown) => {
          remoteAccessState.loginGenerations.push(expectedGeneration)
          return { url: 'http://192.168.1.5:3081/?token=SECRET-REMOTE-ACCESS-TOKEN' }
        },
        currentGeneration: () => generation,
        subscribeGeneration: (listener: () => void) => {
          generationListeners.add(listener)
          return () => { generationListeners.delete(listener) }
        },
      },
    } : {}),
    recordBackendExitTransition: (transition: 'daemon-to-direct' | undefined) => { backendTransitions.push(transition) },
    config: configWithRemoteAccess({
      configReadiness: () => remote?.readiness() ?? readiness,
      ...(remote === undefined ? {} : {
        webStartupPreference: remote.configWeb,
        visualTools: remote.configVisual,
      }),
      footerCustomItems: { rawForPersistence: () => ({ kind: 'available', value: undefined }) },
      permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined, approvalOverrideAvailable: () => false },
      subagentLimits: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      subagentModelSelection: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      credentials: { available: () => true, describeReference: async () => ({ configured: true, source: 'file' }) },
      web: { available: () => false },
      sessionLogUpload: {
        read: () => ({
          kind: 'ready' as const,
          generation: {},
          revision: 1,
          effective: { enabled: true },
          inherited: { enabled: true },
          overridden: { enabled: false },
        }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      actionCards: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        setEnabled: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      acpStartupPreference: remote?.configAcp ?? {
        read: () => pref.state,
        setAutoStart: async (value: boolean, revision: number, generation: object) => {
          pref.writes.push(value)
          pref.revisions.push(revision)
          pref.generations.push(generation)
          if (pref.failNext !== undefined) {
            const reason = pref.failNext
            pref.failNext = undefined
            throw new Error(reason)
          }
          if (pref.outcome !== undefined) {
            const outcome = pref.outcome
            pref.outcome = undefined
            return outcome
          }
          if (pref.state !== undefined && !Object.is(generation, pref.state.generation)) {
            return { kind: 'rejected' as const, reason: 'the Host settings authority changed since this choice was read' }
          }
          if (pref.state !== undefined && pref.state.revision !== revision) {
            return { kind: 'conflict' as const, reason: 'the Host settings section changed since it was read' }
          }
          if (pref.state !== undefined) {
            pref.state = {
              autoStart: value,
              revision: revision + 1,
              userOverridden: true,
              generation: pref.state.generation,
            }
          }
          return { kind: 'accepted' as const }
        },
      },
    }),
    catalog: { models: { available: () => false } },
  }
  onTestFinished(async () => {
    acp.releaseRead?.(); acp.release?.(); remote?.dispose()
    if (!app.isDisposed()) app.dispose()
    await ctx.fiber.dispose()
  })
  const runner = new Proxy(base, {
    get: (target, property) => property in target ? target[property as string] : () => undefined,
  }) as unknown as TuiCommandRunner
  const registered = registerTuiCommands(runner)
  const invoke = (name: string): unknown => {
    const definition = runner.clientCommands.get(name)
    assert.ok(definition?.handler !== undefined, `/${name} must be registered`)
    return (definition.handler as (invocation: { rawInput: string }) => unknown)({ rawInput: '' })
  }
  const view = (): string => vt.getViewport().map(line => line.replace(/\u001b\[[0-9;]*m/gu, '')).join('\n')
  return {
    vt,
    app,
    view,
    invoke,
    acp,
    pref,
    copied,
    setReadiness: next => { readiness = next },
    bumpGeneration: (connected = true) => {
      generation = connected ? { id: ((generation as { id?: number } | undefined)?.id ?? 0) + 1 } : undefined
      if (pref.state !== undefined) pref.state = { ...pref.state, generation: {} }
      for (const listener of [...generationListeners]) listener()
    },
    releaseAcpReads: () => { acp.releaseRead?.(); acp.releaseRead = undefined },
    releaseAcpWrite: () => { acp.release?.(); acp.release = undefined },
    remote,
    ...(options.remoteAccess === true ? { remoteAccessState } : {}),
    backendTransitions: () => backendTransitions,
    migrationExits: () => migrationExits,
    diagnostics,
    settleOwned: async () => { for (const task of ownedTasks) await task },
    dispose: () => {
      startedApps.delete(app)
      if (!app.isDisposed()) app.dispose()
    },
  }
}

async function key(h: Harness, data: string): Promise<void> {
  h.vt.sendInput(data)
  await h.vt.waitForRender()
}

async function clickOnboarding(h: Harness, label: string): Promise<void> {
  const rows = h.view().split('\n')
  const y = rows.findIndex(line => line.includes(label))
  assert.ok(y >= 0, `Missing painted ${label}:\n${h.view()}`)
  const x = rows[y]!.indexOf(label) + 1
  await key(h, `\x1b[<0;${x};${y + 1}M`)
  await key(h, `\x1b[<0;${x};${y + 1}m`)
}

async function settle(h: Harness, label: string, predicate: (frame: string) => boolean): Promise<string> {
  await waitForFrame(() => h.view(), predicate, () => h.vt.waitForRender(), label)
  return h.view()
}

/** Open `/settings` on the `Host` Rows level. */
async function openHostRows(h: Harness): Promise<void> {
  h.invoke('settings')
  await settle(h, 'the Settings rail', frame => frame.includes('Settings ·'))
  await selectSettingsCategory(h.vt, 'Host')
  await key(h, ENTER)
  await settle(h, 'the Host rows', frame => frame.includes('Daemon setup'))
}

function paintedCell(h: Harness, label: string): { readonly x: number; readonly y: number } {
  const rows = h.view().split('\n')
  const row = rows.findIndex(line => line.includes(label))
  assert.ok(row >= 0, `Missing painted ${label}:\n${h.view()}`)
  return { x: rows[row]!.indexOf(label) + 1, y: row + 1 }
}

async function clickPainted(h: Harness, label: string): Promise<void> {
  const cell = paintedCell(h, label)
  h.vt.sendInput(`\x1b[<0;${cell.x};${cell.y}M`)
  await h.vt.waitForRender()
  h.vt.sendInput(`\x1b[<0;${cell.x};${cell.y}m`)
  await h.vt.waitForRender()
}

async function wheelAt(h: Harness, x: number, y: number, up = false): Promise<void> {
  h.vt.sendInput(`\x1b[<${up ? '64' : '65'};${x};${y}M`)
  await h.vt.waitForRender()
}

function flat(text: string): string {
  return text.replace(/\n/gu, ' ')
}

/** Open the ONE `Host → ACP access` page from the Host Rows level. */
async function openAcpAccess(h: Harness): Promise<void> {
  await highlightRow(h, 'ACP access')
  await key(h, ENTER)
  await settle(h, 'the ACP access page', frame => frame.includes('Current Host') && !frame.includes('Checking…'))
}

/** Move the Rows cursor onto a row whose label matches, then assert it is selected. */
async function highlightRow(h: Harness, label: string): Promise<void> {
  for (let step = 0; step < 8; step += 1) {
    if (new RegExp(`> ${label}`, 'u').test(h.view())) return
    await key(h, DOWN)
  }
  assert.fail(`the "${label}" row never owned the selection:\n${h.view()}`)
}

/** Open the real ACP page and stage its next-start On confirmation. */
async function stageAcpPreferenceConfirm(h: Harness): Promise<void> {
  await openHostRows(h)
  await openAcpAccess(h)
  await highlightRow(h, 'Start automatically')
  await key(h, ENTER) // candidates
  await key(h, ENTER) // stage On
  assert.match(h.view(), /Save the next Host start preference as On\?/u)
}

test('a queued ACP preference request is fenced at the real Remote queue head', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true, status: { state: 'enabled' } })
  await h.remote!.ready
  await stageAcpPreferenceConfirm(h)

  // A real sibling Config mutation owns the shared queue and is held before the
  // predecessor's official mutation returns.
  const entered = h.remote!.holdPredecessor()
  const predecessor = h.remote!.submitSibling()
  await entered
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER) // Confirm save: A is admitted to the REAL port and queued
  await forwarded
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences').length, 0,
    'A is queued behind the predecessor; no ACP RPC yet')

  // Host B is ready at the SAME revision and value; release the predecessor.
  h.remote!.advanceB(false, 7)
  h.remote!.releasePredecessor()
  await predecessor
  // The held predecessor applied to its captured A descriptor, never to B.
  assert.equal(h.remote!.siblingValue('A'), 9, 'the predecessor mutation stayed on A')
  assert.equal(h.remote!.siblingValue('B'), 8, 'B\'s sibling descriptor was not edited')
  await settle(h, 'the queue-head refusal', frame => /Status\s+Could not save/u.test(frame))
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences').length, 0,
    'the old A intent dispatched ZERO ACP mutations against B')
  assert.match(h.view(), /Start automatically\s+Off\b/u, 'B still reads its own Off value')

  // A fresh, explicit B gesture is the only request that reaches B.
  await highlightRow(h, 'Start automatically')
  await key(h, ENTER)
  await key(h, ENTER)
  await key(h, ENTER)
  await settle(h, 'the fresh B verification', frame => /Status\s+Saved/u.test(frame))
  const acpCalls = h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences')
  assert.equal(acpCalls.length, 1, 'exactly ONE ACP mutation was dispatched, by the fresh B intent')
  assert.equal(acpCalls[0]!.revision, 7, 'B used its own captured revision')
  assert.equal(acpCalls[0]!.destination, 'B')
  assert.equal(acpCalls[0]!.ops[0]?.op === 'set' ? acpCalls[0]!.ops[0]!.value : undefined, true)
  assert.equal(h.remote!.forwarded().length, 2, 'both requests crossed the real adapter path')
  assert.equal(h.remote!.forwarded()[1]!.generation, h.remote!.currentGeneration(),
    'the fresh request carried the CURRENT B authority identity')
  await h.remote!.lastWrite()
  h.dispose()
})

test('fullscreen Setup commits only a fresh painted pointer confirmation and returns through Done', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const writes = (): ProfileDaemonAdminIntent[] => calls.filter(intent => intent.verb !== 'status')
  const h = setup({ fullscreen: true, columns: 108, rows: 24, remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      if (intent.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
      return { code: 0, stdout: 'profile=profile-a\nunit=example.service\n', stderr: '' }
    },
  } })
  const painted = (label: string): { x: number; y: number } => {
    const rows = h.view().split('\n')
    const row = rows.findIndex(line => line.includes(label))
    assert.ok(row >= 0, `Missing painted ${label}:\n${h.view()}`)
    return { x: rows[row]!.indexOf(label) + 1, y: row + 1 }
  }
  const pointer = ({ x, y }: { x: number; y: number }, release: boolean): void => {
    h.vt.sendInput(`\x1b[<0;${x};${y}${release ? 'm' : 'M'}`)
  }
  const click = async (label: string): Promise<void> => {
    const cell = painted(label)
    pointer(cell, false)
    await h.vt.waitForRender()
    pointer(cell, true)
    await h.vt.waitForRender()
  }
  await h.remote!.ready
  await openHostRows(h)
  await click('Setup [S]')
  await settle(h, 'pointer opened Setup', text => text.includes('Keep current setup'))
  assert.deepEqual(calls, [{ verb: 'status' }])
  assert.match(h.view(), /Daemon works without an OS service;/u)
  assert.match(h.view(), /Enable configures login autostart only;/u)
  assert.doesNotMatch(h.view(), /Optional OS service only/u)
  await click('Install user service only')
  assert.equal(writes().length, 0)
  const confirm = painted('Confirm [Enter]')
  pointer(confirm, false)
  h.vt.resize(75, 24)
  await h.vt.waitForRender()
  pointer(confirm, true)
  await h.vt.waitForRender()
  assert.equal(writes().length, 0, 'resize retires the old confirmation')
  // Use the other word of the same painted span: a rapid repeat on Confirm
  // would be the fork's intentional word-selection double click.
  await click('[Enter]')
  const result = await settle(h, 'pointer result', text => text.includes('User service installed'))
  assert.ok(flat(result).includes('User service installed (login autostart not enabled).'))
  assert.deepEqual(writes(), [{ verb: 'install' }])
  const done = painted('Done [Enter]')
  pointer(done, false)
  await h.vt.waitForRender()
  const detailCell = painted('User service installed')
  await wheelAt(h, detailCell.x, detailCell.y, false)
  pointer(done, true)
  await h.vt.waitForRender()
  assert.match(h.view(), /User service installed/u, 'a wheel over the detail revokes an unreleased bar press')
  // The release after the revoked press already counts as a click on the Done
  // word; use the other word of the same painted span to avoid double-click
  // word selection.
  await click('[Enter]')
  assert.match(h.view(), /Setup \[S\]/u)
  assert.equal(scalarCalls(h, 'tui-startup'), 0)
  await click('Setup [S]')
  await click('Keep current setup')
  await click('Confirm [Enter]')
  assert.equal(writes().length, 1)
  await click('Setup [S]')
  await click('Install user service only')
  const stale = painted('Confirm [Enter]')
  pointer(stale, false)
  const question = h.app.askQuestions([{ id: 'setup-question', question: 'Proceed with question?', options: [{ label: 'yes' }] }])
  const cancelled = question.catch(() => undefined)
  await settle(h, 'higher-priority Question', text => text.includes('Proceed with question?'))
  pointer(stale, true)
  await h.vt.waitForRender()
  assert.equal(writes().length, 1, 'the retired Settings lease cannot confirm under a Question')
  await key(h, '\x1b')
  h.dispose()
  await cancelled
})

test('the painted Detail Daemon setup button opens Setup and performs one status read', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const h = setup({ columns: 200, rows: 40, remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await settle(h, 'Detail Daemon setup button', text => text.includes('Daemon setup…'))
  await clickPainted(h, 'Daemon setup…')
  await settle(h, 'Setup opened from Detail', text => text.includes('Keep current setup'))
  assert.deepEqual(calls, [{ verb: 'status' }])
  h.dispose()
})

test.each(['missing', 'unsupported'] as const)('manual Setup without %s local authority is read-only', async kind => {
  const calls: ProfileDaemonAdminIntent[] = []
  const h = setup({ remoteConfig: true, profile: undefined, ...(kind === 'unsupported' ? {
    daemonAdmin: { profile: 'profile-a', platform: 'aix' as const, run: async (intent: ProfileDaemonAdminIntent) => {
      calls.push(intent)
      return { code: 0, stdout: '', stderr: '' }
    } },
  } : {}) })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  const help = kind === 'missing'
    ? 'See dsh --profile <name> daemon --help for available management commands.'
    : 'See dsh --profile profile-a daemon --help for available management commands.'
  await settle(h, 'read-only Setup', frame => flat(frame).includes(help))
  assert.doesNotMatch(h.view(), /Confirm \[Enter\]|Install user service only/u)
  await key(h, ENTER)
  assert.equal(calls.length, 0)
  await key(h, '\x1b')
  assert.match(h.view(), /Setup \[S\]/u)
  assert.equal(scalarCalls(h, 'tui-startup'), 0)
  h.dispose()
})

const installOutcomeScenarios = [
  {
    name: 'unknown transport outcome',
    respond: async (): Promise<DaemonControlResult> => { throw new Error('transport lost') },
    settleOn: 'outcome could not be confirmed',
    includes: [
      'Install and enable user service: outcome could not be confirmed.',
      'Verify with: dsh --profile',
      'profile-a daemon status',
    ],
    excludes: ['The current Host is unchanged.'],
  },
  {
    name: 'ownership refusal',
    respond: async (): Promise<DaemonControlResult> => ({
      code: 3, stdout: '', stderr: 'dsh-pi-tui daemon: IDENTITY_OR_OWNERSHIP_REFUSED: foreign unit\n',
    }),
    settleOn: 'The current Host is unchanged.',
    includes: [
      'Action refused: existing service definition or process is not owned by this profile.',
      'foreign unit',
      'The current Host is unchanged.',
    ],
    excludes: ['IDENTITY_OR_OWNERSHIP_REFUSED'],
  },
  {
    name: 'missing service refusal',
    respond: async (): Promise<DaemonControlResult> => ({
      code: 3, stdout: '', stderr: 'dsh-pi-tui daemon: SERVICE_NOT_INSTALLED: no owned unit\n',
    }),
    settleOn: 'The current Host is unchanged.',
    includes: ['Service is not installed for this profile yet.', 'no owned unit'],
    excludes: ['SERVICE_NOT_INSTALLED'],
  },
  {
    name: 'busy daemon control',
    respond: async (): Promise<DaemonControlResult> => ({
      code: 5, stdout: '', stderr: 'dsh-pi-tui daemon: DAEMON_CONTROL_BUSY: another daemon control operation is already running\n',
    }),
    settleOn: 'The current Host is unchanged.',
    includes: [
      'Another daemon management command is currently running',
      'Wait for it to finish',
    ],
    excludes: ['DAEMON_CONTROL_BUSY'],
  },
  {
    name: 'uncertain transition',
    respond: async (): Promise<DaemonControlResult> => ({
      code: 5, stdout: '', stderr: 'dsh-pi-tui daemon: TRANSITION_UNCERTAIN: manager state unavailable\n',
    }),
    settleOn: 'Verify the current state with:',
    includes: [
      'Outcome uncertain: the OS service manager state could not be confirmed.',
      'Verify the current state with: dsh --profile profile-a daemon status',
    ],
    excludes: ['The current Host is unchanged.', 'TRANSITION_UNCERTAIN'],
  },
  {
    name: 'partial success note',
    respond: async (): Promise<DaemonControlResult> => ({
      code: 4, stdout: '',
      stderr: 'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: enable failed\n'
        + 'dsh-pi-tui daemon: note: the profile unit is installed; retry with "daemon enable" after resolving the error\n',
    }),
    settleOn: 'The current Host is unchanged.',
    includes: [
      'OS service manager reported an error.',
      'The user service was installed, but enabling login autostart failed.',
      'error: dsh --profile profile-a daemon enable',
    ],
    excludes: ['MANAGER_OR_OS_FAILURE'],
  },
  {
    name: 'static unit notes',
    respond: async (): Promise<DaemonControlResult> => ({
      code: 0, stdout: 'profile=profile-a\nunit=example.service\nunit-file-state=static\n',
      stderr: 'dsh-pi-tui daemon: note: Linger could not be confirmed; query loginctl show-user <uid> -p Linger --value manually\n'
        + 'dsh-pi-tui daemon: note: the native unit-file-state is static; no login enablement was established. If desired, adjust the definition (for example add [Install] with WantedBy=default.target and reload), then run daemon enable again\n',
    }),
    settleOn: 'The current Host is unchanged.',
    includes: [
      'User service installed, but login autostart is not active (static unit).',
      'Linger status could not be confirmed;',
      'loginctl show-user <uid> -p Linger --value.',
      'Add an [Install] section with WantedBy=default.target, reload systemd',
      'profile-a daemon enable',
    ],
    excludes: ['unit-file-state=static', 'Linger could not be confirmed'],
  },
] as const

test.each(installOutcomeScenarios)(
  'a single install-and-enable Setup reports $name', async scenario => {
    const calls: ProfileDaemonAdminIntent[] = []
    const writes = (): ProfileDaemonAdminIntent[] => calls.filter(intent => intent.verb !== 'status')
    const h = setup({ remoteConfig: true, daemonAdmin: {
      profile: 'profile-a', platform: 'linux',
      run: async intent => {
        calls.push(intent)
        if (intent.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
        return await scenario.respond()
      },
    } })
    await h.remote!.ready
    await openHostRows(h)
    await key(h, 's')
    await settle(h, 'Linux choices', frame => frame.includes('Keep current setup'))
    for (let i = 0; i < 3; i++) await key(h, UP)
    await key(h, ENTER)
    const frame = await settle(h, 'terminal result', text => flat(text).includes(scenario.settleOn))
    const result = flat(frame)
    for (const expected of scenario.includes) assert.ok(result.includes(expected), `missing ${JSON.stringify(expected)} in:\n${frame}`)
    for (const forbidden of scenario.excludes) assert.ok(!result.includes(forbidden), `unexpected ${JSON.stringify(forbidden)} in:\n${frame}`)
    assert.deepEqual(writes(), [{ verb: 'install', autostart: true }])
    await key(h, ENTER)
    assert.equal(calls.filter(intent => intent.verb !== 'status').length, 1)
    h.dispose()
  },
)

test('a client aborted before the status read does not dispatch status', async () => {
  const abort = new AbortController()
  abort.abort()
  const calls: ProfileDaemonAdminIntent[] = []
  const h = setup({ remoteConfig: true, signal: abort.signal, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  const frame = await settle(h, 'aborted status read', text => text.includes('Status: Could not read service status'))
  assert.ok(flat(frame).includes('Status check was not attempted (Client is closing.).'))
  assert.deepEqual(calls, [])
  h.dispose()
})

test('a client aborted before a management action reports it not attempted', async () => {
  const abort = new AbortController()
  const calls: ProfileDaemonAdminIntent[] = []
  const h = setup({ remoteConfig: true, signal: abort.signal, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      if (intent.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
      return { code: 0, stdout: 'profile=profile-a\nunit=example.service\n', stderr: '' }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  await settle(h, 'Linux choices', frame => frame.includes('Keep current setup'))
  abort.abort()
  for (let i = 0; i < 3; i++) await key(h, UP)
  await key(h, ENTER)
  const frame = await settle(h, 'aborted action', text => flat(text).includes('not attempted'))
  const result = flat(frame)
  assert.ok(result.includes('Install and enable user service: not attempted'))
  assert.ok(result.includes('Client is closing.'))
  assert.ok(result.includes('unchanged.'))
  assert.deepEqual(calls, [{ verb: 'status' }])
  h.dispose()
})

test('a 44x16 Setup paints only fitting rows and confirms its visible default directly', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const h = setup({ columns: 44, rows: 16, remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      if (intent.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
      return { code: 0, stdout: 'profile=profile-a\nunit=example.service\n', stderr: '' }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  const frame = await settle(h, '44x16 Setup', text => text.includes('Service: Not installed'))
  for (const line of h.vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 44, `44x16 row exceeds 44 columns: ${JSON.stringify(line)}`)
  }
  assert.match(frame, /Confirm \[Enter\]/u)
  await key(h, ENTER)
  await settle(h, 'Later returns to Host rows', text => text.includes('Setup [S]'))
  assert.deepEqual(calls, [{ verb: 'status' }])
  h.dispose()
})

test.each([[75, 8], [44, 8]] as const)(
  'a %ix%i Setup reveals Confirm when the selected optional action scrolls into view', async (columns, rows) => {
    const calls: ProfileDaemonAdminIntent[] = []
    const h = setup({ columns, rows, remoteConfig: true, daemonAdmin: {
      profile: 'profile-a', platform: 'linux',
      run: async intent => {
        calls.push(intent)
        if (intent.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
        return { code: 0, stdout: 'profile=profile-a\nunit=example.service\n', stderr: '' }
      },
    } })
    await h.remote!.ready
    await openHostRows(h)
    await key(h, 's')
    await settle(h, 'short Setup', frame => frame.includes('Daemon setup'))
    assert.doesNotMatch(h.view(), /Confirm \[Enter\]/u, 'an off-screen selection cannot confirm')
    for (let i = 0; i < 3; i++) await key(h, UP)
    const frame = await settle(h, 'management choice in view', text => text.includes('Confirm [Enter]'))
    assert.ok(flat(frame).includes('Install and enable user service'))
    for (const line of h.vt.getViewport()) {
      assert.ok(visibleWidth(line) <= columns, `${columns}x${rows} row exceeds width: ${JSON.stringify(line)}`)
    }
    await key(h, ENTER)
    await settle(h, 'short action result', text => flat(text).includes('The current Host is unchanged.'))
    assert.deepEqual(calls, [{ verb: 'status' }, { verb: 'install', autostart: true }])
    h.dispose()
  },
)

test('the mouse wheel scrolls Setup detail and revokes an unreleased bar press', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const writes = (): ProfileDaemonAdminIntent[] => calls.filter(intent => intent.verb !== 'status')
  const h = setup({ columns: 75, rows: 8, remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      if (intent.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
      return {
        code: 0,
        stdout: 'profile=profile-a\nunit=example.service\nunit-file-state=static\n',
        stderr: 'dsh-pi-tui daemon: note: Linger could not be confirmed; query loginctl show-user <uid> -p Linger --value manually\n',
      }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  await settle(h, 'overflowing choosing view', text => text.includes('Service: Not installed'))
  const detail = paintedCell(h, 'Service: Not installed')
  const initial = h.view()
  for (let i = 0; i < 8 && !h.view().includes('> Later'); i += 1) await wheelAt(h, detail.x, detail.y, false)
  const scrolled = h.view()
  assert.notEqual(scrolled, initial, 'the wheel scrolls the choosing detail')
  assert.match(scrolled, /> Later/u)
  assert.match(scrolled, /Confirm \[Enter\]/u)
  const confirm = paintedCell(h, 'Confirm [Enter]')
  h.vt.sendInput(`\x1b[<0;${confirm.x};${confirm.y}M`)
  await h.vt.waitForRender()
  await wheelAt(h, detail.x, detail.y, true)
  h.vt.sendInput(`\x1b[<0;${confirm.x};${confirm.y}m`)
  await h.vt.waitForRender()
  assert.equal(writes().length, 0, 'the wheel revoked the pending bar confirmation')
  for (let i = 0; i < 3; i += 1) await key(h, UP)
  await settle(h, 'install-autostart selected', text => text.includes('Confirm [Enter]')
    && flat(text).includes('Install and enable user service'))
  await key(h, ENTER)
  const settled = await settle(h, 'settled overflowing result', text => text.includes('Daemon setup · Result'))
  assert.match(flat(settled), /User service installed,/u)
  const resultCell = paintedCell(h, 'Daemon setup · Result')
  for (let i = 0; i < 8 && h.view().includes('Daemon setup · Result'); i += 1) {
    await wheelAt(h, resultCell.x, resultCell.y, false)
  }
  assert.doesNotMatch(h.view(), /Daemon setup · Result/u, 'the wheel scrolls the settled result detail')
  assert.deepEqual(writes(), [{ verb: 'install', autostart: true }])
  h.dispose()
})

test('a late status result from a closed Setup visit cannot repaint a newer visit', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const responses: Array<PromiseWithResolvers<DaemonControlResult>> = []
  const h = setup({ remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: intent => {
      calls.push(intent)
      const pending = Promise.withResolvers<DaemonControlResult>()
      responses.push(pending)
      onTestFinished(() => pending.resolve({ code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }))
      return pending.promise
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  await settle(h, 'first loading', text => text.includes('Checking daemon service status'))
  assert.deepEqual(calls, [{ verb: 'status' }])
  await key(h, '\x1b')
  await settle(h, 'first visit closed', text => !text.includes('Checking daemon service status'))
  await key(h, 's')
  await settle(h, 'second loading', text => text.includes('Checking daemon service status'))
  assert.equal(calls.length, 2)
  responses[1]!.resolve({
    code: 0,
    stdout: daemonStatusStdout('linux', { unit: 'example.service', 'unit-state': 'inactive', 'unit-file-state': 'disabled' }),
    stderr: '',
  })
  await settle(h, 'second status settled', text => text.includes('Service: Installed'))
  responses[0]!.resolve({ code: 0, stdout: daemonStatusStdout('linux'), stderr: '' })
  await h.settleOwned()
  assert.match(h.view(), /Service: Installed/u)
  assert.doesNotMatch(h.view(), /Service: Not installed/u)
  h.dispose()
})

test('read-error Setup retries through keyboard and pointer selection into choosing', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const statusReplies = [
    { code: 4, stdout: '', stderr: 'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: manager unavailable\n' },
    { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' },
    { code: 5, stdout: '', stderr: 'dsh-pi-tui daemon: DAEMON_CONTROL_BUSY: busy\n' },
    { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' },
  ]
  let replyIndex = 0
  const h = setup({ remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async intent => {
      calls.push(intent)
      assert.equal(intent.verb, 'status', 'Setup reads status and never writes during retry')
      return statusReplies[replyIndex++]!
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  let frame = await settle(h, 'read-error view', text => flat(text).includes('Status: Could not read service status'))
  assert.ok(flat(frame).includes('OS service manager reported an error.'))
  assert.ok(flat(frame).includes('Run outside the TUI to inspect: dsh --profile profile-a daemon status'))
  assert.match(frame, /> Later/u)
  await key(h, UP)
  assert.equal(calls.length, 1, 'selecting Retry status check does not read yet')
  assert.match(h.view(), /> Retry status check/u)
  await key(h, ENTER)
  await settle(h, 'keyboard retry recovered', text => text.includes('Service: Not installed'))
  assert.equal(calls.length, 2)
  await key(h, '\x1b')
  await settle(h, 'setup dismissed', text => !text.includes('Service: Not installed') && text.includes('Setup [S]'))
  await key(h, 's')
  frame = await settle(h, 'second read-error view', text => flat(text).includes('Status: Could not read service status'))
  assert.match(frame, /> Later/u)
  await clickPainted(h, 'Retry status check')
  assert.equal(calls.length, 3, 'selecting the row alone does not read')
  assert.match(h.view(), /> Retry status check/u)
  await clickPainted(h, 'Confirm [Enter]')
  await settle(h, 'pointer retry recovered', text => text.includes('Service: Not installed'))
  assert.equal(calls.length, 4)
  assert.ok(calls.every(intent => intent.verb === 'status'))
  h.dispose()
})

test('an invoked ACP preference accepted by A is Could not confirm save, never attributed from B', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true, status: { state: 'enabled' } })
  await h.remote!.ready
  await stageAcpPreferenceConfirm(h)

  const received = h.remote!.holdReceipt()
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER) // the REAL ACP mutation applies On and holds its receipt
  await forwarded
  await received
  const aCalls = h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences')
  assert.equal(aCalls.length, 1)
  assert.equal(aCalls[0]!.destination, 'A')
  assert.match(h.view(), /Saving…/u, 'the admitted A request owns the pending phase')

  // B exposes the SAME revision and the SAME requested On value: B's value must
  // not turn A's accepted receipt into Verified.
  h.remote!.advanceB(true, 7)
  await settle(h, 'the pending page after the replacement', frame => /Saving…/u.test(frame))
  assert.doesNotMatch(h.view(), /Status\s+Saved/u, 'B cannot optimistically settle A')
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences').length, 1)
  h.remote!.releaseReceipt()
  await settle(h, 'the cross-generation unverified settlement', frame => /Status\s+Could not confirm save/u.test(frame))
  assert.match(h.view(), /Could not check the original Host after/u)
  assert.equal((await h.remote!.lastWrite())?.kind, 'accepted', 'the adapter really accepted the A write')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=acp-autostart value=On outcome=unverified/u,
    'the command owner keeps the accepted-but-unattributable outcome')
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences').length, 1,
    'A is never replayed and B receives no implicit mutation')
  h.dispose()
})

test('an unknown ACP receipt is Could not confirm save even when B matches the request', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true, status: { state: 'enabled' } })
  await h.remote!.ready
  await stageAcpPreferenceConfirm(h)

  const received = h.remote!.holdReceipt(true)
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  await received
  h.remote!.advanceB(true, 7)
  h.remote!.releaseReceipt()
  await settle(h, 'the unknown receipt settlement', frame => /Status\s+Could not confirm save/u.test(frame))
  assert.doesNotMatch(h.view(), /Status\s+Could not save/u, 'an uncertain post-invoke failure is never guessed as Not saved')
  assert.equal((await h.remote!.lastWrite())?.kind, 'outcome-unconfirmed', 'the adapter really lost the A receipt')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=acp-autostart value=On outcome=indeterminate/u,
    'the command owner keeps the unknown outcome')
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences').length, 1,
    'the uncertain A call is not replayed against B')
  h.dispose()
})

test('an accepted same-generation ACP write with a disagreeing readback is Could not confirm save', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true, status: { state: 'enabled' } })
  await h.remote!.ready
  await stageAcpPreferenceConfirm(h)
  h.remote!.acceptWithoutApply()
  await key(h, ENTER)
  await settle(h, 'the same-generation mismatch', frame => /Status\s+Could not confirm save/u.test(frame))
  assert.match(h.view(), /The Host now reads Off\./u)
  assert.equal((await h.remote!.lastWrite())?.kind, 'accepted', 'the adapter really accepted the write')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=acp-autostart value=On outcome=unverified/u,
    'the command owner keeps the accepted-but-disagreeing readback as unverified')
  const calls = h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.destination, 'A')
  h.dispose()
})

test('a pending ACP Config write Back does not revive or replay after its late completion', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true, status: { state: 'enabled' } })
  await h.remote!.ready
  await stageAcpPreferenceConfirm(h)

  const received = h.remote!.holdReceipt()
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  await received
  h.remote!.advanceB(true, 7)
  const write = h.remote!.lastWrite()
  assert.ok(write !== undefined)
  await key(h, '\x1b') // Back is allowed for a pending CONFIG write
  await settle(h, 'the Rows level after Back', frame => /Settings · Host · Rows/u.test(frame))
  h.remote!.releaseReceipt()
  // Wait for the real adapter write lifetime to settle AND the retired page's
  // owner to diagnose the terminal outcome; a painted Rows frame alone is not
  // proof that the late write finished.
  const lateOutcome = await write
  assert.equal(lateOutcome.kind, 'accepted', 'the late A receipt is known-accepted')
  await waitForFrame(
    () => h.diagnostics.join('\n'),
    text => /acp access preference write/u.test(text) && /outcome=unverified/u.test(text),
    () => h.vt.waitForRender(),
    'the retired page\'s late owner diagnostic',
  )
  assert.match(h.view(), /Settings · Host · Rows/u, 'Rows stays current after settlement')
  assert.doesNotMatch(h.view(), /Settings · Host · ACP access/u, 'the retired page never revives to paint its late outcome')
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-acp-preferences').length, 1,
    'late completion neither replays A nor issues a B write')
  h.dispose()
})

test('Host owns Daemon setup, Web UI, ACP access and Session log in order; Tools has no ACP row left', async () => {
  const h = setup({ columns: 200, rows: 50 })
  await openHostRows(h)
  const rows = h.view()
  const hostOrder = ['Daemon setup', 'Web UI', 'ACP access', 'Session log upload']
    .map(label => rows.split('\n').findIndex(line => line.includes(label)))
  for (const [index, position] of hostOrder.entries()) {
    assert.ok(position >= 0, `Host paints ${JSON.stringify(hostOrder[index])}:\n${rows}`)
  }
  assert.deepEqual([...hostOrder].sort((left, right) => left - right), hostOrder, 'Host keeps the frozen order')
  assert.doesNotMatch(rows, /Start ACP automatically|ACP Server/u, 'the retired rows are gone, not duplicated')

  await key(h, '\x1b') // rows -> the category rail
  await key(h, '\x1b[H') // Home makes the walk absolute (the rail keeps its selection)
  await selectSettingsCategory(h.vt, 'Tools')
  await key(h, ENTER)
  await settle(h, 'the Tools rows', frame => frame.includes('Visual tools'))
  const tools = h.view()
  for (const label of ['Visual tools', 'Shell execution', 'Web Search / Fetch']) {
    assert.ok(tools.includes(label), `Tools keeps ${label}`)
  }
  assert.doesNotMatch(tools, /ACP Server|Start ACP automatically/u, 'the retired ACP rows left Tools and Host')
  h.dispose()
})

test('the /acp deep link mounts the ONE ACP access page in the SAME lease and writes nothing on open', async () => {
  const h = setup({ status: { state: 'disabled' } })
  const resultPromise = h.invoke('acp') as Promise<{ kind: string }>
  // The page paints before its asynchronous Host status read settles; wait for
  // the read (the same condition `openAcpAccess` uses) before asserting the action.
  await settle(h, 'the /acp deep link page', frame => frame.includes('Settings · Host · ACP access')
    && frame.includes('Current Host') && !frame.includes('Checking…'))
  const result = await resultPromise
  assert.deepEqual(result, { kind: 'success' })
  assert.match(h.view(), /> Enable ACP/mu, 'the disabled Host offers its ONE runtime action')
  assert.match(h.view(), /Client Setup/u)
  assert.equal(h.app.overlayGraphState().handles, 0, 'ONE Settings lease: no second overlay is mounted')
  assert.equal(h.acp.setEnabledCalls.length, 0, 'opening the page dispatches no Host write')
  assert.deepEqual(h.pref.writes, [], 'opening the page writes no preference')
  assert.deepEqual(h.copied, [], 'opening the page copies nothing')
  h.dispose()
})

test('the page toggles the live listener through ONE Host write and repaints the read-back', async () => {
  const h = setup({ status: { state: 'disabled' } })
  await openHostRows(h)
  await openAcpAccess(h)
  assert.match(h.view(), /Listener\s+Disabled/u)
  await key(h, ENTER) // Enable ACP
  await settle(h, 'the verified enable', frame => /Status\s+ACP enabled/u.test(frame))
  assert.deepEqual(h.acp.setEnabledCalls, [true], 'exactly ONE Host toggle')
  assert.match(h.view(), /Listener\s+Enabled/u)
  assert.match(h.view(), /Copy client command/u)
  assert.match(h.view(), /Disable ACP…/u)
  // The verified enable retires the vanished `Enable` row and the runtime
  // Disable verb is the page's first focus.
  assert.match(h.view(), /> Disable ACP…/mu)
  await key(h, ENTER) // stage the confirmation only
  assert.match(h.view(), /Disable the local ACP listener\?/u)
  assert.deepEqual(h.acp.setEnabledCalls, [true], 'the first step never writes')
  await key(h, '\x1b') // cancel
  assert.match(h.view(), /Listener\s+Enabled/u)
  assert.deepEqual(h.acp.setEnabledCalls, [true])
  h.dispose()
})

test('the next-start preference writes through the EXISTING acp-autostart revision writer', async () => {
  const h = setup({ status: { state: 'enabled' } })
  await openHostRows(h)
  await openAcpAccess(h)
  await highlightRow(h, 'Start automatically')
  await key(h, ENTER) // candidates
  assert.match(h.view(), /Choose the value the next Host start applies:/u)
  await key(h, ENTER) // stage the opposite (On)
  assert.match(h.view(), /Save the next Host start preference as On\?/u)
  assert.deepEqual(h.pref.writes, [], 'the ladder staged zero writes')
  await key(h, ENTER) // Confirm save
  await settle(h, 'the verified preference', frame => /Status\s+Saved/u.test(frame))
  assert.deepEqual(h.pref.writes, [true], 'the existing writer received the value once')
  assert.deepEqual(h.pref.revisions, [1], 'the captured revision is the decision fence')
  assert.match(h.view(), /Start automatically\s+On · Change…/u, 'the persisted fact is re-read')
  assert.deepEqual(h.acp.setEnabledCalls, [], 'a preference save never toggles the running Host')
  h.dispose()
})

test('a non-current configuration leaves the next-start preference read-only with zero writes', async () => {
  const h = setup({ status: { state: 'enabled' }, readiness: 'stale' })
  await openHostRows(h)
  await openAcpAccess(h)
  assert.match(h.view(), /Start automatically\s+Off \(default\) · last known/u)
  assert.doesNotMatch(h.view(), /Change…/u, 'no edit affordance under a non-current authority')
  assert.match(h.view(), /The Host configuration is stale; the next-start preference is read-only\./u)
  await key(h, ENTER)
  assert.deepEqual(h.pref.writes, [])
  assert.deepEqual(h.acp.setEnabledCalls, [])
  h.dispose()
})

/** The ONE next-start ladder every write-classification case uses. */
async function confirmAcpPreference(h: Harness): Promise<void> {
  await openHostRows(h)
  await openAcpAccess(h)
  await highlightRow(h, 'Start automatically')
  await key(h, ENTER) // candidates
  await key(h, ENTER) // stage On
  await key(h, ENTER) // Confirm save
}

test('a typed refusal is Could not save while an unknown settlement is Could not confirm save', async () => {
  const rejected = setup({ status: { state: 'enabled' } })
  rejected.pref.outcome = { kind: 'rejected', reason: 'the Host settings authority changed before dispatch' }
  await confirmAcpPreference(rejected)
  await settle(rejected, 'the refused preference', frame => /Status\s+Could not save/u.test(frame))
  assert.match(rejected.view(), /authority changed before dispatch/u)
  rejected.dispose()

  const conflict = setup({ status: { state: 'enabled' } })
  conflict.pref.outcome = { kind: 'conflict', reason: 'the Host settings section changed since it was read' }
  await confirmAcpPreference(conflict)
  await settle(conflict, 'the conflicted preference', frame => /Status\s+Could not save/u.test(frame))
  assert.match(conflict.view(), /section changed since it was read/u)
  conflict.dispose()

  const unknown = setup({ status: { state: 'enabled' } })
  unknown.pref.outcome = { kind: 'outcome-unconfirmed', reason: 'the settings reply was lost after dispatch' }
  await confirmAcpPreference(unknown)
  await settle(unknown, 'the unconfirmed preference', frame => /Status\s+Could not confirm save/u.test(frame))
  assert.match(unknown.view(), /settings reply was lost after dispatch/u)
  unknown.dispose()
})


test('the Copy action is the proven Profile command and never reaches the Host', async () => {
  const h = setup({ status: { state: 'enabled' }, profile: 'work profile' })
  await openHostRows(h)
  await openAcpAccess(h)
  await highlightRow(h, 'Copy client command')
  assert.match(h.view(), /> Copy client command/mu)
  assert.match(h.view(), /dsh --profile 'work profile' acp stdio/u)
  const readsBefore = h.acp.reads
  await key(h, ENTER)
  await settle(h, 'the copied client command', frame => /Status\s+Client command copied/u.test(frame))
  assert.deepEqual(h.copied, ["dsh --profile 'work profile' acp stdio"])
  assert.equal(h.acp.reads, readsBefore, 'a Client-local copy performs no Host read')
  assert.deepEqual(h.acp.setEnabledCalls, [], 'a copy performs no Host write')
  assert.deepEqual(h.pref.writes, [], 'a copy performs no preference write')
  h.dispose()
})

test('without a proven Profile the page states the limitation and offers no Copy target', async () => {
  const h = setup({ status: { state: 'enabled' }, profile: undefined })
  await openHostRows(h)
  await openAcpAccess(h)
  assert.doesNotMatch(h.view(), /Copy client command/u)
  assert.match(h.view(), /Client command unavailable · Profile identity not verified/u)
  await key(h, ENTER) // the enabled first focus is the ONE runtime action
  await settle(h, 'the staged disable confirmation', frame => frame.includes('Disable the local ACP listener?'))
  await key(h, '\x1b')
  assert.deepEqual(h.copied, [])
  h.dispose()
})

test('a Host replacement during the live preflight is a definitive zero-write Not changed', async () => {
  const h = setup({ status: { state: 'disabled' }, holdSecondAcpRead: true })
  await openHostRows(h)
  await openAcpAccess(h)
  assert.match(h.view(), /> Enable ACP/mu)
  await key(h, ENTER) // Enable ACP: the live preflight read is held unresolved
  assert.match(h.view(), /Waiting for the answer…/u)
  // Host A is replaced by Host B while the preflight has NOT invoked a write.
  h.acp.status = { state: 'enabled' }
  h.bumpGeneration()
  await settle(h, 'the definitive pre-dispatch word', frame => /Status\s+Not changed/u.test(frame))
  assert.match(h.view(), /the Host changed before the request was sent/u)
  assert.doesNotMatch(h.view(), /Could not confirm change/u)
  assert.deepEqual(h.acp.setEnabledCalls, [], 'no Host write was invoked before the preflight settled')
  h.releaseAcpReads()
  await settle(h, 'the replacement Host fact', frame => /Listener\s+Enabled/u.test(frame))
  assert.match(h.view(), /> Copy client command/mu, 'the retained Client-local Copy stays a valid selection')
  assert.deepEqual(h.acp.setEnabledCalls, [], 'the stale preflight reply never dispatches')
  h.dispose()
})

test('a Host generation change repaints the new Host fact and never reuses the old action', async () => {
  const h = setup({ status: { state: 'disabled' } })
  await openHostRows(h)
  await openAcpAccess(h)
  assert.match(h.view(), /> Enable ACP/mu)
  // The Host is replaced while the page is open; the new Host's listener is ON.
  h.acp.status = { state: 'enabled' }
  h.bumpGeneration()
  await settle(h, 'the new Host fact', frame => /Listener\s+Enabled/u.test(frame))
  assert.deepEqual(h.acp.setEnabledCalls, [], 'the rollover itself writes nothing')
  assert.match(h.view(), /> Disable ACP…/mu, 'the new Host offers its own enabled-state action')
  h.dispose()
})

test('a /acp first frame without one real Detail row reports the command error and starts no read', async () => {
  const h = setup({ columns: 200, rows: 2, status: { state: 'disabled' } })
  const pending = h.invoke('acp') as Promise<{ readonly kind: string; readonly text?: string }>
  await settle(h, 'the closed refused lease', frame => !frame.includes('Settings ·'))
  const result = await pending
  assert.equal(result.kind, 'error', 'the command reports its real failure')
  assert.match(result.text ?? '', /could not open ACP access/u)
  assert.doesNotMatch(h.view(), /Settings ·/u, 'the failed lease is closed, never a silent Rows fallback')
  assert.equal(h.acp.reads, 0, 'no Host read starts without a real Detail grant')
  assert.equal(h.app.overlayGraphState().handles, 0)
  h.dispose()
})

test('a mounted preflight write can be left by the page Back and never invokes the Host', async () => {
  const h = setup({ status: { state: 'disabled' }, holdSecondAcpRead: true })
  await openHostRows(h)
  await openAcpAccess(h)
  assert.match(h.view(), /> Enable ACP/u)
  await key(h, ENTER) // Enable ACP: the live preflight read is held
  await settle(h, 'the pending preflight', frame => frame.includes('Waiting for the answer…'))
  assert.equal(h.acp.reads, 2)
  await key(h, '\x1b') // the page's own explicit Back leaves the tenant
  await settle(h, 'the Host Rows level', frame => frame.includes('Settings · Host · Rows'))
  h.releaseAcpReads()
  await h.settleOwned()
  await h.vt.waitForRender()
  assert.deepEqual(h.acp.setEnabledCalls, [], 'the retired preflight never invoked a Host mutation')
  assert.match(h.view(), /Settings · Host · Rows/u, 'the late preflight reply never revives the page')
  assert.doesNotMatch(h.view(), /Waiting for the answer…/u)
  h.dispose()
})

test('a mounted invoked write can be left by the page Back while its owner settles', async () => {
  const h = setup({ status: { state: 'disabled' }, holdAcpWrite: true })
  await openHostRows(h)
  await openAcpAccess(h)
  await key(h, ENTER) // Enable ACP: `setEnabled` is really invoked and held
  await settle(h, 'the pending invoked write', frame => frame.includes('Waiting for the answer…'))
  assert.deepEqual(h.acp.setEnabledCalls, [true], 'the real Host write was invoked exactly once')
  await key(h, '\x1b') // the page's documented pending exit
  await settle(h, 'the Host Rows level', frame => frame.includes('Settings · Host · Rows'))
  h.releaseAcpWrite()
  await h.settleOwned()
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Host · Rows/u, 'the late settlement never revives the page')
  assert.doesNotMatch(h.view(), /Waiting for the answer…/u)
  assert.deepEqual(h.acp.setEnabledCalls, [true], 'the dispatched write is never cancelled or replayed')
  h.dispose()
})

// ── SUX #885 SCF: the three scalar Config decisions on the SAME real queue ───

/** Open `/web` and stage its next-start On confirmation. */
async function stageWebPreferenceConfirm(h: Harness): Promise<void> {
  void h.invoke('web')
  await settle(h, 'the Web UI page', frame => /Settings · Host · Web UI/u.test(frame))
  await highlightRow(h, 'Start automatically')
  await key(h, ENTER) // candidates
  await key(h, ENTER) // stage On
  assert.match(h.view(), /Save the next Host start preference as On\?/u)
}

/** Open the Tools Rows level and the Visual tools inline choice. */
async function openVisualChoice(h: Harness): Promise<void> {
  h.invoke('settings')
  await settle(h, 'the Settings rail', frame => frame.includes('Settings ·'))
  await selectSettingsCategory(h.vt, 'Tools')
  await key(h, ENTER) // categories -> rows
  await key(h, ENTER) // writable row -> L2 inline choice
  await settle(h, 'the Visual tools choice', frame => /Choose value/u.test(frame))
}

const scalarCalls = (h: Harness, ns: string): number =>
  h.remote!.calls().filter(call => call.ns === ns).length

test('a queued Web next-start decision is fenced at the REAL Remote queue head', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await stageWebPreferenceConfirm(h)

  const entered = h.remote!.holdPredecessor()
  const predecessor = h.remote!.submitSibling()
  await entered
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER) // Confirm save: A is admitted and queued
  await forwarded
  assert.equal(scalarCalls(h, 'pi-tui-web-preferences'), 0, 'A is queued; no Web RPC yet')

  // B exposes the SAME revision and value; release the predecessor.
  h.remote!.advanceB(false, 7, { web: { autoStart: false, revision: 4 } })
  h.remote!.releasePredecessor()
  await predecessor
  assert.equal(h.remote!.siblingValue('A'), 9, 'the predecessor stayed on Host A')
  assert.equal(h.remote!.siblingValue('B'), 8, 'Host B received no queued A work')
  await settle(h, 'the Web queue-head refusal', frame => /Status\s+Could not save/u.test(frame))
  assert.equal(scalarCalls(h, 'pi-tui-web-preferences'), 0,
    'the old A intent dispatched ZERO Web mutations against B')
  assert.match(h.view(), /Start automatically\s+Off\b/u, 'B keeps its own Off value')

  // A fresh explicit B gesture is the only request that reaches B.
  await highlightRow(h, 'Start automatically')
  await key(h, ENTER)
  await key(h, ENTER)
  await key(h, ENTER)
  await settle(h, 'the fresh Web verification', frame => /Status\s+Saved/u.test(frame))
  assert.equal(scalarCalls(h, 'pi-tui-web-preferences'), 1, 'exactly ONE Web mutation, by the fresh B intent')
  const call = h.remote!.calls().find(entry => entry.ns === 'pi-tui-web-preferences')!
  assert.equal(call.revision, 4)
  assert.equal(call.destination, 'B')
  assert.equal(h.remote!.scalarForwarded().at(-1)!.generation, h.remote!.currentGeneration(),
    'the fresh request carried the CURRENT B authority identity')
  h.dispose()
})

test('a queued Visual tools decision is fenced at the REAL Remote queue head', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await openVisualChoice(h)
  await key(h, DOWN) // On -> Off
  const entered = h.remote!.holdPredecessor()
  const predecessor = h.remote!.submitSibling()
  await entered
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  assert.equal(scalarCalls(h, 'pi-tui-visual-tools'), 0, 'A is queued; no visual-tools RPC yet')

  h.remote!.advanceB(false, 7, { visual: { enabled: true, revision: 3 } })
  h.remote!.releasePredecessor()
  await predecessor
  assert.equal(h.remote!.siblingValue('A'), 9, 'the predecessor stayed on Host A')
  assert.equal(h.remote!.siblingValue('B'), 8, 'Host B received no queued A work')
  await settle(h, 'the Visual tools queue-head refusal', frame => /Could not save/u.test(frame))
  assert.equal(scalarCalls(h, 'pi-tui-visual-tools'), 0, 'the old A intent dispatched ZERO visual-tools mutations against B')

  await key(h, ENTER) // fresh explicit Change against the current B row
  await key(h, DOWN)
  await key(h, ENTER)
  await settle(h, 'the fresh Visual tools verification', frame => /\bSaved\b/u.test(frame))
  assert.equal(scalarCalls(h, 'pi-tui-visual-tools'), 1, 'exactly ONE visual-tools mutation, by the fresh B intent')
  const call = h.remote!.calls().find(entry => entry.ns === 'pi-tui-visual-tools')!
  assert.equal(call.revision, 3)
  assert.equal(call.destination, 'B')
  h.dispose()
})

test('an accepted Web write whose readback belongs to B is Could not confirm save, never Saved', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await stageWebPreferenceConfirm(h)

  const received = h.remote!.holdReceipt()
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER) // the real A mutation applies On and holds its receipt
  await forwarded
  await received
  h.remote!.advanceB(true, 7, { web: { autoStart: true, revision: 4 } })
  h.remote!.releaseReceipt()
  await settle(h, 'the cross-generation Web settlement', frame => /Status\s+Could not confirm save/u.test(frame))
  assert.match(h.view(), /Could not check the original Host after/u)
  assert.equal((await h.remote!.lastWrite())?.kind, 'accepted', 'the adapter really accepted the A write')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=web-autostart value=On outcome=unverified/u,
    'the command owner keeps the accepted Web write as unverified')
  assert.equal(scalarCalls(h, 'pi-tui-web-preferences'), 1, 'A is never replayed and B receives no implicit mutation')
  h.dispose()
})

test('an accepted Visual tools write whose readback belongs to B is Could not confirm save', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await openVisualChoice(h)
  await key(h, DOWN)

  const received = h.remote!.holdReceipt()
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  await received
  h.remote!.advanceB(false, 7, { visual: { enabled: false, revision: 3 } })
  h.remote!.releaseReceipt()
  await settle(h, 'the cross-generation Visual tools settlement', frame => /Could not confirm save/u.test(frame))
  assert.equal(scalarCalls(h, 'pi-tui-visual-tools'), 1, 'A is never replayed')
  assert.equal((await h.remote!.lastWrite())?.kind, 'accepted', 'the adapter really accepted the A write')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=visual-tools value=Off outcome=unverified/u,
    'the command owner keeps the accepted Visual tools write as unverified')
  h.dispose()
})

test('an unknown Web receipt keeps B\'s own Off value and stays Could not confirm save', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await stageWebPreferenceConfirm(h)
  const received = h.remote!.holdReceipt(true)
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  await received
  // B keeps the ORIGINAL Off value at the same revision: an old classifier
  // reading B's value would call this a refusal, but the receipt is unknown.
  h.remote!.advanceB(false, 7, { web: { autoStart: false, revision: 4 } })
  h.remote!.releaseReceipt()
  await settle(h, 'the unknown Web receipt', frame => /Status\s+Could not confirm save/u.test(frame))
  assert.doesNotMatch(h.view(), /Status\s+Could not save/u)
  assert.equal((await h.remote!.lastWrite())?.kind, 'outcome-unconfirmed', 'the adapter really lost the A receipt')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=web-autostart value=On outcome=indeterminate/u,
    'the command owner keeps the unknown Web outcome')
  assert.doesNotMatch(h.view(), /Status\s+Saved/u)
  assert.match(h.view(), /The change may have been saved\. Refresh and check\./u)
  assert.equal((h.view().match(/The change may have been saved\. Refresh and check\./gu) ?? []).length, 1)
  const calls = h.remote!.calls().filter(call => call.ns === 'pi-tui-web-preferences')
  assert.equal(calls.length, 1, 'exactly the A request, never replayed')
  assert.equal(calls[0]!.destination, 'A')
  assert.equal(calls[0]!.revision, 4)
  assert.deepEqual(calls[0]!.ops, [{ op: 'set', path: ['autoStart'], value: true }])
  h.dispose()
})

test('an unknown Visual tools receipt keeps B\'s own On value and stays Could not confirm save', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await openVisualChoice(h)
  await key(h, DOWN)
  const received = h.remote!.holdReceipt(true)
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  await received
  h.remote!.advanceB(false, 7, { visual: { enabled: true, revision: 3 } })
  h.remote!.releaseReceipt()
  await settle(h, 'the unknown Visual tools receipt', frame => /Could not confirm save/u.test(frame))
  assert.doesNotMatch(h.view(), /Could not save/u)
  assert.equal((await h.remote!.lastWrite())?.kind, 'outcome-unconfirmed', 'the adapter really lost the A receipt')
  assert.match(h.diagnostics.join('\n'),
    /settings write.*field=visual-tools value=Off outcome=indeterminate/u,
    'the command owner keeps the unknown Visual tools outcome')
  assert.doesNotMatch(h.view(), /\bSaved\b/u)
  assert.match(h.view(), /The change may have been saved\. Refresh and check\./u)
  assert.equal((h.view().match(/The change may have been saved\. Refresh and check\./gu) ?? []).length, 1)
  assert.doesNotMatch(h.view(), /Status\s+Could not confirm save/u, 'the Root scalar has no Status label')
  const calls = h.remote!.calls().filter(call => call.ns === 'pi-tui-visual-tools')
  assert.equal(calls.length, 1, 'exactly the A request, never replayed')
  assert.equal(calls[0]!.destination, 'A')
  assert.equal(calls[0]!.revision, 3)
  assert.deepEqual(calls[0]!.ops, [{ op: 'set', path: ['enabled'], value: false }])
  h.dispose()
})

test('an accepted but unapplied write is Could not confirm save on both remaining real scalar branches', async () => {
  const cases = [
    {
      ns: 'pi-tui-web-preferences',
      prepare: async (h: Harness) => { await stageWebPreferenceConfirm(h) },
      expected: /Status\s+Could not confirm save/u,
    },
    {
      ns: 'pi-tui-visual-tools',
      prepare: async (h: Harness) => { await openVisualChoice(h); await key(h, DOWN) },
      expected: /Could not confirm save/u,
    },
  ] as const
  for (const item of cases) {
    const h = setup({ columns: 200, rows: 44, remoteConfig: true })
    await h.remote!.ready
    await item.prepare(h)
    // The genuine accepted receipt, no Host replacement: the readback simply
    // still carries the base value.
    h.remote!.acceptWithoutApply()
    await key(h, ENTER)
    await settle(h, `the unapplied ${item.ns} settlement`, frame => item.expected.test(frame))
    assert.doesNotMatch(h.view(), /Status\s+Could not save/u, 'an accepted mismatch is never a refusal')
    assert.equal((await h.remote!.lastWrite())?.kind, 'accepted', 'the adapter really accepted the write')
    const ownerPattern = item.ns === 'pi-tui-web-preferences'
      ? /settings write.*field=web-autostart value=On outcome=unverified/u
      : /settings write.*field=visual-tools value=Off outcome=unverified/u
    assert.match(h.diagnostics.join('\n'), ownerPattern,
      'the command owner keeps the accepted-but-unapplied outcome')
    assert.doesNotMatch(h.view(), /Status\s+Saved/u)
    const calls = h.remote!.calls().filter(call => call.ns === item.ns)
    assert.match(h.view(), /The change may have been saved\. Refresh and check\./u)
    assert.equal((h.view().match(/The change may have been saved\. Refresh and check\./gu) ?? []).length, 1,
      'the recovery sentence is projected once')
    if (item.ns !== 'pi-tui-web-preferences') {
      assert.doesNotMatch(h.view(), /Status\s+Could not confirm save/u, 'the Root scalar has no Status label')
    }
    assert.equal(calls.length, 1, 'one invocation on the same authority')
    assert.equal(calls[0]!.destination, 'A')
    h.dispose()
  }
})

test('a pending Web preference Back does not revive or replay after its late completion', async () => {
  const h = setup({ columns: 200, rows: 44, remoteConfig: true })
  await h.remote!.ready
  await stageWebPreferenceConfirm(h)

  const received = h.remote!.holdReceipt()
  const forwarded = h.remote!.nextForwarded()
  await key(h, ENTER)
  await forwarded
  await received
  h.remote!.advanceB(true, 7, { web: { autoStart: true, revision: 4 } })
  const write = h.remote!.lastWrite()
  assert.ok(write !== undefined)
  await key(h, '\x1b') // Back is allowed for a pending CONFIG write
  await settle(h, 'the Host Rows after Web Back', frame => /Settings · Host · Rows/u.test(frame))
  h.remote!.releaseReceipt()
  const late = await write
  assert.equal(late.kind, 'accepted', 'the late A receipt is known-accepted')
  await waitForFrame(
    () => h.diagnostics.join('\n'),
    text => /web ui preference write/u.test(text) && /outcome=unverified/u.test(text),
    () => h.vt.waitForRender(),
    'the retired Web page late-owner diagnostic',
  )
  assert.match(h.view(), /Settings · Host · Rows/u, 'Rows stays current after settlement')
  assert.doesNotMatch(h.view(), /Settings · Host · Web UI/u, 'the retired page never revives')
  assert.equal(h.remote!.calls().filter(call => call.ns === 'pi-tui-web-preferences').length, 1,
    'late completion neither replays A nor issues a B write')
  h.dispose()
})


// The Settings route is real; the native manager's command transport alone is
// replaced. The actual controller writes and verifies the owned definition.
test('manual Linux Setup installs and enables the bound profile without a backend write or Host action', async t => {
  if (process.platform !== 'linux') t.skip('Linux systemd user-unit tests require Linux')
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('daemon-setup-')
  const accountHome = life.tempDir('daemon-setup-account-')
  const profileDir = join(root, 'profiles', 'profile-a')
  const packageRoot = join(root, 'package')
  const anchorDir = join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(join(profileDir, 'node_modules', '@xmoon76'), { recursive: true })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true })
  mkdirSync(anchorDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'profile-a' }))
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.9' }))
  writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'export {}\n')
  writeFileSync(join(packageRoot, 'dist', 'local-client.mjs'), 'export {}\n')
  writeFileSync(join(anchorDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  symlinkSync(packageRoot, join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'), 'dir')
  const profile: DaemonControlProfile = {
    name: 'profile-a',
    dir: profileDir,
    home: root,
    installAnchor: join(anchorDir, 'package.json'),
    packageRoot,
    dshVersion: '0.2.2-rc.5',
  }
  const scope = inspectInstalledProfileScope({
    dshHome: profile.home, profileDir: profile.dir, packageRoot: profile.packageRoot, dshVersion: profile.dshVersion,
  })
  const unitDir = join(accountHome, '.config', 'systemd', 'user')
  const unitName = buildUnitName(profile.name, scope.scopeId)
  const calls: string[][] = []
  let loaded = false
  let enabled = false
  const reloadEntered = Promise.withResolvers<void>()
  const reload = Promise.withResolvers<void>()
  onTestFinished(() => reload.resolve())
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    calls.push([...args])
    let stdout = ''
    if (args.includes('UnitPath')) stdout = unitDir
    else if (args.includes('daemon-reload')) {
      reloadEntered.resolve()
      await reload.promise
      loaded = true
    }
    else if (args.includes('enable')) enabled = true
    else if (args.includes('show')) stdout = [
      `LoadState=${loaded ? 'loaded' : 'not-found'}`, 'ActiveState=inactive',
      `FragmentPath=${loaded ? join(unitDir, unitName) : ''}`,
      'DropInPaths=', 'MainPID=0', `UnitFileState=${enabled ? 'enabled' : 'disabled'}`, '',
    ].join('\n')
    else assert.fail('Unexpected native operation: ' + args.join(' '))
    return { kind: 'exited', code: 0, stdout, stderr: '' }
  }
  const admin = createProfileDaemonAdmin(profile, {
    platform: 'linux', unitDir, systemctl,
    lingerState: async () => 'no',
    readRecord: () => undefined,
    authenticate: async () => { assert.fail('Setup must not authenticate a Host') },
  })
  const h = setup({ remoteConfig: true, daemonAdmin: admin })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  await settle(h, 'manual Setup', frame => frame.includes('Install and enable user service'))
  assert.equal(calls.length, 0)
  await key(h, ENTER) // Later, not a manager call
  await settle(h, 'Setup dismissed', frame => !frame.includes('Service: Not installed') && frame.includes('Setup [S]'))
  assert.equal(calls.length, 0)
  await key(h, 's')
  await settle(h, 'reopened Setup', frame => frame.includes('Install and enable user service'))
  await key(h, UP)
  await key(h, UP)
  await key(h, UP)
  assert.equal(calls.length, 0, 'changing the candidate never dispatches')
  await key(h, ENTER)
  await reloadEntered.promise
  assert.ok(calls.some(args => args.includes('daemon-reload')))
  assert.equal(calls.filter(args => args.includes('enable')).length, 0, 'enable waits for the actual install result')
  reload.resolve()
  const frame = await settle(h, 'native installation and enablement result',
    text => flat(text).includes('User service installed and enabled for login startup.'))
  const result = flat(frame)
  assert.ok(result.includes('Linger is disabled for this user.'))
  assert.ok(result.includes('loginctl enable-linger'))
  assert.doesNotMatch(result, /profile=profile-a|unit-file-state=enabled/u)
  assert.equal(inspectOwnedProfileUnit(scope, profile.name, unitDir).kind, 'owned')
  assert.equal(calls.filter(args => args.includes('enable')).length, 1)
  assert.ok(calls.every(args => !args.some(arg => ['start', 'stop', 'restart', '--now'].includes(arg))))
  assert.equal(scalarCalls(h, 'tui-startup'), 0)
  await key(h, ENTER) // Done, never a second commit
  await settle(h, 'result dismissed', text => !flat(text).includes('User service installed and enabled for login startup.'))
  assert.equal(calls.filter(args => args.includes('enable')).length, 1)
  h.dispose()
})

test.each([
  ['linux', 'install-only (saved Daemon, then Config unavailable)', 2, { verb: 'install' }, 'User service installed (login autostart not enabled).'],
  ['darwin', 'autostart', 3, { verb: 'install', autostart: true }, 'Existing LaunchAgent preserved (automatic startup applies only to a new installation).'],
  ['darwin', 'install-only', 2, { verb: 'install' }, 'LaunchAgent installed (manual startup).'],
  ['win32', 'autostart', 3, { verb: 'install', autostart: true }, 'Existing Windows login task preserved.'],
] as const)('manual %s Setup %s dispatches only the selected operation', async (platform, _choice, up, intent, expected) => {
  const calls: ProfileDaemonAdminIntent[] = []
  const writes = (): ProfileDaemonAdminIntent[] => calls.filter(request => request.verb !== 'status')
  // One existing platform case also exercises the two independent manual
  // entry contracts: a saved Daemon preference and loss of Config authority.
  const savedDaemon = platform === 'linux'
  const h = setup({ remoteConfig: true, ...(savedDaemon ? { remoteInitialBackend: 'daemon' as const } : {}), daemonAdmin: {
    profile: 'profile-a', platform,
    run: async request => {
      calls.push(request)
      if (request.verb === 'status') return { code: 0, stdout: daemonStatusStdout(platform), stderr: '' }
      const preserved = request.verb === 'install' && request.autostart === true
      return {
        code: 0,
        stdout: 'profile=profile-a\nunit=example.service\n',
        stderr: preserved
          ? 'dsh-pi-tui daemon: note: existing definition preserved; --autostart applies only to a new installation\n'
          : '',
      }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  let statusReads = 0
  const confirmManualSetup = async (previousWrites: number): Promise<void> => {
    await key(h, 's')
    await settle(h, 'Setup choices', frame => frame.includes('Keep current setup'))
    statusReads += 1
    assert.equal(calls.filter(request => request.verb === 'status').length, statusReads,
      'each opening performs one read-only status check')
    for (let i = 0; i < up; i++) await key(h, UP)
    assert.equal(writes().length, previousWrites, 'selection alone never dispatches')
    await key(h, ENTER)
    const frame = await settle(h, 'reported result', frame => flat(frame).includes(expected))
    assert.deepEqual(writes(), Array.from({ length: previousWrites + 1 }, () => intent))
    assert.ok(!flat(frame).includes('existing definition preserved'), 'raw CLI notes are not painted')
    await key(h, ENTER)
    await settle(h, 'returned to Backend', frame => !flat(frame).includes(expected) && frame.includes('Setup [S]'))
  }
  if (savedDaemon) {
    assert.match(h.view(), /Daemon setup/u)
    assert.match(h.view(), /Config Ready/u)
  }
  await confirmManualSetup(0)
  if (savedDaemon) {
    h.bumpGeneration(false)
    assert.equal(h.remote!.readiness(), 'unavailable')
    await key(h, 'r')
    await settle(h, 'Backend Config no longer writable', frame => frame.includes('Config Unavailable'))
    await confirmManualSetup(1)
    assert.equal(h.remote!.readiness(), 'unavailable', 'the second local operation does not restore Config authority')
  }
  assert.equal(scalarCalls(h, 'tui-startup'), 0)
  assert.equal(h.remote!.scalarForwarded().length, 0)
  assert.deepEqual(h.backendTransitions(), [])
  h.dispose()
})

test('a refused install reports a readable failure and cannot dispatch again from the result', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const h = setup({ remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async request => {
      calls.push(request)
      if (request.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
      return { code: 3, stdout: '', stderr: 'dsh-pi-tui daemon: IDENTITY_OR_OWNERSHIP_REFUSED: foreign unit\n' }
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  await settle(h, 'Linux Setup', frame => frame.includes('Install and enable user service'))
  for (let i = 0; i < 3; i++) await key(h, UP)
  await key(h, ENTER)
  const frame = await settle(h, 'install refusal', text => flat(text).includes('The current Host is unchanged.'))
  const result = flat(frame)
  assert.ok(result.includes('Action refused: existing service definition or process is not owned by this profile.'))
  assert.ok(result.includes('foreign unit'))
  assert.ok(!result.includes('IDENTITY_OR_OWNERSHIP_REFUSED'))
  await key(h, ENTER)
  await settle(h, 'returned to Host rows', text => text.includes('Setup [S]'))
  assert.deepEqual(calls, [{ verb: 'status' }, { verb: 'install', autostart: true }])
  h.dispose()
})

test('closing a pending Setup does not cancel its authorized action or repaint a successor visit', async () => {
  const calls: ProfileDaemonAdminIntent[] = []
  const install = Promise.withResolvers<DaemonControlResult>()
  onTestFinished(() => install.resolve({ code: 3, stdout: '', stderr: '' }))
  const h = setup({ remoteConfig: true, daemonAdmin: {
    profile: 'profile-a', platform: 'linux',
    run: async request => {
      calls.push(request)
      if (request.verb === 'status') return { code: 0, stdout: daemonStatusStdout('linux'), stderr: '' }
      assert.deepEqual(request, { verb: 'install', autostart: true })
      return await install.promise
    },
  } })
  await h.remote!.ready
  await openHostRows(h)
  await key(h, 's')
  await settle(h, 'Linux Setup', frame => frame.includes('Install and enable user service'))
  for (let i = 0; i < 3; i++) await key(h, UP)
  await key(h, ENTER)
  await settle(h, 'pending install', frame => frame.includes('Applying daemon setup'))
  await key(h, ENTER)
  assert.deepEqual(calls, [{ verb: 'status' }, { verb: 'install', autostart: true }],
    'a second Enter on the pending view does not dispatch again')
  await key(h, '\x1b')
  await settle(h, 'pending Setup closed', frame => frame.includes('Setup [S]') && !frame.includes('Applying daemon setup'))
  await key(h, 's')
  await settle(h, 'successor visit', frame => frame.includes('Keep current setup'))
  assert.deepEqual(calls, [
    { verb: 'status' },
    { verb: 'install', autostart: true },
    { verb: 'status' },
  ], 'the successor visit performs its own read-only status check')
  h.remote!.advanceB(false, 7, { backend: { backend: 'daemon', revision: 6 } })
  install.resolve({ code: 0, stdout: 'profile=profile-a\nunit=example.service\n', stderr: '' })
  await h.settleOwned()
  await h.vt.waitForRender()
  assert.match(h.view(), /Keep current setup/u)
  assert.doesNotMatch(h.view(), /User service installed/u)
  assert.equal(calls.filter(request => request.verb === 'install').length, 1)
  assert.equal(calls.filter(request => request.verb === 'enable').length, 0)
  h.dispose()
})

test('the Host rows include Remote access; the page saves the checked network preference and copies the login link', async () => {
  const h = setup({ columns: 200, rows: 44, remoteAccess: true })
  await openHostRows(h)
  const hostRows = h.view()
  const labels = ['Daemon setup', 'Web UI', 'ACP access', 'Remote access']
  const positions = labels.map(label => hostRows.split('\n').findIndex(line => line.includes(label)))
  for (const [index, position] of positions.entries()) {
    assert.ok(position >= 0, `Host paints ${labels[index]}:\n${hostRows}`)
  }
  assert.deepEqual([...positions].sort((a, b) => a - b), positions,
    'Remote access sits right next to Web UI / ACP access in the Host rows')
  assert.match(h.view(), /Remote access\s+Live network status · next Host start/u)

  await highlightRow(h, 'Remote access')
  await key(h, ENTER)
  await settle(h, 'the Remote access page', frame =>
    frame.includes('Current Host') && !frame.includes('Checking…') && frame.includes('Reachability'))
  assert.match(h.view(), /Settings · Host · Remote access/u, 'the row mounts in the SAME Settings lease')
  assert.match(h.view(), /dsh --profile pi-tui remote http:\/\/192\.168\.1\.5:3081\//u)
  assert.equal(h.remoteAccessState!.loginGenerations.length, 0)

  await highlightRow(h, 'Port')
  await key(h, ENTER)
  assert.match(h.view(), /Edit Port/u, 'the Port field opens its editor')
  for (let i = 0; i < 4; i += 1) await key(h, '\x7f')
  await key(h, '3081')
  await key(h, ENTER)
  await h.vt.waitForRender()
  assert.match(h.view(), /Save changes/u, 'Apply staged the local draft only')
  assert.equal(h.remoteAccessState!.networkWrites.length, 0)

  await highlightRow(h, 'Save changes')
  await key(h, ENTER)
  await settle(h, 'the verified network save', frame => /Status\s+Saved/u.test(frame))
  assert.equal(h.remoteAccessState!.networkWrites.length, 1, 'one revision-checked setNetwork write')
  assert.deepEqual(h.remoteAccessState!.networkWrites[0], {
    bindHost: '192.168.1.5', port: 3081, publicUrl: '', trustedHosts: [],
  })
  assert.deepEqual(h.remoteAccessState!.revisions, [4], 'the read revision is submitted')
  assert.equal(h.remoteAccessState!.generations[0], h.remoteAccessState!.authority,
    'the captured Host settings authority generation is submitted')
  assert.match(h.view(), /daemon restart/u, 'the daemon restart notice is explicit')

  await highlightRow(h, 'Copy login link')
  await key(h, ENTER)
  await settle(h, 'the login link copy', frame => /Login link copied/u.test(frame))
  assert.deepEqual(h.remoteAccessState!.loginGenerations.length, 1)
  assert.ok(h.copied.includes('http://192.168.1.5:3081/?token=SECRET-REMOTE-ACCESS-TOKEN'))
  assert.doesNotMatch(h.view(), /SECRET-REMOTE-ACCESS-TOKEN/u)
  h.dispose()
})

test('an older Host preference without setNetwork keeps the honest not-saved fallback through the same assembly', async () => {
  const h = setup({ columns: 200, rows: 44, remoteAccess: true, remoteAccessWithoutSetNetwork: true })
  await openHostRows(h)
  await highlightRow(h, 'Remote access')
  await key(h, ENTER)
  await settle(h, 'the older-Host Remote access page', frame =>
    frame.includes('Current Host') && !frame.includes('Checking…') && frame.includes('Reachability'))
  await highlightRow(h, 'Port')
  await key(h, ENTER)
  assert.match(h.view(), /Edit Port/u)
  for (let i = 0; i < 4; i += 1) await key(h, '\x7f')
  await key(h, '3081')
  await key(h, ENTER)
  await h.vt.waitForRender()
  assert.match(h.view(), /Save changes/u)
  await highlightRow(h, 'Save changes')
  await key(h, ENTER)
  await settle(h, 'the honest older-Host not-saved outcome', frame => /Status\s+Could not save/u.test(frame))
  assert.match(h.view(), /older Host/u, 'the not-saved reason names the missing network writer')
  assert.equal(h.remoteAccessState!.networkWrites.length, 0, 'no dispatch without a writer')
  assert.doesNotMatch(h.view(), /Status\s+Saved/u)
  h.dispose()
})
