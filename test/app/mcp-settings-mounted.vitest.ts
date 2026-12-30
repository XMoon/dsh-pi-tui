/**
 * The mounted `Settings · Tools · MCP servers` input and persistence paths.
 *
 * Drives the REAL `/settings` command, the REAL `TuiApp` Settings workspace
 * lease, the REAL `SettingsWorkspacePanel`, the REAL per-open
 * `McpServersController` and the Direct MCP page adapters. Routine cases use a
 * controlled Host manager/settings boundary; the Root-pointer persistence case
 * additionally mounts the official Loader, ConfigEditor and SettingsForms over
 * a disposable profile and reads its patch back. No real user profile, external
 * MCP server or physical terminal is used.
 *
 * The case proves: the page is reachable from Tools; `configured:true` is never
 * shown as Configured without the settings key evidence; a plugin entry and a
 * retained cleanup record are classified separately; Probe/Restart reach the
 * Host exactly once; cancels a restart; only reviewed, explicit
 * confirmations write configuration; and reopening leaves ONE watch at a time.
 *
 * @module @xmoon76/dsh-pi-tui/mcp-settings-mounted.test
 */

import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { loadProfileDirectory, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import type { McpServersController } from '../../src/app/command/mcp-servers.ts'
import type { EmbeddedSpecialistPage } from '../../src/tui/panels/settings-workspace-panel.ts'
import type {
  McpServerConfigurationConfig,
  McpServerSourcesConfig,
  TuiSettingsDoc,
  TuiSettingsLike,
} from '../../src/runtime/config-port.ts'
import {
  baseDictKeysOf,
  classifyMcpServerProvenance,
  projectMcpServerEntry,
  type McpClassifiedServerEntry,
} from '../../src/domain/mcp/server-config.ts'
import {
  detachMcpProbeResult,
  detachMcpServerRoster,
  type McpServerPort,
  type McpServerWatchEvent,
} from '../../src/runtime/mcp-server-port.ts'

type SettingsMutationOp = { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }

interface SettingsDescriptorLike {
  readonly ns: string
  readonly value?: unknown
  readonly base?: unknown
  readonly user?: unknown
  readonly revision?: number
}

interface SettingsServiceLike {
  describe(): readonly SettingsDescriptorLike[] | undefined
  mutate(ns: string, ops: readonly SettingsMutationOp[], expectedRevision?: number): Promise<unknown>
}

const startedApps = new Set<TuiApp>()
/** The controlled Host MCP manager: a real watch stream, probe and restart. */
class FixtureManager {
  probes: string[] = []
  restarts: string[] = []
  activeWatches = 0
  watchSubscriptions = 0
  private readonly frames: unknown[][] = []
  private waiting: Array<() => void> = []
  private readonly list: unknown[]

  constructor(list: unknown[]) {
    this.list = list
  }

  push(): void {
    this.frames.push(this.list)
    const wake = this.waiting
    this.waiting = []
    for (const resolve of wake) resolve()
  }

  async *watch(signal: AbortSignal): AsyncIterable<unknown> {
    this.activeWatches += 1
    this.watchSubscriptions += 1
    this.frames.push(this.list)
    try {
      while (!signal.aborted) {
        if (this.frames.length === 0) {
          await new Promise<void>(resolve => {
            this.waiting.push(resolve)
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        }
        const frame = this.frames.shift()
        if (frame !== undefined) yield frame
      }
    } finally {
      this.activeWatches -= 1
    }
  }

  async probe(name: string, _options?: { readonly signal?: AbortSignal }): Promise<unknown> {
    this.probes.push(name)
    return {
      ok: true,
      toolNames: ['echo'],
      truncated: false,
      durationMs: 5,
      closeConfirmed: true,
    }
  }

  async restart(name: string): Promise<void> {
    this.restarts.push(name)
  }
}

/** One managed list: a configured server, a plugin-registered server and a
 *  retained cleanup record (the official `configured` flag only says which). */
function managedList(): unknown[] {
  return [
    { name: 'alpha', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } },
    { name: 'beta', configured: true, status: { state: 'disabled' } },
    { name: 'gamma', configured: false, status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: 'close timeout' } } },
  ]
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly manager: FixtureManager
  /** Replace the controlled Host manager through the Direct service event. */
  readonly replaceManager: () => FixtureManager
  /** The LIVE embedded MCP page of the open Settings workspace, when mounted. */
  readonly embeddedMcpPage: () => EmbeddedSpecialistPage | undefined
  /** The LIVE Settings workspace root (the ONE pointer owner of the frame). */
  readonly settingsPanel: () => {
    onCellPress(x: number, y: number): void
    onCellClick(x: number, y: number): void
  } | undefined
  readonly settingsMutateCalls: string[]
  /** How many times the page re-read the official descriptor (readback). */
  readonly settingsDescribeCalls: () => number
  /** Hold the NEXT mutation in flight (deferred settlement). */
  holdSettingsMutation: () => () => void
  readonly invoke: (name: string, rawInput?: string) => Promise<unknown>
  readonly view: () => string
}

function setup(options: {
  readonly columns?: number
  readonly rows?: number
  readonly withManager?: boolean
  readonly inheritedAlpha?: boolean
  /** The alpha entry comes from the base layer with ONE base-owned env key. */
  readonly inheritedAlphaEnv?: boolean
  readonly settingsService?: SettingsServiceLike
} = {}): Harness {
  const ctx = new Context()
  const vt = new VirtualTerminal(options.columns ?? 100, options.rows ?? 30)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: ((_label: string, task: () => unknown, owned: {
      onResult?: (value: unknown) => void
      onError?: (error: unknown) => void
    }) => {
      Promise.resolve().then(task).then(
        value => owned.onResult?.(value),
        error => owned.onError?.(error),
      )
    }) as never,
  })
  app.start()
  startedApps.add(app)
  onTestFinished(() => { startedApps.delete(app); if (!app.isDisposed()) app.dispose() })

  const manager = new FixtureManager(managedList())
  let currentManager = manager
  const serviceListeners = new Set<(name: string) => void>()
  const managerMounted = options.withManager !== false
  const settingsMutateCalls: string[] = []
  let settingsDescribeCalls = 0
  let settingsHold: Promise<void> | undefined
  let settingsRevision = 3
  const baseEnv = options.inheritedAlphaEnv === true ? { BASE_KEY: 'base' } : {}
  const alphaEntry = { transport: 'stdio', command: '/bin/echo', args: [], env: baseEnv, cwd: '', enabled: true }
  const settingsCtx = {
    get: (name: string): unknown => name === 'settings'
      ? {
          describe: () => {
            settingsDescribeCalls += 1
            if (options.settingsService !== undefined) return options.settingsService.describe()
            return [{
              ns: 'mcp-manager',
              value: { servers: { alpha: alphaEntry } },
              base: { servers: options.inheritedAlpha === true
                ? { alpha: { ...alphaEntry, command: '/bin/true' } }
                : options.inheritedAlphaEnv === true
                  ? { alpha: { ...alphaEntry } }
                  : {} },
              user: { servers: { alpha: alphaEntry } },
              revision: settingsRevision,
            }]
          },
          mutate: async (ns: string, ops: readonly SettingsMutationOp[], expectedRevision?: number) => {
            settingsMutateCalls.push(ns)
            if (options.settingsService !== undefined) {
              return options.settingsService.mutate(ns, ops, expectedRevision)
            }
            if (ops.length === 0) return
            if (settingsHold !== undefined) await settingsHold
            settingsRevision += 1
          },
        }
      : undefined,
  }
  // Structural semantic-port doubles over the controlled Host services.
  let generation: object = {}
  const generationListeners = new Set<() => void>()
  serviceListeners.add((name) => {
    if (name !== 'mcpManager') return
    generation = {}
    for (const listener of [...generationListeners]) listener()
  })
  const mcpServers: McpServerPort = {
    async *watch(signal: AbortSignal): AsyncIterable<McpServerWatchEvent> {
      const watchGeneration = generation
      if (!managerMounted) {
        yield { kind: 'invalidated', reason: 'unavailable' }
        return
      }
      const watchAbort = new AbortController()
      const onOuterAbort = (): void => { watchAbort.abort() }
      const onGenChange = (): void => { watchAbort.abort() }
      signal.addEventListener('abort', onOuterAbort, { once: true })
      generationListeners.add(onGenChange)
      try {
        for await (const raw of currentManager.watch(watchAbort.signal)) {
          if (signal.aborted || generation !== watchGeneration) break
          const servers = detachMcpServerRoster(raw)
          if (servers === undefined) {
            yield { kind: 'invalidated', reason: 'watch-failed' }
            return
          }
          yield { kind: 'current', roster: { generation: watchGeneration, servers } }
        }
        if (!signal.aborted && generation !== watchGeneration) {
          yield { kind: 'invalidated', reason: 'service-changed' }
        } else if (!signal.aborted) {
          yield { kind: 'invalidated', reason: 'watch-ended' }
        }
      } catch {
        if (!signal.aborted) {
          yield { kind: 'invalidated', reason: 'watch-failed' }
        }
      } finally {
        signal.removeEventListener('abort', onOuterAbort)
        generationListeners.delete(onGenChange)
      }
    },
    async probe(name: string, signal: AbortSignal) {
      const probeGeneration = generation
      if (!managerMounted) return { kind: 'failed', generation: probeGeneration, failure: { kind: 'unavailable', reason: 'MCP manager service is not mounted' } }
      try {
        const result = detachMcpProbeResult(await currentManager.probe(name, { signal }))
        if (result === undefined) return { kind: 'failed', generation: probeGeneration, failure: { kind: 'unavailable', reason: 'invalid probe result' } }
        return { kind: 'settled', generation: probeGeneration, value: result }
      } catch (error) {
        if (signal.aborted) return { kind: 'failed', generation: probeGeneration, failure: { kind: 'superseded', reason: 'probe cancelled' } }
        return { kind: 'failed', generation: probeGeneration, failure: { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
      }
    },
    async restart(name: string, signal: AbortSignal) {
      const restartGeneration = generation
      if (!managerMounted) return { kind: 'failed', generation: restartGeneration, failure: { kind: 'unavailable', reason: 'MCP manager service is not mounted' } }
      try {
        await currentManager.restart(name)
        if (signal.aborted) return { kind: 'failed', generation: restartGeneration, failure: { kind: 'outcome-unconfirmed', reason: 'restart was cancelled after dispatch' } }
        return { kind: 'settled', generation: restartGeneration, value: undefined }
      } catch (error) {
        if (signal.aborted) return { kind: 'failed', generation: restartGeneration, failure: { kind: 'outcome-unconfirmed', reason: 'restart was cancelled after dispatch' } }
        return { kind: 'failed', generation: restartGeneration, failure: { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
      }
    },
  }
  const readMcpDescriptor = (): SettingsDescriptorLike | undefined => {
    const svc = settingsCtx.get('settings') as SettingsServiceLike | undefined
    return svc?.describe()?.find(row => row.ns === 'mcp-manager')
  }
  const mcpServerSources: McpServerSourcesConfig = {
    read() {
      const descriptor = readMcpDescriptor()
      if (descriptor === undefined) return { kind: 'unavailable', reason: 'the "mcp-manager" Host settings section is not mounted' }
      const value = descriptor.value as { servers?: Record<string, unknown> } | undefined
      if (value?.servers === undefined || typeof value.servers !== 'object') {
        return { kind: 'unavailable', reason: 'the "mcp-manager.servers" configuration is not readable' }
      }
      return {
        kind: 'ready',
        configuredNames: Object.freeze(Object.keys(value.servers)),
        generation,
        ...(descriptor.revision === undefined ? {} : { revision: descriptor.revision }),
      }
    },
    async refresh() {},
  }
  const mcpServerConfiguration: McpServerConfigurationConfig = {
    read() {
      const descriptor = readMcpDescriptor()
      if (descriptor === undefined) return { kind: 'unavailable', reason: 'the "mcp-manager" Host settings section is not mounted' }
      const value = descriptor.value as { servers?: Record<string, unknown> } | undefined
      const servers = value?.servers
      if (servers === undefined || typeof servers !== 'object') {
        return { kind: 'unavailable', reason: 'the "mcp-manager.servers" configuration is not readable' }
      }
      if (typeof descriptor.revision !== 'number') {
        return { kind: 'unavailable', reason: 'the "mcp-manager" settings revision is not readable' }
      }
      const baseServers = (descriptor.base as { servers?: Record<string, unknown> } | undefined)?.servers
      const entries: McpClassifiedServerEntry[] = []
      for (const name of Object.keys(servers)) {
        const provenance = classifyMcpServerProvenance(descriptor.base, { servers }, name)
        if (provenance === undefined) continue
        const effective = projectMcpServerEntry(servers[name])
        if (effective === undefined) continue
        const baseKeys = baseDictKeysOf(baseServers?.[name])
        entries.push({ name, provenance, effective, ...(baseKeys === undefined ? {} : { baseKeys }) })
      }
      return { kind: 'ready', generation, revision: descriptor.revision, entries: Object.freeze(entries) }
    },
    async refresh() {},
    async mutate(ops, expectedRevision, expectedGeneration) {
      if (expectedGeneration !== generation) {
        return { kind: 'failed', failure: { kind: 'rejected', reason: 'Host authority changed' } }
      }
      const svc = settingsCtx.get('settings') as SettingsServiceLike | undefined
      if (svc === undefined) return { kind: 'failed', failure: { kind: 'rejected', reason: 'settings unavailable' } }
      try {
        await svc.mutate('mcp-manager', ops, expectedRevision)
        const after = readMcpDescriptor()
        return { kind: 'saved', revision: after?.revision ?? expectedRevision + 1 }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/conflict|revision/iu.test(message)) return { kind: 'failed', failure: { kind: 'conflict', reason: message } }
        return { kind: 'failed', failure: { kind: 'rejected', reason: message } }
      }
    },
  }

  let settingsDoc: TuiSettingsDoc = { footer: 'default' } as TuiSettingsDoc
  const settings: TuiSettingsLike = {
    get: () => settingsDoc,
    replace: (next) => { settingsDoc = next },
  }
  const base: Record<string, unknown> = {
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    ...sessionScopeFacts(() => undefined, () => 0),
    currentSessionId: undefined,
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    tuiSettings: settings,
    agents: {} as never,
    sessionReader: {
      list: async () => [], searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined, sessionStatus: () => undefined,
    },
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
    interaction: {
      questions: {
        subscribe: () => undefined, onRequest: () => true, snapshot: () => undefined,
        claimTimedWait: async () => undefined, answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
    },
    catalog: { models: { available: () => false } } as never,
    config: settingsDirectPageConfig({
      configReadiness: () => 'ready' as const,
      mcpServerSources,
      mcpServerConfiguration,
      footerCustomItems: { rawForPersistence: () => ({ kind: 'detached' as const, value: [] }) },
      permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined },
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
      web: { available: () => false },
      credentials: { available: () => false },
    }) as never,
    mcpServers,
    clientCommands: createClientCommandRegistry(parseCommand),
    cwd: '/ws', sessionCwd: () => '/ws', imageStore: {} as never,
    copyToClipboard: async () => true, imageLimits: () => undefined, insertIntoEditor: () => {},
    prepareDraftMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: { prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() }
    },
    currentPreset: () => undefined,
    set pendingPreset(_id: string | undefined) {},
    get effectivePresetId() { return undefined },
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    progressUpdatesState: { mode: 'milestones' },
    responseStyleState: { style: 'default' },
    gitAttributionState: { mode: 'off' },
    displayPreset: () => 'full' as const, setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused',
    currentNotificationMethod: () => 'auto', setNotificationMethod: () => {},
    setTerminalProgressMode: () => {}, updateWelcomeCard: () => {},
    openJobView: () => {}, openTasksBrowser: () => {}, createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {}, requestExit: () => {}, extensions: undefined, exit: () => {},
    applyFooterSettings: () => {},
    backendKind: 'remote' as const,
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
    subscribeSessionScopeInvalidation: () => () => {},
    recordExtensionError: () => {}, clearExtensionError: () => {},
  }
  const runner = new Proxy(base, {
    get: (target, property) => property in target ? target[property as string] : () => undefined,
  }) as unknown as TuiCommandRunner
  registerTuiCommands(runner)
  return {
    vt,
    app,
    manager,
    replaceManager: () => {
      currentManager = new FixtureManager(managedList())
      for (const listener of [...serviceListeners]) listener('mcpManager')
      return currentManager
    },
    embeddedMcpPage: () => {
      const lease = (app as unknown as { workspaceLease?: { kind?: string; panel?: unknown } }).workspaceLease
      if (lease === undefined || lease.kind !== 'settings') return undefined
      const panel = lease.panel as { specialistPage?: EmbeddedSpecialistPage } | undefined
      return panel?.specialistPage
    },
    settingsPanel: () => {
      const lease = (app as unknown as { workspaceLease?: { kind?: string; panel?: unknown } }).workspaceLease
      if (lease === undefined || lease.kind !== 'settings') return undefined
      const panel = lease.panel as { onCellPress?: unknown; onCellClick?: unknown } | undefined
      if (panel?.onCellPress === undefined || panel.onCellClick === undefined) return undefined
      return panel as { onCellPress(x: number, y: number): void; onCellClick(x: number, y: number): void }
    },
    settingsMutateCalls,
    settingsDescribeCalls: () => settingsDescribeCalls,
    holdSettingsMutation: () => {
      let release!: () => void
      settingsHold = new Promise<void>(resolve => { release = resolve })
      return () => { settingsHold = undefined; release() }
    },
    invoke: async (name, rawInput = '') => {
      const definition = runner.clientCommands?.get(name)
      assert.ok(definition?.handler !== undefined, `${name} must be registered`)
      return (definition.handler as (invocation: { rawInput: string }) => unknown)({ rawInput })
    },
    view: () => vt.getViewport().map(stripTerminalSequences).join('\n'),
  }
}

async function frames(vt: VirtualTerminal, count = 1): Promise<void> {
  for (let frame = 0; frame < count; frame += 1) await vt.waitForRender()
}

async function press(vt: VirtualTerminal, data: string): Promise<void> {
  vt.sendInput(data)
  await vt.waitForRender()
}

/** Flush the owned promise chain plus the watch/source turns. */
async function flushOwnedTurns(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

/** Walk the rail from About to Tools, then to the MCP row. The category walk
 *  uses the SHARED rail helper (it knows the narrow layout opens on the About
 *  content and that Esc returns to the rail), and the Rows cursor is
 *  LABEL-driven because the visible row count differs per frozen size. */
async function openMcpPage(h: Harness): Promise<void> {
  h.invoke('settings')
  await frames(h.vt)
  await flushOwnedTurns()
  await selectSettingsCategory(h.vt, 'Tools')
  await frames(h.vt)
  await press(h.vt, '\r')
  // The Rows column paints its cursor mid-line (`… > MCP servers  <summary>`),
  // so the row cursor is matched WITHOUT a line-start anchor.
  const mcpRow = (): boolean => /\S\s+> MCP servers\b/u.test(h.view())
  for (let step = 0; step < 10 && !mcpRow(); step += 1) await press(h.vt, '\x1b[B')
  assert.ok(mcpRow(), `the MCP servers row must be selectable at this size:\n${h.view()}`)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
}

/** The physical last row. */
function lastLine(h: Harness): string {
  const lines = h.vt.getViewport().map(stripTerminalSequences)
  return lines[lines.length - 1] ?? ''
}

test('the Tools row opens the same-lease MCP page with real source classification and no config write', async () => {
  const h = setup()
  await openMcpPage(h)
  const frame = h.view()
  assert.match(frame, /Settings · Tools · MCP servers/u, 'the breadcrumb names the page')
  assert.equal(frame.split('\n').filter(line => line.startsWith('Settings · ')).length, 1,
    'exactly ONE Settings chrome is painted')
  assert.match(frame, /alpha/u)
  assert.match(frame, /beta/u)
  assert.match(frame, /gamma/u)
  // The config-source verdict comes from the settings key set: `alpha` is
  // configured, `beta` is a LIVE entry the settings do not hold (Plugin-owned),
  // and `gamma` is a retained cleanup record. `configured:true` alone must never
  // be shown as Configured.
  const plain = frame.split('\n').map(line => line.trim())
  const alphaLine = plain.find(line => line.startsWith('> alpha') || line.startsWith('alpha')) ?? ''
  assert.match(alphaLine, /Connected/u)
  assert.match(frame, /Source: Configured/u)
  // A list row click/keyboard move only selects; the readable Detail carries
  // the per-server source verdict (the 34-cell List keeps Name + Status).
  await press(h.vt, '\x1b[B')
  await frames(h.vt, 2)
  assert.match(h.view(), /Source: Plugin-owned/u)
  assert.doesNotMatch(h.view(), /Source: Configured/u)
  await press(h.vt, '\x1b[B')
  await frames(h.vt, 2)
  assert.match(h.view(), /Source: Retained\/removed/u)
  // A retained cleanup failure is its OWN fact, not hidden.
  assert.match(frame, /Failed \(cleanup\)/u)
  assert.match(lastLine(h), /Back \[Esc\]/u)
  assert.deepEqual(h.settingsMutateCalls, [], 'opening/observing never writes the profile')
})

test('the 200-column mounted MCP page widens List and keeps gutter and pane wheel routing aligned', async () => {
  const h = setup({ columns: 200, rows: 12 })
  await openMcpPage(h)
  const lines = (): string[] => h.vt.getViewport().map(stripTerminalSequences)
  const headerRow = lines().findIndex(line => line.includes('Details') && line.includes('MCP servers'))
  assert.ok(headerRow >= 0, `the pane header must be painted:\n${h.view()}`)
  const header = lines()[headerRow]!
  const listLabel = header.indexOf('MCP servers')
  const listStart = header[listLabel - 1] === '[' ? listLabel - 1 : listLabel
  const detailStart = header.indexOf('Details')
  assert.equal(detailStart - listStart, 68 + 2, 'the elastic 68-cell List is followed by the 2-cell gutter')
  assert.match(lines().find(line => line.includes('Name')) ?? '', /Name\s+Status\s+Source/u,
    'the 68-cell List shows Name, Status and Source on one header')
  const alphaRow = lines().findIndex(line => line.includes('> alpha'))
  assert.ok(alphaRow >= 0, `alpha must be the painted selection:\n${h.view()}`)
  const before = h.view()
  for (const x of [detailStart - 2, detailStart - 1] as const) {
    sgrWheel(h, 'down', x, alphaRow)
    await frames(h.vt, 2)
    await flushOwnedTurns()
    assert.equal(h.view(), before, `the gutter wheel at x=${String(x)} is inert`)
  }
  sgrWheel(h, 'down', detailStart + 5, alphaRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  const detailAfter = h.view()
  assert.notEqual(detailAfter, before, 'the wheel over the widened Detail scrolls it')
  sgrWheel(h, 'down', listStart + 4, alphaRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.notEqual(h.view(), detailAfter, 'the wheel over the widened List moves its selection')
})

test('Probe reaches the Host once and cancels a restart that y executes exactly once', async () => {
  const h = setup()
  await openMcpPage(h)
  // Enter the detail view (compact single column at 100 columns).
  await press(h.vt, '\r')
  assert.match(h.view(), /Transport: Not exposed/u)
  await press(h.vt, 'p')
  await frames(h.vt)
  await flushOwnedTurns()
  await frames(h.vt)
  assert.deepEqual(h.manager.probes, ['alpha'], 'exactly one official probe of the selected server')
  assert.match(h.view(), /Probe passed/u)
  // Restart asks for the ONE explicit confirmation; Esc never dispatches.
  await press(h.vt, 'x')
  assert.match(h.view(), /Restart server alpha\. Live tools may be interrupted while it rebuilds\./u)
  await press(h.vt, '\x1b')
  assert.deepEqual(h.manager.restarts, [], 'Esc must never dispatch a restart')
  // y executes EXACTLY one official restart; a resolved RPC is not "connected".
  await press(h.vt, 'x')
  await press(h.vt, 'y')
  await frames(h.vt)
  await flushOwnedTurns()
  await frames(h.vt)
  assert.deepEqual(h.manager.restarts, ['alpha'])
  assert.match(h.view(), /Restart settled · awaiting connected status/u)
  assert.doesNotMatch(h.view(), /Connected · awaiting/u)
  assert.deepEqual(h.settingsMutateCalls, [])
})

test('a short real MCP Detail admits a secondary verb only after its complete label paints', async () => {
  const h = setup({ columns: 44, rows: 8 })
  await openMcpPage(h)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  assert.match(h.view(), /Edit \[E\]/u, 'the config-owned primary owns the physical bar')
  assert.doesNotMatch(h.view(), /Probe \[P\]/u, 'the secondary body verb starts below the short first screen')
  const before = h.manager.probes.length
  await press(h.vt, 'p')
  await frames(h.vt)
  await flushOwnedTurns()
  assert.equal(h.manager.probes.length, before, 'an unpainted secondary key performs no probe')

  for (let step = 0; step < 20 && !/Probe \[P\]/u.test(h.view()); step += 1) {
    await press(h.vt, '\x1b[6~')
    await frames(h.vt, 1)
    await flushOwnedTurns()
  }
  assert.match(h.view(), /Probe \[P\]/u, 'the existing Detail scroll reveals the complete verb')
  await press(h.vt, 'p')
  await frames(h.vt)
  await flushOwnedTurns()
  assert.equal(h.manager.probes.length, before + 1, 'the painted verb reaches its existing Host probe sink')
  assert.deepEqual(h.settingsMutateCalls, [])
})

test('a narrow Detail keeps the body Refresh fallback when the actual bar drops it', async () => {
  const h = setup({ columns: 100, rows: 40 })
  await openMcpPage(h)
  // Select the retained gamma row; its only legal action is Refresh + Back.
  await press(h.vt, '\x1b[B')
  await press(h.vt, '\x1b[B')
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  const normal = h.view()
  assert.equal((normal.match(/Refresh \[R\]/gu) ?? []).length, 1,
    `the normal bar already supplies Refresh, so the body does not duplicate it:\n${normal}`)
  const subscriptions = h.manager.watchSubscriptions

  // The real 20-column bar cannot paint Refresh + Back + separator; the
  // physical Refresh segment drops whole while the body fallback remains.
  h.vt.resize(20, 40)
  await frames(h.vt, 4)
  await flushOwnedTurns()
  const narrowLines = h.view().split('\n')
  assert.doesNotMatch(narrowLines.at(-1)!, /Refresh \[R\]/u, 'the narrow physical bar drops the whole Refresh segment')
  assert.match(narrowLines.at(-1)!, /Back \[Esc\]/u, 'Back remains the real escape')
  for (let step = 0; step < 20 && !/Refresh \[R\]/u.test(h.view().split('\n').slice(0, -1).join('\n')); step += 1) {
    await press(h.vt, '\x1b[6~')
    await frames(h.vt, 1)
    await flushOwnedTurns()
  }
  assert.match(h.view().split('\n').slice(0, -1).join('\n'), /Refresh \[R\]/u,
    'the complete body fallback is reachable by the existing scroll')
  await press(h.vt, 'r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.equal(h.manager.watchSubscriptions, subscriptions + 1,
    'the painted body fallback reaches the existing refresh/watch sink once')
  assert.deepEqual(h.manager.probes, [])
  assert.deepEqual(h.manager.restarts, [])
  assert.deepEqual(h.settingsMutateCalls, [])
})

test('closing and reopening the page leaves ONE active watch and starts a new one', async () => {
  const h = setup()
  await openMcpPage(h)
  assert.equal(h.manager.activeWatches, 1, 'the open page owns exactly one watch')
  const firstSubscriptions = h.manager.watchSubscriptions
  // Back to the list, then Esc closes the page (the workspace stays open).
  await press(h.vt, '\r')
  await press(h.vt, '\x1b')
  await press(h.vt, '\x1b')
  await frames(h.vt)
  await flushOwnedTurns()
  await frames(h.vt)
  assert.equal(h.manager.activeWatches, 0, 'closing the page retires its watcher')
  assert.doesNotMatch(h.view(), /Server: alpha/u, 'the retried page closed, not the workspace')
  // Reopening the row starts a FRESH observation (never a stale listener).
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt)
  assert.equal(h.manager.activeWatches, 1, 'reopening starts exactly one watch')
  assert.equal(h.manager.watchSubscriptions, firstSubscriptions + 1)
  assert.match(h.view(), /alpha/u)
})

test('a Host without the MCP manager is a truthful unavailable, never an empty list', async () => {
  const h = setup({ withManager: false })
  await openMcpPage(h)
  const frame = h.view()
  assert.match(frame, /UNAVAILABLE · Host MCP Manager is not mounted/u)
  assert.doesNotMatch(frame, /No managed MCP servers/u, 'an unavailable Host must not claim an empty fleet')
  // No executable action is offered: Enter opens the (empty) detail, and p
  // dispatches nothing because the port has no authority.
  await press(h.vt, '\r')
  await press(h.vt, 'p')
  await flushOwnedTurns()
  assert.deepEqual(h.manager.probes, [])
  assert.match(lastLine(h), /Back \[Esc\]/u)
})

/* ------------------------------------------------------------------------- *
 * FR4 L6 — the mounted `Settings · Tools · MCP servers` configuration loop.
 *
 * Drives the REAL `/settings` command, the REAL SettingsWorkspacePanel, the
 * REAL McpServersController, the REAL McpServersPage and the REAL Direct
 * config adapter; only the Host `settings`/`mcpManager` service boundaries are
 * controlled fakes (their official contract shapes), never a pre-computed DTO.
 * ------------------------------------------------------------------------- */

test('dirty Esc in the mounted form shows the discard confirmation and writes nothing', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, 'a')
  await frames(h.vt)
  await press(h.vt, '\r')
  await h.vt.sendInput('z')
  await press(h.vt, '\r')
  await press(h.vt, '\x1b')
  await frames(h.vt)
  assert.match(h.view(), /Discard changes\?/u)
  // The bar offers Keep editing AND Discard to a pointer, both with Esc.
  assert.match(lastLine(h), /Discard \[D\] · Keep \[Esc\]/u)
  // Keep editing (Enter), then a second Esc and an explicit `d` discard.
  await press(h.vt, '\r')
  await press(h.vt, '\x1b')
  await press(h.vt, 'd')
  await frames(h.vt)
  await flushOwnedTurns()
  assert.deepEqual(h.settingsMutateCalls, [], 'a discarded draft performs zero writes')
  assert.match(lastLine(h), /Back \[Esc\]/u)
})

test('the mounted Detail keeps the FR3 p/x actions beside the new CRUD actions', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, '\r') // open Detail at the compact 100-column layout
  await frames(h.vt)
  await flushOwnedTurns()
  await press(h.vt, '\r') // focus the Detail region
  await frames(h.vt)
  const bar = lastLine(h)
  // The physical bar keeps the ONE primary business verb and Back; every other
  // legal verb lives in the nearby body group exactly once.
  assert.match(bar, /Edit \[E\]/u)
  assert.match(bar, /Back \[Esc\]/u)
  assert.doesNotMatch(bar, /Probe \[P\]|Restart \[X\]|Enable\/Disable \[T\]|Delete \[D\]/u)
  assert.match(h.view(), /Probe \[P\]/u)
  assert.match(h.view(), /Restart \[X\]/u)
  assert.match(h.view(), /Enable\/Disable \[T\]/u)
  assert.match(h.view(), /Delete \[D\]/u)
  // The saved transport now comes from the same configuration descriptor.
  assert.match(h.view(), /Saved transport: stdio/u)
})

/* ------------------------------------------------------------------------- *
 * FR4 G8 — the frozen visual matrix over the mounted page.
 *
 * The REAL `/settings` workspace, the REAL controller/page and the REAL Direct
 * config adapter are painted at every frozen size (design-language §11.2/§8 plus
 * the 44×8 floor). This proves the FORM's reachability and no-wrap contract in
 * a headless VirtualTerminal; physical terminal / palette / CJK acceptance is
 * recorded separately and is NOT claimed here.
 * ------------------------------------------------------------------------- */

const G8_SIZES = [[200, 50], [120, 40], [100, 40], [80, 24], [80, 10], [72, 24], [44, 20], [44, 8]] as const

test('the configuration form keeps its identity, current field and Save/Esc reachable at every frozen size', async () => {
  for (const [columns, rows] of G8_SIZES) {
    const h = setup({ columns, rows })
    await openMcpPage(h)
    // Reach the Add form through the list action (present only when current).
    await press(h.vt, 'a')
    await frames(h.vt, 2)
    await flushOwnedTurns()
    await frames(h.vt, 2)
    const lines = h.vt.getViewport().map(stripTerminalSequences)
    const frame = lines.join('\n')
    assert.match(frame, /\(unnamed\) · Add/u, `${String(columns)}x${String(rows)}: the form identity line is painted`)
    assert.match(frame, /Name/u, `${String(columns)}x${String(rows)}: the current field is painted`)
    assert.match(frame, /Save \[S\]/u, `${String(columns)}x${String(rows)}: Save is reachable`)
    assert.match(frame, /Back \[Esc\]/u, `${String(columns)}x${String(rows)}: the Esc affordance is complete`)
    assert.match(lastLine(h), /(Save \[S\]|Back \[Esc\])/u,
      `${String(columns)}x${String(rows)}: the physical last row is the Action Bar`)
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= columns, `${String(columns)}x${String(rows)}: no line may exceed the frame: ${line}`)
    }
    assert.equal(lines.length, rows, `${String(columns)}x${String(rows)}: the page fills its exact grant`)
    h.app.dispose()
    startedApps.delete(h.app)
  }
})

test('the list and detail states stay truthful at the frozen sizes with one active signal per region', async () => {
  for (const [columns, rows] of G8_SIZES) {
    const h = setup({ columns, rows })
    await openMcpPage(h)
    const listLines = h.vt.getViewport().map(stripTerminalSequences)
    const listFrame = listLines.join('\n')
    assert.match(listFrame, /alpha/u, `${String(columns)}x${String(rows)}: the list paints the selected server`)
    assert.match(listFrame, /Back \[Esc\]/u, `${String(columns)}x${String(rows)}: the list keeps Esc`)
    // The list must paint EXACTLY ONE selected-row marker (an "at most one"
    // assertion would also pass when the marker disappeared entirely).
    assert.equal(listLines.filter(line => line.includes('>')).length, 1,
      `${String(columns)}x${String(rows)}: exactly ONE selected-row marker`)
    for (const line of listLines) assert.ok(visibleWidth(line) <= columns)
    assert.equal(listLines.length, rows)
    h.app.dispose()
    startedApps.delete(h.app)
  }
})

test('the form never paints a row twice and never loses the page chrome', async () => {
  // Regression guard for a real-terminal torn frame: the physical frame must
  // carry the page breadcrumb exactly once and each form row exactly once.
  const h = setup({ columns: 80, rows: 24 })
  await openMcpPage(h)
  await press(h.vt, 'a')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  await press(h.vt, '\r')
  for (const char of '/bin/sleep') await h.vt.sendInput(char)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  const lines = h.vt.getViewport().map(stripTerminalSequences)
  const frame = lines.join('\n')
  assert.equal(frame.split('Settings · Tools · MCP servers').length - 1, 1,
    `exactly ONE breadcrumb:\n${frame}`)
  for (const label of ['Name:', 'Transport:', 'Enabled:', 'Command:', 'Working dir:']) {
    assert.equal(frame.split(label).length - 1, 1, `${label} must be painted exactly once:\n${frame}`)
  }
  assert.equal(lines.length, 24)
  h.app.dispose()
  startedApps.delete(h.app)
})

test('Esc during an unsettled Save never offers a Discard that would imply cancellation', async () => {
  const h = setup()
  await openMcpPage(h)
  // A valid draft: Add a name and a command.
  await press(h.vt, 'a')
  await frames(h.vt, 2)
  await press(h.vt, '\r')
  for (const char of 'held-save') await h.vt.sendInput(char)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  for (let step = 0; step < 6; step += 1) {
    const focused = /> ([^:\n]+):/u.exec(h.view())
    if (focused !== null && (focused[1] ?? '').trim().startsWith('Command')) break
    await press(h.vt, '\x1b[B')
  }
  await press(h.vt, '\r')
  for (const char of '/bin/sleep') await h.vt.sendInput(char)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  // Ask to save and answer the disclosure: the mutation is now DISPATCHED but
  // the fixture holds it, so the page is really in the unsettled window.
  const release = h.holdSettingsMutation()
  await press(h.vt, 's')
  await frames(h.vt)
  assert.match(h.view(), /Enabling this server can execute an external command/u)
  await press(h.vt, 'y')
  await frames(h.vt, 3)
  // The write is in flight: the page says it is saving and offers no discard.
  assert.match(h.view(), /Saving configuration/u)
  assert.doesNotMatch(h.view(), /Discard changes\?/u)
  // Esc now must NOT open a discard prompt, and `d` must not drop the draft.
  await press(h.vt, '\x1b')
  await frames(h.vt, 2)
  assert.doesNotMatch(h.view(), /Discard changes\?/u,
    'a dispatched write must never offer a Discard prompt')
  assert.match(h.view(), /Saving configuration/u,
    'the form keeps the truthful saving status, without an exit target')
  await press(h.vt, 'd')
  await frames(h.vt, 2)
  assert.match(h.view(), /Saving configuration/u, 'the draft/write stays alive after `d`')
  assert.equal(h.settingsMutateCalls.length, 1, 'exactly ONE dispatched mutation')
  // Release the Host: the write settles and the form closes.
  release()
  await frames(h.vt, 3)
  await flushOwnedTurns()
  await frames(h.vt, 3)
  assert.match(h.view(), /Saved · waiting for Host reconcile/u)
  assert.equal(h.settingsMutateCalls.length, 1, 'no replay after settlement')
})

test('the Settings ROOT drives a real pointer click into the MCP page (and refuses a stale one)', async () => {
  const h = setup()
  await openMcpPage(h)
  const panel = h.settingsPanel()
  assert.ok(panel !== undefined, 'the Settings workspace root must be live')

  // The row/column come from the ACTUAL painted frame — the same cells the user
  // clicks. The Root resolves them against its own last-painted hit map.
  const locate = (label: string): { row: number; col: number } => {
    const lines = h.vt.getViewport().map(stripTerminalSequences)
    const row = lines.findIndex(line => line.includes(label))
    assert.ok(row >= 0, `missing ${label} in the painted frame:\n${lines.join('\n')}`)
    return { row, col: lines[row]!.indexOf(label) + 1 }
  }

  // 1) POSITIVE: Root press + release on the painted `Add [A]` opens the form.
  const add = locate('Add [A]')
  const before = h.view()
  panel.onCellPress(add.col, add.row)
  panel.onCellClick(add.col, add.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.notEqual(h.view(), before, 'the Root click must reach the page intent')
  assert.match(h.view(), /Identity/u, 'the Root click opened the configuration form')
  assert.deepEqual(h.settingsMutateCalls, [], 'a navigation intent never writes')

  // 2) NEGATIVE (stale gesture): a press whose frame repaints before the
  //    release must not activate anything — the Root revokes the gesture.
  // Leave the form: Esc asks to discard, `d` drops the untouched draft.
  await press(h.vt, '\x1b')
  await frames(h.vt, 2)
  await press(h.vt, 'd')
  await frames(h.vt, 2)
  // An Add's REAL origin is the List: dropping the draft returns there.
  await flushOwnedTurns()
  const again = locate('Add [A]')
  panel.onCellPress(again.col, again.row)
  await press(h.vt, '\x1b[B') // repaint between press and release
  await frames(h.vt, 2)
  const stale = h.view()
  panel.onCellClick(again.col, again.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.equal(h.view(), stale, 'a stale release must not reach any page intent')
  assert.deepEqual(h.settingsMutateCalls, [], 'a refused gesture never writes')
})

test('a y that arrives inside the render window never commits an unpainted Save', async () => {
  const h = setup()
  await openMcpPage(h)
  // A valid draft: Add, name it, set a command.
  await press(h.vt, 'a')
  await frames(h.vt, 2)
  await press(h.vt, '\r')
  for (const char of 'window-save') await h.vt.sendInput(char)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  for (let step = 0; step < 6; step += 1) {
    const focused = /> ([^:\n]+):/u.exec(h.view())
    if (focused !== null && (focused[1] ?? '').trim().startsWith('Command')) break
    await press(h.vt, '\x1b[B')
  }
  await press(h.vt, '\r')
  for (const char of '/bin/sleep') await h.vt.sendInput(char)
  await press(h.vt, '\r')
  await frames(h.vt, 2)

  // `s` opens the question and `y` answers it BEFORE the question frame paints:
  // the answer must be refused, so no Host mutation happens.
  h.vt.sendInput('s')
  h.vt.sendInput('y')
  await frames(h.vt, 3)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.settingsMutateCalls, [], 'an unpainted question must never dispatch a write')
  // The question is still open and now painted: the answer is accepted.
  assert.match(h.view(), /can execute an external command/u)
  await press(h.vt, 'y')
  await frames(h.vt, 3)
  await flushOwnedTurns()
  await frames(h.vt, 3)
  assert.equal(h.settingsMutateCalls.length, 1, 'the painted question dispatches exactly one write')
})

test('Root pointer Save and Confirm persist through official SettingsForms and read back the profile', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('mcp-mouse-profile-')
  const profileDir = join(root, 'profile')
  const bundleDir = join(root, 'mcp-bundle')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const require = createRequire(import.meta.url)
  const anchor = join(process.cwd(), 'package.json')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  mkdirSync(bundleDir)
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'mcp-mouse-profile', private: true,
    dsh: { profile: { bundles: ['mcp-mouse-bundle'], patch: 'cordis.patch.yml' } },
  }))
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: 'mcp-mouse-bundle', version: '0.0.0', private: true,
    dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
  }))
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), `- insert:\n    - id: mcp-manager\n      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-mcp-manager'))}\n      config:\n        servers:\n          inherited:\n            transport: stdio\n            command: /bin/echo\n            enabled: false\n`)
  symlinkSync(bundleDir, join(profileDir, 'node_modules', 'mcp-mouse-bundle'), 'dir')
  writeFileSync(patchPath, '[]\n')
  const host = new Context()
  life.defer(() => host.fiber.dispose())
  host.provide('tools', { register: () => () => {}, unregister: () => {} } as never)
  host.provide('credentials', { get: () => undefined } as never)
  await host.plugin(Loader)
  host.provide('profileContext', {
    name: 'mcp-mouse-profile', dir: profileDir, patchPath, installAnchor: anchor,
    cwd: root, home: root, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  } as never)
  await host.plugin(ConfigEditor)
  await host.plugin(SettingsForms)
  const profile = loadProfileDirectory('dsh', profileDir, anchor)
  await mountRootInclude(host, patchPath,
    [...profile.layers.flatMap(layer => layer.patches), ...profile.patches], pathToFileURL(anchor).href, 'dsh')
  await host.loader.await()
  const settingsService = host.get('settings') as SettingsServiceLike
  const before = settingsService.describe()!.find(row => row.ns === 'mcp-manager')!
  const h = setup({ settingsService })
  life.defer(() => h.app.dispose())
  await openMcpPage(h)
  assert.ok(h.settingsPanel() !== undefined, 'the Settings workspace root must be live')
  /**
   * One REAL SGR click on the painted cell of `label`. `wordOffset` picks a
   * different word of the same span: the fork treats a rapid same-word repeat
   * as a double-click word selection, which withholds the host cell click.
   */
  const click = async (label: string, wordOffset = 0): Promise<void> => {
    const lines = h.vt.getViewport().map(stripTerminalSequences)
    const row = lines.findIndex(line => line.includes(label))
    assert.ok(row >= 0, `missing ${label} in the painted frame:\n${lines.join('\n')}`)
    const col = lines[row]!.indexOf(label) + wordOffset
    sgrMouse(h, 'press', col, row)
    sgrMouse(h, 'release', col, row)
    await frames(h.vt, 2)
    await flushOwnedTurns()
    await frames(h.vt, 2)
  }

  // 1) A real SGR click on `Add [A]` opens the form (needed to build a draft).
  await click('Add [A]')
  assert.match(h.view(), /Identity/u)
  // Text still arrives through the normal keyboard input; opening, applying,
  // saving and confirming all travel through the real SGR pointer cells.
  await click('Name:')
  await click('Edit [Enter]')
  for (const char of 'mouse-save') h.vt.sendInput(char)
  await frames(h.vt)
  await click('Apply [Enter]')
  await click('Command:')
  await click('Edit [Enter]')
  for (const char of '/bin/sleep') h.vt.sendInput(char)
  await frames(h.vt)
  await click('Apply [Enter]', 6)
  // 2) A draft argument row that is REMOVED by pointer before the Save: the
  // removed row must never reach the official namespace.
  await click('Arguments:')
  await click('Add [Enter]')
  assert.equal(embeddedController(h).snapshot().editor?.args.length, 1)
  await click('Arg 1:')
  await click('Edit [Enter]')
  for (const char of '--keepme') h.vt.sendInput(char)
  await frames(h.vt)
  await click('Apply [Enter]')
  await click('Arguments:')
  await click('Add [Enter]')
  assert.equal(embeddedController(h).snapshot().editor?.args.length, 2)
  await click('Arg 2:')
  await click('Edit [Enter]')
  for (const char of '--dropme') h.vt.sendInput(char)
  await frames(h.vt)
  await click('Apply [Enter]', 6)
  assert.match(h.view(), /Remove \[Backspace\]/u, 'the focused removable row offers Remove')
  await click('Remove [Backspace]')
  assert.deepEqual(embeddedController(h).snapshot().editor?.args, ['--keepme'],
    'the removed argument row left the draft')
  await click('Enabled:')
  await click('Toggle [Enter]') // toggle it off, so this fixture starts no process
  assert.match(h.view(), /Enabled: no/u)

  // 3) A real SGR click on `Save [S]` opens the visible question with its facts.
  await click('Save [S]')
  assert.match(h.view(), /can execute an external command/u, 'the question paints its safety fact')
  assert.match(h.view(), /Confirm \[Y\]/u, 'the question offers the decision')
  assert.deepEqual(settingsService.describe()!.find(row => row.ns === 'mcp-manager')!.value, before.value,
    'asking the question does not mutate the official namespace')

  // 4) A real SGR click on `Confirm [Y]` dispatches ONE official mutation…
  assert.deepEqual(h.settingsMutateCalls, [])
  await click('Confirm [Y]')
  assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'])
  // The official SettingsForms writer also waits for file locking, atomic
  // persistence and Loader reconcile. A fixed microtask flush observes the
  // dispatch but cannot establish that the Host write/readback has settled.
  const controller = embeddedController(h)
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const snapshot = controller.snapshot()
    if (snapshot.configStatus?.kind === 'saved'
      && snapshot.config?.kind === 'ready'
      && snapshot.config.revision > before.revision!
      && h.view().includes('Saved · waiting for Host reconcile')) break
    if (snapshot.configStatus !== undefined
      && snapshot.configStatus.kind !== 'saving'
      && snapshot.configStatus.kind !== 'saved') break
    await frames(h.vt)
  }
  const settled = controller.snapshot()
  assert.equal(settled.configStatus?.kind, 'saved',
    `the official Host write did not settle as saved: ${JSON.stringify(settled.configStatus)}\n${h.view()}`)
  assert.match(h.view(), /Saved · waiting for Host reconcile/u,
    `the saved verdict comes from the re-read descriptor: ${h.view()}`)
  const after = settingsService.describe()!.find(row => row.ns === 'mcp-manager')!
  assert.ok(after.revision! > before.revision!, 'the official namespace revision advanced')
  const servers = (after.value as { servers: Record<string, { command: string; enabled: boolean; args: string[] }> }).servers
  assert.equal(servers['mouse-save']!.command, '/bin/sleep')
  assert.equal(servers['mouse-save']!.enabled, false)
  assert.deepEqual(servers['mouse-save']!.args, ['--keepme'],
    'only the surviving draft argument reached the official namespace')
  const patch = readFileSync(patchPath, 'utf8')
  assert.match(patch, /mouse-save/u, 'ConfigEditor persisted the profile patch')
  assert.match(patch, /--keepme/u, 'the surviving argument was persisted')
  assert.doesNotMatch(patch, /--dropme/u, 'the removed argument never reached the patch')
  const config = settled.config!
  assert.equal(config.kind, 'ready')
  if (config.kind !== 'ready') assert.fail('the page must hold the official committed descriptor')
  assert.equal(config.revision, after.revision)
  const saved = config.entries.find(entry => entry.name === 'mouse-save')?.effective
  assert.equal(saved?.command, '/bin/sleep')
  assert.deepEqual(saved?.args, ['--keepme'], 'the readback matches the persisted draft')
})

test('a replacement manager cannot reuse the painted admission of an identical toggle question', async t => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, '\r')
  await press(h.vt, 't')
  assert.match(h.view(), /Disable server alpha/u)
  const page = h.embeddedMcpPage()!
  const controller = (page as unknown as { controller: McpServersController }).controller
  const questionA = controller.snapshot().configConfirm!
  const configA = controller.snapshot().config!
  assert.equal(configA.kind, 'ready')

  // Hold only this production-created consumer's paint. Root input routing and
  // controller/Direct service events still run; the old question stays on screen.
  const render = page.render
  const oldFrame = render.call(page, h.vt.columns)
  page.render = () => oldFrame
  t.onTestFinished(() => { page.render = render })

  const managerB = h.replaceManager()
  await flushOwnedTurns()
  assert.equal(controller.snapshot().configConfirm, undefined, 'A question retired on the real service event')
  // R is the explicit re-observation and must act only on a frame that really
  // paints the current List/Detail, not the held stale question.
  page.render = render
  h.app.requestRender()
  await frames(h.vt, 2)
  h.vt.sendInput('r')
  await flushOwnedTurns()
  const configB = controller.snapshot().config!
  assert.equal(configB.kind, 'ready', 'B descriptor is current before asking a new question')
  if (configA.kind !== 'ready' || configB.kind !== 'ready') assert.fail('both descriptors must be ready')
  assert.notEqual(configA.generation, configB.generation)
  assert.equal(configA.revision, configB.revision, 'same revision is deliberate')
  // The fresh normal Detail frame is current; the toggle verb may sit below
  // the first viewport, so scroll to its complete label before admitting `t`.
  for (let step = 0; step < 20 && !/Enable\/Disable \[T\]/u.test(h.view()); step += 1) {
    await press(h.vt, '\x1b[6~')
    await frames(h.vt, 1)
  }
  assert.match(h.view(), /Enable\/Disable \[T\]/u, 'the toggle body verb is painted before its key')
  // Start B's own question. Then paint the OLD A question over it: a stale
  // PAINT, not an unpainted grant transition, is exactly the reuse this case
  // forbids.
  h.vt.sendInput('t')
  const questionB = controller.snapshot().configConfirm!
  assert.equal(questionB.kind, questionA.kind)
  assert.equal(questionB.name, questionA.name)
  assert.equal(questionB.capturedRevision, questionA.capturedRevision)
  assert.notEqual(questionB.question, questionA.question, 'a replacement question is a fresh instance')

  page.render = () => oldFrame
  h.app.requestRender()
  await frames(h.vt, 2)

  // B has not painted. The old admitted A facts must authorise neither key nor
  // the Root's old Confirm cells, even though name/revision/consequence match.
  h.vt.sendInput('y')
  const lines = h.vt.getViewport().map(stripTerminalSequences)
  const row = lines.findIndex(line => line.includes('Confirm [Y]'))
  assert.ok(row >= 0)
  const col = lines[row]!.indexOf('Confirm [Y]') + 1
  const root = h.settingsPanel()!
  root.onCellPress(col, row)
  root.onCellClick(col, row)
  await flushOwnedTurns()
  assert.deepEqual(h.settingsMutateCalls, [])
  assert.equal(controller.snapshot().configConfirm?.question, questionB.question, 'B question still awaits review')
  assert.deepEqual(managerB.restarts, [])

  // Release paint. The same question becomes executable only after its facts
  // actually land in the Settings frame.
  page.render = render
  h.app.requestRender()
  await frames(h.vt, 2)
  assert.match(h.view(), /Disable server alpha/u)
  await press(h.vt, 'y')
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'])
})

test('a discard reopened before repaint cannot reuse its previous admitted prompt', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, 'a')
  await press(h.vt, '\x1b')
  assert.match(h.view(), /Discard changes\?/u)
  const page = h.embeddedMcpPage()!
  const controller = (page as unknown as { controller: McpServersController }).controller
  const original = controller.snapshot().editor
  assert.ok(original !== undefined)
  // Keep editing, reopen, answer — synchronously, with no frame in between.
  h.vt.sendInput('\x1b')
  h.vt.sendInput('\x1b')
  h.vt.sendInput('d')
  assert.ok(controller.snapshot().editor !== undefined, 'the newly opened prompt has not been reviewed')
  assert.deepEqual(h.settingsMutateCalls, [])
  await frames(h.vt, 2)
  assert.match(h.view(), /Discard changes\?/u)
  await press(h.vt, 'd')
  assert.equal(controller.snapshot().editor, undefined, 'the freshly painted prompt may discard')
})

test.each(['t', 'd', 'u', 'x'])('each Detail operation refuses an unpainted answer and accepts a freshly painted question (%s)', async (key) => {
  const h = setup({ inheritedAlpha: key === 'u' })
  await openMcpPage(h)
  await press(h.vt, '\r')
  h.vt.sendInput(key)
  h.vt.sendInput('y')
  await flushOwnedTurns()
  assert.deepEqual(h.settingsMutateCalls, [], 'no configuration write before the question paints')
  assert.deepEqual(h.manager.restarts, [], 'no restart before the question paints')
  await frames(h.vt, 2)
  assert.match(lastLine(h), /Confirm \[Y\]/u)
  await press(h.vt, 'y')
  await flushOwnedTurns()
  if (key === 'x') assert.deepEqual(h.manager.restarts, ['alpha'])
  else assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'])
})

test.each(['t', 'd', 'u', 'x'])('zero-row Settings grants refuse every detail confirmation, including Restart (%s)', async (key) => {
  const h = setup({ inheritedAlpha: key === 'u' })
  await openMcpPage(h)
  await press(h.vt, '\r')
  await press(h.vt, key)
  await frames(h.vt, 2)
  h.vt.resize(200, 2)
  await frames(h.vt, 2)
  assert.doesNotMatch(h.view(), /Confirm \[Y\]/u, 'zero body rows paint no affirmative action')
  assert.match(lastLine(h), /Cancel \[Esc\]/u)
  await press(h.vt, 'y')
  await flushOwnedTurns()
  assert.deepEqual(h.settingsMutateCalls, [], 'no configuration confirmation can dispatch')
  assert.deepEqual(h.manager.restarts, [], 'no restart can dispatch')
  h.vt.resize(100, 30)
  await frames(h.vt, 2)
  assert.match(lastLine(h), /Confirm \[Y\]/u)
  await press(h.vt, 'y')
  await flushOwnedTurns()
  if (key === 'x') assert.deepEqual(h.manager.restarts, ['alpha'])
  else assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'])

})

test('a zero-row discard body refuses `d` and preserves the draft', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, 'a')
  await press(h.vt, '\x1b')
  assert.match(h.view(), /nothing has been written yet/u)
  h.vt.resize(200, 2)
  await frames(h.vt, 2)
  assert.doesNotMatch(h.view(), /Confirm \[Y\]/u)
  assert.doesNotMatch(h.view(), /Discard \[D\]/u)
  assert.match(lastLine(h), /Keep \[Esc\]/u)
  await press(h.vt, 'd')
  await flushOwnedTurns()
  const page = h.embeddedMcpPage()!
  const controller = (page as unknown as { controller: McpServersController }).controller
  assert.ok(controller.snapshot().editor !== undefined, 'the refused answer keeps the draft')
  assert.deepEqual(h.settingsMutateCalls, [])
})

/* ------------------------------------------------------------------------- *
 * PR-D pointer journeys over the REAL AltScreen event producer.
 *
 * Every case drives `vt.sendInput('\x1b[<…M' / '…m')` so the SGR parser, the
 * Settings Root physical last-row owner, the per-open Controller and the Direct
 * adapters all run; `settingsPanel().onCellPress/onCellClick` is never the
 * evidence here.
 * ------------------------------------------------------------------------- */

/** Send one real SGR left press/release at a 0-based viewport cell. */
function sgrMouse(h: Harness, kind: 'press' | 'release', col: number, row: number): void {
  h.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}${kind === 'press' ? 'M' : 'm'}`)
}

/** Send one real SGR wheel at a 0-based viewport cell. */
function sgrWheel(h: Harness, direction: 'up' | 'down', col: number, row: number): void {
  h.vt.sendInput(`\x1b[<${direction === 'up' ? 64 : 65};${col + 1};${row + 1}M`)
}

/** Locate the first painted cell of `label` (0-based). */
function locateCell(h: Harness, label: string): { readonly row: number; readonly col: number } {
  const lines = h.vt.getViewport().map(stripTerminalSequences)
  const row = lines.findIndex(line => line.includes(label))
  assert.ok(row >= 0, `missing ${label} in the painted frame:\n${lines.join('\n')}`)
  return { row, col: lines[row]!.indexOf(label) }
}

/** One complete real SGR click on the painted cell of `label`. */
async function sgrClick(h: Harness, label: string): Promise<void> {
  const cell = locateCell(h, label)
  sgrMouse(h, 'press', cell.col, cell.row)
  sgrMouse(h, 'release', cell.col, cell.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
}

/** Wheel one step over a painted editor body row (the shared Settings chrome
 *  occupies the rows above the specialist box at short grants). */
async function wheelBody(h: Harness, direction: 'up' | 'down'): Promise<void> {
  const lines = h.vt.getViewport().map(stripTerminalSequences)
  const row = lines.findIndex(line => /> [^:\n]*:/u.test(line))
  assert.ok(row >= 0, `the editor body must be painted:\n${lines.join('\n')}`)
  sgrWheel(h, direction, 2, row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
}

/** The LIVE per-open controller of the mounted MCP page. */
function embeddedController(h: Harness): McpServersController {
  const page = h.embeddedMcpPage()
  assert.ok(page !== undefined, 'the MCP page must be mounted')
  return (page as unknown as { controller: McpServersController }).controller
}

/** The label the frame paints as the focused form row. */
function focusedLabel(h: Harness): string {
  const match = /> ([^:\n]+):/u.exec(h.view())
  assert.ok(match !== null, `no focused form row is painted:\n${h.view()}`)
  return (match[1] ?? '').trim()
}

test('a real SGR pointer journey completes the MCP search with zero Host writes', async () => {
  const h = setup()
  await openMcpPage(h)
  // 1) The painted `Search [/]` is a real pointer target for the `/` sink.
  await sgrClick(h, 'Search [/]')
  assert.match(h.view(), /search: \//u, 'the Search click opened the same search input')
  // 2) The query itself is keyboard text (never a mouse capability).
  await press(h.vt, 'a')
  assert.match(h.view(), /search: \/ a/u)
  // 3) A filtered result row click ONLY selects: the query stays, no intent runs.
  const betaRow = h.vt.getViewport().map(stripTerminalSequences).findIndex(line => line.includes('beta'))
  assert.ok(betaRow >= 0)
  sgrMouse(h, 'press', 1, betaRow)
  sgrMouse(h, 'release', 1, betaRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.match(h.view(), /> beta/u, 'the clicked result row is the selection')
  assert.match(h.view(), /search: \/ a/u, 'the search input and query stay open')
  // 4) `Done [Enter]` finishes through the SAME Enter commit.
  await sgrClick(h, 'Done [Enter]')
  assert.doesNotMatch(h.view(), /search: \//u, 'Done returned to the list')
  assert.match(h.view(), /> beta/u)
  // 5) The existing list/detail journey still works by pointer.
  // A different WORD cell than the preceding `Done` click: the fork treats a
  // rapid same-word repeat as double-click word selection, not a host click.
  const open = locateCell(h, 'Open [Enter]')
  sgrMouse(h, 'press', open.col + 6, open.row)
  sgrMouse(h, 'release', open.col + 6, open.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.match(h.view(), /\[Details\]/u, 'Open makes the Detail the active device')
  await sgrClick(h, 'Back [Esc]')
  assert.match(h.view(), /\[MCP servers \(3\)\]/u, 'Detail Back returns to the SAME List, not the page origin')
  assert.doesNotMatch(h.view(), /\[Details\]/u, 'the Detail is passive again after Back')
  assert.deepEqual(h.manager.probes, [], 'search never probes')
  assert.deepEqual(h.manager.restarts, [], 'search never restarts')
  assert.deepEqual(h.settingsMutateCalls, [], 'search never writes the profile')
})

test('a no-match search cannot revive the hidden selection through Tab or a stale pointer', async () => {
  const h = setup({ columns: 120, rows: 40 })
  await openMcpPage(h)
  // Capture a real Detail action target before filtering.
  await press(h.vt, '\r')
  const oldDelete = locateCell(h, 'Delete [D]')
  await press(h.vt, '\x1b')
  await press(h.vt, '/')
  for (const char of 'zzz') await press(h.vt, char)
  await press(h.vt, '\r')
  assert.match(h.view(), /No managed MCP servers match/u)
  // Tab is a pure local seat move; the retained controller selection is hidden.
  await press(h.vt, '\t')
  assert.match(h.view(), /\[Details\]/u)
  assert.match(h.view(), /Select a managed server/u)
  assert.doesNotMatch(h.view(), /Server: alpha|Delete \[D\]|Edit \[E\]/u)
  const controller = embeddedController(h)
  const before = controller.snapshot()
  await press(h.vt, 'e')
  await press(h.vt, 'd')
  assert.equal(controller.snapshot().editor, undefined)
  assert.equal(controller.snapshot().configConfirm, undefined)
  // The OLD painted Delete cell is now inert.
  sgrMouse(h, 'press', oldDelete.col, oldDelete.row)
  sgrMouse(h, 'release', oldDelete.col, oldDelete.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.equal(controller.snapshot().editor, undefined)
  assert.equal(controller.snapshot().configConfirm, undefined)
  assert.equal(h.settingsMutateCalls.length, 0)
  assert.deepEqual(h.manager.probes, [])
  assert.deepEqual(h.manager.restarts, [])
  // Clearing the query restores the real visible target and its explicit action.
  await press(h.vt, '/')
  for (let index = 0; index < 3; index += 1) await press(h.vt, '\x7f')
  await press(h.vt, '\r')
  assert.doesNotMatch(h.view(), /No managed MCP servers match/u)
  await press(h.vt, '\r')
  await press(h.vt, 'e')
  assert.ok(controller.snapshot().editor !== undefined, 'the visible target opens its real editor')
  await press(h.vt, '\x1b')
  assert.ok(before !== undefined)
})

test('the Root Cancel [Esc] cancels only the search, and a held Done never survives a query edit', async () => {
  const h = setup()
  await openMcpPage(h)
  await sgrClick(h, 'Search [/]')
  await press(h.vt, 'b')
  assert.match(h.view(), /search: \/ b/u)
  // A held Done press whose query changed before the release never completes.
  const done = locateCell(h, 'Done [Enter]')
  sgrMouse(h, 'press', done.col, done.row)
  h.vt.sendInput('x')
  sgrMouse(h, 'release', done.col, done.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.match(h.view(), /search: \/ bx/u, 'the stale Done did not finish the search')
  // The ONE physical Root escape cancels the search only.
  await sgrClick(h, 'Cancel [Esc]')
  const after = h.view()
  assert.doesNotMatch(after, /search: /u, 'the query is cleared')
  assert.match(after, /Settings · Tools · MCP servers/u, 'the MCP page is still open')
  assert.match(after, /alpha/u, 'the unfiltered list is back')
  assert.deepEqual(h.settingsMutateCalls, [])
  assert.deepEqual(h.manager.probes, [])
})

test('a held probe press never completes against a replacement Host with the same roster', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, '\r') // the detail view hosts `Probe [P]`
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  const probe = locateCell(h, 'Probe [P]')
  sgrMouse(h, 'press', probe.col, probe.row)
  // Host B replaces Host A with the SAME names/statuses/count and selection.
  const managerB = h.replaceManager()
  await flushOwnedTurns()
  // Observe the new authority through the production controller method the `r`
  // key runs — WITHOUT a keyboard event, which the Root would use to revoke
  // every pointer owner and thereby mask the epoch fence under test.
  embeddedController(h).refresh()
  await flushOwnedTurns()
  await frames(h.vt, 2)
  sgrMouse(h, 'release', probe.col, probe.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.manager.probes, [], 'the pressed Host A was never probed')
  assert.deepEqual(managerB.probes, [], 'the stale release never probed Host B')
  // POSITIVE control: a fresh painted gesture on the SAME span (a different
  // word cell, because the alt screen treats a same-word rapid repeat as a
  // double-click word selection) operates B exactly once.
  const freshProbe = locateCell(h, 'Probe [P]')
  sgrMouse(h, 'press', freshProbe.col + 6, freshProbe.row)
  sgrMouse(h, 'release', freshProbe.col + 6, freshProbe.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(managerB.probes, ['alpha'], 'a fresh gesture on B probes exactly once')
  assert.deepEqual(h.manager.probes, [])
})

test('a settled configuration read between press and release refuses the old action press', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  const controller = embeddedController(h)
  // Start ONE official toggle write and hold it: the page is `saving` and the
  // fixture emits NO roster frame while it settles.
  await press(h.vt, 't')
  assert.match(h.view(), /Disable server alpha/u)
  const releaseWrite = h.holdSettingsMutation()
  await press(h.vt, 'y')
  await frames(h.vt, 3)
  assert.equal(controller.snapshot().configStatus?.kind, 'saving', 'the write is unsettled')
  assert.doesNotMatch(h.view(), /Edit \[E\]/u, 'an unsettled write removes the CRUD affordances')
  // Detail -> List is local; List Back during the saving write must keep the
  // page mounted instead of disposing the only owner of the settlement.
  await press(h.vt, '\x1b')
  await press(h.vt, '\x1b')
  assert.ok(h.embeddedMcpPage() !== undefined, 'a saving write is never dropped by List Back')
  assert.match(h.view(), /Waiting for the Host config write/u)
  await press(h.vt, '\r')
  const probe = locateCell(h, 'Probe [P]')
  sgrMouse(h, 'press', probe.col, probe.row)
  // The write settles: the saved readback moves the configuration revision and
  // read epoch with the SAME roster observation.
  releaseWrite()
  await frames(h.vt, 3)
  await flushOwnedTurns()
  await frames(h.vt, 3)
  sgrMouse(h, 'release', probe.col, probe.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.manager.probes, [],
    'the press from the previous configuration read never probed')
  // A fresh painted press (the `probe` word cell: a same-word rapid repeat is a
  // double-click word selection) probes exactly once.
  const freshProbe = locateCell(h, 'Probe [P]')
  sgrMouse(h, 'press', freshProbe.col + 6, freshProbe.row)
  sgrMouse(h, 'release', freshProbe.col + 6, freshProbe.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.manager.probes, ['alpha'], 'a fresh gesture on the current read probes once')
  assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'], 'only the held toggle write reached the Host')
})

test('the mounted editor wheel and Remove stay Client-local and the Save still uses the official namespace once', async () => {
  const h = setup()
  await openMcpPage(h)
  const controller = embeddedController(h)
  await sgrClick(h, 'Add [A]')
  assert.match(h.view(), /Identity/u)
  // Text is keyboard input; opening and applying the field are pointer cells.
  await sgrClick(h, 'Name:')
  await sgrClick(h, 'Edit [Enter]')
  for (const char of 'mouse-remove') await h.vt.sendInput(char)
  await frames(h.vt)
  await sgrClick(h, 'Apply [Enter]')
  await sgrClick(h, 'Command:')
  await sgrClick(h, 'Edit [Enter]')
  for (const char of '/bin/sleep') await h.vt.sendInput(char)
  await frames(h.vt)
  await sgrClick(h, 'Apply [Enter]')
  // `+ Add argument` inserts a draft row and focuses it.
  await sgrClick(h, 'Arguments:')
  await sgrClick(h, 'Add [Enter]')
  assert.equal(controller.snapshot().editor?.args.length, 1)
  assert.match(h.view(), /Remove \[Backspace\]/u, 'the focused removable row advertises Remove')
  // The wheel moves ONLY the form focus: the hidden list selection stays put.
  const selection = controller.snapshot().selectedName
  const before = focusedLabel(h)
  const transportRow = locateCell(h, 'Transport:').row
  sgrWheel(h, 'down', 2, transportRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.notEqual(focusedLabel(h), before, 'the wheel advanced the form focus')
  assert.doesNotMatch(h.view(), /Remove \[Backspace\]/u, 'a non-removable row offers no Remove')
  assert.equal(controller.snapshot().selectedName, selection, 'the hidden list selection never moves')
  sgrWheel(h, 'up', 2, transportRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.match(h.view(), /Remove \[Backspace\]/u, 'the removable row offers Remove again')
  // Removing is Client-local: the draft shrinks and no Host write runs.
  await sgrClick(h, 'Remove [Backspace]')
  assert.equal(controller.snapshot().editor?.args.length, 0, 'only that draft row is removed')
  assert.equal(controller.snapshot().editor?.name, 'mouse-remove', 'the rest of the draft is intact')
  assert.deepEqual(h.settingsMutateCalls, [], 'the local removal writes nothing')
  // Save + Y still travel through the ONE official settings mutation.
  await sgrClick(h, 'Save [S]')
  assert.match(h.view(), /can execute an external command/u)
  await sgrClick(h, 'Confirm [Y]')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'], 'exactly one official mutation')
  assert.match(h.view(), /Saved/u)
})

test('the wide editor wheel moves the form focus without selecting the hidden list row', async () => {
  const h = setup({ columns: 120, rows: 40 })
  await openMcpPage(h)
  const controller = embeddedController(h)
  await sgrClick(h, 'Add [A]')
  const selection = controller.snapshot().selectedName
  const first = focusedLabel(h)
  // The LEFT region (where the list column would live) and the RIGHT region
  // both move the FORM focus only.
  sgrWheel(h, 'down', 4, locateCell(h, 'Transport:').row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  const afterLeft = focusedLabel(h)
  assert.notEqual(afterLeft, first, 'the left-region wheel advanced the form focus')
  sgrWheel(h, 'down', 110, locateCell(h, 'Transport:').row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.notEqual(focusedLabel(h), afterLeft, 'the right-region wheel advanced the form focus')
  assert.equal(controller.snapshot().selectedName, selection, 'the hidden list selection never moves')
})

test('an inherited env key paints no Remove while the user-added key beside it removes alone', async () => {
  const h = setup({ inheritedAlphaEnv: true })
  await openMcpPage(h)
  const controller = embeddedController(h)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await sgrClick(h, 'Edit [E]')
  assert.match(h.view(), /Inherited · cannot remove here/u)
  // Add a user-owned env key through its own row and explicit Add verb.
  await sgrClick(h, 'Env:')
  await sgrClick(h, 'Add [Enter]')
  assert.equal(controller.snapshot().editor?.env.length, 2, 'the draft has the base key plus the new one')
  // Walk the focus until the BASE-owned key row is focused: no Remove paints.
  for (let step = 0; step < 20 && !/> Env key: BASE_KEY · Inherited/u.test(h.view()); step += 1) {
    sgrWheel(h, 'down', 2, locateCell(h, 'Transport:').row)
    await frames(h.vt, 2)
    await flushOwnedTurns()
  }
  assert.match(h.view(), /> Env key: BASE_KEY · Inherited/u)
  assert.doesNotMatch(h.view(), /Remove \[Backspace\]/u, 'the inherited key never offers Remove')
  await press(h.vt, '\x7f')
  assert.deepEqual(controller.snapshot().editor?.env.map(entry => entry.key), ['BASE_KEY', 'KEY_2'],
    'the inherited key cannot be removed by keyboard either')
  assert.deepEqual(h.settingsMutateCalls, [])
  // Walk to the user-added key: Remove paints and removes ONLY it.
  for (let step = 0; step < 20 && !/> Env key: KEY_2/u.test(h.view()); step += 1) {
    sgrWheel(h, 'down', 2, locateCell(h, 'Transport:').row)
    await frames(h.vt, 2)
    await flushOwnedTurns()
  }
  assert.match(h.view(), /> Env key: KEY_2/u)
  assert.match(h.view(), /Remove \[Backspace\]/u)
  await sgrClick(h, 'Remove [Backspace]')
  const env = controller.snapshot().editor?.env ?? []
  assert.deepEqual(env.map(entry => entry.key), ['BASE_KEY'], 'only the user-added key was removed')
  assert.deepEqual(h.settingsMutateCalls, [])
})

test('consecutive search keystrokes before the next frame are never dropped', async () => {
  const h = setup()
  await openMcpPage(h)
  await sgrClick(h, 'Search [/]')
  // A burst between two frames: every character must reach the query (a
  // pointer revocation may never gate the search's keyboard input).
  for (const char of 'alpha') h.vt.sendInput(char)
  await frames(h.vt, 2)
  assert.match(h.view(), /search: \/ alpha/u, `the whole burst must arrive:\n${h.view()}`)
})

test('a delegated bar press armed while the child paint is behind is refused', async () => {
  const h = setup()
  await openMcpPage(h)
  const controller = embeddedController(h)
  await sgrClick(h, 'Add [A]')
  // Two argument rows; the second insert focuses the new row. The second click
  // lands on a DIFFERENT word of the same row (a same-word rapid repeat is a
  // fork double-click word selection).
  await sgrClick(h, 'Arguments:')
  await sgrClick(h, 'Add [Enter]')
  await sgrClick(h, 'Arguments:')
  await sgrClick(h, 'Add [Enter]')
  assert.equal(controller.snapshot().editor?.args.length, 2)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.match(h.view(), /> Arg 1:/u, 'the added row is the painted focus')
  const remove = locateCell(h, 'Remove [Backspace]')
  // The keyboard moves the live focus to Arg 2; the painted frame still shows
  // Arg 1 when the bar cell is pressed — send the key and the press BEFORE the
  // next frame paints.
  h.vt.sendInput('\x1b[B')
  sgrMouse(h, 'press', remove.col, remove.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  sgrMouse(h, 'release', remove.col, remove.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.equal(controller.snapshot().editor?.args.length, 2,
    'the press armed against the unpainted focus never removes')
  // A fresh complete press on the re-painted frame removes the focused Arg 2
  // (the `[Backspace]` word cell avoids the fork double-click word selection).
  const fresh = locateCell(h, 'Remove [Backspace]')
  sgrMouse(h, 'press', fresh.col + 7, fresh.row)
  sgrMouse(h, 'release', fresh.col + 7, fresh.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.equal(controller.snapshot().editor?.args.length, 1, 'the fresh gesture removes exactly one row')
})

test('a press armed against a stale painted bar frame is refused', async t => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  const page = h.embeddedMcpPage()!
  const render = page.render
  // Keep the Host-A frame painted while the live state moves to Host B: no
  // paint is PENDING, the painted identity is simply already stale.
  const oldFrame = render.call(page, h.vt.columns)
  page.render = () => oldFrame
  t.onTestFinished(() => { page.render = render })
  const probe = locateCell(h, 'Probe [P]')
  const managerB = h.replaceManager()
  await flushOwnedTurns()
  embeddedController(h).refresh()
  await flushOwnedTurns()
  assert.equal((page as unknown as { pointerFrameCurrent: () => boolean }).pointerFrameCurrent(), false,
    'the painted frame is stale while B is already current')
  // The SAME stale-frame fence applies to the relocated keyboard verb: the old
  // A frame still shows Probe, but B is already the current subject.
  h.vt.sendInput('p')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.deepEqual(h.manager.probes, [], 'the stale frame never probes Host A')
  assert.deepEqual(managerB.probes, [], 'the stale frame never probes Host B')
  // A press on the OLD painted span must not be recorded at all.
  sgrMouse(h, 'press', probe.col, probe.row)
  // The paint catches up, then the release resolves: nothing may run.
  page.render = render
  h.app.requestRender()
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  sgrMouse(h, 'release', probe.col, probe.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.manager.probes, [], 'the stale press never probed Host A')
  assert.deepEqual(managerB.probes, [], 'the stale press never probed Host B')
  // Fresh positive: a press on the CURRENT painted frame operates B once (the
  // `probe` word cell avoids the fork double-click word selection).
  const fresh = locateCell(h, 'Probe [P]')
  sgrMouse(h, 'press', fresh.col + 8, fresh.row)
  sgrMouse(h, 'release', fresh.col + 8, fresh.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(managerB.probes, ['alpha'], 'a fresh gesture on the current frame probes once')
})

test('a non-zero wheel on the physical Action Bar revokes a held body-row press', async () => {
  const h = setup()
  await openMcpPage(h)
  const controller = embeddedController(h)
  await sgrClick(h, 'Add [A]')
  assert.equal(controller.snapshot().editor?.enabled, true)
  // The body row press is held while a wheel fires on the SHARED last row,
  // which lies outside the hosted body box (the child never sees it).
  const enabled = locateCell(h, 'Enabled:')
  sgrMouse(h, 'press', enabled.col, enabled.row)
  const barRow = h.vt.getViewport().length - 1
  sgrWheel(h, 'down', enabled.col, barRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  sgrMouse(h, 'release', enabled.col, enabled.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.equal(focusedLabel(h), 'Name',
    'the wheel-revoked body press never moved the form focus to Enabled')
  // A fresh click on a DIFFERENT word cell of the row selects it (a same-word
  // rapid repeat would be fork double-click selection), then its explicit
  // Toggle verb runs the intent exactly once.
  const freshEnabled = locateCell(h, 'Enabled:')
  sgrMouse(h, 'press', freshEnabled.col + 10, freshEnabled.row)
  sgrMouse(h, 'release', freshEnabled.col + 10, freshEnabled.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await sgrClick(h, 'Toggle [Enter]')
  assert.equal(controller.snapshot().editor?.enabled, false)
})

test('a non-zero wheel on the physical Action Bar revokes a held search Done', async () => {
  const h = setup()
  await openMcpPage(h)
  await sgrClick(h, 'Search [/]')
  await press(h.vt, 'b')
  const done = locateCell(h, 'Done [Enter]')
  sgrMouse(h, 'press', done.col, done.row)
  sgrWheel(h, 'down', done.col, done.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  sgrMouse(h, 'release', done.col, done.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.match(h.view(), /search: \/ b/u, 'the bar wheel revoked the held Done')
  // A fresh complete click finishes the search once (a different word cell).
  const fresh = locateCell(h, 'Done [Enter]')
  sgrMouse(h, 'press', fresh.col + 5, fresh.row)
  sgrMouse(h, 'release', fresh.col + 5, fresh.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.doesNotMatch(h.view(), /search: \//u)
  assert.deepEqual(h.settingsMutateCalls, [])
})

test('a non-zero wheel on the physical Action Bar revokes a held dangerous confirmation', async () => {
  const h = setup()
  await openMcpPage(h)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  await press(h.vt, 't')
  assert.match(h.view(), /Disable server alpha/u)
  const confirm = locateCell(h, 'Confirm [Y]')
  sgrMouse(h, 'press', confirm.col, confirm.row)
  sgrWheel(h, 'up', confirm.col, confirm.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  sgrMouse(h, 'release', confirm.col, confirm.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.settingsMutateCalls, [], 'the wheel-revoked confirmation wrote nothing')
  assert.match(h.view(), /Disable server alpha/u, 'the question is still open')
  // A fresh complete confirmation dispatches exactly one official write.
  const fresh = locateCell(h, 'Confirm [Y]')
  sgrMouse(h, 'press', fresh.col + 8, fresh.row)
  sgrMouse(h, 'release', fresh.col + 8, fresh.row)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  await frames(h.vt, 2)
  assert.deepEqual(h.settingsMutateCalls, ['mcp-manager'])
})

test('removing the last env/header key at a short grant keeps a focused field visible', async () => {
  for (const [columns, rows] of [[44, 8], [44, 20]] as const) {
    for (const field of ['env', 'headers'] as const) {
      const h = setup({ columns, rows })
      await openMcpPage(h)
      const controller = embeddedController(h)
      await press(h.vt, 'a')
      if (field === 'headers') {
        // Streamable HTTP exposes the header rows instead of the env rows.
        for (let step = 0; step < 8 && !h.view().includes('Transport:'); step += 1) {
          await wheelBody(h, 'down')
        }
        await sgrClick(h, 'Transport:')
        await sgrClick(h, 'Switch [Enter]')
        await frames(h.vt, 2)
      }
      const addLabel = field === 'env' ? 'Env:' : 'Headers:'
      for (let step = 0; step < 12 && !h.view().includes(addLabel); step += 1) {
        await wheelBody(h, 'down')
      }
      await sgrClick(h, addLabel)
      await sgrClick(h, 'Add [Enter]')
      const entries = field === 'env' ? controller.snapshot().editor?.env : controller.snapshot().editor?.headers
      assert.equal(entries?.length, 1, `${String(columns)}x${String(rows)} ${field}: the draft row was added`)
      const keyId = `${field === 'env' ? 'Env key' : 'Header key'}`
      for (let step = 0; step < 12 && !new RegExp(`> ${keyId}: KEY_1`, 'u').test(h.view()); step += 1) {
        await wheelBody(h, 'down')
      }
      assert.match(h.view(), new RegExp(`> ${keyId}: KEY_1`, 'u'))
      await sgrClick(h, 'Remove [Backspace]')
      const after = field === 'env' ? controller.snapshot().editor?.env : controller.snapshot().editor?.headers
      assert.deepEqual(after, [], `${String(columns)}x${String(rows)} ${field}: only row removed`)
      assert.match(h.view(), /> [^:\n]+:/u,
        `${String(columns)}x${String(rows)} ${field}: a focused field stays painted:\n${h.view()}`)
      h.app.dispose()
      startedApps.delete(h.app)
    }
  }
})

test('the workbench grant reflows Web-style rail/List/Detail and the MCP form takes the whole body', async () => {
  for (const columns of [120, 80] as const) {
    const h = setup({ columns, rows: 30 })
    await openMcpPage(h)
    // The child seat paints the real local List + Detail at both sizes.
    assert.match(h.view(), /Name\s+Status/u, `${String(columns)}: the real List paints`)
    assert.match(h.view(), /Server: alpha/u, `${String(columns)}: the real Detail paints`)
    assert.match(h.view(), /Source: Configured/u)
    // Shift+Tab from the List yields the keyboard to the Categories rail while
    // the SAME page instance stays mounted.
    await press(h.vt, '\x1b[Z')
    await frames(h.vt, 3)
    await flushOwnedTurns()
    assert.match(h.view(), /Up\/Down select/u, `${String(columns)}: the rail owns the shared bar`)
    if (columns === 80) {
      // 76..119 rail focus paints `Categories | MCP List` only.
      assert.doesNotMatch(h.view(), /Server: alpha/u, 'the rail seat never keeps the hidden Detail')
      assert.match(h.view(), /Name\s+Status/u)
    } else {
      // W >= 120 keeps the rail beside the List and the readable Detail.
      assert.match(h.view(), /Server: alpha/u)
    }
    // Tab returns to the SAME List.
    await press(h.vt, '\t')
    await frames(h.vt, 3)
    await flushOwnedTurns()
    assert.match(h.view(), /Server: alpha/u)
    // The form is a real full-width sub-view: no rail, no List/Detail behind it.
    await press(h.vt, 'a')
    await frames(h.vt, 3)
    await flushOwnedTurns()
    const form = h.view()
    assert.match(form, /Identity/u)
    assert.match(form, /Back \[Esc\]/u)
    assert.doesNotMatch(form, /Categories \(/u, 'the full-width form retires the rail cells')
    assert.doesNotMatch(form, /Name\s+Status/u, 'the full-width form hides the List background')
    h.app.dispose()
    startedApps.delete(h.app)
  }
})

test('an unpainted full-width form transition refuses the retired Detail bar press', async t => {
  const h = setup()
  t.onTestFinished(() => h.app.dispose())
  await openMcpPage(h)
  await press(h.vt, '\r')
  await frames(h.vt, 2)
  const page = h.embeddedMcpPage()!
  const panel = h.settingsPanel()
  assert.ok(panel !== undefined)
  const lines = h.vt.getViewport().map(stripTerminalSequences)
  const editRow = lines.findIndex(line => line.includes('Edit [E]'))
  assert.ok(editRow >= 0, `the active Detail paints Edit:\n${lines.join('\n')}`)
  const editCol = lines[editRow]!.indexOf('Edit [E]') + 1

  // Hold the child paint while the real business key opens the form. The Root
  // has already projected full width, but the old Detail frame is still on
  // screen; its old bar cells must not invoke a second business intent.
  const render = page.render
  const oldFrame = render.call(page, h.vt.columns)
  page.render = () => oldFrame
  h.vt.sendInput('e')
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.match(h.view(), /Edit \[E\]/u, 'the stale frame is still the last painted one')
  panel.onCellPress(editCol, editRow)
  panel.onCellClick(editCol, editRow)
  await frames(h.vt, 2)
  await flushOwnedTurns()
  assert.doesNotMatch(h.view(), /Save \[S\]/u, 'no stale bar cell may activate the held transition')
  assert.deepEqual(h.settingsMutateCalls, [])

  // Release the paint: the CURRENT form frame is now the only admission.
  page.render = render
  h.app.requestRender()
  await frames(h.vt, 3)
  assert.match(h.view(), /Save \[S\]/u)
  await press(h.vt, '\x1b')
  await frames(h.vt, 2)
  await press(h.vt, 'd')
  await frames(h.vt, 2)
  assert.deepEqual(h.settingsMutateCalls, [], 'the whole transition journey wrote nothing')
})
